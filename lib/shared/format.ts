// Shared by the server and client components.

/** 1234 -> "1.2 s"; by default whole seconds from 10 s on, where the tenths don't matter */
export const seconds = (ms: number, digits = ms < 10_000 ? 1 : 0) => `${(ms / 1000).toFixed(digits)} s`;

/** 3 of 12 -> "25%"; of none -> "–" */
export const percentOf = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : '–');

/** How long ago, roughly: "just now", "12 min ago", "5 h ago" (up to 48 h), then "3 days ago". */
export function ago(iso: string, now = Date.now()) {
  const ms = now - Date.parse(iso);
  return ms < 30_000 ? 'just now' : `${duration(ms)} ago`;
}

/** How long, roughly: "12 min", "5 h" (up to 48 h), then "3 days". */
export function duration(ms: number) {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min} min`;
  if (min < 48 * 60) return `${Math.round(min / 60)} h`;
  return `${Math.round(min / 1440)} days`;
}

/** "22.5k" PLN, or the amount itself under a thousand */
const thousands = (pln: number) => (pln >= 1000 ? `${Math.round(pln / 100) / 10}k` : String(pln));

/** A job's monthly pay in PLN, as the AI read it with its verdict: stated by the offer, or (stated false) its estimate. */
export type Pay = { min: number; max: number; stated: boolean };

/** A verdict's salary columns as a pay; null when it has none (judged before the AI was asked). */
export const payOf = (row: { salaryMin: number | null; salaryMax: number | null; salaryStated: boolean | null }) =>
  row.salaryMin !== null && row.salaryMax !== null
    ? { min: row.salaryMin, max: row.salaryMax, stated: row.salaryStated ?? false }
    : null;

/**
 * A monthly pay: "20–25k PLN / month", "~20–25k PLN / month (estimated)" when the AI estimated it; `short`
 * (a list's row): "~20–25k PLN / month (est.)".
 */
export function monthlyPay(salary: Pay, { short = false } = {}) {
  const [low, high] = [thousands(salary.min), thousands(salary.max)];
  const range = low === high ? high : `${low.replace(/k$/, '')}–${high}`;
  if (salary.stated) return `${range} PLN / month`;
  return `~${range} PLN / month (${short ? 'est.' : 'estimated'})`;
}

/** What the estimate's hint says. */
export const ESTIMATED_PAY = 'The AI’s estimate: the ad states no salary.';
