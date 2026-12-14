// The lists' "Salary from" filter (?salary=20000, PLN a month): what an offer pays at most, compared with the
// least you want. Shared by the server (the offers) and the client (the Applied tab filters its list itself).
import type { Pay } from './format';

/** the highest monthly salary (PLN) the filter and Settings' minimum take */
export const MAX_SALARY = 1_000_000;

/** ?salary= or what was typed, as whole PLN a month; 0 (no filter) for nothing or nonsense. */
export function parseMinSalary(value: string | null | undefined): number {
  const salary = Math.round(Number(value || 0));
  return salary > 0 && salary <= MAX_SALARY ? salary : 0;
}

/** what makes it a month's pay, as the AI converts it (lib/ai/openai.ts) */
const PER_MONTH: [RegExp, number][] = [
  [/hour|\bhr?\b|godz/i, 168],
  [/\bday\b|daily|dzie[nń]/i, 21],
  [/fortnight/i, 26 / 12],
  [/week|tydz/i, 52 / 12],
  [/year|\byr\b|annual|rok|roczn/i, 1 / 12],
  [/month|\bmo\b|mies/i, 1],
];
/** without a period, an amount from here up is a month's ("20 000 PLN"); a lower one could be anything */
const LEAST_MONTHLY = 1000;

/** "20 000", "20,000.00", "119,05", "20k"; not the 2 of "B2B" */
const AMOUNT = /(?<![\p{L}\d])(\d{1,3}(?:[\s.,]\d{3})+(?!\d)|\d+)(?:[.,](\d{1,2})(?!\d))?\s*(k\b|tys)?/giu;

/** Another currency than PLN: its sign, or a code ("EUR"; "VAT" isn't one). */
const FOREIGN = /[€$£]|\b(?!VAT\b|UOP\b)[A-Z]{3}\b/;

/** The most one salary ("100–140 PLN net / hour (B2B)") comes to in PLN a month; null: can't tell. */
function topOf(salary: string): number | null {
  const text = salary.replace(/\([^)]*\)/g, ' '); // "(B2B)", "(Eldorado’s figure)"
  if (!/PLN|zł/i.test(text) && FOREIGN.test(text)) return null;
  const amounts = [...text.matchAll(AMOUNT)].map(
    ([, whole, decimals, thousands]) =>
      Number(`${whole.replace(/\D/g, '')}.${decimals || '0'}`) * (thousands ? 1000 : 1),
  );
  if (!amounts.length) return null;
  const top = Math.max(...amounts);
  const times = PER_MONTH.find(([period]) => period.test(text))?.[1] ?? (top >= LEAST_MONTHLY ? 1 : null);
  const monthly = times && Math.round(top * times);
  return monthly && monthly <= MAX_SALARY ? monthly : null;
}

/**
 * What a job pays at most, in PLN a month: as its boards state it (`stated`: their salaries, each maybe several,
 * "…; …"), else as the AI read or estimated it with its verdict (`pay`), as the rows show it. null: neither
 * says, or only in another currency. The amounts as given, B2B or not.
 */
export function topSalary(stated: (string | null | undefined)[], pay: Pick<Pay, 'max'> | null | undefined) {
  const tops = stated
    .flatMap((salary) => salary?.split(';') ?? [])
    .map(topOf)
    .filter((top) => top !== null);
  return tops.length ? Math.max(...tops) : (pay?.max ?? null);
}

/** Does a job that pays `top` at most (topSalary) reach `minSalary`? One whose pay isn't known doesn't. */
export const reaches = (top: number | null, minSalary: number) => !minSalary || (top !== null && top >= minSalary);
