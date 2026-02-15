import { ethers } from 'ethers';

/**
 * Polymarket Conditional Tokens (ERC1155) - on-chain balances.
 *
 * Why:
 * - CLOB / official APIs can lag. ERC1155 `balanceOfBatch` is the ground truth.
 * - Used for net position risk checks + TUI live positions.
 *
 * Notes:
 * - tokenId here is the ERC1155 position id (CLOB token_id usually matches this on Polygon).
 * - returns "shares" as floating number with 6 decimals (CTF uses USDC-like 6 decimals on Polygon).
 */

// Polygon mainnet (CTF)
export const CONDITIONAL_TOKENS_FRAMEWORK_ADDRESS = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045';

const erc1155Abi = [
  {
    constant: true,
    inputs: [
      { name: 'accounts', type: 'address[]' },
      { name: 'ids', type: 'uint256[]' },
    ],
    name: 'balanceOfBatch',
    outputs: [{ name: 'balances', type: 'uint256[]' }],
    payable: false,
    stateMutability: 'view',
    type: 'function',
  },
] as const;

/**
 * Shares in Polymarket CTF (Polygon) are represented with 6 decimals.
 *
 * Evidence:
 * - In tx 0x264931... OrderFilled maker/taker amounts are 1,350,000 and 5,400,000,
 *   i.e. 1.35 and 5.4 shares with 1e6 scaling.
 */
export const CTF_SHARES_DECIMALS = 6;

export function sharesBnToNumber(bn: ethers.BigNumber, decimals = CTF_SHARES_DECIMALS): number {
  // Use formatUnits to avoid float precision issues for large ints.
  return Number.parseFloat(ethers.utils.formatUnits(bn, decimals));
}

export async function getCtfBalancesBnBatch(params: {
  rpcUrl: string;
  account: string;
  tokenIds: string[];
  ctfAddress?: string;
}): Promise<ethers.BigNumber[]> {
  const provider = new ethers.providers.StaticJsonRpcProvider(params.rpcUrl, { name: 'matic', chainId: 137 });
  const ctf = new ethers.Contract(params.ctfAddress ?? CONDITIONAL_TOKENS_FRAMEWORK_ADDRESS, erc1155Abi as any, provider);

  const accounts = params.tokenIds.map(() => params.account);
  const ids = params.tokenIds.map((id) => ethers.BigNumber.from(id));
  return (await ctf.balanceOfBatch(accounts, ids)) as ethers.BigNumber[];
}

export async function getCtfSharesBatch(params: {
  rpcUrl: string;
  account: string;
  tokenIds: string[];
  ctfAddress?: string;
  sharesDecimals?: number;
}): Promise<number[]> {
  // Use StaticJsonRpcProvider to avoid "could not detect network" during transient RPC issues.
  // Polygon mainnet: chainId=137
  const provider = new ethers.providers.StaticJsonRpcProvider(params.rpcUrl, { name: 'matic', chainId: 137 });
  const ctf = new ethers.Contract(params.ctfAddress ?? CONDITIONAL_TOKENS_FRAMEWORK_ADDRESS, erc1155Abi as any, provider);

  const accounts = params.tokenIds.map(() => params.account);
  const ids = params.tokenIds.map((id) => ethers.BigNumber.from(id));
  const balances: ethers.BigNumber[] = await ctf.balanceOfBatch(accounts, ids);
  const dec = params.sharesDecimals ?? CTF_SHARES_DECIMALS;
  return balances.map((b) => sharesBnToNumber(b, dec));
}


