import 'server-only';
import { parse as parseHtml } from 'node-html-parser';
import { env } from '../env';
import { readText } from '../outbound';
import { throughScrapingAnt, TryAgain } from '../scraping-ant';
import { message } from '../shared/errors';
import { htmlToText } from '../shared/html';
import { isAdText, type Ad, type AdReader, type JobDetails } from './details';
import { get } from './fetch';
import { readPage } from './page';

// LinkedIn: its public (logged-out) job posting fragment. Every posting has an ad, so one read without it
// is LinkedIn turning the server away (HTTP 429 to a burst of reads, a login wall after some twenty): an
// error, not "this job has no ad text" to keep, so the next read tries again.
// An ad you open (its window, an application) or a scrape run's AI check reads that LinkedIn won't give the
// server, or that waits while it rests after a 429 or its batch is spent (lib/pace.ts), is read through
// ScrapingAnt (lib/scraping-ant.ts) when there's a key: a few tries, each from another of its proxies, a credit
// for each that gets an answer. Not the scrape's keyword check (up to 10 ads a scraper a run, most of them
// never kept): those wait for a later run rather than spend the credits.

/** tries through ScrapingAnt (unless told fewer), when LinkedIn turns its proxy away too or answers it with a login wall */
export const PROXY_TRIES = 3;

/** LinkedIn's answer had no ad: it turned the server away with its login wall. */
class NoAd extends Error {
  constructor() {
    super('LinkedIn showed no ad (a login wall?)');
  }
}

// criteria come in the page's language (Accept-Language: pl first)
const LI_CONTRACT = ['Employment type', 'Forma zatrudnienia', 'Rodzaj zatrudnienia'];

const postingUrl = (id: string) => `https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${encodeURIComponent(id)}`;

/** One posting as its public fragment has it: the ad, and its title (a job from an alert email has no card). */
export async function readPosting(id: string): Promise<Ad & { title: string }> {
  return parsePosting(await (await get(postingUrl(id), 'text/html')).text());
}

/** The posting through ScrapingAnt; another try (another proxy) when LinkedIn turned that one away. */
async function readPostingViaScrapingAnt(id: string, tries: number): Promise<Ad> {
  for (let tried = 1; ; tried++) {
    try {
      const res = await throughScrapingAnt(postingUrl(id));
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`HTTP ${res.status} through ScrapingAnt`); // gone (404): no try changes that
      }
      return parsePosting(await readText(res));
    } catch (error) {
      if (tried >= tries || !(error instanceof TryAgain || error instanceof NoAd)) throw error;
    }
  }
}

function parsePosting(html: string): Ad & { title: string } {
  const root = parseHtml(html);
  const one = (sel: string) => root.querySelector(sel)?.text.replace(/\s+/g, ' ').trim() || undefined;
  const criteria = root
    .querySelectorAll('.description__job-criteria-item')
    .map((li) => [
      li.querySelector('.description__job-criteria-subheader')?.text.trim() ?? '',
      li.querySelector('.description__job-criteria-text')?.text.replace(/\s+/g, ' ').trim() ?? '',
    ]);
  const description = htmlToText(root.querySelector('.show-more-less-html__markup')?.innerHTML ?? '');
  // its criteria alone (three lines) pass for an ad's length
  if (!description.trim()) throw new NoAd();
  const details: JobDetails = {
    company: one('.topcard__org-name-link'),
    location: one('.topcard__flavor--bullet'),
    salary: one('.compensation__salary'),
    contract: criteria.find(([label]) => LI_CONTRACT.includes(label))?.[1],
  };
  const lines = criteria.filter(([label, value]) => label && value).map(([label, value]) => `${label}: ${value}`);
  return {
    title: one('.top-card-layout__title') ?? '',
    text: [lines.join('\n'), description].filter(Boolean).join('\n\n'),
    details,
  };
}

export const readLinkedin: AdReader = async (offer, options) => {
  try {
    const { text, details } = await readPosting(offer.id);
    return { text, details };
  } catch {
    try {
      // the job page has a JobPosting too, when LinkedIn shows it
      const page = await readPage(offer.url);
      if (!isAdText(page.text)) throw new NoAd();
      return page;
    } catch (refused) {
      if (!options?.viaScrapingAnt || !env.SCRAPINGANT_API_KEY) throw refused;
      try {
        const { text, details } = await readPostingViaScrapingAnt(offer.id, options.scrapingAntTries ?? PROXY_TRIES);
        return { text, details };
      } catch (error) {
        throw new Error(`${message(refused)}; through ScrapingAnt: ${message(error)}`);
      }
    }
  }
};
