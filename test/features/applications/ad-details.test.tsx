// @vitest-environment jsdom
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { AdDetails } from '@/features/applications/ad-details';
import { ESTIMATED_PAY } from '@/lib/shared/format';
import { hintOf, render } from '@/test/render';

afterEach(cleanup);

const dots = (item: HTMLElement) => [...item.querySelectorAll('[aria-hidden] > span')];

it('shows the tech stack as a row of its own: each level in words, and as dots out of 5', () => {
  render(
    <AdDetails
      details={{
        salary: '20 000 PLN / month (B2B)',
        skills: [
          { name: 'English', note: 'C1' },
          { name: 'React', level: 4 },
          { name: 'Docker', level: 1 },
        ],
      }}
    />,
  );
  expect(screen.getByText('Tech stack')).toBeTruthy();
  const [english, react, docker] = screen.getAllByRole('listitem');
  expect(within(english).getByText('C1')).toBeTruthy();
  expect(dots(english)).toHaveLength(0); // a language: its level, no dots
  expect(within(react).getByText('Advanced')).toBeTruthy();
  expect(dots(react).map((dot) => dot.classList.contains('bg-brand'))).toEqual([true, true, true, true, false]);
  expect(within(docker).getByText('Nice to have')).toBeTruthy();
});

it('no skills read (or none named): no row', () => {
  render(<AdDetails details={{ salary: 'x', skills: [] }} />);
  expect(screen.queryByText('Tech stack')).toBeNull();
});

it('no salary from the board: the pay the AI read from the ad, or its estimate, marked as one', () => {
  render(<AdDetails details={{}} pay={{ min: 20_000, max: 25_000, stated: true }} />);
  expect(screen.getByText('20–25k PLN / month')).toBeTruthy();
  cleanup();
  render(<AdDetails details={{}} pay={{ min: 18_000, max: 24_000, stated: false }} />);
  const estimate = screen.getByText('~18–24k PLN / month (estimated)', { exact: false });
  expect(hintOf(estimate)).toBe(ESTIMATED_PAY);
  cleanup();
  render(<AdDetails details={{ salary: '30 000 PLN / month' }} pay={{ min: 18_000, max: 24_000, stated: false }} />);
  expect(screen.getByText('30 000 PLN / month')).toBeTruthy(); // the board's wins
  expect(screen.queryByText(/estimated/)).toBeNull();
});
