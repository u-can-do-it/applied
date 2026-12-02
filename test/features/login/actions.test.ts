import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as attemptsRepo from '@/lib/db/repos/login-attempts';
import { login } from '@/features/login/actions';

// The login: the throttle is asked before the password is checked, a wrong password counts, a right one
// clears the count and sets the cookie.

const setCookie = vi.fn();
vi.mock('next/headers', () => ({ cookies: () => Promise.resolve({ set: setCookie }) }));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  redirect: vi.fn(),
}));
vi.mock('@/lib/db/repos/login-attempts', () => ({ claim: vi.fn(), failed: vi.fn(), succeeded: vi.fn() }));

const claim = vi.mocked(attemptsRepo.claim);
const form = (password: string) => {
  const data = new FormData();
  data.set('password', password);
  data.set('next', '/applied');
  return data;
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('APP_PASSWORD', 'right horse battery');
  claim.mockResolvedValue({ ok: true });
});

describe('login', () => {
  it('logs in with the right password and starts the count again', async () => {
    expect(await login(null, form('right horse battery'))).toMatchObject({ ok: true });
    expect(attemptsRepo.succeeded).toHaveBeenCalledOnce();
    expect(attemptsRepo.failed).not.toHaveBeenCalled();
    expect(setCookie).toHaveBeenCalledOnce();
  });

  it('counts a wrong password', async () => {
    expect(await login(null, form('wrong'))).toEqual({ ok: false, error: 'Wrong password.' });
    expect(attemptsRepo.failed).toHaveBeenCalledOnce();
    expect(setCookie).not.toHaveBeenCalled();
  });

  it('while it must wait, refuses without checking the password, even the right one', async () => {
    claim.mockResolvedValue({ ok: false, retryInSeconds: 130 });
    expect(await login(null, form('right horse battery'))).toEqual({
      ok: false,
      error: 'Too many wrong passwords. Try again in 3 min.',
    });
    expect(attemptsRepo.failed).not.toHaveBeenCalled();
    expect(attemptsRepo.succeeded).not.toHaveBeenCalled();
    expect(setCookie).not.toHaveBeenCalled();
  });

  it('refuses when the throttle can’t be asked (the database down or its pool full)', async () => {
    claim.mockRejectedValue(new Error('max clients reached'));
    expect(await login(null, form('right horse battery'))).toMatchObject({ ok: false });
    expect(setCookie).not.toHaveBeenCalled();
  });
});
