/**
 * Phase 14 — multi-Co-Host post-resolution settlement (no-regression proof).
 *
 * Strictly offline: every RPC/wallet/DB seam is injected. Proves:
 *   - 3 distinct `lp_positions` users on one market each settle via a single
 *     guarded `claimLpResiduals + claimWinnings` send;
 *   - one participant throwing does not block the others;
 *   - zero-residual co-hosts are a pure read (0 decrypt / 0 send);
 *   - a failed co-host can be retried manually (`c:<CODE>:LP` path);
 *   - `withdrawLiquidity` is NEVER called post-resolution.
 */
import { describe, expect, test } from "bun:test";
import {
  Keypair,
  PublicKey,
  TransactionInstruction,
} from "@solana/web3.js";

import { loadConfig } from "../src/config";
import {
  autoClaimResolvedMarket,
  solscanTxUrl,
  withdrawUserMarketLiquidity,
  type AutoClaimDeps,
  type AutoClaimMarket,
  type AutoClaimParticipant,
  type AutoClaimUser,
} from "../src/core/autoClaim";
import { decodeCallbackData } from "../src/bots/cardRenderer";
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

const LP_PROGRAM = Keypair.generate().publicKey;
const WIN_PROGRAM = Keypair.generate().publicKey;

interface Participant {
  user: AutoClaimUser;
  wallet: Keypair;
  lp: unknown;
}

function lpAccount(owner: PublicKey, shares = "5000000") {
  return {
    owner,
    market: Keypair.generate().publicKey,
    shares,
    collateralDeposited: shares,
    yesPerShareCheckpoint: "0",
    noPerShareCheckpoint: "0",
    bump: 0,
    excessYes: "0",
    excessNo: "0",
  } as never;
}

interface HarnessOptions {
  /** Return null LP / zero shares per participant index for the zero-residual case. */
  lpOverride?: (index: number, owner: PublicKey) => unknown;
  /** loadUser throws for this userId (isolation test). */
  throwLoadUserFor?: string;
  /** sendGuarded throws once for the first send belonging to this userId. */
  failSendFor?: string;
}

function makeHarness(options: HarnessOptions = {}) {
  const marketPda = Keypair.generate().publicKey.toBase58();
  const market: AutoClaimMarket = {
    marketPda,
    shortCode: "WGN-LP12",
    status: "RESOLVED",
    winningSide: "YES",
    resolutionProofUrl: "https://solscan.io/tx/resolve",
  };

  const usersList: Participant[] = ["A", "B", "C"].map((label, index) => {
    const wallet = Keypair.generate();
    return {
      wallet,
      user: {
        id: `user-${label}`,
        walletPubkey: wallet.publicKey.toBase58(),
        encSecretKeyB64: "x",
        encIvB64: "y",
        encAuthTagB64: "z",
      },
      lp: options.lpOverride
        ? options.lpOverride(index, wallet.publicKey)
        : lpAccount(wallet.publicKey),
    };
  });

  const byOwner = new Map(
    usersList.map((p) => [p.wallet.publicKey.toBase58(), p]),
  );
  const byId = new Map(usersList.map((p) => [p.user.id, p]));

  const calls = {
    send: 0,
    sendParams: [] as GuardedTransactionParams[],
    decrypt: 0,
    usdcReads: 0,
    withdrawLiquidity: 0,
    markWithdrawn: [] as Array<{ marketPda: string; userId: string }>,
    dirty: [] as string[],
    notify: [] as Array<{ platform: string; platformUserId: string; text: string }>,
  };

  const balances = new Map<PublicKey, number>();
  const failSendFor = options.failSendFor ?? null;
  const failedOnce = new Set<string>();

  const deps: AutoClaimDeps = {
    db: {} as never,
    config: configLive(),
    connection: {} as never,
    client: {
      ix: {
        claimLpResiduals: async () =>
          new TransactionInstruction({
            programId: LP_PROGRAM,
            keys: [],
            data: Buffer.from("claimLpResiduals"),
          }),
        claimWinnings: async () =>
          new TransactionInstruction({
            programId: WIN_PROGRAM,
            keys: [],
            data: Buffer.from("claimWinnings"),
          }),
        // Must never be invoked for a resolved market.
        withdrawLiquidity: async () => {
          calls.withdrawLiquidity += 1;
          throw new Error("withdrawLiquidity must not be called post-resolution");
        },
      },
    } as never,
    logger: {},
    notify: async (n) => {
      calls.notify.push({ ...n });
    },
    findMarket: async (request) =>
      request.marketPda === market.marketPda ? market : null,
    loadUser: async (id) => {
      if (options.throwLoadUserFor && id === options.throwLoadUserFor) {
        throw new Error("loadUser explosion");
      }
      return byId.get(id)?.user ?? null;
    },
    listClaimableUsers: async () => [],
    listLpParticipants: async (): Promise<readonly AutoClaimParticipant[]> =>
      usersList.map((p, index) => ({
        userId: p.user.id,
        platform: index % 2 === 0 ? "TELEGRAM" : "DISCORD",
        platformUserId: `pid-${index}`,
      })),
    fetchMarketAccount: async () =>
      ({
        yesMint: Keypair.generate().publicKey,
        noMint: Keypair.generate().publicKey,
        cumYesPerShare: "10",
        cumNoPerShare: "0",
      }) as never,
    getTokenBalance: async () => 0n,
    fetchLpPosition: async (_marketPda, owner) => {
      const p = byOwner.get(owner.toBase58());
      return (p?.lp ?? null) as never;
    },
    getUsdcBalance: async (owner) => {
      calls.usdcReads += 1;
      const index = balances.get(owner) ?? 0;
      balances.set(owner, index + 1);
      return (index === 0 ? 1_000_000n : 6_000_000n) as bigint;
    },
    missingOutcomeMints: async () => [],
    markLpWithdrawn: async (params) => {
      calls.markWithdrawn.push(params);
    },
    markSyndicationsDirty: async (pda) => {
      calls.dirty.push(pda);
    },
    sendGuarded: async (params) => {
      if (failSendFor && params.userId === `auto:${failSendFor}`) {
        if (!failedOnce.has(failSendFor)) {
          failedOnce.add(failSendFor);
          throw { code: "ECONNRESET", message: "connection reset" };
        }
      }
      calls.send += 1;
      calls.sendParams.push(params);
      const signature = `SIG${calls.send}1111111111111111111111111111111111111`;
      return {
        simulated: false,
        sent: true,
        unitsConsumed: null,
        serializedBytes: 0,
        signature,
        blockhash: "bh",
        lastValidBlockHeight: 1,
      } satisfies GuardedTransactionResult;
    },
    withUserWallet: async (userId, fn) => {
      calls.decrypt += 1;
      const p = byId.get(userId);
      if (!p) throw new Error("no wallet");
      return fn(p.wallet as never);
    },
    loadRelayer: () => Keypair.generate(),
    appendProofUrl: async () => {},
  };

  return { deps, calls, market, users: usersList };
}

function instructionTexts(params: GuardedTransactionParams): string[] {
  return params.instructions.map((ix) => Buffer.from(ix.data).toString("utf8"));
}

describe("multi-LP settlement — 3 co-hosts", () => {
  test("each distinct co-host settles with claimLpResiduals + claimWinnings", async () => {
    const h = makeHarness();
    const summary = await autoClaimResolvedMarket(h.deps, {
      marketPda: h.market.marketPda,
    });

    expect(summary.lpWithdrawn).toBe(3);
    expect(summary.lpSkipped).toBe(0);
    expect(summary.lpFailed).toBe(0);
    expect(h.calls.send).toBe(3);
    expect(h.calls.decrypt).toBe(3);
    expect(h.calls.withdrawLiquidity).toBe(0);
    expect(h.calls.markWithdrawn).toHaveLength(3);
    expect(h.calls.notify).toHaveLength(3);
    expect(h.calls.notify.every((n) => n.text.includes("WGN-LP12"))).toBe(true);

    for (const params of h.calls.sendParams) {
      const texts = instructionTexts(params);
      expect(texts).toContain("claimLpResiduals");
      expect(texts).toContain("claimWinnings");
      expect(texts.some((t) => t.includes("withdraw"))).toBe(false);
      expect(texts.some((t) => t.includes("CloseAccount"))).toBe(false);
      expect(params.idempotencyKey).toMatch(
        new RegExp(`^lp:${h.market.marketPda}:user-[ABC]$`),
      );
    }
    // Every distinct user id appears exactly once.
    const ids = h.calls.sendParams
      .map((p) => p.idempotencyKey.split(":").pop())
      .sort();
    expect(ids).toEqual(["user-A", "user-B", "user-C"]);
  });
});

describe("multi-LP settlement — isolation", () => {
  test("one co-host throwing does not block the others", async () => {
    const h = makeHarness({ throwLoadUserFor: "user-B" });
    const summary = await autoClaimResolvedMarket(h.deps, {
      marketPda: h.market.marketPda,
    });

    expect(summary.lpWithdrawn).toBe(2);
    expect(summary.lpFailed).toBe(1);
    expect(summary.lpSkipped).toBe(0);
    expect(h.calls.send).toBe(2);
    const settled = h.calls.sendParams
      .map((p) => p.idempotencyKey.split(":").pop())
      .sort();
    expect(settled).toEqual(["user-A", "user-C"]);
    expect(h.calls.withdrawLiquidity).toBe(0);
  });
});

describe("multi-LP settlement — zero residual", () => {
  test("no/zero LP is a pure read: 0 decrypt, 0 send", async () => {
    const h = makeHarness({
      lpOverride: (index, owner) =>
        index === 0
          ? null
          : index === 1
            ? lpAccount(owner, "0")
            : lpAccount(owner),
    });
    const summary = await autoClaimResolvedMarket(h.deps, {
      marketPda: h.market.marketPda,
    });
    // index 0 (null) + index 1 (zero shares) skip; index 2 settles.
    expect(summary.lpWithdrawn).toBe(1);
    expect(summary.lpSkipped).toBe(2);
    expect(h.calls.send).toBe(1);
    expect(h.calls.decrypt).toBe(1);
    // Skipped positions never read the USDC balance.
    expect(h.calls.usdcReads).toBe(2);
    expect(h.calls.withdrawLiquidity).toBe(0);
  });
});

describe("multi-LP settlement — manual retry", () => {
  test("a failed co-host retries to one settlement (c:<CODE>:LP parity)", async () => {
    const h = makeHarness({ failSendFor: "user-B" });
    const auto = await autoClaimResolvedMarket(h.deps, {
      marketPda: h.market.marketPda,
    });
    expect(auto.lpWithdrawn).toBe(2);
    expect(auto.lpFailed).toBe(1);
    expect(h.calls.send).toBe(2);

    // The portfolio retry button is `c:<CODE>:LP`; it decodes to an LP claim.
    expect(decodeCallbackData("c:WGN-LP12:LP")).toEqual({
      type: "claim",
      shortCode: "WGN-LP12",
      asset: "LP",
    });

    const retry = await withdrawUserMarketLiquidity(h.deps, {
      userId: "user-B",
      marketPda: h.market.marketPda,
      source: "manual",
    });
    expect(retry.status).toBe("WITHDRAWN");
    if (retry.status === "WITHDRAWN") {
      expect(retry.solscanUrl).toBe(solscanTxUrl(retry.signature));
    }
    expect(h.calls.send).toBe(3);
    const last = h.calls.sendParams.at(-1)!;
    expect(last.idempotencyKey).toBe(`lp:${h.market.marketPda}:user-B`);
    expect(instructionTexts(last)).toContain("claimLpResiduals");
    expect(h.calls.withdrawLiquidity).toBe(0);
  });
});
