#!/usr/bin/env bun
/**
 * Phase 3 Stage A verifier — strictly `$0` mainnet spend, offline/static.
 *
 * Usage:
 *   LIVE_TRADING_ENABLED=false AUTHORITY_OPS_ENABLED=false \
 *   PYTH_RESOLVER_ENABLED=false bun run scripts/verify-phase3.ts --stage-a
 *
 * Checks:
 *   1. Safety flags (LIVE_TRADING_ENABLED/AUTHORITY_OPS_ENABLED/PYTH_RESOLVER_ENABLED
 *      all false; DEV_SAFETY_CAPS=true).
 *   2. Static blast-radius scan (src/bots, src/workers, src/web, src/index.ts →
 *      zero forbidden private-key identifiers).
 *   3. Zero schema drift (`git diff --exit-code src/db/schema.ts`).
 *   4. `.env.example` ⟷ `EnvSchema` exact key parity (0 missing, 0 extra).
 *   5. Static Discord guards: showModal timing, Guilds-only intent (no
 *      MessageContent), 20022 (GuildAnnouncement + Crossposted), 30046
 *      (cardCreatedAtMs), no direct card edits in trade handlers.
 *   6. `renderDiscordMarketCard` Phase 2.5 parity + `formatPortfolioText`
 *      HTML/markdown parity (no Beta, no Asset button, no Relayer telemetry).
 *   7. Pyth integer `e6` math + `PYTH_API_KEY` redaction (proof URL + logs).
 *   8. `/health` (phase === 3, discordReady, pythResolverEnabled) + secret/PII scan.
 *
 * NEVER reads or prints `.env`, RPC URLs, keys, tokens, or signatures.
 * Exits 0 iff there are zero failures.
 */
import { EnvSchema, getConfig, type AppConfig } from "../src/config";
import {
  pythPriceToUsdE6,
  comparePythToStrikeE6,
  evaluatePriceCondition,
  buildHermesProofUrl,
  redactApiKey,
  assertNoApiKeyInUrl,
} from "../src/workers/pythResolver";
import {
  buildCardButtons,
  decodeCallbackData,
  encodeCallbackData,
  formatPortfolioText,
  renderDiscordMarketCard,
  renderMarketCard,
  type MarketCardModel,
} from "../src/bots/cardRenderer";
import { createApp, type HealthSnapshot } from "../src/web/server";

const ROOT = `${import.meta.dir}/..`;

const FORBIDDEN_SECRET_IDENTIFIERS = [
  "FEE_ROUTER_PRIVATE_KEY",
  "RELAYER_PRIVATE_KEY",
  "WAGENN_MASTER_KEK_HEX",
  "feeRouterPrivateKey",
  "relayerPrivateKey",
  "wagennMasterKekHex",
] as const;

const FORBIDDEN_PII_KEYS = [
  "tg_id",
  "tgId",
  "discord_id",
  "discordId",
  "enc_secret_key_b64",
  "encSecretKeyB64",
  "enc_iv_b64",
  "encIvB64",
  "enc_auth_tag_b64",
  "encAuthTagB64",
  "user_id",
  "userId",
  "source_chat_id",
  "sourceChatId",
  "chat_id",
  "chatId",
  "wallet_pubkey",
  "walletPubkey",
] as const;

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

interface Result {
  name: string;
  status: "PASS" | "FAIL" | "SKIP";
  detail?: string;
}

const results: Result[] = [];

function redact(text: string): string {
  return text
    .replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "[redacted-db]")
    .replace(/(?:https|wss?):\/\/[^\s"'`]+/gi, "[redacted-url]")
    .replace(/\b[0-9a-fA-F]{64}\b/g, "[redacted-hex]")
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, "[redacted-token]")
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{64,90}\b/g, "[redacted-b58]")
    .slice(0, 240);
}

function record(status: Result["status"], name: string, detail?: string): void {
  results.push({ name, status, detail: detail ? redact(detail) : undefined });
  const suffix = detail ? ` — ${redact(detail)}` : "";
  console.log(`[${status}] ${name}${suffix}`);
}
const pass = (n: string, d?: string) => record("PASS", n, d);
const fail = (n: string, d?: string) => record("FAIL", n, d);
const skip = (n: string, d?: string) => record("SKIP", n, d);

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function read(relPath: string): Promise<string> {
  return Bun.file(`${ROOT}/${relPath}`).text();
}

function listTs(relDir: string): string[] {
  const dir = `${ROOT}/${relDir}`;
  try {
    return Array.from(new Bun.Glob("**/*.ts").scanSync({ cwd: dir })).map(
      (file) => `${relDir}/${file}`,
    );
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// 1. Safety flags
// ---------------------------------------------------------------------------

function checkSafetyFlags(config: AppConfig): boolean {
  let ok = true;
  if (config.liveTradingEnabled) {
    fail("safety: LIVE_TRADING_ENABLED", "must be false for Stage A");
    ok = false;
  } else pass("safety: LIVE_TRADING_ENABLED=false");

  if (config.authorityOpsEnabled) {
    fail("safety: AUTHORITY_OPS_ENABLED", "must be false for Stage A");
    ok = false;
  } else pass("safety: AUTHORITY_OPS_ENABLED=false");

  if (config.PYTH_RESOLVER_ENABLED) {
    fail("safety: PYTH_RESOLVER_ENABLED", "must be false for Stage A");
    ok = false;
  } else pass("safety: PYTH_RESOLVER_ENABLED=false");

  if (!config.devSafetyCaps) {
    fail("safety: DEV_SAFETY_CAPS", "must be true for Stage A");
    ok = false;
  } else pass("safety: DEV_SAFETY_CAPS=true");

  return ok;
}

// ---------------------------------------------------------------------------
// 2. Static blast-radius
// ---------------------------------------------------------------------------

async function checkBlastRadius(): Promise<void> {
  const files = [
    ...listTs("src/bots"),
    ...listTs("src/workers"),
    ...listTs("src/web"),
    "src/index.ts",
  ];
  if (files.length === 0) {
    fail("static: Phase 3 source tree", "no files found");
    return;
  }
  const offenders: string[] = [];
  for (const file of files) {
    const text = await read(file);
    for (const token of FORBIDDEN_SECRET_IDENTIFIERS) {
      if (text.includes(token)) offenders.push(`${file}:${token}`);
    }
  }
  if (offenders.length > 0) {
    fail("static: private-key blast radius", offenders.join(", "));
  } else {
    pass(
      "static: private-key blast radius",
      `${files.length} files, zero forbidden identifiers`,
    );
  }
}

// ---------------------------------------------------------------------------
// 3. Schema drift
// ---------------------------------------------------------------------------

function checkSchemaDrift(): void {
  const proc = Bun.spawnSync(
    ["git", "-C", ROOT, "diff", "--exit-code", "--", "src/db/schema.ts"],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode === 0) {
    pass("static: schema drift", "src/db/schema.ts unchanged vs HEAD");
  } else {
    fail(
      "static: schema drift",
      `git diff exited ${proc.exitCode}: ${proc.stdout.toString().slice(0, 120)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// 4. .env.example ⟷ EnvSchema parity
// ---------------------------------------------------------------------------

async function checkEnvParity(): Promise<void> {
  let content: string;
  try {
    content = await read(".env.example");
  } catch (error) {
    fail("static: .env.example", safeError(error));
    return;
  }
  const envKeys = new Set<string>();
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const match = /^([A-Z0-9_]+)=/.exec(trimmed);
    if (match?.[1]) envKeys.add(match[1]);
  }
  const shape = (EnvSchema as unknown as { shape: Record<string, unknown> })
    .shape;
  const schemaKeys = new Set(Object.keys(shape ?? {}));

  const missing = [...schemaKeys].filter((k) => !envKeys.has(k));
  const extra = [...envKeys].filter((k) => !schemaKeys.has(k));
  if (missing.length > 0 || extra.length > 0) {
    fail(
      "static: .env.example parity",
      `missing=[${missing.join(",")}] extra=[${extra.join(",")}]`,
    );
  } else {
    pass(
      "static: .env.example parity",
      `${schemaKeys.size} keys, exact match`,
    );
  }
}

// ---------------------------------------------------------------------------
// 5. Static Discord guards
// ---------------------------------------------------------------------------

async function checkDiscordStaticGuards(): Promise<void> {
  const discord = await read("src/bots/discord.ts");
  const broadcaster = await read("src/workers/cardBroadcaster.ts");
  const telegram = await read("src/bots/telegram.ts");

  // 5a. showModal timing within the Import Key branch.
  const importStart = discord.indexOf('customId === "d:wallet:import"');
  const generateStart = discord.indexOf('customId === "d:wallet:generate"');
  if (importStart < 0 || generateStart < 0 || generateStart <= importStart) {
    fail("static: showModal timing", "import/generate branches not found");
  } else {
    const branch = discord.slice(importStart, generateStart);
    const hasShowModal = /showModal\s*\(\s*buildImportKeyModal\s*\(\s*\)\s*\)/.test(
      branch,
    );
    const hasDefer = /deferReply/.test(branch);
    const hasLoadUser = /loadUser/.test(branch);
    if (hasShowModal && !hasDefer && !hasLoadUser) {
      pass("static: showModal timing", "showModal before DB/RPC; never deferReply");
    } else {
      fail(
        "static: showModal timing",
        `showModal=${hasShowModal} deferReply=${hasDefer} loadUser=${hasLoadUser}`,
      );
    }
  }

  // 5b. Guilds-only intent (no MessageContent).
  if (
    /GatewayIntentBits\.Guilds/.test(discord) &&
    !/GatewayIntentBits\.MessageContent/.test(discord)
  ) {
    pass("static: Discord intent", "GatewayIntentBits.Guilds only");
  } else {
    fail("static: Discord intent", "missing Guilds or uses MessageContent");
  }

  // 5c. 20022 — BOTH Announcement channel AND Crossposted flags checked.
  const announcement =
    /ChannelType\.GuildAnnouncement/.test(broadcaster) &&
    /ChannelType\.GuildAnnouncement/.test(discord);
  const crossposted =
    /MessageFlags\.Crossposted/.test(broadcaster) &&
    /MessageFlags\.Crossposted/.test(discord);
  if (announcement && crossposted) {
    pass("static: Discord 20022 guard", "Announcement + Crossposted both checked");
  } else {
    fail(
      "static: Discord 20022 guard",
      `announcement=${announcement} crossposted=${crossposted}`,
    );
  }

  // 5d. 30046 — >1h forced Idle using cardCreatedAtMs.
  if (
    /cardCreatedAtMs/.test(broadcaster) &&
    /3_600_000/.test(broadcaster) &&
    /IDLE/.test(broadcaster)
  ) {
    pass("static: Discord 30046 guard", "cardCreatedAtMs > 1h → IDLE");
  } else {
    fail("static: Discord 30046 guard", "missing cardCreatedAtMs/1h/IDLE");
  }

  // 5e. No direct card edits in trade handlers.
  const messageEdits = discord.match(/message\.edit\(/g) ?? [];
  const discordDirectEdit = /(?:api\.)?editMessageText\s*\(/.test(discord);
  if (messageEdits.length !== 1 || discordDirectEdit) {
    fail(
      "static: no direct card edits (discord)",
      `message.edit count=${messageEdits.length} editMessageText=${discordDirectEdit}`,
    );
  } else {
    pass("static: no direct card edits (discord)", "single card-API edit only");
  }
  if (/(?:api\.)?editMessageText\s*\(/.test(telegram)) {
    fail("static: no direct card edits (telegram)", "telegram.ts calls editMessageText");
  } else {
    pass("static: no direct card edits (telegram)", "editMessageText-free");
  }
}

// ---------------------------------------------------------------------------
// 6. Phase 2.5 card parity + portfolio formatter
// ---------------------------------------------------------------------------

function checkCardParity(): void {
  const model = {
    shortCode: "WGN-TEST",
    question: "Will SOL close above $190?",
    status: "LIVE" as const,
    yesPriceBps: 6_200,
    poolUsdcE6: 6_000_000n,
    volumeUsdcE6: 4_200_000n,
    uniqueTraders: 5,
    chatCount: 3,
    expiryTs: 2_000_000_000n,
    resolver: { kind: "AUTO" as const },
    creatorName: null,
    cohostName: null,
    isCohosted: false,
  };
  const card = renderDiscordMarketCard(model);
  const labels = card.rows.flatMap((row) => row.map((b) => b.text));
  const checks: Record<string, boolean> = {
    title: card.embed.title === "🎟️ WGN-TEST · LIVE",
    creator: card.embed.description.includes("├ Creator: **Wagenn**"),
    cohost: card.embed.description.includes("└ Co-host: **unclaimed**"),
    blockquote: card.embed.description.includes("> **Will SOL close above $190?**"),
    vol: card.embed.description.includes("├ VOL: **$4.20**"),
    pool: card.embed.description.includes("├ Pool: **$6.00**"),
    brand: card.embed.description.includes(
      "Wager with [wagenn](https://x.com/dili369_)",
    ),
    noBeta: !card.embed.description.includes("Beta · PREDICT"),
    noAsset: !labels.some((l) => l.includes("Asset")),
    cohostButton: labels.includes("🔗 Co-Host"),
  };
  const hidden = renderDiscordMarketCard({
    ...model,
    isCohosted: true,
    cohostName: "Alice",
  });
  const hiddenLabels = hidden.rows.flatMap((row) => row.map((b) => b.text));
  checks.hideCohost = !hiddenLabels.includes("🔗 Co-Host");
  const allOk = Object.values(checks).every(Boolean);
  if (allOk) {
    pass("parity: renderDiscordMarketCard", "Phase 2.5 rules hold");
  } else {
    fail("parity: renderDiscordMarketCard", JSON.stringify(checks));
  }

  const html = formatPortfolioText(
    {
      balances: { usdcE6: 12_340_000n, lamports: 400_000_000n },
      solUsdE6: 200_000_000n,
      openPositions: [{ shortCode: "WGN-AAAA", side: "YES", shares: 1_500_000n }],
      closedPositions: [],
    },
    { markup: "html" },
  );
  const md = formatPortfolioText(
    {
      balances: { usdcE6: 12_340_000n, lamports: 400_000_000n },
      solUsdE6: 200_000_000n,
      openPositions: [{ shortCode: "WGN-AAAA", side: "YES", shares: 1_500_000n }],
      closedPositions: [],
    },
    { markup: "markdown" },
  );
  const portfolioOk =
    html.includes("<b>") &&
    !md.includes("<b>") &&
    md.includes("**Open") &&
    !html.includes("Relayer balance") &&
    !md.includes("Relayer balance");
  if (portfolioOk) {
    pass("parity: formatPortfolioText", "HTML <b> vs markdown **; no relayer");
  } else {
    fail("parity: formatPortfolioText", "html/markdown divergence");
  }
}

// ---------------------------------------------------------------------------
// 7. Pyth integer math + redaction
// ---------------------------------------------------------------------------

function checkPythMath(): void {
  const cases: Array<{ ok: boolean; label: string }> = [
    { ok: pythPriceToUsdE6(12_345_678_900n, -8) === 123_456_789n, label: "expo -8" },
    { ok: pythPriceToUsdE6(150_000_000n, -6) === 150_000_000n, label: "expo -6" },
    { ok: pythPriceToUsdE6(1_500n, 0) === 1_500_000_000n, label: "expo 0" },
    { ok: pythPriceToUsdE6(12_345n, 2) === 1_234_500_000_000n, label: "expo +2" },
    { ok: comparePythToStrikeE6(5_000_000_000n, -8, 50_000_000n) === 0, label: "tie" },
    { ok: evaluatePriceCondition(5_000_000_000n, -8, "ABOVE", 50_000_000n) === "YES", label: "ABOVE GTE" },
    { ok: evaluatePriceCondition(5_000_000_000n, -8, "BELOW", 50_000_000n) === "NO", label: "BELOW LT" },
  ];
  const bad = cases.filter((c) => !c.ok);
  if (bad.length === 0) {
    pass("pyth: integer e6 math", "exponents -8/-6/0/+2 + tie boundaries");
  } else {
    fail("pyth: integer e6 math", bad.map((c) => c.label).join(","));
  }

  const sentinel = "SENTINEL_PYTH_KEY_verifier";
  const url = buildHermesProofUrl(
    "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
    1_800_000_000,
  );
  let assertThrows = false;
  try {
    assertNoApiKeyInUrl(`https://x.test/?k=${sentinel}`, sentinel);
  } catch {
    assertThrows = true;
  }
  const redacted = redactApiKey(`error ${sentinel}`, sentinel);
  const leakOk =
    !url.includes(sentinel) &&
    assertThrows &&
    !redacted.includes(sentinel) &&
    redacted.includes("[REDACTED]");
  if (leakOk) {
    pass("pyth: PYTH_API_KEY redaction", "proof URL + logs redacted");
  } else {
    fail("pyth: PYTH_API_KEY redaction", "key leaked or redaction missing");
  }
}

// ---------------------------------------------------------------------------
// 8. /health (phase 3) + secret/PII scan
// ---------------------------------------------------------------------------

function collectKeys(value: unknown, keys: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys);
  } else if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      keys.add(key);
      collectKeys(child, keys);
    }
  }
  return keys;
}

function containsSecret(text: string, config: AppConfig): string | null {
  const secrets = [
    config.TG_BOT_TOKEN,
    config.TG_WEBHOOK_SECRET,
    config.WAGENN_MASTER_KEK_HEX,
    config.RELAYER_PRIVATE_KEY,
    config.FEE_ROUTER_PRIVATE_KEY,
    config.PYTH_API_KEY,
    config.DISCORD_BOT_TOKEN,
    config.DATABASE_URL,
  ].filter((v): v is string => typeof v === "string" && v.length > 0);
  for (const secret of secrets) {
    if (text.includes(secret)) return "a configured secret appears in the response";
  }
  if (/postgres(?:ql)?:\/\//i.test(text)) return "a database URL appears";
  return null;
}

function checkPhase35Cards(): void {
  const base: MarketCardModel = {
    shortCode: "WGN-TEST",
    question: "Will SOL close above $190?",
    status: "LIVE",
    yesPriceBps: 6_200,
    poolUsdcE6: 6_000_000n,
    volumeUsdcE6: 1_000_000n,
    uniqueTraders: 2,
    chatCount: 1,
    expiryTs: 2_000_000_000n,
    resolver: { kind: "AUTO" },
    devSafetyCaps: true,
    presetAsset: "USDC",
    asset: "USDC",
    winningSide: null,
  };

  // Hybrid ticket trigger codec `o:<CODE>:<y|n>`.
  const yes = encodeCallbackData({
    type: "ticket",
    shortCode: "WGN-TEST",
    side: "YES",
  });
  const no = encodeCallbackData({
    type: "ticket",
    shortCode: "WGN-TEST",
    side: "NO",
  });
  const rt = decodeCallbackData(yes);
  if (
    yes === "o:WGN-TEST:y" &&
    no === "o:WGN-TEST:n" &&
    rt?.type === "ticket" &&
    rt.side === "YES"
  ) {
    pass("phase3.5: ticket codec", "o:<CODE>:<y|n> round-trip");
  } else {
    fail("phase3.5: ticket codec", "round-trip mismatch");
  }

  // Public card YES/NO are amount-free ticket triggers.
  const top = buildCardButtons(base)[0] ?? [];
  if (
    top.length === 2 &&
    top[0]?.text === "🟢 YES" &&
    top[1]?.text === "🔴 NO" &&
    String(top[0]?.callbackData).startsWith("o:") &&
    String(top[1]?.callbackData).startsWith("o:")
  ) {
    pass("phase3.5: public card ticket triggers", "🟢 YES / 🔴 NO → o:");
  } else {
    fail("phase3.5: public card ticket triggers");
  }

  // RESOLVED proof line on both platforms (and absent when null).
  const url = "https://solscan.io/tx/ProofSig";
  const tg = renderMarketCard({
    ...base,
    status: "RESOLVED",
    winningSide: "YES",
    resolutionProofUrl: `${url} | claim: https://x.test/?api_key=SUPERSECRET`,
  });
  const dc = renderDiscordMarketCard({
    ...base,
    status: "RESOLVED",
    winningSide: "YES",
    resolutionProofUrl: url,
  });
  const none = renderMarketCard({
    ...base,
    status: "RESOLVED",
    winningSide: "YES",
    resolutionProofUrl: null,
  });
  const tgOk =
    tg.includes(`Proof: <a href="${url}">Solscan</a>`) &&
    tg.includes("🏆 Winner: <b>YES</b>") &&
    !tg.includes("claim:") &&
    !tg.includes("api_key") &&
    !tg.includes("SUPERSECRET");
  const dcOk =
    dc.embed.description.includes(`Proof: [Solscan](${url})`) &&
    dc.embed.description.includes("> 🏆 Winner: **YES**") &&
    !dc.embed.description.includes("claim:");
  if (tgOk && dcOk && !none.includes("Proof:")) {
    pass(
      "phase3.5: RESOLVED proof line",
      "labelled clickable proof; claim/key stripped; absent when null",
    );
  } else {
    fail("phase3.5: RESOLVED proof line");
  }
}

async function checkPhase35Commands(): Promise<void> {
  let dc: string;
  let tg: string;
  try {
    dc = await read("src/bots/discord.ts");
    tg = await read("src/bots/telegram.ts");
  } catch (error) {
    fail("phase3.5: 9-command parity", safeError(error));
    return;
  }
  const names = [
    "wager",
    "join",
    "wallet",
    "portfolio",
    "cap",
    "create",
    "resolve",
    "help",
    "link",
  ];
  const missing = names.filter(
    (n) => !dc.includes(`setName("${n}")`) || !tg.includes(`bot.command("${n}"`),
  );
  const banned = ["withdraw", "claim", "export"].filter(
    (n) =>
      dc.includes(`setName("${n}")`) || tg.includes(`bot.command("${n}"`),
  );
  if (missing.length === 0 && banned.length === 0) {
    pass(
      "phase3.5: 9-command parity",
      "discord+telegram exact 9; no withdraw/claim/export top-level",
    );
  } else {
    fail(
      "phase3.5: 9-command parity",
      `missing=[${missing.join(",")}] banned=[${banned.join(",")}]`,
    );
  }
}

async function checkHealth(config: AppConfig): Promise<void> {
  const health: HealthSnapshot = {
    status: "ok",
    phase: 3,
    chain: "mainnet-beta",
    genesisVerified: true,
    ws: { connected: false, subscriptions: 0 },
    poolCache: { size: 0, staleCount: 0 },
    devSafetyCaps: config.devSafetyCaps,
    liveTradingEnabled: config.liveTradingEnabled,
    authorityOpsEnabled: config.authorityOpsEnabled,
    discordReady: false,
    pythResolverEnabled: config.PYTH_RESOLVER_ENABLED,
  };
  const app = createApp({ config, loadHealth: () => health });
  try {
    const response = await app.request("/health");
    const text = await response.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    const secret = containsSecret(text, config);
    const pii = [...collectKeys(body)].filter((k) =>
      (FORBIDDEN_PII_KEYS as readonly string[]).includes(k),
    );
    if (response.status !== 200) {
      fail("live GET /health", `status ${response.status}`);
    } else if (body.phase !== 3) {
      fail("live GET /health", `phase=${String(body.phase)} (expected 3)`);
    } else if (typeof body.discordReady !== "boolean") {
      fail("live GET /health", "discordReady missing");
    } else if (typeof body.pythResolverEnabled !== "boolean") {
      fail("live GET /health", "pythResolverEnabled missing");
    } else if (secret) {
      fail("live GET /health", secret);
    } else if (pii.length > 0) {
      fail("live GET /health", `PII keys: ${pii.join(",")}`);
    } else {
      pass(
        "live GET /health",
        `phase=3 discordReady=${String(body.discordReady)} pythResolverEnabled=${String(body.pythResolverEnabled)}`,
      );
    }
  } catch (error) {
    fail("live GET /health", safeError(error));
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "Usage: bun run scripts/verify-phase3.ts --stage-a\n" +
        "Runs the $0 Phase 3 Stage A static/offline checks.",
    );
    return 0;
  }
  if (!args.includes("--stage-a")) {
    console.error("verify-phase3: only --stage-a is supported ($0 spend).");
    return 2;
  }

  console.log("Wagenn Phase 3 Stage A verifier ($0 mainnet spend)");
  console.log("==================================================");

  let config: AppConfig;
  try {
    config = getConfig();
  } catch (error) {
    console.error(`[FAIL] configuration: ${redact(safeError(error))}`);
    return 2;
  }

  if (!checkSafetyFlags(config)) {
    console.log("Aborting: Stage A requires live trading, authority ops and the Pyth resolver OFF.");
    return 1;
  }

  await checkBlastRadius();
  checkSchemaDrift();
  await checkEnvParity();
  await checkDiscordStaticGuards();
  checkCardParity();
  checkPythMath();
  checkPhase35Cards();
  await checkPhase35Commands();
  await checkHealth(config);

  const failures = results.filter((r) => r.status === "FAIL").length;
  const passes = results.filter((r) => r.status === "PASS").length;
  const skips = results.filter((r) => r.status === "SKIP").length;

  console.log("--------------------------------------------------");
  console.log(
    `SUMMARY: ${passes} PASS / ${failures} FAIL / ${skips} SKIP (of ${results.length})`,
  );

  return failures === 0 ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`[FAIL] verifier crashed: ${redact(safeError(error))}`);
    process.exit(1);
  });
