import { z } from 'zod';

/**
 * BotConfigSchema
 *
 * 目标：把所有“你能在 yaml 里改的参数”集中在这里，方便扩展与校验。
 */
export const BotConfigSchema = z.object({
  mode: z.enum(['DRY_RUN', 'LIVE']).default('DRY_RUN'),

  market: z.object({
    asset: z.enum(['ETH', 'BTC', 'SOL', 'XRP']).optional(),
    window_sec: z.number().int().positive().default(900),
    /**
     * Crypto price WS provider:
     * - poly-sdk: uses @catalyst-team/poly-sdk RealtimeServiceV2 (wrapper over official WS client)
     * - official: uses @polymarket/real-time-data-client directly, with subscription payloads matching official docs
     *
     * Rationale: the `crypto_prices` (Binance) subscription requires a specific filters format.
     * If a wrapper formats filters incorrectly, you may connect successfully but never receive updates.
     */
    crypto_ws: z
      .object({
        provider: z.enum(['poly-sdk', 'official']).default('official'),
        /** Optional override for WS host; empty uses client default host */
        host: z.string().optional().default(''),
      })
      .default({ provider: 'official', host: '' }),
    /**
     * Chainlink 价格（St）数据源：
     * - 通过 poly-sdk RealtimeServiceV2 的 WS 推送获取最新价
     * - 模板本身不包含策略；未来策略可以用它做“趋势过滤”（例如 S0 vs St）
     *
     * 注意：WS 推送不是固定频率；真正重要的是“是否长时间断更”。
     * 这里提供一个断更阈值 + 重连节流，保证 St 不会在静默断线时悄悄变陈旧。
     */
    chainlink: z
      .object({
        reconnect_enabled: z.boolean().default(true),
        /** 认为 Chainlink WS “断更”的阈值（ms），超过则尝试重连/重新订阅 */
        stale_ms: z.number().int().positive().default(30_000),
        /** 两次重连/重订阅的最小间隔（ms），避免刷屏/风暴 */
        min_interval_ms: z.number().int().positive().default(30_000),
        /**
         * 兜底：当 Chainlink 超过 N ms 没更新时，用 `crypto_prices`（Binance 行情源）替代 St。
         * 你要求默认 N=1000ms。
         */
        binance_fallback: z
          .object({
            enabled: z.boolean().default(true),
            /** Chainlink 超过该阈值未更新，则允许用 Binance 价格替代 St */
            chainlink_stale_ms: z.number().int().positive().default(1000),
            /** Binance 自身也必须足够新（避免用很旧的行情） */
            binance_max_age_ms: z.number().int().positive().default(1500),
          })
          .default({ enabled: true, chainlink_stale_ms: 1000, binance_max_age_ms: 1500 }),
      })
      .default({
        reconnect_enabled: true,
        stale_ms: 30_000,
        min_interval_ms: 30_000,
        binance_fallback: { enabled: true, chainlink_stale_ms: 1000, binance_max_age_ms: 1500 },
      }),
    /**
     * Orderbook 数据源：
     * - 主通道：WS（RealtimeServiceV2）持续推送盘口更新
     * - 兜底：当长时间收不到 WS 更新时，用 REST 拉一次快照 reseed（可配置）
     */
    orderbook: z
      .object({
        /**
         * 是否启用“WS 断更→REST reseed”兜底。
         * 说明：在极端静默市场里，WS 可能很久不推任何更新，这不代表坏了；
         * 因此默认阈值设置得更保守，避免每 5 秒无意义地打 REST。
         */
        reseed_enabled: z.boolean().default(true),
        /** 认为 WS “断更”的阈值（ms） */
        stale_ms: z.number().int().positive().default(30_000),
        /** 两次 reseed 的最小间隔（ms） */
        min_interval_ms: z.number().int().positive().default(30_000),
      })
      .default({ reseed_enabled: true, stale_ms: 30_000, min_interval_ms: 30_000 }),
    auto_roll: z
      .object({
        enabled: z.boolean().default(true),
        cancel_open_orders: z.boolean().default(true),
      })
      .default({ enabled: true, cancel_open_orders: true }),
    manual: z
      .object({
        condition_id: z.string().optional().default(''),
        yes_token_id: z.string().optional().default(''),
        no_token_id: z.string().optional().default(''),
      })
      .default({ condition_id: '', yes_token_id: '', no_token_id: '' }),
  }).superRefine((m, ctx) => {
    const hasAsset = !!m.asset;
    const hasManual = !!m.manual.condition_id && !!m.manual.yes_token_id && !!m.manual.no_token_id;
    if (!hasAsset && !hasManual) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'market.asset is required (ETH/BTC/SOL/XRP), or set market.manual.{condition_id,yes_token_id,no_token_id}',
        path: ['asset'],
      });
    }
  }),

  loop: z.object({
    interval_ms: z.number().int().positive().default(1000),
  }),

  order: z.object({
    // 单位：shares（份额）
    up_size: z.number().positive().default(5),
    down_size: z.number().positive().default(5),
  }),

  risk: z.object({
    // 净头寸 = YES_shares - NO_shares
    max_net_position: z.number().positive().default(15),
    /**
     * Net position source policy when you have BOTH:
     * - on-chain (ERC1155, ground truth)
     * - off-chain (CLOB/official, may lag)
     *
     * Recommended: CONSERVATIVE (default)
     * - Use the value with larger |net| to avoid "already filled but API not updated" causing over-exposure.
     */
    net_position_mode: z.enum(['ONCHAIN', 'CLOB', 'CONSERVATIVE', 'REQUIRE_CONSENSUS']).default('CONSERVATIVE'),
    /**
     * Only used when mode=REQUIRE_CONSENSUS:
     * if |net_onchain - net_clob| > threshold, block new entries (treat as uncertain).
     */
    consensus_threshold: z.number().nonnegative().default(0.01),
  }),

  execution: z.object({
    /**
     * 入场使用的 maker 限价单（GTD）过期时间（秒）：
     * - 入场策略：挂在 bid1 价格，等待对手方成交
     * - 设置过期时间避免长期挂单（如果一直不成交，过期后重新评估市场）
     * - 默认 60 秒
     */
    maker_limit_expiration_sec: z.number().int().positive().default(60),
    /**
     * 入场订单超时主动取消（秒）：
     * - 如果订单在指定时间内未成交，主动取消订单
     * - 设为 0 表示禁用主动取消，等待自然过期
     * - 推荐：1-5 秒（快速试探策略）
     * - 默认 1 秒
     */
    maker_order_timeout_sec: z.number().int().nonnegative().default(1),
    /**
     * 出场使用的 taker 限价单（GTD）过期时间（秒）：
     * - 出场策略：吃 ask1 快速对冲持仓
     * - 目的是尽量吃到 ask1，但避免残单长期挂在簿上
     */
    taker_limit_expiration_sec: z.number().int().positive().default(5),
    /**
     * 入场下单防抖（ms）：
     * - 成功挂出一笔入场单后，在该时间窗口内即使再次触发入场信号也不再下单
     * - 用于避免极端情况下 50ms loop 频繁重复入场
     * - 设为 0 可关闭
     */
    entry_order_debounce_ms: z.number().int().nonnegative().default(2000),
    /**
     * On-chain positions (ERC1155 balances) to avoid CLOB/API latency.
     *
     * - http_rpc_url: used for `balanceOfBatch` reads (fast, deterministic).
     * - ws_rpc_url: optional; if provided, we subscribe to on-chain events and refresh immediately.
     *
     * If urls are empty, code falls back to existing CLOB conditional balances.
     */
    onchain_positions: z
      .object({
        enabled: z.boolean().default(true),
        http_rpc_url: z.string().optional().default(''),
        ws_rpc_url: z.string().optional().default(''),
        /**
         * Cache freshness: if within max_age_ms, no extra RPC call is made.
         * Default slightly below the 1s TUI poll interval.
         */
        max_age_ms: z.number().int().positive().default(900),
        /**
         * Keep the original (CLOB/offchain) position read method running in parallel.
         * This does NOT block the strategy loop; it refreshes in the background.
         */
        clob_parallel: z
          .object({
            enabled: z.boolean().default(true),
            refresh_ms: z.number().int().positive().default(1000),
            /**
             * Optional: when both sources are available, compare and emit an INFO notice
             * if the absolute difference exceeds this threshold (shares).
             */
            diff_notice_threshold: z.number().nonnegative().default(0.01),
            /** Throttle notice frequency to avoid spamming TUI. */
            notice_min_interval_ms: z.number().int().positive().default(30_000),
          })
          .default({ enabled: true, refresh_ms: 1000, diff_notice_threshold: 0.01, notice_min_interval_ms: 30_000 }),
      })
      .default({
        enabled: true,
        http_rpc_url: '',
        ws_rpc_url: '',
        max_age_ms: 900,
        clob_parallel: { enabled: true, refresh_ms: 1000, diff_notice_threshold: 0.01, notice_min_interval_ms: 30_000 },
      }),
    merge: z.object({
      enabled: z.boolean().default(true),
      rpc_url: z.string().optional().default(''),
      auto_approve: z.boolean().default(false),
      scheduled: z
        .object({
          enabled: z.boolean().default(true),
          interval_sec: z.number().int().positive().default(60),
          // 触发阈值（shares）。0 表示回退到 up_size
          merge_threshold: z.number().nonnegative().default(0),
        })
        .default({ enabled: true, interval_sec: 60, merge_threshold: 0 }),
    }),
  }),

  sdk: z.object({
    chain_id: z.number().int().positive().default(137),
    /**
     * CLOB 交易认证（对齐 Polymarket 官方 clob-client 的 wallet type / funder 模型）
     *
     * - signature_type:
     *   0 = EOA（普通私钥钱包）
     *   1 = Magic Link proxy（邮箱登录导出的私钥）
     *   2 = Gnosis Safe proxy
     * - funder_address: 实际持有资金并用于交易的地址（Profile / Funder Address）
     */
    clob: z
      .object({
        signature_type: z.number().int().min(0).max(2).default(0),
        funder_address: z.string().optional().default(''),
      })
      .default({ signature_type: 0, funder_address: '' }),
  }),

  logging: z.object({
    level: z.enum(['DEBUG', 'INFO', 'WARN', 'ERROR']).default('INFO'),
  }),

  tui: z
    .object({
      enabled: z.boolean().default(true),
      refresh_ms: z.number().int().positive().default(200),
      max_recent_tx: z.number().int().positive().default(12),
      /**
       * Optional TUI width cap (characters).
       * If set, render width = min(terminalColumns, width).
       */
      width: z.number().int().positive().optional(),
      live_positions: z
        .object({
          enabled: z.boolean().default(true),
          refresh_ms: z.number().int().positive().default(1000),
          /**
           * PnL/Avg/Cost 轮询（Data API /positions）：
           * - 仅用于 TUI 展示，不影响交易逻辑
           * - 默认开启，后台异步更新
           */
          pnl_enabled: z.boolean().default(true),
          pnl_refresh_ms: z.number().int().positive().default(2000),
        })
        .default({ enabled: true, refresh_ms: 1000, pnl_enabled: true, pnl_refresh_ms: 2000 }),
    })
    .default({
      enabled: true,
      refresh_ms: 200,
      max_recent_tx: 12,
      live_positions: { enabled: true, refresh_ms: 1000, pnl_enabled: true, pnl_refresh_ms: 2000 },
    }),
});

export type BotConfig = z.infer<typeof BotConfigSchema>;


