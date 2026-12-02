import { expect, it } from 'vitest';
import config from '@/next.config';

it('every response refuses other sites’ frames, type sniffing and sending this app’s address to the boards', async () => {
  const rules = (await config.headers?.()) ?? [];
  const all = rules.find((rule) => rule.source === '/:path*');
  const header = (key: string) => all?.headers.find((entry) => entry.key === key)?.value;
  expect(header('Content-Security-Policy')).toBe("frame-ancestors 'none'");
  expect(header('X-Frame-Options')).toBe('DENY');
  expect(header('X-Content-Type-Options')).toBe('nosniff');
  expect(header('Referrer-Policy')).toBe('same-origin');
});
