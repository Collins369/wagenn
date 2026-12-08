/**
 * Phase 3.5 — Telegram ⇄ Discord account linking, bot-level behavior.
 *
 * This file exercises the REAL `createTelegramBot` / `createDiscordBot` handlers
 * against ONE shared stateful fake DB and ONE shared `LinkCodeStore` (exactly how
 * `src/index.ts` wires them). Unlike the queue-based fakes in the phase suites,
 * the DB here actually applies `UPDATE … WHERE` so we can prove which row was
 * mutated and that the canonical Telegram row is bound (wallet reused, not
 * overwritten), and that a standalone Discord row is detached without deleting
 * its keys/history.
 *
 * Coverage:
 *   - TG `/link` UX: group nudge, no-wallet guard, code card + New Code rotation
 *     + Cancel, linked 2-step unlink (discord_id=NULL, wallet preserved).
 *   - TG wallet-card subtitle (unlinked vs linked) directly after the address,
 *     on `/wallet` AND after Generate/Import.
 *   - Discord `/link`: bind canonical row from a TG-issued code, invalid/expired
 *     generic reply, `23505` race → generic "already linked", best-effort
 *     `notifyTelegramUser` success + swallowed failure, no-code status/unlink.
 *   - Fail-closed guards: second Discord blocked, already-linked Discord blocked,
 *     standalone-with-keys blocked, standalone-without-wallet detached+linked.
 *   - Discord linked-wallet safety: `/wallet` linked banner, Generate/Import
 *     blocked, Delete selection/confirm cannot delete the canonical row.
 *   - Cross-platform: shared wallet + `/cap` + `/portfolio` resolution.
 *   - `/link` never appears in logs.
 *
 * Strictly `$0` / offline: fake interactions, fake DB, no gateway, no `.env`.
 */
import { describe, expect, test } from "bun:test";

import { loadConfig } from "../src/config";
import { createTelegramBot } from "../src/bots/telegram";
import {
  buildWalletMenu,
  createDiscordBot,
  type DiscordBotDeps,
} from "../src/bots/discord";
import { LinkCodeStore } from "../src/bots/linkCodes";
import { ConfirmNonceStore } from "../src/bots/confirmNonce";
import { users } from "../src/db/schema";
import { getUserByPlatformIdentity } from "../src/wallet/manager";

// ---------------------------------------------------------------------------
// Environment + fixtures
// ---------------------------------------------------------------------------

const TG_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
  TG_BOT_TOKEN: "123456:TEST-TOKEN-NOT-REAL",
  TG_WEBHOOK_SECRET: "test-webhook-secret",
  PUBLIC_BASE_URL: "https://example.test",
} as const;

const DC_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
} as const;

const W1 = "WalletPubkeyOne1111111111111111111111111111";
const W2 = "WalletPubkeyTwo2222222222222222222222222222";
const WD = "WalletPubkeyDiscord333333333333333333333333";
const CODE_RE =
  /WGN-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}/;

type Row = Record<string, any>;

function tgRow(overrides: Row = {}): Row {
  return {
    id: "u-tg",
    tgId: 700n,
    discordId: null,
    walletPubkey: W1,
    encSecretKeyB64: "ENC",
    encIvB64: "IV",
    encAuthTagB64: "TAG",
    username: "alice",
    maxTxUsdcE6: 25_000_000n,
    defaultAsset: "USDC",
    ...overrides,
  };
}

function dcRow(overrides: Row = {}): Row {
  return {
    id: "u-dc",
    tgId: null,
    discordId: 111n,
    walletPubkey: WD,
    encSecretKeyB64: "ENC",
    encIvB64: "IV",
    encAuthTagB64: "TAG",
    username: "bob",
    maxTxUsdcE6: 25_000_000n,
    defaultAsset: "USDC",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Stateful fake DB — applies UPDATE … WHERE against in-memory rows
// ---------------------------------------------------------------------------

type Tok =
  | { t: "col"; name: string }
  | { t: "param"; value: unknown }
  | { t: "str"; s: string };

function camel(name: string): string {
  return name.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
}

function flatten(node: any, toks: Tok[]): void {
  if (node == null) return;
  if (Array.isArray(node)) {
    for (const n of node) flatten(n, toks);
    return;
  }
  if (typeof node !== "object") return;
  const ctor = node.constructor?.name;
  if (ctor === "StringChunk") {
    for (const s of node.value) toks.push({ t: "str", s: String(s) });
    return;
  }
  if (ctor === "Param") {
    toks.push({ t: "param", value: node.value });
    return;
  }
  if (node.name && node.dataType) {
    toks.push({ t: "col", name: camel(String(node.name)) });
    return;
  }
  if (node.queryChunks) {
    flatten(node.queryChunks, toks);
  }
}

/** Compile a drizzle `eq`/`isNull`/`and(…)` predicate into a row matcher. */
function predicateFor(cond: any): (row: Row) => boolean {
  if (cond == null) return () => true;
  const toks: Tok[] = [];
  flatten(cond.queryChunks ?? cond, toks);
  const eqs: Array<[string, unknown]> = [];
  const nulls: string[] = [];
  for (let i = 0; i < toks.length; i += 1) {
    const tok = toks[i]!;
    if (tok.t !== "col") continue;
    const next = toks[i + 1];
    const arg = toks[i + 2];
    if (next?.t === "str" && next.s.toLowerCase().includes("is null")) {
      nulls.push(tok.name);
    }
    if (next?.t === "str" && next.s.trim() === "=" && arg?.t === "param") {
      eqs.push([tok.name, arg.value]);
    }
  }
  return (row: Row) => {
    for (const [col, val] of eqs) if (row[col] !== val) return false;
    for (const col of nulls) if (row[col] != null) return false;
    return true;
  };
}

interface StatefulDb {
  db: any;
  rows: Row[];
  updates: Array<{ set: Row; matchedIds: string[] }>;
}

function makeStatefulDb(
  initial: Row[],
  opts: { failBindCode?: string; transaction?: boolean } = {},
): StatefulDb {
  const rows: Row[] = initial.map((row) => ({ ...row }));
  const updates: Array<{ set: Row; matchedIds: string[] }> = [];

  const db: any = {
    select: (_projection?: unknown) => {
      let table: unknown;
      let pred: (row: Row) => boolean = () => true;
      let limitN: number | undefined;
      const b: any = {};
      b.from = (t: unknown) => {
        table = t;
        return b;
      };
      b.where = (c: unknown) => {
        pred = predicateFor(c);
        return b;
      };
      b.limit = (n: number) => {
        limitN = n;
        return b;
      };
      b.orderBy = () => b;
      b.innerJoin = () => b;
      b.then = (resolve: any, reject: any) => {
        let out = table === users ? rows.filter(pred) : [];
        if (limitN !== undefined) out = out.slice(0, limitN);
        return Promise.resolve(out.map((r) => ({ ...r }))).then(resolve, reject);
      };
      return b;
    },
    update: (_table: unknown) => {
      let setVals: Row = {};
      let pred: (row: Row) => boolean = () => true;
      const b: any = {};
      b.set = (v: Row) => {
        setVals = v;
        return b;
      };
      b.where = (c: unknown) => {
        pred = predicateFor(c);
        return b;
      };
      b.returning = () => Promise.resolve([]);
      b.then = (resolve: any, reject: any) => {
        // Simulate a unique-violation on the discord_id bind (23505 race).
        if (opts.failBindCode && typeof setVals.discordId === "bigint") {
          const err: any = new Error(
            "duplicate key value violates unique constraint",
          );
          err.code = opts.failBindCode;
          return Promise.reject(err).then(resolve, reject);
        }
        const matched = rows.filter(pred);
        for (const r of matched) Object.assign(r, setVals);
        updates.push({ set: { ...setVals }, matchedIds: matched.map((r) => String(r.id)) });
        return Promise.resolve([]).then(resolve, reject);
      };
      return b;
    },
    insert: () => {
      const b: any = {};
      b.values = () => b;
      b.onConflictDoUpdate = () => b;
      b.onConflictDoNothing = () => b;
      b.returning = () => Promise.resolve([]);
      b.then = (resolve: any, reject: any) =>
        Promise.resolve([]).then(resolve, reject);
      return b;
    },
    delete: () => {
      const b: any = {};
      b.where = () => b;
      b.then = (resolve: any, reject: any) =>
        Promise.resolve([]).then(resolve, reject);
      return b;
    },
  };

  // Minimal transactional fake: snapshot rows, run the callback against the same
  // handler-facing `db`, and restore the snapshot if the callback throws. Models
  // Postgres rollback for the detach+bind mutation.
  if (opts.transaction) {
    db.transaction = async (fn: (tx: unknown) => Promise<unknown>) => {
      const snapshot = rows.map((r) => ({ ...r }));
      const updatesLen = updates.length;
      try {
        return await fn(db);
      } catch (error) {
        rows.length = 0;
        for (const r of snapshot) rows.push(r);
        updates.splice(updatesLen);
        throw error;
      }
    };
  }

  return { db, rows, updates };
}

// ---------------------------------------------------------------------------
// Telegram harness (grammY transformer — zero network)
// ---------------------------------------------------------------------------

interface ApiCall {
  method: string;
  payload: any;
}

function tgCanned(method: string, payload: any): unknown {
  switch (method) {
    case "getMe":
      return {
        id: 123,
        is_bot: true,
        first_name: "Wagenn",
        username: "wagenn_test_bot",
        can_join_groups: true,
        can_read_all_group_messages: false,
        supports_inline_queries: false,
      };
    case "sendMessage":
      return {
        message_id: 1_000,
        date: 1,
        chat: { id: payload.chat_id, type: "private" },
        text: payload.text,
      };
    default:
      return true;
  }
}

function makeTg(clock: { value: number }, deps: Record<string, any> = {}) {
  const calls: ApiCall[] = [];
  const created: any = createTelegramBot(loadConfig({ ...TG_ENV }) as never, {
    mode: "polling",
    now: () => clock.value,
    ...deps,
  } as never);
  const bot = created.bot ?? created;
  (bot as any).api.config.use(
    async (_prev: any, method: string, payload: any) => {
      calls.push({ method, payload });
      return { ok: true, result: tgCanned(method, payload) };
    },
  );
  return { bot, calls };
}

function privateMsg(text: string, fromId = 700) {
  return {
    update_id: 1,
    message: {
      message_id: 10,
      date: 1_900_000_000,
      chat: { id: fromId, type: "private" },
      from: { id: fromId, is_bot: false, first_name: "User" },
      text,
    },
  };
}

function groupMsg(text: string, chatId = -1_000, fromId = 700) {
  return {
    update_id: 2,
    message: {
      message_id: 11,
      date: 1_900_000_000,
      chat: { id: chatId, type: "supergroup", title: "Test Group" },
      from: { id: fromId, is_bot: false, first_name: "User" },
      text,
    },
  };
}

function callbackMsg(
  data: string,
  chatId = 700,
  fromId = 700,
  messageId = 12,
) {
  return {
    update_id: 3,
    callback_query: {
      id: "cb-1",
      from: { id: fromId, is_bot: false, first_name: "User" },
      chat_instance: "ci",
      data,
      message: {
        message_id: messageId,
        date: 1_900_000_000,
        chat: { id: chatId, type: "private" },
        text: "card",
      },
    },
  };
}

function tgMessages(calls: ApiCall[], needle: string | RegExp): ApiCall[] {
  return calls.filter(
    (c) =>
      c.method === "sendMessage" &&
      (typeof needle === "string"
        ? String(c.payload.text ?? "").includes(needle)
        : needle.test(String(c.payload.text ?? ""))),
  );
}

function extractCode(text: string): string {
  const match = CODE_RE.exec(text);
  if (!match) throw new Error(`no link code in: ${text}`);
  return match[0];
}

function inlineButtons(call: ApiCall): any[] {
  const kb = call.payload.reply_markup?.inline_keyboard ?? [];
  return (kb as any[][]).flat();
}

// ---------------------------------------------------------------------------
// Discord harness (fake client + fake interactions)
// ---------------------------------------------------------------------------

function dcConfig() {
  return loadConfig({ ...DC_ENV });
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
    resolutionProofUrl: null,
  };
}

function fakeClient() {
  return {
    on: () => {},
    login: async () => undefined,
    destroy: async () => undefined,
    channels: { cache: new Map() },
  };
}

function makeDiscord(
  clock: { value: number },
  overrides: Record<string, any> = {},
): { handle: ReturnType<typeof createDiscordBot>; deps: any; loggerLines: string[] } {
  const loggerLines: string[] = [];
  const push = (...args: unknown[]) =>
    loggerLines.push(args.map((a) => String(a)).join(" "));
  const deps: any = {
    config: dcConfig(),
    db: makeStatefulDb([]).db,
    client: fakeClient(),
    logger: { debug: push, info: push, warn: push, error: push },
    now: () => clock.value,
    nonceStore: new ConfirmNonceStore({ now: () => clock.value }),
    operatorUserIds: [],
    scheduleDelete: () => {},
    provisionWallet: async () => ({ publicKey: W1 }),
    loadKeyExport: async () => ({ text: "EXPORTED_SECRET" }),
    loadMarketByCode: async () => marketLookup(),
    executeWager: async () => ({ ok: true }),
    depositLiquidity: async () => ({ executed: true, signature: "sig" }),
    getSolUsdE6: () => 200_000_000n,
    loadWalletBalances: async () => ({ usdcE6: 0n, lamports: 0n }),
    deleteWallet: async () => ({ deleted: true }),
    ...overrides,
  };
  return { handle: createDiscordBot(deps as DiscordBotDeps), deps, loggerLines };
}

function makeInteraction(overrides: Record<string, any> = {}) {
  const events: string[] = [];
  const deferCalls: any[] = [];
  const replyCalls: any[] = [];
  const editReplyCalls: any[] = [];
  const showModalCalls: any[] = [];
  const followUpCalls: any[] = [];
  const updateCalls: any[] = [];
  let deleteReplyCount = 0;
  const interaction: any = {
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
    async deferReply(o?: any) {
      events.push("deferReply");
      deferCalls.push(o);
      this.deferred = true;
      return {};
    },
    async editReply(o?: any) {
      events.push("editReply");
      editReplyCalls.push(o);
      this.replied = true;
      return { id: "sent-1" };
    },
    async reply(o?: any) {
      events.push("reply");
      replyCalls.push(o);
      this.replied = true;
      return {};
    },
    async deleteReply() {
      events.push("deleteReply");
      deleteReplyCount += 1;
      return {};
    },
    async showModal(m: any) {
      events.push("showModal");
      showModalCalls.push(m);
      return {};
    },
    async followUp(o?: any) {
      events.push("followUp");
      followUpCalls.push(o);
      this.replied = true;
      return {};
    },
    async update(o?: any) {
      events.push("update");
      updateCalls.push(o);
      this.deferred = true;
      return {};
    },
  };
  return Object.assign(interaction, overrides);
}

function makeOptions(strings: Record<string, string | null> = {}) {
  return {
    getString: (n: string) => strings[n] ?? null,
    getBoolean: () => null,
    getInteger: () => null,
  };
}

function lastContent(interaction: any): string {
  const edits = interaction.editReplyCalls ?? [];
  if (edits.length > 0) return String(edits.at(-1)?.content ?? "");
  const replies = interaction.replyCalls ?? [];
  if (replies.length > 0) return String(replies.at(-1)?.content ?? "");
  const follows = interaction.followUpCalls ?? [];
  if (follows.length > 0) return String(follows.at(-1)?.content ?? "");
  return "";
}

function componentsJson(payload: any): string {
  return JSON.stringify(payload?.components ?? []);
}

// ---------------------------------------------------------------------------
// TG `/link` UX
// ---------------------------------------------------------------------------

describe("TG /link — UX + fail-closed", () => {
  test("group /link nudges the caller to a private chat (no code in group)", async () => {
    const clock = { value: 1_900_000_000_000 };
    const { db } = makeStatefulDb([tgRow()]);
    const tg = makeTg(clock, { db });
    await tg.bot.init();
    await tg.bot.handleUpdate(groupMsg("/link", -1_000, 700));

    const dm = tg.calls.find(
      (c) => c.method === "sendMessage" && c.payload.chat_id === 700,
    );
    expect(dm).toBeDefined();
    expect(String(dm!.payload.text)).toMatch(/private chat/i);
    // Never posts a code to the group chat.
    expect(tg.calls.some((c) => c.payload.chat_id === -1_000)).toBe(false);
  });

  test("no wallet replies with /wallet guidance", async () => {
    const clock = { value: 1_900_000_000_000 };
    const { db } = makeStatefulDb([]);
    const tg = makeTg(clock, { db });
    await tg.bot.init();
    await tg.bot.handleUpdate(privateMsg("/link"));

    const reply = tg.calls.find(
      (c) => c.method === "sendMessage" && /\/wallet/i.test(String(c.payload.text)),
    );
    expect(reply).toBeDefined();
  });

  test("issues a code card; New Code rotates/revokes; Cancel deletes", async () => {
    const clock = { value: 1_900_000_000_000 };
    const store = new LinkCodeStore({ now: () => clock.value });
    const { db } = makeStatefulDb([tgRow()]);
    const tg = makeTg(clock, { db, linkCodes: store });
    await tg.bot.init();

    await tg.bot.handleUpdate(privateMsg("/link"));
    const card = tgMessages(tg.calls, "Your Discord link code").at(-1)!;
    expect(card).toBeDefined();
    const code1 = extractCode(String(card.payload.text));
    expect(store.peek(code1)?.tgUserId).toBe(700n);
    const buttons = inlineButtons(card).map((b) => b.callback_data);
    expect(buttons).toContain("x:link:new");
    expect(buttons).toContain("x:link:cancel");

    // Rotate.
    await tg.bot.handleUpdate(callbackMsg("x:link:new"));
    const card2 = tgMessages(tg.calls, "Your Discord link code").at(-1)!;
    const code2 = extractCode(String(card2.payload.text));
    expect(code2).not.toBe(code1);
    expect(store.peek(code1)).toBeNull();
    expect(store.peek(code2)?.tgUserId).toBe(700n);
    // Old card message deleted before resend.
    expect(
      tg.calls.some(
        (c) => c.method === "deleteMessage" && c.payload.message_id === 12,
      ),
    ).toBe(true);

    // Cancel deletes the latest card message.
    await tg.bot.handleUpdate(callbackMsg("x:link:cancel", 700, 700, 13));
    expect(
      tg.calls.some(
        (c) => c.method === "deleteMessage" && c.payload.message_id === 13,
      ),
    ).toBe(true);
  });

  test("New Code with a walletless row issues NO code and directs to /wallet", async () => {
    const clock = { value: 1_900_000_000_000 };
    const store = new LinkCodeStore({ now: () => clock.value });
    const { db } = makeStatefulDb([
      tgRow({
        discordId: null,
        walletPubkey: null,
        encSecretKeyB64: null,
        encIvB64: null,
        encAuthTagB64: null,
      }),
    ]);
    const tg = makeTg(clock, { db, linkCodes: store });
    await tg.bot.init();

    await tg.bot.handleUpdate(callbackMsg("x:link:new"));

    // No code minted for a walletless user.
    expect(store.size).toBe(0);
    // Directed to create/import a wallet instead.
    const guidance = tg.calls.find(
      (c) =>
        c.method === "sendMessage" && /Open \/wallet/i.test(String(c.payload.text)),
    );
    expect(guidance).toBeDefined();
    // Never sends a "Your Discord link code" card.
    expect(tgMessages(tg.calls, "Your Discord link code")).toEqual([]);
  });

  test("linked /link offers 2-step unlink that clears discord_id, keeps wallet", async () => {
    const clock = { value: 1_900_000_000_000 };
    const { db, rows } = makeStatefulDb([tgRow({ discordId: 111n })]);
    const store = new LinkCodeStore({ now: () => clock.value });
    const tg = makeTg(clock, { db, linkCodes: store });
    await tg.bot.init();

    await tg.bot.handleUpdate(privateMsg("/link"));
    const linkedCard = tgMessages(tg.calls, "Discord linked").at(-1)!;
    expect(linkedCard).toBeDefined();
    expect(inlineButtons(linkedCard).map((b) => b.callback_data)).toContain(
      "x:link:unlink",
    );

    await tg.bot.handleUpdate(callbackMsg("x:link:unlink"));
    const prompt = tgMessages(tg.calls, "Unlink Discord").at(-1)!;
    expect(prompt).toBeDefined();
    const confirm = inlineButtons(prompt).find((b) =>
      String(b.callback_data).startsWith("x:link:unlinkyes:"),
    );
    expect(confirm).toBeDefined();
    const nonce = String(confirm.callback_data).slice(
      "x:link:unlinkyes:".length,
    );

    await tg.bot.handleUpdate(
      callbackMsg(`x:link:unlinkyes:${nonce}`, 700, 700, 20),
    );
    expect(rows[0]!.discordId).toBeNull();
    expect(rows[0]!.walletPubkey).toBe(W1);
  });
});

// ---------------------------------------------------------------------------
// TG wallet address card — unconditional Discord cross-link blockquote
// ---------------------------------------------------------------------------

describe("TG wallet address card", () => {
  // Batch 1 §4.3 (intentional behavior change): BOTH linked and unlinked users
  // now receive the SAME unconditional /link blockquote directly after the full
  // address. The old linked-only "You can add funds..." funding subtitle was
  // retired, so these tests assert the shared copy rather than a conditional one.
  const UNCONDITIONAL_SUFFIX =
    "</code>\n\n<blockquote>Link your discord with /link for a cross-platform experience</blockquote>";

  test("unlinked wallet shows the unconditional /link blockquote", async () => {
    const clock = { value: 1_900_000_000_000 };
    const { db } = makeStatefulDb([tgRow({ discordId: null })]);
    const tg = makeTg(clock, { db });
    await tg.bot.init();
    await tg.bot.handleUpdate(privateMsg("/wallet"));

    const card = tgMessages(tg.calls, "Wallet address").at(-1)!;
    expect(card).toBeDefined();
    const text = String(card.payload.text);
    // Full untruncated address, no ellipsis.
    expect(text).toContain(`Wallet address\n<code>${W1}</code>`);
    expect(text).not.toContain("…");
    expect(text).toContain(UNCONDITIONAL_SUFFIX);
  });

  test("linked wallet shows the same unconditional /link blockquote", async () => {
    const clock = { value: 1_900_000_000_000 };
    const { db } = makeStatefulDb([tgRow({ discordId: 111n })]);
    const tg = makeTg(clock, { db });
    await tg.bot.init();
    await tg.bot.handleUpdate(privateMsg("/wallet"));

    const card = tgMessages(tg.calls, "Wallet address").at(-1)!;
    expect(card).toBeDefined();
    const text = String(card.payload.text);
    expect(text).toContain(`Wallet address\n<code>${W1}</code>`);
    expect(text).toContain(UNCONDITIONAL_SUFFIX);
    // The retired linked-only funding subtitle must not resurface.
    expect(text).not.toContain("You can add funds to your wallet address.");
  });

  test("post-generate wallet card carries the unconditional /link blockquote", async () => {
    const clock = { value: 1_900_000_000_000 };
    const { db } = makeStatefulDb([]);
    const tg = makeTg(clock, {
      db,
      provisionWallet: async () => ({ publicKey: W1 }),
    });
    await tg.bot.init();
    await tg.bot.handleUpdate(privateMsg("/start"));
    await tg.bot.handleUpdate(privateMsg("⚡ Generate New"));

    const card = tgMessages(tg.calls, "Wallet address").at(-1)!;
    expect(card).toBeDefined();
    expect(String(card.payload.text)).toContain(UNCONDITIONAL_SUFFIX);
  });

  test("post-import wallet card carries the unconditional /link blockquote", async () => {
    const clock = { value: 1_900_000_000_000 };
    const { db } = makeStatefulDb([]);
    const tg = makeTg(clock, {
      db,
      provisionWallet: async () => ({ publicKey: W1 }),
    });
    await tg.bot.init();
    await tg.bot.handleUpdate(privateMsg("/start"));
    await tg.bot.handleUpdate(privateMsg("🔑 Import Key"));
    await tg.bot.handleUpdate(privateMsg("[1,2,3]"));

    const card = tgMessages(tg.calls, "Wallet address").at(-1)!;
    expect(card).toBeDefined();
    expect(String(card.payload.text)).toContain(UNCONDITIONAL_SUFFIX);
  });
});

// ---------------------------------------------------------------------------
// Discord `/link` — happy path + fail-closed guards
// ---------------------------------------------------------------------------

describe("Discord /link — bind canonical Telegram row", () => {
  test("consumes a TG-issued code and binds the TG row (wallet reused)", async () => {
    const clock = { value: 1_900_000_000_000 };
    const store = new LinkCodeStore({ now: () => clock.value });
    const code = store.issue(700n);
    const { db, rows } = makeStatefulDb([tgRow()]);
    const notified: Array<[bigint, string]> = [];
    const { handle } = makeDiscord(clock, {
      db,
      linkCodes: store,
      notifyTelegramUser: (tgId: bigint, text: string) => {
        notified.push([tgId, text]);
      },
    });
    const interaction = makeInteraction({
      commandName: "link",
      options: makeOptions({ code }),
    });
    await handle.handlers.handleCommand(interaction as never);

    expect(rows[0]!.discordId).toBe(111n);
    expect(rows[0]!.walletPubkey).toBe(W1);
    expect(rows[0]!.tgId).toBe(700n);
    expect(lastContent(interaction)).toContain("Linked to Telegram");
    expect(lastContent(interaction)).toContain(W1);
    // Code spent.
    expect(store.peek(code)).toBeNull();
    // Best-effort TG DM fired.
    expect(notified).toHaveLength(1);
    expect(notified[0]![0]).toBe(700n);
    expect(notified[0]![1]).toMatch(/Discord linked/i);
  });

  test("invalid code is generic", async () => {
    const clock = { value: 1_900_000_000_000 };
    const { db, rows } = makeStatefulDb([tgRow()]);
    const { handle } = makeDiscord(clock, { db, linkCodes: new LinkCodeStore() });
    const interaction = makeInteraction({
      commandName: "link",
      options: makeOptions({ code: "WGN-XXXX-XXXX" }),
    });
    await handle.handlers.handleCommand(interaction as never);
    expect(lastContent(interaction)).toMatch(/Invalid or expired link code/i);
    expect(rows[0]!.discordId).toBeNull();
  });

  test("expired code is generic", async () => {
    const clock = { value: 1_900_000_000_000 };
    const store = new LinkCodeStore({ now: () => clock.value });
    const code = store.issue(700n);
    clock.value += 5 * 60_000; // exactly at TTL → expired
    const { db } = makeStatefulDb([tgRow()]);
    const { handle } = makeDiscord(clock, { db, linkCodes: store });
    const interaction = makeInteraction({
      commandName: "link",
      options: makeOptions({ code }),
    });
    await handle.handlers.handleCommand(interaction as never);
    expect(lastContent(interaction)).toMatch(/Invalid or expired link code/i);
  });

  test("code for a nonexistent Telegram user is generic", async () => {
    const clock = { value: 1_900_000_000_000 };
    const store = new LinkCodeStore({ now: () => clock.value });
    const code = store.issue(999n); // no matching row
    const { db } = makeStatefulDb([tgRow()]);
    const { handle } = makeDiscord(clock, { db, linkCodes: store });
    const interaction = makeInteraction({
      commandName: "link",
      options: makeOptions({ code }),
    });
    await handle.handlers.handleCommand(interaction as never);
    expect(lastContent(interaction)).toMatch(/Invalid or expired link code/i);
  });

  test("23505 race on bind → generic 'already linked', row not overwritten", async () => {
    const clock = { value: 1_900_000_000_000 };
    const store = new LinkCodeStore({ now: () => clock.value });
    const code = store.issue(700n);
    const { db, rows } = makeStatefulDb([tgRow()], { failBindCode: "23505" });
    const { handle } = makeDiscord(clock, { db, linkCodes: store });
    const interaction = makeInteraction({
      commandName: "link",
      options: makeOptions({ code }),
    });
    await handle.handlers.handleCommand(interaction as never);
    expect(lastContent(interaction)).toMatch(/already linked/i);
    expect(rows[0]!.discordId).toBeNull();
  });
});

describe("Discord /link — fail-closed guards", () => {
  test("a second Discord is blocked while the TG account is linked", async () => {
    const clock = { value: 1_900_000_000_000 };
    const store = new LinkCodeStore({ now: () => clock.value });
    const code = store.issue(700n);
    const { db, rows } = makeStatefulDb([
      tgRow({ discordId: 222n }), // already linked to another Discord
    ]);
    const { handle } = makeDiscord(clock, { db, linkCodes: store });
    const interaction = makeInteraction({
      commandName: "link",
      options: makeOptions({ code }), // caller is 111
    });
    await handle.handlers.handleCommand(interaction as never);
    expect(lastContent(interaction)).toMatch(/already linked to another Discord/i);
    expect(rows[0]!.discordId).toBe(222n);
  });

  test("an already-linked Discord cannot switch to a different TG account", async () => {
    const clock = { value: 1_900_000_000_000 };
    const store = new LinkCodeStore({ now: () => clock.value });
    const code = store.issue(800n);
    const { db, rows } = makeStatefulDb([
      tgRow({ id: "uA", tgId: 700n, discordId: 111n, walletPubkey: W1 }),
      tgRow({ id: "uB", tgId: 800n, discordId: null, walletPubkey: W2 }),
    ]);
    const { handle } = makeDiscord(clock, { db, linkCodes: store });
    const interaction = makeInteraction({
      commandName: "link",
      options: makeOptions({ code }), // caller 111 is already linked to 700
    });
    await handle.handlers.handleCommand(interaction as never);
    // Explicit already-linked guard — no rebind on either row.
    expect(lastContent(interaction)).toMatch(
      /already linked to a Telegram account\. Unlink it first/i,
    );
    expect(lastContent(interaction)).not.toMatch(/standalone Discord wallet/i);
    expect(rows[0]!.discordId).toBe(111n);
    expect(rows[1]!.discordId).toBeNull();
  });

  test("explicit already-linked guard is distinct from the standalone-wallet guard", async () => {
    const clock = { value: 1_900_000_000_000 };
    const linkedStore = new LinkCodeStore({ now: () => clock.value });
    const linkedCode = linkedStore.issue(800n);
    const linkedDb = makeStatefulDb([
      tgRow({ id: "uA", tgId: 700n, discordId: 111n, walletPubkey: W1 }),
      tgRow({ id: "uB", tgId: 800n, discordId: null, walletPubkey: W2 }),
    ]);
    const linked = makeDiscord(clock, { db: linkedDb.db, linkCodes: linkedStore });
    const linkedInteraction = makeInteraction({
      commandName: "link",
      options: makeOptions({ code: linkedCode }),
    });
    await linked.handle.handlers.handleCommand(linkedInteraction as never);
    const alreadyLinkedMsg = lastContent(linkedInteraction);

    const standaloneStore = new LinkCodeStore({ now: () => clock.value });
    const standaloneCode = standaloneStore.issue(700n);
    const standaloneDb = makeStatefulDb([
      dcRow(), // genuine standalone Discord row with keys
      tgRow(),
    ]);
    const standalone = makeDiscord(clock, {
      db: standaloneDb.db,
      linkCodes: standaloneStore,
    });
    const standaloneInteraction = makeInteraction({
      commandName: "link",
      options: makeOptions({ code: standaloneCode }),
    });
    await standalone.handle.handlers.handleCommand(standaloneInteraction as never);
    const standaloneMsg = lastContent(standaloneInteraction);

    expect(alreadyLinkedMsg).toMatch(/already linked to a Telegram account/i);
    expect(standaloneMsg).toMatch(/standalone Discord wallet/i);
    expect(alreadyLinkedMsg).not.toMatch(/standalone Discord wallet/i);
    expect(standaloneMsg).not.toMatch(/already linked to a Telegram account/i);
    expect(alreadyLinkedMsg).not.toBe(standaloneMsg);
  });

  test("explicit already-linked guard fires even for a keyless linked row", async () => {
    // Proves the guard no longer depends on the hasKeys fallback: a linked-but-
    // keyless caller row is still blocked explicitly and must not be detached.
    const clock = { value: 1_900_000_000_000 };
    const store = new LinkCodeStore({ now: () => clock.value });
    const code = store.issue(800n);
    const { db, rows } = makeStatefulDb([
      tgRow({
        id: "uA",
        tgId: 700n,
        discordId: 111n,
        walletPubkey: null,
        encSecretKeyB64: null,
        encIvB64: null,
        encAuthTagB64: null,
      }),
      tgRow({ id: "uB", tgId: 800n, discordId: null, walletPubkey: W2 }),
    ]);
    const { handle } = makeDiscord(clock, { db, linkCodes: store });
    const interaction = makeInteraction({
      commandName: "link",
      options: makeOptions({ code }),
    });
    await handle.handlers.handleCommand(interaction as never);
    expect(lastContent(interaction)).toMatch(
      /already linked to a Telegram account/i,
    );
    expect(rows[0]!.discordId).toBe(111n);
    expect(rows[1]!.discordId).toBeNull();
  });

  test("a standalone Discord row WITH keys is blocked, not overwritten", async () => {
    const clock = { value: 1_900_000_000_000 };
    const store = new LinkCodeStore({ now: () => clock.value });
    const code = store.issue(700n);
    const { db, rows } = makeStatefulDb([
      dcRow(), // u-dc: discord 111, own wallet WD + keys
      tgRow(), // u-tg: tg 700, canonical wallet W1
    ]);
    const { handle } = makeDiscord(clock, { db, linkCodes: store });
    const interaction = makeInteraction({
      commandName: "link",
      options: makeOptions({ code }),
    });
    await handle.handlers.handleCommand(interaction as never);
    expect(lastContent(interaction)).toMatch(/Export and delete it first/i);
    // Neither row mutated; standalone wallet preserved.
    expect(rows[0]!.discordId).toBe(111n);
    expect(rows[0]!.walletPubkey).toBe(WD);
    expect(rows[1]!.discordId).toBeNull();
  });

  test("a standalone Discord row WITHOUT a wallet is detached; link proceeds", async () => {
    const clock = { value: 1_900_000_000_000 };
    const store = new LinkCodeStore({ now: () => clock.value });
    const code = store.issue(700n);
    const { db, rows } = makeStatefulDb([
      dcRow({
        id: "u-empty",
        walletPubkey: null,
        encSecretKeyB64: null,
        encIvB64: null,
        encAuthTagB64: null,
      }),
      tgRow(),
    ]);
    const { handle } = makeDiscord(clock, { db, linkCodes: store });
    const interaction = makeInteraction({
      commandName: "link",
      options: makeOptions({ code }),
    });
    await handle.handlers.handleCommand(interaction as never);
    expect(lastContent(interaction)).toContain("Linked to Telegram");
    expect(rows[0]!.discordId).toBeNull(); // detached, row kept (history preserved)
    expect(rows[0]!.id).toBe("u-empty");
    expect(rows[1]!.discordId).toBe(111n); // canonical TG row bound
    expect(rows[1]!.walletPubkey).toBe(W1);
  });

  test("notifyTelegramUser failure is swallowed; link still succeeds", async () => {
    const clock = { value: 1_900_000_000_000 };
    const store = new LinkCodeStore({ now: () => clock.value });
    const code = store.issue(700n);
    const { db, rows } = makeStatefulDb([tgRow()]);
    const { handle } = makeDiscord(clock, {
      db,
      linkCodes: store,
      notifyTelegramUser: () => {
        throw new Error("telegram down");
      },
    });
    const interaction = makeInteraction({
      commandName: "link",
      options: makeOptions({ code }),
    });
    await handle.handlers.handleCommand(interaction as never);
    expect(lastContent(interaction)).toContain("Linked to Telegram");
    expect(rows[0]!.discordId).toBe(111n);
  });

  test("transaction rolls back the detach when the bind fails (23505)", async () => {
    const clock = { value: 1_900_000_000_000 };
    const store = new LinkCodeStore({ now: () => clock.value });
    const code = store.issue(700n);
    const state = makeStatefulDb(
      [
        dcRow({
          id: "u-empty",
          walletPubkey: null,
          encSecretKeyB64: null,
          encIvB64: null,
          encAuthTagB64: null,
        }),
        tgRow(),
      ],
      { transaction: true, failBindCode: "23505" },
    );
    // Prove the transactional branch is the one exercised.
    const originalTxn = state.db.transaction;
    let txnCalls = 0;
    state.db.transaction = async (fn: (tx: unknown) => Promise<unknown>) => {
      txnCalls += 1;
      return originalTxn(fn);
    };

    const { handle } = makeDiscord(clock, {
      db: state.db,
      linkCodes: store,
    });
    const interaction = makeInteraction({
      commandName: "link",
      options: makeOptions({ code }),
    });
    await handle.handlers.handleCommand(interaction as never);

    expect(txnCalls).toBe(1);
    expect(lastContent(interaction)).toMatch(/already linked/i);
    // Detach rolled back: the walletless standalone row keeps its discord_id.
    expect(state.rows[0]!.discordId).toBe(111n);
    // Bind rolled back: canonical TG row unchanged.
    expect(state.rows[1]!.discordId).toBeNull();
    expect(state.rows[1]!.walletPubkey).toBe(W1);
  });

  test("transaction commits both detach and bind on success", async () => {
    const clock = { value: 1_900_000_000_000 };
    const store = new LinkCodeStore({ now: () => clock.value });
    const code = store.issue(700n);
    const state = makeStatefulDb(
      [
        dcRow({
          id: "u-empty",
          walletPubkey: null,
          encSecretKeyB64: null,
          encIvB64: null,
          encAuthTagB64: null,
        }),
        tgRow(),
      ],
      { transaction: true },
    );
    const originalTxn = state.db.transaction;
    let txnCalls = 0;
    state.db.transaction = async (fn: (tx: unknown) => Promise<unknown>) => {
      txnCalls += 1;
      return originalTxn(fn);
    };

    const { handle } = makeDiscord(clock, {
      db: state.db,
      linkCodes: store,
    });
    const interaction = makeInteraction({
      commandName: "link",
      options: makeOptions({ code }),
    });
    await handle.handlers.handleCommand(interaction as never);

    expect(txnCalls).toBe(1);
    expect(lastContent(interaction)).toContain("Linked to Telegram");
    expect(state.rows[0]!.discordId).toBeNull(); // detached, row kept
    expect(state.rows[1]!.discordId).toBe(111n); // bound
    expect(state.rows[1]!.walletPubkey).toBe(W1);
  });
});

// ---------------------------------------------------------------------------
// Discord /link — no-code status / unlink / instructions
// ---------------------------------------------------------------------------

describe("Discord /link — status and unlink (no code)", () => {
  test("shows linked status + shared wallet + Unlink button", async () => {
    const clock = { value: 1_900_000_000_000 };
    const { db } = makeStatefulDb([tgRow({ discordId: 111n })]);
    const { handle } = makeDiscord(clock, { db });
    const interaction = makeInteraction({
      commandName: "link",
      options: makeOptions(),
    });
    await handle.handlers.handleCommand(interaction as never);
    expect(lastContent(interaction)).toContain("Linked to Telegram");
    expect(lastContent(interaction)).toContain(W1);
    expect(componentsJson(interaction.editReplyCalls.at(-1))).toContain(
      "d:link:unlink",
    );
  });

  test("unlinked shows two-step instructions", async () => {
    const clock = { value: 1_900_000_000_000 };
    const { db } = makeStatefulDb([]);
    const { handle } = makeDiscord(clock, { db });
    const interaction = makeInteraction({
      commandName: "link",
      options: makeOptions(),
    });
    await handle.handlers.handleCommand(interaction as never);
    expect(lastContent(interaction)).toMatch(/\/link code:CODE/i);
  });

  test("2-step unlink clears discord_id on the canonical row, keeps wallet", async () => {
    const clock = { value: 1_900_000_000_000 };
    const { db, rows } = makeStatefulDb([tgRow({ discordId: 111n })]);
    const { handle } = makeDiscord(clock, { db });

    const promptInteraction = makeInteraction({ customId: "d:link:unlink" });
    await handle.handlers.handleButton(promptInteraction as never);
    const prompt = promptInteraction.editReplyCalls.at(-1);
    expect(String(prompt?.content)).toMatch(/Unlink Discord/i);
    const nonce = /d:link:unlinkyes:([^"\\]+)/.exec(componentsJson(prompt))?.[1];
    expect(nonce).toBeDefined();

    const confirmInteraction = makeInteraction({
      customId: `d:link:unlinkyes:${nonce}`,
    });
    await handle.handlers.handleButton(confirmInteraction as never);
    expect(rows[0]!.discordId).toBeNull();
    expect(rows[0]!.walletPubkey).toBe(W1);
    expect(String(confirmInteraction.editReplyCalls.at(-1)?.content)).toMatch(
      /unlinked/i,
    );
  });
});

// ---------------------------------------------------------------------------
// Discord linked-wallet safety
// ---------------------------------------------------------------------------

describe("Discord linked-wallet safety", () => {
  test("/wallet shows '🔗 Linked to Telegram' with the shared address", async () => {
    const clock = { value: 1_900_000_000_000 };
    const { db } = makeStatefulDb([tgRow({ discordId: 111n })]);
    const { handle } = makeDiscord(clock, { db });
    const interaction = makeInteraction({
      commandName: "wallet",
      options: makeOptions(),
    });
    await handle.handlers.handleCommand(interaction as never);
    const content = lastContent(interaction);
    expect(content).toContain("🔗 Linked to Telegram");
    expect(content).toContain(W1);
  });

  test("buildWalletMenu marks linked state and exposes :linked customId", () => {
    const linked = buildWalletMenu(true, true).toJSON() as any;
    expect(linked.components[0].custom_id).toBe("d:wallet:menu:linked");
    const opts = linked.components[0].options as Array<{
      value: string;
      description?: string;
    }>;
    const byValue = new Map(opts.map((o) => [o.value, o.description ?? ""]));
    expect(byValue.get("generate")).toMatch(/Linked to Telegram/i);
    expect(byValue.get("import")).toMatch(/Linked to Telegram/i);
    expect(byValue.get("delete")).toMatch(/Linked to Telegram/i);

    const plain = buildWalletMenu(true, false).toJSON() as any;
    expect(plain.components[0].custom_id).toBe("d:wallet:menu");
  });

  test("Generate button is blocked for a linked wallet", async () => {
    const clock = { value: 1_900_000_000_000 };
    const { db } = makeStatefulDb([tgRow({ discordId: 111n })]);
    const { handle, deps } = makeDiscord(clock, { db });
    const provisioned: unknown[] = [];
    deps.provisionWallet = async (p: unknown) => {
      provisioned.push(p);
      return { publicKey: W1 };
    };
    const interaction = makeInteraction({ customId: "d:wallet:generate" });
    await handle.handlers.handleButton(interaction as never);
    expect(lastContent(interaction)).toMatch(/Unavailable while linked to Telegram/i);
    expect(provisioned).toEqual([]);
  });

  test("menu Generate/Import are blocked for a linked wallet", async () => {
    const clock = { value: 1_900_000_000_000 };
    const { db } = makeStatefulDb([tgRow({ discordId: 111n })]);
    const { handle: genHandle } = makeDiscord(clock, { db });
    const gen = makeInteraction({
      customId: "d:wallet:menu:linked",
      values: ["generate"],
    });
    await genHandle.handlers.handleSelectMenu(gen as never);
    expect(lastContent(gen)).toMatch(/Linked to Telegram.*before creating a wallet/i);

    const { handle: impHandle } = makeDiscord(clock, { db });
    const imp = makeInteraction({
      customId: "d:wallet:menu:linked",
      values: ["import"],
    });
    await impHandle.handlers.handleSelectMenu(imp as never);
    expect(lastContent(imp)).toMatch(/Linked to Telegram.*before importing a wallet/i);
    expect(imp.showModalCalls).toEqual([]);
  });

  test("Delete selection + confirm cannot delete the canonical row", async () => {
    const clock = { value: 1_900_000_000_000 };
    const { db, rows } = makeStatefulDb([tgRow({ discordId: 111n })]);
    const deleted: unknown[] = [];

    // Menu selection.
    const { handle: menuHandle, deps: menuDeps } = makeDiscord(clock, { db });
    menuDeps.deleteWallet = async (p: unknown) => {
      deleted.push(p);
      return { deleted: true };
    };
    const menu = makeInteraction({
      customId: "d:wallet:menu:linked",
      values: ["delete"],
    });
    await menuHandle.handlers.handleSelectMenu(menu as never);
    expect(lastContent(menu)).toMatch(/linked to Telegram.*before deleting/i);

    // Direct delete button.
    const { handle: delHandle, deps: delDeps } = makeDiscord(clock, { db });
    delDeps.deleteWallet = async (p: unknown) => {
      deleted.push(p);
      return { deleted: true };
    };
    const del = makeInteraction({ customId: "d:wallet:delete" });
    await delHandle.handlers.handleButton(del as never);
    expect(lastContent(del)).toMatch(/linked to Telegram.*Unlink first/is);

    // Hard delete-confirm guard (before nonce consumption).
    const { handle: yesHandle, deps: yesDeps } = makeDiscord(clock, { db });
    yesDeps.deleteWallet = async (p: unknown) => {
      deleted.push(p);
      return { deleted: true };
    };
    const yes = makeInteraction({ customId: "d:wallet:deleteyes:any-nonce" });
    await yesHandle.handlers.handleButton(yes as never);
    expect(lastContent(yes)).toMatch(/linked to Telegram.*before deleting/i);

    expect(deleted).toEqual([]);
    expect(rows[0]!.walletPubkey).toBe(W1);
  });
});

// ---------------------------------------------------------------------------
// Cross-platform shared resolution (one canonical row + one shared store)
// ---------------------------------------------------------------------------

describe("cross-platform shared wallet / cap / portfolio", () => {
  test("TG-issued code binds Discord; both identities resolve one row", async () => {
    const clock = { value: 1_900_000_000_000 };
    const store = new LinkCodeStore({ now: () => clock.value });
    const { db, rows } = makeStatefulDb([tgRow()]);

    // --- Telegram issues the code (real handler, shared store) ---------------
    const tg = makeTg(clock, { db, linkCodes: store });
    await tg.bot.init();
    await tg.bot.handleUpdate(privateMsg("/link"));
    const tgCard = tgMessages(tg.calls, "Your Discord link code").at(-1)!;
    const code = extractCode(String(tgCard.payload.text));

    // --- Discord consumes it ------------------------------------------------
    const { handle } = makeDiscord(clock, { db, linkCodes: store });
    const linkInteraction = makeInteraction({
      commandName: "link",
      options: makeOptions({ code }),
    });
    await handle.handlers.handleCommand(linkInteraction as never);
    expect(lastContent(linkInteraction)).toContain("Linked to Telegram");

    // One canonical row, both identities resolve it.
    const canonical = rows[0]!;
    expect(canonical.discordId).toBe(111n);
    const viaTg = await getUserByPlatformIdentity(db, {
      platform: "TELEGRAM",
      platformUserId: 700n,
    });
    const viaDc = await getUserByPlatformIdentity(db, {
      platform: "DISCORD",
      platformUserId: 111n,
    });
    expect(viaTg?.id).toBe(viaDc?.id);
    expect(viaTg?.walletPubkey).toBe(W1);
    expect(viaDc?.walletPubkey).toBe(W1);

    // --- /cap from Discord updates the shared row ---------------------------
    const dcCap = makeInteraction({
      commandName: "cap",
      options: makeOptions({ usd: "33" }),
    });
    await handle.handlers.handleCommand(dcCap as never);
    expect(canonical.maxTxUsdcE6).toBe(33_000_000n);

    // --- /cap from Telegram updates the same row ----------------------------
    await tg.bot.handleUpdate(privateMsg("/cap 44"));
    expect(canonical.maxTxUsdcE6).toBe(44_000_000n);
    const bothSee = await getUserByPlatformIdentity(db, {
      platform: "DISCORD",
      platformUserId: 111n,
    });
    expect(bothSee?.maxTxUsdcE6).toBe(44_000_000n);

    // --- /portfolio from both platforms resolves the same wallet ------------
    const walletsSeen: string[] = [];
    const balancesSpy = async (pubkey: string) => {
      walletsSeen.push(pubkey);
      return { usdcE6: 1_000_000n, lamports: 0n };
    };
    // Rebuild both bots sharing the spy so each portfolio call is observed.
    const tg2 = makeTg(clock, { db, linkCodes: store, loadWalletBalances: balancesSpy });
    await tg2.bot.init();
    await tg2.bot.handleUpdate(privateMsg("/portfolio"));
    const dc2 = makeDiscord(clock, {
      db,
      linkCodes: store,
      loadWalletBalances: balancesSpy,
    });
    const pf = makeInteraction({ commandName: "portfolio", options: makeOptions() });
    await dc2.handle.handlers.handleCommand(pf as never);

    expect(walletsSeen.length).toBeGreaterThanOrEqual(2);
    expect(new Set(walletsSeen)).toEqual(new Set([W1]));
  });

  test("after unlink, a different Discord account can re-link", async () => {
    const clock = { value: 1_900_000_000_000 };
    const store = new LinkCodeStore({ now: () => clock.value });
    const { db, rows } = makeStatefulDb([tgRow({ discordId: 111n })]);
    const { handle } = makeDiscord(clock, { db, linkCodes: store });

    // D1 (111) unlinks via the 2-step flow.
    const prompt = makeInteraction({ customId: "d:link:unlink" });
    await handle.handlers.handleButton(prompt as never);
    const nonce = /d:link:unlinkyes:([^"\\]+)/.exec(
      componentsJson(prompt.editReplyCalls.at(-1)),
    )?.[1];
    const confirm = makeInteraction({ customId: `d:link:unlinkyes:${nonce}` });
    await handle.handlers.handleButton(confirm as never);
    expect(rows[0]!.discordId).toBeNull();
    expect(rows[0]!.walletPubkey).toBe(W1);

    // D2 (222) consumes a fresh TG-issued code.
    const code = store.issue(700n);
    const relink = makeInteraction({
      user: { id: "222", username: "carol" },
      commandName: "link",
      options: makeOptions({ code }),
    });
    await handle.handlers.handleCommand(relink as never);
    expect(rows[0]!.discordId).toBe(222n);
    expect(rows[0]!.walletPubkey).toBe(W1);
    expect(lastContent(relink)).toContain("Linked to Telegram");
  });
});

// ---------------------------------------------------------------------------
// Logging hygiene + help parity
// ---------------------------------------------------------------------------

describe("TG /link — never logs the issued code", () => {
  test("the issued code appears only in the Telegram message, never in logs", async () => {
    const clock = { value: 1_900_000_000_000 };
    const store = new LinkCodeStore({ now: () => clock.value });
    const lines: string[] = [];
    const push = (...args: unknown[]) =>
      lines.push(args.map((a) => String(a)).join(" "));
    const logger = { debug: push, info: push, warn: push, error: push };
    const { db } = makeStatefulDb([tgRow()]);
    const tg = makeTg(clock, { db, linkCodes: store, logger });
    await tg.bot.init();
    await tg.bot.handleUpdate(privateMsg("/link"));

    const card = tgMessages(tg.calls, "Your Discord link code").at(-1)!;
    const code = extractCode(String(card.payload.text));
    expect(lines.join("\n")).not.toContain(code);
  });
});

describe("help parity — /link documented on both platforms", () => {
  test("both help texts include a /link line", async () => {
    const dc = await Bun.file(`${import.meta.dir}/../src/bots/discord.ts`).text();
    const tg = await Bun.file(`${import.meta.dir}/../src/bots/telegram.ts`).text();
    expect(dc).toContain("/link [code] — link your Telegram account");
    expect(tg).toContain("/link — link your Discord account");
  });
});

// ---------------------------------------------------------------------------
// Unlink nonce hygiene — sweep on issue
// ---------------------------------------------------------------------------
//
// The unlink confirmation nonce maps are private to each bot closure, so the
// "expired entries are removed from the bounded map" property is not observable
// through the public interface (an expired-but-present nonce is already rejected
// on consume). We therefore cover the user-facing consequence behaviorally AND
// lock the sweep implementation statically.

describe("unlink nonce sweep on issue", () => {
  test("Telegram: an expired unlink nonce is rejected; a later issue still works", async () => {
    const clock = { value: 1_900_000_000_000 };
    const { db, rows } = makeStatefulDb([tgRow({ discordId: 111n })]);
    const tg = makeTg(clock, { db });
    await tg.bot.init();

    await tg.bot.handleUpdate(privateMsg("/link"));
    await tg.bot.handleUpdate(callbackMsg("x:link:unlink")); // nonce1
    const prompt1 = tgMessages(tg.calls, "Unlink Discord").at(-1)!;
    const nonce1 = String(
      inlineButtons(prompt1).find((b) =>
        String(b.callback_data).startsWith("x:link:unlinkyes:"),
      ).callback_data,
    ).slice("x:link:unlinkyes:".length);

    clock.value += 60_000; // past 60s TTL
    await tg.bot.handleUpdate(callbackMsg("x:link:unlink")); // issues nonce2 (sweeps nonce1)
    const prompt2 = tgMessages(tg.calls, "Unlink Discord").at(-1)!;
    const nonce2 = String(
      inlineButtons(prompt2).find((b) =>
        String(b.callback_data).startsWith("x:link:unlinkyes:"),
      ).callback_data,
    ).slice("x:link:unlinkyes:".length);
    expect(nonce2).not.toBe(nonce1);

    // Expired nonce1 is rejected.
    await tg.bot.handleUpdate(callbackMsg(`x:link:unlinkyes:${nonce1}`));
    expect(
      tgMessages(tg.calls, "This confirmation expired"),
    ).not.toEqual([]);
    expect(rows[0]!.discordId).toBe(111n);

    // Fresh nonce2 still unlinks.
    await tg.bot.handleUpdate(callbackMsg(`x:link:unlinkyes:${nonce2}`));
    expect(rows[0]!.discordId).toBeNull();
  });

  test("Discord: an expired unlink nonce is rejected; a later issue still works", async () => {
    const clock = { value: 1_900_000_000_000 };
    const { db, rows } = makeStatefulDb([tgRow({ discordId: 111n })]);
    const { handle } = makeDiscord(clock, { db });

    const prompt1 = makeInteraction({ customId: "d:link:unlink" });
    await handle.handlers.handleButton(prompt1 as never);
    const nonce1 = /d:link:unlinkyes:([^"\\]+)/.exec(
      componentsJson(prompt1.editReplyCalls.at(-1)),
    )?.[1]!;

    clock.value += 60_000; // past 60s TTL
    const prompt2 = makeInteraction({ customId: "d:link:unlink" });
    await handle.handlers.handleButton(prompt2 as never); // issues nonce2 (sweeps nonce1)
    const nonce2 = /d:link:unlinkyes:([^"\\]+)/.exec(
      componentsJson(prompt2.editReplyCalls.at(-1)),
    )?.[1]!;
    expect(nonce2).not.toBe(nonce1);

    const stale = makeInteraction({ customId: `d:link:unlinkyes:${nonce1}` });
    await handle.handlers.handleButton(stale as never);
    expect(String(stale.editReplyCalls.at(-1)?.content)).toMatch(
      /This confirmation expired/i,
    );
    expect(rows[0]!.discordId).toBe(111n);

    const fresh = makeInteraction({ customId: `d:link:unlinkyes:${nonce2}` });
    await handle.handlers.handleButton(fresh as never);
    expect(rows[0]!.discordId).toBeNull();
  });

  test("both bots sweep expired entries inside their issue* routines (static)", async () => {
    const tg = await Bun.file(`${import.meta.dir}/../src/bots/telegram.ts`).text();
    const dc = await Bun.file(`${import.meta.dir}/../src/bots/discord.ts`).text();
    // The sweep loop appears only in the issue* functions, keyed off nowMs.
    expect(tg).toContain("of linkUnlinkNonces");
    expect(tg).toContain(
      "if (nowMs >= entry.expiresAtMs) linkUnlinkNonces.delete(key);",
    );
    expect(dc).toContain("of discordUnlinkNonces");
    expect(dc).toContain(
      "if (nowMs >= entry.expiresAtMs) discordUnlinkNonces.delete(key);",
    );
  });
});
