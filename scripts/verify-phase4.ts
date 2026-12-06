#!/usr/bin/env bun
/**
 * Phase 4 launch verifier — `$0` local/offline by default.
 *
 * Usage:
 *   bun run scripts/verify-phase4.ts --local [--skip-tests]
 *   bun run scripts/verify-phase4.ts --live https://<railway-host>
 *
 * `--local` (P4-T1, strictly $0/offline): production-config static contract,
 *   Dockerfile/migration guard, frozen-file zero-drift, secret/PII scan, 9-command
 *   surface, the full `bun test` suite (unless `--skip-tests`), and a bounded
 *   HTTP-surface boot (createApp on an ephemeral port → fetch /health +
 *   /api/metrics → stop). It NEVER reads `.env`, opens a DB, or hits the network.
 *
 * `--live <URL>` (P4-T2/T3, requires explicit production authorization; this is
 *   IMPLEMENTED but must not be run from the $0 gate): HTTPS GET /health and
 *   /api/metrics contract checks, no-secret scan, and an OPTIONAL read-only
 *   relayer-balance RPC check when RPC + pubkey env are present.
 *
 * Exits 0 iff there are zero failures.
 */
import {
  DEV_SAFETY_CAPS,
  EnvSchema,
  MARKET_CREATION_MAX_SOL_LAMPORTS,
  MAX_AUTHORITY_SOL_LAMPORTS_PROD,
  MIN_PRODUCTION_WAGER_USDC_E6,
  PRODUCTION_USDC_PRESETS_E6,
  SAFETY_LIMITS,
  loadConfig,
  type AppConfig,
} from "../src/config";
import { buildDiscordSlashCommands } from "../src/bots/discord";
import {
  BETA_DISCLOSURE,
  createApp,
  type HealthSnapshot,
  type MetricsSnapshot,
} from "../src/web/server";
import { getQuickBetPresets } from "../src/core/canonical";

const ROOT = `${import.meta.dir}/..`;

const FORBIDDEN_SECRET_IDENTIFIERS = [
  "FEE_ROUTER_PRIVATE_KEY",
  "RELAYER_PRIVATE_KEY",
  "WAGENN_MASTER_KEK_HEX",
  "feeRouterPrivateKey",
  "relayerPrivateKey",
  "wagennMasterKekHex",
] as const;

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
} as const;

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
    .slice(0, 240);
}
function record(status: Result["status"], name: string, detail?: string): void {
  results.push({ name, status, detail: detail ? redact(detail) : undefined });
  console.log(`[${status}] ${name}${detail ? ` — ${redact(detail)}` : ""}`);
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
function gitDiffClean(paths: string[]): boolean {
  const proc = Bun.spawnSync(
    ["git", "-C", ROOT, "diff", "--exit-code", "--", ...paths],
    { stdout: "pipe", stderr: "pipe" },
  );
  return proc.exitCode === 0;
}
function gitIsTracked(path: string): boolean {
  const proc = Bun.spawnSync(["git", "-C", ROOT, "ls-files", "--", path], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return proc.stdout.toString().trim().length > 0;
}

// ---------------------------------------------------------------------------
// Shared static checks (env contract, commands, Dockerfile, secrets)
// ---------------------------------------------------------------------------

async function checkEnvContract(): Promise<boolean> {
  let ok = true;
  try {
    const env = await read(".env.example");
    const required = [
      "DEV_SAFETY_CAPS",
      "LIVE_TRADING_ENABLED",
      "AUTHORITY_OPS_ENABLED",
      "PYTH_RESOLVER_ENABLED",
      "RELAYER_LOW_BALANCE_LAMPORTS",
    ];
    const missing = required.filter((key) => !new RegExp(`^${key}=`, "m").test(env));
    if (missing.length > 0) {
      fail("env: required keys", `missing=[${missing.join(",")}]`);
      ok = false;
    } else {
      pass("env: required keys", "production flags + relayer threshold present");
    }
    if (!/^RELAYER_LOW_BALANCE_LAMPORTS=250000000$/m.test(env)) {
      fail("env: relayer default", "expected RELAYER_LOW_BALANCE_LAMPORTS=250000000");
      ok = false;
    } else {
      pass("env: relayer default", "250000000 lamports (0.25 SOL)");
    }

    // .env.example ⟷ EnvSchema exact key parity.
    const envKeys = new Set<string>();
    for (const line of env.split("\n")) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const m = /^([A-Z0-9_]+)=/.exec(t);
      if (m?.[1]) envKeys.add(m[1]);
    }
    const shape = (EnvSchema as unknown as { shape: Record<string, unknown> })
      .shape;
    const schemaKeys = new Set(Object.keys(shape ?? {}));
    const addMissing = [...schemaKeys].filter((k) => !envKeys.has(k));
    const addExtra = [...envKeys].filter((k) => !schemaKeys.has(k));
    if (addMissing.length > 0 || addExtra.length > 0) {
      fail(
        "env: .env.example parity",
        `missing=[${addMissing.join(",")}] extra=[${addExtra.join(",")}]`,
      );
      ok = false;
    } else {
      pass("env: .env.example parity", `${schemaKeys.size} keys, exact match`);
    }
  } catch (error) {
    fail("env: contract", safeError(error));
    ok = false;
  }
  return ok;
}

function checkConfigConstants(): boolean {
  let ok = true;
  const checks: Array<[string, boolean, string]> = [
    ["cap: default $25", SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6 === 25_000_000n, `${SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6}n`],
    ["ladder: $10/$25/$50/$100", JSON.stringify(PRODUCTION_USDC_PRESETS_E6.map(String)) === JSON.stringify(["10000000", "25000000", "50000000", "100000000"]), PRODUCTION_USDC_PRESETS_E6.map(String).join(",")],
    ["ladder: $10 floor", MIN_PRODUCTION_WAGER_USDC_E6 === 10_000_000n, `${MIN_PRODUCTION_WAGER_USDC_E6}n`],
    ["authority: prod 50M", MAX_AUTHORITY_SOL_LAMPORTS_PROD === 50_000_000n, `${MAX_AUTHORITY_SOL_LAMPORTS_PROD}n`],
    ["authority: market-create 40M", MARKET_CREATION_MAX_SOL_LAMPORTS === 40_000_000n, `${MARKET_CREATION_MAX_SOL_LAMPORTS}n`],
    ["velocity: 5/min", SAFETY_LIMITS.VELOCITY_MAX_TX_PER_MIN === 5, `${SAFETY_LIMITS.VELOCITY_MAX_TX_PER_MIN}`],
    ["velocity: 40/day", SAFETY_LIMITS.VELOCITY_MAX_TX_PER_DAY === 40, `${SAFETY_LIMITS.VELOCITY_MAX_TX_PER_DAY}`],
    ["relayer: 250M default", SAFETY_LIMITS.RELAYER_LOW_BALANCE_LAMPORTS === 250_000_000n, `${SAFETY_LIMITS.RELAYER_LOW_BALANCE_LAMPORTS}n`],
  ];
  for (const [name, cond, detail] of checks) {
    if (cond) pass(`config: ${name}`, detail);
    else {
      fail(`config: ${name}`, detail);
      ok = false;
    }
  }
  // Production ladder actually drives the ticket presets with dev caps off.
  const presetLabels = getQuickBetPresets(1_000_000_000n, false).map((p) => p.label);
  if (JSON.stringify(presetLabels) === JSON.stringify(["$10", "$25", "$50", "$100"])) {
    pass("config: prod presets", presetLabels.join("/"));
  } else {
    fail("config: prod presets", presetLabels.join("/"));
    ok = false;
  }
  return ok;
}

async function checkCommands(): Promise<boolean> {
  const names = buildDiscordSlashCommands().map((c) => c.name).sort();
  const expected = [
    "cap",
    "create",
    "help",
    "join",
    "link",
    "portfolio",
    "resolve",
    "wager",
    "wallet",
  ];
  if (JSON.stringify(names) !== JSON.stringify(expected)) {
    fail("commands: 9-surface", `got=[${names.join(",")}]`);
    return false;
  }
  const tg = await read("src/bots/telegram.ts");
  if (!tg.includes('bot.command("link"')) {
    fail("commands: telegram /link", "missing bot.command(\"link\")");
    return false;
  }
  pass("commands: 9-surface", "discord+telegram, link included");
  return true;
}

async function checkDockerfile(): Promise<boolean> {
  let ok = true;
  try {
    const dockerfile = await read("Dockerfile");
    if (/^\s*RUN\b[^\n]*\bmigrate\b/im.test(dockerfile)) {
      fail("docker: no build-time migrate", "RUN … migrate instruction present");
      ok = false;
    } else pass("docker: no build-time migrate", "migrations are runtime-only");
    if (/COPY\s+drizzle\b/.test(dockerfile)) pass("docker: COPY drizzle", "migrations shipped");
    else {
      fail("docker: COPY drizzle", "missing");
      ok = false;
    }
    if (dockerfile.includes("scripts/start-prod.ts"))
      pass("docker: CMD start-prod", "runtime migrate-then-boot entrypoint");
    else {
      fail("docker: CMD start-prod", "missing start-prod.ts");
      ok = false;
    }
    if (/COPY\s+scripts\b/.test(dockerfile)) pass("docker: COPY scripts", "scripts shipped");
    else {
      fail("docker: COPY scripts", "missing");
      ok = false;
    }
  } catch (error) {
    fail("docker: Dockerfile", safeError(error));
    ok = false;
  }
  return ok;
}

async function checkSecretScan(): Promise<boolean> {
  const files = [
    ...Array.from(new Bun.Glob("**/*.ts").scanSync({ cwd: `${ROOT}/src/bots` })).map((f) => `src/bots/${f}`),
    ...Array.from(new Bun.Glob("**/*.ts").scanSync({ cwd: `${ROOT}/src/workers` })).map((f) => `src/workers/${f}`),
    ...Array.from(new Bun.Glob("**/*.ts").scanSync({ cwd: `${ROOT}/src/web` })).map((f) => `src/web/${f}`),
    "src/index.ts",
    // Phase-4 launch scripts only. (The pre-existing `e2e-mainnet-canary.ts`
    // and the two `verify-*` audit lists intentionally reference custody
    // identifiers; they are outside this launch-secret scan's scope.)
    "scripts/claim-payout.ts",
    "scripts/start-prod.ts",
    "scripts/migrate.ts",
    "scripts/set-webhook.ts",
    "scripts/purge-guild-commands.ts",
  ];
  const offenders: string[] = [];
  for (const file of files) {
    const text = await read(file);
    for (const token of FORBIDDEN_SECRET_IDENTIFIERS) {
      if (text.includes(token)) offenders.push(`${file}:${token}`);
    }
  }
  if (offenders.length > 0) {
    fail("secrets: blast-radius", offenders.join(", "));
    return false;
  }
  pass("secrets: blast-radius", `${files.length} files, zero forbidden identifiers`);

  if (gitIsTracked(".env")) {
    fail("secrets: .env untracked", ".env is tracked by git");
    return false;
  }
  pass("secrets: .env untracked", "not in the index");
  return true;
}

async function runTestSuite(): Promise<boolean> {
  const proc = Bun.spawn(["bun", "test"], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => {
    try {
      proc.kill();
    } catch {
      // Already exited.
    }
  }, 180_000);
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  const combined = `${out}\n${err}`;
  const passCount = Number(/^\s*(\d+)\s+pass/m.exec(combined)?.[1] ?? "0");
  const failCount = Number(/^\s*(\d+)\s+fail/m.exec(combined)?.[1] ?? "0");
  if (code === 0 && failCount === 0) {
    pass("tests: bun test", `${passCount} pass / ${failCount} fail`);
    return true;
  }
  fail("tests: bun test", `exit=${code} ${passCount} pass / ${failCount} fail`);
  return false;
}

// ---------------------------------------------------------------------------
// Bounded local HTTP-surface boot
// ---------------------------------------------------------------------------

async function checkLocalBoot(config: AppConfig): Promise<boolean> {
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
  const metrics: MetricsSnapshot = {
    walletCount: 3,
    marketCount: 2,
    tradeCount: 5,
    syndicatedChatCount: 1,
    volumeUsdcE6: 12_500_000n,
    predictFeesUsdcE6: 2_009_059n,
    creatorFeesUsdcE6: 1_250_000n,
    solscan: [{ label: "WGN-RES1", url: "https://solscan.io/account/PdaRES111111111111111111111111111111111111" }],
    marketRows: [
      {
        shortCode: "WGN-RES1",
        question: "Will SOL close above $200?",
        status: "RESOLVED",
        resolverHandle: "pyth",
        solscanUrl: "https://solscan.io/account/PdaRES111111111111111111111111111111111111",
        poolUsdcE6: 10_000_000n,
        volumeUsdcE6: 5_000_000n,
        resolutionProofUrl: "https://solscan.io/tx/RES1",
        claimProofUrls: ["https://solscan.io/tx/CLAIM1"],
      },
      {
        shortCode: "WGN-RES2",
        question: "Will BTC close above $90k?",
        status: "RESOLVED",
        resolverHandle: "admin",
        solscanUrl: "https://solscan.io/account/PdaRES222222222222222222222222222222222222",
        poolUsdcE6: 20_000_000n,
        volumeUsdcE6: 7_000_000n,
        resolutionProofUrl: "https://solscan.io/tx/RES2",
        claimProofUrls: ["https://solscan.io/tx/CLAIM2"],
      },
    ],
    betaDisclosure: BETA_DISCLOSURE,
  };
  const app = createApp({ config, loadHealth: () => health, loadMetrics: async () => metrics });
  const server = Bun.serve({ port: 0, fetch: (request) => app.fetch(request) });
  let ok = true;
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const healthRes = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5_000) });
    const healthBody = (await healthRes.json()) as Record<string, unknown>;
    if (healthRes.status !== 200) {
      fail("boot: GET /health", `status ${healthRes.status}`);
      ok = false;
    } else if (
      healthBody.phase !== 3 ||
      typeof healthBody.discordReady !== "boolean" ||
      typeof healthBody.pythResolverEnabled !== "boolean" ||
      typeof healthBody.liveTradingEnabled !== "boolean"
    ) {
      fail("boot: GET /health", "schema mismatch");
      ok = false;
    } else {
      pass("boot: GET /health", "phase 3 + boolean flags");
    }

    const metricsRes = await fetch(`${base}/api/metrics`, { signal: AbortSignal.timeout(5_000) });
    const metricsBody = (await metricsRes.json()) as {
      markets?: Array<Record<string, unknown>>;
      walletCount?: unknown;
      tradeCount?: unknown;
      volumeUsdcE6?: unknown;
      predictFeesUsdcE6?: unknown;
    };
    const markets = metricsBody.markets ?? [];
    const withClaims = markets.filter(
      (m) => Array.isArray(m.claimProofUrls) && (m.claimProofUrls as unknown[]).length > 0,
    );
    if (metricsRes.status !== 200) {
      fail("boot: GET /api/metrics", `status ${metricsRes.status}`);
      ok = false;
    } else if (
      withClaims.length < 2 ||
      !("walletCount" in metricsBody) ||
      !("tradeCount" in metricsBody) ||
      !("volumeUsdcE6" in metricsBody) ||
      !("predictFeesUsdcE6" in metricsBody)
    ) {
      fail("boot: GET /api/metrics", "schema/claim-proof mismatch");
      ok = false;
    } else {
      pass("boot: GET /api/metrics", `${withClaims.length} claim-proof markets + counters`);
    }
  } catch (error) {
    fail("boot: HTTP surface", safeError(error));
    ok = false;
  } finally {
    try {
      server.stop(true);
    } catch {
      // Already stopped.
    }
  }
  return ok;
}

// ---------------------------------------------------------------------------
// --local
// ---------------------------------------------------------------------------

async function runLocal(skipTests: boolean): Promise<number> {
  console.log("Wagenn Phase 4 launch verifier — LOCAL ($0, offline)");
  console.log("====================================================");

  let config: AppConfig;
  try {
    config = loadConfig({
      ...MINIMAL_ENV,
      DEV_SAFETY_CAPS: "true",
      LIVE_TRADING_ENABLED: "false",
      AUTHORITY_OPS_ENABLED: "false",
      PYTH_RESOLVER_ENABLED: "false",
    });
    pass("config: load", "flags at rest loaded");
  } catch (error) {
    fail("config: load", safeError(error));
    return 1;
  }

  await checkEnvContract();
  checkConfigConstants();
  await checkCommands();
  await checkDockerfile();
  if (gitDiffClean([
    "src/db/schema.ts",
    "package.json",
    "src/workers/cardBroadcaster.ts",
  ])) {
    pass("freeze: zero drift", "schema / package.json / cardBroadcaster unchanged");
  } else {
    fail("freeze: zero drift", "a frozen file changed vs HEAD");
  }
  await checkSecretScan();

  if (skipTests) skip("tests: bun test", "--skip-tests");
  else await runTestSuite();

  await checkLocalBoot(config);

  const failures = results.filter((r) => r.status === "FAIL").length;
  const passes = results.filter((r) => r.status === "PASS").length;
  const skips = results.filter((r) => r.status === "SKIP").length;
  console.log("----------------------------------------------------");
  console.log(`SUMMARY: ${passes} PASS / ${failures} FAIL / ${skips} SKIP (of ${results.length})`);
  return failures === 0 ? 0 : 1;
}

// ---------------------------------------------------------------------------
// --live <URL>  (P4-T2/T3 — implemented, NOT run from the $0 gate)
// ---------------------------------------------------------------------------

const LIVE_SECRET_PATTERNS: RegExp[] = [
  /postgres(?:ql)?:\/\//i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /RELAYER_PRIVATE_KEY/i,
  /FEE_ROUTER_PRIVATE_KEY/i,
  /WAGENN_MASTER_KEK_HEX/i,
  /\b\d{6,}:[A-Za-z0-9_-]{20,}\b/, // Telegram bot-token shape
  /api_key=[A-Za-z0-9]/i,
];

async function fetchJson(url: string): Promise<{ status: number; text: string; json: any }> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    headers: { accept: "application/json" },
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

async function checkLiveRelayer(threshold: bigint): Promise<void> {
  const rpc = process.env.HELIUS_RPC_URL;
  const pubkey = process.env.RELAYER_PUBKEY ?? process.env.FEE_ROUTER_PUBKEY;
  if (!rpc || !pubkey) {
    skip("live: relayer balance", "RPC/pubkey env not provided");
    return;
  }
  try {
    const res = await fetch(rpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [pubkey] }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json()) as { result?: { value?: number } };
    const lamports = BigInt(body.result?.value ?? 0);
    if (lamports >= threshold) pass("live: relayer balance", `${lamports}n ≥ ${threshold}n`);
    else fail("live: relayer balance", `${lamports}n < ${threshold}n threshold`);
  } catch (error) {
    fail("live: relayer balance", safeError(error));
  }
}

async function runLive(rawUrl: string): Promise<number> {
  console.log("Wagenn Phase 4 launch verifier — LIVE (production)");
  console.log("==================================================");
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    console.error("verify-phase4: invalid --live URL");
    return 2;
  }
  if (url.protocol !== "https:") {
    console.error("verify-phase4: --live requires an https:// URL");
    return 2;
  }
  const base = rawUrl.replace(/\/+$/, "");

  // /health
  try {
    const { status, json } = await fetchJson(`${base}/health`);
    if (status !== 200) fail("live: /health", `status ${status}`);
    else if (
      json?.phase !== 3 ||
      typeof json?.discordReady !== "boolean" ||
      typeof json?.pythResolverEnabled !== "boolean" ||
      typeof json?.liveTradingEnabled !== "boolean"
    )
      fail("live: /health", "phase/flags schema mismatch");
    else
      pass(
        "live: /health",
        `phase=${json.phase} discordReady=${json.discordReady} pyth=${json.pythResolverEnabled} live=${json.liveTradingEnabled}`,
      );
  } catch (error) {
    fail("live: /health", safeError(error));
  }

  // /api/metrics
  try {
    const { status, text, json } = await fetchJson(`${base}/api/metrics`);
    const leaked = LIVE_SECRET_PATTERNS.filter((re) => re.test(text)).map(String);
    const markets: Array<Record<string, unknown>> = Array.isArray(json?.markets)
      ? json.markets
      : [];
    const resolvedWithClaims = markets.filter(
      (m) =>
        m.status === "RESOLVED" &&
        Array.isArray(m.claimProofUrls) &&
        (m.claimProofUrls as unknown[]).length > 0,
    );
    if (status !== 200) fail("live: /api/metrics", `status ${status}`);
    else if (leaked.length > 0) fail("live: /api/metrics secrets", `patterns=${leaked.join(",")}`);
    else if (resolvedWithClaims.length < 2)
      fail("live: /api/metrics proofs", `resolved-with-claims=${resolvedWithClaims.length} (<2)`);
    else if (
      typeof json?.walletCount !== "number" ||
      typeof json?.tradeCount !== "number" ||
      !("volumeUsdcE6" in (json ?? {})) ||
      !("predictFeesUsdcE6" in (json ?? {}))
    )
      fail("live: /api/metrics fields", "wallet/trade/volume/fee missing");
    else
      pass(
        "live: /api/metrics",
        `${resolvedWithClaims.length} resolved+claim markets; wallet/trade/volume/fee present; no secrets`,
      );
  } catch (error) {
    fail("live: /api/metrics", safeError(error));
  }

  // Optional read-only relayer balance.
  const threshold = BigInt(process.env.RELAYER_LOW_BALANCE_LAMPORTS ?? "250000000");
  await checkLiveRelayer(threshold);

  const failures = results.filter((r) => r.status === "FAIL").length;
  const passes = results.filter((r) => r.status === "PASS").length;
  const skips = results.filter((r) => r.status === "SKIP").length;
  console.log("--------------------------------------------------");
  console.log(`SUMMARY: ${passes} PASS / ${failures} FAIL / ${skips} SKIP (of ${results.length})`);
  return failures === 0 ? 0 : 1;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "Usage:\n" +
        "  bun run scripts/verify-phase4.ts --local [--skip-tests]\n" +
        "  bun run scripts/verify-phase4.ts --live https://<host>\n" +
        "  --local is $0/offline; --live is implemented but requires production authorization.",
    );
    return 0;
  }
  if (args.includes("--local")) {
    return runLocal(args.includes("--skip-tests"));
  }
  const liveIdx = args.indexOf("--live");
  if (liveIdx >= 0) {
    const url = args[liveIdx + 1];
    if (!url) {
      console.error("verify-phase4: --live requires a URL");
      return 2;
    }
    return runLive(url);
  }
  console.error("verify-phase4: specify --local or --live <URL> (see --help).");
  return 2;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`[FAIL] verifier crashed: ${redact(safeError(error))}`);
    process.exit(1);
  });
