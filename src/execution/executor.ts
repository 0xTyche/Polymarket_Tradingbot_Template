import type { PolymarketSDK } from '@catalyst-team/poly-sdk';
import { roundSize } from '@catalyst-team/poly-sdk';
import { AssetType, ClobClient, OrderType as ClobOrderType, Side as ClobSide } from '@polymarket/clob-client';
import type { ApiKeyCreds, OpenOrder, TickSize, UserOrder } from '@polymarket/clob-client';
import type { SignatureType } from '@polymarket/order-utils';
import { Wallet } from '@ethersproject/wallet';
import { isHexString } from '@ethersproject/bytes';
import { proxyWalletMerge } from '../onchain/proxy-merge.js';
import { upsertDotenv } from '../config/env-store.js';
import { OnchainPositionTracker, type OnchainOrderFill } from '../onchain/position-tracker.js';

import type { BotConfig } from '../config/schema.js';

import type { BotPosition } from './types.js';
import type { TuiTx } from '../tui/types.js';

const CLOB_HOST = 'https://clob.polymarket.com';
// Public fallback Polygon RPC (best-effort). Prefer configuring your own RPC to avoid rate limits.
const DEFAULT_PUBLIC_RPC_URL = 'https://polygon-rpc.com';
// CLOB GTD orders require expiration sufficiently in the future.
// API error hints there is a security threshold of 1 minute:
// "If the order needs to expire in 30 seconds the correct expiration value is: now + 1 minute + 30 seconds"
const CLOB_GTD_MIN_FUTURE_SEC = 60;

function clampTo2Decimals(x: number): number {
  return roundSize(x);
}

function fmt(x: number): string {
  return Number.isFinite(x) ? x.toFixed(4) : 'NaN';
}

function decimalsFromTick(tick: TickSize): number {
  const s = String(tick);
  const idx = s.indexOf('.');
  return idx >= 0 ? s.length - idx - 1 : 0;
}

function clampBuyPriceToTick(price: number, tick: TickSize): number {
  const step = Number.parseFloat(String(tick));
  if (!Number.isFinite(step) || step <= 0) return price;
  const min = step;
  const max = 1 - step;
  const dec = decimalsFromTick(tick);
  const clamped = Math.min(max, Math.max(min, price));
  // For BUY: round down to tick grid to avoid exceeding max after rounding
  const floored = Math.floor(clamped / step) * step;
  return Number(floored.toFixed(dec));
}

/**
 * Executor
 *
 * Polymarket base execution utilities (NO strategy logic):
 * - Place/cancel CLOB limit orders
 * - Read balances/positions (on-chain ERC1155 preferred)
 * - Proxy merge (YES+NO -> USDC.e) for arbitrage clearing
 *
 * 重要安全约束：
 * - This class must remain strategy-agnostic. Strategy lives elsewhere.
 */
export class Executor {
  private clob: ClobClient | null = null;
  private clobCreds: ApiKeyCreds | null = null;
  private tickSizeCache = new Map<string, TickSize>();
  private negRiskCache = new Map<string, boolean>();
  private onchainPos: OnchainPositionTracker | null = null;
  // Keep legacy (CLOB/offchain) position method in parallel, asynchronously.
  private clobPosTimer: NodeJS.Timeout | null = null;
  private clobPosInFlight = false;
  private clobPosCache: { yes: number; no: number; net: number; updatedAtMs: number } | null = null;
  private lastPosDiffNoticeAtMs = 0;
  private mergeInFlight = false;
  private lastScheduledMergeAtMs = 0;

  constructor(
    private readonly sdk: PolymarketSDK,
    private readonly config: BotConfig,
    private market: { conditionId: string; yesTokenId: string; noTokenId: string },
    private readonly onTx?: (tx: TuiTx) => void,
  ) {}

  private getPrivateKey(): string {
    const pk = process.env.POLY_PRIVATE_KEY || process.env.POLYMARKET_PRIVATE_KEY;
    if (!pk) throw new Error('LIVE mode requires POLY_PRIVATE_KEY (or POLYMARKET_PRIVATE_KEY) for CLOB trading.');
    return pk;
  }

  private getSignatureType(): SignatureType {
    // ENV 优先：避免 YAML 没生效/写错文件导致实际用错钱包模型
    const env = (process.env.POLY_CLOB_SIGNATURE_TYPE ?? '').trim();
    const envNum = env.length ? Number(env) : Number.NaN;
    if (Number.isFinite(envNum) && envNum >= 0 && envNum <= 2) return envNum as SignatureType;

    const st = (this.config.sdk as any)?.clob?.signature_type ?? 0;
    return st as SignatureType;
  }

  private getFunderAddress(): string | undefined {
    // ENV 优先：避免 YAML 没生效/写错文件导致误用 signer 地址交易/查余额
    const env = (process.env.POLY_CLOB_FUNDER_ADDRESS ?? process.env.POLY_FUNDER_ADDRESS ?? '').trim();
    if (env.length) return env;

    const addr = String(((this.config.sdk as any)?.clob?.funder_address ?? '')).trim();
    return addr.length ? addr : undefined;
  }

  private getSignerAddress(): string {
    return new Wallet(this.getPrivateKey()).address;
  }

  private getEffectiveFunderAddress(): string {
    // funder_address 为空时，EOA 场景默认就是 signer 地址
    return this.getFunderAddress() ?? this.getSignerAddress();
  }

  private getRpcUrl(): string {
    const configured = (this.config.execution.merge.rpc_url || process.env.POLY_RPC_URL || process.env.RPC_URL || '').trim();
    return configured || DEFAULT_PUBLIC_RPC_URL;
  }

  private getWsRpcUrl(): string {
    // Optional: used for on-chain event subscriptions (fills / ERC1155 transfers)
    const configured =
      ((this.config.execution as any)?.onchain_positions?.ws_rpc_url || process.env.POLY_RPC_WS_URL || process.env.POLY_WS_RPC_URL || '').trim();
    return configured;
  }

  private getOnchainHttpRpcUrl(): string {
    const configured = ((this.config.execution as any)?.onchain_positions?.http_rpc_url || '').trim();
    return configured || this.getRpcUrl();
  }

  private onchainPositionsEnabled(): boolean {
    const cfg = (this.config.execution as any)?.onchain_positions;
    const enabled = cfg?.enabled !== false;
    const http = this.getOnchainHttpRpcUrl();
    return enabled && !!http;
  }

  private clobParallelEnabled(): boolean {
    const cfg = (this.config.execution as any)?.onchain_positions?.clob_parallel;
    return this.config.mode === 'LIVE' && cfg?.enabled !== false;
  }

  private getClobParallelRefreshMs(): number {
    const ms = Number((this.config.execution as any)?.onchain_positions?.clob_parallel?.refresh_ms ?? 1000);
    return Number.isFinite(ms) && ms > 0 ? ms : 1000;
  }

  private getDiffNoticeThreshold(): number {
    const x = Number((this.config.execution as any)?.onchain_positions?.clob_parallel?.diff_notice_threshold ?? 0.01);
    return Number.isFinite(x) && x >= 0 ? x : 0.01;
  }

  private getDiffNoticeMinIntervalMs(): number {
    const ms = Number((this.config.execution as any)?.onchain_positions?.clob_parallel?.notice_min_interval_ms ?? 30_000);
    return Number.isFinite(ms) && ms > 0 ? ms : 30_000;
  }

  private getOnchainTracker(): OnchainPositionTracker | null {
    if (!this.onchainPositionsEnabled()) return null;
    if (this.onchainPos) return this.onchainPos;

    const funder = this.getEffectiveFunderAddress();
    const http = this.getOnchainHttpRpcUrl();
    const ws = this.getWsRpcUrl() || undefined;
    const onFill = (f: OnchainOrderFill) => {
      // Keep it short: this is just a confirmation signal for the user.
      const note = `onchain OrderFilled tx=${f.txHash.slice(0, 10)}.. makerAsset=${f.makerAssetId} takerAsset=${f.takerAssetId}`;
      this.onTx?.({
        time: new Date().toISOString().slice(11, 23),
        side: 'INFO',
        note,
        txHash: f.txHash,
      });
      // Keep legacy method alive in parallel (async; never blocks trading loop)
      void this.refreshClobPosition().catch(() => {});
    };

    const trackerParams: { httpRpcUrl: string; account: string; onFill: (f: OnchainOrderFill) => void; wsRpcUrl?: string } = {
      httpRpcUrl: http,
      account: funder,
      onFill,
    };
    if (typeof ws === 'string' && ws.length) trackerParams.wsRpcUrl = ws;
    const t = new OnchainPositionTracker(trackerParams);
    t.setTokenIds({ yesTokenId: this.market.yesTokenId, noTokenId: this.market.noTokenId });
    t.start();
    this.onchainPos = t;
    return this.onchainPos;
  }

  /**
   * Fast path: returns the latest known position WITHOUT doing any network calls.
   *
   * Sources (in order):
   * - on-chain cache (WS updates and/or prior polls)
   * - cached CLOB balances (kept warm by background poller)
   */
  getPositionCached(): BotPosition {
    const onchain = this.onchainPos?.peek();
    if (onchain && Number.isFinite(onchain.net)) {
      return { yes: onchain.yes, no: onchain.no, net: onchain.net };
    }
    const clob = this.clobPosCache;
    if (clob && Number.isFinite(clob.net)) {
      return { yes: clob.yes, no: clob.no, net: clob.net };
    }
    return { yes: Number.NaN, no: Number.NaN, net: Number.NaN };
  }

  private ensureClobPositionPoller(): void {
    if (!this.clobParallelEnabled()) return;
    if (this.clobPosTimer) return;
    const refreshMs = this.getClobParallelRefreshMs();
    this.clobPosTimer = setInterval(() => {
      void this.refreshClobPosition().catch(() => {});
    }, refreshMs);
    // kick once (async) so caches are populated quickly
    void this.refreshClobPosition().catch(() => {});
  }

  private async refreshClobPosition(): Promise<void> {
    if (this.config.mode !== 'LIVE') return;
    if (this.clobPosInFlight) return;
    this.clobPosInFlight = true;
    try {
      const clob = await this.getClob();
      const [yesBal, noBal] = await Promise.all([
        clob.getBalanceAllowance({ asset_type: AssetType.CONDITIONAL, token_id: this.market.yesTokenId }),
        clob.getBalanceAllowance({ asset_type: AssetType.CONDITIONAL, token_id: this.market.noTokenId }),
      ]);
      const yes = Number.parseFloat(yesBal.balance);
      const no = Number.parseFloat(noBal.balance);
      this.clobPosCache = { yes, no, net: yes - no, updatedAtMs: Date.now() };
    } finally {
      this.clobPosInFlight = false;
    }
  }

  private maybeNoticePositionDiff(params: { onchain: { yes: number; no: number }; clob: { yes: number; no: number } }): void {
    const threshold = this.getDiffNoticeThreshold();
    if (!(threshold > 0)) return;
    // If on-chain data is unavailable (NaN), do not report "diff" (it's misleading).
    if (
      !Number.isFinite(params.onchain.yes) ||
      !Number.isFinite(params.onchain.no) ||
      !Number.isFinite(params.clob.yes) ||
      !Number.isFinite(params.clob.no)
    ) {
      return;
    }
    const dy = Math.abs(params.onchain.yes - params.clob.yes);
    const dn = Math.abs(params.onchain.no - params.clob.no);
    if (dy < threshold && dn < threshold) return;
    const now = Date.now();
    const minEvery = this.getDiffNoticeMinIntervalMs();
    if (now - this.lastPosDiffNoticeAtMs < minEvery) return;
    this.lastPosDiffNoticeAtMs = now;
    this.onTx?.({
      time: new Date().toISOString().slice(11, 23),
      side: 'INFO',
      note: `pos diff (onchain vs clob). YES ${params.onchain.yes.toFixed(2)} vs ${params.clob.yes.toFixed(2)}; NO ${params.onchain.no.toFixed(2)} vs ${params.clob.no.toFixed(2)}`,
    });
  }

  private pickNetForRisk(params: { primaryNet: number; clobNet: number }): number {
    const mode = (this.config.risk as any)?.net_position_mode ?? 'CONSERVATIVE';
    const onchainNet = params.primaryNet;
    const clobNet = params.clobNet;
    const hasOnchain = Number.isFinite(onchainNet);
    const hasClob = Number.isFinite(clobNet);

    if (mode === 'ONCHAIN') {
      if (hasOnchain) return onchainNet;
      if (hasClob) return clobNet;
      return Number.NaN;
    }
    if (mode === 'CLOB') {
      if (hasClob) return clobNet;
      if (hasOnchain) return onchainNet;
      return Number.NaN;
    }
    if (mode === 'REQUIRE_CONSENSUS') {
      if (hasOnchain && hasClob) {
        const thr = Number((this.config.risk as any)?.consensus_threshold ?? 0.01);
        const threshold = Number.isFinite(thr) && thr >= 0 ? thr : 0.01;
        if (Math.abs(onchainNet - clobNet) > threshold) return Number.NaN;
        return onchainNet;
      }
      // If only one source exists, treat as unknown to be safe.
      return Number.NaN;
    }
    // CONSERVATIVE (default): pick the larger |net| if both present.
    if (hasOnchain && hasClob) return Math.abs(onchainNet) >= Math.abs(clobNet) ? onchainNet : clobNet;
    if (hasOnchain) return onchainNet;
    if (hasClob) return clobNet;
    return Number.NaN;
  }

  stop(): void {
    this.onchainPos?.stop();
    this.onchainPos = null;
    if (this.clobPosTimer) clearInterval(this.clobPosTimer);
    this.clobPosTimer = null;
  }

  private async getClob(): Promise<ClobClient> {
    if (this.clob) return this.clob;
    const signer = new Wallet(this.getPrivateKey());
    const chainId = this.config.sdk.chain_id;
    const signatureType = this.getSignatureType();
    const funderAddress = this.getFunderAddress();

    // 1) Prefer env-provided credentials (skip derivation)
    const envKey = (process.env.POLY_CLOB_API_KEY ?? '').trim();
    const envSecret = (process.env.POLY_CLOB_API_SECRET ?? '').trim();
    const envPass = (process.env.POLY_CLOB_API_PASSPHRASE ?? '').trim();
    if (envKey && envSecret && envPass) {
      this.clobCreds = { key: envKey, secret: envSecret, passphrase: envPass };
      this.clob = new ClobClient(CLOB_HOST, chainId, signer, this.clobCreds, signatureType, funderAddress);
      return this.clob;
    }

    // 2) Auto create-or-derive credentials (official recommended path)
    const base = new ClobClient(CLOB_HOST, chainId, signer, undefined, signatureType, funderAddress);
    this.clobCreds = await base.createOrDeriveApiKey();
    this.clob = new ClobClient(CLOB_HOST, chainId, signer, this.clobCreds, signatureType, funderAddress);

    // 3) Persist into .env (as requested): next run can reuse without derivation.
    // We only write when credentials are missing from env.
    const envPath = (process.env.POLY_ENV_PATH || '.env').trim();
    await upsertDotenv({
      filePath: envPath,
      values: {
        POLY_CLOB_API_KEY: this.clobCreds.key,
        POLY_CLOB_API_SECRET: this.clobCreds.secret,
        POLY_CLOB_API_PASSPHRASE: this.clobCreds.passphrase,
      },
      backup: true,
    });

    return this.clob;
  }

  private async getTickSize(tokenId: string): Promise<TickSize> {
    const cached = this.tickSizeCache.get(tokenId);
    if (cached) return cached;
    const clob = await this.getClob();
    const ts = await clob.getTickSize(tokenId);
    this.tickSizeCache.set(tokenId, ts);
    return ts;
  }

  private async isNegRisk(tokenId: string): Promise<boolean> {
    const cached = this.negRiskCache.get(tokenId);
    if (cached !== undefined) return cached;
    const clob = await this.getClob();
    const nr = await clob.getNegRisk(tokenId);
    this.negRiskCache.set(tokenId, nr);
    return nr;
  }

  private async getOpenOrders(): Promise<OpenOrder[]> {
    const clob = await this.getClob();
    // 只拉当前 market 的 open orders；只取第一页即可（通常很少）
    return await clob.getOpenOrders({ market: this.market.conditionId }, true);
  }

  async cancelOpenOrders(): Promise<number> {
    if (this.config.mode !== 'LIVE') return 0;
    const clob = await this.getClob();
    const open = await this.getOpenOrders();
    if (!open.length) return 0;
    const ids = open.map((o) => o.id);
    // clob-client: cancelOrders expects order hashes/ids array
    await clob.cancelOrders(ids);
    return ids.length;
  }

  /**
   * Place a CLOB limit order (strategy-agnostic primitive).
   *
   * NOTE: DRY_RUN returns a success response without touching the network.
   */
  async placeLimitOrder(params: {
    tokenId: string;
    side: 'BUY' | 'SELL';
    price: number;
    size: number;
    orderType: 'GTC' | 'GTD' | 'FOK' | 'FAK';
    /** When orderType=GTD, you may pass ttlSec to auto-compute expiration. */
    ttlSec?: number;
  }): Promise<{ ok: boolean; orderId?: string; error?: string }> {
    if (this.config.mode !== 'LIVE') {
      return { ok: true, orderId: 'DRY_RUN' };
    }
    const side = params.side === 'BUY' ? ClobSide.BUY : ClobSide.SELL;
    const expiration =
      params.orderType === 'GTD'
        ? this.calcGtdExpirationSec(Number.isFinite(params.ttlSec ?? NaN) ? (params.ttlSec as number) : 60)
        : undefined;
    const res = await this.createLimitOrder({
      tokenId: params.tokenId,
      side,
      price: params.price,
      size: clampTo2Decimals(params.size),
      orderType: params.orderType,
      ...(expiration !== undefined ? { expiration } : {}),
    });
    if (!res.success || !res.orderId) return { ok: false, error: res.errorMsg ?? 'order failed' };
    return { ok: true, orderId: res.orderId };
  }

  /**
   * Proxy merge YES+NO pairs into USDC.e.
   *
   * NOTE: This uses the proxy wallet pattern implemented in `onchain/proxy-merge.ts`.
   */
  async mergePairs(pairs: number): Promise<{ ok: boolean; txHash?: string; error?: string }> {
    if (this.config.mode !== 'LIVE') return { ok: true, txHash: 'DRY_RUN' };
    if (!this.config.execution.merge.enabled) return { ok: false, error: 'merge disabled in config.execution.merge.enabled' };

    const rpcUrl = this.getRpcUrl();
    if (!rpcUrl) return { ok: false, error: 'missing rpc url (set execution.merge.rpc_url or POLY_RPC_URL/RPC_URL)' };

    const conditionId = this.market.conditionId;
    if (!isHexString(conditionId, 32)) return { ok: false, error: `invalid conditionId=${String(conditionId)}` };

    const negRisk = await this.isNegRisk(this.market.yesTokenId);
    const res = await proxyWalletMerge({
      rpcUrl,
      signerPrivateKey: this.getPrivateKey(),
      conditionId,
      pairs: clampTo2Decimals(pairs),
      negRisk,
    });
    if (!res.ok) return { ok: false, error: res.error ?? 'merge failed' };
    // exactOptionalPropertyTypes: only set optional fields when defined
    return res.txHash ? { ok: true, txHash: res.txHash } : { ok: true };
  }

  /**
   * Scheduled merge tick (strategy-agnostic background task).
   *
   * - Never blocks the main loop (caller should `void` it).
   * - Only runs in LIVE mode.
   */
  async scheduledMergeTick(nowMs: number): Promise<void> {
    if (this.config.mode !== 'LIVE') return;
    if (!this.config.execution.merge.enabled) return;
    const scheduled = this.config.execution.merge.scheduled;
    if (!scheduled.enabled) return;

    const intervalMs = Math.max(1, scheduled.interval_sec) * 1000;
    if (nowMs - this.lastScheduledMergeAtMs < intervalMs) return;
    if (this.mergeInFlight) return;

    // Reserve the slot early to avoid thundering herd if ticks are fast.
    this.lastScheduledMergeAtMs = nowMs;
    this.mergeInFlight = true;
    try {
      const pos = await this.getPosition();
      const pairsAvail = Math.max(0, Math.min(pos.yes, pos.no));
      const threshold = scheduled.merge_threshold > 0 ? scheduled.merge_threshold : this.config.order.up_size;
      if (!(pairsAvail >= threshold)) return;

      const pairs = clampTo2Decimals(pairsAvail);
      const res = await this.mergePairs(pairs);
      if (res.ok) {
        const tx: TuiTx = {
          time: new Date().toISOString().slice(11, 23),
          side: 'MERGE',
          size: pairs,
          note: `merged ${pairs.toFixed(2)} pairs`,
        };
        if (typeof res.txHash === 'string' && res.txHash.length) tx.txHash = res.txHash;
        this.onTx?.(tx);
      } else {
        this.onTx?.({
          time: new Date().toISOString().slice(11, 23),
          side: 'INFO',
          note: `merge failed: ${res.error ?? 'unknown error'}`,
        });
      }
    } finally {
      this.mergeInFlight = false;
    }
  }

  private info(note: string): void {
    // TUI 打开时：所有“日志”都走 onTx，避免 console.log 打穿界面
    this.onTx?.({
      time: new Date().toISOString().slice(11, 23),
      side: 'INFO',
      note,
    });
  }

  private diag(note: string): void {
    // Diagnostics should NOT flood the TUI (it breaks readability).
    // Always print to console; keep a single concise user-facing message in TUI elsewhere.
    // eslint-disable-next-line no-console
    console.log(note);
  }

  private log(note: string): void {
    if (this.config.tui?.enabled) {
      this.info(note);
      return;
    }
    // eslint-disable-next-line no-console
    console.log(note);
  }

  private calcGtdExpirationSec(ttlSec: number): number {
    const nowSec = Math.floor(Date.now() / 1000);
    const safeTtl = Number.isFinite(ttlSec) && ttlSec > 0 ? Math.floor(ttlSec) : 0;
    return nowSec + CLOB_GTD_MIN_FUTURE_SEC + safeTtl;
  }

  /**
   * 下单失败诊断（只在失败时调用，不影响正常性能）
   *
   * 目标：把 “unknown error” 变成可定位原因（余额/allowance、tickSize、negRisk、响应内容）。
   */
  private async diagnoseOrderFailure(params: {
    label: string;
    tokenId: string;
    side: ClobSide;
    price: number;
    size: number;
    orderType: 'GTC' | 'GTD' | 'FOK' | 'FAK';
    expiration?: number;
    res: { success: boolean; orderId?: string; errorMsg?: string; transactionHashes?: string[]; raw?: unknown };
  }): Promise<void> {
    const safe = (x: unknown) => {
      try {
        return JSON.stringify(x);
      } catch {
        return String(x);
      }
    };

    this.diag(
      `[ORDER][FAIL] ${params.label} tokenId=${params.tokenId} side=${params.side} price=${fmt(params.price)} size=${params.size} type=${params.orderType} exp=${params.expiration ?? 0} res=${safe(
        params.res,
      )}`,
    );

    // 关键：明确当前“实际交易/查余额”的地址是谁（避免把 funder 有钱误判成 signer 没钱）
    try {
      const signer = this.getSignerAddress();
      const funderCfg = this.getFunderAddress();
      const funder = this.getEffectiveFunderAddress();
      const sigType = this.getSignatureType();
      this.diag(
        `[ORDER][FAIL] wallet signer=${signer} funder=${funder} funderCfg=${funderCfg ?? ''} signatureType=${String(sigType)}`,
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.diag(`[ORDER][FAIL] wallet introspection failed: ${msg}`);
    }

    // 尝试补充关键上下文（都用 try/catch，避免诊断本身影响流程）
    try {
      const [tick, neg] = await Promise.all([this.getTickSize(params.tokenId), this.isNegRisk(params.tokenId)]);
      this.diag(`[ORDER][FAIL] tickSize=${safe(tick)} negRisk=${String(neg)}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.diag(`[ORDER][FAIL] tickSize/negRisk fetch failed: ${msg}`);
    }

    try {
      const clob = await this.getClob();
      const bal = await clob.getBalanceAllowance({ asset_type: AssetType.COLLATERAL });
      this.diag(`[ORDER][FAIL] collateral balance/allowance=${safe(bal)}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.diag(`[ORDER][FAIL] collateral balance fetch failed: ${msg}`);
    }

    try {
      const open = await this.getOpenOrders();
      this.diag(`[ORDER][FAIL] openOrders=${open.length}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.diag(`[ORDER][FAIL] openOrders fetch failed: ${msg}`);
    }
  }

  private async createLimitOrder(params: {
    tokenId: string;
    side: ClobSide;
    price: number;
    size: number;
    orderType: 'GTC' | 'GTD' | 'FOK' | 'FAK';
    expiration?: number;
  }): Promise<{ success: boolean; orderId?: string; errorMsg?: string; transactionHashes?: string[]; raw?: unknown }> {
    try {
      const clob = await this.getClob();
      const [tickSize, negRisk] = await Promise.all([this.getTickSize(params.tokenId), this.isNegRisk(params.tokenId)]);
      const ot: ClobOrderType =
        params.orderType === 'GTD'
          ? ClobOrderType.GTD
          : params.orderType === 'FOK'
            ? ClobOrderType.FOK
            : params.orderType === 'FAK'
              ? ClobOrderType.FAK
              : ClobOrderType.GTC;

      // exactOptionalPropertyTypes: 不要显式传 expiration: undefined
      const base: UserOrder = {
        tokenID: params.tokenId,
        side: params.side,
        price: params.side === ClobSide.BUY ? clampBuyPriceToTick(params.price, tickSize) : params.price,
        size: params.size,
      };
      const userOrder: UserOrder = params.expiration !== undefined ? { ...base, expiration: params.expiration } : base;

      // 官方样例：FOK/FAK 走 createOrder + postOrder；GTC/GTD 可以走 createAndPostOrder
      const raw: any =
        ot === ClobOrderType.GTC
          ? await clob.createAndPostOrder(userOrder, { tickSize, negRisk }, ClobOrderType.GTC)
          : ot === ClobOrderType.GTD
            ? await clob.createAndPostOrder(userOrder, { tickSize, negRisk }, ClobOrderType.GTD)
            : await clob.postOrder(await clob.createOrder(userOrder, { tickSize, negRisk }), ot);

      const orderId: string | undefined = (raw?.orderID as string | undefined) ?? (raw?.orderId as string | undefined);
      // 官方文档返回 success:boolean；有些情况下 success 字段缺失，但 orderID 存在也算成功
      const success = (raw?.success !== false) && !!orderId;
      const errorMsg: string | undefined =
        (typeof raw?.errorMsg === 'string' && raw.errorMsg.length ? raw.errorMsg : undefined) ??
        (typeof raw?.error === 'string' && raw.error.length ? raw.error : undefined) ??
        (typeof raw?.message === 'string' && raw.message.length ? raw.message : undefined);
      const tx: string[] | undefined = Array.isArray(raw?.transactionsHashes) ? raw.transactionsHashes : undefined;

      const out: { success: boolean; orderId?: string; errorMsg?: string; transactionHashes?: string[]; raw?: unknown } = { success, raw };
      if (orderId) out.orderId = orderId;
      if (errorMsg) out.errorMsg = errorMsg;
      if (tx && tx.length) out.transactionHashes = tx;
      return out;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { success: false, errorMsg: msg, raw: { error: msg } };
    }
  }

  /**
   * 切换到新的 15m market（自动换场用）
   *
   * 安全策略：切换时清空 active cycle（避免把旧单状态带到新 market）。
   */
  setMarket(market: { conditionId: string; yesTokenId: string; noTokenId: string }) {
    this.market = market;
    this.onchainPos?.setTokenIds({ yesTokenId: market.yesTokenId, noTokenId: market.noTokenId });
    // Market switched: clear legacy cache so next values are fresh.
    this.clobPosCache = null;
  }

  /**
   * 读取 YES/NO 持仓并计算净头寸（yes - no）
   *
   * - DRY_RUN：如果没有私钥，无法链上读取；我们返回 NaN 并让上层跳过风控。
   * - LIVE：用 CLOB conditional balance 读真实余额（对齐 funder 模型，且不依赖 Polygon RPC）。
   */
  async getPosition(): Promise<BotPosition> {
    if (this.config.mode !== 'LIVE') {
      return { yes: Number.NaN, no: Number.NaN, net: Number.NaN };
    }

    // Always keep original method alive in parallel (async background; does NOT block main loop).
    this.ensureClobPositionPoller();

    // Prefer on-chain ERC1155 balances (ground truth; avoids API latency).
    const onchain = this.getOnchainTracker();
    if (onchain) {
      const maxAgeMs = ((this.config.execution as any)?.onchain_positions?.max_age_ms as number | undefined) ?? 900;
      const p = await onchain.get({ maxAgeMs });
      const clobCached = this.clobPosCache;
      if (clobCached) this.maybeNoticePositionDiff({ onchain: { yes: p.yes, no: p.no }, clob: clobCached });

      // If on-chain read failed (NaN), fall back to cached CLOB positions instead of returning NaN.
      if (!Number.isFinite(p.net) && clobCached && Number.isFinite(clobCached.net)) {
        const now = Date.now();
        const minEvery = this.getDiffNoticeMinIntervalMs();
        if (now - this.lastPosDiffNoticeAtMs >= minEvery) {
          const err = onchain.getLastError();
          const msg = err?.message ? ` (${err.message})` : '';
          this.lastPosDiffNoticeAtMs = now;
          // Keep it short; detailed diagnostics can be found in console if needed.
          this.onTx?.({
            time: new Date().toISOString().slice(11, 23),
            side: 'INFO',
            note: `onchain pos unavailable; using clob cache${msg}`,
          });
        }
        return { yes: clobCached.yes, no: clobCached.no, net: clobCached.net };
      }

      return { yes: p.yes, no: p.no, net: p.net };
    }

    // No on-chain source: use cached CLOB values if present; otherwise do a single refresh.
    const cached1 = this.clobPosCache;
    if (cached1) return { yes: cached1.yes, no: cached1.no, net: cached1.net };
    await this.refreshClobPosition();
    const cached2 = this.clobPosCache;
    if (cached2) return { yes: cached2.yes, no: cached2.no, net: cached2.net };
    return { yes: Number.NaN, no: Number.NaN, net: Number.NaN };
  }

}


