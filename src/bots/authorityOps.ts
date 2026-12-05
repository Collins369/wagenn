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
import type { PmAmmClient } from "@pm-amm/sdk";
import { eq } from "drizzle-orm";

import {
  DEV_SAFETY_CAPS,
  MARKET_CREATION_MAX_SOL_LAMPORTS,
  type AppConfig,
} from "../config";
import type { Database } from "../db";
import { groupSyndications, markets } from "../db/schema";
import {
  buildInitializeMarketInstruction,
  buildResolveMarketInstruction,
  createPmammClient,
  mapWinningSide,
} from "../core/pmamm";
import { getUserByPlatformIdentity } from "../wallet/manager";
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
    result = await resolveMarketWithAuthority({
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
