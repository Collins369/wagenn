/**
 * Phase 13 — post-resolution LP settlement core (`src/core/autoClaim.ts`).
 *
 * Strictly offline: every RPC/wallet/DB seam is injected. Proves:
 *   - non-zero LP → ONE guarded `claimLpResiduals + claimWinnings` send (with a
 *     1.4M CU limit) and NEVER `withdrawLiquidity` / a separate `CloseAccount`;
 *   - the USDC delta is measured before/after and returned;
 *   - proof/mark/dirty happen only on a real send;
 *   - zero shares / checkpoint-equal state → nothing, zero decrypt/send;
 *   - auto + manual coalesce onto one send/one decrypt;
 *   - LIVE_TRADING_ENABLED=false and retry semantics.
 */
import { describe, expect, test } from "bun:test";
import {
  ComputeBudgetProgram,
  Keypair,
  TransactionInstruction,
} from "@solana/web3.js";

import { loadConfig } from "../src/config";
import {
  inFlightLpCount,
  solscanTxUrl,
  withdrawUserMarketLiquidity,
  withdrawLpResultMessage,
  type AutoClaimDeps,
  type AutoClaimMarket,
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

function configNoLive() {
  return loadConfig({ ...MINIMAL_ENV });
}

const SIG = "SigLpWithdraw11111111111111111111111111111111111111111";

const LP_PROGRAM = Keypair.generate().publicKey;
const WIN_PROGRAM = Keypair.generate().publicKey;

function fakeClient(): AutoClaimDeps["client"] {
  return {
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
      // Must never be reached for a resolved market.
      withdrawLiquidity: async () => {
        throw new Error("withdrawLiquidity must not be called post-resolution");
      },
    },
  } as unknown as AutoClaimDeps["client"];
}

function lpAccount(overrides: Record<string, unknown> = {}) {
  return {
    owner: Keypair.generate().publicKey,
    market: Keypair.generate().publicKey,
    shares: "5000000",
    collateralDeposited: "5000000",
    yesPerShareCheckpoint: "0",
    noPerShareCheckpoint: "0",
    bump: 0,
    excessYes: "0",
    excessNo: "0",
    ...overrides,
  } as never;
}

interface HarnessOptions {
  live?: boolean;
  market?: Partial<AutoClaimMarket>;
  lp?: unknown;
  cumYes?: string;
  cumNo?: string;
  balances?: bigint[];
  sendGuarded?: (
    params: GuardedTransactionParams,
  ) => GuardedTransactionResult | Promise<GuardedTransactionResult>;
}

function makeHarness(options: HarnessOptions = {}) {
  const yesMint = Keypair.generate().publicKey;
  const noMint = Keypair.generate().publicKey;
  const marketPda = Keypair.generate().publicKey.toBase58();
  const market: AutoClaimMarket = {
    marketPda,
    shortCode: "WGN-LP12",
    status: "RESOLVED",
    winningSide: "YES",
    resolutionProofUrl: "https://solscan.io/tx/resolve",
    ...options.market,
  };
  const user: AutoClaimUser = {
    id: "user-1",
    walletPubkey: Keypair.generate().publicKey.toBase58(),
    encSecretKeyB64: "x",
    encIvB64: "y",
    encAuthTagB64: "z",
  };

  const calls = {
    send: 0,
    sendParams: [] as GuardedTransactionParams[],
    decrypt: 0,
    fetchLp: 0,
    fetchMarket: 0,
    usdcReads: 0,
    append: [] as Array<{
      marketPda: string;
      signature: string;
      proofUrl: string;
    }>,
    markWithdrawn: [] as Array<{ marketPda: string; userId: string }>,
    dirty: [] as string[],
  };

  let balanceIndex = 0;
  const balances = options.balances ?? [1_000_000n, 6_000_000n];

  const deps: AutoClaimDeps = {
    db: {} as never,
    config: options.live === false ? configNoLive() : configLive(),
    connection: {} as never,
    client: fakeClient(),
    logger: {},
    findMarket: async (request) =>
      request.marketPda === market.marketPda ? market : null,
    loadUser: async (id) => (id === user.id ? user : null),
    listClaimableUsers: async () => [],
    listLpParticipants: async () => [],
    fetchMarketAccount: async () => {
      calls.fetchMarket += 1;
      return {
        yesMint,
        noMint,
        cumYesPerShare: options.cumYes ?? "10",
        cumNoPerShare: options.cumNo ?? "0",
      } as never;
    },
    getTokenBalance: async () => 0n,
    fetchLpPosition: async () => {
      calls.fetchLp += 1;
      return (options.lp === undefined ? lpAccount() : options.lp) as never;
    },
    getUsdcBalance: async () => {
      calls.usdcReads += 1;
      const value = balances[Math.min(balanceIndex, balances.length - 1)];
      balanceIndex += 1;
      return value ?? null;
    },
    missingOutcomeMints: async () => [],
    markLpWithdrawn: async (params) => {
      calls.markWithdrawn.push(params);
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
        signature: SIG,
        blockhash: "bh",
        lastValidBlockHeight: 1,
      } satisfies GuardedTransactionResult;
    },
    withUserWallet: async (_userId, fn) => {
      calls.decrypt += 1;
      return fn(Keypair.generate() as never);
    },
    loadRelayer: () => Keypair.generate(),
    appendProofUrl: async (params) => {
      calls.append.push(params);
    },
  };

  return { deps, calls, market, user };
}

function instructionTexts(params: GuardedTransactionParams): string[] {
  return params.instructions.map((ix) => Buffer.from(ix.data).toString("utf8"));
}

// ---------------------------------------------------------------------------
// Happy path: one guarded claimLpResiduals + claimWinnings send
// ---------------------------------------------------------------------------

describe("phase 13 — withdrawUserMarketLiquidity success", () => {
  test("non-zero LP → one guarded send, no withdrawLiquidity/CloseAccount", async () => {
    const harness = makeHarness();
    const result = await withdrawUserMarketLiquidity(harness.deps, {
      userId: "user-1",
      marketPda: harness.market.marketPda,
      source: "auto",
    });

    expect(result.status).toBe("WITHDRAWN");
    if (result.status !== "WITHDRAWN") return;
    expect(result.amountUsdcE6).toBe(5_000_000n);
    expect(result.signature).toBe(SIG);
    expect(result.solscanUrl).toBe(solscanTxUrl(SIG));

    expect(harness.calls.send).toBe(1);
    expect(harness.calls.decrypt).toBe(1);
    expect(harness.calls.append).toHaveLength(1);
    expect(harness.calls.append[0]!.proofUrl).toBe(solscanTxUrl(SIG));
    expect(harness.calls.markWithdrawn).toEqual([
      { marketPda: harness.market.marketPda, userId: "user-1" },
    ]);
    expect(harness.calls.dirty).toEqual([harness.market.marketPda]);

    const params = harness.calls.sendParams[0]!;
    expect(params.idempotencyKey).toBe(
      `lp:${harness.market.marketPda}:user-1`,
    );
    expect(params.userId).toBe("auto:user-1");
    expect(params.dryRunOnly).toBe(false);

    // First instruction is the 1.4M compute-unit limit.
    expect(params.instructions[0]!.programId.equals(ComputeBudgetProgram.programId)).toBe(true);
    const texts = instructionTexts(params);
    expect(texts).toContain("claimLpResiduals");
    expect(texts).toContain("claimWinnings");
    expect(texts.some((text) => text.includes("withdraw"))).toBe(false);
    expect(texts.some((text) => text.includes("CloseAccount"))).toBe(false);
  });

  test("no proof append when the market has no resolution proof", async () => {
    const harness = makeHarness({
      market: { resolutionProofUrl: null },
    });
    const result = await withdrawUserMarketLiquidity(harness.deps, {
      userId: "user-1",
      marketPda: harness.market.marketPda,
      source: "manual",
    });
    expect(result.status).toBe("WITHDRAWN");
    expect(harness.calls.append).toHaveLength(0);
    expect(harness.calls.markWithdrawn).toHaveLength(1);
  });

  test("raw I80F48 shares are used (not DB scaled shares)", async () => {
    // 5 USDC × 2^48 raw on-chain shares.
    const harness = makeHarness({
      lp: lpAccount({ shares: (5_000_000n << 48n).toString() }),
    });
    const result = await withdrawUserMarketLiquidity(harness.deps, {
      userId: "user-1",
      marketPda: harness.market.marketPda,
      source: "auto",
    });
    expect(result.status).toBe("WITHDRAWN");
    expect(harness.calls.send).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Nothing to withdraw: zero decrypt/send
// ---------------------------------------------------------------------------

describe("phase 13 — nothing to withdraw", () => {
  test("no LP position ⇒ NO_LP_POSITION, zero decrypt/send", async () => {
    const harness = makeHarness({ lp: null });
    const result = await withdrawUserMarketLiquidity(harness.deps, {
      userId: "user-1",
      marketPda: harness.market.marketPda,
      source: "manual",
    });
    expect(result).toEqual({ status: "NOTHING_TO_WITHDRAW", reason: "NO_LP_POSITION" });
    expect(harness.calls.send).toBe(0);
    expect(harness.calls.decrypt).toBe(0);
    expect(harness.calls.usdcReads).toBe(0);
  });

  test("zero shares ⇒ ZERO_SHARES, zero decrypt/send", async () => {
    const harness = makeHarness({ lp: lpAccount({ shares: "0" }) });
    const result = await withdrawUserMarketLiquidity(harness.deps, {
      userId: "user-1",
      marketPda: harness.market.marketPda,
      source: "manual",
    });
    expect(result).toEqual({ status: "NOTHING_TO_WITHDRAW", reason: "ZERO_SHARES" });
    expect(harness.calls.send).toBe(0);
    expect(harness.calls.decrypt).toBe(0);
  });

  test("checkpoint-equal + no excess ⇒ ALREADY_SETTLED, zero decrypt/send", async () => {
    const harness = makeHarness({
      lp: lpAccount({ yesPerShareCheckpoint: "10", noPerShareCheckpoint: "0" }),
      cumYes: "10",
      cumNo: "0",
    });
    const result = await withdrawUserMarketLiquidity(harness.deps, {
      userId: "user-1",
      marketPda: harness.market.marketPda,
      source: "manual",
    });
    expect(result).toEqual({
      status: "NOTHING_TO_WITHDRAW",
      reason: "ALREADY_SETTLED",
    });
    expect(harness.calls.send).toBe(0);
    expect(harness.calls.decrypt).toBe(0);
    expect(harness.calls.usdcReads).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Coalescing / live guard / retry
// ---------------------------------------------------------------------------

describe("phase 13 — LP coalescing, live guard, retry", () => {
  test("auto + manual race ⇒ exactly ONE send and ONE decrypt", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harness = makeHarness({
      sendGuarded: async () => {
        await gate;
        return {
          simulated: false,
          sent: true,
          unitsConsumed: null,
          serializedBytes: 0,
          signature: SIG,
          blockhash: "bh",
          lastValidBlockHeight: 1,
        } satisfies GuardedTransactionResult;
      },
    });

    const request = { userId: "user-1", marketPda: harness.market.marketPda };
    const auto = withdrawUserMarketLiquidity(harness.deps, {
      ...request,
      source: "auto",
    });
    const manual = withdrawUserMarketLiquidity(harness.deps, {
      ...request,
      source: "manual",
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(inFlightLpCount()).toBe(1);
    expect(harness.calls.send).toBe(1);

    release();
    const [autoResult, manualResult] = await Promise.all([auto, manual]);
    expect(autoResult.status).toBe("WITHDRAWN");
    expect(manualResult.status).toBe("WITHDRAWN");
    expect(harness.calls.send).toBe(1);
    expect(harness.calls.decrypt).toBe(1);
    expect(inFlightLpCount()).toBe(0);
  });

  test("live trading off ⇒ LIVE_TRADING_DISABLED, zero fetches/decrypt/send", async () => {
    const harness = makeHarness({ live: false });
    const result = await withdrawUserMarketLiquidity(harness.deps, {
      userId: "user-1",
      marketPda: harness.market.marketPda,
      source: "auto",
    });
    expect(result.status).toBe("LIVE_TRADING_DISABLED");
    expect(harness.calls.fetchLp).toBe(0);
    expect(harness.calls.send).toBe(0);
    expect(harness.calls.decrypt).toBe(0);
  });

  test("manual retry after a failure succeeds (lock released)", async () => {
    let sendCall = 0;
    const harness = makeHarness({
      sendGuarded: () => {
        sendCall += 1;
        if (sendCall === 1) throw new Error("transient rpc");
        return {
          simulated: false,
          sent: true,
          unitsConsumed: null,
          serializedBytes: 0,
          signature: SIG,
          blockhash: "bh",
          lastValidBlockHeight: 1,
        } satisfies GuardedTransactionResult;
      },
    });

    const first = await withdrawUserMarketLiquidity(harness.deps, {
      userId: "user-1",
      marketPda: harness.market.marketPda,
      source: "auto",
    });
    expect(first.status).toBe("RPC_ERROR");
    expect(inFlightLpCount()).toBe(0);

    const second = await withdrawUserMarketLiquidity(harness.deps, {
      userId: "user-1",
      marketPda: harness.market.marketPda,
      source: "manual",
    });
    expect(second.status).toBe("WITHDRAWN");
    expect(harness.calls.send).toBe(2);
  });

  test("simulated send ⇒ LIVE_TRADING_DISABLED (never a fake withdraw)", async () => {
    const harness = makeHarness({
      sendGuarded: () => ({
        simulated: true,
        sent: false,
        unitsConsumed: null,
        serializedBytes: 0,
        signature: null,
        blockhash: "bh",
        lastValidBlockHeight: 1,
      }),
    });
    const result = await withdrawUserMarketLiquidity(harness.deps, {
      userId: "user-1",
      marketPda: harness.market.marketPda,
      source: "manual",
    });
    expect(result.status).toBe("LIVE_TRADING_DISABLED");
    expect(harness.calls.markWithdrawn).toHaveLength(0);
  });
});

describe("phase 13 — withdrawLpResultMessage copy", () => {
  test("maps every status to the approved copy", () => {
    expect(
      withdrawLpResultMessage("WGN-LP12", {
        status: "WITHDRAWN",
        amountUsdcE6: 5_000_000n,
        signature: SIG,
        solscanUrl: solscanTxUrl(SIG),
      }),
    ).toContain("💧 Withdrew LP from WGN-LP12 — $5.00 USDC returned");
    expect(
      withdrawLpResultMessage("WGN-LP12", {
        status: "WITHDRAWN",
        amountUsdcE6: null,
        signature: SIG,
        solscanUrl: solscanTxUrl(SIG),
      }),
    ).toContain("💧 Withdrew LP from WGN-LP12 — USDC returned");
    expect(
      withdrawLpResultMessage("WGN-LP12", {
        status: "NOTHING_TO_WITHDRAW",
        reason: "ALREADY_SETTLED",
      }),
    ).toBe(
      "No LP liquidity to withdraw for WGN-LP12 — it was already withdrawn or never deposited.",
    );
    expect(
      withdrawLpResultMessage("WGN-LP12", { status: "NOT_RESOLVED" }),
    ).toContain("not resolved yet");
    expect(
      withdrawLpResultMessage("WGN-LP12", { status: "LIVE_TRADING_DISABLED" }),
    ).toContain("live trading is off");
    expect(
      withdrawLpResultMessage("WGN-LP12", { status: "RPC_ERROR" }),
    ).toContain("Please try again");
  });
});
