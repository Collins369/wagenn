#!/usr/bin/env bun
/**
 * Phase 0 verification harness — Wagenn (Mainnet-First v2.2).
 *
 * Read-only by construction. This script NEVER signs or broadcasts a Solana
 * transaction and NEVER prints secret material (RPC API keys, bot tokens,
 * private keys, DATABASE_URL credentials). URLs are redacted to scheme+host.
 *
 * Usage:
 *   bun run scripts/verify-phase0.ts            # default: --all
 *   bun run scripts/verify-phase0.ts --static   # schema / config / repo hygiene
 *   bun run scripts/verify-phase0.ts --sdk      # @pm-amm/sdk surface + versions
 *   bun run scripts/verify-phase0.ts --db       # live Postgres schema audit
 *   bun run scripts/verify-phase0.ts --rpc      # read-only mainnet RPC + WS probe
 *   bun run scripts/verify-phase0.ts --static --sdk
 *
 * Exit code: 0 when every executed check passes, 1 when any check fails,
 * 2 on an invalid invocation.
 */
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
import { getTableConfig } from "drizzle-orm/pg-core";

/** Repo root, one level above this `scripts/` directory (Bun-native paths). */
const ROOT = import.meta.dir.replace(/[\\/]scripts$/, "");
const joinPath = (...parts: string[]): string => parts.join("/");

// ---------------------------------------------------------------------------
// Result tracking
// ---------------------------------------------------------------------------

type Status = "PASS" | "FAIL" | "INFO";

interface CheckResult {
  readonly section: string;
  readonly name: string;
  readonly status: Status;
  readonly detail?: string;
}

const results: CheckResult[] = [];

function record(
  section: string,
  name: string,
  ok: boolean,
  detail?: string,
): boolean {
  const status: Status = ok ? "PASS" : "FAIL";
  results.push({ section, name, status, detail });
  const suffix = detail ? ` — ${detail}` : "";
  console.log(`  [${status}] ${name}${suffix}`);
  return ok;
}

function info(section: string, name: string, detail?: string): void {
  results.push({ section, name, status: "INFO", detail });
  const suffix = detail ? ` — ${detail}` : "";
  console.log(`  [INFO] ${name}${suffix}`);
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

/** Redact a URL to `scheme://host` only (drops path, query, userinfo). */
export function redactUrl(raw: string | undefined): string {
  if (!raw) return "(unset)";
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}`;
  } catch {
    return "[redacted]";
  }
}

/**
 * Sanitize a diagnostic message so no connection URL, credentials, or API key
 * query parameter can leak into stdout/reports.
 */
export function sanitizeMessage(message: string): string {
  return message
    .replace(/(postgres(?:ql)?:\/\/)[^\s"']+/gi, "$1[redacted]")
    .replace(/\b(?:https?|wss?):\/\/[^\s"']+/gi, (match) => redactUrl(match))
    .replace(
      /([?&](?:api_key|api-key|token|access_token|key)=)[^&\s"']+/gi,
      "$1[redacted]",
    );
}

/** Extract a human-readable default value from a Drizzle column. */
export function describeDefault(value: unknown): string | null {
  if (value === undefined || value === null) return null;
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

const FLOAT_SQL_TYPE = /^(real|double precision|numeric|decimal|float4|float8|float|money)\b/i;
const FLOAT_COLUMN_TYPE = /PgReal|PgDoublePrecision|PgNumeric|PgFloat|PgMoney/i;

interface ColumnLike {
  readonly name: string;
  readonly isUnique?: boolean;
  readonly uniqueName?: string;
  readonly notNull?: boolean;
  getSQLType(): string;
  readonly columnType?: string;
}

export function isFloatColumn(column: ColumnLike): boolean {
  return (
    FLOAT_SQL_TYPE.test(column.getSQLType()) ||
    FLOAT_COLUMN_TYPE.test(String(column.columnType ?? ""))
  );
}

function indexColumns(index: { config: { columns: unknown[] } }): string[] {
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

interface TableConfigLike {
  readonly name: string;
  readonly columns: ColumnLike[];
  readonly indexes: { config: { name?: string; unique: boolean; columns: unknown[] } }[];
  readonly uniqueConstraints: { columns: ColumnLike[]; getName(): string | undefined }[];
}

function findUnique(config: TableConfigLike, columns: string[]): string[] {
  const names: string[] = [];
  if (columns.length === 1) {
    for (const column of config.columns) {
      if (column.isUnique && column.name === columns[0]) {
        names.push(column.uniqueName ?? `${config.name}_${column.name}_unique`);
      }
    }
  }
  for (const index of config.indexes) {
    if (index.config.unique && sameColumns(indexColumns(index), columns)) {
      names.push(index.config.name ?? "(unnamed unique index)");
    }
  }
  for (const constraint of config.uniqueConstraints) {
    const cols = constraint.columns.map((column) => column.name);
    if (sameColumns(cols, columns)) {
      names.push(constraint.getName() ?? "(unnamed unique constraint)");
    }
  }
  return names;
}

function findIndex(config: TableConfigLike, columns: string[]): string[] {
  const names: string[] = [];
  for (const index of config.indexes) {
    if (sameColumns(indexColumns(index), columns)) {
      names.push(index.config.name ?? "(unnamed index)");
    }
  }
  return names;
}

// ---------------------------------------------------------------------------
// --static
// ---------------------------------------------------------------------------

const EXPECTED_TABLES: ReadonlyArray<{ key: string; pgName: string }> = [
  { key: "users", pgName: "users" },
  { key: "markets", pgName: "markets" },
  { key: "groupSyndications", pgName: "group_syndications" },
  { key: "lpPositions", pgName: "lp_positions" },
  { key: "trades", pgName: "trades" },
  { key: "feeLedger", pgName: "fee_ledger" },
];

/** Required uniqueness, expressed semantically (column set), not by DB name. */
const REQUIRED_UNIQUES: ReadonlyArray<{
  table: string;
  exported: string;
  columns: string[];
  requestedName: string;
}> = [
  { table: "users", exported: "users", columns: ["tg_id"], requestedName: "users_tg_id_uq" },
  { table: "users", exported: "users", columns: ["discord_id"], requestedName: "users_discord_id_uq" },
  { table: "users", exported: "users", columns: ["wallet_pubkey"], requestedName: "users_wallet_pubkey_uq" },
  { table: "markets", exported: "markets", columns: ["short_code"], requestedName: "markets_short_code_uq" },
  { table: "markets", exported: "markets", columns: ["canonical_hash"], requestedName: "markets_canonical_hash_uq" },
  {
    table: "group_syndications",
    exported: "group_syndications",
    columns: ["market_pda", "platform", "chat_id"],
    requestedName: "group_syndications_market_platform_chat_uq",
  },
  { table: "trades", exported: "trades", columns: ["pm_amm_tx_sig"], requestedName: "trades_pm_amm_tx_sig_uq" },
];

const REQUIRED_INDEXES: ReadonlyArray<{
  table: string;
  columns: string[];
  requestedName: string;
}> = [
  {
    table: "lp_positions",
    columns: ["market_pda", "user_id"],
    requestedName: "lp_positions_market_user_idx",
  },
  {
    table: "fee_ledger",
    columns: ["settled", "beneficiary_wallet"],
    requestedName: "fee_ledger_settled_beneficiary_idx",
  },
];

/** Monetary / amount columns that MUST be `bigint` (int8) minor units. */
const REQUIRED_BIGINT: ReadonlyArray<{ table: string; column: string }> = [
  { table: "users", column: "tg_id" },
  { table: "users", column: "discord_id" },
  { table: "users", column: "max_tx_usdc_e6" },
  { table: "markets", column: "strike_price_e6" },
  { table: "markets", column: "expiry_ts" },
  { table: "markets", column: "target_usdc_e6" },
  { table: "markets", column: "pool_usdc_e6" },
  { table: "markets", column: "volume_usdc_e6" },
  { table: "group_syndications", column: "lp_deposited_usdc_e6" },
  { table: "group_syndications", column: "volume_usdc_e6" },
  { table: "lp_positions", column: "lp_shares_raw" },
  { table: "lp_positions", column: "usdc_contributed_e6" },
  { table: "lp_positions", column: "fee_rebate_accrued_e6" },
  { table: "trades", column: "input_amount_raw" },
  { table: "trades", column: "usdc_amount_e6" },
  { table: "trades", column: "shares_delta_raw" },
  { table: "trades", column: "creator_fee_usdc_e6" },
  { table: "trades", column: "ata_rent_reimb_usdc_e6" },
  { table: "fee_ledger", column: "amount_usdc_e6" },
];

/** Basis-point columns that MUST be `integer`. */
const REQUIRED_INTEGER: ReadonlyArray<{ table: string; column: string }> = [
  { table: "markets", column: "yes_price_bps" },
  { table: "group_syndications", column: "last_rendered_bps" },
  { table: "trades", column: "exec_price_bps" },
];

/** Columns the Phase 1+ writers rely on being strictly `NOT NULL`. */
const REQUIRED_NOT_NULL: ReadonlyArray<{ table: string; column: string }> = [
  { table: "trades", column: "source_platform" },
];

const SENSITIVE_KEY =
  /(SECRET|TOKEN|PRIVATE|KEK|API_KEY|DATABASE_URL|RPC_URL|WS_URL)/i;
const PLACEHOLDER = /(your_|your-|<|changeme|change_me|example|placeholder|user:password|xxxx|dummy|test_)/i;
const SECRET_VALUE_PATTERN = /(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{16,}|xox[bap]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

function parseEnvFile(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key) map.set(key, value);
  }
  return map;
}

export async function runStatic(): Promise<void> {
  section("STATIC — Drizzle schema, config, Dockerfile, repo hygiene");

  const tableConfigs: Record<string, TableConfigLike & { name: string }> = {
    users: getTableConfig(users) as unknown as TableConfigLike,
    markets: getTableConfig(markets) as unknown as TableConfigLike,
    groupSyndications: getTableConfig(groupSyndications) as unknown as TableConfigLike,
    lpPositions: getTableConfig(lpPositions) as unknown as TableConfigLike,
    trades: getTableConfig(trades) as unknown as TableConfigLike,
    feeLedger: getTableConfig(feeLedger) as unknown as TableConfigLike,
  };

  // 1. Exact PG table names.
  for (const expected of EXPECTED_TABLES) {
    const cfg = tableConfigs[expected.key];
    record(
      "static",
      `table "${expected.pgName}" exists in schema.ts`,
      !!cfg && cfg.name === expected.pgName,
      cfg ? `actual="${cfg.name}"` : "missing",
    );
  }

  // 2. Zero floating-point columns, anywhere.
  const floatColumns: string[] = [];
  for (const cfg of Object.values(tableConfigs)) {
    for (const column of cfg.columns) {
      if (isFloatColumn(column)) {
        floatColumns.push(`${cfg.name}.${column.name} (${column.getSQLType()})`);
      }
    }
  }
  record(
    "static",
    "zero floating-point columns (real/double precision/numeric/decimal)",
    floatColumns.length === 0,
    floatColumns.length === 0 ? "none found" : floatColumns.join(", "),
  );

  // 3. Monetary/amount columns are bigint.
  for (const expected of REQUIRED_BIGINT) {
    const cfg = tableConfigs[tableKeyOf(expected.table)];
    const column = cfg?.columns.find((c) => c.name === expected.column);
    const sqlType = column ? column.getSQLType().toLowerCase() : "(missing)";
    record(
      "static",
      `${expected.table}.${expected.column} is bigint`,
      sqlType === "bigint",
      sqlType,
    );
  }

  // 4. bps columns are integer.
  for (const expected of REQUIRED_INTEGER) {
    const cfg = tableConfigs[tableKeyOf(expected.table)];
    const column = cfg?.columns.find((c) => c.name === expected.column);
    const sqlType = column ? column.getSQLType().toLowerCase() : "(missing)";
    record(
      "static",
      `${expected.table}.${expected.column} is integer (bps)`,
      sqlType === "integer",
      sqlType,
    );
  }

  // 4b. Required NOT NULL columns (Phase 1+ writer contract).
  for (const expected of REQUIRED_NOT_NULL) {
    const cfg = tableConfigs[tableKeyOf(expected.table)];
    const column = cfg?.columns.find((c) => c.name === expected.column);
    record(
      "static",
      `${expected.table}.${expected.column} is NOT NULL`,
      column?.notNull === true,
      column ? `notNull=${column.notNull}` : "missing",
    );
  }

  // 4c. DEV_SAFETY_CAPS locks: default true + exact integer caps.
  // Parse a SYNTHETIC env (no secrets) to prove the schema default, then check
  // the exported frozen caps constant.
  {
    const parsed = EnvSchema.parse({
      DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
      HELIUS_RPC_URL: "https://mainnet.example.invalid/?api_key=placeholder",
      HELIUS_WS_URL: "wss://mainnet.example.invalid/?api_key=placeholder",
    });
    record(
      "static",
      "DEV_SAFETY_CAPS defaults to true",
      parsed.DEV_SAFETY_CAPS === true,
      `default=${String(parsed.DEV_SAFETY_CAPS)}`,
    );
    record(
      "static",
      "DEV_SAFETY_CAPS caps = $2.00 / 0.03 SOL / $10.00 (exact bigint)",
      DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6 === 2_000_000n &&
        DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9 === 30_000_000n &&
        DEV_SAFETY_CAPS.MAX_SEED_USDC_E6 === 10_000_000n,
      `${DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6}/${DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9}/${DEV_SAFETY_CAPS.MAX_SEED_USDC_E6}`,
    );
  }

  // 5. Required uniqueness (semantic column sets) + record actual names.
  const namingDivergence: string[] = [];
  for (const requirement of REQUIRED_UNIQUES) {
    const cfg = tableConfigs[tableKeyOf(requirement.table)];
    const found = cfg ? findUnique(cfg, requirement.columns)
      : [];
    record(
      "static",
      `UNIQUE(${requirement.table}(${requirement.columns.join(", ")})) exists`,
      found.length > 0,
      found.length > 0 ? `index/constraint: ${found.join(", ")}` : "not found",
    );
    if (found.length > 0 && !found.includes(requirement.requestedName)) {
      namingDivergence.push(
        `${requirement.requestedName} -> ${found.join(", ")}`,
      );
    }
  }

  // 6. Required non-unique indexes.
  for (const requirement of REQUIRED_INDEXES) {
    const cfg = tableConfigs[tableKeyOf(requirement.table)];
    const found = cfg ? findIndex(cfg, requirement.columns) : [];
    record(
      "static",
      `INDEX(${requirement.table}(${requirement.columns.join(", ")})) exists`,
      found.length > 0,
      found.length > 0 ? `index: ${found.join(", ")}` : "not found",
    );
    if (found.length > 0 && !found.includes(requirement.requestedName)) {
      namingDivergence.push(
        `${requirement.requestedName} -> ${found.join(", ")}`,
      );
    }
  }
  if (namingDivergence.length > 0) {
    info(
      "static",
      "index-name divergence from delegation wording (semantic invariant holds)",
      namingDivergence.join("; "),
    );
  }

  // 7. max_tx_usdc_e6 default is semantically 25000000 (SQL literal workaround).
  {
    const cfg = tableConfigs.users;
    const column = cfg?.columns.find((c) => c.name === "max_tx_usdc_e6") as
      | (ColumnLike & { readonly hasDefault?: boolean; readonly default?: unknown })
      | undefined;
    const defaultText = column ? describeDefault(column.default) : null;
    const normalized = defaultText ? defaultText.replace(/_/g, "") : null;
    record(
      "static",
      "users.max_tx_usdc_e6 default = 25000000 (micro-USDC)",
      !!column &&
        column.getSQLType().toLowerCase() === "bigint" &&
        column.hasDefault === true &&
        normalized !== null &&
        normalized.includes("25000000"),
      `type=${column?.getSQLType() ?? "(missing)"} default=${defaultText ?? "(none)"}`,
    );
  }

  // 8. .env.example key set matches EnvSchema exactly.
  {
    const envExamplePath = joinPath(ROOT, ".env.example");
    const envExample = parseEnvFile(await Bun.file(envExamplePath).text());
    const schemaKeys = new Set(Object.keys(EnvSchema.shape));
    const exampleKeys = new Set(envExample.keys());
    const missing = [...schemaKeys].filter((key) => !exampleKeys.has(key));
    const extra = [...exampleKeys].filter((key) => !schemaKeys.has(key));
    record(
      "static",
      ".env.example keys match src/config.ts EnvSchema exactly",
      missing.length === 0 && extra.length === 0,
      `missing=[${missing.join(", ")}] extra=[${extra.join(", ")}]`,
    );

    // 9. .env.example carries no real secrets.
    const offending: string[] = [];
    for (const [key, value] of envExample) {
      if (value === "") continue;
      if (SENSITIVE_KEY.test(key) && !PLACEHOLDER.test(value)) {
        offending.push(key);
      }
      if (SECRET_VALUE_PATTERN.test(value)) offending.push(`${key} (secret pattern)`);
    }
    record(
      "static",
      ".env.example contains zero real secrets",
      offending.length === 0,
      offending.length === 0 ? "only placeholders/empty" : offending.join(", "),
    );
  }

  // 10. Dockerfile base image + no .env copy.
  {
    const dockerfile = await Bun.file(joinPath(ROOT, "Dockerfile")).text();
    record(
      "static",
      "Dockerfile FROM oven/bun:1-alpine",
      /^FROM\s+oven\/bun:1-alpine\b/m.test(dockerfile),
    );
    const copyLines = dockerfile
      .split(/\r?\n/)
      .filter((line) => /^\s*(COPY|ADD)\b/.test(line));
    const copiesEnv = copyLines.some((line) => {
      const withoutExample = line.replace(/\.env\.example/g, "__ENV_EXAMPLE__");
      return /(^|[\s/])\.env(\s|$|["'])/.test(withoutExample);
    });
    const broadCopy = copyLines.some((line) => /^\s*(COPY|ADD)\s+\.\s+/.test(line));
    record(
      "static",
      "Dockerfile never copies .env (and has no broad COPY . context)",
      !copiesEnv && !broadCopy,
      copiesEnv ? "explicit .env copy found" : broadCopy ? "broad COPY . found" : "clean",
    );
  }

  // 11. .env ignored + not tracked.
  {
    const gitignore = await Bun.file(joinPath(ROOT, ".gitignore")).text();
    const ignoresEnv = gitignore
      .split(/\r?\n/)
      .map((line) => line.trim())
      .some((line) => line === ".env" || line === ".env*" || line === ".env.*");
    record("static", ".gitignore ignores .env", ignoresEnv);

    const tracked = Bun.spawnSync(["git", "ls-files", ".env"], { cwd: ROOT });
    const trackedOut = tracked.stdout.toString().trim();
    record(
      "static",
      ".env is not tracked by git (git ls-files .env empty)",
      tracked.exitCode === 0 && trackedOut === "",
      trackedOut === "" ? "empty" : `unexpected: ${trackedOut}`,
    );

    const ignored = Bun.spawnSync(["git", "check-ignore", "-q", ".env"], { cwd: ROOT });
    record(
      "static",
      "git check-ignore confirms .env is ignored",
      ignored.exitCode === 0,
      `exit=${ignored.exitCode}`,
    );
  }

  // 12. No Phase 1+ application files leaked into placeholder dirs.
  {
    const phaseDirs = ["src/wallet", "src/core", "src/bots", "src/workers", "src/web"];
    for (const dir of phaseDirs) {
      const abs = joinPath(ROOT, dir);
      let entries: string[];
      try {
        entries = [
          ...new Bun.Glob("*").scanSync({ cwd: abs, dot: true, onlyFiles: false }),
        ].filter((entry) => entry !== ".gitkeep");
      } catch {
        record("static", `${dir}/ exists`, false, "directory missing");
        continue;
      }
      record(
        "static",
        `${dir}/ contains only .gitkeep`,
        entries.length === 0,
        entries.length === 0 ? "clean" : `leaked: ${entries.join(", ")}`,
      );
    }
  }
}

function tableKeyOf(pgName: string): string {
  const found = EXPECTED_TABLES.find((entry) => entry.pgName === pgName);
  return found ? found.key : pgName;
}

// ---------------------------------------------------------------------------
// --sdk
// ---------------------------------------------------------------------------

const SDK_EXPORTS = [
  "PmAmmClient",
  "deriveMarketPda",
  "deriveVaultPda",
  "deriveLpPosition",
  "randomU48",
  "SWAP_FEE_BPS",
  "CU",
  "SEEDS",
] as const;

const IX_METHODS = [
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
] as const;

const SEND_METHODS = [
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
] as const;

const PDA_HELPERS = [
  "marketPda",
  "yesMint",
  "noMint",
  "marketVault",
  "lpPosition",
  "vaultPda",
  "vaultCollateral",
  "commitPosition",
] as const;

const EXPECTED_VERSIONS: ReadonlyArray<{ pkg: string; version: string }> = [
  { pkg: "@solana/web3.js", version: "1.98.4" },
  { pkg: "@anchor-lang/core", version: "1.2.2" },
  { pkg: "@solana/spl-token", version: "0.4.15" },
  { pkg: "@pm-amm/sdk", version: "0.2.0" },
];

export async function runSdk(): Promise<void> {
  section("SDK — @pm-amm/sdk runtime surface & pinned peer versions");

  const sdk = (await import("@pm-amm/sdk")) as Record<string, unknown>;
  for (const name of SDK_EXPORTS) {
    const value = sdk[name];
    const ok =
      value !== undefined &&
      (name === "SWAP_FEE_BPS" ? typeof value === "number" : true);
    record("sdk", `exports ${name}`, ok, typeof value);
  }

  // Version pins from node_modules package.json.
  for (const expected of EXPECTED_VERSIONS) {
    let actual = "(missing)";
    try {
      const pkg = (await Bun.file(
        joinPath(ROOT, "node_modules", expected.pkg, "package.json"),
      ).json()) as { version?: string };
      actual = pkg.version ?? "(unknown)";
    } catch (error) {
      actual = `(error: ${error instanceof Error ? error.message : String(error)})`;
    }
    record(
      "sdk",
      `${expected.pkg}@${expected.version}`,
      actual === expected.version,
      actual,
    );
  }

  // Instantiate a read-only client against a NON-network Connection object.
  const { Connection, PublicKey } = (await import("@solana/web3.js")) as typeof import("@solana/web3.js");
  const connection = new Connection("https://api.mainnet-beta.solana.com", "confirmed");
  const Client = sdk.PmAmmClient as {
    readOnly(
      connection: InstanceType<typeof Connection>,
      programId: InstanceType<typeof PublicKey>,
      collateralMint: InstanceType<typeof PublicKey>,
    ): Record<string, unknown>;
  };
  record("sdk", "PmAmmClient.readOnly is a function", typeof Client.readOnly === "function");

  let client: Record<string, unknown> | undefined;
  try {
    client = Client.readOnly(
      connection,
      new PublicKey(PREDICT_PROGRAM_ID),
      new PublicKey(MAINNET_USDC_MINT),
    );
    record("sdk", "PmAmmClient.readOnly instantiates cleanly (no network)", true);
  } catch (error) {
    record(
      "sdk",
      "PmAmmClient.readOnly instantiates cleanly (no network)",
      false,
      error instanceof Error ? sanitizeMessage(error.message) : sanitizeMessage(String(error)),
    );
  }

  if (client) {
    const ix = client.ix as Record<string, unknown> | undefined;
    for (const method of IX_METHODS) {
      record(
        "sdk",
        `client.ix.${method} exists`,
        !!ix && typeof ix[method] === "function",
      );
    }
    const send = client.send as Record<string, unknown> | undefined;
    for (const method of SEND_METHODS) {
      record(
        "sdk",
        `client.send.${method} exists`,
        !!send && typeof send[method] === "function",
      );
    }
    for (const helper of PDA_HELPERS) {
      record(
        "sdk",
        `client.${helper} PDA helper exists`,
        typeof client[helper] === "function",
      );
    }
  }
}

// ---------------------------------------------------------------------------
// --db  (read-only SQL; never logs DATABASE_URL)
// ---------------------------------------------------------------------------

export async function runDb(): Promise<void> {
  section("DB — live Postgres schema audit (read-only)");

  let cfg;
  try {
    cfg = loadConfig();
  } catch (error) {
    record(
      "db",
      "loadConfig()",
      false,
      error instanceof Error ? sanitizeMessage(error.message) : sanitizeMessage(String(error)),
    );
    return;
  }
  info("db", "DATABASE_URL", "<redacted>");

  const { createDbClient } = await import("../src/db/index");
  const sql = createDbClient(cfg.databaseUrl);
  try {
    const ping = await sql`SELECT 1 AS ok`;
    record("db", "SELECT 1", ping.length === 1 && Number(ping[0]?.ok) === 1);

    const tables = await sql<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name
    `;
    const tableNames = new Set(tables.map((row) => row.table_name));
    for (const expected of EXPECTED_TABLES) {
      record(
        "db",
        `table "${expected.pgName}" exists in Postgres`,
        tableNames.has(expected.pgName),
      );
    }

    const columns = await sql<
      {
        table_name: string;
        column_name: string;
        data_type: string;
        udt_name: string;
        is_nullable: string;
      }[]
    >`
      SELECT table_name, column_name, data_type, udt_name, is_nullable
      FROM information_schema.columns
      WHERE table_schema = 'public'
      ORDER BY table_name, ordinal_position
    `;
    const columnType = new Map<string, string>();
    const columnNullable = new Map<string, string>();
    for (const row of columns) {
      const key = `${row.table_name}.${row.column_name}`;
      columnType.set(key, row.data_type.toLowerCase());
      columnNullable.set(key, row.is_nullable);
    }

    const dbFloats = columns.filter(
      (row) =>
        ["real", "double precision", "numeric", "decimal", "money"].includes(
          row.data_type.toLowerCase(),
        ) ||
        ["float4", "float8", "numeric", "money"].includes(row.udt_name.toLowerCase()),
    );
    record(
      "db",
      "zero floating-point columns in Postgres",
      dbFloats.length === 0,
      dbFloats.length === 0
        ? "none found"
        : dbFloats.map((row) => `${row.table_name}.${row.column_name}:${row.data_type}`).join(", "),
    );

    for (const expected of REQUIRED_BIGINT) {
      const actual = columnType.get(`${expected.table}.${expected.column}`) ?? "(missing)";
      record(
        "db",
        `${expected.table}.${expected.column} is bigint`,
        actual === "bigint",
        actual,
      );
    }
    for (const expected of REQUIRED_INTEGER) {
      const actual = columnType.get(`${expected.table}.${expected.column}`) ?? "(missing)";
      record(
        "db",
        `${expected.table}.${expected.column} is integer (bps)`,
        actual === "integer",
        actual,
      );
    }
    for (const expected of REQUIRED_NOT_NULL) {
      const actual = columnNullable.get(`${expected.table}.${expected.column}`) ?? "(missing)";
      record(
        "db",
        `${expected.table}.${expected.column} is NOT NULL`,
        actual === "NO",
        `is_nullable=${actual}`,
      );
    }

    const indexes = await sql<
      { tablename: string; indexname: string; indexdef: string }[]
    >`
      SELECT tablename, indexname, indexdef
      FROM pg_indexes WHERE schemaname = 'public'
    `;
    const parsedIndexes = indexes.map((row) => {
      const match = /USING \w+\s*\(([^)]*)\)/i.exec(row.indexdef);
      const cols = match && match[1]
        ? match[1]
            .split(",")
            .map((part) => part.trim().replace(/["']/g, "").split(/\s+/)[0] ?? "")
            .filter(Boolean)
        : [];
      return {
        table: row.tablename,
        name: row.indexname,
        unique: /^CREATE UNIQUE INDEX/i.test(row.indexdef),
        columns: cols,
      };
    });

    for (const requirement of REQUIRED_UNIQUES) {
      const found = parsedIndexes.filter(
        (index) =>
          index.table === requirement.table &&
          index.unique &&
          sameColumns(index.columns, requirement.columns),
      );
      record(
        "db",
        `UNIQUE(${requirement.table}(${requirement.columns.join(", ")})) exists in Postgres`,
        found.length > 0,
        found.length > 0 ? found.map((index) => index.name).join(", ") : "not found",
      );
    }
    for (const requirement of REQUIRED_INDEXES) {
      const found = parsedIndexes.filter(
        (index) =>
          index.table === requirement.table &&
          sameColumns(index.columns, requirement.columns),
      );
      record(
        "db",
        `INDEX(${requirement.table}(${requirement.columns.join(", ")})) exists in Postgres`,
        found.length > 0,
        found.length > 0 ? found.map((index) => index.name).join(", ") : "not found",
      );
    }
  } catch (error) {
    record(
      "db",
      "database audit completed",
      false,
      error instanceof Error ? sanitizeMessage(error.message) : sanitizeMessage(String(error)),
    );
  } finally {
    try {
      await sql.end({ timeout: 5 });
      record("db", "SQL connection closed cleanly", true);
    } catch (error) {
      record(
        "db",
        "SQL connection closed cleanly",
        false,
        error instanceof Error ? sanitizeMessage(error.message) : sanitizeMessage(String(error)),
      );
    }
  }
}

// ---------------------------------------------------------------------------
// --rpc  (strictly read-only, $0 spend; URLs redacted)
// ---------------------------------------------------------------------------

async function websocketSlotHandshake(wsUrl: string, timeoutMs = 10_000): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };

    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      finish(new Error("timed out waiting for slotSubscribe/slotUnsubscribe ack"));
    }, timeoutMs);

    ws.onopen = () => {
      ws.send(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "slotSubscribe", params: [] }),
      );
    };
    ws.onmessage = (event) => {
      let message: { id?: number; result?: unknown; error?: unknown };
      try {
        message = JSON.parse(String(event.data)) as typeof message;
      } catch {
        return;
      }
      if (message.id === 1) {
        if (typeof message.result !== "number") {
          finish(new Error("slotSubscribe returned no numeric subscription id"));
          return;
        }
        const subscriptionId = message.result;
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "slotUnsubscribe",
            params: [subscriptionId],
          }),
        );
      } else if (message.id === 2) {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        finish();
      }
    };
    ws.onerror = () => finish(new Error("WebSocket error during handshake"));
    ws.onclose = () => finish(new Error("WebSocket closed before handshake completed"));
  });
}

export async function runRpc(): Promise<void> {
  section("RPC — read-only Mainnet-Beta probe ($0 spend, no signing)");

  let cfg;
  try {
    cfg = loadConfig();
  } catch (error) {
    record(
      "rpc",
      "loadConfig()",
      false,
      error instanceof Error ? sanitizeMessage(error.message) : sanitizeMessage(String(error)),
    );
    return;
  }

  const { Connection, PublicKey } = (await import("@solana/web3.js")) as typeof import("@solana/web3.js");

  info("rpc", "HELIUS_RPC_URL", redactUrl(cfg.heliusRpcUrl));
  info("rpc", "HELIUS_WS_URL", redactUrl(cfg.heliusWsUrl));

  try {
    const connection = new Connection(cfg.heliusRpcUrl, "confirmed");
    const genesis = await assertMainnetGenesis(connection);
    record("rpc", "Helius getGenesisHash() = Mainnet-Beta", genesis === MAINNET_GENESIS_HASH, genesis);

    const slot = await connection.getSlot("confirmed");
    record("rpc", "Helius getSlot()", Number.isInteger(slot) && slot > 0, String(slot));

    const version = await connection.getVersion();
    record(
      "rpc",
      "Helius getVersion()",
      typeof version["solana-core"] === "string",
      `solana-core=${version["solana-core"] ?? "(missing)"}`,
    );

    const rent = await connection.getMinimumBalanceForRentExemption(165);
    record(
      "rpc",
      "Helius getMinimumBalanceForRentExemption(165)",
      Number.isInteger(rent) && rent > 0,
      `${rent} lamports`,
    );

    const account = await connection.getAccountInfo(
      new PublicKey(PREDICT_PROGRAM_ID),
      "confirmed",
    );
    record(
      "rpc",
      "PREDICT pm-AMM program account exists & executable",
      !!account && account.executable === true,
      account ? `executable=${account.executable}` : "account not found",
    );
  } catch (error) {
    record(
      "rpc",
      "Helius RPC probe",
      false,
      error instanceof Error ? sanitizeMessage(error.message) : sanitizeMessage(String(error)),
    );
  }

  try {
    await websocketSlotHandshake(cfg.heliusWsUrl, 10_000);
    record("rpc", "Helius WS slotSubscribe/slotUnsubscribe handshake", true);
  } catch (error) {
    record(
      "rpc",
      "Helius WS slotSubscribe/slotUnsubscribe handshake",
      false,
      error instanceof Error ? sanitizeMessage(error.message) : sanitizeMessage(String(error)),
    );
  }

  if (cfg.orbitflareRpcUrl) {
    const url = applyApiKeyQuery(cfg.orbitflareRpcUrl, cfg.ORBITFLARE_API_KEY);
    info("rpc", "ORBITFLARE_RPC_URL", redactUrl(url));
    try {
      const connection = new Connection(url, "confirmed");
      const genesis = await assertMainnetGenesis(connection);
      record("rpc", "OrbitFlare getGenesisHash() = Mainnet-Beta", genesis === MAINNET_GENESIS_HASH, genesis);
      const slot = await connection.getSlot("confirmed");
      record("rpc", "OrbitFlare getSlot()", Number.isInteger(slot) && slot > 0, String(slot));
    } catch (error) {
      record(
        "rpc",
        "OrbitFlare RPC probe",
        false,
        error instanceof Error ? sanitizeMessage(error.message) : sanitizeMessage(String(error)),
      );
    }
  } else {
    info("rpc", "ORBITFLARE_RPC_URL", "(not configured — skipped)");
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const KNOWN_FLAGS = new Set(["static", "sdk", "db", "rpc", "all"]);

export function resolveSelection(argv: string[]): Set<string> {
  const provided = argv
    .filter((arg) => arg.startsWith("--"))
    .map((arg) => arg.slice(2));
  const unknown = provided.filter((flag) => !KNOWN_FLAGS.has(flag));
  if (unknown.length > 0) {
    throw new Error(`Unknown flag(s): ${unknown.join(", ")}`);
  }
  if (provided.length === 0 || provided.includes("all")) {
    return new Set(["static", "sdk", "db", "rpc"]);
  }
  return new Set(provided.filter((flag) => flag !== "all"));
}

function printSummary(): void {
  section("SUMMARY");
  const failures = results.filter((result) => result.status === "FAIL");
  const passes = results.filter((result) => result.status === "PASS");
  const infos = results.filter((result) => result.status === "INFO");
  console.log(
    `  ${passes.length} passed, ${failures.length} failed, ${infos.length} info`,
  );
  if (failures.length > 0) {
    console.log("  Failed checks:");
    for (const failure of failures) {
      console.log(
        `    - [${failure.section}] ${failure.name}${failure.detail ? ` (${failure.detail})` : ""}`,
      );
    }
    console.log("\nRESULT: FAIL");
  } else {
    console.log("\nRESULT: PASS");
  }
}

async function main(): Promise<void> {
  let selection: Set<string>;
  try {
    selection = resolveSelection(process.argv.slice(2));
  } catch (error) {
    console.error(
      `verify-phase0: ${error instanceof Error ? error.message : String(error)}`,
    );
    console.error(
      "Usage: bun run scripts/verify-phase0.ts [--static] [--sdk] [--db] [--rpc] [--all]",
    );
    process.exit(2);
    return;
  }

  console.log("Wagenn Phase 0 verification harness (read-only, $0 spend)");

  if (selection.has("static")) await runStatic();
  if (selection.has("sdk")) await runSdk();
  if (selection.has("db")) await runDb();
  if (selection.has("rpc")) await runRpc();

  printSummary();
  if (results.some((result) => result.status === "FAIL")) {
    process.exit(1);
  }
}

if (import.meta.main) {
  void main();
}
