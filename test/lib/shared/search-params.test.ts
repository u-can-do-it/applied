import { describe, expect, it } from 'vitest';
import { seconds } from '@/lib/shared/format';
import { one, orderOf, parseOfferQuery } from '@/lib/shared/search-params';

describe('one', () => {
  it('reads the first value of a repeated parameter, and a missing one as empty', () => {
    expect(one(['a', 'b'])).toBe('a');
    expect(one('a')).toBe('a');
    expect(one(undefined)).toBe('');
  });
});

describe('parseOfferQuery', () => {
  it('keeps the filters that make sense', () => {
    expect(
      parseOfferQuery({ q: 'react', src: 'justjoin', page: '2', days: '7', fit: 'rejected', new: '1', archived: '1' }),
    ).toEqual({
      q: 'react',
      everything: false,
      src: 'justjoin',
      levels: [],
      minSalary: 0,
      page: 2,
      days: '7',
      from: '',
      to: '',
      fit: 'rejected',
      latest: true,
      archived: true,
      byDate: false,
      byFit: false,
    });
  });

  it('reads the levels, one or more: ?level=mid,senior', () => {
    expect(parseOfferQuery({ level: 'senior,mid' }).levels).toEqual(['mid', 'senior']);
    expect(parseOfferQuery({ level: 'none' }).levels).toEqual(['none']);
  });

  it('reads the least salary, whole PLN a month: ?salary=20000', () => {
    expect(parseOfferQuery({ salary: '20000' }).minSalary).toBe(20_000);
    expect(parseOfferQuery({ salary: '-5' }).minSalary).toBe(0);
  });

  it("orders a search's jobs newest first with ?order=new, and only a search's", () => {
    expect(parseOfferQuery({ q: 'Acme', order: 'new' }).byDate).toBe(true);
    expect(parseOfferQuery({ order: 'new' }).byDate).toBe(false);
  });

  it("orders by fit with ?order=fit, a search's jobs too", () => {
    expect(parseOfferQuery({ order: 'fit' })).toMatchObject({ byFit: true, byDate: false });
    expect(parseOfferQuery({ q: 'Acme', order: 'fit' })).toMatchObject({ byFit: true, byDate: false });
    expect(parseOfferQuery({ order: 'best' }).byFit).toBe(false);
  });

  it('searches everything with ?in=all', () => {
    expect(parseOfferQuery({ q: 'kubernetes', in: 'all' }).everything).toBe(true);
    expect(parseOfferQuery({ q: 'kubernetes', in: 'some' }).everything).toBe(false);
  });

  it('keeps a fit tier', () => {
    expect(parseOfferQuery({ fit: 'good' }).fit).toBe('good');
    expect(parseOfferQuery({ fit: 'fair' }).fit).toBe('fair');
  });

  it('drops what does not', () => {
    expect(
      parseOfferQuery({
        q: 'x'.repeat(300),
        src: 'Not a board',
        page: '-3',
        days: '12',
        from: '2026-02-30',
        new: 'y',
        fit: 'yes',
        level: 'boss',
        salary: 'a lot',
      }),
    ).toEqual({
      q: 'x'.repeat(200),
      everything: false,
      src: '',
      levels: [],
      minSalary: 0,
      page: 0,
      days: '',
      from: '',
      to: '',
      fit: '',
      latest: false,
      archived: false,
      byDate: false,
      byFit: false,
    });
  });

  it('a day preset wins over a range', () => {
    expect(parseOfferQuery({ days: 'yesterday', from: '2026-10-01', to: '2026-10-02' })).toMatchObject({
      days: 'yesterday',
      from: '',
      to: '',
    });
    expect(parseOfferQuery({ from: '2026-10-01', to: '2026-10-02' })).toMatchObject({
      days: '',
      from: '2026-10-01',
      to: '2026-10-02',
    });
  });
});

describe('orderOf', () => {
  it("lights up the order the list has: a search's best match first unless asked otherwise, else newest first", () => {
    expect([orderOf(null, true), orderOf('new', true), orderOf('fit', true)]).toEqual(['', 'new', 'fit']);
    expect([orderOf(null, false), orderOf('new', false), orderOf('fit', false)]).toEqual(['new', 'new', 'fit']);
    expect(orderOf('nonsense', false)).toBe('new');
  });
});

describe('seconds', () => {
  it('shows tenths under 10 s, unless asked for a fixed precision', () => {
    expect(seconds(1234)).toBe('1.2 s');
    expect(seconds(12_345)).toBe('12 s');
    expect(seconds(12_345, 1)).toBe('12.3 s');
  });
});
