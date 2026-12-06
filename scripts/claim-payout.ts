#!/usr/bin/env bun
/**
 * D12 payout proofs — claim winnings for a RESOLVED market (custodial users).
 *
 * Usage:
 *   bun run scripts/claim-payout.ts --market <WGN-CODE|PDA> [--dry-run]
 *     [--live --i-authorize-mainnet-spend] [--include-lp]
 *
 * Default is DRY-RUN: simulates only, signs/broadcasts nothing, writes nothing.
 * Live requires BOTH `--live --i-authorize-mainnet-spend` AND
 * `LIVE_TRADING_ENABLED=true`. Never logs secrets.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { and, eq } from "drizzle-orm";

import { loadConfig } from "../src/config";
import { getDb } from "../src/db";
import { lpPositions, markets, trades } from "../src/db/schema";
import {
  buildClaimLpResidualsInstruction,
  buildClaimWinningsInstruction,
  createPmammClient,
} from "../src/core/pmamm";
import {
  loadRelayerKeypair,
  sendGuardedTransaction,
  withUserWalletKeypair,
} from "../src/wallet/manager";

interface CliArgs {
  readonly market: string;
  readonly dryRun: boolean;
  readonly live: boolean;
  readonly authorized: boolean;
  readonly includeLp: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  let market = "";
  let dryRun = false;
  let live = false;
  let authorized = false;
  let includeLp = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--market") {
      market = argv[i + 1] ?? "";
      i += 1;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--live") {
      live = true;
    } else if (arg === "--i-authorize-mainnet-spend") {
      authorized = true;
    } else if (arg === "--include-lp") {
      includeLp = true;
    }
  }
  return { market, dryRun, live, authorized, includeLp };
}

/** Redact connection URLs / long base58 / tx-like tokens from log text. */
function sanitize(message: string): string {
  return message
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "[redacted-db]")
    .replace(/\b(?:https?|wss?):\/\/[^\s"']+/gi, "[redacted-url]")
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{43,90}\b/g, "[redacted-b58]")
    .slice(0, 240);
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.market) {
    console.error("Usage: claim-payout.ts --market <WGN-CODE|PDA> [--dry-run] [--live --i-authorize-mainnet-spend] [--include-lp]");
    return 2;
  }

  const config = loadConfig(process.env);
  const dryRun = !(args.live && args.authorized && config.liveTradingEnabled);
  if (args.live && !dryRun) {
    console.log("[claim] LIVE mode authorized — real claims will be signed/broadcast.");
  } else if (args.live && !args.authorized) {
    console.log("[claim] --live without --i-authorize-mainnet-spend → DRY-RUN.");
  } else if (args.live && !config.liveTradingEnabled) {
    console.log("[claim] LIVE_TRADING_ENABLED=false → DRY-RUN.");
  } else {
    console.log("[claim] DRY-RUN (simulate only, no signing/broadcast/writes).");
  }

  const db = getDb();
  const connection = new Connection(config.heliusRpcUrl, "confirmed");
  const client = createPmammClient(connection);
  const relayer = loadRelayerKeypair(config);

  try {
    const isCode = /^WGN-/i.test(args.market);
    const rows = await db
      .select()
      .from(markets)
      .where(
        isCode
          ? eq(markets.shortCode, args.market)
          : eq(markets.marketPda, args.market),
      )
      .limit(1);
    const market = rows[0];
    if (!market) {
      console.error("[claim] market not found.");
      return 1;
    }
    if (market.status !== "RESOLVED" || !market.winningSide) {
      console.error(`[claim] ${market.shortCode} is not RESOLVED; nothing to claim.`);
      return 1;
    }
    const marketKey = new PublicKey(market.marketPda);
    const account = await client.fetchMarket(marketKey);
    if (!account) {
      console.error("[claim] market account unavailable on-chain.");
      return 1;
    }
    const winningMint = market.winningSide === "YES" ? account.yesMint : account.noMint;

    const tradeRows = await db
      .selectDistinct({ userId: trades.userId })
      .from(trades)
      .where(eq(trades.marketPda, market.marketPda));
    const userIds = new Set<string>(tradeRows.map((r) => r.userId));
    if (args.includeLp) {
      const lpRows = await db
        .selectDistinct({ userId: lpPositions.userId })
        .from(lpPositions)
        .where(and(eq(lpPositions.marketPda, market.marketPda)));
      for (const row of lpRows) userIds.add(row.userId);
    }

    let claimed = 0;
    let skipped = 0;
    let failed = 0;
    let lastSig: string | null = null;

    for (const userId of userIds) {
      try {
        await withUserWalletKeypair(db, config, userId, async (wallet) => {
          const ata = getAssociatedTokenAddressSync(winningMint, wallet.publicKey);
          let balance = 0n;
          try {
            const info = await connection.getTokenAccountBalance(ata);
            balance = BigInt(info.value.amount);
          } catch {
            balance = 0n;
          }
          if (balance <= 0n) {
            skipped += 1;
            return;
          }
          const instructions = [
            await buildClaimWinningsInstruction({
              client,
              signer: wallet.publicKey,
              market: marketKey,
              amount: balance,
            }),
          ];
          if (args.includeLp) {
            instructions.push(
              await buildClaimLpResidualsInstruction(client, {
                signer: wallet.publicKey,
                market: marketKey,
              }),
            );
          }
          const guarded = await sendGuardedTransaction({
            connection,
            feePayer: relayer.publicKey,
            signers: [relayer, wallet],
            instructions,
            config,
            userId,
            idempotencyKey: `claim:${market.marketPda}:${userId}`,
            dryRunOnly: dryRun,
          });
          if (guarded.signature && !dryRun) {
            claimed += 1;
            lastSig = guarded.signature;
            console.log(
              `[claim] user ${userId.slice(0, 8)}… claimed (tx ${guarded.signature.slice(0, 8)}…)`,
            );
          } else {
            skipped += 1;
            console.log(`[claim] user ${userId.slice(0, 8)}… simulated (dry-run).`);
          }
        });
      } catch (error) {
        failed += 1;
        console.error(
          `[claim] user ${userId.slice(0, 8)}… failed: ${
            error instanceof Error ? sanitize(error.message) : "unknown"
          }`,
        );
      }
    }

    if (!dryRun && lastSig) {
      // Append the claim proof idempotently (no duplicate for the same tx).
      const proof = `https://solscan.io/tx/${lastSig}`;
      const current = market.resolutionProofUrl ?? "";
      const already = current.includes(proof) || Boolean(lastSig && current.includes(lastSig));
      if (!already) {
        const next = current
          ? `${current} | claim: ${proof}`
          : proof;
        await db
          .update(markets)
          .set({ resolutionProofUrl: next, updatedAt: new Date() })
          .where(eq(markets.marketPda, market.marketPda));
        console.log("[claim] appended claim proof to markets.resolution_proof_url.");
      }
    }

    console.log(
      `[claim] ${market.shortCode}: claimed=${claimed} skipped=${skipped} failed=${failed} mode=${dryRun ? "dry-run" : "live"}`,
    );
    return failed > 0 ? 1 : 0;
  } finally {
    relayer.secretKey.fill(0);
  }
}

if (import.meta.main) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error(
        `[claim] fatal: ${error instanceof Error ? sanitize(error.message) : "unknown"}`,
      );
      process.exit(1);
    });
}
