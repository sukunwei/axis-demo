import { useEffect, useRef } from 'react';
import { reaction } from 'mobx';
import { marketStore } from '../stores/store-instances';
import { wsClient } from '../ws/client';

export interface PricePoint {
  timestamp: number;
  price: number;
}

/**
 * Chart sampling cadence.
 *
 * The chart is TIME-driven, not feed-event-driven: Hyperliquid `allMids`
 * pushes lazily, so a symbol's mid may not move for several seconds.
 * Sampling on upstream events produced a sparse curve whose right edge
 * lagged wall clock by seconds.
 */
export const SAMPLE_INTERVAL_MS = 500;

/** Visible time window of the chart — must match PriceChartCanvas. */
export const CHART_WINDOW_MS = 100_000;

/**
 * How much history is kept and requested.
 *
 * A margin over the visible window keeps the left edge of the chart filled:
 * the backfilled points age out of the window as time advances, so the buffer
 * has to hold more than what is currently on screen.
 */
export const HISTORY_SPAN_MS = CHART_WINDOW_MS + 15_000;

/**
 * How often the visible window is re-requested from the server.
 *
 * The backfill is a snapshot of the past: its oldest points age out of the
 * window as time advances, so the request has to be repeated to keep the
 * left edge of the chart filled.
 */
export const HISTORY_REFRESH_MS = 10_000;

/** Hard cap on buffered points (the time window is the primary bound) */
const MAX_HISTORY_POINTS = 600;

/**
 * Ref-based price history — zero React re-renders.
 *
 * - Seeds from marketStore's rolling price history (real timestamps).
 * - Backfills the visible window from the server's ring buffer, so the chart
 *   is not empty when the detail page opens.
 * - Then samples the live price every SAMPLE_INTERVAL_MS, so the series is
 *   dense and evenly spaced, always ending at ~now.
 */
export function usePriceHistoryRef(symbol: string) {
  const historyRef = useRef<PricePoint[]>([]);

  useEffect(() => {
    historyRef.current = [];

    /** Seed with the price history collected so far (real timestamps/prices) */
    const seed = (): void => {
      const stored = marketStore.getPriceHistory(symbol);
      historyRef.current = stored.length >= 2 ? stored.map((p) => ({ ...p })) : [];
    };
    seed();

    /** Drop points that fell out of the visible window */
    const prune = (now: number): void => {
      const buf = historyRef.current;
      while (buf.length > 1 && now - buf[0].timestamp > HISTORY_SPAN_MS) {
        buf.shift();
      }
      if (buf.length > MAX_HISTORY_POINTS) {
        buf.splice(0, buf.length - MAX_HISTORY_POINTS);
      }
    };

    const sample = (now: number): void => {
      const asset = marketStore.getAsset(symbol);
      if (!asset || asset.price <= 0) return;

      const buf = historyRef.current;
      const last = buf[buf.length - 1];

      // Same millisecond as the previous sample — refresh it in place
      if (last && last.timestamp === now) {
        last.price = asset.price;
        return;
      }

      buf.push({ timestamp: now, price: asset.price });
      prune(now);
    };

    // RAF-driven sampling: frame-aligned, and it stops together with the tab.
    // Samples land on a fixed 500 ms grid so the series stays evenly spaced.
    let raf = 0;
    let nextSampleAt = Date.now() + SAMPLE_INTERVAL_MS;
    let nextHistoryAt = Date.now() + HISTORY_REFRESH_MS;
    const loop = (): void => {
      const now = Date.now();
      if (now >= nextSampleAt) {
        const slot = nextSampleAt;
        nextSampleAt += SAMPLE_INTERVAL_MS;
        if (nextSampleAt <= now) {
          // Fell behind (tab was hidden) — drop the backlog and resync
          nextSampleAt = now + SAMPLE_INTERVAL_MS;
          sample(now);
        } else {
          sample(slot);
        }
      }
      if (now >= nextHistoryAt) {
        nextHistoryAt = now + HISTORY_REFRESH_MS;
        wsClient.requestHistory(symbol, now - HISTORY_SPAN_MS);
      }
      raf = requestAnimationFrame(loop);
    };

    sample(Date.now());
    raf = requestAnimationFrame(loop);

    // Backfill the visible window from the server's ring buffer — without it
    // the chart would be empty until the window filled up.
    const unsubscribeHistory = wsClient.onHistory(symbol, (points) => {
      if (points.length === 0) return;
      const buf = historyRef.current;
      for (const point of points) {
        const entry = { timestamp: point.ts, price: point.price };
        // insert in timestamp order
        let i = buf.length;
        while (i > 0 && buf[i - 1].timestamp > entry.timestamp) i--;
        if (i > 0 && buf[i - 1].timestamp === entry.timestamp) {
          buf[i - 1] = entry;
          continue;
        }
        buf.splice(i, 0, entry);
      }
      prune(Date.now());
    });
    wsClient.requestHistory(symbol, Date.now() - HISTORY_SPAN_MS);

    // The price series was reset (resync or feed switch) — the collected
    // points belong to a different price basis, so drop them.
    const dispose = reaction(
      () => marketStore.historyEpoch,
      () => {
        historyRef.current = [];
        seed();
        nextSampleAt = Date.now() + SAMPLE_INTERVAL_MS;
      },
    );

    return () => {
      dispose();
      unsubscribeHistory();
      cancelAnimationFrame(raf);
    };
  }, [symbol]);

  return historyRef;
}
