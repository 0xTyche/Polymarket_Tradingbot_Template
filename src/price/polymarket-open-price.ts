/**
 * Fetch strict window open price (S0) from Polymarket crypto-price endpoint.
 *
 * Example (user-provided):
 * `https://polymarket.com/api/crypto/crypto-price?symbol=BTC&eventStartTime=...&variant=fifteen&endDate=...`
 *
 * Returns JSON like:
 * {"openPrice":89428.93,"closePrice":89345.70,"timestamp":...,"completed":true,...}
 *
 * Ref: `https://polymarket.com/api/crypto/crypto-price?symbol=BTC&eventStartTime=2026-01-02T11:13:36Z&variant=fifteen&endDate=2026-01-02T11:15:00Z`
 */

export type CryptoPriceWindow = {
  openPrice: number;
  closePrice: number;
  timestamp: number;
  completed: boolean;
  incomplete: boolean;
  cached: boolean;
};

export class PolymarketOpenPriceClient {
  private cache = new Map<string, number>(); // key = `${symbol}:${startMs}:${endMs}`

  async getOpenPrice(params: { symbol: string; windowStartMs: number; windowEndMs: number }): Promise<number> {
    const key = `${params.symbol}:${params.windowStartMs}:${params.windowEndMs}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;

    const url = new URL('https://polymarket.com/api/crypto/crypto-price');
    url.searchParams.set('symbol', params.symbol);
    url.searchParams.set('eventStartTime', new Date(params.windowStartMs).toISOString());
    url.searchParams.set('variant', 'fifteen');
    url.searchParams.set('endDate', new Date(params.windowEndMs).toISOString());

    // small retry (network / transient)
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'GET',
          headers: { Accept: 'application/json' },
        });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          throw new Error(`HTTP ${res.status} ${res.statusText} url=${url.toString()} body=${body}`);
        }
        const json = (await res.json()) as CryptoPriceWindow;
        if (!Number.isFinite(json.openPrice)) throw new Error('Invalid openPrice in response');
        this.cache.set(key, json.openPrice);
        return json.openPrice;
      } catch (e) {
        lastErr = e;
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }
}


