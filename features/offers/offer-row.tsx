import type { Zone } from '@/lib/dates';
import type { ListedJob } from '@/lib/jobs';
import { cn } from '@/lib/shared/cn';
import { withParams } from '@/lib/shared/search-params';
import { Badge } from '@/components/ui/badge';
import { ApplyButton } from './apply-button';
import { ArchiveButton, ArchiveRow } from './archive';
import { detailFacts, JOB_ROW, JobRow } from './job-row';
import { MergeButton } from './merge';
import { OfferWindowButton } from './offer-window-button';
import { RepostBadge } from './repost-badge';
import { SeenItem, SeenMark } from './seen';
import { Hint } from '@/components/hint';

// shared with the skeleton, so the rows don't move when the list comes in
export const OFFER = cn(JOB_ROW, 'grid-cols-[44px_1fr_auto] max-[560px]:grid-cols-[1fr_auto]');

/** "Thu 02.10.2026, 14:05", in the app's time zone */
const fullLabel = (zone: Zone, at: string) => `${zone.weekday(at)} ${zone.formatDayOf(at)}, ${zone.formatTime(at)}`;

/** The boards this job was posted on, each once, with its offer's link (earliest first, aggregators last). */
const boardsOf = (job: ListedJob) => {
  const seen = new Set<string>();
  return job.offers
    .filter((offer) => !seen.has(offer.src) && seen.add(offer.src))
    .map(({ src, url }) => ({ src, url }));
};

/**
 * One job in the offer list, as JobRow shows a job on either tab: its title opens the ad, its company
 * searches every offer for it (the other filters dropped), newest first, a click elsewhere opens its window. A job the
 * latest scrape run that brought new jobs brought is marked "new", with a faint tint, so what came in last
 * time stands out; one you opened before has an eye after its title, and then the button of its window
 * (the ad, your note, the fit; once applied to, the application's). "Same job as…" merges it with another job
 * you pick (merge.tsx). The archive button takes it out of the list (or, in the archived
 * list, back into the others). With a mouse, those and "Mark applied" show on the row's hover
 * (or keyboard focus) only. Under a day's heading the row shows the hour it came in; in a list not grouped
 * by day (a search's), its day instead: "Today", "Yesterday", "Tue" earlier this week, "02/10" before, in
 * a wider first column. Its details line: what its ad said (salary, contract, work mode, where), once read.
 * A search of everything (?in=all) that matched in the ad or your note shows that piece of it, last. A repost's
 * badge opens the job it was posted as before.
 */
export function OfferRow({
  job,
  zone,
  labels,
  dated = false,
}: {
  job: ListedJob;
  zone: Zone;
  labels: Record<string, string>;
  dated?: boolean;
}) {
  return (
    <ArchiveRow jobId={job.jobId} title={job.title} archived={job.archived}>
      <SeenItem
        jobId={job.jobId}
        seen={job.seen}
        className={cn(
          'group/offer',
          job.isNew && 'bg-success-soft/40 first:rounded-t-[10px] last:rounded-b-[10px]',
          // picked by "Same job as…" (merge.tsx)
          'has-[[data-merge-picked]]:relative has-[[data-merge-picked]]:z-10 has-[[data-merge-picked]]:rounded-[10px] has-[[data-merge-picked]]:ring-2 has-[[data-merge-picked]]:ring-brand',
        )}
        data-new={job.isNew || undefined}
      >
        <JobRow
          className={cn(OFFER, dated && 'grid-cols-[68px_1fr_auto]')}
          leading={
            <Hint
              wrap
              text={fullLabel(zone, job.firstSeen)}
              className="self-start pt-px text-[13px] text-muted-foreground tabular-nums max-[560px]:col-span-full max-[560px]:p-0"
            >
              <time dateTime={job.firstSeen}>
                {dated ? zone.shortDay(job.firstSeen) : zone.formatTime(job.firstSeen)}
              </time>
            </Hint>
          }
          title={job.title}
          href={job.url}
          company={job.company}
          companyHref={job.company ? withParams('', { q: job.company, order: 'new' }) : undefined}
          companyApplied={job.companyApplied.map((app) => ({
            title: app.title,
            day: zone.formatDayOf(app.appliedAt),
            self: app.self,
            stage: app.stage,
            outcome: app.outcome,
          }))}
          facts={detailFacts(job.details, job.remote, job.ai?.salary)}
          verdict={job.ai}
          matching={job.matching}
          rentADev={Boolean(job.ai?.bodyLeasing)}
          repost={job.repostOf && <RepostBadge of={job.repostOf} labels={labels} tz={zone.tz} />}
          marks={job.marks}
          snippet={job.snippet}
          boards={boardsOf(job)}
          labels={labels}
          before={
            job.isNew && (
              <Hint wrap text="Brought by the latest scrape run" className="mr-1.5">
                <Badge variant="success" className="align-[1px]">
                  new
                </Badge>
              </Hint>
            )
          }
          after={
            <>
              <SeenMark />
              <OfferWindowButton
                job={{
                  jobId: job.jobId,
                  src: job.src,
                  id: job.id,
                  title: job.title,
                  company: job.company,
                  url: job.url,
                  firstSeen: job.firstSeen,
                  ai: job.ai,
                }}
                labels={labels}
                tz={zone.tz}
                applied={!!job.appliedAt}
              />
            </>
          }
          bottom={
            <div className="flex flex-wrap items-center justify-end gap-1">
              <MergeButton
                job={{
                  jobId: job.jobId,
                  title: job.title,
                  company: job.company,
                  firstSeen: job.firstSeen,
                  when: fullLabel(zone, job.firstSeen),
                  boards: boardsOf(job).map((board) => labels[board.src] ?? board.src),
                  applied: Boolean(job.appliedAt),
                }}
              />
              <ArchiveButton />
              <ApplyButton
                jobId={job.jobId}
                src={job.src}
                id={job.id}
                appliedAt={job.appliedAt}
                status={job.status}
                labels={labels}
                tz={zone.tz}
              />
            </div>
          }
        />
      </SeenItem>
    </ArchiveRow>
  );
}
