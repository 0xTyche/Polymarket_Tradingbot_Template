/**
 * Polymarket CLOB WebSocket (MARKET channel)
 *
 * 官方文档：
 * - host: wss://ws-subscriptions-clob.polymarket.com
 * - channel: /ws/market
 * - subscribe payload: {"assets_ids":[tokenId...],"type":"market"}
 *
 * 注意：这是 CLOB 的 WebSocket，与 RTDS (ws-live-data.polymarket.com) 完全不同。
 */

export type ClobMarketBookLevel = { price: string; size: string };

export type ClobMarketBookMsg = {
  event_type: 'book';
  asset_id: string;
  market: string;
  timestamp: string;
  hash?: string;
  bids?: ClobMarketBookLevel[];
  asks?: ClobMarketBookLevel[];
  // Some variants use buys/sells naming; accept both.
  buys?: ClobMarketBookLevel[];
  sells?: ClobMarketBookLevel[];
};

export type ClobMarketPriceChange = {
  asset_id: string;
  price: string;
  size: string;
  side: 'BUY' | 'SELL';
  hash?: string;
  best_bid?: string;
  best_ask?: string;
};

export type ClobMarketPriceChangeMsg = {
  event_type: 'price_change';
  market: string;
  price_changes: ClobMarketPriceChange[];
  timestamp: string;
};

export type ClobMarketBestBidAskMsg = {
  event_type: 'best_bid_ask';
  market: string;
  asset_id: string;
  best_bid: string;
  best_ask: string;
  spread?: string;
  timestamp: string;
};

export type ClobMarketWsMessage = ClobMarketBookMsg | ClobMarketPriceChangeMsg | ClobMarketBestBidAskMsg | Record<string, unknown>;

import { Buffer } from 'node:buffer';
import WebSocket from 'ws';

function safeJsonParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function toNum(x: unknown): number {
  if (typeof x === 'number') return x;
  if (typeof x === 'string') {
    const n = Number(x);
    return Number.isFinite(n) ? n : Number.NaN;
  }
  return Number.NaN;
}

/**
 * Ordering assumption (per CLOB docs):
 * - bids DESC (best bid is first)
 * - asks ASC (best ask is first)
 *
 * If the array appears reversed, fall back to last element explicitly.
 */
function pickBestBid(levels: ClobMarketBookLevel[]): { level?: ClobMarketBookLevel; reversed: boolean } {
  const first = levels.at(0);
  const last = levels.at(-1);
  if (!first) return last ? { level: last, reversed: false } : { reversed: false };
  if (!last) return { level: first, reversed: false };
  const reversed = toNum(first.price) < toNum(last.price);
  return { level: reversed ? last : first, reversed };
}

function pickBestAsk(levels: ClobMarketBookLevel[]): { level?: ClobMarketBookLevel; reversed: boolean } {
  const first = levels.at(0);
  const last = levels.at(-1);
  if (!first) return last ? { level: last, reversed: false } : { reversed: false };
  if (!last) return { level: first, reversed: false };
  const reversed = toNum(first.price) > toNum(last.price);
  return { level: reversed ? last : first, reversed };
}

function normalizeWsHost(host: string): string {
  const h = host.trim().replace(/\/+$/, '');
  return h.length ? h : 'wss://ws-subscriptions-clob.polymarket.com';
}

export class ClobMarketWsClient {
  private ws: WebSocket | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private desiredAssetIds: string[] = [];
  private stopped = false;

  constructor(
    private readonly params: {
      host?: string;
      pingIntervalMs?: number;
      /**
       * Optional CLOB WS auth.
       *
       * Docs say only USER channel requires auth, but some environments may gate MARKET data as well.
       * If provided, it will be included in the subscribe payload.
       */
      auth?: { apiKey: string; secret: string; passphrase: string };
      onMessage: (msg: ClobMarketWsMessage, receivedAtMs: number) => void;
      onStatus?: (s: 'CONNECTING' | 'CONNECTED' | 'DISCONNECTED') => void;
      onError?: (e: unknown) => void;
    },
  ) {}

  private url(): string {
    const host = normalizeWsHost(this.params.host ?? 'wss://ws-subscriptions-clob.polymarket.com');
    return `${host}/ws/market`;
  }

  connect(): void {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    this.stopped = false;
    const url = this.url();
    this.params.onStatus?.('CONNECTING');
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.on('open', () => {
      this.reconnectAttempt = 0;
      this.params.onStatus?.('CONNECTED');
      this.startPing();
      this.sendInitialSubscribe();
    });

    ws.on('message', (data) => {
      const receivedAtMs = Date.now();
      const raw = typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : String(data ?? '');
      const parsed = safeJsonParse(raw);
      if (!parsed || typeof parsed !== 'object') {
        if (raw) this.params.onMessage({ __raw: raw } as any, receivedAtMs);
        return;
      }
      this.params.onMessage(parsed as any, receivedAtMs);
    });

    ws.on('error', (e) => {
      this.params.onError?.(e);
      // error will usually be followed by close; reconnect is handled there
    });

    ws.on('close', () => {
      this.params.onStatus?.('DISCONNECTED');
      this.stopPing();
      this.ws = null;
      if (!this.stopped) this.scheduleReconnect();
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stopPing();
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
  }

  setAssetIds(assetIds: string[]): void {
    this.desiredAssetIds = assetIds.filter((x) => String(x ?? '').trim().length > 0);
    // If already connected, re-send a full subscribe payload (simplest + safest).
    this.sendInitialSubscribe();
  }

  private startPing(): void {
    if (this.pingTimer) return;
    const every = Number.isFinite(this.params.pingIntervalMs ?? NaN) ? Math.max(1000, this.params.pingIntervalMs as number) : 10_000;
    this.pingTimer = setInterval(() => {
      try {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send('PING');
      } catch {
        // ignore
      }
    }, every);
  }

  private stopPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  private sendInitialSubscribe(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (!this.desiredAssetIds.length) return;
    try {
      const base: Record<string, unknown> = { type: 'market', assets_ids: this.desiredAssetIds, custom_feature_enabled: true };
      if (this.params.auth) {
        base.auth = { apiKey: this.params.auth.apiKey, secret: this.params.auth.secret, passphrase: this.params.auth.passphrase };
      }
      this.ws.send(JSON.stringify(base));
    } catch (e) {
      this.params.onError?.(e);
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    // simple exponential backoff with cap
    this.reconnectAttempt += 1;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(5, this.reconnectAttempt));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }
}

export function parseBestLevelsFromBook(msg: ClobMarketBookMsg): { bid: number; bidSize: number; ask: number; askSize: number } {
  const bids = msg.bids ?? msg.buys ?? [];
  const asks = msg.asks ?? msg.sells ?? [];
  const bestBid = pickBestBid(bids);
  const bestAsk = pickBestAsk(asks);
  return {
    bid: toNum(bestBid.level?.price),
    bidSize: toNum(bestBid.level?.size),
    ask: toNum(bestAsk.level?.price),
    askSize: toNum(bestAsk.level?.size),
  };
}

