import { ethers } from 'ethers';

import {
  CONDITIONAL_TOKENS_FRAMEWORK_ADDRESS,
  NEG_RISK_ADAPTER_ADDRESS,
  PROXY_WALLET_FACTORY_ADDRESS,
  USDC_E_ADDRESS,
} from './proxy-merge.js';

/**
 * Proxy wallet redeem (Polymarket official pattern)
 *
 * - Normal markets: call CTF `redeemPositions(...)` (no amounts needed)
 * - Neg-risk markets: call NegRiskAdapter `redeemPositions(bytes32,uint256[])` with amounts
 */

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

const ctfRedeemAbi = [
  {
    constant: false,
    inputs: [
      { name: 'collateralToken', type: 'address' },
      { name: 'parentCollectionId', type: 'bytes32' },
      { name: 'conditionId', type: 'bytes32' },
      { name: 'indexSets', type: 'uint256[]' },
    ],
    name: 'redeemPositions',
    outputs: [],
    payable: false,
    stateMutability: 'nonpayable',
    type: 'function',
  },
] as const;

const negRiskRedeemAbi = [
  {
    constant: false,
    inputs: [
      { name: 'conditionId', type: 'bytes32' },
      { name: 'amounts', type: 'uint256[]' },
    ],
    name: 'redeemPositions',
    outputs: [],
    payable: false,
    stateMutability: 'nonpayable',
    type: 'function',
  },
] as const;

const CTF_IFACE = new ethers.utils.Interface(ctfRedeemAbi as any);
const NEG_RISK_IFACE = new ethers.utils.Interface(negRiskRedeemAbi as any);

function compactEthersError(e: unknown): string {
  const anyE = e as any;
  const code = typeof anyE?.code === 'string' ? anyE.code : undefined;
  const reason =
    (typeof anyE?.reason === 'string' && anyE.reason) ||
    (typeof anyE?.error?.reason === 'string' && anyE.error.reason) ||
    (typeof anyE?.error?.message === 'string' && anyE.error.message) ||
    (typeof anyE?.message === 'string' && anyE.message) ||
    String(e);
  const trimmed = reason.split(' [ See:')[0]?.split(' (error=')[0] ?? reason;
  return code ? `${code}: ${trimmed}` : trimmed;
}

function encodeRedeem(conditionId: string): string {
  return CTF_IFACE.encodeFunctionData('redeemPositions', [
    USDC_E_ADDRESS,
    ethers.constants.HashZero, // parentCollectionId
    conditionId,
    [1, 2],
  ]);
}

function encodeRedeemNegRisk(conditionId: string, amounts: Array<string | ethers.BigNumber>): string {
  return NEG_RISK_IFACE.encodeFunctionData('redeemPositions', [conditionId, amounts]);
}

export async function proxyWalletRedeem(params: {
  rpcUrl: string;
  signerPrivateKey: string;
  conditionId: string;
  negRisk: boolean;
  /** Only used when negRisk=true. Typically [yesAmount, noAmount] in raw ERC1155 units. */
  negRiskAmounts?: Array<string | ethers.BigNumber>;
  gasPriceGwei?: number;
}): Promise<{ ok: boolean; txHash?: string; error?: string }> {
  try {
    const provider = new ethers.providers.StaticJsonRpcProvider(params.rpcUrl, { name: 'matic', chainId: 137 });
    const wallet = new ethers.Wallet(params.signerPrivateKey, provider);

    const factory = new ethers.Contract(PROXY_WALLET_FACTORY_ADDRESS, proxyFactoryAbi as any, wallet);
    const to = params.negRisk ? NEG_RISK_ADAPTER_ADDRESS : CONDITIONAL_TOKENS_FRAMEWORK_ADDRESS;
    const data =
      params.negRisk
        ? encodeRedeemNegRisk(params.conditionId, params.negRiskAmounts ?? ['0', '0'])
        : encodeRedeem(params.conditionId);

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

