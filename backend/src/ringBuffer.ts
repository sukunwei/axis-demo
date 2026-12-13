import type { MarketDiff, PricePoint } from './protocol.js';

export interface RingEntry {
  seq: number;
  changes: MarketDiff[]; // each flush writes an array of diffs
  ts: number;
}

/**
 * Fixed-capacity ring buffer storing seq→diffs entries.
 * readRange(fromSeq) merges all diffs in the range (last-write-wins per symbol).
 */
export class RingBuffer {
  private buf: RingEntry[] = [];
  private capacity: number;

  constructor(capacity = 20_000) {
    this.capacity = capacity;
  }

  push(seq: number, changes: MarketDiff[], ts: number = Date.now()): void {
    if (this.buf.length >= this.capacity) {
      this.buf.shift();
    }
    this.buf.push({ seq, changes, ts });
  }

  /**
   * Returns all entries with seq > fromSeq.
   */
  readRange(fromSeq: number): RingEntry[] {
    if (fromSeq >= this.latestSeq()) return [];
    return this.buf.filter((e) => e.seq > fromSeq);
  }

  latestSeq(): number {
    return this.buf.length === 0 ? 0 : this.buf[this.buf.length - 1].seq;
  }

  earliestSeq(): number {
    return this.buf.length === 0 ? 0 : this.buf[0].seq;
  }

  isInWindow(seq: number): boolean {
    return seq > this.earliestSeq() && seq < this.latestSeq();
  }

  clear(): void {
    this.buf = [];
  }

  /**
   * Reconstructs the price path of one symbol from the buffered diffs.
   *
   * Diffs are field-level, so the price is carried forward: every entry that
   * mentions the symbol contributes a step-constant point (ts, price).
   * The result covers [since, now] and starts with the price that was in
   * effect at `since`.
   */
  priceSeries(symbol: string, since: number): PricePoint[] {
    const path: PricePoint[] = [];
    let lastPrice: number | undefined;
    let priceAtSince: number | undefined;

    for (const entry of this.buf) {
      const inWindow = entry.ts >= since;
      for (const change of entry.changes) {
        if (change.symbol !== symbol) continue;
        const ts = change.ts ?? entry.ts;
        if (change.price !== undefined) {
          lastPrice = change.price;
          if (!inWindow) priceAtSince = change.price;
        }
        if (inWindow && lastPrice !== undefined) {
          path.push({ ts, price: lastPrice });
        }
      }
    }

    // The price in effect when the window opened — the chart needs a point at
    // the left edge, otherwise the first interval of the window stays empty
    if (path.length > 0 && path[0].ts > since) {
      path.unshift({ ts: since, price: priceAtSince ?? path[0].price });
    }
    return path;
  }
}
