import 'server-only';
import { checkingSince, isMatching } from './ai/matching';
import type { DateFilter } from './dates';
import { adsWords, type JobDetails } from './ads/details';
import * as detailsRepo from './db/repos/offer-details';
import * as offersRepo from './db/repos/offers';
import { jobsPaying } from './db/repos/offer-pay';
import * as repostsRepo from './db/repos/reposts';
import * as searchRepo from './db/repos/offer-search';
import * as runsRepo from './db/repos/scrape-runs';
import * as settingsRepo from './db/repos/scrape-settings';
import * as stateRepo from './db/repos/scrape-state';
import { first } from './db/rows';
import { env } from './env';
import type { AiVerdictRow } from './db/schema';
import type { ScoredTier } from './shared/fit';
import { payOf, type Pay } from './shared/format';
import { rank, snippetOf, type Marks, type Snippet } from './shared/search';
import { appZone } from './time-zone';
import type { Level } from './shared/seniority';

/**
 * A job as the lists show it: its earliest offer (a board's own over an aggregator's), every board's offer, when you applied, whether it
 * came in with the latest scrape run that brought new jobs (`isNew`), whether you opened it before
 * (`seen`), whether you archived it (`archived`), how many the list has on its day, every page's
 * (`dayCount`, in the app's time zone) and how many of those are good and fair fits (`dayGood`,
 * `dayFair`, lib/shared/fit.ts; none without verdicts); the active profile's verdict, if it judged it, or whether the AI
 * is matching it right now (`matching`, lib/ai/matching.ts); where the search matched its title and
 * company (`marks`), when there's a search, and, searching everything, a piece of the note or the ad where
 * it matched there (`snippet`); what a board said about it besides (`details`: salary,
 * contract, work mode, where), from the first of its offers whose ad was read; for a repost, the job it was
 * posted as before (`repostOf`, lib/db/repos/reposts.ts).
 */
export type ListedJob = offersRepo.Job & {
  isNew: boolean;
  seen: boolean;
  archived: boolean;
  dayCount: number;
  dayGood: number;
  dayFair: number;
  /** your applications at its company (this job's too), the latest first */
  companyApplied: offersRepo.AppliedThere[];
  marks?: Marks;
  snippet?: Snippet;
  matching?: boolean;
  ai?: Pick<AiVerdictRow, 'match' | 'score' | 'summary' | 'checks' | 'hadDescription' | 'bodyLeasing'> & {
    salary?: Pay | null;
  };
  details?: JobDetails;
  repostOf?: repostsRepo.RepostOf;
};

export const PAGE_SIZE = 50;

type Query = { q: string; src: string; page: number } & DateFilter & {
    /** only the jobs of these levels (?level=, lib/shared/seniority.ts); none: any */
    levels?: readonly Level[];
    /** only the jobs that pay at least this, PLN a month (?salary=, lib/shared/salary.ts); 0 or none: any */
    minSalary?: number;
    /** the search reads everything: your note and the ads (the text, salary, contract, skills…) too (?in=all) */
    everything?: boolean;
    /** only the jobs the latest scrape run that brought new jobs brought (?new=1) */
    latest?: boolean;
    /** the archived jobs instead of the others (?archived=1) */
    archived?: boolean;
    /** a search's jobs newest first rather than best match first (?order=new) */
    byDate?: boolean;
    /** by day still, each day's best fit first (?order=fit), a search's too */
    byFit?: boolean;
    /** ?fit=: the jobs this profile version judged, its matches (with `tier`, only its good or fair ones) or the rejected ones */
    ai?: { profileId: string; version: number; rejected: boolean; tier?: ScoredTier };
    /**
     * every job, each with this profile version's verdict when it has one; `usable`: the profile can judge
     * (lib/ai/profiles.ts isUsable), so a job the scrape is checking with it is `matching`; `minFit`: the
     * ones it rejected or scored under this (%) left out (the setting)
     */
    verdictsOf?: { profileId: string; version: number; usable: boolean; minFit?: number };
  };

/**
 * One page of the list, how many match in all, how many of those are new (`newCount`), when the
 * run that brought them ran (`latest`; null: no run in the log added offers), how many jobs
 * these filters find among the archived ones (`archivedCount`), how many it left out for their fit
 * (`hiddenCount`, verdictsOf's minFit), and whether it's a search's, best match first (`byMatch`) rather
 * than by day (newest first, or each day's best fit first).
 */
export type JobPage = {
  byMatch: boolean;
  jobs: ListedJob[];
  total: number;
  newCount: number;
  archivedCount: number;
  hiddenCount: number;
  latest: offersRepo.RunWindow | null;
};

export async function getJobs(opts: Query): Promise<JobPage> {
  // "today", "last 7 days", the day counts: days there
  const [zone, latest] = await Promise.all([appZone(), runsRepo.latestWithNewJobs()]);
  if (opts.latest && !latest)
    return { byMatch: false, jobs: [], total: 0, newCount: 0, archivedCount: 0, hiddenCount: 0, latest };
  const asked = {
    src: opts.src,
    levels: opts.levels,
    ...zone.resolveRange(opts),
    ...(opts.latest && latest ? { newIn: latest } : {}),
  };
  const narrowed = opts.minSalary
    ? { ...asked, only: await jobsPaying(asked, opts.minSalary, opts.ai ?? opts.verdictsOf) }
    : asked;
  // a search: the jobs the rest of the filter leaves, ranked here (lib/shared/search.ts), the list
  // then only those, in that order
  const searched = opts.q ? await (opts.everything ? searchableAll(narrowed) : searchRepo.searchable(narrowed)) : [];
  const found = opts.q ? rank(searched, opts.q) : null;
  const texts = new Map(opts.everything ? searched.map((job) => [job.jobId, job]) : []);
  const filter = {
    ...narrowed,
    archived: opts.archived,
    byFit: opts.byFit,
    ...(found && { ranked: found.ids, byDate: opts.byDate }),
  };
  const marked = (job: ListedJob): ListedJob => {
    if (!found) return job;
    const marks = found.marks.get(job.jobId);
    const text = texts.get(job.jobId);
    const snippet = text && snippetOf(text, marks);
    return { ...job, marks, ...(snippet && { snippet }) };
  };
  const byMatch = Boolean(found) && !opts.byDate && !opts.byFit;
  if (!opts.ai) {
    const verdictsOf = opts.verdictsOf && {
      profileId: opts.verdictsOf.profileId,
      version: opts.verdictsOf.version,
      minFit: opts.verdictsOf.minFit,
    };
    const [{ rows, ...numbers }, since] = await Promise.all([
      offersRepo.pageOfJobs(filter, opts.page, PAGE_SIZE, zone.tz, latest, verdictsOf),
      opts.verdictsOf?.usable ? matchingSince() : null,
    ]);
    const matched = (job: ListedJob): ListedJob => (isMatching(job, since) ? { ...job, matching: true } : job);
    const jobs = rows.map(withVerdict).map(matched).map(marked);
    return { byMatch, jobs: await withMore(jobs), ...numbers, latest };
  }
  const { profileId, version, rejected, tier } = opts.ai;
  const verdicts = { profileId, version, match: !rejected, tier };
  const { rows, ...numbers } = await offersRepo.pageOfJudgedJobs(
    filter,
    opts.page,
    PAGE_SIZE,
    zone.tz,
    verdicts,
    latest,
  );
  return { byMatch, jobs: await withMore(rows.map(withVerdict).map(marked)), ...numbers, latest };
}

/** The jobs as a search of everything reads them: the note, then each ad's details and text (lib/ads/details.ts). */
async function searchableAll(filter: Parameters<typeof searchRepo.searchableAll>[0]) {
  const rows = await searchRepo.searchableAll(filter);
  return rows.map(({ ads, ...job }) => ({
    ...job,
    more: adsWords((ads ?? []).map((ad) => ({ details: ad.details, text: ad.description }))),
  }));
}

/** Each job with its details (withDetails) and, a repost, its earlier job. */
async function withMore(jobs: ListedJob[]): Promise<ListedJob[]> {
  const [detailed, reposts] = await Promise.all([withDetails(jobs), repostsRepo.withReposts(jobs)]);
  return detailed.map((job, i) => ({ ...job, ...(reposts[i].repostOf && { repostOf: reposts[i].repostOf }) }));
}

/** Each job with what a board said about it besides the text: its first offer (as listed) with any. */
async function withDetails(jobs: ListedJob[]): Promise<ListedJob[]> {
  const rows = await detailsRepo.detailsOf(jobs.flatMap((job) => job.offers));
  const known = new Map(rows.map((row) => [`${row.src}\u0001${row.id}`, row.details]));
  return jobs.map((job) => {
    const details = job.offers
      .map((offer) => known.get(`${offer.src}\u0001${offer.id}`))
      .find((found) => found && Object.keys(found).length > 0);
    return details ? { ...job, details } : job;
  });
}

/** Since when the jobs without a verdict are being matched (lib/ai/matching.ts); null: none are. */
async function matchingSince(): Promise<string | null> {
  const [settings, state, runs] = await Promise.all([settingsRepo.get(), stateRepo.get(), runsRepo.list(1)]);
  return checkingSince({
    aiOn: settings.aiFilter && Boolean(env.OPENAI_API_KEY),
    lockedUntil: state.lockedUntil,
    run: first(runs),
    now: Date.now(),
  });
}

type Verdict = Omit<NonNullable<ListedJob['ai']>, 'salary'> &
  Pick<AiVerdictRow, 'salaryMin' | 'salaryMax' | 'salaryStated'>;
type Nullable<T> = { [K in keyof T]: T[K] | null };
/** A row's verdict fields as `ai`; a job not judged (a left join's nulls, or none asked for) has none. */
function withVerdict<Row extends Omit<ListedJob, 'ai'>>(
  row: Row & Partial<Nullable<Verdict>>,
): Omit<Row, keyof Verdict> & Pick<ListedJob, 'ai'> {
  const { match, score, summary, checks, hadDescription, bodyLeasing, salaryMin, salaryMax, salaryStated, ...job } =
    row;
  if (match == null || score == null) return job;
  return {
    ...job,
    ai: {
      match,
      score,
      summary: summary ?? null,
      checks: checks ?? [],
      hadDescription: Boolean(hadDescription),
      bodyLeasing: bodyLeasing ?? null,
      salary: payOf({ salaryMin: salaryMin ?? null, salaryMax: salaryMax ?? null, salaryStated: salaryStated ?? null }),
    },
  };
}

/** Jobs in the database (each once), ignoring every filter. */
export const getTotalCount = () => offersRepo.countJobs();
