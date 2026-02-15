import type { PolymarketSDK } from '@catalyst-team/poly-sdk';

import type { BotConfig } from '../config/schema.js';

import type { ResolvedMarket } from './types.js';

function floorToWindowStart(nowSec: number, windowSec: number): number {
  return Math.floor(nowSec / windowSec) * windowSec;
}

function buildSlug(asset: string, windowStartSec: number): string {
  return `${asset.toLowerCase()}-updown-15m-${windowStartSec}`;
}

function pickTokenIds(tokens: Array<{ tokenId: string; outcome: string }>): { yesTokenId: string; noTokenId: string; outcomes: [string, string] } {
  const up = tokens.find((t) => /^(up|yes)$/i.test(t.outcome));
  const down = tokens.find((t) => /^(down|no)$/i.test(t.outcome));

  if (!up || !down) {
    // 兜底：按 tokens 顺序（Gamma 的 outcomes 通常就是 [Up, Down]）
    const t0 = tokens.at(0);
    const t1 = tokens.at(1);
    if (!t0 || !t1) throw new Error('CLOB market tokens missing');
    return { yesTokenId: t0.tokenId, noTokenId: t1.tokenId, outcomes: [t0.outcome, t1.outcome] };
  }
  return { yesTokenId: up.tokenId, noTokenId: down.tokenId, outcomes: [up.outcome, down.outcome] };
}

/**
 * UpDown15mMarketResolver
 *
 * 目标：用户只要在 yaml 写 ETH/BTC/SOL/XRP，我们就能：
 * - 通过当前时间推导 15m 窗口开始时间戳
 * - 拼接出 slug：eth-updown-15m-<startEpochSec>
 * - 通过 Gamma API 获取 conditionId
 * - 再通过 CLOB 获取 tokenId（用于订单簿和交易）
 */
export class UpDown15mMarketResolver {
  private cached: ResolvedMarket | null = null;

  constructor(private readonly sdk: PolymarketSDK, private readonly config: BotConfig) {}

  /**
   * 返回当前应该交易的 market（如果 market 还没创建，会返回 null）
   */
  async resolve(nowMs: number): Promise<ResolvedMarket | null> {
    // 手动覆盖优先
    const manual = this.config.market.manual;
    if (manual.condition_id && manual.yes_token_id && manual.no_token_id) {
      return {
        slug: 'manual',
        question: 'manual',
        conditionId: manual.condition_id,
        yesTokenId: manual.yes_token_id,
        noTokenId: manual.no_token_id,
        outcomes: ['Up', 'Down'],
        windowStartSec: 0,
        windowEndSec: 0,
      };
    }

    const asset = this.config.market.asset;
    if (!asset) throw new Error('market.asset missing');

    const nowSec = Math.floor(nowMs / 1000);
    const startSec = floorToWindowStart(nowSec, this.config.market.window_sec);
    const endSec = startSec + this.config.market.window_sec;
    const slug = buildSlug(asset, startSec);

    if (this.cached && this.cached.slug === slug) return this.cached;

    const gamma = await this.sdk.gammaApi.getMarketBySlug(slug);
    if (!gamma) return null;
    if (!gamma.active || gamma.closed) return null;

    // 用 conditionId 再从 CLOB 拿 tokenId（Gamma 的类型里不暴露 clobTokenIds）
    const clob = await this.sdk.markets.getClobMarket(gamma.conditionId);
    const ids = pickTokenIds(clob.tokens);

    this.cached = {
      slug,
      question: gamma.question ?? slug,
      conditionId: gamma.conditionId,
      yesTokenId: ids.yesTokenId,
      noTokenId: ids.noTokenId,
      outcomes: ids.outcomes,
      windowStartSec: startSec,
      windowEndSec: endSec,
    };

    return this.cached;
  }
}


