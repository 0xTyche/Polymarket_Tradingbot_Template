import { ethers } from 'ethers';
import { getCtfSharesBatch, sharesBnToNumber } from './ctf-positions.js';

/**
 * On-chain position tracker:
 * - keeps a small in-memory cache of YES/NO balances (shares)
 * - optionally attaches WebSocket listeners to trigger immediate refresh on relevant on-chain events
 *
 * Design goals:
 * - fast: coalesce bursts of events into a single RPC read
 * - safe: never throws from event callbacks (won't crash the bot)
 * - simple: single responsibility (only positions), no market logic here
 */

// Polygon mainnet: Polymarket CTF Exchange (order settlement emits OrderFilled)
export const CTF_EXCHANGE_ADDRESS = '0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E';

const exchangeAbi = [
  'event OrderFilled(bytes32 indexed orderHash, address indexed maker, address indexed taker, uint256 makerAssetId, uint256 takerAssetId, uint256 makerAmountFilled, uint256 takerAmountFilled, uint256 fee)',
] as const;

// ERC1155 (CTF) transfer events: used to catch balance changes even if trade path differs.
const erc1155TransferAbi = [
  'event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)',
  'event TransferBatch(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] values)',
] as const;

export type OnchainTrackedPosition = {
  yes: number;
  no: number;
  net: number;
  updatedAtMs: number;
  source: 'ONCHAIN_POLL' | 'ONCHAIN_WS';
};

export type OnchainOrderFill = {
  txHash: string;
  blockNumber: number;
  orderHash: string;
  maker: string;
  taker: string;
  makerAssetId: string;
  takerAssetId: string;
  makerAmountFilled: string;
  takerAmountFilled: string;
  fee: string;
};

export class OnchainPositionTracker {
  private readonly httpRpcUrl: string;
  private readonly wsRpcUrl: string | undefined;
  private readonly account: string;
  private readonly ctfAddress: string;
  private readonly exchangeAddress: string;

  private tokenYes = '';
  private tokenNo = '';

  private cache: OnchainTrackedPosition | null = null;
  private inFlight: Promise<OnchainTrackedPosition> | null = null;
  private lastRefreshAtMs = 0;
  private lastError: { atMs: number; message: string } | null = null;
  private recentFills: OnchainOrderFill[] = [];
  private readonly maxRecentFills = 200;

  private wsProvider: ethers.providers.WebSocketProvider | null = null;
  private wsAttached = false;
  private wsStopping = false;
  private wsOnError: (() => void) | null = null;
  private wsOnClose: (() => void) | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private pendingReason: 'ONCHAIN_POLL' | 'ONCHAIN_WS' = 'ONCHAIN_POLL';
  private readonly onFill: ((fill: OnchainOrderFill) => void) | undefined;

  constructor(params: {
    httpRpcUrl: string;
    wsRpcUrl?: string;
    account: string;
    ctfAddress?: string;
    exchangeAddress?: string;
    onFill?: (fill: OnchainOrderFill) => void;
  }) {
    this.httpRpcUrl = params.httpRpcUrl;
    this.wsRpcUrl = params.wsRpcUrl;
    this.account = ethers.utils.getAddress(params.account);
    this.ctfAddress = ethers.utils.getAddress(params.ctfAddress ?? '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045');
    this.exchangeAddress = ethers.utils.getAddress(params.exchangeAddress ?? CTF_EXCHANGE_ADDRESS);
    this.onFill = params.onFill;
  }

  setTokenIds(params: { yesTokenId: string; noTokenId: string }): void {
    this.tokenYes = String(params.yesTokenId);
    this.tokenNo = String(params.noTokenId);
    // Market switched: force next get() to refresh
    this.cache = null;
    this.recentFills = [];
  }

  /**
   * Get latest position. Uses cache when fresh; otherwise refreshes from chain.
   */
  async get(params?: { maxAgeMs?: number }): Promise<OnchainTrackedPosition> {
    const maxAgeMs = params?.maxAgeMs ?? 900; // slightly below 1s default poll
    const now = Date.now();
    if (this.cache && now - this.cache.updatedAtMs <= maxAgeMs) return this.cache;
    return await this.refresh({ reason: 'ONCHAIN_POLL', minIntervalMs: 150 });
  }

  /**
   * Read current cached position without doing any RPC.
   * Returns null if we have never successfully populated the cache.
   */
  peek(): OnchainTrackedPosition | null {
    return this.cache;
  }

  /**
   * Last on-chain read error (best-effort). Useful for diagnostics/log throttling.
   */
  getLastError(): { atMs: number; message: string } | null {
    return this.lastError;
  }

  /**
   * Recent on-chain OrderFilled events (ring buffer). Resets on market switch.
   */
  getRecentFills(): ReadonlyArray<OnchainOrderFill> {
    return this.recentFills;
  }

  /**
   * Attach WS listeners (optional). Safe to call multiple times.
   */
  start(): void {
    if (!this.wsRpcUrl || this.wsAttached) return;

    try {
      // Pass network explicitly to avoid ethers trying to "detect network" over WS,
      // which can throw `noNetwork` on transient WS/RPC issues.
      this.wsProvider = new ethers.providers.WebSocketProvider(this.wsRpcUrl, { name: 'matic', chainId: 137 });
      const accountTopic = ethers.utils.hexZeroPad(this.account, 32);

      // 1) Exchange fills (maker/taker)
      const exIface = new ethers.utils.Interface(exchangeAbi as any);
      const filledSig = exIface.getEventTopic('OrderFilled');
      const makerFilter = { address: this.exchangeAddress, topics: [filledSig, null, accountTopic, null] };
      const takerFilter = { address: this.exchangeAddress, topics: [filledSig, null, null, accountTopic] };

      // 2) ERC1155 transfers (from/to)
      const ercIface = new ethers.utils.Interface(erc1155TransferAbi as any);
      const singleSig = ercIface.getEventTopic('TransferSingle');
      const batchSig = ercIface.getEventTopic('TransferBatch');
      // ERC1155: topics=[sig, operator, from, to]
      const fromSingle = { address: this.ctfAddress, topics: [singleSig, null, accountTopic, null] };
      const toSingle = { address: this.ctfAddress, topics: [singleSig, null, null, accountTopic] };
      const fromBatch = { address: this.ctfAddress, topics: [batchSig, null, accountTopic, null] };
      const toBatch = { address: this.ctfAddress, topics: [batchSig, null, null, accountTopic] };

      const onFillLog = (log: ethers.providers.Log) => {
        try {
          const parsed = exIface.parseLog(log);
          const fill: OnchainOrderFill = {
            txHash: log.transactionHash,
            blockNumber: log.blockNumber,
            orderHash: String(parsed.args.orderHash),
            maker: String(parsed.args.maker),
            taker: String(parsed.args.taker),
            makerAssetId: String(parsed.args.makerAssetId),
            takerAssetId: String(parsed.args.takerAssetId),
            makerAmountFilled: String(parsed.args.makerAmountFilled),
            takerAmountFilled: String(parsed.args.takerAmountFilled),
            fee: String(parsed.args.fee),
          };
          this.recentFills.push(fill);
          if (this.recentFills.length > this.maxRecentFills) {
            this.recentFills.splice(0, this.recentFills.length - this.maxRecentFills);
          }
          this.onFill?.(fill);
        } catch {
          // ignore parse errors
        } finally {
          // Coalesce bursts of fills into a single refresh.
          this.scheduleRefresh('ONCHAIN_WS');
        }
      };

      const applyDelta = (deltaYes: number, deltaNo: number) => {
        if (!Number.isFinite(deltaYes) && !Number.isFinite(deltaNo)) return;
        const base = this.cache;
        if (!base || !Number.isFinite(base.yes) || !Number.isFinite(base.no)) return;
        const yes = Math.max(0, base.yes + (Number.isFinite(deltaYes) ? deltaYes : 0));
        const no = Math.max(0, base.no + (Number.isFinite(deltaNo) ? deltaNo : 0));
        this.cache = { yes, no, net: yes - no, updatedAtMs: Date.now(), source: 'ONCHAIN_WS' };
      };

      const handleTransferSingle = (log: ethers.providers.Log) => {
        try {
          const parsed = ercIface.parseLog(log);
          const from = String(parsed.args.from ?? '').toLowerCase();
          const to = String(parsed.args.to ?? '').toLowerCase();
          const id = String(parsed.args.id ?? '');
          const valueBn = parsed.args.value as ethers.BigNumber;
          if (!id) return;

          const val = sharesBnToNumber(valueBn);
          if (!Number.isFinite(val) || val <= 0) return;

          const acct = this.account.toLowerCase();
          const sign = to === acct ? 1 : from === acct ? -1 : 0;
          if (!sign) return;
          const delta = sign * val;

          const isYes = id === this.tokenYes;
          const isNo = id === this.tokenNo;
          if (!isYes && !isNo) return;
          applyDelta(isYes ? delta : 0, isNo ? delta : 0);
        } catch {
          // ignore parse errors
        } finally {
          // Coalesce bursts of transfers into a single refresh (HTTP calibration).
          this.scheduleRefresh('ONCHAIN_WS');
        }
      };

      const handleTransferBatch = (log: ethers.providers.Log) => {
        try {
          const parsed = ercIface.parseLog(log);
          const from = String(parsed.args.from ?? '').toLowerCase();
          const to = String(parsed.args.to ?? '').toLowerCase();
          // ethers' parsed args types are loose; normalize defensively.
          const idsRaw = parsed.args.ids as unknown;
          const valuesRaw = parsed.args.values as unknown;
          const ids = (Array.isArray(idsRaw) ? idsRaw : Array.from(idsRaw as any)) as ethers.BigNumber[];
          const values = (Array.isArray(valuesRaw) ? valuesRaw : Array.from(valuesRaw as any)) as ethers.BigNumber[];
          if (!Array.isArray(ids) || !Array.isArray(values) || ids.length !== values.length) return;

          const acct = this.account.toLowerCase();
          const sign = to === acct ? 1 : from === acct ? -1 : 0;
          if (!sign) return;

          let dy = 0;
          let dn = 0;
          for (let i = 0; i < ids.length; i += 1) {
            const id = String(ids[i]);
            if (id !== this.tokenYes && id !== this.tokenNo) continue;
            const val = sharesBnToNumber(values[i] as ethers.BigNumber);
            if (!Number.isFinite(val) || val <= 0) continue;
            const delta = sign * val;
            if (id === this.tokenYes) dy += delta;
            if (id === this.tokenNo) dn += delta;
          }
          if (dy !== 0 || dn !== 0) applyDelta(dy, dn);
        } catch {
          // ignore parse errors
        } finally {
          this.scheduleRefresh('ONCHAIN_WS');
        }
      };

      this.wsProvider.on(makerFilter as any, onFillLog);
      this.wsProvider.on(takerFilter as any, onFillLog);
      this.wsProvider.on(fromSingle as any, handleTransferSingle);
      this.wsProvider.on(toSingle as any, handleTransferSingle);
      this.wsProvider.on(fromBatch as any, handleTransferBatch);
      this.wsProvider.on(toBatch as any, handleTransferBatch);

      // Avoid crashes / unhandled errors from WS layer: WS is optional; fall back to polling.
      // Note: ethers exposes the raw websocket as a private field.
      this.wsOnError = () => this.stop();
      this.wsOnClose = () => this.stop();
      const rawWs = (this.wsProvider as any)?._websocket;
      rawWs?.on?.('error', this.wsOnError);
      rawWs?.on?.('close', this.wsOnClose);

      this.wsAttached = true;
    } catch {
      // WS is optional; ignore errors.
      this.wsProvider = null;
      this.wsAttached = false;
    }
  }

  stop(): void {
    if (this.wsStopping) return;
    this.wsStopping = true;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    const provider = this.wsProvider;
    this.wsProvider = null;
    this.wsAttached = false;
    if (provider) {
      try {
        const rawWs = (provider as any)?._websocket;
        if (rawWs && (this.wsOnError || this.wsOnClose)) {
          // Best-effort detach raw WS listeners we attached.
          if (this.wsOnError) rawWs.off?.('error', this.wsOnError) ?? rawWs.removeListener?.('error', this.wsOnError);
          if (this.wsOnClose) rawWs.off?.('close', this.wsOnClose) ?? rawWs.removeListener?.('close', this.wsOnClose);
        }
        provider.removeAllListeners();
        provider.destroy();
      } catch {
        // ignore
      }
    }
    this.wsOnError = null;
    this.wsOnClose = null;
    this.wsStopping = false;
  }

  private scheduleRefresh(reason: 'ONCHAIN_POLL' | 'ONCHAIN_WS'): void {
    this.pendingReason = reason;
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refresh({ reason: this.pendingReason, minIntervalMs: 150 }).catch(() => {});
    }, 120);
  }

  private async refresh(params: { reason: 'ONCHAIN_POLL' | 'ONCHAIN_WS'; minIntervalMs: number }): Promise<OnchainTrackedPosition> {
    const now = Date.now();
    if (now - this.lastRefreshAtMs < params.minIntervalMs) {
      // Too frequent: return cache if we have one; otherwise do one refresh.
      if (this.cache) return this.cache;
    }

    if (this.inFlight) return await this.inFlight;

    this.inFlight = (async () => {
      this.lastRefreshAtMs = Date.now();
      try {
        if (!this.tokenYes || !this.tokenNo) {
          throw new Error('OnchainPositionTracker: token ids not set');
        }
        const balances = await getCtfSharesBatch({
          rpcUrl: this.httpRpcUrl,
          account: this.account,
          tokenIds: [this.tokenYes, this.tokenNo],
          ctfAddress: this.ctfAddress,
        });
        const yes = balances[0];
        const no = balances[1];
        if (typeof yes !== 'number' || typeof no !== 'number') throw new Error('OnchainPositionTracker: unexpected balance result');
        const out: OnchainTrackedPosition = { yes, no, net: yes - no, updatedAtMs: Date.now(), source: params.reason };
        this.cache = out;
        this.lastError = null;
        return out;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        this.lastError = { atMs: Date.now(), message: msg };
        // Never throw from the tracker: on-chain RPC can be flaky.
        // If we have a previous cache, return it; otherwise return NaN and let risk logic be conservative.
        if (this.cache) return this.cache;
        return { yes: Number.NaN, no: Number.NaN, net: Number.NaN, updatedAtMs: Date.now(), source: params.reason };
      }
    })();

    try {
      return await this.inFlight;
    } finally {
      this.inFlight = null;
    }
  }
}


