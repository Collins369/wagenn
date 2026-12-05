#!/usr/bin/env bun
/**
 * Phase 2 Stage A verifier — strictly `$0` mainnet spend.
 *
 * Usage: bun run scripts/verify-phase2.ts --stage-a
 *
 * Checks:
 *   1. Safety flags (LIVE_TRADING_ENABLED=false, AUTHORITY_OPS_ENABLED=false).
 *   2. Static blast-radius scan + no direct card edits in src/bots/telegram.ts.
 *   3. src/db/schema.ts has zero Phase 2 schema drift (git diff HEAD).
 *   4. Read-only live Helius WS `accountSubscribe` + `getAccountInfo` decode of
 *      the 443-byte Market account into poolCache, then clean unsubscribe/close.
 *   5. Read-only live Postgres-backed Hono `/health`, `/api/metrics`, `/metrics`
 *      render with zero PII/secrets.
 *
 * NEVER reads or prints `.env`, RPC URLs, keys, tokens, or signatures.
 * Exits 0 iff there are zero failures.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { sql } from "drizzle-orm";

import { getConfig, type AppConfig } from "../src/config";
import { closeDb, getDb } from "../src/db";
import {
  clearPoolCache,
  getPoolCacheStatus,
  ingestMarketAccount,
  poolCache,
} from "../src/core/poolCache";
import {
  decodeAccountNotification,
  decodeMarketAccountData,
} from "../src/workers/heliusListener";
import {
  createApp,
  createMetricsSnapshotLoader,
  type HealthSnapshot,
} from "../src/web/server";

const ROOT = `${import.meta.dir}/..`;
const DEFAULT_TEST_MARKET =
  "DozPPyVJ9tsQhR5AfjDnuVtqfPGFsVifQfsNLpHhm3cw";
const MARKET_DATA_SIZE = 443;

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
  "chat_title",
  "chatTitle",
  "admin_wallet",
  "adminWallet",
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

function record(status: Result["status"], name: string, detail?: string): void {
  results.push({ name, status, detail: detail ? redact(detail) : undefined });
  const suffix = detail ? ` — ${redact(detail)}` : "";
  console.log(`[${status}] ${name}${suffix}`);
}

function pass(name: string, detail?: string): void {
  record("PASS", name, detail);
}
function fail(name: string, detail?: string): void {
  record("FAIL", name, detail);
}
function skip(name: string, detail?: string): void {
  record("SKIP", name, detail);
}

/** Strip anything that could carry a secret before printing. */
function redact(text: string): string {
  return text
    .replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "[redacted-db]")
    .replace(/(?:https|wss?):\/\/[^\s"'`]+/gi, "[redacted-url]")
    .replace(/\b[0-9a-fA-F]{64}\b/g, "[redacted-hex]")
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, "[redacted-token]")
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{64,90}\b/g, "[redacted-b58]")
    .slice(0, 240);
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// 1. Safety flags
// ---------------------------------------------------------------------------

function checkSafetyFlags(config: AppConfig): boolean {
  if (config.liveTradingEnabled) {
    fail("safety: LIVE_TRADING_ENABLED", "must be false for Stage A");
    return false;
  }
  pass("safety: LIVE_TRADING_ENABLED=false");
  if (config.authorityOpsEnabled) {
    fail("safety: AUTHORITY_OPS_ENABLED", "must be false for Stage A");
    return false;
  }
  pass("safety: AUTHORITY_OPS_ENABLED=false");
  if (!config.devSafetyCaps) {
    fail("safety: DEV_SAFETY_CAPS", "must be true for Stage A");
    return false;
  }
  pass("safety: DEV_SAFETY_CAPS=true");
  return true;
}

// ---------------------------------------------------------------------------
// 2. Static blast-radius audit
// ---------------------------------------------------------------------------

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

async function readRel(relPath: string): Promise<string> {
  return Bun.file(`${ROOT}/${relPath}`).text();
}

async function checkStaticAudits(): Promise<void> {
  const dirs = ["src/bots", "src/workers", "src/web"];
  const files = dirs.flatMap((dir) => listTs(dir));
  if (files.length === 0) {
    fail("static: Phase 2 source tree", "no Phase 2 files found");
    return;
  }

  const offenders: string[] = [];
  for (const file of files) {
    const text = await readRel(file);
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

  const telegramPath = "src/bots/telegram.ts";
  if (!(await Bun.file(`${ROOT}/${telegramPath}`).exists())) {
    fail("static: no direct card edits", "src/bots/telegram.ts missing");
  } else {
    const text = await readRel(telegramPath);
    const direct =
      /\.editMessageText\s*\(/.test(text) ||
      /api\.editMessageText/.test(text);
    if (direct) {
      fail("static: no direct card edits", "telegram.ts calls editMessageText");
    } else {
      pass("static: no direct card edits", "telegram.ts is editMessageText-free");
    }
  }
}

function checkSchemaDrift(): void {
  const proc = Bun.spawnSync(
    ["git", "-C", ROOT, "diff", "--name-only", "HEAD", "--", "src/db/schema.ts"],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) {
    fail(
      "static: schema drift",
      `git diff exited ${proc.exitCode}: ${proc.stderr.toString()}`,
    );
    return;
  }
  const changed = proc.stdout.toString().trim();
  if (changed.length > 0) {
    fail("static: schema drift", `unexpected changes: ${changed}`);
  } else {
    pass("static: schema drift", "src/db/schema.ts unchanged vs HEAD");
  }
}

// ---------------------------------------------------------------------------
// 3. Live Helius WS decode (read-only, $0)
// ---------------------------------------------------------------------------

function extractBase64Data(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const data = (value as { data?: unknown }).data;
  if (Array.isArray(data) && typeof data[0] === "string") return data[0];
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("base64");
  if (data instanceof Uint8Array) {
    return Buffer.from(data).toString("base64");
  }
  return null;
}

const WS_ACK_TIMEOUT_MS = 10_000;
const WS_NOTIFICATION_GRACE_MS = 8_000;

/**
 * Verify the live `accountSubscribe` transport WITHOUT requiring an idle
 * account to change. Solana only pushes `accountNotification` when account
 * state changes, so an unchanged market legitimately produces no event.
 *
 * To avoid a false pass from a dead-but-acknowledging socket, the check also
 * opens a read-only `slotSubscribe` and requires at least one delivered
 * `slotNotification` before passing. It then:
 *   1. requires a real `accountSubscribe` acknowledgement,
 *   2. decodes + ingests a live `accountNotification` if one arrives in the
 *      grace window (strongest evidence),
 *   3. otherwise relies on the live `getAccountInfo` 443B decode already
 *      ingested into `poolCache`, and reports that provenance explicitly,
 *   4. always sends `accountUnsubscribe`/`slotUnsubscribe` and closes.
 *
 * The 443-byte size assertion and poolCache population are NOT weakened.
 */
async function checkHeliusWs(config: AppConfig, marketPda: string): Promise<void> {
  const outcome = await new Promise<{ ok: boolean; detail: string }>((resolve) => {
    const Ctor = (
      globalThis as unknown as {
        WebSocket?: new (url: string) => {
          send(data: string): void;
          close(): void;
          onopen: ((event?: unknown) => void) | null;
          onmessage: ((event: { data: unknown }) => void) | null;
          onerror: ((event?: unknown) => void) | null;
          onclose: ((event?: { code?: number; reason?: string }) => void) | null;
        };
      }
    ).WebSocket;
    if (!Ctor) {
      resolve({ ok: false, detail: "global WebSocket unavailable" });
      return;
    }

    let settled = false;
    let subscribed = false;
    let subscriptionId: number | null = null;
    let slotSubscriptionId: number | null = null;
    let slotNotifications = 0;
    let socket: { send(data: string): void; close(): void } | null = null;
    let ackTimer: ReturnType<typeof setTimeout> | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;

    const clearTimers = () => {
      if (ackTimer) clearTimeout(ackTimer);
      if (graceTimer) clearTimeout(graceTimer);
      ackTimer = null;
      graceTimer = null;
    };

    const sendUnsubscribe = () => {
      try {
        if (subscriptionId !== null) {
          socket?.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "accountUnsubscribe",
              params: [subscriptionId],
            }),
          );
        }
        if (slotSubscriptionId !== null) {
          socket?.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 4,
              method: "slotUnsubscribe",
              params: [slotSubscriptionId],
            }),
          );
        }
      } catch {
        // Socket may already be closed; teardown is best-effort.
      }
    };

    const finish = (ok: boolean, detail: string) => {
      if (settled) return;
      settled = true;
      clearTimers();
      sendUnsubscribe();
      try {
        socket?.close();
      } catch {
        // ignore
      }
      resolve({ ok, detail });
    };

    const completeAfterGrace = () => {
      const cached = poolCache.get(marketPda);
      if (!cached) {
        finish(
          false,
          `subscription ack id=${subscriptionId} but no notification arrived and no getAccountInfo fallback in poolCache`,
        );
        return;
      }
      if (slotNotifications === 0) {
        finish(
          false,
          `subscription ack id=${subscriptionId} but no slotNotification was delivered — websocket appears dead`,
        );
        return;
      }
      finish(
        true,
        `subscription ack id=${subscriptionId}; ws live (${slotNotifications} slotNotification(s)); account idle (no state change in ${WS_NOTIFICATION_GRACE_MS}ms) — 443B decode verified via live getAccountInfo → poolCache (endTs=${cached.endTs})`,
      );
    };

    ackTimer = setTimeout(
      () =>
        finish(
          false,
          `accountSubscribe not acknowledged within ${WS_ACK_TIMEOUT_MS}ms`,
        ),
      WS_ACK_TIMEOUT_MS,
    );

    try {
      const ws = new Ctor(config.heliusWsUrl);
      socket = ws;
      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "accountSubscribe",
            params: [
              marketPda,
              { encoding: "base64", commitment: "confirmed" },
            ],
          }),
        );
      };
      ws.onerror = () => {
        if (!subscribed) {
          finish(false, "websocket error before subscription ack");
        }
      };
      ws.onclose = () => {
        if (settled) return;
        if (!subscribed) {
          finish(false, "websocket closed before subscription ack");
          return;
        }
        const cached = poolCache.get(marketPda);
        if (cached && slotNotifications > 0) {
          finish(
            true,
            `socket closed after subscription ack id=${subscriptionId}; ws live (${slotNotifications} slotNotification(s)); 443B decode verified via live getAccountInfo → poolCache (endTs=${cached.endTs})`,
          );
        } else {
          finish(false, "websocket closed before any live message / 443B decode");
        }
      };
      ws.onmessage = (event: { data: unknown }) => {
        let message: unknown;
        try {
          message =
            typeof event.data === "string"
              ? JSON.parse(event.data)
              : JSON.parse(String(event.data));
        } catch {
          return;
        }
        const record = message as Record<string, unknown>;

        if (record.method === "slotNotification") {
          slotNotifications += 1;
          return;
        }

        if (record.id === 1) {
          if (typeof record.result === "number") {
            subscriptionId = record.result;
            subscribed = true;
            if (ackTimer) {
              clearTimeout(ackTimer);
              ackTimer = null;
            }
            // Read-only liveness probe: proves the socket delivers messages
            // even when the market account is idle.
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 3,
                method: "slotSubscribe",
                params: [],
              }),
            );
            graceTimer = setTimeout(
              completeAfterGrace,
              WS_NOTIFICATION_GRACE_MS,
            );
          } else if (record.error) {
            finish(
              false,
              `accountSubscribe rejected: ${JSON.stringify(record.error).slice(0, 120)}`,
            );
          }
          return;
        }

        if (record.id === 3 && typeof record.result === "number") {
          slotSubscriptionId = record.result;
          return;
        }

        if (record.method !== "accountNotification") return;

        try {
          const account = decodeAccountNotification(message);
          if (!account) {
            finish(false, "notification did not decode to a Market account");
            return;
          }
          ingestMarketAccount(marketPda, account);
          const cached = poolCache.get(marketPda);
          if (!cached) {
            finish(false, "poolCache was not updated");
            return;
          }
          finish(
            true,
            `live WS accountNotification → 443B decoded → poolCache (endTs=${cached.endTs}, yesPx=${cached.reserveYes})`,
          );
        } catch (error) {
          finish(false, `decode failed: ${safeError(error)}`);
        }
      };
    } catch (error) {
      finish(false, `connect failed: ${safeError(error)}`);
    }
  });

  if (outcome.ok) pass("live Helius WS accountSubscribe (443B)", outcome.detail);
  else fail("live Helius WS accountSubscribe (443B)", outcome.detail);
}

async function checkGetAccountInfo(
  config: AppConfig,
  marketPda: string,
): Promise<boolean> {
  try {
    const connection = new Connection(config.heliusRpcUrl, "confirmed");
    const info = await connection.getAccountInfo(
      new PublicKey(marketPda),
      "confirmed",
    );
    if (!info) {
      fail("live getAccountInfo 443B", "account not found");
      return false;
    }
    const base64 = extractBase64Data(info);
    if (!base64) {
      fail("live getAccountInfo 443B", "no base64 data in account info");
      return false;
    }
    const bytes = Buffer.from(base64, "base64");
    if (bytes.length !== MARKET_DATA_SIZE) {
      fail(
        "live getAccountInfo 443B",
        `expected ${MARKET_DATA_SIZE} bytes, got ${bytes.length}`,
      );
      return false;
    }
    const account = decodeMarketAccountData(base64);
    ingestMarketAccount(marketPda, account);
    pass(
      "live getAccountInfo 443B",
      `decoded endTs=${String(account.endTs)} startTs=${String(account.startTs)}`,
    );
    return true;
  } catch (error) {
    fail("live getAccountInfo 443B", safeError(error));
    return false;
  }
}

// ---------------------------------------------------------------------------
// 4. Live Hono over Railway Postgres (read-only)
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
    config.DATABASE_URL,
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  for (const secret of secrets) {
    if (text.includes(secret)) return "a configured secret appears in the response";
  }
  if (/postgres(?:ql)?:\/\//i.test(text)) return "a database URL appears in the response";
  if (/api\.telegram\.org\/bot[^/\s]+/i.test(text)) return "a bot-token URL appears";
  return null;
}

async function checkLiveHttp(
  config: AppConfig,
  genesisVerified: boolean,
): Promise<void> {
  let db: ReturnType<typeof getDb>;
  try {
    db = getDb();
    await db.execute(sql`select 1`);
  } catch (error) {
    fail("live Postgres connectivity", safeError(error));
    return;
  }
  pass("live Postgres connectivity", "select 1 OK (read-only)");

  const cacheStatus = getPoolCacheStatus();
  const health: HealthSnapshot = {
    status: "ok",
    phase: 2,
    chain: "mainnet-beta",
    genesisVerified,
    ws: { connected: true, subscriptions: cacheStatus.size },
    poolCache: cacheStatus,
    devSafetyCaps: config.devSafetyCaps,
    liveTradingEnabled: config.liveTradingEnabled,
    authorityOpsEnabled: config.authorityOpsEnabled,
  };

  const app = createApp({
    config,
    db,
    loadHealth: () => health,
    loadMetrics: createMetricsSnapshotLoader(db),
  });

  // /health
  try {
    const response = await app.request("/health");
    const text = await response.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    const secret = containsSecret(text, config);
    if (response.status !== 200) {
      fail("live GET /health", `status ${response.status}`);
    } else if (body.phase !== 2) {
      fail("live GET /health", `phase=${String(body.phase)} (expected 2)`);
    } else if (secret) {
      fail("live GET /health", secret);
    } else {
      pass(
        "live GET /health",
        `phase=2 genesisVerified=${String(body.genesisVerified)} poolCache=${
          (body.poolCache as { size?: number } | undefined)?.size ?? "?"
        }`,
      );
    }
  } catch (error) {
    fail("live GET /health", safeError(error));
  }

  // /api/metrics
  try {
    const response = await app.request("/api/metrics");
    const text = await response.text();
    const secret = containsSecret(text, config);
    const body = JSON.parse(text) as Record<string, unknown>;
    const keys = collectKeys(body);
    const pii = FORBIDDEN_PII_KEYS.filter((key) => keys.has(key));
    if (response.status !== 200) {
      fail("live GET /api/metrics", `status ${response.status}`);
    } else if (secret) {
      fail("live GET /api/metrics", secret);
    } else if (pii.length > 0) {
      fail("live GET /api/metrics", `PII keys: ${pii.join(",")}`);
    } else if (typeof body.volumeUsdcE6 !== "string") {
      fail("live GET /api/metrics", "volumeUsdcE6 is not a decimal string");
    } else if (typeof body.walletCount !== "number") {
      fail("live GET /api/metrics", "walletCount is not an integer count");
    } else {
      pass(
        "live GET /api/metrics",
        `wallets=${body.walletCount} markets=${body.marketCount} trades=${body.tradeCount} vol=${body.volumeUsdcE6}`,
      );
    }
  } catch (error) {
    fail("live GET /api/metrics", safeError(error));
  }

  // /metrics HTML
  try {
    const response = await app.request("/metrics");
    const html = await response.text();
    const secret = containsSecret(html, config);
    const csp = response.headers.get("content-security-policy");
    const nosniff = response.headers.get("x-content-type-options");
    const cache = response.headers.get("cache-control") ?? "";
    if (response.status !== 200) {
      fail("live GET /metrics (HTML)", `status ${response.status}`);
    } else if (secret) {
      fail("live GET /metrics (HTML)", secret);
    } else if (!csp) {
      fail("live GET /metrics (HTML)", "missing Content-Security-Policy");
    } else if (nosniff !== "nosniff") {
      fail("live GET /metrics (HTML)", "missing X-Content-Type-Options: nosniff");
    } else if (!/no-store/.test(cache)) {
      fail("live GET /metrics (HTML)", "missing Cache-Control: no-store");
    } else if (!/unaudited/i.test(html)) {
      fail("live GET /metrics (HTML)", "missing unaudited beta disclosure");
    } else if (!/solscan\.io/i.test(html)) {
      fail("live GET /metrics (HTML)", "missing Solscan proof links");
    } else {
      pass("live GET /metrics (HTML)", "hardened headers + disclosure + Solscan");
    }
  } catch (error) {
    fail("live GET /metrics (HTML)", safeError(error));
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "Usage: bun run scripts/verify-phase2.ts --stage-a\n" +
        "Runs the $0 Phase 2 Stage A checks (static + read-only live WS/HTTP).",
    );
    return 0;
  }
  if (!args.includes("--stage-a")) {
    console.error("verify-phase2: only --stage-a is supported ($0 spend).");
    return 2;
  }

  console.log("Wagenn Phase 2 Stage A verifier ($0 mainnet spend)");
  console.log("==================================================");

  let config: AppConfig;
  try {
    config = getConfig();
  } catch (error) {
    console.error(`[FAIL] configuration: ${redact(safeError(error))}`);
    return 2;
  }

  if (!checkSafetyFlags(config)) {
    console.log("Aborting: Stage A requires live trading + authority ops OFF.");
    return 1;
  }

  clearPoolCache();
  const marketPda = config.privateTestMarketPda ?? DEFAULT_TEST_MARKET;

  await checkStaticAudits();
  checkSchemaDrift();

  let genesisVerified = false;
  try {
    const connection = new Connection(config.heliusRpcUrl, "confirmed");
    const genesis = await connection.getGenesisHash();
    genesisVerified = typeof genesis === "string" && genesis.length > 0;
    if (genesisVerified) pass("live genesis", "mainnet genesis hash present");
    else fail("live genesis", "empty genesis hash");
  } catch (error) {
    fail("live genesis", safeError(error));
  }

  await checkGetAccountInfo(config, marketPda);
  await checkHeliusWs(config, marketPda);
  await checkLiveHttp(config, genesisVerified);

  const failures = results.filter((r) => r.status === "FAIL").length;
  const passes = results.filter((r) => r.status === "PASS").length;
  const skips = results.filter((r) => r.status === "SKIP").length;

  console.log("--------------------------------------------------");
  console.log(
    `SUMMARY: ${passes} PASS / ${failures} FAIL / ${skips} SKIP (of ${results.length})`,
  );

  try {
    await closeDb();
  } catch {
    // Ignore shutdown errors.
  }

  return failures === 0 ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`[FAIL] verifier crashed: ${redact(safeError(error))}`);
    process.exit(1);
  });
