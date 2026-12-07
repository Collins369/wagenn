/**
 * Phase 2 operator-gated market creation.
 *
 * This module is the ONLY Phase 2 path that may touch authority signing. It
 * delegates to the isolated Phase 1 `authoritySigner.ts` (gated by
 * `AUTHORITY_OPS_ENABLED`) and scrubs the loaded keypair in `finally`.
 *
 * It never reads the relayer key or master custody key.
 */
import { PublicKey, type Connection } from "@solana/web3.js";
import { deriveMarketPda } from "@pm-amm/sdk";
import type { PmAmmClient } from "@pm-amm/sdk";
import { and, eq } from "drizzle-orm";

import {
  DEV_SAFETY_CAPS,
  MARKET_CREATION_MAX_SOL_LAMPORTS,
  MIN_POOL_SEED_USDC_E6,
  PREDICT_PROGRAM_ID,
  type AppConfig,
} from "../config";
import type { Database } from "../db";
import { groupSyndications, lpPositions, markets } from "../db/schema";
import {
  buildInitializeMarketInstruction,
  buildResolveMarketInstruction,
  createPmammClient,
  generateMarketId,
  mapWinningSide,
} from "../core/pmamm";
import {
  computePythCanonicalHash,
  generateShortCode,
  type PriceOperator,
} from "../core/canonical";
import {
  CREATE_USAGE_TEXT,
  PythCreateSpecError,
  SOCIAL_QUOTE_REQUIRED_HINT,
  classifyCreateSpec,
  parsePythCreateSpec,
  parseSocialCreateSpec,
  truncateUtf8,
} from "../core/pythCreateSpec";
import {
  PythFeedUnavailableError,
  resolvePythUsdFeed,
  type PythFeedClient,
} from "../core/pythFeeds";
import { getUserByPlatformIdentity } from "../wallet/manager";
import { logSafeError, safeErrorMessage } from "../core/safeError";
import type { SafeLogger } from "../core/safeError";
import {
  loadAuthorityKeypair,
  sendAuthorityTransaction,
  type AuthorityTransactionResult,
} from "../wallet/authoritySigner";

/** Thrown when authority operations are disabled by configuration. */
export class OperatorDisabledError extends Error {
  constructor(message = "Authority operations are disabled") {
    super(message);
    this.name = "OperatorDisabledError";
  }
}

export interface CreateMarketWithAuthorityParams {
  readonly connection: Connection;
  readonly config: AppConfig;
  readonly marketId: number | bigint;
  readonly endTs: number | bigint;
  readonly name: string;
  readonly initialPriceBps: number;
  readonly idempotencyKey: string;
  readonly client?: PmAmmClient;
  readonly maxSolSpendLamports?: bigint;
  readonly dryRunOnly?: boolean;
}

/**
 * Create a market with the isolated authority key. Refuses (without loading any
 * key) when `AUTHORITY_OPS_ENABLED` is false.
 */
export async function createMarketWithAuthority(
  params: CreateMarketWithAuthorityParams,
): Promise<AuthorityTransactionResult> {
  if (!params.config.authorityOpsEnabled) {
    throw new OperatorDisabledError(
      "Market creation is disabled (AUTHORITY_OPS_ENABLED=false)",
    );
  }

  const client = params.client ?? createPmammClient(params.connection);
  const keypair = loadAuthorityKeypair(params.config);
  try {
    const instruction = await buildInitializeMarketInstruction(client, {
      authority: keypair.publicKey,
      marketId: params.marketId,
      endTs: params.endTs,
      name: params.name,
      initialPriceBps: params.initialPriceBps,
    });

    return await sendAuthorityTransaction({
      connection: params.connection,
      config: params.config,
      authorityOp: "initializeMarket",
      instructions: [instruction],
      feePayer: keypair.publicKey,
      signers: [keypair],
      // Truthful, measured market-creation budget (actual ~33,995,320 lamports
      // incl. Metaplex metadata; 40M adds ~6M headroom). This is an authority-op
      // budget and never relaxes the wager/seed caps.
      maxSolSpendLamports:
        params.maxSolSpendLamports ?? MARKET_CREATION_MAX_SOL_LAMPORTS,
      // Permit the measured market-creation ceiling for THIS op only; the
      // default `sendAuthorityTransaction` ceiling (dev wager cap) is unchanged
      // for every other caller.
      maxAuthoritySolLamports: MARKET_CREATION_MAX_SOL_LAMPORTS,
      idempotencyKey: params.idempotencyKey,
      dryRunOnly: params.dryRunOnly,
    });
  } finally {
    keypair.secretKey.fill(0);
  }
}

// ---------------------------------------------------------------------------
// Phase 3 — operator-gated SOCIAL market resolution
// ---------------------------------------------------------------------------

export interface ResolveMarketWithAuthorityParams {
  readonly connection: Connection;
  readonly config: AppConfig;
  readonly marketPda: string;
  readonly winningSide: "YES" | "NO";
  readonly idempotencyKey: string;
  readonly client?: PmAmmClient;
  readonly maxSolSpendLamports?: bigint;
  readonly dryRunOnly?: boolean;
}

/**
 * Resolve a market on-chain with the isolated authority key. Refuses (without
 * loading any key) when `AUTHORITY_OPS_ENABLED` is false, and scrubs the loaded
 * keypair in `finally`.
 */
export async function resolveMarketWithAuthority(
  params: ResolveMarketWithAuthorityParams,
): Promise<AuthorityTransactionResult> {
  if (!params.config.authorityOpsEnabled) {
    throw new OperatorDisabledError(
      "Market resolution is disabled (AUTHORITY_OPS_ENABLED=false)",
    );
  }

  const client = params.client ?? createPmammClient(params.connection);
  const keypair = loadAuthorityKeypair(params.config);
  try {
    const instruction = await buildResolveMarketInstruction(client, {
      signer: keypair.publicKey,
      market: new PublicKey(params.marketPda),
      side: params.winningSide === "YES" ? "yes" : "no",
    });

    return await sendAuthorityTransaction({
      connection: params.connection,
      config: params.config,
      authorityOp: "resolveMarket",
      instructions: [instruction],
      feePayer: keypair.publicKey,
      signers: [keypair],
      maxSolSpendLamports:
        params.maxSolSpendLamports ?? DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9,
      idempotencyKey: params.idempotencyKey,
      dryRunOnly: params.dryRunOnly,
    });
  } finally {
    keypair.secretKey.fill(0);
  }
}

/** Fail-closed error codes shared by Telegram and Discord `/resolve`. */
export type ResolveSocialMarketErrorCode =
  | "NOT_FOUND"
  | "PRICE_PYTH"
  | "ALREADY_RESOLVED"
  | "UNAUTHORIZED"
  | "OPERATOR_DISABLED"
  | "SIMULATED"
  | "FAILED";

export type ResolveSocialMarketResult =
  | {
      readonly ok: true;
      readonly status: "RESOLVED";
      readonly marketPda: string;
      readonly shortCode: string;
      readonly winningSide: "YES" | "NO";
      readonly signature: string | null;
      readonly resolutionProofUrl: string | null;
    }
  | {
      readonly ok: false;
      readonly code: ResolveSocialMarketErrorCode;
      readonly message: string;
    };

export interface ResolveSocialMarketParams {
  readonly db: Database;
  readonly config: AppConfig;
  readonly connection?: Connection;
  readonly platform: "TELEGRAM" | "DISCORD";
  readonly platformUserId: string | bigint;
  /** Authoritative operator allowlist (already resolved from config). */
  readonly operatorIds: readonly string[];
  readonly shortCode: string;
  readonly winningSide: "YES" | "NO";
  /** Override the default `resolve:<marketPda>` idempotency key. */
  readonly idempotencyKey?: string;
  readonly client?: PmAmmClient;
  readonly dryRunOnly?: boolean;
  /**
   * Phase 9: fired (fire-and-forget) after a *real* successful resolve so the
   * caller can kick off automatic winner payout without delaying the reply.
   */
  readonly onResolved?: (event: {
    marketPda: string;
    shortCode: string;
    winningSide: "YES" | "NO";
  }) => void | Promise<void>;
  /** Test seam: replace the on-chain authority resolve (defaults to real). */
  readonly resolveAuthority?: (
    params: Parameters<typeof resolveMarketWithAuthority>[0],
  ) => Promise<AuthorityTransactionResult>;
}

/** Mark the market RESOLVED and dirty every syndication for a terminal flush. */
async function reconcileSocialMarket(
  db: Database,
  marketPda: string,
  winningSide: "YES" | "NO",
  resolutionProofUrl: string | null,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .update(markets)
      .set({
        status: "RESOLVED",
        winningSide,
        ...(resolutionProofUrl ? { resolutionProofUrl } : {}),
        updatedAt: new Date(),
      })
      .where(eq(markets.marketPda, marketPda));
    await tx
      .update(groupSyndications)
      .set({ isDirty: true, lastActivityAt: new Date() })
      .where(eq(groupSyndications.marketPda, marketPda));
  });
}

/**
 * Shared `/resolve <code> YES|NO` implementation for Telegram and Discord,
 * failing closed in this order:
 *   1. market not found            → NOT_FOUND
 *   2. non-SOCIAL market           → PRICE_PYTH
 *   3. already resolved            → ALREADY_RESOLVED
 *   4. caller not an operator and not the resolver wallet → UNAUTHORIZED
 *   5. authority ops disabled      → OPERATOR_DISABLED
 *   6. on-chain already resolved   → reconcile + ALREADY_RESOLVED
 *   7. resolve on-chain, then update DB + mark syndications dirty.
 */
export async function resolveSocialMarket(
  params: ResolveSocialMarketParams,
): Promise<ResolveSocialMarketResult> {
  const marketRows = await params.db
    .select()
    .from(markets)
    .where(eq(markets.shortCode, params.shortCode))
    .limit(1);
  const market = marketRows[0];
  if (!market) {
    return {
      ok: false,
      code: "NOT_FOUND",
      message: `Unknown market ${params.shortCode}.`,
    };
  }
  if (market.marketType !== "SOCIAL") {
    return {
      ok: false,
      code: "PRICE_PYTH",
      message: `${market.shortCode} is a PRICE_PYTH market and resolves automatically via Pyth.`,
    };
  }
  if (market.winningSide != null || market.status === "RESOLVED") {
    return {
      ok: false,
      code: "ALREADY_RESOLVED",
      message: `${market.shortCode} is already resolved${
        market.winningSide ? ` (${market.winningSide})` : ""
      }.`,
    };
  }

  // Authorization: configured operator OR the market's resolver wallet.
  let caller = null;
  try {
    caller = await getUserByPlatformIdentity(params.db, {
      platform: params.platform,
      platformUserId: params.platformUserId,
    });
  } catch {
    caller = null;
  }
  const callerId = String(params.platformUserId);
  const isOperator = params.operatorIds
    .map((value) => String(value))
    .includes(callerId);
  const isResolverWallet = Boolean(
    caller?.walletPubkey &&
      market.resolverWallet &&
      caller.walletPubkey === market.resolverWallet,
  );
  if (!isOperator && !isResolverWallet) {
    return {
      ok: false,
      code: "UNAUTHORIZED",
      message: "You are not authorized to resolve this market.",
    };
  }

  if (!params.config.authorityOpsEnabled) {
    return {
      ok: false,
      code: "OPERATOR_DISABLED",
      message: "Market resolution is disabled (AUTHORITY_OPS_ENABLED=false).",
    };
  }

  // Optional on-chain idempotency check: reconcile if already resolved.
  if (params.connection) {
    try {
      const client = params.client ?? createPmammClient(params.connection);
      const account = await client.fetchMarket(
        new PublicKey(market.marketPda),
      );
      const existingSide = account
        ? mapWinningSide(account.winningSide)
        : null;
      if (existingSide) {
        await reconcileSocialMarket(
          params.db,
          market.marketPda,
          existingSide,
          null,
        );
        return {
          ok: false,
          code: "ALREADY_RESOLVED",
          message: `${market.shortCode} is already resolved on-chain (${existingSide}).`,
        };
      }
    } catch {
      // Non-fatal: if the on-chain lookup fails we still attempt resolution.
    }
  }

  if (!params.connection) {
    return {
      ok: false,
      code: "FAILED",
      message: "Resolution requires a live connection.",
    };
  }

  let result: AuthorityTransactionResult;
  try {
    const resolveAuthority =
      params.resolveAuthority ?? resolveMarketWithAuthority;
    result = await resolveAuthority({
      connection: params.connection,
      config: params.config,
      marketPda: market.marketPda,
      winningSide: params.winningSide,
      idempotencyKey:
        params.idempotencyKey ?? `resolve:${market.marketPda}`,
      client: params.client,
      dryRunOnly: params.dryRunOnly,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "resolution failed";
    return { ok: false, code: "FAILED", message: message.slice(0, 220) };
  }

  // Dry-run / simulation guard: ONLY persist RESOLVED when the on-chain resolve
  // actually executed (`sent === true` AND a real signature). A `$0` simulation
  // must never mutate Postgres.
  if (result.sent !== true || !result.signature) {
    return {
      ok: false,
      code: "SIMULATED",
      message:
        "Resolution was simulated only (live trading disabled); nothing was broadcast or written.",
    };
  }

  const resolutionProofUrl = `https://solscan.io/tx/${result.signature}`;
  await reconcileSocialMarket(
    params.db,
    market.marketPda,
    params.winningSide,
    resolutionProofUrl,
  );

  // Phase 9: fire-and-forget auto-payout trigger; never delays or breaks the
  // `/resolve` reply, and never lets a hook error escape.
  if (params.onResolved) {
    const event = {
      marketPda: market.marketPda,
      shortCode: market.shortCode,
      winningSide: params.winningSide,
    };
    void Promise.resolve()
      .then(() => params.onResolved!(event))
      .catch(() => undefined);
  }

  return {
    ok: true,
    status: "RESOLVED",
    marketPda: market.marketPda,
    shortCode: market.shortCode,
    winningSide: params.winningSide,
    signature: result.signature,
    resolutionProofUrl,
  };
}

// ---------------------------------------------------------------------------
// Phase 7 — shared PRICE_PYTH create orchestration (discovery + persistence)
// ---------------------------------------------------------------------------

export type CreatePythMarketErrorCode =
  | "INVALID_SPEC"
  | "INVALID_STRIKE"
  | "INVALID_DATE"
  | "INVALID_DURATION"
  | "INVALID_EXPIRY"
  | "INVALID_QUESTION"
  | "SOCIAL_QUOTE_REQUIRED"
  | "INVALID_POOL"
  | "INVALID_TICKER"
  | "NO_ACTIVE_FEED"
  | "AMBIGUOUS_FEED"
  | "DISCOVERY_UNAVAILABLE"
  | "SEED_WALLET_REQUIRED"
  | "SEED_BELOW_MIN"
  | "SEED_EXCEEDS_CAP"
  | "SEED_EXCEEDS_USER_CAP"
  | "INSUFFICIENT_USDC"
  | "OPERATOR_DISABLED"
  | "SIMULATED"
  | "FAILED";

/** Phase 13 — injected create-time pool seed executor (shares the Co-Host deposit path). */
export interface SeedLiquidityRequest {
  readonly userId: string;
  readonly marketPda: string;
  readonly shortCode: string;
  readonly chatId: string;
  readonly amountUsdcE6: bigint;
  readonly idempotencyKey: string;
}

export type SeedLiquidityExecutionResult = {
  readonly executed: boolean;
  readonly signature?: string | null;
  readonly reason?: string;
};

export type SeedLiquidityExecutor = (
  request: SeedLiquidityRequest,
) => Promise<SeedLiquidityExecutionResult>;

/** Phase 13 — outcome of the post-create seed attempt. */
export interface PoolSeedOutcome {
  readonly executed: boolean;
  readonly signature?: string | null;
  readonly amountUsdcE6?: bigint;
  readonly reason?: string;
  /** Set when the on-chain seed succeeded but the `lp_positions` row is missing. */
  readonly warning?: string;
}

export type CreatePythMarketResult =
  | {
      readonly ok: true;
      readonly existing: boolean;
      readonly marketPda: string;
      readonly shortCode: string;
      readonly signature: string | null;
      readonly feedId: string;
      readonly asset: string;
      readonly operator: PriceOperator;
      readonly strikePriceE6: bigint;
      readonly expiryTs: bigint;
      readonly question: string;
      readonly seed?: PoolSeedOutcome;
    }
  | {
      readonly ok: false;
      readonly code: CreatePythMarketErrorCode;
      readonly message: string;
    };

export interface CreatePythMarketFromSpecParams {
  readonly db: Database;
  readonly config: AppConfig;
  readonly connection: Connection;
  readonly raw: string;
  readonly platform: "TELEGRAM" | "DISCORD";
  readonly platformUserId: string | bigint;
  readonly chatId: string;
  readonly chatTitle?: string | null;
  readonly idempotencyKey: string;
  readonly creatorUserId?: string | null;
  /** Test/advanced injection: pm-AMM client for the on-chain create. */
  readonly client?: PmAmmClient;
  /** Test/advanced injection: Pyth discovery client (defaults to Hermes). */
  readonly feedClient?: PythFeedClient;
  /** Injected current time (Unix seconds) for deterministic discovery tests. */
  readonly nowSecs?: number;
  readonly dryRunOnly?: boolean;
  /** Test/advanced injection: on-chain create implementation. */
  readonly createMarketFn?: (
    params: CreateMarketWithAuthorityParams,
  ) => Promise<AuthorityTransactionResult>;
  /** Test/advanced injection: deterministic market id. */
  readonly marketIdFactory?: () => number;
  /** Phase 13: create-time pool seed executor (index wires the shared depositor). */
  readonly seedLiquidity?: SeedLiquidityExecutor;
  /** Phase 13: read the creator's live USDC ATA balance (null ⇒ treated as 0). */
  readonly readUsdcBalance?: (owner: string) => Promise<bigint | null>;
  /** Phase 15: optional structured logger for seed/syndication failures. */
  readonly logger?: SafeLogger;
}

/** Upsert the target group/chat syndication for a market (race-safe). */
async function upsertPythSyndication(params: {
  db: Database;
  marketPda: string;
  platform: "TELEGRAM" | "DISCORD";
  chatId: string;
  chatTitle?: string | null;
  joinTier: "ORIGIN" | "MIRROR";
  logger?: SafeLogger;
}): Promise<void> {
  const chatTitle = params.chatTitle ?? null;
  try {
    await params.db
      .insert(groupSyndications)
      .values({
        marketPda: params.marketPda,
        platform: params.platform,
        chatId: params.chatId,
        chatTitle,
        joinTier: params.joinTier,
        isDirty: true,
      })
      .onConflictDoUpdate({
        target: [
          groupSyndications.marketPda,
          groupSyndications.platform,
          groupSyndications.chatId,
        ],
        set: {
          chatTitle,
          lastActivityAt: new Date(),
          isDirty: true,
        },
      });
  } catch (error) {
    // Syndication upsert is best-effort: a transient DB error must not turn an
    // already-created market into a reported failure — but it must be visible.
    logSafeError(params.logger, "authorityOps: syndication upsert failed", error, {
      marketPda: params.marketPda,
      platform: params.platform,
      chatId: params.chatId,
    });
  }
}

/**
 * Format micro-USDC as `$X.XX` for create/seed error messages (integer-safe).
 */
function formatPoolUsdc(e6: bigint): string {
  const whole = e6 / 1_000_000n;
  const cents = (e6 % 1_000_000n) / 10_000n;
  return `$${whole.toString()}.${cents.toString().padStart(2, "0")}`;
}

type PoolSeedPreflightResult =
  | { readonly ok: true; readonly creatorUserId: string }
  | {
      readonly ok: false;
      readonly code: CreatePythMarketErrorCode;
      readonly message: string;
    };

/**
 * Phase 13 — deterministic pool-seed pre-flight. Runs BEFORE any on-chain create
 * or DB write, so a rejected seed produces zero create/seed transactions and
 * zero rows. Enforces $2–$10 regardless of dev-cap mode, the creator's per-tx
 * cap, and the live USDC ATA balance.
 */
async function runPoolSeedPreflight(params: {
  db: Database;
  platform: "TELEGRAM" | "DISCORD";
  platformUserId: string | bigint;
  poolUsdcE6: bigint;
  readUsdcBalance?: (owner: string) => Promise<bigint | null>;
}): Promise<PoolSeedPreflightResult> {
  const creator = await getUserByPlatformIdentity(params.db, {
    platform: params.platform,
    platformUserId: params.platformUserId,
  }).catch(() => null);

  if (
    !creator ||
    !creator.walletPubkey ||
    !creator.encSecretKeyB64 ||
    !creator.encIvB64 ||
    !creator.encAuthTagB64
  ) {
    return {
      ok: false,
      code: "SEED_WALLET_REQUIRED",
      message:
        "Open /wallet in DM to create or import a wallet before seeding a pool.",
    };
  }

  if (params.poolUsdcE6 < MIN_POOL_SEED_USDC_E6) {
    return {
      ok: false,
      code: "SEED_BELOW_MIN",
      message: `Pool seed must be at least ${formatPoolUsdc(
        MIN_POOL_SEED_USDC_E6,
      )} USDC.`,
    };
  }
  if (params.poolUsdcE6 > DEV_SAFETY_CAPS.MAX_SEED_USDC_E6) {
    return {
      ok: false,
      code: "SEED_EXCEEDS_CAP",
      message: `Pool seed exceeds the ${formatPoolUsdc(
        DEV_SAFETY_CAPS.MAX_SEED_USDC_E6,
      )} USDC maximum.`,
    };
  }
  if (params.poolUsdcE6 > creator.maxTxUsdcE6) {
    return {
      ok: false,
      code: "SEED_EXCEEDS_USER_CAP",
      message: `Pool seed exceeds your per-transaction cap (${formatPoolUsdc(
        creator.maxTxUsdcE6,
      )}).`,
    };
  }

  let balance = 0n;
  try {
    balance = (await params.readUsdcBalance?.(creator.walletPubkey)) ?? 0n;
  } catch {
    balance = 0n;
  }
  if (balance < params.poolUsdcE6) {
    return {
      ok: false,
      code: "INSUFFICIENT_USDC",
      message: `Insufficient USDC — need ${formatPoolUsdc(
        params.poolUsdcE6,
      )}, balance is ${formatPoolUsdc(balance)}.`,
    };
  }

  return { ok: true, creatorUserId: creator.id };
}

/**
 * Phase 13 — run the injected seed and verify the `lp_positions` ledger row.
 * Never throws: a seed failure is returned as `executed: false` so the caller
 * keeps the already-created market/card.
 */
async function runPoolSeed(params: {
  db: Database;
  seedLiquidity: SeedLiquidityExecutor;
  marketPda: string;
  shortCode: string;
  userId: string;
  chatId: string;
  amountUsdcE6: bigint;
  logger?: SafeLogger;
}): Promise<PoolSeedOutcome> {
  let result: SeedLiquidityExecutionResult;
  try {
    result = await params.seedLiquidity({
      userId: params.userId,
      marketPda: params.marketPda,
      shortCode: params.shortCode,
      chatId: params.chatId,
      amountUsdcE6: params.amountUsdcE6,
      idempotencyKey: `seed:${params.marketPda}`,
    });
  } catch (error) {
    logSafeError(params.logger, "authorityOps: pool seed failed", error, {
      marketPda: params.marketPda,
      userId: params.userId,
    });
    // Redacted, bounded reason: never leak the raw RPC/DB error text.
    return { executed: false, reason: safeErrorMessage(error) };
  }

  if (!result.executed || !result.signature) {
    return {
      executed: false,
      signature: result.signature ?? null,
      reason: result.reason ?? "Pool seed was not broadcast",
    };
  }

  // `executeDepositLiquidity` swallows DB ledger errors; verify the row here.
  let warning: string | undefined;
  try {
    const rows = await params.db
      .select()
      .from(lpPositions)
      .where(
        and(
          eq(lpPositions.marketPda, params.marketPda),
          eq(lpPositions.userId, params.userId),
        ),
      )
      .limit(1);
    const row = rows[0];
    if (!row || row.withdrawn) {
      warning =
        "LP position was not recorded in the ledger; the pool may show unfunded.";
    }
  } catch {
    warning = "Could not verify the LP ledger row; pool depth may be stale.";
  }

  return {
    executed: true,
    signature: result.signature,
    amountUsdcE6: params.amountUsdcE6,
    ...(warning ? { warning } : {}),
  };
}

/**
 * Shared Telegram + Discord `/create PRICE_PYTH ...` implementation.
 *
 *   1. parse the spec (ticker/strike/date),
 *   2. resolve an active Pyth USD feed (static or Hermes discovery),
 *   3. compute the canonical hash (stable across `xrp`/`$XRP`),
 *   4. dedup by `markets.canonical_hash` BEFORE any on-chain create,
 *   5. otherwise create on-chain via the isolated authority signer,
 *   6. persist `markets` + upsert `group_syndications` ONLY when the create
 *      actually executed (`sent === true` AND a real signature). A simulated /
 *      dry-run create writes NOTHING and returns `SIMULATED`.
 *
 * `OperatorDisabledError` is intentionally propagated unchanged so existing bot
 * handlers keep their established disabled-path replies.
 */
export async function createPythMarketFromSpec(
  params: CreatePythMarketFromSpecParams,
): Promise<CreatePythMarketResult> {
  // 1) Parse.
  let spec;
  try {
    spec = parsePythCreateSpec(params.raw, { nowSecs: params.nowSecs });
  } catch (error) {
    if (error instanceof PythCreateSpecError) {
      return { ok: false, code: error.code, message: error.message };
    }
    if (
      error instanceof PythFeedUnavailableError &&
      error.code === "INVALID_TICKER"
    ) {
      return { ok: false, code: "INVALID_TICKER", message: error.message };
    }
    return {
      ok: false,
      code: "INVALID_SPEC",
      message: "Invalid market specification.",
    };
  }

  // 2) Resolve the feed (fast path or discovery).
  let feed;
  try {
    feed = await resolvePythUsdFeed(spec.asset, {
      client: params.feedClient,
      nowSecs: params.nowSecs,
    });
  } catch (error) {
    if (error instanceof PythFeedUnavailableError) {
      return { ok: false, code: error.code, message: error.message };
    }
    return {
      ok: false,
      code: "DISCOVERY_UNAVAILABLE",
      message: "Pyth feed lookup is temporarily unavailable; try again.",
    };
  }

  // 3) Canonical hash (asset + feed id + operator + strike + expiry).
  const canonicalHash = computePythCanonicalHash({
    asset: feed.base,
    pythFeedId: feed.feedId,
    operator: spec.operator,
    strikePriceE6: spec.strikePriceE6,
    expiryTs: spec.expiryTs,
  });

  // 4) Dedup BEFORE on-chain create.
  try {
    const existingRows = await params.db
      .select()
      .from(markets)
      .where(eq(markets.canonicalHash, canonicalHash))
      .limit(1);
    const existing = existingRows[0];
    if (existing) {
      await upsertPythSyndication({
        db: params.db,
        marketPda: existing.marketPda,
        platform: params.platform,
        chatId: params.chatId,
        chatTitle: params.chatTitle,
        joinTier: "MIRROR",
        logger: params.logger,
      });
      return {
        ok: true,
        existing: true,
        marketPda: existing.marketPda,
        shortCode: existing.shortCode,
        signature: null,
        feedId: feed.feedId,
        asset: feed.base,
        operator: spec.operator,
        strikePriceE6: spec.strikePriceE6,
        expiryTs: spec.expiryTs,
        question: spec.question,
        ...(spec.poolUsdcE6 != null
          ? { seed: { executed: false, reason: "EXISTING_MARKET" } }
          : {}),
      };
    }
  } catch {
    return {
      ok: false,
      code: "FAILED",
      message: "Market creation is unavailable right now.",
    };
  }

  // 4b) Phase 13 pre-flight: a seeded create must be fully fundable BEFORE any
  // on-chain create. A deterministic failure here writes nothing.
  let seedPreflight: { creatorUserId: string } | null = null;
  if (spec.poolUsdcE6 != null) {
    const preflight = await runPoolSeedPreflight({
      db: params.db,
      platform: params.platform,
      platformUserId: params.platformUserId,
      poolUsdcE6: spec.poolUsdcE6,
      readUsdcBalance: params.readUsdcBalance,
    });
    if (!preflight.ok) {
      return { ok: false, code: preflight.code, message: preflight.message };
    }
    seedPreflight = { creatorUserId: preflight.creatorUserId };
  }

  // 5) On-chain create with the isolated authority signer.
  const marketId = params.marketIdFactory?.() ?? generateMarketId();
  const marketPda = deriveMarketPda(
    new PublicKey(PREDICT_PROGRAM_ID),
    marketId,
  ).toBase58();
  const shortCode = generateShortCode();
  const createFn = params.createMarketFn ?? createMarketWithAuthority;

  let result: AuthorityTransactionResult;
  try {
    result = await createFn({
      connection: params.connection,
      config: params.config,
      marketId,
      endTs: spec.expiryTs,
      name: spec.question.slice(0, 32),
      initialPriceBps: 5_000,
      idempotencyKey: params.idempotencyKey,
      client: params.client,
      dryRunOnly: params.dryRunOnly,
    });
  } catch (error) {
    if (error instanceof OperatorDisabledError) throw error;
    const message = error instanceof Error ? error.message : "creation failed";
    return { ok: false, code: "FAILED", message: message.slice(0, 220) };
  }

  // 6) Persistence gate: only a real send with a signature may write Postgres.
  if (result.sent !== true || !result.signature) {
    return {
      ok: false,
      code: "SIMULATED",
      message: "Market creation simulated; no market was persisted.",
    };
  }

  let persistedMarketPda = marketPda;
  let persistedShortCode = shortCode;
  let wasExisting = false;
  try {
    const inserted = await params.db
      .insert(markets)
      .values({
        marketPda,
        shortCode,
        canonicalHash,
        marketType: "PRICE_PYTH",
        question: spec.question,
        pythFeedId: feed.feedId,
        priceOperator: spec.operator,
        strikePriceE6: spec.strikePriceE6,
        expiryTs: spec.expiryTs,
        creatorUserId:
          seedPreflight?.creatorUserId ?? params.creatorUserId ?? null,
        status: "FUNDING",
        targetUsdcE6: 0n,
        poolUsdcE6: 0n,
      })
      .onConflictDoNothing({ target: markets.canonicalHash })
      .returning({
        marketPda: markets.marketPda,
        shortCode: markets.shortCode,
      });

    if (inserted[0]) {
      persistedMarketPda = inserted[0].marketPda;
      persistedShortCode = inserted[0].shortCode;
    } else {
      // Race backstop: another request won the canonical-hash insert.
      const conflicted = await params.db
        .select()
        .from(markets)
        .where(eq(markets.canonicalHash, canonicalHash))
        .limit(1);
      if (!conflicted[0]) {
        return {
          ok: false,
          code: "FAILED",
          message: "Market creation is unavailable right now.",
        };
      }
      persistedMarketPda = conflicted[0].marketPda;
      persistedShortCode = conflicted[0].shortCode;
      wasExisting = true;
    }
  } catch {
    // The on-chain market exists but we could not persist it. Do NOT claim
    // success; surface a failure the operator can reconcile.
    return {
      ok: false,
      code: "FAILED",
      message:
        "Market was created on-chain but could not be recorded; contact an operator.",
    };
  }

  await upsertPythSyndication({
    db: params.db,
    marketPda: persistedMarketPda,
    platform: params.platform,
    chatId: params.chatId,
    chatTitle: params.chatTitle,
    joinTier: wasExisting ? "MIRROR" : "ORIGIN",
    logger: params.logger,
  });

  // 7) Phase 13 create-then-seed: only after a real create + persistence. A seed
  // failure keeps the market/card; it never throws away a created market.
  let seed: PoolSeedOutcome | undefined;
  if (spec.poolUsdcE6 != null) {
    if (wasExisting || !seedPreflight || !params.seedLiquidity) {
      seed = { executed: false, reason: "EXISTING_MARKET" };
    } else {
      seed = await runPoolSeed({
        db: params.db,
        seedLiquidity: params.seedLiquidity,
        marketPda: persistedMarketPda,
        shortCode: persistedShortCode,
        userId: seedPreflight.creatorUserId,
        chatId: params.chatId,
        amountUsdcE6: spec.poolUsdcE6,
        logger: params.logger,
      });
    }
  }

  return {
    ok: true,
    existing: wasExisting,
    marketPda: persistedMarketPda,
    shortCode: persistedShortCode,
    signature: result.signature,
    feedId: feed.feedId,
    asset: feed.base,
    operator: spec.operator,
    strikePriceE6: spec.strikePriceE6,
    expiryTs: spec.expiryTs,
    question: spec.question,
    ...(seed ? { seed } : {}),
  };
}

// ---------------------------------------------------------------------------
// Phase 10 — SOCIAL create orchestration + unified `/create` dispatcher
// ---------------------------------------------------------------------------

export interface CreateSocialMarketSuccess {
  readonly ok: true;
  readonly existing: false;
  readonly marketType: "SOCIAL";
  readonly marketPda: string;
  readonly shortCode: string;
  readonly signature: string;
  readonly question: string;
  readonly expiryTs: bigint;
  readonly resolverHandle: string;
  readonly seed?: PoolSeedOutcome;
}

export type CreateSocialMarketResult =
  | CreateSocialMarketSuccess
  | {
      readonly ok: false;
      readonly code: CreatePythMarketErrorCode;
      readonly message: string;
    };

/** Unified `/create` result: PRICE_PYTH (legacy or natural) or SOCIAL. */
export type CreateMarketResult = CreatePythMarketResult | CreateSocialMarketResult;

/** Both create flows share the same injected params shape. */
export type CreateMarketFromSpecParams = CreatePythMarketFromSpecParams;

/**
 * Shared Telegram + Discord `/create` dispatcher (Phase 10).
 *
 * Routes with zero ambiguity via `classifyCreateSpec`:
 *   - SOCIAL → on-chain create + DB persistence (`createSocialMarketFromSpec`)
 *   - PRICE_PYTH (legacy or natural) → existing `createPythMarketFromSpec`
 *   - unquoted social-like → explicit "quote the question" hint
 *   - anything else → the combined usage text
 */
export async function createMarketFromSpec(
  params: CreateMarketFromSpecParams,
): Promise<CreateMarketResult> {
  const kind = classifyCreateSpec(params.raw);
  switch (kind) {
    case "SOCIAL":
      return createSocialMarketFromSpec(params);
    case "PRICE_PYTH":
      return createPythMarketFromSpec(params);
    case "INVALID_SOCIAL_LIKE":
      return {
        ok: false,
        code: "SOCIAL_QUOTE_REQUIRED",
        message: SOCIAL_QUOTE_REQUIRED_HINT,
      };
    default:
      return { ok: false, code: "INVALID_SPEC", message: CREATE_USAGE_TEXT };
  }
}

/**
 * Create a SOCIAL market end-to-end: parse → on-chain create with the isolated
 * authority signer → persist `markets` + `group_syndications`.
 *
 * Persistence is gated on a REAL send (`sent === true` AND a signature); a
 * simulation/dry-run writes NOTHING and returns `SIMULATED`. SOCIAL is not
 * deduped (`canonicalHash: null`) — every create gets a fresh market/short code.
 */
export async function createSocialMarketFromSpec(
  params: CreateMarketFromSpecParams,
): Promise<CreateSocialMarketResult> {
  // Capture `now` once and reuse it for parsing + the sanity guard.
  const nowSecs = params.nowSecs ?? Math.floor(Date.now() / 1000);

  // 1) Parse (quote-led only).
  let spec;
  try {
    spec = parseSocialCreateSpec(params.raw, { nowSecs });
  } catch (error) {
    if (error instanceof PythCreateSpecError) {
      return { ok: false, code: error.code, message: error.message };
    }
    return {
      ok: false,
      code: "INVALID_SPEC",
      message: "Invalid market specification.",
    };
  }

  // 2) Resolve creator metadata via the platform identity helper.
  const creator = await getUserByPlatformIdentity(params.db, {
    platform: params.platform,
    platformUserId: params.platformUserId,
  }).catch(() => null);
  const creatorUserId = creator?.id ?? params.creatorUserId ?? null;
  const resolverWallet = creator?.walletPubkey ?? null;
  const resolverHandle = creator?.username ?? "operator";

  // 2b) Phase 13 pre-flight for a seeded SOCIAL create (before any create/write).
  let seedPreflight: { creatorUserId: string } | null = null;
  if (spec.poolUsdcE6 != null) {
    const preflight = await runPoolSeedPreflight({
      db: params.db,
      platform: params.platform,
      platformUserId: params.platformUserId,
      poolUsdcE6: spec.poolUsdcE6,
      readUsdcBalance: params.readUsdcBalance,
    });
    if (!preflight.ok) {
      return { ok: false, code: preflight.code, message: preflight.message };
    }
    seedPreflight = { creatorUserId: preflight.creatorUserId };
  }

  // 3) Derive the on-chain identity.
  const marketId = params.marketIdFactory?.() ?? generateMarketId();
  const marketPda = deriveMarketPda(
    new PublicKey(PREDICT_PROGRAM_ID),
    marketId,
  ).toBase58();
  const shortCode = generateShortCode();
  // UTF-8 byte-safe on-chain name; the DB keeps the full question.
  const name = truncateUtf8(spec.question, 32);

  // 4) On-chain create with the isolated authority signer.
  const createFn = params.createMarketFn ?? createMarketWithAuthority;
  let result: AuthorityTransactionResult;
  try {
    result = await createFn({
      connection: params.connection,
      config: params.config,
      marketId,
      endTs: spec.expiryTs,
      name,
      initialPriceBps: 5_000,
      idempotencyKey: params.idempotencyKey,
      client: params.client,
      dryRunOnly: params.dryRunOnly,
    });
  } catch (error) {
    if (error instanceof OperatorDisabledError) throw error;
    const message = error instanceof Error ? error.message : "creation failed";
    return { ok: false, code: "FAILED", message: message.slice(0, 220) };
  }

  // 5) Simulation guard: only a real send with a signature may write Postgres.
  const signature = result.signature;
  if (result.sent !== true || !signature) {
    return {
      ok: false,
      code: "SIMULATED",
      message: "Market creation simulated; no market was persisted.",
    };
  }

  // 6) Persist the SOCIAL market (never deduped).
  let insertedMarketPda = marketPda;
  let insertedShortCode = shortCode;
  try {
    const inserted = await params.db
      .insert(markets)
      .values({
        marketPda,
        shortCode,
        canonicalHash: null,
        marketType: "SOCIAL",
        question: spec.question,
        pythFeedId: null,
        priceOperator: null,
        strikePriceE6: null,
        expiryTs: spec.expiryTs,
        resolverWallet,
        resolverHandle,
        creatorUserId,
        status: "FUNDING",
        targetUsdcE6: 0n,
        poolUsdcE6: 0n,
      })
      .onConflictDoNothing({ target: markets.marketPda })
      .returning({
        marketPda: markets.marketPda,
        shortCode: markets.shortCode,
      });

    if (!inserted[0]) {
      // A missing returned row is a failure, never a false success.
      return {
        ok: false,
        code: "FAILED",
        message:
          "Market was created on-chain but could not be recorded; contact an operator.",
      };
    }
    insertedMarketPda = inserted[0].marketPda;
    insertedShortCode = inserted[0].shortCode;
  } catch {
    // The on-chain market exists but we could not persist it. Do NOT claim
    // success; surface a failure the operator can reconcile.
    return {
      ok: false,
      code: "FAILED",
      message:
        "Market was created on-chain but could not be recorded; contact an operator.",
    };
  }

  // 7) Upsert the origin syndication ("MIRROR" only if it somehow pre-exists).
  let joinTier: "ORIGIN" | "MIRROR" = "ORIGIN";
  try {
    const existing = await params.db
      .select()
      .from(groupSyndications)
      .where(
        and(
          eq(groupSyndications.marketPda, insertedMarketPda),
          eq(groupSyndications.platform, params.platform),
          eq(groupSyndications.chatId, params.chatId),
        ),
      )
      .limit(1);
    if (
      existing.some(
        (row) =>
          row.marketPda === insertedMarketPda &&
          row.platform === params.platform &&
          row.chatId === params.chatId,
      )
    ) {
      joinTier = "MIRROR";
    }
  } catch {
    // Non-fatal: default to ORIGIN.
  }
  await upsertPythSyndication({
    db: params.db,
    marketPda: insertedMarketPda,
    platform: params.platform,
    chatId: params.chatId,
    chatTitle: params.chatTitle,
    joinTier,
    logger: params.logger,
  });

  // 8) Phase 13 create-then-seed (SOCIAL is never deduped, so always fresh).
  let seed: PoolSeedOutcome | undefined;
  if (spec.poolUsdcE6 != null) {
    const seedUserId = seedPreflight?.creatorUserId ?? creatorUserId;
    if (!seedUserId || !params.seedLiquidity) {
      seed = { executed: false, reason: "SEED_UNAVAILABLE" };
    } else {
      seed = await runPoolSeed({
        db: params.db,
        seedLiquidity: params.seedLiquidity,
        marketPda: insertedMarketPda,
        shortCode: insertedShortCode,
        userId: seedUserId,
        chatId: params.chatId,
        amountUsdcE6: spec.poolUsdcE6,
        logger: params.logger,
      });
    }
  }

  return {
    ok: true,
    existing: false,
    marketType: "SOCIAL",
    marketPda: insertedMarketPda,
    shortCode: insertedShortCode,
    signature,
    question: spec.question,
    expiryTs: spec.expiryTs,
    resolverHandle,
    ...(seed ? { seed } : {}),
  };
}
