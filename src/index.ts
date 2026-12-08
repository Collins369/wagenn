/// <reference types="node" />
/**
 * Wagenn Phase 2 single-process Bun boot.
 *
 * Sequence:
 *   getConfig → assertMainnetGenesis → (live) recover pending SOL wagers →
 *   hydrate poolCache → Helius listener → card broadcaster → relayer alert loop
 *   → Telegram bot (webhook or polling) → Hono HTTP → graceful shutdown.
 *
 * Strictly `$0` unless `LIVE_TRADING_ENABLED=true` and an operator explicitly
 * funds/authorizes live paths.
 */
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Connection, PublicKey } from "@solana/web3.js";
import { and, eq, isNotNull } from "drizzle-orm";
import { webhookCallback } from "grammy";

import {
  MAINNET_SOL_MINT,
  MAINNET_USDC_MINT,
  assertMainnetGenesis,
  getConfig,
  resolveOperatorUserIds,
  type AppConfig,
} from "./config";
import { closeDb, getDb } from "./db";
import { users } from "./db/schema";
import { markets } from "./db/schema";
import {
  createPmammClient,
  executeDepositLiquidity,
  executeSolWager,
  executeUsdcWager,
  recoverPendingSolWagers,
} from "./core/pmamm";
import { fetchJupiterBuild } from "./core/jupiter";
import { createJupPredictService } from "./core/jupPredict";
import { logSafeError } from "./core/safeError";
import {
  autoClaimResolvedMarket,
  claimUserMarketWinnings,
  withdrawUserMarketLiquidity,
  type AutoClaimDeps,
  type WithdrawLiquidityFn,
} from "./core/autoClaim";
import {
  getPoolCacheStatus,
  ingestMarketAccount,
} from "./core/poolCache";
import {
  ACCOUNT_SIZES,
  calculateRentReimbursementUsdcE6,
  checkRelayerBalance,
  deleteOrUnbindUserWallet,
  executeUserWithdrawal,
  getDynamicRentLamports,
  getUserByPlatformIdentity,
  loadRelayerKeypair,
  resolveCustodyKek,
  withUserWalletKeypair,
} from "./wallet/manager";
import {
  HeliusMarketListener,
  createPostgresMarketStateStore,
  decodeMarketAccountData,
  listenerWsUrl,
  type ListenerLogger,
} from "./workers/heliusListener";
import {
  CardBroadcaster,
  createDiscordCardAdapter,
  createPostgresSyndicationRepository,
  createTelegramCardAdapter,
  type BroadcastTarget,
  type CardEditAdapter,
  type TelegramCardApi,
} from "./workers/cardBroadcaster";
import {
  createTelegramBot,
  type TelegramBotHandle,
  type TelegramWagerRequest,
} from "./bots/telegram";
import {
  createMarketFromSpec,
  OperatorDisabledError,
  resolveSocialMarket,
  type SeedLiquidityExecutor,
} from "./bots/authorityOps";
import { buildPredictionWiring } from "./bots/predictionWiring";
import {
  createDiscordBot,
  createDiscordCardApiFromClient,
  registerDiscordCommands,
  type DiscordBotHandle,
} from "./bots/discord";
import { LinkCodeStore } from "./bots/linkCodes";
import { PythResolver } from "./workers/pythResolver";
import {
  renderCard,
  renderDiscordMarketCard,
  type CardStatus,
  type MarketCardModel,
} from "./bots/cardRenderer";
import {
  createApp,
  createMetricsSnapshotLoader,
  type HealthSnapshot,
} from "./web/server";

const SERVICE_NAME = "wagenn";
const SERVICE_VERSION = "0.0.0";

/**
 * In-memory market → public resolution proof URL. Hydrated at boot from
 * `markets.resolution_proof_url` and updated on every successful resolve, so
 * `renderTargetCard` can render `Proof:` lines during broadcaster edits without
 * touching `cardBroadcaster.ts` or the schema.
 */
const resolutionProofCache = new Map<string, string>();

function formatLogMeta(meta: unknown): string {
  if (meta === undefined || meta === null) return "";
  try {
    return ` ${JSON.stringify(meta)}`;
  } catch {
    return "";
  }
}

const consoleLogger: ListenerLogger = {
  info: (message, meta) =>
    console.log(`[${SERVICE_NAME}] ${String(message)}${formatLogMeta(meta)}`),
  warn: (message, meta) =>
    console.warn(`[${SERVICE_NAME}] ${String(message)}${formatLogMeta(meta)}`),
  error: (message, meta) =>
    console.error(`[${SERVICE_NAME}] ${String(message)}${formatLogMeta(meta)}`),
  debug: () => undefined,
};

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** Valid pubkey used only as a Jupiter quote `taker` (never signs/broadcasts). */
const QUOTE_TAKER = new PublicKey("11111111111111111111111111111111");

async function deriveSolUsdE6(
  config: AppConfig,
  taker: PublicKey = QUOTE_TAKER,
): Promise<bigint> {
  const build = await fetchJupiterBuild({
    inputMint: MAINNET_SOL_MINT,
    outputMint: MAINNET_USDC_MINT,
    amountRaw: 20_000_000n,
    slippageBps: 1_000,
    takerPubkey: taker.toBase58(),
    apiKey: config.jupiterApiKey,
    maxBytes: 1_200,
  });
  const inAmount = BigInt(build.inAmount);
  const outAmount = BigInt(build.outAmount);
  if (inAmount <= 0n || outAmount <= 0n) {
    throw new Error("jupiter_sol_quote_unavailable");
  }
  return (outAmount * 1_000_000_000n) / inAmount;
}

/** H1: full card payload (text + inline buttons + optional embed) for edits. */
function renderTargetCard(
  target: BroadcastTarget,
): {
  text: string;
  buttons: ReturnType<typeof renderCard>["buttons"];
  embed?: { title: string; description: string; color: number };
} {
  const model: MarketCardModel = {
    shortCode: target.shortCode ?? "WGN-????",
    question: target.question ?? "",
    status: (target.status ?? "LIVE") as CardStatus,
    yesPriceBps: target.liveBps ?? target.lastRenderedBps ?? 5_000,
    poolUsdcE6: target.poolUsdcE6 ?? 0n,
    volumeUsdcE6: target.volumeUsdcE6 ?? 0n,
    uniqueTraders: target.uniqueTraders ?? 0,
    chatCount: target.chatCount ?? 0,
    expiryTs: target.expiryTs ?? BigInt(Math.floor(Date.now() / 1000)),
    resolver: target.resolver ?? ({ kind: "AUTO" } as const),
    devSafetyCaps: target.devSafetyCaps,
    presetAsset: target.presetAsset ?? "USDC",
    asset: target.asset ?? "USDC",
    winningSide: target.winningSide ?? null,
    creatorName: target.creatorName ?? "Wagenn",
    cohostName: target.cohostName ?? null,
    isCohosted: target.isCohosted ?? false,
    cohostCount: target.cohostCount ?? 0,
    resolutionProofUrl: resolutionProofCache.get(target.marketPda) ?? null,
  };
  const rendered = renderCard(model, target.platform);
  if (target.platform === "DISCORD") {
    // Discord edits are embed-based (see `createDiscordCardApiFromClient`):
    // forward the freshly rendered embed so the in-place edit matches the
    // `/join` card exactly (title `🎟️ CODE · STATUS`, body, colour).
    const discordCard = renderDiscordMarketCard(model);
    return {
      text: discordCard.embed.description,
      buttons: discordCard.rows,
      embed: discordCard.embed,
    };
  }
  return { text: rendered.text, buttons: rendered.buttons };
}

/** Flag-gated authority operations for the shared `/create` flow. */
function createTelegramAuthorityOps(params: {
  config: AppConfig;
  connection: Connection;
  db: ReturnType<typeof getDb>;
  platform: "TELEGRAM" | "DISCORD";
  /** Phase 13: shared pool-seed executor (Co-Host deposit path). */
  seedLiquidity?: SeedLiquidityExecutor;
  /** Phase 13: live USDC ATA balance reader for the seed pre-flight. */
  readUsdcBalance?: (owner: string) => Promise<bigint | null>;
}) {
  return {
    createMarket: async (input: unknown) => {
      if (!params.config.authorityOpsEnabled) {
        throw new OperatorDisabledError(
          "AUTHORITY_OPS_ENABLED is false",
        );
      }
      const request = (input ?? {}) as {
        raw?: unknown;
        chatId?: unknown;
        chatTitle?: unknown;
        platformUserId?: unknown;
        idempotencyKey?: unknown;
      };
      const raw = typeof request.raw === "string" ? request.raw : "";
      const chatId =
        typeof request.chatId === "string" && request.chatId.length > 0
          ? request.chatId
          : "unknown";
      const chatTitle =
        typeof request.chatTitle === "string" ? request.chatTitle : null;
      const platformUserId =
        typeof request.platformUserId === "string" ||
        typeof request.platformUserId === "bigint"
          ? request.platformUserId
          : "0";
      const idempotencyKey =
        typeof request.idempotencyKey === "string" &&
        request.idempotencyKey.length > 0
          ? request.idempotencyKey
          : `${params.platform.toLowerCase()}:create:${Bun.randomUUIDv7()}`;

      return createMarketFromSpec({
        db: params.db,
        config: params.config,
        connection: params.connection,
        raw,
        platform: params.platform,
        platformUserId,
        chatId,
        chatTitle,
        idempotencyKey,
        seedLiquidity: params.seedLiquidity,
        readUsdcBalance: params.readUsdcBalance,
        logger: consoleLogger,
      });
    },
  };
}

/** H2: flag-gated USDC/SOL wager execution shared by Telegram + Discord. */
function createTelegramWagerExecutor(params: {
  config: AppConfig;
  connection: Connection;
  db: ReturnType<typeof getDb>;
  client: ReturnType<typeof createPmammClient>;
  platform: "TELEGRAM" | "DISCORD";
}) {
  const platformPrefix = params.platform === "TELEGRAM" ? "tg" : "dc";
  return async (
    request: TelegramWagerRequest,
  ): Promise<{ ok: boolean; message?: string; signature?: string | null }> => {
    if (!params.config.liveTradingEnabled) {
      return { ok: false, message: "Live trading is disabled." };
    }
    const marketPda = request.marketPda;
    if (!marketPda) {
      return { ok: false, message: "Market is unavailable." };
    }

    let user;
    try {
      user = await getUserByPlatformIdentity(params.db, {
        platform: params.platform,
        platformUserId: BigInt(request.userId),
      });
    } catch {
      return { ok: false, message: "Wallet lookup failed." };
    }
    if (!user) {
      return { ok: false, message: "Open /wallet in DM first." };
    }

    const market = await params.client.fetchMarket(new PublicKey(marketPda));
    if (!market) {
      return { ok: false, message: "Market not found." };
    }

    let relayer;
    try {
      relayer = loadRelayerKeypair(params.config);
    } catch {
      return { ok: false, message: "Relayer is unavailable." };
    }

    try {
      const result = await withUserWalletKeypair(
        params.db,
        params.config,
        user.id,
        async (wallet) => {
          // Live SOL/USD is required for dynamic rent reimbursement on both legs.
          const solUsdE6 = await deriveSolUsdE6(params.config);
          const idempotencyKey = `${platformPrefix}:${request.userId}:${Bun.randomUUIDv7()}`;
          const common = {
            connection: params.connection,
            config: params.config,
            db: params.db,
            user: {
              userId: user.id,
              wallet,
              userMaxTxUsdcE6: user.maxTxUsdcE6,
            },
            relayer,
            marketPda,
            slippageBps: 200,
            solUsdE6,
            sourcePlatform: params.platform,
            sourceChatId: request.sourceChatId,
            idempotencyKey,
            direction:
              request.side === "YES"
                ? ("usdcToYes" as const)
                : ("usdcToNo" as const),
          };
          if (request.asset === "USDC") {
            const usdcAta = getAssociatedTokenAddressSync(
              new PublicKey(MAINNET_USDC_MINT),
              wallet.publicKey,
            );
            const yesAta = getAssociatedTokenAddressSync(
              market.yesMint,
              wallet.publicKey,
            );
            const noAta = getAssociatedTokenAddressSync(
              market.noMint,
              wallet.publicKey,
            );
            const [usdcBalRes, yesInfo, noInfo, ataRentLamports] =
              await Promise.all([
                params.connection
                  .getTokenAccountBalance(usdcAta)
                  .catch(() => null),
                params.connection.getAccountInfo(yesAta),
                params.connection.getAccountInfo(noAta),
                getDynamicRentLamports(params.connection, ACCOUNT_SIZES.ATA),
              ]);
            const missingAtaCount = ((yesInfo === null ? 1 : 0) +
              (noInfo === null ? 1 : 0)) as 0 | 1 | 2;
            const rentReimbUsdcE6 =
              missingAtaCount > 0
                ? calculateRentReimbursementUsdcE6({
                    missing: { ataCount: missingAtaCount },
                    rentLamportsBySize: { s165: ataRentLamports },
                    solUsdE6,
                  })
                : 0n;
            const requiredUsdcE6 = request.amountRaw + rentReimbUsdcE6;
            const availableUsdcE6 = usdcBalRes?.value?.amount
              ? BigInt(usdcBalRes.value.amount)
              : 0n;
            if (availableUsdcE6 < requiredUsdcE6) {
              const reqStr = (Number(requiredUsdcE6) / 1_000_000).toFixed(2);
              const wagerStr = (Number(request.amountRaw) / 1_000_000).toFixed(2);
              const rentStr = (Number(rentReimbUsdcE6) / 1_000_000).toFixed(2);
              const balStr = (Number(availableUsdcE6) / 1_000_000).toFixed(2);
              throw new Error(
                rentReimbUsdcE6 > 0n
                  ? `INSUFFICIENT_USDC: Insufficient USDC — need $${reqStr} ($${wagerStr} wager + $${rentStr} ${missingAtaCount}-ATA setup), balance is $${balStr}.`
                  : `INSUFFICIENT_USDC: Insufficient USDC — need $${reqStr}, balance is $${balStr}.`,
              );
            }
            return executeUsdcWager({
              ...common,
              amountUsdcE6: request.amountRaw,
            });
          }
          const solBalance = BigInt(
            await params.connection.getBalance(wallet.publicKey),
          );
          if (solBalance < request.amountRaw) {
            const reqSol = (Number(request.amountRaw) / 1_000_000_000).toFixed(3);
            const balSol = (Number(solBalance) / 1_000_000_000).toFixed(3);
            throw new Error(
              `INSUFFICIENT_SOL: Insufficient SOL — need ${reqSol} SOL, balance is ${balSol} SOL.`,
            );
          }
          return executeSolWager({
            ...common,
            amountLamports: request.amountRaw,
          });
        },
      );
      return {
        ok: true,
        message: result.pmAmmTxSig
          ? `Wager submitted: ${result.pmAmmTxSig.slice(0, 8)}…`
          : "Wager simulated.",
        signature: result.pmAmmTxSig ?? null,
      };
    } catch (error) {
      const rawMsg = error instanceof Error ? error.message : String(error);
      const safeReason = rawMsg.slice(0, 220).replace(/[1-9A-HJ-NP-Za-km-z]{64,}/g, "[REDACTED]");
      consoleLogger.warn?.("wager: execution failed", {
        asset: request.asset,
        side: request.side,
        marketPda,
        reason: safeReason,
      });
      if (
        rawMsg.startsWith("INSUFFICIENT_USDC:") ||
        rawMsg.startsWith("INSUFFICIENT_SOL:") ||
        rawMsg.startsWith("PRE_TX1_FLOOR:")
      ) {
        return {
          ok: false,
          message: rawMsg.replace(/^(INSUFFICIENT_(USDC|SOL)|PRE_TX1_FLOOR):\s*/, ""),
        };
      }
      if (rawMsg.includes("below the $1.00 wager floor")) {
        return {
          ok: false,
          message: "Swap output landed just below the $1.00 USDC minimum floor — your USDC is safe in your wallet. Try a slightly larger SOL amount.",
        };
      }
      return { ok: false, message: "Wager failed. Please try again." };
    } finally {
      relayer.secretKey.fill(0);
    }
  };
}

/**
 * Phase 13 — ONE shared, flag-gated Co-Host / create-seed liquidity depositor.
 *
 * Reuses the existing `executeDepositLiquidity` path: `LIVE_TRADING_ENABLED`
 * gate, `withUserWalletKeypair`, relayer fee-payer, and a `finally` relayer
 * scrub. Wired into `/join cohost`, both bots' `/create` seed service, and the
 * LP-settlement DM flow.
 */
function createLiquidityDepositor(params: {
  config: AppConfig;
  connection: Connection;
  db: ReturnType<typeof getDb>;
  platform: "TELEGRAM" | "DISCORD";
}) {
  const platformPrefix = params.platform === "TELEGRAM" ? "tg" : "dc";
  return async (request: {
    userId: string;
    marketPda: string;
    shortCode?: string;
    chatId: string;
    amountUsdcE6: bigint;
    idempotencyKey?: string;
  }): Promise<{
    executed: boolean;
    signature?: string | null;
    reason?: string;
    ledgerPersisted?: boolean;
  }> => {
    if (!params.config.liveTradingEnabled) {
      return {
        executed: false,
        signature: null,
        reason: "LIVE_TRADING_ENABLED is false",
      };
    }
    let user;
    try {
      const rows = await params.db
        .select()
        .from(users)
        .where(eq(users.id, request.userId))
        .limit(1);
      user = rows[0] ?? null;
    } catch (error) {
      // Distinguish a lookup FAILURE from a genuinely unlinked wallet; the old
      // silent catch reported both as "No wallet linked".
      logSafeError(consoleLogger, "cohost: wallet lookup failed", error, {
        userId: request.userId,
      });
      return {
        executed: false,
        signature: null,
        reason: "Wallet lookup failed",
      };
    }
    if (!user) {
      return {
        executed: false,
        signature: null,
        reason: "No wallet linked to this account",
      };
    }
    let relayer;
    try {
      relayer = loadRelayerKeypair(params.config);
    } catch (error) {
      logSafeError(consoleLogger, "cohost: relayer key load failed", error, {
        userId: request.userId,
      });
      return {
        executed: false,
        signature: null,
        reason: "Relayer is unavailable",
      };
    }
    try {
      const holder = user;
      return await withUserWalletKeypair(
        params.db,
        params.config,
        holder.id,
        async (wallet) =>
          executeDepositLiquidity({
            connection: params.connection,
            config: params.config,
            db: params.db,
            user: {
              userId: holder.id,
              wallet,
              userMaxTxUsdcE6: holder.maxTxUsdcE6,
            },
            relayer,
            marketPda: request.marketPda,
            amountUsdcE6: request.amountUsdcE6,
            sourceChatId: request.chatId,
            idempotencyKey:
              request.idempotencyKey ??
              `${platformPrefix}:cohost:${request.userId}:${Bun.randomUUIDv7()}`,
            logger: consoleLogger,
          }),
      );
    } catch (error) {
      // Covers custody/KEK failures in `withUserWalletKeypair` and any escaped
      // deposit exception; the deposit itself already redacts its own errors.
      logSafeError(consoleLogger, "cohost: deposit execution failed", error, {
        userId: request.userId,
        marketPda: request.marketPda,
      });
      return {
        executed: false,
        signature: null,
        reason: "DEPOSIT_EXECUTION_FAILED",
      };
    } finally {
      relayer.secretKey.fill(0);
    }
  };
}

/** Phase 13 — read a wallet's live USDC ATA balance (missing ATA/error ⇒ null). */
function createUsdcBalanceReader(params: {
  connection: Connection;
}): (owner: string) => Promise<bigint | null> {
  return async (owner: string) => {
    try {
      const ata = getAssociatedTokenAddressSync(
        new PublicKey(MAINNET_USDC_MINT),
        new PublicKey(owner),
      );
      const info = await params.connection.getTokenAccountBalance(ata);
      return BigInt(info.value.amount);
    } catch {
      return null;
    }
  };
}

async function hydratePoolCache(
  store: ReturnType<typeof createPostgresMarketStateStore>,
  onHydrated?: (marketPda: string) => void,
): Promise<number> {
  let hydrated = 0;
  for (const marketPda of await store.listActiveMarketPdas()) {
    try {
      const data = await store.loadAccountData(marketPda);
      if (!data) continue;
      const account = decodeMarketAccountData(data);
      ingestMarketAccount(marketPda, account);
      onHydrated?.(marketPda);
      hydrated += 1;
    } catch {
      consoleLogger.warn?.(`poolCache hydration skipped for ${marketPda}`);
    }
  }
  return hydrated;
}

function startRelayerAlertLoop(params: {
  config: ReturnType<typeof getConfig>;
  connection: Connection;
}): ReturnType<typeof setInterval> | undefined {
  const { config, connection } = params;
  let relayerPubkey;
  try {
    const keypair = loadRelayerKeypair(config);
    relayerPubkey = keypair.publicKey;
    keypair.secretKey.fill(0);
  } catch {
    return undefined;
  }

  const tick = (): void => {
    void checkRelayerBalance(
      connection,
      relayerPubkey,
      ({ lamports }) => {
        const sol = Number(lamports) / 1_000_000_000;
        const thresholdSol =
          Number(config.relayerLowBalanceLamports) / 1_000_000_000;
        // Internal operational telemetry stays in stdout logs — NEVER a TG DM.
        consoleLogger.warn?.(
          `relayer balance low: ${sol.toFixed(3)} SOL (below ${thresholdSol.toFixed(3)} SOL)`,
        );
      },
      config.relayerLowBalanceLamports,
    ).catch(() => undefined);
  };
  tick();
  const timer = setInterval(tick, 60_000);
  (timer as { unref?: () => void }).unref?.();
  return timer;
}

export interface StartedServer {
  readonly server: ReturnType<typeof Bun.serve>;
  readonly genesisHash: string;
  readonly port: number;
  readonly shutdown: () => Promise<void>;
}

/**
 * Validate config, assert Mainnet-Beta, and boot the Phase 2 single process.
 * Throws (callers should exit non-zero) on any genesis/config mismatch.
 */
export async function start(): Promise<StartedServer> {
  const config = getConfig();

  const connection = new Connection(config.heliusRpcUrl, {
    commitment: "confirmed",
    wsEndpoint: config.heliusWsUrl,
  });
  const genesisHash = await assertMainnetGenesis(connection);
  const db = getDb();

  // Hydrate the in-memory resolution-proof cache so broadcaster edits render
  // `Proof:` lines for already-RESOLVED markets.
  try {
    const resolved = await db
      .select({
        marketPda: markets.marketPda,
        resolutionProofUrl: markets.resolutionProofUrl,
      })
      .from(markets)
      .where(
        and(
          eq(markets.status, "RESOLVED"),
          isNotNull(markets.resolutionProofUrl),
        ),
      );
    for (const row of resolved) {
      if (row.resolutionProofUrl) {
        resolutionProofCache.set(row.marketPda, row.resolutionProofUrl);
      }
    }
    if (resolved.length > 0) {
      console.log(
        `[${SERVICE_NAME}] resolutionProofCache hydrated with ${resolved.length} proof(s)`,
      );
    }
  } catch {
    console.warn(`[${SERVICE_NAME}] resolutionProofCache hydration skipped`);
  }

  // H4 hardening: resolve operators up front and surface any fail-closed warning.
  const operatorResolution = resolveOperatorUserIds(config);
  for (const warning of operatorResolution.warnings) {
    console.warn(`[${SERVICE_NAME}] ${warning}`);
  }

  // 1) Recover pending SOL wagers ONLY when live trading is explicitly enabled.
  if (config.liveTradingEnabled) {
    try {
      const relayer = loadRelayerKeypair(config);
      const kek = resolveCustodyKek(config);
      try {
        const result = await recoverPendingSolWagers({
          connection,
          config,
          db,
          relayer,
          kek,
        });
        console.log(
          `[${SERVICE_NAME}] pending SOL wagers: ${result.recovered} recovered, ${result.failed} failed, ${result.pending} pending`,
        );
      } finally {
        kek.fill(0);
        relayer.secretKey.fill(0);
      }
    } catch (error) {
      console.warn(
        `[${SERVICE_NAME}] pending-wager recovery skipped (${safeMessage(error)})`,
      );
    }
  }

  // 2) Helius listener + startup poolCache hydration. Hydrated markets are
  // marked synced so WS freshness can be trusted immediately.
  const store = createPostgresMarketStateStore(db, connection);
  const listener = new HeliusMarketListener({
    wsUrl: listenerWsUrl(config),
    store,
    logger: consoleLogger,
  });
  const hydrated = await hydratePoolCache(store, (marketPda) =>
    listener.markMarketHydrated(marketPda),
  );
  console.log(`[${SERVICE_NAME}] poolCache hydrated with ${hydrated} market(s)`);
  await listener.start();

  // 3) Telegram bot after the listener so freshness/refresh can be wired in.
  const client = createPmammClient(connection);
  // The adapter is created right after the bot; the refresh closure uses it so
  // `telegram.ts` never calls `editMessageText` itself.
  let cardEditAdapter: CardEditAdapter | undefined;

  // Phase 9: shared auto-payout service, constructed once. Bot/DM handles are
  // assigned below (before any interaction can arrive); the notifier resolves
  // them lazily so the existing wiring order stays intact.
  let telegramHandle: TelegramBotHandle | null = null;
  let discordHandle: DiscordBotHandle | null = null;
  const autoClaimDeps: AutoClaimDeps = {
    db,
    config,
    connection,
    client,
    logger: consoleLogger,
    notify: async ({ platform, platformUserId, text }) => {
      try {
        if (platform === "TELEGRAM" && telegramHandle) {
          await telegramHandle.bot.api.sendMessage(platformUserId, text);
        } else if (platform === "DISCORD" && discordHandle) {
          const user = await discordHandle.client.users.fetch(platformUserId);
          await user.send(text);
        }
      } catch {
        // Best-effort DM; never fail a completed claim on delivery.
      }
    },
  };
  const triggerAutoClaim = (marketPda: string): void => {
    // Fire-and-forget: never awaited inside resolver / SOCIAL reply paths.
    void autoClaimResolvedMarket(autoClaimDeps, { marketPda }).catch(() => {
      // autoClaimResolvedMarket never throws, but stay defensive.
    });
  };

  // Phase 13: shared create-seed / Co-Host depositor + live balance reader, and
  // the DM LP-withdraw fail-safe service (same autoClaim deps as claims).
  const telegramDepositor = createLiquidityDepositor({
    config,
    connection,
    db,
    platform: "TELEGRAM",
  });
  const discordDepositor = createLiquidityDepositor({
    config,
    connection,
    db,
    platform: "DISCORD",
  });
  const readUsdcBalance = createUsdcBalanceReader({ connection });
  const withdrawLiquidity: WithdrawLiquidityFn = async (request) => {
    let marketPda = request.marketPda;
    if (!marketPda && request.shortCode) {
      try {
        const rows = await db
          .select({ marketPda: markets.marketPda })
          .from(markets)
          .where(eq(markets.shortCode, request.shortCode))
          .limit(1);
        marketPda = rows[0]?.marketPda;
      } catch {
        marketPda = undefined;
      }
    }
    if (!marketPda) return { status: "NOT_RESOLVED" };
    return withdrawUserMarketLiquidity(autoClaimDeps, {
      userId: request.userId,
      marketPda,
      source: request.source,
    });
  };
  // One shared link-code store across BOTH bots.
  const linkCodes = new LinkCodeStore();
  // One injected Prediction service shared by both bots (no key material is
  // exposed to the bots; they only receive this port).
  const prediction = config.JUP_PREDICT_ENABLED
    ? createJupPredictService({
        config,
        connection,
        db,
        logger: consoleLogger,
      })
    : undefined;
  if (prediction) {
    console.log(
      `[${SERVICE_NAME}] Jupiter Prediction enabled (user-paid SOL fees)`,
    );
  }
  // ONE shared prediction service instance for BOTH bot factories (Phase 10).
  const predictionWiring = buildPredictionWiring({
    enabled: config.JUP_PREDICT_ENABLED,
    prediction,
  });
  const telegram = config.TG_BOT_TOKEN
    ? createTelegramBot(config, {
        db,
        logger: consoleLogger,
        operatorUserIds: operatorResolution.operatorUserIds,
        linkCodes,
        connection,
        pmammClient: client,
        ...predictionWiring,
        claimWinnings: (request) =>
          claimUserMarketWinnings(autoClaimDeps, request),
        refreshCardNow: async ({ marketPda, chatId, messageId, rendered }) => {
          if (!cardEditAdapter) throw new Error("card adapter not ready");
          await cardEditAdapter.editCard(
            {
              marketPda,
              platform: "TELEGRAM",
              chatId,
              cardMessageId: String(messageId),
              lastRenderedBps: null,
              lastActivityAt: Date.now(),
              lastEditedAtMs: null,
              isDirty: false,
            },
            rendered.text,
            rendered.buttons,
          );
        },
        authorityOps: createTelegramAuthorityOps({
          config,
          connection,
          db,
          platform: "TELEGRAM",
          seedLiquidity: telegramDepositor,
          readUsdcBalance,
        }),
        executeWager: createTelegramWagerExecutor({
          config,
          connection,
          db,
          client,
          platform: "TELEGRAM",
        }),
        resolveSocialMarket: async (request) => {
          const result = await resolveSocialMarket({
            db,
            config,
            connection,
            platform: "TELEGRAM",
            platformUserId: BigInt(request.platformUserId),
            operatorIds: request.operatorIds,
            shortCode: request.shortCode,
            winningSide: request.winningSide,
            client,
            onResolved: (event) => triggerAutoClaim(event.marketPda),
          });
          if (result.ok && result.resolutionProofUrl) {
            resolutionProofCache.set(result.marketPda, result.resolutionProofUrl);
          }
          return result;
        },
        estimateAtaSetup: async (tgUserId, marketPda) => {
          const user = await getUserByPlatformIdentity(db, {
            platform: "TELEGRAM",
            platformUserId: BigInt(tgUserId),
          });
          if (!user?.walletPubkey) {
            return { missingAtaCount: 0, rentReimbUsdcE6: 0n };
          }
          const market = await client.fetchMarket(new PublicKey(marketPda));
          if (!market) {
            return { missingAtaCount: 0, rentReimbUsdcE6: 0n };
          }
          const userPk = new PublicKey(user.walletPubkey);
          const yesAta = getAssociatedTokenAddressSync(market.yesMint, userPk);
          const noAta = getAssociatedTokenAddressSync(market.noMint, userPk);
          const [yesInfo, noInfo] = await Promise.all([
            connection.getAccountInfo(yesAta),
            connection.getAccountInfo(noAta),
          ]);
          const missingAtaCount = ((yesInfo === null ? 1 : 0) +
            (noInfo === null ? 1 : 0)) as 0 | 1 | 2;
          if (missingAtaCount === 0) {
            return { missingAtaCount: 0, rentReimbUsdcE6: 0n };
          }
          const [ataRentLamports, solUsdE6] = await Promise.all([
            getDynamicRentLamports(connection, ACCOUNT_SIZES.ATA),
            deriveSolUsdE6(config),
          ]);
          const rentReimbUsdcE6 = calculateRentReimbursementUsdcE6({
            missing: { ataCount: missingAtaCount },
            rentLamportsBySize: { s165: ataRentLamports },
            solUsdE6,
          });
          return { missingAtaCount, rentReimbUsdcE6 };
        },
        executeWithdrawal: (request) =>
          executeUserWithdrawal({
            connection,
            config,
            db,
            userId: request.userId,
            asset: request.asset,
            amountRaw: request.amountRaw,
            destination: request.destination,
            getSolUsdE6: () => deriveSolUsdE6(config),
            idempotencyKey: request.idempotencyKey,
          }),
        depositLiquidity: telegramDepositor,
        withdrawLiquidity,
        getSolUsdE6: () => deriveSolUsdE6(config),
        loadWalletBalances: async (walletPubkey) => {
          const owner = new PublicKey(walletPubkey);
          const lamports = BigInt(
            await connection.getBalance(owner, "confirmed"),
          );
          let usdcE6 = 0n;
          try {
            const ata = getAssociatedTokenAddressSync(
              new PublicKey(MAINNET_USDC_MINT),
              owner,
            );
            const balance = await connection.getTokenAccountBalance(ata);
            usdcE6 = BigInt(balance.value.amount);
          } catch {
            usdcE6 = 0n; // Missing ATA == zero balance.
          }
          return { usdcE6, lamports };
        },
        deleteWallet: ({
          platformUserId,
          expectedWalletPubkey,
          unbindIdentity,
        }) =>
          deleteOrUnbindUserWallet(
            db,
            { platform: "TELEGRAM", platformUserId },
            { expectedWalletPubkey, unbindIdentity },
          ),
        liveTradingEnabled: config.liveTradingEnabled,
        isMarketFresh: (marketPda) => listener.isMarketFresh(marketPda),
        hydrateMarket: (marketPda) => listener.subscribeMarket(marketPda),
        refreshMarketState: async (marketPda) => {
          try {
            const info = await connection.getAccountInfo(
              new PublicKey(marketPda),
              "confirmed",
            );
            if (!info?.data) return null;
            const account = decodeMarketAccountData(Uint8Array.from(info.data));
            return ingestMarketAccount(marketPda, account);
          } catch {
            return null;
          }
        },
      })
    : null;

  telegramHandle = telegram;

  // Phase 10: register the Telegram command menu at boot in BOTH polling and
  // webhook modes (bounded inside `start`, so an API outage cannot hang boot).
  if (telegram) {
    void telegram.start();
  }

  if (telegram) {
    cardEditAdapter = createTelegramCardAdapter(
      telegram.bot.api as unknown as TelegramCardApi,
    );
  }

  // 3b) Discord bot (only when a token is configured). Uses only the
  // non-privileged Guilds intent; handlers are fully injectable.
  const discordAuthority = createTelegramAuthorityOps({
    config,
    connection,
    db,
    platform: "DISCORD",
    seedLiquidity: discordDepositor,
    readUsdcBalance,
  });
  let discordCardAdapter: CardEditAdapter | undefined;
  const discord: DiscordBotHandle | null = config.DISCORD_BOT_TOKEN
    ? createDiscordBot({
        config,
        db,
        connection,
        pmammClient: client,
        logger: consoleLogger,
        operatorUserIds: config.adminDiscordUserIds,
        linkCodes,
        // Best-effort Telegram DM confirmation for a successful /link.
        notifyTelegramUser: async (tgId, text) => {
          if (!telegram) return;
          try {
            await telegram.bot.api.sendMessage(String(tgId), text);
          } catch {
            // Best-effort; never block linking on DM delivery.
          }
        },
        createMarket: ({ raw, platformUserId, idempotencyKey, chatId }) =>
          discordAuthority.createMarket({
            raw,
            platformUserId,
            idempotencyKey,
            chatId,
          }),
        resolveSocialMarket: async (request) => {
          const result = await resolveSocialMarket({
            db,
            config,
            connection,
            platform: "DISCORD",
            platformUserId: request.platformUserId,
            operatorIds: request.operatorIds,
            shortCode: request.shortCode,
            winningSide: request.winningSide,
            client,
            onResolved: (event) => triggerAutoClaim(event.marketPda),
          });
          if (result.ok && result.resolutionProofUrl) {
            resolutionProofCache.set(result.marketPda, result.resolutionProofUrl);
          }
          return result;
        },
        executeWager: createTelegramWagerExecutor({
          config,
          connection,
          db,
          client,
          platform: "DISCORD",
        }),
        getSolUsdE6: () => deriveSolUsdE6(config),
        loadWalletBalances: async (walletPubkey) => {
          const owner = new PublicKey(walletPubkey);
          const lamports = BigInt(
            await connection.getBalance(owner, "confirmed"),
          );
          let usdcE6 = 0n;
          try {
            const ata = getAssociatedTokenAddressSync(
              new PublicKey(MAINNET_USDC_MINT),
              owner,
            );
            const balance = await connection.getTokenAccountBalance(ata);
            usdcE6 = BigInt(balance.value.amount);
          } catch {
            usdcE6 = 0n;
          }
          return { usdcE6, lamports };
        },
        deleteWallet: ({ platformUserId, expectedWalletPubkey }) =>
          deleteOrUnbindUserWallet(
            db,
            { platform: "DISCORD", platformUserId },
            { expectedWalletPubkey },
          ),
        isMarketFresh: (marketPda) => listener.isMarketFresh(marketPda),
        hydrateMarket: (marketPda) => listener.subscribeMarket(marketPda),
        refreshMarketState: async (marketPda) => {
          try {
            const info = await connection.getAccountInfo(
              new PublicKey(marketPda),
              "confirmed",
            );
            if (!info?.data) return null;
            const account = decodeMarketAccountData(Uint8Array.from(info.data));
            return ingestMarketAccount(marketPda, account);
          } catch {
            return null;
          }
        },
        estimateAtaSetup: async (discordUserId, marketPda) => {
          const user = await getUserByPlatformIdentity(db, {
            platform: "DISCORD",
            platformUserId: BigInt(discordUserId),
          });
          if (!user?.walletPubkey) {
            return { missingAtaCount: 0, reimbUsdcE6: 0n };
          }
          const market = await client.fetchMarket(new PublicKey(marketPda));
          if (!market) {
            return { missingAtaCount: 0, reimbUsdcE6: 0n };
          }
          const userPk = new PublicKey(user.walletPubkey);
          const yesAta = getAssociatedTokenAddressSync(market.yesMint, userPk);
          const noAta = getAssociatedTokenAddressSync(market.noMint, userPk);
          const [yesInfo, noInfo] = await Promise.all([
            connection.getAccountInfo(yesAta),
            connection.getAccountInfo(noAta),
          ]);
          const missingAtaCount = ((yesInfo === null ? 1 : 0) +
            (noInfo === null ? 1 : 0)) as 0 | 1 | 2;
          if (missingAtaCount === 0) {
            return { missingAtaCount: 0, reimbUsdcE6: 0n };
          }
          const [ataRentLamports, solUsdE6] = await Promise.all([
            getDynamicRentLamports(connection, ACCOUNT_SIZES.ATA),
            deriveSolUsdE6(config),
          ]);
          const reimbUsdcE6 = calculateRentReimbursementUsdcE6({
            missing: { ataCount: missingAtaCount },
            rentLamportsBySize: { s165: ataRentLamports },
            solUsdE6,
          });
          return { missingAtaCount, reimbUsdcE6 };
        },
        // D4: wire the Tier-1 Co-Host liquidity deposit into Discord.
        depositLiquidity: discordDepositor,
        withdrawLiquidity,
        // D5: on-demand live card refresh via the Discord broadcaster adapter.
        refreshCardNow: async ({ marketPda, chatId, messageId, rendered }) => {
          if (!discordCardAdapter) throw new Error("card adapter not ready");
          const embed = rendered.embed as
            | { title: string; description: string; color: number }
            | undefined;
          await discordCardAdapter.editCard(
            {
              marketPda,
              platform: "DISCORD",
              chatId,
              cardMessageId: messageId,
              lastRenderedBps: null,
              lastActivityAt: Date.now(),
              lastEditedAtMs: null,
              isDirty: false,
            },
            embed?.description ?? "",
            rendered.rows,
            // Forward the full freshly rendered embed (title/description/colour).
            embed,
          );
        },
        liveTradingEnabled: config.liveTradingEnabled,
        ...predictionWiring,
        claimWinnings: (request) =>
          claimUserMarketWinnings(autoClaimDeps, request),
      })
    : null;

  discordHandle = discord;

  // 3c) Pyth auto-resolver (fails closed unless explicitly enabled).
  const pythResolver = new PythResolver({
    db,
    config,
    connection,
    logger: consoleLogger,
    onMarketResolved: (event) => {
      if (event.signature) {
        resolutionProofCache.set(
          event.marketPda,
          `https://solscan.io/tx/${event.signature}`,
        );
      }
      console.log(
        `[${SERVICE_NAME}] pyth resolved ${event.shortCode} → ${event.winningSide}${
          event.signature ? ` (${event.signature.slice(0, 8)}…)` : " (simulated)"
        }`,
      );
      // Phase 9: background winner payout. This handler returns void so the
      // resolver's awaited hook stays non-blocking.
      triggerAutoClaim(event.marketPda);
    },
  });

  // 4) 3-tier card broadcaster (sole owner of card edits).
  const repository = createPostgresSyndicationRepository(db, {
    devSafetyCaps: config.devSafetyCaps,
  });
  const adapters: CardEditAdapter[] = [];
  if (cardEditAdapter) adapters.push(cardEditAdapter);
  if (discord) {
    discordCardAdapter = createDiscordCardAdapter(
      createDiscordCardApiFromClient(discord.client),
    );
    adapters.push(discordCardAdapter);
  }
  const broadcaster = new CardBroadcaster({
    loadTargets: () => repository.listDirty(),
    renderCard: renderTargetCard,
    editCard: async (target, text, buttons, embed) => {
      const adapter = adapters.find(
        (candidate) => candidate.platform === target.platform,
      );
      if (!adapter) throw new Error("no_card_adapter");
      await adapter.editCard(target, text, buttons, embed);
    },
    markRendered: (target) => repository.markFlushed(target),
    markGone: (target) => repository.clearCardMessage(target),
    markDirty: (target) => repository.markDirty(target),
    logger: consoleLogger,
  });
  broadcaster.start();

  // 5) Optional Phase 3 workers: Pyth auto-resolver + Discord gateway.
  if (config.PYTH_RESOLVER_ENABLED) {
    pythResolver.start();
  }
  if (discord) {
    void discord.start().catch((error) => {
      console.error(
        `[${SERVICE_NAME}] discord login failed (${safeMessage(error)})`,
      );
    });
    // Step-3 enabler: register the slash-command set at boot so a fresh deploy
    // has commands. The PUT replaces the command set (guild-scoped when
    // DISCORD_GUILD_ID is set, else global). Failure is non-fatal; never log
    // token/app-id values.
    if (config.DISCORD_BOT_TOKEN && config.DISCORD_APP_ID) {
      void registerDiscordCommands({
        token: config.DISCORD_BOT_TOKEN,
        appId: config.DISCORD_APP_ID,
        guildId: config.DISCORD_GUILD_ID,
        includePredict: prediction !== undefined,
      })
        .then(() => {
          console.log(
            `[${SERVICE_NAME}] discord commands registered (predict=${prediction !== undefined})`,
          );
        })
        .catch((error) => {
          console.warn(
            `[${SERVICE_NAME}] discord command registration failed (${safeMessage(error)})`,
          );
        });
    }
  }

  // 6) Relayer < 0.25 SOL low-balance loop (console warnings only, no TG DM).
  const alertTimer = startRelayerAlertLoop({ config, connection });

  // 7) Hono HTTP surface.
  const webhook =
    telegram && config.tgMode === "webhook"
      ? (webhookCallback(telegram.bot, "std/http", {
          secretToken: config.TG_WEBHOOK_SECRET,
          onTimeout: "return",
          timeoutMilliseconds: 10_000,
        }) as (request: Request) => Promise<Response>)
      : undefined;

  const app = createApp({
    config,
    db,
    webhook,
    loadMetrics: createMetricsSnapshotLoader(db),
    loadHealth: (): HealthSnapshot => ({
      status: "ok",
      phase: 3,
      chain: "mainnet-beta",
      genesisVerified: true,
      ws: listener.getStatus(),
      poolCache: getPoolCacheStatus(),
      devSafetyCaps: config.devSafetyCaps,
      liveTradingEnabled: config.liveTradingEnabled,
      authorityOpsEnabled: config.authorityOpsEnabled,
      discordReady: discord?.client.isReady() ?? false,
      pythResolverEnabled: config.PYTH_RESOLVER_ENABLED,
      jupPredictEnabled: config.JUP_PREDICT_ENABLED,
    }),
  });

  let draining = false;
  let inFlight = 0;
  const server = Bun.serve({
    port: config.port,
    fetch: async (request) => {
      if (draining) {
        return new Response("service unavailable", { status: 503 });
      }
      inFlight += 1;
      try {
        return await app.fetch(request);
      } finally {
        inFlight -= 1;
      }
    },
  });

  // 7b) Register the Telegram webhook at boot (webhook mode only). Idempotent;
  // logs host only — never the token/secret.
  if (
    telegram &&
    config.tgMode === "webhook" &&
    config.PUBLIC_BASE_URL &&
    config.TG_WEBHOOK_SECRET
  ) {
    const base = config.PUBLIC_BASE_URL.replace(/\/+$/, "");
    const webhookUrl = `${base}/webhook/tg`;
    let host = "(invalid-url)";
    try {
      host = new URL(base).host;
    } catch {
      // Keep the redacted placeholder.
    }
    void telegram.bot.api
      .setWebhook(webhookUrl, {
        secret_token: config.TG_WEBHOOK_SECRET,
        drop_pending_updates: false,
      })
      .then(() =>
        console.log(`[${SERVICE_NAME}] telegram webhook registered (host=${host})`),
      )
      .catch((error) =>
        console.warn(
          `[${SERVICE_NAME}] telegram webhook registration failed (host=${host}, ${safeMessage(error)})`,
        ),
      );
  }

  // 8) Polling mode (local VPS) starts the bot long-poll loop.
  if (telegram && config.tgMode === "polling") {
    void telegram.bot
      .start({ onStart: () => console.log(`[${SERVICE_NAME}] telegram polling started`) })
      .catch((error) => {
        console.error(
          `[${SERVICE_NAME}] telegram polling stopped (${safeMessage(error)})`,
        );
      });
  }

  // 9) Graceful shutdown.
  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Bounded in-flight drain: stop accepting NEW HTTP (503) and wait ≤3s for
    // requests already in flight before worker/DB teardown. Never hangs.
    draining = true;
    const drainDeadline = Date.now() + 3_000;
    while (inFlight > 0 && Date.now() < drainDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (alertTimer) clearInterval(alertTimer);
    // Ordered graceful teardown: workers → broadcaster → listener → discord →
    // telegram → HTTP server → DB pool.
    pythResolver.stop();
    broadcaster.stop();
    await listener.stop();
    if (discord) {
      await discord.destroy();
    }
    if (telegram) {
      try {
        await telegram.bot.stop();
      } catch {
        // Not running / already stopped.
      }
    }
    try {
      server.stop();
    } catch {
      // Already stopped.
    }
    await closeDb();
  };

  const onSignal = (): void => {
    void shutdown().finally(() => process.exit(0));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  // Never log RPC URLs / API keys / tokens.
  console.log(
    `[${SERVICE_NAME}] v${SERVICE_VERSION} Phase 3 boot complete; Mainnet-Beta genesis verified; listening on :${server.port ?? config.port}`,
  );

  return {
    server,
    genesisHash,
    port: server.port ?? config.port,
    shutdown,
  };
}

if (import.meta.main) {
  start().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[${SERVICE_NAME}] FATAL startup failure: ${message}`);
    process.exit(1);
  });
}
