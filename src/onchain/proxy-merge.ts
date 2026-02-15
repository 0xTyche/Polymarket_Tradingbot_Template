import { ethers } from 'ethers';

/**
 * Proxy wallet merge (Polymarket official pattern)
 *
 * IMPORTANT:
 * - This file is an independent implementation inspired by Polymarket's official examples.
 * - It does NOT import or depend on `temp/examples/**` (kept isolated as requested).
 */

// Addresses (Polygon mainnet)
export const PROXY_WALLET_FACTORY_ADDRESS = '0xaB45c5A4B0c941a2F231C04C3f49182e1A254052';
export const USDC_E_ADDRESS = '0x2791bca1f2de4661ed88a30c99a7a9449aa84174';
export const CONDITIONAL_TOKENS_FRAMEWORK_ADDRESS = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045';
export const NEG_RISK_ADAPTER_ADDRESS = '0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296';
export const USDCE_DIGITS = 6;

// Minimal ABI for proxy factory `proxy(tuple[])`
const proxyFactoryAbi = [
  {
    constant: false,
    inputs: [
      {
        components: [
          { name: 'typeCode', type: 'uint8' },
          { name: 'to', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'data', type: 'bytes' },
        ],
        name: 'calls',
        type: 'tuple[]',
      },
    ],
    name: 'proxy',
    outputs: [{ name: 'returnValues', type: 'bytes[]' }],
    payable: true,
    stateMutability: 'payable',
    type: 'function',
  },
] as const;

// Minimal ABI for CTF mergePositions
const ctfMergeAbi = [
  {
    constant: false,
    inputs: [
      { name: 'collateralToken', type: 'address' },
      { name: 'parentCollectionId', type: 'bytes32' },
      { name: 'conditionId', type: 'bytes32' },
      { name: 'partition', type: 'uint256[]' },
      { name: 'amount', type: 'uint256' },
    ],
    name: 'mergePositions',
    outputs: [],
    payable: false,
    stateMutability: 'nonpayable',
    type: 'function',
  },
] as const;

const CTF_IFACE = new ethers.utils.Interface(ctfMergeAbi as any);

function compactEthersError(e: unknown): string {
  const anyE = e as any;
  const code = typeof anyE?.code === 'string' ? anyE.code : undefined;
  const reason =
    (typeof anyE?.reason === 'string' && anyE.reason) ||
    (typeof anyE?.error?.reason === 'string' && anyE.error.reason) ||
    (typeof anyE?.error?.message === 'string' && anyE.error.message) ||
    (typeof anyE?.message === 'string' && anyE.message) ||
    String(e);

  // Strip very long ethers "See:" / nested object dumps to keep TUI readable
  const trimmed = reason.split(' [ See:')[0]?.split(' (error=')[0] ?? reason;
  return code ? `${code}: ${trimmed}` : trimmed;
}

function encodeMerge(conditionId: string, amountUsdce: ethers.BigNumber): string {
  return CTF_IFACE.encodeFunctionData('mergePositions', [
    USDC_E_ADDRESS,
    ethers.constants.HashZero, // parentCollectionId
    conditionId,
    [1, 2], // binary market partition
    amountUsdce,
  ]);
}

function toUsdceAmount(pairs: number): ethers.BigNumber {
  // pairs are in "1 USDC per full set" units. We encode with USDC.e decimals (6).
  // Clamp to 6 decimals to avoid scientific notation / float artifacts.
  const s = pairs.toFixed(6);
  return ethers.utils.parseUnits(s, USDCE_DIGITS);
}

export async function proxyWalletMerge(params: {
  rpcUrl: string;
  signerPrivateKey: string;
  conditionId: string;
  pairs: number;
  negRisk: boolean;
  gasPriceGwei?: number;
}): Promise<{ ok: boolean; txHash?: string; error?: string }> {
  try {
    // Use StaticJsonRpcProvider to avoid "could not detect network" on startup when RPC is flaky.
    const provider = new ethers.providers.StaticJsonRpcProvider(params.rpcUrl, { name: 'matic', chainId: 137 });
    const wallet = new ethers.Wallet(params.signerPrivateKey, provider);

    const factory = new ethers.Contract(PROXY_WALLET_FACTORY_ADDRESS, proxyFactoryAbi as any, wallet);
    const to = params.negRisk ? NEG_RISK_ADAPTER_ADDRESS : CONDITIONAL_TOKENS_FRAMEWORK_ADDRESS;
    const data = encodeMerge(params.conditionId, toUsdceAmount(params.pairs));

    const calls = [
      {
        to,
        typeCode: 1, // CALL
        data,
        value: 0,
      },
    ];

    const overrides: Record<string, unknown> = {};
    if (typeof params.gasPriceGwei === 'number' && Number.isFinite(params.gasPriceGwei) && params.gasPriceGwei > 0) {
      overrides.gasPrice = ethers.utils.parseUnits(String(params.gasPriceGwei), 'gwei');
    }

    const tx = await factory.proxy(calls, overrides);
    await tx.wait();
    return { ok: true, txHash: tx.hash };
  } catch (e) {
    return { ok: false, error: compactEthersError(e) };
  }
}


