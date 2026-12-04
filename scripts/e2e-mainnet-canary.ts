#!/usr/bin/env bun
/**
 * Wagenn Phase 1 mainnet canary.
 *
 *   bun run e2e:canary --dry-run     # default, strictly $0 spend
 *   bun run e2e:canary --live --i-authorize-mainnet-spend
 *
 * `--dry-run` needs NO funded keys: all paths are compiled, size-checked
 * (<= 1,232 bytes) and simulated (`connection.simulateTransaction`) against
 * live Mainnet-Beta state. No transaction is ever signed or broadcast.
 *
 * `--live` is hard-gated behind LIVE_TRADING_ENABLED=true,
 * AUTHORITY_OPS_ENABLED=true, DEV_SAFETY_CAPS=true AND the explicit
 * `--i-authorize-mainnet-spend` flag.
 */
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createAssociatedTokenAccountInstruction,
  createCloseAccountInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  randomU48,
  solscanTxUrl,
  type MarketAccount,
} from "@pm-amm/sdk";
import { and, eq, like } from "drizzle-orm";

import {
  DEV_SAFETY_CAPS,
  MAINNET_SOL_MINT,
  MAINNET_USDC_MINT,
  PREDICT_PROGRAM_ID,
  assertMainnetGenesis,
  getConfig,
} from "../src/config";
import { getDb } from "../src/db";
import {
  feeLedger,
  lpPositions,
  markets,
  trades,
  users,
  type User,
} from "../src/db/schema";
import {
  ACCOUNT_SIZES,
  buildCloseOutcomeAtaInstructions,
  buildComputeBudgetInstructions,
  buildIdempotentAtaInstruction,
  checkRelayerBalance,
  computeCanaryFundingRequirements,
  FEE_PAYER_RENT_EXEMPT_RESERVE_LAMPORTS,
  getDynamicRentLamports,
  getPriorityFeeMicroLamports,
  loadRelayerKeypair,
  sendGuardedTransaction,
  type CanaryFundingRequirements,
  type GuardedTransactionResult,
} from "../src/wallet/manager";
import {
  loadAuthorityKeypair,
  sendAuthorityTransaction,
} from "../src/wallet/authoritySigner";
import { parseKekHex, withDecryptedKeypair } from "../src/wallet/crypto";
import { getOrCreateUserWallet } from "../src/wallet/manager";
import {
  buildClaimCommitterInstruction,
  buildClaimLpResidualsInstruction,
  buildClaimWinningsWithCloseInstructions,
  buildDepositLiquidityInstruction,
  buildInitializeVaultInstruction,
  buildLaunchVaultMarketInstruction,
  buildRefundCommitInstruction,
  buildResolveMarketInstruction,
  buildVaultCommitInstruction,
  buildWithdrawLiquidityInstruction,
  createPmammClient,
  executeSolWager,
  executeUsdcWager,
  fetchAllMarkets,
  i80f48SharesToScaledBigInt,
  planPmammSwap,
} from "../src/core/pmamm";
import {
  compileJupiterVersionedTx,
  fetchJupiterBuild,
  fetchSizedJupiterBuild,
  simulateJupiterTx,
} from "../src/core/jupiter";
import {
  computeLEff,
  getPoolState,
  ingestMarketAccount,
  quotePool,
  type PoolState,
  type QuoteResult,
} from "../src/core/poolCache";
import { capitalPhi, phi } from "@pm-amm/sdk/math";
import { generateShortCode } from "../src/core/canonical";

/**
 * Deterministic, on-curve, mainnet-funded account used ONLY as an unsigned
 * simulation actor when no funded relayer key is present. It never signs and
 * never broadcasts; simulation is read-only and costs $0.
 */
const SIMULATION_FALLBACK_ACTOR =
  "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

const CANARY_MARKET_QUESTION = "Wagenn private canary market";

type Status = "PASS" | "FAIL" | "INFO";

interface CheckResult {
  readonly name: string;
  readonly status: Status;
  readonly detail?: string;
}

const results: CheckResult[] = [];

function record(name: string, status: Status, detail?: string): void {
  results.push({ name, status, detail });
  const suffix = detail ? ` — ${detail}` : "";
  console.log(`[${status}] ${name}${suffix}`);
}

function pass(name: string, detail?: string): void {
  record(name, "PASS", detail);
}

function info(name: string, detail?: string): void {
  record(name, "INFO", detail);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

interface CliOptions {
  readonly live: boolean;
  readonly authorizeSpend: boolean;
  /** Optional `--refund-vault <vaultPda>` recovery mode. */
  readonly refundVault?: string;
  /** Optional `--recover-market <marketPda>` recovery mode. */
  readonly recoverMarket?: string;
  /** Optional `--reuse-market <marketPda>` for runLive (default: fresh 14-day). */
  readonly reuseMarket?: string;
}

function parseArgs(argv: string[]): CliOptions {
  const live = argv.includes("--live");
  const dryRun = argv.includes("--dry-run");
  if (live && dryRun) {
    throw new Error("Choose either --dry-run or --live, not both");
  }

  let refundVault: string | undefined;
  let recoverMarket: string | undefined;
  let reuseMarket: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--refund-vault") {
      refundVault = argv[i + 1];
      if (!refundVault) {
        throw new Error("--refund-vault requires a vault PDA argument");
      }
      i += 1;
    } else if (arg?.startsWith("--refund-vault=")) {
      refundVault = arg.slice("--refund-vault=".length);
      if (!refundVault) {
        throw new Error("--refund-vault requires a vault PDA argument");
      }
    } else if (arg === "--recover-market") {
      recoverMarket = argv[i + 1];
      if (!recoverMarket) {
        throw new Error("--recover-market requires a market PDA argument");
      }
      i += 1;
    } else if (arg?.startsWith("--recover-market=")) {
      recoverMarket = arg.slice("--recover-market=".length);
      if (!recoverMarket) {
        throw new Error("--recover-market requires a market PDA argument");
      }
    } else if (arg === "--reuse-market") {
      reuseMarket = argv[i + 1];
      if (!reuseMarket) {
        throw new Error("--reuse-market requires a market PDA argument");
      }
      i += 1;
    } else if (arg?.startsWith("--reuse-market=")) {
      reuseMarket = arg.slice("--reuse-market=".length);
      if (!reuseMarket) {
        throw new Error("--reuse-market requires a market PDA argument");
      }
    }
  }

  if (refundVault && recoverMarket) {
    throw new Error("Choose either --refund-vault or --recover-market, not both");
  }
  if (reuseMarket && (refundVault || recoverMarket)) {
    throw new Error(
      "--reuse-market is only valid for the live canary lifecycle, not recovery/refund modes",
    );
  }

  return {
    live,
    authorizeSpend: argv.includes("--i-authorize-mainnet-spend"),
    refundVault,
    recoverMarket,
    reuseMarket,
  };
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function summarizeError(error: unknown): string {
  const json = JSON.stringify(error);
  return json.length > 160 ? `${json.slice(0, 160)}…` : json;
}

function isInsufficientBalance(error: unknown): boolean {
  return JSON.stringify(error).includes('"Custom":6006');
}

async function pickSimulationActor(
  connection: Connection,
  config: ReturnType<typeof getConfig>,
): Promise<{ pubkey: PublicKey; source: string }> {
  if (config.relayerPrivateKey) {
    try {
      const relayer = loadRelayerKeypair(config).publicKey;
      const usdcAta = getAssociatedTokenAddressSync(
        new PublicKey(MAINNET_USDC_MINT),
        relayer,
      );
      const [lamports, usdcInfo] = await Promise.all([
        connection.getBalance(relayer, "confirmed"),
        connection.getAccountInfo(usdcAta),
      ]);
      let usdcBalance = 0n;
      if (usdcInfo) {
        const balance = await connection.getTokenAccountBalance(usdcAta);
        usdcBalance = BigInt(balance.value.amount);
      }
      // The $5 vault-commit simulation is the largest single USDC debit; fall
      // back to the funded public actor when the relayer's USDC was just spent.
      if (lamports >= 10_000_000 && usdcBalance >= 6_000_000n) {
        return { pubkey: relayer, source: "relayer (simulation only)" };
      }
    } catch {
      // fall through to the public fallback actor
    }
  }
  return {
    pubkey: new PublicKey(SIMULATION_FALLBACK_ACTOR),
    source: "public fallback actor (simulation only)",
  };
}

interface BuiltTx {
  readonly bytes: number;
  readonly err: unknown;
  readonly units: number | null;
}

/** Mirror the SDK's `findXFromY` bisection for post-buy reserve estimation. */
function findXFromY(yTarget: number, lEff: number): number {
  let lo = -6;
  let hi = 6;
  for (let i = 0; i < 40; i += 1) {
    const mid = (lo + hi) / 2;
    const yMid = lEff * (mid * capitalPhi(mid) + phi(mid));
    if (yMid < yTarget) lo = mid;
    else hi = mid;
  }
  const u = (lo + hi) / 2;
  return lEff * (u * capitalPhi(u) + phi(u) - u);
}

/**
 * Apply a `usdcToYes` buy to a pool state, mirroring the on-chain accrual:
 * first scale reserves by L(now)/L(lastAccrualTs), then y += netIn and
 * x = findXFromY(y). The returned `lastAccrualTs` is advanced so a subsequent
 * quote does not double-apply accrual.
 */
function poolAfterUsdcToYes(
  state: PoolState,
  netIn: number,
  nowSecs: number,
): PoolState {
  const lastAccrualTs =
    state.lastAccrualTs > 0 ? state.lastAccrualTs : state.startTs;
  const t = Math.max(nowSecs, lastAccrualTs);
  const lEff = computeLEff(state.lZero, state.endTs, t);
  const lPrev = computeLEff(state.lZero, state.endTs, lastAccrualTs);
  const f = lPrev > 0 ? Math.min(1, lEff / lPrev) : 1;
  const yNew = state.reserveNo * f + netIn;
  const xNew = findXFromY(yNew, lEff);
  return {
    ...state,
    reserveYes: xNew,
    reserveNo: yNew,
    lastAccrualTs: t,
  };
}

async function compileAndSimulate(
  connection: Connection,
  payer: PublicKey,
  instructions: Parameters<typeof compileJupiterVersionedTx>[0]["instructions"],
): Promise<BuiltTx> {
  const compiled = await compileJupiterVersionedTx({
    connection,
    payerKey: payer,
    instructions,
  });
  const simulation = await simulateJupiterTx(connection, compiled.transaction, {
    throwOnError: false,
  });
  return {
    bytes: compiled.serializedBytes,
    err: simulation.err,
    units: simulation.unitsConsumed,
  };
}

// ---------------------------------------------------------------------------
// Canary funding / live helpers
// ---------------------------------------------------------------------------

const CANARY_USER_A_TG_ID = 910_001n;
const CANARY_USER_B_TG_ID = 910_002n;
const CANARY_USER_B_SOL_FUNDING_LAMPORTS = 25_000_000n;
const CANARY_SEED_USDC_E6 = 5_000_000n;
const CANARY_LP_DEPOSIT_USDC_E6 = 1_000_000n;
const CANARY_COMMIT_DURATION_SECS = 60; // on-chain minimum (1 min)
// Attempt 7: one reusable 14-day private market for Phases 2–3.
// PREDICT allows 300s..30d; Guardrail #10 caps at 30d.
const CANARY_MARKET_DURATION_SECS = 14 * 86_400; // 1_209_600s = 14 days
const CANARY_MARKET_DURATION_LABEL = `${CANARY_COMMIT_DURATION_SECS}s/${Math.round(CANARY_MARKET_DURATION_SECS / 86_400)}d`;
// If >15 min remains after the wagers, keep the market OPEN (do not hang/resolve).
const CANARY_KEEP_OPEN_THRESHOLD_SECS = 900;

interface RentTable {
  readonly rentLamports165: bigint;
  readonly rentLamports106: bigint;
  readonly rentLamports145: bigint;
  readonly rentLamports288: bigint;
  readonly rentLamports443: bigint;
  readonly rentLamports82: bigint;
  readonly rentLamports607: bigint;
}

function formatSol(lamports: bigint): string {
  return (Number(lamports) / 1_000_000_000).toFixed(6);
}

function formatUsd(e6: bigint): string {
  return (Number(e6) / 1_000_000).toFixed(2);
}

function deriveSolUsdE6FromBuild(build: { inAmount: string; outAmount: string }): bigint {
  const inAmount = BigInt(build.inAmount);
  const outAmount = BigInt(build.outAmount);
  if (inAmount <= 0n || outAmount <= 0n) {
    throw new Error("Jupiter /build returned a non-positive SOL/USD quote");
  }
  return (outAmount * 1_000_000_000n) / inAmount;
}

async function deriveSolUsdE6FromJupiter(
  config: ReturnType<typeof getConfig>,
  takerPubkey: string,
): Promise<bigint> {
  const build = await fetchJupiterBuild({
    inputMint: MAINNET_SOL_MINT,
    outputMint: MAINNET_USDC_MINT,
    amountRaw: 20_000_000n,
    slippageBps: 1_000,
    takerPubkey,
    apiKey: config.jupiterApiKey,
    maxBytes: 1_200,
  });
  return deriveSolUsdE6FromBuild(build);
}

async function loadRentTable(connection: Connection): Promise<RentTable> {
  return {
    rentLamports165: await getDynamicRentLamports(connection, ACCOUNT_SIZES.ATA),
    rentLamports106: await getDynamicRentLamports(
      connection,
      ACCOUNT_SIZES.COMMIT_POSITION,
    ),
    rentLamports145: await getDynamicRentLamports(
      connection,
      ACCOUNT_SIZES.LP_POSITION,
    ),
    rentLamports288: await getDynamicRentLamports(
      connection,
      ACCOUNT_SIZES.COMMITMENT_VAULT,
    ),
    rentLamports443: await getDynamicRentLamports(
      connection,
      ACCOUNT_SIZES.MARKET,
    ),
    rentLamports82: await getDynamicRentLamports(
      connection,
      ACCOUNT_SIZES.MINT,
    ),
    rentLamports607: await getDynamicRentLamports(
      connection,
      ACCOUNT_SIZES.METAPLEX_METADATA,
    ),
  };
}

function printFundingTable(
  funding: CanaryFundingRequirements,
  solUsdE6: bigint,
  rents: RentTable,
): void {
  console.log("\n=== CANARY FUNDING REQUIREMENTS (code-backed) ===");
  console.log(
    `Live SOL/USD: ${solUsdE6} µUSD/SOL (~$${(Number(solUsdE6) / 1_000_000).toFixed(2)})`,
  );
  console.log(
    `Dynamic rents: 82B=${rents.rentLamports82} · 165B=${rents.rentLamports165} · 106B=${rents.rentLamports106} · 145B=${rents.rentLamports145} · 288B=${rents.rentLamports288} · 443B=${rents.rentLamports443} · 607B=${rents.rentLamports607} lamports`,
  );
  console.log(
    `W1 Relayer    : min ${funding.relayer.minSolLamports} lamports (${formatSol(funding.relayer.minSolLamports)} SOL) / $${formatUsd(funding.relayer.minUsdcE6)} USDC`,
  );
  console.log(
    `W1 recommended: ${funding.relayer.recommendedSolLamports} lamports (${formatSol(funding.relayer.recommendedSolLamports)} SOL) / $${formatUsd(funding.relayer.recommendedUsdcE6)} USDC`,
  );
  console.log(
    `W2 Fee-Router : min ${funding.feeRouter.minSolLamports} lamports (${formatSol(funding.feeRouter.minSolLamports)} SOL) / $${formatUsd(funding.feeRouter.minUsdcE6)} USDC`,
  );
  console.log(
    `W2 recommended: ${funding.feeRouter.recommendedSolLamports} lamports (${formatSol(funding.feeRouter.recommendedSolLamports)} SOL) / $${formatUsd(funding.feeRouter.recommendedUsdcE6)} USDC`,
  );
  console.log(
    `User A expected 2-ATA rent reimbursement: ${funding.breakdown.userARentReimbursementUsdcE6} µUSDC`,
  );
  console.log(
    `Funding model: W1 pays all ATA rents + $5 seed + $1 LP + User A $${formatUsd(funding.breakdown.userAFundingUsdcE6)} USDC + User B 0.025 SOL; W2 pays vault (288B) + vault-collateral (165B) rent + resolve fee.`,
  );
  console.log("================================================\n");
}

async function getUsdcBalance(
  connection: Connection,
  owner: PublicKey,
): Promise<bigint> {
  const ata = getAssociatedTokenAddressSync(
    new PublicKey(MAINNET_USDC_MINT),
    owner,
    true,
  );
  const info = await connection.getAccountInfo(ata);
  if (!info) return 0n;
  const balance = await connection.getTokenAccountBalance(ata);
  return BigInt(balance.value.amount);
}

async function ensureUsdcAtasLive(params: {
  connection: Connection;
  config: ReturnType<typeof getConfig>;
  relayer: Keypair;
  owners: PublicKey[];
  priority: number;
  idempotencyKey: string;
  dryRunOnly?: boolean;
}): Promise<GuardedTransactionResult> {
  const usdcMint = new PublicKey(MAINNET_USDC_MINT);
  const atas = params.owners.map((owner) =>
    buildIdempotentAtaInstruction({
      payer: params.relayer.publicKey,
      owner,
      mint: usdcMint,
    }),
  );
  return sendGuardedTransaction({
    connection: params.connection,
    feePayer: params.relayer.publicKey,
    signers: [params.relayer],
    instructions: [
      ...buildComputeBudgetInstructions(400_000, params.priority),
      ...atas,
    ],
    config: params.config,
    idempotencyKey: params.idempotencyKey,
    dryRunOnly: params.dryRunOnly,
  });
}

async function ensureMarketRow(
  db: ReturnType<typeof getDb>,
  params: {
    marketPda: string;
    question: string;
    expiryTs: bigint;
    resolverWallet: string;
    status: "FUNDING" | "THIN" | "LIVE" | "LOCKED" | "RESOLVED" | "REFUNDED";
  },
): Promise<void> {
  await db
    .insert(markets)
    .values({
      marketPda: params.marketPda,
      shortCode: generateShortCode(),
      marketType: "SOCIAL",
      question: params.question,
      expiryTs: params.expiryTs,
      resolverWallet: params.resolverWallet,
      status: params.status,
      targetUsdcE6: 0n,
      poolUsdcE6: 0n,
    })
    .onConflictDoNothing();
  await db
    .update(markets)
    .set({
      question: params.question,
      expiryTs: params.expiryTs,
      resolverWallet: params.resolverWallet,
      status: params.status,
      updatedAt: new Date(),
    })
    .where(eq(markets.marketPda, params.marketPda));
}

async function ensureRelayerLpUser(
  db: ReturnType<typeof getDb>,
  walletPubkey: string,
): Promise<User> {
  const existing = await db
    .select()
    .from(users)
    .where(eq(users.walletPubkey, walletPubkey))
    .limit(1);
  if (existing[0]) return existing[0];

  const inserted = await db
    .insert(users)
    .values({
      walletPubkey,
      username: "canary-relayer-lp",
      maxTxUsdcE6: 25_000_000n,
      defaultAsset: "USDC",
    })
    .onConflictDoNothing()
    .returning();
  if (inserted[0]) return inserted[0];

  const again = await db
    .select()
    .from(users)
    .where(eq(users.walletPubkey, walletPubkey))
    .limit(1);
  if (!again[0]) throw new Error("Failed to ensure relayer LP user row");
  return again[0];
}

async function persistLpPosition(
  db: ReturnType<typeof getDb>,
  params: {
    marketPda: string;
    userId: string;
    lpSharesRaw: bigint;
    usdcContributedE6: bigint;
    withdrawn?: boolean;
  },
): Promise<void> {
  const existing = await db
    .select()
    .from(lpPositions)
    .where(
      and(
        eq(lpPositions.marketPda, params.marketPda),
        eq(lpPositions.userId, params.userId),
      ),
    )
    .limit(1);
  if (existing[0]) {
    await db
      .update(lpPositions)
      .set({
        lpSharesRaw: params.lpSharesRaw,
        usdcContributedE6: params.usdcContributedE6,
        withdrawn: params.withdrawn ?? existing[0].withdrawn,
        updatedAt: new Date(),
      })
      .where(eq(lpPositions.id, existing[0].id));
  } else {
    await db.insert(lpPositions).values({
      marketPda: params.marketPda,
      userId: params.userId,
      lpSharesRaw: params.lpSharesRaw,
      usdcContributedE6: params.usdcContributedE6,
      withdrawn: params.withdrawn ?? false,
    });
  }
}

async function assertFeeLedgerConservation(
  db: ReturnType<typeof getDb>,
  marketPda: string,
): Promise<number> {
  const tradeRows = await db
    .select()
    .from(trades)
    .where(eq(trades.marketPda, marketPda));
  if (tradeRows.length === 0) {
    throw new Error(`No trades persisted for market ${marketPda}`);
  }
  for (const trade of tradeRows) {
    const ledgerRows = await db
      .select()
      .from(feeLedger)
      .where(eq(feeLedger.tradeId, trade.id));
    const sum = ledgerRows.reduce((acc, row) => acc + row.amountUsdcE6, 0n);
    if (sum !== trade.creatorFeeUsdcE6) {
      throw new Error(
        `fee_ledger conservation failed for trade ${trade.id}: ${sum}n != ${trade.creatorFeeUsdcE6}n`,
      );
    }
    if (ledgerRows.length !== 4 && ledgerRows.length < 4) {
      throw new Error(
        `fee_ledger for trade ${trade.id} has ${ledgerRows.length} rows (<4 buckets)`,
      );
    }
  }
  return tradeRows.length;
}

async function assertNoPendingSentinel(
  db: ReturnType<typeof getDb>,
  marketPda: string,
): Promise<void> {
  const pending = await db
    .select()
    .from(trades)
    .where(
      and(
        eq(trades.marketPda, marketPda),
        like(trades.pmAmmTxSig, "pending:%"),
      ),
    );
  if (pending.length > 0) {
    throw new Error(
      `${pending.length} SOL wager(s) still have pending:% sentinels`,
    );
  }
}

async function waitUntil(targetTs: number, label: string): Promise<void> {
  const target = targetTs + 1;
  for (;;) {
    const now = Math.floor(Date.now() / 1000);
    const remaining = target - now;
    if (remaining <= 0) return;
    console.log(`[WAIT] ${remaining}s until ${label}...`);
    await Bun.sleep(Math.min(remaining, 30) * 1_000);
  }
}

// ---------------------------------------------------------------------------
// Dry run ($0 spend)
// ---------------------------------------------------------------------------

async function runDryRun(): Promise<void> {
  const config = getConfig();
  const connection = new Connection(config.heliusRpcUrl, {
    commitment: "confirmed",
    wsEndpoint: config.heliusWsUrl,
  });

  console.log("=== Wagenn Phase 1 Mainnet Canary — DRY RUN ($0 spend) ===\n");

  // 1. Genesis assertion.
  const genesis = await assertMainnetGenesis(connection);
  pass("Mainnet-Beta genesis", genesis);

  // 2. Live Helius priority fee.
  const priority = await getPriorityFeeMicroLamports(
    config.heliusRpcUrl,
    [PREDICT_PROGRAM_ID, MAINNET_USDC_MINT],
    config,
  );
  pass(
    "Helius getPriorityFeeEstimate",
    `${priority} µLamports/CU (clamped, dev caps=${config.devSafetyCaps})`,
  );

  const client = createPmammClient(connection);

  // 3. Live market + poolCache quoting latency.
  const allMarkets = await fetchAllMarkets(client);
  pass("Live markets discovered", `${allMarkets.length} (443-byte accounts)`);
  if (allMarkets.length === 0) {
    throw new Error("No live markets found to simulate against");
  }

  const nowSecs = Math.floor(Date.now() / 1000);
  const liveCandidate =
    allMarkets.find(
      (entry) =>
        !entry.account.resolved &&
        Number(entry.account.endTs.toString()) > nowSecs + 300 &&
        Number(entry.account.lZero.toString()) > 0,
    ) ??
    allMarkets.find(
      (entry) =>
        !entry.account.resolved &&
        Number(entry.account.lZero.toString()) > 0,
    ) ??
    allMarkets.find(
      (entry) => Number(entry.account.lZero.toString()) > 0,
    ) ??
    allMarkets[0];
  if (!liveCandidate) throw new Error("No usable live market");

  // If no future live-liquidity market exists, use a quote-only fallback for
  // the pure math and skip on-chain swap simulations (external state expired).
  const swapSimulationsAvailable =
    !liveCandidate.account.resolved &&
    Number(liveCandidate.account.endTs.toString()) > nowSecs + 300;
  const quoteNowSecs = swapSimulationsAvailable
    ? undefined
    : Number(liveCandidate.account.endTs.toString()) - 3_600;

  const marketPda = liveCandidate.publicKey.toBase58();
  const market = liveCandidate.account;
  const marketPk = liveCandidate.publicKey;
  ingestMarketAccount(marketPda, market);
  pass(
    "Selected live market",
    `${marketPda} (endTs ${market.endTs.toString()})${swapSimulationsAvailable ? "" : " · quote-only (no future live-liquidity market; on-chain swap sims skipped)"}`,
  );

  const buyQuote = warmQuote("usdcToYes", 1_000_000n);
  const sellQuote = warmQuote("yesToUsdc", 100_000n);

  function warmQuote(
    direction: "usdcToYes" | "yesToUsdc",
    amount: bigint,
  ): QuoteResult {
    const state = getPoolState(marketPda);
    if (!state) throw new Error("poolCache was not populated");
    const params = {
      direction,
      amountInRaw: amount,
      slippageBps: 100,
      missingAtaCount: 0,
      rentReimbUsdcE6: 0n,
      nowSecs: quoteNowSecs,
    } as const;
    // Warm up (JIT) once, then average 500 pure quotes.
    quotePool(state, params);
    const iterations = 500;
    const startNs = Bun.nanoseconds();
    let last: QuoteResult | null = null;
    for (let i = 0; i < iterations; i += 1) {
      last = quotePool(state, params);
    }
    const avgMs = (Bun.nanoseconds() - startNs) / 1_000_000 / iterations;
    if (!last) throw new Error("quotePool returned no result");
    if (avgMs >= 0.2) {
      throw new Error(`poolCache quote took ${avgMs.toFixed(4)} ms (>=0.2ms)`);
    }
    pass(
      `poolCache ${direction} quote`,
      `${avgMs.toFixed(4)} ms avg · ${last.priceBeforeBps}→${last.priceAfterBps} bps`,
    );
    return last;
  }

  // 4. Live Jupiter V2 /build → v0 tx <= 1232 bytes → simulate.
  const actor = await pickSimulationActor(connection, config);
  pass("Simulation actor", `${actor.pubkey.toBase58()} (${actor.source})`);

  const sizedJupiter = await fetchSizedJupiterBuild({
    inputMint: MAINNET_SOL_MINT,
    outputMint: MAINNET_USDC_MINT,
    amountRaw: 20_000_000n,
    // Very loose bound (50%) for the dry-run size/simulation check only; live
    // wagers use their own tighter bound in executeSolWager.
    slippageBps: 5_000,
    takerPubkey: actor.pubkey.toBase58(),
    feePayerPubkey: actor.pubkey,
    computeBudgetInstructions: buildComputeBudgetInstructions(
      1_400_000,
      priority,
    ),
    apiKey: config.jupiterApiKey,
  });
  const jupiterBuild = sizedJupiter.build;
  pass(
    "Jupiter route sizing",
    `${sizedJupiter.serializedBytes} bytes · ${sizedJupiter.usedDirectFallback ? "direct-route fallback (maxAccounts=20)" : "maxAccounts=32"} · <=1232`,
  );

  // Derive the live SOL/USD price from the same Jupiter quote (no hardcoding).
  const solUsdE6 =
    (BigInt(jupiterBuild.outAmount) * 1_000_000_000n) /
    BigInt(jupiterBuild.inAmount);
  if (solUsdE6 <= 0n) {
    throw new Error("Jupiter /build returned a non-positive SOL/USD quote");
  }
  pass(
    "Live SOL/USD (Jupiter /build)",
    `${solUsdE6} µUSD/SOL (~$${(Number(solUsdE6) / 1_000_000).toFixed(2)})`,
  );

  // Funding requirements from live dynamic rents + live SOL price.
  const rents = await loadRentTable(connection);
  const funding = computeCanaryFundingRequirements({ solUsdE6, ...rents });
  printFundingTable(funding, solUsdE6, rents);
  pass(
    "Canary funding requirements",
    `W1 min ${formatSol(funding.relayer.minSolLamports)} SOL / $${formatUsd(funding.relayer.minUsdcE6)} USDC · W2 min ${formatSol(funding.feeRouter.minSolLamports)} SOL / $${formatUsd(funding.feeRouter.minUsdcE6)} USDC`,
  );
  if (
    funding.feeRouter.recommendedSolLamports >=
    DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9
  ) {
    throw new Error(
      `W2 recommended SOL (${funding.feeRouter.recommendedSolLamports}n) must stay below the 0.03 SOL authority cap`,
    );
  }
  pass(
    "W2 authority SOL budget < 0.03 SOL",
    `min ${funding.feeRouter.minSolLamports}n / recommended ${funding.feeRouter.recommendedSolLamports}n < ${DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9}n`,
  );

  const jupiterInstructions = sizedJupiter.instructions;
  const jupiterAlts = sizedJupiter.alts;
  const compiledJupiter = await compileJupiterVersionedTx({
    connection,
    payerKey: actor.pubkey,
    instructions: jupiterInstructions,
    alts: jupiterAlts,
  });
  if (compiledJupiter.serializedBytes > 1_232) {
    throw new Error(
      `Jupiter Tx1 is ${compiledJupiter.serializedBytes} bytes (>1232)`,
    );
  }
  const jupiterSimulation = await simulateJupiterTx(
    connection,
    compiledJupiter.transaction,
  );
  pass(
    "Jupiter Tx1 (SOL→USDC)",
    `${compiledJupiter.serializedBytes} bytes · out ${jupiterBuild.outAmount} µUSDC · ${jupiterSimulation.unitsConsumed ?? "?"} CU · ${sizedJupiter.usedDirectFallback ? "direct fallback" : "maxAccounts=32"} · simulation OK`,
  );

  if (swapSimulationsAvailable) {
  // 5a. pm-AMM swap: buy + sell + missing ATAs + dynamic rent transfer.
  const plan = await planPmammSwap({
    connection,
    config,
    client,
    marketPda,
    market,
    wallet: actor.pubkey,
    relayer: actor.pubkey,
    direction: "usdcToYes",
    amountInRaw: 1_000_000n,
    // Accrual-aware quoting lets this tight 200 bps buy bound simulate cleanly.
    slippageBps: 200,
    solUsdE6,
    creatorAuthority: market.authority,
    enforceWagerCaps: false,
  });

  // R2 coverage: use a realistic non-zero sell minOutput from quotePool. The
  // actor receives YES from the buy ix earlier in this same tx, so this tests
  // the on-chain sell min_output semantics against live state ($0).
  const sellState = getPoolState(marketPda);
  if (!sellState) throw new Error("poolCache was not populated for the sell");
  // Quote the sell from the pool state *after* the buy in the same tx, so the
  // minOutput is realistic (the pre-buy price is a different market state).
  const postBuyState = poolAfterUsdcToYes(
    sellState,
    Number(plan.quote.netInRaw),
    nowSecs,
  );
  const r2SellQuote = quotePool(postBuyState, {
    direction: "yesToUsdc",
    amountInRaw: 100_000n,
    slippageBps: 200,
    missingAtaCount: plan.ataState.missingAtaCount,
    rentReimbUsdcE6: plan.rentReimbUsdcE6,
  });
  const buildSellInstruction = async (minOutput: bigint) =>
    client.ix.swap({
      signer: actor.pubkey,
      market: marketPk,
      direction: "yesToUsdc",
      amountIn: 100_000n,
      minOutput,
      creatorAuthority: market.authority,
    });

  // R2 ladder: find the tightest non-zero sell bound that live simulation
  // accepts. This quantifies the off-chain quote vs on-chain min_output gap.
  const r2Attempts: string[] = [];
  const r2Ladder = [200, 500, 1_000, 2_000, 5_000] as const;
  let pmammSwap: BuiltTx | null = null;
  let r2PassBps = 0;
  let r2PassMinOut = 0n;
  for (const bps of r2Ladder) {
    const minOut = (r2SellQuote.netOutRaw * BigInt(10_000 - bps)) / 10_000n;
    const attempt = await compileAndSimulate(connection, actor.pubkey, [
      ...plan.instructions,
      await buildSellInstruction(minOut),
    ]);
    if (attempt.bytes > 1_232) {
      throw new Error(`pm-AMM buy+sell is ${attempt.bytes} bytes (>1232)`);
    }
    if (!attempt.err) {
      pmammSwap = attempt;
      r2PassBps = bps;
      r2PassMinOut = minOut;
      r2Attempts.push(`@${bps}bps minOut=${minOut}n OK`);
      break;
    }
    r2Attempts.push(`@${bps}bps minOut=${minOut}n ${summarizeError(attempt.err)}`);
  }
  if (!pmammSwap) {
    info(
      "R2 sell minOut (net-vs-gross)",
      `no non-zero bound passed through 5000 bps: ${r2Attempts.join(" · ")} (quote netOut=${r2SellQuote.netOutRaw}n)`,
    );
    pmammSwap = await compileAndSimulate(connection, actor.pubkey, [
      ...plan.instructions,
      await buildSellInstruction(0n),
    ]);
    r2Attempts.push("@0n fallback OK");
    if (pmammSwap.bytes > 1_232 || pmammSwap.err) {
      throw new Error(
        `pm-AMM buy+sell failed: ${pmammSwap.bytes} bytes, err ${summarizeError(pmammSwap.err)}`,
      );
    }
  } else if (r2PassBps !== 200) {
    info(
      "R2 sell minOut (net-vs-gross)",
      `200bps failed; first pass: ${r2Attempts.join(" · ")} (quote netOut=${r2SellQuote.netOutRaw}n)`,
    );
  } else {
    pass(
      "R2 sell minOut (net-vs-gross)",
      `@200bps minOut=${r2PassMinOut}n simulation OK (quote netOut=${r2SellQuote.netOutRaw}n)`,
    );
  }
  pass(
    "pm-AMM swap (buy + sell + 2 ATAs + rent)",
    `${pmammSwap.bytes} bytes · ${plan.ataState.missingAtaCount} ATAs · rent ${plan.rentReimbUsdcE6}n µUSDC · ${pmammSwap.units ?? "?"} CU · buy minOut=${plan.quote.minOutRaw}n @${plan.quote.slippageBps}bps · sell minOut=${r2PassMinOut}n @${r2PassBps}bps · ${r2Attempts.join(" · ")}`,
  );
  } else {
    info(
      "pm-AMM swap simulation",
      "skipped: no future live-liquidity market (external state expired); instruction paths proven in prior runs",
    );
  }

  // 5a-ii. Idempotent USDC ATA creation for W1 / W2 / UserA / UserB.
  const usdcMint = new PublicKey(MAINNET_USDC_MINT);
  const w2Proxy = config.feeRouterPubkey
    ? new PublicKey(config.feeRouterPubkey)
    : Keypair.generate().publicKey;
  const userAProxy = Keypair.generate().publicKey;
  const userBProxy = Keypair.generate().publicKey;
  const idempotentAtas = [actor.pubkey, w2Proxy, userAProxy, userBProxy].map(
    (owner) =>
      buildIdempotentAtaInstruction({
        payer: actor.pubkey,
        owner,
        mint: usdcMint,
      }),
  );
  const idempotentTx = await compileAndSimulate(connection, actor.pubkey, [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
    ...idempotentAtas,
  ]);
  if (idempotentTx.bytes > 1_232 || idempotentTx.err) {
    throw new Error(
      `Idempotent USDC ATA creation failed: ${idempotentTx.bytes} bytes, err ${summarizeError(idempotentTx.err)}`,
    );
  }
  pass(
    "Idempotent USDC ATA creation (W1/W2/users)",
    `${idempotentTx.bytes} bytes · 4 ATAs · ${idempotentTx.units ?? "?"} CU · simulation OK`,
  );

  if (swapSimulationsAvailable) {
  // 5a-iii. A 0.000 SOL ephemeral user does a USDC swap with feePayer = W1.
  // The simulation actor funds the fresh user and pays fees; the user holds
  // no SOL, proving fee-payer separation ($0 spend).
  const freshUser = Keypair.generate();
  const freshUsdcAta = getAssociatedTokenAddressSync(
    usdcMint,
    freshUser.publicKey,
  );
  const actorUsdcAta = getAssociatedTokenAddressSync(usdcMint, actor.pubkey);
  const createFreshUsdcAta =
    createAssociatedTokenAccountIdempotentInstruction(
      actor.pubkey,
      freshUsdcAta,
      freshUser.publicKey,
      usdcMint,
    );
  const fundFresh = createTransferInstruction(
    actorUsdcAta,
    freshUsdcAta,
    actor.pubkey,
    funding.breakdown.userAFundingUsdcE6,
  );
  const zeroSolPlan = await planPmammSwap({
    connection,
    config,
    client,
    marketPda,
    market,
    wallet: freshUser.publicKey,
    relayer: actor.pubkey,
    direction: "usdcToYes",
    amountInRaw: 1_000_000n,
    slippageBps: 200,
    solUsdE6,
    creatorAuthority: market.authority,
    enforceWagerCaps: false,
  });
  const zeroBudget = zeroSolPlan.instructions.filter((ix) =>
    ix.programId.equals(ComputeBudgetProgram.programId),
  );
  const zeroBody = zeroSolPlan.instructions.filter(
    (ix) => !ix.programId.equals(ComputeBudgetProgram.programId),
  );
  const zeroSolTx = await compileAndSimulate(connection, actor.pubkey, [
    ...zeroBudget,
    createFreshUsdcAta,
    fundFresh,
    ...zeroBody,
  ]);
  if (zeroSolTx.bytes > 1_232 || zeroSolTx.err) {
    throw new Error(
      `0-SOL user USDC swap failed: ${zeroSolTx.bytes} bytes, err ${summarizeError(zeroSolTx.err)}`,
    );
  }
  pass(
    "0.000 SOL user USDC swap (feePayer=W1)",
    `${zeroSolTx.bytes} bytes · ${zeroSolTx.units ?? "?"} CU · user ${freshUser.publicKey.toBase58().slice(0, 6)}… · simulation OK`,
  );
  } else {
    info(
      "0.000 SOL user USDC swap",
      "skipped: no future live-liquidity market for the pm-AMM leg",
    );
  }

  // 5b. initializeVault ($5 min) + $3 YES / $2 NO commits at the on-chain
  // durations (60s commit, 14-day market).
  const vaultId = randomU48();
  const initializeVault = await buildInitializeVaultInstruction(client, {
    authority: actor.pubkey,
    vaultId,
    name: "Wagenn canary vault",
    commitDurationSecs: CANARY_COMMIT_DURATION_SECS,
    marketDurationSecs: CANARY_MARKET_DURATION_SECS,
    minTotal: CANARY_SEED_USDC_E6,
  });
  const commitYes = await buildVaultCommitInstruction(client, {
    signer: actor.pubkey,
    vault: client.vaultPda(vaultId),
    side: "yes",
    amount: 3_000_000n,
  });
  const commitNo = await buildVaultCommitInstruction(client, {
    signer: actor.pubkey,
    vault: client.vaultPda(vaultId),
    side: "no",
    amount: 2_000_000n,
  });
  const vaultTx = await compileAndSimulate(connection, actor.pubkey, [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
    initializeVault,
    commitYes,
    commitNo,
  ]);
  if (vaultTx.bytes > 1_232 || vaultTx.err) {
    throw new Error(
      `initializeVault+vaultCommit failed: ${vaultTx.bytes} bytes, err ${summarizeError(vaultTx.err)}`,
    );
  }
  pass(
    "14-day reusable market duration confirmed",
    `${CANARY_MARKET_DURATION_SECS}s = 14 days (PREDICT 300s..30d + Guardrail #10); commit ${CANARY_COMMIT_DURATION_SECS}s`,
  );
  pass(
    `initializeVault + $3 YES / $2 NO (${CANARY_MARKET_DURATION_LABEL})`,
    `${vaultTx.bytes} bytes · ${vaultTx.units ?? "?"} CU · simulation OK`,
  );

  // 5b-ii. launchVaultMarket and resolveMarket instruction sizing (launch needs
  // commit_end_ts passed and resolve needs market.endTs passed, so only size is
  // asserted here; the live flow waits for both).
  const launchIx = await buildLaunchVaultMarketInstruction(client, {
    payer: actor.pubkey,
    vault: client.vaultPda(vaultId),
    marketId: vaultId,
  });
  const resolveIx = await buildResolveMarketInstruction(client, {
    signer: w2Proxy,
    market: marketPk,
    side: "yes",
  });
  for (const [label, ix] of [
    ["launchVaultMarket", launchIx],
    ["resolveMarket", resolveIx],
  ] as const) {
    const sized = await compileJupiterVersionedTx({
      connection,
      payerKey: actor.pubkey,
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
        ix,
      ],
    });
    if (sized.serializedBytes > 1_232) {
      throw new Error(`${label} is ${sized.serializedBytes} bytes (>1232)`);
    }
    pass(`${label} size`, `${sized.serializedBytes} bytes · <=1232`);
  }

  if (swapSimulationsAvailable) {
  // 5c. depositLiquidity.
  const deposit = await buildDepositLiquidityInstruction(client, {
    signer: actor.pubkey,
    market: marketPk,
    amount: 1_000_000n,
  });
  const depositTx = await compileAndSimulate(connection, actor.pubkey, [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
    deposit,
  ]);
  if (depositTx.bytes > 1_232 || depositTx.err) {
    throw new Error(
      `depositLiquidity failed: ${depositTx.bytes} bytes, err ${summarizeError(depositTx.err)}`,
    );
  }
  pass(
    "depositLiquidity",
    `${depositTx.bytes} bytes · ${depositTx.units ?? "?"} CU · simulation OK`,
  );
  } else {
    info(
      "depositLiquidity simulation",
      "skipped: no future live-liquidity market (external state expired)",
    );
  }

  // 5d. CloseAccount rent reclaim (create empty ATA then close it).
  const reclaimAta = getAssociatedTokenAddressSync(market.yesMint, actor.pubkey);
  const reclaimTx = await compileAndSimulate(connection, actor.pubkey, [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
    createAssociatedTokenAccountInstruction(
      actor.pubkey,
      reclaimAta,
      actor.pubkey,
      market.yesMint,
    ),
    createCloseAccountInstruction(reclaimAta, actor.pubkey, actor.pubkey),
  ]);
  if (reclaimTx.bytes > 1_232 || reclaimTx.err) {
    throw new Error(
      `CloseAccount reclaim failed: err ${summarizeError(reclaimTx.err)}`,
    );
  }
  pass(
    "CloseAccount rent reclaim",
    `${reclaimTx.bytes} bytes · ${reclaimTx.units ?? "?"} CU · simulation OK`,
  );

  // 5e. claimWinnings (program closes outcome ATAs atomically; build + size always; simulation may
  // legitimately return InsufficientBalance when no winning shares exist).
  const resolved =
    allMarkets.find(
      (entry) => entry.account.resolved && entry.account.winningSide !== 0,
    ) ?? null;
  if (resolved) {
    const claimYesAta = getAssociatedTokenAddressSync(
      resolved.account.yesMint,
      actor.pubkey,
    );
    const claimNoAta = getAssociatedTokenAddressSync(
      resolved.account.noMint,
      actor.pubkey,
    );
    const [claimYesInfo, claimNoInfo] = await connection.getMultipleAccountsInfo(
      [claimYesAta, claimNoAta],
    );
    const claimAtaCreates = [];
    if (!claimYesInfo) {
      claimAtaCreates.push(
        createAssociatedTokenAccountInstruction(
          actor.pubkey,
          claimYesAta,
          actor.pubkey,
          resolved.account.yesMint,
        ),
      );
    }
    if (!claimNoInfo) {
      claimAtaCreates.push(
        createAssociatedTokenAccountInstruction(
          actor.pubkey,
          claimNoAta,
          actor.pubkey,
          resolved.account.noMint,
        ),
      );
    }
    const claimInstructions = [
      ...claimAtaCreates,
      ...(await buildClaimWinningsWithCloseInstructions({
        client,
        signer: actor.pubkey,
        market: resolved.publicKey,
        relayer: actor.pubkey,
        closeYesAta: claimYesAta,
        closeNoAta: claimNoAta,
      })),
    ];
    const claimTx = await compileAndSimulate(connection, actor.pubkey, [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      ...claimInstructions,
    ]);
    if (claimTx.bytes > 1_232) {
      throw new Error(`claimWinnings tx is ${claimTx.bytes} bytes (>1232)`);
    }
    if (claimTx.err == null) {
      pass(
        "claimWinnings (program closes ATAs)",
        `${claimTx.bytes} bytes · ${claimTx.units ?? "?"} CU · simulation OK`,
      );
    } else if (isInsufficientBalance(claimTx.err)) {
      info(
        "claimWinnings (program closes ATAs; size verified)",
        `${claimTx.bytes} bytes · expected InsufficientBalance (no unclaimed winning shares in live state)`,
      );
    } else {
      throw new Error(
        `claimWinnings simulation failed: ${summarizeError(claimTx.err)}`,
      );
    }
  } else {
    info(
      "claimWinnings (skipped)",
      "no resolved market with a winning side in live state",
    );
  }

  // 6. Summary.
  console.log("\n=== DRY RUN SUMMARY ===");
  console.log(`Checks: ${results.length} | PASS ${count("PASS")} | INFO ${count("INFO")} | FAIL ${count("FAIL")}`);
  console.log("No transaction was signed or broadcast. $0 spend.");
}

function count(status: Status): number {
  return results.filter((entry) => entry.status === status).length;
}

// ---------------------------------------------------------------------------
// Live micro-stake canary (hard-gated)
// ---------------------------------------------------------------------------

type RecordSignature = (
  label: string,
  signature: string | null | undefined,
) => void;

interface CreatePrivateMarketParams {
  readonly connection: Connection;
  readonly config: ReturnType<typeof getConfig>;
  readonly client: ReturnType<typeof createPmammClient>;
  readonly db: ReturnType<typeof getDb>;
  readonly relayer: Keypair;
  readonly authority: Keypair;
  readonly funding: CanaryFundingRequirements;
  readonly priority: number;
  readonly runId: string;
  readonly relayerLpUserId: string;
  readonly recordSig: RecordSignature;
}

/**
 * Create ONE reusable $5 private test market via the Commitment Vault flow:
 * initializeVault (W2 authority) → vaultCommit $3 YES + $2 NO (W1) → wait for
 * commit_end_ts → launchVaultMarket (payer W1, permissionless) → claimCommitter
 * (W1). The launched market's authority is W2 (FEE_ROUTER_PUBKEY).
 */
async function createPrivateTestMarket(
  params: CreatePrivateMarketParams,
): Promise<{ marketPk: PublicKey; market: MarketAccount; vaultId: number }> {
  const { connection, config, client, db, relayer, authority, funding } = params;
  const w1 = relayer.publicKey;
  const w2 = authority.publicKey;
  const vaultId = randomU48();
  const vaultPk = client.vaultPda(vaultId);

  if (CANARY_SEED_USDC_E6 > DEV_SAFETY_CAPS.MAX_SEED_USDC_E6) {
    throw new Error("Canary seed exceeds DEV_SAFETY_CAPS max seed");
  }

  const w2Before = BigInt(await connection.getBalance(w2, "confirmed"));
  const initIx = await buildInitializeVaultInstruction(client, {
    authority: w2,
    vaultId,
    name: CANARY_MARKET_QUESTION,
    commitDurationSecs: CANARY_COMMIT_DURATION_SECS,
    marketDurationSecs: CANARY_MARKET_DURATION_SECS,
    minTotal: CANARY_SEED_USDC_E6,
  });
  const initRes = await sendAuthorityTransaction({
    connection,
    config,
    authorityOp: "initializeVault",
    instructions: [
      ...buildComputeBudgetInstructions(400_000, params.priority),
      initIx,
    ],
    feePayer: w2,
    signers: [authority],
    maxSolSpendLamports: funding.feeRouter.recommendedSolLamports,
    idempotencyKey: `${params.runId}:initializeVault`,
  });
  params.recordSig("initializeVault", initRes.signature);
  const w2After = BigInt(await connection.getBalance(w2, "confirmed"));
  const w2Spend = w2Before - w2After;
  if (w2Spend > DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9) {
    throw new Error(
      `initializeVault W2 spend ${w2Spend}n exceeds the 0.03 SOL cap`,
    );
  }
  pass(
    "initializeVault (W2 authority)",
    `vault ${vaultPk.toBase58()} · W2 spend ${w2Spend}n lamports (< 0.03 SOL)`,
  );

  const initialVault = await client.fetchVault(vaultPk);
  if (!initialVault) throw new Error("Vault was not created on-chain");

  const commitYes = await buildVaultCommitInstruction(client, {
    signer: w1,
    vault: vaultPk,
    side: "yes",
    amount: 3_000_000n,
  });
  const commitNo = await buildVaultCommitInstruction(client, {
    signer: w1,
    vault: vaultPk,
    side: "no",
    amount: 2_000_000n,
  });
  const commitRes = await sendGuardedTransaction({
    connection,
    feePayer: w1,
    signers: [relayer],
    instructions: [
      ...buildComputeBudgetInstructions(400_000, params.priority),
      commitYes,
      commitNo,
    ],
    config,
    idempotencyKey: `${params.runId}:vaultCommits`,
  });
  params.recordSig("vaultCommit $3 YES + $2 NO", commitRes.signature);
  pass("Commitment Vault seed $3 YES + $2 NO", `from W1 · ${commitRes.serializedBytes} B`);

  await waitUntil(
    Number(initialVault.commitEndTs.toString()),
    "commit phase end (launch eligibility)",
  );

  const marketId = vaultId;
  const marketPk = client.marketPda(marketId);
  const launchIx = await buildLaunchVaultMarketInstruction(client, {
    payer: w1,
    vault: vaultPk,
    marketId,
  });
  const launchRes = await sendGuardedTransaction({
    connection,
    feePayer: w1,
    signers: [relayer],
    instructions: [
      ...buildComputeBudgetInstructions(1_400_000, params.priority),
      launchIx,
    ],
    config,
    idempotencyKey: `${params.runId}:launchVaultMarket`,
  });
  params.recordSig("launchVaultMarket", launchRes.signature);
  pass(
    "launchVaultMarket (payer W1, permissionless)",
    `${marketPk.toBase58()} · ${launchRes.serializedBytes} B`,
  );

  const market = await client.fetchMarket(marketPk);
  if (!market) throw new Error("Launched market not found on-chain");
  if (market.authority.toBase58() !== w2.toBase58()) {
    throw new Error(
      `Launched market authority ${market.authority.toBase58()} != FEE_ROUTER_PUBKEY ${w2.toBase58()}`,
    );
  }

  // F13: persist the markets row IMMEDIATELY after launch (before
  // claimCommitter/persistLpPosition) so the lp_positions.market_pda FK exists.
  await ensureMarketRow(db, {
    marketPda: marketPk.toBase58(),
    question: CANARY_MARKET_QUESTION,
    expiryTs: BigInt(market.endTs.toString()),
    resolverWallet: w2.toBase58(),
    status: "LIVE",
  });

  const claimIx = await buildClaimCommitterInstruction(client, {
    signer: w1,
    vault: vaultPk,
    market: marketPk,
  });
  const claimRes = await sendGuardedTransaction({
    connection,
    feePayer: w1,
    signers: [relayer],
    instructions: [
      ...buildComputeBudgetInstructions(400_000, params.priority),
      claimIx,
    ],
    config,
    idempotencyKey: `${params.runId}:claimCommitter`,
  });
  params.recordSig("claimCommitter", claimRes.signature);

  const lp = await client.fetchLpPosition(marketPk, w1);
  if (lp) {
    // F12: on-chain shares are i80f48; shift >>48 for Postgres bigint.
    await persistLpPosition(db, {
      marketPda: marketPk.toBase58(),
      userId: params.relayerLpUserId,
      lpSharesRaw: i80f48SharesToScaledBigInt(BigInt(lp.shares.toString())),
      usdcContributedE6: CANARY_SEED_USDC_E6,
    });
  }
  pass(
    "claimCommitter (LP position)",
    `W1 LP shares ${lp ? i80f48SharesToScaledBigInt(BigInt(lp.shares.toString())).toString() : "0"} µUSDC (raw ${lp?.shares.toString() ?? "0"})`,
  );

  return { marketPk, market, vaultId };
}

/** Claim winnings for a user and atomically close empty outcome ATAs. */
async function claimWinningsForUser(params: {
  connection: Connection;
  config: ReturnType<typeof getConfig>;
  client: ReturnType<typeof createPmammClient>;
  relayer: Keypair;
  userKeypair: Keypair;
  marketPk: PublicKey;
  market: MarketAccount;
  priority: number;
  runId: string;
  label: string;
  recordSig: RecordSignature;
}): Promise<void> {
  const userPubkey = params.userKeypair.publicKey;
  const yesAta = getAssociatedTokenAddressSync(
    params.market.yesMint,
    userPubkey,
  );
  const noAta = getAssociatedTokenAddressSync(
    params.market.noMint,
    userPubkey,
  );
  const ataCreates = [
    createAssociatedTokenAccountIdempotentInstruction(
      params.relayer.publicKey,
      yesAta,
      userPubkey,
      params.market.yesMint,
    ),
    createAssociatedTokenAccountIdempotentInstruction(
      params.relayer.publicKey,
      noAta,
      userPubkey,
      params.market.noMint,
    ),
  ];
  const claimIxs = await buildClaimWinningsWithCloseInstructions({
    client: params.client,
    signer: userPubkey,
    market: params.marketPk,
    relayer: params.relayer.publicKey,
    closeYesAta: yesAta,
    closeNoAta: noAta,
  });
  const result = await sendGuardedTransaction({
    connection: params.connection,
    feePayer: params.relayer.publicKey,
    signers: [params.relayer, params.userKeypair],
    instructions: [
      ...buildComputeBudgetInstructions(1_400_000, params.priority),
      ...ataCreates,
      ...claimIxs,
    ],
    config: params.config,
    idempotencyKey: `${params.runId}:claim:${userPubkey.toBase58()}`,
  });
  if (!result.signature) {
    throw new Error(`${params.label} claimWinnings returned no signature`);
  }
  params.recordSig(`${params.label} claimWinnings (program closes ATAs)`, result.signature);
  pass(
    `${params.label} claimWinnings (program closes ATAs)`,
    `${result.serializedBytes} B · rent returns to W1`,
  );
}

/**
 * F16 — settle W1's LP position AFTER `resolveMarket`.
 *
 * Proven live sequence: `claimLpResiduals` mints YES+NO to W1, then
 * `claimWinnings` burns both, pays the winning side at $1/share, and closes
 * the outcome ATAs atomically. `withdrawLiquidity` is never called here
 * (post-resolution it fails `MarketAlreadyResolved 6000`).
 */
async function settleResolvedRelayerLiquidity(params: {
  connection: Connection;
  config: ReturnType<typeof getConfig>;
  client: ReturnType<typeof createPmammClient>;
  db: ReturnType<typeof getDb>;
  relayer: Keypair;
  marketPk: PublicKey;
  market: MarketAccount;
  priority: number;
  runId: string;
  relayerLpUserId: string;
  contributedUsdcE6: bigint;
  recordSig: RecordSignature;
}): Promise<void> {
  const w1 = params.relayer.publicKey;
  const lp = await params.client.fetchLpPosition(params.marketPk, w1);
  if (!lp) {
    info("claimLpResiduals", "no on-chain LpPosition to settle");
    return;
  }
  const scaledShares = i80f48SharesToScaledBigInt(BigInt(lp.shares.toString()));
  if (scaledShares <= 0n) {
    info("claimLpResiduals", "LP position has zero shares");
    return;
  }

  const yesAta = getAssociatedTokenAddressSync(params.market.yesMint, w1);
  const noAta = getAssociatedTokenAddressSync(params.market.noMint, w1);
  const usdcBefore = await getUsdcBalance(params.connection, w1);

  const instructions = [
    ...buildComputeBudgetInstructions(1_400_000, params.priority),
    createAssociatedTokenAccountIdempotentInstruction(
      w1,
      yesAta,
      w1,
      params.market.yesMint,
    ),
    createAssociatedTokenAccountIdempotentInstruction(
      w1,
      noAta,
      w1,
      params.market.noMint,
    ),
    await buildClaimLpResidualsInstruction(params.client, {
      signer: w1,
      market: params.marketPk,
    }),
    ...(await buildClaimWinningsWithCloseInstructions({
      client: params.client,
      signer: w1,
      market: params.marketPk,
      relayer: w1,
    })),
  ];

  const result = await sendGuardedTransaction({
    connection: params.connection,
    feePayer: w1,
    signers: [params.relayer],
    instructions,
    config: params.config,
    idempotencyKey: `${params.runId}:postResolveSettlement`,
  });
  params.recordSig(
    "claimLpResiduals + claimWinnings (W1)",
    result.signature,
  );

  const usdcAfter = await getUsdcBalance(params.connection, w1);
  const recovered = usdcAfter > usdcBefore ? usdcAfter - usdcBefore : 0n;
  pass(
    "Post-resolution W1 LP recovery",
    `claimLpResiduals + claimWinnings · +${recovered} µUSDC ($${(Number(recovered) / 1_000_000).toFixed(6)}) · ${result.serializedBytes} B`,
  );

  await persistLpPosition(params.db, {
    marketPda: params.marketPk.toBase58(),
    userId: params.relayerLpUserId,
    lpSharesRaw: scaledShares,
    usdcContributedE6: params.contributedUsdcE6,
    withdrawn: true,
  });
}

async function runLive(options: CliOptions): Promise<void> {
  const config = getConfig();
  if (!config.liveTradingEnabled) {
    throw new Error("Refusing --live: LIVE_TRADING_ENABLED must be true");
  }
  if (!config.authorityOpsEnabled) {
    throw new Error("Refusing --live: AUTHORITY_OPS_ENABLED must be true");
  }
  if (!config.devSafetyCaps) {
    throw new Error("Refusing --live: DEV_SAFETY_CAPS must be true");
  }
  if (!config.wagennMasterKekHex) {
    throw new Error("Refusing --live: WAGENN_MASTER_KEK_HEX must be set");
  }

  // Validate the authority key derives to FEE_ROUTER_PUBKEY before spending.
  const authority = loadAuthorityKeypair(config);

  const connection = new Connection(config.heliusRpcUrl, {
    commitment: "confirmed",
    wsEndpoint: config.heliusWsUrl,
  });
  const genesis = await assertMainnetGenesis(connection);
  console.log("=== Wagenn Phase 1 Mainnet Canary — LIVE ($1–$2 micro-stake) ===");
  console.log(`Genesis: ${genesis}`);

  const db = getDb();
  const kek = parseKekHex(config.wagennMasterKekHex);
  const relayer = loadRelayerKeypair(config);
  const client = createPmammClient(connection);
  const w1 = relayer.publicKey;
  const w2 = authority.publicKey;
  const runId = `canary:${Date.now()}`;
  const signatures: Array<{ label: string; signature: string }> = [];
  const recordSig: RecordSignature = (label, signature) => {
    if (signature) signatures.push({ label, signature });
  };

  const solUsdE6 = await deriveSolUsdE6FromJupiter(config, w1.toBase58());
  pass(
    "Live SOL/USD (Jupiter /build)",
    `${solUsdE6} µUSD/SOL (~$${(Number(solUsdE6) / 1_000_000).toFixed(2)})`,
  );

  const rents = await loadRentTable(connection);
  const funding = computeCanaryFundingRequirements({ solUsdE6, ...rents });
  printFundingTable(funding, solUsdE6, rents);
  if (
    funding.feeRouter.recommendedSolLamports >=
    DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9
  ) {
    throw new Error("W2 funding recommendation exceeds the 0.03 SOL cap");
  }

  // 1. Ephemeral users (DB provisioning only — no transaction yet).
  const userA = await getOrCreateUserWallet(db, kek, {
    tgId: CANARY_USER_A_TG_ID,
    username: "canary-usdc",
  });
  const userB = await getOrCreateUserWallet(db, kek, {
    tgId: CANARY_USER_B_TG_ID,
    username: "canary-sol",
  });
  for (const [label, user] of [
    ["User A", userA],
    ["User B", userB],
  ] as const) {
    if (
      !user.user.encSecretKeyB64 ||
      !user.user.encIvB64 ||
      !user.user.encAuthTagB64
    ) {
      throw new Error(`${label} wallet is missing its encrypted envelope`);
    }
  }
  pass(
    "Ephemeral canary wallets",
    `A ${userA.publicKey.toBase58()} · B ${userB.publicKey.toBase58()}`,
  );

  // 2. Smart pre-flight: exact REMAINING needs for THIS run. No tx is sent
  //    until all balances/ATAs are proven sufficient.
  const relayerBal = await checkRelayerBalance(connection, w1, (info) => {
    console.warn(
      `[WARN] W1 relayer balance ${info.lamports}n lamports is below 0.25 SOL`,
    );
  });
  const w1UsdcBefore = await getUsdcBalance(connection, w1);
  const w2SolBefore = BigInt(await connection.getBalance(w2, "confirmed"));
  const w2UsdcBefore = await getUsdcBalance(connection, w2);
  const userAExistingUsdc = await getUsdcBalance(connection, userA.publicKey);
  const userBExistingSol = BigInt(
    await connection.getBalance(userB.publicKey, "confirmed"),
  );

  const usdcMint = new PublicKey(MAINNET_USDC_MINT);
  const usdcAtaOwners = [w1, w2, userA.publicKey, userB.publicKey];
  const usdcAtaInfos = await Promise.all(
    usdcAtaOwners.map((owner) =>
      connection.getAccountInfo(
        getAssociatedTokenAddressSync(usdcMint, owner, true),
      ),
    ),
  );
  const missingUsdcAtaOwners = usdcAtaOwners.filter(
    (_, index) => !usdcAtaInfos[index],
  );
  const missingUsdcAtaRent =
    rents.rentLamports165 * BigInt(missingUsdcAtaOwners.length);

  // Only top up what the ephemeral users are actually missing.
  const userATopUp =
    funding.breakdown.userAFundingUsdcE6 > userAExistingUsdc
      ? funding.breakdown.userAFundingUsdcE6 - userAExistingUsdc
      : 0n;
  const userBTopUp =
    funding.breakdown.relayerUserBFundingLamports > userBExistingSol
      ? funding.breakdown.relayerUserBFundingLamports - userBExistingSol
      : 0n;

  const w1RequiredSol =
    // launch (market + 2 mints + 2 metadata + creation fee + market-vault ATA)
    funding.breakdown.relayerMarketRentLamports +
    funding.breakdown.relayerMintRentLamports +
    funding.breakdown.relayerMetadataRentLamports +
    funding.breakdown.relayerMetadataCreationFeeLamports +
    funding.breakdown.relayerMarketVaultAtaRentLamports +
    // commit position + LP position
    funding.breakdown.relayerCommitPositionRentLamports +
    funding.breakdown.relayerLpPositionRentLamports +
    // missing outcome ATAs (fresh 14-day market: all 6 are missing)
    funding.breakdown.relayerOutcomeAtaRentsLamports +
    // missing mainnet USDC ATAs
    missingUsdcAtaRent +
    // User B top-up
    userBTopUp +
    // tx fees + W1 rent-exempt reserve
    funding.breakdown.relayerTxFeeBufferLamports +
    FEE_PAYER_RENT_EXEMPT_RESERVE_LAMPORTS;

  const w1RequiredUsdc =
    funding.breakdown.seedUsdcE6 +
    funding.breakdown.lpDepositUsdcE6 +
    userATopUp;
  const w2RequiredSol = funding.feeRouter.minSolLamports; // 4,271,960 incl. 650,240

  pass(
    "Pre-flight balances",
    `W1 ${formatSol(relayerBal.lamports)} SOL / $${formatUsd(w1UsdcBefore)} USDC · W2 ${formatSol(w2SolBefore)} SOL / $${formatUsd(w2UsdcBefore)} USDC · User A $${formatUsd(userAExistingUsdc)} USDC · User B ${formatSol(userBExistingSol)} SOL`,
  );
  pass(
    "Pre-flight USDC ATAs",
    `${usdcAtaOwners.length - missingUsdcAtaOwners.length}/4 exist; ${missingUsdcAtaOwners.length} need creation`,
  );
  pass(
    "Pre-flight remaining need",
    `W1 ${formatSol(w1RequiredSol)} SOL / $${formatUsd(w1RequiredUsdc)} USDC · W2 ${formatSol(w2RequiredSol)} SOL · User A top-up $${formatUsd(userATopUp)} · User B top-up ${formatSol(userBTopUp)} SOL`,
  );

  const deficitW1Sol =
    w1RequiredSol > relayerBal.lamports
      ? w1RequiredSol - relayerBal.lamports
      : 0n;
  const deficitW1Usdc =
    w1RequiredUsdc > w1UsdcBefore ? w1RequiredUsdc - w1UsdcBefore : 0n;
  const deficitW2Sol =
    w2RequiredSol > w2SolBefore ? w2RequiredSol - w2SolBefore : 0n;
  if (deficitW1Sol > 0n || deficitW1Usdc > 0n || deficitW2Sol > 0n) {
    throw new Error(
      `PRE-FLIGHT FAILED before any tx broadcast — W1 SOL have ${relayerBal.lamports}, need ${w1RequiredSol} (deficit ${deficitW1Sol} = ${formatSol(deficitW1Sol)} SOL); W1 USDC have ${w1UsdcBefore}, need ${w1RequiredUsdc} (deficit ${deficitW1Usdc} = $${formatUsd(deficitW1Usdc)}); W2 SOL have ${w2SolBefore}, need ${w2RequiredSol} (deficit ${deficitW2Sol} = ${formatSol(deficitW2Sol)} SOL).`,
    );
  }
  if (w2UsdcBefore < funding.feeRouter.minUsdcE6) {
    throw new Error(
      `PRE-FLIGHT FAILED — W2 USDC have ${w2UsdcBefore}, need ${funding.feeRouter.minUsdcE6}.`,
    );
  }
  pass(
    "Pre-flight PASS",
    "all W1/W2/UserA/UserB balances and USDC ATAs sufficient for this run",
  );

  const priority = await getPriorityFeeMicroLamports(
    config.heliusRpcUrl,
    [w1.toBase58(), w2.toBase58()],
    config,
  );

  if (missingUsdcAtaOwners.length > 0) {
    const ataRes = await ensureUsdcAtasLive({
      connection,
      config,
      relayer,
      owners: missingUsdcAtaOwners,
      priority,
      idempotencyKey: `${runId}:usdc-atas`,
    });
    recordSig("Idempotent USDC ATAs", ataRes.signature);
    pass(
      "Idempotent USDC ATAs",
      `${missingUsdcAtaOwners.length} created · ${ataRes.serializedBytes} B`,
    );
  } else {
    info("Idempotent USDC ATAs", "all 4 already exist (no tx needed)");
  }

  const relayerLpUser = await ensureRelayerLpUser(db, w1.toBase58());

  // 3. Attempt 7: create a FRESH 14-day market by default. A stale
  //    PRIVATE_TEST_MARKET_PDA in .env is ignored unless --reuse-market is
  //    explicitly passed.
  let marketPk: PublicKey;
  let market: MarketAccount;
  let createdMarket = false;
  if (options.reuseMarket) {
    marketPk = new PublicKey(options.reuseMarket);
    const fetched = await client.fetchMarket(marketPk);
    if (!fetched) {
      throw new Error(
        `--reuse-market ${marketPk.toBase58()} not found on-chain`,
      );
    }
    market = fetched;
    if (market.resolved) {
      throw new Error(`--reuse-market ${marketPk.toBase58()} is resolved`);
    }
    if (Number(market.endTs.toString()) <= Math.floor(Date.now() / 1000)) {
      throw new Error(`--reuse-market ${marketPk.toBase58()} has expired`);
    }
    if (market.authority.toBase58() !== w2.toBase58()) {
      throw new Error(
        `--reuse-market authority ${market.authority.toBase58()} != FEE_ROUTER_PUBKEY ${w2.toBase58()}`,
      );
    }
    const remaining = Number(market.endTs.toString()) - Math.floor(Date.now() / 1000);
    pass(
      "Reusing explicitly requested market",
      `${marketPk.toBase58()} · ~${Math.ceil(remaining / 86_400)}d remaining`,
    );
  } else {
    if (config.privateTestMarketPda) {
      info(
        "Ignoring stale PRIVATE_TEST_MARKET_PDA",
        `Attempt 7 creates a fresh 14-day market (use --reuse-market ${config.privateTestMarketPda} to reuse)`,
      );
    }
    const created = await createPrivateTestMarket({
      connection,
      config,
      client,
      db,
      relayer,
      authority,
      funding,
      priority,
      runId,
      relayerLpUserId: relayerLpUser.id,
      recordSig,
    });
    marketPk = created.marketPk;
    market = created.market;
    createdMarket = true;
    const remaining = Number(market.endTs.toString()) - Math.floor(Date.now() / 1000);
    pass(
      "Created fresh 14-day market",
      `${marketPk.toBase58()} · ${CANARY_MARKET_DURATION_LABEL} · ~${Math.ceil(remaining / 86_400)}d remaining`,
    );
  }
  console.log(`\nPRIVATE_TEST_MARKET_PDA=${marketPk.toBase58()}\n`);

  await ensureMarketRow(db, {
    marketPda: marketPk.toBase58(),
    question: CANARY_MARKET_QUESTION,
    expiryTs: BigInt(market.endTs.toString()),
    resolverWallet: w2.toBase58(),
    status: "LIVE",
  });

  // 4. Co-Host depositLiquidity $1.00 from W1 + lp_positions persistence.
  const marketPda = marketPk.toBase58();
  const depositIx = await buildDepositLiquidityInstruction(client, {
    signer: w1,
    market: marketPk,
    amount: CANARY_LP_DEPOSIT_USDC_E6,
  });
  const depositRes = await sendGuardedTransaction({
    connection,
    feePayer: w1,
    signers: [relayer],
    instructions: [
      ...buildComputeBudgetInstructions(1_400_000, priority),
      depositIx,
    ],
    config,
    idempotencyKey: `${runId}:depositLiquidity`,
  });
  recordSig("depositLiquidity $1.00", depositRes.signature);
  const lpAfterDeposit = await client.fetchLpPosition(marketPk, w1);
  const contributedUsdcE6 = createdMarket
    ? CANARY_SEED_USDC_E6 + CANARY_LP_DEPOSIT_USDC_E6
    : CANARY_LP_DEPOSIT_USDC_E6;
  if (lpAfterDeposit) {
    await persistLpPosition(db, {
      marketPda,
      userId: relayerLpUser.id,
      lpSharesRaw: i80f48SharesToScaledBigInt(
        BigInt(lpAfterDeposit.shares.toString()),
      ),
      usdcContributedE6: contributedUsdcE6,
    });
  }
  pass(
    "Co-Host depositLiquidity $1.00",
    `deposited from W1 · LP shares ${lpAfterDeposit ? i80f48SharesToScaledBigInt(BigInt(lpAfterDeposit.shares.toString())).toString() : "0"} µUSDC (raw ${lpAfterDeposit?.shares.toString() ?? "0"})`,
  );

  // 5. Fund User A (USDC only, 0.000 SOL) → USDC-only wager.
  const userAUsdcAta = getAssociatedTokenAddressSync(
    new PublicKey(MAINNET_USDC_MINT),
    userA.publicKey,
  );
  const w1UsdcAta = getAssociatedTokenAddressSync(
    new PublicKey(MAINNET_USDC_MINT),
    w1,
  );
  if (userATopUp > 0n) {
    const fundARes = await sendGuardedTransaction({
      connection,
      feePayer: w1,
      signers: [relayer],
      instructions: [
        ...buildComputeBudgetInstructions(200_000, priority),
        createTransferInstruction(w1UsdcAta, userAUsdcAta, w1, userATopUp),
      ],
      config,
      idempotencyKey: `${runId}:fundUserA`,
    });
    recordSig("fund User A top-up (USDC)", fundARes.signature);
    pass(
      "User A topped up (USDC only, 0.000 SOL)",
      `$${formatUsd(userATopUp)} from W1 (existing $${formatUsd(userAExistingUsdc)})`,
    );
  } else {
    info(
      "User A funding",
      `already funded ($${formatUsd(userAExistingUsdc)} >= $${formatUsd(funding.breakdown.userAFundingUsdcE6)}); no top-up tx`,
    );
  }

  const wagerA = await withDecryptedKeypair(
    {
      encSecretKeyB64: userA.user.encSecretKeyB64 as string,
      encIvB64: userA.user.encIvB64 as string,
      encAuthTagB64: userA.user.encAuthTagB64 as string,
    },
    kek,
    async (userKeypair) =>
      executeUsdcWager({
        connection,
        config,
        db,
        user: {
          userId: userA.user.id,
          wallet: userKeypair,
          userMaxTxUsdcE6: userA.user.maxTxUsdcE6,
        },
        relayer,
        marketPda,
        direction: "usdcToYes",
        amountUsdcE6: 1_000_000n,
        slippageBps: 200,
        solUsdE6,
        sourcePlatform: "TELEGRAM",
        idempotencyKey: `${runId}:userA-wager`,
        dryRunOnly: false,
      }),
  );
  recordSig("User A USDC-only wager", wagerA.pmAmmTxSig);
  if (!wagerA.tradeId || !wagerA.pmAmmTxSig) {
    throw new Error("User A USDC-only wager did not persist a trade");
  }
  pass(
    "User A USDC-only wager (0.000 SOL)",
    `$1.00 usdcToYes · sig ${wagerA.pmAmmTxSig} · rent ${wagerA.rentReimbUsdcE6}n`,
  );
  await assertFeeLedgerConservation(db, marketPda);

  // 6. Fund User B (0.025 SOL) + pre-create outcome ATAs (W1-sponsored) so the
  // full Jupiter USDC output can be wagered without a rent deficit.
  const userBYesAta = getAssociatedTokenAddressSync(
    market.yesMint,
    userB.publicKey,
  );
  const userBNoAta = getAssociatedTokenAddressSync(
    market.noMint,
    userB.publicKey,
  );
  const userBAtaRes = await sendGuardedTransaction({
    connection,
    feePayer: w1,
    signers: [relayer],
    instructions: [
      ...buildComputeBudgetInstructions(400_000, priority),
      createAssociatedTokenAccountIdempotentInstruction(
        w1,
        userBYesAta,
        userB.publicKey,
        market.yesMint,
      ),
      createAssociatedTokenAccountIdempotentInstruction(
        w1,
        userBNoAta,
        userB.publicKey,
        market.noMint,
      ),
    ],
    config,
    idempotencyKey: `${runId}:userB-outcome-atas`,
  });
  recordSig("User B outcome ATAs", userBAtaRes.signature);

  if (userBTopUp > 0n) {
    const fundBRes = await sendGuardedTransaction({
      connection,
      feePayer: w1,
      signers: [relayer],
      instructions: [
        ...buildComputeBudgetInstructions(200_000, priority),
        SystemProgram.transfer({
          fromPubkey: w1,
          toPubkey: userB.publicKey,
          lamports: userBTopUp,
        }),
      ],
      config,
      idempotencyKey: `${runId}:fundUserB`,
    });
    recordSig("fund User B top-up SOL", fundBRes.signature);
    pass(
      "User B topped up",
      `${formatSol(userBTopUp)} SOL from W1 (existing ${formatSol(userBExistingSol)} SOL)`,
    );
  } else {
    info(
      "User B funding",
      `already funded (${formatSol(userBExistingSol)} SOL >= ${formatSol(funding.breakdown.relayerUserBFundingLamports)} SOL); no top-up tx`,
    );
  }

  const wagerB = await withDecryptedKeypair(
    {
      encSecretKeyB64: userB.user.encSecretKeyB64 as string,
      encIvB64: userB.user.encIvB64 as string,
      encAuthTagB64: userB.user.encAuthTagB64 as string,
    },
    kek,
    async (userKeypair) =>
      executeSolWager({
        connection,
        config,
        db,
        user: {
          userId: userB.user.id,
          wallet: userKeypair,
          userMaxTxUsdcE6: userB.user.maxTxUsdcE6,
        },
        relayer,
        marketPda,
        direction: "usdcToYes",
        amountLamports: 20_000_000n,
        slippageBps: 500,
        solUsdE6,
        sourcePlatform: "TELEGRAM",
        idempotencyKey: `${runId}:userB-wager`,
        dryRunOnly: false,
      }),
  );
  recordSig("User B Jupiter Tx1", wagerB.jupiterTxSig);
  recordSig("User B pm-AMM Tx2", wagerB.pmAmmTxSig);
  if (
    wagerB.status !== "complete" ||
    !wagerB.jupiterTxSig ||
    !wagerB.pmAmmTxSig
  ) {
    throw new Error("User B SOL wager did not complete both transactions");
  }
  pass(
    "User B SOL wager (TWO_TX_IDEMPOTENT)",
    `0.02 SOL · jupiter ${wagerB.jupiterTxSig} · pm-amm ${wagerB.pmAmmTxSig}`,
  );
  await assertNoPendingSentinel(db, marketPda);
  await assertFeeLedgerConservation(db, marketPda);

  const postWagerMarket = await client.fetchMarket(marketPk);
  if (!postWagerMarket) throw new Error("Market disappeared after wagers");
  const remainingSecs =
    Number(postWagerMarket.endTs.toString()) - Math.floor(Date.now() / 1000);
  if (remainingSecs > CANARY_KEEP_OPEN_THRESHOLD_SECS) {
    info(
      "14-day reusable market kept OPEN for Phases 2–3",
      `endTs=${postWagerMarket.endTs.toString()} (~${Math.ceil(remainingSecs / 86_400)}d remaining; resolveMarket + claimWinnings + claimLpResiduals skipped to avoid MarketNotExpired 6003)`,
    );
  } else {
  // 7. Wait for market expiry, then authority resolveMarket (feePayer W2).
  const preWaitMarket = await client.fetchMarket(marketPk);
  if (!preWaitMarket) throw new Error("Market disappeared before expiry");
  await waitUntil(
    Number(preWaitMarket.endTs.toString()),
    "market expiry (resolve eligibility)",
  );

  const w2BeforeResolve = BigInt(await connection.getBalance(w2, "confirmed"));
  const resolveIx = await buildResolveMarketInstruction(client, {
    signer: w2,
    market: marketPk,
    side: "yes",
  });
  const resolveRes = await sendAuthorityTransaction({
    connection,
    config,
    authorityOp: "resolveMarket",
    instructions: [
      ...buildComputeBudgetInstructions(400_000, priority),
      resolveIx,
    ],
    feePayer: w2,
    signers: [authority],
    maxSolSpendLamports: funding.feeRouter.recommendedSolLamports,
    idempotencyKey: `${runId}:resolveMarket`,
  });
  recordSig("resolveMarket", resolveRes.signature);
  const w2AfterResolve = BigInt(await connection.getBalance(w2, "confirmed"));
  const resolveSpend = w2BeforeResolve - w2AfterResolve;
  if (resolveSpend > DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9) {
    throw new Error(
      `resolveMarket W2 spend ${resolveSpend}n exceeds the 0.03 SOL cap`,
    );
  }
  pass(
    "resolveMarket (W2 authority, feePayer W2)",
    `winningSide YES · W2 spend ${resolveSpend}n lamports (< 0.03 SOL)`,
  );

  const resolvedMarket = await client.fetchMarket(marketPk);
  if (!resolvedMarket || !resolvedMarket.resolved) {
    throw new Error("Market is not resolved on-chain after resolveMarket");
  }
  if (resolvedMarket.winningSide !== 1) {
    throw new Error(
      `Unexpected winningSide ${resolvedMarket.winningSide} (expected YES)`,
    );
  }

  // 8. Claim winnings (program closes outcome ATAs atomically) for both YES winners.
  await withDecryptedKeypair(
    {
      encSecretKeyB64: userA.user.encSecretKeyB64 as string,
      encIvB64: userA.user.encIvB64 as string,
      encAuthTagB64: userA.user.encAuthTagB64 as string,
    },
    kek,
    async (userKeypair) =>
      claimWinningsForUser({
        connection,
        config,
        client,
        relayer,
        userKeypair,
        marketPk,
        market: resolvedMarket,
        priority,
        runId,
        label: "User A",
        recordSig,
      }),
  );
  await withDecryptedKeypair(
    {
      encSecretKeyB64: userB.user.encSecretKeyB64 as string,
      encIvB64: userB.user.encIvB64 as string,
      encAuthTagB64: userB.user.encAuthTagB64 as string,
    },
    kek,
    async (userKeypair) =>
      claimWinningsForUser({
        connection,
        config,
        client,
        relayer,
        userKeypair,
        marketPk,
        market: resolvedMarket,
        priority,
        runId,
        label: "User B",
        recordSig,
      }),
  );

  // 9. Post-resolution: settle W1's LP via claimLpResiduals + claimWinnings
  //    (withdrawLiquidity fails MarketAlreadyResolved after resolution).
  await settleResolvedRelayerLiquidity({
    connection,
    config,
    client,
    db,
    relayer,
    marketPk,
    market: resolvedMarket,
    priority,
    runId,
    relayerLpUserId: relayerLpUser.id,
    contributedUsdcE6,
    recordSig,
  });
  }

  // 10. Final persistence reconciliation + Solscan links.
  const tradeCount = await assertFeeLedgerConservation(db, marketPda);
  await assertNoPendingSentinel(db, marketPda);
  pass(
    "Live fee_ledger conservation",
    `${tradeCount} trades · Σ fee_ledger == creator_fee for each`,
  );

  const marketDbRows = await db
    .select()
    .from(markets)
    .where(eq(markets.marketPda, marketPda))
    .limit(1);
  const uniqueTraders = marketDbRows[0]?.uniqueTraders ?? 0;
  if (uniqueTraders < 2) {
    throw new Error(
      `markets.unique_traders expected >= 2, got ${uniqueTraders}`,
    );
  }
  pass("markets.unique_traders", `${uniqueTraders} >= 2`);
  console.log("\n=== SOLSCAN SIGNATURES ===");
  for (const entry of signatures) {
    console.log(
      `- ${entry.label}: ${solscanTxUrl(entry.signature, "mainnet-beta")}`,
    );
  }
  console.log("\n=== LIVE SUMMARY ===");
  console.log(
    `Checks: ${results.length} | PASS ${count("PASS")} | FAIL ${count("FAIL")}`,
  );
  console.log(`\nPRIVATE_TEST_MARKET_PDA=${marketPk.toBase58()}\n`);
}

// ---------------------------------------------------------------------------
// Vault refund recovery mode (`--refund-vault <vaultPda>`)
// ---------------------------------------------------------------------------

/**
 * Diagnose (and optionally execute) a 1:1 refund of an unlaunched Commitment
 * Vault. `refund_commit` returns the committer's USDC from
 * `vault_collateral` to `user_collateral`; the on-chain guard is
 * `RefundNotAvailable 6037` (vault must be unlaunched and the commit phase
 * ended, either below threshold or without a launch).
 */
async function runRefundVault(options: CliOptions): Promise<void> {
  if (!options.refundVault) {
    throw new Error("--refund-vault requires a vault PDA argument");
  }

  const config = getConfig();
  const connection = new Connection(config.heliusRpcUrl, {
    commitment: "confirmed",
    wsEndpoint: config.heliusWsUrl,
  });
  const genesis = await assertMainnetGenesis(connection);
  const client = createPmammClient(connection);
  const relayer = loadRelayerKeypair(config);
  const vaultPk = new PublicKey(options.refundVault);

  console.log("=== WAGENN VAULT REFUND DIAGNOSTIC ($0 simulation by default) ===");
  console.log(`Genesis: ${genesis}`);
  console.log(`Vault: ${vaultPk.toBase58()}`);

  const vault = await client.fetchVault(vaultPk);
  if (!vault) {
    throw new Error(`Vault ${vaultPk.toBase58()} was not found on-chain`);
  }

  const now = Math.floor(Date.now() / 1000);
  const commitEndTs = Number(vault.commitEndTs.toString());
  const yesTotal = BigInt(vault.yesTotal.toString());
  const noTotal = BigInt(vault.noTotal.toString());
  const minTotal = BigInt(vault.minTotal.toString());
  const total = yesTotal + noTotal;

  console.log(`launched: ${vault.launched}`);
  console.log(
    `commit phase ended: ${now >= commitEndTs} (commitEndTs=${commitEndTs}, now=${now})`,
  );
  console.log(
    `committed: YES $${formatUsd(yesTotal)} + NO $${formatUsd(noTotal)} = $${formatUsd(total)} (minTotal $${formatUsd(minTotal)})`,
  );

  const commit = await client.fetchCommitPosition(vaultPk, relayer.publicKey);
  if (!commit) {
    console.log(
      `commit position for W1 ${relayer.publicKey.toBase58()}: none found`,
    );
    console.log("REFUNDABLE: false");
    info("Refund simulation", "W1 has no CommitPosition in this vault");
    return;
  }
  console.log(
    `W1 commit position: YES $${formatUsd(BigInt(commit.yesAmount.toString()))} + NO $${formatUsd(BigInt(commit.noAmount.toString()))}`,
  );

  if (vault.launched) {
    console.log("REFUNDABLE: false");
    info(
      "Refund simulation",
      "vault is already launched; refund_commit is not available (VaultAlreadyLaunched 6028)",
    );
    return;
  }
  if (now < commitEndTs) {
    console.log("REFUNDABLE: false");
    info(
      "Refund simulation",
      `commit phase not ended yet (${commitEndTs - now}s remaining); refund_commit unavailable`,
    );
    return;
  }

  const refundIx = await buildRefundCommitInstruction(client, {
    signer: relayer.publicKey,
    vault: vaultPk,
  });
  const priority = await getPriorityFeeMicroLamports(
    config.heliusRpcUrl,
    [vaultPk.toBase58(), relayer.publicKey.toBase58()],
    config,
  );
  const dryRunOnly = !(options.live && options.authorizeSpend);

  try {
    const result = await sendGuardedTransaction({
      connection,
      feePayer: relayer.publicKey,
      signers: [relayer],
      instructions: [
        ...buildComputeBudgetInstructions(400_000, priority),
        refundIx,
      ],
      config,
      idempotencyKey: `canary:refund:${vaultPk.toBase58()}:${Date.now()}`,
      dryRunOnly,
    });

    if (dryRunOnly) {
      pass(
        "Refund simulation",
        `$${formatUsd(total)} refundable to W1 · ${result.serializedBytes} B · ${result.unitsConsumed ?? "?"} CU · simulation OK`,
      );
      console.log("REFUNDABLE: true");
    } else {
      pass(
        "Refund broadcast",
        `$${formatUsd(total)} returned to W1 · sig ${result.signature ?? "(none)"}`,
      );
      console.log("REFUNDED: true");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('"Custom":6037')) {
      console.log("REFUNDABLE: false");
      info(
        "Refund simulation",
        "RefundNotAvailable 6037: vault is unlaunched but the on-chain refund window/conditions are not met yet",
      );
      return;
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Market recovery mode (`--recover-market <marketPda>`)
// ---------------------------------------------------------------------------

/**
 * Recover a launched market where the canary halted after `claimCommitter`
 * (e.g. the Postgres `lp_positions` FK/overflow failure). Resolves if expired,
 * then burns W1's raw on-chain LP shares with `withdrawLiquidity` and claims
 * any residuals, returning LP capital to W1. `$0` simulation by default.
 */
/** Simulate a tx and decode W1's post-simulation USDC balance + settlement log. */
async function simulateWithUsdcDelta(
  connection: Connection,
  payer: PublicKey,
  instructions: Parameters<typeof compileJupiterVersionedTx>[0]["instructions"],
  usdcAta: PublicKey,
  beforeUsdc: bigint,
): Promise<{
  err: unknown;
  units: number | null;
  bytes: number;
  usdcAfter: bigint;
  usdcDelta: bigint;
  settledLog: string | null;
}> {
  const compiled = await compileJupiterVersionedTx({
    connection,
    payerKey: payer,
    instructions,
  });
  const sim = await connection.simulateTransaction(compiled.transaction, {
    sigVerify: false,
    replaceRecentBlockhash: true,
    accounts: { addresses: [usdcAta.toBase58()], encoding: "base64" },
  });
  let usdcAfter = beforeUsdc;
  const account = sim.value.accounts?.[0];
  const rawData = account?.data;
  const b64 = Array.isArray(rawData) ? rawData[0] : undefined;
  if (b64) {
    const decoded = Buffer.from(b64, "base64");
    if (decoded.length >= 72) {
      usdcAfter = BigInt(decoded.readBigUInt64LE(64));
    }
  }
  return {
    err: sim.value.err,
    units:
      typeof sim.value.unitsConsumed === "number"
        ? sim.value.unitsConsumed
        : null,
    bytes: compiled.serializedBytes,
    usdcAfter,
    usdcDelta: usdcAfter > beforeUsdc ? usdcAfter - beforeUsdc : 0n,
    settledLog:
      (sim.value.logs ?? []).find((line) => line.includes("Settled:")) ?? null,
  };
}

/** Recover User A's winning outcome shares on a resolved market, if any. */
async function recoverUserAWinningShares(params: {
  connection: Connection;
  config: ReturnType<typeof getConfig>;
  client: ReturnType<typeof createPmammClient>;
  db: ReturnType<typeof getDb>;
  kek?: Uint8Array;
  relayer: Keypair;
  marketPk: PublicKey;
  priority: number;
  dryRunOnly: boolean;
}): Promise<void> {
  const w1 = params.relayer.publicKey;
  const userRows = await params.db
    .select()
    .from(users)
    .where(eq(users.tgId, CANARY_USER_A_TG_ID))
    .limit(1);
  const user = userRows[0];
  if (!user?.walletPubkey) {
    info("User A claimWinnings", "no User A wallet (tg_id 910001)");
    return;
  }

  const market = await params.client.fetchMarket(params.marketPk);
  if (!market || !market.resolved) {
    info("User A claimWinnings", "market is not resolved yet");
    return;
  }
  const winningMint =
    market.winningSide === 1
      ? market.yesMint
      : market.winningSide === 2
        ? market.noMint
        : null;
  if (!winningMint) {
    info("User A claimWinnings", "market has no winning side");
    return;
  }

  const userPubkey = new PublicKey(user.walletPubkey);
  const winningAta = getAssociatedTokenAddressSync(winningMint, userPubkey);
  const winningInfo = await params.connection.getAccountInfo(winningAta);
  if (!winningInfo) {
    info("User A claimWinnings", "User A has no winning outcome ATA");
    return;
  }
  const winningBalance = await params.connection.getTokenAccountBalance(winningAta);
  if (BigInt(winningBalance.value.amount) <= 0n) {
    info("User A claimWinnings", "User A winning balance is 0 (already claimed)");
    return;
  }

  const yesAta = getAssociatedTokenAddressSync(market.yesMint, userPubkey);
  const noAta = getAssociatedTokenAddressSync(market.noMint, userPubkey);
  const instructions = [
    ...buildComputeBudgetInstructions(1_400_000, params.priority),
    createAssociatedTokenAccountIdempotentInstruction(
      w1,
      yesAta,
      userPubkey,
      market.yesMint,
    ),
    createAssociatedTokenAccountIdempotentInstruction(
      w1,
      noAta,
      userPubkey,
      market.noMint,
    ),
    ...(await buildClaimWinningsWithCloseInstructions({
      client: params.client,
      signer: userPubkey,
      market: params.marketPk,
      relayer: w1,
    })),
  ];

  if (params.dryRunOnly) {
    const usdcAta = getAssociatedTokenAddressSync(
      new PublicKey(MAINNET_USDC_MINT),
      userPubkey,
      true,
    );
    const before = await getUsdcBalance(params.connection, userPubkey);
    const evidence = await simulateWithUsdcDelta(
      params.connection,
      w1,
      instructions,
      usdcAta,
      before,
    );
    if (evidence.err) {
      info(
        "User A claimWinnings simulation",
        `simulation failed: ${summarizeError(evidence.err)}`,
      );
      return;
    }
    pass(
      "User A claimWinnings simulation",
      `winning ${winningBalance.value.amount} shares · +${evidence.usdcDelta} µUSDC ($${(Number(evidence.usdcDelta) / 1_000_000).toFixed(6)}) · ${evidence.bytes} B · ${evidence.units ?? "?"} CU`,
    );
    console.log(
      `User A USDC before ${before} → after ${evidence.usdcAfter} (delta ${evidence.usdcDelta} µUSDC)`,
    );
    if (evidence.settledLog) {
      console.log(`Program log: ${evidence.settledLog}`);
    }
    return;
  }

  if (
    !params.kek ||
    !user.encSecretKeyB64 ||
    !user.encIvB64 ||
    !user.encAuthTagB64
  ) {
    info("User A claimWinnings", "missing KEK/encrypted wallet; cannot sign live");
    return;
  }
  await withDecryptedKeypair(
    {
      encSecretKeyB64: user.encSecretKeyB64,
      encIvB64: user.encIvB64,
      encAuthTagB64: user.encAuthTagB64,
    },
    params.kek,
    async (userKeypair) => {
      const res = await sendGuardedTransaction({
        connection: params.connection,
        feePayer: w1,
        signers: [params.relayer, userKeypair],
        instructions,
        config: params.config,
        idempotencyKey: `recover:${params.marketPk.toBase58()}:userA-claim`,
      });
      pass(
        "User A claimWinnings",
        `winning ${winningBalance.value.amount} shares · sig ${res.signature ?? "(none)"}`,
      );
    },
  );
}

async function runRecoverMarket(options: CliOptions): Promise<void> {
  if (!options.recoverMarket) {
    throw new Error("--recover-market requires a market PDA argument");
  }

  const config = getConfig();
  const connection = new Connection(config.heliusRpcUrl, {
    commitment: "confirmed",
    wsEndpoint: config.heliusWsUrl,
  });
  const genesis = await assertMainnetGenesis(connection);
  const client = createPmammClient(connection);
  const db = getDb();
  const kek = config.wagennMasterKekHex
    ? parseKekHex(config.wagennMasterKekHex)
    : undefined;
  const relayer = loadRelayerKeypair(config);
  const authority = loadAuthorityKeypair(config);
  const w1 = relayer.publicKey;
  const w2 = authority.publicKey;
  const marketPk = new PublicKey(options.recoverMarket);

  console.log("=== WAGENN MARKET RECOVERY DIAGNOSTIC ($0 simulation by default) ===");
  console.log(`Genesis: ${genesis}`);
  console.log(`Market: ${marketPk.toBase58()}`);

  const market = await client.fetchMarket(marketPk);
  if (!market) {
    throw new Error(`Market ${marketPk.toBase58()} was not found on-chain`);
  }
  const now = Math.floor(Date.now() / 1000);
  const endTs = Number(market.endTs.toString());
  console.log(
    `authority: ${market.authority.toBase58()} (matches W2: ${market.authority.toBase58() === w2.toBase58()})`,
  );
  console.log(
    `resolved: ${market.resolved} · winningSide: ${market.winningSide} · endTs: ${endTs} · expired: ${now >= endTs}`,
  );
  if (market.authority.toBase58() !== w2.toBase58()) {
    throw new Error(
      `Market authority ${market.authority.toBase58()} != FEE_ROUTER_PUBKEY ${w2.toBase58()}`,
    );
  }

  const lp = await client.fetchLpPosition(marketPk, w1);
  if (!lp) {
    console.log("RECOVERABLE: false");
    info("withdrawLiquidity", "W1 has no on-chain LpPosition for this market");
    return;
  }
  const rawShares = BigInt(lp.shares.toString());
  const scaledShares = i80f48SharesToScaledBigInt(rawShares);
  console.log(
    `W1 LP shares: ${scaledShares} µUSDC (raw i80f48 ${rawShares})`,
  );
  if (rawShares <= 0n) {
    console.log("RECOVERABLE: false");
    info("withdrawLiquidity", "W1 LP shares are zero");
    return;
  }

  const dryRunOnly = !(options.live && options.authorizeSpend);
  const solUsdE6 = await deriveSolUsdE6FromJupiter(config, w1.toBase58());
  const rents = await loadRentTable(connection);
  const funding = computeCanaryFundingRequirements({ solUsdE6, ...rents });
  const priority = await getPriorityFeeMicroLamports(
    config.heliusRpcUrl,
    [marketPk.toBase58(), w1.toBase58(), w2.toBase58()],
    config,
  );

  // 1. Resolve if the market has expired and is still unresolved.
  let resolvedForRecovery = market.resolved;
  if (!market.resolved) {
    if (now < endTs) {
      info(
        "resolveMarket",
        `market not expired yet (${endTs - now}s remaining); recovery of LP capital may still be possible`,
      );
    } else {
      const resolveIx = await buildResolveMarketInstruction(client, {
        signer: w2,
        market: marketPk,
        side: "yes",
      });
      const res = await sendAuthorityTransaction({
        connection,
        config,
        authorityOp: "resolveMarket",
        instructions: [
          ...buildComputeBudgetInstructions(400_000, priority),
          resolveIx,
        ],
        feePayer: w2,
        signers: [authority],
        maxSolSpendLamports: funding.feeRouter.recommendedSolLamports,
        idempotencyKey: `recover:${marketPk.toBase58()}:resolve`,
        dryRunOnly,
      });
      if (dryRunOnly) {
        pass(
          "resolveMarket simulation",
          `${res.serializedBytes} B · ${res.unitsConsumed ?? "?"} CU · simulation OK`,
        );
      } else {
        pass(
          "resolveMarket",
          `winningSide YES · sig ${res.signature ?? "(none)"}`,
        );
      }
      resolvedForRecovery = true;
    }
  } else {
    pass("Market already resolved", `winningSide ${market.winningSide}`);
  }

  // 2. Outcome ATAs for W1.
  const yesAta = getAssociatedTokenAddressSync(market.yesMint, w1);
  const noAta = getAssociatedTokenAddressSync(market.noMint, w1);
  const ataCreates = [
    createAssociatedTokenAccountIdempotentInstruction(
      w1,
      yesAta,
      w1,
      market.yesMint,
    ),
    createAssociatedTokenAccountIdempotentInstruction(
      w1,
      noAta,
      w1,
      market.noMint,
    ),
  ];
  const w1UsdcAta = getAssociatedTokenAddressSync(
    new PublicKey(MAINNET_USDC_MINT),
    w1,
  );
  const usdcBefore = await getUsdcBalance(connection, w1);

  if (resolvedForRecovery) {
    // F15 — POST-RESOLUTION (proven live): claimLpResiduals mints YES+NO,
    // claimWinnings burns both, pays USDC, and closes the ATAs atomically.
    // withdrawLiquidity is NEVER called post-resolution (MarketAlreadyResolved).
    const recoveryIxs = [
      ...buildComputeBudgetInstructions(1_400_000, priority),
      ...ataCreates,
      await buildClaimLpResidualsInstruction(client, {
        signer: w1,
        market: marketPk,
      }),
      ...(await buildClaimWinningsWithCloseInstructions({
        client,
        signer: w1,
        market: marketPk,
        relayer: w1,
      })),
    ];

    if (dryRunOnly) {
      if (!market.resolved) {
        console.log("RECOVERABLE: after-resolve");
        info(
          "Post-resolution LP recovery",
          "resolve simulated; claimLpResiduals + claimWinnings require the live resolveMarket to land first (dry-run simulations are independent)",
        );
      } else {
        const evidence = await simulateWithUsdcDelta(
          connection,
          w1,
          recoveryIxs,
          w1UsdcAta,
          usdcBefore,
        );
        if (evidence.err) {
          throw new Error(
            `Post-resolution recovery simulation failed: ${JSON.stringify(evidence.err)}`,
          );
        }
        pass(
          "Post-resolution LP recovery simulation",
          `${evidence.bytes} B · ${evidence.units ?? "?"} CU · claimLpResiduals + claimWinnings · +${evidence.usdcDelta} µUSDC (${(Number(evidence.usdcDelta) / 1_000_000).toFixed(6)} USDC)`,
        );
        console.log(
          `W1 USDC before ${usdcBefore} → after ${evidence.usdcAfter} (delta ${evidence.usdcDelta} µUSDC)`,
        );
        if (evidence.settledLog) {
          console.log(`Program log: ${evidence.settledLog}`);
        }
        console.log("RECOVERABLE: true");
      }
    } else {
      const res = await sendGuardedTransaction({
        connection,
        feePayer: w1,
        signers: [relayer],
        instructions: recoveryIxs,
        config,
        idempotencyKey: `recover:${marketPk.toBase58()}:post-resolve`,
      });
      pass(
        "Post-resolution LP recovery",
        `claimLpResiduals + claimWinnings · sig ${res.signature ?? "(none)"}`,
      );
      console.log("RECOVERED: true");
    }
  } else {
    // PRE-RESOLUTION: withdrawLiquidity burns the raw on-chain LP shares.
    const withdrawIx = await buildWithdrawLiquidityInstruction(client, {
      signer: w1,
      market: marketPk,
      sharesToBurn: rawShares,
    });
    const res = await sendGuardedTransaction({
      connection,
      feePayer: w1,
      signers: [relayer],
      instructions: [
        ...buildComputeBudgetInstructions(1_400_000, priority),
        ...ataCreates,
        withdrawIx,
      ],
      config,
      idempotencyKey: `recover:${marketPk.toBase58()}:withdraw`,
      dryRunOnly,
    });
    if (dryRunOnly) {
      pass(
        "withdrawLiquidity simulation",
        `${res.serializedBytes} B · ${res.unitsConsumed ?? "?"} CU · simulation OK · raw shares ${rawShares}`,
      );
      console.log("RECOVERABLE: true");
    } else {
      pass(
        "withdrawLiquidity",
        `LP capital returned to W1 · sig ${res.signature ?? "(none)"}`,
      );
      console.log("RECOVERED: true");
    }

    // Optional residual claim (withdraw auto-claims pending residuals).
    try {
      const residualIx = await buildClaimLpResidualsInstruction(client, {
        signer: w1,
        market: marketPk,
      });
      const residualRes = await sendGuardedTransaction({
        connection,
        feePayer: w1,
        signers: [relayer],
        instructions: [
          ...buildComputeBudgetInstructions(1_400_000, priority),
          ...ataCreates,
          residualIx,
        ],
        config,
        idempotencyKey: `recover:${marketPk.toBase58()}:residuals`,
        dryRunOnly,
      });
      if (dryRunOnly) {
        pass(
          "claimLpResiduals simulation",
          `${residualRes.serializedBytes} B · ${residualRes.unitsConsumed ?? "?"} CU · simulation OK`,
        );
      } else {
        pass(
          "claimLpResiduals",
          `sig ${residualRes.signature ?? "(none)"}`,
        );
      }
    } catch (error) {
      info(
        "claimLpResiduals",
        `skipped/not applicable: ${(error instanceof Error ? error.message : String(error)).slice(0, 120)}`,
      );
    }
  }

  // 5. Also recover User A's winning outcome shares on this resolved market.
  if (resolvedForRecovery) {
    await recoverUserAWinningShares({
      connection,
      config,
      client,
      db,
      kek,
      relayer,
      marketPk,
      priority,
      dryRunOnly,
    });
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.refundVault) {
    if (options.live && !options.authorizeSpend) {
      throw new Error(
        "Refusing --live --refund-vault without --i-authorize-mainnet-spend (explicit user authorization required)",
      );
    }
    await runRefundVault(options);
  } else if (options.recoverMarket) {
    if (options.live && !options.authorizeSpend) {
      throw new Error(
        "Refusing --live --recover-market without --i-authorize-mainnet-spend (explicit user authorization required)",
      );
    }
    await runRecoverMarket(options);
  } else if (options.live) {
    if (!options.authorizeSpend) {
      throw new Error(
        "Refusing --live without --i-authorize-mainnet-spend (explicit user authorization required)",
      );
    }
    await runLive(options);
  } else {
    await runDryRun();
  }

  if (count("FAIL") > 0) {
    process.exit(1);
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`\nCANARY FAILED: ${message}`);
  process.exit(1);
});
