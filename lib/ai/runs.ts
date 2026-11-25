import 'server-only';
import {
  isOver,
  started,
  stillToAssess,
  transition,
  type BatchResult,
  type SliceEvent,
  type SliceState,
} from './run-state';
import { isPaused } from './run-view';
import { AI_RUN_LOCK_MS, SLICE_MS } from '../budgets';
import * as detailsRepo from '../db/repos/offer-details';
import * as offersRepo from '../db/repos/offers';
import * as runsRepo from '../db/repos/ai-runs';
import * as verdictsRepo from '../db/repos/ai-verdicts';
import { mergeDuplicatesRound } from './merge-duplicates';
import { assessOffers, type OfferForAi } from './openai';
import { getProfile, type Profile, type ProfileWithFile } from './profiles';
import { adForAi, scrapeOffer } from '../ads';
import type { ReadOptions } from '../ads/details';
import { hasAny } from '../application-details';
import { log } from '../log';
import { message } from '../shared/errors';
import { mapLimit } from '../shared/map-limit';

// Manual AI runs: "check every offer in this date range that this profile hasn't judged yet".
// Phase 1 asks the AI about likely duplicates in the range (low effort) and merges them;
// phase 2 assesses each remaining job against the profile (high effort). Verdicts are stored per
// profile version and per job, so a second "today" run only sends what's new.
//
// The work happens in after() on the server, in slices of a few minutes (a platform limit),
// under a lock. The next slice is started by whatever comes first: Supabase Cron's next call
// (/api/cron/scrape, after its scrape: continueWaitingRuns) or Settings → AI filter, which starts
// one on every load, and every 4 s while a run is open. The lock makes sure only one of them works on a run.
// What a slice does next is decided by the state machine in lib/ai/run-state.ts.

export type AiRun = runsRepo.Run;
export type Range = { gte?: string; lt?: string; label: string };
type Pending = Omit<offersRepo.Job, 'appliedAt' | 'status'>;

const BATCH = 4; // offers per OpenAI call (each carries a full ad)
const PARALLEL = 3; // calls at once
const ADS_PARALLEL = 4; // a batch's jobs whose ads are fetched at once
const NO_AD = 'No ad text to judge it on: the AI judges a job only from its ad.';
/**
 * A scrape run's ad reads: LinkedIn's batch is mostly spent on its pages by then (lib/pace.ts), so an ad it
 * won't give comes through ScrapingAnt, one try (the run's time, lib/budgets.ts; the next run tries again).
 * Some twenty new jobs a day, each read once. Not an AI run's over a range: that could be hundreds.
 */
const SCRAPE_RUN_READS: ReadOptions = { viaScrapingAnt: true, scrapingAntTries: 1 };

// ---- reads -----------------------------------------------------------------------------

export const latestRun = (profileId: string) => runsRepo.latest(profileId);

type ProfileVersion = Pick<Profile, 'id' | 'version'>;

/** How many jobs in the range this profile version hasn't judged yet. */
export const countPending = (profile: ProfileVersion, range: { gte?: string | null; lt?: string | null }) =>
  verdictsRepo.countUnjudged(profile, range);

export const rangeStats = (profile: ProfileVersion, range: { gte?: string; lt?: string }) =>
  verdictsRepo.rangeStats(profile, range);

/** Open and paused (no slice working on it): the next slice is due. */
export const needsWorker = (run: AiRun | null) => Boolean(run && isPaused(run, Date.now()));

// ---- start -----------------------------------------------------------------------------

/** One open run per profile; asking again while one runs returns that one. */
export async function startRun(profile: Profile, range: Range): Promise<AiRun> {
  const open = await latestRun(profile.id);
  if (open?.status === 'running' && open.version === profile.version) return open;

  const total = await countPending(profile, range);
  return runsRepo.insert({
    profileId: profile.id,
    version: profile.version,
    label: range.label,
    rangeGte: range.gte ?? null,
    rangeLt: range.lt ?? null,
    total,
    status: total ? 'running' : 'done',
    finishedAt: total ? null : new Date().toISOString(),
    phase: total ? 'dedup' : 'assess',
  });
}

// ---- worker ----------------------------------------------------------------------------

const takeLock = (runId: string) =>
  runsRepo.takeLock(runId, new Date(Date.now() + AI_RUN_LOCK_MS).toISOString(), new Date().toISOString());

/** The worker's lock, extended from now (right before an OpenAI call, which can take its whole timeout). */
const renewLock = async (runId: string) => {
  await runsRepo.patch(runId, { lockUntil: new Date(Date.now() + AI_RUN_LOCK_MS).toISOString() }, runsRepo.isRunning);
};

const pendingRows = (run: AiRun, limit: number): Promise<Pending[]> =>
  verdictsRepo.unjudgedJobs({ id: run.profileId, version: run.version }, { gte: run.rangeGte, lt: run.rangeLt }, limit);

/**
 * Ad text for each job, by job id: cached in offer_details, else scraped from its offers (earliest
 * first, aggregators last; a job's offers one after another, a few jobs at once).
 */
async function descriptions(jobs: Pending[], read?: ReadOptions): Promise<Map<string, string | null>> {
  const offers = jobs.flatMap((job) => job.offers);
  const cached = new Map<string, detailsRepo.Details>();
  for (const details of await detailsRepo.forOffers(offers)) cached.set(`${details.src}\u0001${details.id}`, details);

  const out = new Map<string, string | null>();
  const toStore: detailsRepo.Details[] = [];
  await mapLimit(jobs, ADS_PARALLEL, async (job) => {
    let text: string | null = null;
    for (const offer of job.offers) {
      const hit = cached.get(`${offer.src}\u0001${offer.id}`);
      if (hit) {
        if (hit.status === 'ok' && hit.description) {
          text = adForAi(hit.description); // the window's is complete
          break;
        }
        continue; // known to have no ad text
      }
      try {
        const scraped = await scrapeOffer(offer, read);
        toStore.push({
          src: offer.src,
          id: offer.id,
          description: scraped.status === 'ok' ? scraped.text : null,
          status: scraped.status,
          details: hasAny(scraped.details) ? scraped.details : null,
        });
        if (scraped.status === 'ok') {
          text = scraped.text;
          break;
        }
      } catch {
        // network / HTTP error: not stored, so a later run tries again
      }
    }
    out.set(job.jobId, text);
  });
  await detailsRepo.save(toStore).catch((error: unknown) => {
    log.warn('AI run: caching ad texts failed', { offers: toStore.length, error });
  });
  return out;
}

/**
 * Judges the batch's jobs whose ad could be read; the rest wait for it (`waiting`), never judged on
 * their title alone. `beforeAsk`: right before the OpenAI call (an AI run renews its lock there).
 */
async function assessBatch(
  profile: ProfileWithFile,
  batch: Pending[],
  beforeAsk?: () => Promise<void>,
  read?: ReadOptions,
) {
  const texts = await descriptions(batch, read);
  const readable = batch.flatMap((job) => {
    const description = texts.get(job.jobId);
    return description ? [{ job, description }] : [];
  });
  const waiting = batch.filter((job) => !texts.get(job.jobId)).map((job) => job.jobId);
  if (!readable.length) return { saved: 0, answered: new Set<string>(), waiting };
  const file = profile.fileName && profile.fileText ? { name: profile.fileName, text: profile.fileText } : null;
  const input: OfferForAi[] = readable.map(({ job, description }, i) => ({
    n: i + 1,
    title: job.title,
    company: job.company,
    seniority: job.seniority,
    remote: job.remote,
    description,
  }));
  await beforeAsk?.();
  const assessments = await assessOffers(profile.prompt, file, input);
  const rows = assessments.map((assessment) => ({
    profileId: profile.id,
    version: profile.version,
    jobId: readable[assessment.n - 1].job.jobId,
    match: assessment.match,
    score: assessment.score,
    summary: assessment.summary,
    checks: assessment.checks,
    hadDescription: true,
    bodyLeasing: assessment.bodyLeasing,
  }));
  await verdictsRepo.save(rows);
  return { saved: rows.length, answered: new Set(rows.map((row) => row.jobId)), waiting };
}

/**
 * One job judged on its own (an application's window asks for it): with the ad text given, not
 * scraped. The verdict is kept like a run's; null if the AI left it out of its answer. Without an ad
 * text it throws: no job is judged on its title alone.
 */
export async function assessOne(
  profile: ProfileWithFile,
  jobId: string,
  offer: Omit<OfferForAi, 'n' | 'description'> & { description: string | null },
): Promise<verdictsRepo.Fit | null> {
  const { description } = offer;
  if (!description) throw new Error(NO_AD);
  const file = profile.fileName && profile.fileText ? { name: profile.fileName, text: profile.fileText } : null;
  const assessment = (await assessOffers(profile.prompt, file, [{ n: 1, ...offer, description }])).at(0);
  if (!assessment) return null;
  const fit = {
    match: assessment.match,
    score: assessment.score,
    summary: assessment.summary,
    checks: assessment.checks,
    hadDescription: true,
    bodyLeasing: assessment.bodyLeasing,
  };
  await verdictsRepo.save([{ profileId: profile.id, version: profile.version, jobId, ...fit }]);
  return fit;
}

// ---- new offers, before Telegram --------------------------------------------------------

export type Verdict = verdictsRepo.Verdict;

/** Verdicts this profile version already has for these jobs. */
const verdictsFor = (profile: ProfileVersion, jobIds: string[]) => verdictsRepo.forJobs(profile, jobIds);

/**
 * The jobs judged, a few batches at once, until they're done or the deadline (no new round after it:
 * a batch can take up to two minutes). Those whose ad can't be read yet wait for it. Answers how many
 * were judged and the last error. A scrape run's: its ads read as SCRAPE_RUN_READS.
 */
async function assessRounds(profile: ProfileWithFile, jobs: Pending[], deadline: number) {
  let judged = 0;
  let error: string | null = null;
  for (let i = 0; i < jobs.length && Date.now() < deadline; i += BATCH * PARALLEL) {
    const round = jobs.slice(i, i + BATCH * PARALLEL);
    const batches = Array.from({ length: Math.ceil(round.length / BATCH) }, (_, index) =>
      round.slice(index * BATCH, index * BATCH + BATCH),
    );
    const settled = batches.map((batch) => assessBatch(profile, batch, undefined, SCRAPE_RUN_READS));
    for (const result of await Promise.allSettled(settled)) {
      if (result.status === 'rejected') error = message(result.reason);
      else judged += result.value.saved;
    }
  }
  return { judged, error };
}

/**
 * The verdicts for these jobs, assessing the ones this profile hasn't judged yet. No run and no
 * browser tab needed; stops starting new batches at the deadline, so whatever is left gets its
 * turn next time. A job whose ad can't be read yet stays without a verdict (assessWaiting judges
 * it once it can).
 */
export async function assessJobs(profile: ProfileWithFile, jobIds: string[], deadline: number) {
  const verdicts = await verdictsFor(profile, jobIds);
  const missing = jobIds.filter((jobId) => !verdicts.has(jobId));
  let error: string | null = null;
  if (missing.length) {
    // one row per job, with all its offers (the ad may be on any)
    ({ error } = await assessRounds(profile, await offersRepo.jobsById(missing.slice(0, 120)), deadline));
    for (const [jobId, verdict] of await verdictsFor(profile, missing)) verdicts.set(jobId, verdict);
  }
  return { verdicts, error };
}

/** How far back a scrape run looks for jobs waiting for their ad. */
const WAITING_DAYS = 7;
/** Jobs a scrape run looks at for that: a round's worth, the newest first. */
const WAITING_PER_RUN = BATCH * PARALLEL;

/**
 * The jobs of the last WAITING_DAYS whose ad couldn't be read when they were new (or that were judged
 * on their title alone, before every judgment needed the ad): their ads are tried again, and the
 * ones read are judged. Their offers known to have no ad text aren't read again (offer_details).
 */
export async function assessWaiting(profile: ProfileWithFile, deadline: number) {
  const since = new Date(Date.now() - WAITING_DAYS * 86_400_000).toISOString();
  const jobs = await verdictsRepo.waitingForAd(profile, since, WAITING_PER_RUN);
  return assessRounds(profile, jobs, deadline);
}

/** What one slice works with, besides its state. */
type Slice = {
  run: AiRun;
  profile: ProfileWithFile;
  range: { gte: string | null; lt: string | null };
  deadline: number;
  /** duplicate pairs already sent in this slice, so a stale read can't loop */
  asked: Set<string>;
};

/** Writes what the state says to write on entering it. */
const save = async (runId: string, state: SliceState) => {
  if (state.save) await runsRepo.patch(runId, state.save);
};

/** Does the step the state names; answers with what happened. */
async function perform(state: SliceState, slice: Slice): Promise<SliceEvent> {
  const { run, range } = slice;
  switch (state.step) {
    case 'dedup': {
      if (Date.now() >= slice.deadline) return { type: 'outOfTime' };
      const round = await mergeDuplicatesRound(range, slice.asked);
      if (round.error) log.warn('AI run: duplicate check failed', { runId: run.id, error: round.error });
      return { type: 'dedupRound', ...round, at: Date.now() };
    }
    case 'recount':
      return { type: 'recounted', pending: await countPending({ id: run.profileId, version: run.version }, range) };
    case 'assess': {
      if (Date.now() >= slice.deadline) return { type: 'outOfTime' };
      // the ones waiting for their ad are read again too, and left out
      const pending = stillToAssess(state, await pendingRows(run, BATCH * PARALLEL + 20 + state.waiting.size));
      if (!pending.length) return { type: 'nothingLeft', at: Date.now() };
      const batches: Pending[][] = [];
      for (let i = 0; i < Math.min(pending.length, BATCH * PARALLEL); i += BATCH)
        batches.push(pending.slice(i, i + BATCH));

      const settled = await Promise.allSettled(
        batches.map((batch) => assessBatch(slice.profile, batch, () => renewLock(run.id))),
      );
      const results = settled.map((outcome, i): BatchResult => {
        const jobs = batches[i].map((job) => job.jobId);
        if (outcome.status === 'fulfilled')
          return {
            jobs,
            answered: [...outcome.value.answered],
            saved: outcome.value.saved,
            waiting: outcome.value.waiting,
          };
        const error = message(outcome.reason);
        log.warn('AI run: batch failed', { runId: run.id, jobs: jobs.length, error: outcome.reason });
        return { jobs, error };
      });
      return { type: 'assessRound', batches: results, at: Date.now() };
    }
    case 'checkProfile':
    case 'paused':
    case 'finished':
      throw new Error(`AI run: no step to perform in "${state.step}".`);
  }
}

/**
 * Processes one slice of a run. Safe to call often: only one caller gets the lock. Takes the lock
 * (that loads the run), then: the next step from the state machine, do it, save, until the slice
 * is over. `deadline`: no new round starts after it (by default SLICE_MS from now; the cron passes
 * SLICE_MS from its own start, since its scrape came first).
 */
export async function continueRun(runId: string, deadline = Date.now() + SLICE_MS): Promise<boolean> {
  // it runs in after(): nobody waits for it to throw (the database down before the lock, say)
  return runSlice(runId, deadline).catch((error: unknown) => {
    log.error('AI run: slice failed to start', { runId, error });
    return false;
  });
}

/** One slice; false if another worker had the lock. */
async function runSlice(runId: string, deadline: number): Promise<boolean> {
  const run = await takeLock(runId);
  if (!run) return false;

  const profile = await getProfile(run.profileId);
  let state = transition(started(run), {
    type: 'profileLoaded',
    current: profile?.version === run.version,
    at: Date.now(),
  });
  if (!profile || isOver(state)) {
    await save(run.id, state);
    return true;
  }

  const slice: Slice = {
    run,
    profile,
    range: { gte: run.rangeGte, lt: run.rangeLt },
    deadline,
    asked: new Set(),
  };
  try {
    while (!isOver(state)) {
      const next = transition(state, await perform(state, slice));
      await save(run.id, next);
      state = next;
    }
  } catch (error) {
    // `state` is the last one saved: the crash frees the lock from there, and the next slice continues
    log.error('AI run: slice crashed', { runId: run.id, step: state.step, error });
    await save(run.id, transition(state, { type: 'crashed', error: message(error) })).catch((failure: unknown) => {
      log.error('AI run: saving the crash failed', { runId: run.id, error: failure });
    });
  }
  return true;
}

/**
 * Every open run that no slice is working on, one after the other, until `deadline` (Supabase
 * Cron's call: a run goes on without Settings open). A run another worker holds is left to it;
 * one whose profile changed is cancelled by its slice without asking the AI. Answers how many it
 * worked on (got the lock of).
 */
export async function continueWaitingRuns(deadline: number): Promise<number> {
  let continued = 0;
  for (const { id } of await runsRepo.waiting(new Date().toISOString())) {
    if (Date.now() >= deadline) break;
    if (await continueRun(id, deadline)) continued++;
  }
  return continued;
}
