/**
 * Phase 13 — automatic LP settlement inside `autoClaimResolvedMarket`.
 *
 * Strictly offline. Proves:
 *   - trader claim runs first, then the LP participant loop settles LP;
 *   - LP receipts/counters are produced per participant;
 *   - an LP-query failure or LP send failure never changes the trader summary
 *     and never throws.
 */
import { describe, expect, test } from "bun:test";
import { Keypair, TransactionInstruction } from "@solana/web3.js";

import { loadConfig } from "../src/config";
import {
  autoClaimResolvedMarket,
  solscanTxUrl,
  type AutoClaimDeps,
  type AutoClaimMarket,
  type AutoClaimNotification,
  type AutoClaimParticipant,
  type AutoClaimUser,
} from "../src/core/autoClaim";
import type {
  GuardedTransactionParams,
  GuardedTransactionResult,
} from "../src/wallet/manager";

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
} as const;

function configLive() {
  return loadConfig({
    ...MINIMAL_ENV,
    LIVE_TRADING_ENABLED: "true",
    RELAYER_PRIVATE_KEY: "dummy-relayer-key",
    FEE_ROUTER_PUBKEY: "dummy-fee-router",
    WAGENN_MASTER_KEK_HEX: "a".repeat(64),
    DEV_SAFETY_CAPS: "false",
  });
}

const CLAIM_SIG = "SigClaim1111111111111111111111111111111111111111";
const LP_SIG = "SigLp11111111111111111111111111111111111111111";

const LP_PROGRAM = Keypair.generate().publicKey;
const WIN_PROGRAM = Keypair.generate().publicKey;

function fakeClient(): AutoClaimDeps["client"] {
  return {
    ix: {
      claimWinnings: async () =>
        new TransactionInstruction({
          programId: WIN_PROGRAM,
          keys: [],
          data: Buffer.from("claimWinnings"),
        }),
      claimLpResiduals: async () =>
        new TransactionInstruction({
          programId: LP_PROGRAM,
          keys: [],
          data: Buffer.from("claimLpResiduals"),
        }),
    },
  } as unknown as AutoClaimDeps["client"];
}

function user(id: string): AutoClaimUser {
  return {
    id,
    walletPubkey: Keypair.generate().publicKey.toBase58(),
    encSecretKeyB64: "x",
    encIvB64: "y",
    encAuthTagB64: "z",
  };
}

function participant(userId: string, platformUserId = "700"): AutoClaimParticipant {
  return { userId, platform: "TELEGRAM", platformUserId };
}

interface HarnessOptions {
  sendGuarded?: (
    params: GuardedTransactionParams,
  ) => GuardedTransactionResult | Promise<GuardedTransactionResult>;
  lp?: unknown;
  listLpParticipants?: () => Promise<readonly AutoClaimParticipant[]>;
  markLpWithdrawn?: (params: {
    marketPda: string;
    userId: string;
  }) => Promise<void> | void;
}

function makeHarness(options: HarnessOptions = {}) {
  const yesMint = Keypair.generate().publicKey;
  const noMint = Keypair.generate().publicKey;
  const marketPda = Keypair.generate().publicKey.toBase58();
  const market: AutoClaimMarket = {
    marketPda,
    shortCode: "WGN-AUTO1",
    status: "RESOLVED",
    winningSide: "YES",
    resolutionProofUrl: "https://solscan.io/tx/resolve",
  };
  const trader = user("trader-1");
  const creator = user("creator-1");
  const users = [trader, creator];

  const calls = {
    send: 0,
    sendParams: [] as GuardedTransactionParams[],
    notify: [] as AutoClaimNotification[],
    markWithdrawn: [] as Array<{ marketPda: string; userId: string }>,
    dirty: [] as string[],
  };

  let usdcReads = 0;
  const deps: AutoClaimDeps = {
    db: {} as never,
    config: configLive(),
    connection: {} as never,
    client: fakeClient(),
    logger: {},
    notify: (notification) => {
      calls.notify.push(notification);
    },
    findMarket: async () => market,
    loadUser: async (id) => users.find((candidate) => candidate.id === id) ?? null,
    listClaimableUsers: async () => [participant("trader-1", "111")],
    listLpParticipants:
      options.listLpParticipants ?? (async () => [participant("creator-1", "222")]),
    fetchMarketAccount: async () =>
      ({
        yesMint,
        noMint,
        cumYesPerShare: "10",
        cumNoPerShare: "0",
      }) as never,
    getTokenBalance: async () => 5_000_000n,
    fetchLpPosition: async () =>
      (options.lp ??
        {
          shares: "5000000",
          yesPerShareCheckpoint: "0",
          noPerShareCheckpoint: "0",
          excessYes: "0",
          excessNo: "0",
        }) as never,
    getUsdcBalance: async () => {
      usdcReads += 1;
      // 0 before the send, 5 USDC after.
      return usdcReads === 1 ? 0n : 5_000_000n;
    },
    missingOutcomeMints: async () => [],
    markLpWithdrawn: async (params) => {
      calls.markWithdrawn.push(params);
      await options.markLpWithdrawn?.(params);
    },
    markSyndicationsDirty: async (pda) => {
      calls.dirty.push(pda);
    },
    sendGuarded: async (params) => {
      calls.send += 1;
      calls.sendParams.push(params);
      if (options.sendGuarded) return options.sendGuarded(params);
      return {
        simulated: false,
        sent: true,
        unitsConsumed: null,
        serializedBytes: 0,
        signature: params.idempotencyKey.startsWith("lp:")
          ? LP_SIG
          : CLAIM_SIG,
        blockhash: "bh",
        lastValidBlockHeight: 1,
      } satisfies GuardedTransactionResult;
    },
    withUserWallet: async (_userId, fn) => fn(Keypair.generate() as never),
    loadRelayer: () => Keypair.generate(),
    appendProofUrl: async () => {},
  };

  return { deps, calls, market };
}

describe("phase 13 — autoClaimResolvedMarket LP settlement", () => {
  test("trader claim then LP settlement: counters + receipts", async () => {
    const harness = makeHarness();
    const summary = await autoClaimResolvedMarket(harness.deps, {
      marketPda: harness.market.marketPda,
    });

    expect(summary.claimed).toBe(1);
    expect(summary.failed).toBe(0);
    expect(summary.lpWithdrawn).toBe(1);
    expect(summary.lpSkipped).toBe(0);
    expect(summary.lpFailed).toBe(0);
    // Two guarded sends: trader claim first, then LP settlement.
    expect(harness.calls.send).toBe(2);
    expect(harness.calls.sendParams.map((p) => p.idempotencyKey)).toEqual([
      `claim:${harness.market.marketPda}:trader-1`,
      `lp:${harness.market.marketPda}:creator-1`,
    ]);

    const texts = harness.calls.notify.map((n) => n.text).join("\n");
    expect(texts).toContain("🏆 Auto-paid $5.00 USDC from WGN-AUTO1");
    expect(texts).toContain(
      "💧 Auto-withdrew $5.00 LP USDC from WGN-AUTO1 — already in your wallet",
    );
    expect(texts).toContain(solscanTxUrl(LP_SIG));
    expect(harness.calls.markWithdrawn).toEqual([
      { marketPda: harness.market.marketPda, userId: "creator-1" },
    ]);
    expect(harness.calls.dirty).toEqual([harness.market.marketPda]);
  });

  test("an LP participant query failure does not affect the trader summary", async () => {
    const harness = makeHarness({
      listLpParticipants: async () => {
        throw new Error("lp query boom");
      },
    });
    const summary = await autoClaimResolvedMarket(harness.deps, {
      marketPda: harness.market.marketPda,
    });
    expect(summary.claimed).toBe(1);
    expect(summary.failed).toBe(0);
    expect(summary.lpWithdrawn).toBe(0);
    expect(summary.lpFailed).toBe(0);
    // Only the trader send happened.
    expect(harness.calls.send).toBe(1);
  });

  test("an LP send failure never changes the trader summary or throws", async () => {
    const harness = makeHarness({
      sendGuarded: (params) => {
        if (params.idempotencyKey.startsWith("lp:")) {
          throw new Error("lp rpc boom");
        }
        return {
          simulated: false,
          sent: true,
          unitsConsumed: null,
          serializedBytes: 0,
          signature: CLAIM_SIG,
          blockhash: "bh",
          lastValidBlockHeight: 1,
        } satisfies GuardedTransactionResult;
      },
    });
    const summary = await autoClaimResolvedMarket(harness.deps, {
      marketPda: harness.market.marketPda,
    });
    expect(summary.claimed).toBe(1);
    expect(summary.failed).toBe(0);
    expect(summary.lpFailed).toBe(1);
    expect(summary.lpWithdrawn).toBe(0);
    expect(harness.calls.markWithdrawn).toHaveLength(0);
  });

  test("zero-share LP participant is skipped, not failed", async () => {
    const harness = makeHarness({
      lp: {
        shares: "0",
        yesPerShareCheckpoint: "0",
        noPerShareCheckpoint: "0",
        excessYes: "0",
        excessNo: "0",
      },
    });
    const summary = await autoClaimResolvedMarket(harness.deps, {
      marketPda: harness.market.marketPda,
    });
    expect(summary.claimed).toBe(1);
    expect(summary.lpSkipped).toBe(1);
    expect(summary.lpWithdrawn).toBe(0);
    expect(harness.calls.send).toBe(1);
  });
});
