import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { Profiler } from 'react';
import { OrderBook, MAX_DEPTH } from '../components/OrderBook';
import { StoreProvider } from '../stores/StoreProvider';
import { marketStore } from '../stores/store-instances';
import type { MarketItem } from '../lib/protocol';

const BIDS: [number, number][] = [
  [45000, 1],
  [44999, 2],
];
const ASKS: [number, number][] = [
  [45002, 3],
  [45003, 4],
];

const mkItem = (overrides: Partial<MarketItem> = {}): MarketItem => ({
  symbol: 'BTC',
  price: 45001,
  dayOpen: 45001,
  dayHigh: 45001,
  dayLow: 45001,
  volume24h: 1000,
  changePercent: 0,
  ts: Date.now(),
  bids: BIDS,
  asks: ASKS,
  ...overrides,
});

/** Advance a few animation frames */
function frames(count = 3): void {
  act(() => {
    vi.advanceTimersByTime(16 * count + 5);
  });
}

describe('OrderBook', () => {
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
    marketStore.applySnapshot([mkItem()]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('writes prices, sizes and cumulative totals to the DOM', () => {
    const { container } = render(
      <StoreProvider>
        <OrderBook symbol="BTC" embedded />
      </StoreProvider>,
    );
    frames();

    const prices = Array.from(container.querySelectorAll('[data-book-price]')).map((el) => el.textContent);
    const sizes = Array.from(container.querySelectorAll('[data-book-size]')).map((el) => el.textContent);
    const totals = Array.from(container.querySelectorAll('[data-book-total]')).map((el) => el.textContent);

    // DOM order: 8 ask rows, then 8 bid rows
    expect(prices.slice(0, 2)).toEqual(['45002', '45003']);
    expect(prices.slice(MAX_DEPTH, MAX_DEPTH + 2)).toEqual(['45000', '44999']);
    expect(sizes.slice(0, 2)).toEqual(['3.0000', '4.0000']);
    expect(sizes.slice(MAX_DEPTH, MAX_DEPTH + 2)).toEqual(['1.0000', '2.0000']);
    // cumulative totals
    expect(totals.slice(0, 2)).toEqual(['3.0000', '7.0000']);
    expect(totals.slice(MAX_DEPTH, MAX_DEPTH + 2)).toEqual(['1.0000', '3.0000']);
  });

  it('keeps a fixed row count and hides the levels without data', () => {
    const { container } = render(
      <StoreProvider>
        <OrderBook symbol="BTC" embedded />
      </StoreProvider>,
    );
    frames();

    const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-book-row]'));
    expect(rows).toHaveLength(MAX_DEPTH * 2);

    // only 2 levels per side have data — the rest are hidden
    const hidden = rows.filter((r) => r.style.display === 'none');
    expect(hidden).toHaveLength(MAX_DEPTH * 2 - 4);
  });

  it('scales the depth bars against the largest cumulative total', () => {
    const { container } = render(
      <StoreProvider>
        <OrderBook symbol="BTC" embedded />
      </StoreProvider>,
    );
    frames();

    const bars = Array.from(container.querySelectorAll<HTMLElement>('[data-book-bar]'));
    // maxTotal = 7 (ask side), so 3/7 and 7/7 on asks, 1/7 and 3/7 on bids
    expect(parseFloat(bars[0].style.width)).toBeCloseTo((3 / 7) * 100, 5);
    expect(parseFloat(bars[1].style.width)).toBeCloseTo(100, 5);
    expect(parseFloat(bars[MAX_DEPTH].style.width)).toBeCloseTo((1 / 7) * 100, 5);
    expect(parseFloat(bars[MAX_DEPTH + 1].style.width)).toBeCloseTo((3 / 7) * 100, 5);
  });

  it('renders the spread from the best bid and best ask', () => {
    const { container } = render(
      <StoreProvider>
        <OrderBook symbol="BTC" embedded />
      </StoreProvider>,
    );
    frames();

    expect(container.textContent).toContain('2.00');
    expect(container.textContent).toContain('(0.004%)');
  });

  it('updates the DOM from the store without a React commit', () => {
    let commits = 0;
    const { container } = render(
      <StoreProvider>
        <Profiler id="book" onRender={() => { commits += 1; }}>
          <OrderBook symbol="BTC" embedded />
        </Profiler>
      </StoreProvider>,
    );
    frames();
    const commitsAfterMount = commits;
    expect(commitsAfterMount).toBeGreaterThan(0);

    // A new book arrives
    act(() => {
      marketStore.applyDiffBatch([
        { symbol: 'BTC', price: 45010, bids: [[45005, 9]], asks: [[45012, 8]] },
      ]);
      vi.advanceTimersByTime(50);
    });

    const prices = Array.from(container.querySelectorAll('[data-book-price]')).map((el) => el.textContent);
    expect(prices[0]).toBe('45012');
    expect(prices[MAX_DEPTH]).toBe('45005');

    // The DOM changed without React re-rendering the component
    expect(commits).toBe(commitsAfterMount);
  });

  it('shows the empty state when the symbol has no book', () => {
    marketStore.applySnapshot([mkItem({ bids: [], asks: [] })]);
    const { container } = render(
      <StoreProvider>
        <OrderBook symbol="BTC" embedded />
      </StoreProvider>,
    );
    frames();

    expect(container.textContent).toContain('No order book data');
  });
});
