// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CLEAR_SALARY, SALARY_FROM, SalaryFrom } from '@/components/salary-from';
import { TooltipProvider } from '@/components/ui/tooltip';

afterEach(cleanup);

const ui = (value: number, onCommit: (salary: number) => void) => (
  <TooltipProvider>
    <SalaryFrom value={value} onCommit={onCommit} />
  </TooltipProvider>
);
const box = () => screen.getByLabelText<HTMLInputElement>(SALARY_FROM);
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });

it('filters with Enter or by leaving the box, not while typing, and once', () => {
  const onCommit = vi.fn();
  const { rerender } = render(ui(0, onCommit));
  type('20000');
  expect(onCommit).not.toHaveBeenCalled();
  fireEvent.submit(box());
  expect(onCommit).toHaveBeenCalledExactlyOnceWith(20_000);
  rerender(ui(20_000, onCommit));
  fireEvent.blur(box());
  expect(onCommit).toHaveBeenCalledOnce();
  type('25000');
  fireEvent.blur(box());
  expect(onCommit).toHaveBeenLastCalledWith(25_000);
});

it('its × or an empty box takes it off', () => {
  const onCommit = vi.fn();
  render(ui(20_000, onCommit));
  fireEvent.click(screen.getByRole('button', { name: CLEAR_SALARY }));
  expect(onCommit).toHaveBeenLastCalledWith(0);
  type('');
  fireEvent.blur(box());
  expect(onCommit).toHaveBeenLastCalledWith(0);
});

it('follows the URL (Back), and drops a number that can’t be one', () => {
  const onCommit = vi.fn();
  const { rerender } = render(ui(20_000, onCommit));
  rerender(ui(15_000, onCommit));
  expect(box().value).toBe('15000');
  type('-5');
  fireEvent.blur(box());
  expect(box().value).toBe('15000');
  expect(onCommit).not.toHaveBeenCalled();
});
