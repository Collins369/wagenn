/**
 * Phase 14 — Discord ephemeral Co-Host panel, presets, native custom-amount
 * modal, Dismiss, pre-flight, and receipt.
 *
 * Strictly offline: fake discord.js interaction surface + a table-aware fake
 * Drizzle client. Proves:
 *   - `c:<CODE>` defers ephemeral and renders the private panel;
 *   - preset custom ids deposit and receipt;
 *   - the custom-amount button shows a native modal (`d:modal:cohost:<CODE>`)
 *     and its submit defers ephemerally, then deposits;
 *   - Dismiss collapses the ephemeral;
 *   - pre-flight rejections (range/cap/balance/terminal) spend nothing;
 *   - every custom id is <= 100 chars.
 */
import { describe, expect, test } from "bun:test";

import { loadConfig } from "../src/config";
import {
  createDiscordBot,
  type DiscordBotDeps,
} from "../src/bots/discord";
import { encodeCallbackData } from "../src/bots/cardRenderer";
import {
  groupSyndications,
  lpPositions,
  users,
} from "../src/db/schema";

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
} as const;

const WALLET = "WalletPubkey11111111111111111111111111111111";
const MARKET_PDA = "MarketPda1111111111111111111111111111111111";
const SHORT_CODE = "WGN-TEST";
const DEPOSIT_SIG = "DepSig1111111111111111111111111111111111111111";

function userRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "user-1",
    tgId: null,
    discordId: 111n,
    walletPubkey: WALLET,
    encSecretKeyB64: "ENC",
    encIvB64: "IV",
    encAuthTagB64: "TAG",
    username: "alice",
    maxTxUsdcE6: 25_000_000n,
    defaultAsset: "USDC",
    ...overrides,
  };
}

function marketLookup(status = "LIVE") {
  return {
    marketPda: MARKET_PDA,
    shortCode: SHORT_CODE,
    question: "Will SOL close above $200?",
    poolUsdcE6: 6_000_000n,
    status,
    volumeUsdcE6: 0n,
    uniqueTraders: 2,
    expiryTs: 2_000_000_000n,
    winningSide: null,
    chatCount: 1,
    creatorName: null,
    cohostName: null,
    isCohosted: false,
    resolutionProofUrl: null,
  };
}

interface State {
  user: Record<string, unknown> | null;
  balanceE6: bigint;
  lpCount: number;
  marketStatus: string;
}

function makeDb(state: State) {
  const updates: Array<Record<string, unknown>> = [];
  const db = {
    select(projection?: unknown) {
      const keys =
        projection && typeof projection === "object"
          ? Object.keys(projection as Record<string, unknown>)
          : [];
      const builder: Record<string, unknown> = {};
      let table: unknown = null;
      builder.from = (t: unknown) => {
        table = t;
        return builder;
      };
      builder.where = () => builder;
      builder.limit = () => builder;
      builder.orderBy = () => builder;
      builder.innerJoin = () => builder;
      builder.leftJoin = () => builder;
      builder.then = (
        resolve?: (value: unknown) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => {
        let rows: unknown[] = [];
        if (table === users) rows = state.user ? [state.user] : [];
        else if (table === lpPositions)
          rows = keys.includes("count") ? [{ count: state.lpCount }] : [];
        else if (table === groupSyndications)
          rows = keys.includes("count") ? [{ count: 0 }] : [];
        return Promise.resolve(rows).then(resolve, reject);
      };
      return builder;
    },
    update() {
      const builder: Record<string, unknown> = {};
      builder.set = (values: Record<string, unknown>) => {
        updates.push(values);
        return builder;
      };
      builder.where = () => builder;
      builder.then = (
        resolve?: (value: unknown) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => Promise.resolve([]).then(resolve, reject);
      return builder;
    },
  };
  return { db: db as never, updates };
}

interface FakeInteraction {
  user: { id: string; username?: string };
  channelId?: string;
  channel?: { id: string; type?: number };
  customId?: string;
  fields?: { getTextInputValue: (id: string) => string };
  deferred?: boolean;
  replied?: boolean;
  deferCalls: Array<Record<string, unknown> | undefined>;
  replyCalls: Array<Record<string, unknown> | undefined>;
  editReplyCalls: Array<Record<string, unknown> | undefined>;
  showModalCalls: unknown[];
  deferReply(opts?: Record<string, unknown>): Promise<unknown>;
  editReply(opts?: Record<string, unknown>): Promise<unknown>;
  reply(opts?: Record<string, unknown>): Promise<unknown>;
  showModal(modal: unknown): Promise<unknown>;
  deleteReply(): Promise<unknown>;
}

function makeInteraction(
  overrides: Record<string, unknown> = {},
): FakeInteraction {
  const deferCalls: Array<Record<string, unknown> | undefined> = [];
  const replyCalls: Array<Record<string, unknown> | undefined> = [];
  const editReplyCalls: Array<Record<string, unknown> | undefined> = [];
  const showModalCalls: unknown[] = [];
  const interaction: FakeInteraction = {
    user: { id: "111", username: "alice" },
    channelId: "chan-1",
    channel: { id: "chan-1", type: 0 },
    deferCalls,
    replyCalls,
    editReplyCalls,
    showModalCalls,
    async deferReply(opts) {
      deferCalls.push(opts);
      this.deferred = true;
      return {};
    },
    async editReply(opts) {
      editReplyCalls.push(opts);
      this.deferred = true;
      this.replied = true;
      return {};
    },
    async reply(opts) {
      replyCalls.push(opts);
      this.replied = true;
      return {};
    },
    async showModal(modal) {
      showModalCalls.push(modal);
      return {};
    },
    async deleteReply() {
      return {};
    },
    ...overrides,
  };
  return interaction;
}

interface Harness {
  handlers: ReturnType<typeof createDiscordBot>["handlers"];
  depositCalls: Array<Record<string, unknown>>;
  hydrateCalls: string[];
  refreshCalls: string[];
  updates: Array<Record<string, unknown>>;
  state: State;
}

function makeHarness(options: Partial<State> = {}): Harness {
  const depositCalls: Array<Record<string, unknown>> = [];
  const hydrateCalls: string[] = [];
  const refreshCalls: string[] = [];
  const state: State = {
    user: userRow(),
    balanceE6: 20_000_000n,
    lpCount: 2,
    marketStatus: "LIVE",
    ...options,
  };
  const { db, updates } = makeDb(state);
  const deps: DiscordBotDeps = {
    config: loadConfig({ ...MINIMAL_ENV }),
    db,
    client: {
      on: () => {},
      login: async () => undefined,
      destroy: async () => undefined,
      channels: { cache: new Map() },
    } as never,
    logger: {},
    now: () => 1_000,
    liveTradingEnabled: true,
    loadMarketByCode: async () => marketLookup(state.marketStatus),
    depositLiquidity: async (req) => {
      depositCalls.push(req as unknown as Record<string, unknown>);
      return { executed: true, signature: DEPOSIT_SIG, ledgerPersisted: true };
    },
    loadWalletBalances: async () => ({ usdcE6: state.balanceE6, lamports: 0n }),
    hydrateMarket: async (pda) => {
      hydrateCalls.push(pda);
      return null;
    },
    refreshMarketState: async (pda) => {
      refreshCalls.push(pda);
      return null;
    },
  };
  const handle = createDiscordBot(deps);
  return {
    handlers: handle.handlers,
    depositCalls,
    hydrateCalls,
    refreshCalls,
    updates,
    state,
  };
}

const preset5 = (5_000_000n).toString(36);

function labelsOf(
  components: unknown,
): string[] {
  const rows = (components as Array<{ toJSON: () => unknown }> | undefined) ?? [];
  return rows.flatMap((row) => {
    const json = row.toJSON() as { components?: Array<{ label?: string }> };
    return (json.components ?? []).map((c) => c.label ?? "");
  });
}

describe("discord Co-Host panel", () => {
  test("public c:<CODE> defers ephemeral and renders presets/custom/dismiss", async () => {
    const h = makeHarness();
    const i = makeInteraction({
      customId: encodeCallbackData({ type: "cohost", shortCode: SHORT_CODE }),
    });
    await h.handlers.handleButton(i as never);

    expect(i.deferCalls[0]?.flags).toBe(64);
    const payload = i.editReplyCalls.at(-1)!;
    const content = String(payload.content ?? "");
    expect(content).toContain(`Co-Host ${SHORT_CODE}`);
    expect(content).toContain("Co-hosts: 2");
    const labels = labelsOf(payload.components);
    expect(labels).toContain("$2");
    expect(labels).toContain("$5");
    expect(labels).toContain("$10");
    expect(labels).toContain("✏️ Custom Amount");
    expect(labels).toContain("✕ Dismiss");
    expect(h.depositCalls).toHaveLength(0);
  });

  test("preset deposit → deposit, hydrate, refresh, receipt", async () => {
    const h = makeHarness();
    const i = makeInteraction({
      customId: `d:cohost:p:${SHORT_CODE}:${preset5}`,
    });
    await h.handlers.handleButton(i as never);

    expect(h.depositCalls).toHaveLength(1);
    expect(h.depositCalls[0]!.amountUsdcE6).toBe(5_000_000n);
    expect(h.hydrateCalls).toEqual([MARKET_PDA]);
    expect(h.refreshCalls).toEqual([MARKET_PDA]);
    const content = String(i.editReplyCalls.at(-1)!.content ?? "");
    expect(content).toContain("Co-Hosted $5");
    expect(content).toContain("solscan.io/tx/DepSig");
  });
});

describe("discord custom-amount modal", () => {
  test("custom button shows the native modal before any defer", async () => {
    const h = makeHarness();
    const i = makeInteraction({ customId: `d:cohost:c:${SHORT_CODE}` });
    await h.handlers.handleButton(i as never);

    expect(i.showModalCalls).toHaveLength(1);
    expect(i.deferCalls).toHaveLength(0);
    const modal = (
      i.showModalCalls[0] as { toJSON: () => { custom_id: string } }
    ).toJSON();
    expect(modal.custom_id).toBe(`d:modal:cohost:${SHORT_CODE}`);
  });

  test("modal submit defers ephemerally then deposits", async () => {
    const h = makeHarness();
    const i = makeInteraction({
      customId: `d:modal:cohost:${SHORT_CODE}`,
      fields: { getTextInputValue: () => "5" },
    });
    await h.handlers.handleModal(i as never);

    expect(i.deferCalls[0]?.flags).toBe(64);
    expect(h.depositCalls).toHaveLength(1);
    expect(h.depositCalls[0]!.amountUsdcE6).toBe(5_000_000n);
    expect(String(i.editReplyCalls.at(-1)!.content ?? "")).toContain(
      "Co-Hosted $5",
    );
  });

  test("modal submit rejects non-numeric without depositing", async () => {
    const h = makeHarness();
    const i = makeInteraction({
      customId: `d:modal:cohost:${SHORT_CODE}`,
      fields: { getTextInputValue: () => "abc" },
    });
    await h.handlers.handleModal(i as never);
    expect(h.depositCalls).toHaveLength(0);
    expect(String(i.editReplyCalls.at(-1)!.content ?? "")).toContain(
      "Enter a USDC amount between",
    );
  });
});

describe("discord Dismiss", () => {
  test("d:cohost:d collapses the ephemeral", async () => {
    const h = makeHarness();
    const i = makeInteraction({ customId: "d:cohost:d" });
    await h.handlers.handleButton(i as never);
    const payload = i.replyCalls.at(-1)!;
    expect(String(payload.content ?? "")).toContain("Dismissed");
    expect(payload.components).toEqual([]);
  });
});

describe("discord Co-Host pre-flight rejections spend nothing", () => {
  async function expectRejected(
    h: Harness,
    customId: string,
    match: RegExp,
  ) {
    const i = makeInteraction({ customId });
    await h.handlers.handleButton(i as never);
    const content = String(i.editReplyCalls.at(-1)?.content ?? "");
    expect(content).toMatch(match);
    expect(h.depositCalls).toHaveLength(0);
    expect(h.updates).toHaveLength(0);
  }

  test("below $2", async () => {
    await expectRejected(
      makeHarness(),
      `d:cohost:p:${SHORT_CODE}:${(1n).toString(36)}`,
      /at least \$2/,
    );
  });

  test("above $10", async () => {
    await expectRejected(
      makeHarness(),
      `d:cohost:p:${SHORT_CODE}:${(11_000_000n).toString(36)}`,
      /at most \$10/,
    );
  });

  test("above user cap", async () => {
    await expectRejected(
      makeHarness({ user: userRow({ maxTxUsdcE6: 2_000_000n }) }),
      `d:cohost:p:${SHORT_CODE}:${preset5}`,
      /per-transaction cap/,
    );
  });

  test("insufficient USDC", async () => {
    await expectRejected(
      makeHarness({ balanceE6: 1_000_000n }),
      `d:cohost:p:${SHORT_CODE}:${preset5}`,
      /Insufficient USDC/,
    );
  });

  test("terminal market fails closed", async () => {
    await expectRejected(
      makeHarness({ marketStatus: "RESOLVED" }),
      `d:cohost:p:${SHORT_CODE}:${preset5}`,
      /closed; Co-Host is unavailable/,
    );
  });
});

describe("discord custom-id lengths", () => {
  test("all Co-Host custom ids are <= 100 chars", () => {
    const ids = [
      `d:cohost:p:${SHORT_CODE}:${preset5}`,
      `d:cohost:c:${SHORT_CODE}`,
      "d:cohost:d",
      `d:modal:cohost:${SHORT_CODE}`,
    ];
    for (const id of ids) expect(id.length).toBeLessThanOrEqual(100);
  });
});
