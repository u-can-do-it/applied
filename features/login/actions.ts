'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { AUTH_COOKIE, AUTH_MAX_AGE, authToken, isValidPassword } from '@/server/auth';
import { formAction } from '@/server/action';
import * as attemptsRepo from '@/lib/db/repos/login-attempts';
import { env } from '@/lib/env';
import { loginSchema } from '@/lib/shared/schemas/auth';

/** "40 s", "3 min" */
const later = (seconds: number) => (seconds < 60 ? `${seconds} s` : `${Math.ceil(seconds / 60)} min`);

export const login = formAction(
  loginSchema,
  async ({ password, next }) => {
    // Wrong passwords in a row make the next attempt wait (lib/db/repos/login-attempts.ts). Asked before the
    // password is checked, and a failure here fails the login: a flood that fills the database's pool must
    // not get its guesses through unthrottled.
    const claim = await attemptsRepo.claim();
    if (!claim.ok) throw new Error(`Too many wrong passwords. Try again in ${later(claim.retryInSeconds)}.`);
    if (!(await isValidPassword(password))) {
      await attemptsRepo.failed();
      await new Promise((resolve) => setTimeout(resolve, 600)); // slow down guessing a little more
      throw new Error('Wrong password.');
    }
    await attemptsRepo.succeeded();
    (await cookies()).set(AUTH_COOKIE, await authToken(), {
      httpOnly: true, // not readable from page scripts
      secure: env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
      maxAge: AUTH_MAX_AGE,
    });
    redirect(next);
  },
  { public: true },
);
