import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assessOffers } from '@/lib/ai/openai';

// The assessment's monthly pay: what the board states besides the ad goes to the AI with the offer, and
// what the AI answers is kept only when it makes sense (whole PLN, min ≤ max).

vi.mock('@/lib/env', () => ({
  env: {
    OPENAI_API_KEY: 'sk-test',
    OPENAI_BASE_URL: 'https://openai.test/v1',
    OPENAI_MODEL: 'm',
    OPENAI_ASSESS_EFFORT: 'none',
  },
}));

type Body = { messages: { content: string }[] };
const sent: Body[] = [];
const answer = (salary: unknown) =>
  vi.fn((_url: string, init: RequestInit) => {
    sent.push(JSON.parse(init.body as string) as Body);
    const result = { n: 1, match: true, score: 80, summary: 'ok', checks: [], bodyLeasing: false, salary };
    return Promise.resolve(
      Response.json({ choices: [{ message: { content: JSON.stringify({ results: [result] }) } }] }),
    );
  });

const offer = { n: 1, title: 'React Dev', company: 'Acme', seniority: 'senior', remote: true, description: 'React.' };

beforeEach(() => {
  sent.length = 0;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('assessOffers: salary', () => {
  it("sends the board's salary with the offer, and keeps the pay the AI read", async () => {
    vi.stubGlobal('fetch', answer({ stated: true, min: 20_000, max: 25_000 }));
    const [result] = await assessOffers('React', null, [{ ...offer, salary: '20 000–25 000 PLN / month (B2B)' }]);
    expect(sent[0].messages[1].content).toContain('"salary":"20 000–25 000 PLN / month (B2B)"');
    expect(result.salary).toEqual({ stated: true, min: 20_000, max: 25_000 });
  });

  it('no salary from the board: none sent; an estimate kept as one, its ends in order, whole złoty', async () => {
    vi.stubGlobal('fetch', answer({ stated: false, min: 24_000.4, max: 18_000 }));
    const [result] = await assessOffers('React', null, [offer]);
    expect(sent[0].messages[1].content).not.toContain('"salary"');
    expect(result.salary).toEqual({ stated: false, min: 18_000, max: 24_000 });
  });

  it('none, or nonsense: no salary (the minimum then lets the job through)', async () => {
    for (const salary of [undefined, null, { stated: true, min: 0, max: -1 }]) {
      vi.stubGlobal('fetch', answer(salary));
      expect((await assessOffers('React', null, [offer]))[0].salary).toBeNull();
    }
    vi.stubGlobal('fetch', answer({ stated: true, min: 0, max: 30_000 }));
    expect((await assessOffers('React', null, [offer]))[0].salary).toEqual({ stated: true, min: 30_000, max: 30_000 });
  });
});
