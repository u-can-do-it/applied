import { sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { BY_HAND, mergeByHand } from '@/lib/ai/merge-duplicates';
import { countPending, latestRun, needsWorker, rangeStats, startRun } from '@/lib/ai/runs';
import * as pairsRepo from '@/lib/db/repos/ai-dup-pairs';
import { archive, restore } from '@/lib/db/repos/archived-jobs';
import * as runsRepo from '@/lib/db/repos/ai-runs';
import * as linksRepo from '@/lib/db/repos/job-links';
import * as queueRepo from '@/lib/db/repos/notify-queue';
import * as detailsRepo from '@/lib/db/repos/offer-details';
import * as verdictsRepo from '@/lib/db/repos/ai-verdicts';
import * as offersRepo from '@/lib/db/repos/offers';
import * as scrapeRunsRepo from '@/lib/db/repos/scrape-runs';
import * as settingsRepo from '@/lib/db/repos/scrape-settings';
import * as stateRepo from '@/lib/db/repos/scrape-state';
import { getJobs } from '@/lib/jobs';
import { activateProfile, fitOf, getProfile, listProfiles, saveProfile } from '@/lib/ai/profiles';
import { SCRAPE_LOCK_SECONDS } from '@/lib/budgets';
import { DEFAULT_SETTINGS } from '@/lib/listings/settings';
import { GOOD_FIT } from '@/lib/shared/fit';
import { describeDb, exec, ISO } from './database';

const job = (src: string, id: string, title: string, company: string) => ({
  src,
  id,
  title,
  company,
  seniority: null,
  remote: false,
  url: `https://${src}.example/${id}`,
});

async function threeJobs() {
  const added = await offersRepo.ingest([
    job('justjoin', '1', 'React Developer', 'Acme'),
    job('justjoin', '2', 'Vue Developer', 'Beta'),
    job('justjoin', '3', 'Angular Developer', 'Gamma'),
  ]);
  return added.map((row) => row.jobKey).sort();
}

const verdict = (profile: { id: string; version: number }, jobId: string, match: boolean) => ({
  profileId: profile.id,
  version: profile.version,
  jobId,
  match,
  score: match ? 90 : 10,
  summary: match ? 'fits' : 'does not',
  checks: [{ item: 'React', met: match }],
  hadDescription: false,
  bodyLeasing: !match,
});

describeDb('AI profiles', () => {
  it('versions a profile when its criteria change, and drops the old verdicts', async () => {
    const id = await saveProfile({ name: ' ', prompt: 'React, remote', file: { name: 'cv.md', text: 'my cv' } });
    let profile = await getProfile(id);
    expect(profile).toMatchObject({ name: 'Profile', version: 1, fileName: 'cv.md', fileText: 'my cv' });
    const [key] = await threeJobs();
    await verdictsRepo.save([verdict({ id, version: 1 }, key, true)]);

    await saveProfile({ id, name: 'Renamed', prompt: 'React, remote', file: 'keep' }); // a new name only
    profile = await getProfile(id);
    expect(profile).toMatchObject({ name: 'Renamed', version: 1, fileText: 'my cv' });
    expect((await verdictsRepo.forJobs({ id, version: 1 }, [key])).size).toBe(1);

    await saveProfile({ id, name: 'Renamed', prompt: 'React, remote', file: 'remove' }); // the file goes: new criteria
    profile = await getProfile(id);
    expect(profile).toMatchObject({ version: 2, fileName: null, fileText: null });
    expect((await verdictsRepo.forJobs({ id, version: 1 }, [key])).size).toBe(0);
  });

  it('saves new criteria keeping the verdicts so far, when asked to', async () => {
    const id = await saveProfile({ name: 'P', prompt: 'React, remote', file: 'keep' });
    const [key] = await threeJobs();
    await verdictsRepo.save([verdict({ id, version: 1 }, key, true)]);

    await saveProfile({ id, name: 'P', prompt: 'React, remote or Warsaw', file: 'keep', recheck: 'none' });
    expect(await getProfile(id)).toMatchObject({ prompt: 'React, remote or Warsaw', version: 1 });
    expect((await verdictsRepo.forJobs({ id, version: 1 }, [key])).size).toBe(1);
  });

  it('saves new criteria re-checking only the jobs first seen in a range (today), the others kept', async () => {
    const id = await saveProfile({ name: 'P', prompt: 'React', file: 'keep' });
    const [first, second, third] = await threeJobs();
    await exec(sql`update public.offers set first_seen = now() - interval '3 days' where id = '1'`);
    await verdictsRepo.save([first, second, third].map((key) => verdict({ id, version: 1 }, key, true)));
    const today = { gte: new Date(Date.now() - 86_400_000).toISOString() };

    await saveProfile({ id, name: 'P', prompt: 'React, junior Node', file: 'keep', recheck: today });
    expect(await getProfile(id)).toMatchObject({ prompt: 'React, junior Node', version: 1 });
    const kept = await verdictsRepo.forJobs({ id, version: 1 }, [first, second, third]);
    const older = (await offersRepo.findOffer({ src: 'justjoin', id: '1', urls: [] }))?.jobKey;
    expect([...kept.keys()]).toEqual([older]);
    expect(await countPending({ id, version: 1 }, today)).toBe(2);

    // nothing changed: nothing re-checked
    await verdictsRepo.save([second, third].map((key) => verdict({ id, version: 1 }, key, true)));
    await saveProfile({ id, name: 'P', prompt: 'React, junior Node', file: 'keep', recheck: today });
    expect((await verdictsRepo.forJobs({ id, version: 1 }, [first, second, third])).size).toBe(3);
  });

  it('lists the most recently used first, without the file text', async () => {
    const older = await saveProfile({ name: 'Older', prompt: 'a', file: 'keep' });
    await saveProfile({ name: 'Newer', prompt: 'b', file: 'keep' });
    expect((await listProfiles()).map((profile) => profile.name)).toEqual(['Newer', 'Older']);
    await activateProfile(older);
    const listed = await listProfiles();
    expect(listed.map((profile) => profile.name)).toEqual(['Older', 'Newer']);
    expect('fileText' in listed[0]).toBe(false);
    expect(listed[0].lastUsedAt).toMatch(ISO);
  });

  it("gives a job's fit as the active profile's current version judged it", async () => {
    const [key, unjudged] = await threeJobs();
    expect(await fitOf(key)).toBeNull(); // no profile yet
    const id = await saveProfile({ name: 'P', prompt: 'React', file: 'keep' });
    await verdictsRepo.save([verdict({ id, version: 1 }, key, true)]);
    expect(await fitOf(key)).toEqual({
      match: true,
      score: 90,
      summary: 'fits',
      checks: [{ item: 'React', met: true }],
      hadDescription: false,
      bodyLeasing: false,
      salary: null, // none asked for
    });
    expect(await fitOf(unjudged)).toBeNull();
    await saveProfile({ name: 'Other', prompt: 'Vue', file: 'keep' }); // another profile is the active one now
    expect(await fitOf(key)).toBeNull();
  });
});

describeDb('AI verdicts and runs', () => {
  it('lists the matches or the rejected ones, and counts what is left to judge', async () => {
    const id = await saveProfile({ name: 'P', prompt: 'React', file: 'keep' });
    const profile = { id, version: 1 };
    const [first, second, third] = await threeJobs();
    expect(await countPending(profile, {})).toBe(3);

    await verdictsRepo.save([verdict(profile, first, true), verdict(profile, second, false)]);
    await verdictsRepo.save([{ ...verdict(profile, second, false), score: 20 }]); // judged again: the new one counts
    expect(await countPending(profile, {})).toBe(1);
    expect((await verdictsRepo.unjudgedJobs(profile, {}, 10)).map((row) => row.jobId)).toEqual([third]);
    expect(await rangeStats(profile, {})).toEqual({ total: 3, checked: 2, matched: 1 });
    expect(await rangeStats(profile, { gte: '2999-01-01T00:00:00Z' })).toEqual({ total: 0, checked: 0, matched: 0 });

    const ai = { profileId: id, version: 1 };
    const matches = await getJobs({ q: '', src: '', page: 0, ai: { ...ai, rejected: false } });
    expect(matches.total).toBe(1);
    // the day's count is the list's: the one match, not the day's three jobs
    expect(matches.jobs[0]).toMatchObject({
      jobId: first,
      dayCount: 1,
      ai: { match: true, score: 90, summary: 'fits' },
    });
    const rejected = await getJobs({ q: '', src: '', page: 0, ai: { ...ai, rejected: true } });
    expect(rejected.jobs.map((row) => [row.jobId, row.ai?.score])).toEqual([[second, 20]]);
    const [json] = await exec(sql`select distinct jsonb_typeof(checks) as checks from public.ai_verdicts`);
    expect(json).toEqual({ checks: 'array' });
    // another version's verdicts don't count
    expect((await getJobs({ q: '', src: '', page: 0, ai: { profileId: id, version: 2, rejected: false } })).total).toBe(
      0,
    );

    // all offers: every job, the judged ones with their verdict (the fit badge), the others without
    const all = await getJobs({ q: '', src: '', page: 0, verdictsOf: { ...ai, usable: true } });
    expect(all.total).toBe(3);
    expect(all.jobs.map((job) => job.dayCount)).toEqual([3, 3, 3]);
    const verdicts = Object.fromEntries(all.jobs.map((job) => [job.jobId, job.ai && [job.ai.match, job.ai.score]]));
    expect(verdicts).toEqual({ [first]: [true, 90], [second]: [false, 20], [third]: undefined });
    expect(all.jobs.find((job) => job.jobId === third)).not.toHaveProperty('ai');
    expect(all.hiddenCount).toBe(0);
    expect((await getJobs({ q: '', src: '', page: 0 })).jobs.every((job) => !job.ai)).toBe(true);

    // a minimum fit leaves out the rejected ones and those scored under it, never the ones not judged
    const atLeast = (minFit: number) =>
      getJobs({ q: '', src: '', page: 0, verdictsOf: { ...ai, usable: true, minFit } });
    const fitting = await atLeast(90);
    expect(fitting.jobs.map((job) => job.jobId).sort()).toEqual([first, third].sort());
    expect([fitting.total, fitting.hiddenCount]).toEqual([2, 1]);
    expect(fitting.jobs.map((job) => job.dayCount)).toEqual([2, 2]);
    const strict = await atLeast(91);
    expect(strict.jobs.map((job) => job.jobId)).toEqual([third]);
    expect([strict.total, strict.hiddenCount]).toEqual([1, 2]);
    // archived, a hidden one counts in neither
    await archive(second);
    expect((await atLeast(90)).archivedCount).toBe(0);
    expect((await atLeast(0)).archivedCount).toBe(1);
    await restore(second);
  });

  it('the list and the window carry the pay the AI read, stated or estimated; none for a verdict from before', async () => {
    const id = await saveProfile({ name: 'P', prompt: 'React', file: 'keep' });
    const profile = { id, version: 1 };
    const [first, second] = await threeJobs();
    await verdictsRepo.save([
      { ...verdict(profile, first, true), salaryMin: 18_000, salaryMax: 24_000, salaryStated: false },
      verdict(profile, second, true),
    ]);
    const { jobs } = await getJobs({
      q: '',
      src: '',
      page: 0,
      verdictsOf: { profileId: id, version: 1, usable: true },
    });
    const pay = new Map(jobs.map((job) => [job.jobId, job.ai?.salary]));
    expect(pay.get(first)).toEqual({ min: 18_000, max: 24_000, stated: false });
    expect(pay.get(second)).toBeNull();
    expect((await fitOf(first))?.salary).toEqual({ min: 18_000, max: 24_000, stated: false });
  });

  it('lists the jobs that pay at least a minimum: the board’s salary first, else the AI’s; not those not known', async () => {
    const id = await saveProfile({ name: 'P', prompt: 'React', file: 'keep' });
    const profile = { id, version: 1 };
    await threeJobs();
    await offersRepo.ingest([job('justjoin', '4', 'Go Developer', 'Delta')]); // nothing known of its pay
    const jobOf = async (offerId: string) =>
      (await offersRepo.findOffer({ src: 'justjoin', id: offerId, urls: [] }))?.jobKey ?? '';
    const pay = { salaryMin: 18_000, salaryMax: 24_000, salaryStated: false };
    await verdictsRepo.save([
      { ...verdict(profile, await jobOf('1'), true), ...pay }, // the AI's estimate: 24 000
      { ...verdict(profile, await jobOf('2'), true), ...pay }, // …but its board says 20 000
    ]);
    const details = (offerId: string, salary: string) => ({
      src: 'justjoin',
      id: offerId,
      status: 'ok' as const,
      description: 'The ad',
      details: { salary },
    });
    await detailsRepo.save([details('2', '15 000–20 000 PLN / month'), details('3', '100–140 PLN / hour (B2B)')]); // 23 520

    const ai = { profileId: id, version: 1 };
    const list = async (minSalary: number, extra: Partial<Parameters<typeof getJobs>[0]> = {}) => {
      const page = await getJobs({
        q: '',
        src: '',
        page: 0,
        minSalary,
        verdictsOf: { ...ai, usable: true },
        ...extra,
      });
      expect(page.total).toBe(page.jobs.length);
      return page.jobs.map((row) => row.id).sort();
    };
    expect(await list(0)).toEqual(['1', '2', '3', '4']);
    expect(await list(20_000)).toEqual(['1', '2', '3']);
    expect(await list(23_500)).toEqual(['1', '3']);
    expect(await list(24_000)).toEqual(['1']);
    expect(await list(24_001)).toEqual([]);
    // with a search, with the matches only, and without a profile (the boards' salaries alone)
    expect(await list(20_000, { q: 'vue' })).toEqual(['2']);
    expect(await list(20_000, { ai: { ...ai, rejected: false } })).toEqual(['1', '2']);
    expect(await list(20_000, { verdictsOf: undefined })).toEqual(['2', '3']);
  });

  it("counts each day's good and fair fits, the ones your criteria allow, as the list shows them", async () => {
    const id = await saveProfile({ name: 'P', prompt: 'React', file: 'keep' });
    const profile = { id, version: 1 };
    const [first, second, third] = await threeJobs();
    await verdictsRepo.save([
      { ...verdict(profile, first, true), score: GOOD_FIT },
      { ...verdict(profile, second, true), score: GOOD_FIT - 1 },
      { ...verdict(profile, third, false), score: 95 }, // ruled out: neither, whatever its score
    ]);
    const fits = (jobs: { dayGood: number; dayFair: number }[]) => jobs.map((job) => [job.dayGood, job.dayFair]);

    const ai = { profileId: id, version: 1 };
    const all = await getJobs({ q: '', src: '', page: 0, verdictsOf: { ...ai, usable: true } });
    expect(fits(all.jobs)).toEqual([
      [1, 1],
      [1, 1],
      [1, 1],
    ]);
    const matches = await getJobs({ q: '', src: '', page: 0, ai: { ...ai, rejected: false } });
    expect(fits(matches.jobs)).toEqual([
      [1, 1],
      [1, 1],
    ]);
    // a tier's own list, as a count's link opens it
    const good = await getJobs({ q: '', src: '', page: 0, ai: { ...ai, rejected: false, tier: 'good' } });
    expect([good.total, good.jobs.map((row) => row.jobId), fits(good.jobs)]).toEqual([1, [first], [[1, 0]]]);
    const fair = await getJobs({ q: '', src: '', page: 0, ai: { ...ai, rejected: false, tier: 'fair' } });
    expect([fair.total, fair.jobs.map((row) => row.jobId), fits(fair.jobs)]).toEqual([1, [second], [[0, 1]]]);
    // the filters count too
    const found = await getJobs({ q: 'Vue', src: '', page: 0, verdictsOf: { ...ai, usable: true } });
    expect(fits(found.jobs)).toEqual([[0, 1]]);
    // no verdicts asked for: none
    expect(fits((await getJobs({ q: '', src: '', page: 0 })).jobs)).toEqual([
      [0, 0],
      [0, 0],
      [0, 0],
    ]);
  });

  it("orders each day's best fit first, the days still newest first, when asked", async () => {
    const id = await saveProfile({ name: 'P', prompt: 'React', file: 'keep' });
    const profile = { id, version: 1 };
    const added = await offersRepo.ingest([
      job('justjoin', 'fair', 'React Developer', 'Acme'),
      job('justjoin', 'good', 'Vue Developer', 'Beta'),
      job('justjoin', 'unjudged', 'Angular Developer', 'Gamma'),
      job('justjoin', 'ruled-out', 'Svelte Developer', 'Delta'),
      job('justjoin', 'rejected', 'Ember Developer', 'Epsilon'),
      job('justjoin', 'day-before', 'Solid Developer', 'Zeta'),
    ]);
    const key = Object.fromEntries(added.map((row) => [row.id, row.jobKey]));
    const seenAt = (id: string, at: string) =>
      exec(sql`update public.offers set first_seen = ${at}::timestamptz where id = ${id}`);
    // the newest first by time, the best fit last; "fair" already the 5th in Warsaw (no setting: the default)
    await seenAt('rejected', '2026-10-05T12:00:00Z');
    await seenAt('ruled-out', '2026-10-05T11:00:00Z');
    await seenAt('unjudged', '2026-10-05T10:00:00Z');
    await seenAt('good', '2026-10-05T09:00:00Z');
    await seenAt('fair', '2026-10-04T22:30:00Z');
    await seenAt('day-before', '2026-10-04T21:30:00Z'); // the 4th there: the best fit of all, on the day before
    await verdictsRepo.save([
      { ...verdict(profile, key.fair, true), score: 60 },
      { ...verdict(profile, key.good, true), score: 90 },
      { ...verdict(profile, key['ruled-out'], false), score: 95 }, // rejected: after the ones not judged
      { ...verdict(profile, key.rejected, false), score: 20 },
      { ...verdict(profile, key['day-before'], true), score: 99 },
    ]);
    const ids = (page: { jobs: { id: string }[] }) => page.jobs.map((row) => row.id);

    const ai = { profileId: id, version: 1 };
    const all = await getJobs({ q: '', src: '', page: 0, byFit: true, verdictsOf: { ...ai, usable: true } });
    expect([all.byMatch, ids(all)]).toEqual([
      false,
      ['good', 'fair', 'unjudged', 'ruled-out', 'rejected', 'day-before'],
    ]);
    const matches = await getJobs({ q: '', src: '', page: 0, byFit: true, ai: { ...ai, rejected: false } });
    expect(ids(matches)).toEqual(['good', 'fair', 'day-before']);
    // a search's jobs too, by day rather than best match first
    const found = await getJobs({ q: 'developer', src: '', page: 0, byFit: true, verdictsOf: { ...ai, usable: true } });
    expect([found.byMatch, ids(found)]).toEqual([false, ids(all)]);
    // no verdicts to go by: newest first
    expect(ids(await getJobs({ q: '', src: '', page: 0, byFit: true }))).toEqual([
      'rejected',
      'ruled-out',
      'unjudged',
      'good',
      'fair',
      'day-before',
    ]);
  });

  it('marks the jobs a scrape run is still checking as matching, until judged or the run lets go', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-test');
    const id = await saveProfile({ name: 'P', prompt: 'React', file: 'keep' });
    const profile = { id, version: 1 };
    const [before] = await offersRepo.ingest([job('nofluff', '9', 'Go Developer', 'Delta')]);
    await stateRepo.lock(SCRAPE_LOCK_SECONDS);
    await scrapeRunsRepo.start('cron');
    const [first, second, third] = await threeJobs();
    await verdictsRepo.save([verdict(profile, first, true)]);

    const matching = async (usable = true) =>
      (await getJobs({ q: '', src: '', page: 0, verdictsOf: { profileId: id, version: 1, usable } })).jobs
        .filter((row) => row.matching)
        .map((row) => row.jobId)
        .sort();
    // the run's new jobs without a verdict; not the judged one, nor one from before the run (its check is over)
    expect(await matching()).toEqual([second, third]);
    expect(await matching()).not.toContain(before.jobKey);
    // a profile that can't judge, or the AI filter off: nothing is being checked
    expect(await matching(false)).toEqual([]);
    await settingsRepo.save({ ...DEFAULT_SETTINGS, aiFilter: false });
    expect(await matching()).toEqual([]);
    await settingsRepo.save(DEFAULT_SETTINGS);
    // the run's AI check is over: the ones left without a verdict aren't coming
    await stateRepo.unlock();
    expect(await matching()).toEqual([]);
    vi.unstubAllEnvs();
  });

  it('a job whose ads all have no text is never pending; one judged on its title alone waits for its ad', async () => {
    const id = await saveProfile({ name: 'P', prompt: 'React', file: 'keep' });
    const profile = { id, version: 1 };
    const [first, second, third] = await threeJobs();
    const [noAd] = await offersRepo.ingest([job('nofluff', '9', 'Go Developer', 'Delta')]);
    await detailsRepo.save([{ src: 'nofluff', id: '9', status: 'empty', description: null }]);
    expect(await countPending(profile, {})).toBe(3);
    expect((await verdictsRepo.unjudgedJobs(profile, {}, 10)).map((row) => row.jobId)).not.toContain(noAd.jobKey);

    // first: judged from its ad; second: on its title alone (before every judgment needed the ad); third: not yet
    await verdictsRepo.save([
      { ...verdict(profile, first, true), hadDescription: true },
      verdict(profile, second, false),
    ]);
    const since = new Date(Date.now() - 3_600_000).toISOString();
    const waiting = await verdictsRepo.waitingForAd(profile, since, 10);
    expect(waiting.map((row) => row.jobId).sort()).toEqual([second, third]);
    expect(waiting[0].offers).toEqual([expect.objectContaining({ src: 'justjoin' })]);
    expect(await verdictsRepo.waitingForAd(profile, '2999-01-01T00:00:00Z', 10)).toEqual([]);
  });

  it('starts one run per profile version, and gives its lock to one worker at a time', async () => {
    const id = await saveProfile({ name: 'P', prompt: 'React', file: 'keep' });
    const profile = await getProfile(id);
    if (!profile) throw new Error('no profile');
    await threeJobs();

    const run = await startRun(profile, { label: 'all offers' });
    expect(run).toMatchObject({ status: 'running', phase: 'dedup', total: 3, done: 0, lockUntil: null });
    expect(run.createdAt).toMatch(ISO);
    expect((await startRun(profile, { label: 'again' })).id).toBe(run.id); // the open one
    expect((await latestRun(id))?.id).toBe(run.id);
    expect(needsWorker(run)).toBe(true);
    // Activity's list: every profile's runs, with the profile's name and the version it is at now
    expect(await runsRepo.recent()).toEqual([
      expect.objectContaining({ id: run.id, profileName: 'P', profileVersion: 1 }),
    ]);

    const until = new Date(Date.now() + 60_000).toISOString();
    const now = new Date().toISOString();
    const workers = await Promise.all([runsRepo.takeLock(run.id, until, now), runsRepo.takeLock(run.id, until, now)]);
    expect(workers.filter(Boolean)).toHaveLength(1);
    expect(needsWorker(workers.find(Boolean) ?? null)).toBe(false);
    // the lock ran out (as the worker sees the time)
    expect(await runsRepo.takeLock(run.id, until, new Date(Date.now() + 120_000).toISOString())).not.toBeNull();

    await runsRepo.patch(run.id, { status: 'done', lockUntil: null });
    expect(await runsRepo.takeLock(run.id, until, now)).toBeNull(); // not running any more
  });

  it('starts nothing when there is nothing to judge', async () => {
    const id = await saveProfile({ name: 'P', prompt: 'React', file: 'keep' });
    const profile = await getProfile(id);
    if (!profile) throw new Error('no profile');
    const run = await startRun(profile, { label: 'today', gte: '2999-01-01T00:00:00.000Z' });
    expect(run).toMatchObject({ status: 'done', phase: 'assess', total: 0, rangeGte: '2999-01-01T00:00:00+00:00' });
    expect(run.finishedAt).toMatch(ISO);
  });

  it('keeps the ad text per offer, and finds it for many offers at once', async () => {
    const offers = Array.from({ length: 700 }, (_, index) => ({
      src: 'justjoin',
      id: `o${index}`,
      title: `Job ${index}`,
      company: 'X',
    }));
    await offersRepo.ingest(offers.map((offer) => job(offer.src, offer.id, offer.title, offer.company)));
    await detailsRepo.save(
      offers.map((offer) => ({ src: offer.src, id: offer.id, status: 'ok', description: `ad ${offer.id}` })),
    );
    await detailsRepo.save([{ src: 'justjoin', id: 'o1', status: 'empty', description: null }]); // scraped again
    const found = await detailsRepo.forOffers([...offers, { src: 'nofluff', id: 'o1', title: '', company: '' }]);
    expect(found).toHaveLength(700);
    expect(found.find((row) => row.id === 'o1')).toMatchObject({
      src: 'justjoin',
      id: 'o1',
      status: 'empty',
      description: null,
      details: null,
      complete: false,
    });
    expect(await detailsRepo.forOffers([])).toEqual([]);
  });

  it('pairs look-alike jobs first seen under so many days apart: 30 as the code before asked, 180 to find reposts', async () => {
    await offersRepo.ingest([
      job('justjoin', '1', 'Senior React Developer', 'EPAM'),
      job('nofluff', '2', 'Senior React.js Developer!', 'EPAM Systems'),
    ]);
    await exec(sql`update public.offers set first_seen = now() - interval '31 days' where src = 'nofluff'`);
    expect(await pairsRepo.candidates({ gte: null, lt: null }, 60, 30)).toEqual([]);
    expect(await pairsRepo.candidates({ gte: null, lt: null }, 60, 180)).toHaveLength(1);
    await exec(sql`update public.offers set first_seen = now() - interval '181 days' where src = 'nofluff'`);
    expect(await pairsRepo.candidates({ gte: null, lt: null }, 60, 180)).toEqual([]);
    await exec(sql`update public.offers set first_seen = now() - interval '29 days' where src = 'nofluff'`);
    expect(await pairsRepo.candidates({ gte: null, lt: null }, 60, 30)).toHaveLength(1);
    // the code before this called it with three arguments: 30 days
    const [{ n }] = await exec(sql`select count(*)::int as n from public.ai_dup_candidates(null, null, 60)`);
    expect(n).toBe(1);
  });

  it('pairs an archived job only 30+ days from the other, and never an exact repost with its earlier job', async () => {
    const [archived] = await offersRepo.ingest([
      job('justjoin', '1', 'Senior React Developer', 'EPAM'),
      job('nofluff', '2', 'Senior React.js Developer!', 'EPAM Systems'),
    ]);
    await archive(archived.jobKey);
    await exec(sql`update public.offers set first_seen = now() - interval '29 days' where src = 'justjoin'`);
    expect(await pairsRepo.candidates({ gte: null, lt: null }, 60, 180)).toEqual([]);
    // a repost of a job you archived: never merged, but its earlier job is looked for
    await exec(sql`update public.offers set first_seen = now() - interval '31 days' where src = 'justjoin'`);
    expect(await pairsRepo.candidates({ gte: null, lt: null }, 60, 180)).toHaveLength(1);

    // the same title again: a repost of its own (jw_ingest_offers), the earlier job known without the AI
    await exec(sql`truncate public.offers, public.archived_jobs cascade`);
    await offersRepo.ingest([job('justjoin', '1', 'Senior React Developer', 'EPAM')]);
    await exec(sql`update public.offers set first_seen = now() - interval '40 days'`);
    const [repost] = await offersRepo.ingest([job('nofluff', '2', 'Senior React Developer', 'EPAM')]);
    expect(repost.jobKey).toMatch(/~/);
    expect(await pairsRepo.candidates({ gte: null, lt: null }, 60, 180)).toEqual([]);
  });

  it('proposes look-alike jobs once, until the pair is decided', async () => {
    const added = await offersRepo.ingest([
      job('justjoin', '1', 'Senior React Developer', 'EPAM'),
      job('nofluff', '2', 'Senior React.js Developer!', 'EPAM Systems'),
      job('bulldog', '3', 'Accountant', 'EPAM'),
    ]);
    await exec(sql`update public.offers set first_seen = now() - interval '1 day' where src = 'nofluff'`);
    const pairs = await pairsRepo.candidates({ gte: null, lt: null }, 60, 30);
    expect(pairs).toHaveLength(1);
    const [pair] = pairs;
    const keys = added
      .filter((row) => row.src !== 'bulldog')
      .map((row) => row.jobKey)
      .sort();
    expect([pair.jobIdA, pair.jobIdB].sort()).toEqual(keys); // jobIdA < jobIdB in the database's collation, not JS's
    expect(pair.similarity).toBeGreaterThan(0.45);
    expect(pair.a.firstSeen).toMatch(ISO);

    await pairsRepo.record([
      { jobIdA: pair.jobIdA, jobIdB: pair.jobIdB, same: true, reason: 'same ad', model: 'test' },
    ]);
    await pairsRepo.record([
      { jobIdA: pair.jobIdA, jobIdB: pair.jobIdB, same: false, reason: 'changed', model: 'test' },
    ]);
    expect(await pairsRepo.candidates({ gte: null, lt: null }, 60, 30)).toEqual([]);
    const [decided] = await exec(sql`select same, reason from public.ai_dup_pairs`);
    expect(decided).toEqual({ same: false, reason: 'changed' });
  });

  it('merges two jobs you say are one: the earlier stays, the pair is decided, the later one is not sent', async () => {
    const offers = [
      job('nofluff', '1', 'Frontend Developer (React / TypeScript / AWS)', '1dea'),
      job('adzuna', '2', 'Frontend Dev, React + TS + AWS', '1dea'),
      job('justjoin', '3', 'Vue Developer', 'Beta'),
    ];
    const added = await offersRepo.ingest(offers); // not in this order
    const [older, newer, other] = offers.map((offer) => ({
      jobKey: added.find((row) => row.src === offer.src)?.jobKey ?? '',
    }));
    await exec(sql`update public.offers set first_seen = now() - interval '1 day' where src = 'nofluff'`);
    await queueRepo.enqueue(
      offers.slice(1).map((offer, i) => ({ ...offer, location: null, jobId: [newer, other][i].jobKey })),
    );

    // picked in either order, the earlier one stays
    expect(await mergeByHand(newer.jobKey, older.jobKey)).toEqual({
      kept: offers[0].title,
      merged: offers[1].title,
    });
    expect(await linksRepo.jobIdOf(newer.jobKey)).toBe(older.jobKey);
    const [pair] = await exec(sql`select key_a, key_b, same, model from public.ai_dup_pairs`);
    expect(pair).toMatchObject({ same: true, model: BY_HAND });
    expect([pair.key_a, pair.key_b].sort()).toEqual([older.jobKey, newer.jobKey].sort());
    expect((await queueRepo.list()).map((row) => row.id)).toEqual(['3']);

    // the list's ids, after the merge: one job already; a job that's gone
    await expect(mergeByHand(older.jobKey, newer.jobKey)).rejects.toThrow('one job already');
    await expect(mergeByHand(other.jobKey, '1dea|nosuchjob')).rejects.toThrow('gone');
  });

  it('leaves an archived job out of the look-alike pairs, until it is restored', async () => {
    const [archived] = await offersRepo.ingest([
      job('justjoin', '1', 'Senior React Developer', 'EPAM'),
      job('nofluff', '2', 'Senior React.js Developer!', 'EPAM Systems'),
    ]);
    await archive(archived.jobKey);
    expect(await pairsRepo.candidates({ gte: null, lt: null }, 60, 30)).toEqual([]);

    await restore(archived.jobKey);
    expect(await pairsRepo.candidates({ gte: null, lt: null }, 60, 30)).toHaveLength(1);
  });
});
