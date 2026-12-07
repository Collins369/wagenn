/**
 * Phase 9 — shared, idempotent winner-payout service.
 *
 * Both the automatic post-resolution path (`autoClaimResolvedMarket`) and the
 * DM `/portfolio` fail-safe claim tap (`claimUserMarketWinnings` with
 * `source: "manual"`) funnel through this module so that:
 *   - at most ONE guarded claim transaction is in flight per
 *     `(marketPda, userId)` at a time (in-process coalescing);
 *   - a zero winning balance is a pure read — no decrypt, no sign, no send;
 *   - `LIVE_TRADING_ENABLED=false` returns before any decrypt/sign/send;
 *   - a successful claim appends an idempotent `" | claim: <solscan>"` proof
 *     segment using the existing parser format.
 *
 * This module must NOT import bots or the Pyth resolver (keeps it key-free and
 * free of import cycles). All cross-component behaviour is injected.
 *
 * Winning-balance → payout units: PREDICT outcome tokens are 6-decimal and
 * redeem 1:1 for USDC, so the raw winning-ATA balance (as returned by
 * `getTokenAccountBalance().value.amount`) is already the payout in micro-USDC.
 * This matches `scripts/claim-payout.ts`, which passes `amount: balance`
 * straight into `buildClaimWinningsInstruction`.
 */
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
} from "@solana/web3.js";
import type { LpPositionAccount, MarketAccount, PmAmmClient } from "@pm-amm/sdk";
import { and, eq, isNotNull, sql } from "drizzle-orm";

import { MAINNET_USDC_MINT, type AppConfig } from "../config";
import type { Database } from "../db";
import {
  groupSyndications,
  lpPositions,
  markets,
  trades,
  users,
} from "../db/schema";
import {
  loadRelayerKeypair,
  sendGuardedTransaction,
  withUserWalletKeypair,
  type GuardedTransactionParams,
  type GuardedTransactionResult,
  type WalletSigningKeypair,
} from "../wallet/manager";
import {
  buildAtaCreateInstructions,
  buildClaimLpResidualsInstruction,
  buildClaimWinningsInstruction,
  markLpPositionsWithdrawnForUser,
} from "./pmamm";

// ---------------------------------------------------------------------------
// Public constants / pure helpers (proof formatting is asserted by tests)
// ---------------------------------------------------------------------------

/** Existing parser separator understood by `/metrics` and the web server. */
export const CLAIM_PROOF_SEPARATOR = " | claim: ";
export const SOLSCAN_TX_BASE = "https://solscan.io/tx/";

/** Canonical Solscan URL for a signature. */
export function solscanTxUrl(signature: string): string {
  return `${SOLSCAN_TX_BASE}${signature}`;
}

/**
 * Append a claim proof to an existing `resolution_proof_url` value using the
 * `" | claim: <url>"` format. A null/empty base becomes just the new proof.
 */
export function appendClaimProofText(
  current: string | null | undefined,
  proofUrl: string,
): string {
  const base = (current ?? "").trim();
  if (base.length === 0) return proofUrl;
  return `${base}${CLAIM_PROOF_SEPARATOR}${proofUrl}`;
}

/** Whether the signature is already embedded in a proof string. */
export function hasClaimSignature(
  current: string | null | undefined,
  signature: string,
): boolean {
  if (!current || signature.length === 0) return false;
  return current.includes(signature);
}

/** Format micro-USDC as an exact two-decimal `$X.XX` string (integer-safe). */
export function formatClaimUsdc(e6: bigint): string {
  const negative = e6 < 0n;
  const abs = negative ? -e6 : e6;
  const whole = abs / 1_000_000n;
  const cents = (abs % 1_000_000n) / 10_000n;
  return `${negative ? "-" : ""}$${whole.toString()}.${cents
    .toString()
    .padStart(2, "0")}`;
}

/**
 * Canonical, user-facing outcome text for a manual (DM `/portfolio`) claim tap.
 * Shared by Telegram and Discord so the wording cannot drift.
 */
export function claimResultMessage(
  shortCode: string,
  result: ClaimWinningsResult,
): string {
  switch (result.status) {
    case "CLAIMED":
      return `🏆 Claimed ${formatClaimUsdc(
        result.amountUsdcE6,
      )} USDC from ${shortCode}\n${result.solscanUrl}`;
    case "NOTHING_TO_CLAIM":
      return `No winnings to claim for ${shortCode} — either your payout was already auto-credited to your wallet or you hold no winning shares.`;
    case "NOT_RESOLVED":
      return `${shortCode} is not resolved yet. Check back after it settles.`;
    case "LIVE_TRADING_DISABLED":
      return "Claims are disabled while live trading is off.";
    case "USER_NOT_FOUND":
      return "Open /wallet in DM to create or import a wallet first.";
    case "RPC_ERROR":
    default:
      return "Claim failed on the network. Please try again in a moment.";
  }
}

/**
 * Canonical, user-facing outcome text for a manual (DM `/portfolio`) LP withdraw
 * tap. Shared by Telegram and Discord so the wording cannot drift.
 */
export function withdrawLpResultMessage(
  shortCode: string,
  result: WithdrawLpResult,
): string {
  switch (result.status) {
    case "WITHDRAWN":
      return result.amountUsdcE6 != null
        ? `💧 Withdrew LP from ${shortCode} — ${formatClaimUsdc(
            result.amountUsdcE6,
          )} USDC returned\n${result.solscanUrl}`
        : `💧 Withdrew LP from ${shortCode} — USDC returned\n${result.solscanUrl}`;
    case "NOTHING_TO_WITHDRAW":
      return `No LP liquidity to withdraw for ${shortCode} — it was already withdrawn or never deposited.`;
    case "NOT_RESOLVED":
      return `${shortCode} is not resolved yet. Check back after it settles.`;
    case "LIVE_TRADING_DISABLED":
      return "LP withdrawal is disabled while live trading is off.";
    case "USER_NOT_FOUND":
      return "Open /wallet in DM to create or import a wallet first.";
    case "RPC_ERROR":
    default:
      return "LP withdrawal failed on the network. Please try again in a moment.";
  }
}

// ---------------------------------------------------------------------------
// Contracts
// ---------------------------------------------------------------------------

export type ClaimSource = "auto" | "manual";

/** Phase 13 — post-resolution LP settlement result. */
export type WithdrawLpResult =
  | {
      readonly status: "WITHDRAWN";
      readonly amountUsdcE6: bigint | null;
      readonly signature: string;
      readonly solscanUrl: string;
    }
  | {
      readonly status: "NOTHING_TO_WITHDRAW";
      readonly reason: "NO_LP_POSITION" | "ZERO_SHARES" | "ALREADY_SETTLED";
    }
  | { readonly status: "NOT_RESOLVED" }
  | { readonly status: "LIVE_TRADING_DISABLED" }
  | { readonly status: "USER_NOT_FOUND" }
  | { readonly status: "RPC_ERROR"; readonly message?: string };

export type WithdrawLiquidityFn = (request: {
  userId: string;
  marketPda?: string;
  shortCode?: string;
  source: ClaimSource;
}) => Promise<WithdrawLpResult>;

export interface ClaimWinningsRequest {
  readonly userId: string;
  readonly marketPda?: string;
  readonly shortCode?: string;
  readonly source: ClaimSource;
}

export type ClaimWinningsResult =
  | {
      readonly status: "CLAIMED";
      readonly amountUsdcE6: bigint;
      readonly signature: string;
      readonly solscanUrl: string;
    }
  | {
      readonly status: "NOTHING_TO_CLAIM";
      readonly reason: "NO_WINNING_BALANCE" | "ALREADY_CLAIMED";
    }
  | { readonly status: "NOT_RESOLVED" }
  | { readonly status: "LIVE_TRADING_DISABLED" }
  | { readonly status: "RPC_ERROR"; readonly message?: string }
  | { readonly status: "USER_NOT_FOUND" };

export type ClaimWinningsFn = (
  request: ClaimWinningsRequest,
) => Promise<ClaimWinningsResult>;

export interface AutoClaimMarket {
  readonly marketPda: string;
  readonly shortCode: string;
  readonly status: string;
  readonly winningSide: "YES" | "NO" | null;
  readonly resolutionProofUrl?: string | null;
}

export interface AutoClaimUser {
  readonly id: string;
  readonly walletPubkey: string | null;
  readonly encSecretKeyB64: string | null;
  readonly encIvB64: string | null;
  readonly encAuthTagB64: string | null;
}

export interface AutoClaimParticipant {
  readonly userId: string;
  readonly platform: "TELEGRAM" | "DISCORD" | null;
  readonly platformUserId: string | null;
}

export interface AutoClaimNotification {
  readonly platform: "TELEGRAM" | "DISCORD";
  readonly platformUserId: string;
  readonly text: string;
}

export interface AutoClaimLogger {
  info?(message: string, meta?: Record<string, unknown>): void;
  warn?(message: string, meta?: Record<string, unknown>): void;
}

export interface AutoClaimSummary {
  readonly claimed: number;
  readonly skipped: number;
  readonly failed: number;
  readonly signatures: readonly string[];
  /** Phase 13: post-resolution LP settlement counters. */
  readonly lpWithdrawn: number;
  readonly lpSkipped: number;
  readonly lpFailed: number;
}

export interface AutoClaimDeps {
  readonly db: Database;
  readonly config: AppConfig;
  readonly connection: Connection;
  readonly client: PmAmmClient;
  readonly logger?: AutoClaimLogger;
  /** Best-effort DM delivery after an automatic claim succeeds. */
  readonly notify?: (
    notification: AutoClaimNotification,
  ) => Promise<void> | void;

  // ---- Test seams (production defaults are used when omitted) -------------
  readonly findMarket?: (request: {
    marketPda?: string;
    shortCode?: string;
  }) => Promise<AutoClaimMarket | null>;
  readonly loadUser?: (userId: string) => Promise<AutoClaimUser | null>;
  readonly listClaimableUsers?: (
    marketPda: string,
  ) => Promise<readonly AutoClaimParticipant[]>;
  readonly fetchMarketAccount?: (
    marketPda: string,
  ) => Promise<MarketAccount | null>;
  readonly getTokenBalance?: (ata: PublicKey) => Promise<bigint>;
  readonly sendGuarded?: (
    params: GuardedTransactionParams,
  ) => Promise<GuardedTransactionResult>;
  readonly withUserWallet?: <T>(
    userId: string,
    fn: (wallet: WalletSigningKeypair) => Promise<T>,
  ) => Promise<T>;
  readonly loadRelayer?: () => Keypair;
  readonly appendProofUrl?: (params: {
    marketPda: string;
    signature: string;
    proofUrl: string;
  }) => Promise<void>;

  // ---- Phase 13 LP settlement seams (production defaults when omitted) ----
  readonly fetchLpPosition?: (
    marketPda: string,
    owner: PublicKey,
  ) => Promise<LpPositionAccount | null>;
  readonly getUsdcBalance?: (owner: PublicKey) => Promise<bigint | null>;
  readonly missingOutcomeMints?: (params: {
    owner: PublicKey;
    market: MarketAccount;
  }) => Promise<PublicKey[]>;
  readonly markLpWithdrawn?: (params: {
    marketPda: string;
    userId: string;
  }) => Promise<unknown>;
  readonly markSyndicationsDirty?: (marketPda: string) => Promise<void>;
  readonly listLpParticipants?: (
    marketPda: string,
  ) => Promise<readonly AutoClaimParticipant[]>;
}

// ---------------------------------------------------------------------------
// Per-(marketPda, userId) in-flight coalescing
// ---------------------------------------------------------------------------
const inFlight = new Map<string, Promise<ClaimWinningsResult>>();

/** Test/observability helper: number of claims currently in flight. */
export function inFlightClaimCount(): number {
  return inFlight.size;
}

/**
 * Phase 13 — separate per-`(marketPda, userId)` in-flight map for LP settlement,
 * so a manual retry never races an automatic LP withdraw into two sends.
 */
const inFlightLp = new Map<string, Promise<WithdrawLpResult>>();

/** Test/observability helper: number of LP withdraws currently in flight. */
export function inFlightLpCount(): number {
  return inFlightLp.size;
}

// ---------------------------------------------------------------------------
// Default DB / RPC seams
// ---------------------------------------------------------------------------

function marketSelection() {
  return {
    marketPda: markets.marketPda,
    shortCode: markets.shortCode,
    status: markets.status,
    winningSide: markets.winningSide,
    resolutionProofUrl: markets.resolutionProofUrl,
  } as const;
}

async function defaultFindMarket(
  db: Database,
  request: { marketPda?: string; shortCode?: string },
): Promise<AutoClaimMarket | null> {
  if (request.marketPda) {
    const rows = await db
      .select(marketSelection())
      .from(markets)
      .where(eq(markets.marketPda, request.marketPda))
      .limit(1);
    return (rows[0] as AutoClaimMarket | undefined) ?? null;
  }
  if (request.shortCode) {
    const rows = await db
      .select(marketSelection())
      .from(markets)
      .where(eq(markets.shortCode, request.shortCode))
      .limit(1);
    return (rows[0] as AutoClaimMarket | undefined) ?? null;
  }
  return null;
}

async function defaultLoadUser(
  db: Database,
  userId: string,
): Promise<AutoClaimUser | null> {
  const rows = await db
    .select({
      id: users.id,
      walletPubkey: users.walletPubkey,
      encSecretKeyB64: users.encSecretKeyB64,
      encIvB64: users.encIvB64,
      encAuthTagB64: users.encAuthTagB64,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return (rows[0] as AutoClaimUser | undefined) ?? null;
}

async function defaultListClaimableUsers(
  db: Database,
  marketPda: string,
): Promise<readonly AutoClaimParticipant[]> {
  const rows = await db
    .selectDistinct({
      userId: trades.userId,
      tgId: users.tgId,
      discordId: users.discordId,
    })
    .from(trades)
    .innerJoin(users, eq(users.id, trades.userId))
    .where(
      and(
        eq(trades.marketPda, marketPda),
        isNotNull(users.walletPubkey),
        isNotNull(users.encSecretKeyB64),
        isNotNull(users.encIvB64),
        isNotNull(users.encAuthTagB64),
      ),
    );
  return rows.map((row) => {
    const platform: "TELEGRAM" | "DISCORD" | null =
      row.tgId != null ? "TELEGRAM" : row.discordId != null ? "DISCORD" : null;
    const platformUserId =
      row.tgId != null
        ? String(row.tgId)
        : row.discordId != null
          ? String(row.discordId)
          : null;
    return { userId: row.userId, platform, platformUserId };
  });
}

/**
 * Atomic, duplicate-guarded claim proof append. Concurrent append of a
 * *different* signature compounds on the column value (never a lost update),
 * and a signature that is already present is never appended twice.
 */
async function defaultAppendProofUrl(
  db: Database,
  params: { marketPda: string; signature: string; proofUrl: string },
): Promise<void> {
  await db
    .update(markets)
    .set({
      resolutionProofUrl: sql`CASE WHEN resolution_proof_url IS NULL OR resolution_proof_url = '' THEN ${params.proofUrl} ELSE resolution_proof_url || ${CLAIM_PROOF_SEPARATOR} || ${params.proofUrl} END`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(markets.marketPda, params.marketPda),
        sql`(resolution_proof_url IS NULL OR position(${params.signature} in resolution_proof_url) = 0)`,
      ),
    );
}

/** Phase 13: distinct LP contributors (creator + Co-Hosts) with usable key material. */
async function defaultListLpParticipants(
  db: Database,
  marketPda: string,
): Promise<readonly AutoClaimParticipant[]> {
  const rows = await db
    .selectDistinct({
      userId: lpPositions.userId,
      tgId: users.tgId,
      discordId: users.discordId,
    })
    .from(lpPositions)
    .innerJoin(users, eq(users.id, lpPositions.userId))
    .where(
      and(
        eq(lpPositions.marketPda, marketPda),
        eq(lpPositions.withdrawn, false),
        isNotNull(users.walletPubkey),
        isNotNull(users.encSecretKeyB64),
        isNotNull(users.encIvB64),
        isNotNull(users.encAuthTagB64),
      ),
    );
  return rows.map((row) => {
    const platform: "TELEGRAM" | "DISCORD" | null =
      row.tgId != null ? "TELEGRAM" : row.discordId != null ? "DISCORD" : null;
    const platformUserId =
      row.tgId != null
        ? String(row.tgId)
        : row.discordId != null
          ? String(row.discordId)
          : null;
    return { userId: row.userId, platform, platformUserId };
  });
}

async function defaultMarkSyndicationsDirty(
  db: Database,
  marketPda: string,
): Promise<void> {
  await db
    .update(groupSyndications)
    .set({ isDirty: true, lastActivityAt: new Date() })
    .where(eq(groupSyndications.marketPda, marketPda));
}

/** Read the owner's USDC ATA balance, treating a missing ATA/read error as null. */
async function defaultGetUsdcBalance(
  connection: Connection,
  owner: PublicKey,
): Promise<bigint | null> {
  try {
    const ata = getAssociatedTokenAddressSync(
      new PublicKey(MAINNET_USDC_MINT),
      owner,
    );
    const info = await connection.getTokenAccountBalance(ata);
    return BigInt(info.value.amount);
  } catch {
    return null;
  }
}

/** Mints (YES/NO) the owner is missing an ATA for — idempotent ATA creates. */
async function defaultMissingOutcomeMints(
  connection: Connection,
  params: { owner: PublicKey; market: MarketAccount },
): Promise<PublicKey[]> {
  const yesAta = getAssociatedTokenAddressSync(params.market.yesMint, params.owner);
  const noAta = getAssociatedTokenAddressSync(params.market.noMint, params.owner);
  const [yesInfo, noInfo] = await connection.getMultipleAccountsInfo([
    yesAta,
    noAta,
  ]);
  const mints: PublicKey[] = [];
  if (!yesInfo) mints.push(params.market.yesMint);
  if (!noInfo) mints.push(params.market.noMint);
  return mints;
}

function resolveSeams(deps: AutoClaimDeps) {
  return {
    findMarket: deps.findMarket ?? ((req) => defaultFindMarket(deps.db, req)),
    loadUser: deps.loadUser ?? ((userId) => defaultLoadUser(deps.db, userId)),
    listClaimableUsers:
      deps.listClaimableUsers ??
      ((marketPda: string) => defaultListClaimableUsers(deps.db, marketPda)),
    fetchMarketAccount:
      deps.fetchMarketAccount ??
      ((marketPda: string) => deps.client.fetchMarket(new PublicKey(marketPda))),
    getTokenBalance:
      deps.getTokenBalance ??
      (async (ata: PublicKey) => {
        const info = await deps.connection.getTokenAccountBalance(ata);
        return BigInt(info.value.amount);
      }),
    sendGuarded: deps.sendGuarded ?? sendGuardedTransaction,
    withUserWallet:
      deps.withUserWallet ??
      (<T>(userId: string, fn: (wallet: WalletSigningKeypair) => Promise<T>) =>
        withUserWalletKeypair(deps.db, deps.config, userId, fn)),
    loadRelayer: deps.loadRelayer ?? (() => loadRelayerKeypair(deps.config)),
    appendProofUrl:
      deps.appendProofUrl ??
      ((params: { marketPda: string; signature: string; proofUrl: string }) =>
        defaultAppendProofUrl(deps.db, params)),
    // ---- Phase 13 LP settlement seams ----
    fetchLpPosition:
      deps.fetchLpPosition ??
      ((marketPda: string, owner: PublicKey) =>
        deps.client.fetchLpPosition(new PublicKey(marketPda), owner)),
    getUsdcBalance:
      deps.getUsdcBalance ??
      ((owner: PublicKey) => defaultGetUsdcBalance(deps.connection, owner)),
    missingOutcomeMints:
      deps.missingOutcomeMints ??
      ((params: { owner: PublicKey; market: MarketAccount }) =>
        defaultMissingOutcomeMints(deps.connection, params)),
    markLpWithdrawn:
      deps.markLpWithdrawn ??
      ((params: { marketPda: string; userId: string }) =>
        markLpPositionsWithdrawnForUser(deps.db, params)),
    markSyndicationsDirty:
      deps.markSyndicationsDirty ??
      ((marketPda: string) =>
        defaultMarkSyndicationsDirty(deps.db, marketPda)),
    listLpParticipants:
      deps.listLpParticipants ??
      ((marketPda: string) => defaultListLpParticipants(deps.db, marketPda)),
  };
}

/** Redact long/untrusted error text before it can reach logs or a DM. */
function safeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "[redacted-db]")
    .replace(/\b(?:https?|wss?):\/\/[^\s"']+/gi, "[redacted-url]")
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{43,90}\b/g, "[redacted-b58]")
    .slice(0, 200);
}

// ---------------------------------------------------------------------------
// Core claim
// ---------------------------------------------------------------------------

async function executeClaim(
  deps: AutoClaimDeps,
  seams: ReturnType<typeof resolveSeams>,
  market: AutoClaimMarket,
  user: AutoClaimUser,
  source: ClaimSource,
): Promise<ClaimWinningsResult> {
  const winningSide = market.winningSide;
  if (winningSide == null || user.walletPubkey == null) {
    return { status: "NOT_RESOLVED" };
  }

  // Step 4 — read the on-chain winning balance BEFORE any decrypt/sign/send.
  let account: MarketAccount | null;
  try {
    account = await seams.fetchMarketAccount(market.marketPda);
  } catch (error) {
    deps.logger?.warn?.("autoClaim: market account fetch failed", {
      marketPda: market.marketPda,
      reason: safeErrorMessage(error),
    });
    return { status: "RPC_ERROR", message: "market account unavailable" };
  }
  if (!account) {
    return { status: "RPC_ERROR", message: "market account unavailable" };
  }

  const winningMint = winningSide === "YES" ? account.yesMint : account.noMint;
  let userPubkey: PublicKey;
  try {
    userPubkey = new PublicKey(user.walletPubkey);
  } catch {
    return { status: "USER_NOT_FOUND" };
  }
  const ata = getAssociatedTokenAddressSync(winningMint, userPubkey);

  let balance = 0n;
  try {
    balance = await seams.getTokenBalance(ata);
  } catch {
    balance = 0n;
  }
  if (balance <= 0n) {
    // Missing / closed ATA or no winning shares ⇒ nothing to do, no tx.
    return { status: "NOTHING_TO_CLAIM", reason: "NO_WINNING_BALANCE" };
  }

  // Step 5 — decrypt, build, guarded send (relayer scrubbed in `finally`).
  try {
    const outcome = await seams.withUserWallet(user.id, async (wallet) => {
      const instruction = await buildClaimWinningsInstruction({
        client: deps.client,
        signer: wallet.publicKey,
        market: new PublicKey(market.marketPda),
        amount: balance,
      });
      const relayer = seams.loadRelayer();
      try {
        return await seams.sendGuarded({
          connection: deps.connection,
          config: deps.config,
          feePayer: relayer.publicKey,
          signers: [relayer, wallet],
          instructions: [instruction],
          idempotencyKey: `claim:${market.marketPda}:${user.id}`,
          dryRunOnly: false,
          userId: source === "auto" ? `auto:${user.id}` : user.id,
        });
      } finally {
        relayer.secretKey.fill(0);
      }
    });

    if (outcome.sent === true && outcome.signature) {
      const proofUrl = solscanTxUrl(outcome.signature);
      try {
        await seams.appendProofUrl({
          marketPda: market.marketPda,
          signature: outcome.signature,
          proofUrl,
        });
      } catch (error) {
        // The money already moved; proof-URL persistence is metadata only.
        deps.logger?.warn?.("autoClaim: proof append failed", {
          marketPda: market.marketPda,
          reason: safeErrorMessage(error),
        });
      }
      return {
        status: "CLAIMED",
        amountUsdcE6: balance,
        signature: outcome.signature,
        solscanUrl: proofUrl,
      };
    }

    // Second line of defense: a simulated/unsent result must never be a claim.
    if (outcome.simulated) {
      return { status: "LIVE_TRADING_DISABLED" };
    }
    return { status: "RPC_ERROR", message: "claim transaction was not sent" };
  } catch (error) {
    deps.logger?.warn?.("autoClaim: claim send failed", {
      marketPda: market.marketPda,
      reason: safeErrorMessage(error),
    });
    return { status: "RPC_ERROR", message: safeErrorMessage(error) };
  }
}

/**
 * Claim a single user's winnings for a resolved market.
 *
 * Returns `LIVE_TRADING_DISABLED` before touching the DB/chain when live
 * trading is off. Concurrent calls for the same `(marketPda, userId)` join the
 * in-flight promise (exactly one guarded send); the map entry is removed once
 * it settles so a failed claim can be retried.
 */
export async function claimUserMarketWinnings(
  deps: AutoClaimDeps,
  request: ClaimWinningsRequest,
): Promise<ClaimWinningsResult> {
  // Step 1 — fail closed before any decrypt/sign/send.
  if (!deps.config.liveTradingEnabled) {
    return { status: "LIVE_TRADING_DISABLED" };
  }

  const seams = resolveSeams(deps);

  // Step 2 — resolve the market and require RESOLVED + winningSide.
  const market = await seams.findMarket({
    marketPda: request.marketPda,
    shortCode: request.shortCode,
  });
  if (
    !market ||
    market.status !== "RESOLVED" ||
    market.winningSide == null
  ) {
    return { status: "NOT_RESOLVED" };
  }

  // Step 3 — load the custodial user and require wallet + encrypted key.
  const user = await seams.loadUser(request.userId);
  if (
    !user ||
    !user.walletPubkey ||
    !user.encSecretKeyB64 ||
    !user.encIvB64 ||
    !user.encAuthTagB64
  ) {
    return { status: "USER_NOT_FOUND" };
  }

  // Coalesce per (marketPda, userId).
  const key = `${market.marketPda}:${user.id}`;
  const existing = inFlight.get(key);
  if (existing) return existing;

  const promise = (async () =>
    executeClaim(deps, seams, market, user, request.source))();
  inFlight.set(key, promise);
  try {
    return await promise;
  } finally {
    if (inFlight.get(key) === promise) inFlight.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Phase 13 — post-resolution LP settlement (claimLpResiduals → claimWinnings)
// ---------------------------------------------------------------------------

async function executeLpWithdraw(
  deps: AutoClaimDeps,
  seams: ReturnType<typeof resolveSeams>,
  market: AutoClaimMarket,
  user: AutoClaimUser,
  source: ClaimSource,
): Promise<WithdrawLpResult> {
  if (market.winningSide == null || user.walletPubkey == null) {
    return { status: "NOT_RESOLVED" };
  }
  let owner: PublicKey;
  try {
    owner = new PublicKey(user.walletPubkey);
  } catch {
    return { status: "USER_NOT_FOUND" };
  }

  // Raw share/checkpoint/excess reads — never the DB scaled shares.
  let lp: LpPositionAccount | null;
  try {
    lp = await seams.fetchLpPosition(market.marketPda, owner);
  } catch (error) {
    deps.logger?.warn?.("autoClaim: LP position fetch failed", {
      marketPda: market.marketPda,
      reason: safeErrorMessage(error),
    });
    return { status: "RPC_ERROR", message: "LP position unavailable" };
  }
  if (!lp) {
    return { status: "NOTHING_TO_WITHDRAW", reason: "NO_LP_POSITION" };
  }

  const shares = BigInt(lp.shares.toString());
  const excessYes = BigInt(lp.excessYes.toString());
  const excessNo = BigInt(lp.excessNo.toString());
  if (shares === 0n && excessYes === 0n && excessNo === 0n) {
    return { status: "NOTHING_TO_WITHDRAW", reason: "ZERO_SHARES" };
  }

  let account: MarketAccount | null;
  try {
    account = await seams.fetchMarketAccount(market.marketPda);
  } catch (error) {
    deps.logger?.warn?.("autoClaim: market account fetch failed (LP)", {
      marketPda: market.marketPda,
      reason: safeErrorMessage(error),
    });
    return { status: "RPC_ERROR", message: "market account unavailable" };
  }
  if (!account) {
    return { status: "RPC_ERROR", message: "market account unavailable" };
  }

  const ckYes = BigInt(lp.yesPerShareCheckpoint.toString());
  const ckNo = BigInt(lp.noPerShareCheckpoint.toString());
  const cumYes = BigInt(account.cumYesPerShare.toString());
  const cumNo = BigInt(account.cumNoPerShare.toString());
  if (ckYes === cumYes && ckNo === cumNo && excessYes === 0n && excessNo === 0n) {
    return { status: "NOTHING_TO_WITHDRAW", reason: "ALREADY_SETTLED" };
  }

  const before = await seams
    .getUsdcBalance(owner)
    .catch(() => null as bigint | null);

  try {
    const outcome = await seams.withUserWallet(user.id, async (wallet) => {
      const missingMints = await seams.missingOutcomeMints({
        owner: wallet.publicKey,
        market: account as MarketAccount,
      });
      const relayer = seams.loadRelayer();
      try {
        const ataCreates = buildAtaCreateInstructions({
          payer: relayer.publicKey,
          owner: wallet.publicKey,
          mints: missingMints,
        });
        const claimLp = await buildClaimLpResidualsInstruction(deps.client, {
          signer: wallet.publicKey,
          market: new PublicKey(market.marketPda),
        });
        const claimWinnings = await buildClaimWinningsInstruction({
          client: deps.client,
          signer: wallet.publicKey,
          market: new PublicKey(market.marketPda),
        });
        return await seams.sendGuarded({
          connection: deps.connection,
          config: deps.config,
          feePayer: relayer.publicKey,
          signers: [relayer, wallet],
          instructions: [
            ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
            ...ataCreates,
            claimLp,
            claimWinnings,
          ],
          idempotencyKey: `lp:${market.marketPda}:${user.id}`,
          dryRunOnly: false,
          userId: source === "auto" ? `auto:${user.id}` : user.id,
        });
      } finally {
        relayer.secretKey.fill(0);
      }
    });

    if (outcome.sent === true && outcome.signature) {
      const proofUrl = solscanTxUrl(outcome.signature);
      const after = await seams
        .getUsdcBalance(owner)
        .catch(() => null as bigint | null);
      let amountUsdcE6: bigint | null = null;
      if (before != null && after != null) {
        amountUsdcE6 = after > before ? after - before : 0n;
      }

      // Append a proof only when the market already carries a resolution proof
      // (the LP settlement never invents a base proof for an unproven market).
      if ((market.resolutionProofUrl ?? "").trim().length > 0) {
        try {
          await seams.appendProofUrl({
            marketPda: market.marketPda,
            signature: outcome.signature,
            proofUrl,
          });
        } catch (error) {
          deps.logger?.warn?.("autoClaim: LP proof append failed", {
            marketPda: market.marketPda,
            reason: safeErrorMessage(error),
          });
        }
      }

      try {
        await seams.markLpWithdrawn({
          marketPda: market.marketPda,
          userId: user.id,
        });
      } catch (error) {
        deps.logger?.warn?.("autoClaim: LP withdraw mark failed", {
          marketPda: market.marketPda,
          reason: safeErrorMessage(error),
        });
      }
      try {
        await seams.markSyndicationsDirty(market.marketPda);
      } catch (error) {
        deps.logger?.warn?.("autoClaim: syndication dirty mark failed", {
          marketPda: market.marketPda,
          reason: safeErrorMessage(error),
        });
      }

      return {
        status: "WITHDRAWN",
        amountUsdcE6,
        signature: outcome.signature,
        solscanUrl: proofUrl,
      };
    }

    if (outcome.simulated) {
      return { status: "LIVE_TRADING_DISABLED" };
    }
    return { status: "RPC_ERROR", message: "LP settlement was not sent" };
  } catch (error) {
    deps.logger?.warn?.("autoClaim: LP send failed", {
      marketPda: market.marketPda,
      reason: safeErrorMessage(error),
    });
    return { status: "RPC_ERROR", message: safeErrorMessage(error) };
  }
}

/**
 * Settle a single user's resolved-market LP via `claimLpResiduals` →
 * `claimWinnings` in one guarded transaction.
 *
 * Returns `LIVE_TRADING_DISABLED` before touching the DB/chain when live
 * trading is off. Zero shares / already-settled LP state is a pure read — no
 * decrypt or send. Auto + manual calls for the same `(marketPda, userId)`
 * coalesce onto one in-flight promise; a failed settlement can be retried.
 */
export async function withdrawUserMarketLiquidity(
  deps: AutoClaimDeps,
  request: { userId: string; marketPda: string; source: ClaimSource },
): Promise<WithdrawLpResult> {
  if (!deps.config.liveTradingEnabled) {
    return { status: "LIVE_TRADING_DISABLED" };
  }

  const seams = resolveSeams(deps);

  const market = await seams.findMarket({ marketPda: request.marketPda });
  if (
    !market ||
    market.status !== "RESOLVED" ||
    market.winningSide == null
  ) {
    return { status: "NOT_RESOLVED" };
  }

  const user = await seams.loadUser(request.userId);
  if (
    !user ||
    !user.walletPubkey ||
    !user.encSecretKeyB64 ||
    !user.encIvB64 ||
    !user.encAuthTagB64
  ) {
    return { status: "USER_NOT_FOUND" };
  }

  const key = `${market.marketPda}:${user.id}`;
  const existing = inFlightLp.get(key);
  if (existing) return existing;

  const promise = (async () =>
    executeLpWithdraw(deps, seams, market, user, request.source))();
  inFlightLp.set(key, promise);
  try {
    return await promise;
  } finally {
    if (inFlightLp.get(key) === promise) inFlightLp.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Auto-claim a whole market
// ---------------------------------------------------------------------------

/**
 * Claim every distinct custodial participant of a resolved market.
 *
 * Never throws: a single user's failure/skip cannot block the others or leak
 * back into the resolver. Returns counters + signatures for observability.
 */
export async function autoClaimResolvedMarket(
  deps: AutoClaimDeps,
  params: { marketPda: string },
): Promise<AutoClaimSummary> {
  const summary = {
    claimed: 0,
    skipped: 0,
    failed: 0,
    signatures: [] as string[],
    lpWithdrawn: 0,
    lpSkipped: 0,
    lpFailed: 0,
  };

  try {
    const seams = resolveSeams(deps);
    const market = await seams.findMarket({ marketPda: params.marketPda });
    if (
      !market ||
      market.status !== "RESOLVED" ||
      market.winningSide == null
    ) {
      return summary;
    }

    const participants = await seams.listClaimableUsers(market.marketPda);
    for (const participant of participants) {
      try {
        const result = await claimUserMarketWinnings(deps, {
          userId: participant.userId,
          marketPda: market.marketPda,
          source: "auto",
        });

        if (result.status === "CLAIMED") {
          summary.claimed += 1;
          summary.signatures.push(result.signature);
          if (
            deps.notify &&
            participant.platform &&
            participant.platformUserId
          ) {
            try {
              await deps.notify({
                platform: participant.platform,
                platformUserId: participant.platformUserId,
                text: `🏆 Auto-paid ${formatClaimUsdc(
                  result.amountUsdcE6,
                )} USDC from ${market.shortCode} — already in your wallet\n${
                  result.solscanUrl
                }`,
              });
            } catch (error) {
              // DM failure never rolls back a completed on-chain claim.
              deps.logger?.warn?.("autoClaim: notify failed", {
                marketPda: market.marketPda,
                reason: safeErrorMessage(error),
              });
            }
          }
        } else if (result.status === "RPC_ERROR") {
          summary.failed += 1;
        } else {
          summary.skipped += 1;
        }
      } catch (error) {
        // Defensive: claimUserMarketWinnings should not throw, but isolate it.
        summary.failed += 1;
        deps.logger?.warn?.("autoClaim: participant claim threw", {
          marketPda: params.marketPda,
          reason: safeErrorMessage(error),
        });
      }
    }

    // Phase 13 — post-resolution LP settlement. Kept in its own try/catch so an
    // LP failure never alters the trader summary or propagates into the resolver.
    try {
      const lpParticipants = await seams.listLpParticipants(market.marketPda);
      for (const participant of lpParticipants) {
        try {
          const lpResult = await withdrawUserMarketLiquidity(deps, {
            userId: participant.userId,
            marketPda: market.marketPda,
            source: "auto",
          });
          if (lpResult.status === "WITHDRAWN") {
            summary.lpWithdrawn += 1;
            if (
              deps.notify &&
              participant.platform &&
              participant.platformUserId
            ) {
              const amountText =
                lpResult.amountUsdcE6 != null
                  ? `${formatClaimUsdc(lpResult.amountUsdcE6)} `
                  : "";
              try {
                await deps.notify({
                  platform: participant.platform,
                  platformUserId: participant.platformUserId,
                  text: `💧 Auto-withdrew ${amountText}LP USDC from ${market.shortCode} — already in your wallet\n${lpResult.solscanUrl}`,
                });
              } catch (error) {
                deps.logger?.warn?.("autoClaim: LP notify failed", {
                  marketPda: market.marketPda,
                  reason: safeErrorMessage(error),
                });
              }
            }
          } else if (lpResult.status === "RPC_ERROR") {
            summary.lpFailed += 1;
          } else {
            summary.lpSkipped += 1;
          }
        } catch (error) {
          summary.lpFailed += 1;
          deps.logger?.warn?.("autoClaim: participant LP withdraw threw", {
            marketPda: params.marketPda,
            reason: safeErrorMessage(error),
          });
        }
      }
    } catch (error) {
      deps.logger?.warn?.("autoClaim: LP participant query failed", {
        marketPda: params.marketPda,
        reason: safeErrorMessage(error),
      });
    }

    deps.logger?.info?.("autoClaim: market processed", {
      marketPda: market.marketPda,
      claimed: summary.claimed,
      skipped: summary.skipped,
      failed: summary.failed,
      lpWithdrawn: summary.lpWithdrawn,
      lpSkipped: summary.lpSkipped,
      lpFailed: summary.lpFailed,
    });
    return summary;
  } catch (error) {
    // Never propagate into the resolver loop.
    deps.logger?.warn?.("autoClaim: market processing failed", {
      marketPda: params.marketPda,
      reason: safeErrorMessage(error),
    });
    return summary;
  }
}
