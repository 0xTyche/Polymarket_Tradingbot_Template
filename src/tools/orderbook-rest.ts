import 'dotenv/config';

import { PolymarketSDK } from '@catalyst-team/poly-sdk';

function parseArgs(argv: string[]): { yesTokenId: string; noTokenId: string } {
  const yesIdx = argv.indexOf('--yes');
  const noIdx = argv.indexOf('--no');
  const yesTokenId = yesIdx >= 0 ? argv[yesIdx + 1] : undefined;
  const noTokenId = noIdx >= 0 ? argv[noIdx + 1] : undefined;
  if (!yesTokenId || !noTokenId) {
    throw new Error('Usage: npm run ob:rest -- --yes <YES_TOKEN_ID> --no <NO_TOKEN_ID>');
  }
  return { yesTokenId, noTokenId };
}

function best(levels: Array<{ price: number; size: number }>): { price: number; size: number } {
  const top = levels.at(0);
  if (!top) return { price: Number.NaN, size: 0 };
  return { price: top.price, size: top.size };
}

function fmtLevels(levels: Array<{ price: number; size: number }>, n = 3): string {
  const head = levels.slice(0, n).map((l) => `${l.price}@${l.size}`).join(', ');
  const tail = levels.slice(Math.max(0, levels.length - n)).map((l) => `${l.price}@${l.size}`).join(', ');
  return `len=${levels.length} head=[${head}] tail=[${tail}]`;
}

async function main() {
  const { yesTokenId, noTokenId } = parseArgs(process.argv);
  const chainId = Number(process.env.POLY_CHAIN_ID ?? 137);
  const sdk = new PolymarketSDK({ chainId });

  const [yes, no] = await Promise.all([sdk.markets.getTokenOrderbook(yesTokenId), sdk.markets.getTokenOrderbook(noTokenId)]);
  const yb = best(yes.bids);
  const ya = best(yes.asks);
  const nb = best(no.bids);
  const na = best(no.asks);

  // eslint-disable-next-line no-console
  console.log(`[REST][YES] bid=${yb.price} size=${yb.size} ask=${ya.price} size=${ya.size}`);
  // eslint-disable-next-line no-console
  console.log(`[REST][NO ] bid=${nb.price} size=${nb.size} ask=${na.price} size=${na.size}`);
  // eslint-disable-next-line no-console
  console.log(`[REST][YES] bids ${fmtLevels(yes.bids)}`);
  // eslint-disable-next-line no-console
  console.log(`[REST][YES] asks ${fmtLevels(yes.asks)}`);
  // eslint-disable-next-line no-console
  console.log(`[REST][NO ] bids ${fmtLevels(no.bids)}`);
  // eslint-disable-next-line no-console
  console.log(`[REST][NO ] asks ${fmtLevels(no.asks)}`);
}

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error(e);
  process.exit(1);
});

