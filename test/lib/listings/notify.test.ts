import { beforeEach, describe, expect, it, vi } from 'vitest';
import { assessJobs } from '@/lib/ai/runs';
import { activeChannels, deliver } from '@/lib/channels';
import * as queueRepo from '@/lib/db/repos/notify-queue';
import * as settingsRepo from '@/lib/db/repos/scrape-settings';
import { DEFAULT_SETTINGS } from '@/lib/listings/settings';
import { notify } from '@/lib/listings/pipeline/notify';
import { aiProfile } from '@/lib/listings/pipeline/ai-filter';

// notify (step 7) with its neighbours mocked: no channel means no AI call; a channel failing while
// another delivered is a warning, not an error.

vi.mock('@/lib/ai/runs', () => ({ assessJobs: vi.fn() }));
vi.mock('@/lib/channels', () => ({ activeChannels: vi.fn(), deliver: vi.fn() }));
vi.mock('@/lib/listings/pipeline/ai-filter', () => ({ aiProfile: vi.fn() }));
vi.mock('@/lib/db/repos/notify-queue', () => ({
  list: vi.fn(),
  claim: vi.fn(),
  enqueue: vi.fn(() => Promise.resolve()),
}));
vi.mock('@/lib/db/repos/scrape-settings', () => ({ get: vi.fn(() => Promise.resolve({})) }));
vi.mock('@/lib/db/repos/scrape-state', () => ({ get: vi.fn(() => Promise.resolve({ muted: false })) }));

const row = (id: string) => ({
  src: 'justjoin',
  id,
  title: `Offer ${id}`,
  company: null,
  seniority: null,
  remote: null,
  location: null,
  url: `https://x.test/${id}`,
  jobId: `job-${id}`,
  queuedAt: new Date().toISOString(),
});
const queued = [row('1'), row('2')];
const channel = { name: 'Push', ready: () => true, send: vi.fn() };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(queueRepo.list).mockResolvedValue(queued);
  vi.mocked(queueRepo.claim).mockResolvedValue(queued);
  vi.mocked(aiProfile).mockResolvedValue({ id: 'p', version: 1, name: 'Me' } as Awaited<ReturnType<typeof aiProfile>>);
  vi.mocked(assessJobs).mockResolvedValue({ verdicts: new Map(), checked: 0 } as unknown as Awaited<
    ReturnType<typeof assessJobs>
  >);
});

describe('notify', () => {
  it('no channel: nothing is claimed, and the AI isn’t asked', async () => {
    vi.mocked(activeChannels).mockResolvedValue([]);
    expect(await notify({ manual: true })).toEqual({ sent: 0, matched: null, noChannel: true });
    expect(aiProfile).not.toHaveBeenCalled();
    expect(assessJobs).not.toHaveBeenCalled();
    expect(queueRepo.claim).not.toHaveBeenCalled();
  });

  it('one channel failed, another delivered: sent, with a warning', async () => {
    vi.mocked(aiProfile).mockResolvedValue(null);
    vi.mocked(activeChannels).mockResolvedValue([channel, { ...channel, name: 'Telegram' }]);
    vi.mocked(deliver).mockResolvedValue({ unsent: [], errors: ['Telegram sendMessage: HTTP 500'] });
    expect(await notify()).toEqual({ sent: 2, matched: null, warning: 'Telegram sendMessage: HTTP 500' });
    expect(queueRepo.enqueue).not.toHaveBeenCalled();
  });

  it('sends the matches at the minimum fit or more, and counts the ones under it with the rest', async () => {
    vi.mocked(settingsRepo.get).mockResolvedValueOnce({ ...DEFAULT_SETTINGS, notifyMinFit: 50 });
    vi.mocked(activeChannels).mockResolvedValue([channel]);
    vi.mocked(deliver).mockResolvedValue({ unsent: [], errors: [] });
    const verdicts = new Map([
      ['job-1', { match: true, score: 50, summary: 'fits' }],
      ['job-2', { match: true, score: 49, summary: 'barely' }],
    ]);
    vi.mocked(assessJobs).mockResolvedValue({ verdicts } as unknown as Awaited<ReturnType<typeof assessJobs>>);
    expect(await notify()).toEqual({ sent: 1, matched: 1 });
    const batch = vi.mocked(deliver).mock.calls[0][1];
    expect(batch.matched.map((offer) => offer.id)).toEqual(['1']);
    expect(batch.unmatched.map((offer) => offer.id)).toEqual(['2']);
  });

  it('sends the matches paying the minimum salary or more (stated or estimated), with their pay; counts the rest', async () => {
    const four = [row('1'), row('2'), row('3'), row('4')];
    vi.mocked(queueRepo.list).mockResolvedValue(four);
    vi.mocked(queueRepo.claim).mockResolvedValue(four);
    vi.mocked(settingsRepo.get).mockResolvedValueOnce({ ...DEFAULT_SETTINGS, notifyMinSalary: 20_000 });
    vi.mocked(activeChannels).mockResolvedValue([channel]);
    vi.mocked(deliver).mockResolvedValue({ unsent: [], errors: [] });
    const verdict = (salaryMin: number | null, salaryMax: number | null, salaryStated: boolean | null) => ({
      match: true,
      score: 80,
      summary: 'fits',
      salaryMin,
      salaryMax,
      salaryStated,
    });
    const verdicts = new Map([
      ['job-1', verdict(15_000, 20_000, true)], // its range reaches it
      ['job-2', verdict(12_000, 16_000, false)], // the estimate doesn't
      ['job-3', verdict(null, null, null)], // judged before the salary was asked: not held back
      ['job-4', verdict(18_000, 19_999, true)],
    ]);
    vi.mocked(assessJobs).mockResolvedValue({ verdicts } as unknown as Awaited<ReturnType<typeof assessJobs>>);
    expect(await notify()).toEqual({ sent: 2, matched: 2 });
    const batch = vi.mocked(deliver).mock.calls[0][1];
    expect(batch.matched.map((offer) => [offer.id, offer.verdict?.salary])).toEqual([
      ['1', { min: 15_000, max: 20_000, stated: true }],
      ['3', null],
    ]);
    expect(batch.unmatched.map((offer) => offer.id)).toEqual(['2', '4']);
  });

  it('the AI profile couldn’t be read: the offers wait for the AI, not sent as if there were no filter', async () => {
    vi.mocked(aiProfile).mockRejectedValue(new Error('profiles: connection refused'));
    vi.mocked(activeChannels).mockResolvedValue([channel]);
    expect(await notify()).toEqual({ sent: 0, matched: null, error: 'profiles: connection refused' });
    expect(queueRepo.claim).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it('the AI profile still can’t be read after the wait: sent as unchecked, none matched', async () => {
    const old = queued.map((offer) => ({ ...offer, queuedAt: new Date(Date.now() - 21 * 60_000).toISOString() }));
    vi.mocked(queueRepo.list).mockResolvedValue(old);
    vi.mocked(queueRepo.claim).mockResolvedValue(old);
    vi.mocked(aiProfile).mockRejectedValue(new Error('profiles: connection refused'));
    vi.mocked(activeChannels).mockResolvedValue([channel]);
    vi.mocked(deliver).mockResolvedValue({ unsent: [], errors: [] });
    expect(await notify()).toEqual({ sent: 2, matched: 0, error: 'profiles: connection refused' });
    const batch = vi.mocked(deliver).mock.calls[0][1];
    expect(batch.matched).toEqual([]);
    expect(batch.unchecked.map((offer) => offer.id)).toEqual(['1', '2']);
    expect(batch.profile).not.toBeNull();
  });

  it('no channel delivered: an error, and the offers go back into the queue', async () => {
    vi.mocked(aiProfile).mockResolvedValue(null);
    vi.mocked(activeChannels).mockResolvedValue([channel]);
    vi.mocked(deliver).mockResolvedValue({ unsent: queued, errors: ['Push: the push service couldn’t be reached'] });
    expect(await notify()).toEqual({ sent: 0, matched: null, error: 'Push: the push service couldn’t be reached' });
    expect(queueRepo.enqueue).toHaveBeenCalledWith(queued);
  });
});
