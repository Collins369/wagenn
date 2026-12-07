/**
 * Wagenn pm-AMM execution engine (`@pm-amm/sdk@0.2.0`).
 *
 * Check #2 isolation: this module NEVER reads the authority private key and
 * NEVER imports the isolated authority-signer module. Hot instructions
 * reference the fee-router PUBLIC key only; authority-only builders accept an
 * injected `authority` public key and are signed by the caller.
 *
 * Check #3: USDC-only wagers are SINGLE_TX; SOL wagers are TWO_TX_IDEMPOTENT
 * (Jupiter Tx1 → pm-AMM Tx2) with a `pending:<uuid>` sentinel trade row.
 */
import {
  CU,
  PmAmmClient,
  deriveLpPosition,
  randomU48,
  type MarketAccount,
  type Side,
  type SwapDirection,
} from "@pm-amm/sdk";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createAssociatedTokenAccountInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import { and, eq, like, sql } from "drizzle-orm";

import {
  MAINNET_SOL_MINT,
  MAINNET_USDC_MINT,
  MARKET_ACCOUNT_DATA_SIZE,
  PREDICT_PROGRAM_ID,
  SAFETY_LIMITS,
  type AppConfig,
} from "../config";
import type { Database } from "../db";
import {
  feeLedger,
  groupSyndications,
  lpPositions,
  markets,
  trades,
  users,
  type NewFeeLedgerEntry,
} from "../db/schema";
import {
  ACCOUNT_SIZES,
  assertSeedSpendCap,
  assertSponsoredDirectionAllowed,
  assertWagerSpendCaps,
  buildComputeBudgetInstructions,
  calculateRentReimbursementUsdcE6,
  getDynamicRentLamports,
  getFeeRouterPubkey,
  getPriorityFeeMicroLamports,
  sendGuardedTransaction,
  type GuardedTransactionParams,
  type GuardedTransactionResult,
} from "../wallet/manager";
import { withDecryptedKeypair } from "../wallet/crypto";
import {
  calculateCreatorFeeUsdcE6,
  splitCreatorFee,
  type CreatorFeeSplitResult,
} from "./canonical";
import { fetchJupiterBuild, fetchSizedJupiterBuild } from "./jupiter";
import {
  ingestMarketAccount,
  quotePool,
  type PoolState,
  type QuoteResult,
} from "./poolCache";
import { logSafeError, logSafeWarn } from "./safeError";

/** 1.4M CU ceiling for the heavy pm-AMM mutative paths. */
const SWAP_COMPUTE_UNITS = CU.HEAVY;

// ---------------------------------------------------------------------------
// Client helpers
// ---------------------------------------------------------------------------

export function createPmammClient(connection: Connection): PmAmmClient {
  return PmAmmClient.readOnly(
    connection,
    new PublicKey(PREDICT_PROGRAM_ID),
    new PublicKey(MAINNET_USDC_MINT),
  );
}

/** Fetch every on-chain market using the measured 443-byte data size. */
export async function fetchAllMarkets(
  client: PmAmmClient,
): Promise<Array<{ publicKey: PublicKey; account: MarketAccount }>> {
  return client.fetchAllMarkets(MARKET_ACCOUNT_DATA_SIZE);
}

/** Map on-chain winningSide (0/1/2) to the DB enum. */
export function mapWinningSide(raw: number): "YES" | "NO" | null {
  if (raw === 1) return "YES";
  if (raw === 2) return "NO";
  return null;
}

/** Pre-generate a 48-bit market id (crash-safe idempotency, anti-front-run). */
export function generateMarketId(): number {
  return randomU48();
}

/** Pre-generate a 48-bit commitment-vault id. */
export function generateVaultId(): number {
  return randomU48();
}

/**
 * Convert an on-chain i80f48 `LpPosition.shares` value into exact integer
 * micro-USDC LP share units for Postgres `bigint` (`int8`) columns.
 *
 * On-chain shares are `5,000,000 × 2^48` for a $5 LP position, which overflows
 * int8. Shifting right by 48 preserves the exact integer micro-USDC amount
 * (e.g. `5_000_000n`) without a schema migration or float/numeric columns.
 *
 * NOTE: the RAW on-chain value must still be passed to `ix.withdrawLiquidity`
 * when burning shares on-chain.
 */
export function i80f48SharesToScaledBigInt(rawI80F48: bigint): bigint {
  if (rawI80F48 < 0n) {
    throw new Error("LP shares cannot be negative");
  }
  return rawI80F48 >> 48n;
}

// ---------------------------------------------------------------------------
// ATA helpers
// ---------------------------------------------------------------------------

export interface OutcomeAtaState {
  readonly yesAta: PublicKey;
  readonly noAta: PublicKey;
  readonly missingAtaCount: 0 | 1 | 2;
  readonly missingAtas: PublicKey[];
}

/** Detect which outcome ATAs the owner is missing (swap needs BOTH). */
export async function detectOutcomeAtas(
  connection: Connection,
  owner: PublicKey,
  market: MarketAccount,
): Promise<OutcomeAtaState> {
  const yesAta = getAssociatedTokenAddressSync(market.yesMint, owner);
  const noAta = getAssociatedTokenAddressSync(market.noMint, owner);
  const [yesInfo, noInfo] = await connection.getMultipleAccountsInfo([
    yesAta,
    noAta,
  ]);
  const missingAtas: PublicKey[] = [];
  if (!yesInfo) missingAtas.push(yesAta);
  if (!noInfo) missingAtas.push(noAta);
  return {
    yesAta,
    noAta,
    missingAtaCount: missingAtas.length as 0 | 1 | 2,
    missingAtas,
  };
}

/** Read the owner's mainnet USDC ATA balance, or 0n if it does not exist. */
async function getUsdcAtaBalanceOrZero(
  connection: Connection,
  owner: PublicKey,
): Promise<bigint> {
  const ata = getAssociatedTokenAddressSync(
    new PublicKey(MAINNET_USDC_MINT),
    owner,
  );
  const info = await connection.getAccountInfo(ata);
  if (!info) return 0n;
  const balance = await connection.getTokenAccountBalance(ata);
  return BigInt(balance.value.amount);
}

/** Build ATA-create instructions for missing outcome mints (payer = relayer). */
export function buildAtaCreateInstructions(params: {
  payer: PublicKey;
  owner: PublicKey;
  mints: PublicKey[];
}): TransactionInstruction[] {
  return params.mints.map((mint) =>
    createAssociatedTokenAccountInstruction(
      params.payer,
      getAssociatedTokenAddressSync(mint, params.owner),
      params.owner,
      mint,
    ),
  );
}

/**
 * USDC rent reimbursement transfer (user → relayer). Only added when the user
 * is missing at least one outcome ATA.
 */
export function buildRentReimbursementTransferInstruction(params: {
  fromOwner: PublicKey;
  toOwner: PublicKey;
  amountUsdcE6: bigint;
  mint?: PublicKey;
}): TransactionInstruction | null {
  if (params.amountUsdcE6 <= 0n) return null;
  const mint = params.mint ?? new PublicKey(MAINNET_USDC_MINT);
  return createTransferInstruction(
    getAssociatedTokenAddressSync(mint, params.fromOwner),
    getAssociatedTokenAddressSync(mint, params.toOwner),
    params.fromOwner,
    params.amountUsdcE6,
  );
}

// ---------------------------------------------------------------------------
// Swap planning (pure RPC reads + quote; no signing)
// ---------------------------------------------------------------------------

export interface PlanPmammSwapParams {
  readonly connection: Connection;
  readonly config: AppConfig;
  readonly client?: PmAmmClient;
  readonly marketPda: string;
  readonly market: MarketAccount;
  readonly wallet: PublicKey;
  readonly relayer: PublicKey;
  readonly direction: SwapDirection;
  readonly amountInRaw: bigint;
  readonly slippageBps: number;
  /** SOL price in micro-USD (used only for dynamic rent reimbursement). */
  readonly solUsdE6: bigint;
  readonly cardYesPriceBps?: number;
  readonly enforceWagerCaps?: boolean;
  readonly userMaxTxUsdcE6?: bigint;
  readonly usdcEquivalentE6?: bigint;
  /** Override the on-chain creator (defaults to the Wagenn fee-router pubkey). */
  readonly creatorAuthority?: PublicKey;
  readonly nowSecs?: number;
}

export interface PmammSwapPlan {
  readonly instructions: TransactionInstruction[];
  readonly quote: QuoteResult;
  readonly ataState: OutcomeAtaState;
  readonly rentReimbUsdcE6: bigint;
  readonly priorityFeeMicroLamports: number;
}

/** Refresh the in-memory cache then return the current pool state. */
export async function refreshPoolState(
  client: PmAmmClient,
  marketPda: string,
): Promise<PoolState> {
  const account = await client.fetchMarket(new PublicKey(marketPda));
  if (!account) {
    throw new Error(`Market ${marketPda} was not found on-chain`);
  }
  return ingestMarketAccount(marketPda, account);
}

/**
 * Build the full atomic pm-AMM swap leg: ComputeBudget + missing ATAs +
 * dynamic rent transfer + `ix.swap`. No signing and no broadcast.
 */
export async function planPmammSwap(
  params: PlanPmammSwapParams,
): Promise<PmammSwapPlan> {
  const client = params.client ?? createPmammClient(params.connection);

  const ataState = await detectOutcomeAtas(
    params.connection,
    params.wallet,
    params.market,
  );

  const s165 = await getDynamicRentLamports(
    params.connection,
    ACCOUNT_SIZES.ATA,
  );
  const rentReimbUsdcE6 = calculateRentReimbursementUsdcE6({
    missing: { ataCount: ataState.missingAtaCount },
    rentLamportsBySize: { s165 },
    solUsdE6: params.solUsdE6,
  });

  const pool = ingestMarketAccount(params.marketPda, params.market);

  const quote = quotePool(pool, {
    direction: params.direction,
    amountInRaw: params.amountInRaw,
    slippageBps: params.slippageBps,
    cardYesPriceBps: params.cardYesPriceBps,
    missingAtaCount: ataState.missingAtaCount,
    rentReimbUsdcE6,
    nowSecs: params.nowSecs,
  });

  if (
    params.enforceWagerCaps &&
    (params.direction === "usdcToYes" || params.direction === "usdcToNo")
  ) {
    assertWagerSpendCaps({
      config: params.config,
      userMaxTxUsdcE6:
        params.userMaxTxUsdcE6 ?? SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6,
      inputAsset: "USDC",
      amountRaw: params.amountInRaw,
      usdcEquivalentE6: params.usdcEquivalentE6 ?? params.amountInRaw,
    });
  }

  const priorityFeeMicroLamports = await getPriorityFeeMicroLamports(
    params.config.heliusRpcUrl,
    [params.marketPda, params.wallet.toBase58()],
    params.config,
  );
  const budget = buildComputeBudgetInstructions(
    SWAP_COMPUTE_UNITS,
    priorityFeeMicroLamports,
  );

  const missingMints: PublicKey[] = [];
  if (ataState.missingAtas.includes(ataState.yesAta)) {
    missingMints.push(params.market.yesMint);
  }
  if (ataState.missingAtas.includes(ataState.noAta)) {
    missingMints.push(params.market.noMint);
  }
  const ataInstructions = buildAtaCreateInstructions({
    payer: params.relayer,
    owner: params.wallet,
    mints: missingMints,
  });

  const rentIx = buildRentReimbursementTransferInstruction({
    fromOwner: params.wallet,
    toOwner: params.relayer,
    amountUsdcE6: rentReimbUsdcE6,
  });

  const creatorAuthority =
    params.creatorAuthority ?? getFeeRouterPubkey(params.config);
  const swapInstruction = await client.ix.swap({
    signer: params.wallet,
    market: new PublicKey(params.marketPda),
    direction: params.direction,
    amountIn: params.amountInRaw,
    minOutput: quote.minOutRaw,
    creatorAuthority,
  });

  return {
    instructions: [
      ...budget,
      ...ataInstructions,
      ...(rentIx ? [rentIx] : []),
      swapInstruction,
    ],
    quote,
    ataState,
    rentReimbUsdcE6,
    priorityFeeMicroLamports,
  };
}

// ---------------------------------------------------------------------------
// Pure instruction builders (authority ops are signed elsewhere)
// ---------------------------------------------------------------------------

export function buildInitializeMarketInstruction(
  client: PmAmmClient,
  params: {
    authority: PublicKey;
    marketId: number | bigint;
    endTs: number | bigint;
    name: string;
    initialPriceBps: number;
  },
): Promise<TransactionInstruction> {
  return client.ix.initializeMarket(params);
}

export function buildResolveMarketInstruction(
  client: PmAmmClient,
  params: { signer: PublicKey; market: PublicKey; side: Side },
): Promise<TransactionInstruction> {
  return client.ix.resolveMarket(params);
}

export function buildInitializeVaultInstruction(
  client: PmAmmClient,
  params: {
    authority: PublicKey;
    vaultId: number | bigint;
    name: string;
    commitDurationSecs: number | bigint;
    marketDurationSecs: number | bigint;
    minTotal: bigint;
  },
): Promise<TransactionInstruction> {
  return client.ix.initializeVault(params);
}

export function buildVaultCommitInstruction(
  client: PmAmmClient,
  params: {
    signer: PublicKey;
    vault: PublicKey;
    side: Side;
    amount: bigint;
  },
): Promise<TransactionInstruction> {
  return client.ix.vaultCommit(params);
}

export function buildLaunchVaultMarketInstruction(
  client: PmAmmClient,
  params: { payer: PublicKey; vault: PublicKey; marketId: number | bigint },
): Promise<TransactionInstruction> {
  return client.ix.launchVaultMarket(params);
}

export function buildClaimCommitterInstruction(
  client: PmAmmClient,
  params: { signer: PublicKey; vault: PublicKey; market: PublicKey },
): Promise<TransactionInstruction> {
  return client.ix.claimCommitter(params);
}

export function buildRefundCommitInstruction(
  client: PmAmmClient,
  params: { signer: PublicKey; vault: PublicKey },
): Promise<TransactionInstruction> {
  return client.ix.refundCommit(params);
}

export function buildDepositLiquidityInstruction(
  client: PmAmmClient,
  params: { signer: PublicKey; market: PublicKey; amount: bigint },
): Promise<TransactionInstruction> {
  return client.ix.depositLiquidity(params);
}

export function buildClaimLpResidualsInstruction(
  client: PmAmmClient,
  params: { signer: PublicKey; market: PublicKey },
): Promise<TransactionInstruction> {
  return client.ix.claimLpResiduals(params);
}

export interface ExecuteDepositLiquidityParams {
  readonly connection: Connection;
  readonly config: AppConfig;
  readonly db: Database;
  readonly user: WagerActor;
  readonly relayer: Keypair;
  readonly marketPda: string;
  readonly amountUsdcE6: bigint;
  readonly sourceChatId?: string;
  readonly idempotencyKey: string;
  /** Phase 14 — structured (secret-free) ledger-failure logger. */
  readonly logger?: DepositLedgerLogger;
  /** Test seam: pm-AMM client factory (defaults to `createPmammClient`). */
  readonly createClient?: (connection: Connection) => PmAmmClient;
  /** Test seam: guarded broadcast (defaults to `sendGuardedTransaction`). */
  readonly sendGuarded?: (
    params: GuardedTransactionParams,
  ) => Promise<GuardedTransactionResult>;
  /** Test seam: account-existence read (defaults to `connection.getAccountInfo`). */
  readonly getAccountInfo?: (pubkey: PublicKey) => Promise<unknown | null>;
  /** Test seam: lamport balance read (defaults to `connection.getBalance`). */
  readonly getBalanceLamports?: (pubkey: PublicKey) => Promise<number>;
  /** Test seam: dynamic rent read (defaults to `getDynamicRentLamports`). */
  readonly getRentLamports?: (size: number) => Promise<bigint>;
  /** Test seam: priority-fee estimate (defaults to Helius). */
  readonly getPriorityFee?: () => Promise<number>;
  /** Test seam: LP-ledger write (defaults to `persistLiquidityContribution`). */
  readonly persistLedger?: (
    params: PersistLiquidityContributionParams,
  ) => Promise<PersistLiquidityContributionResult>;
}

export interface DepositLiquidityExecutionResult {
  readonly executed: boolean;
  readonly signature: string | null;
  readonly reason?: string;
  /**
   * Phase 14 — `false` when the on-chain deposit succeeded but the local
   * `lp_positions` ledger row could not be verified as persisted. Callers must
   * surface a private reconciliation warning instead of a clean success.
   */
  readonly ledgerPersisted?: boolean;
}

/** Phase 14 — minimal, secret-free structured logger seam. */
export interface DepositLedgerLogger {
  readonly error?: (message: string, meta?: unknown) => void;
  readonly warn?: (message: string, meta?: unknown) => void;
}

export interface PersistLiquidityContributionParams {
  readonly db: Database;
  readonly marketPda: string;
  readonly userId: string;
  readonly amountUsdcE6: bigint;
  readonly sharesRaw: bigint;
  readonly sourceChatId?: string | null;
}

export interface PersistLiquidityContributionResult {
  readonly persisted: boolean;
  readonly attempts: number;
  readonly error?: unknown;
}

/** Bounded retry budget for transient DB failures on the ledger write. */
const LEDGER_RETRY_ATTEMPTS = 3;

/**
 * Monotonic millisecond marker. A single persist call reuses one marker across
 * its retries, so an ambiguous commit can be detected exactly once and never
 * double-counted; distinct calls always receive distinct markers in-process.
 */
let lastLedgerMarkerMs = 0;
function nextLedgerMarker(): Date {
  const nowMs = Date.now();
  const ms = nowMs > lastLedgerMarkerMs ? nowMs : lastLedgerMarkerMs + 1;
  lastLedgerMarkerMs = ms;
  return new Date(ms);
}

function isTransientDbError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const record = current as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    const code = typeof record.code === "string" ? record.code : "";
    if (
      code === "40001" || // serialization_failure
      code === "40P01" || // deadlock_detected
      code === "55P03" || // lock_not_available
      code === "57P01" || // admin_shutdown
      code === "53300" || // too_many_connections
      code.startsWith("08") // connection_exception family
    ) {
      return true;
    }
    const message = typeof record.message === "string" ? record.message : "";
    if (
      /ECONNRESET|ETIMEDOUT|connection (closed|terminated)|Connection terminated|write CONNECTION_CLOSED/i.test(
        message,
      )
    ) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function readLiquidityRow(
  db: Database,
  marketPda: string,
  userId: string,
): Promise<{ updatedAt: Date | null } | null> {
  const rows = await db
    .select()
    .from(lpPositions)
    .where(
      and(
        eq(lpPositions.marketPda, marketPda),
        eq(lpPositions.userId, userId),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return { updatedAt: row.updatedAt ?? null };
}

/**
 * Phase 14 — durable LP contribution ledger write.
 *
 * Bumps `markets.pool_usdc_e6`, accumulates the caller's `lp_positions` row
 * (one logical row per `(market, user)`), and marks every syndication of the
 * market dirty so the broadcaster refreshes `Co-hosts: N` / pool depth.
 *
 * Reliability contract:
 *  - the market row is locked `FOR UPDATE`, serializing concurrent deposits
 *    (same-user or otherwise) so the accumulate is never lost;
 *  - transient DB errors (serialization/lock/connection) are retried up to
 *    `LEDGER_RETRY_ATTEMPTS` with short backoff; non-transient errors are not;
 *  - a re-used marker makes an ambiguous commit idempotent per call, so an
 *    attempt that committed-but-threw is never double-counted on retry;
 *  - after an ambiguous/all-failed run the row is re-read to verify persistence
 *    rather than silently assuming failure.
 */
export async function persistLiquidityContribution(
  params: PersistLiquidityContributionParams,
): Promise<PersistLiquidityContributionResult> {
  const marker = nextLedgerMarker();
  let attempts = 0;
  let lastError: unknown;
  for (attempts = 1; attempts <= LEDGER_RETRY_ATTEMPTS; attempts += 1) {
    try {
      await params.db.transaction(async (tx) => {
        const marketRows = await tx
          .select()
          .from(markets)
          .where(eq(markets.marketPda, params.marketPda))
          .limit(1)
          .for("update");
        const existingRows = await tx
          .select()
          .from(lpPositions)
          .where(
            and(
              eq(lpPositions.marketPda, params.marketPda),
              eq(lpPositions.userId, params.userId),
            ),
          )
          .limit(1)
          .for("update");
        const position = existingRows[0];

        // Already applied by an earlier attempt of THIS call: do not add again.
        if (
          position?.updatedAt &&
          position.updatedAt.getTime() === marker.getTime()
        ) {
          return;
        }

        if (position) {
          await tx
            .update(lpPositions)
            .set({
              lpSharesRaw:
                params.sharesRaw > 0n
                  ? params.sharesRaw
                  : position.lpSharesRaw,
              usdcContributedE6:
                position.usdcContributedE6 + params.amountUsdcE6,
              withdrawn: false,
              updatedAt: marker,
            })
            .where(eq(lpPositions.id, position.id));
        } else {
          await tx.insert(lpPositions).values({
            marketPda: params.marketPda,
            userId: params.userId,
            sourceChatId: params.sourceChatId ?? null,
            lpSharesRaw: params.sharesRaw,
            usdcContributedE6: params.amountUsdcE6,
            withdrawn: false,
            updatedAt: marker,
          });
        }

        const marketRow = marketRows[0];
        if (marketRow) {
          await tx
            .update(markets)
            .set({
              poolUsdcE6: marketRow.poolUsdcE6 + params.amountUsdcE6,
              updatedAt: new Date(),
            })
            .where(eq(markets.marketPda, params.marketPda));
        }

        // Pool depth / Co-hosts changed: every syndicated card must refresh.
        await tx
          .update(groupSyndications)
          .set({ isDirty: true, lastActivityAt: new Date() })
          .where(eq(groupSyndications.marketPda, params.marketPda));
      });
      return { persisted: true, attempts };
    } catch (error) {
      lastError = error;
      if (attempts < LEDGER_RETRY_ATTEMPTS && isTransientDbError(error)) {
        await sleepMs(25 * attempts);
        continue;
      }
      break;
    }
  }

  // Ambiguous / exhausted: re-read to verify whether OUR write landed.
  let persisted = false;
  try {
    const row = await readLiquidityRow(
      params.db,
      params.marketPda,
      params.userId,
    );
    persisted =
      row?.updatedAt != null &&
      row.updatedAt.getTime() === marker.getTime();
  } catch {
    persisted = false;
  }
  return {
    persisted,
    attempts: Math.min(attempts, LEDGER_RETRY_ATTEMPTS),
    error: persisted ? undefined : lastError,
  };
}

/**
 * Phase 14 — distinct active Co-Host count for a market.
 *
 * Counts DISTINCT `lp_positions.userId` with `withdrawn = false`, so repeated
 * deposits by the same user count once and the creator seed counts. Correlated
 * with the broadcaster's batched aggregate so cards stay consistent.
 */
export async function countActiveCohosts(
  db: Database,
  marketPda: string,
): Promise<number> {
  const rows = await db
    .select({
      count: sql<number>`count(distinct ${lpPositions.userId})::int`,
    })
    .from(lpPositions)
    .where(
      and(
        eq(lpPositions.marketPda, marketPda),
        eq(lpPositions.withdrawn, false),
      ),
    );
  return Number(rows[0]?.count ?? 0);
}

/**
 * Phase 15 — hard ceiling on a single relayer→user LpPosition rent subsidy.
 * The PDA is 145 B (~1.386M lamports) so a genuine shortfall always fits; a
 * larger value means the read is wrong and the deposit must not proceed.
 */
export const MAX_RENT_SUBSIDY_LAMPORTS = 2_000_000n;

/** Phase 15 — deposit compute ceiling (matches the SDK's `CU.HEAVY`). */
export const DEPOSIT_COMPUTE_UNITS = 1_400_000;

/** Phase 15 — priority-fee fallback when Helius is unreachable/absurd. */
export const DEPOSIT_PRIORITY_FEE_FALLBACK_MICRO_LAMPORTS = 25_000;

/**
 * Classify a thrown deposit error into a stable, secret-free reason.
 *
 * A `BlockhashExpired`/expiry error is ambiguous: the signed transaction may
 * have landed before expiry, so we must never tell the user "no funds moved".
 */
function classifyDepositFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (
    /BlockhashExpired|TransactionExpired|TransactionExpiredBlockheightExceeded|blockhash not found|has expired/i.test(
      message,
    )
  ) {
    return "DEPOSIT_UNCONFIRMED";
  }
  return "DEPOSIT_EXECUTION_FAILED";
}

/**
 * Execute a Tier 1 Co-Host `depositLiquidity`, guarded exactly like the swap
 * paths (simulation, whitelist, size, idempotency). Returns `executed: false`
 * with a reason while `LIVE_TRADING_ENABLED` is off — never a false success.
 *
 * Phase 15 — the transaction is now complete and self-sufficient:
 *   `[SetComputeUnitLimit(1.4M), SetComputeUnitPrice(priority),
 *     USDC ATA create?, relayer→user rent transfer?, depositLiquidity]`.
 *
 * The program declares `payer = signer` for the 145-byte `LpPosition` PDA, so a
 * fresh 0-SOL custodial wallet cannot pay its own rent. When (and only when)
 * the PDA is absent and the user is short, the relayer transfers the exact
 * shortfall (capped at `MAX_RENT_SUBSIDY_LAMPORTS`) in the SAME atomic tx.
 */
export async function executeDepositLiquidity(
  params: ExecuteDepositLiquidityParams,
): Promise<DepositLiquidityExecutionResult> {
  if (!params.config.liveTradingEnabled) {
    return {
      executed: false,
      signature: null,
      reason: "LIVE_TRADING_ENABLED is false",
    };
  }
  if (params.amountUsdcE6 < SAFETY_LIMITS.MIN_WAGER_USDC_E6) {
    return {
      executed: false,
      signature: null,
      reason: "Deposit amount is below the $1.00 floor",
    };
  }
  try {
    assertSeedSpendCap({
      config: params.config,
      seedUsdcE6: params.amountUsdcE6,
    });
  } catch (error) {
    return {
      executed: false,
      signature: null,
      reason:
        error instanceof Error ? error.message : "Deposit exceeds safety caps",
    };
  }

  const client = params.createClient
    ? params.createClient(params.connection)
    : createPmammClient(params.connection);
  const marketKey = new PublicKey(params.marketPda);
  const userKey = params.user.wallet.publicKey;
  const programId = new PublicKey(PREDICT_PROGRAM_ID);
  const usdcMint = new PublicKey(MAINNET_USDC_MINT);

  const getAccountInfo =
    params.getAccountInfo ??
    ((pubkey: PublicKey) => params.connection.getAccountInfo(pubkey));
  const getBalanceLamports =
    params.getBalanceLamports ??
    ((pubkey: PublicKey) => params.connection.getBalance(pubkey));
  const getRentLamports =
    params.getRentLamports ??
    ((size: number) => getDynamicRentLamports(params.connection, size));

  let instructions: TransactionInstruction[] = [];
  const sendGuarded = params.sendGuarded ?? sendGuardedTransaction;
  try {
    const market = await client.fetchMarket(marketKey);
    if (!market) {
      return { executed: false, signature: null, reason: "Market not found" };
    }

    // Priority fee: never let a Helius hiccup create a fresh deposit failure.
    let priorityFeeMicroLamports =
      DEPOSIT_PRIORITY_FEE_FALLBACK_MICRO_LAMPORTS;
    try {
      const estimate = params.getPriorityFee
        ? await params.getPriorityFee()
        : await getPriorityFeeMicroLamports(
            params.config.heliusRpcUrl,
            [params.marketPda, userKey.toBase58()],
            params.config,
          );
      if (Number.isFinite(estimate) && estimate > 0) {
        priorityFeeMicroLamports = Math.floor(estimate);
      } else {
        throw new Error("priority fee estimate was not a positive finite value");
      }
    } catch (error) {
      logSafeWarn(params.logger, "DEPOSIT_PRIORITY_FEE_FALLBACK", error, {
        marketPda: params.marketPda,
      });
      priorityFeeMicroLamports = DEPOSIT_PRIORITY_FEE_FALLBACK_MICRO_LAMPORTS;
    }

    // Read the three on-chain facts the transaction depends on.
    const lpPosition = deriveLpPosition(programId, marketKey, userKey);
    const usdcAta = getAssociatedTokenAddressSync(usdcMint, userKey);
    const [lpInfo, ataInfo, balanceLamports, rentLamports] = await Promise.all([
      getAccountInfo(lpPosition),
      getAccountInfo(usdcAta),
      getBalanceLamports(userKey),
      getRentLamports(ACCOUNT_SIZES.LP_POSITION),
    ]);
    const userLamports = BigInt(balanceLamports);

    // Conditional, exact-shortfall rent funding for a first-time LP.
    let rentTransfer: TransactionInstruction | null = null;
    if (!lpInfo && userLamports < rentLamports) {
      const shortfall = rentLamports - userLamports;
      if (shortfall > MAX_RENT_SUBSIDY_LAMPORTS) {
        return {
          executed: false,
          signature: null,
          reason: "RENT_SUBSIDY_EXCEEDS_CAP",
        };
      }
      rentTransfer = SystemProgram.transfer({
        fromPubkey: params.relayer.publicKey,
        toPubkey: userKey,
        lamports: Number(shortfall),
      });
    }

    // Idempotent USDC ATA create, paid by the relayer, only when missing.
    const ataCreate =
      ataInfo == null
        ? createAssociatedTokenAccountIdempotentInstruction(
            params.relayer.publicKey,
            usdcAta,
            userKey,
            usdcMint,
          )
        : null;

    const depositInstruction = await buildDepositLiquidityInstruction(client, {
      signer: userKey,
      market: marketKey,
      amount: params.amountUsdcE6,
    });

    instructions = [
      ...buildComputeBudgetInstructions(
        DEPOSIT_COMPUTE_UNITS,
        priorityFeeMicroLamports,
      ),
      ...(ataCreate ? [ataCreate] : []),
      ...(rentTransfer ? [rentTransfer] : []),
      depositInstruction,
    ];
  } catch (error) {
    const reason = classifyDepositFailure(error);
    logSafeError(params.logger, "DEPOSIT_EXECUTION_FAILED", error, {
      marketPda: params.marketPda,
      userId: params.user.userId,
      amountUsdcE6: params.amountUsdcE6.toString(),
      reason,
    });
    return { executed: false, signature: null, reason };
  }

  let guarded: GuardedTransactionResult | null = null;
  try {
    guarded = await sendGuarded({
      connection: params.connection,
      feePayer: params.relayer.publicKey,
      signers: [params.relayer, params.user.wallet],
      instructions,
      config: params.config,
      userId: params.user.userId,
      idempotencyKey: params.idempotencyKey,
    });
  } catch (error) {
    const reason = classifyDepositFailure(error);
    logSafeError(params.logger, "DEPOSIT_EXECUTION_FAILED", error, {
      marketPda: params.marketPda,
      userId: params.user.userId,
      amountUsdcE6: params.amountUsdcE6.toString(),
      reason,
    });
    return { executed: false, signature: null, reason };
  }
  if (!guarded || !guarded.signature) {
    return {
      executed: false,
      signature: null,
      reason: "Deposit was simulated but not broadcast",
    };
  }

  // F4: a successful LP deposit is the ONLY swap-adjacent path that increases
  // pool depth. Record/update lp_positions and bump markets.pool_usdc_e6.
  let sharesRaw = 0n;
  try {
    const lp = await client.fetchLpPosition(marketKey, userKey);
    if (lp?.shares) {
      sharesRaw = i80f48SharesToScaledBigInt(BigInt(lp.shares.toString()));
    }
  } catch (error) {
    logSafeWarn(params.logger, "DEPOSIT_LP_SHARES_READ_FAILED", error, {
      marketPda: params.marketPda,
      userId: params.user.userId,
    });
  }

  const persistLedger = params.persistLedger ?? persistLiquidityContribution;
  let ledger: PersistLiquidityContributionResult;
  try {
    ledger = await persistLedger({
      db: params.db,
      marketPda: params.marketPda,
      userId: params.user.userId,
      amountUsdcE6: params.amountUsdcE6,
      sharesRaw,
      sourceChatId: params.sourceChatId ?? null,
    });
  } catch (error) {
    // The helper is designed not to throw; guard the on-chain success anyway.
    ledger = { persisted: false, attempts: 0, error };
  }

  if (!ledger.persisted) {
    // Loud, structured, secret-free: an on-chain contributor would otherwise be
    // invisible to `Co-hosts: N`, auto-settlement, and `/portfolio` LP.
    logSafeError(
      params.logger,
      "LIQUIDITY_LEDGER_WRITE_FAILED: on-chain deposit succeeded but lp_positions was not persisted",
      ledger.error,
      {
        marketPda: params.marketPda,
        userId: params.user.userId,
        amountUsdcE6: params.amountUsdcE6.toString(),
        signature: guarded.signature,
      },
    );
    // A confirmed signature must never be reported as a failed deposit.
    return {
      executed: true,
      signature: guarded.signature,
      ledgerPersisted: false,
      reason: "LEDGER_WRITE_FAILED",
    };
  }

  return {
    executed: true,
    signature: guarded.signature,
    ledgerPersisted: true,
  };
}

/**
 * Mark an LP position withdrawn and decrement `markets.pool_usdc_e6` by the
 * position's contribution (clamped at zero). Keeps active pool depth accurate
 * when the last LP exits.
 */
export async function markLpPositionWithdrawn(
  db: Database,
  params: { marketPda: string; userId: string },
): Promise<{ withdrawn: boolean; poolUsdcE6: bigint }> {
  return db.transaction(async (tx) => {
    const positions = await tx
      .select()
      .from(lpPositions)
      .where(
        and(
          eq(lpPositions.marketPda, params.marketPda),
          eq(lpPositions.userId, params.userId),
        ),
      )
      .limit(1);
    const position = positions[0];
    if (!position || position.withdrawn) {
      const marketRows = await tx
        .select()
        .from(markets)
        .where(eq(markets.marketPda, params.marketPda))
        .limit(1);
      return {
        withdrawn: position?.withdrawn ?? false,
        poolUsdcE6: marketRows[0]?.poolUsdcE6 ?? 0n,
      };
    }

    await tx
      .update(lpPositions)
      .set({ withdrawn: true, updatedAt: new Date() })
      .where(eq(lpPositions.id, position.id));

    const marketRows = await tx
      .select()
      .from(markets)
      .where(eq(markets.marketPda, params.marketPda))
      .limit(1);
    const marketRow = marketRows[0];
    let nextPool = 0n;
    if (marketRow) {
      nextPool = marketRow.poolUsdcE6 - position.usdcContributedE6;
      if (nextPool < 0n) nextPool = 0n;
      await tx
        .update(markets)
        .set({ poolUsdcE6: nextPool, updatedAt: new Date() })
        .where(eq(markets.marketPda, params.marketPda));
    }
    return { withdrawn: true, poolUsdcE6: nextPool };
  });
}

/**
 * Phase 13 — mark ALL of a user's non-withdrawn LP positions on a market as
 * withdrawn in a single transaction, decrementing `markets.pool_usdc_e6` by the
 * summed `usdc_contributed_e6` (clamped at zero).
 *
 * This backs post-resolution `claimLpResiduals → claimWinnings` settlement.
 * `markLpPositionWithdrawn` (single-row variant) is intentionally unchanged.
 */
export async function markLpPositionsWithdrawnForUser(
  db: Database,
  params: { marketPda: string; userId: string },
): Promise<{ withdrawn: boolean; poolUsdcE6: bigint }> {
  return db.transaction(async (tx) => {
    const positions = await tx
      .select()
      .from(lpPositions)
      .where(
        and(
          eq(lpPositions.marketPda, params.marketPda),
          eq(lpPositions.userId, params.userId),
          eq(lpPositions.withdrawn, false),
        ),
      );

    if (positions.length === 0) {
      const marketRows = await tx
        .select()
        .from(markets)
        .where(eq(markets.marketPda, params.marketPda))
        .limit(1);
      return {
        withdrawn: false,
        poolUsdcE6: marketRows[0]?.poolUsdcE6 ?? 0n,
      };
    }

    let contributed = 0n;
    for (const position of positions) {
      contributed += position.usdcContributedE6;
      await tx
        .update(lpPositions)
        .set({ withdrawn: true, updatedAt: new Date() })
        .where(eq(lpPositions.id, position.id));
    }

    const marketRows = await tx
      .select()
      .from(markets)
      .where(eq(markets.marketPda, params.marketPda))
      .limit(1);
    const marketRow = marketRows[0];
    let nextPool = 0n;
    if (marketRow) {
      nextPool = marketRow.poolUsdcE6 - contributed;
      if (nextPool < 0n) nextPool = 0n;
      await tx
        .update(markets)
        .set({ poolUsdcE6: nextPool, updatedAt: new Date() })
        .where(eq(markets.marketPda, params.marketPda));
    }
    return { withdrawn: true, poolUsdcE6: nextPool };
  });
}

/**
 * PRE-RESOLUTION ONLY. `withdrawLiquidity` burns I80F48 shares and returns
 * YES+NO tokens; it is rejected once a market is resolved
 * (`MarketAlreadyResolved`). Resolved markets MUST settle via
 * `claimLpResiduals → claimWinnings` (see `withdrawUserMarketLiquidity` in
 * `autoClaim.ts`). Do not use this builder for post-resolution settlement.
 */
export function buildWithdrawLiquidityInstruction(
  client: PmAmmClient,
  params: { signer: PublicKey; market: PublicKey; sharesToBurn: bigint },
): Promise<TransactionInstruction> {
  return client.ix.withdrawLiquidity(params);
}

/** Build only the `claimWinnings` instruction. */
export async function buildClaimWinningsInstruction(params: {
  client: PmAmmClient;
  signer: PublicKey;
  market: PublicKey;
  amount?: bigint;
}): Promise<TransactionInstruction> {
  return params.client.ix.claimWinnings({
    signer: params.signer,
    market: params.market,
    amount: params.amount,
  });
}

/**
 * Claim winnings. IMPORTANT: the PREDICT program burns both outcome sides,
 * pays the winner, and **atomically closes the user's YES/NO ATAs** on success
 * (live log: “… accounts closed”). Therefore this helper returns ONLY the
 * claim instruction; appending a separate SPL `CloseAccount` fails with
 * `InvalidAccountData`. The `relayer`/`close*` parameters are retained for API
 * compatibility but are intentionally unused.
 */
export async function buildClaimWinningsWithCloseInstructions(params: {
  client: PmAmmClient;
  signer: PublicKey;
  market: PublicKey;
  relayer: PublicKey;
  closeYesAta?: PublicKey;
  closeNoAta?: PublicKey;
  closeOutcomeAta?: PublicKey;
  amount?: bigint;
}): Promise<TransactionInstruction[]> {
  return [
    await buildClaimWinningsInstruction({
      client: params.client,
      signer: params.signer,
      market: params.market,
      amount: params.amount,
    }),
  ];
}

// ---------------------------------------------------------------------------
// Trade / fee-ledger persistence
// ---------------------------------------------------------------------------

function actionForDirection(
  direction: SwapDirection,
): "BUY_YES" | "BUY_NO" | "SELL_YES" | "SELL_NO" {
  switch (direction) {
    case "usdcToYes":
      return "BUY_YES";
    case "usdcToNo":
      return "BUY_NO";
    case "yesToUsdc":
      return "SELL_YES";
    case "noToUsdc":
      return "SELL_NO";
    case "yesToNo":
      return "SELL_YES";
    case "noToYes":
      return "SELL_NO";
  }
}

interface PersistTradeInput {
  readonly marketPda: string;
  readonly userId: string;
  readonly sourcePlatform: "TELEGRAM" | "DISCORD";
  readonly sourceChatId?: string;
  readonly action: "BUY_YES" | "BUY_NO" | "SELL_YES" | "SELL_NO";
  readonly inputAsset: "USDC" | "SOL";
  readonly inputAmountRaw: bigint;
  readonly usdcAmountE6: bigint;
  readonly sharesDeltaRaw: bigint;
  readonly execPriceBps: number;
  readonly creatorFeeUsdcE6: bigint;
  readonly ataRentReimbUsdcE6: bigint;
  readonly jupiterTxSig: string | null;
  readonly pmAmmTxSig: string;
  readonly quote: QuoteResult;
}

async function loadFeeContext(
  db: Database,
  marketPda: string,
  sourcePlatform: "TELEGRAM" | "DISCORD",
  sourceChatId: string | undefined,
  feeRouterWallet: string,
): Promise<{
  lpFeePositions: Array<{ wallet: string; lpSharesRaw: bigint }>;
  adminFeeUnlocked: boolean;
  joinTier: "ORIGIN" | "CO_HOST" | "MIRROR";
  adminWallet: string;
}> {
  const lpRows = await db
    .select({ shares: lpPositions.lpSharesRaw, wallet: users.walletPubkey })
    .from(lpPositions)
    .innerJoin(users, eq(lpPositions.userId, users.id))
    .where(
      and(
        eq(lpPositions.marketPda, marketPda),
        eq(lpPositions.withdrawn, false),
      ),
    );

  let joinTier: "ORIGIN" | "CO_HOST" | "MIRROR" = "MIRROR";
  let adminFeeUnlocked = false;
  let adminWallet = feeRouterWallet;
  if (sourceChatId) {
    const syndication = await db
      .select()
      .from(groupSyndications)
      .where(
        and(
          eq(groupSyndications.marketPda, marketPda),
          eq(groupSyndications.platform, sourcePlatform),
          eq(groupSyndications.chatId, sourceChatId),
        ),
      )
      .limit(1);
    const row = syndication[0];
    if (row) {
      joinTier = row.joinTier;
      adminFeeUnlocked = row.adminFeeUnlocked;
      adminWallet = row.adminWallet ?? feeRouterWallet;
    }
  }

  return {
    lpFeePositions: lpRows.map((row) => ({
      wallet: row.wallet ?? feeRouterWallet,
      lpSharesRaw: row.shares,
    })),
    adminFeeUnlocked,
    joinTier,
    adminWallet,
  };
}

function buildFeeLedgerRows(
  split: CreatorFeeSplitResult,
  input: {
    tradeId: string;
    marketPda: string;
    feeRouterWallet: string;
    adminWallet: string;
  },
): NewFeeLedgerEntry[] {
  const rows: NewFeeLedgerEntry[] = [];
  if (split.lpAllocations.length === 0) {
    rows.push({
      tradeId: input.tradeId,
      marketPda: input.marketPda,
      bucket: "LP_PRO_RATA",
      beneficiaryWallet: input.feeRouterWallet,
      amountUsdcE6: 0n,
    });
  } else {
    for (const allocation of split.lpAllocations) {
      rows.push({
        tradeId: input.tradeId,
        marketPda: input.marketPda,
        bucket: "LP_PRO_RATA",
        beneficiaryWallet: allocation.wallet ?? input.feeRouterWallet,
        amountUsdcE6: allocation.amountUsdcE6,
      });
    }
  }
  rows.push({
    tradeId: input.tradeId,
    marketPda: input.marketPda,
    bucket: "CREATOR",
    beneficiaryWallet: input.feeRouterWallet,
    amountUsdcE6: split.creatorUsdcE6,
  });
  rows.push({
    tradeId: input.tradeId,
    marketPda: input.marketPda,
    bucket: "GROUP_ADMIN",
    beneficiaryWallet: input.adminWallet,
    amountUsdcE6: split.adminUsdcE6,
  });
  rows.push({
    tradeId: input.tradeId,
    marketPda: input.marketPda,
    bucket: "WAGENN",
    beneficiaryWallet: input.feeRouterWallet,
    amountUsdcE6: split.wagennUsdcE6,
  });
  return rows;
}

/** Atomically insert a trade, its 4-bucket fee ledger, and update the market. */
async function persistTradeWithFees(
  db: Database,
  params: PersistTradeInput & { readonly feeRouterWallet: string },
): Promise<{ tradeId: string; split: CreatorFeeSplitResult }> {
  const context = await loadFeeContext(
    db,
    params.marketPda,
    params.sourcePlatform,
    params.sourceChatId,
    params.feeRouterWallet,
  );
  const split = splitCreatorFee({
    creatorFeeUsdcE6: params.creatorFeeUsdcE6,
    lpPositions: context.lpFeePositions,
    adminFeeUnlocked: context.adminFeeUnlocked,
    joinTier: context.joinTier,
    isZeroFeeSwap: false,
  });

  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(trades)
      .values({
        pmAmmTxSig: params.pmAmmTxSig,
        jupiterTxSig: params.jupiterTxSig,
        marketPda: params.marketPda,
        userId: params.userId,
        sourcePlatform: params.sourcePlatform,
        sourceChatId: params.sourceChatId ?? null,
        action: params.action,
        inputAsset: params.inputAsset,
        inputAmountRaw: params.inputAmountRaw,
        usdcAmountE6: params.usdcAmountE6,
        sharesDeltaRaw: params.sharesDeltaRaw,
        execPriceBps: params.execPriceBps,
        creatorFeeUsdcE6: params.creatorFeeUsdcE6,
        ataRentReimbUsdcE6: params.ataRentReimbUsdcE6,
      })
      .returning({ id: trades.id });
    const tradeRow = inserted[0];
    if (!tradeRow) throw new Error("Failed to insert trade");

    const ledgerRows = buildFeeLedgerRows(split, {
      tradeId: tradeRow.id,
      marketPda: params.marketPda,
      feeRouterWallet: params.feeRouterWallet,
      adminWallet: context.adminWallet,
    });
    await tx.insert(feeLedger).values(ledgerRows);

    // Exact distinct-trader count inside the same transaction (includes the
    // trade just inserted).
    const distinctRows = await tx
      .select({ count: sql<number>`count(distinct ${trades.userId})` })
      .from(trades)
      .where(eq(trades.marketPda, params.marketPda));
    const uniqueTraders = Number(distinctRows[0]?.count ?? 0);

    const marketRows = await tx
      .select()
      .from(markets)
      .where(eq(markets.marketPda, params.marketPda))
      .limit(1);
    const marketRow = marketRows[0];
    if (!marketRow) {
      throw new Error(
        `Market row ${params.marketPda} must exist before persisting trades`,
      );
    }
    await tx
      .update(markets)
      .set({
        // F4: swaps increment VOLUME only; pool depth is LP liquidity.
        volumeUsdcE6: marketRow.volumeUsdcE6 + params.usdcAmountE6,
        yesPriceBps: params.quote.priceAfterBps,
        uniqueTraders,
        updatedAt: new Date(),
      })
      .where(eq(markets.marketPda, params.marketPda));

    // A trade is global pool activity: refresh last_activity_at for EVERY
    // syndication of this market (TG + Discord) so trade-driven reprices reach
    // the HOT (≤5s) tier cross-platform. Not conditional on is_dirty.
    await tx
      .update(groupSyndications)
      .set({ isDirty: true, lastActivityAt: new Date() })
      .where(eq(groupSyndications.marketPda, params.marketPda));

    return { tradeId: tradeRow.id, split };
  });
}

// ---------------------------------------------------------------------------
// USDC-only wager (SINGLE_TX)
// ---------------------------------------------------------------------------

export interface WagerActor {
  readonly userId: string;
  readonly wallet: Keypair;
  readonly userMaxTxUsdcE6: bigint;
}

export interface WagerBaseParams {
  readonly connection: Connection;
  readonly config: AppConfig;
  readonly db: Database;
  readonly user: WagerActor;
  readonly relayer: Keypair;
  readonly marketPda: string;
  readonly slippageBps: number;
  readonly solUsdE6: bigint;
  readonly cardYesPriceBps?: number;
  readonly sourcePlatform: "TELEGRAM" | "DISCORD";
  readonly sourceChatId?: string;
  readonly idempotencyKey: string;
  readonly dryRunOnly?: boolean;
}

export interface WagerExecutionResult {
  readonly tradeId: string | null;
  readonly pmAmmTxSig: string | null;
  readonly jupiterTxSig: string | null;
  readonly quote: QuoteResult;
  readonly guarded: GuardedTransactionResult;
  readonly rentReimbUsdcE6: bigint;
  readonly creatorFeeUsdcE6: bigint;
}

export interface ExecuteUsdcWagerParams extends WagerBaseParams {
  readonly direction: "usdcToYes" | "usdcToNo";
  readonly amountUsdcE6: bigint;
}

/** Execute a USDC-only wager in a single atomic transaction. */
export async function executeUsdcWager(
  params: ExecuteUsdcWagerParams,
): Promise<WagerExecutionResult> {
  assertSponsoredDirectionAllowed(params.direction);
  const client = createPmammClient(params.connection);
  const marketKey = new PublicKey(params.marketPda);
  const market = await client.fetchMarket(marketKey);
  if (!market) {
    throw new Error(`Market ${params.marketPda} was not found on-chain`);
  }

  const plan = await planPmammSwap({
    connection: params.connection,
    config: params.config,
    client,
    marketPda: params.marketPda,
    market,
    wallet: params.user.wallet.publicKey,
    relayer: params.relayer.publicKey,
    direction: params.direction,
    amountInRaw: params.amountUsdcE6,
    slippageBps: params.slippageBps,
    solUsdE6: params.solUsdE6,
    cardYesPriceBps: params.cardYesPriceBps,
    enforceWagerCaps: true,
    userMaxTxUsdcE6: params.user.userMaxTxUsdcE6,
    usdcEquivalentE6: params.amountUsdcE6,
  });

  const creatorFeeUsdcE6 = calculateCreatorFeeUsdcE6(
    params.amountUsdcE6,
    params.direction,
  );

  const guarded = await sendGuardedTransaction({
    connection: params.connection,
    feePayer: params.relayer.publicKey,
    signers: [params.relayer, params.user.wallet],
    instructions: plan.instructions,
    config: params.config,
    userId: params.user.userId,
    idempotencyKey: params.idempotencyKey,
    dryRunOnly: params.dryRunOnly,
  });

  let tradeId: string | null = null;
  if (
    guarded.signature &&
    !params.dryRunOnly &&
    params.config.liveTradingEnabled
  ) {
    const persisted = await persistTradeWithFees(params.db, {
      marketPda: params.marketPda,
      userId: params.user.userId,
      sourcePlatform: params.sourcePlatform,
      sourceChatId: params.sourceChatId,
      action: actionForDirection(params.direction),
      inputAsset: "USDC",
      inputAmountRaw: params.amountUsdcE6,
      usdcAmountE6: params.amountUsdcE6,
      sharesDeltaRaw: plan.quote.grossOutRaw,
      execPriceBps: plan.quote.estFillPriceBps,
      creatorFeeUsdcE6,
      ataRentReimbUsdcE6: plan.rentReimbUsdcE6,
      jupiterTxSig: null,
      pmAmmTxSig: guarded.signature,
      quote: plan.quote,
      feeRouterWallet: getFeeRouterPubkey(params.config).toBase58(),
    });
    tradeId = persisted.tradeId;
  }

  return {
    tradeId,
    pmAmmTxSig: guarded.signature,
    jupiterTxSig: null,
    quote: plan.quote,
    guarded,
    rentReimbUsdcE6: plan.rentReimbUsdcE6,
    creatorFeeUsdcE6,
  };
}

// ---------------------------------------------------------------------------
// SOL wager (TWO_TX_IDEMPOTENT)
// ---------------------------------------------------------------------------

export interface ExecuteSolWagerParams extends WagerBaseParams {
  readonly direction: "usdcToYes" | "usdcToNo";
  readonly amountLamports: bigint;
}

export interface SolWagerExecutionResult {
  readonly tradeId: string;
  readonly status: "pending" | "complete";
  readonly jupiterTxSig: string | null;
  readonly pmAmmTxSig: string | null;
  readonly quote: QuoteResult | null;
  readonly driftBps: number;
}

export interface PreTx1SolFloorResult {
  readonly requiredUsdcE6: bigint;
  readonly minOutAfterSlippageUsdcE6: bigint;
}

/**
 * Pre-Tx 1 guard for SOL wagers: verifies BOTH Jupiter's quoted output AND the
 * slippage-adjusted minimum output minus dynamic ATA rent clear the $1.00 USDC
 * pm-AMM floor BEFORE signing or broadcasting Tx 1, preventing stranded USDC.
 */
export function assertPreTx1SolWagerFloor(params: {
  readonly quotedOutUsdcE6: bigint;
  readonly slippageBps: number;
  readonly rentReimbUsdcE6: bigint;
  readonly minWagerUsdcE6?: bigint;
}): PreTx1SolFloorResult {
  const minWagerUsdcE6 = params.minWagerUsdcE6 ?? SAFETY_LIMITS.MIN_WAGER_USDC_E6;
  const requiredUsdcE6 = minWagerUsdcE6 + params.rentReimbUsdcE6;
  const clampedSlippage = Math.max(0, Math.min(10_000, Math.floor(params.slippageBps)));
  const minOutAfterSlippageUsdcE6 =
    (params.quotedOutUsdcE6 * BigInt(10_000 - clampedSlippage)) / 10_000n;

  if (
    params.quotedOutUsdcE6 < requiredUsdcE6 ||
    minOutAfterSlippageUsdcE6 < requiredUsdcE6
  ) {
    const qStr = (Number(params.quotedOutUsdcE6) / 1_000_000).toFixed(2);
    const minStr = (Number(minOutAfterSlippageUsdcE6) / 1_000_000).toFixed(2);
    const reqStr = (Number(requiredUsdcE6) / 1_000_000).toFixed(2);
    const rentNote =
      params.rentReimbUsdcE6 > 0n
        ? ` ($1.00 wager + $${(Number(params.rentReimbUsdcE6) / 1_000_000).toFixed(2)} new-market ATA setup)`
        : "";
    throw new Error(
      `PRE_TX1_FLOOR: SOL wager quote ($${qStr}, min $${minStr} after slippage) is below the $${reqStr} minimum${rentNote}. Use a slightly larger SOL amount.`,
    );
  }
  return { requiredUsdcE6, minOutAfterSlippageUsdcE6 };
}

/**
 * Execute a SOL wager as two idempotent transactions:
 *   Tx1 Jupiter SOL→USDC (journaled as `pending:<uuid>`),
 *   Tx2 pm-AMM USDC→YES/NO after re-quoting with a >200 bps drift guard.
 */
export async function executeSolWager(
  params: ExecuteSolWagerParams,
): Promise<SolWagerExecutionResult> {
  assertSponsoredDirectionAllowed(params.direction);
  const client = createPmammClient(params.connection);
  const marketKey = new PublicKey(params.marketPda);
  const market = await client.fetchMarket(marketKey);
  if (!market) {
    throw new Error(`Market ${params.marketPda} was not found on-chain`);
  }

  const priority = await getPriorityFeeMicroLamports(
    params.config.heliusRpcUrl,
    [params.marketPda, params.user.wallet.publicKey.toBase58()],
    params.config,
  );

  // Tx 1 — Jupiter SOL → USDC. F17: size-check the v0 tx and fall back to a
  // 1-hop direct route when a multi-hop route would exceed 1,232 bytes.
  const sized = await fetchSizedJupiterBuild({
    inputMint: MAINNET_SOL_MINT,
    outputMint: MAINNET_USDC_MINT,
    amountRaw: params.amountLamports,
    slippageBps: params.slippageBps,
    takerPubkey: params.user.wallet.publicKey.toBase58(),
    feePayerPubkey: params.relayer.publicKey,
    computeBudgetInstructions: buildComputeBudgetInstructions(
      SWAP_COMPUTE_UNITS,
      priority,
    ),
    apiKey: params.config.jupiterApiKey,
  });
  const build = sized.build;

  const quotedOutUsdcE6 = BigInt(build.outAmount);

  // Enforce the SOL floor + per-user / DEV_SAFETY_CAPS before Tx 1.
  assertWagerSpendCaps({
    config: params.config,
    userMaxTxUsdcE6: params.user.userMaxTxUsdcE6,
    inputAsset: "SOL",
    amountRaw: params.amountLamports,
    usdcEquivalentE6: quotedOutUsdcE6,
  });

  // Pre-Tx 1 floor guard: check missing ATAs + dynamic rent BEFORE signing Tx 1
  // so a user's SOL is never swapped into stranded sub-floor USDC on mainnet.
  const [preTx1AtaState, preTx1Rent165] = await Promise.all([
    detectOutcomeAtas(params.connection, params.user.wallet.publicKey, market),
    getDynamicRentLamports(params.connection, ACCOUNT_SIZES.ATA),
  ]);
  const preTx1RentReimbUsdcE6 = calculateRentReimbursementUsdcE6({
    missing: { ataCount: preTx1AtaState.missingAtaCount },
    rentLamportsBySize: { s165: preTx1Rent165 },
    solUsdE6: params.solUsdE6,
  });
  assertPreTx1SolWagerFloor({
    quotedOutUsdcE6,
    slippageBps: params.slippageBps,
    rentReimbUsdcE6: preTx1RentReimbUsdcE6,
  });

  // F6: capture the pre-Tx1 USDC balance immediately before sending, so Tx 2
  // is sized from the actual received amount, never the optimistic quote.
  const preUsdcE6 = await getUsdcAtaBalanceOrZero(
    params.connection,
    params.user.wallet.publicKey,
  );

  const jupiterInstructions = sized.instructions;
  const alts = sized.alts;

  const tx1 = await sendGuardedTransaction({
    connection: params.connection,
    feePayer: params.relayer.publicKey,
    signers: [params.relayer, params.user.wallet],
    instructions: jupiterInstructions,
    alts,
    config: params.config,
    userId: params.user.userId,
    idempotencyKey: `${params.idempotencyKey}:jupiter`,
    dryRunOnly: params.dryRunOnly,
  });

  if (!tx1.signature || params.dryRunOnly || !params.config.liveTradingEnabled) {
    return {
      tradeId: "",
      status: "pending",
      jupiterTxSig: tx1.signature,
      pmAmmTxSig: null,
      quote: null,
      driftBps: 0,
    };
  }

  // F6: size Tx 2 from the ACTUAL post-Tx1 USDC balance. The quote fallback is
  // only valid for dry-run/unconfirmed paths, which already returned above.
  const postUsdcE6 = await getUsdcAtaBalanceOrZero(
    params.connection,
    params.user.wallet.publicKey,
  );
  const actualReceivedUsdcE6 =
    postUsdcE6 > preUsdcE6 ? postUsdcE6 - preUsdcE6 : 0n;
  if (actualReceivedUsdcE6 <= 0n) {
    throw new Error(
      "Jupiter Tx 1 confirmed but the user's USDC ATA received no funds",
    );
  }

  // Reserve the dynamic ATA rent reimbursement out of the received USDC.
  const refreshed = await client.fetchMarket(marketKey);
  if (!refreshed) throw new Error("Market disappeared before Tx 2");
  const ataState = await detectOutcomeAtas(
    params.connection,
    params.user.wallet.publicKey,
    refreshed,
  );
  const s165 = await getDynamicRentLamports(
    params.connection,
    ACCOUNT_SIZES.ATA,
  );
  const rentReimbUsdcE6 = calculateRentReimbursementUsdcE6({
    missing: { ataCount: ataState.missingAtaCount },
    rentLamportsBySize: { s165 },
    solUsdE6: params.solUsdE6,
  });
  const wagerUsdcE6 = actualReceivedUsdcE6 - rentReimbUsdcE6;
  if (wagerUsdcE6 < SAFETY_LIMITS.MIN_WAGER_USDC_E6) {
    throw new Error(
      `Post-Jupiter USDC (${actualReceivedUsdcE6}n) minus ATA rent (${rentReimbUsdcE6}n) is below the $1.00 wager floor`,
    );
  }

  const beforePool = ingestMarketAccount(params.marketPda, market);
  const beforePriceBps = quotePool(beforePool, {
    direction: params.direction,
    amountInRaw: wagerUsdcE6,
    slippageBps: params.slippageBps,
    missingAtaCount: 0,
    rentReimbUsdcE6: 0n,
  }).priceBeforeBps;

  // Journal the sentinel BEFORE building Tx 2.
  const sentinelSig = `pending:${Bun.randomUUIDv7()}`;
  const creatorFeeUsdcE6 = calculateCreatorFeeUsdcE6(
    wagerUsdcE6,
    params.direction,
  );
  const inserted = await params.db
    .insert(trades)
    .values({
      pmAmmTxSig: sentinelSig,
      jupiterTxSig: tx1.signature,
      marketPda: params.marketPda,
      userId: params.user.userId,
      sourcePlatform: params.sourcePlatform,
      sourceChatId: params.sourceChatId ?? null,
      action: actionForDirection(params.direction),
      inputAsset: "SOL",
      inputAmountRaw: params.amountLamports,
      usdcAmountE6: wagerUsdcE6,
      sharesDeltaRaw: 0n,
      execPriceBps: 0,
      creatorFeeUsdcE6,
      ataRentReimbUsdcE6: 0n,
    })
    .returning({ id: trades.id });
  const sentinel = inserted[0];
  if (!sentinel) throw new Error("Failed to journal the pending SOL wager");

  // Tx 2 — re-quote and execute the pm-AMM leg.
  const plan = await planPmammSwap({
    connection: params.connection,
    config: params.config,
    client,
    marketPda: params.marketPda,
    market: refreshed,
    wallet: params.user.wallet.publicKey,
    relayer: params.relayer.publicKey,
    direction: params.direction,
    amountInRaw: wagerUsdcE6,
    slippageBps: params.slippageBps,
    solUsdE6: params.solUsdE6,
    cardYesPriceBps: params.cardYesPriceBps,
    enforceWagerCaps: true,
    userMaxTxUsdcE6: params.user.userMaxTxUsdcE6,
    usdcEquivalentE6: wagerUsdcE6,
  });
  const driftBps = Math.abs(
    plan.quote.priceBeforeBps - beforePriceBps,
  );
  if (driftBps > SAFETY_LIMITS.DRIFT_CONFIRM_BPS) {
    throw new Error(
      `Price drift ${driftBps} bps exceeds ${SAFETY_LIMITS.DRIFT_CONFIRM_BPS} bps; user confirmation required (Tx 1 already confirmed, retry Tx 2 only)`,
    );
  }

  const tx2 = await sendGuardedTransaction({
    connection: params.connection,
    feePayer: params.relayer.publicKey,
    signers: [params.relayer, params.user.wallet],
    instructions: plan.instructions,
    config: params.config,
    userId: params.user.userId,
    idempotencyKey: `${params.idempotencyKey}:pmamm`,
  });
  if (!tx2.signature) {
    throw new Error("Tx 2 returned no signature");
  }

  await finalizePendingSolWager(params.db, {
    tradeId: sentinel.id,
    marketPda: params.marketPda,
    realSig: tx2.signature,
    sourcePlatform: params.sourcePlatform,
    sourceChatId: params.sourceChatId,
    feeRouterWallet: getFeeRouterPubkey(params.config).toBase58(),
    creatorFeeUsdcE6,
    sharesDeltaRaw: plan.quote.grossOutRaw,
    execPriceBps: plan.quote.estFillPriceBps,
    ataRentReimbUsdcE6: plan.rentReimbUsdcE6,
    quote: plan.quote,
  });

  return {
    tradeId: sentinel.id,
    status: "complete",
    jupiterTxSig: tx1.signature,
    pmAmmTxSig: tx2.signature,
    quote: plan.quote,
    driftBps,
  };
}

async function finalizePendingSolWager(
  db: Database,
  params: {
    tradeId: string;
    marketPda: string;
    realSig: string;
    sourcePlatform: "TELEGRAM" | "DISCORD";
    sourceChatId?: string;
    feeRouterWallet: string;
    creatorFeeUsdcE6: bigint;
    sharesDeltaRaw: bigint;
    execPriceBps: number;
    ataRentReimbUsdcE6: bigint;
    quote: QuoteResult;
  },
): Promise<void> {
  const context = await loadFeeContext(
    db,
    params.marketPda,
    params.sourcePlatform,
    params.sourceChatId,
    params.feeRouterWallet,
  );
  const split = splitCreatorFee({
    creatorFeeUsdcE6: params.creatorFeeUsdcE6,
    lpPositions: context.lpFeePositions,
    adminFeeUnlocked: context.adminFeeUnlocked,
    joinTier: context.joinTier,
    isZeroFeeSwap: false,
  });

  await db.transaction(async (tx) => {
    await tx
      .update(trades)
      .set({
        pmAmmTxSig: params.realSig,
        sharesDeltaRaw: params.sharesDeltaRaw,
        execPriceBps: params.execPriceBps,
        ataRentReimbUsdcE6: params.ataRentReimbUsdcE6,
      })
      .where(eq(trades.id, params.tradeId));

    const ledgerRows = buildFeeLedgerRows(split, {
      tradeId: params.tradeId,
      marketPda: params.marketPda,
      feeRouterWallet: params.feeRouterWallet,
      adminWallet: context.adminWallet,
    });
    await tx.insert(feeLedger).values(ledgerRows);

    // Mirror persistTradeWithFees: exact distinct-trader count after the
    // pending SOL wager is finalized (includes this trade).
    const distinctRows = await tx
      .select({ count: sql<number>`count(distinct ${trades.userId})` })
      .from(trades)
      .where(eq(trades.marketPda, params.marketPda));
    const uniqueTraders = Number(distinctRows[0]?.count ?? 0);

    const marketRows = await tx
      .select()
      .from(markets)
      .where(eq(markets.marketPda, params.marketPda))
      .limit(1);
    const marketRow = marketRows[0];
    if (marketRow) {
      await tx
        .update(markets)
        .set({
          // F4: SOL swaps increment VOLUME only; pool depth is LP liquidity.
          volumeUsdcE6: marketRow.volumeUsdcE6 + params.quote.amountInRaw,
          yesPriceBps: params.quote.priceAfterBps,
          uniqueTraders,
          updatedAt: new Date(),
        })
        .where(eq(markets.marketPda, params.marketPda));
    }

    // Trade = global pool activity: refresh last_activity_at for every
    // syndication so both TG and Discord reprice within the HOT 5s tier.
    await tx
      .update(groupSyndications)
      .set({ isDirty: true, lastActivityAt: new Date() })
      .where(eq(groupSyndications.marketPda, params.marketPda));
  });
}

export interface RecoverPendingSolWagersParams {
  readonly connection: Connection;
  readonly config: AppConfig;
  readonly db: Database;
  readonly relayer: Keypair;
  /** Master KEK, used only to decrypt the user wallet for Tx 2 signing. */
  readonly kek: Uint8Array;
  /**
   * Live SOL→USD price (micro-USD per SOL). When omitted, it is derived from a
   * live Jupiter V2 `/build` quote; if that fails, recovery fails loudly — the
   * code never silently assumes a fixed SOL price.
   */
  readonly getSolUsdE6?: () => Promise<bigint>;
  readonly limit?: number;
}

/** Derive SOL/USD (micro-USD per SOL) from a live Jupiter `/build` quote. */
async function deriveSolUsdE6FromJupiter(
  config: AppConfig,
  taker: PublicKey,
): Promise<bigint> {
  const build = await fetchJupiterBuild({
    inputMint: MAINNET_SOL_MINT,
    outputMint: MAINNET_USDC_MINT,
    amountRaw: 20_000_000n, // 0.02 SOL reference quote
    slippageBps: 1_000,
    takerPubkey: taker.toBase58(),
    apiKey: config.jupiterApiKey,
    maxBytes: 1_200,
  });
  const inAmount = BigInt(build.inAmount);
  const outAmount = BigInt(build.outAmount);
  if (inAmount <= 0n || outAmount <= 0n) {
    throw new Error(
      "Jupiter /build returned a non-positive SOL/USD quote; cannot derive solUsdE6",
    );
  }
  return (outAmount * 1_000_000_000n) / inAmount;
}

function solPendingDirection(
  action: "COMMIT_YES" | "COMMIT_NO" | "BUY_YES" | "BUY_NO" | "SELL_YES" | "SELL_NO",
): SwapDirection {
  switch (action) {
    case "BUY_YES":
      return "usdcToYes";
    case "BUY_NO":
      return "usdcToNo";
    case "SELL_YES":
      return "yesToUsdc";
    case "SELL_NO":
      return "noToUsdc";
    case "COMMIT_YES":
      return "usdcToYes";
    case "COMMIT_NO":
      return "usdcToNo";
  }
}

/**
 * Reconcile `pending:%` SOL wagers by retrying ONLY Tx 2. Tx 1 (Jupiter) is
 * never re-run because the USDC already sits in the user's wallet.
 */
export async function recoverPendingSolWagers(
  params: RecoverPendingSolWagersParams,
): Promise<{ recovered: number; failed: number; pending: number }> {
  const rows = await params.db
    .select()
    .from(trades)
    .where(like(trades.pmAmmTxSig, "pending:%"))
    .limit(params.limit ?? 25);

  // Resolve the live SOL/USD price once, before touching any pending row.
  // A derivation failure aborts loudly rather than assuming a fixed price.
  const solUsdE6 =
    rows.length === 0
      ? 0n
      : params.getSolUsdE6
        ? await params.getSolUsdE6()
        : await deriveSolUsdE6FromJupiter(params.config, params.relayer.publicKey);
  if (rows.length > 0 && solUsdE6 <= 0n) {
    throw new Error("Recovery requires a positive live solUsdE6 quote");
  }

  let recovered = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const userRows = await params.db
        .select()
        .from(users)
        .where(eq(users.id, row.userId))
        .limit(1);
      const user = userRows[0];
      if (
        !user?.encSecretKeyB64 ||
        !user.encIvB64 ||
        !user.encAuthTagB64
      ) {
        failed += 1;
        continue;
      }

      const client = createPmammClient(params.connection);
      const marketKey = new PublicKey(row.marketPda);
      const market = await client.fetchMarket(marketKey);
      if (!market) {
        failed += 1;
        continue;
      }

      await withDecryptedKeypair(
        {
          encSecretKeyB64: user.encSecretKeyB64,
          encIvB64: user.encIvB64,
          encAuthTagB64: user.encAuthTagB64,
        },
        params.kek,
        async (walletKeypair) => {
          const plan = await planPmammSwap({
            connection: params.connection,
            config: params.config,
            client,
            marketPda: row.marketPda,
            market,
            wallet: walletKeypair.publicKey,
            relayer: params.relayer.publicKey,
            direction: solPendingDirection(row.action),
            amountInRaw: row.usdcAmountE6,
            slippageBps: 100,
            solUsdE6,
            enforceWagerCaps: true,
            userMaxTxUsdcE6: user.maxTxUsdcE6,
            usdcEquivalentE6: row.usdcAmountE6,
          });
          const tx2 = await sendGuardedTransaction({
            connection: params.connection,
            feePayer: params.relayer.publicKey,
            signers: [params.relayer, walletKeypair],
            instructions: plan.instructions,
            config: params.config,
            userId: row.userId,
            idempotencyKey: `recover:${row.id}`,
          });
          if (!tx2.signature) {
            throw new Error("Recovery Tx 2 returned no signature");
          }
          await finalizePendingSolWager(params.db, {
            tradeId: row.id,
            marketPda: row.marketPda,
            realSig: tx2.signature,
            sourcePlatform: row.sourcePlatform,
            sourceChatId: row.sourceChatId ?? undefined,
            feeRouterWallet: getFeeRouterPubkey(params.config).toBase58(),
            creatorFeeUsdcE6: row.creatorFeeUsdcE6,
            sharesDeltaRaw: plan.quote.grossOutRaw,
            execPriceBps: plan.quote.estFillPriceBps,
            ataRentReimbUsdcE6: plan.rentReimbUsdcE6,
            quote: plan.quote,
          });
        },
      );
      recovered += 1;
    } catch {
      failed += 1;
    }
  }
  return { recovered, failed, pending: rows.length - recovered - failed };
}
