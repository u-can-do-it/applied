import 'server-only';
import { sql } from 'drizzle-orm';
import { db } from '../client';
import { aiDupPairs, type AiDupPairRow } from '../schema';

// Pairs of jobs that look alike, and what the AI said about each pair (so none is asked twice).

/** A row of public.ai_dup_candidates, as the function names its columns. */
type CandidateRow = {
  key_a: string;
  key_b: string;
  sim: number;
  a_title: string;
  a_company: string | null;
  a_seniority: string | null;
  a_remote: boolean | null;
  a_src: string;
  a_first_seen: string;
  a_excerpt: string | null;
  b_title: string;
  b_company: string | null;
  b_seniority: string | null;
  b_remote: boolean | null;
  b_src: string;
  b_first_seen: string;
  b_excerpt: string | null;
};

/** One job of a pair: its earliest offer, and the start of an ad text. */
export type CandidateJob = {
  title: string;
  company: string | null;
  seniority: string | null;
  remote: boolean | null;
  src: string;
  firstSeen: string;
  excerpt: string | null;
};

/** Two jobs that may be the same: their ids (jobIdA < jobIdB), title similarity, and both jobs. */
export type Candidate = { jobIdA: string; jobIdB: string; similarity: number; a: CandidateJob; b: CandidateJob };

const side = (row: CandidateRow, prefix: 'a' | 'b'): CandidateJob => ({
  title: row[`${prefix}_title`],
  company: row[`${prefix}_company`],
  seniority: row[`${prefix}_seniority`],
  remote: row[`${prefix}_remote`],
  src: row[`${prefix}_src`],
  firstSeen: row[`${prefix}_first_seen`],
  excerpt: row[`${prefix}_excerpt`],
});

/**
 * Pairs worth asking about, most alike first: jobs in the range against any job first seen under `maxDays`
 * apart, same or prefix company, similar title, never decided (or "not the same" without an ad that has been
 * read since), two title keys (an exact repost's earlier job
 * is known), neither archived when under 30 days apart (pg_trgm; see the function).
 */
export async function candidates(
  range: { gte: string | null; lt: string | null },
  limit: number,
  maxDays: number,
): Promise<Candidate[]> {
  const rows = await db().execute<CandidateRow>(
    sql`select * from public.ai_dup_candidates(${range.gte}::timestamptz, ${range.lt}::timestamptz, ${limit}::int, ${maxDays}::int)`,
  );
  return Array.from(rows, (row) => ({
    jobIdA: row.key_a,
    jobIdB: row.key_b,
    similarity: row.sim,
    a: side(row, 'a'),
    b: side(row, 'b'),
  }));
}

/**
 * Records the AI's decisions, and whether each job's ad was there (a "not the same" without one is proposed
 * again once it's read; both by default); a pair decided again gets the new answer.
 */
export async function record(
  rows: (Pick<AiDupPairRow, 'jobIdA' | 'jobIdB' | 'same' | 'reason' | 'model'> &
    Partial<Pick<AiDupPairRow, 'aHadText' | 'bHadText'>>)[],
) {
  if (!rows.length) return;
  await db()
    .insert(aiDupPairs)
    .values(rows)
    .onConflictDoUpdate({
      target: [aiDupPairs.jobIdA, aiDupPairs.jobIdB],
      set: {
        same: sql`excluded.same`,
        reason: sql`excluded.reason`,
        model: sql`excluded.model`,
        aHadText: sql`excluded.a_had_text`,
        bHadText: sql`excluded.b_had_text`,
        decidedAt: sql`now()`,
      },
    });
}

/** Records two jobs as the same, in the database's order of their ids (its collation, not JavaScript's). */
export async function recordSame([a, b]: [string, string], reason: string, model: string) {
  await db()
    .insert(aiDupPairs)
    .values({
      jobIdA: sql`least(${a}::text, ${b}::text)`,
      jobIdB: sql`greatest(${a}::text, ${b}::text)`,
      same: true,
      reason,
      model,
    })
    .onConflictDoUpdate({
      target: [aiDupPairs.jobIdA, aiDupPairs.jobIdB],
      set: { same: true, reason, model, decidedAt: sql`now()` },
    });
}
