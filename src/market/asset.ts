export type Asset = 'ETH' | 'BTC' | 'SOL' | 'XRP';

/**
 * 统一管理“资产 -> 数据源符号”的映射，避免配置 BTC 但订阅到 ETH 的错误。
 */
export const ASSET_MAP: Record<
  Asset,
  {
    /** Polymarket crypto-price endpoint 的 symbol 参数（通常是大写） */
    polymarketSymbol: string;
    /** Chainlink WS 推送的 symbol（官方示例是小写 "btc/usd"） */
    chainlinkSymbol: string;
    /** Binance spot 的交易对（小写，例如 "ethusdt"） */
    binanceSymbol: string;
  }
> = {
  ETH: { polymarketSymbol: 'ETH', chainlinkSymbol: 'eth/usd', binanceSymbol: 'ethusdt' },
  BTC: { polymarketSymbol: 'BTC', chainlinkSymbol: 'btc/usd', binanceSymbol: 'btcusdt' },
  SOL: { polymarketSymbol: 'SOL', chainlinkSymbol: 'sol/usd', binanceSymbol: 'solusdt' },
  XRP: { polymarketSymbol: 'XRP', chainlinkSymbol: 'xrp/usd', binanceSymbol: 'xrpusdt' },
};


