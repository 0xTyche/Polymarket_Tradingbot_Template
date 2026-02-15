export type ResolvedMarket = {
  slug: string;
  question: string;
  conditionId: string;
  yesTokenId: string; // Up
  noTokenId: string; // Down
  outcomes: [string, string]; // ['Up', 'Down']
  windowStartSec: number;
  windowEndSec: number;
};

// Orderbook top-of-book snapshot (best bid/ask + sizes).
// Kept in `market/*` (not `strategy/*`) so it can be reused by any future strategy.
export type TopOfBook = {
  bid: number;
  bidSize: number;
  ask: number;
  askSize: number;
};


