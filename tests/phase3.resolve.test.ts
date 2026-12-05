/**
 * Phase 3 — shared SOCIAL `/resolve` + authority isolation
 * (`src/bots/authorityOps.ts` `resolveSocialMarket`).
 *
 * Independently re-asserts the fail-closed resolution order:
 *   NOT_FOUND → PRICE_PYTH → ALREADY_RESOLVED → UNAUTHORIZED →
 *   OPERATOR_DISABLED (AUTHORITY_OPS_ENABLED=false).
 *
 * An authorized caller who reaches the authority gate receives
 * `OPERATOR_DISABLED` (NOT `UNAUTHORIZED`) when auth is off — which is the
 * observable proof that the badged `resolver_wallet` and configured operator
 * ID are both *accepted* before the flag gate.
 *
 * Also performs a static blast-radius audit across `src/bots/*`,
 * `src/workers/*`, `src/web/*` and `src/index.ts`.
 *
 * Strictly `$0` / offline: fake DB + fake config. No RPC, no `.env`.
 */
import { describe, expect, test } from "bun:test";

import { loadConfig } from "../src/config";
import {
  resolveSocialMarket,
  type ResolveSocialMarketParams,
} from "../src/bots/authorityOps";

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
} as const;

function config() {
  return loadConfig({ ...MINIMAL_ENV });
}

const RESOLVER_WALLET = "ResolverWallet1111111111111111111111111111";
const OTHER_WALLET = "OtherWallet111111111111111111111111111111111";

function marketRow(overrides: Record<string, unknown> = {}) {
  return {
    marketPda: "MarketPda1111111111111111111111111111111111",
    shortCode: "WGN-SOC1",
    marketType: "SOCIAL",
    status: "LIVE",
    winningSide: null,
    resolverWallet: RESOLVER_WALLET,
    ...overrides,
  };
}

function userRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "user-1",
    tgId: null,
    discordId: 111n,
    walletPubkey: OTHER_WALLET,
    username: "alice",
    ...overrides,
  };
}

interface FakeDbState {
  selects: unknown[][];
}

function makeDb(selectSequence: unknown[][]) {
  const state: FakeDbState = { selects: [...selectSequence] };
  const db: Record<string, unknown> = {
    select: () => {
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
    update: () => {
      const builder: Record<string, unknown> = {};
      builder.set = () => builder;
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
  return db as never;
}

function baseParams(overrides: Partial<ResolveSocialMarketParams>): ResolveSocialMarketParams {
  return {
    db: makeDb([[marketRow()]]),
    config: config(),
    platform: "DISCORD",
    platformUserId: "111",
    operatorIds: [],
    shortCode: "WGN-SOC1",
    winningSide: "YES",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Fail-closed order
// ---------------------------------------------------------------------------

describe("resolveSocialMarket — fail-closed order", () => {
  test("unknown code → NOT_FOUND", async () => {
    const result = await resolveSocialMarket(
      baseParams({ db: makeDb([[]]) }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("NOT_FOUND");
  });

  test("PRICE_PYTH market → PRICE_PYTH (never social-resolved)", async () => {
    const result = await resolveSocialMarket(
      baseParams({ db: makeDb([[marketRow({ marketType: "PRICE_PYTH" })]]) }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("PRICE_PYTH");
  });

  test("already-resolved DB market (winningSide set) → ALREADY_RESOLVED", async () => {
    const result = await resolveSocialMarket(
      baseParams({ db: makeDb([[marketRow({ winningSide: "YES" })]]) }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("ALREADY_RESOLVED");
  });

  test("already-resolved DB market (status RESOLVED) → ALREADY_RESOLVED", async () => {
    const result = await resolveSocialMarket(
      baseParams({ db: makeDb([[marketRow({ status: "RESOLVED" })]]) }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("ALREADY_RESOLVED");
  });

  test("non-operator with a mismatched wallet → UNAUTHORIZED", async () => {
    const result = await resolveSocialMarket(
      baseParams({
        db: makeDb([[marketRow()], [userRow()]]),
        operatorIds: [],
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("UNAUTHORIZED");
  });

  test("missing caller record with no operator id → UNAUTHORIZED", async () => {
    const result = await resolveSocialMarket(
      baseParams({ db: makeDb([[marketRow()], []]), operatorIds: [] }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("UNAUTHORIZED");
  });
});

describe("resolveSocialMarket — accepted identities hit the flag gate, not UNAUTHORIZED", () => {
  test("badged resolver_wallet is accepted (→ OPERATOR_DISABLED, not UNAUTHORIZED)", async () => {
    const result = await resolveSocialMarket(
      baseParams({
        db: makeDb([[marketRow()], [userRow({ walletPubkey: RESOLVER_WALLET })]]),
        operatorIds: [],
        config: config(), // AUTHORITY_OPS_ENABLED=false
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("OPERATOR_DISABLED");
      expect(result.message).toContain("AUTHORITY_OPS_ENABLED=false");
    }
  });

  test("configured operator ID is accepted (→ OPERATOR_DISABLED)", async () => {
    const result = await resolveSocialMarket(
      baseParams({
        db: makeDb([[marketRow()], [userRow()]]),
        operatorIds: ["111"],
        config: config(),
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("OPERATOR_DISABLED");
  });

  test("TELEGRAM operator is accepted the same way", async () => {
    const result = await resolveSocialMarket(
      baseParams({
        db: makeDb([
          [marketRow()],
          [userRow({ tgId: 222n, discordId: null })],
        ]),
        platform: "TELEGRAM",
        platformUserId: "222",
        operatorIds: ["222"],
        config: config(),
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("OPERATOR_DISABLED");
  });

  test("AUTHORITY_OPS_ENABLED=false is rejected even for an authorized resolver", async () => {
    const result = await resolveSocialMarket(
      baseParams({
        db: makeDb([[marketRow()], [userRow({ walletPubkey: RESOLVER_WALLET })]]),
        operatorIds: ["111"],
        config: config(),
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("OPERATOR_DISABLED");
      expect(result.message).toContain("AUTHORITY_OPS_ENABLED=false");
    }
  });
});

// ---------------------------------------------------------------------------
// Static blast-radius audit
// ---------------------------------------------------------------------------

const FORBIDDEN_IDENTIFIERS = [
  "FEE_ROUTER_PRIVATE_KEY",
  "feeRouterPrivateKey",
  "RELAYER_PRIVATE_KEY",
  "relayerPrivateKey",
  "WAGENN_MASTER_KEK_HEX",
  "wagennMasterKekHex",
] as const;

function listTs(relDir: string): string[] {
  const dir = `${import.meta.dir}/../${relDir}`;
  try {
    return Array.from(new Bun.Glob("**/*.ts").scanSync({ cwd: dir })).map(
      (file) => `${relDir}/${file}`,
    );
  } catch {
    return [];
  }
}

describe("Phase 3 blast-radius audit (zero forbidden secret identifiers)", () => {
  test("src/bots, src/workers, src/web and src/index.ts never read private keys", async () => {
    const files = [
      ...listTs("src/bots"),
      ...listTs("src/workers"),
      ...listTs("src/web"),
      "src/index.ts",
    ];
    expect(files.length).toBeGreaterThan(0);

    const offenders: string[] = [];
    for (const file of files) {
      const text = await Bun.file(`${import.meta.dir}/../${file}`).text();
      for (const token of FORBIDDEN_IDENTIFIERS) {
        if (text.includes(token)) offenders.push(`${file}:${token}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("authorityOps.ts is the only resolution entry and avoids hot-path keys", async () => {
    const text = await Bun.file(
      `${import.meta.dir}/../src/bots/authorityOps.ts`,
    ).text();
    expect(text).toContain("resolveMarketWithAuthority");
    expect(text).toContain("authorityOpsEnabled");
    for (const token of FORBIDDEN_IDENTIFIERS) {
      expect(text).not.toContain(token);
    }
  });
});
