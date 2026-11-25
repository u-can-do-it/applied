import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scrapeOffer, scrapeOfferFull } from '@/lib/ads';
import { PROXY_TRIES } from '@/lib/ads/linkedin';
import { Deferred } from '@/lib/pace';

// LinkedIn's ad: its public posting fragment, else the job page's JobPosting. One you opened that LinkedIn
// won't give the server (a 429, its rest after one, a login wall) is read through ScrapingAnt, a few tries;
// the ads a run reads aren't. LinkedIn's pace is skipped (test/lib/pace.test.ts); `fetch` is answered here.

const paced = vi.hoisted(() => ({ refuse: null as Error | null }));
vi.mock('@/lib/pace', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pace')>()),
  paced: (_url: string, request: () => Promise<Response>) => (paced.refuse ? Promise.reject(paced.refuse) : request()),
}));

const offer = { src: 'linkedin', id: '4494191117', url: 'https://www.linkedin.com/jobs/view/4494191117' };
const POSTING = `<h2 class="top-card-layout__title">Talent Acquisition Advisor</h2>
  <a class="topcard__org-name-link">Mondelēz International</a>
  <ul><li class="description__job-criteria-item"><h3 class="description__job-criteria-subheader">Forma zatrudnienia</h3>
  <span class="description__job-criteria-text">Pełny etat</span></li></ul>
  <div class="show-more-less-html__markup"><p>This role delivers recruitment activities for the supported population.</p></div>`;
const WALL = '<html><body>Sign in to see this job</body></html>';

/** What LinkedIn answers this server, then what ScrapingAnt answers, in order; the requests sent, by host. */
const asked: URL[] = [];
function answers(linkedin: () => Response, ...ant: Response[]) {
  const sent: string[] = [];
  asked.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string | URL) => {
      asked.push(new URL(url));
      const host = new URL(url).hostname;
      sent.push(host);
      if (host === 'api.scrapingant.com') return Promise.resolve(ant.shift() ?? new Response('', { status: 500 }));
      return Promise.resolve(linkedin());
    }),
  );
  return sent;
}
const throughAnt = (html: string, page = 200) =>
  new Response(html, { headers: { 'ant-page-status-code': String(page), 'content-type': 'text/html' } });
const refused = () => new Response('', { status: 429 });

beforeEach(() => {
  paced.refuse = null;
  vi.stubEnv('SCRAPINGANT_API_KEY', 'ant-key');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("LinkedIn's ad", () => {
  it('from its posting fragment, ScrapingAnt not asked', async () => {
    const sent = answers(() => new Response(POSTING));
    const ad = await scrapeOfferFull(offer, { viaScrapingAnt: true });
    expect(ad).toMatchObject({ status: 'ok', details: { company: 'Mondelēz International', contract: 'Pełny etat' } });
    expect(ad.text).toContain('recruitment activities');
    expect(sent).toEqual(['www.linkedin.com']);
  });

  it('one you opened, while LinkedIn rests after a 429: through ScrapingAnt', async () => {
    paced.refuse = new Deferred('LinkedIn turned a request away (HTTP 429): it rests');
    const sent = answers(refused, throughAnt(POSTING));
    const ad = await scrapeOfferFull(offer, { viaScrapingAnt: true });
    expect(ad.status).toBe('ok');
    expect(ad.text).toContain('recruitment activities');
    expect(sent).toEqual(['api.scrapingant.com']);
    expect(asked[0].searchParams.get('url')).toBe('https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/4494191117');
  });

  it('LinkedIn turns that proxy away too, or shows it a login wall: another try, from another proxy', async () => {
    const sent = answers(refused, throughAnt('', 429), throughAnt(WALL), throughAnt(POSTING));
    expect(PROXY_TRIES).toBe(3);
    expect((await scrapeOfferFull(offer, { viaScrapingAnt: true })).status).toBe('ok');
    expect(sent.filter((host) => host === 'api.scrapingant.com')).toHaveLength(3);
  });

  it("a scrape run's AI check, told one try: no second", async () => {
    const sent = answers(refused, throughAnt(WALL), throughAnt(POSTING));
    await expect(scrapeOffer(offer, { viaScrapingAnt: true, scrapingAntTries: 1 })).rejects.toThrow(
      'HTTP 429; through ScrapingAnt: LinkedIn showed no ad (a login wall?)',
    );
    expect(sent.filter((host) => host === 'api.scrapingant.com')).toHaveLength(1);
  });

  it('every try refused: what LinkedIn said, and what came through ScrapingAnt', async () => {
    const sent = answers(refused, ...Array.from({ length: PROXY_TRIES }, () => throughAnt('', 999)));
    await expect(scrapeOfferFull(offer, { viaScrapingAnt: true })).rejects.toThrow(
      'HTTP 429; through ScrapingAnt: HTTP 999 through ScrapingAnt too (the site blocks its proxy as well)',
    );
    expect(sent.filter((host) => host === 'api.scrapingant.com')).toHaveLength(PROXY_TRIES);
  });

  it("ScrapingAnt's own refusal (the key, no credits left) isn't tried again", async () => {
    const sent = answers(refused, Response.json({ detail: 'Not enough API credits' }, { status: 403 }));
    await expect(scrapeOfferFull(offer, { viaScrapingAnt: true })).rejects.toThrow(
      'through ScrapingAnt: ScrapingAnt 403: Not enough API credits',
    );
    expect(sent.filter((host) => host === 'api.scrapingant.com')).toHaveLength(1);
  });

  it('an ad read without asking for it (the keyword check, an AI run over a range), or without a key: LinkedIn only, its refusal stays', async () => {
    const sent = answers(refused);
    await expect(scrapeOffer(offer)).rejects.toThrow('HTTP 429');
    await expect(scrapeOfferFull(offer)).rejects.toThrow('HTTP 429');
    vi.stubEnv('SCRAPINGANT_API_KEY', '');
    await expect(scrapeOfferFull(offer, { viaScrapingAnt: true })).rejects.toThrow(/^HTTP 429$/);
    expect(sent).not.toContain('api.scrapingant.com');
  });
});
