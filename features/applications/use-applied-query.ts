'use client';

import { useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Application } from '@/lib/applications';
import { validDay } from '@/lib/dates';
import { parseMinSalary } from '@/lib/shared/salary';
import { parseLevels } from '@/lib/shared/seniority';
import { useZone } from '@/components/time-zone';
import { filterOf } from './status-filter';

// The Applied tab's search, status filter, dates, job levels and least salary, kept in the URL (?q=, ?in=all:
// the search reads everything, ?status=, ?from=, ?to=, ?level=mid,senior and ?salary=20000 as on the offers): a
// reload, a link or Back shows the same list. Written with the History API, which Next's router follows
// (useSearchParams) without asking the server for the page again: the list is filtered here.

/** The days you applied in (ISO, both ends included; '' for open), and whether an application is in them. */
export type AppliedRange = { from: string; to: string; test: (app: Pick<Application, 'appliedAt'>) => boolean };

export function useAppliedQuery() {
  const params = useSearchParams();
  const zone = useZone();
  const status = params.get('status');
  const filter = useMemo(() => filterOf(status), [status]);
  const [search, setSearch] = useSearchText(params.get('q') ?? '');
  // the search reads the note and the ad too (its details and text), as the offers' does with ?in=all
  const everything = params.get('in') === 'all';
  const setEverything = (on: boolean) => writeParams({ in: on ? 'all' : null }, { push: true });
  // a step that Back takes back, like the offers' chips
  const setFilter = (id: string | null) => writeParams({ status: id }, { push: true });

  const level = params.get('level');
  const levels = useMemo(() => parseLevels(level), [level]);
  /** `next`: the ?level= a chip leads to (lib/shared/seniority.ts toggleLevel; null: any) */
  const setLevels = (next: string | null) => writeParams({ level: next }, { push: true });

  const minSalary = parseMinSalary(params.get('salary'));
  /** the least a job pays, PLN a month; 0: any */
  const setMinSalary = (salary: number) => writeParams({ salary: salary ? String(salary) : null }, { push: true });

  const from = validDay(params.get('from'));
  const to = validDay(params.get('to'));
  const range = useMemo<AppliedRange | null>(() => {
    if (!from && !to) return null;
    // a reversed range is swapped, as on the offers
    const [first, last] = from && to && from > to ? [to, from] : [from, to];
    return {
      from,
      to,
      // the day you applied in the app's time zone (what the list's day headings show)
      test: (app) => {
        const day = zone.day(app.appliedAt);
        return (!first || day >= first) && (!last || day <= last);
      },
    };
  }, [from, to, zone]);
  const setRange = (dates: { from?: string; to?: string }) =>
    writeParams(Object.fromEntries(Object.entries(dates).map(([name, day]) => [name, validDay(day) || null])), {
      push: true,
    });

  /** a company's name as the search, the status filter, the dates, the levels and the salary dropped (one step Back takes back) */
  const searchAll = (text: string) => {
    writeParams({ status: null, from: null, to: null, level: null, salary: null }, { push: true });
    setSearch(text);
  };

  return {
    search,
    setSearch,
    searchAll,
    everything,
    setEverything,
    filter,
    setFilter,
    range,
    setRange,
    levels,
    setLevels,
    minSalary,
    setMinSalary,
  };
}

/**
 * The search box's text: in the list at once, in ?q= once you stop typing (a browser allows only so
 * many URL changes a second, and a page's history needs no entry per letter).
 */
function useSearchText(fromUrl: string) {
  const [text, setText] = useState(fromUrl);
  const written = useRef(fromUrl);

  // follow the URL when it changes from outside (Back / Forward)
  useEffect(() => {
    if (fromUrl !== written.current) {
      written.current = fromUrl;
      setText(fromUrl);
    }
  }, [fromUrl]);

  useEffect(() => {
    const next = text.trim();
    if (next === written.current) return;
    const timer = setTimeout(() => {
      written.current = next;
      writeParams({ q: next });
    }, 250);
    return () => clearTimeout(timer);
  }, [text]);

  return [text, setText] as const;
}

type Param = 'q' | 'in' | 'status' | 'from' | 'to' | 'level' | 'salary';

/** Sets (or, empty, removes) parameters of the page's URL, keeping the others. */
function writeParams(values: Partial<Record<Param, string | null>>, { push = false } = {}) {
  const params = new URLSearchParams(window.location.search);
  const changed = Object.entries(values).filter(([name, value]) => (params.get(name) ?? '') !== (value ?? ''));
  if (!changed.length) return;
  for (const [name, value] of changed) {
    if (value) params.set(name, value);
    else params.delete(name);
  }
  const query = params.toString();
  // the hash too: a window open over the list (use-back-closes.ts) stays in the URL
  const url = (query ? `?${query}` : window.location.pathname) + window.location.hash;
  if (push) window.history.pushState(null, '', url);
  else window.history.replaceState(null, '', url);
}
