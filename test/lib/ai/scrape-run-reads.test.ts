import { beforeEach, describe, expect, it, vi } from 'vitest';
import { scrapeOffer } from '@/lib/ads';
import * as detailsRepo from '@/lib/db/repos/offer-details';
import * as offersRepo from '@/lib/db/repos/offers';
import * as verdictsRepo from '@/lib/db/repos/ai-verdicts';
import { assessJobs, assessWaiting } from '@/lib/ai/runs';
import { assessOffers } from '@/lib/ai/openai';
import type { ProfileWithFile } from '@/lib/ai/profiles';

// A scrape run's AI check reads the ads it doesn't have yet with ScrapingAnt allowed, one try (LinkedIn's
// batch is mostly spent on the run's pages by then, lib/pace.ts): the new jobs and the ones waiting for their ad.

vi.mock('@/lib/ads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ads')>()),
  scrapeOffer: vi.fn(),
}));
vi.mock('@/lib/ai/openai', () => ({ assessOffers: vi.fn() }));
vi.mock('@/lib/db/repos/offer-details', () => ({ forOffers: vi.fn(), save: vi.fn() }));
vi.mock('@/lib/db/repos/offers', () => ({ jobsById: vi.fn() }));
vi.mock('@/lib/db/repos/ai-verdicts', () => ({ forJobs: vi.fn(), waitingForAd: vi.fn(), save: vi.fn() }));
vi.mock('@/lib/db/repos/ai-runs', () => ({}));

const profile = { id: 'p1', version: 3, prompt: 'React', fileName: null, fileText: null } as ProfileWithFile;
const LINKEDIN = { src: 'linkedin', id: '4494191117', url: 'https://www.linkedin.com/jobs/view/4494191117' };
const job = {
  src: 'linkedin',
  id: LINKEDIN.id,
  title: 'Senior Frontend Engineer',
  company: 'Trading 212',
  seniority: 'senior',
  remote: false,
  url: LINKEDIN.url,
  firstSeen: '2026-11-25T18:40:34.000Z',
  jobId: 'trading212|seniorfrontendengineer',
  offers: [LINKEDIN],
};
const AD = 'React, TypeScript and the rest of what this ad says about the job, long enough to pass for one.';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(detailsRepo.forOffers).mockResolvedValue([]);
  vi.mocked(detailsRepo.save).mockResolvedValue(undefined);
  vi.mocked(verdictsRepo.forJobs).mockResolvedValue(new Map());
  vi.mocked(verdictsRepo.save).mockResolvedValue(undefined);
  vi.mocked(scrapeOffer).mockResolvedValue({ status: 'ok', text: AD, details: {} });
  vi.mocked(assessOffers).mockResolvedValue([
    { n: 1, match: true, score: 80, summary: 'React', checks: [], bodyLeasing: false },
  ]);
});

describe("a scrape run's AI check", () => {
  it('a job waiting for its ad: read with one try through ScrapingAnt allowed, then judged', async () => {
    vi.mocked(verdictsRepo.waitingForAd).mockResolvedValue([job]);
    expect(await assessWaiting(profile, Date.now() + 60_000)).toEqual({ judged: 1, error: null });
    expect(scrapeOffer).toHaveBeenCalledExactlyOnceWith(LINKEDIN, { viaScrapingAnt: true, scrapingAntTries: 1 });
  });

  it('the new jobs: the same', async () => {
    vi.mocked(offersRepo.jobsById).mockResolvedValue([job] as never);
    await assessJobs(profile, [job.jobId], Date.now() + 60_000);
    expect(scrapeOffer).toHaveBeenCalledExactlyOnceWith(LINKEDIN, { viaScrapingAnt: true, scrapingAntTries: 1 });
    expect(verdictsRepo.save).toHaveBeenCalledWith([expect.objectContaining({ jobId: job.jobId, score: 80 })]);
  });
});
