import { sql } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET as cronCall } from '@/app/api/cron/scrape/route';
import { assessJobs, assessWaiting, continueRun, latestRun, startRun } from '@/lib/ai/runs';
import * as linksRepo from '@/lib/db/repos/job-links';
import * as queueRepo from '@/lib/db/repos/notify-queue';
import { mergeNew } from '@/lib/listings/pipeline/dedup';
import { getJobs } from '@/lib/jobs';
import { PROFILE_CHANGED, WAITING_FOR_AD } from '@/lib/ai/run-state';
import { AI_RUN_LOCK_MS, SLICE_MS } from '@/lib/budgets';
import * as detailsRepo from '@/lib/db/repos/offer-details';
import * as offersRepo from '@/lib/db/repos/offers';
import * as verdictsRepo from '@/lib/db/repos/ai-verdicts';
import { getProfile, saveProfile } from '@/lib/ai/profiles';
import * as settingsRepo from '@/lib/db/repos/scrape-settings';
import { DEFAULT_SETTINGS } from '@/lib/listings/settings';
import { describeDb, exec, ISO } from './database';

// after(): kept here and run by the test, as the platform would once the answer is sent
const afterAnswer: (() => unknown)[] = [];
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => unknown) => {
    afterAnswer.push(task);
  },
}));
const runAfterAnswer = async () => {
  for (const task of afterAnswer.splice(0)) await task();
};

// One slice of an AI run (continueRun) against the database, with `fetch` stubbed: OpenAI is
// answered here, every other request (the ads' pages) fails as if the network were down, unless the
// test answers it (onOtherRequest). The jobs' ads are saved before (offer_details), unless a test says not.

const OPENAI = 'https://openai.test/v1';

type ChatBody = { response_format: { json_schema: { name: string } }; messages: { content: string }[] };

/** Called while OpenAI "thinks" (e.g. to move the clock past the slice's deadline). */
let duringCall: () => void = () => {};
/** Called for every other request (an ad's page): its answer, else it fails. */
let onOtherRequest: () => Response | undefined = () => undefined;
/** The run's lock as it stood when OpenAI was asked. */
const locksWhenAsked: (number | null)[] = [];
const asked: string[] = [];
/** what OpenAI says of every pair of jobs it's asked about */
let pairsAreSame = false;

const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url !== `${OPENAI}/chat/completions`) {
    const answer = onOtherRequest();
    if (answer) return answer;
    throw new Error(`no network in tests: ${url}`);
  }
  const [row] = await exec(
    sql`select (extract(epoch from lock_until) * 1000)::float8 as lock from public.ai_runs where status = 'running'`,
  );
  locksWhenAsked.push((row as { lock: number | null } | undefined)?.lock ?? null);
  const body = JSON.parse(init?.body as string) as ChatBody;
  const kind = body.response_format.json_schema.name;
  asked.push(kind);
  duringCall();
  const user = body.messages[1].content;
  const numbers = (label: string) =>
    [...user.matchAll(new RegExp(`### ${label} (\\d+)`, 'g'))].map((match) => Number(match[1]));
  const results =
    kind === 'assessments'
      ? numbers('OFFER').map((offer) => ({
          n: offer,
          match: offer === 1,
          score: 70,
          summary: 'ok',
          checks: [],
          bodyLeasing: offer === 2,
        }))
      : numbers('PAIR').map((pair) => ({ p: pair, same: pairsAreSame, reason: 'the same ad' }));
  return Response.json({ choices: [{ message: { content: JSON.stringify({ results }) } }] });
});

const job = (src: string, id: string, title: string, company: string) => ({
  src,
  id,
  title,
  company,
  seniority: null,
  remote: false,
  url: `https://${src}.example/${id}`,
});

const AD = 'React, TypeScript and a lot of other things this ad says about the job, long enough to be an ad.';
/** An ad page as a site the app has no reader for gives it: its <main>. */
const adPage = () => new Response(`<html><body><main><p>${AD}</p></main></body></html>`);

async function profileAndRun(jobs: ReturnType<typeof job>[], { withAds = true } = {}) {
  const added = await offersRepo.ingest(jobs);
  if (withAds) await detailsRepo.save(jobs.map((row) => ({ src: row.src, id: row.id, status: 'ok', description: AD })));
  const id = await saveProfile({ name: 'P', prompt: 'React, remote', file: 'keep' });
  const profile = await getProfile(id);
  if (!profile) throw new Error('no profile');
  const run = await startRun(profile, { label: 'all offers' });
  return { profile, run, jobIds: added.map((row) => row.jobKey) };
}

describeDb('an AI run slice (continueRun)', () => {
  beforeEach(() => {
    asked.length = 0;
    pairsAreSame = false;
    duringCall = () => {};
    onOtherRequest = () => undefined;
    locksWhenAsked.length = 0;
    fakeFetch.mockClear();
    vi.stubGlobal('fetch', fakeFetch);
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    vi.stubEnv('OPENAI_BASE_URL', OPENAI);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('checks for duplicates, recounts, assesses every job and finishes', async () => {
    const { profile, run, jobIds } = await profileAndRun([
      job('justjoin', '1', 'React Developer', 'Acme'),
      job('justjoin', '2', 'Vue Developer', 'Beta'),
      job('justjoin', '3', 'Angular Developer', 'Gamma'),
    ]);
    expect(run).toMatchObject({ status: 'running', phase: 'dedup', total: 3 });

    await continueRun(run.id);
    const after = await latestRun(profile.id);
    expect(after).toMatchObject({ status: 'done', phase: 'assess', total: 3, done: 3, error: null, lockUntil: null });
    expect(after?.finishedAt).toMatch(ISO);
    expect(asked).toEqual(['assessments']); // no look-alike pairs: no duplicate check
    expect((await verdictsRepo.forJobs(profile, jobIds)).size).toBe(3);
    // each verdict says whether it's a body leasing firm's job (offers are asked in the list's order, newest first)
    const leasing = await Promise.all(
      jobIds.map(async (jobId) => (await verdictsRepo.ofJob(profile, jobId))?.bodyLeasing),
    );
    expect(leasing.filter(Boolean)).toHaveLength(1);

    await continueRun(run.id); // finished: nobody gets its lock
    expect(asked).toEqual(['assessments']);
    expect((await latestRun(profile.id))?.finishedAt).toBe(after?.finishedAt);
  });

  it('renews its lock right before asking OpenAI, however long the ads took', async () => {
    const { profile, run } = await profileAndRun([job('acme', '1', 'React Developer', 'Acme')], { withAds: false });
    await exec(sql`update public.ai_runs set phase = 'assess' where id = ${run.id}`);
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    // the ad's page: slow
    onOtherRequest = () => {
      vi.setSystemTime(Date.now() + 100_000);
      return adPage();
    };
    await continueRun(run.id);
    expect(locksWhenAsked).toHaveLength(1);
    const lock = locksWhenAsked[0] ?? 0;
    // taken at the start (start + AI_RUN_LOCK_MS), then renewed after the ads' 100 s or more
    expect(lock).toBeGreaterThanOrEqual(start + 100_000 + AI_RUN_LOCK_MS);
    expect(await latestRun(profile.id)).toMatchObject({ status: 'done', lockUntil: null });
  });

  it("judges no job without its ad: one whose ad can't be read waits, and the run says so", async () => {
    const { profile, run, jobIds } = await profileAndRun(
      [job('justjoin', '1', 'React Developer', 'Acme'), job('justjoin', '2', 'Vue Developer', 'Beta')],
      { withAds: false },
    );
    await detailsRepo.save([{ src: 'justjoin', id: '1', status: 'ok', description: AD }]);
    await continueRun(run.id);
    expect(await latestRun(profile.id)).toMatchObject({
      status: 'done',
      total: 2,
      done: 1,
      error: `1 ${WAITING_FOR_AD}`,
      lockUntil: null,
    });
    expect(asked).toEqual(['assessments']);
    expect([...(await verdictsRepo.forJobs(profile, jobIds)).keys()]).toHaveLength(1);
  });

  it('cancels a run whose profile changed since it started', async () => {
    const { profile, run } = await profileAndRun([job('justjoin', '1', 'React Developer', 'Acme')]);
    await saveProfile({ id: profile.id, name: 'P', prompt: 'Vue, remote', file: 'keep' }); // new criteria: version 2

    await continueRun(run.id);
    const after = await latestRun(profile.id);
    expect(after).toMatchObject({ status: 'cancelled', error: PROFILE_CHANGED, lockUntil: null });
    expect(after?.finishedAt).toMatch(ISO);
    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it('pauses at the deadline, with the lock freed and the progress kept', async () => {
    const { profile, run } = await profileAndRun([
      job('justjoin', '1', 'Senior React Developer', 'EPAM'),
      job('nofluff', '2', 'Senior React.js Developer!', 'EPAM Systems'),
    ]);
    await exec(sql`update public.offers set first_seen = now() - interval '1 day' where src = 'nofluff'`);
    vi.useFakeTimers({ toFake: ['Date'] });
    // the duplicate check takes longer than the whole slice
    duringCall = () => vi.setSystemTime(Date.now() + SLICE_MS + 1);

    await continueRun(run.id);
    const after = await latestRun(profile.id);
    expect(asked).toEqual(['duplicates']);
    expect(after).toMatchObject({ status: 'running', phase: 'dedup', pairsChecked: 1, merged: 0, lockUntil: null });
    expect(after?.finishedAt).toBeNull();
  });

  it('a crash pauses the run with the error, and frees the lock for the next slice', async () => {
    const { profile, run } = await profileAndRun([job('justjoin', '1', 'React Developer', 'Acme')]);
    await exec(sql`alter function public.ai_dup_candidates rename to ai_dup_candidates_away`);
    try {
      await continueRun(run.id);
    } finally {
      await exec(sql`alter function public.ai_dup_candidates_away rename to ai_dup_candidates`);
    }
    const after = await latestRun(profile.id);
    expect(after).toMatchObject({ status: 'running', phase: 'dedup', lockUntil: null });
    expect(after?.error).toMatch(/ai_dup_candidates/);
    expect(after?.finishedAt).toBeNull();
  });
});

describeDb('Supabase Cron continues a paused AI run (no tab open)', () => {
  beforeEach(async () => {
    asked.length = 0;
    duringCall = () => {};
    onOtherRequest = () => undefined;
    locksWhenAsked.length = 0;
    afterAnswer.length = 0;
    fakeFetch.mockClear();
    vi.stubGlobal('fetch', fakeFetch);
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    vi.stubEnv('OPENAI_BASE_URL', OPENAI);
    vi.stubEnv('CRON_SECRET', 'cron-test-secret');
    // scraping paused: the call has no scrape to do, only the AI run
    await settingsRepo.save({ ...DEFAULT_SETTINGS, enabled: false });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const knock = () =>
    cronCall(
      new NextRequest('http://localhost:3000/api/cron/scrape', {
        headers: { authorization: 'Bearer cron-test-secret' },
      }),
    );

  it('after its answer, the call runs the paused run to the end', async () => {
    const { profile, run, jobIds } = await profileAndRun([
      job('justjoin', '1', 'React Developer', 'Acme'),
      job('justjoin', '2', 'Vue Developer', 'Beta'),
    ]);
    expect(run).toMatchObject({ status: 'running', lockUntil: null }); // nothing works on it: paused

    const response = await knock();
    expect(await response.json()).toEqual({ jobwatch: 'skipped', reason: 'scraping is paused in Settings' });
    expect(asked).toEqual([]); // not before the answer

    await runAfterAnswer();
    expect(await latestRun(profile.id)).toMatchObject({ status: 'done', total: 2, done: 2, lockUntil: null });
    expect(asked).toEqual(['assessments']);
    expect((await verdictsRepo.forJobs(profile, jobIds)).size).toBe(2);
  });

  it('leaves a run alone while another worker (the AI tab) holds its lock', async () => {
    const { profile, run } = await profileAndRun([job('justjoin', '1', 'React Developer', 'Acme')]);
    await exec(sql`update public.ai_runs set lock_until = now() + interval '2 minutes' where id = ${run.id}`);

    await knock();
    await runAfterAnswer();
    expect(fakeFetch).not.toHaveBeenCalled();
    expect(await latestRun(profile.id)).toMatchObject({ status: 'running', done: 0 });
  });

  it('refuses a call without the secret, and continues nothing', async () => {
    await profileAndRun([job('justjoin', '1', 'React Developer', 'Acme')]);
    const response = await cronCall(new NextRequest('http://localhost:3000/api/cron/scrape'));
    expect(response.status).toBe(401);
    expect(afterAnswer).toEqual([]);
  });
});

describeDb('jobs waiting for their ad (a scrape run, before Telegram and after)', () => {
  beforeEach(() => {
    asked.length = 0;
    pairsAreSame = false;
    duringCall = () => {};
    onOtherRequest = () => undefined;
    fakeFetch.mockClear();
    vi.stubGlobal('fetch', fakeFetch);
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    vi.stubEnv('OPENAI_BASE_URL', OPENAI);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("a new job whose ad can't be read isn't judged; a later run judges it once the ad comes in", async () => {
    const { profile, jobIds } = await profileAndRun([job('acme', '1', 'React Developer', 'Acme')], { withAds: false });
    const [jobId] = jobIds;
    const later = Date.now() + 60_000;

    // before Telegram: the ad's page is down, so no verdict and no AI call
    const before = await assessJobs(profile, [jobId], later);
    expect(before.verdicts.size).toBe(0);
    expect(asked).toEqual([]);
    expect(await assessWaiting(profile, later)).toEqual({ judged: 0, error: null });
    expect(asked).toEqual([]);

    // a run after: the page answers, the job is judged from its ad
    onOtherRequest = adPage;
    expect(await assessWaiting(profile, later)).toEqual({ judged: 1, error: null });
    expect(asked).toEqual(['assessments']);
    expect(await verdictsRepo.ofJob(profile, jobId)).toMatchObject({ score: 70, hadDescription: true });
    // judged from its ad: it waits no more
    expect(await assessWaiting(profile, later)).toEqual({ judged: 0, error: null });
    expect(asked).toEqual(['assessments']);
  });

  it('a verdict on the title alone is made again from the ad; an ad known to have no text is never read again', async () => {
    const { profile, jobIds } = await profileAndRun(
      [job('justjoin', '1', 'React Developer', 'Acme'), job('nofluff', '2', 'Vue Developer', 'Beta')],
      { withAds: false },
    );
    await detailsRepo.save([
      { src: 'justjoin', id: '1', status: 'ok', description: AD },
      { src: 'nofluff', id: '2', status: 'empty', description: null },
    ]);
    const titleOnly = {
      match: false,
      score: 10,
      summary: 'title',
      checks: [],
      hadDescription: false,
      bodyLeasing: false,
    };
    await verdictsRepo.save(
      jobIds.map((jobId) => ({ profileId: profile.id, version: profile.version, jobId, ...titleOnly })),
    );
    expect(await assessWaiting(profile, Date.now() + 60_000)).toEqual({ judged: 1, error: null });
    expect(fakeFetch).toHaveBeenCalledOnce(); // OpenAI's call: no ad read
    const fits = await Promise.all(jobIds.map((jobId) => verdictsRepo.ofJob(profile, jobId)));
    expect(fits.map((fit) => [fit?.score, fit?.hadDescription])).toEqual([
      [70, true],
      [10, false],
    ]);
  });
  it("a scrape run's duplicate check merges a new look-alike into the known job, and doesn't send it", async () => {
    const offers = [
      job('justjoin', '1', 'Senior React Developer', 'EPAM'),
      job('nofluff', '2', 'Senior React.js Developer!', 'EPAM Systems'),
    ];
    const added = await offersRepo.ingest(offers); // not in this order
    const [known, lookAlike] = offers.map((offer) => ({
      jobKey: added.find((row) => row.src === offer.src)?.jobKey ?? '',
    }));
    await exec(sql`update public.offers set first_seen = now() - interval '1 day' where src = 'justjoin'`);
    await queueRepo.enqueue([{ ...offers[1], location: null, jobId: lookAlike.jobKey }]);
    pairsAreSame = true;

    // the AI filter off: no OpenAI
    expect(await mergeNew({ aiFilter: false }, Date.now() + 60_000)).toEqual({ merged: 0, error: null });
    expect(asked).toEqual([]);

    expect(await mergeNew({ aiFilter: true }, Date.now() + 60_000)).toEqual({ merged: 1, error: null });
    expect(asked).toHaveLength(1);
    expect(await linksRepo.jobIdOf(lookAlike.jobKey)).toBe(known.jobKey);
    expect(await queueRepo.size()).toBe(0);

    // decided: not asked again
    expect(await mergeNew({ aiFilter: true }, Date.now() + 60_000)).toEqual({ merged: 0, error: null });
    expect(asked).toHaveLength(1);
  });

  it("a pair called not the same before the new job's ad was read is asked again once it is", async () => {
    // Luxoft's ad is read; Luxoft DXC's, seen on another board this run, isn't yet when the run asks
    const offers = [
      job('linkedin', '1', 'Senior React developer', 'Luxoft'),
      job('bulldog', '2', 'Senior React developer', 'Luxoft DXC'),
    ];
    const added = await offersRepo.ingest(offers);
    const [known, fresh] = offers.map((offer) => added.find((row) => row.src === offer.src)?.jobKey ?? '');
    await exec(sql`update public.offers set first_seen = now() - interval '1 day' where src = 'linkedin'`);
    await detailsRepo.save([{ src: 'linkedin', id: '1', status: 'ok', description: AD }]);

    expect(await mergeNew({ aiFilter: true }, Date.now() + 60_000)).toEqual({ merged: 0, error: null });
    expect(asked).toEqual(['duplicates']);
    // still no ad: not asked again
    expect(await mergeNew({ aiFilter: true }, Date.now() + 60_000)).toEqual({ merged: 0, error: null });
    expect(asked).toHaveLength(1);

    // the ad is read, and this time the AI sees it's the same job
    await detailsRepo.save([{ src: 'bulldog', id: '2', status: 'ok', description: AD }]);
    pairsAreSame = true;
    expect(await mergeNew({ aiFilter: true }, Date.now() + 60_000)).toEqual({ merged: 1, error: null });
    expect(asked).toHaveLength(2);
    expect(await linksRepo.jobIdOf(fresh)).toBe(known);
  });

  it('a pair called not the same with both ads is decided for good', async () => {
    const offers = [
      job('linkedin', '1', 'Senior React developer', 'Luxoft'),
      job('bulldog', '2', 'Senior React developer', 'Luxoft DXC'),
    ];
    await offersRepo.ingest(offers);
    await exec(sql`update public.offers set first_seen = now() - interval '1 day' where src = 'linkedin'`);
    await detailsRepo.save(offers.map((row) => ({ src: row.src, id: row.id, status: 'ok' as const, description: AD })));

    expect(await mergeNew({ aiFilter: true }, Date.now() + 60_000)).toEqual({ merged: 0, error: null });
    // an ad read again (another offer of the job, or the same one later) changes nothing
    await detailsRepo.save([{ src: 'bulldog', id: '2', status: 'ok', description: `${AD} Updated.` }]);
    expect(await mergeNew({ aiFilter: true }, Date.now() + 60_000)).toEqual({ merged: 0, error: null });
    expect(asked).toEqual(['duplicates']);
  });

  it("a reworded repost, 30+ days after its earlier job: not merged, the list's row points at that job", async () => {
    const offers = [
      job('justjoin', '1', 'Middle Full-Stack Developer (Node.js/ Python, React)', 'Exadel'),
      job('linkedin', '2', 'Middle Full-Stack Software Engineer (Node.js/ Python, React)', 'Exadel'),
    ];
    const added = await offersRepo.ingest(offers); // not in this order
    const [earlier, repost] = offers.map((offer) => added.find((row) => row.src === offer.src)?.jobKey ?? '');
    await exec(sql`update public.offers set first_seen = now() - interval '40 days' where src = 'justjoin'`);
    await queueRepo.enqueue([{ ...offers[1], location: null, jobId: repost }]);
    pairsAreSame = true;

    expect(await mergeNew({ aiFilter: true }, Date.now() + 60_000)).toEqual({ merged: 0, error: null });
    expect(asked).toEqual(['duplicates']);
    expect(await linksRepo.jobIdOf(repost)).toBe(repost);
    expect(await queueRepo.size()).toBe(1); // a repost is news
    const [pair] = await exec(sql`select same from public.ai_dup_pairs`);
    expect(pair).toEqual({ same: true });

    const { jobs } = await getJobs({ q: '', src: '', page: 0 });
    expect(jobs.map((row) => [row.jobId, row.repostOf?.jobId])).toEqual([
      [repost, earlier],
      [earlier, undefined],
    ]);
    expect(jobs[0].repostOf).toMatchObject({ title: offers[0].title, src: 'justjoin', id: '1', appliedAt: null });
  });
});
