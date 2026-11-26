// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { celebrate } from '@/components/celebrate';

const canvas = () => document.querySelector('canvas[data-celebrate]');
// jsdom has no matchMedia; every browser does
const reducedMotion = (matches: boolean) => vi.stubGlobal('matchMedia', (query: string) => ({ matches, media: query }));
// jsdom draws nothing (no canvas package): a 2d context that takes every call
const drawable = () =>
  vi
    .spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue(new Proxy({}, { get: () => () => {}, set: () => true }) as never);

describe('celebrate', () => {
  let now = 0;
  const frames: FrameRequestCallback[] = [];
  beforeEach(() => {
    now = 0;
    frames.length = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => frames.push(fn));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it('puts nothing on the page where there is no canvas or audio (jsdom has neither)', () => {
    reducedMotion(false);
    expect(() => celebrate()).not.toThrow();
    expect(canvas()).toBeNull();
  });

  it('puts an overlay up that lets clicks through, and takes it down when the sparks are gone', () => {
    reducedMotion(false);
    drawable();
    celebrate();
    const overlay = canvas() as HTMLCanvasElement;
    expect(overlay.style.pointerEvents).toBe('none');
    expect(overlay.getAttribute('aria-hidden')).toBe('true');

    for (let next = frames.shift(); next && now < 20_000; next = frames.shift()) {
      now += 16;
      next(now);
    }
    expect(canvas()).toBeNull();
    expect(now).toBeLessThan(8100);
  });

  it('shows no fireworks with reduced motion', () => {
    reducedMotion(true);
    drawable();
    celebrate();
    expect(canvas()).toBeNull();
  });
});
