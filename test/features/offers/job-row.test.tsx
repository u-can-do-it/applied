// @vitest-environment jsdom
import type { ComponentProps } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ESTIMATED_PAY } from '@/lib/shared/format';
import { outcomeLabel } from '@/lib/stages';
import {
  appliedCount,
  appliedHere,
  companyShares,
  detailFacts,
  JobRow,
  ringGradient,
  type AppliedThere,
} from '@/features/offers/job-row';
import { WindowButton } from '@/features/offers/row-box';
import { NavProvider } from '@/features/offers/nav';
import { hintOf } from '@/test/render';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

afterEach(cleanup);

// Radix measures the company's hover; jsdom has no ResizeObserver
class NoResize {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal('ResizeObserver', NoResize);

const verdict = { match: true, score: 72, summary: 'React fits.', checks: [], hadDescription: true };

const row = (props: Partial<ComponentProps<typeof JobRow>>) =>
  render(
    <NavProvider>
      <TooltipProvider>
        <ul>
          <li>
            <JobRow
              title="Frontend Developer"
              company="Acme"
              facts={[]}
              rentADev={false}
              boards={[]}
              labels={{}}
              {...props}
            />
          </li>
        </ul>
      </TooltipProvider>
    </NavProvider>,
  );

it('a job the AI is matching: "matching…" where the fit badge goes', () => {
  row({ matching: true });
  expect(screen.getByText('matching…')).toBeTruthy();
});

it('once judged: its score, no longer "matching…"', () => {
  row({ verdict, matching: true });
  expect(screen.queryByText('matching…')).toBeNull();
  expect(screen.getByRole('button', { name: /%/ }).textContent).toBe('72%');
});

it('one the AI isn’t checking (it can’t, or it failed): neither', () => {
  row({});
  expect(screen.queryByText('matching…')).toBeNull();
  // only the title's copy button
  expect(screen.getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual(['Copy the title']);
});

it('where a search of everything matched in the ad or the note: that piece, marked, and where it is', () => {
  row({ snippet: { of: 'more', text: '…We run Kubernetes on AWS', marks: [8, 18] } });
  expect(screen.getByText('Kubernetes').tagName).toBe('MARK');
  const line = (where: string) => screen.getByText(`${where}:`).parentElement as HTMLElement;
  expect(line('In the ad').textContent.trim()).toBe('In the ad: …We run Kubernetes on AWS');
  expect(hintOf(line('In the ad'))).toBe('In the ad');
  cleanup();
  row({ snippet: { of: 'note', text: 'Ask about Kubernetes', marks: [10, 20] } });
  expect(line('In your note').textContent.trim()).toBe('In your note: Ask about Kubernetes');
  expect(hintOf(line('In your note'))).toBe('In your note');
});

it('with companyHref, the company links there', () => {
  row({ companyHref: '/?src=solid&q=Acme' });
  expect(screen.getByRole('link', { name: 'Acme' }).getAttribute('href')).toBe('/?src=solid&q=Acme');
});

it('with onCompany, the company is a button that does it', () => {
  const onCompany = vi.fn();
  row({ onCompany });
  fireEvent.click(screen.getByRole('button', { name: 'Acme' }));
  expect(onCompany).toHaveBeenCalledOnce();
});

it('the title opens the offer in a new tab; a board badge its own', () => {
  row({ href: 'https://justjoin.example/1', boards: [{ src: 'nofluff', url: 'https://nofluff.example/2' }] });
  const title = screen.getByRole('link', { name: 'Frontend Developer' });
  expect([title.getAttribute('href'), title.getAttribute('target')]).toEqual(['https://justjoin.example/1', '_blank']);
  expect(screen.getByRole('link', { name: 'nofluff' }).getAttribute('href')).toBe('https://nofluff.example/2');
});

it('a click on the row opens its window; one on a link, a button or the company is theirs', () => {
  const open = vi.fn();
  const onCompany = vi.fn();
  row({
    href: 'https://justjoin.example/1',
    onCompany,
    facts: [{ key: 'salary', text: '20 000 PLN / month' }],
    verdict,
    after: <WindowButton title="Frontend Developer" onClick={open} />,
  });
  fireEvent.click(screen.getByText('20 000 PLN / month'));
  fireEvent.click(screen.getByText('React fits.'));
  expect(open).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('link', { name: 'Frontend Developer' }));
  fireEvent.click(screen.getByRole('button', { name: 'Acme' }));
  fireEvent.click(screen.getByRole('button', { name: /72%/ }));
  expect(open).toHaveBeenCalledTimes(2);
  expect(onCompany).toHaveBeenCalledOnce();
  // the window's own button: once, not again by the row
  fireEvent.click(screen.getByRole('button', { name: 'Details of Frontend Developer' }));
  expect(open).toHaveBeenCalledTimes(3);
});

it('pointing at the row, or tabbing to its window button, starts loading the window', () => {
  const prefetch = vi.fn();
  row({
    facts: [{ key: 'salary', text: '20 000 PLN / month' }],
    after: <WindowButton title="Frontend Developer" onPrefetch={prefetch} />,
  });
  const button = screen.getByRole('button', { name: 'Details of Frontend Developer' });
  const rowBox = button.closest('[data-row]');
  expect(rowBox).not.toBeNull();
  fireEvent.pointerEnter(rowBox as Element);
  expect(prefetch).toHaveBeenCalledOnce();
  fireEvent.focus(button);
  expect(prefetch).toHaveBeenCalledTimes(2);
});

it('the details line: salary (the first), contract, work mode, where; else the listing’s remote', () => {
  const texts = (facts: ReturnType<typeof detailFacts>) => facts.map((fact) => fact.text);
  expect(
    texts(
      detailFacts({
        salary: '19 300–21 000 PLN / month; 120 PLN / hour (B2B)',
        contract: 'B2B / contract',
        workMode: 'remote',
        location: 'Warszawa',
      }),
    ),
  ).toEqual(['19 300–21 000 PLN / month', 'B2B / contract', 'Remote', 'Warszawa']);
  expect(texts(detailFacts({ workMode: 'hybrid', officeDays: '2 office / 3 home' }, true))).toEqual([
    'Hybrid (2 office / 3 home)',
  ]);
  expect(texts(detailFacts(undefined, true))).toEqual(['Remote']);
  expect(texts(detailFacts(undefined, false))).toEqual(['Office / hybrid']);
  expect(texts(detailFacts(null))).toEqual([]);
});

it('the pay the AI read when the board gives none: as the ad states it, or its estimate, marked; the board’s comes first', () => {
  const stated = { min: 20_000, max: 25_000, stated: true };
  const estimate = { min: 18_000, max: 24_000, stated: false };
  expect(detailFacts({ contract: 'B2B' }, null, stated).slice(0, 1)).toEqual([
    { key: 'salary', text: '20–25k PLN / month', estimated: false },
  ]);
  expect(detailFacts({ salary: '30 000 PLN / month' }, null, estimate)[0].text).toBe('30 000 PLN / month');
  expect(detailFacts(null, null, null)).toEqual([]);
  const facts = detailFacts(null, null, estimate);
  expect(facts).toEqual([{ key: 'salary', text: '~18–24k PLN / month (est.)', estimated: true }]);
  row({ facts });
  const shown = screen.getByText('~18–24k PLN / month (est.)', { exact: false });
  expect(shown.className).toContain('italic');
  expect(hintOf(shown)).toBe(ESTIMATED_PAY);
});

const SUBMITTED = { stage: 'submitted', outcome: 'pending' } as const;
const at = (title: string, status: Pick<AppliedThere, 'stage' | 'outcome'> = SUBMITTED, self = false) => ({
  title,
  day: '12.10.2026',
  self,
  ...status,
});

describe('appliedHere', () => {
  it('says how many applications you have at the company, none too', () => {
    expect(appliedHere([])).toBe('No applications here');
    expect(appliedHere([at('React Developer', SUBMITTED, true)])).toBe('1 application here');
    expect(appliedHere([at('React Developer'), at('Vue Developer', SUBMITTED, true), at('Go Developer')])).toBe(
      '3 applications here',
    );
  });
});

describe('the counter after the company', () => {
  const rejected = { stage: 'technical', outcome: 'failed' } as const;
  const ghosted = { stage: 'submitted', outcome: 'ghosted' } as const;
  const withdrawn = { stage: 'hr', outcome: 'withdrawn' } as const;
  const passed = { stage: 'screening', outcome: 'passed' } as const;

  it('counts how they went: rejected (an offer taken back too), ghosted, and the rest', () => {
    expect(companyShares([at('A'), at('B', passed), at('C', withdrawn)])).toEqual({ ok: 3, rejected: 0, ghosted: 0 });
    expect(
      companyShares([at('A'), at('B', rejected), at('C', ghosted), at('D', { stage: 'offer', outcome: 'failed' })]),
    ).toEqual({ ok: 1, rejected: 2, ghosted: 1 });
  });

  it('draws the ring: green, red, yellow, each its share of the circle', () => {
    expect(ringGradient({ ok: 2, rejected: 1, ghosted: 1 })).toBe(
      'conic-gradient(var(--color-success) 0% 50%, var(--color-destructive) 50% 75%, var(--color-warning) 75% 100%)',
    );
    expect(ringGradient({ ok: 0, rejected: 1, ghosted: 0 })).toBe('conic-gradient(var(--color-destructive) 0% 100%)');
    expect(ringGradient({ ok: 2, rejected: 0, ghosted: 1 })).toBe(
      'conic-gradient(var(--color-success) 0% 66.67%, var(--color-warning) 66.67% 100%)',
    );
  });

  it('says how many there are, each status counted', () => {
    expect(appliedCount([at('A'), at('B', rejected), at('C')])).toBe(
      `3 applications here: 2 ${outcomeLabel('submitted', 'pending').toLowerCase()}, 1 ${outcomeLabel('technical', 'failed').toLowerCase()}`,
    );
  });

  it('shows the count after the company, in its ring; none without applications there', () => {
    row({ onCompany: vi.fn(), companyApplied: [at('A'), at('B', rejected)] });
    const counter = screen.getByText('2').parentElement as HTMLElement;
    expect(counter.textContent).toContain(appliedCount([at('A'), at('B', rejected)]));
    const ring = counter.firstElementChild as HTMLElement;
    expect(ring.getAttribute('style')).toContain('var(--color-destructive) 50% 100%');
    cleanup();
    row({ onCompany: vi.fn(), companyApplied: [] });
    expect(screen.getByRole('button', { name: 'Acme' }).parentElement?.textContent).toBe('Acme');
  });
});

it('the company’s hover lists your applications there as given (the latest first), this job’s own marked, how each went', () => {
  row({
    onCompany: vi.fn(),
    companyApplied: [
      { title: 'Senior React Developer', day: '24.10.2026', self: false, stage: 'technical', outcome: 'failed' },
      { title: 'Frontend Developer', day: '12.09.2026', self: true, ...SUBMITTED },
    ],
  });
  fireEvent.focus(screen.getByRole('button', { name: 'Acme' }));
  const hover = screen.getByRole('tooltip');
  expect(hover.textContent).toContain('2 applications here');
  const items = [...document.querySelectorAll('[data-slot=tooltip-content] li')].map((li) => li.textContent);
  expect(items).toEqual([
    `24.10.2026Senior React Developer${outcomeLabel('technical', 'failed')}`,
    `12.09.2026Frontend Developer· this job${outcomeLabel('submitted', 'pending')}`,
  ]);
  expect(hover.textContent).toContain('A click searches for Acme');
});

it('the hover lists five applications, and counts the rest', () => {
  row({
    onCompany: vi.fn(),
    companyApplied: Array.from({ length: 7 }, (_, i) => ({ ...at(`Job ${i}`), day: '01.10.2026' })),
  });
  fireEvent.focus(screen.getByRole('button', { name: 'Acme' }));
  const items = [...document.querySelectorAll('[data-slot=tooltip-content] li')].map((li) => li.textContent);
  expect(items.slice(-2)).toEqual([`01.10.2026Job 4${outcomeLabel('submitted', 'pending')}`, 'and 2 more']);
});
