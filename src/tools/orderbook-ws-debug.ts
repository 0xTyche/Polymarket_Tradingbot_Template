import 'dotenv/config';

import { ClobMarketWsClient, parseBestLevelsFromBook } from '../market/clob-market-ws.js';

function parseArgs(argv: string[]): { yesTokenId: string; noTokenId: string; debug: boolean } {
  const yesIdx = argv.indexOf('--yes');
  const noIdx = argv.indexOf('--no');
  const debug = argv.includes('--debug');
  const yesTokenId = yesIdx >= 0 ? argv[yesIdx + 1] : undefined;
  const noTokenId = noIdx >= 0 ? argv[noIdx + 1] : undefined;
  if (!yesTokenId || !noTokenId) {
    throw new Error('Usage: npm run ws:orderbook -- --yes <YES_TOKEN_ID> --no <NO_TOKEN_ID> [--debug]');
  }
  return { yesTokenId, noTokenId, debug };
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const { yesTokenId, noTokenId, debug } = parseArgs(process.argv);

  let yesCount = 0;
  let noCount = 0;
  let lastAt = 0;

  const apiKey = (process.env.POLY_CLOB_API_KEY ?? '').trim();
  const secret = (process.env.POLY_CLOB_API_SECRET ?? '').trim();
  const passphrase = (process.env.POLY_CLOB_API_PASSPHRASE ?? '').trim();

  const ws = new ClobMarketWsClient({
    ...(apiKey && secret && passphrase ? { auth: { apiKey, secret, passphrase } } : {}),
    onStatus: (s) => {
      // eslint-disable-next-line no-console
      console.log(`[WS] status=${s}`);
    },
    onError: (e) => {
      if (!debug) return;
      // eslint-disable-next-line no-console
      console.error('[WS] error', e);
    },
    onMessage: (msg, receivedAtMs) => {
      const raw = typeof (msg as any).__raw === 'string' ? String((msg as any).__raw) : '';
      if (debug && raw) {
        // eslint-disable-next-line no-console
        console.log(`[RAW] ${raw.slice(0, 200)}`);
      }
      const t = String((msg as any).event_type ?? '');
      if (t !== 'book' && t !== 'price_change') return;
      const assetId = String((msg as any).asset_id ?? '');
      if (t === 'book') {
        const best = parseBestLevelsFromBook(msg as any);
        if (assetId === yesTokenId) yesCount += 1;
        if (assetId === noTokenId) noCount += 1;
        lastAt = receivedAtMs;
        const total = yesCount + noCount;
        if (total % 10 === 0) {
          // eslint-disable-next-line no-console
          console.log(
            `[BOOK] msgs yes=${yesCount} no=${noCount} lastAgeMs=${Math.max(0, Date.now() - lastAt)} bestBid=${best.bid} bestAsk=${best.ask}`,
          );
        }
      } else if (t === 'price_change') {
        // count as traffic too
        const pcs = Array.isArray((msg as any).price_changes) ? ((msg as any).price_changes as any[]) : [];
        if (pcs.some((pc) => String(pc?.asset_id ?? '') === yesTokenId)) yesCount += 1;
        if (pcs.some((pc) => String(pc?.asset_id ?? '') === noTokenId)) noCount += 1;
        lastAt = receivedAtMs;
      }
    },
  });
  ws.setAssetIds([yesTokenId, noTokenId]);
  ws.connect();

  // Periodic heartbeat so you can see if WS is silent vs broken
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const age = lastAt > 0 ? Date.now() - lastAt : Number.POSITIVE_INFINITY;
    // eslint-disable-next-line no-console
    console.log(`[HEARTBEAT] yes=${yesCount} no=${noCount} lastAgeMs=${Number.isFinite(age) ? Math.round(age) : 'inf'}`);
    await sleep(5000);
  }
}

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error(e);
  process.exit(1);
});


