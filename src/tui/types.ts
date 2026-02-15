export type TuiPositionLine = {
  label: 'UP' | 'DOWN';
  shares: number;
  price?: number;
  pnlUsdc?: number;
  costUsdc?: number;
  avgPrice?: number;
};

export type TuiTx = {
  time: string; // HH:MM:SS.ms
  side: '▲ UP' | '▼ DOWN' | 'MERGE' | 'INFO';
  price?: number;
  size?: number;
  assetPrice?: number;
  txHash?: string;
  note?: string;
};

export type TuiState = {
  nowMs: number;
  marketSlug: string;
  asset: string;
  eventTitle?: string | undefined;
  countdownMs?: number | undefined;

  // orderbook / analysis
  upPrice?: number;
  downPrice?: number;
  /** 显示价来源：当盘口单边时，用存在的一侧价格展示 */
  upPriceSide?: 'BID' | 'ASK';
  downPriceSide?: 'BID' | 'ASK';
  /** 盘口原始 bid/ask（用于 UI 展示与提示） */
  yesBid?: number;
  yesAsk?: number;
  noBid?: number;
  noAsk?: number;
  yesHasRealAsk?: boolean;
  noHasRealAsk?: boolean;
  yesHasRealBid?: boolean;
  noHasRealBid?: boolean;
  usedSynthetic?: boolean;

  microYes?: number;
  microNo?: number;
  combined?: number;
  spreadPct?: number;
  pairs?: number;
  delta?: number;
  st?: number;
  /** St 的 WS 数据“距离现在多久没更新”（ms）。用于判断 Chainlink 是否断更。 */
  chainlinkAgeMs?: number;
  /** WS “真实延迟”（ms）：receivedAtMs - payload.timestamp（帮助区分：延迟 vs 断更） */
  chainlinkDelayMs?: number;
  /** Binance 行情源（crypto_prices）的年龄（ms） */
  binanceAgeMs?: number;
  /** WS “真实延迟”（ms）：receivedAtMs - payload.timestamp */
  binanceDelayMs?: number;
  /** 当前用于 St 的数据源（用于验证“1s chainlink stale -> binance fallback”是否生效） */
  stSource?: 'CHAINLINK' | 'BINANCE';

  // positions
  up: TuiPositionLine;
  down: TuiPositionLine;
  wallet?: string;

  // recent tx
  recent: TuiTx[];

  // summary
  trades?: number;
  volumeUsdc?: number;
  statusLine?: string;
};


