import 'dotenv/config';

import { PolymarketSDK } from '@catalyst-team/poly-sdk';
import { Wallet } from '@ethersproject/wallet';

import { loadConfig } from './config/load.js';
import type { BotConfig } from './config/schema.js';
import { Executor } from './execution/executor.js';
import { UpDown15mMarketResolver } from './market/resolver.js';
import type { ResolvedMarket, TopOfBook } from './market/types.js';
import { ChainlinkCryptoPriceFeed } from './price/chainlink-feed.js';
import { BinanceCryptoPriceFeed } from './price/binance-feed.js';
import { OfficialCryptoPriceFeed, type LatestPrice as CryptoLatest } from './price/official-crypto-feed.js';
import { MarketBookCache } from './market/book-cache.js';
import { ASSET_MAP, type Asset } from './market/asset.js';
import { TuiController } from './tui/controller.js';
import type { TuiState, TuiTx } from './tui/types.js';

const shortAddr = (a: string) => (a.length >= 10 ? `${a.slice(0, 6)}..${a.slice(-4)}` : a);

function resolveFunderAddress(config: BotConfig): { address?: string; source: 'env' | 'yaml' | 'signer' } {
  const env = (process.env.POLY_CLOB_FUNDER_ADDRESS ?? process.env.POLY_FUNDER_ADDRESS ?? '').trim();
  if (env) return { address: env, source: 'env' };

  const yaml = (config.sdk as any)?.clob?.funder_address?.trim?.() ? String((config.sdk as any).clob.funder_address).trim() : '';
  if (yaml) return { address: yaml, source: 'yaml' };

  return { source: 'signer' };
}

function resolveSignatureType(config: BotConfig): { signatureType: string; source: 'env' | 'yaml' } {
  const env = (process.env.POLY_CLOB_SIGNATURE_TYPE ?? '').trim();
  if (env) return { signatureType: env, source: 'env' };
  const yaml = String((config.sdk as any)?.clob?.signature_type ?? 0);
  return { signatureType: yaml, source: 'yaml' };
}

function parseArgs(argv: string[]): { configPath: string } {
  const idx = argv.indexOf('--config');
  const configPath = idx >= 0 ? argv[idx + 1] : undefined;
  if (!configPath) {
    throw new Error('Missing --config <path-to-yaml>. Example: npm run dev -- --config config/bot.yaml');
  }
  return { configPath };
}

// Orderbook 现在走 WebSocket 缓存（MarketBookCache），不再每 tick REST 拉取

function clamp01(x: number): number {
  if (!Number.isFinite(x)) return Number.NaN;
  return Math.max(0, Math.min(1, x));
}

/**
 * 一边倒盘口容错：
 * - Polymarket YES/NO 盘口具有互补关系：YES.bid ≈ 1 - NO.ask，YES.ask ≈ 1 - NO.bid（反之亦然）
 * - 当某一侧没有挂单（bestLevel 返回 NaN）时，用另一侧互补价“合成”一个价格，保证监控/模型可继续更新
 * - 但入场（taker 买入）仍然要求该侧有真实 ask（卖盘）
 */
function normalizeComplementBooks(params: { yes: TopOfBook; no: TopOfBook }): {
  yes: TopOfBook;
  no: TopOfBook;
  yesHasRealAsk: boolean;
  noHasRealAsk: boolean;
  yesHasRealBid: boolean;
  noHasRealBid: boolean;
  usedSynthetic: boolean;
} {
  const yes = { ...params.yes };
  const no = { ...params.no };

  const yesHasRealBid = Number.isFinite(yes.bid);
  const yesHasRealAsk = Number.isFinite(yes.ask);
  const noHasRealBid = Number.isFinite(no.bid);
  const noHasRealAsk = Number.isFinite(no.ask);

  let usedSynthetic = false;

  // Infer missing sides from complement
  if (!yesHasRealAsk && noHasRealBid) {
    yes.ask = clamp01(1 - no.bid);
    // size 只能近似：用 0 触发 microprice 的 mid fallback
    yes.askSize = 0;
    usedSynthetic = true;
  }
  if (!yesHasRealBid && noHasRealAsk) {
    yes.bid = clamp01(1 - no.ask);
    yes.bidSize = 0;
    usedSynthetic = true;
  }
  if (!noHasRealAsk && yesHasRealBid) {
    no.ask = clamp01(1 - yes.bid);
    no.askSize = 0;
    usedSynthetic = true;
  }
  if (!noHasRealBid && yesHasRealAsk) {
    no.bid = clamp01(1 - yes.ask);
    no.bidSize = 0;
    usedSynthetic = true;
  }

  // Sanity: ensure bid <= ask when both finite (avoid inverted due to staleness)
  if (Number.isFinite(yes.bid) && Number.isFinite(yes.ask) && yes.bid > yes.ask) {
    yes.ask = yes.bid;
  }
  if (Number.isFinite(no.bid) && Number.isFinite(no.ask) && no.bid > no.ask) {
    no.ask = no.bid;
  }

  return { yes, no, yesHasRealAsk, noHasRealAsk, yesHasRealBid, noHasRealBid, usedSynthetic };
}

async function main() {
  const { configPath } = parseArgs(process.argv);
  const config = loadConfig(configPath);

  const privateKey = process.env.POLY_PRIVATE_KEY;
  if (config.mode === 'LIVE' && !privateKey) {
    const alt = process.env.POLYMARKET_PRIVATE_KEY;
    if (!alt) {
      throw new Error('LIVE mode requires env var POLY_PRIVATE_KEY (or POLYMARKET_PRIVATE_KEY). Put it in .env (never commit).');
    }
  }

  // IMPORTANT:
  // - DRY_RUN 不需要交易权限（避免触发 clob 的 api-key 创建报错噪音）
  // - LIVE 才需要 initialize() 来拿交易 API key
  const pk = process.env.POLY_PRIVATE_KEY || process.env.POLYMARKET_PRIVATE_KEY;
  const sdkCfg: { chainId: number; privateKey?: string } = { chainId: config.sdk.chain_id };
  if (config.mode === 'LIVE' && pk) sdkCfg.privateKey = pk;
  const sdk = new PolymarketSDK(sdkCfg);
  // NOTE:
  // 我们的下单已改为直接使用 @polymarket/clob-client（支持 signature_type / funder_address）。
  // 因此这里不需要 sdk.initialize() 去初始化 poly-sdk 自带的 TradingService，避免误用错误的钱包模型。

  // Realtime WS connection (orderbook / chainlink via poly-sdk):
  // DRY_RUN 也需要 WS，否则只能靠 REST seed，盘口不会实时更新。
  try {
    sdk.connect();
    await sdk.waitForConnection(10_000);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // eslint-disable-next-line no-console
    console.warn(`[WS] poly-sdk connect/wait failed: ${msg}`);
  }

  let lastActionAt = 0;
  const resolver = new UpDown15mMarketResolver(sdk, config);
  let current: ResolvedMarket | null = null;

  // executor 需要 market 信息；先 resolve 一次
  while (!current) {
    const first = await resolver.resolve(Date.now());
    if (first) current = first;
    else {
      console.log('[MARKET] Current 15m market not found yet; retrying in 2s...');
      await sleep(2000);
    }
  }
  const tuiState: TuiState = {
    nowMs: Date.now(),
    marketSlug: current.slug,
    asset: config.market.asset ?? 'ETH',
    eventTitle: current.question,
    countdownMs: current.windowEndSec > 0 ? Math.max(0, current.windowEndSec * 1000 - Date.now()) : undefined,
    up: { label: 'UP', shares: 0 },
    down: { label: 'DOWN', shares: 0 },
    recent: [],
    statusLine: 'booting...',
  };

  // LIVE：尽早展示“实际交易地址”（funder_address 优先；否则用私钥地址）
  if (config.mode === 'LIVE') {
    const funder = resolveFunderAddress(config).address;
    if (funder) tuiState.wallet = funder; // funder_address 展示为“交易钱包”
    else if (pk) tuiState.wallet = new Wallet(pk).address;
  }

  const tuiEnabled = config.tui.enabled;
  const truncateInfo = (msg: string) => {
    const s = String(msg ?? '').replace(/\s+/g, ' ').trim();
    const max = 110;
    return s.length > max ? `${s.slice(0, max - 2)}..` : s;
  };
  const pushInfo = (msg: string) => {
    if (!tuiEnabled) return;
    tuiState.recent.unshift({
      time: new Date().toISOString().slice(11, 23),
      side: 'INFO',
      note: truncateInfo(msg),
    });
    tuiState.recent = tuiState.recent.slice(0, config.tui.max_recent_tx);
  };

  // TUI：确认私钥（环境变量）已成功读取（仅提示地址，不泄露私钥）
  if (config.mode === 'LIVE' && pk) {
    const signerAddr = new Wallet(pk).address;
    const funderResolved = resolveFunderAddress(config);
    const funderAddr = funderResolved.address;
    const sigTypeResolved = resolveSignatureType(config);
    const sigType = sigTypeResolved.signatureType;

    pushInfo(
      `[ENV] PK loaded (signer=${shortAddr(signerAddr)}${funderAddr ? ` funder=${shortAddr(funderAddr)}` : ''})`,
    );
    // 启动自检：明确 CLOB 会按哪个地址交易/查余额（ENV 优先）
    pushInfo(
      `[CLOB] signature_type=${sigType} funder=${shortAddr(funderAddr || signerAddr)} (${funderResolved.source})`,
    );
  }

  // 明确显示当前运行模式，避免把 DRY_RUN 当成 LIVE
  if (tuiEnabled) pushInfo(`[MODE] ${config.mode}`);
  else console.log(`[MODE] ${config.mode}`);

  const pushTx = (tx: TuiTx) => {
    tuiState.recent.unshift(tx);
    tuiState.recent = tuiState.recent.slice(0, config.tui.max_recent_tx);
    // Trades 只统计真实交易（UP/DOWN），不把 MERGE / INFO 计入交易次数
    if (tx.side === '▲ UP' || tx.side === '▼ DOWN') {
    tuiState.trades = (tuiState.trades ?? 0) + 1;
      // Volume 统计：按成交/下单的名义花费估算（USDC）
      if (typeof tx.price === 'number' && Number.isFinite(tx.price) && typeof tx.size === 'number' && Number.isFinite(tx.size)) {
        tuiState.volumeUsdc = (tuiState.volumeUsdc ?? 0) + tx.price * tx.size;
      }
    }
  };

  const executor = new Executor(
    sdk,
    config,
    {
      conditionId: current.conditionId,
      yesTokenId: current.yesTokenId,
      noTokenId: current.noTokenId,
    },
    pushTx,
  );

  const tui = config.tui.enabled ? new TuiController(() => tuiState, config.tui.refresh_ms, config.tui.width) : null;
  tui?.start();

  // LIVE PnL 刷新：后台异步轮询 Data API（不阻塞交易主循环）
  let pnlTimer: NodeJS.Timeout | null = null;
  let pnlInFlight = false;

  const tradingAddr = (() => {
    const funder = resolveFunderAddress(config).address;
    if (funder) return funder;
    const pk = process.env.POLY_PRIVATE_KEY || process.env.POLYMARKET_PRIVATE_KEY;
    if (pk) return new Wallet(pk).address;
    return undefined;
  })();

  // LIVE PnL 刷新：后台异步轮询 Data API（不阻塞交易主循环）
  const startLivePnlPoller = () => {
    if (config.mode !== 'LIVE') return;
    if (!config.tui.live_positions.enabled) return;
    if (!config.tui.live_positions.pnl_enabled) return;
    if (!tradingAddr) return;
    if (pnlTimer) return;

    const refreshMs = config.tui.live_positions.pnl_refresh_ms;
    pnlTimer = setInterval(async () => {
      if (pnlInFlight) return;
      pnlInFlight = true;
      try {
        const c = current;
        if (!c) return;
        const positions = await sdk.dataApi.getPositions(tradingAddr, {
          market: [c.conditionId],
          sizeThreshold: 0,
          limit: 100,
        });
        const yesP = positions.find((p) => p.asset === c.yesTokenId);
        const noP = positions.find((p) => p.asset === c.noTokenId);

        if (yesP) {
          if (typeof yesP.cashPnl === 'number' && Number.isFinite(yesP.cashPnl)) tuiState.up.pnlUsdc = yesP.cashPnl;
          else delete tuiState.up.pnlUsdc;
          if (typeof yesP.initialValue === 'number' && Number.isFinite(yesP.initialValue)) tuiState.up.costUsdc = yesP.initialValue;
          else if (typeof yesP.totalBought === 'number' && Number.isFinite(yesP.totalBought)) tuiState.up.costUsdc = yesP.totalBought;
          else delete tuiState.up.costUsdc;
          if (typeof yesP.avgPrice === 'number' && Number.isFinite(yesP.avgPrice)) tuiState.up.avgPrice = yesP.avgPrice;
          else delete tuiState.up.avgPrice;
        } else {
          delete tuiState.up.pnlUsdc;
          delete tuiState.up.costUsdc;
          delete tuiState.up.avgPrice;
        }

        if (noP) {
          if (typeof noP.cashPnl === 'number' && Number.isFinite(noP.cashPnl)) tuiState.down.pnlUsdc = noP.cashPnl;
          else delete tuiState.down.pnlUsdc;
          if (typeof noP.initialValue === 'number' && Number.isFinite(noP.initialValue)) tuiState.down.costUsdc = noP.initialValue;
          else if (typeof noP.totalBought === 'number' && Number.isFinite(noP.totalBought)) tuiState.down.costUsdc = noP.totalBought;
          else delete tuiState.down.costUsdc;
          if (typeof noP.avgPrice === 'number' && Number.isFinite(noP.avgPrice)) tuiState.down.avgPrice = noP.avgPrice;
          else delete tuiState.down.avgPrice;
        } else {
          delete tuiState.down.pnlUsdc;
          delete tuiState.down.costUsdc;
          delete tuiState.down.avgPrice;
        }
      } catch {
        // ignore: PnL 不影响交易逻辑，也不刷屏
      } finally {
        pnlInFlight = false;
      }
    }, refreshMs);
  };

  const stopLivePositionsPoller = () => {
    if (pnlTimer) clearInterval(pnlTimer);
    pnlTimer = null;
  };

  // feeds 在下面才创建；这里先声明，方便 cleanup 安全释放
  type CryptoFeed = { start(): Promise<void>; stop(): void; getLatest(): CryptoLatest | null };
  let chainlinkFeed: CryptoFeed | null = null;
  let binanceFeed: CryptoFeed | null = null;

  const cleanup = () => {
    stopLivePositionsPoller();
    tui?.stop();
    // 主动断开订阅，避免进程退出前仍有 WS 推送/资源残留
    chainlinkFeed?.stop();
    binanceFeed?.stop();
    executor.stop();
    sdk.stop();
  };
  process.on('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.on('exit', cleanup);

  tuiState.statusLine = 'running';
  tuiState.marketSlug = current.slug;

  startLivePnlPoller();

  // Chainlink：用于趋势校验（盘口趋势 AND Chainlink 趋势一致才交易）
  //（模板本身不做自动交易；这里主要用于监控价格源健康度，并为未来策略提供稳定的 St 数据）
  const asset = (config.market.asset ?? 'ETH') as Asset;
  const assetMeta = ASSET_MAP[asset];

  const cryptoWs = (config.market as any).crypto_ws as { provider?: string; host?: string } | undefined;
  const cryptoProvider = String(cryptoWs?.provider ?? 'official');
  const cryptoHost = cryptoWs?.host?.trim?.() ? String(cryptoWs.host).trim() : '';
  const officialHost = cryptoHost ? cryptoHost : undefined;

  if (cryptoProvider === 'poly-sdk') {
    chainlinkFeed = new ChainlinkCryptoPriceFeed(sdk, assetMeta.chainlinkSymbol, {
      onFirst: (p) => {
        pushInfo(`CHAINLINK first price: ${p.symbol} ${p.price}`);
        tuiState.statusLine = 'chainlink ok';
      },
      onUpdate: () => {
        tuiState.statusLine = tuiState.statusLine?.startsWith('chainlink') ? tuiState.statusLine : 'running';
      },
    }) as any;

    // Binance 行情源（crypto_prices）：用于 “Chainlink 断更 > 1s 时替代 St”
    binanceFeed = new BinanceCryptoPriceFeed(sdk, assetMeta.binanceSymbol, {
      onFirst: (p) => {
        pushInfo(`BINANCE first price: ${p.symbol} ${p.price}`);
      },
    }) as any;

    pushInfo(`[CHAINLINK] asset=${asset} chainlink=${assetMeta.chainlinkSymbol} ws=poly-sdk`);
    if (!tuiEnabled) console.log(`[CHAINLINK] asset=${asset} chainlink=${assetMeta.chainlinkSymbol} ws=poly-sdk`);
    await chainlinkFeed!.start();
    pushInfo(`[BINANCE] asset=${asset} crypto_prices=${assetMeta.binanceSymbol} ws=poly-sdk`);
    if (!tuiEnabled) console.log(`[BINANCE] asset=${asset} crypto_prices=${assetMeta.binanceSymbol} ws=poly-sdk`);
    await binanceFeed!.start();
  } else {
    const chainlinkParams = {
      topic: 'crypto_prices_chainlink' as const,
      symbol: assetMeta.chainlinkSymbol,
      name: 'CHAINLINK',
      onFirst: (p: { symbol: string; price: number; timestamp: number }) => {
        pushInfo(`CHAINLINK first price: ${p.symbol} ${p.price}`);
        tuiState.statusLine = 'chainlink ok';
      },
      onUpdate: () => {
        tuiState.statusLine = tuiState.statusLine?.startsWith('chainlink') ? tuiState.statusLine : 'running';
      },
      ...(officialHost ? { host: officialHost } : {}),
    } satisfies ConstructorParameters<typeof OfficialCryptoPriceFeed>[0];
    chainlinkFeed = new OfficialCryptoPriceFeed(chainlinkParams);

    const binanceParams = {
      topic: 'crypto_prices' as const,
      symbol: assetMeta.binanceSymbol,
      name: 'BINANCE',
      onFirst: (p: { symbol: string; price: number; timestamp: number }) => {
        pushInfo(`BINANCE first price: ${p.symbol} ${p.price}`);
      },
      ...(officialHost ? { host: officialHost } : {}),
    } satisfies ConstructorParameters<typeof OfficialCryptoPriceFeed>[0];
    binanceFeed = new OfficialCryptoPriceFeed(binanceParams);

    const hostLabel = officialHost ? ` host=${officialHost}` : '';
    pushInfo(`[CHAINLINK] asset=${asset} chainlink=${assetMeta.chainlinkSymbol} ws=official${hostLabel}`);
    if (!tuiEnabled) console.log(`[CHAINLINK] asset=${asset} chainlink=${assetMeta.chainlinkSymbol} ws=official${hostLabel}`);
    await chainlinkFeed!.start();
    pushInfo(`[BINANCE] asset=${asset} crypto_prices=${assetMeta.binanceSymbol} ws=official${hostLabel}`);
    if (!tuiEnabled) console.log(`[BINANCE] asset=${asset} crypto_prices=${assetMeta.binanceSymbol} ws=official${hostLabel}`);
    await binanceFeed!.start();
  }
  // Chainlink WS “断更检测”与自愈重连（防止 St 静默变陈旧）
  let lastChainlinkResubAtMs = 0;
  // Binance WS 也需要自愈：WS 自动重连后订阅可能丢失，导致 age 一直增长
  let lastBinanceResubAtMs = 0;

  // v2：PriceB 用 WebSocket 盘口缓存（避免 50ms 轮询 REST）
  const clobApiKey = (process.env.POLY_CLOB_API_KEY ?? '').trim();
  const clobApiSecret = (process.env.POLY_CLOB_API_SECRET ?? '').trim();
  const clobApiPass = (process.env.POLY_CLOB_API_PASSPHRASE ?? '').trim();
  const bookCache =
    clobApiKey && clobApiSecret && clobApiPass
      ? new MarketBookCache({ auth: { apiKey: clobApiKey, secret: clobApiSecret, passphrase: clobApiPass } })
      : new MarketBookCache();
  let lastBookSubscribeAtMs = 0;
  const subscribeBook = (m: ResolvedMarket) => {
    bookCache.subscribe(m.yesTokenId, m.noTokenId);
    lastBookSubscribeAtMs = Date.now();
  };
  const seedBookFromRestOnce = async (m: ResolvedMarket, reason: string) => {
    try {
      const [yesSeed, noSeed] = await Promise.all([
        sdk.markets.getTokenOrderbook(m.yesTokenId),
        sdk.markets.getTokenOrderbook(m.noTokenId),
      ]);
      bookCache.seedFromRest({ yes: yesSeed, no: noSeed });
      if (tuiEnabled) pushInfo(`BOOK seeded from REST (${reason})`);
    } catch (e) {
      // 静默失败：不影响交易；后续仍会靠 WS 或“stale->REST reseed”兜底
      if (!tuiEnabled) console.log(`[BOOK] Seed from REST failed (${reason}). err=${e instanceof Error ? e.message : String(e)}`);
    }
  };

  subscribeBook(current);
  // seed 一次 REST 盘口，避免等 WS 首帧期间完全空跑
  await seedBookFromRestOnce(current, 'startup');

  // 用于“WS 断更时”触发低频 REST reseed（避免 microprice 卡住）
  let lastRestReseedAtMs = 0;
  // REST reseed 失败时，做节流提示（避免刷屏）
  let lastRestReseedErrAtMs = 0;
  // 如果完全收不到 orderbook WS 消息，做低频重连/重新订阅（避免静默失败）
  let lastBookWsResubAtMs = 0;

  // 轻量 microprice（仅用于 TUI：即使没 Chainlink 也能更新）
  const microFromTop = (bid: number, ask: number, bidSize: number, askSize: number): number => {
    if (!Number.isFinite(bid) || !Number.isFinite(ask)) return Number.NaN;
    const denom = bidSize + askSize;
    if (!Number.isFinite(denom) || denom <= 0) return (bid + ask) / 2;
    return (bid * askSize + ask * bidSize) / denom;
  };

  let switchInFlight = false;
  // NOTE: 本仓库已清理掉旧策略代码；此处不再计算 S0/EMA/OU/Z 等策略指标。

  // Main loop
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const startedAt = Date.now();
    tuiState.nowMs = startedAt;
    // Positions: update from cached sources (NO extra RPC).
    // - on-chain WS/cache (preferred) or cached CLOB balances
    // This avoids polling RPC from the TUI loop.
    if (config.mode === 'LIVE' && config.tui.live_positions.enabled) {
      const posCached = executor.getPositionCached();
      if (Number.isFinite(posCached.yes)) tuiState.up.shares = posCached.yes;
      if (Number.isFinite(posCached.no)) tuiState.down.shares = posCached.no;
      tuiState.pairs = Math.min(tuiState.up.shares, tuiState.down.shares);
      tuiState.delta = tuiState.up.shares - tuiState.down.shares;
    }

    tuiState.marketSlug = current.slug;
    tuiState.asset = asset;
    tuiState.eventTitle = current.question;
    tuiState.countdownMs = current.windowEndSec > 0 ? Math.max(0, current.windowEndSec * 1000 - startedAt) : undefined;

    // 定时 merge（异步后台任务）：绝不阻塞 50ms 主循环
    void executor.scheduledMergeTick(startedAt);

    // 自动换场：如果进入了新的 15m 窗口，切换到新 market
    if (config.market.auto_roll.enabled) {
      const logTuiOrConsole = (msg: string) => {
        if (tuiEnabled) pushInfo(msg);
        else console.log(msg);
      };

      const scheduleSwitch = (target: ResolvedMarket) => {
        if (switchInFlight) return;
        switchInFlight = true;
        tuiState.statusLine = 'switching market...';
        void (async () => {
          try {
            if (config.mode === 'LIVE' && config.market.auto_roll.cancel_open_orders) {
              const n = await executor.cancelOpenOrders();
              if (n > 0) logTuiOrConsole(`[MARKET] Cancelling ${n} open orders before switching...`);
            }

            current = target;
            executor.setMarket({ conditionId: current.conditionId, yesTokenId: current.yesTokenId, noTokenId: current.noTokenId });
            // Ensure WS is connected before re-subscribing on new market
            try {
              sdk.connect();
              await sdk.waitForConnection(10_000);
            } catch {
              // ignore; the main loop will show WS health and retry
            }
            subscribeBook(current);
            // 新 market：立即 seed 一次 REST 盘口，避免该市场“安静无 WS 推送”导致长时间没有快照
            void seedBookFromRestOnce(current, 'market switch');

            // 立刻更新 TUI 标题/slug（让用户看到已切到新 market）
            tuiState.marketSlug = current.slug;
            tuiState.eventTitle = current.question;

            logTuiOrConsole(`[MARKET] Switched to slug=${current.slug} conditionId=${current.conditionId}`);
            tuiState.statusLine = 'running';
          } finally {
            switchInFlight = false;
          }
        })();
      };

      const next = await resolver.resolve(startedAt);
      if (next && (!current || next.slug !== current.slug)) {
        scheduleSwitch(next);
      }
    }

    if (!current) {
      await sleep(config.loop.interval_ms);
      continue;
    }

    const books = bookCache.getTopOfBooks();
    const yes0 = books.yes;
    const no0 = books.no;
    const ages = bookCache.getAges(startedAt);
    const hasWsTraffic = bookCache.hasReceivedWsOrderbook();

    // 如果完全收不到 WS orderbook（msgs=0），尝试低频重连 + 重新订阅
    // 注意：某些市场很安静，WS 可能长期不推送；所以仅在“连快照都没有”时才判定订阅异常。
    if ((!yes0 || !no0) && !bookCache.hasReceivedWsOrderbook() && startedAt - lastBookSubscribeAtMs > 10_000 && startedAt - lastBookWsResubAtMs > 30_000) {
      lastBookWsResubAtMs = startedAt;
      tuiState.statusLine = 'orderbook ws not updating; reconnect...';
      void (async () => {
        try {
          sdk.connect();
          await sdk.waitForConnection(10_000);
          subscribeBook(current!);
          if (tuiEnabled) pushInfo('ORDERBOOK WS re-subscribed (no snapshots received)');
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          if (tuiEnabled) pushInfo(`ORDERBOOK WS reconnect failed: ${msg}`);
        }
      })();
    }

    // 关键自愈：即使我们已经用 REST seed 出了快照，只要“从来没收到过任何 WS orderbook 消息”，
    // 说明订阅很可能丢失/被服务器拒绝/未真正 attach —— 需要主动重连 + 重新订阅。
    // 否则会陷入：每 stale_ms 触发 REST reseed，但 WS 永远不恢复 的死循环。
    if ((yes0 && no0) && !hasWsTraffic && startedAt - lastBookSubscribeAtMs > 10_000 && startedAt - lastBookWsResubAtMs > 30_000) {
      lastBookWsResubAtMs = startedAt;
      tuiState.statusLine = 'orderbook ws silent; reconnect...';
      void (async () => {
        try {
          sdk.connect();
          await sdk.waitForConnection(10_000);
          subscribeBook(current!);
          if (tuiEnabled) pushInfo('ORDERBOOK WS re-subscribed (ws traffic=0; rest snapshots exist)');
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          if (tuiEnabled) pushInfo(`ORDERBOOK WS reconnect failed: ${msg}`);
        }
      })();
    }

    // 避免 50ms spam：无盘口/无价格时只每 1s 提示一次
    const warnEveryMs = 1000;
    (globalThis as any).__lastWarnAtMs ??= 0;
    const lastWarnAtMs: number = (globalThis as any).__lastWarnAtMs;

    if (!yes0 || !no0) {
      if (startedAt - lastWarnAtMs > warnEveryMs) {
        if (!tuiEnabled) console.warn('[WARN] No orderbook snapshot yet (WS seed pending), skip tick');
        else tuiState.statusLine = 'waiting orderbook...';
        (globalThis as any).__lastWarnAtMs = startedAt;
      }
      await sleep(config.loop.interval_ms);
      continue;
    }

    const norm = normalizeComplementBooks({ yes: yes0, no: no0 });
    const yes = norm.yes;
    const no = norm.no;

    // TUI：记录盘口原始 bid/ask + 单边提示信息
    tuiState.yesBid = yes.bid;
    tuiState.yesAsk = yes.ask;
    tuiState.noBid = no.bid;
    tuiState.noAsk = no.ask;
    tuiState.yesHasRealAsk = norm.yesHasRealAsk;
    tuiState.noHasRealAsk = norm.noHasRealAsk;
    tuiState.yesHasRealBid = norm.yesHasRealBid;
    tuiState.noHasRealBid = norm.noHasRealBid;
    tuiState.usedSynthetic = norm.usedSynthetic;

    // 如果仍然拿不到基本盘口（两边都缺），才跳过
    const hasYes = Number.isFinite(yes.bid) || Number.isFinite(yes.ask);
    const hasNo = Number.isFinite(no.bid) || Number.isFinite(no.ask);
    if (!hasYes || !hasNo) {
      if (startedAt - lastWarnAtMs > warnEveryMs) {
        if (!tuiEnabled) console.warn('[WARN] Orderbook one-sided (no bid/ask on both outcomes), skip tick');
        else tuiState.statusLine = 'orderbook empty...';
        (globalThis as any).__lastWarnAtMs = startedAt;
      }
      await sleep(config.loop.interval_ms);
      continue;
    }

    // TUI：无论 Chainlink 是否 ready，都先用盘口更新 microprice（避免“microprice 不更新”的观感）
    const microUpNow = microFromTop(yes.bid, yes.ask, yes.bidSize, yes.askSize);
    const microDownNow = microFromTop(no.bid, no.ask, no.bidSize, no.askSize);
    // “显示价”优先用真实 ask（方便理解为“买入价”）；若无 ask 则回退到 bid
    if (norm.yesHasRealAsk && Number.isFinite(yes.ask)) {
      tuiState.upPrice = yes.ask;
      tuiState.upPriceSide = 'ASK';
    } else if (norm.yesHasRealBid && Number.isFinite(yes.bid)) {
      tuiState.upPrice = yes.bid;
      tuiState.upPriceSide = 'BID';
    }
    if (norm.noHasRealAsk && Number.isFinite(no.ask)) {
      tuiState.downPrice = no.ask;
      tuiState.downPriceSide = 'ASK';
    } else if (norm.noHasRealBid && Number.isFinite(no.bid)) {
      tuiState.downPrice = no.bid;
      tuiState.downPriceSide = 'BID';
    }

    // 同时保留 microprice（用于模型/监控）
    if (Number.isFinite(microUpNow)) tuiState.microYes = microUpNow;
    if (Number.isFinite(microDownNow)) tuiState.microNo = microDownNow;
    if (Number.isFinite(microUpNow) && Number.isFinite(microDownNow)) {
      tuiState.combined = microUpNow + microDownNow;
      tuiState.spreadPct = ((1 - (tuiState.combined ?? 1)) * 100) * -1;
    }

    // 如果 WS 盘口断更太久，触发一次 REST reseed（低频，避免影响主循环）
    const obCfg = config.market.orderbook;
    const maxAge = Math.max(ages.yesAgeMs ?? 0, ages.noAgeMs ?? 0);
    // 安全节流：当 WS 完全没有流量时，不要按 1s 频率打 REST（很容易触发限流/刷屏）。
    const effectiveMinIntervalMs = hasWsTraffic ? obCfg.min_interval_ms : Math.max(obCfg.min_interval_ms, 10_000);
    if (obCfg.reseed_enabled && maxAge > obCfg.stale_ms && startedAt - lastRestReseedAtMs > effectiveMinIntervalMs) {
      lastRestReseedAtMs = startedAt;
      tuiState.statusLine = `orderbook stale ${Math.round(maxAge)}ms; reseed...`;
      // 异步 reseed：不 await，避免阻塞 50ms 主循环
      void (async () => {
        try {
          const [yesSeed, noSeed] = await Promise.all([
            sdk.markets.getTokenOrderbook(current!.yesTokenId),
            sdk.markets.getTokenOrderbook(current!.noTokenId),
          ]);
          bookCache.seedFromRest({ yes: yesSeed, no: noSeed });
          if (tuiEnabled) pushInfo(`BOOK reseeded from REST (stale ${Math.round(maxAge)}ms)`);
        } catch (e) {
          // 不要完全吞掉：否则遇到 429/网络错误时你看不到原因。
          // 但也不要刷屏：做一个简单节流。
          const errMsg = e instanceof Error ? e.message : String(e);
          const everyMs = 10_000;
          if (startedAt - lastRestReseedErrAtMs > everyMs) {
            lastRestReseedErrAtMs = startedAt;
            if (tuiEnabled) pushInfo(`BOOK reseed from REST failed: ${errMsg}`);
            else console.warn(`[BOOK] Reseed from REST failed: ${errMsg}`);
          }
        }
      })();
    }

    const cl = chainlinkFeed?.getLatest();
    const bn = binanceFeed?.getLatest();
    if (!cl && !bn) {
      if (startedAt - (globalThis as any).__lastWarnAtMs > warnEveryMs) {
        if (!tuiEnabled) console.log('[PRICE] No price yet (chainlink/binance); skip tick');
        else tuiState.statusLine = 'waiting price feed...';
        (globalThis as any).__lastWarnAtMs = startedAt;
      }
      await sleep(config.loop.interval_ms);
      continue;
    }

    // 记录两路行情的 age（用于 TUI + 断更判断）
    const clAgeMs = cl ? Math.max(0, startedAt - cl.receivedAtMs) : Number.POSITIVE_INFINITY;
    const bnAgeMs = bn ? Math.max(0, startedAt - bn.receivedAtMs) : Number.POSITIVE_INFINITY;
    if (Number.isFinite(clAgeMs)) tuiState.chainlinkAgeMs = clAgeMs;
    else delete (tuiState as any).chainlinkAgeMs;
    if (Number.isFinite(bnAgeMs)) tuiState.binanceAgeMs = bnAgeMs;
    else delete (tuiState as any).binanceAgeMs;

    // “真实延迟”= 收到消息时间 - 数据源时间戳（帮助区分：延迟 vs 断更）
    const clDelayMs = cl ? Math.max(0, cl.receivedAtMs - cl.tsMs) : Number.NaN;
    const bnDelayMs = bn ? Math.max(0, bn.receivedAtMs - bn.tsMs) : Number.NaN;
    if (Number.isFinite(clDelayMs)) tuiState.chainlinkDelayMs = clDelayMs;
    else delete (tuiState as any).chainlinkDelayMs;
    if (Number.isFinite(bnDelayMs)) tuiState.binanceDelayMs = bnDelayMs;
    else delete (tuiState as any).binanceDelayMs;

    // 选择用于 St 的数据源：
    // - 默认用 Chainlink（结算一致）
    // - 当 Chainlink 超过 1s 没更新时，用 Binance 价格替代（你要求的优化）
    const clCfg = config.market.chainlink;
    const fb = clCfg.binance_fallback;
    const wantBinance =
      fb.enabled &&
      clAgeMs > fb.chainlink_stale_ms &&
      bn &&
      bnAgeMs <= fb.binance_max_age_ms;

    // 替代策略（按你最新要求）：
    // - 默认用 Chainlink
    // - Chainlink 超过阈值没更新时，用 Binance 顶着（不暂停）
    // - Chainlink 一恢复，立刻切回
    const useBinance = wantBinance;
    // 边界：如果 Chainlink 没有任何数据，同时 Binance 也不够新，则本 tick 不继续（避免用“很旧的 St”）。
    if (!cl && (!bn || bnAgeMs > fb.binance_max_age_ms)) {
      if (startedAt - (globalThis as any).__lastWarnAtMs > warnEveryMs) {
        const msg = `waiting price... (chainlink missing, binance stale>${fb.binance_max_age_ms}ms)`;
        if (!tuiEnabled) console.warn(`[PRICE] ${msg}`);
        else tuiState.statusLine = msg;
        (globalThis as any).__lastWarnAtMs = startedAt;
      }
      await sleep(config.loop.interval_ms);
      continue;
    }

    const stPrice = useBinance ? bn!.price : (cl?.price ?? bn!.price);
    tuiState.stSource = useBinance ? 'BINANCE' : 'CHAINLINK';
    tuiState.st = stPrice;

    // Chainlink 是否“断更”：用本机收到 WS 消息的时间判断（receivedAtMs）
    if (
      cryptoProvider === 'poly-sdk' &&
      clCfg.reconnect_enabled &&
      clAgeMs > clCfg.stale_ms &&
      startedAt - lastChainlinkResubAtMs > clCfg.min_interval_ms
    ) {
      lastChainlinkResubAtMs = startedAt;
      const msg = `chainlink stale ${Math.round(clAgeMs)}ms; reconnect...`;
      if (!tuiEnabled) console.warn(`[CHAINLINK] ${msg}`);
      else tuiState.statusLine = msg;
      // 不阻塞主循环：后台重连 + 重订阅
      void (async () => {
        try {
          sdk.connect();
          await sdk.waitForConnection(10_000);
          chainlinkFeed?.stop();
          await chainlinkFeed?.start();
          if (tuiEnabled) pushInfo('CHAINLINK WS re-subscribed (stale)');
        } catch (e) {
          const errMsg = e instanceof Error ? e.message : String(e);
          if (tuiEnabled) pushInfo(`CHAINLINK WS reconnect failed: ${errMsg}`);
          else console.warn(`[CHAINLINK] reconnect failed: ${errMsg}`);
        }
      })();
    }

    // Binance 是否“断更”：同样做自愈重连（避免双源同时卡住）
    if (
      cryptoProvider === 'poly-sdk' &&
      clCfg.reconnect_enabled &&
      bnAgeMs > clCfg.stale_ms &&
      startedAt - lastBinanceResubAtMs > clCfg.min_interval_ms
    ) {
      lastBinanceResubAtMs = startedAt;
      const msg = `binance stale ${Math.round(bnAgeMs)}ms; reconnect...`;
      if (!tuiEnabled) console.warn(`[BINANCE] ${msg}`);
      else tuiState.statusLine = msg;
      void (async () => {
        try {
          sdk.connect();
          await sdk.waitForConnection(10_000);
          binanceFeed?.stop();
          await binanceFeed?.start();
          if (tuiEnabled) pushInfo('BINANCE WS re-subscribed (stale)');
        } catch (e) {
          const errMsg = e instanceof Error ? e.message : String(e);
          if (tuiEnabled) pushInfo(`BINANCE WS reconnect failed: ${errMsg}`);
          else console.warn(`[BINANCE] reconnect failed: ${errMsg}`);
        }
      })();
    }

    tuiState.statusLine = norm.usedSynthetic ? 'one-sided book (synthetic price used)' : 'watching';

    // DRY_RUN 下我们没有真实持仓；LIVE 下可以扩展读取链上余额（后续做）
    if (config.mode === 'DRY_RUN') {
      const upP = tuiState.upPrice;
      if (typeof upP === 'number' && Number.isFinite(upP)) tuiState.up.price = upP;
      else delete tuiState.up.price;
      const downP = tuiState.downPrice;
      if (typeof downP === 'number' && Number.isFinite(downP)) tuiState.down.price = downP;
      else delete tuiState.down.price;
    }

    const elapsed = Date.now() - startedAt;
    const sleepMs = Math.max(0, config.loop.interval_ms - elapsed);
    await sleep(sleepMs);
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
