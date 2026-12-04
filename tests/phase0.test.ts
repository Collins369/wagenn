/**
 * Phase 0 unit tests — Wagenn (Mainnet-First v2.2).
 *
 * These tests independently re-assert the Phase 0 contracts (config safety,
 * mainnet genesis guard, URL key injection, 6-table integer schema, SDK
 * surface) rather than delegating to `scripts/verify-phase0.ts`.
 *
 * No network calls and no real `.env` reads: every config test passes an
 * explicit environment source.
 */
import { describe, expect, test } from "bun:test";

import { getTableConfig } from "drizzle-orm/pg-core";
import * as sdk from "@pm-amm/sdk";
import { Connection, PublicKey } from "@solana/web3.js";

import {
  DEV_SAFETY_CAPS,
  EnvSchema,
  MAINNET_GENESIS_HASH,
  MAINNET_USDC_MINT,
  PREDICT_PROGRAM_ID,
  applyApiKeyQuery,
  assertMainnetGenesis,
  loadConfig,
} from "../src/config";
import {
  feeLedger,
  groupSyndications,
  lpPositions,
  markets,
  trades,
  users,
} from "../src/db/schema";
import { redactUrl, resolveSelection } from "../scripts/verify-phase0";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
} as const;

function withEnv(overrides: Record<string, string | undefined>) {
  return { ...MINIMAL_ENV, ...overrides };
}

function captureError(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  throw new Error("expected the function to throw, but it returned normally");
}

/** Extract the SQL default text from a Drizzle column default. */
function defaultText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "boolean"
  ) {
    return String(value);
  }
  const obj = value as { queryChunks?: unknown[]; value?: unknown };
  if (Array.isArray(obj.queryChunks)) {
    return obj.queryChunks
      .map((chunk) => {
        if (typeof chunk === "string") return chunk;
        if (chunk && typeof chunk === "object") {
          const inner = chunk as { value?: unknown };
          if (Array.isArray(inner.value)) return inner.value.join("");
          if (inner.value !== undefined) return String(inner.value);
        }
        return "";
      })
      .join("");
  }
  if (obj.value !== undefined) return String(obj.value);
  return String(value);
}

type TableConfig = ReturnType<typeof getTableConfig>;

const TABLE_CONFIGS: ReadonlyMap<string, TableConfig> = new Map([
  ["users", getTableConfig(users)],
  ["markets", getTableConfig(markets)],
  ["group_syndications", getTableConfig(groupSyndications)],
  ["lp_positions", getTableConfig(lpPositions)],
  ["trades", getTableConfig(trades)],
  ["fee_ledger", getTableConfig(feeLedger)],
]);

function tableConfig(pgName: string): TableConfig {
  const config = TABLE_CONFIGS.get(pgName);
  if (!config) throw new Error(`table config not found: ${pgName}`);
  return config;
}

function indexColumnsOf(index: {
  config: { columns: unknown[] };
}): string[] {
  return index.config.columns
    .map((column) => {
      const maybe = column as { name?: string };
      return typeof maybe?.name === "string" ? maybe.name : null;
    })
    .filter((name): name is string => name !== null);
}

function sameColumns(actual: string[], expected: string[]): boolean {
  return (
    actual.length === expected.length &&
    actual.every((name, i) => name === expected[i])
  );
}

function hasUnique(config: TableConfig, columns: string[]): boolean {
  if (columns.length === 1) {
    const single = config.columns.some(
      (column) => column.name === columns[0] && column.isUnique,
    );
    if (single) return true;
  }
  const viaIndex = config.indexes.some(
    (index) => index.config.unique && sameColumns(indexColumnsOf(index), columns),
  );
  if (viaIndex) return true;
  return config.uniqueConstraints.some((constraint) =>
    sameColumns(
      constraint.columns.map((column) => column.name),
      columns,
    ),
  );
}

function hasIndex(config: TableConfig, columns: string[]): boolean {
  return config.indexes.some((index) =>
    sameColumns(indexColumnsOf(index), columns),
  );
}

const FLOAT_TYPE = /^(real|double precision|numeric|decimal|float4|float8|float|money)\b/i;

// ---------------------------------------------------------------------------
// loadConfig — mainnet safety + DEV_SAFETY_CAPS
// ---------------------------------------------------------------------------

describe("loadConfig", () => {
  test("accepts a minimal mainnet env and defaults devSafetyCaps=true", () => {
    const cfg = loadConfig(withEnv({}));
    expect(cfg.devSafetyCaps).toBe(true);
    // The raw env boolean flowing through AppConfig.
    expect(cfg.DEV_SAFETY_CAPS).toBe(true);
    expect(cfg.databaseUrl).toBe(MINIMAL_ENV.DATABASE_URL);
    expect(cfg.heliusRpcUrl).toBe(MINIMAL_ENV.HELIUS_RPC_URL);
    expect(cfg.heliusWsUrl).toBe(MINIMAL_ENV.HELIUS_WS_URL);
    expect(cfg.liveTradingEnabled).toBe(false);
  });

  test("exposes the exact integer DEV_SAFETY_CAPS in micro-units", () => {
    expect(DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6).toBe(2_000_000n);
    expect(DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9).toBe(30_000_000n);
    expect(DEV_SAFETY_CAPS.MAX_SEED_USDC_E6).toBe(10_000_000n);
    expect(Object.isFrozen(DEV_SAFETY_CAPS)).toBe(true);
  });

  test("rejects devnet RPC URL", () => {
    expect(() =>
      loadConfig(withEnv({ HELIUS_RPC_URL: "https://api.devnet.solana.com" })),
    ).toThrow(/mainnet-beta|devnet/i);
  });

  test("rejects testnet RPC URL", () => {
    expect(() =>
      loadConfig(withEnv({ HELIUS_RPC_URL: "https://api.testnet.solana.com" })),
    ).toThrow(/mainnet-beta|testnet/i);
  });

  test("rejects devnet/testnet WebSocket URL", () => {
    expect(() =>
      loadConfig(withEnv({ HELIUS_WS_URL: "wss://api.devnet.solana.com" })),
    ).toThrow(/mainnet-beta|devnet/i);
    expect(() =>
      loadConfig(withEnv({ HELIUS_WS_URL: "wss://api.testnet.solana.com" })),
    ).toThrow(/mainnet-beta|testnet/i);
  });

  test("rejects plaintext http:// RPC URL", () => {
    expect(() =>
      loadConfig(withEnv({ HELIUS_RPC_URL: "http://mainnet.helius-rpc.com" })),
    ).toThrow(/https/i);
  });

  test("rejects plaintext ws:// WebSocket URL", () => {
    expect(() =>
      loadConfig(withEnv({ HELIUS_WS_URL: "ws://mainnet.helius-rpc.com" })),
    ).toThrow(/wss/i);
  });

  test("rejects LIVE_TRADING_ENABLED=true without the full key set", () => {
    const error = captureError(() =>
      loadConfig(withEnv({ LIVE_TRADING_ENABLED: "true" })),
    );
    expect(error.message).toContain("RELAYER_PRIVATE_KEY");
    // Check #2: hot live trading must never require the authority private key.
    expect(error.message).not.toContain("FEE_ROUTER_PRIVATE_KEY");
    expect(error.message).toContain("FEE_ROUTER_PUBKEY");
    expect(error.message).toContain("WAGENN_MASTER_KEK_HEX");
  });

  test("rejects PYTH_RESOLVER_ENABLED=true without PYTH_API_KEY", () => {
    expect(() =>
      loadConfig(withEnv({ PYTH_RESOLVER_ENABLED: "true" })),
    ).toThrow(/PYTH_API_KEY/);
  });

  test("accepts LIVE_TRADING_ENABLED=true only with the full key set", () => {
    const cfg = loadConfig(
      withEnv({
        LIVE_TRADING_ENABLED: "true",
        RELAYER_PRIVATE_KEY: "relayer-test-secret",
        FEE_ROUTER_PRIVATE_KEY: "fee-router-test-secret",
        FEE_ROUTER_PUBKEY: "FeeRouterPubkey1111111111111111111111111111",
        WAGENN_MASTER_KEK_HEX: "a".repeat(64),
      }),
    );
    expect(cfg.liveTradingEnabled).toBe(true);
  });

  test("accepts PYTH_RESOLVER_ENABLED=true when PYTH_API_KEY is present", () => {
    const cfg = loadConfig(
      withEnv({ PYTH_RESOLVER_ENABLED: "true", PYTH_API_KEY: "pyth-test-key" }),
    );
    expect(cfg.PYTH_RESOLVER_ENABLED).toBe(true);
  });

  test("redacts secret values from thrown validation errors", () => {
    const secret = "S3CR3T_DO_NOT_LEAK_9f8e7d";
    // A valid-looking private key is supplied, but the other required keys are
    // absent; the resulting error must name the missing keys, never the value.
    const error = captureError(() =>
      loadConfig(
        withEnv({
          LIVE_TRADING_ENABLED: "true",
          RELAYER_PRIVATE_KEY: secret,
        }),
      ),
    );
    expect(error.message).not.toContain(secret);
    // LIVE_TRADING_ENABLED now requires the PUBLIC fee-router key only.
    expect(error.message).toContain("FEE_ROUTER_PUBKEY");
    expect(error.message).not.toContain("FEE_ROUTER_PRIVATE_KEY");

    // A malformed RPC URL that embeds a secret must not echo the secret.
    const urlError = captureError(() =>
      loadConfig(withEnv({ HELIUS_RPC_URL: `http://${secret}.example.com` })),
    );
    expect(urlError.message).not.toContain(secret);
  });
});

// ---------------------------------------------------------------------------
// assertMainnetGenesis — startup guard
// ---------------------------------------------------------------------------

describe("assertMainnetGenesis", () => {
  test("resolves on the exact Mainnet-Beta genesis hash", async () => {
    const connection = {
      getGenesisHash: async () => MAINNET_GENESIS_HASH,
    };
    await expect(assertMainnetGenesis(connection)).resolves.toBe(
      MAINNET_GENESIS_HASH,
    );
  });

  test("throws immediately on a devnet/wrong genesis hash (single call, no retry)", async () => {
    const devnetGenesis = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
    let calls = 0;
    const connection = {
      getGenesisHash: async () => {
        calls += 1;
        return devnetGenesis;
      },
    };
    await expect(assertMainnetGenesis(connection)).rejects.toThrow(
      /genesis hash mismatch/,
    );
    expect(calls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// applyApiKeyQuery — OrbitFlare key injection
// ---------------------------------------------------------------------------

describe("applyApiKeyQuery", () => {
  test("adds ?api_key= when the parameter is absent", () => {
    const result = applyApiKeyQuery("https://rpc.orbitflare.com", "KEY123");
    expect(new URL(result).searchParams.get("api_key")).toBe("KEY123");
  });

  test("preserves an existing ?api_key= parameter", () => {
    const result = applyApiKeyQuery(
      "https://rpc.orbitflare.com?api_key=EXISTING",
      "NEW",
    );
    expect(new URL(result).searchParams.get("api_key")).toBe("EXISTING");
    expect(result).not.toContain("NEW");
  });

  test("preserves other query params while adding the key", () => {
    const result = applyApiKeyQuery(
      "https://rpc.orbitflare.com?cluster=mainnet",
      "KEY123",
    );
    const url = new URL(result);
    expect(url.searchParams.get("cluster")).toBe("mainnet");
    expect(url.searchParams.get("api_key")).toBe("KEY123");
  });

  test("returns the URL unchanged when no key is supplied", () => {
    const input = "https://rpc.orbitflare.com";
    expect(applyApiKeyQuery(input, undefined)).toBe(input);
  });
});

// ---------------------------------------------------------------------------
// verify-phase0 CLI selection + URL redaction (security of printed output)
// ---------------------------------------------------------------------------

describe("verify-phase0 CLI", () => {
  test("defaults to --all when no flag is passed", () => {
    const selection = resolveSelection([]);
    expect(selection).toEqual(
      new Set(["static", "sdk", "db", "rpc"]),
    );
  });

  test("--all selects every phase-0 probe", () => {
    const selection = resolveSelection(["--all"]);
    expect(selection).toEqual(
      new Set(["static", "sdk", "db", "rpc"]),
    );
  });

  test("--static --sdk does not implicitly enable db or rpc", () => {
    const selection = resolveSelection(["--static", "--sdk"]);
    expect(selection).toEqual(new Set(["static", "sdk"]));
    expect(selection.has("db")).toBe(false);
    expect(selection.has("rpc")).toBe(false);
  });

  test("rejects unknown flags", () => {
    expect(() => resolveSelection(["--bogus"])).toThrow(/Unknown flag/);
  });

  test("redactUrl strips API keys, query params, and credentials", () => {
    expect(
      redactUrl("https://mainnet.helius-rpc.com/?api_key=SECRET_VALUE"),
    ).toBe("https://mainnet.helius-rpc.com");
    const redacted = redactUrl("https://user:password@host.example/rpc?x=1");
    expect(redacted).not.toContain("password");
    expect(redacted).not.toContain("SECRET_VALUE");
    expect(redactUrl(undefined)).toBe("(unset)");
  });
});

// ---------------------------------------------------------------------------
// src/db/schema.ts — 6-table integer schema contract
// ---------------------------------------------------------------------------

describe("db schema", () => {
  test("defines all 6 exact PostgreSQL table names", () => {
    expect(tableConfig("users").name).toBe("users");
    expect(tableConfig("markets").name).toBe("markets");
    expect(tableConfig("group_syndications").name).toBe("group_syndications");
    expect(tableConfig("lp_positions").name).toBe("lp_positions");
    expect(tableConfig("trades").name).toBe("trades");
    expect(tableConfig("fee_ledger").name).toBe("fee_ledger");
  });

  test("contains zero floating-point columns across all tables", () => {
    const offenders: string[] = [];
    for (const [tableName, config] of TABLE_CONFIGS) {
      for (const column of config.columns) {
        if (FLOAT_TYPE.test(column.getSQLType())) {
          offenders.push(`${tableName}.${column.name}:${column.getSQLType()}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("all monetary/amount columns are bigint", () => {
    const expectations: Array<[string, string]> = [
      ["users", "tg_id"],
      ["users", "discord_id"],
      ["users", "max_tx_usdc_e6"],
      ["markets", "strike_price_e6"],
      ["markets", "expiry_ts"],
      ["markets", "target_usdc_e6"],
      ["markets", "pool_usdc_e6"],
      ["markets", "volume_usdc_e6"],
      ["group_syndications", "lp_deposited_usdc_e6"],
      ["group_syndications", "volume_usdc_e6"],
      ["lp_positions", "lp_shares_raw"],
      ["lp_positions", "usdc_contributed_e6"],
      ["lp_positions", "fee_rebate_accrued_e6"],
      ["trades", "input_amount_raw"],
      ["trades", "usdc_amount_e6"],
      ["trades", "shares_delta_raw"],
      ["trades", "creator_fee_usdc_e6"],
      ["trades", "ata_rent_reimb_usdc_e6"],
      ["fee_ledger", "amount_usdc_e6"],
    ];
    for (const [tableName, columnName] of expectations) {
      const column = tableConfig(tableName).columns.find(
        (candidate) => candidate.name === columnName,
      );
      expect(column).toBeDefined();
      expect(column?.getSQLType().toLowerCase()).toBe("bigint");
    }
  });

  test("all basis-point columns are integer", () => {
    const expectations: Array<[string, string]> = [
      ["markets", "yes_price_bps"],
      ["group_syndications", "last_rendered_bps"],
      ["trades", "exec_price_bps"],
    ];
    for (const [tableName, columnName] of expectations) {
      const column = tableConfig(tableName).columns.find(
        (candidate) => candidate.name === columnName,
      );
      expect(column).toBeDefined();
      expect(column?.getSQLType().toLowerCase()).toBe("integer");
    }
  });

  test("trades.source_platform is NOT NULL (Phase 1+ writer contract)", () => {
    const column = tableConfig("trades").columns.find(
      (candidate) => candidate.name === "source_platform",
    );
    expect(column).toBeDefined();
    expect(column?.notNull).toBe(true);
  });

  test("required unique constraints/indexes exist (semantic column sets)", () => {
    expect(hasUnique(tableConfig("users"), ["tg_id"])).toBe(true);
    expect(hasUnique(tableConfig("users"), ["discord_id"])).toBe(true);
    expect(hasUnique(tableConfig("users"), ["wallet_pubkey"])).toBe(true);
    expect(hasUnique(tableConfig("markets"), ["short_code"])).toBe(true);
    expect(hasUnique(tableConfig("markets"), ["canonical_hash"])).toBe(true);
    expect(
      hasUnique(tableConfig("group_syndications"), [
        "market_pda",
        "platform",
        "chat_id",
      ]),
    ).toBe(true);
    expect(hasUnique(tableConfig("trades"), ["pm_amm_tx_sig"])).toBe(true);
  });

  test("required non-unique indexes exist", () => {
    expect(
      hasIndex(tableConfig("lp_positions"), ["market_pda", "user_id"]),
    ).toBe(true);
    expect(
      hasIndex(tableConfig("fee_ledger"), ["settled", "beneficiary_wallet"]),
    ).toBe(true);
  });

  test("users.max_tx_usdc_e6 defaults to 25000000 micro-USDC", () => {
    const column = tableConfig("users").columns.find(
      (candidate) => candidate.name === "max_tx_usdc_e6",
    );
    expect(column).toBeDefined();
    expect(column?.getSQLType().toLowerCase()).toBe("bigint");
    expect(column?.hasDefault).toBe(true);
    expect(defaultText(column?.default).replace(/_/g, "")).toBe("25000000");
  });

  test("EnvSchema key set is covered by the 6-table schema tests' env", () => {
    // Guard: the minimal test env must satisfy every required config key so the
    // config tests above prove the real schema, not a partially-valid one.
    const schemaKeys = Object.keys(EnvSchema.shape);
    const minimalKeys = new Set(Object.keys(MINIMAL_ENV));
    const requiredInMinimal = ["DATABASE_URL", "HELIUS_RPC_URL", "HELIUS_WS_URL"];
    for (const key of requiredInMinimal) {
      expect(schemaKeys).toContain(key);
      expect(minimalKeys.has(key)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// @pm-amm/sdk — runtime surface
// ---------------------------------------------------------------------------

describe("@pm-amm/sdk", () => {
  test("exports the core helpers/constants", () => {
    expect(typeof sdk.PmAmmClient).toBe("function");
    expect(typeof sdk.deriveMarketPda).toBe("function");
    expect(typeof sdk.deriveVaultPda).toBe("function");
    expect(typeof sdk.deriveLpPosition).toBe("function");
    expect(typeof sdk.randomU48).toBe("function");
    expect(sdk.SWAP_FEE_BPS).toBe(200);
    expect(typeof sdk.CU).toBe("object");
    expect(typeof sdk.SEEDS).toBe("object");
  });

  test("PmAmmClient.readOnly exposes ix/send methods and PDA helpers", () => {
    const connection = new Connection(
      "https://api.mainnet-beta.solana.com",
      "confirmed",
    );
    const client = sdk.PmAmmClient.readOnly(
      connection,
      new PublicKey(PREDICT_PROGRAM_ID),
      new PublicKey(MAINNET_USDC_MINT),
    );

    for (const method of [
      "initializeVault",
      "vaultCommit",
      "launchVaultMarket",
      "claimCommitter",
      "refundCommit",
      "initializeMarket",
      "depositLiquidity",
      "withdrawLiquidity",
      "swap",
      "resolveMarket",
      "claimWinnings",
    ] as const) {
      expect(typeof client.ix[method]).toBe("function");
    }

    for (const method of [
      "createVault",
      "vaultCommit",
      "launchVaultMarket",
      "claimCommitter",
      "refundCommit",
      "createMarket",
      "depositLiquidity",
      "withdrawLiquidity",
      "swap",
      "resolveMarket",
      "claimWinnings",
    ] as const) {
      expect(typeof client.send[method]).toBe("function");
    }

    for (const helper of [
      "marketPda",
      "yesMint",
      "noMint",
      "marketVault",
      "lpPosition",
      "vaultPda",
      "vaultCollateral",
      "commitPosition",
    ] as const) {
      expect(typeof client[helper]).toBe("function");
    }
  });
});
