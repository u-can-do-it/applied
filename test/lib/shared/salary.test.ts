import { describe, expect, it } from 'vitest';
import { MAX_SALARY, parseMinSalary, reaches, topSalary } from '@/lib/shared/salary';

const top = (salary: string) => topSalary([salary], null);

describe('topSalary', () => {
  it('reads the top of the range a board states, whatever its spaces and words', () => {
    expect(top('20 200–23 500 PLN / month')).toBe(23_500);
    expect(top('20 200–23 500 PLN / month')).toBe(23_500);
    expect(top('9000 PLN / month (UoP)')).toBe(9000);
    expect(top('16 000–19 000 PLN gross / month (UoP)')).toBe(19_000);
    expect(top('25 200–31 500 PLN / month (Eldorado’s figure)')).toBe(31_500);
    expect(top('from 18 000 PLN / month')).toBe(18_000);
    expect(top('PLN 20,000.00/mo - PLN 25,000.00/mo')).toBe(25_000);
  });

  it('makes an hour’s, a day’s and a year’s pay a month’s', () => {
    expect(top('100–140 PLN net + VAT / hour (B2B)')).toBe(140 * 168);
    expect(top('119,05 PLN / hour (B2B)')).toBe(Math.round(119.05 * 168));
    expect(top('1 000–1 200 PLN / day (B2B)')).toBe(1200 * 21);
    expect(top('240 000 PLN / year')).toBe(20_000);
  });

  it('takes the highest of several contracts, and of several boards', () => {
    expect(top('100–140 PLN / hour (B2B); 9000 PLN / month (UoP)')).toBe(140 * 168);
    expect(topSalary([null, '20 000 PLN / month', '24 000 PLN / month'], null)).toBe(24_000);
  });

  it('reads one typed by hand: no period, "k"', () => {
    expect(top('20–25k')).toBe(25_000);
    expect(top('10 000–17 000 PLN')).toBe(17_000);
    expect(top('150 zł/h')).toBe(150 * 168);
    expect(top('150 PLN')).toBeNull(); // an hour's? a day's?
  });

  it('what the boards state comes before the AI’s pay, which stands in for another currency or nothing', () => {
    expect(topSalary(['20 000 PLN / month'], { max: 30_000 })).toBe(20_000);
    expect(topSalary(['From 72 800 EUR / year (UoP)'], { max: 26_000 })).toBe(26_000);
    expect(topSalary(['$120k–150k / year'], null)).toBeNull();
    expect(topSalary([], { max: 24_000 })).toBe(24_000);
    expect(topSalary([null, undefined, 'competitive'], null)).toBeNull();
  });
});

describe('reaches', () => {
  it('the top of the range counts; a pay not known doesn’t, unless there’s no minimum', () => {
    expect([reaches(24_000, 24_000), reaches(24_000, 24_001)]).toEqual([true, false]);
    expect([reaches(null, 1), reaches(null, 0)]).toEqual([false, true]);
  });
});

describe('parseMinSalary', () => {
  it('whole PLN up to the most; anything else is no filter', () => {
    expect(['20000', '20000.4', String(MAX_SALARY)].map(parseMinSalary)).toEqual([20_000, 20_000, MAX_SALARY]);
    for (const value of ['', '0', '-5', 'a lot', String(MAX_SALARY + 1), null, undefined])
      expect(parseMinSalary(value)).toBe(0);
  });
});
