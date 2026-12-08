/**
 * Phase 3 — Discord bot (`src/bots/discord.ts`).
 *
 * Independently re-asserts:
 *   - Slash command definitions + minimal `GatewayIntentBits.Guilds` only.
 *   - Equal Generate New + ModalBuilder-only `MessageFlags.Ephemeral` key import
 *     (never DM chat collection), zero-leak logger spy on all paths.
 *   - `showModal()` timing: called IMMEDIATELY on Import Key click, BEFORE any
 *     DB/RPC and NEVER after `deferReply()`.
 *   - Ephemeral live-quote confirmation via `ConfirmNonceStore` + `deleteReply()`
 *     on confirm AND cancel + anti-replay / anti-hijack.
 *   - `||KEY||` ephemeral export with 30s `deleteReply()`.
 *   - `renderDiscordMarketCard` Phase 2.5 parity (Creator "Wagenn", Co-host
 *     "unclaimed", Co-Host hidden when `isCohosted`, no Beta, no Asset button).
 *   - Discord `/portfolio` reuses `formatPortfolioText(..., { markup: "markdown" })`
 *     with zero `<b>` HTML and zero `"Relayer balance..."` telemetry.
 *   - Co-Host vs Mirror `/join`; zero direct card edits in trade handlers.
 *
 * Strictly `$0` / offline: fake interactions + fake DB. No gateway, no `.env`.
 */
import { describe, expect, test } from "bun:test";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";

import { loadConfig } from "../src/config";
import {
  IMPORT_KEY_INPUT_ID,
  IMPORT_KEY_MODAL_ID,
  buildDiscordSlashCommands,
  buildImportKeyModal,
  buildNoWalletButtons,
  createDiscordBot,
  type DiscordBotDeps,
} from "../src/bots/discord";
import {
  buildCardButtons,
  encodeCallbackData,
  formatPortfolioText,
  renderDiscordMarketCard,
  type MarketCardModel,
} from "../src/bots/cardRenderer";
import { ConfirmNonceStore } from "../src/bots/confirmNonce";
import {
  parseImportedSecretKey,
  provisionWallet,
  type DeleteOrUnbindWalletResult,
} from "../src/wallet/manager";

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const SENTINEL_KEY = "SENTINEL_DISCORD_SECRET_KEY_4b1c8e2f9a";
const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
} as const;
const WALLET_PUBKEY = "WalletPubkey11111111111111111111111111111111";

function config() {
  return loadConfig({ ...MINIMAL_ENV });
}

function userRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "user-1",
    tgId: null,
    discordId: 111n,
    walletPubkey: WALLET_PUBKEY,
    encSecretKeyB64: "ENC",
    encIvB64: "IV",
    encAuthTagB64: "TAG",
    username: "alice",
    maxTxUsdcE6: 25_000_000n,
    defaultAsset: "USDC",
    ...overrides,
  };
}

function marketLookup() {
  return {
    marketPda: "MarketPda1111111111111111111111111111111111",
    shortCode: "WGN-TEST",
    question: "Will SOL close above $190?",
    poolUsdcE6: 6_000_000n,
    status: "LIVE",
    volumeUsdcE6: 1_000_000n,
    uniqueTraders: 2,
    expiryTs: 2_000_000_000n,
    winningSide: null,
    chatCount: 1,
    creatorName: null,
    cohostName: null,
    isCohosted: false,
  };
}

interface FakeDbState {
  selects: unknown[][];
  inserts: Record<string, unknown>[];
  conflicts: Array<Record<string, unknown>>;
  updates: Record<string, unknown>[];
  selectEvents: string[];
}

function makeDb(
  selectSequence: unknown[][] = [],
  options: { recordSelect?: string[] } = {},
) {
  const state: FakeDbState = {
    selects: [...selectSequence],
    inserts: [],
    conflicts: [],
    updates: [],
    selectEvents: options.recordSelect ?? [],
  };
  const db: Record<string, unknown> = {
    select: () => {
      if (options.recordSelect) options.recordSelect.push("db.select");
      const rows = state.selects.length > 0 ? state.selects.shift()! : [];
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      builder.from = chain;
      builder.where = chain;
      builder.limit = chain;
      builder.orderBy = chain;
      builder.innerJoin = chain;
      builder.then = (
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => Promise.resolve(rows).then(onFulfilled, onRejected);
      return builder;
    },
    insert: () => {
      const builder: Record<string, unknown> = {};
      builder.values = (values: Record<string, unknown>) => {
        state.inserts.push(values);
        return builder;
      };
      builder.onConflictDoUpdate = (cfg: Record<string, unknown>) => {
        state.conflicts.push(cfg);
        return builder;
      };
      builder.onConflictDoNothing = () => builder;
      builder.returning = () => Promise.resolve([{ id: "user-1" }]);
      builder.then = (
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => Promise.resolve([{ id: "user-1" }]).then(onFulfilled, onRejected);
      return builder;
    },
    update: () => {
      const builder: Record<string, unknown> = {};
      builder.set = (values: Record<string, unknown>) => {
        state.updates.push(values);
        return builder;
      };
      builder.where = () => builder;
      builder.returning = () => Promise.resolve([]);
      builder.then = (
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => Promise.resolve([]).then(onFulfilled, onRejected);
      return builder;
    },
    transaction: async (fn: (tx: unknown) => unknown) => fn(db),
    execute: async () => [],
  };
  return { db: db as never, state };
}

function makeLogger() {
  const logs: string[] = [];
  const push = (...args: unknown[]) =>
    logs.push(
      args
        .map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg) ?? String(arg)))
        .join(" "),
    );
  return {
    logger: { debug: push, info: push, warn: push, error: push },
    logs,
  };
}

// ---------------------------------------------------------------------------
// Fake interactions
// ---------------------------------------------------------------------------

interface FakeInteraction {
  user: { id: string; username?: string };
  channelId?: string;
  channel?: { id: string; type?: number };
  deferred?: boolean;
  replied?: boolean;
  events: string[];
  deferCalls: Array<Record<string, unknown> | undefined>;
  replyCalls: Array<Record<string, unknown> | undefined>;
  editReplyCalls: Array<Record<string, unknown> | undefined>;
  showModalCalls: unknown[];
  deleteReplyCount: number;
  deferReply(opts?: Record<string, unknown>): Promise<unknown>;
  editReply(opts?: Record<string, unknown>): Promise<unknown>;
  reply(opts?: Record<string, unknown>): Promise<unknown>;
  deleteReply(): Promise<unknown>;
  showModal(modal: unknown): Promise<unknown>;
  followUpCalls: Array<Record<string, unknown> | undefined>;
  followUp(opts?: Record<string, unknown>): Promise<unknown>;
  updateCalls: Array<Record<string, unknown> | undefined>;
  update(opts?: Record<string, unknown>): Promise<unknown>;
  [key: string]: unknown;
}

function makeInteraction(
  overrides: Record<string, unknown> = {},
): FakeInteraction {
  const events: string[] = [];
  const deferCalls: Array<Record<string, unknown> | undefined> = [];
  const replyCalls: Array<Record<string, unknown> | undefined> = [];
  const editReplyCalls: Array<Record<string, unknown> | undefined> = [];
  const showModalCalls: unknown[] = [];
  const followUpCalls: Array<Record<string, unknown> | undefined> = [];
  const updateCalls: Array<Record<string, unknown> | undefined> = [];
  let deleteReplyCount = 0;

  const interaction: FakeInteraction = {
    user: { id: "111", username: "alice" },
    channelId: "chan-1",
    channel: { id: "chan-1", type: 0 },
    events,
    deferCalls,
    replyCalls,
    editReplyCalls,
    showModalCalls,
    followUpCalls,
    updateCalls,
    get deleteReplyCount() {
      return deleteReplyCount;
    },
    async deferReply(opts?: Record<string, unknown>) {
      events.push("deferReply");
      deferCalls.push(opts);
      this.deferred = true;
      return {};
    },
    async editReply(opts?: Record<string, unknown>) {
      events.push("editReply");
      editReplyCalls.push(opts);
      this.deferred = true;
      this.replied = true;
      return { id: "sent-1" };
    },
    async reply(opts?: Record<string, unknown>) {
      events.push("reply");
      replyCalls.push(opts);
      this.replied = true;
      return {};
    },
    async deleteReply() {
      events.push("deleteReply");
      deleteReplyCount += 1;
      return {};
    },
    async showModal(modal: unknown) {
      events.push("showModal");
      showModalCalls.push(modal);
      return {};
    },
    async followUp(opts?: Record<string, unknown>) {
      events.push("followUp");
      followUpCalls.push(opts);
      this.replied = true;
      return {};
    },
    async update(opts?: Record<string, unknown>) {
      events.push("update");
      updateCalls.push(opts);
      this.deferred = true;
      return {};
    },
  };
  return Object.assign(interaction, overrides);
}

function makeOptions(values: {
  strings?: Record<string, string | null>;
  booleans?: Record<string, boolean | null>;
  integers?: Record<string, number | null>;
}) {
  return {
    getString: (name: string) => values.strings?.[name] ?? null,
    getBoolean: (name: string) => values.booleans?.[name] ?? null,
    getInteger: (name: string) => values.integers?.[name] ?? null,
  };
}

// A fake Discord client so `createDiscordBot` never opens a gateway connection.
function fakeClient() {
  return {
    on: () => {},
    login: async () => undefined,
    destroy: async () => undefined,
    channels: { cache: new Map() },
  };
}

interface BotDeps {
  deps: DiscordBotDeps;
  logger: ReturnType<typeof makeLogger>;
  provisionCalls: unknown[];
  executeWagerCalls: unknown[];
  depositCalls: unknown[];
  scheduleDeletes: Array<{ delayMs: number; fn: () => void }>;
  nonceStore: ConfirmNonceStore;
}

function makeBot(
  options: {
    db?: unknown;
    provision?: (params: unknown) => Promise<unknown>;
    loadKeyExport?: (userId: string) => Promise<{ text: string }>;
    loadMarketByCode?: (
      shortCode: string,
    ) => Promise<ReturnType<typeof marketLookup> | null>;
    executeWager?: (req: unknown) => Promise<{ ok: boolean; message?: string }>;
    depositLiquidity?: (req: unknown) => Promise<{
      executed: boolean;
      signature?: string | null;
      reason?: string;
    }>;
    configOverrides?: Record<string, string | undefined>;
    operatorUserIds?: string[];
    createMarket?: DiscordBotDeps["createMarket"];
  } = {},
): BotDeps {
  const { logger, logs } = makeLogger();
  const provisionCalls: unknown[] = [];
  const executeWagerCalls: unknown[] = [];
  const depositCalls: unknown[] = [];
  const scheduleDeletes: Array<{ delayMs: number; fn: () => void }> = [];
  const nonceStore = new ConfirmNonceStore({ now: () => 1_000 });

  const deps: DiscordBotDeps = {
    config: loadConfig({ ...MINIMAL_ENV, ...(options.configOverrides ?? {}) }),
    db: (options.db ?? makeDb().db) as never,
    client: fakeClient() as never,
    logger,
    now: () => 1_000,
    nonceStore,
    operatorUserIds: options.operatorUserIds ?? [],
    createMarket: options.createMarket,
    scheduleDelete: (fn, delayMs) => {
      scheduleDeletes.push({ fn, delayMs });
    },
    provisionWallet: async (params) => {
      provisionCalls.push(params);
      return options.provision
        ? options.provision(params)
        : { publicKey: WALLET_PUBKEY };
    },
    loadKeyExport:
      options.loadKeyExport ?? (async () => ({ text: "EXPORTED_SECRET_KEY" })),
    loadMarketByCode: options.loadMarketByCode ?? (async () => marketLookup()),
    executeWager: async (req: unknown) => {
      executeWagerCalls.push(req);
      return options.executeWager
        ? options.executeWager(req)
        : { ok: true };
    },
    depositLiquidity: async (req: unknown) => {
      depositCalls.push(req);
      return options.depositLiquidity
        ? options.depositLiquidity(req)
        : { executed: true, signature: "DepositSig" };
    },
    getSolUsdE6: () => 200_000_000n,
    loadWalletBalances: async () => ({ usdcE6: 12_340_000n, lamports: 400_000_000n }),
    deleteWallet: async () =>
      ({ deleted: true } as unknown as DeleteOrUnbindWalletResult),
  };

  return {
    deps,
    logger: { logger, logs },
    provisionCalls,
    executeWagerCalls,
    depositCalls,
    scheduleDeletes,
    nonceStore,
  };
}

// Wire the recording + callbacks into deps after construction.
function withRecording(bot: BotDeps): DiscordBotDeps {
  return bot.deps;
}

// ---------------------------------------------------------------------------
// Slash commands + intents
// ---------------------------------------------------------------------------

describe("Discord slash commands", () => {
  test("defines exactly the nine Phase 3.5 commands", () => {
    const commands = buildDiscordSlashCommands();
    const names = commands.map((c) => c.name).sort();
    expect(names).toEqual([
      "cap",
      "create",
      "help",
      "join",
      "link",
      "portfolio",
      "resolve",
      "wager",
      "wallet",
    ]);
    for (const command of commands) {
      expect(typeof command.description).toBe("string");
      expect(command.description.length).toBeGreaterThan(0);
    }
    // Phase 12: the wager slash command advertises the $10 production minimum.
    expect(commands.find((c) => c.name === "wager")!.description).toBe(
      "Place a wager (min $10)",
    );
  });

  test("/join requires a code and supports cohost/amount", () => {
    const join = buildDiscordSlashCommands().find((c) => c.name === "join")!;
    const options = (join.options ?? []) as Array<Record<string, unknown>>;
    const code = options.find((o) => o.name === "code");
    expect(code?.required).toBe(true);
    expect(options.some((o) => o.name === "cohost")).toBe(true);
    expect(options.some((o) => o.name === "amount")).toBe(true);
  });

  test("/resolve requires code + side YES|NO choices", () => {
    const resolve = buildDiscordSlashCommands().find((c) => c.name === "resolve")!;
    const options = (resolve.options ?? []) as Array<Record<string, unknown>>;
    expect(options.find((o) => o.name === "code")?.required).toBe(true);
    const side = options.find((o) => o.name === "side") as
      | { required?: boolean; choices?: Array<{ value: string }> }
      | undefined;
    expect(side?.required).toBe(true);
    expect(side?.choices?.map((c) => c.value).sort()).toEqual(["NO", "YES"]);
  });

  test("/help advertises the $10 production minimum", async () => {
    const bot = makeBot();
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      commandName: "help",
      options: makeOptions({}),
    });

    await handle.handlers.handleCommand(interaction as never);

    const content = String(interaction.replyCalls.at(-1)?.content ?? "");
    expect(content).toContain("place a wager (min $10)");
  });
});

describe("Discord intents — minimal, non-privileged", () => {
  test("source uses GatewayIntentBits.Guilds and NOT MessageContent", async () => {
    const source = await Bun.file(`${import.meta.dir}/../src/bots/discord.ts`).text();
    expect(/GatewayIntentBits\.Guilds/.test(source)).toBe(true);
    expect(/GatewayIntentBits\.MessageContent/.test(source)).toBe(false);
    expect(/Events\.MessageCreate/.test(source)).toBe(false);
    expect(/GatewayIntentBits\.DirectMessages/.test(source)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Wallet onboarding + modal
// ---------------------------------------------------------------------------

describe("Discord wallet onboarding — equal, ModalBuilder-only", () => {
  test("no-wallet tray offers Generate New AND Import Existing (equal)", () => {
    const rows = buildNoWalletButtons();
    const labels = rows.flatMap((row) =>
      row.toJSON().components.map((c) => ("label" in c ? c.label : "")),
    );
    expect(labels).toContain("Generate New Wallet");
    expect(labels).toContain("Import Existing Wallet");
  });

  test("import modal is a ModalBuilder with one key text input (never chat)", () => {
    const modal = buildImportKeyModal();
    const json = modal.toJSON();
    expect(json.custom_id).toBe(IMPORT_KEY_MODAL_ID);
    const inputs = (
      json.components as unknown as Array<Record<string, unknown>>
    ).flatMap(
      (row) => (row.components as Array<Record<string, unknown>>) ?? [],
    );
    expect(inputs.some((i) => i.custom_id === IMPORT_KEY_INPUT_ID)).toBe(true);
  });

  test("Import Key click calls showModal IMMEDIATELY, before DB/RPC, never deferReply", async () => {
    const selectEvents: string[] = [];
    const { db } = makeDb([], { recordSelect: selectEvents });
    const bot = makeBot({ db });
    const interaction = makeInteraction({ customId: "d:wallet:import" });

    await bot.deps.client; // no-op; ensures client wired
    const handle = createDiscordBot(withRecording(bot));
    await handle.handlers.handleButton(interaction as never);

    expect(interaction.showModalCalls.length).toBe(1);
    expect(interaction.events).toEqual(["showModal"]);
    expect(interaction.deferCalls).toEqual([]);
    expect(selectEvents).toEqual([]);
    expect(bot.provisionCalls).toEqual([]);
  });

  test("modal submit defers ephemeral FIRST, then imports; zero key leak", async () => {
    const bot = makeBot();
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      customId: IMPORT_KEY_MODAL_ID,
      fields: { getTextInputValue: () => SENTINEL_KEY },
    });

    await handle.handlers.handleModal(interaction as never);

    expect(interaction.deferCalls[0]).toEqual({ flags: 64 /* Ephemeral */ });
    expect(bot.provisionCalls.length).toBe(1);
    const params = bot.provisionCalls[0] as Record<string, unknown>;
    expect(params.mode).toBe("IMPORT");
    expect(params.platform).toBe("DISCORD");
    expect(params.importPayload).toBe(SENTINEL_KEY);
    expect(JSON.stringify(interaction.editReplyCalls)).not.toContain(SENTINEL_KEY);
    expect(bot.logger.logs.join("\n")).not.toContain(SENTINEL_KEY);
  });

  test("import failure replies generically and never logs the key", async () => {
    const bot = makeBot({
      provision: async () => {
        throw new Error(`import failed for ${SENTINEL_KEY}`);
      },
    });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      customId: IMPORT_KEY_MODAL_ID,
      fields: { getTextInputValue: () => SENTINEL_KEY },
    });

    await handle.handlers.handleModal(interaction as never);

    expect(JSON.stringify(interaction.editReplyCalls)).not.toContain(SENTINEL_KEY);
    expect(bot.logger.logs.join("\n")).not.toContain(SENTINEL_KEY);
  });

  test("DISCORD import accepts Base58 64B and Solana CLI JSON arrays", async () => {
    for (const encode of [
      (kp: Keypair) => bs58.encode(kp.secretKey),
      (kp: Keypair) => JSON.stringify(Array.from(kp.secretKey)),
    ]) {
      const kp = Keypair.generate();
      const parsed = parseImportedSecretKey(encode(kp));
      expect(parsed.length).toBe(64);
      expect(Array.from(parsed)).toEqual(Array.from(kp.secretKey));
    }
  });

  test("provisionWallet(DISCORD, IMPORT) binds discordId and imports exact pubkey", async () => {
    const kp = Keypair.generate();
    const kek = new Uint8Array(32).fill(7);
    const { db, state } = makeDb([[], []]);
    const result = await provisionWallet({
      db,
      kek,
      platform: "DISCORD",
      platformUserId: 555n,
      mode: "IMPORT",
      importPayload: bs58.encode(kp.secretKey),
    });
    expect(result.platform).toBe("DISCORD");
    expect(result.publicKey).toBe(kp.publicKey.toBase58());
    const stored = state.inserts.at(-1)!;
    expect(stored.discordId).toBe(555n);
    expect(stored.tgId ?? null).toBeNull();
    kek.fill(0);
  });
});

// ---------------------------------------------------------------------------
// Ephemeral live-quote confirmation
// ---------------------------------------------------------------------------

function confirmNonceFromEditReply(interaction: ReturnType<typeof makeInteraction>): string {
  const payload = interaction.editReplyCalls.at(-1)!;
  const rows = payload.components as Array<{ toJSON: () => { components: Array<{ custom_id: string }> } }>;
  const ids = rows.flatMap((row) => row.toJSON().components.map((c) => c.custom_id));
  const confirm = ids.find((id) => id.startsWith("q:"));
  if (!confirm) throw new Error("no confirm nonce in editReply components");
  return confirm.slice(2);
}

function cancelNonceFromEditReply(interaction: ReturnType<typeof makeInteraction>): string {
  const payload = interaction.editReplyCalls.at(-1)!;
  const rows = payload.components as Array<{ toJSON: () => { components: Array<{ custom_id: string }> } }>;
  const ids = rows.flatMap((row) => row.toJSON().components.map((c) => c.custom_id));
  const cancel = ids.find((id) => id.startsWith("k:"));
  if (!cancel) throw new Error("no cancel nonce in editReply components");
  return cancel.slice(2);
}

function betCustomId(side: "YES" | "NO" = "YES", asset: "USDC" | "SOL" = "USDC") {
  return encodeCallbackData({
    type: "bet",
    shortCode: "WGN-TEST",
    side,
    asset,
    amountUsdcE6: 1_000_000n,
  });
}

describe("Discord ephemeral live-quote confirmation", () => {
  test("bet button defers ephemeral and shows Confirm/Cancel/Switch", async () => {
    const bot = makeBot();
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({ customId: betCustomId() });

    await handle.handlers.handleButton(interaction as never);

    expect(interaction.deferCalls[0]).toEqual({ flags: 64 });
    const content = String(interaction.editReplyCalls.at(-1)!.content ?? "");
    expect(content).toContain("Confirm wager?");
    const ids = (
      interaction.editReplyCalls.at(-1)!.components as Array<{
        toJSON: () => { components: Array<{ custom_id: string; label: string }> };
      }>
    ).flatMap((row) => row.toJSON().components);
    expect(ids.some((c) => c.label.includes("Confirm"))).toBe(true);
    expect(ids.some((c) => c.label.includes("Cancel"))).toBe(true);
    expect(ids.some((c) => /Switch/.test(c.label))).toBe(true);
  });

  test("confirm deletes the ephemeral reply, shows Submitting + receipt, and executes once", async () => {
    const { db } = makeDb([[userRow()], [userRow()]]);
    const bot = makeBot({ db });
    const handle = createDiscordBot(withRecording(bot));
    const bet = makeInteraction({ customId: betCustomId() });
    await handle.handlers.handleButton(bet as never);
    const nonce = confirmNonceFromEditReply(bet);

    const confirm = makeInteraction({ customId: `q:${nonce}` });
    await handle.handlers.handleButton(confirm as never);
    expect(confirm.deleteReplyCount).toBe(1);
    expect(bot.executeWagerCalls.length).toBe(1);
    const follow = confirm.followUpCalls.map((c) => String(c?.content ?? ""));
    expect(follow.some((c) => c.includes("Submitting"))).toBe(true);
    expect(follow.length).toBeGreaterThanOrEqual(2);

    // Replay: a consumed nonce must never execute twice.
    const replay = makeInteraction({ customId: `q:${nonce}` });
    await handle.handlers.handleButton(replay as never);
    expect(bot.executeWagerCalls.length).toBe(1);
    expect(String(replay.replyCalls.at(-1)?.content ?? "")).toMatch(
      /expired|already/i,
    );
  });

  test("executeWager fires once on confirm; replay is a no-op", async () => {
    const calls: unknown[] = [];
    const { db } = makeDb([[userRow()], [userRow()]]);
    const bot = makeBot({
      db,
      executeWager: async (req) => {
        calls.push(req);
        return { ok: true };
      },
    });
    const handle = createDiscordBot(withRecording(bot));
    const bet = makeInteraction({ customId: betCustomId() });
    await handle.handlers.handleButton(bet as never);
    const nonce = confirmNonceFromEditReply(bet);

    await handle.handlers.handleButton(
      makeInteraction({ customId: `q:${nonce}` }) as never,
    );
    expect(calls.length).toBe(1);

    await handle.handlers.handleButton(
      makeInteraction({ customId: `q:${nonce}` }) as never,
    );
    expect(calls.length).toBe(1); // replay blocked
  });

  test("a wrong-user confirm is rejected (anti-hijack) without executing", async () => {
    const calls: unknown[] = [];
    const { db } = makeDb([[userRow()]]);
    const bot = makeBot({
      db,
      executeWager: async (req) => {
        calls.push(req);
        return { ok: true };
      },
    });
    const handle = createDiscordBot(withRecording(bot));
    const bet = makeInteraction({ customId: betCustomId(), user: { id: "111" } });
    await handle.handlers.handleButton(bet as never);
    const nonce = confirmNonceFromEditReply(bet);

    const attacker = makeInteraction({
      customId: `q:${nonce}`,
      user: { id: "999" },
    });
    await handle.handlers.handleButton(attacker as never);
    expect(calls.length).toBe(0);
    expect(String(attacker.replyCalls.at(-1)?.content ?? "")).toMatch(
      /expired|Tap the card/i,
    );
  });

  test("cancel collapses the quote in place (update), releases the nonce, no deleteReply", async () => {
    const bot = makeBot();
    const handle = createDiscordBot(withRecording(bot));
    const bet = makeInteraction({ customId: betCustomId() });
    await handle.handlers.handleButton(bet as never);
    const nonce = cancelNonceFromEditReply(bet);
    expect(bot.nonceStore.size).toBeGreaterThan(0);

    const cancel = makeInteraction({ customId: `k:${nonce}` });
    await handle.handlers.handleButton(cancel as never);
    // No tombstone: in-place collapse, no deleteReply, no defer-before-update.
    expect(cancel.deleteReplyCount).toBe(0);
    expect(cancel.updateCalls.length).toBe(1);
    expect(cancel.updateCalls[0]).toEqual({
      content: "❌ Wager cancelled.",
      embeds: [],
      components: [],
    });
    expect(cancel.deferCalls).toEqual([]);
    expect(cancel.events[0]).toBe("update");
    expect(bot.nonceStore.peek(nonce)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Key export
// ---------------------------------------------------------------------------

describe("Discord key export — 2-step warning → ||KEY|| + 30s delete", () => {
  test("export warning first, then reveal shows ||KEY|| and schedules a 30s deleteReply", async () => {
    const { db } = makeDb([[userRow()], [userRow()]]);
    const bot = makeBot({
      db,
      loadKeyExport: async () => ({ text: "EXPORTED_SECRET_VALUE" }),
    });
    const handle = createDiscordBot(withRecording(bot));

    // Step 1: warning (no key revealed).
    const warn = makeInteraction({ customId: "d:wallet:export" });
    await handle.handlers.handleButton(warn as never);
    const warnContent = String(warn.editReplyCalls.at(-1)!.content ?? "");
    expect(warnContent).toMatch(/Export Warning/i);
    expect(warnContent).not.toContain("EXPORTED_SECRET_VALUE");
    const warnRows = warn.editReplyCalls.at(-1)!.components as Array<{
      toJSON: () => { components: Array<{ custom_id: string; label: string }> };
    }>;
    const reveal = warnRows
      .flatMap((row) => row.toJSON().components)
      .find((c) => c.custom_id.startsWith("d:wallet:exportyes:"));
    expect(reveal).toBeDefined();

    // Step 2: reveal → spoiler + 30s deleteReply.
    const revealInteraction = makeInteraction({ customId: reveal!.custom_id });
    await handle.handlers.handleButton(revealInteraction as never);
    const content = String(
      revealInteraction.editReplyCalls.at(-1)!.content ?? "",
    );
    expect(content).toContain("||EXPORTED_SECRET_VALUE||");
    expect(revealInteraction.editReplyCalls.at(-1)!.flags).toBe(64);
    expect(bot.scheduleDeletes.length).toBe(1);
    expect(bot.scheduleDeletes[0]!.delayMs).toBe(30_000);

    // Firing the scheduled cleanup deletes the reply.
    bot.scheduleDeletes[0]!.fn();
    await Promise.resolve();
    expect(revealInteraction.deleteReplyCount).toBe(1);
    expect(bot.logger.logs.join("\n")).not.toContain("EXPORTED_SECRET_VALUE");
  });
});

// ---------------------------------------------------------------------------
// renderDiscordMarketCard — Phase 2.5 parity
// ---------------------------------------------------------------------------

function baseModel(overrides: Partial<MarketCardModel> = {}): MarketCardModel {
  return {
    shortCode: "WGN-TEST",
    question: "Will SOL close above $190?",
    status: "LIVE",
    yesPriceBps: 6_200,
    poolUsdcE6: 6_000_000n,
    volumeUsdcE6: 4_200_000n,
    uniqueTraders: 5,
    chatCount: 3,
    expiryTs: 2_000_000_000n,
    resolver: { kind: "AUTO" },
    creatorName: null,
    cohostName: null,
    isCohosted: false,
    cohostCount: 0,
    ...overrides,
  };
}

describe("renderDiscordMarketCard — Phase 2.5 parity", () => {
  test("Creator defaults to Wagenn, Co-hosts to 0, no Beta, no Asset button", () => {
    const card = renderDiscordMarketCard(baseModel());
    expect(card.embed.description).toContain("├ Creator: **Wagenn**");
    expect(card.embed.description).toContain("└ Co-hosts: **0**");
    expect(card.embed.description).not.toContain("Beta · PREDICT");
    expect(card.embed.description).not.toContain("unaudited");
    const labels = card.rows.flatMap((row) => row.map((b) => b.text));
    expect(labels).toContain("💧 Co-Host");
    expect(labels.some((l) => l.includes("Asset"))).toBe(false);
    expect(labels.some((l) => l.includes("Beta"))).toBe(false);
  });

  test("isCohosted keeps the persistent Co-Host button and renders count", () => {
    const card = renderDiscordMarketCard(
      baseModel({ isCohosted: true, cohostName: "Alice", cohostCount: 2 }),
    );
    expect(card.embed.description).toContain("└ Co-hosts: **2**");
    expect(card.embed.description).not.toContain("Alice");
    const labels = card.rows.flatMap((row) => row.map((b) => b.text));
    expect(labels).toContain("💧 Co-Host");
  });

  test("odds/volume/pool mirror the Telegram body layout", () => {
    const card = renderDiscordMarketCard(baseModel());
    expect(card.embed.title).toBe("🎟️ WGN-TEST · LIVE");
    expect(card.embed.description).toContain("├ VOL: **$4.20**");
    expect(card.embed.description).toContain("├ Pool: **$6.00**");
    expect(card.embed.description).toContain("├ Mirrors: **3**");
    expect(card.embed.description).toContain("└ Traders: **5**");
    expect(card.embed.description).toContain("> 🟩 YES 62% : 38% NO 🟥");
    expect(card.embed.description).toContain(
      "Wager with [wagenn](https://x.com/dili369_)",
    );
  });

  test("buildCardButtons keeps Co-Host when isCohosted", () => {
    const labels = buildCardButtons(
      baseModel({ isCohosted: true, cohostCount: 1 }),
    ).flatMap((row) => row.map((b) => b.text));
    expect(labels).toContain("💧 Co-Host");
  });
});

// ---------------------------------------------------------------------------
// /portfolio shared formatter
// ---------------------------------------------------------------------------

describe("Discord /portfolio — shared markdown formatter, no relayer telemetry", () => {
  test("/portfolio uses formatPortfolioText markdown (no <b>, no relayer)", async () => {
    const { db } = makeDb([[userRow()], []]);
    const bot = makeBot({ db });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      commandName: "portfolio",
      options: makeOptions({}),
    });

    await handle.handlers.handleCommand(interaction as never);

    expect(interaction.deferCalls[0]).toEqual({ flags: 64 });
    const content = String(interaction.editReplyCalls.at(-1)!.content ?? "");
    expect(content).toContain("💼 Assets:");
    expect(content).toContain("**Open (0):** None");
    expect(content).not.toContain("<b>");
    expect(content).not.toContain("Relayer balance");
    expect(content).not.toContain("Relayer Balance");
  });

  test("wallet portfolio button also uses the shared markdown formatter", async () => {
    const { db } = makeDb([[userRow()], []]);
    const bot = makeBot({ db });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({ customId: "d:wallet:portfolio" });

    await handle.handlers.handleButton(interaction as never);

    const content = String(interaction.editReplyCalls.at(-1)!.content ?? "");
    expect(content).toContain("💼 Assets:");
    expect(content).not.toContain("<b>");
    expect(content).not.toContain("Relayer balance");
  });

  test("formatPortfolioText markdown output has zero HTML bold tags", () => {
    const text = formatPortfolioText(
      {
        balances: { usdcE6: 12_340_000n, lamports: 400_000_000n },
        solUsdE6: 200_000_000n,
        openPositions: [{ shortCode: "WGN-AAAA", side: "YES", shares: 1_500_000n }],
        closedPositions: [],
      },
      { markup: "markdown" },
    );
    expect(text).toContain("**Open (1):**");
    expect(text).not.toContain("<b>");
    expect(text).not.toContain("Relayer balance");
  });
});

// ---------------------------------------------------------------------------
// /join — Co-Host vs Mirror
// ---------------------------------------------------------------------------

describe("Discord /join — Co-Host vs Mirror", () => {
  test("mirror join persists joinTier=MIRROR and posts the card", async () => {
    const { db, state } = makeDb();
    const bot = makeBot({ db });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      commandName: "join",
      channelId: "chan-9",
      options: makeOptions({
        strings: { code: "WGN-TEST" },
        booleans: { cohost: false },
      }),
    });

    await handle.handlers.handleCommand(interaction as never);

    expect(state.inserts.length).toBe(1);
    expect(state.inserts[0]!.joinTier).toBe("MIRROR");
    expect(bot.depositCalls).toEqual([]);
    expect(interaction.editReplyCalls.length).toBeGreaterThan(0);
    const card = interaction.editReplyCalls.at(-1)!;
    expect(card.embeds).toBeDefined();
  });

  test("co-host join with an executed deposit persists CO_HOST", async () => {
    const { db, state } = makeDb([[userRow()]]);
    const bot = makeBot({
      db,
      depositLiquidity: async () => ({ executed: true, signature: "DepSig" }),
    });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      commandName: "join",
      channelId: "chan-9",
      options: makeOptions({
        strings: { code: "WGN-TEST" },
        booleans: { cohost: true },
        integers: { amount: 5 },
      }),
    });

    await handle.handlers.handleCommand(interaction as never);

    expect(state.inserts[0]!.joinTier).toBe("CO_HOST");
    expect(state.inserts[0]!.adminFeeUnlocked).toBe(true);
  });

  test("unexecuted co-host deposit degrades to MIRROR with a receipt", async () => {
    const { db, state } = makeDb([[userRow()]]);
    const bot = makeBot({
      db,
      depositLiquidity: async () => ({ executed: false, reason: "relayer down" }),
    });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      commandName: "join",
      channelId: "chan-9",
      options: makeOptions({
        strings: { code: "WGN-TEST" },
        booleans: { cohost: true },
        integers: { amount: 5 },
      }),
    });

    await handle.handlers.handleCommand(interaction as never);
    expect(state.inserts[0]!.joinTier).toBe("MIRROR");
  });
});

// ---------------------------------------------------------------------------
// Zero direct card edits in trade handlers
// ---------------------------------------------------------------------------

describe("Discord trade handlers never edit cards directly", () => {
  test("source has exactly one message.edit (inside the card API) and no editMessageText", async () => {
    const source = await Bun.file(`${import.meta.dir}/../src/bots/discord.ts`).text();
    const edits = source.match(/message\.edit\(/g) ?? [];
    expect(edits.length).toBe(1);
    expect(/editMessageText/.test(source)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// D1 — Discord /join posts a PUBLIC channel card + persists the real message id
// ---------------------------------------------------------------------------

describe("D1 — Discord /join posts a public channel card", () => {
  test("channel.send posts the embed and the real card_message_id is persisted", async () => {
    const { db, state } = makeDb();
    const sendCalls: Array<Record<string, unknown>> = [];
    const bot = makeBot({ db });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      commandName: "join",
      channelId: "chan-9",
      channel: {
        id: "chan-9",
        type: 0,
        send: async (payload: Record<string, unknown>) => {
          sendCalls.push(payload);
          return { id: "pub-msg-1" };
        },
      },
      options: makeOptions({
        strings: { code: "WGN-TEST" },
        booleans: { cohost: false },
      }),
    });

    await handle.handlers.handleCommand(interaction as never);

    expect(sendCalls.length).toBe(1);
    expect(sendCalls[0]!.embeds).toBeDefined();
    const inserted = state.inserts.find((v) => v.platform === "DISCORD");
    expect(inserted).toBeDefined();
    expect(inserted!.cardMessageId).toBe("pub-msg-1");
    expect(inserted!.joinTier).toBe("MIRROR");
  });
});

// ---------------------------------------------------------------------------
// D16 — Discord /join accepts decimal USDC (up to 6dp)
// ---------------------------------------------------------------------------

describe("D16 — Discord /join decimal USDC amount", () => {
  test("cohost amount '5.5' parses to exact 5_500_000n minor units", async () => {
    const { db } = makeDb([[userRow()]]);
    const bot = makeBot({ db });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      commandName: "join",
      channelId: "chan-9",
      channel: {
        id: "chan-9",
        type: 0,
        send: async () => ({ id: "pub-msg-2" }),
      },
      options: makeOptions({
        strings: { code: "WGN-TEST", amount: "5.5" },
        booleans: { cohost: true },
      }),
    });

    await handle.handlers.handleCommand(interaction as never);

    expect(bot.depositCalls.length).toBe(1);
    expect(
      (bot.depositCalls[0] as Record<string, unknown>).amountUsdcE6,
    ).toBe(5_500_000n);
  });
});

// ---------------------------------------------------------------------------
// /wallet panel — full-width select menu (both states)
// ---------------------------------------------------------------------------

describe("/wallet panel — full-width select menu", () => {
  function panelComponents(interaction: FakeInteraction): any[] {
    const payload = interaction.editReplyCalls.at(-1)!;
    return (payload.components as Array<{ toJSON: () => any }>).map((r) =>
      r.toJSON(),
    );
  }

  test("no-wallet renders the menu and no old action-button row", async () => {
    const { db } = makeDb();
    const bot = makeBot({ db });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      commandName: "wallet",
      options: makeOptions({}),
    });
    await handle.handlers.handleCommand(interaction as never);
    expect(String(interaction.editReplyCalls.at(-1)!.content)).toMatch(
      /No wallet yet/i,
    );
    const comps = panelComponents(interaction).flatMap((r) => r.components);
    expect(comps.find((c) => c.type === 3)?.custom_id).toBe("d:wallet:menu");
    const buttonIds = comps.filter((c) => c.type === 2).map((c) => c.custom_id);
    expect(buttonIds).not.toContain("d:wallet:generate");
    expect(buttonIds).not.toContain("d:wallet:export");
    expect(buttonIds).not.toContain("d:wallet:delete");
  });

  test("wallet state renders menu + Deposit copy + address", async () => {
    const { db } = makeDb([[userRow()]]);
    const bot = makeBot({ db });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      commandName: "wallet",
      options: makeOptions({}),
    });
    await handle.handlers.handleCommand(interaction as never);
    expect(String(interaction.editReplyCalls.at(-1)!.content)).toContain(
      WALLET_PUBKEY,
    );
    const comps = panelComponents(interaction).flatMap((r) => r.components);
    expect(comps.find((c) => c.type === 3)?.custom_id).toBe("d:wallet:menu");
    const deposit = comps.find(
      (c) => c.type === 2 && c.custom_id === "d:wallet:deposit",
    );
    expect(deposit).toBeDefined();
    expect(String(deposit!.label)).toMatch(/Deposit/i);
  });
});

// ---------------------------------------------------------------------------
// Wallet select-menu routing
// ---------------------------------------------------------------------------

describe("wallet select-menu routing", () => {
  test("import calls showModal immediately, before any defer/DB", async () => {
    const selectEvents: string[] = [];
    const { db } = makeDb([], { recordSelect: selectEvents });
    const bot = makeBot({ db });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      customId: "d:wallet:menu",
      values: ["import"],
    });
    await handle.handlers.handleSelectMenu(interaction as never);
    expect(interaction.showModalCalls.length).toBe(1);
    expect(interaction.events).toEqual(["showModal"]);
    expect(interaction.deferCalls).toEqual([]);
    expect(selectEvents).toEqual([]);
    expect(bot.provisionCalls).toEqual([]);
  });

  test("generate reaches the provision (GENERATE) flow", async () => {
    const { db } = makeDb();
    const bot = makeBot({ db });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      customId: "d:wallet:menu",
      values: ["generate"],
    });
    await handle.handlers.handleSelectMenu(interaction as never);
    expect(bot.provisionCalls.length).toBe(1);
    expect((bot.provisionCalls[0] as Record<string, unknown>).mode).toBe(
      "GENERATE",
    );
  });

  test("export reaches the D11 warning step (no key yet)", async () => {
    const { db } = makeDb([[userRow()]]);
    const bot = makeBot({ db });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      customId: "d:wallet:menu",
      values: ["export"],
    });
    await handle.handlers.handleSelectMenu(interaction as never);
    const content = String(interaction.editReplyCalls.at(-1)!.content ?? "");
    expect(content).toMatch(/Export Warning/i);
    expect(content).not.toContain("EXPORTED_SECRET_VALUE");
  });

  test("delete reaches the 2-step balance+nonce confirmation", async () => {
    const { db } = makeDb([[userRow()]]);
    const bot = makeBot({ db });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      customId: "d:wallet:menu",
      values: ["delete"],
    });
    await handle.handlers.handleSelectMenu(interaction as never);
    const content = String(interaction.editReplyCalls.at(-1)!.content ?? "");
    expect(content).toMatch(/Delete Wallet/i);
    expect(content).toMatch(/irreversible|balance/i);
  });

  test("no-wallet delete is guarded with an ephemeral error", async () => {
    const { db } = makeDb();
    const bot = makeBot({ db });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      customId: "d:wallet:menu",
      values: ["delete"],
    });
    await handle.handlers.handleSelectMenu(interaction as never);
    expect(String(interaction.editReplyCalls.at(-1)!.content ?? "")).toMatch(
      /No wallet/i,
    );
  });

  test("unknown selection is guarded with an ephemeral error", async () => {
    const { db } = makeDb();
    const bot = makeBot({ db });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      customId: "d:wallet:menu",
      values: ["bogus"],
    });
    await handle.handlers.handleSelectMenu(interaction as never);
    expect(String(interaction.replyCalls.at(-1)!.content ?? "")).toMatch(
      /no longer available/i,
    );
  });
});

// ---------------------------------------------------------------------------
// Stale c:<CODE> Co-Host callback fails closed (Discord)
// ---------------------------------------------------------------------------

describe("stale c:<CODE> Co-Host callback fails closed (Discord)", () => {
  const TERMINAL = ["LOCKED", "RESOLVED", "REFUNDED"] as const;
  for (const status of TERMINAL) {
    test(`${status}: closed-market ephemeral, no /join, no public edit`, async () => {
      const { db } = makeDb();
      const bot = makeBot({
        db,
        loadMarketByCode: async () => ({ ...marketLookup(), status }),
      });
      const handle = createDiscordBot(withRecording(bot));
      const interaction = makeInteraction({
        customId: encodeCallbackData({
          type: "cohost",
          shortCode: "WGN-TEST",
        }),
      });
      await handle.handlers.handleButton(interaction as never);
      const reply = String(interaction.editReplyCalls.at(-1)?.content ?? "");
      expect(reply).toMatch(/closed; Co-Host is unavailable/i);
      expect(reply).not.toContain("/join");
      expect(interaction.deferCalls[0]?.flags).toBe(64);
      expect((interaction.channel as { send?: unknown })?.send).toBeUndefined();
    });
  }

  test("non-terminal opens the private Co-Host panel (not /join text)", async () => {
    const { db } = makeDb([[userRow()]]);
    const bot = makeBot({
      db,
      loadMarketByCode: async () => ({ ...marketLookup(), status: "LIVE" }),
      depositLiquidity: async () => ({ executed: true, signature: "S" }),
    });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      customId: encodeCallbackData({ type: "cohost", shortCode: "WGN-TEST" }),
    });
    await handle.handlers.handleButton(interaction as never);
    const content = String(interaction.editReplyCalls.at(-1)?.content ?? "");
    expect(content).toContain("Co-Host WGN-TEST");
    expect(content).toContain("Co-hosts:");
    expect(content).not.toContain("Use /join WGN-TEST cohost");
    // No deposit happens just from opening the panel.
    expect(bot.depositCalls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Discord stake-picker cancel (d:ticket:cancel)
// ---------------------------------------------------------------------------

describe("Discord stake-picker cancel (d:ticket:cancel)", () => {
  test("collapses in place via update, no deleteReply, no defer", async () => {
    const bot = makeBot();
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({ customId: "d:ticket:cancel" });
    await handle.handlers.handleButton(interaction as never);
    expect(interaction.updateCalls.length).toBe(1);
    expect(interaction.updateCalls[0]).toEqual({
      content: "❌ Wager cancelled.",
      embeds: [],
      components: [],
    });
    expect(interaction.deleteReplyCount).toBe(0);
    expect(interaction.deferCalls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// /create dedup-existing messaging (F5)
// ---------------------------------------------------------------------------

describe("Discord /create — dedup-existing reply", () => {
  const AUTHORITY_ENV = {
    AUTHORITY_OPS_ENABLED: "true",
    FEE_ROUTER_PRIVATE_KEY: "test-fee-router-secret",
    FEE_ROUTER_PUBKEY: "test-fee-router-pubkey",
  } as const;

  test("an existing canonical market does not claim a new create", async () => {
    const bot = makeBot({
      configOverrides: { ...AUTHORITY_ENV },
      operatorUserIds: ["111"],
      createMarket: async () => ({
        ok: true,
        existing: true,
        shortCode: "WGN-ABCD",
      }),
    });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      commandName: "create",
      options: makeOptions({
        strings: { raw: "PRICE_PYTH SOL ABOVE 200 2026-12-20" },
      }),
    });

    await handle.handlers.handleCommand(interaction as never);

    const content = String(interaction.editReplyCalls.at(-1)!.content ?? "");
    expect(content).toContain("WGN-ABCD");
    expect(content).toContain("already exists");
    expect(content).not.toBe("Market creation submitted.");
  });
});

// ---------------------------------------------------------------------------
// Phase 10 — /create grammar routing (SOCIAL + natural PRICE + usage)
// ---------------------------------------------------------------------------

describe("Discord /create — Phase 10 grammar", () => {
  const AUTHORITY_ENV = {
    AUTHORITY_OPS_ENABLED: "true",
    FEE_ROUTER_PRIVATE_KEY: "test-fee-router-secret",
    FEE_ROUTER_PUBKEY: "test-fee-router-pubkey",
  } as const;

  test("SOCIAL result renders the SOCIAL success message", async () => {
    const expiryTs = BigInt(Date.UTC(2026, 11, 7, 15, 0, 0) / 1000);
    const bot = makeBot({
      configOverrides: { ...AUTHORITY_ENV },
      operatorUserIds: ["111"],
      createMarket: async () => ({
        ok: true,
        existing: false,
        marketType: "SOCIAL",
        shortCode: "WGN-CCCC",
        question: "Will Wagenn ship Phase 10?",
        expiryTs,
        resolverHandle: "alice",
        signature: "sig",
      }),
    });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      commandName: "create",
      options: makeOptions({
        strings: { raw: '"Will Wagenn ship Phase 10?" 15m' },
      }),
    });

    await handle.handlers.handleCommand(interaction as never);

    const content = String(interaction.editReplyCalls.at(-1)!.content ?? "");
    expect(content).toContain("SOCIAL market created");
    expect(content).toContain("WGN-CCCC");
    expect(content).toContain("2026-12-07 15:00 UTC");
    expect(content).toContain("admin @alice");
  });

  test("natural PRICE_PYTH raw is forwarded unchanged", async () => {
    const raws: string[] = [];
    const bot = makeBot({
      configOverrides: { ...AUTHORITY_ENV },
      operatorUserIds: ["111"],
      createMarket: async (request) => {
        raws.push(request.raw);
        return { ok: true, existing: false, shortCode: "WGN-DDDD" };
      },
    });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      commandName: "create",
      options: makeOptions({ strings: { raw: "XRP above 0.50 in 15m" } }),
    });

    await handle.handlers.handleCommand(interaction as never);

    expect(raws).toEqual(["XRP above 0.50 in 15m"]);
    const content = String(interaction.editReplyCalls.at(-1)!.content ?? "");
    // Missing marketPda → defensive ephemeral text fallback naming the market.
    expect(content).toContain("WGN-DDDD");
    expect(content).not.toBe("Market creation submitted.");
  });

  test("invalid spec surfaces the /create usage examples", async () => {
    const bot = makeBot({
      configOverrides: { ...AUTHORITY_ENV },
      operatorUserIds: ["111"],
      createMarket: async () => ({
        ok: false,
        code: "INVALID_SPEC",
        message: 'Usage: /create <spec>\n• SOCIAL: "Will ...?" 15m',
      }),
    });
    const handle = createDiscordBot(withRecording(bot));
    const interaction = makeInteraction({
      commandName: "create",
      options: makeOptions({ strings: { raw: "garbage" } }),
    });

    await handle.handlers.handleCommand(interaction as never);

    const content = String(interaction.editReplyCalls.at(-1)!.content ?? "");
    expect(content).toContain("Usage: /create");
    expect(content).toContain("SOCIAL");
  });
});
