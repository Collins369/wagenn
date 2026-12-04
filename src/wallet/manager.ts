/// <reference types="node" />
/**
 * Relayer / hot-path wallet manager.
 *
 * Check #2 isolation: this module NEVER reads the authority private key and
 * NEVER imports the isolated authority-signer module. Hot trading paths may
 * only use `getFeeRouterPubkey()` (the PUBLIC creator key).
 *
 * Check #1: Solana rent is always read dynamically via
 * `connection.getMinimumBalanceForRentExemption(size)` with a short TTL cache.
 * Account sizes reflect the live `arch-worker` grounding:
 *   ATA = 165B (classic SPL Token), CommitPosition = 106B, LpPosition = 145B,
 *   Market = 443B, CommitmentVault = 288B.
 */
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import type { AddressLookupTableAccount, Commitment } from "@solana/web3.js";
import { createPublicKey, verify } from "crypto";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import bs58 from "bs58";
import { eq, or } from "drizzle-orm";

import {
  DEV_SAFETY_CAPS,
  MAX_PRIORITY_FEE_MICRO_LAMPORTS_CEILING,
  MAX_PRIORITY_FEE_MICRO_LAMPORTS_DEV,
  MAX_TX_BYTES,
  PREDICT_PROGRAM_ID,
  SAFETY_LIMITS,
  applyApiKeyQuery,
  type AppConfig,
} from "../config";
import type { Database } from "../db";
import { users, type User } from "../db/schema";
import { generateEncryptedWallet } from "./crypto";

/** Jupiter Swap V2 router program (mainnet). */
export const JUPITER_V6_PROGRAM_ID =
  "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";

/** Exact account sizes used for dynamic rent reimbursement. */
export const ACCOUNT_SIZES = Object.freeze({
  ATA: 165,
  COMMIT_POSITION: 106,
  LP_POSITION: 145,
  MARKET: 443,
  COMMITMENT_VAULT: 288,
  /** SPL mint account (82B) created per outcome token at launch. */
  MINT: 82,
  /** Metaplex Token Metadata account (607B) created per outcome mint. */
  METAPLEX_METADATA: 607,
} as const);

/** Combined YES↔NO directions are 0%-fee and MUST NOT be sponsored. */
const ZERO_FEE_DIRECTIONS = new Set(["yesToNo", "noToYes"]);

// ---------------------------------------------------------------------------
// Relayer program whitelist (top-level instructions only)
// ---------------------------------------------------------------------------

export const RELAYER_PROGRAM_WHITELIST: ReadonlySet<string> = new Set([
  PREDICT_PROGRAM_ID,
  TOKEN_PROGRAM_ID.toBase58(),
  ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
  ComputeBudgetProgram.programId.toBase58(),
  SystemProgram.programId.toBase58(),
  JUPITER_V6_PROGRAM_ID,
]);

// ---------------------------------------------------------------------------
// Key loading
// ---------------------------------------------------------------------------

/** Resolve the fee-router PUBLIC key (safe for hot paths). */
export function getFeeRouterPubkey(config: AppConfig): PublicKey {
  if (!config.feeRouterPubkey) {
    throw new Error("FEE_ROUTER_PUBKEY is not configured");
  }
  return new PublicKey(config.feeRouterPubkey);
}

function decodeKeypairSecret(raw: string, label: string): Keypair {
  const trimmed = raw.trim();
  let bytes: Uint8Array;
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`${label} is not valid JSON`);
    }
    if (!Array.isArray(parsed) || !parsed.every((n) => Number.isInteger(n))) {
      throw new Error(`${label} JSON must be an array of byte integers`);
    }
    bytes = Uint8Array.from(parsed as number[]);
  } else {
    try {
      bytes = bs58.decode(trimmed);
    } catch {
      throw new Error(`${label} is neither base58 nor a JSON byte array`);
    }
  }

  if (bytes.length !== 64) {
    bytes.fill(0);
    throw new Error(`${label} must decode to a 64-byte Ed25519 secret key`);
  }
  try {
    // CRITICAL: `Keypair.fromSecretKey` keeps a direct reference to the input
    // bytes. Pass an owned copy so the `finally` scrub below cannot zero the
    // returned keypair's secret key (the Stage B all-zero-signature bug).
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

/** Load the relayer keypair (base58 or JSON byte array). Never log it. */
export function loadRelayerKeypair(config: AppConfig): Keypair {
  const raw = config.relayerPrivateKey;
  if (!raw) {
    throw new Error("RELAYER_PRIVATE_KEY is not configured");
  }
  return decodeKeypairSecret(raw, "RELAYER_PRIVATE_KEY");
}

// ---------------------------------------------------------------------------
// DM wallet provisioning
// ---------------------------------------------------------------------------

export interface WalletIdentity {
  tgId?: bigint;
  discordId?: bigint;
  username?: string;
}

export interface UserWalletResult {
  readonly user: User;
  readonly publicKey: PublicKey;
  readonly created: boolean;
}

/**
 * Return the user's custodial wallet, creating (and persisting) one on first
 * use. New wallets default to `max_tx_usdc_e6 = $25.00` and `USDC`.
 */
export async function getOrCreateUserWallet(
  db: Database,
  kek: Uint8Array,
  identity: WalletIdentity,
): Promise<UserWalletResult> {
  if (identity.tgId == null && identity.discordId == null) {
    throw new Error("getOrCreateUserWallet requires tgId or discordId");
  }

  const where =
    identity.tgId != null && identity.discordId != null
      ? or(
          eq(users.tgId, identity.tgId),
          eq(users.discordId, identity.discordId),
        )
      : identity.tgId != null
        ? eq(users.tgId, identity.tgId)
        : eq(users.discordId, identity.discordId as bigint);

  const existing = await db.select().from(users).where(where).limit(1);
  const user = existing[0];

  if (user) {
    if (
      user.walletPubkey &&
      user.encSecretKeyB64 &&
      user.encIvB64 &&
      user.encAuthTagB64
    ) {
      return {
        user,
        publicKey: new PublicKey(user.walletPubkey),
        created: false,
      };
    }

    const { publicKey, envelope } = await generateEncryptedWallet(kek);
    const updated = await db
      .update(users)
      .set({
        walletPubkey: publicKey,
        encSecretKeyB64: envelope.encSecretKeyB64,
        encIvB64: envelope.encIvB64,
        encAuthTagB64: envelope.encAuthTagB64,
        username: identity.username ?? user.username,
        updatedAt: new Date(),
      })
      .where(eq(users.id, user.id))
      .returning();
    const nextUser = updated[0] ?? user;
    return { user: nextUser, publicKey: new PublicKey(publicKey), created: false };
  }

  const { publicKey, envelope } = await generateEncryptedWallet(kek);
  const inserted = await db
    .insert(users)
    .values({
      tgId: identity.tgId ?? null,
      discordId: identity.discordId ?? null,
      username: identity.username ?? null,
      walletPubkey: publicKey,
      encSecretKeyB64: envelope.encSecretKeyB64,
      encIvB64: envelope.encIvB64,
      encAuthTagB64: envelope.encAuthTagB64,
      maxTxUsdcE6: SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6,
      defaultAsset: "USDC",
    })
    .returning();
  const created = inserted[0];
  if (!created) {
    throw new Error("Failed to persist a new user wallet");
  }
  return { user: created, publicKey: new PublicKey(publicKey), created: true };
}

// ---------------------------------------------------------------------------
// Dynamic rent (Check #1)
// ---------------------------------------------------------------------------

const RENT_TTL_MS = 60_000;
const rentCache = new Map<number, { lamports: bigint; fetchedAt: number }>();

/** Read rent dynamically for `size` with a <=60s TTL cache. Never hardcoded. */
export async function getDynamicRentLamports(
  connection: Connection,
  size: number,
): Promise<bigint> {
  if (!Number.isInteger(size) || size <= 0) {
    throw new Error("Rent account size must be a positive integer");
  }
  const now = Date.now();
  const cached = rentCache.get(size);
  if (cached && now - cached.fetchedAt < RENT_TTL_MS) {
    return cached.lamports;
  }
  const lamports = await connection.getMinimumBalanceForRentExemption(size);
  const value = BigInt(lamports);
  rentCache.set(size, { lamports: value, fetchedAt: now });
  return value;
}

/** Clear the dynamic-rent cache (tests / reconnect). */
export function clearRentCache(): void {
  rentCache.clear();
}

function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

export interface RentReimbursementParams {
  readonly missing: {
    /** Number of missing outcome ATAs (both YES & NO must exist to trade). */
    readonly ataCount: 0 | 1 | 2 | 3;
    readonly commitPosition?: boolean;
    readonly lpPosition?: boolean;
  };
  readonly rentLamportsBySize: {
    readonly s165: bigint;
    readonly s106?: bigint;
    readonly s145?: bigint;
  };
  /** SOL price in micro-USD (e.g. $200 => 200_000_000n). */
  readonly solUsdE6: bigint;
}

/**
 * Exact integer dynamic rent reimbursement:
 *   reimb_i = max(150_000n, ceil(usdE6(rentLamports(s_i)) * 12_500n / 10_000n))
 * summed across every missing account. Only ATAs are reclaimable later via
 * SPL `CloseAccount`; CommitPosition/LpPosition rent is permanently locked and
 * therefore covered by the 150_000n ($0.15) floor.
 */
export function calculateRentReimbursementUsdcE6(
  params: RentReimbursementParams,
): bigint {
  const { missing, rentLamportsBySize, solUsdE6 } = params;
  if (missing.ataCount < 0 || missing.ataCount > 3) {
    throw new Error("missing.ataCount must be between 0 and 3");
  }
  if (solUsdE6 <= 0n) {
    throw new Error("solUsdE6 must be positive");
  }

  const perAccount = (rentLamports: bigint): bigint => {
    if (rentLamports < 0n) throw new Error("rent lamports cannot be negative");
    const usdE6 = (rentLamports * solUsdE6) / 1_000_000_000n;
    const scaled = ceilDiv(
      usdE6 * BigInt(SAFETY_LIMITS.RENT_REIMB_MULTIPLIER_BPS),
      10_000n,
    );
    return scaled > SAFETY_LIMITS.RENT_REIMB_MIN_USDC_E6
      ? scaled
      : SAFETY_LIMITS.RENT_REIMB_MIN_USDC_E6;
  };

  let total = 0n;
  if (missing.ataCount > 0) {
    total += perAccount(rentLamportsBySize.s165) * BigInt(missing.ataCount);
  }
  if (missing.commitPosition) {
    if (rentLamportsBySize.s106 == null) {
      throw new Error("rentLamportsBySize.s106 is required for a CommitPosition");
    }
    total += perAccount(rentLamportsBySize.s106);
  }
  if (missing.lpPosition) {
    if (rentLamportsBySize.s145 == null) {
      throw new Error("rentLamportsBySize.s145 is required for an LpPosition");
    }
    total += perAccount(rentLamportsBySize.s145);
  }
  return total;
}

export interface CloseOutcomeAtasParams {
  readonly owner: PublicKey;
  /** Rent destination — always the Wagenn relayer. */
  readonly destination: PublicKey;
  readonly tokenAccounts: {
    readonly yesAta?: PublicKey;
    readonly noAta?: PublicKey;
    readonly outcomeAta?: PublicKey;
  };
  readonly tokenProgramId?: PublicKey;
}

/**
 * Build SPL `CloseAccount` instructions for empty outcome token ATAs only.
 *
 * NEVER call this for `CommitPosition` / `LpPosition` PDAs: the PREDICT program
 * exposes no close instruction for them (their rent is unrecoverable).
 */
export function buildCloseOutcomeAtaInstructions(
  params: CloseOutcomeAtasParams,
): TransactionInstruction[] {
  const programId = params.tokenProgramId ?? TOKEN_PROGRAM_ID;
  const accounts = [
    params.tokenAccounts.yesAta,
    params.tokenAccounts.noAta,
    params.tokenAccounts.outcomeAta,
  ].filter((account): account is PublicKey => account != null);

  return accounts.map((account) =>
    createCloseAccountInstruction(
      account,
      params.destination,
      params.owner,
      [],
      programId,
    ),
  );
}

// ---------------------------------------------------------------------------
// Idempotent ATA creation (canary / live setup)
// ---------------------------------------------------------------------------

export interface IdempotentAtaParams {
  readonly payer: PublicKey;
  readonly owner: PublicKey;
  readonly mint: PublicKey;
  /** The fee-router pubkey may be a PDA; default allows off-curve owners. */
  readonly allowOwnerOffCurve?: boolean;
}

/**
 * Build an idempotent SPL Associated Token Account creation instruction.
 *
 * Used for the mainnet USDC ATAs (relayer, fee-router, ephemeral canary users)
 * so setup can be re-run without "account already exists" failures. The ATA
 * program is already in `RELAYER_PROGRAM_WHITELIST`.
 */
export function buildIdempotentAtaInstruction(
  params: IdempotentAtaParams,
): TransactionInstruction {
  const ata = getAssociatedTokenAddressSync(
    params.mint,
    params.owner,
    params.allowOwnerOffCurve ?? true,
  );
  return createAssociatedTokenAccountIdempotentInstruction(
    params.payer,
    ata,
    params.owner,
    params.mint,
  );
}

// ---------------------------------------------------------------------------
// Canary funding requirements (pure, code-backed)
// ---------------------------------------------------------------------------

export interface CanaryFundingRentInputs {
  /** Live SOL price in micro-USD (never a hardcoded $200/SOL). */
  readonly solUsdE6: bigint;
  readonly rentLamports165: bigint;
  readonly rentLamports106: bigint;
  readonly rentLamports145: bigint;
  readonly rentLamports288: bigint;
  readonly rentLamports443: bigint;
  /**
   * Optional exact 82B mint rent. When omitted, derived from `rentLamports165`
   * using the exact SIMD-0437 Step 2 slope `(1,488,440 / 293 = 5,080)`:
   * `rentLamports165 * 210 / 293`.
   */
  readonly rentLamports82?: bigint;
  /**
   * Optional exact 607B Metaplex metadata rent. When omitted, derived from
   * `rentLamports165`: `rentLamports165 * 735 / 293`.
   */
  readonly rentLamports607?: bigint;
}

export interface CanaryFundingBalance {
  readonly minSolLamports: bigint;
  readonly recommendedSolLamports: bigint;
  readonly minUsdcE6: bigint;
  readonly recommendedUsdcE6: bigint;
}

export interface CanaryFundingRequirements {
  /** W1 — Relayer (pays tx fees, seed, LP, user funding, ATA rents). */
  readonly relayer: CanaryFundingBalance;
  /** W2 — Fee-Router (authority: vault rent + resolve tx fee only). */
  readonly feeRouter: CanaryFundingBalance;
  readonly breakdown: {
    readonly relayerUsdcAtaRentsLamports: bigint;
    readonly relayerOutcomeAtaRentsLamports: bigint;
    readonly relayerMarketVaultAtaRentLamports: bigint;
    readonly relayerCommitPositionRentLamports: bigint;
    readonly relayerLpPositionRentLamports: bigint;
    readonly relayerMarketRentLamports: bigint;
    readonly relayerMintRentLamports: bigint;
    readonly relayerMetadataRentLamports: bigint;
    readonly relayerMetadataCreationFeeLamports: bigint;
    readonly relayerUserBFundingLamports: bigint;
    readonly relayerTxFeeBufferLamports: bigint;
    readonly feeRouterVaultRentLamports: bigint;
    readonly feeRouterVaultCollateralRentLamports: bigint;
    readonly feeRouterRentExemptReserveLamports: bigint;
    readonly feeRouterTxFeeBufferLamports: bigint;
    readonly userARentReimbursementUsdcE6: bigint;
    readonly seedUsdcE6: bigint;
    readonly lpDepositUsdcE6: bigint;
    readonly userAFundingUsdcE6: bigint;
  };
}

/**
 * Mainnet Metaplex Token Metadata creation fee charged per metadata account
 * (2 outcome mints ⇒ 2 × 10,000,000 = 20,000,000 lamports).
 */
export const METAPLEX_METADATA_CREATION_FEE_LAMPORTS = 10_000_000n;
/**
 * Rent-exempt reserve a fee payer must retain after `initializeVault`
 * (`getMinimumBalanceForRentExemption(0)`).
 */
export const FEE_PAYER_RENT_EXEMPT_RESERVE_LAMPORTS = 650_240n;

/** $5.00 seed committed $3 YES + $2 NO. */
const CANARY_SEED_USDC_E6 = 5_000_000n;
/** Co-host depositLiquidity from W1. */
const CANARY_LP_DEPOSIT_USDC_E6 = 1_000_000n;
/** User B gets 0.025 SOL (0.02 swap + wSOL rent buffer). */
const CANARY_USER_B_SOL_FUNDING_LAMPORTS = 25_000_000n;
/** ~60 base-fee transactions paid by W1. */
const CANARY_W1_MIN_TX_FEES_LAMPORTS = 300_000n;
/**
 * Priority-fee / slippage headroom. The 2×82B mint and 2×607B Metaplex
 * metadata rents are now modeled explicitly in the minimum (F4).
 */
const CANARY_W1_RECOMMENDED_EXTRA_LAMPORTS = 10_000_000n;
const CANARY_W1_RECOMMENDED_USDC_BUFFER_E6 = 1_500_000n;
/** initializeVault + resolveMarket base fees paid by W2. */
const CANARY_W2_MIN_TX_FEES_LAMPORTS = 20_000n;
/** Priority-fee headroom for W2's two authority transactions. */
const CANARY_W2_RECOMMENDED_EXTRA_LAMPORTS = 2_000_000n;

/**
 * Exact minimum & recommended balances for the two human-funded wallets.
 *
 * Assumptions (all modeled explicitly):
 *   - W1 pays ALL ATA rents (USDC ATAs for W1/W2/UserA/UserB, UserA/UserB
 *     outcome ATAs, and W1's LP outcome ATAs) + the $5 seed + $1 LP deposit +
 *     User A's $1.50 USDC funding + User B's 0.025 SOL funding.
 *   - W1 owns the commit position (106B) and LP position (145B).
 *   - W2 (authority) pays only the vault (288B) + vault-collateral (165B) rent
 *     from `initializeVault`, plus the resolve-market tx fee.
 *   - W2's total SOL spend stays well below `DEV_SAFETY_CAPS` 0.03 SOL.
 */
export function computeCanaryFundingRequirements(
  inputs: CanaryFundingRentInputs,
): CanaryFundingRequirements {
  const {
    solUsdE6,
    rentLamports165: r165,
    rentLamports106: r106,
    rentLamports145: r145,
    rentLamports288: r288,
    rentLamports443: r443,
    rentLamports82,
    rentLamports607,
  } = inputs;

  for (const value of [r165, r106, r145, r288, r443]) {
    if (value < 0n) throw new Error("Rent lamports cannot be negative");
  }
  if (rentLamports82 != null && rentLamports82 < 0n) {
    throw new Error("82B mint rent cannot be negative");
  }
  if (rentLamports607 != null && rentLamports607 < 0n) {
    throw new Error("607B metadata rent cannot be negative");
  }
  if (solUsdE6 <= 0n) {
    throw new Error("A live positive solUsdE6 quote is required");
  }

  // Exact SIMD-0437 Step 2 slope `(size + 128) * 5,080`. At today's rent,
  // 1,488,440 / 293 = 5,080 exactly, so these fallbacks are byte-exact.
  const r82 = rentLamports82 ?? (r165 * 210n) / 293n; // 82 + 128 = 210
  const r607 = rentLamports607 ?? (r165 * 735n) / 293n; // 607 + 128 = 735

  const relayerUsdcAtaRents = r165 * 4n; // W1, W2, UserA, UserB USDC ATAs
  const relayerOutcomeAtaRents = r165 * 6n; // UserA 2 + UserB 2 + W1 LP 2
  const relayerMarketVaultAtaRent = r165; // launch_vault_market market vault ATA
  const relayerCommitPositionRent = r106;
  const relayerLpPositionRent = r145;
  const relayerMarketRent = r443;
  const relayerMintRent = r82 * 2n; // 2 outcome mints at launch
  const relayerMetadataRent = r607 * 2n; // 2 Metaplex metadata accounts
  // F14: mainnet Metaplex creation fee (2 accounts × 0.01 SOL).
  const relayerMetadataCreationFee =
    METAPLEX_METADATA_CREATION_FEE_LAMPORTS * 2n;
  const relayerUserBFunding = CANARY_USER_B_SOL_FUNDING_LAMPORTS;
  const relayerTxFeeBuffer = CANARY_W1_MIN_TX_FEES_LAMPORTS;

  const userARentReimbursementUsdcE6 = calculateRentReimbursementUsdcE6({
    missing: { ataCount: 2 },
    rentLamportsBySize: { s165: r165 },
    solUsdE6,
  });
  // F5: dynamically cover $1 wager + live 2-ATA rent reimbursement + buffer.
  const userAFundingUsdcE6 =
    1_000_000n + userARentReimbursementUsdcE6 + 200_000n;

  const relayerMinSol =
    relayerUsdcAtaRents +
    relayerOutcomeAtaRents +
    relayerMarketVaultAtaRent +
    relayerCommitPositionRent +
    relayerLpPositionRent +
    relayerMarketRent +
    relayerMintRent +
    relayerMetadataRent +
    relayerMetadataCreationFee +
    relayerUserBFunding +
    relayerTxFeeBuffer;
  const relayerRecommendedSol =
    relayerMinSol + CANARY_W1_RECOMMENDED_EXTRA_LAMPORTS;

  const relayerMinUsdc =
    CANARY_SEED_USDC_E6 +
    CANARY_LP_DEPOSIT_USDC_E6 +
    userAFundingUsdcE6;
  const relayerRecommendedUsdc =
    relayerMinUsdc + CANARY_W1_RECOMMENDED_USDC_BUFFER_E6;

  const feeRouterVaultRent = r288;
  const feeRouterVaultCollateralRent = r165;
  // F14: W2 must retain the rent-exempt reserve after paying vault rent.
  const feeRouterRentExemptReserve = FEE_PAYER_RENT_EXEMPT_RESERVE_LAMPORTS;
  const feeRouterTxFeeBuffer = CANARY_W2_MIN_TX_FEES_LAMPORTS;
  const feeRouterMinSol =
    feeRouterVaultRent +
    feeRouterVaultCollateralRent +
    feeRouterRentExemptReserve +
    feeRouterTxFeeBuffer;
  const feeRouterRecommendedSol =
    feeRouterMinSol + CANARY_W2_RECOMMENDED_EXTRA_LAMPORTS;

  return {
    relayer: {
      minSolLamports: relayerMinSol,
      recommendedSolLamports: relayerRecommendedSol,
      minUsdcE6: relayerMinUsdc,
      recommendedUsdcE6: relayerRecommendedUsdc,
    },
    feeRouter: {
      minSolLamports: feeRouterMinSol,
      recommendedSolLamports: feeRouterRecommendedSol,
      minUsdcE6: 0n,
      recommendedUsdcE6: 0n,
    },
    breakdown: {
      relayerUsdcAtaRentsLamports: relayerUsdcAtaRents,
      relayerOutcomeAtaRentsLamports: relayerOutcomeAtaRents,
      relayerMarketVaultAtaRentLamports: relayerMarketVaultAtaRent,
      relayerCommitPositionRentLamports: relayerCommitPositionRent,
      relayerLpPositionRentLamports: relayerLpPositionRent,
      relayerMarketRentLamports: relayerMarketRent,
      relayerMintRentLamports: relayerMintRent,
      relayerMetadataRentLamports: relayerMetadataRent,
      relayerMetadataCreationFeeLamports: relayerMetadataCreationFee,
      relayerUserBFundingLamports: relayerUserBFunding,
      relayerTxFeeBufferLamports: relayerTxFeeBuffer,
      feeRouterVaultRentLamports: feeRouterVaultRent,
      feeRouterVaultCollateralRentLamports: feeRouterVaultCollateralRent,
      feeRouterRentExemptReserveLamports: feeRouterRentExemptReserve,
      feeRouterTxFeeBufferLamports: feeRouterTxFeeBuffer,
      userARentReimbursementUsdcE6,
      seedUsdcE6: CANARY_SEED_USDC_E6,
      lpDepositUsdcE6: CANARY_LP_DEPOSIT_USDC_E6,
      userAFundingUsdcE6,
    },
  };
}

// ---------------------------------------------------------------------------
// Spend caps
// ---------------------------------------------------------------------------

export interface WagerSpendCapsParams {
  readonly config: AppConfig;
  readonly userMaxTxUsdcE6: bigint;
  readonly inputAsset: "USDC" | "SOL";
  readonly amountRaw: bigint;
  readonly usdcEquivalentE6: bigint;
}

/** Enforce floor, per-user cap, and DEV_SAFETY_CAPS before signing. */
export function assertWagerSpendCaps(params: WagerSpendCapsParams): void {
  const { config, userMaxTxUsdcE6, inputAsset, amountRaw, usdcEquivalentE6 } =
    params;

  if (amountRaw <= 0n) {
    throw new Error("Wager amount must be positive");
  }
  if (inputAsset === "USDC") {
    if (amountRaw < SAFETY_LIMITS.MIN_WAGER_USDC_E6) {
      throw new Error(
        `USDC wager below the $1.00 floor (${SAFETY_LIMITS.MIN_WAGER_USDC_E6}n)`,
      );
    }
  } else if (amountRaw < SAFETY_LIMITS.MIN_WAGER_LAMPORTS) {
    throw new Error(
      `SOL wager below the 0.01 SOL floor (${SAFETY_LIMITS.MIN_WAGER_LAMPORTS}n lamports)`,
    );
  }

  if (usdcEquivalentE6 <= 0n) {
    throw new Error("USDC-equivalent wager value must be positive");
  }
  if (usdcEquivalentE6 > userMaxTxUsdcE6) {
    throw new Error(
      `Wager exceeds the user's per-transaction cap (${userMaxTxUsdcE6}n micro-USDC)`,
    );
  }

  if (config.devSafetyCaps) {
    // The $2.00 USDC and 0.03 SOL caps are parallel per-asset caps.
    if (inputAsset === "USDC") {
      if (usdcEquivalentE6 > DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6) {
        throw new Error(
          `DEV_SAFETY_CAPS: wager exceeds $2.00 USDC (${DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6}n)`,
        );
      }
    } else if (amountRaw > DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9) {
      throw new Error(
        `DEV_SAFETY_CAPS: wager exceeds 0.03 SOL (${DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9}n lamports)`,
      );
    }
  }
}

export interface SeedSpendCapParams {
  readonly config: AppConfig;
  readonly seedUsdcE6: bigint;
}

/** Enforce the $10.00 max vault/seed under DEV_SAFETY_CAPS. */
export function assertSeedSpendCap(params: SeedSpendCapParams): void {
  if (params.seedUsdcE6 <= 0n) {
    throw new Error("Seed amount must be positive");
  }
  if (
    params.config.devSafetyCaps &&
    params.seedUsdcE6 > DEV_SAFETY_CAPS.MAX_SEED_USDC_E6
  ) {
    throw new Error(
      `DEV_SAFETY_CAPS: seed exceeds $10.00 USDC (${DEV_SAFETY_CAPS.MAX_SEED_USDC_E6}n)`,
    );
  }
}

// ---------------------------------------------------------------------------
// Priority fees & ComputeBudget
// ---------------------------------------------------------------------------

interface HeliusPriorityFeeResult {
  priorityFeeEstimate?: number;
  priorityFeeLevels?: Record<string, number>;
}

/**
 * Query Helius `getPriorityFeeEstimate` and clamp it. The provider may return
 * `result.priorityFeeEstimate` or only `result.priorityFeeLevels.medium`
 * (observed live when `includeAllPriorityFeeLevels` is set).
 */
export async function getPriorityFeeMicroLamports(
  rpcUrl: string,
  accountKeys: Array<string | PublicKey>,
  config: AppConfig,
): Promise<number> {
  const keys = accountKeys.map((key) =>
    typeof key === "string" ? key : key.toBase58(),
  );
  const body = {
    jsonrpc: "2.0",
    id: 1,
    method: "getPriorityFeeEstimate",
    params: [
      {
        accountKeys: keys,
        options: {
          priorityLevel: "Medium",
          includeAllPriorityFeeLevels: true,
        },
      },
    ],
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`getPriorityFeeEstimate failed: HTTP ${response.status}`);
    }
    const json = (await response.json()) as {
      result?: HeliusPriorityFeeResult;
      error?: { message?: string };
    };
    if (json.error) {
      throw new Error(
        `getPriorityFeeEstimate error: ${json.error.message ?? "unknown"}`,
      );
    }

    const result = json.result;
    let estimate: number | undefined;
    if (typeof result?.priorityFeeEstimate === "number") {
      estimate = result.priorityFeeEstimate;
    } else if (typeof result?.priorityFeeLevels?.medium === "number") {
      estimate = result.priorityFeeLevels.medium;
    }
    if (estimate === undefined || !Number.isFinite(estimate)) {
      throw new Error("getPriorityFeeEstimate returned no usable estimate");
    }

    const cap = config.devSafetyCaps
      ? MAX_PRIORITY_FEE_MICRO_LAMPORTS_DEV
      : MAX_PRIORITY_FEE_MICRO_LAMPORTS_CEILING;
    // Sane mainnet landing floor: Helius `medium` often returns ~1.6k
    // µLamports/CU, which can expire before landing. 25k µLamports/CU is
    // ~5,000 lamports at 200k CU (~$0.0003) yet lands reliably, and the hard
    // dev cap still applies.
    const MIN_PRIORITY_FEE_MICRO_LAMPORTS = 25_000;
    return Math.max(
      MIN_PRIORITY_FEE_MICRO_LAMPORTS,
      Math.min(Math.floor(estimate), cap),
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Build ComputeBudget limit + price instructions (limit capped at 1.4MCU). */
export function buildComputeBudgetInstructions(
  units: number,
  microLamports: number,
): TransactionInstruction[] {
  const safeUnits = Math.max(1, Math.min(Math.floor(units), 1_400_000));
  const safePrice = Math.max(0, Math.floor(microLamports));
  const instructions: TransactionInstruction[] = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: safeUnits }),
  ];
  if (safePrice > 0) {
    instructions.push(
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: safePrice }),
    );
  }
  return instructions;
}

// ---------------------------------------------------------------------------
// Program whitelist (top-level only)
// ---------------------------------------------------------------------------

interface TopLevelInstruction {
  readonly programId: PublicKey;
  readonly data: Uint8Array;
}

function toTopLevelInstructions(
  input:
    | TransactionInstruction[]
    | VersionedTransaction
    | { instructions: TransactionInstruction[] },
): TopLevelInstruction[] {
  if (Array.isArray(input)) {
    return input.map((ix) => ({ programId: ix.programId, data: ix.data }));
  }
  if (input instanceof VersionedTransaction) {
    const message = input.message;
    const keys = message.staticAccountKeys;
    return message.compiledInstructions.map((compiled) => {
      const programId = keys[compiled.programIdIndex];
      if (!programId) {
        throw new Error("Compiled instruction references an unknown program");
      }
      return { programId, data: compiled.data };
    });
  }
  if (Array.isArray(input.instructions)) {
    return input.instructions.map((ix) => ({
      programId: ix.programId,
      data: ix.data,
    }));
  }
  throw new Error("assertProgramWhitelist: unsupported instruction container");
}

function assertSafeSystemInstruction(data: Uint8Array): void {
  if (data.length < 4) {
    throw new Error("Malformed SystemProgram instruction");
  }
  const index =
    (data[0] as number) |
    ((data[1] as number) << 8) |
    ((data[2] as number) << 16) |
    ((data[3] as number) << 24);
  // Only CreateAccount (0) and Transfer (2) are safe for a sponsored tx.
  if (index !== 0 && index !== 2) {
    throw new Error(
      `Unsafe SystemProgram instruction index ${index} is not allowed`,
    );
  }
}

function assertSafeComputeBudgetInstruction(data: Uint8Array): void {
  if (data.length < 1) {
    throw new Error("Malformed ComputeBudget instruction");
  }
  const tag = data[0] as number;
  // Only SetComputeUnitLimit (2) and SetComputeUnitPrice (3) are allowed.
  if (tag !== 2 && tag !== 3) {
    throw new Error(`Unsafe ComputeBudget instruction tag ${tag} is not allowed`);
  }
}

/**
 * Enforce the relayer program whitelist on TOP-LEVEL instructions only.
 *
 * Inspecting only top-level `instructions[].programId` is deliberate: Jupiter's
 * JUP6 swap instruction CPIs into route-dependent DEX programs itself, and
 * those CPI targets appear only as accounts — they must not false-positive.
 */
export function assertProgramWhitelist(
  instructionsOrTx:
    | TransactionInstruction[]
    | VersionedTransaction
    | { instructions: TransactionInstruction[] },
): void {
  for (const ix of toTopLevelInstructions(instructionsOrTx)) {
    const programId = ix.programId.toBase58();
    if (!RELAYER_PROGRAM_WHITELIST.has(programId)) {
      throw new Error(`Program ${programId} is not in the relayer whitelist`);
    }
    if (programId === SystemProgram.programId.toBase58()) {
      assertSafeSystemInstruction(ix.data);
    }
    if (programId === ComputeBudgetProgram.programId.toBase58()) {
      assertSafeComputeBudgetInstruction(ix.data);
    }
  }
}

/** Never sponsor 0%-fee YES↔NO swaps. */
export function assertSponsoredDirectionAllowed(direction: string): void {
  if (ZERO_FEE_DIRECTIONS.has(direction)) {
    throw new Error(
      `Refusing to sponsor 0%-fee direction "${direction}" (YES↔NO swaps are self-funded)`,
    );
  }
}

// ---------------------------------------------------------------------------
// Velocity limits + relayer balance alert
// ---------------------------------------------------------------------------

export class VelocityLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxPerMinute: number = SAFETY_LIMITS.VELOCITY_MAX_TX_PER_MIN,
    private readonly maxPerDay: number = SAFETY_LIMITS.VELOCITY_MAX_TX_PER_DAY,
  ) {}

  /** Throw if the actor would exceed either limit; otherwise record the hit. */
  consume(actorKey: string, nowMs = Date.now()): void {
    const dayAgo = nowMs - 86_400_000;
    const minuteAgo = nowMs - 60_000;
    const recent = (this.hits.get(actorKey) ?? []).filter((t) => t > dayAgo);
    const inMinute = recent.filter((t) => t > minuteAgo).length;

    if (inMinute >= this.maxPerMinute) {
      throw new Error(
        `Velocity limit exceeded: max ${this.maxPerMinute} transactions/minute`,
      );
    }
    if (recent.length >= this.maxPerDay) {
      throw new Error(
        `Velocity limit exceeded: max ${this.maxPerDay} transactions/day`,
      );
    }
    recent.push(nowMs);
    this.hits.set(actorKey, recent);
  }

  remaining(actorKey: string, nowMs = Date.now()): {
    perMinute: number;
    perDay: number;
  } {
    const dayAgo = nowMs - 86_400_000;
    const minuteAgo = nowMs - 60_000;
    const recent = (this.hits.get(actorKey) ?? []).filter((t) => t > dayAgo);
    return {
      perMinute: Math.max(
        0,
        this.maxPerMinute - recent.filter((t) => t > minuteAgo).length,
      ),
      perDay: Math.max(0, this.maxPerDay - recent.length),
    };
  }

  reset(): void {
    this.hits.clear();
  }
}

export type RelayerAlertHandler = (info: {
  lamports: bigint;
  pubkey: string;
}) => void | Promise<void>;

export interface RelayerBalanceInfo {
  readonly lamports: bigint;
  readonly isLow: boolean;
}

/** Read the relayer balance and fire the low-balance alert below 0.25 SOL. */
export async function checkRelayerBalance(
  connection: Connection,
  relayerPubkey: PublicKey,
  onAlert?: RelayerAlertHandler,
): Promise<RelayerBalanceInfo> {
  const lamports = BigInt(await connection.getBalance(relayerPubkey, "confirmed"));
  const isLow = lamports < SAFETY_LIMITS.RELAYER_LOW_BALANCE_LAMPORTS;
  if (isLow && onAlert) {
    await onAlert({ lamports, pubkey: relayerPubkey.toBase58() });
  }
  return { lamports, isLow };
}

// ---------------------------------------------------------------------------
// Idempotency + guarded send (zero blind retries)
// ---------------------------------------------------------------------------

export interface IdempotencyRecord {
  readonly signature: string;
  readonly recordedAt: number;
}

export class IdempotencyGuard {
  private readonly records = new Map<string, IdempotencyRecord>();

  get(key: string): IdempotencyRecord | undefined {
    return this.records.get(key);
  }

  has(key: string): boolean {
    return this.records.has(key);
  }

  record(key: string, signature: string): void {
    this.records.set(key, { signature, recordedAt: Date.now() });
  }

  forget(key: string): void {
    this.records.delete(key);
  }

  reset(): void {
    this.records.clear();
  }
}

export interface GuardedTransactionParams {
  readonly connection: Connection;
  readonly feePayer: PublicKey;
  readonly signers: Keypair[];
  readonly instructions: TransactionInstruction[];
  readonly alts?: AddressLookupTableAccount[];
  readonly config: AppConfig;
  readonly idempotencyKey: string;
  readonly expectedMaxBytes?: number;
  readonly dryRunOnly?: boolean;
  readonly guard?: IdempotencyGuard;
  readonly commitment?: Commitment;
}

export interface GuardedTransactionResult {
  readonly simulated: boolean;
  readonly sent: boolean;
  readonly unitsConsumed: number | null;
  readonly serializedBytes: number;
  readonly signature: string | null;
  readonly blockhash: string;
  readonly lastValidBlockHeight: number;
}

const defaultGuard = new IdempotencyGuard();

// ---------------------------------------------------------------------------
// Idempotent broadcast (same signed bytes, no re-signing) + dual-path RPC
// ---------------------------------------------------------------------------

let secondaryConnectionCache:
  | { url: string; connection: Connection }
  | undefined;

/**
 * Build (and cache) the OrbitFlare secondary mainnet connection when
 * `ORBITFLARE_RPC_URL` is configured. Used only to rebroadcast the exact same
 * signed bytes; polling stays on the primary connection.
 */
export function resolveSecondaryConnection(
  config: AppConfig,
): Connection | undefined {
  const baseUrl = config.orbitflareRpcUrl;
  if (!baseUrl) return undefined;
  const url = applyApiKeyQuery(baseUrl, config.ORBITFLARE_API_KEY);
  if (secondaryConnectionCache?.url === url) {
    return secondaryConnectionCache.connection;
  }
  const connection = new Connection(url, { commitment: "confirmed" });
  secondaryConnectionCache = { url, connection };
  return connection;
}

export interface BroadcastAndConfirmParams {
  readonly connection: Connection;
  /** Optional OrbitFlare path; rebroadcast only. */
  readonly secondaryConnection?: Connection;
  /** The exact signed bytes. Never mutated or re-signed by this helper. */
  readonly rawTx: Uint8Array;
  readonly signature: string;
  readonly lastValidBlockHeight: number;
  readonly rebroadcastIntervalMs?: number;
  readonly pollIntervalMs?: number;
  readonly maxWaitMs?: number;
  readonly commitment?: Commitment;
}

export interface BroadcastAndConfirmResult {
  readonly signature: string;
  readonly confirmationStatus: "confirmed" | "finalized" | null;
  readonly slot: number | null;
  readonly err: unknown;
  readonly rebroadcastCount: number;
}

/**
 * Broadcast the EXACT same signed transaction bytes and rebroadcast them
 * periodically while polling for confirmation.
 *
 * Solana deduplicates identical signatures at the runtime level, so repeated
 * sends of the same bytes can never double-execute. This helper NEVER re-signs
 * and NEVER builds a new transaction. On blockhash expiry it performs one final
 * history lookup and then throws `BlockhashExpired` for the caller to decide.
 */
export async function broadcastAndConfirmIdempotent(
  params: BroadcastAndConfirmParams,
): Promise<BroadcastAndConfirmResult> {
  const commitment = params.commitment ?? "confirmed";
  const rebroadcastIntervalMs = params.rebroadcastIntervalMs ?? 2_000;
  const pollIntervalMs = params.pollIntervalMs ?? 1_500;
  const maxWaitMs = params.maxWaitMs ?? 120_000;
  const startedAt = Date.now();

  const sendOnce = async (connection: Connection): Promise<void> => {
    await connection.sendRawTransaction(params.rawTx, {
      skipPreflight: true,
      maxRetries: 0,
      preflightCommitment: commitment,
    });
  };

  // Initial broadcast: primary (must succeed) + secondary (best-effort).
  await sendOnce(params.connection);
  if (params.secondaryConnection) {
    try {
      await sendOnce(params.secondaryConnection);
    } catch {
      // Secondary is an optional landing path; primary broadcast succeeded.
    }
  }
  let lastBroadcastAt = Date.now();
  let rebroadcastCount = 0;

  for (;;) {
    const statuses = await params.connection.getSignatureStatuses(
      [params.signature],
      { searchTransactionHistory: true },
    );
    const status = statuses.value[0];

    if (status?.err) {
      throw new Error(
        `Transaction ${params.signature} failed on-chain: ${JSON.stringify(status.err)}`,
      );
    }
    if (
      status?.confirmationStatus === "confirmed" ||
      status?.confirmationStatus === "finalized"
    ) {
      return {
        signature: params.signature,
        confirmationStatus: status.confirmationStatus,
        slot: status.slot ?? null,
        err: null,
        rebroadcastCount,
      };
    }

    const blockHeight = await params.connection.getBlockHeight(commitment);
    if (blockHeight > params.lastValidBlockHeight) {
      // One final history lookup before declaring expiry.
      const finalCheck = await params.connection.getSignatureStatuses(
        [params.signature],
        { searchTransactionHistory: true },
      );
      const finalStatus = finalCheck.value[0];
      if (finalStatus?.err) {
        throw new Error(
          `Transaction ${params.signature} failed on-chain: ${JSON.stringify(finalStatus.err)}`,
        );
      }
      if (
        finalStatus?.confirmationStatus === "confirmed" ||
        finalStatus?.confirmationStatus === "finalized"
      ) {
        return {
          signature: params.signature,
          confirmationStatus: finalStatus.confirmationStatus,
          slot: finalStatus.slot ?? null,
          err: null,
          rebroadcastCount,
        };
      }
      throw new Error(
        `BlockhashExpired: transaction ${params.signature} not found after block height ${blockHeight} > lastValidBlockHeight ${params.lastValidBlockHeight}. Refusing to re-sign; check the idempotency journal.`,
      );
    }

    if (Date.now() - startedAt > maxWaitMs) {
      throw new Error(
        `Transaction ${params.signature} confirmation timed out after ${maxWaitMs}ms; refusing to re-sign.`,
      );
    }

    // Rebroadcast the identical bytes every ~2s while polling.
    if (Date.now() - lastBroadcastAt >= rebroadcastIntervalMs) {
      try {
        await sendOnce(params.connection);
        rebroadcastCount += 1;
      } catch {
        // Transient send error; keep polling until blockhash expiry.
      }
      if (params.secondaryConnection) {
        try {
          await sendOnce(params.secondaryConnection);
        } catch {
          // Best-effort secondary path.
        }
      }
      lastBroadcastAt = Date.now();
    }

    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
}

// ---------------------------------------------------------------------------
// Fail-fast local Ed25519 signature verification (zero network)
// ---------------------------------------------------------------------------

/** DER SPKI prefix for a raw 32-byte Ed25519 public key. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * Verify every required signer on a signed `VersionedTransaction` locally
 * BEFORE any broadcast. This makes it mathematically impossible to send a tx
 * signed with a zeroed/invalid secret key.
 *
 * Uses Bun-native `node:crypto` (`createPublicKey` + `verify`) — zero network.
 */
export function assertValidTransactionSignatures(
  tx: VersionedTransaction,
): void {
  const required = tx.message.header.numRequiredSignatures;
  if (tx.signatures.length !== required) {
    throw new Error(
      `FATAL: transaction has ${tx.signatures.length} signatures but requires ${required}`,
    );
  }

  const messageBytes = tx.message.serialize();

  for (let i = 0; i < required; i += 1) {
    const signature = tx.signatures[i];
    const signerKey = tx.message.staticAccountKeys[i];
    const signerLabel = signerKey?.toBase58() ?? "unknown";

    if (!signerKey) {
      throw new Error(
        `FATAL: Missing static account key for required signer index ${i}`,
      );
    }
    if (
      !signature ||
      signature.length !== 64 ||
      signature.every((byte) => byte === 0)
    ) {
      throw new Error(
        `FATAL: Invalid Ed25519 signature for required signer index ${i} (${signerLabel})`,
      );
    }

    const spki = Buffer.concat([
      ED25519_SPKI_PREFIX,
      Buffer.from(signerKey.toBytes()),
    ]);
    let publicKeyObj;
    try {
      publicKeyObj = createPublicKey({
        key: spki,
        format: "der",
        type: "spki",
      });
    } catch {
      throw new Error(
        `FATAL: Invalid Ed25519 signature for required signer index ${i} (${signerLabel})`,
      );
    }

    const valid = verify(null, messageBytes, publicKeyObj, signature);
    if (!valid) {
      throw new Error(
        `FATAL: Invalid Ed25519 signature for required signer index ${i} (${signerLabel})`,
      );
    }
  }
}

/**
 * Compile → size-check → ALWAYS simulate → (optionally) send exactly once.
 *
 * `dryRunOnly || !config.liveTradingEnabled` returns after simulation with
 * `signature: null` and performs zero on-chain writes ($0 spend).
 */
export async function sendGuardedTransaction(
  params: GuardedTransactionParams,
): Promise<GuardedTransactionResult> {
  assertProgramWhitelist(params.instructions);

  const guard = params.guard ?? defaultGuard;
  const existing = guard.get(params.idempotencyKey);
  if (existing) {
    // A signature was already produced for this key. Never blindly re-sign.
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
      `Idempotency guard: ${existing.signature} is already recorded with unknown status; refusing to retry blindly`,
    );
  }

  const commitment = params.commitment ?? "confirmed";
  const maxBytes = params.expectedMaxBytes ?? MAX_TX_BYTES;

  // 1) Simulation-only build. The blockhash is irrelevant because simulation
  //    uses `replaceRecentBlockhash: true`.
  const simLatest = await params.connection.getLatestBlockhash(commitment);
  const simMessage = new TransactionMessage({
    payerKey: params.feePayer,
    recentBlockhash: simLatest.blockhash,
    instructions: params.instructions,
  }).compileToV0Message(params.alts ?? []);
  const simTransaction = new VersionedTransaction(simMessage);
  const simulationBytes = simTransaction.serialize().length;
  if (simulationBytes > maxBytes) {
    throw new Error(
      `Serialized transaction is ${simulationBytes} bytes; exceeds the ${maxBytes}-byte limit`,
    );
  }

  // Mandatory dry-run gate — always simulate before any broadcast.
  const simulation = await params.connection.simulateTransaction(simTransaction, {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment,
  });
  if (simulation.value.err) {
    const logs = (simulation.value.logs ?? []).slice(-4).join(" | ");
    throw new Error(
      `simulateTransaction failed: ${JSON.stringify(simulation.value.err)}${
        logs ? ` (${logs})` : ""
      }`,
    );
  }
  const unitsConsumed =
    typeof simulation.value.unitsConsumed === "number"
      ? simulation.value.unitsConsumed
      : null;

  if (params.dryRunOnly || !params.config.liveTradingEnabled) {
    return {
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
    throw new Error("Live send requires at least one signer");
  }

  // 2) Fresh blockhash AFTER simulation, immediately before compile/sign/send.
  const latest = await params.connection.getLatestBlockhash(commitment);
  const finalMessage = new TransactionMessage({
    payerKey: params.feePayer,
    recentBlockhash: latest.blockhash,
    instructions: params.instructions,
  }).compileToV0Message(params.alts ?? []);
  const transaction = new VersionedTransaction(finalMessage);
  const unsignedBytes = transaction.serialize().length;
  if (unsignedBytes > maxBytes) {
    throw new Error(
      `Serialized transaction is ${unsignedBytes} bytes; exceeds the ${maxBytes}-byte limit`,
    );
  }

  transaction.sign(params.signers);
  // Fail fast locally before recording/broadcasting: never send a tx signed
  // with a zeroed or otherwise invalid secret key.
  assertValidTransactionSignatures(transaction);
  const rawTx = transaction.serialize();
  if (rawTx.length > MAX_TX_BYTES) {
    throw new Error(
      `Signed transaction is ${rawTx.length} bytes; exceeds ${MAX_TX_BYTES}`,
    );
  }
  const signatureBytes = transaction.signatures[0];
  if (!signatureBytes) {
    throw new Error("Signed transaction is missing its primary signature");
  }
  const signature = bs58.encode(signatureBytes);
  // Record immediately so a crash can never cause a blind re-send.
  guard.record(params.idempotencyKey, signature);

  // 3) Broadcast the exact same signed bytes (primary + optional OrbitFlare)
  //    and rebroadcast until confirmed or the blockhash expires.
  const confirmation = await broadcastAndConfirmIdempotent({
    connection: params.connection,
    secondaryConnection: resolveSecondaryConnection(params.config),
    rawTx,
    signature,
    lastValidBlockHeight: latest.lastValidBlockHeight,
    commitment,
  });

  return {
    simulated: true,
    sent: true,
    unitsConsumed,
    serializedBytes: rawTx.length,
    signature: confirmation.signature,
    blockhash: latest.blockhash,
    lastValidBlockHeight: latest.lastValidBlockHeight,
  };
}
