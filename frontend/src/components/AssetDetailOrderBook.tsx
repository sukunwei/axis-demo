import { useEffect, useRef, type ReactNode } from 'react';
import { observer } from 'mobx-react-lite';
import { OrderBook, MAX_DEPTH } from './OrderBook';
import { useStore } from '../stores/useStore';
import { marketStore } from '../stores/store-instances';
import { wsClient } from '../ws/client';

interface PanelHeaderProps {
  title: string;
  subtitle: ReactNode;
}

function PanelHeader({ title, subtitle }: PanelHeaderProps) {
  return (
    <div className="flex shrink-0 items-center justify-between border-b border-zinc-800/80 px-5 py-3">
      <h3 className="text-sm font-medium text-zinc-300">{title}</h3>
      <span className="text-xs text-zinc-500">{subtitle}</span>
    </div>
  );
}

interface AssetDetailOrderBookProps {
  symbol: string;
}

/**
 * Order book panel — RAF-driven like the chart: the book rows are written to
 * the DOM by the OrderBook frame loop, so this panel never re-renders on a
 * tick either. Only the level counts in the header are kept in sync here.
 */
export const AssetDetailOrderBook = observer(function AssetDetailOrderBook({
  symbol,
}: AssetDetailOrderBookProps) {
  const { settingsStore } = useStore();
  const sourceLabel = settingsStore.serverFeedMode === 'hyperliquid' ? 'Hyperliquid' : 'mock';

  const countsRef = useRef<HTMLSpanElement>(null);

  // Keep the header's level counts in sync without a React re-render
  useEffect(() => {
    let raf = 0;
    const loop = () => {
      const asset = marketStore.getAsset(symbol);
      const levels = Math.min(
        MAX_DEPTH,
        Math.max(asset?.bids.length ?? 0, asset?.asks.length ?? 0),
      );
      const el = countsRef.current;
      if (el) {
        const text = `${levels} asks · ${levels} bids`;
        if (el.textContent !== text) el.textContent = text;
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [symbol]);

  useEffect(() => {
    wsClient.subscribeOrderBook(symbol);
    return () => wsClient.unsubscribeOrderBook(symbol);
  }, [symbol]);

  return (
    <div className="flex min-h-0 flex-1 flex-col lg:h-full lg:w-[340px] xl:w-[380px]">
      <PanelHeader
        title="Order Book"
        subtitle={
          <>
            Live · <span ref={countsRef}>0 asks · 0 bids</span> · {sourceLabel}
          </>
        }
      />
      <div className="min-h-0 flex-1 px-3 py-3">
        <OrderBook symbol={symbol} embedded />
      </div>
    </div>
  );
});
