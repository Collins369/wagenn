/**
 * Live Jupiter Swap V2 `/build` adapter (Router path, 0 bps).
 *
 * We deliberately strip Jupiter's own `computeBudgetInstructions`; Wagenn
 * applies its own capped priority fee and a simulated CU limit instead.
 */
import {
  AddressLookupTableAccount,
  Connection,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import type { Commitment } from "@solana/web3.js";

import { JUPITER_SWAP_V2_BASE_URL, MAX_TX_BYTES } from "../config";

export interface JupiterApiAccount {
  readonly pubkey: string;
  readonly isSigner: boolean;
  readonly isWritable: boolean;
}

export interface JupiterApiInstruction {
  readonly programId: string;
  readonly accounts: readonly JupiterApiAccount[];
  /** base64-encoded instruction data */
  readonly data: string;
}

export interface JupiterBuildResponse {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inAmount: string;
  readonly outAmount: string;
  readonly otherAmountThreshold: string;
  readonly swapMode: string;
  readonly slippageBps: number;
  readonly priceImpactPct?: string;
  readonly routePlan: readonly unknown[];
  readonly computeBudgetInstructions: readonly JupiterApiInstruction[];
  readonly setupInstructions: readonly JupiterApiInstruction[];
  readonly swapInstruction: JupiterApiInstruction;
  readonly cleanupInstruction: JupiterApiInstruction | null;
  readonly otherInstructions: readonly JupiterApiInstruction[];
  readonly tipInstruction: JupiterApiInstruction | null;
  readonly addressesByLookupTableAddress:
    | Record<string, readonly string[]>
    | null;
  readonly blockhashWithMetadata: {
    readonly blockhash: number[];
    readonly lastValidBlockHeight: number;
    readonly fetchedAt?: number;
  };
  readonly transactionVersion?: number;
  readonly computeUnitPrice?: number;
}

export interface FetchJupiterBuildParams {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly amountRaw: bigint | number;
  readonly slippageBps: number;
  readonly takerPubkey: string;
  readonly apiKey?: string;
  /** Byte budget for the swap itself (leaves room for our ComputeBudget ix). */
  readonly maxBytes?: number;
  /**
   * Maximum accounts in the Jupiter route. Defaults to 32 so multi-hop routes
   * stay compact enough for Solana's 1,232-byte packet limit.
   */
  readonly maxAccounts?: number;
  /** Force a 1-hop direct pool (used by the size fallback). */
  readonly onlyDirectRoutes?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/**
 * Fetch raw swap instructions from the live Jupiter Swap V2 `/build` endpoint.
 * API keys are sent only in the `x-api-key` header and never logged.
 */
export async function fetchJupiterBuild(
  params: FetchJupiterBuildParams,
): Promise<JupiterBuildResponse> {
  const query = new URLSearchParams({
    inputMint: params.inputMint,
    outputMint: params.outputMint,
    amount: params.amountRaw.toString(),
    slippageBps: String(params.slippageBps),
    taker: params.takerPubkey,
  });
  if (params.maxBytes != null) {
    query.set("maxBytes", String(params.maxBytes));
  }
  query.set("maxAccounts", String(params.maxAccounts ?? 32));
  if (params.onlyDirectRoutes) {
    query.set("onlyDirectRoutes", "true");
  }

  const controller = new AbortController();
  const timeoutMs = params.timeoutMs ?? 15_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const abortListener = () => controller.abort();
  params.signal?.addEventListener("abort", abortListener, { once: true });

  try {
    const headers: Record<string, string> = { accept: "application/json" };
    if (params.apiKey) {
      headers["x-api-key"] = params.apiKey;
    }
    const response = await fetch(
      `${JUPITER_SWAP_V2_BASE_URL}/build?${query.toString()}`,
      { headers, signal: controller.signal },
    );
    const text = await response.text();
    if (!response.ok) {
      throw new Error(
        `Jupiter /build failed: HTTP ${response.status} ${text.slice(0, 160)}`,
      );
    }

    let build: JupiterBuildResponse;
    try {
      build = JSON.parse(text) as JupiterBuildResponse;
    } catch {
      throw new Error("Jupiter /build returned invalid JSON");
    }
    if (!build.swapInstruction || !Array.isArray(build.setupInstructions)) {
      throw new Error("Jupiter /build response is missing swap instructions");
    }
    return build;
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener("abort", abortListener);
  }
}

/** Convert one Jupiter API instruction into a web3.js instruction. */
export function deserializeJupiterInstruction(
  raw: JupiterApiInstruction,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(raw.programId),
    keys: raw.accounts.map((account) => ({
      pubkey: new PublicKey(account.pubkey),
      isSigner: account.isSigner,
      isWritable: account.isWritable,
    })),
    data: Buffer.from(raw.data, "base64"),
  });
}

/**
 * Setup + swap + cleanup (+ other) instructions. Jupiter's compute-budget
 * instructions are intentionally dropped.
 */
export function buildJupiterInstructions(
  build: JupiterBuildResponse,
): TransactionInstruction[] {
  const instructions: TransactionInstruction[] = [];
  for (const raw of build.setupInstructions) {
    instructions.push(deserializeJupiterInstruction(raw));
  }
  instructions.push(deserializeJupiterInstruction(build.swapInstruction));
  if (build.cleanupInstruction) {
    instructions.push(deserializeJupiterInstruction(build.cleanupInstruction));
  }
  for (const raw of build.otherInstructions ?? []) {
    instructions.push(deserializeJupiterInstruction(raw));
  }
  return instructions;
}

/** Hydrate `AddressLookupTableAccount[]` from Jupiter's response. */
export function buildAltAccountsFromBuild(
  build: JupiterBuildResponse,
): AddressLookupTableAccount[] {
  const raw = build.addressesByLookupTableAddress;
  if (!raw) return [];
  return Object.entries(raw).map(([key, addresses]) => {
    return new AddressLookupTableAccount({
      key: new PublicKey(key),
      state: {
        deactivationSlot: BigInt("18446744073709551615"),
        lastExtendedSlot: 0,
        lastExtendedSlotStartIndex: 0,
        addresses: addresses.map((address) => new PublicKey(address)),
      },
    });
  });
}

// ---------------------------------------------------------------------------
// Sized Jupiter build (multi-hop ⇒ direct-route fallback)
// ---------------------------------------------------------------------------

const SIZE_CHECK_BLOCKHASH = "11111111111111111111111111111111";

export interface FetchSizedJupiterBuildParams {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly amountRaw: bigint | number;
  readonly slippageBps: number;
  readonly takerPubkey: string;
  readonly feePayerPubkey: PublicKey | string;
  readonly computeBudgetInstructions: TransactionInstruction[];
  readonly apiKey?: string;
  readonly maxBytes?: number;
  readonly preferredMaxAccounts?: number;
  readonly fallbackMaxAccounts?: number;
}

export interface SizedJupiterBuild {
  readonly build: JupiterBuildResponse;
  readonly instructions: TransactionInstruction[];
  readonly alts: AddressLookupTableAccount[];
  readonly serializedBytes: number;
  readonly usedDirectFallback: boolean;
}

function compileSizedInstructions(
  build: JupiterBuildResponse,
  computeBudgetInstructions: TransactionInstruction[],
  feePayerPubkey: PublicKey | string,
): {
  instructions: TransactionInstruction[];
  alts: AddressLookupTableAccount[];
  serializedBytes: number;
} {
  const instructions = [
    ...computeBudgetInstructions,
    ...buildJupiterInstructions(build),
  ];
  const alts = buildAltAccountsFromBuild(build);
  const payerKey =
    typeof feePayerPubkey === "string"
      ? new PublicKey(feePayerPubkey)
      : feePayerPubkey;
  const message = new TransactionMessage({
    payerKey,
    recentBlockhash: SIZE_CHECK_BLOCKHASH,
    instructions,
  }).compileToV0Message(alts);
  const transaction = new VersionedTransaction(message);
  return {
    instructions,
    alts,
    serializedBytes: transaction.serialize().length,
  };
}

/**
 * Fetch a Jupiter build that is guaranteed to compile to <= `MAX_TX_BYTES`
 * including Wagenn's ComputeBudget instructions and ALTs.
 *
 * 1. Fetch with `maxAccounts=32` (compact multi-hop).
 * 2. If the compiled v0 tx is still > 1,232 B, re-fetch with
 *    `onlyDirectRoutes=true&maxAccounts=20` (1-hop SOL/USDC pool) and verify.
 */
export async function fetchSizedJupiterBuild(
  params: FetchSizedJupiterBuildParams,
): Promise<SizedJupiterBuild> {
  const maxBytes = params.maxBytes ?? 1_200;
  const common = {
    inputMint: params.inputMint,
    outputMint: params.outputMint,
    amountRaw: params.amountRaw,
    slippageBps: params.slippageBps,
    takerPubkey: params.takerPubkey,
    apiKey: params.apiKey,
    maxBytes,
  } as const;

  const primary = await fetchJupiterBuild({
    ...common,
    maxAccounts: params.preferredMaxAccounts ?? 32,
  });
  const primarySized = compileSizedInstructions(
    primary,
    params.computeBudgetInstructions,
    params.feePayerPubkey,
  );
  if (primarySized.serializedBytes <= MAX_TX_BYTES) {
    return {
      build: primary,
      instructions: primarySized.instructions,
      alts: primarySized.alts,
      serializedBytes: primarySized.serializedBytes,
      usedDirectFallback: false,
    };
  }

  const fallback = await fetchJupiterBuild({
    ...common,
    maxAccounts: params.fallbackMaxAccounts ?? 20,
    onlyDirectRoutes: true,
  });
  const fallbackSized = compileSizedInstructions(
    fallback,
    params.computeBudgetInstructions,
    params.feePayerPubkey,
  );
  if (fallbackSized.serializedBytes > MAX_TX_BYTES) {
    throw new Error(
      `Jupiter Tx1 is ${fallbackSized.serializedBytes} bytes (>${MAX_TX_BYTES}) even with onlyDirectRoutes=true&maxAccounts=20`,
    );
  }
  return {
    build: fallback,
    instructions: fallbackSized.instructions,
    alts: fallbackSized.alts,
    serializedBytes: fallbackSized.serializedBytes,
    usedDirectFallback: true,
  };
}

export interface CompileJupiterTxParams {
  readonly connection: Connection;
  readonly payerKey: PublicKey;
  readonly instructions: TransactionInstruction[];
  readonly alts?: AddressLookupTableAccount[];
  readonly recentBlockhash?: string;
  readonly maxBytes?: number;
}

export interface CompiledJupiterTx {
  readonly transaction: VersionedTransaction;
  readonly blockhash: string;
  readonly lastValidBlockHeight: number;
  readonly serializedBytes: number;
}

/** Compile a v0 transaction and assert the serialized packet <= 1,232 bytes. */
export async function compileJupiterVersionedTx(
  params: CompileJupiterTxParams,
): Promise<CompiledJupiterTx> {
  let blockhash = params.recentBlockhash;
  let lastValidBlockHeight = 0;
  if (!blockhash) {
    const latest = await params.connection.getLatestBlockhash("confirmed");
    blockhash = latest.blockhash;
    lastValidBlockHeight = latest.lastValidBlockHeight;
  }

  const message = new TransactionMessage({
    payerKey: params.payerKey,
    recentBlockhash: blockhash,
    instructions: params.instructions,
  }).compileToV0Message(params.alts ?? []);
  const transaction = new VersionedTransaction(message);
  const serializedBytes = transaction.serialize().length;
  const maxBytes = params.maxBytes ?? MAX_TX_BYTES;
  if (serializedBytes > maxBytes) {
    throw new Error(
      `Jupiter transaction is ${serializedBytes} bytes; exceeds the ${maxBytes}-byte limit`,
    );
  }
  return { transaction, blockhash, lastValidBlockHeight, serializedBytes };
}

export interface JupiterSimulationResult {
  readonly err: unknown;
  readonly unitsConsumed: number | null;
  readonly logs: readonly string[] | null;
}

/** Mandatory simulation gate for Jupiter transactions. */
export async function simulateJupiterTx(
  connection: Connection,
  transaction: VersionedTransaction,
  options?: { commitment?: Commitment; throwOnError?: boolean },
): Promise<JupiterSimulationResult> {
  const result = await connection.simulateTransaction(transaction, {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment: options?.commitment ?? "confirmed",
  });
  const err = result.value.err;
  if (err && (options?.throwOnError ?? true)) {
    const logs = (result.value.logs ?? []).slice(-4).join(" | ");
    throw new Error(
      `Jupiter transaction simulation failed: ${JSON.stringify(err)}${
        logs ? ` (${logs})` : ""
      }`,
    );
  }
  return {
    err,
    unitsConsumed: result.value.unitsConsumed ?? null,
    logs: result.value.logs ?? null,
  };
}
