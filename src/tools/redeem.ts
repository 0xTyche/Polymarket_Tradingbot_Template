import 'dotenv/config';

import { Wallet } from '@ethersproject/wallet';
import { ClobClient } from '@polymarket/clob-client';

import { getCtfBalancesBnBatch } from '../onchain/ctf-positions.js';
import { proxyWalletRedeem } from '../onchain/proxy-redeem.js';

const CLOB_HOST = 'https://clob.polymarket.com';
const DEFAULT_PUBLIC_RPC_URL = 'https://polygon-rpc.com';

function parseArgs(argv: string[]): {
  conditionId: string;
  yesTokenId: string;
  noTokenId: string;
  negRisk?: boolean;
  gasPriceGwei?: number;
} {
  const get = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };

  const conditionId = (get('--condition') ?? '').trim();
  const yesTokenId = (get('--yes') ?? '').trim();
  const noTokenId = (get('--no') ?? '').trim();
  const negRiskRaw = get('--neg-risk');
  const gasRaw = get('--gas-gwei');

  if (!conditionId || !yesTokenId || !noTokenId) {
    throw new Error('Usage: npm run redeem -- --condition <conditionId> --yes <YES_TOKEN_ID> --no <NO_TOKEN_ID> [--neg-risk true|false] [--gas-gwei 50]');
  }

  const negRisk =
    negRiskRaw === undefined
      ? undefined
      : ['1', 'true', 'yes', 'y'].includes(String(negRiskRaw).toLowerCase())
        ? true
        : ['0', 'false', 'no', 'n'].includes(String(negRiskRaw).toLowerCase())
          ? false
          : undefined;

  const gasPriceGwei = gasRaw !== undefined ? Number(gasRaw) : undefined;

  // exactOptionalPropertyTypes: do not set optional fields to `undefined`
  const out: { conditionId: string; yesTokenId: string; noTokenId: string; negRisk?: boolean; gasPriceGwei?: number } = {
    conditionId,
    yesTokenId,
    noTokenId,
  };
  if (typeof negRisk === 'boolean') out.negRisk = negRisk;
  if (typeof gasPriceGwei === 'number' && Number.isFinite(gasPriceGwei)) out.gasPriceGwei = gasPriceGwei;
  return out;
}

function getPrivateKey(): string {
  const pk = process.env.POLY_PRIVATE_KEY || process.env.POLYMARKET_PRIVATE_KEY;
  if (!pk) throw new Error('Missing env POLY_PRIVATE_KEY (or POLYMARKET_PRIVATE_KEY). Put it in .env (never commit).');
  return pk;
}

function getRpcUrl(): string {
  return (process.env.POLY_RPC_URL || process.env.RPC_URL || DEFAULT_PUBLIC_RPC_URL).trim();
}

async function detectNegRisk(params: { chainId: number; pk: string; yesTokenId: string }): Promise<boolean> {
  // `getNegRisk` is a public endpoint, but clob-client requires a signer instance.
  const signer = new Wallet(params.pk);
  const clob = new ClobClient(CLOB_HOST, params.chainId, signer);
  return await clob.getNegRisk(params.yesTokenId);
}

async function main() {
  const args = parseArgs(process.argv);
  const pk = getPrivateKey();
  const chainId = Number(process.env.POLY_CHAIN_ID ?? 137);
  const rpcUrl = getRpcUrl();
  const signerAddr = new Wallet(pk).address;

  const negRisk = args.negRisk ?? (await detectNegRisk({ chainId, pk, yesTokenId: args.yesTokenId }));

  // For neg-risk redeem, we pass amounts in raw ERC1155 units (1e6 decimals typical).
  const balancesBn = await getCtfBalancesBnBatch({
    rpcUrl,
    account: signerAddr,
    tokenIds: [args.yesTokenId, args.noTokenId],
  });
  const yesAmt = balancesBn[0]!;
  const noAmt = balancesBn[1]!;

  const redeemParams: Parameters<typeof proxyWalletRedeem>[0] = {
    rpcUrl,
    signerPrivateKey: pk,
    conditionId: args.conditionId,
    negRisk,
    negRiskAmounts: [yesAmt, noAmt],
  };
  if (typeof args.gasPriceGwei === 'number' && Number.isFinite(args.gasPriceGwei) && args.gasPriceGwei > 0) {
    redeemParams.gasPriceGwei = args.gasPriceGwei;
  }
  const res = await proxyWalletRedeem(redeemParams);

  if (!res.ok) {
    // eslint-disable-next-line no-console
    console.error(`[REDEEM] failed: ${res.error ?? 'unknown error'}`);
    process.exit(1);
  }
  // eslint-disable-next-line no-console
  console.log(`[REDEEM] ok tx=${res.txHash ?? ''} negRisk=${String(negRisk)} yesAmt=${yesAmt.toString()} noAmt=${noAmt.toString()}`);
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});

