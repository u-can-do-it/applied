import 'server-only';
import { eq, sql } from 'drizzle-orm';
import { db } from '../client';
import { first } from '../rows';
import { loginAttempts } from '../schema';

// The login's wrong passwords in a row, one row (there is one password, and a guesser changes addresses at
// will). The first FREE_FAILURES cost nothing; after them each attempt waits for the one before: 2 s, 4 s,
// 8 s… up to MAX_WAIT_SECONDS. A right password clears them. Worst case for you: a quarter of an hour's wait
// while someone guesses; for them, about four guesses an hour.

export const FREE_FAILURES = 5;
export const MAX_WAIT_SECONDS = 900;

/** The wait after the last attempt, for the failures so far (SQL, on the row's own columns) */
const wait = sql`make_interval(secs => least(${sql.raw(String(MAX_WAIT_SECONDS))}, power(2, ${loginAttempts.failures} - ${sql.raw(String(FREE_FAILURES - 1))})))`;

export type Claim = { ok: true } | { ok: false; retryInSeconds: number };

/**
 * Lets one attempt through, or not yet. One statement, so of attempts sent at once only one gets past a
 * wait: the first stamps the time, and the others find it just taken.
 */
export async function claim(): Promise<Claim> {
  const got = await db()
    .insert(loginAttempts)
    .values({ id: true, lastAttemptAt: sql`now()` })
    .onConflictDoUpdate({
      target: loginAttempts.id,
      set: { lastAttemptAt: sql`now()` },
      setWhere: sql`${loginAttempts.failures} < ${FREE_FAILURES} or ${loginAttempts.lastAttemptAt} is null
        or ${loginAttempts.lastAttemptAt} + ${wait} <= now()`,
    })
    .returning({ failures: loginAttempts.failures });
  if (got.length) return { ok: true };
  const row = first(
    await db()
      .select({
        seconds: sql<number>`ceil(extract(epoch from ${loginAttempts.lastAttemptAt} + ${wait} - now()))::int`,
      })
      .from(loginAttempts)
      .where(eq(loginAttempts.id, true)),
  );
  return { ok: false, retryInSeconds: Math.max(1, row?.seconds ?? 1) };
}

/** A wrong password: one more in a row. */
export async function failed() {
  await db()
    .update(loginAttempts)
    .set({ failures: sql`${loginAttempts.failures} + 1` })
    .where(eq(loginAttempts.id, true));
}

/** The right password: the count starts again. */
export async function succeeded() {
  await db().update(loginAttempts).set({ failures: 0 }).where(eq(loginAttempts.id, true));
}
