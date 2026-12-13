import { runInAction } from 'mobx';
import type { ClientMessage, FeedMode, PricePoint, ServerMessage } from '../lib/protocol';
import { connectionStore, marketStore, settingsStore } from '../stores/store-instances';
import { setWsClient } from '../stores/marketStore';
import { frameScheduler } from './frameScheduler';

const WS_URL = import.meta.env.VITE_WS_URL ?? 'ws://localhost:5174';

class WsClient {
  private ws: WebSocket | null = null;
  private retryDelay = 1_000;
  private maxDelay = 30_000;
  private shouldReconnect = true;
  private pingInterval: ReturnType<typeof setInterval> | null = null;
  private messageHandlers = new Set<(msg: ServerMessage) => void>();
  /** Per-symbol listeners for the server's price history replies */
  private historyHandlers = new Map<string, Set<(points: PricePoint[]) => void>>();
  /** History requests issued while the socket was down — replayed on open */
  private pendingHistory = new Map<string, number>();
  private offlineHandler = () => {
    if (!navigator.onLine) {
      connectionStore.setReconnecting();
      this.disconnect();
      this.shouldReconnect = true;
      this.scheduleReconnect();
    }
  };

  constructor() {
    window.addEventListener('offline', this.offlineHandler);
  }

  connect(): void {
    if (this.ws?.readyState === WebSocket.OPEN) return;
    this.shouldReconnect = true;
    this.open();
  }

  disconnect(): void {
    this.shouldReconnect = false;
    this.clearPing();
    this.ws?.close();
    this.ws = null;
    frameScheduler.dispose();
  }

  /** Force a full resync: send hello with lastSeq=0 to get snapshot */
  requestResync(): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.send({ type: 'hello', lastSeq: undefined });
    }
  }

  /** Send hello with explicit lastSeq (for background resume with known seq) */
  sendHello(lastSeq?: number): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.send({ type: 'hello', lastSeq });
    }
  }

  sendFeedMode(mode: FeedMode): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.send({ type: 'set_feed_mode', mode });
      this.requestResync();
    }
  }

  subscribeOrderBook(symbol: string): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.send({ type: 'subscribe_orderbook', symbol });
    }
  }

  unsubscribeOrderBook(symbol: string): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.send({ type: 'unsubscribe_orderbook', symbol });
    }
  }

  /** Ask the server for the price path of a symbol since `since` (ms) */
  requestHistory(symbol: string, since: number): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.send({ type: 'history', symbol, since });
      return;
    }
    // Not connected yet — replay the request once the socket opens
    this.pendingHistory.set(symbol, since);
  }

  /** Subscribe to the price history replies of one symbol */
  onHistory(symbol: string, handler: (points: PricePoint[]) => void): () => void {
    let handlers = this.historyHandlers.get(symbol);
    if (!handlers) {
      handlers = new Set();
      this.historyHandlers.set(symbol, handlers);
    }
    handlers.add(handler);
    return () => {
      handlers?.delete(handler);
    };
  }

  private open(): void {
    this.ws = new WebSocket(WS_URL);

    this.ws.onopen = () => {
      this.retryDelay = 1_000;
      connectionStore.setConnected();
      this.startPing();
      const preferred: FeedMode = settingsStore.mockDataEnabled ? 'mock' : 'hyperliquid';
      this.send({ type: 'set_feed_mode', mode: preferred });
      const lastSeq = marketStore.seq;
      this.send({ type: 'hello', lastSeq: lastSeq > 0 ? lastSeq : undefined });
      // Replay history requests that were issued while the socket was down
      for (const [symbol, since] of this.pendingHistory) {
        this.send({ type: 'history', symbol, since });
      }
      this.pendingHistory.clear();
    };

    this.ws.onmessage = (event: MessageEvent) => {
      let msg: ServerMessage;
      try {
        msg = JSON.parse(event.data as string) as ServerMessage;
      } catch {
        return;
      }

      connectionStore.touch();

      if (msg.type === 'pong') return;

      if (msg.type === 'status') {
        if (msg.state === 'stale') connectionStore.setStale();
        else connectionStore.setConnected();
        return;
      }

      if (msg.type === 'feed_mode') {
        settingsStore.syncFeedMode(msg.mode);
        // Sync mockDataEnabled to server's active feed mode so we don't fight it
        runInAction(() => {
          settingsStore.mockDataEnabled = msg.mode === 'mock';
        });
        return;
      }

      if (msg.type === 'history') {
        const handlers = this.historyHandlers.get(msg.symbol);
        if (handlers) {
          for (const handler of handlers) handler(msg.points);
        }
        return;
      }

      frameScheduler.enqueue(msg);

      for (const h of this.messageHandlers) h(msg);
    };

    this.ws.onerror = () => {
      console.warn('[ws] connection error, reconnecting...');
    };

    this.ws.onclose = () => {
      this.clearPing();
      if (this.shouldReconnect) {
        connectionStore.setReconnecting();
        this.scheduleReconnect();
      } else {
        connectionStore.setDisconnected();
      }
    };
  }

  private scheduleReconnect(): void {
    connectionStore.incrementRetry();
    setTimeout(() => {
      if (this.shouldReconnect) this.open();
    }, this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, this.maxDelay);
  }

  private startPing(): void {
    this.clearPing();
    this.pingInterval = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.send({ type: 'ping', ts: Date.now() });
      }
    }, 15_000);
  }

  private clearPing(): void {
    if (this.pingInterval !== null) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }

  private send(msg: ClientMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  onMessage(handler: (msg: ServerMessage) => void): void {
    this.messageHandlers.add(handler);
  }

  offMessage(handler: (msg: ServerMessage) => void): void {
    this.messageHandlers.delete(handler);
  }
}

export const wsClient = new WsClient();

// Inject real client into marketStore (after both modules are initialized)
setWsClient(wsClient);
