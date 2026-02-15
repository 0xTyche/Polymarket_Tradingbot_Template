import { RealTimeDataClient, ConnectionStatus } from '@polymarket/real-time-data-client';
import type { RealTimeDataClientArgs } from '@polymarket/real-time-data-client';

export type LatestPrice = { price: number; tsMs: number; receivedAtMs: number };

type MessageLike = {
  topic?: unknown;
  type?: unknown;
  payload?: unknown;
};

type CryptoPayloadLike = {
  symbol?: unknown;
  timestamp?: unknown;
  value?: unknown;
};

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null;
}

function toNum(x: unknown): number {
  if (typeof x === 'number') return x;
  if (typeof x === 'string') {
    const n = Number(x);
    return Number.isFinite(n) ? n : Number.NaN;
  }
  return Number.NaN;
}

function normalizeSymbol(s: string): string {
  return s.trim().toLowerCase();
}

/**
 * Official WS crypto price feed (direct).
 *
 * Why this exists:
 * - `@catalyst-team/poly-sdk` wraps `@polymarket/real-time-data-client`, but its `crypto_prices`
 *   subscription format does not match the official docs you provided (filters should be a comma string).
 * - When filters are wrong, you can see "connected" yet never receive updates, leading to huge ages.
 *
 * This class speaks the official subscription protocol directly:
 * - Binance: topic=crypto_prices type=update filters="{\"symbol\":\"btcusdt\"}"
 * - Chainlink: topic=crypto_prices_chainlink type="*" filters="{\"symbol\":\"btc/usd\"}"
 */
export class OfficialCryptoPriceFeed {
  private client: RealTimeDataClient | null = null;
  private latest: LatestPrice | null = null;
  private readonly topic: 'crypto_prices' | 'crypto_prices_chainlink';
  private readonly symbol: string;
  // NOTE: with `exactOptionalPropertyTypes`, prefer explicit `| undefined` for class fields.
  private readonly host: string | undefined;
  private readonly name: string;
  private subscribed = false;

  constructor(params: {
    /** 'crypto_prices' (Binance) or 'crypto_prices_chainlink' (Chainlink) */
    topic: 'crypto_prices' | 'crypto_prices_chainlink';
    /** Symbol format must match the topic: 'btcusdt' for Binance, 'btc/usd' for Chainlink */
    symbol: string;
    /** Optional host override; defaults to the client's built-in DEFAULT_HOST */
    host?: string;
    /** Optional label for logs/UI */
    name?: string;
    onFirst?: (p: { symbol: string; price: number; timestamp: number }) => void;
    onUpdate?: (p: { symbol: string; price: number; timestamp: number }) => void;
  }) {
    this.topic = params.topic;
    this.symbol = normalizeSymbol(params.symbol);
    this.host = params.host;
    this.name = params.name ?? (params.topic === 'crypto_prices' ? 'BINANCE' : 'CHAINLINK');
    this.onFirst = params.onFirst;
    this.onUpdate = params.onUpdate;
  }

  private firstLogged = false;
  private readonly onFirst: ((p: { symbol: string; price: number; timestamp: number }) => void) | undefined;
  private readonly onUpdate: ((p: { symbol: string; price: number; timestamp: number }) => void) | undefined;

  async start(): Promise<void> {
    if (this.client) return;

    const subscribe = (c: RealTimeDataClient) => {
      // Make subscribe idempotent across reconnects.
      if (this.subscribed) return;
      this.subscribed = true;

      if (this.topic === 'crypto_prices') {
        // RTDS validation expects filters to be a JSON string (starts with "{" or "[").
        // Use an object filter to match official docs behavior.
        c.subscribe({
          subscriptions: [{ topic: 'crypto_prices', type: 'update', filters: JSON.stringify({ symbol: this.symbol }) }],
        });
        return;
      }

      // crypto_prices_chainlink:
      // Official docs: type="*" and filters is a JSON string like {"symbol":"btc/usd"}.
      c.subscribe({
        subscriptions: [
          {
            topic: 'crypto_prices_chainlink',
            type: '*',
            filters: JSON.stringify({ symbol: this.symbol }),
          },
        ],
      });
    };

    const onStatusChange = (s: ConnectionStatus) => {
      if (s === ConnectionStatus.CONNECTED) {
        // When reconnect happens, allow re-subscribe.
        this.subscribed = false;
        if (this.client) subscribe(this.client);
      }
    };

    const onMessage = (_c: RealTimeDataClient, msg: unknown) => {
      const m = msg as MessageLike;
      if (!m || String(m.topic ?? '') !== this.topic) return;
      if (String(m.type ?? '') !== 'update') return;

      const payload = isObject(m.payload) ? (m.payload as CryptoPayloadLike) : null;
      if (!payload) return;

      const sym = normalizeSymbol(String(payload.symbol ?? ''));
      if (!sym) return;
      if (sym !== this.symbol) return;

      const price = toNum(payload.value);
      const ts = toNum(payload.timestamp);
      if (!Number.isFinite(price) || price <= 0) return;
      const tsMs = Number.isFinite(ts) && ts > 0 ? Math.round(ts) : Date.now();
      const receivedAtMs = Date.now();

      this.latest = { price, tsMs, receivedAtMs };
      const out = { symbol: sym, price, timestamp: tsMs };
      this.onUpdate?.(out);
      if (!this.firstLogged) {
        this.firstLogged = true;
        this.onFirst?.(out);
      }
    };

    const args: RealTimeDataClientArgs = {
      autoReconnect: true,
      pingInterval: 5000,
      onConnect: (c: RealTimeDataClient) => {
        this.subscribed = false;
        subscribe(c);
      },
      onStatusChange,
      onMessage,
      ...(this.host ? { host: this.host } : {}),
    };
    this.client = new RealTimeDataClient(args);

    this.client.connect();
  }

  stop(): void {
    // WS is best-effort; disconnect is fine even if already disconnected.
    try {
      this.client?.disconnect();
    } catch {
      // ignore
    }
    this.client = null;
    this.subscribed = false;
  }

  getLatest(): LatestPrice | null {
    return this.latest;
  }

  getName(): string {
    return this.name;
  }
}


