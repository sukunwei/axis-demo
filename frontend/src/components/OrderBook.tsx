import { useCallback, useEffect, useRef } from 'react';
import { observer } from 'mobx-react-lite';
import { useStore } from '../stores/useStore';
import { marketStore } from '../stores/store-instances';
import { applyBackgroundFlash } from '../lib/flashColors';
import { upColor, downColor, upBgColor, downBgColor, flashColor } from '../lib/themeColors';
import { formatTrimmed } from '../lib/format';

/** Depth levels rendered per side */
export const MAX_DEPTH = 8;

interface BookLevel {
  price: number;
  size: number;
  total: number;
}

interface RowEls {
  row: HTMLElement;
  bar: HTMLElement;
  price: HTMLElement;
  size: HTMLElement;
  total: HTMLElement;
}

interface BookEls {
  asks: RowEls[];
  bids: RowEls[];
  spread: HTMLElement | null;
  spreadPct: HTMLElement | null;
  table: HTMLElement | null;
  empty: HTMLElement | null;
  loading: HTMLElement | null;
}

/** Cumulative totals per level, capped at MAX_DEPTH */
function withTotals(levels: [number, number][], max: number): BookLevel[] {
  const out: BookLevel[] = [];
  let total = 0;
  for (let i = 0; i < Math.min(max, levels.length); i++) {
    total += levels[i][1];
    out.push({ price: levels[i][0], size: levels[i][1], total });
  }
  return out;
}

const COLUMN_HEADERS = ['Price (USDT)', 'Size', 'Total'] as const;

function OrderBookColumnHeader() {
  return (
    <div className="grid shrink-0 grid-cols-3 border-b border-zinc-800/80 bg-zinc-800/20 px-2 py-2">
      {COLUMN_HEADERS.map((label, index) => (
        <span
          key={label}
          className={`text-[11px] font-medium uppercase tracking-wide text-zinc-400 ${
            index > 0 ? 'text-right' : ''
          }`}
        >
          {label}
        </span>
      ))}
    </div>
  );
}

interface OrderBookProps {
  symbol: string;
  embedded?: boolean;
}

/**
 * Order book — RAF-driven, zero React re-renders on ticks.
 *
 * The row structure is fixed (MAX_DEPTH rows per side) and every cell is
 * written straight to the DOM from a requestAnimationFrame loop that reads
 * the store. Same pattern as PriceTicker: no setState in the frame loop.
 *
 * The only React re-render is on theme change (class names depend on it).
 */
export const OrderBook = observer(function OrderBook({ symbol, embedded = false }: OrderBookProps) {
  const { themeStore } = useStore();
  const colorTheme = themeStore.colorTheme;

  const asksBoxRef = useRef<HTMLDivElement>(null);
  const bidsBoxRef = useRef<HTMLDivElement>(null);
  const spreadRef = useRef<HTMLSpanElement>(null);
  const spreadPctRef = useRef<HTMLSpanElement>(null);
  const tableRef = useRef<HTMLDivElement>(null);
  const loadingRef = useRef<HTMLDivElement>(null);
  const emptyRef = useRef<HTMLDivElement>(null);

  const elsRef = useRef<BookEls | null>(null);
  /** Last size written per row — drives the flash on size change */
  const prevSizesRef = useRef<{ asks: string[]; bids: string[] }>({ asks: [], bids: [] });
  /** Pending flash RAFs per row — cancelled before the next flash */
  const flashCleanupsRef = useRef<{ asks: (() => void)[]; bids: (() => void)[] }>({
    asks: [],
    bids: [],
  });

  // Collect the DOM handles once — the row structure never changes
  useEffect(() => {
    const collect = (box: HTMLDivElement | null): RowEls[] => {
      if (!box) return [];
      return Array.from(box.querySelectorAll<HTMLElement>('[data-book-row]')).map((row) => ({
        row,
        bar: row.querySelector<HTMLElement>('[data-book-bar]') as HTMLElement,
        price: row.querySelector<HTMLElement>('[data-book-price]') as HTMLElement,
        size: row.querySelector<HTMLElement>('[data-book-size]') as HTMLElement,
        total: row.querySelector<HTMLElement>('[data-book-total]') as HTMLElement,
      }));
    };
    elsRef.current = {
      asks: collect(asksBoxRef.current),
      bids: collect(bidsBoxRef.current),
      spread: spreadRef.current,
      spreadPct: spreadPctRef.current,
      table: tableRef.current,
      empty: emptyRef.current,
      loading: loadingRef.current,
    };
    return () => {
      elsRef.current = null;
    };
  }, []);

  const paintBook = useCallback(() => {
    const els = elsRef.current;
    if (!els) return;

    const asset = marketStore.getAsset(symbol);
    const bids = asset?.bids ?? [];
    const asks = asset?.asks ?? [];
    const price = asset?.price ?? 0;
    const decimals = price > 100 ? 2 : price > 1 ? 4 : 8;

    const bidLevels = withTotals(bids, MAX_DEPTH);
    const askLevels = withTotals(asks, MAX_DEPTH);
    const maxTotal = Math.max(
      bidLevels.length > 0 ? bidLevels[bidLevels.length - 1].total : 0,
      askLevels.length > 0 ? askLevels[askLevels.length - 1].total : 0,
    );

    const writeSide = (
      rows: RowEls[],
      levels: BookLevel[],
      side: 'ask' | 'bid',
      prevSizes: string[],
      cleanups: (() => void)[],
    ): void => {
      for (let i = 0; i < rows.length; i++) {
        const el = rows[i];
        const level = levels[i];

        if (!level) {
          if (el.row.style.display !== 'none') el.row.style.display = 'none';
          continue;
        }
        if (el.row.style.display === 'none') el.row.style.display = '';

        const priceText = formatTrimmed(level.price, decimals);
        if (el.price.textContent !== priceText) el.price.textContent = priceText;

        const sizeText = level.size.toFixed(4);
        if (el.size.textContent !== sizeText) {
          el.size.textContent = sizeText;
          // Flash on size change (not on the first paint)
          const prev = prevSizes[i];
          if (prev !== undefined && prev !== sizeText) {
            cleanups[i]?.();
            cleanups[i] = applyBackgroundFlash(
              el.row,
              flashColor(colorTheme, side === 'bid' ? 'up' : 'down'),
            );
          }
          prevSizes[i] = sizeText;
        }

        const totalText = level.total.toFixed(4);
        if (el.total.textContent !== totalText) el.total.textContent = totalText;

        const width = maxTotal > 0 ? `${(level.total / maxTotal) * 100}%` : '0%';
        if (el.bar.style.width !== width) el.bar.style.width = width;
      }
    };

    writeSide(els.asks, askLevels, 'ask', prevSizesRef.current.asks, flashCleanupsRef.current.asks);
    writeSide(els.bids, bidLevels, 'bid', prevSizesRef.current.bids, flashCleanupsRef.current.bids);

    // Spread
    const hasBook = bidLevels.length > 0 && askLevels.length > 0;
    if (els.spread) {
      els.spread.textContent = hasBook
        ? (asks[0][0] - bids[0][0]).toFixed(decimals)
        : '—';
    }
    if (els.spreadPct) {
      const pct = hasBook && bids[0][0] > 0 ? (((asks[0][0] - bids[0][0]) / bids[0][0]) * 100).toFixed(3) : '0.000';
      els.spreadPct.textContent = `(${pct}%)`;
    }

    // Panel states: loading → no data → table
    const hasAsset = asset !== undefined;
    if (els.loading) els.loading.style.display = hasAsset ? 'none' : 'flex';
    if (els.empty) els.empty.style.display = hasAsset && !hasBook ? 'flex' : 'none';
    if (els.table) els.table.style.display = hasBook ? 'flex' : 'none';
  }, [symbol, colorTheme]);

  // RAF loop: writes the DOM straight from the store, no setState per frame
  useEffect(() => {
    let raf = 0;
    const loop = () => {
      paintBook();
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      flashCleanupsRef.current.asks.forEach((cleanup) => cleanup());
      flashCleanupsRef.current.bids.forEach((cleanup) => cleanup());
    };
  }, [paintBook]);

  const rootClass = embedded
    ? 'h-full flex flex-col overflow-hidden'
    : 'bg-zinc-950 border border-zinc-800 rounded-lg overflow-hidden h-full flex flex-col';

  const askRows = Array.from({ length: MAX_DEPTH }, (_, i) => i);
  const bidRows = Array.from({ length: MAX_DEPTH }, (_, i) => i);

  return (
    <div className={rootClass}>
      {!embedded && (
        <div className="px-3 py-2 border-b border-zinc-800">
          <span className="text-xs font-medium text-zinc-400">Order Book</span>
        </div>
      )}

      <div
        ref={loadingRef}
        className="flex min-h-[300px] items-center justify-center text-zinc-600 text-xs"
      >
        Loading order book…
      </div>
      <div
        ref={emptyRef}
        className="flex min-h-[300px] items-center justify-center text-zinc-600 text-xs"
        style={{ display: 'none' }}
      >
        No order book data
      </div>

      <div
        ref={tableRef}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto"
        style={{ display: 'none' }}
      >
        <OrderBookColumnHeader />

        <div className="shrink-0">
          <div ref={asksBoxRef} className="flex flex-col-reverse">
            {askRows.map((i) => (
              <div
                key={`ask-${i}`}
                data-book-row
                className="relative grid grid-cols-3 cursor-default px-2 py-[3px] text-xs font-mono hover:bg-zinc-800/40"
              >
                <div
                  data-book-bar
                  className={`absolute inset-y-0 pointer-events-none ${downBgColor(colorTheme)}`}
                  style={{ width: '0%', right: 0 }}
                />
                <span
                  data-book-price
                  className={`relative z-10 tabular-nums ${downColor(colorTheme)}`}
                />
                <span
                  data-book-size
                  className="relative z-10 text-right tabular-nums text-zinc-300"
                />
                <span
                  data-book-total
                  className="relative z-10 text-right tabular-nums text-zinc-400"
                />
              </div>
            ))}
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-between border-y border-zinc-800/80 bg-zinc-800/20 px-2 py-1.5">
          <span className="text-[11px] font-medium uppercase tracking-wide text-zinc-400">
            Spread
          </span>
          <div className="flex items-center gap-2">
            <span
              ref={spreadRef}
              className="font-mono text-xs tabular-nums text-zinc-200"
            />
            <span
              ref={spreadPctRef}
              className="font-mono text-[11px] tabular-nums text-zinc-500"
            />
          </div>
        </div>

        <div className="shrink-0">
          <div ref={bidsBoxRef} className="flex flex-col">
            {bidRows.map((i) => (
              <div
                key={`bid-${i}`}
                data-book-row
                className="relative grid grid-cols-3 cursor-default px-2 py-[3px] text-xs font-mono hover:bg-zinc-800/40"
              >
                <div
                  data-book-bar
                  className={`absolute inset-y-0 pointer-events-none ${upBgColor(colorTheme)}`}
                  style={{ width: '0%', left: 0 }}
                />
                <span
                  data-book-price
                  className={`relative z-10 tabular-nums ${upColor(colorTheme)}`}
                />
                <span
                  data-book-size
                  className="relative z-10 text-right tabular-nums text-zinc-300"
                />
                <span
                  data-book-total
                  className="relative z-10 text-right tabular-nums text-zinc-400"
                />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
});
