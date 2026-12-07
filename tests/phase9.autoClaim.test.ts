/**
 * Phase 9 — shared auto-claim / manual-claim service (`src/core/autoClaim.ts`).
 *
 * Strictly offline: every DB / RPC / wallet seam is injected. No live network,
 * no live transactions, no bots, no secrets.
 *
 * Re-asserts:
 *   - PRICE_PYTH-style auto-claim: one guarded send + proof append + DM notify.
 *   - Per-user failure isolation (A fails, B still claims).
 *   - Simultaneous auto + manual ⇒ exactly ONE `sendGuardedTransaction`.
 *   - 0 winning balance / closed ATA ⇒ NOTHING_TO_CLAIM, zero tx/decrypt.
 *   - Manual retry after an auto failure succeeds.
 *   - LIVE_TRADING_ENABLED=false ⇒ LIVE_TRADING_DISABLED, zero tx/decrypt.
 *   - Proof format / idempotency / multiple `claim:` entries.
 */
import { describe, expect, test } from "bun:test";
import { Keypair } from "@solana/web3.js";

import { loadConfig } from "../src/config";
import {
  appendClaimProofText,
  autoClaimResolvedMarket,
  claimResultMessage,
  claimUserMarketWinnings,
  formatClaimUsdc,
  hasClaimSignature,
  inFlightClaimCount,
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
  TG_BOT_TOKEN: "123456:TEST-TOKEN-NOT-REAL",
  TG_WEBHOOK_SECRET: "test-webhook-secret",
  PUBLIC_BASE_URL: "https://example.test",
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

const SIG = "Sig9AutoClaim1111111111111111111111111111111111111111111";

function fakeClient(): AutoClaimDeps["client"] {
  return {
    ix: {
      claimWinnings: async () => ({ programId: Keypair.generate().publicKey }),
    },
  } as unknown as AutoClaimDeps["client"];
}

interface HarnessOptions {
  live?: boolean;
  market?: AutoClaimMarket | null;
  user?: AutoClaimUser | null;
  users?: AutoClaimUser[];
  participants?: AutoClaimParticipant[];
  balance?:
    | bigint
    | (() => bigint | Promise<bigint>)
    | (() => never);
  sendGuarded?: (
    params: GuardedTransactionParams,
  ) => GuardedTransactionResult | Promise<GuardedTransactionResult>;
  appendProofUrl?: (params: {
    marketPda: string;
    signature: string;
    proofUrl: string;
  }) => Promise<void> | void;
  notify?: (notification: AutoClaimNotification) => void;
}

function makeHarness(options: HarnessOptions = {}) {
  const yesMint = Keypair.generate().publicKey;
  const noMint = Keypair.generate().publicKey;
  const marketPda = Keypair.generate().publicKey.toBase58();
  const market: AutoClaimMarket = options.market ?? {
    marketPda,
    shortCode: "WGN-AB12",
    status: "RESOLVED",
    winningSide: "YES",
    resolutionProofUrl: null,
  };
  const user: AutoClaimUser | null =
    options.user === undefined
      ? {
          id: "user-1",
          walletPubkey: Keypair.generate().publicKey.toBase58(),
          encSecretKeyB64: "enc",
          encIvB64: "iv",
          encAuthTagB64: "tag",
        }
      : options.user;
  const users = options.users ?? (user ? [user] : []);

  const calls = {
    send: 0,
    sendParams: [] as GuardedTransactionParams[],
    decrypt: 0,
    fetchMarket: 0,
    balance: 0,
    append: [] as Array<{
      marketPda: string;
      signature: string;
      proofUrl: string;
    }>,
    notify: [] as AutoClaimNotification[],
  };

  const deps: AutoClaimDeps = {
    db: {} as never,
    config: options.live === false ? configNoLive() : configLive(),
    connection: {} as never,
    client: fakeClient(),
    logger: {},
    notify: (notification) => {
      calls.notify.push(notification);
      options.notify?.(notification);
    },
    findMarket: async (request) => {
      if (!market) return null;
      if (request.marketPda && request.marketPda !== market.marketPda) {
        return null;
      }
      if (request.shortCode && request.shortCode !== market.shortCode) {
        return null;
      }
      return market;
    },
    loadUser: async (id) => users.find((candidate) => candidate.id === id) ?? null,
    listClaimableUsers: async () => options.participants ?? [],
    fetchMarketAccount: async () => {
      calls.fetchMarket += 1;
      return { yesMint, noMint } as never;
    },
    getTokenBalance: async () => {
      calls.balance += 1;
      const value = options.balance ?? 5_000_000n;
      if (typeof value === "function") return value();
      return value;
    },
    sendGuarded: async (params) => {
      calls.send += 1;
      calls.sendParams.push(params);
      if (options.sendGuarded) {
        return options.sendGuarded(params);
      }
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
      await options.appendProofUrl?.(params);
    },
  };

  return { deps, calls, market: market as AutoClaimMarket, users };
}

function participant(
  userId: string,
  overrides: Partial<AutoClaimParticipant> = {},
): AutoClaimParticipant {
  return {
    userId,
    platform: "TELEGRAM",
    platformUserId: "700",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Auto-claim happy path: guarded send + proof + DM notify
// ---------------------------------------------------------------------------

describe("phase 9 — autoClaimResolvedMarket", () => {
  test("resolved market ⇒ one claim + proof append + auto-paid DM", async () => {
    const harness = makeHarness({
      participants: [participant("user-1")],
      balance: 5_000_000n,
    });

    const summary = await autoClaimResolvedMarket(harness.deps, {
      marketPda: harness.market.marketPda,
    });

    expect(summary.claimed).toBe(1);
    expect(summary.failed).toBe(0);
    expect(summary.signatures).toEqual([SIG]);
    expect(harness.calls.send).toBe(1);
    expect(harness.calls.append).toHaveLength(1);
    expect(harness.calls.append[0]!.proofUrl).toBe(solscanTxUrl(SIG));
    expect(harness.calls.notify).toHaveLength(1);
    expect(harness.calls.notify[0]!.platform).toBe("TELEGRAM");
    expect(harness.calls.notify[0]!.platformUserId).toBe("700");
    expect(harness.calls.notify[0]!.text).toContain(
      "🏆 Auto-paid $5.00 USDC from WGN-AB12 — already in your wallet",
    );
    expect(harness.calls.notify[0]!.text).toContain(solscanTxUrl(SIG));

    // The guarded send uses the auto velocity pseudo-key and the claim lock key.
    const params = harness.calls.sendParams[0]!;
    expect(params.idempotencyKey).toBe(
      `claim:${harness.market.marketPda}:user-1`,
    );
    expect(params.userId).toBe("auto:user-1");
    expect(params.dryRunOnly).toBe(false);
  });

  test("a non-resolved market claims nothing", async () => {
    const harness = makeHarness({
      market: {
        marketPda: Keypair.generate().publicKey.toBase58(),
        shortCode: "WGN-OPEN",
        status: "LIVE",
        winningSide: null,
      },
      participants: [participant("user-1")],
    });
    const summary = await autoClaimResolvedMarket(harness.deps, {
      marketPda: harness.market.marketPda,
    });
    expect(summary.claimed).toBe(0);
    expect(harness.calls.send).toBe(0);
    expect(harness.calls.append).toHaveLength(0);
  });

  test("per-user failure isolation: user A throws, user B still claims", async () => {
    const users: AutoClaimUser[] = [
      {
        id: "user-a",
        walletPubkey: Keypair.generate().publicKey.toBase58(),
        encSecretKeyB64: "a",
        encIvB64: "a",
        encAuthTagB64: "a",
      },
      {
        id: "user-b",
        walletPubkey: Keypair.generate().publicKey.toBase58(),
        encSecretKeyB64: "b",
        encIvB64: "b",
        encAuthTagB64: "b",
      },
    ];
    let sendCall = 0;
    const harness = makeHarness({
      users,
      participants: [
        participant("user-a", { platformUserId: "111" }),
        participant("user-b", { platformUserId: "222" }),
      ],
      sendGuarded: () => {
        sendCall += 1;
        if (sendCall === 1) throw new Error("rpc boom for A");
        return {
          simulated: false,
          sent: true,
          unitsConsumed: null,
          serializedBytes: 0,
          signature: SIG,
          blockhash: "bh",
          lastValidBlockHeight: 1,
        };
      },
    });

    const summary = await autoClaimResolvedMarket(harness.deps, {
      marketPda: harness.market.marketPda,
    });

    expect(summary.failed).toBe(1);
    expect(summary.claimed).toBe(1);
    expect(harness.calls.send).toBe(2);
    // B's claim still produced the auto DM.
    expect(harness.calls.notify).toHaveLength(1);
    expect(harness.calls.notify[0]!.platformUserId).toBe("222");
  });
});

// ---------------------------------------------------------------------------
// Coalescing / idempotency / retry
// ---------------------------------------------------------------------------

describe("phase 9 — claim coalescing and idempotency", () => {
  test("simultaneous auto + manual ⇒ exactly ONE sendGuardedTransaction", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sendCalls = 0;
    const harness = makeHarness({
      sendGuarded: async () => {
        sendCalls += 1;
        await gate;
        return {
          simulated: false,
          sent: true,
          unitsConsumed: null,
          serializedBytes: 0,
          signature: SIG,
          blockhash: "bh",
          lastValidBlockHeight: 1,
        };
      },
    });

    const request = {
      userId: "user-1",
      marketPda: harness.market.marketPda,
    };
    const auto = claimUserMarketWinnings(harness.deps, {
      ...request,
      source: "auto",
    });
    const manual = claimUserMarketWinnings(harness.deps, {
      ...request,
      source: "manual",
    });

    // Let both settle onto the in-flight promise, then release the send.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(inFlightClaimCount()).toBe(1);
    expect(sendCalls).toBe(1);

    release();
    const [autoResult, manualResult] = await Promise.all([auto, manual]);

    expect(sendCalls).toBe(1);
    expect(autoResult.status).toBe("CLAIMED");
    expect(manualResult.status).toBe("CLAIMED");
    expect(autoResult.status === "CLAIMED" && autoResult.signature).toBe(SIG);
    expect(inFlightClaimCount()).toBe(0);
    // Only the winner of the race decrypts.
    expect(harness.calls.decrypt).toBe(1);
  });

  test("0 winning balance / closed ATA ⇒ NOTHING_TO_CLAIM (zero tx/decrypt)", async () => {
    const harness = makeHarness({ balance: 0n });
    const result = await claimUserMarketWinnings(harness.deps, {
      userId: "user-1",
      marketPda: harness.market.marketPda,
      source: "manual",
    });
    expect(result.status).toBe("NOTHING_TO_CLAIM");
    expect(harness.calls.send).toBe(0);
    expect(harness.calls.decrypt).toBe(0);
    expect(harness.calls.balance).toBe(1);
  });

  test("balance read throwing (missing ATA) ⇒ NOTHING_TO_CLAIM (zero tx/decrypt)", async () => {
    const harness = makeHarness({
      balance: () => {
        throw new Error("could not find account");
      },
    });
    const result = await claimUserMarketWinnings(harness.deps, {
      userId: "user-1",
      marketPda: harness.market.marketPda,
      source: "manual",
    });
    expect(result.status).toBe("NOTHING_TO_CLAIM");
    expect(harness.calls.send).toBe(0);
    expect(harness.calls.decrypt).toBe(0);
  });

  test("manual retry after an auto failure succeeds", async () => {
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
        };
      },
    });

    const first = await claimUserMarketWinnings(harness.deps, {
      userId: "user-1",
      marketPda: harness.market.marketPda,
      source: "auto",
    });
    expect(first.status).toBe("RPC_ERROR");
    expect(inFlightClaimCount()).toBe(0);

    const second = await claimUserMarketWinnings(harness.deps, {
      userId: "user-1",
      marketPda: harness.market.marketPda,
      source: "manual",
    });
    expect(second.status).toBe("CLAIMED");
    expect(harness.calls.send).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Live-trading guard
// ---------------------------------------------------------------------------

describe("phase 9 — LIVE_TRADING_ENABLED guard", () => {
  test("live trading off ⇒ LIVE_TRADING_DISABLED with zero tx/decrypt/read", async () => {
    const harness = makeHarness({ live: false });
    const result = await claimUserMarketWinnings(harness.deps, {
      userId: "user-1",
      marketPda: harness.market.marketPda,
      source: "manual",
    });
    expect(result.status).toBe("LIVE_TRADING_DISABLED");
    expect(harness.calls.send).toBe(0);
    expect(harness.calls.decrypt).toBe(0);
    expect(harness.calls.fetchMarket).toBe(0);
    expect(harness.calls.balance).toBe(0);
  });

  test("a simulated guarded send never becomes a claim", async () => {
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
    const result = await claimUserMarketWinnings(harness.deps, {
      userId: "user-1",
      marketPda: harness.market.marketPda,
      source: "manual",
    });
    expect(result.status).toBe("LIVE_TRADING_DISABLED");
    expect(harness.calls.append).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Proof format / idempotency / multiple entries
// ---------------------------------------------------------------------------

describe("phase 9 — resolution proof append", () => {
  test("pure helper: format, idempotency detection, multiple entries", () => {
    const p1 = solscanTxUrl("SIG1");
    const p2 = solscanTxUrl("SIG2");

    expect(appendClaimProofText(null, p1)).toBe(p1);
    expect(appendClaimProofText("", p1)).toBe(p1);
    expect(appendClaimProofText("https://base", p1)).toBe(
      `https://base | claim: ${p1}`,
    );

    const two = appendClaimProofText(
      appendClaimProofText("https://base", p1),
      p2,
    );
    expect(two).toBe(`https://base | claim: ${p1} | claim: ${p2}`);
    expect((two.match(/ \| claim: /g) ?? []).length).toBe(2);

    expect(hasClaimSignature(two, "SIG1")).toBe(true);
    expect(hasClaimSignature(two, "SIG2")).toBe(true);
    expect(hasClaimSignature(two, "SIG3")).toBe(false);
  });

  test("duplicate signature is never appended twice; distinct signatures compound", () => {
    let store: string | null = null;
    const guardAppend = (signature: string, proofUrl: string) => {
      if (hasClaimSignature(store, signature)) return;
      store = appendClaimProofText(store, proofUrl);
    };
    guardAppend("SIG1", solscanTxUrl("SIG1"));
    guardAppend("SIG1", solscanTxUrl("SIG1"));
    guardAppend("SIG2", solscanTxUrl("SIG2"));

    expect(store).not.toBeNull();
    // First proof is the base; the second distinct signature adds one segment.
    expect((String(store).match(/ \| claim: /g) ?? []).length).toBe(1);
    expect(hasClaimSignature(store, "SIG1")).toBe(true);
    expect(hasClaimSignature(store, "SIG2")).toBe(true);
  });

  test("two auto-claimed users append two distinct claim entries", async () => {
    const users: AutoClaimUser[] = ["user-a", "user-b"].map((id) => ({
      id,
      walletPubkey: Keypair.generate().publicKey.toBase58(),
      encSecretKeyB64: "x",
      encIvB64: "y",
      encAuthTagB64: "z",
    }));
    let sendCall = 0;
    let store: string | null = "https://proof-base";
    const harness = makeHarness({
      users,
      participants: [participant("user-a"), participant("user-b")],
      sendGuarded: () => {
        sendCall += 1;
        return {
          simulated: false,
          sent: true,
          unitsConsumed: null,
          serializedBytes: 0,
          signature: `Sig${sendCall}AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`,
          blockhash: "bh",
          lastValidBlockHeight: 1,
        };
      },
      appendProofUrl: ({ signature, proofUrl }) => {
        if (hasClaimSignature(store, signature)) return;
        store = appendClaimProofText(store, proofUrl);
      },
    });

    const summary = await autoClaimResolvedMarket(harness.deps, {
      marketPda: harness.market.marketPda,
    });
    expect(summary.claimed).toBe(2);
    expect((String(store).match(/ \| claim: /g) ?? []).length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Message + amount helpers
// ---------------------------------------------------------------------------

describe("phase 9 — claim messaging helpers", () => {
  test("formatClaimUsdc keeps two decimals", () => {
    expect(formatClaimUsdc(5_000_000n)).toBe("$5.00");
    expect(formatClaimUsdc(5_500_000n)).toBe("$5.50");
    expect(formatClaimUsdc(1_234_567n)).toBe("$1.23");
    expect(formatClaimUsdc(0n)).toBe("$0.00");
  });

  test("claimResultMessage maps every result to the approved copy", () => {
    expect(
      claimResultMessage("WGN-AB12", {
        status: "CLAIMED",
        amountUsdcE6: 5_000_000n,
        signature: SIG,
        solscanUrl: solscanTxUrl(SIG),
      }),
    ).toContain("🏆 Claimed $5.00 USDC from WGN-AB12");
    expect(
      claimResultMessage("WGN-AB12", {
        status: "NOTHING_TO_CLAIM",
        reason: "NO_WINNING_BALANCE",
      }),
    ).toBe(
      "No winnings to claim for WGN-AB12 — either your payout was already auto-credited to your wallet or you hold no winning shares.",
    );
    expect(claimResultMessage("WGN-AB12", { status: "NOT_RESOLVED" })).toContain(
      "not resolved yet",
    );
    expect(
      claimResultMessage("WGN-AB12", { status: "LIVE_TRADING_DISABLED" }),
    ).toBe("Claims are disabled while live trading is off.");
    expect(
      claimResultMessage("WGN-AB12", { status: "USER_NOT_FOUND" }),
    ).toContain("/wallet");
    expect(claimResultMessage("WGN-AB12", { status: "RPC_ERROR" })).toContain(
      "Please try again",
    );
  });
});
