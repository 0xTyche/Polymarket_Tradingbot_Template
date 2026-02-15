import type { TopOfBook } from './types.js';
import { ClobMarketWsClient, parseBestLevelsFromBook } from './clob-market-ws.js';

/**
 * Select top-of-book with a strong ordering assumption:
 * - bids should be sorted DESC (best bid at index 0)
 * - asks should be sorted ASC (best ask at index 0)
 *
 * If the array appears reversed, we will use the last element as best,
 * but keep the logic explicit (not silently "order-agnostic").
 */
function bestBidLevel(levels: Array<{ price: number; size: number }>): { price: number; size: number; reversed: boolean } {
  const first = levels.at(0);
  const last = levels.at(-1);
  if (!first) return { price: Number.NaN, size: 0, reversed: false };
  if (!last) return { price: Number(first.price), size: Number(first.size), reversed: false };
  const f = Number(first.price);
  const l = Number(last.price);
  const reversed = Number.isFinite(f) && Number.isFinite(l) ? f < l : false; // bids should be DESC
  const pick = reversed ? last : first;
  return { price: Number(pick.price), size: Number(pick.size), reversed };
}

function bestAskLevel(levels: Array<{ price: number; size: number }>): { price: number; size: number; reversed: boolean } {
  const first = levels.at(0);
  const last = levels.at(-1);
  if (!first) return { price: Number.NaN, size: 0, reversed: false };
  if (!last) return { price: Number(first.price), size: Number(first.size), reversed: false };
  const f = Number(first.price);
  const l = Number(last.price);
  const reversed = Number.isFinite(f) && Number.isFinite(l) ? f > l : false; // asks should be ASC
  const pick = reversed ? last : first;
  return { price: Number(pick.price), size: Number(pick.size), reversed };
}

/**
 * MarketBookCache
 *
 * 用 WebSocket 订阅 YES/NO 两个 token 的 orderbook，并缓存最新的 top-of-book。
 * 这样主循环可以跑到 50ms，而不会每次都 REST 拉盘口。
 */
export class MarketBookCache {
  private ws: ClobMarketWsClient | null = null;
  private yes: TopOfBook | null = null;
  private no: TopOfBook | null = null;
  private yesUpdatedAtMs: number = 0;
  private noUpdatedAtMs: number = 0;
  private hasWsTraffic: boolean = false;
  private desired: { yesTokenId: string; noTokenId: string } | null = null;
  private level2: {
    yes: { buys: Map<string, number>; sells: Map<string, number> };
    no: { buys: Map<string, number>; sells: Map<string, number> };
  } = {
    yes: { buys: new Map(), sells: new Map() },
    no: { buys: new Map(), sells: new Map() },
  };

  constructor(private readonly params?: { host?: string; auth?: { apiKey: string; secret: string; passphrase: string } }) {}
  private lastRestOrderingWarnAtMs = 0;

  subscribe(yesTokenId: string, noTokenId: string): void {
    this.unsubscribe();
    this.desired = { yesTokenId, noTokenId };

    const { yesTokenId: y, noTokenId: n } = this.desired;
    const wsParams: ConstructorParameters<typeof ClobMarketWsClient>[0] = {
      pingIntervalMs: 10_000,
      onMessage: (msg, receivedAtMs) => {
        const eventType = String((msg as any).event_type ?? '');
        if (eventType === 'book') {
          const assetId = String((msg as any).asset_id ?? '');
          const best = parseBestLevelsFromBook(msg as any);
          this.hasWsTraffic = true;
          if (assetId === y) {
            this.yes = { bid: best.bid, bidSize: best.bidSize, ask: best.ask, askSize: best.askSize };
            this.yesUpdatedAtMs = receivedAtMs;
            // refresh level2 maps for size lookups (optional)
            this.level2.yes.buys.clear();
            this.level2.yes.sells.clear();
            const bids = (msg as any).bids ?? (msg as any).buys ?? [];
            const asks = (msg as any).asks ?? (msg as any).sells ?? [];
            for (const l of bids) {
              const p = String(l?.price ?? '');
              const s = Number(l?.size ?? 0);
              if (p) this.level2.yes.buys.set(p, s);
            }
            for (const l of asks) {
              const p = String(l?.price ?? '');
              const s = Number(l?.size ?? 0);
              if (p) this.level2.yes.sells.set(p, s);
            }
          } else if (assetId === n) {
            this.no = { bid: best.bid, bidSize: best.bidSize, ask: best.ask, askSize: best.askSize };
            this.noUpdatedAtMs = receivedAtMs;
            this.level2.no.buys.clear();
            this.level2.no.sells.clear();
            const bids = (msg as any).bids ?? (msg as any).buys ?? [];
            const asks = (msg as any).asks ?? (msg as any).sells ?? [];
            for (const l of bids) {
              const p = String(l?.price ?? '');
              const s = Number(l?.size ?? 0);
              if (p) this.level2.no.buys.set(p, s);
            }
            for (const l of asks) {
              const p = String(l?.price ?? '');
              const s = Number(l?.size ?? 0);
              if (p) this.level2.no.sells.set(p, s);
            }
          }
          return;
        }

        // price_change: keep top-of-book "alive" even when we don't get full books frequently
        if (eventType === 'price_change') {
          const pcs = Array.isArray((msg as any).price_changes) ? ((msg as any).price_changes as any[]) : [];
          if (!pcs.length) return;
          for (const pc of pcs) {
            const assetId = String(pc?.asset_id ?? '');
            const side = String(pc?.side ?? '');
            const price = String(pc?.price ?? '');
            const sizeNum = Number(pc?.size ?? 0);
            if (!assetId || !price) continue;
            const isBuy = side === 'BUY';
            const map =
              assetId === y
                ? isBuy
                  ? this.level2.yes.buys
                  : this.level2.yes.sells
                : assetId === n
                  ? isBuy
                    ? this.level2.no.buys
                    : this.level2.no.sells
                  : null;
            if (!map) continue;
            if (!Number.isFinite(sizeNum) || sizeNum <= 0) map.delete(price);
            else map.set(price, sizeNum);
          }

          // Use best_bid/best_ask from the last change if present; then lookup size from maps.
          const last = pcs[pcs.length - 1]!;
          const assetId = String(last?.asset_id ?? '');
          const bestBidStr = typeof last?.best_bid === 'string' ? last.best_bid : '';
          const bestAskStr = typeof last?.best_ask === 'string' ? last.best_ask : '';
          const bid = Number(bestBidStr);
          const ask = Number(bestAskStr);
          if (assetId === y) {
            const bidSize = bestBidStr ? (this.level2.yes.buys.get(bestBidStr) ?? 0) : (this.yes?.bidSize ?? 0);
            const askSize = bestAskStr ? (this.level2.yes.sells.get(bestAskStr) ?? 0) : (this.yes?.askSize ?? 0);
            this.yes = { bid, bidSize, ask, askSize };
            this.yesUpdatedAtMs = receivedAtMs;
            this.hasWsTraffic = true;
          } else if (assetId === n) {
            const bidSize = bestBidStr ? (this.level2.no.buys.get(bestBidStr) ?? 0) : (this.no?.bidSize ?? 0);
            const askSize = bestAskStr ? (this.level2.no.sells.get(bestAskStr) ?? 0) : (this.no?.askSize ?? 0);
            this.no = { bid, bidSize, ask, askSize };
            this.noUpdatedAtMs = receivedAtMs;
            this.hasWsTraffic = true;
          }
          return;
        }
      },
      onError: () => {
        // keep silent; index.ts has REST fallback + status line
      },
    };
    if (typeof this.params?.host === 'string' && this.params.host.trim().length) wsParams.host = this.params.host.trim();
    if (this.params?.auth) wsParams.auth = this.params.auth;
    this.ws = new ClobMarketWsClient(wsParams);
    this.ws.setAssetIds([y, n]);
    this.ws.connect();
  }

  unsubscribe(): void {
    this.ws?.stop();
    this.ws = null;
    this.yes = null;
    this.no = null;
    this.yesUpdatedAtMs = 0;
    this.noUpdatedAtMs = 0;
    this.hasWsTraffic = false;
    this.desired = null;
    this.level2.yes.buys.clear();
    this.level2.yes.sells.clear();
    this.level2.no.buys.clear();
    this.level2.no.sells.clear();
  }

  getTopOfBooks(): { yes: TopOfBook | null; no: TopOfBook | null } {
    return { yes: this.yes, no: this.no };
  }

  getAges(nowMs: number): { yesAgeMs: number | null; noAgeMs: number | null } {
    const yesAgeMs = this.yesUpdatedAtMs > 0 ? Math.max(0, nowMs - this.yesUpdatedAtMs) : null;
    const noAgeMs = this.noUpdatedAtMs > 0 ? Math.max(0, nowMs - this.noUpdatedAtMs) : null;
    return { yesAgeMs, noAgeMs };
  }

  /**
   * 是否曾经收到过订单簿 WS 消息（用于“订阅是否丢失”的自愈重连判断）。
   *
   * 注意：这不是“频率统计”，只是一个布尔值；不会引入额外性能开销。
   */
  hasReceivedWsOrderbook(): boolean {
    return this.hasWsTraffic;
  }

  /**
   * 启动时可以用一次 REST 盘口来做 seed，避免等待 WS 首帧太久。
   */
  seedFromRest(params: { yes: { bids: Array<{ price: number; size: number }>; asks: Array<{ price: number; size: number }> }; no: { bids: Array<{ price: number; size: number }>; asks: Array<{ price: number; size: number }> } }): void {
    // Detect (rare) ordering anomalies so we don't accidentally take the worst levels.
    const yb = bestBidLevel(params.yes.bids);
    const ya = bestAskLevel(params.yes.asks);
    const nb = bestBidLevel(params.no.bids);
    const na = bestAskLevel(params.no.asks);

    const anyReversed = yb.reversed || ya.reversed || nb.reversed || na.reversed;
    if (anyReversed) {
      const now = Date.now();
      // Throttle to avoid flooding TUI/console if REST keeps returning reversed arrays.
      if (now - this.lastRestOrderingWarnAtMs > 30_000) {
        this.lastRestOrderingWarnAtMs = now;
        // eslint-disable-next-line no-console
        console.warn(
          `[BOOK][REST][WARN] orderbook levels appear reversed (bids should be DESC, asks ASC). Using last element as best for reversed sides.`,
        );
      }
    }

    this.yes = {
      bid: yb.price,
      bidSize: yb.size,
      ask: ya.price,
      askSize: ya.size,
    };
    this.no = {
      bid: nb.price,
      bidSize: nb.size,
      ask: na.price,
      askSize: na.size,
    };
    const now = Date.now();
    this.yesUpdatedAtMs = now;
    this.noUpdatedAtMs = now;
  }
}


