import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import * as attemptsRepo from '@/lib/db/repos/login-attempts';
import { FREE_FAILURES, MAX_WAIT_SECONDS } from '@/lib/db/repos/login-attempts';
import { describeDb, exec } from './database';

describeDb('login attempts', () => {
  const failTimes = async (times: number) => {
    for (let i = 0; i < times; i++) {
      expect(await attemptsRepo.claim()).toEqual({ ok: true });
      await attemptsRepo.failed();
    }
  };

  it('lets the first wrong passwords through, then makes the next attempt wait', async () => {
    await failTimes(FREE_FAILURES);
    expect(await attemptsRepo.claim()).toEqual({ ok: false, retryInSeconds: 2 });
  });

  it('lets an attempt through once its wait is over, and only one of several sent at once', async () => {
    await failTimes(FREE_FAILURES);
    await exec(sql`update public.login_attempts set last_attempt_at = now() - interval '3 seconds'`);
    const claims = await Promise.all([attemptsRepo.claim(), attemptsRepo.claim(), attemptsRepo.claim()]);
    expect(claims.filter((claim) => claim.ok)).toHaveLength(1);
  });

  it('waits twice as long after each further wrong password, up to the most', async () => {
    await exec(sql`update public.login_attempts set failures = ${FREE_FAILURES + 2}, last_attempt_at = now()`);
    expect(await attemptsRepo.claim()).toEqual({ ok: false, retryInSeconds: 8 });
    await exec(sql`update public.login_attempts set failures = 40, last_attempt_at = now()`);
    expect(await attemptsRepo.claim()).toEqual({ ok: false, retryInSeconds: MAX_WAIT_SECONDS });
  });

  it('the right password starts the count again', async () => {
    await failTimes(FREE_FAILURES);
    await attemptsRepo.succeeded();
    await failTimes(FREE_FAILURES);
  });

  it('makes its row when the database has none', async () => {
    await exec(sql`delete from public.login_attempts`);
    expect(await attemptsRepo.claim()).toEqual({ ok: true });
    await attemptsRepo.failed();
    const [row] = await exec(sql`select failures from public.login_attempts`);
    expect(row).toEqual({ failures: 1 });
  });
});
