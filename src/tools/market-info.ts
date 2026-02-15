import 'dotenv/config';

import { PolymarketSDK } from '@catalyst-team/poly-sdk';

function floorToWindowStart(nowSec: number, windowSec: number): number {
  return Math.floor(nowSec / windowSec) * windowSec;
}

function buildSlug(asset: string, windowStartSec: number): string {
  return `${asset.toLowerCase()}-updown-15m-${windowStartSec}`;
}

function parseArgs(argv: string[]): { identifier: string } {
  // npm run xxx -- <arg> -> arg is argv[2]
  const identifier = argv[2];
  if (!identifier) {
    throw new Error('Usage: npm run market:info -- <ETH|BTC|SOL|XRP|market-slug|conditionId>');
  }
  return { identifier };
}

function asYamlSnippet(market: { conditionId: string; tokens: Array<{ tokenId: string; outcome: string }> }): string {
  const yes = market.tokens.find((t) => /^(yes|up)$/i.test(t.outcome));
  const no = market.tokens.find((t) => /^(no|down)$/i.test(t.outcome));

  return [
    'market:',
    `  asset: ""`,
    `  window_sec: 900`,
    `  auto_roll:`,
    `    enabled: true`,
    `    cancel_open_orders: true`,
    `  manual:`,
    `    condition_id: "${market.conditionId}"`,
    `    yes_token_id: "${yes?.tokenId ?? ''}"`,
    `    no_token_id: "${no?.tokenId ?? ''}"`,
  ].join('\n');
}

async function main() {
  const { identifier } = parseArgs(process.argv);

  const chainId = Number(process.env.POLY_CHAIN_ID ?? 137);
  const sdk = new PolymarketSDK({ chainId });

  const upper = identifier.toUpperCase();
  const isAsset = ['ETH', 'BTC', 'SOL', 'XRP'].includes(upper);
  const resolvedIdentifier = isAsset
    ? buildSlug(upper, floorToWindowStart(Math.floor(Date.now() / 1000), 900))
    : identifier;

  const market = await sdk.getMarket(resolvedIdentifier);

  console.log('=== Market ===');
  console.log(`conditionId: ${market.conditionId}`);
  console.log(`slug:        ${market.slug}`);
  console.log(`question:    ${market.question}`);
  console.log('');

  console.log('=== Tokens ===');
  for (const t of market.tokens) {
    console.log(`- outcome="${t.outcome}" tokenId=${t.tokenId} price=${t.price}`);
  }
  console.log('');

  console.log('=== Paste into config/bot.yaml ===');
  console.log(asYamlSnippet({ conditionId: market.conditionId, tokens: market.tokens }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});


