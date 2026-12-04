import 'server-only';
import { adForAi, scrapeOffer } from '../ads';
import type { OfferLink, ReadOptions } from '../ads/details';
import { hasAny } from '../application-details';
import * as detailsRepo from '../db/repos/offer-details';
import { log } from '../log';
import { mapLimit } from '../shared/map-limit';

// What an AI run reads about the jobs it judges (lib/ai/runs.ts): their ads, cached in offer_details.

type AiJob = { jobId: string; offers: OfferLink[] };

/** What the AI reads about a job: its ad text, and the pay its board states besides (offer_details). */
export type AdForAi = { text: string; salary: string | null };

/**
 * Ad text for each job, by job id: cached in offer_details, else scraped from its offers (earliest
 * first, aggregators last; a job's offers one after another, `parallel` jobs at once). With it, the
 * salary that offer's board gives.
 */
export async function adsForAi(
  jobs: AiJob[],
  parallel: number,
  read?: ReadOptions,
): Promise<Map<string, AdForAi | null>> {
  const offers = jobs.flatMap((job) => job.offers);
  const cached = new Map<string, detailsRepo.Details>();
  for (const details of await detailsRepo.forOffers(offers)) cached.set(`${details.src}\u0001${details.id}`, details);

  const out = new Map<string, AdForAi | null>();
  const toStore: detailsRepo.Details[] = [];
  await mapLimit(jobs, parallel, async (job) => {
    let ad: AdForAi | null = null;
    for (const offer of job.offers) {
      const hit = cached.get(`${offer.src}\u0001${offer.id}`);
      if (hit) {
        if (hit.status === 'ok' && hit.description) {
          ad = { text: adForAi(hit.description), salary: hit.details?.salary ?? null }; // the window's is complete
          break;
        }
        continue; // known to have no ad text
      }
      try {
        const scraped = await scrapeOffer(offer, read);
        toStore.push({
          src: offer.src,
          id: offer.id,
          description: scraped.status === 'ok' ? scraped.text : null,
          status: scraped.status,
          details: hasAny(scraped.details) ? scraped.details : null,
        });
        if (scraped.status === 'ok') {
          ad = { text: scraped.text, salary: scraped.details.salary ?? null };
          break;
        }
      } catch {
        // network / HTTP error: not stored, so a later run tries again
      }
    }
    out.set(job.jobId, ad);
  });
  await detailsRepo.save(toStore).catch((error: unknown) => {
    log.warn('AI run: caching ad texts failed', { offers: toStore.length, error });
  });
  return out;
}
