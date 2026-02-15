import type { PolymarketSDK, Subscription, CryptoPrice } from '@catalyst-team/poly-sdk';

/**
 * ChainlinkCryptoPriceFeed
 *
 * 使用 poly-sdk 的 RealtimeServiceV2.subscribeCryptoChainlinkPrices()
 * 来获取与 15m 市场结算一致的数据源（Chainlink）。
 *
 * 说明：
 * - WebSocket 推送频率不一定是 50ms。
 * - 我们用“主循环采样”方式把最新价格写入 buffer，从而稳定计算 sigma。
 */
export class ChainlinkCryptoPriceFeed {
  private sub: Subscription | null = null;
  private latest: { price: number; tsMs: number; receivedAtMs: number } | null = null;
  private firstLogged = false;
  private onFirst?: ((p: CryptoPrice) => void) | undefined;
  private onUpdate?: ((p: CryptoPrice) => void) | undefined;
  private desiredSymbols: string[] = [];
  private onConnectedBound: (() => void) | null = null;
  private onStatusBound: ((status: unknown) => void) | null = null;

  // 固定间隔采样后的价格序列（用于 sigma/returns 计算）
  private sampled: Array<{ price: number; tsMs: number }> = [];
  private lastSampleAtMs = 0;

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

  /**
   * 启动订阅（确保在 WebSocket 连接建立后再订阅，避免订阅消息丢失）。
   *
   * 官方示例 payload.symbol 是小写（例如 "btc/usd"），但也可能出现大小写差异。
   * 为了稳健，我们同时订阅小写与大写两种。
   */
  async start(): Promise<void> {
    if (this.onConnectedBound || this.onStatusBound) return; // already started

    const normalized = this.symbol.trim().toLowerCase(); // e.g. "eth/usd"
    const upper = this.symbol.trim().toUpperCase(); // e.g. "ETH/USD"
    this.desiredSymbols = normalized === upper ? [normalized] : [normalized, upper];

    const attachSubscription = () => {
      // IMPORTANT: only (re-)subscribe once the realtime WS is connected,
      // otherwise the subscription message may be dropped silently.
      if (!this.sdk.realtime.isConnected()) return;
      this.sub?.unsubscribe();
      this.sub = this.sdk.realtime.subscribeCryptoChainlinkPrices(this.desiredSymbols, {
        onPrice: (p: CryptoPrice) => {
          // CryptoPrice 类型里包含 symbol/price/timestamp
          // NOTE:
          // - tsMs: 使用消息自带 timestamp（更接近数据源时间）
          // - receivedAtMs: 本机收到 WS 消息的时间（用于“是否断更”的可靠判断）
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
    // NOTE: poly-sdk currently only emits 'connected' on the first connect.
    // During autoReconnect, it emits 'statusChange' with CONNECTED but may not re-emit 'connected'.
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

  /**
   * 在主循环调用：每 tick 把最新价格写入 sampled（稳定间隔）
   */
  sample(nowMs: number, maxWindowMs: number, sampleMs: number): void {
    if (!this.latest) return;
    if (!Number.isFinite(sampleMs) || sampleMs <= 0) return;
    if (this.lastSampleAtMs > 0 && nowMs - this.lastSampleAtMs < sampleMs) return;
    this.lastSampleAtMs = nowMs;

    this.sampled.push({ price: this.latest.price, tsMs: nowMs });
    const minTs = nowMs - maxWindowMs;
    while (this.sampled.length && this.sampled[0] && this.sampled[0].tsMs < minTs) {
      this.sampled.shift();
    }
  }

  getLatest(): { price: number; tsMs: number; receivedAtMs: number } | null {
    return this.latest;
  }

  /**
   * 返回采样序列（只读视图）
   */
  getSampled(): ReadonlyArray<{ price: number; tsMs: number }> {
    return this.sampled;
  }

  /**
   * 清空“采样序列”缓存（不影响 latest）。
   *
   * 用途：15m market 切换时，确保每个 market 的统计量（如 σ）不被上一场残留样本影响。
   */
  resetSampled(): void {
    this.sampled = [];
    this.lastSampleAtMs = 0;
  }
}


