/**
 * Hono HTTP surface for Phase 2:
 *   GET  /health        — liveness + phase/WS/poolCache/caps (no DB query)
 *   POST /webhook/tg    — constant-time secret check; registered only in
 *                         webhook mode (absent dependency => 404)
 *   GET  /api/metrics   — PII-free JSON telemetry from live Postgres
 *   GET  /metrics       — escaped server-rendered dashboard with CSP
 *
 * Strict privacy: the metrics payload never exposes user ids, usernames,
 * encrypted keys, wallet pubkeys, or chat identifiers.
 */
import { createHash, timingSafeEqual } from "crypto";
import { desc, sql } from "drizzle-orm";
import { Hono } from "hono";

import type { AppConfig } from "../config";
import type { Database } from "../db";
import {
  feeLedger,
  groupSyndications,
  markets,
  trades,
  users,
} from "../db/schema";

/** Telegram webhook body cap (1 MiB). */
export const MAX_WEBHOOK_BYTES = 1024 * 1024;

/** Mandatory unaudited-beta disclosure. */
export const BETA_DISCLOSURE =
  "Beta · PREDICT pm-AMM is currently unaudited · Micro-stakes ($10–$100) recommended";

/** Content-Security-Policy for the server-rendered dashboard. */
const METRICS_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Format integer micro-USDC as an exact decimal string (never exponent form). */
export function formatUsdcE6(value: bigint): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / 1_000_000n;
  const frac = abs % 1_000_000n;
  return `${negative ? "-" : ""}${whole.toString()}.${frac
    .toString()
    .padStart(6, "0")}`;
}

/**
 * Constant-time comparison of the Telegram webhook secret. Both inputs are
 * SHA-256 hashed first, so `timingSafeEqual` always sees equal-length buffers
 * and cannot leak the expected secret's length.
 */
export function verifyTelegramSecret(
  received: unknown,
  expected: unknown,
): boolean {
  if (
    typeof received !== "string" ||
    typeof expected !== "string" ||
    received.length === 0 ||
    expected.length === 0
  ) {
    return false;
  }
  const a = createHash("sha256").update(received, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Read a request body while enforcing a hard byte cap. Returns `null` as soon
 * as the cumulative size exceeds `maxBytes` (the stream is cancelled, so an
 * unbounded payload is never buffered in memory).
 */
interface ByteStreamReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(reason?: unknown): Promise<void>;
  releaseLock(): void;
}

interface ByteStream {
  getReader(): ByteStreamReader;
}

async function readBoundedBody(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const reader = (stream as unknown as ByteStream).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released/cancelled.
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Snapshot types
// ---------------------------------------------------------------------------

export interface MetricsMarketRow {
  readonly shortCode: string;
  readonly question: string;
  readonly status: string;
  readonly resolverHandle: string | null;
  readonly solscanUrl: string;
  readonly poolUsdcE6?: bigint;
  readonly volumeUsdcE6?: bigint;
  /** Resolution proof URL (Solscan tx or Pyth snapshot), claim URLs stripped. */
  readonly resolutionProofUrl?: string | null;
  /** Per-user payout proof URLs extracted from the stored combined proof. */
  readonly claimProofUrls?: string[];
}

export interface MetricsSnapshot {
  readonly walletCount: number;
  readonly marketCount: number;
  readonly tradeCount: number;
  readonly syndicatedChatCount: number;
  readonly volumeUsdcE6: bigint;
  readonly predictFeesUsdcE6: bigint;
  readonly creatorFeesUsdcE6: bigint;
  readonly solscan: Array<{ readonly label: string; readonly url: string }>;
  readonly marketRows: MetricsMarketRow[];
  readonly betaDisclosure: string;
}

export interface HealthSnapshot {
  readonly status: string;
  readonly phase: number;
  readonly chain: string;
  readonly genesisVerified: boolean;
  readonly ws: unknown;
  readonly poolCache: unknown;
  readonly devSafetyCaps: boolean;
  readonly liveTradingEnabled: boolean;
  readonly authorityOpsEnabled?: boolean;
  /** True when the Discord bot has logged in and is serving interactions. */
  readonly discordReady?: boolean;
  /** True when the Pyth auto-resolver worker is enabled. */
  readonly pythResolverEnabled?: boolean;
  /** True when Jupiter Prediction (Phase 8) is enabled. */
  readonly jupPredictEnabled?: boolean;
}

export interface WebAppDeps {
  readonly config: AppConfig;
  readonly db?: unknown;
  /** Injected webhook handler — presence enables `/webhook/tg`. */
  readonly webhook?: (request: Request) => Promise<Response>;
  readonly loadMetrics?: () => Promise<MetricsSnapshot> | MetricsSnapshot;
  readonly loadHealth?: () => HealthSnapshot;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** Build the PII-free metrics JSON body (money stays exact decimal strings). */
export function renderMetricsJson(
  snapshot: MetricsSnapshot,
): Record<string, unknown> {
  return {
    generatedAt: new Date().toISOString(),
    walletCount: snapshot.walletCount,
    marketCount: snapshot.marketCount,
    tradeCount: snapshot.tradeCount,
    syndicatedChatCount: snapshot.syndicatedChatCount,
    volumeUsdcE6: formatUsdcE6(snapshot.volumeUsdcE6),
    predictFeesUsdcE6: formatUsdcE6(snapshot.predictFeesUsdcE6),
    predictProtocolFeeUsdcE6: formatUsdcE6(snapshot.predictFeesUsdcE6),
    creatorFeesUsdcE6: formatUsdcE6(snapshot.creatorFeesUsdcE6),
    solscan: snapshot.solscan.map((link) => ({
      label: link.label,
      url: link.url,
    })),
    markets: snapshot.marketRows.map((row) => ({
      shortCode: row.shortCode,
      question: row.question,
      status: row.status,
      resolverHandle: row.resolverHandle,
      solscanUrl: row.solscanUrl,
      poolUsdcE6: formatUsdcE6(row.poolUsdcE6 ?? 0n),
      volumeUsdcE6: formatUsdcE6(row.volumeUsdcE6 ?? 0n),
      resolutionProofUrl: row.resolutionProofUrl ?? null,
      claimProofUrls: row.claimProofUrls ?? [],
    })),
    betaDisclosure: snapshot.betaDisclosure,
  };
}

/** Server-render the escaped HTML metrics dashboard. */
export function renderMetricsHtml(snapshot: MetricsSnapshot): string {
  const marketRows = snapshot.marketRows
    .map((row) => {
      const proofs = [
        `<a href="${escapeHtml(row.solscanUrl)}" rel="noopener noreferrer">Solscan</a>`,
        ...(row.resolutionProofUrl
          ? [
              `<a href="${escapeHtml(row.resolutionProofUrl)}" rel="noopener noreferrer">Resolution</a>`,
            ]
          : []),
        ...(row.claimProofUrls ?? []).map(
          (url, index) =>
            `<a href="${escapeHtml(url)}" rel="noopener noreferrer">Claim ${index + 1}</a>`,
        ),
      ].join(" · ");
      return `<tr>
      <td>${escapeHtml(row.shortCode)}</td>
      <td>${escapeHtml(row.question)}</td>
      <td>${escapeHtml(row.status)}</td>
      <td>${escapeHtml(row.resolverHandle ?? "—")}</td>
      <td>${proofs}</td>
    </tr>`;
    })
    .join("\n");

  const proofLinks = snapshot.solscan
    .map(
      (link) =>
        `<li><a href="${escapeHtml(link.url)}" rel="noopener noreferrer">${escapeHtml(
          link.label,
        )}</a></li>`,
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Wagenn · Live Metrics</title>
<style>
  :root { color-scheme: dark; }
  body { font-family: system-ui, sans-serif; margin: 0; padding: 2rem; background: #0b0f14; color: #e6edf3; }
  h1 { margin: 0 0 .25rem; }
  .beta { color: #f0b429; font-weight: 600; margin: .5rem 0 1.5rem; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 1rem; margin-bottom: 2rem; }
  .card { background: #121a23; border: 1px solid #22303d; border-radius: 10px; padding: 1rem; }
  .card .label { color: #8b98a5; font-size: .8rem; text-transform: uppercase; letter-spacing: .05em; }
  .card .value { font-size: 1.5rem; font-weight: 700; margin-top: .35rem; }
  table { width: 100%; border-collapse: collapse; margin-top: 1rem; }
  th, td { text-align: left; padding: .6rem; border-bottom: 1px solid #22303d; vertical-align: top; }
  th { color: #8b98a5; font-size: .8rem; text-transform: uppercase; }
  a { color: #58a6ff; }
  ul { padding-left: 1.2rem; }
</style>
</head>
<body>
<h1>⚡ Wagenn Live Metrics</h1>
<p class="beta">${escapeHtml(snapshot.betaDisclosure)}</p>
<section class="cards">
  <div class="card"><div class="label">Wallets</div><div class="value">${snapshot.walletCount}</div></div>
  <div class="card"><div class="label">Markets</div><div class="value">${snapshot.marketCount}</div></div>
  <div class="card"><div class="label">Trades</div><div class="value">${snapshot.tradeCount}</div></div>
  <div class="card"><div class="label">Syndicated Chats</div><div class="value">${snapshot.syndicatedChatCount}</div></div>
  <div class="card"><div class="label">Volume (USDC)</div><div class="value">${formatUsdcE6(snapshot.volumeUsdcE6)}</div></div>
  <div class="card"><div class="label">PREDICT Fees (USDC)</div><div class="value">${formatUsdcE6(snapshot.predictFeesUsdcE6)}</div></div>
  <div class="card"><div class="label">Creator Fees (USDC)</div><div class="value">${formatUsdcE6(snapshot.creatorFeesUsdcE6)}</div></div>
</section>
<h2>Markets</h2>
<table>
  <thead><tr><th>Code</th><th>Question</th><th>Status</th><th>Resolver</th><th>Proof</th></tr></thead>
  <tbody>
${marketRows}
  </tbody>
</table>
<h2>Solscan Proofs</h2>
<ul>${proofLinks}</ul>
</body>
</html>`;
}

const SAFE_503_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>Wagenn · Metrics unavailable</title></head>
<body><h1>Metrics temporarily unavailable</h1><p>Please try again shortly.</p></body></html>`;

function metricHeaders(): Record<string, string> {
  return {
    "content-security-policy": METRICS_CSP,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
}

function emptySnapshot(): MetricsSnapshot {
  return {
    walletCount: 0,
    marketCount: 0,
    tradeCount: 0,
    syndicatedChatCount: 0,
    volumeUsdcE6: 0n,
    predictFeesUsdcE6: 0n,
    creatorFeesUsdcE6: 0n,
    solscan: [],
    marketRows: [],
    betaDisclosure: BETA_DISCLOSURE,
  };
}

async function resolveMetrics(deps: WebAppDeps): Promise<MetricsSnapshot> {
  if (!deps.loadMetrics) return emptySnapshot();
  return await deps.loadMetrics();
}

function defaultHealth(deps: WebAppDeps): HealthSnapshot {
  return {
    status: "ok",
    phase: 3,
    chain: "mainnet-beta",
    genesisVerified: false,
    ws: null,
    poolCache: { size: 0, staleCount: 0 },
    devSafetyCaps: deps.config.devSafetyCaps,
    liveTradingEnabled: deps.config.liveTradingEnabled,
    authorityOpsEnabled: deps.config.authorityOpsEnabled,
    discordReady: false,
    pythResolverEnabled: deps.config.PYTH_RESOLVER_ENABLED,
    jupPredictEnabled: deps.config.JUP_PREDICT_ENABLED,
  };
}

// ---------------------------------------------------------------------------
// App factory
// ---------------------------------------------------------------------------

export function createApp(deps: WebAppDeps): Hono {
  const app = new Hono();

  app.get("/health", (c) => {
    const health = deps.loadHealth ? deps.loadHealth() : defaultHealth(deps);
    return c.json({ ...health, timestamp: new Date().toISOString() });
  });

  if (deps.webhook) {
    const webhook = deps.webhook;
    app.post("/webhook/tg", async (c) => {
      const expected = deps.config.TG_WEBHOOK_SECRET ?? "";
      const received = c.req.header("x-telegram-bot-api-secret-token");
      if (!verifyTelegramSecret(received, expected)) {
        return c.json({ error: "unauthorized" }, 401);
      }

      // M4: reject oversized payloads BEFORE buffering anything.
      const declaredLength = Number(c.req.header("content-length") ?? "");
      if (
        Number.isFinite(declaredLength) &&
        declaredLength > MAX_WEBHOOK_BYTES
      ) {
        return c.json({ error: "payload_too_large" }, 413);
      }

      let body: Uint8Array;
      try {
        const stream = c.req.raw.body;
        const read = stream
          ? await readBoundedBody(stream, MAX_WEBHOOK_BYTES)
          : new Uint8Array(0);
        if (read === null) {
          return c.json({ error: "payload_too_large" }, 413);
        }
        body = read;
      } catch {
        return c.json({ error: "bad_request" }, 400);
      }

      const forwarded = new Request(c.req.url, {
        method: "POST",
        headers: new Headers(c.req.raw.headers),
        body,
      });
      return await webhook(forwarded);
    });
  }

  app.get("/api/metrics", async (c) => {
    try {
      const snapshot = await resolveMetrics(deps);
      return c.json(renderMetricsJson(snapshot));
    } catch {
      return c.json({ error: "metrics_unavailable" }, 503);
    }
  });

  app.get("/metrics", async (c) => {
    try {
      const snapshot = await resolveMetrics(deps);
      const response = c.html(renderMetricsHtml(snapshot));
      for (const [key, value] of Object.entries(metricHeaders())) {
        response.headers.set(key, value);
      }
      return response;
    } catch {
      const response = c.html(SAFE_503_HTML, 503);
      for (const [key, value] of Object.entries(metricHeaders())) {
        response.headers.set(key, value);
      }
      return response;
    }
  });

  app.notFound((c) => c.json({ error: "not_found" }, 404));
  return app;
}

/** Back-compat aliases for callers expecting `createWebApp` / `createServer`. */
export const createWebApp = createApp;
export const createServer = createApp;

// ---------------------------------------------------------------------------
// Live Postgres metrics loader
// ---------------------------------------------------------------------------

function toBigInt(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return BigInt(Math.trunc(value));
  }
  if (typeof value === "string" && /^-?\d+$/.test(value)) {
    return BigInt(value);
  }
  return 0n;
}

function toInt(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (typeof value === "string" && /^-?\d+$/.test(value)) {
    return Number(value);
  }
  if (typeof value === "bigint") return Number(value);
  return 0;
}

/** Build a PII-free metrics loader backed by the live Postgres 6-table schema. */
export function createMetricsSnapshotLoader(
  db: Database,
): () => Promise<MetricsSnapshot> {
  return async () => {
    const [userAgg] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(users);

    const [marketAgg] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(markets);

    const [tradeAgg] = await db
      .select({
        count: sql<number>`count(*)::int`,
        volume: sql<string>`coalesce(sum(${trades.usdcAmountE6}), 0)::text`,
        predictFees: sql<string>`coalesce(sum(${trades.creatorFeeUsdcE6}), 0)::text`,
      })
      .from(trades);

    const [syndAgg] = await db
      .select({
        count: sql<number>`count(distinct (${groupSyndications.platform}, ${groupSyndications.chatId}))::int`,
      })
      .from(groupSyndications);

    const [feeAgg] = await db
      .select({
        total: sql<string>`coalesce(sum(${feeLedger.amountUsdcE6}), 0)::text`,
      })
      .from(feeLedger);

    const marketRowsRaw = await db
      .select({
        marketPda: markets.marketPda,
        shortCode: markets.shortCode,
        question: markets.question,
        status: markets.status,
        resolverHandle: markets.resolverHandle,
        poolUsdcE6: markets.poolUsdcE6,
        volumeUsdcE6: markets.volumeUsdcE6,
        resolutionProofUrl: markets.resolutionProofUrl,
      })
      .from(markets)
      .orderBy(desc(markets.updatedAt))
      .limit(50);

    const marketRows: MetricsMarketRow[] = marketRowsRaw.map((row) => {
      const combined = row.resolutionProofUrl ?? null;
      const parts = combined ? combined.split(" | claim:") : [];
      const resolutionProofUrl = parts[0]?.trim() || null;
      const claimProofUrls = parts
        .slice(1)
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      return {
        shortCode: row.shortCode,
        question: row.question,
        status: row.status,
        resolverHandle: row.resolverHandle ?? null,
        solscanUrl: `https://solscan.io/account/${row.marketPda}`,
        poolUsdcE6: toBigInt(row.poolUsdcE6),
        volumeUsdcE6: toBigInt(row.volumeUsdcE6),
        resolutionProofUrl,
        claimProofUrls,
      };
    });

    return {
      walletCount: toInt(userAgg?.count),
      marketCount: toInt(marketAgg?.count),
      tradeCount: toInt(tradeAgg?.count),
      syndicatedChatCount: toInt(syndAgg?.count),
      volumeUsdcE6: toBigInt(tradeAgg?.volume),
      predictFeesUsdcE6: toBigInt(tradeAgg?.predictFees),
      creatorFeesUsdcE6: toBigInt(feeAgg?.total),
      solscan: marketRows.map((row) => ({
        label: row.shortCode,
        url: row.solscanUrl,
      })),
      marketRows,
      betaDisclosure: BETA_DISCLOSURE,
    };
  };
}
