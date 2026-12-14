'use client';

import { use } from 'react';
import { ArrowDownWideNarrowIcon, CalendarIcon, SearchIcon, SparklesIcon, TextSearchIcon, XIcon } from 'lucide-react';
import { DateRangePicker, RANGE_PLACEHOLDER } from '@/components/date-range-picker';
import { everythingChip, searchBox, searchInput, searchPlaceholder } from '@/components/search-field';
import { SalaryFrom, SalaryFromFallback } from '@/components/salary-from';
import { TimeZone } from '@/components/time-zone';
import { CHIP, CHIP_LABEL, CHIPS, LevelChips, LevelChipsFallback } from '@/components/filter-chips';
import { validDay } from '@/lib/dates';
import { cn } from '@/lib/shared/cn';
import type { BoardOption } from '@/lib/listings/board-filter';
import { DAY_PRESETS, FITS, ORDERS, orderOf, withParams } from '@/lib/shared/search-params';
import { parseMinSalary } from '@/lib/shared/salary';
import { parseLevels } from '@/lib/shared/seniority';
import { NavLink, useNav } from './nav';
import { MinFit } from './min-fit';
import { SearchBox } from './search-box';

// The board and date chips: links that change the list's filter in the URL (NavLink: prefetched, middle-click
// opens a new tab, without JS a plain link; navigate() lights the chip up on the click frame), in a <nav>
// with aria-current on the one in use. Drawn as shadcn toggles; they are not a ToggleGroup, whose radio
// buttons would lose all of that.

function BoardChips({ query, path, boards }: { query: URLSearchParams; path: string; boards: BoardOption[] }) {
  const raw = query.get('src') ?? '';
  const src = boards.some((board) => board.id === raw) ? raw : '';
  return (
    <nav className={cn(CHIPS, 'mt-3 mb-2')} aria-label="Filter by board">
      <NavLink className={CHIP} aria-current={!src ? 'true' : undefined} href={withParams(query, { src: null }, path)}>
        All
      </NavLink>
      {boards.map(({ id: board, label: name }) => (
        <NavLink
          key={board}
          className={CHIP}
          aria-current={src === board ? 'true' : undefined}
          href={withParams(query, { src: board }, path)}
        >
          {name}
        </NavLink>
      ))}
    </nav>
  );
}

const LEVEL_ROW = 'mb-2 flex flex-wrap items-center gap-x-4 gap-y-2';

/**
 * The job's level (?level=mid,senior): any, or one or more of them; then the least it pays a month
 * (?salary=20000).
 */
function LevelAndSalary({ query, path }: { query: URLSearchParams; path: string }) {
  const { navigate } = useNav();
  return (
    <div className={LEVEL_ROW}>
      <LevelChips
        levels={parseLevels(query.get('level'))}
        chip={({ label, on, level }) => (
          <NavLink className={CHIP} aria-current={on ? 'true' : undefined} href={withParams(query, { level }, path)}>
            {label}
          </NavLink>
        )}
      />
      <SalaryFrom
        value={parseMinSalary(query.get('salary'))}
        onCommit={(salary) => navigate(withParams(query, { salary: salary || null }, path))}
      />
    </div>
  );
}

const FIT_LABEL = (
  <span className={CHIP_LABEL}>
    <SparklesIcon className="text-brand" /> AI fit
  </span>
);

const ORDER_LABEL = (
  <span className={CHIP_LABEL}>
    <ArrowDownWideNarrowIcon /> Order
  </span>
);

/** The list's order (?order=): by day, newest first or each day's best fit first; a search's best match first too. */
function OrderChips({ query, path }: { query: URLSearchParams; path: string }) {
  const searching = Boolean(query.get('q'));
  const order = orderOf(query.get('order'), searching);
  return (
    <nav className={cn(CHIPS, 'items-center')} aria-label="Order">
      {ORDER_LABEL}
      {ORDERS.filter((option) => searching || !option.search).map((option) => (
        <NavLink
          key={option.order}
          className={CHIP}
          aria-current={order === option.order ? 'true' : undefined}
          // newest first is the order without a search: the URL leaves it out
          href={withParams(query, { order: option.order === 'new' && !searching ? null : option.order }, path)}
        >
          {option.label}
        </NavLink>
      ))}
    </nav>
  );
}

/**
 * The AI's verdict (the active profile's): every offer, its matches or the ones it rejected; then the
 * minimum fit, which leaves the low ones out of every offer (a setting, not the URL's); then the order.
 */
function FitChips({ query, path, minFit }: { query: URLSearchParams; path: string; minFit: number }) {
  const raw = query.get('fit') ?? '';
  const fit = FITS.some((option) => option.fit === raw) ? raw : '';
  return (
    <div className={cn(CHIPS, 'mb-2 items-center gap-x-4')}>
      <nav className={cn(CHIPS, 'items-center')} aria-label="Filter by AI fit">
        {FIT_LABEL}
        {FITS.map((option) => (
          <NavLink
            key={option.fit}
            className={CHIP}
            aria-current={fit === option.fit ? 'true' : undefined}
            href={withParams(query, { fit: option.fit }, path)}
          >
            {option.label}
          </NavLink>
        ))}
      </nav>
      <MinFit minFit={minFit} />
      <OrderChips query={query} path={path} />
    </div>
  );
}

function DateFilter({ query, path }: { query: URLSearchParams; path: string }) {
  const { navigate } = useNav();
  const days = query.get('days') ?? '';
  const from = validDay(query.get('from'));
  const to = validDay(query.get('to'));
  const custom = !days && Boolean(from || to);

  return (
    <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-2">
      <nav className={CHIPS} aria-label="Filter by date">
        {DAY_PRESETS.map((preset) => (
          <NavLink
            key={preset.label}
            className={CHIP}
            aria-current={!custom && days === preset.days ? 'true' : undefined}
            // a preset replaces any custom range
            href={withParams(query, { days: preset.days, from: null, to: null }, path)}
          >
            {preset.label}
          </NavLink>
        ))}
      </nav>
      <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
        {/* a custom range replaces the preset */}
        <DateRangePicker
          label="First seen"
          from={from}
          to={to}
          highlighted={custom}
          onCommit={(range) => navigate(withParams(query, { ...range, days: null }, path))}
        />
        {custom && (
          <NavLink
            className="px-1 text-lg leading-none text-muted-foreground no-underline hover:text-foreground"
            href={withParams(query, { from: null, to: null }, path)}
            aria-label="Clear date range"
          >
            <XIcon />
          </NavLink>
        )}
      </div>
    </div>
  );
}

export function Controls({
  boards,
  tz,
  minFit,
}: {
  boards: Promise<BoardOption[]>;
  tz: Promise<string>;
  minFit: Promise<number>;
}) {
  const { query, path } = useNav(); // optimistic: chips light up on the click frame
  return (
    <>
      <SearchBox query={query} />
      <BoardChips query={query} path={path} boards={use(boards)} />
      <LevelAndSalary query={query} path={path} />
      <TimeZone tz={use(tz)}>
        <DateFilter query={query} path={path} />
      </TimeZone>
      <FitChips query={query} path={path} minFit={use(minFit)} />
    </>
  );
}

// Static-shell version for the very first HTML, before the URL is known
/** `labels`: the boards the filters show from the start */
export function ControlsFallback({ labels }: { labels: string[] }) {
  return (
    <>
      <div className={searchBox} aria-hidden="true">
        <SearchIcon className="size-4.5" />
        <input disabled placeholder={searchPlaceholder(false)} className={searchInput} />
        <span className={everythingChip}>
          <TextSearchIcon className="size-3.5" /> Everything
        </span>
      </div>
      <div className="mt-3 mb-2 flex flex-wrap gap-1.5" aria-hidden="true">
        {['All', ...labels].map((name) => (
          <span key={name} className={CHIP}>
            {name}
          </span>
        ))}
      </div>
      <div className={LEVEL_ROW}>
        <LevelChipsFallback />
        <SalaryFromFallback />
      </div>
      <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-2" aria-hidden="true">
        <div className="flex flex-wrap gap-1.5">
          {DAY_PRESETS.map((preset) => (
            <span key={preset.label} className={CHIP}>
              {preset.label}
            </span>
          ))}
        </div>
        <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
          <span className="inline-flex h-7 items-center gap-1.5 rounded-full border bg-card px-2.5">
            <CalendarIcon className="size-3.5" />
            {RANGE_PLACEHOLDER}
          </span>
        </div>
      </div>
      <div className={cn(CHIPS, 'mb-2 items-center gap-x-4')} aria-hidden="true">
        <div className={cn(CHIPS, 'items-center')}>
          {FIT_LABEL}
          {FITS.map((option) => (
            <span key={option.fit} className={CHIP}>
              {option.label}
            </span>
          ))}
        </div>
        <span className="h-7" />
        <div className={cn(CHIPS, 'items-center')}>
          {ORDER_LABEL}
          {ORDERS.filter((option) => !option.search).map((option) => (
            <span key={option.order} className={CHIP}>
              {option.label}
            </span>
          ))}
        </div>
      </div>
    </>
  );
}
