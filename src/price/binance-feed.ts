import type { PolymarketSDK, Subscription, CryptoPrice } from '@catalyst-team/poly-sdk';

/**
 * BinanceCryptoPriceFeed
 *
 * 使用 poly-sdk 的 RealtimeServiceV2.subscribeCryptoPrices()
 * 订阅 `crypto_prices`（Binance 行情源）。
 *
 * 用途：当 `crypto_prices_chainlink` 超过 1s 没更新时，用 Binance 的价格临时替代 St，
 * 避免趋势判断中断（你提出的优化）。
 *
 * 注意：
 * - `crypto_prices` 推送频率通常更高，但仍可能因为 WS/网络抖动而短暂中断。
 * - 我们用“本机收到 WS 消息的时间 receivedAtMs”判断是否 stale（更可靠）。
 */
export class BinanceCryptoPriceFeed {
  private sub: Subscription | null = null;
  private latest: { price: number; tsMs: number; receivedAtMs: number } | null = null;
  private firstLogged = false;
  private onFirst?: ((p: CryptoPrice) => void) | undefined;
  private onUpdate?: ((p: CryptoPrice) => void) | undefined;
  private desiredSymbols: string[] = [];
  private onConnectedBound: (() => void) | null = null;
  private onStatusBound: ((status: unknown) => void) | null = null;

  constructor(
    private readonly sdk: PolymarketSDK,
    private readonly symbol: string,
    handlers?: {
      onFirst?: (p: CryptoPrice) => void;
      onUpdate?: (p: CryptoPrice) => void;
    },
  ) {
    this.onFirst = handlers?.onFirst;
    this.onUpdate = handlers?.onUpdate;
  }

  async start(): Promise<void> {
    if (this.onConnectedBound || this.onStatusBound) return; // already started

    const lower = this.symbol.trim().toLowerCase();
    const upper = this.symbol.trim().toUpperCase();
    this.desiredSymbols = lower === upper ? [lower] : [lower, upper];

    const attachSubscription = () => {
      if (!this.sdk.realtime.isConnected()) return;
      this.sub?.unsubscribe();
      this.sub = this.sdk.realtime.subscribeCryptoPrices(this.desiredSymbols, {
        onPrice: (p: CryptoPrice) => {
          this.latest = { price: p.price, tsMs: p.timestamp, receivedAtMs: Date.now() };
          this.onUpdate?.(p);
          if (!this.firstLogged) {
            this.firstLogged = true;
            this.onFirst?.(p);
          }
        },
      });
    };

    this.onConnectedBound = attachSubscription;
    this.sdk.realtime.on('connected', this.onConnectedBound);
    this.onStatusBound = (status: unknown) => {
      const s = String(status ?? '');
      if (s === 'CONNECTED' || s.endsWith('.CONNECTED')) attachSubscription();
    };
    this.sdk.realtime.on('statusChange', this.onStatusBound);
    this.sdk.connect();
    await this.sdk.waitForConnection(10_000);
    attachSubscription();
  }

  stop(): void {
    this.sub?.unsubscribe();
    this.sub = null;
    if (this.onConnectedBound) {
      this.sdk.realtime.off('connected', this.onConnectedBound);
      this.onConnectedBound = null;
    }
    if (this.onStatusBound) {
      this.sdk.realtime.off('statusChange', this.onStatusBound);
      this.onStatusBound = null;
    }
  }

  getLatest(): { price: number; tsMs: number; receivedAtMs: number } | null {
    return this.latest;
  }
}


