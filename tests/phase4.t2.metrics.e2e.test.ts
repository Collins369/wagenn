/**
 * Phase 4 Stage 1 (`P4-T2`) — MOCKED end-to-end proof/metrics reconciliation.
 *
 * This is a simulated (no live chain / no real Postgres) seam test:
 *   - a fake DB row set drives the REAL `createMetricsSnapshotLoader`, which
 *     must split the stored combined proof `"<resolution> | claim: <url>…"`;
 *   - `renderMetricsJson` must expose `resolutionProofUrl` + `claimProofUrls`
 *     for ≥2 resolved markets;
 *   - `renderMetricsHtml` must link the resolution + per-claim proofs;
 *   - the real `createApp` `/api/metrics` + `/metrics` routes surface them;
 *   - public cards (`renderMarketCard` / `renderDiscordMarketCard`) must STRIP
 *     the ` | claim:` segment, showing only the resolution proof.
 *
 * Labelled MOCKED: it proves the parsing/rendering contract, not live data.
 */
import { describe, expect, test } from "bun:test";

import { loadConfig } from "../src/config";
import {
  BETA_DISCLOSURE,
  createApp,
  createMetricsSnapshotLoader,
  renderMetricsHtml,
  renderMetricsJson,
  type MetricsSnapshot,
} from "../src/web/server";
import {
  renderDiscordMarketCard,
  renderMarketCard,
  type MarketCardModel,
} from "../src/bots/cardRenderer";

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
} as const;

function config() {
  return loadConfig({
    ...MINIMAL_ENV,
    DEV_SAFETY_CAPS: "true",
    LIVE_TRADING_ENABLED: "false",
    AUTHORITY_OPS_ENABLED: "false",
    PYTH_RESOLVER_ENABLED: "false",
  });
}

const RES1 = "https://solscan.io/tx/RES1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const C1 = "https://solscan.io/tx/CLAIM1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const C2 = "https://solscan.io/tx/CLAIM2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const RES2 = "https://solscan.io/tx/RES2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const C3 = "https://solscan.io/tx/CLAIM3aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

/** Fake DB: the loader issues exactly 6 `select` awaits in a fixed order. */
function loaderDb(marketRows: unknown[]) {
  const queue: unknown[][] = [
    [{ count: 3 }], // users
    [{ count: 3 }], // markets
    [{ count: 9, volume: "12500000", predictFees: "2009059" }], // trades
    [{ count: 1 }], // group syndications
    [{ total: "1250000" }], // fee ledger
    marketRows, // market rows
  ];
  const db: any = {
    select: () => {
      const rows = queue.shift() ?? [];
      const b: any = {};
      const chain = () => b;
      b.from = chain;
      b.where = chain;
      b.orderBy = chain;
      b.limit = chain;
      b.then = (resolve: any, reject: any) =>
        Promise.resolve(rows).then(resolve, reject);
      return b;
    },
  };
  return db;
}

function resolvedRows() {
  return [
    {
      marketPda: "PdaRES111111111111111111111111111111111111",
      shortCode: "WGN-RES1",
      question: "Will SOL close above $200?",
      status: "RESOLVED",
      resolverHandle: "pyth",
      poolUsdcE6: 10_000_000n,
      volumeUsdcE6: 5_000_000n,
      // Combined proof: resolution first, then two claim proofs.
      resolutionProofUrl: `${RES1} | claim: ${C1} | claim: ${C2}`,
    },
    {
      marketPda: "PdaRES222222222222222222222222222222222222",
      shortCode: "WGN-RES2",
      question: "Will BTC close above $90k?",
      status: "RESOLVED",
      resolverHandle: "admin",
      poolUsdcE6: 20_000_000n,
      volumeUsdcE6: 7_000_000n,
      resolutionProofUrl: `${RES2} | claim: ${C3}`,
    },
    {
      marketPda: "PdaLIVE33333333333333333333333333333333333",
      shortCode: "WGN-LIVE",
      question: "Still trading?",
      status: "LIVE",
      resolverHandle: null,
      poolUsdcE6: null,
      volumeUsdcE6: null,
      resolutionProofUrl: null,
    },
  ];
}

async function loadSnapshot(): Promise<MetricsSnapshot> {
  const loader = createMetricsSnapshotLoader(loaderDb(resolvedRows()) as never);
  return loader();
}

function model(overrides: Partial<MarketCardModel> = {}): MarketCardModel {
  return {
    shortCode: "WGN-RES1",
    question: "Will SOL close above $200?",
    status: "RESOLVED",
    yesPriceBps: 6_200,
    poolUsdcE6: 10_000_000n,
    volumeUsdcE6: 5_000_000n,
    uniqueTraders: 3,
    chatCount: 1,
    expiryTs: 2_000_000_000n,
    resolver: { kind: "AUTO" },
    devSafetyCaps: true,
    presetAsset: "USDC",
    asset: "USDC",
    winningSide: "YES",
    resolutionProofUrl: `${RES1} | claim: ${C1} | claim: ${C2}`,
    ...overrides,
  };
}

describe("P4-T2 (mocked) — metrics loader splits resolution vs claim proofs", () => {
  test("loader separates resolutionProofUrl and claimProofUrls", async () => {
    const snapshot = await loadSnapshot();
    expect(snapshot.marketRows).toHaveLength(3);

    const res1 = snapshot.marketRows.find((r) => r.shortCode === "WGN-RES1")!;
    expect(res1.resolutionProofUrl).toBe(RES1);
    expect(res1.claimProofUrls).toEqual([C1, C2]);

    const res2 = snapshot.marketRows.find((r) => r.shortCode === "WGN-RES2")!;
    expect(res2.resolutionProofUrl).toBe(RES2);
    expect(res2.claimProofUrls).toEqual([C3]);

    const live = snapshot.marketRows.find((r) => r.shortCode === "WGN-LIVE")!;
    expect(live.resolutionProofUrl).toBeNull();
    expect(live.claimProofUrls).toEqual([]);
  });

  test("/api/metrics JSON exposes resolution + claim proofs for ≥2 markets", async () => {
    const snapshot = await loadSnapshot();
    const json = renderMetricsJson(snapshot) as {
      markets: Array<{
        shortCode: string;
        resolutionProofUrl: string | null;
        claimProofUrls: string[];
      }>;
      betaDisclosure: string;
    };
    const withClaims = json.markets.filter(
      (m) => Array.isArray(m.claimProofUrls) && m.claimProofUrls.length > 0,
    );
    expect(withClaims.length).toBeGreaterThanOrEqual(2);
    const res1 = json.markets.find((m) => m.shortCode === "WGN-RES1")!;
    expect(res1.resolutionProofUrl).toBe(RES1);
    expect(res1.claimProofUrls).toEqual([C1, C2]);
    expect(json.betaDisclosure).toContain("$10–$100");
  });

  test("HTML dashboard renders Resolution + Claim links", async () => {
    const snapshot = await loadSnapshot();
    const html = renderMetricsHtml(snapshot);
    expect(html).toContain(">Resolution</a>");
    expect(html).toContain(">Claim 1</a>");
    expect(html).toContain(">Claim 2</a>");
    expect(html).toContain(RES1);
    expect(html).toContain(C1);
    expect(html).toContain(C3);
    expect(html).toContain("$10–$100");
    expect(html).toContain(BETA_DISCLOSURE.replace(/&/g, "&amp;")); // escaped disclosure
  });

  test("real /api/metrics + /metrics routes surface the proof fields", async () => {
    const app = createApp({
      config: config(),
      loadMetrics: async () => loadSnapshot(),
    });
    const apiRes = await app.request("/api/metrics");
    expect(apiRes.status).toBe(200);
    const body = (await apiRes.json()) as {
      markets: Array<{ shortCode: string; resolutionProofUrl: string; claimProofUrls: string[] }>;
    };
    const res1 = body.markets.find((m) => m.shortCode === "WGN-RES1")!;
    expect(res1.resolutionProofUrl).toBe(RES1);
    expect(res1.claimProofUrls).toEqual([C1, C2]);

    const htmlRes = await app.request("/metrics");
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain(">Resolution</a>");
    expect(html).toContain(">Claim 1</a>");
  });
});

describe("P4-T2 (mocked) — cards strip the claim segment", () => {
  test("Telegram card shows only the resolution proof", () => {
    const text = renderMarketCard(model());
    expect(text).toContain(`Proof: <a href="${RES1}">Solscan</a>`);
    expect(text).not.toContain("claim:");
    expect(text).not.toContain(C1);
    expect(text).not.toContain(C2);
  });

  test("Discord card body shows only the resolution proof", () => {
    const card = renderDiscordMarketCard(model());
    expect(card.embed.description).toContain(`Proof: [Solscan](${RES1})`);
    expect(card.embed.description).not.toContain("claim:");
    expect(card.embed.description).not.toContain(C1);
  });
});
