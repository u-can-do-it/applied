import 'server-only';
import { sql } from 'drizzle-orm';
import { reaches, topSalary } from '../../shared/salary';
import { db } from '../client';
import { aiVerdicts, offerDetails, offersUnique } from '../schema';
import { judgedBy, matching, type JobFilter, type JudgedBy } from './offers';

// The offers' "Salary from" filter: a board's salary is text ("100–140 PLN / hour (B2B)"), so it's read here
// (lib/shared/salary.ts), not in SQL, and the list then asks for the jobs found (JobFilter's `only`).

const offerKey = (offer: { src: string; id: string }) => `${offer.src}\u0001${offer.id}`;

/** The salary each offer's board states, by offerKey, where it's known. */
async function statedSalaries(): Promise<Map<string, string>> {
  const salary = sql<string>`${offerDetails.details} ->> 'salary'`;
  const rows = await db()
    .select({ src: offerDetails.src, id: offerDetails.id, salary })
    .from(offerDetails)
    .where(sql`${salary} is not null`);
  return new Map(rows.map((row) => [offerKey(row), row.salary]));
}

/**
 * The ids of the jobs the filter leaves that pay at least `minSalary` (PLN a month): the salary any of a
 * job's boards states, else the verdict's of the profile version `by`. One whose pay isn't known isn't there.
 * The stated salaries are read apart and joined here: joined per job in SQL, every job scans all the ads.
 */
export async function jobsPaying(
  filter: Pick<JobFilter, 'src' | 'levels' | 'gte' | 'lt' | 'newIn'>,
  minSalary: number,
  by?: JudgedBy,
): Promise<string[]> {
  const [jobs, stated] = await Promise.all([
    db()
      .select({ jobId: offersUnique.jobId, offers: offersUnique.offers, salaryMax: aiVerdicts.salaryMax })
      .from(offersUnique)
      .leftJoin(aiVerdicts, by ? judgedBy(by) : sql`false`)
      .where(matching(filter)),
    statedSalaries(),
  ]);
  return jobs
    .filter(({ offers, salaryMax }) => {
      const salaries = offers.map((offer) => stated.get(offerKey(offer)));
      return reaches(topSalary(salaries, salaryMax === null ? null : { max: salaryMax }), minSalary);
    })
    .map((job) => job.jobId);
}
