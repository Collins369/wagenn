/**
 * Isolated authority signer (Check #2).
 *
 * This is the ONLY file in the repository permitted to read
 * `config.feeRouterPrivateKey`. It is gated behind `AUTHORITY_OPS_ENABLED=true`
 * and applies the same spend caps, whitelist, rate limits, size limit,
 * simulation gate, and idempotency guards that protect the relayer.
 *
 * Hot trading code must import `getFeeRouterPubkey()` from `manager.ts`
 * instead of this module.
 */
import {
  Connection,
  Keypair,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import type { AddressLookupTableAccount, Commitment } from "@solana/web3.js";
import bs58 from "bs58";

import {
  DEV_SAFETY_CAPS,
  MARKET_CREATION_MAX_SOL_LAMPORTS,
  MAX_AUTHORITY_SOL_LAMPORTS_PROD,
  MAX_TX_BYTES,
  type AppConfig,
} from "../config";
import {
  IdempotencyGuard,
  VelocityLimiter,
  assertProgramWhitelist,
  assertValidTransactionSignatures,
  broadcastAndConfirmIdempotent,
  resolveSecondaryConnection,
} from "./manager";

/** Dedicated limiter so authority ops cannot starve/abuse the relayer budget. */
const authorityVelocityLimiter = new VelocityLimiter();
const authorityGuard = new IdempotencyGuard();

function decodeSecret(raw: string): Keypair {
  const trimmed = raw.trim();
  let bytes: Uint8Array;
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("FEE_ROUTER_PRIVATE_KEY is not valid JSON");
    }
    if (!Array.isArray(parsed) || !parsed.every((n) => Number.isInteger(n))) {
      throw new Error("FEE_ROUTER_PRIVATE_KEY JSON must be a byte array");
    }
    bytes = Uint8Array.from(parsed as number[]);
  } else {
    try {
      bytes = bs58.decode(trimmed);
    } catch {
      throw new Error(
        "FEE_ROUTER_PRIVATE_KEY is neither base58 nor a JSON byte array",
      );
    }
  }
  if (bytes.length !== 64) {
    bytes.fill(0);
    throw new Error("FEE_ROUTER_PRIVATE_KEY must decode to 64 bytes");
  }
  try {
    // CRITICAL: `Keypair.fromSecretKey` aliases its input buffer. Pass an owned
    // copy so the `finally` scrub cannot zero the returned keypair's secret key.
    const owned = Uint8Array.from(bytes);
    try {
      return Keypair.fromSecretKey(owned);
    } catch (error) {
      owned.fill(0);
      throw error;
    }
  } finally {
    bytes.fill(0);
  }
}

/**
 * Load the fee-router authority keypair.
 *
 * Throws unless AUTHORITY_OPS_ENABLED=true, and immediately rejects a derived
 * public key that does not match FEE_ROUTER_PUBKEY.
 */
export function loadAuthorityKeypair(config: AppConfig): Keypair {
  if (!config.authorityOpsEnabled) {
    throw new Error(
      "AUTHORITY_OPS_ENABLED must be true before loading the authority key",
    );
  }
  if (!config.feeRouterPrivateKey) {
    throw new Error("FEE_ROUTER_PRIVATE_KEY is not configured");
  }
  if (!config.feeRouterPubkey) {
    throw new Error("FEE_ROUTER_PUBKEY is not configured");
  }

  const keypair = decodeSecret(config.feeRouterPrivateKey);
  const derived = keypair.publicKey.toBase58();
  if (derived !== config.feeRouterPubkey) {
    keypair.secretKey.fill(0);
    throw new Error(
      "FEE_ROUTER_PRIVATE_KEY does not match FEE_ROUTER_PUBKEY (refusing to sign)",
    );
  }
  return keypair;
}

export interface AuthorityTransactionParams {
  readonly connection: Connection;
  readonly config: AppConfig;
  /** Human-readable op label for diagnostics (e.g. "initializeMarket"). */
  readonly authorityOp: string;
  readonly instructions: TransactionInstruction[];
  readonly feePayer: PublicKey;
  readonly signers: Keypair[];
  /** Caller-declared maximum SOL this authority op may spend (rent + fees). */
  readonly maxSolSpendLamports: bigint;
  /**
   * Optional pre-approved ceiling for THIS authority op's declared budget.
   * Defaults to the `DEV_SAFETY_CAPS` wager cap (unchanged for existing
   * callers). Market creation opts into its measured, higher budget here; this
   * never relaxes wager/seed caps or any other send guard.
   */
  readonly maxAuthoritySolLamports?: bigint;
  readonly idempotencyKey: string;
  readonly alts?: AddressLookupTableAccount[];
  readonly dryRunOnly?: boolean;
  readonly guard?: IdempotencyGuard;
  readonly commitment?: Commitment;
}

export interface AuthorityTransactionResult {
  readonly authorityOp: string;
  readonly simulated: boolean;
  readonly sent: boolean;
  readonly unitsConsumed: number | null;
  readonly serializedBytes: number;
  readonly signature: string | null;
  readonly blockhash: string;
  readonly lastValidBlockHeight: number;
}

/**
 * Send an authority-only transaction with every guard applied.
 *
 * `dryRunOnly` (or `LIVE_TRADING_ENABLED=false`) stops after mandatory
 * simulation and returns `signature: null` — strictly $0 spend.
 */
export async function sendAuthorityTransaction(
  params: AuthorityTransactionParams,
): Promise<AuthorityTransactionResult> {
  const { config } = params;

  if (!config.authorityOpsEnabled) {
    throw new Error("AUTHORITY_OPS_ENABLED must be true for authority signing");
  }
  // F1 (Phase 4): authority signing is permitted with dev caps OFF provided the
  // per-op budget stays within the conservative production ceiling. The blanket
  // dev-caps refusal was replaced; every other guard (whitelist, simulation,
  // size, signatures, idempotency, velocity) still runs below.
  if (params.maxSolSpendLamports <= 0n) {
    throw new Error("Authority SOL spend budget must be positive");
  }
  // Opt-in ceiling defaults to the dev wager cap (unchanged for existing callers).
  const authorityCeiling =
    params.maxAuthoritySolLamports ?? DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9;
  // Absolute per-op ceiling: dev still permits the measured market-creation
  // budget (40M > the 30M wager cap); production is bounded by the prod ceiling.
  const absoluteCeiling = config.devSafetyCaps
    ? MARKET_CREATION_MAX_SOL_LAMPORTS
    : MAX_AUTHORITY_SOL_LAMPORTS_PROD;
  if (
    params.maxSolSpendLamports > authorityCeiling ||
    params.maxSolSpendLamports > absoluteCeiling
  ) {
    const cap = config.devSafetyCaps ? authorityCeiling : absoluteCeiling;
    throw new Error(
      config.devSafetyCaps
        ? `Authority SOL spend budget exceeds the dev cap (${cap}n lamports)`
        : `Authority SOL spend budget exceeds the production authority cap (${cap}n lamports)`,
    );
  }

  assertProgramWhitelist(params.instructions);

  const guard = params.guard ?? authorityGuard;
  const existing = guard.get(params.idempotencyKey);
  if (existing) {
    const statuses = await params.connection.getSignatureStatuses(
      [existing.signature],
      { searchTransactionHistory: true },
    );
    const status = statuses.value[0];
    if (
      status &&
      (status.confirmationStatus === "confirmed" ||
        status.confirmationStatus === "finalized" ||
        status.err)
    ) {
      return {
        authorityOp: params.authorityOp,
        simulated: true,
        sent: false,
        unitsConsumed: null,
        serializedBytes: 0,
        signature: existing.signature,
        blockhash: "",
        lastValidBlockHeight: 0,
      };
    }
    throw new Error(
      `Authority idempotency guard: ${existing.signature} has unknown status; refusing to retry blindly`,
    );
  }

  const commitment = params.commitment ?? "confirmed";

  // 1) Simulation-only build (blockhash irrelevant with replaceRecentBlockhash).
  const simLatest = await params.connection.getLatestBlockhash(commitment);
  const simMessage = new TransactionMessage({
    payerKey: params.feePayer,
    recentBlockhash: simLatest.blockhash,
    instructions: params.instructions,
  }).compileToV0Message(params.alts ?? []);
  const simTransaction = new VersionedTransaction(simMessage);
  const simulationBytes = simTransaction.serialize().length;
  if (simulationBytes > MAX_TX_BYTES) {
    throw new Error(
      `Authority transaction is ${simulationBytes} bytes; exceeds ${MAX_TX_BYTES}`,
    );
  }

  const simulation = await params.connection.simulateTransaction(simTransaction, {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment,
  });
  if (simulation.value.err) {
    const logs = (simulation.value.logs ?? []).slice(-4).join(" | ");
    throw new Error(
      `Authority simulation failed (${params.authorityOp}): ${JSON.stringify(
        simulation.value.err,
      )}${logs ? ` (${logs})` : ""}`,
    );
  }
  const unitsConsumed =
    typeof simulation.value.unitsConsumed === "number"
      ? simulation.value.unitsConsumed
      : null;

  if (params.dryRunOnly || !config.liveTradingEnabled) {
    return {
      authorityOp: params.authorityOp,
      simulated: true,
      sent: false,
      unitsConsumed,
      serializedBytes: simulationBytes,
      signature: null,
      blockhash: simLatest.blockhash,
      lastValidBlockHeight: simLatest.lastValidBlockHeight,
    };
  }

  if (params.signers.length === 0) {
    throw new Error("Authority send requires at least one signer");
  }
  authorityVelocityLimiter.consume(
    config.feeRouterPubkey ?? "authority",
    Date.now(),
  );

  // 2) Fresh blockhash AFTER simulation, immediately before compile/sign/send.
  const latest = await params.connection.getLatestBlockhash(commitment);
  const finalMessage = new TransactionMessage({
    payerKey: params.feePayer,
    recentBlockhash: latest.blockhash,
    instructions: params.instructions,
  }).compileToV0Message(params.alts ?? []);
  const transaction = new VersionedTransaction(finalMessage);
  const unsignedBytes = transaction.serialize().length;
  if (unsignedBytes > MAX_TX_BYTES) {
    throw new Error(
      `Authority transaction is ${unsignedBytes} bytes; exceeds ${MAX_TX_BYTES}`,
    );
  }

  transaction.sign(params.signers);
  // Fail fast locally before recording/broadcasting.
  assertValidTransactionSignatures(transaction);
  const rawTx = transaction.serialize();
  if (rawTx.length > MAX_TX_BYTES) {
    throw new Error(
      `Signed authority transaction is ${rawTx.length} bytes; exceeds ${MAX_TX_BYTES}`,
    );
  }
  const signatureBytes = transaction.signatures[0];
  if (!signatureBytes) {
    throw new Error("Signed authority transaction is missing its signature");
  }
  const signature = bs58.encode(signatureBytes);
  guard.record(params.idempotencyKey, signature);

  // 3) Broadcast identical bytes (primary + optional OrbitFlare) until landed.
  const confirmation = await broadcastAndConfirmIdempotent({
    connection: params.connection,
    secondaryConnection: resolveSecondaryConnection(config),
    rawTx,
    signature,
    lastValidBlockHeight: latest.lastValidBlockHeight,
    commitment,
  });

  return {
    authorityOp: params.authorityOp,
    simulated: true,
    sent: true,
    unitsConsumed,
    serializedBytes: rawTx.length,
    signature: confirmation.signature,
    blockhash: latest.blockhash,
    lastValidBlockHeight: latest.lastValidBlockHeight,
  };
}

/** Test helper: reset process-wide authority rate/idempotency state. */
export function resetAuthorityGuards(): void {
  authorityVelocityLimiter.reset();
  authorityGuard.reset();
}
