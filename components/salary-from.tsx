'use client';

import { useId, useState } from 'react';
import { BanknoteIcon, XIcon } from 'lucide-react';
import { CHIP_LABEL } from '@/components/filter-chips';
import { Hint } from '@/components/hint';
import { cn } from '@/lib/shared/cn';
import { MAX_SALARY, parseMinSalary } from '@/lib/shared/salary';

// The lists' "Salary from" (lib/shared/salary.ts), by the level chips on both tabs: the least an offer pays,
// PLN a month. Applied with Enter or by leaving the box, taken off with its × or by emptying it.

export const SALARY_FROM = 'Salary from';
export const CLEAR_SALARY = 'Clear the salary filter';

const BOX = 'flex items-center gap-1.5 text-[13px] text-muted-foreground';
const FIELD =
  'h-7 w-24 rounded-full border bg-card px-2.5 text-[13px] text-foreground placeholder:text-muted-foreground/60';
const PLACEHOLDER = '20000';

export function SalaryFrom({
  value,
  onCommit,
}: {
  /** PLN a month; 0: no filter */
  value: number;
  onCommit: (salary: number) => void;
}) {
  const id = useId();
  const saved = value ? String(value) : '';
  const [text, setText] = useState(saved);
  // the URL changed (Back, another filter's link): the box follows. While rendering, so there's no extra render
  const [shown, setShown] = useState(value);
  if (shown !== value) {
    setShown(value);
    setText(saved);
  }
  const commit = () => {
    const salary = parseMinSalary(text);
    // nonsense changes nothing: the box goes back to what's filtered by
    if (text.trim() && !salary && Number(text) !== 0) {
      setText(saved);
      return;
    }
    setText(salary ? String(salary) : '');
    if (salary !== value) onCommit(salary);
  };

  return (
    <form
      className={BOX}
      noValidate // a number between the steps (20500) is fine
      onSubmit={(event) => {
        event.preventDefault();
        commit();
      }}
    >
      <Hint text="The top of the offer’s range: the salary its board states, else the one the AI read or estimated. Offers with no known pay are left out.">
        <label htmlFor={id} className={CHIP_LABEL}>
          <BanknoteIcon /> {SALARY_FROM}
        </label>
      </Hint>
      <input
        id={id}
        type="number"
        inputMode="numeric"
        min={0}
        max={MAX_SALARY}
        step={1000}
        placeholder={PLACEHOLDER}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        className={cn(FIELD, value > 0 && 'border-foreground')}
      />
      PLN / month
      {value > 0 && (
        <button
          type="button"
          className="inline-flex size-5 items-center justify-center rounded-full hover:text-foreground"
          aria-label={CLEAR_SALARY}
          onClick={() => {
            setText('');
            onCommit(0);
          }}
        >
          <XIcon className="size-3.5" />
        </button>
      )}
    </form>
  );
}

/** The same before the URL is known (the offers' static shell). */
export function SalaryFromFallback() {
  return (
    <div className={BOX} aria-hidden="true">
      <span className={CHIP_LABEL}>
        <BanknoteIcon /> {SALARY_FROM}
      </span>
      <input disabled placeholder={PLACEHOLDER} className={FIELD} />
      PLN / month
    </div>
  );
}
