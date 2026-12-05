/**
 * Phase 2 — Hono web server (`/health`, `/webhook/tg`, `/api/metrics`, `/metrics`).
 *
 * Contract under test (`src/web/server.ts`):
 *   - GET /health: phase 2, genesisVerified, ws, poolCache, caps flags, no secrets.
 *   - POST /webhook/tg: missing/wrong `X-Telegram-Bot-Api-Secret-Token` => 401,
 *     body > 1 MiB => 413, valid secret => 200, polling mode => 404.
 *   - GET /api/metrics: decimal `*_e6` strings, integer counts, Solscan URLs,
 *     beta disclosure, ZERO PII.
 *   - GET /metrics: XSS-escaped HTML, Solscan links, disclosure, CSP + hardening
 *     headers, safe 503 on repository failure.
 *   - verifyTelegramSecret / formatUsdcE6 helpers.
 *
 * Strictly $0 / offline: injected metric/health loaders, no live DB.
 */
import { describe, expect, test } from "bun:test";

import { loadConfig } from "../src/config";
import {
  createApp,
  formatUsdcE6,
  renderMetricsHtml,
  renderMetricsJson,
  verifyTelegramSecret,
} from "../src/web/server";

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
  TG_BOT_TOKEN: "123456:TEST-TOKEN-NOT-REAL",
  TG_WEBHOOK_SECRET: "correct-webhook-secret",
  PUBLIC_BASE_URL: "https://example.test",
} as const;

function webConfig(overrides: Record<string, string | undefined> = {}) {
  return loadConfig({ ...MINIMAL_ENV, ...overrides });
}

// ---------------------------------------------------------------------------
// Snapshot fixtures
// ---------------------------------------------------------------------------

interface MarketRow {
  shortCode: string;
  question: string;
  status: string;
  resolverHandle: string | null;
  solscanUrl: string;
}

interface MetricsSnapshot {
  walletCount: number;
  marketCount: number;
  tradeCount: number;
  syndicatedChatCount: number;
  volumeUsdcE6: bigint;
  predictFeesUsdcE6: bigint;
  creatorFeesUsdcE6: bigint;
  solscan: Array<{ label: string; url: string }>;
  marketRows: MarketRow[];
  betaDisclosure: string;
}

const SOLSCAN_MARKET = "https://solscan.io/account/DozPPyVJ9tsQhR5AfjDnuVtqfPGFsVifQfsNLpHhm3cw";

function snapshot(overrides: Partial<MetricsSnapshot> = {}): MetricsSnapshot {
  return {
    walletCount: 42,
    marketCount: 3,
    tradeCount: 128,
    syndicatedChatCount: 7,
    volumeUsdcE6: 12_500_000n,
    predictFeesUsdcE6: 2_009_059n,
    creatorFeesUsdcE6: 1_250_000n,
    solscan: [
      { label: "DozPPy…", url: SOLSCAN_MARKET },
    ],
    marketRows: [
      {
        shortCode: "WGN-AB12",
        question: "Will SOL close above $200?",
        status: "LIVE",
        resolverHandle: "pyth",
        solscanUrl: SOLSCAN_MARKET,
      },
    ],
    betaDisclosure:
      "Beta · PREDICT pm-AMM is currently unaudited · Micro-stakes ($1–$25) recommended",
    ...overrides,
  };
}

interface HealthSnapshot {
  status: string;
  phase: number;
  chain: string;
  genesisVerified: boolean;
  ws: { connected: boolean; subscriptions: number };
  poolCache: { size: number; staleCount: number };
  devSafetyCaps: boolean;
  liveTradingEnabled: boolean;
}

function health(overrides: Partial<HealthSnapshot> = {}): HealthSnapshot {
  return {
    status: "ok",
    phase: 2,
    chain: "mainnet-beta",
    genesisVerified: true,
    ws: { connected: true, subscriptions: 3 },
    poolCache: { size: 3, staleCount: 0 },
    devSafetyCaps: true,
    liveTradingEnabled: false,
    ...overrides,
  };
}

interface AppOptions {
  webhook?: (request: Request) => Promise<Response>;
  loadMetrics?: () => Promise<MetricsSnapshot>;
  loadHealth?: () => HealthSnapshot;
  db?: unknown;
}

function makeApp(options: AppOptions = {}) {
  const config = webConfig();
  const app = (createApp as unknown as (deps: Record<string, unknown>) => {
    request: (path: string, init?: RequestInit) => Promise<Response>;
  })({
    config,
    db: options.db ?? {},
    webhook: options.webhook,
    loadMetrics: options.loadMetrics ?? (async () => snapshot()),
    loadHealth: options.loadHealth ?? (() => health()),
  });
  return { app, config };
}

const FORBIDDEN_PII_KEYS = [
  "tg_id",
  "tgId",
  "discord_id",
  "discordId",
  "username",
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
  "chat_title",
  "chatTitle",
  "admin_wallet",
  "adminWallet",
  "wallet_pubkey",
  "walletPubkey",
] as const;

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

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

describe("verifyTelegramSecret (constant-time compare)", () => {
  test("accepts only an exact match", () => {
    expect(verifyTelegramSecret("abc", "abc")).toBe(true);
    expect(verifyTelegramSecret("abc", "abd")).toBe(false);
    expect(verifyTelegramSecret("abc", "abcd")).toBe(false);
    expect(verifyTelegramSecret("", "abc")).toBe(false);
    expect(verifyTelegramSecret(undefined, "abc")).toBe(false);
    expect(verifyTelegramSecret("abc", undefined)).toBe(false);
    expect(verifyTelegramSecret(null, "abc")).toBe(false);
  });
});

describe("formatUsdcE6", () => {
  test("renders exact decimal minor units", () => {
    expect(formatUsdcE6(2_009_059n)).toBe("2.009059");
    expect(formatUsdcE6(123n)).toBe("0.000123");
    expect(formatUsdcE6(1_000_000n)).toMatch(/^1(\.0+)?$/);
    expect(formatUsdcE6(0n)).toMatch(/^0(\.0+)?$/);
  });

  test("never emits exponent notation", () => {
    for (const value of [1n, 10n, 1_000_000_000n, 123_456_789_012n]) {
      expect(formatUsdcE6(value)).not.toMatch(/e/i);
    }
  });
});

// ---------------------------------------------------------------------------
// GET /health
// ---------------------------------------------------------------------------

describe("GET /health", () => {
  test("reports phase 2, genesis, WS and pool cache status", async () => {
    const { app } = makeApp();
    const response = await app.request("/health");
    expect(response.status).toBe(200);

    const body = (await response.json()) as Record<string, unknown>;
    expect(body.phase).toBe(2);
    expect(body.genesisVerified).toBe(true);
    expect(body.ws).toBeDefined();
    expect(body.poolCache).toBeDefined();
    expect(body.devSafetyCaps).toBe(true);
    expect(body.liveTradingEnabled).toBe(false);
  });

  test("health payload contains no secrets", async () => {
    const { app } = makeApp();
    const response = await app.request("/health");
    const text = await response.text();
    for (const forbidden of [
      "TEST-TOKEN-NOT-REAL",
      "correct-webhook-secret",
      "api_key",
      "api-key",
      "postgresql://",
      "WAGENN_MASTER_KEK",
    ]) {
      expect(text).not.toContain(forbidden);
    }
  });
});

// ---------------------------------------------------------------------------
// POST /webhook/tg
// ---------------------------------------------------------------------------

describe("POST /webhook/tg", () => {
  const url = "/webhook/tg";
  const secretHeader = "X-Telegram-Bot-Api-Secret-Token";

  test("missing secret header => 401", async () => {
    const { app } = makeApp({
      webhook: async () => new Response("ok", { status: 200 }),
    });
    const response = await app.request(url, {
      method: "POST",
      body: JSON.stringify({ update_id: 1 }),
    });
    expect(response.status).toBe(401);
  });

  test("wrong secret => 401", async () => {
    const { app } = makeApp({
      webhook: async () => new Response("ok", { status: 200 }),
    });
    const response = await app.request(url, {
      method: "POST",
      headers: { [secretHeader]: "wrong" },
      body: JSON.stringify({ update_id: 1 }),
    });
    expect(response.status).toBe(401);
  });

  test("valid secret => forwarded to grammY webhook => 200", async () => {
    let forwarded = 0;
    const { app } = makeApp({
      webhook: async () => {
        forwarded += 1;
        return new Response("ok", { status: 200 });
      },
    });
    const response = await app.request(url, {
      method: "POST",
      headers: {
        [secretHeader]: "correct-webhook-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({ update_id: 1 }),
    });
    expect(response.status).toBe(200);
    expect(forwarded).toBe(1);
  });

  test("body larger than 1 MiB => 413", async () => {
    const { app } = makeApp({
      webhook: async () => new Response("ok", { status: 200 }),
    });
    const oversized = "x".repeat(1024 * 1024 + 1);
    const response = await app.request(url, {
      method: "POST",
      headers: {
        [secretHeader]: "correct-webhook-secret",
        "content-type": "application/json",
      },
      body: oversized,
    });
    expect(response.status).toBe(413);
  });

  // M4 regression: declared oversized Content-Length is rejected before buffering.
  test("declared Content-Length > 1 MiB => fast 413", async () => {
    let forwarded = 0;
    const { app } = makeApp({
      webhook: async () => {
        forwarded += 1;
        return new Response("ok", { status: 200 });
      },
    });
    const request = new Request("http://localhost/webhook/tg", {
      method: "POST",
      headers: {
        "x-telegram-bot-api-secret-token": "correct-webhook-secret",
        "content-type": "application/json",
        "content-length": String(1024 * 1024 + 1),
      },
      body: "{}",
    });
    const response = await (
      app as unknown as { fetch: (req: Request) => Promise<Response> }
    ).fetch(request);
    expect(response.status).toBe(413);
    expect(forwarded).toBe(0);
  });

  test("polling mode (no webhook dependency) => 404", async () => {
    const { app } = makeApp({ webhook: undefined });
    const response = await app.request(url, {
      method: "POST",
      headers: { [secretHeader]: "correct-webhook-secret" },
      body: JSON.stringify({ update_id: 1 }),
    });
    expect(response.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// GET /api/metrics
// ---------------------------------------------------------------------------

describe("GET /api/metrics", () => {
  test("formats money as decimal strings and counts as integers", async () => {
    const { app } = makeApp();
    const response = await app.request("/api/metrics");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type") ?? "").toContain("application/json");

    const body = (await response.json()) as Record<string, unknown>;
    expect(typeof body.walletCount).toBe("number");
    expect(typeof body.marketCount).toBe("number");
    expect(typeof body.tradeCount).toBe("number");
    expect(typeof body.syndicatedChatCount).toBe("number");
    expect(Number.isInteger(body.walletCount)).toBe(true);

    for (const key of [
      "volumeUsdcE6",
      "predictFeesUsdcE6",
      "creatorFeesUsdcE6",
    ]) {
      expect(typeof body[key]).toBe("string");
      expect(String(body[key])).not.toMatch(/e/i);
      expect(Number(body[key])).toBeGreaterThanOrEqual(0);
    }
  });

  test("includes Solscan proof URLs + beta disclosure", async () => {
    const { app } = makeApp();
    const response = await app.request("/api/metrics");
    const text = await response.text();
    expect(text).toContain("https://solscan.io/");
    expect(text.toLowerCase()).toContain("unaudited");
    expect(text).toContain("Beta");
  });

  test("contains ZERO PII fields (recursive key audit)", async () => {
    const { app } = makeApp();
    const response = await app.request("/api/metrics");
    const body = await response.json();
    const keys = collectKeys(body);
    const leaked = FORBIDDEN_PII_KEYS.filter((key) => keys.has(key));
    expect(leaked).toEqual([]);
  });

  test("never prints the DB URL / bot token / KEK", async () => {
    const { app } = makeApp();
    const response = await app.request("/api/metrics");
    const text = await response.text();
    for (const forbidden of [
      "postgresql://",
      "TEST-TOKEN-NOT-REAL",
      "correct-webhook-secret",
    ]) {
      expect(text).not.toContain(forbidden);
    }
  });
});

// ---------------------------------------------------------------------------
// GET /metrics (HTML)
// ---------------------------------------------------------------------------

describe("GET /metrics (HTML dashboard)", () => {
  test("escapes XSS in question and resolver handle", async () => {
    const xss = "<script>alert('pwn')</script>";
    const { app } = makeApp({
      loadMetrics: async () =>
        snapshot({
          marketRows: [
            {
              shortCode: "WGN-XSS1",
              question: `Is ${xss} safe?`,
              status: "LIVE",
              resolverHandle: xss,
              solscanUrl: SOLSCAN_MARKET,
            },
          ],
        }),
    });

    const response = await app.request("/metrics");
    expect(response.status).toBe(200);
    const html = await response.text();

    expect(html).not.toContain(xss);
    expect(html).toContain("&lt;script&gt;");
    // The synthetic payload must not survive as executable markup.
    expect(html).not.toMatch(/<script>alert/);
  });

  test("renders Solscan links and the unaudited beta disclosure", async () => {
    const { app } = makeApp();
    const response = await app.request("/metrics");
    const html = await response.text();
    expect(html).toContain("https://solscan.io/account/");
    expect(html.toLowerCase()).toContain("unaudited");
    expect(html).toContain("Beta");
  });

  test("sets CSP and hardening headers", async () => {
    const { app } = makeApp();
    const response = await app.request("/metrics");

    const csp = response.headers.get("content-security-policy");
    expect(csp).toBeTruthy();
    expect(csp!).not.toContain("unsafe-eval");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control") ?? "").toContain("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  test("returns a safe 503 (no stack/secret) on repository failure", async () => {
    const { app } = makeApp({
      loadMetrics: async () => {
        throw new Error(
          "connect ECONNREFUSED postgresql://user:pass@db:5432/wagenn",
        );
      },
    });

    const response = await app.request("/metrics");
    expect(response.status).toBe(503);
    const text = await response.text();
    for (const forbidden of [
      "ECONNREFUSED",
      "postgresql://",
      "user:pass",
      "at Object.",
      "stack",
    ]) {
      expect(text).not.toContain(forbidden);
    }
  });

  test("HTML contains no PII keys", async () => {
    const { app } = makeApp();
    const response = await app.request("/metrics");
    const html = await response.text();
    for (const key of FORBIDDEN_PII_KEYS) {
      expect(html).not.toContain(`${key}=`);
      expect(html).not.toContain(`"${key}"`);
    }
  });
});
