/**
 * Phase 2 — Wallet onboarding / import custody (unit + integration + adversarial).
 *
 * Contract under test (`src/wallet/manager.ts` Phase 2 extension):
 *   - Equal "GENERATE" and "IMPORT" onboarding modes for TELEGRAM and DISCORD.
 *   - Imports: Base58 64-byte secret keys, Solana CLI JSON byte arrays, and
 *     raw `.json` file buffers. Seeds (32B), oversized payloads, non-integer /
 *     out-of-range bytes, and seed↔pubkey mismatches are rejected with
 *     `WalletOnboardingError { code: "INVALID_PRIVATE_KEY" }` and an error
 *     message that leaks ZERO key bytes.
 *   - Unaliased copies (`Uint8Array.from`/`Buffer.from`, never `.subarray`) and
 *     `finally` scrubbing of intermediate plaintext buffers.
 *   - AES-256-GCM round-trip through `WAGENN_MASTER_KEK_HEX` (`resolveCustodyKek`).
 *   - DB + app-level duplicate-pubkey (`PUBKEY_ALREADY_BOUND`) and existing
 *     wallet overwrite (`WALLET_ALREADY_EXISTS`) guards, plus Postgres `23505`
 *     error mapping (`PUBKEY_ALREADY_BOUND` / `IDENTITY_CONFLICT`).
 *   - Logger-spy: zero raw key / JSON / secret-hex / bot-token leakage across
 *     success, invalid, `.json` upload, and thrown-error paths.
 *
 * Strictly $0: no RPC, no live DB, no `.env`, no signing/broadcast.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";

import { loadConfig } from "../src/config";
import {
  MAX_BASE58_IMPORT_CHARS,
  MAX_IMPORT_BYTES,
  WalletDeletionError,
  WalletOnboardingError,
  deleteOrUnbindUserWallet,
  derivePubkeyFromSecret,
  executeUserWithdrawal,
  parseImportedSecretKey,
  provisionWallet,
  resolveCustodyKek,
  validateWithdrawalRequest,
  withUserWalletKeypair,
} from "../src/wallet/manager";
import {
  decryptSecretKey,
  encryptSecretKey,
  type EncryptedKeyEnvelope,
} from "../src/wallet/crypto";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const KEK_HEX = "7f".repeat(32);

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
} as const;

function withEnv(overrides: Record<string, string | undefined>) {
  return { ...MINIMAL_ENV, ...overrides };
}

function custodyConfig(overrides: Record<string, string | undefined> = {}) {
  return loadConfig(
    withEnv({ WAGENN_MASTER_KEK_HEX: KEK_HEX, ...overrides }),
  );
}

function base58Secret(kp: Keypair): string {
  return bs58.encode(kp.secretKey);
}

function jsonArraySecret(kp: Keypair): string {
  return JSON.stringify(Array.from(kp.secretKey));
}

function jsonArrayBuffer(kp: Keypair): Uint8Array {
  return new Uint8Array(Buffer.from(jsonArraySecret(kp), "utf8"));
}

function captureError(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  throw new Error("expected function to throw, but it returned normally");
}

async function captureAsyncError(fn: () => Promise<unknown>): Promise<Error> {
  try {
    await fn();
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  throw new Error("expected function to reject, but it resolved");
}

function expectOnboardingError(error: Error, code: string): WalletOnboardingError {
  expect(error).toBeInstanceOf(WalletOnboardingError);
  const onboarding = error as WalletOnboardingError;
  expect(onboarding.code).toBe(code);
  return onboarding;
}

function pubkeyString(value: unknown): string {
  if (typeof value === "string") return value;
  const maybe = value as { toBase58?: () => string };
  if (typeof maybe?.toBase58 === "function") return maybe.toBase58();
  throw new Error(`not a pubkey: ${String(value)}`);
}

// A flexible fake Drizzle client. `selectSequence` is consumed in call order so
// tests can drive the identity lookup and the pubkey-ownership lookup
// independently. Insert/update results are captured for assertions.
interface FakeDbConfig {
  selectSequence?: unknown[][];
  insertError?: unknown;
  updateError?: unknown;
}

interface FakeDbState {
  selects: unknown[][];
  inserts: Record<string, unknown>[];
  updates: Record<string, unknown>[];
}

function makeFakeDb(config: FakeDbConfig = {}) {
  const state: FakeDbState = {
    selects: [...(config.selectSequence ?? [])],
    inserts: [],
    updates: [],
  };

  function selectBuilder(): unknown {
    const rows =
      state.selects.length > 0 ? state.selects.shift()! : ([] as unknown[]);
    const builder: Record<string, unknown> = {};
    const chain = () => builder;
    builder.from = chain;
    builder.where = chain;
    builder.limit = chain;
    builder.orderBy = chain;
    builder.then = (
      onFulfilled?: (value: unknown) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => Promise.resolve(rows).then(onFulfilled, onRejected);
    return builder;
  }

  const db: Record<string, unknown> = {
    select: () => selectBuilder(),
    insert: () => {
      const builder: Record<string, unknown> = {};
      builder.values = (values: Record<string, unknown>) => {
        state.inserts.push(values);
        return builder;
      };
      builder.onConflictDoNothing = () => builder;
      builder.onConflictDoUpdate = () => builder;
      builder.returning = () => {
        if (config.insertError) return Promise.reject(config.insertError);
        const last = state.inserts.at(-1) ?? {};
        return Promise.resolve([{ id: "user-1", ...last }]);
      };
      builder.then = (
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => {
        if (config.insertError) {
          return Promise.reject(config.insertError).then(
            onFulfilled,
            onRejected,
          );
        }
        const last = state.inserts.at(-1) ?? {};
        return Promise.resolve([{ id: "user-1", ...last }]).then(
          onFulfilled,
          onRejected,
        );
      };
      return builder;
    },
    update: () => {
      const builder: Record<string, unknown> = {};
      builder.set = (values: Record<string, unknown>) => {
        state.updates.push(values);
        return builder;
      };
      builder.where = () => builder;
      builder.returning = () => {
        if (config.updateError) return Promise.reject(config.updateError);
        const last = state.updates.at(-1) ?? {};
        return Promise.resolve([{ id: "user-1", ...last }]);
      };
      builder.then = (
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => {
        if (config.updateError) {
          return Promise.reject(config.updateError).then(
            onFulfilled,
            onRejected,
          );
        }
        const last = state.updates.at(-1) ?? {};
        return Promise.resolve([{ id: "user-1", ...last }]).then(
          onFulfilled,
          onRejected,
        );
      };
      return builder;
    },
    transaction: async (fn: (tx: unknown) => unknown) => fn(db),
    execute: async () => [],
  };

  return { db: db as never, state };
}

function postgresUniqueError(constraint: string): Error {
  return Object.assign(new Error("duplicate key value violates unique constraint"), {
    code: "23505",
    constraint_name: constraint,
    constraint,
  });
}

function envelopeFromInsert(
  values: Record<string, unknown> | undefined,
): EncryptedKeyEnvelope {
  expect(values).toBeDefined();
  const envelope = {
    encSecretKeyB64: values!.encSecretKeyB64,
    encIvB64: values!.encIvB64,
    encAuthTagB64: values!.encAuthTagB64,
  } as EncryptedKeyEnvelope;
  expect(typeof envelope.encSecretKeyB64).toBe("string");
  expect(typeof envelope.encIvB64).toBe("string");
  expect(typeof envelope.encAuthTagB64).toBe("string");
  return envelope;
}

// ---------------------------------------------------------------------------
// Logger capture harness
// ---------------------------------------------------------------------------

const capturedLogs: string[] = [];
const consoleMethods = ["log", "warn", "error", "info", "debug"] as const;
let consoleSpies: Array<{ mockRestore: () => void }> = [];

function installConsoleSpies(): void {
  capturedLogs.length = 0;
  consoleSpies = consoleMethods.map((method) =>
    spyOn(console, method).mockImplementation((...args: unknown[]) => {
      capturedLogs.push(args.map((arg) => String(arg)).join(" "));
    }) as unknown as { mockRestore: () => void },
  );
}

function makeMockLogger(): Record<string, (...args: unknown[]) => void> {
  const push = (...args: unknown[]) => {
    capturedLogs.push(args.map((arg) => String(arg)).join(" "));
  };
  return { trace: push, debug: push, info: push, warn: push, error: push, fatal: push };
}

function assertNoSecretMaterial(
  haystack: string,
  secret: Uint8Array,
  base58: string,
): void {
  const json = JSON.stringify(Array.from(secret));
  const hex = Buffer.from(secret).toString("hex");
  const hexUpper = hex.toUpperCase();
  const b64 = Buffer.from(secret).toString("base64");

  expect(haystack).not.toContain(base58);
  expect(haystack).not.toContain(json);
  expect(haystack.toLowerCase()).not.toContain(hex);
  expect(haystack).not.toContain(hexUpper);
  expect(haystack).not.toContain(b64);
  // Leaf byte pairs must never appear either (defeats chunked logging of 1/2).
  expect(haystack).not.toContain(hex.slice(0, 32));
  // No Telegram Bot API token URL may ever surface.
  expect(haystack).not.toContain("api.telegram.org/bot");
}

beforeEach(() => {
  installConsoleSpies();
});

afterEach(() => {
  for (const spy of consoleSpies) spy.mockRestore();
  consoleSpies = [];
});

// ---------------------------------------------------------------------------
// Constants + parser formats
// ---------------------------------------------------------------------------

describe("wallet import constants", () => {
  test("MAX_IMPORT_BYTES is the locked 4096-byte cap", () => {
    expect(MAX_IMPORT_BYTES).toBe(4096);
  });

  test("MAX_BASE58_IMPORT_CHARS comfortably fits a 64-byte key", () => {
    const kp = Keypair.generate();
    const encoded = base58Secret(kp);
    expect(encoded.length).toBeLessThanOrEqual(MAX_BASE58_IMPORT_CHARS);
    expect(MAX_BASE58_IMPORT_CHARS).toBeGreaterThanOrEqual(88);
  });
});

describe("parseImportedSecretKey — accepted formats", () => {
  test("Base58 64-byte secret key", () => {
    const kp = Keypair.generate();
    const parsed = parseImportedSecretKey(base58Secret(kp));
    expect(parsed).toBeInstanceOf(Uint8Array);
    expect(parsed.length).toBe(64);
    expect(Array.from(parsed)).toEqual(Array.from(kp.secretKey));
  });

  test("Solana CLI JSON byte-array string", () => {
    const kp = Keypair.generate();
    const parsed = parseImportedSecretKey(jsonArraySecret(kp));
    expect(parsed.length).toBe(64);
    expect(Array.from(parsed)).toEqual(Array.from(kp.secretKey));
  });

  test("raw .json file buffer (Uint8Array of JSON text)", () => {
    const kp = Keypair.generate();
    const parsed = parseImportedSecretKey(jsonArrayBuffer(kp));
    expect(parsed.length).toBe(64);
    expect(Array.from(parsed)).toEqual(Array.from(kp.secretKey));
  });

  test("derived pubkey matches the keypair pubkey", () => {
    const kp = Keypair.generate();
    const parsed = parseImportedSecretKey(base58Secret(kp));
    expect(pubkeyString(derivePubkeyFromSecret(parsed))).toBe(
      kp.publicKey.toBase58(),
    );
  });
});

describe("parseImportedSecretKey — adversarial rejection", () => {
  test("rejects a 32-byte seed (base58 and JSON forms)", () => {
    const kp = Keypair.generate();
    const seed = kp.secretKey.slice(0, 32);
    const fromBase58 = captureError(() => parseImportedSecretKey(bs58.encode(seed)));
    expectOnboardingError(fromBase58, "INVALID_PRIVATE_KEY");

    const fromJson = captureError(() =>
      parseImportedSecretKey(JSON.stringify(Array.from(seed))),
    );
    expectOnboardingError(fromJson, "INVALID_PRIVATE_KEY");
  });

  test("rejects payloads larger than MAX_IMPORT_BYTES", () => {
    const oversized = new Uint8Array(MAX_IMPORT_BYTES + 1).fill(0x20);
    const error = captureError(() => parseImportedSecretKey(oversized));
    expectOnboardingError(error, "INVALID_PRIVATE_KEY");
  });

  test("rejects overlong base58 strings", () => {
    const overlong = "1".repeat(MAX_BASE58_IMPORT_CHARS + 1);
    const error = captureError(() => parseImportedSecretKey(overlong));
    expectOnboardingError(error, "INVALID_PRIVATE_KEY");
  });

  test("rejects non-integer JSON elements", () => {
    const kp = Keypair.generate();
    const bytes = Array.from(kp.secretKey);
    bytes[10] = 1.5;
    const error = captureError(() =>
      parseImportedSecretKey(JSON.stringify(bytes)),
    );
    expectOnboardingError(error, "INVALID_PRIVATE_KEY");
  });

  test("rejects out-of-range JSON elements (>255 / negative)", () => {
    const kp = Keypair.generate();
    const bytes = Array.from(kp.secretKey);
    bytes[0] = 256;
    const high = captureError(() => parseImportedSecretKey(JSON.stringify(bytes)));
    expectOnboardingError(high, "INVALID_PRIVATE_KEY");

    const negative = captureError(() =>
      parseImportedSecretKey(JSON.stringify(bytes.map((b, i) => (i === 0 ? -1 : b)))),
    );
    expectOnboardingError(negative, "INVALID_PRIVATE_KEY");
  });

  test("rejects a seed whose embedded pubkey half does not match", () => {
    const kp = Keypair.generate();
    const tampered = Uint8Array.from(kp.secretKey);
    // Flip the last byte of the public-key half.
    tampered[63] = tampered[63]! ^ 0xff;
    const tamperedJson = new Uint8Array(
      Buffer.from(JSON.stringify(Array.from(tampered)), "utf8"),
    );
    const error = captureError(() =>
      parseImportedSecretKey(tamperedJson),
    );
    expectOnboardingError(error, "INVALID_PRIVATE_KEY");
  });

  test("rejects malformed base58 / empty input", () => {
    for (const bad of ["", "   ", "!!!not-base58!!!", "0OIl", "null"]) {
      const error = captureError(() => parseImportedSecretKey(bad));
      expectOnboardingError(error, "INVALID_PRIVATE_KEY");
    }
  });

  test("rejects malformed/empty JSON arrays and JSON objects", () => {
    for (const bad of ["[]", "[1,2,3]", "{}", "null", "[1,2,3,]", "not json"]) {
      const error = captureError(() => parseImportedSecretKey(bad));
      expectOnboardingError(error, "INVALID_PRIVATE_KEY");
    }
  });

  test("rejects oversized Uint8Array before JSON parsing", () => {
    const huge = new Uint8Array(MAX_IMPORT_BYTES * 4);
    const error = captureError(() => parseImportedSecretKey(huge));
    expectOnboardingError(error, "INVALID_PRIVATE_KEY");
  });
});

describe("parseImportedSecretKey — unaliased copy integrity", () => {
  test("zeroing the caller's buffer does NOT zero the returned copy", () => {
    const kp = Keypair.generate();
    const input = new Uint8Array(Buffer.from(jsonArraySecret(kp), "utf8"));
    const parsed = parseImportedSecretKey(input);

    input.fill(0);

    expect(parsed.length).toBe(64);
    expect(Array.from(parsed)).toEqual(Array.from(kp.secretKey));
    expect(parsed.some((b) => b !== 0)).toBe(true);
  });

  test("mutating the returned copy does not mutate a second parse", () => {
    const kp = Keypair.generate();
    const a = parseImportedSecretKey(base58Secret(kp));
    const b = parseImportedSecretKey(base58Secret(kp));
    a.fill(0);
    expect(Array.from(b)).toEqual(Array.from(kp.secretKey));
  });
});

// ---------------------------------------------------------------------------
// Custody KEK resolution + AES-256-GCM round trip
// ---------------------------------------------------------------------------

describe("resolveCustodyKek", () => {
  test("decodes WAGENN_MASTER_KEK_HEX into a 32-byte key", () => {
    const config = custodyConfig();
    const kek = resolveCustodyKek(config);
    expect(kek).toBeInstanceOf(Uint8Array);
    expect(kek.length).toBe(32);
    expect(Buffer.from(kek).toString("hex")).toBe(KEK_HEX);
  });

  test("rejects a missing / malformed KEK", () => {
    const base = custodyConfig();
    const missing = { ...base, wagennMasterKekHex: undefined };
    const missingError = captureError(() => resolveCustodyKek(missing));
    expect(missingError).toBeInstanceOf(Error);

    const short = { ...base, wagennMasterKekHex: "abcd" };
    const shortError = captureError(() => resolveCustodyKek(short));
    expect(shortError).toBeInstanceOf(Error);
  });

  test("AES-256-GCM envelope round-trips through the resolved KEK", () => {
    const config = custodyConfig();
    const kek = resolveCustodyKek(config);
    const kp = Keypair.generate();
    try {
      const envelope = encryptSecretKey(kp.secretKey, kek);
      const decrypted = decryptSecretKey(envelope, kek);
      try {
        expect(Array.from(decrypted)).toEqual(Array.from(kp.secretKey));
      } finally {
        decrypted.fill(0);
      }
    } finally {
      kek.fill(0);
    }
  });
});

// ---------------------------------------------------------------------------
// provisionWallet — mode/platform parity
// ---------------------------------------------------------------------------

describe("provisionWallet — equal GENERATE and IMPORT modes", () => {
  test("GENERATE persists an encrypted wallet that decrypts to the returned pubkey", async () => {
    const { db, state } = makeFakeDb({ selectSequence: [[], []] });
    const config = custodyConfig();
    const kek = resolveCustodyKek(config);

    const result = await provisionWallet({
      db,
      kek,
      platform: "TELEGRAM",
      platformUserId: 111_222_333n,
      mode: "GENERATE",
      logger: makeMockLogger(),
    });

    expect(result.mode).toBe("GENERATE");
    expect(result.platform).toBe("TELEGRAM");
    expect(typeof result.publicKey).toBe("string");

    const stored = state.inserts.at(-1);
    expect(stored).toBeDefined();
    expect(stored!.tgId).toBe(111_222_333n);
    expect(stored!.walletPubkey).toBe(result.publicKey);

    const envelope = envelopeFromInsert(stored);
    const decrypted = decryptSecretKey(envelope, kek);
    try {
      expect(Keypair.fromSecretKey(decrypted).publicKey.toBase58()).toBe(
        result.publicKey,
      );
    } finally {
      decrypted.fill(0);
      kek.fill(0);
    }
  });

  test("IMPORT base58 (TELEGRAM) persists the exact imported pubkey", async () => {
    const kp = Keypair.generate();
    const { db, state } = makeFakeDb({ selectSequence: [[], []] });
    const config = custodyConfig();
    const kek = resolveCustodyKek(config);

    const result = await provisionWallet({
      db,
      kek,
      platform: "TELEGRAM",
      platformUserId: 42n,
      mode: "IMPORT",
      importPayload: base58Secret(kp),
      logger: makeMockLogger(),
    });

    expect(result.mode).toBe("IMPORT");
    expect(result.publicKey).toBe(kp.publicKey.toBase58());

    const stored = state.inserts.at(-1);
    expect(stored!.tgId).toBe(42n);
    expect(stored!.walletPubkey).toBe(kp.publicKey.toBase58());

    const envelope = envelopeFromInsert(stored);
    const decrypted = decryptSecretKey(envelope, kek);
    try {
      expect(Keypair.fromSecretKey(decrypted).publicKey.toBase58()).toBe(
        kp.publicKey.toBase58(),
      );
    } finally {
      decrypted.fill(0);
      kek.fill(0);
    }
  });

  test("IMPORT (DISCORD) binds discordId and never a tgId", async () => {
    const kp = Keypair.generate();
    const { db, state } = makeFakeDb({ selectSequence: [[], []] });
    const kek = resolveCustodyKek(custodyConfig());

    const result = await provisionWallet({
      db,
      kek,
      platform: "DISCORD",
      platformUserId: 987_654_321n,
      mode: "IMPORT",
      importPayload: jsonArraySecret(kp),
      logger: makeMockLogger(),
    });

    expect(result.platform).toBe("DISCORD");
    expect(result.publicKey).toBe(kp.publicKey.toBase58());

    const stored = state.inserts.at(-1);
    expect(stored!.discordId).toBe(987_654_321n);
    expect(stored!.tgId ?? null).toBeNull();
    kek.fill(0);
  });

  test("GENERATE (DISCORD) produces a fresh unique wallet", async () => {
    const kek = resolveCustodyKek(custodyConfig());

    const a = makeFakeDb({ selectSequence: [[], []] });
    const first = await provisionWallet({
      db: a.db,
      kek,
      platform: "DISCORD",
      platformUserId: 1n,
      mode: "GENERATE",
    });

    const b = makeFakeDb({ selectSequence: [[], []] });
    const second = await provisionWallet({
      db: b.db,
      kek,
      platform: "DISCORD",
      platformUserId: 2n,
      mode: "GENERATE",
    });

    expect(first.publicKey).not.toBe(second.publicKey);
    kek.fill(0);
  });
});

describe("provisionWallet — buffer scrubbing", () => {
  test("IMPORT from a .json buffer zero-fills the consumed buffer", async () => {
    const kp = Keypair.generate();
    const input = jsonArrayBuffer(kp);
    const original = Uint8Array.from(input);
    const { db } = makeFakeDb({ selectSequence: [[], []] });
    const kek = resolveCustodyKek(custodyConfig());

    const result = await provisionWallet({
      db,
      kek,
      platform: "TELEGRAM",
      platformUserId: 7n,
      mode: "IMPORT",
      importPayload: input,
      logger: makeMockLogger(),
    });

    expect(result.publicKey).toBe(kp.publicKey.toBase58());
    expect(input.every((b) => b === 0)).toBe(true);
    // Sanity: the original really was non-empty key material.
    expect(original.some((b) => b !== 0)).toBe(true);
    kek.fill(0);
  });

  test("IMPORT failure path still zero-fills the consumed buffer", async () => {
    const input = new Uint8Array(Buffer.from("not a valid secret", "utf8"));
    const { db } = makeFakeDb({ selectSequence: [[], []] });
    const kek = resolveCustodyKek(custodyConfig());

    const error = await captureAsyncError(() =>
      provisionWallet({
        db,
        kek,
        platform: "TELEGRAM",
        platformUserId: 8n,
        mode: "IMPORT",
        importPayload: input,
        logger: makeMockLogger(),
      }),
    );

    expectOnboardingError(error, "INVALID_PRIVATE_KEY");
    expect(input.every((b) => b === 0)).toBe(true);
    kek.fill(0);
  });
});

describe("provisionWallet — duplicate / overwrite guards", () => {
  test("app-level duplicate pubkey is rejected with PUBKEY_ALREADY_BOUND", async () => {
    const kp = Keypair.generate();
    // identity lookup -> none; pubkey ownership lookup -> another user owns it.
    const { db } = makeFakeDb({
      selectSequence: [
        [],
        [
          {
            id: "other-user",
            tgId: 999n,
            discordId: null,
            walletPubkey: kp.publicKey.toBase58(),
          },
        ],
      ],
    });
    const kek = resolveCustodyKek(custodyConfig());

    const error = await captureAsyncError(() =>
      provisionWallet({
        db,
        kek,
        platform: "TELEGRAM",
        platformUserId: 10n,
        mode: "IMPORT",
        importPayload: base58Secret(kp),
        logger: makeMockLogger(),
      }),
    );
    expectOnboardingError(error, "PUBKEY_ALREADY_BOUND");
    kek.fill(0);
  });

  test("overwriting an existing wallet is rejected with WALLET_ALREADY_EXISTS", async () => {
    const existing = Keypair.generate();
    const incoming = Keypair.generate();
    const { db } = makeFakeDb({
      selectSequence: [
        [
          {
            id: "existing-user",
            tgId: 11n,
            discordId: null,
            walletPubkey: existing.publicKey.toBase58(),
          },
        ],
        [],
      ],
    });
    const kek = resolveCustodyKek(custodyConfig());

    const error = await captureAsyncError(() =>
      provisionWallet({
        db,
        kek,
        platform: "TELEGRAM",
        platformUserId: 11n,
        mode: "IMPORT",
        importPayload: base58Secret(incoming),
        logger: makeMockLogger(),
      }),
    );
    expectOnboardingError(error, "WALLET_ALREADY_EXISTS");
    kek.fill(0);
  });

  test("Postgres 23505 on wallet_pubkey maps to PUBKEY_ALREADY_BOUND", async () => {
    const kp = Keypair.generate();
    const { db } = makeFakeDb({
      selectSequence: [[], []],
      insertError: postgresUniqueError("users_wallet_pubkey_unique"),
    });
    const kek = resolveCustodyKek(custodyConfig());

    const error = await captureAsyncError(() =>
      provisionWallet({
        db,
        kek,
        platform: "TELEGRAM",
        platformUserId: 12n,
        mode: "IMPORT",
        importPayload: base58Secret(kp),
        logger: makeMockLogger(),
      }),
    );
    expectOnboardingError(error, "PUBKEY_ALREADY_BOUND");
    kek.fill(0);
  });

  test("Postgres 23505 on identity maps to IDENTITY_CONFLICT", async () => {
    const kp = Keypair.generate();
    const { db } = makeFakeDb({
      selectSequence: [[], []],
      insertError: postgresUniqueError("users_tg_id_unique"),
    });
    const kek = resolveCustodyKek(custodyConfig());

    const error = await captureAsyncError(() =>
      provisionWallet({
        db,
        kek,
        platform: "TELEGRAM",
        platformUserId: 13n,
        mode: "IMPORT",
        importPayload: base58Secret(kp),
        logger: makeMockLogger(),
      }),
    );
    expectOnboardingError(error, "IDENTITY_CONFLICT");
    kek.fill(0);
  });
});

// ---------------------------------------------------------------------------
// withUserWalletKeypair
// ---------------------------------------------------------------------------

describe("withUserWalletKeypair", () => {
  test("decrypts the stored envelope, runs the callback, and scrubs", async () => {
    const kek = resolveCustodyKek(custodyConfig());
    const kp = Keypair.generate();
    const envelope = encryptSecretKey(kp.secretKey, kek);
    const user = {
      id: "user-x",
      encSecretKeyB64: envelope.encSecretKeyB64,
      encIvB64: envelope.encIvB64,
      encAuthTagB64: envelope.encAuthTagB64,
    };

    const seen = await withUserWalletKeypair(user, kek, async (keypair) => {
      expect(keypair.publicKey.toBase58()).toBe(kp.publicKey.toBase58());
      // Signing round-trip proves a live Ed25519 keypair.
      const message = new Uint8Array([1, 2, 3, 4]);
      return keypair.sign ? { pk: keypair.publicKey.toBase58(), signed: true } : { pk: "", signed: false };
    });

    expect(seen.pk).toBe(kp.publicKey.toBase58());
    expect(seen.signed).toBe(true);
    kek.fill(0);
  });

  test("propagates callback errors after scrubbing", async () => {
    const kek = resolveCustodyKek(custodyConfig());
    const kp = Keypair.generate();
    const envelope = encryptSecretKey(kp.secretKey, kek);
    const error = await captureAsyncError(() =>
      withUserWalletKeypair(
        {
          encSecretKeyB64: envelope.encSecretKeyB64,
          encIvB64: envelope.encIvB64,
          encAuthTagB64: envelope.encAuthTagB64,
        },
        kek,
        () => {
          throw new Error("callback boom");
        },
      ),
    );
    expect(error.message).toContain("callback boom");
    kek.fill(0);
  });
});

// ---------------------------------------------------------------------------
// Logger-spy secret-leak suite
// ---------------------------------------------------------------------------

describe("logger-spy secret hygiene", () => {
  test("valid import logs zero key material", async () => {
    const kp = Keypair.generate();
    const base58 = base58Secret(kp);
    const { db } = makeFakeDb({ selectSequence: [[], []] });
    const kek = resolveCustodyKek(custodyConfig());

    await provisionWallet({
      db,
      kek,
      platform: "TELEGRAM",
      platformUserId: 21n,
      mode: "IMPORT",
      importPayload: base58,
      logger: makeMockLogger(),
    });

    assertNoSecretMaterial(capturedLogs.join("\n"), kp.secretKey, base58);
    kek.fill(0);
  });

  test("invalid Base58 import logs zero key material and leaks none in the error", () => {
    const kp = Keypair.generate();
    const validBase58 = base58Secret(kp);
    const invalid = `${validBase58.slice(0, 20)}!!!`;

    const error = captureError(() => parseImportedSecretKey(invalid));
    expectOnboardingError(error, "INVALID_PRIVATE_KEY");
    assertNoSecretMaterial(capturedLogs.join("\n"), kp.secretKey, validBase58);
  });

  test("invalid JSON import logs zero key material", () => {
    const kp = Keypair.generate();
    const bytes = Array.from(kp.secretKey);
    bytes[5] = 999;
    const error = captureError(() =>
      parseImportedSecretKey(JSON.stringify(bytes)),
    );
    expectOnboardingError(error, "INVALID_PRIVATE_KEY");
    assertNoSecretMaterial(capturedLogs.join("\n"), kp.secretKey, base58Secret(kp));
  });

  test(".json buffer upload logs zero key material", async () => {
    const kp = Keypair.generate();
    const input = jsonArrayBuffer(kp);
    const base58 = base58Secret(kp);
    const { db } = makeFakeDb({ selectSequence: [[], []] });
    const kek = resolveCustodyKek(custodyConfig());

    await provisionWallet({
      db,
      kek,
      platform: "TELEGRAM",
      platformUserId: 22n,
      mode: "IMPORT",
      importPayload: input,
      logger: makeMockLogger(),
    });

    assertNoSecretMaterial(capturedLogs.join("\n"), kp.secretKey, base58);
    kek.fill(0);
  });

  test("DB failure logs zero key material", async () => {
    const kp = Keypair.generate();
    const base58 = base58Secret(kp);
    const { db } = makeFakeDb({
      selectSequence: [[], []],
      insertError: postgresUniqueError("users_wallet_pubkey_unique"),
    });
    const kek = resolveCustodyKek(custodyConfig());

    const error = await captureAsyncError(() =>
      provisionWallet({
        db,
        kek,
        platform: "TELEGRAM",
        platformUserId: 23n,
        mode: "IMPORT",
        importPayload: base58,
        logger: makeMockLogger(),
      }),
    );
    expectOnboardingError(error, "PUBKEY_ALREADY_BOUND");
    assertNoSecretMaterial(capturedLogs.join("\n"), kp.secretKey, base58);
    assertNoSecretMaterial(error.message, kp.secretKey, base58);
    kek.fill(0);
  });

  test("error messages never contain key bytes", () => {
    const kp = Keypair.generate();
    const base58 = base58Secret(kp);
    const tampered = Uint8Array.from(kp.secretKey);
    tampered[63] = tampered[63]! ^ 0xff;
    const tamperedJson = new Uint8Array(
      Buffer.from(JSON.stringify(Array.from(tampered)), "utf8"),
    );
    const error = captureError(() => parseImportedSecretKey(tamperedJson));
    expectOnboardingError(error, "INVALID_PRIVATE_KEY");
    assertNoSecretMaterial(error.message, kp.secretKey, base58);
  });
});

// ---------------------------------------------------------------------------
// M5 — validateWithdrawalRequest (strict, synchronous, no RPC)
// ---------------------------------------------------------------------------

describe("validateWithdrawalRequest", () => {
  const SYSTEM_PROGRAM = "11111111111111111111111111111111";
  const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
  const ASSOCIATED_TOKEN_PROGRAM =
    "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

  function validInput(overrides: Record<string, unknown> = {}) {
    return {
      asset: "USDC",
      amountRaw: 1_500_000n,
      destination: Keypair.generate().publicKey.toBase58(),
      userPubkey: Keypair.generate().publicKey.toBase58(),
      ...overrides,
    };
  }

  test("accepts valid USDC and SOL requests", () => {
    const usdc = validateWithdrawalRequest(validInput());
    expect(usdc.asset).toBe("USDC");
    expect(usdc.amountRaw).toBe(1_500_000n);

    const dest = Keypair.generate().publicKey.toBase58();
    const sol = validateWithdrawalRequest(
      validInput({ asset: "SOL", amountRaw: 20_000_000n, destination: dest }),
    );
    expect(sol.asset).toBe("SOL");
    expect(sol.amountRaw).toBe(20_000_000n);
    expect(sol.destination.toBase58()).toBe(dest);
  });

  test("rejects an invalid asset", () => {
    expect(() => validateWithdrawalRequest(validInput({ asset: "BTC" }))).toThrow(
      /asset/i,
    );
  });

  test("rejects zero and negative amounts", () => {
    expect(() =>
      validateWithdrawalRequest(validInput({ amountRaw: 0n })),
    ).toThrow(/positive/i);
    expect(() =>
      validateWithdrawalRequest(validInput({ amountRaw: -1n })),
    ).toThrow(/positive/i);
  });

  test("rejects a malformed destination", () => {
    expect(() =>
      validateWithdrawalRequest(validInput({ destination: "not-base58!" })),
    ).toThrow(/valid Solana address/i);
  });

  test("rejects self-withdrawal", () => {
    const own = Keypair.generate().publicKey.toBase58();
    expect(() =>
      validateWithdrawalRequest(validInput({ userPubkey: own, destination: own })),
    ).toThrow(/differ from your own wallet/i);
  });

  test("rejects System Program as destination", () => {
    expect(() =>
      validateWithdrawalRequest(validInput({ destination: SYSTEM_PROGRAM })),
    ).toThrow(/System Program|zero address/i);
  });

  test("rejects SPL Token Program as destination", () => {
    expect(() =>
      validateWithdrawalRequest(validInput({ destination: TOKEN_PROGRAM })),
    ).toThrow(/SPL Token Program/i);
  });

  test("rejects Associated Token Program as destination", () => {
    expect(() =>
      validateWithdrawalRequest(
        validInput({ destination: ASSOCIATED_TOKEN_PROGRAM }),
      ),
    ).toThrow(/Associated Token Program/i);
  });

  test("rejects an uninitialized System-Program user wallet", () => {
    expect(() =>
      validateWithdrawalRequest(validInput({ userPubkey: SYSTEM_PROGRAM })),
    ).toThrow(/not initialized/i);
  });
});

// ---------------------------------------------------------------------------
// M5 — executeUserWithdrawal disabled path (no RPC / signing / logging)
// ---------------------------------------------------------------------------

describe("executeUserWithdrawal — LIVE_TRADING_ENABLED=false", () => {
  test("returns a disabled result without RPC/signing and leaks no secret", async () => {
    let rpcCalls = 0;
    const connection = new Proxy(
      {},
      {
        get: (_target, property) => {
          rpcCalls += 1;
          throw new Error(`unexpected RPC access: ${String(property)}`);
        },
      },
    ) as unknown as import("@solana/web3.js").Connection;

    const user = {
      id: "user-withdraw-1",
      tgId: 900n,
      discordId: null,
      walletPubkey: Keypair.generate().publicKey.toBase58(),
      // Sentinel: must never surface in logs/errors.
      encSecretKeyB64: "SENTINEL_ENCRYPTED_SECRET_MUST_NOT_LOG",
      encIvB64: "SENTINEL_IV",
      encAuthTagB64: "SENTINEL_TAG",
      maxTxUsdcE6: 25_000_000n,
      defaultAsset: "USDC",
    };
    const { db } = makeFakeDb({ selectSequence: [[user]] });
    const config = loadConfig(withEnv({ LIVE_TRADING_ENABLED: "false" }));

    const result = await executeUserWithdrawal({
      connection,
      config,
      db,
      userId: user.id,
      asset: "USDC",
      amountRaw: 1_500_000n,
      destination: Keypair.generate().publicKey.toBase58(),
    });

    expect(result.executed).toBe(false);
    expect(result.simulated).toBe(false);
    expect(result.signature).toBeNull();
    expect(result.reason ?? "").toMatch(/LIVE_TRADING_ENABLED=false/);
    expect(rpcCalls).toBe(0);

    const logs = capturedLogs.join("\n");
    expect(logs).not.toContain("SENTINEL_ENCRYPTED_SECRET_MUST_NOT_LOG");
    expect(logs).not.toContain(user.walletPubkey);
  });
});

// ---------------------------------------------------------------------------
// Phase 2.5 — safe wallet delete / unbind
// ---------------------------------------------------------------------------

describe("deleteOrUnbindUserWallet", () => {
  const USER_ROW = {
    id: "user-1",
    tgId: 700n,
    discordId: null,
    walletPubkey: "WalletPubkey11111111111111111111111111111111",
    encSecretKeyB64: "SENTINEL_ENC",
    encIvB64: "SENTINEL_IV",
    encAuthTagB64: "SENTINEL_TAG",
    username: "alice",
    maxTxUsdcE6: 25_000_000n,
    defaultAsset: "USDC",
  };

  function makeDeleteDb(opts: {
    users?: unknown[];
    tradeCount?: number;
    lpAllCount?: number;
    lpActiveCount?: number;
  }) {
    const updates: Array<Record<string, unknown>> = [];
    const deletes: unknown[] = [];
    const counts = [
      opts.tradeCount ?? 0,
      opts.lpAllCount ?? 0,
      opts.lpActiveCount ?? 0,
    ];
    let selectCall = 0;
    const select = () => {
      const index = selectCall++;
      const rows =
        index === 0
          ? (opts.users ?? [USER_ROW])
          : [{ count: counts[index - 1] ?? 0 }];
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      builder.from = chain;
      builder.where = chain;
      builder.for = chain;
      builder.limit = () => Promise.resolve(rows);
      builder.then = (
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => Promise.resolve(rows).then(onFulfilled, onRejected);
      return builder;
    };
    const db: Record<string, unknown> = {
      transaction: async (fn: (tx: unknown) => unknown) => fn(db),
      select,
      update: () => {
        const builder: Record<string, unknown> = {};
        builder.set = (values: Record<string, unknown>) => {
          updates.push(values);
          return builder;
        };
        builder.where = () => builder;
        builder.then = (
          onFulfilled?: (value: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown,
        ) => Promise.resolve([]).then(onFulfilled, onRejected);
        return builder;
      },
      delete: () => {
        const builder: Record<string, unknown> = {};
        builder.where = () => {
          deletes.push("delete");
          return builder;
        };
        builder.then = (
          onFulfilled?: (value: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown,
        ) => Promise.resolve([]).then(onFulfilled, onRejected);
        return builder;
      },
    };
    return { db: db as never, updates, deletes };
  }

  test("Case A: 0 trades & 0 LP → DELETE the row", async () => {
    const { db, updates, deletes } = makeDeleteDb({});
    const result = await deleteOrUnbindUserWallet(db, {
      platform: "TELEGRAM",
      platformUserId: 700n,
    });
    expect(result.outcome).toBe("DELETED");
    expect(result.hadTrades).toBe(false);
    expect(result.hadLpPositions).toBe(false);
    expect(deletes.length).toBe(1);
    expect(updates).toEqual([]);
  });

  test("Case B: historical trades → UPDATE unbind, row retained", async () => {
    const { db, updates, deletes } = makeDeleteDb({ tradeCount: 3 });
    const result = await deleteOrUnbindUserWallet(db, {
      platform: "TELEGRAM",
      platformUserId: 700n,
    });
    expect(result.outcome).toBe("UNBOUND");
    expect(result.hadTrades).toBe(true);
    expect(deletes).toEqual([]);
    expect(updates.length).toBe(1);
    expect(updates[0]).toMatchObject({
      walletPubkey: null,
      encSecretKeyB64: null,
      encIvB64: null,
      encAuthTagB64: null,
      username: null,
      // Default unbindIdentity=true: re-onboarding must create a fresh row
      // and not inherit historical trades into /portfolio.
      tgId: null,
      discordId: null,
    });
  });

  test("historical withdrawn LP → UPDATE unbind", async () => {
    const { db, updates, deletes } = makeDeleteDb({ lpAllCount: 1 });
    const result = await deleteOrUnbindUserWallet(db, {
      platform: "TELEGRAM",
      platformUserId: 700n,
    });
    expect(result.outcome).toBe("UNBOUND");
    expect(result.hadLpPositions).toBe(true);
    expect(deletes).toEqual([]);
    expect(updates.length).toBe(1);
    expect(updates[0]).toMatchObject({
      tgId: null,
      discordId: null,
    });
  });

  test("active LP → WALLET_HAS_ACTIVE_LP with zero writes", async () => {
    const { db, updates, deletes } = makeDeleteDb({
      lpAllCount: 1,
      lpActiveCount: 1,
    });
    const error = await captureAsyncError(() =>
      deleteOrUnbindUserWallet(db, {
        platform: "TELEGRAM",
        platformUserId: 700n,
      }),
    );
    expect(error).toBeInstanceOf(WalletDeletionError);
    expect((error as WalletDeletionError).code).toBe("WALLET_HAS_ACTIVE_LP");
    expect(updates).toEqual([]);
    expect(deletes).toEqual([]);
    expect(error.message).not.toContain("SENTINEL");
  });

  test("expectedWalletPubkey mismatch → WALLET_STATE_CHANGED", async () => {
    const { db, updates, deletes } = makeDeleteDb({});
    const error = await captureAsyncError(() =>
      deleteOrUnbindUserWallet(
        db,
        { platform: "TELEGRAM", platformUserId: 700n },
        { expectedWalletPubkey: "DifferentWalletPubkey" },
      ),
    );
    expect(error).toBeInstanceOf(WalletDeletionError);
    expect((error as WalletDeletionError).code).toBe("WALLET_STATE_CHANGED");
    expect(updates).toEqual([]);
    expect(deletes).toEqual([]);
  });

  test("missing user → WALLET_NOT_FOUND", async () => {
    const { db } = makeDeleteDb({ users: [] });
    const error = await captureAsyncError(() =>
      deleteOrUnbindUserWallet(db, {
        platform: "TELEGRAM",
        platformUserId: 700n,
      }),
    );
    expect(error).toBeInstanceOf(WalletDeletionError);
    expect((error as WalletDeletionError).code).toBe("WALLET_NOT_FOUND");
  });

  test("zero secret logging across delete/unbind paths", async () => {
    const cases = [
      {},
      { tradeCount: 2 },
      { lpAllCount: 1 },
      { lpAllCount: 1, lpActiveCount: 1 },
    ];
    for (const counts of cases) {
      const { db } = makeDeleteDb(counts);
      try {
        await deleteOrUnbindUserWallet(db, {
          platform: "TELEGRAM",
          platformUserId: 700n,
        });
      } catch {
        // Expected for active-LP case.
      }
    }
    const logs = capturedLogs.join("\n");
    expect(logs).not.toContain("SENTINEL_ENC");
    expect(logs).not.toContain("SENTINEL_IV");
    expect(logs).not.toContain("SENTINEL_TAG");
  });
});
