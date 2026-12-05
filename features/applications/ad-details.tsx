import { SparklesIcon } from 'lucide-react';
import type { Application } from '@/lib/applications';
import { SKILL_LEVELS, skillLevelText, workModeText, type Skill } from '@/lib/ads/details';
import { formatDay } from '@/lib/dates';
import { cn } from '@/lib/shared/cn';
import { ESTIMATED_PAY, monthlyPay, type Pay } from '@/lib/shared/format';
import type { Find } from '@/lib/shared/search';
import { Marked } from '@/components/marked';
import { Hint } from '@/components/hint';

/**
 * What the ad says about the job: salary, contract, where and how, when, and its tech stack. The
 * first four always show ("not given" when the ad doesn't say: Edit can fill them in); the dates and
 * the skills only when there are any. `find`: the list's search, its words marked.
 */
export function AdDetails({ details, pay, find }: { details: Application['details']; pay?: Pay | null; find?: Find }) {
  const rows: [string, string | undefined, 'always'?][] = [
    ['Salary', details?.salary, 'always'],
    ['Contract', details?.contract, 'always'],
    ['Location', details?.location, 'always'],
    ['Work mode', workModeText(details), 'always'],
    ['Posted', details?.posted ? formatDay(details.posted) : undefined],
    ['Valid until', details?.validUntil ? formatDay(details.validUntil) : undefined],
  ];
  return (
    <dl className="m-0 grid grid-cols-[repeat(auto-fit,minmax(150px,1fr))] gap-x-4 gap-y-2 rounded-lg border bg-background px-3 py-2.5">
      {rows
        .filter(([, value, always]) => value || always)
        .map(([label, value]) => (
          <div key={label} className={label === 'Salary' && value?.includes('; ') ? 'col-span-2' : undefined}>
            <dt className={labelClass}>{label}</dt>
            {/* one line per contract type: "14 000–18 000 PLN / month (B2B)" */}
            <dd className="mt-0.5 ml-0 text-sm">
              {!value && label === 'Salary' && pay ? (
                <VerdictPay pay={pay} />
              ) : value ? (
                value.split('; ').map((line, i) => (
                  <span key={i} className="block">
                    <Marked text={line} marks={find?.(line)} />
                  </span>
                ))
              ) : (
                <span className="text-muted-foreground">Not given</span>
              )}
            </dd>
          </div>
        ))}
      {details?.skills?.length ? <TechStack skills={details.skills} find={find} /> : null}
    </dl>
  );
}

/** The pay the AI read from the ad's text (the board gives none), or its estimate, marked as one. */
function VerdictPay({ pay }: { pay: Pay }) {
  if (pay.stated) return <span>{monthlyPay(pay)}</span>;
  return (
    <Hint wrap text={ESTIMATED_PAY} className="text-brand italic">
      <SparklesIcon aria-hidden /> {monthlyPay(pay)}
    </Hint>
  );
}

const labelClass = 'text-[11px] tracking-[0.05em] text-muted-foreground uppercase';

/** A row of its own: each skill with its level in words and as dots (1–5), JustJoin's way. */
function TechStack({ skills, find }: { skills: Skill[]; find?: Find }) {
  return (
    <div className="col-span-full">
      <dt className={labelClass}>Tech stack</dt>
      <dd className="mt-1.5 ml-0">
        <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(110px,1fr))] gap-x-4 gap-y-2.5 p-0">
          {skills.map((skill, i) => {
            const level = skillLevelText(skill);
            return (
              <li key={`${skill.name}-${i}`} className="min-w-0">
                <Hint wrap text={skill.name} className="block truncate text-sm font-semibold">
                  <Marked text={skill.name} marks={find?.(skill.name)} />
                </Hint>
                {level && <span className="block text-[11px] text-muted-foreground">{level}</span>}
                {skill.level ? (
                  <span className="mt-1 flex gap-0.5" aria-hidden>
                    {SKILL_LEVELS.map((_, dot) => (
                      <span
                        key={dot}
                        className={cn('h-1.5 w-3 rounded-full', dot < (skill.level ?? 0) ? 'bg-brand' : 'bg-muted')}
                      />
                    ))}
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      </dd>
    </div>
  );
}
