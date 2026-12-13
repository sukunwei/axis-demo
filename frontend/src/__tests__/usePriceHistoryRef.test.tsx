import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
  usePriceHistoryRef,
  SAMPLE_INTERVAL_MS,
  HISTORY_SPAN_MS,
  HISTORY_REFRESH_MS,
} from '../hooks/usePriceHistoryRef';
import { marketStore } from '../stores/store-instances';
import type { MarketItem, PricePoint } from '../lib/protocol';

const { historyHandlers, requestHistory } = vi.hoisted(() => ({
  historyHandlers: new Map<string, (points: PricePoint[]) => void>(),
  requestHistory: vi.fn(),
}));

vi.mock('../ws/client', () => ({
  wsClient: {
    onHistory: (symbol: string, handler: (points: PricePoint[]) => void) => {
      historyHandlers.set(symbol, handler);
      return () => {
        historyHandlers.delete(symbol);
      };
    },
    requestHistory: (symbol: string, since: number) => {
      requestHistory(symbol, since);
    },
  },
}));

const mkItem = (symbol: string, price: number, ts: number): MarketItem => ({
  symbol,
  price,
  dayOpen: price,
  dayHigh: price,
  dayLow: price,
  volume24h: 1000,
  changePercent: 0,
  ts,
});

describe('usePriceHistoryRef', () => {
  /**
   * Advance the fake clock. The sampler is frame-driven, so it needs two
   * extra frames of slack for the last sample slot to be reached.
   */
  function advance(ms: number): void {
    act(() => {
      vi.advanceTimersByTime(ms + 32);
    });
  }

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'requestAnimationFrame',
        'cancelAnimationFrame',
        'Date',
      ],
    });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    historyHandlers.clear();
    requestHistory.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('samples on a fixed cadence even when the feed pushes nothing', () => {
    const t0 = Date.now();
    marketStore.applySnapshot([mkItem('BTC', 100, t0)]);

    const { result } = renderHook(() => usePriceHistoryRef('BTC'));

    // One immediate sample, then one every SAMPLE_INTERVAL_MS
    expect(result.current.current).toHaveLength(1);

    act(() => {
      advance(SAMPLE_INTERVAL_MS * 4);
    });

    expect(result.current.current).toHaveLength(5);
  });

  it('spaces samples evenly in time', () => {
    const t0 = Date.now();
    marketStore.applySnapshot([mkItem('BTC', 100, t0)]);

    const { result } = renderHook(() => usePriceHistoryRef('BTC'));

    act(() => {
      advance(SAMPLE_INTERVAL_MS * 3);
    });

    const gaps = result.current.current
      .slice(1)
      .map((p, i) => p.timestamp - result.current.current[i].timestamp);

    expect(gaps).toEqual([SAMPLE_INTERVAL_MS, SAMPLE_INTERVAL_MS, SAMPLE_INTERVAL_MS]);
  });

  it('keeps the series ending at ~now, never lagging behind the clock', () => {
    const t0 = Date.now();
    marketStore.applySnapshot([mkItem('BTC', 100, t0)]);

    const { result } = renderHook(() => usePriceHistoryRef('BTC'));

    act(() => {
      advance(SAMPLE_INTERVAL_MS * 10);
    });

    const last = result.current.current[result.current.current.length - 1];
    expect(Date.now() - last.timestamp).toBeLessThanOrEqual(SAMPLE_INTERVAL_MS);
  });

  it('prunes points that fall out of the visible window', () => {
    const t0 = Date.now();
    marketStore.applySnapshot([mkItem('BTC', 100, t0)]);
    marketStore.applyDiffBatch([{ symbol: 'BTC', price: 101, ts: t0 + 1_000 }]);

    const { result } = renderHook(() => usePriceHistoryRef('BTC'));

    // seeded from the collected price history + first sample
    expect(result.current.current.length).toBeGreaterThanOrEqual(2);

    act(() => {
      advance(HISTORY_SPAN_MS + 2_000);
    });

    const buf = result.current.current;
    expect(Date.now() - buf[0].timestamp).toBeLessThanOrEqual(HISTORY_SPAN_MS + SAMPLE_INTERVAL_MS);
    // stale seeded points are gone
    expect(buf[0].timestamp).toBeGreaterThan(t0);
  });

  it('resets the buffer when the symbol changes', () => {
    const t0 = Date.now();
    marketStore.applySnapshot([mkItem('BTC', 100, t0), mkItem('ETH', 50, t0)]);

    const { result, rerender } = renderHook(({ symbol }: { symbol: string }) => usePriceHistoryRef(symbol), {
      initialProps: { symbol: 'BTC' },
    });

    act(() => {
      advance(SAMPLE_INTERVAL_MS * 2);
    });
    expect(result.current.current).toHaveLength(3);

    rerender({ symbol: 'ETH' });
    act(() => {
      advance(SAMPLE_INTERVAL_MS);
    });

    // only the new symbol's samples remain
    expect(result.current.current).toHaveLength(2);
  });

  it('requests the visible window from the server on mount', () => {
    const t0 = Date.now();
    marketStore.applySnapshot([mkItem('BTC', 100, t0)]);

    renderHook(() => usePriceHistoryRef('BTC'));

    expect(requestHistory).toHaveBeenCalledWith('BTC', t0 - HISTORY_SPAN_MS);
  });

  it('refreshes the window request so the past stays filled', () => {
    const t0 = Date.now();
    marketStore.applySnapshot([mkItem('BTC', 100, t0)]);

    renderHook(() => usePriceHistoryRef('BTC'));
    expect(requestHistory).toHaveBeenCalledTimes(1);

    advance(HISTORY_REFRESH_MS);
    expect(requestHistory).toHaveBeenCalledTimes(2);

    // the refreshed request covers the window that just moved forward
    const firstCall = requestHistory.mock.calls[0];
    const lastCall = requestHistory.mock.calls[requestHistory.mock.calls.length - 1];
    expect(lastCall[0]).toBe('BTC');
    expect(lastCall[1]).toBeGreaterThan(firstCall[1]);
    expect(lastCall[1]).toBeLessThanOrEqual(Date.now());
  });

  it('backfills the past of the window from the server history', () => {
    const t0 = Date.now();
    marketStore.applySnapshot([mkItem('BTC', 100, t0)]);

    const { result } = renderHook(() => usePriceHistoryRef('BTC'));

    // The server replies with the price path of the last minute
    const handler = historyHandlers.get('BTC');
    expect(handler).toBeDefined();
    act(() => {
      handler?.([
        { ts: t0 - 30_000, price: 90 },
        { ts: t0 - 15_000, price: 95 },
        { ts: t0 - 1_000, price: 99 },
      ]);
    });

    const buf = result.current.current;
    // the backfilled points are in the buffer, oldest first
    expect(buf[0].timestamp).toBe(t0 - 30_000);
    expect(buf[0].price).toBe(90);
    expect(buf[1].timestamp).toBe(t0 - 15_000);
    expect(buf[2].timestamp).toBe(t0 - 1_000);
    // and the live sample is still the newest point
    expect(buf[buf.length - 1].timestamp).toBe(t0);
  });

  it('stops sampling after unmount', () => {
    const t0 = Date.now();
    marketStore.applySnapshot([mkItem('BTC', 100, t0)]);

    const { result, unmount } = renderHook(() => usePriceHistoryRef('BTC'));
    act(() => {
      advance(SAMPLE_INTERVAL_MS * 2);
    });
    const len = result.current.current.length;

    unmount();
    act(() => {
      advance(SAMPLE_INTERVAL_MS * 5);
    });

    expect(result.current.current).toHaveLength(len);
  });
});
