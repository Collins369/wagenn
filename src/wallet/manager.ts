/// <reference types="node" />
/**
 * Relayer / hot-path wallet manager.
 *
 * Check #2 isolation: this module NEVER reads the authority private key and
 * NEVER imports the isolated authority-signer module. Hot trading paths may
 * only use `getFeeRouterPubkey()` (the PUBLIC creator key).
 *
 * Check #1: Solana rent is always read dynamically via
 * `connection.getMinimumBalanceForRentExemption(size)` with a short TTL cache.
 * Account sizes reflect the live `arch-worker` grounding:
 *   ATA = 165B (classic SPL Token), CommitPosition = 106B, LpPosition = 145B,
 *   Market = 443B, CommitmentVault = 288B.
 */
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import type { AddressLookupTableAccount, Commitment } from "@solana/web3.js";
import { createPrivateKey, createPublicKey, sign as ed25519Sign, verify } from "crypto";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import bs58 from "bs58";
import { and, eq, or, sql } from "drizzle-orm";

import {
  DEV_SAFETY_CAPS,
  MAINNET_USDC_MINT,
  MAX_PRIORITY_FEE_MICRO_LAMPORTS_CEILING,
  MAX_PRIORITY_FEE_MICRO_LAMPORTS_DEV,
  MAX_TX_BYTES,
  MIN_PRODUCTION_WAGER_USDC_E6,
  PREDICT_PROGRAM_ID,
  SAFETY_LIMITS,
  applyApiKeyQuery,
  type AppConfig,
} from "../config";
import type { Database } from "../db";
import {
  lpPositions,
  trades,
  users,
  type User,
} from "../db/schema";
import {
  encryptSecretKey,
  generateEncryptedWallet,
  parseKekHex,
  withDecryptedKeypair,
} from "./crypto";

/** Jupiter Swap V2 router program (mainnet). */
export const JUPITER_V6_PROGRAM_ID =
  "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";

/** Exact account sizes used for dynamic rent reimbursement. */
export const ACCOUNT_SIZES = Object.freeze({
  ATA: 165,
  COMMIT_POSITION: 106,
  LP_POSITION: 145,
  MARKET: 443,
  COMMITMENT_VAULT: 288,
  /** SPL mint account (82B) created per outcome token at launch. */
  MINT: 82,
  /** Metaplex Token Metadata account (607B) created per outcome mint. */
  METAPLEX_METADATA: 607,
} as const);

/** Combined YES↔NO directions are 0%-fee and MUST NOT be sponsored. */
const ZERO_FEE_DIRECTIONS = new Set(["yesToNo", "noToYes"]);

// ---------------------------------------------------------------------------
// Relayer program whitelist (top-level instructions only)
// ---------------------------------------------------------------------------

export const RELAYER_PROGRAM_WHITELIST: ReadonlySet<string> = new Set([
  PREDICT_PROGRAM_ID,
  TOKEN_PROGRAM_ID.toBase58(),
  ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
  ComputeBudgetProgram.programId.toBase58(),
  SystemProgram.programId.toBase58(),
  JUPITER_V6_PROGRAM_ID,
]);

// ---------------------------------------------------------------------------
// Key loading
// ---------------------------------------------------------------------------

/** Resolve the fee-router PUBLIC key (safe for hot paths). */
export function getFeeRouterPubkey(config: AppConfig): PublicKey {
  if (!config.feeRouterPubkey) {
    throw new Error("FEE_ROUTER_PUBKEY is not configured");
  }
  return new PublicKey(config.feeRouterPubkey);
}

function decodeKeypairSecret(raw: string, label: string): Keypair {
  const trimmed = raw.trim();
  let bytes: Uint8Array;
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`${label} is not valid JSON`);
    }
    if (!Array.isArray(parsed) || !parsed.every((n) => Number.isInteger(n))) {
      throw new Error(`${label} JSON must be an array of byte integers`);
    }
    bytes = Uint8Array.from(parsed as number[]);
  } else {
    try {
      bytes = bs58.decode(trimmed);
    } catch {
      throw new Error(`${label} is neither base58 nor a JSON byte array`);
    }
  }

  if (bytes.length !== 64) {
    bytes.fill(0);
    throw new Error(`${label} must decode to a 64-byte Ed25519 secret key`);
  }
  try {
    // CRITICAL: `Keypair.fromSecretKey` keeps a direct reference to the input
    // bytes. Pass an owned copy so the `finally` scrub below cannot zero the
    // returned keypair's secret key (the Stage B all-zero-signature bug).
    const owned = Uint8Array.from(bytes);
    try {
      return Keypair.fromSecretKey(owned);
    } catch (error) {
      owned.fill(0);
      throw error;
    }
  } finally {
    bytes.fill(0);
  }
}

/** Load the relayer keypair (base58 or JSON byte array). Never log it. */
export function loadRelayerKeypair(config: AppConfig): Keypair {
  const raw = config.relayerPrivateKey;
  if (!raw) {
    throw new Error("RELAYER_PRIVATE_KEY is not configured");
  }
  return decodeKeypairSecret(raw, "RELAYER_PRIVATE_KEY");
}

// ---------------------------------------------------------------------------
// DM wallet provisioning
// ---------------------------------------------------------------------------

export interface WalletIdentity {
  tgId?: bigint;
  discordId?: bigint;
  username?: string;
}

export interface UserWalletResult {
  readonly user: User;
  readonly publicKey: PublicKey;
  readonly created: boolean;
}

/**
 * Return the user's custodial wallet, creating (and persisting) one on first
 * use. New wallets default to `max_tx_usdc_e6 = $25.00` and `USDC`.
 */
export async function getOrCreateUserWallet(
  db: Database,
  kek: Uint8Array,
  identity: WalletIdentity,
): Promise<UserWalletResult> {
  if (identity.tgId == null && identity.discordId == null) {
    throw new Error("getOrCreateUserWallet requires tgId or discordId");
  }

  const where =
    identity.tgId != null && identity.discordId != null
      ? or(
          eq(users.tgId, identity.tgId),
          eq(users.discordId, identity.discordId),
        )
      : identity.tgId != null
        ? eq(users.tgId, identity.tgId)
        : eq(users.discordId, identity.discordId as bigint);

  const existing = await db.select().from(users).where(where).limit(1);
  const user = existing[0];

  if (user) {
    if (
      user.walletPubkey &&
      user.encSecretKeyB64 &&
      user.encIvB64 &&
      user.encAuthTagB64
    ) {
      return {
        user,
        publicKey: new PublicKey(user.walletPubkey),
        created: false,
      };
    }

    const { publicKey, envelope } = await generateEncryptedWallet(kek);
    const updated = await db
      .update(users)
      .set({
        walletPubkey: publicKey,
        encSecretKeyB64: envelope.encSecretKeyB64,
        encIvB64: envelope.encIvB64,
        encAuthTagB64: envelope.encAuthTagB64,
        username: identity.username ?? user.username,
        updatedAt: new Date(),
      })
      .where(eq(users.id, user.id))
      .returning();
    const nextUser = updated[0] ?? user;
    return { user: nextUser, publicKey: new PublicKey(publicKey), created: false };
  }

  const { publicKey, envelope } = await generateEncryptedWallet(kek);
  const inserted = await db
    .insert(users)
    .values({
      tgId: identity.tgId ?? null,
      discordId: identity.discordId ?? null,
      username: identity.username ?? null,
      walletPubkey: publicKey,
      encSecretKeyB64: envelope.encSecretKeyB64,
      encIvB64: envelope.encIvB64,
      encAuthTagB64: envelope.encAuthTagB64,
      maxTxUsdcE6: SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6,
      defaultAsset: "USDC",
    })
    .returning();
  const created = inserted[0];
  if (!created) {
    throw new Error("Failed to persist a new user wallet");
  }
  return { user: created, publicKey: new PublicKey(publicKey), created: true };
}

// ---------------------------------------------------------------------------
// Phase 2 — platform-agnostic wallet onboarding (equal Generate + Import)
// ---------------------------------------------------------------------------

/** Supported bot platforms for platform-agnostic wallet binding. */
export type Platform = "TELEGRAM" | "DISCORD";

/** A platform account identifier (Telegram ids / Discord snowflakes). */
export type PlatformUserId = bigint | number | string;

/** Platform-agnostic identity used to bind a custodial wallet. */
export interface PlatformIdentity {
  readonly platform: Platform;
  readonly platformUserId: PlatformUserId;
  readonly username?: string;
}

/** Equal onboarding modes: generate a fresh wallet or import an existing one. */
export type WalletProvisionMode = "GENERATE" | "IMPORT";

/** Maximum accepted size of a raw `.json` wallet upload, in UTF-8 bytes. */
export const MAX_IMPORT_BYTES = 4096;

/** Maximum accepted length of a Base58-encoded 64-byte secret key. */
export const MAX_BASE58_IMPORT_CHARS = 128;

/**
 * Discriminated import payload. Callers may pass the compact string / byte
 * forms directly to `parseImportedSecretKey`.
 */
export type ImportPayload =
  | { readonly kind: "base58"; readonly value: string }
  | { readonly kind: "json-text"; readonly value: string }
  | { readonly kind: "json-bytes"; readonly value: Uint8Array };

/** Any accepted secret-key import input. */
export type SecretImportInput = string | Uint8Array | ImportPayload;

/** Machine-readable onboarding failure codes (messages never carry key bytes). */
export type WalletOnboardingErrorCode =
  | "WALLET_ALREADY_EXISTS"
  | "PUBKEY_ALREADY_BOUND"
  | "INVALID_PRIVATE_KEY"
  | "INVALID_IDENTITY"
  | "IDENTITY_CONFLICT"
  | "CUSTODY_UNAVAILABLE";

/** Typed, secret-safe onboarding error. */
export class WalletOnboardingError extends Error {
  /** Machine-readable code (kept as `string` so callers can compare literals). */
  readonly code: string;

  constructor(code: WalletOnboardingErrorCode, message: string) {
    super(message);
    this.name = "WalletOnboardingError";
    this.code = code;
  }
}

const invalidPrivateKey = (): WalletOnboardingError =>
  new WalletOnboardingError(
    "INVALID_PRIVATE_KEY",
    "The supplied private key is not a valid 64-byte Solana secret key",
  );

const invalidIdentity = (): WalletOnboardingError =>
  new WalletOnboardingError(
    "INVALID_IDENTITY",
    "A valid platform and numeric platform user id are required",
  );

/** Normalize a platform user id to a positive bigint. */
export function normalizePlatformUserId(value: unknown): bigint {
  let normalized: bigint;
  if (typeof value === "bigint") {
    normalized = value;
  } else if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw invalidIdentity();
    normalized = BigInt(value);
  } else if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    normalized = BigInt(value.trim());
  } else {
    throw invalidIdentity();
  }
  if (normalized <= 0n) throw invalidIdentity();
  return normalized;
}

function byteArrayFromJson(parsed: unknown): Uint8Array {
  if (!Array.isArray(parsed) || parsed.length !== 64) {
    throw invalidPrivateKey();
  }
  const out = new Uint8Array(64);
  for (let i = 0; i < 64; i += 1) {
    const element = parsed[i];
    if (
      typeof element !== "number" ||
      !Number.isInteger(element) ||
      element < 0 ||
      element > 255
    ) {
      out.fill(0);
      throw invalidPrivateKey();
    }
    out[i] = element;
  }
  return out;
}

function parseJsonText(text: string): Uint8Array {
  // Strip a leading UTF-8 BOM if the caller decoded one into the string.
  const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw invalidPrivateKey();
  }
  return byteArrayFromJson(parsed);
}

function parseBase58Import(text: string): Uint8Array {
  const trimmed = text.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_BASE58_IMPORT_CHARS ||
    trimmed.startsWith("[")
  ) {
    throw invalidPrivateKey();
  }
  let decoded: Uint8Array;
  try {
    decoded = bs58.decode(trimmed);
  } catch {
    throw invalidPrivateKey();
  }
  if (decoded.length !== 64) {
    decoded.fill(0);
    throw invalidPrivateKey();
  }
  return decoded;
}

function parseJsonBytesImport(payload: Uint8Array): Uint8Array {
  if (payload.length > MAX_IMPORT_BYTES) {
    throw invalidPrivateKey();
  }
  // Decode a bounded (<=4096 byte) UTF-8 JSON document; BOM handled in text.
  const text = Buffer.from(payload).toString("utf8");
  return parseJsonText(text);
}

/**
 * Parse a Base58 / JSON-text / JSON-byte-array private-key import into a fresh,
 * unaliased 64-byte `Uint8Array`. Validates the embedded Ed25519 public half.
 *
 * The caller's buffer is never aliased or mutated; the returned copy is owned
 * by the caller and must be zero-filled after use.
 */
export function parseImportedSecretKey(
  payload: SecretImportInput,
): Uint8Array {
  let intermediate: Uint8Array;
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    intermediate = trimmed.startsWith("[")
      ? parseJsonText(payload)
      : parseBase58Import(payload);
  } else if (payload instanceof Uint8Array) {
    intermediate = parseJsonBytesImport(payload);
  } else if (payload && typeof payload === "object" && "kind" in payload) {
    if (payload.kind === "base58") {
      intermediate = parseBase58Import(payload.value);
    } else if (payload.kind === "json-text") {
      intermediate = parseJsonText(payload.value);
    } else if (payload.kind === "json-bytes") {
      intermediate = parseJsonBytesImport(payload.value);
    } else {
      throw invalidPrivateKey();
    }
  } else {
    throw invalidPrivateKey();
  }

  // Always hand back an unaliased copy: never `.subarray` / `Buffer.slice`.
  const owned = Uint8Array.from(intermediate);
  intermediate.fill(0);
  try {
    // Validates length + the embedded public-key half (no skipValidation).
    derivePubkeyFromSecret(owned);
  } catch (error) {
    owned.fill(0);
    throw error instanceof WalletOnboardingError ? error : invalidPrivateKey();
  }
  return owned;
}

/**
 * Validate a 64-byte secret key and derive its public key. Never mutates the
 * caller's buffer; all internal copies are scrubbed in `finally`.
 */
export function derivePubkeyFromSecret(secret: Uint8Array): PublicKey {
  if (!(secret instanceof Uint8Array) || secret.length !== 64) {
    throw invalidPrivateKey();
  }
  // Owned copy so the `finally` scrub cannot zero a caller's buffer, and so a
  // returned Keypair (if any) never aliases untrusted memory.
  const owned = Uint8Array.from(secret);
  let keypair: Keypair | undefined;
  try {
    try {
      keypair = Keypair.fromSecretKey(owned);
    } catch {
      throw invalidPrivateKey();
    }
    return keypair.publicKey;
  } finally {
    owned.fill(0);
    keypair?.secretKey.fill(0);
  }
}

/**
 * Resolve `WAGENN_MASTER_KEK_HEX` into a 32-byte AES-256-GCM key. This is the
 * ONLY reader of `config.wagennMasterKekHex`; callers that resolve a KEK they
 * own must scrub it after use.
 */
export function resolveCustodyKek(config: AppConfig): Uint8Array {
  if (!config.wagennMasterKekHex) {
    throw new WalletOnboardingError(
      "CUSTODY_UNAVAILABLE",
      "Wallet custody is unavailable because no master KEK is configured",
    );
  }
  let parsed: Buffer;
  try {
    parsed = parseKekHex(config.wagennMasterKekHex);
  } catch {
    throw new WalletOnboardingError(
      "CUSTODY_UNAVAILABLE",
      "Wallet custody is unavailable because the master KEK is malformed",
    );
  }
  if (parsed.length !== 32) {
    parsed.fill(0);
    throw new WalletOnboardingError(
      "CUSTODY_UNAVAILABLE",
      "Wallet custody is unavailable because the master KEK has an invalid length",
    );
  }
  return parsed;
}

/** Minimal structured logger surface (secret-safe messages only). */
export interface WalletLogger {
  trace?: (...args: unknown[]) => void;
  debug?: (...args: unknown[]) => void;
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
  fatal?: (...args: unknown[]) => void;
}

export interface ProvisionWalletParams {
  readonly db: Database;
  readonly mode: WalletProvisionMode;
  /** Explicit KEK (tests / callers that already resolved one). */
  readonly kek?: Uint8Array;
  /** Alternative to `kek`: resolve the KEK from validated config. */
  readonly config?: AppConfig;
  /** Flat identity form. */
  readonly platform?: Platform;
  readonly platformUserId?: PlatformUserId;
  /** Nested identity form (alternative to the flat fields). */
  readonly identity?: PlatformIdentity;
  readonly username?: string;
  readonly importPayload?: SecretImportInput;
  readonly logger?: WalletLogger;
}

export interface ProvisionWalletResult {
  readonly mode: WalletProvisionMode;
  readonly platform: Platform;
  readonly publicKey: string;
  readonly user: User;
  readonly created: boolean;
}

function resolveProvisionIdentity(params: ProvisionWalletParams): {
  platform: Platform;
  platformUserId: bigint;
  username: string | null;
} {
  const platform = params.platform ?? params.identity?.platform;
  if (platform !== "TELEGRAM" && platform !== "DISCORD") {
    throw invalidIdentity();
  }
  const rawId = params.platformUserId ?? params.identity?.platformUserId;
  const platformUserId = normalizePlatformUserId(rawId);
  const username =
    params.username ?? params.identity?.username ?? null;
  return { platform, platformUserId, username };
}

function mapUniqueViolation(error: unknown): never {
  if (error instanceof WalletOnboardingError) throw error;
  const candidate = error as {
    code?: string;
    constraint?: string;
    constraint_name?: string;
    detail?: string;
  };
  if (candidate?.code === "23505") {
    const tag = `${candidate.constraint_name ?? candidate.constraint ?? ""} ${
      candidate.detail ?? ""
    }`;
    if (/wallet_pubkey/i.test(tag)) {
      throw new WalletOnboardingError(
        "PUBKEY_ALREADY_BOUND",
        "That wallet is already linked to another account",
      );
    }
    throw new WalletOnboardingError(
      "IDENTITY_CONFLICT",
      "This platform account is already registered",
    );
  }
  throw error;
}

/**
 * Provision a custodial wallet with EQUAL support for Generate and Import.
 *
 * - Refuses to overwrite an existing wallet (`WALLET_ALREADY_EXISTS`).
 * - Refuses to bind a public key already owned by another user
 *   (`PUBKEY_ALREADY_BOUND`), enforced at both app and DB level.
 * - Encrypts with AES-256-GCM and scrubs every plaintext buffer in `finally`.
 */
export async function provisionWallet(
  params: ProvisionWalletParams,
): Promise<ProvisionWalletResult> {
  const { platform, platformUserId, username } =
    resolveProvisionIdentity(params);

  let effectiveKek = params.kek;
  let ownsKek = false;
  if (!effectiveKek) {
    if (!params.config) {
      throw new WalletOnboardingError(
        "CUSTODY_UNAVAILABLE",
        "Wallet custody is unavailable because no KEK was supplied",
      );
    }
    effectiveKek = resolveCustodyKek(params.config);
    ownsKek = true;
  }

  let owned: Uint8Array | undefined;
  let generated: Keypair | undefined;
  const importPayload = params.importPayload;
  const scrubImport =
    importPayload instanceof Uint8Array
      ? importPayload
      : importPayload && typeof importPayload === "object" && "kind" in importPayload
        ? importPayload.kind === "json-bytes"
          ? importPayload.value
          : undefined
        : undefined;

  try {
    let publicKey: PublicKey;
    if (params.mode === "GENERATE") {
      generated = Keypair.generate();
      owned = Uint8Array.from(generated.secretKey);
      publicKey = generated.publicKey;
    } else {
      if (importPayload == null) {
        throw invalidPrivateKey();
      }
      owned = parseImportedSecretKey(importPayload);
      publicKey = derivePubkeyFromSecret(owned);
    }

    const envelope = encryptSecretKey(owned, effectiveKek);
    const publicKeyBase58 = publicKey.toBase58();

    const column =
      platform === "TELEGRAM" ? users.tgId : users.discordId;

    try {
      return await params.db.transaction(async (tx) => {
        const existingRows = await tx
          .select()
          .from(users)
          .where(eq(column, platformUserId))
          .limit(1);
        const existing = existingRows[0];

        // Never silently overwrite an existing wallet.
        if (existing?.walletPubkey) {
          throw new WalletOnboardingError(
            "WALLET_ALREADY_EXISTS",
            "A wallet is already linked to this account",
          );
        }

        // App-level duplicate-pubkey guard (DB unique constraint is the backstop).
        const owners = await tx
          .select()
          .from(users)
          .where(eq(users.walletPubkey, publicKeyBase58))
          .limit(1);
        const owner = owners[0];
        if (owner && owner.id !== existing?.id) {
          throw new WalletOnboardingError(
            "PUBKEY_ALREADY_BOUND",
            "That wallet is already linked to another account",
          );
        }

        if (existing) {
          const updatedRows = await tx
            .update(users)
            .set({
              walletPubkey: publicKeyBase58,
              encSecretKeyB64: envelope.encSecretKeyB64,
              encIvB64: envelope.encIvB64,
              encAuthTagB64: envelope.encAuthTagB64,
              username: username ?? existing.username,
              updatedAt: new Date(),
            })
            .where(eq(users.id, existing.id))
            .returning();
          const updated = updatedRows[0] ?? {
            ...existing,
            walletPubkey: publicKeyBase58,
          };
          return {
            mode: params.mode,
            platform,
            publicKey: publicKeyBase58,
            user: updated,
            created: false,
          };
        }

        const insertedRows = await tx
          .insert(users)
          .values({
            tgId: platform === "TELEGRAM" ? platformUserId : null,
            discordId: platform === "DISCORD" ? platformUserId : null,
            username,
            walletPubkey: publicKeyBase58,
            encSecretKeyB64: envelope.encSecretKeyB64,
            encIvB64: envelope.encIvB64,
            encAuthTagB64: envelope.encAuthTagB64,
            maxTxUsdcE6: SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6,
            defaultAsset: "USDC",
          })
          .returning();
        const inserted = insertedRows[0];
        if (!inserted) {
          throw new WalletOnboardingError(
            "IDENTITY_CONFLICT",
            "This platform account is already registered",
          );
        }
        return {
          mode: params.mode,
          platform,
          publicKey: publicKeyBase58,
          user: inserted,
          created: true,
        };
      });
    } catch (error) {
      mapUniqueViolation(error);
    }
    // Unreachable (mapUniqueViolation always throws) but keeps the type checker
    // satisfied without an implicit-any fallthrough.
    throw invalidPrivateKey();
  } finally {
    owned?.fill(0);
    generated?.secretKey.fill(0);
    scrubImport?.fill(0);
    if (ownsKek) effectiveKek.fill(0);
  }
}

/** A user row subset sufficient to decrypt a stored wallet envelope. */
export interface WalletEnvelopeUser {
  readonly id?: string;
  readonly encSecretKeyB64: string | null;
  readonly encIvB64: string | null;
  readonly encAuthTagB64: string | null;
}

function envelopeFromUser(user: WalletEnvelopeUser) {
  if (!user.encSecretKeyB64 || !user.encIvB64 || !user.encAuthTagB64) {
    throw new WalletOnboardingError(
      "CUSTODY_UNAVAILABLE",
      "This account has no encrypted wallet to unlock",
    );
  }
  return {
    encSecretKeyB64: user.encSecretKeyB64,
    encIvB64: user.encIvB64,
    encAuthTagB64: user.encAuthTagB64,
  };
}

/** A live Ed25519 keypair with an optional explicit `sign` capability. */
export type WalletSigningKeypair = Keypair & {
  sign?(message: Uint8Array): Uint8Array;
};

/** DER PKCS8 prefix for a raw 32-byte Ed25519 seed. */
const ED25519_PKCS8_PREFIX = Buffer.from(
  "302e020100300506032b657004220420",
  "hex",
);

/**
 * Attach a real Ed25519 `sign(message)` method to a web3.js `Keypair` (whose
 * base type only exposes `publicKey`/`secretKey`). Signing runs through Bun's
 * native `node:crypto`, so no extra crypto dependency is added.
 */
function attachSign(keypair: Keypair): WalletSigningKeypair {
  const target = keypair as WalletSigningKeypair;
  if (typeof (target as { sign?: unknown }).sign === "function") {
    return target;
  }
  Object.defineProperty(target, "sign", {
    enumerable: false,
    configurable: true,
    value: (message: Uint8Array): Uint8Array => {
      const secret = keypair.secretKey;
      const seed = Buffer.from(secret.subarray(0, 32));
      let der: Buffer | undefined;
      try {
        der = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
        const privateKey = createPrivateKey({
          key: der,
          format: "der",
          type: "pkcs8",
        });
        return new Uint8Array(ed25519Sign(null, message, privateKey));
      } finally {
        seed.fill(0);
        der?.fill(0);
        secret.fill(0);
      }
    },
  });
  return target;
}

/**
 * Decrypt a stored wallet, run `fn` with the live signing keypair, and always
 * scrub the plaintext buffer + keypair afterwards.
 *
 * Supports both the in-memory envelope form `(user, kek, fn)` and the lookup
 * form `(db, config, userId, fn)` used by bot handlers.
 */
export function withUserWalletKeypair<T>(
  user: WalletEnvelopeUser,
  kek: Uint8Array,
  fn: (keypair: WalletSigningKeypair) => T | Promise<T>,
): Promise<T>;
export function withUserWalletKeypair<T>(
  db: Database,
  config: AppConfig,
  userId: string,
  fn: (keypair: WalletSigningKeypair) => T | Promise<T>,
): Promise<T>;
export async function withUserWalletKeypair<T>(
  first: WalletEnvelopeUser | Database,
  second: Uint8Array | AppConfig,
  third: ((keypair: WalletSigningKeypair) => T | Promise<T>) | string,
  fourth?: (keypair: WalletSigningKeypair) => T | Promise<T>,
): Promise<T> {
  const looksLikeDb =
    typeof (first as { select?: unknown }).select === "function";

  if (!looksLikeDb) {
    const user = first as WalletEnvelopeUser;
    const kek = second as Uint8Array;
    const fn = third as (keypair: WalletSigningKeypair) => T | Promise<T>;
    return withDecryptedKeypair(envelopeFromUser(user), kek, (keypair) =>
      fn(attachSign(keypair)),
    );
  }

  const db = first as Database;
  const config = second as AppConfig;
  const userId = third as string;
  const fn = fourth as (keypair: WalletSigningKeypair) => T | Promise<T>;
  if (typeof fn !== "function") {
    throw new WalletOnboardingError(
      "IDENTITY_CONFLICT",
      "A wallet keypair callback is required",
    );
  }

  const rows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  const user = rows[0];
  if (!user) {
    throw new WalletOnboardingError(
      "IDENTITY_CONFLICT",
      "No account is registered for that user id",
    );
  }
  const kek = resolveCustodyKek(config);
  try {
    return await withDecryptedKeypair(envelopeFromUser(user), kek, (keypair) =>
      fn(attachSign(keypair)),
    );
  } finally {
    kek.fill(0);
  }
}

/** Look up a user by platform identity (never by raw wallet material). */
export async function getUserByPlatformIdentity(
  db: Database,
  identity: PlatformIdentity,
): Promise<User | null> {
  const platform = identity.platform;
  if (platform !== "TELEGRAM" && platform !== "DISCORD") {
    throw invalidIdentity();
  }
  const platformUserId = normalizePlatformUserId(identity.platformUserId);
  const column = platform === "TELEGRAM" ? users.tgId : users.discordId;
  const rows = await db
    .select()
    .from(users)
    .where(eq(column, platformUserId))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Export a user's secret key as Base58 for the private-DM export flow.
 *
 * The decrypted buffer is scrubbed in `finally`. Callers must display the
 * string only in a private DM, schedule deletion, and never log it.
 */
export async function exportUserSecretKeyBase58(
  db: Database,
  config: AppConfig,
  userId: string,
): Promise<string> {
  return withUserWalletKeypair(db, config, userId, (keypair) =>
    bs58.encode(keypair.secretKey),
  );
}

// ---------------------------------------------------------------------------
// Phase 2.5 — safe wallet deletion / unbinding
// ---------------------------------------------------------------------------

export type WalletDeletionErrorCode =
  | "WALLET_NOT_FOUND"
  | "WALLET_STATE_CHANGED"
  | "WALLET_HAS_ACTIVE_LP";

/** Typed, secret-free wallet-deletion failure. */
export class WalletDeletionError extends Error {
  readonly code: WalletDeletionErrorCode;

  constructor(code: WalletDeletionErrorCode, message: string) {
    super(message);
    this.name = "WalletDeletionError";
    this.code = code;
  }
}

export interface DeleteOrUnbindWalletOptions {
  /** Optimistic-concurrency guard: the wallet the user saw on the card. */
  readonly expectedWalletPubkey?: string;
  /** Also clear the platform identity (default `true`; set `false` to keep the row linked). */
  readonly unbindIdentity?: boolean;
}

export interface DeleteOrUnbindWalletResult {
  readonly outcome: "DELETED" | "UNBOUND";
  readonly userId: string;
  readonly hadTrades: boolean;
  readonly hadLpPositions: boolean;
  readonly previousWalletPubkey: string | null;
}

/**
 * Delete a user row when it has no trade/LP history, otherwise unbind and
 * scrub the wallet so historical trades/fee ledger rows remain intact.
 *
 * - Reads/writes custody *ciphertext* fields only; never decrypts.
 * - Refuses while any LP position is still active.
 * - Never logs or embeds key material or balances in errors.
 */
export async function deleteOrUnbindUserWallet(
  db: Database,
  identity: PlatformIdentity,
  options: DeleteOrUnbindWalletOptions = {},
): Promise<DeleteOrUnbindWalletResult> {
  const platform = identity.platform;
  if (platform !== "TELEGRAM" && platform !== "DISCORD") {
    throw new Error("Invalid platform identity");
  }
  const platformUserId = normalizePlatformUserId(identity.platformUserId);

  const run = async (
    tx: Database,
  ): Promise<DeleteOrUnbindWalletResult> => {
    const column = platform === "TELEGRAM" ? users.tgId : users.discordId;
    let base = tx
      .select()
      .from(users)
      .where(eq(column, platformUserId)) as unknown as {
      for?: (mode: "update") => unknown;
      limit: (n: number) => Promise<User[]>;
    };
    if (typeof base.for === "function") {
      base = base.for("update") as typeof base;
    }
    const rows = await base.limit(1);
    const row = rows[0];
    if (!row) {
      throw new WalletDeletionError(
        "WALLET_NOT_FOUND",
        "No wallet is linked to this account.",
      );
    }
    if (
      options.expectedWalletPubkey !== undefined &&
      row.walletPubkey !== options.expectedWalletPubkey
    ) {
      throw new WalletDeletionError(
        "WALLET_STATE_CHANGED",
        "This wallet changed since the card was shown. Refresh and try again.",
      );
    }

    const [tradeAgg] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(trades)
      .where(eq(trades.userId, row.id));
    const tradeCount = Number(tradeAgg?.count ?? 0);

    const [lpAllAgg] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(lpPositions)
      .where(eq(lpPositions.userId, row.id));
    const lpAllCount = Number(lpAllAgg?.count ?? 0);

    const [lpActiveAgg] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(lpPositions)
      .where(
        and(
          eq(lpPositions.userId, row.id),
          eq(lpPositions.withdrawn, false),
        ),
      );
    const lpActiveCount = Number(lpActiveAgg?.count ?? 0);

    if (lpActiveCount > 0) {
      throw new WalletDeletionError(
        "WALLET_HAS_ACTIVE_LP",
        "You still have active LP liquidity. Withdraw it from /portfolio first.",
      );
    }

    const hadTrades = tradeCount > 0;
    const hadLpPositions = lpAllCount > 0;
    const previousWalletPubkey = row.walletPubkey ?? null;

    if (tradeCount === 0 && lpAllCount === 0) {
      await tx.delete(users).where(eq(users.id, row.id));
      return {
        outcome: "DELETED",
        userId: row.id,
        hadTrades,
        hadLpPositions,
        previousWalletPubkey,
      };
    }

    const update: Record<string, unknown> = {
      walletPubkey: null,
      encSecretKeyB64: null,
      encIvB64: null,
      encAuthTagB64: null,
      username: null,
      updatedAt: new Date(),
    };
    if (options.unbindIdentity !== false) {
      update.tgId = null;
      update.discordId = null;
    }
    await tx.update(users).set(update).where(eq(users.id, row.id));

    return {
      outcome: "UNBOUND",
      userId: row.id,
      hadTrades,
      hadLpPositions,
      previousWalletPubkey,
    };
  };

  const maybeTransaction = (
    db as unknown as {
      transaction?: (
        fn: (tx: Database) => Promise<DeleteOrUnbindWalletResult>,
      ) => Promise<DeleteOrUnbindWalletResult>;
    }
  ).transaction;
  if (typeof maybeTransaction === "function") {
    return db.transaction(run);
  }
  return run(db);
}

// ---------------------------------------------------------------------------
// Phase 2 — user withdrawals (USDC / SOL)
// ---------------------------------------------------------------------------

/** SPL USDC decimals (mainnet). */
const USDC_DECIMALS = 6;
/** System Program / all-zero address (never a valid withdrawal destination). */
const SYSTEM_PROGRAM_BASE58 = SystemProgram.programId.toBase58();

export interface WithdrawalRequestInput {
  readonly asset: string;
  readonly amountRaw: bigint;
  readonly destination: string;
  readonly userPubkey: string;
}

export interface ValidatedWithdrawalRequest {
  readonly asset: "USDC" | "SOL";
  readonly amountRaw: bigint;
  readonly destination: PublicKey;
  readonly userPubkey: PublicKey;
}

/**
 * Validate a withdrawal request strictly and synchronously BEFORE any keypair
 * or RPC work. Throws a clear, secret-free error on malformed input.
 */
export function validateWithdrawalRequest(
  input: WithdrawalRequestInput,
): ValidatedWithdrawalRequest {
  if (input.asset !== "USDC" && input.asset !== "SOL") {
    throw new Error('Withdrawal asset must be "USDC" or "SOL"');
  }
  if (typeof input.amountRaw !== "bigint" || input.amountRaw <= 0n) {
    throw new Error("Withdrawal amount must be a positive integer");
  }

  let userPubkey: PublicKey;
  try {
    userPubkey = new PublicKey(input.userPubkey);
  } catch {
    throw new Error("Your wallet public key is invalid");
  }
  if (userPubkey.toBase58() === SYSTEM_PROGRAM_BASE58) {
    throw new Error("Your wallet is not initialized");
  }

  const destinationText = input.destination.trim();
  if (destinationText.length === 0) {
    throw new Error("A destination address is required");
  }
  let destination: PublicKey;
  try {
    destination = new PublicKey(destinationText);
  } catch {
    throw new Error("Destination is not a valid Solana address");
  }
  const destinationBase58 = destination.toBase58();
  if (destinationBase58 === SYSTEM_PROGRAM_BASE58) {
    throw new Error("Destination cannot be the System Program / zero address");
  }
  if (destinationBase58 === TOKEN_PROGRAM_ID.toBase58()) {
    throw new Error("Destination cannot be the SPL Token Program");
  }
  if (destinationBase58 === ASSOCIATED_TOKEN_PROGRAM_ID.toBase58()) {
    throw new Error("Destination cannot be the Associated Token Program");
  }
  if (destination.equals(userPubkey)) {
    throw new Error("Destination must differ from your own wallet");
  }

  return {
    asset: input.asset,
    amountRaw: input.amountRaw,
    destination,
    userPubkey,
  };
}

export interface ExecuteUserWithdrawalParams {
  readonly connection: Connection;
  readonly config: AppConfig;
  readonly db: Database;
  readonly userId: string;
  readonly asset: "USDC" | "SOL";
  readonly amountRaw: bigint;
  readonly destination: string;
  /** Lazily resolve live SOL/USD (micro-USD) only when ATA rent is needed. */
  readonly getSolUsdE6?: () => Promise<bigint>;
  /** Caller-provided idempotency key (e.g. Telegram update id). */
  readonly idempotencyKey?: string;
}

export interface WithdrawalExecutionResult {
  readonly executed: boolean;
  readonly simulated: boolean;
  readonly signature: string | null;
  readonly reason?: string;
}

interface UsdcWithdrawalParams {
  readonly connection: Connection;
  readonly config: AppConfig;
  readonly wallet: Keypair;
  readonly destination: PublicKey;
  readonly amountRaw: bigint;
  readonly relayer: Keypair;
  readonly userId?: string;
  readonly getSolUsdE6?: () => Promise<bigint>;
  readonly idempotencyKey: string;
}

async function executeUsdcWithdrawal(
  params: UsdcWithdrawalParams,
): Promise<WithdrawalExecutionResult> {
  const usdcMint = new PublicKey(MAINNET_USDC_MINT);
  const userAta = getAssociatedTokenAddressSync(usdcMint, params.wallet.publicKey);
  const destinationAta = getAssociatedTokenAddressSync(
    usdcMint,
    params.destination,
  );

  let balance = 0n;
  try {
    const info = await params.connection.getTokenAccountBalance(userAta);
    balance = BigInt(info.value.amount);
  } catch {
    balance = 0n;
  }
  if (balance < params.amountRaw) {
    return {
      executed: false,
      simulated: false,
      signature: null,
      reason: "Insufficient USDC balance.",
    };
  }

  const instructions: TransactionInstruction[] = [];
  const destinationInfo = await params.connection.getAccountInfo(destinationAta);
  if (!destinationInfo) {
    const solUsdE6 = params.getSolUsdE6 ? await params.getSolUsdE6() : 0n;
    if (!(solUsdE6 > 0n)) {
      return {
        executed: false,
        simulated: false,
        signature: null,
        reason:
          "A live SOL/USD quote is required to create the destination USDC account.",
      };
    }
    const rentLamports = await getDynamicRentLamports(
      params.connection,
      ACCOUNT_SIZES.ATA,
    );
    const rentReimbUsdcE6 = calculateRentReimbursementUsdcE6({
      missing: { ataCount: 1 },
      rentLamportsBySize: { s165: rentLamports },
      solUsdE6,
    });
    if (balance < params.amountRaw + rentReimbUsdcE6) {
      return {
        executed: false,
        simulated: false,
        signature: null,
        reason:
          "Insufficient USDC balance to cover the amount plus destination account rent.",
      };
    }
    instructions.push(
      buildIdempotentAtaInstruction({
        payer: params.relayer.publicKey,
        owner: params.destination,
        mint: usdcMint,
      }),
    );
    const relayerAta = getAssociatedTokenAddressSync(
      usdcMint,
      params.relayer.publicKey,
    );
    instructions.push(
      createTransferCheckedInstruction(
        userAta,
        usdcMint,
        relayerAta,
        params.wallet.publicKey,
        rentReimbUsdcE6,
        USDC_DECIMALS,
      ),
    );
  }

  instructions.push(
    createTransferCheckedInstruction(
      userAta,
      usdcMint,
      destinationAta,
      params.wallet.publicKey,
      params.amountRaw,
      USDC_DECIMALS,
    ),
  );

  const guarded = await sendGuardedTransaction({
    connection: params.connection,
    feePayer: params.relayer.publicKey,
    signers: [params.relayer, params.wallet],
    instructions,
    config: params.config,
    userId: params.userId,
    idempotencyKey: params.idempotencyKey,
  });
  if (!guarded.signature) {
    return {
      executed: false,
      simulated: guarded.simulated,
      signature: null,
      reason: "Withdrawal was simulated but not broadcast.",
    };
  }
  return { executed: true, simulated: true, signature: guarded.signature };
}

interface SolWithdrawalParams {
  readonly connection: Connection;
  readonly config: AppConfig;
  readonly wallet: Keypair;
  readonly destination: PublicKey;
  readonly amountRaw: bigint;
  readonly relayer: Keypair;
  readonly userId?: string;
  readonly idempotencyKey: string;
}

async function executeSolWithdrawal(
  params: SolWithdrawalParams,
): Promise<WithdrawalExecutionResult> {
  const balance = BigInt(
    await params.connection.getBalance(params.wallet.publicKey, "confirmed"),
  );
  if (balance < params.amountRaw) {
    return {
      executed: false,
      simulated: false,
      signature: null,
      reason: "Insufficient SOL balance.",
    };
  }
  const remaining = balance - params.amountRaw;
  const rentExemptZero = BigInt(
    await params.connection.getMinimumBalanceForRentExemption(0),
  );
  if (remaining !== 0n && remaining < rentExemptZero) {
    return {
      executed: false,
      simulated: false,
      signature: null,
      reason:
        "Withdrawal would leave the wallet below the rent-exempt minimum.",
    };
  }
  if (params.amountRaw > BigInt(Number.MAX_SAFE_INTEGER)) {
    return {
      executed: false,
      simulated: false,
      signature: null,
      reason: "Withdrawal amount is too large.",
    };
  }

  const instruction = SystemProgram.transfer({
    fromPubkey: params.wallet.publicKey,
    toPubkey: params.destination,
    lamports: Number(params.amountRaw),
  });
  const guarded = await sendGuardedTransaction({
    connection: params.connection,
    feePayer: params.relayer.publicKey,
    signers: [params.relayer, params.wallet],
    instructions: [instruction],
    config: params.config,
    userId: params.userId,
    idempotencyKey: params.idempotencyKey,
  });
  if (!guarded.signature) {
    return {
      executed: false,
      simulated: guarded.simulated,
      signature: null,
      reason: "Withdrawal was simulated but not broadcast.",
    };
  }
  return { executed: true, simulated: true, signature: guarded.signature };
}

/**
 * Execute a user self-withdrawal.
 *
 * Validates strictly first; returns a disabled result without any keypair/RPC
 * work while `LIVE_TRADING_ENABLED=false`. When live, decrypts the user keypair
 * (scrubbed by `withUserWalletKeypair`), loads the relayer (scrubbed in
 * `finally`), and routes through `sendGuardedTransaction` (whitelist + size +
 * mandatory simulation).
 */
export async function executeUserWithdrawal(
  params: ExecuteUserWithdrawalParams,
): Promise<WithdrawalExecutionResult> {
  const rows = await params.db
    .select()
    .from(users)
    .where(eq(users.id, params.userId))
    .limit(1);
  const user = rows[0];
  if (!user?.walletPubkey) {
    return {
      executed: false,
      simulated: false,
      signature: null,
      reason: "No wallet is linked to this account.",
    };
  }

  const validated = validateWithdrawalRequest({
    asset: params.asset,
    amountRaw: params.amountRaw,
    destination: params.destination,
    userPubkey: user.walletPubkey,
  });

  // Flag gate: strictly no signing/broadcasting while live trading is off.
  if (!params.config.liveTradingEnabled) {
    return {
      executed: false,
      simulated: false,
      signature: null,
      reason: "Withdrawals are disabled while LIVE_TRADING_ENABLED=false.",
    };
  }

  const idempotencyKey =
    params.idempotencyKey ??
    `withdraw:${validated.asset}:${validated.userPubkey.toBase58()}:${validated.destination.toBase58()}:${validated.amountRaw}`;

  const relayer = loadRelayerKeypair(params.config);
  try {
    return await withUserWalletKeypair(
      params.db,
      params.config,
      params.userId,
      async (wallet) => {
        if (validated.asset === "USDC") {
          return executeUsdcWithdrawal({
            connection: params.connection,
            config: params.config,
            wallet,
            destination: validated.destination,
            amountRaw: validated.amountRaw,
            relayer,
            userId: params.userId,
            getSolUsdE6: params.getSolUsdE6,
            idempotencyKey,
          });
        }
        return executeSolWithdrawal({
          connection: params.connection,
          config: params.config,
          wallet,
          destination: validated.destination,
          amountRaw: validated.amountRaw,
          relayer,
          userId: params.userId,
          idempotencyKey,
        });
      },
    );
  } finally {
    relayer.secretKey.fill(0);
  }
}

// ---------------------------------------------------------------------------
// Dynamic rent (Check #1)
// ---------------------------------------------------------------------------

const RENT_TTL_MS = 60_000;
const rentCache = new Map<number, { lamports: bigint; fetchedAt: number }>();

/** Read rent dynamically for `size` with a <=60s TTL cache. Never hardcoded. */
export async function getDynamicRentLamports(
  connection: Connection,
  size: number,
): Promise<bigint> {
  if (!Number.isInteger(size) || size <= 0) {
    throw new Error("Rent account size must be a positive integer");
  }
  const now = Date.now();
  const cached = rentCache.get(size);
  if (cached && now - cached.fetchedAt < RENT_TTL_MS) {
    return cached.lamports;
  }
  const lamports = await connection.getMinimumBalanceForRentExemption(size);
  const value = BigInt(lamports);
  rentCache.set(size, { lamports: value, fetchedAt: now });
  return value;
}

/** Clear the dynamic-rent cache (tests / reconnect). */
export function clearRentCache(): void {
  rentCache.clear();
}

function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

export interface RentReimbursementParams {
  readonly missing: {
    /** Number of missing outcome ATAs (both YES & NO must exist to trade). */
    readonly ataCount: 0 | 1 | 2 | 3;
    readonly commitPosition?: boolean;
    readonly lpPosition?: boolean;
  };
  readonly rentLamportsBySize: {
    readonly s165: bigint;
    readonly s106?: bigint;
    readonly s145?: bigint;
  };
  /** SOL price in micro-USD (e.g. $200 => 200_000_000n). */
  readonly solUsdE6: bigint;
}

/**
 * Exact integer dynamic rent reimbursement:
 *   reimb_i = max(150_000n, ceil(usdE6(rentLamports(s_i)) * 12_500n / 10_000n))
 * summed across every missing account. Only ATAs are reclaimable later via
 * SPL `CloseAccount`; CommitPosition/LpPosition rent is permanently locked and
 * therefore covered by the 150_000n ($0.15) floor.
 */
export function calculateRentReimbursementUsdcE6(
  params: RentReimbursementParams,
): bigint {
  const { missing, rentLamportsBySize, solUsdE6 } = params;
  if (missing.ataCount < 0 || missing.ataCount > 3) {
    throw new Error("missing.ataCount must be between 0 and 3");
  }
  if (solUsdE6 <= 0n) {
    throw new Error("solUsdE6 must be positive");
  }

  const perAccount = (rentLamports: bigint): bigint => {
    if (rentLamports < 0n) throw new Error("rent lamports cannot be negative");
    const usdE6 = (rentLamports * solUsdE6) / 1_000_000_000n;
    const scaled = ceilDiv(
      usdE6 * BigInt(SAFETY_LIMITS.RENT_REIMB_MULTIPLIER_BPS),
      10_000n,
    );
    return scaled > SAFETY_LIMITS.RENT_REIMB_MIN_USDC_E6
      ? scaled
      : SAFETY_LIMITS.RENT_REIMB_MIN_USDC_E6;
  };

  let total = 0n;
  if (missing.ataCount > 0) {
    total += perAccount(rentLamportsBySize.s165) * BigInt(missing.ataCount);
  }
  if (missing.commitPosition) {
    if (rentLamportsBySize.s106 == null) {
      throw new Error("rentLamportsBySize.s106 is required for a CommitPosition");
    }
    total += perAccount(rentLamportsBySize.s106);
  }
  if (missing.lpPosition) {
    if (rentLamportsBySize.s145 == null) {
      throw new Error("rentLamportsBySize.s145 is required for an LpPosition");
    }
    total += perAccount(rentLamportsBySize.s145);
  }
  return total;
}

export interface CloseOutcomeAtasParams {
  readonly owner: PublicKey;
  /** Rent destination — always the Wagenn relayer. */
  readonly destination: PublicKey;
  readonly tokenAccounts: {
    readonly yesAta?: PublicKey;
    readonly noAta?: PublicKey;
    readonly outcomeAta?: PublicKey;
  };
  readonly tokenProgramId?: PublicKey;
}

/**
 * Build SPL `CloseAccount` instructions for empty outcome token ATAs only.
 *
 * NEVER call this for `CommitPosition` / `LpPosition` PDAs: the PREDICT program
 * exposes no close instruction for them (their rent is unrecoverable).
 */
export function buildCloseOutcomeAtaInstructions(
  params: CloseOutcomeAtasParams,
): TransactionInstruction[] {
  const programId = params.tokenProgramId ?? TOKEN_PROGRAM_ID;
  const accounts = [
    params.tokenAccounts.yesAta,
    params.tokenAccounts.noAta,
    params.tokenAccounts.outcomeAta,
  ].filter((account): account is PublicKey => account != null);

  return accounts.map((account) =>
    createCloseAccountInstruction(
      account,
      params.destination,
      params.owner,
      [],
      programId,
    ),
  );
}

// ---------------------------------------------------------------------------
// Idempotent ATA creation (canary / live setup)
// ---------------------------------------------------------------------------

export interface IdempotentAtaParams {
  readonly payer: PublicKey;
  readonly owner: PublicKey;
  readonly mint: PublicKey;
  /** The fee-router pubkey may be a PDA; default allows off-curve owners. */
  readonly allowOwnerOffCurve?: boolean;
}

/**
 * Build an idempotent SPL Associated Token Account creation instruction.
 *
 * Used for the mainnet USDC ATAs (relayer, fee-router, ephemeral canary users)
 * so setup can be re-run without "account already exists" failures. The ATA
 * program is already in `RELAYER_PROGRAM_WHITELIST`.
 */
export function buildIdempotentAtaInstruction(
  params: IdempotentAtaParams,
): TransactionInstruction {
  const ata = getAssociatedTokenAddressSync(
    params.mint,
    params.owner,
    params.allowOwnerOffCurve ?? true,
  );
  return createAssociatedTokenAccountIdempotentInstruction(
    params.payer,
    ata,
    params.owner,
    params.mint,
  );
}

// ---------------------------------------------------------------------------
// Canary funding requirements (pure, code-backed)
// ---------------------------------------------------------------------------

export interface CanaryFundingRentInputs {
  /** Live SOL price in micro-USD (never a hardcoded $200/SOL). */
  readonly solUsdE6: bigint;
  readonly rentLamports165: bigint;
  readonly rentLamports106: bigint;
  readonly rentLamports145: bigint;
  readonly rentLamports288: bigint;
  readonly rentLamports443: bigint;
  /**
   * Optional exact 82B mint rent. When omitted, derived from `rentLamports165`
   * using the exact SIMD-0437 Step 2 slope `(1,488,440 / 293 = 5,080)`:
   * `rentLamports165 * 210 / 293`.
   */
  readonly rentLamports82?: bigint;
  /**
   * Optional exact 607B Metaplex metadata rent. When omitted, derived from
   * `rentLamports165`: `rentLamports165 * 735 / 293`.
   */
  readonly rentLamports607?: bigint;
}

export interface CanaryFundingBalance {
  readonly minSolLamports: bigint;
  readonly recommendedSolLamports: bigint;
  readonly minUsdcE6: bigint;
  readonly recommendedUsdcE6: bigint;
}

export interface CanaryFundingRequirements {
  /** W1 — Relayer (pays tx fees, seed, LP, user funding, ATA rents). */
  readonly relayer: CanaryFundingBalance;
  /** W2 — Fee-Router (authority: vault rent + resolve tx fee only). */
  readonly feeRouter: CanaryFundingBalance;
  readonly breakdown: {
    readonly relayerUsdcAtaRentsLamports: bigint;
    readonly relayerOutcomeAtaRentsLamports: bigint;
    readonly relayerMarketVaultAtaRentLamports: bigint;
    readonly relayerCommitPositionRentLamports: bigint;
    readonly relayerLpPositionRentLamports: bigint;
    readonly relayerMarketRentLamports: bigint;
    readonly relayerMintRentLamports: bigint;
    readonly relayerMetadataRentLamports: bigint;
    readonly relayerMetadataCreationFeeLamports: bigint;
    readonly relayerUserBFundingLamports: bigint;
    readonly relayerTxFeeBufferLamports: bigint;
    readonly feeRouterVaultRentLamports: bigint;
    readonly feeRouterVaultCollateralRentLamports: bigint;
    readonly feeRouterRentExemptReserveLamports: bigint;
    readonly feeRouterTxFeeBufferLamports: bigint;
    readonly userARentReimbursementUsdcE6: bigint;
    readonly seedUsdcE6: bigint;
    readonly lpDepositUsdcE6: bigint;
    readonly userAFundingUsdcE6: bigint;
  };
}

/**
 * Mainnet Metaplex Token Metadata creation fee charged per metadata account
 * (2 outcome mints ⇒ 2 × 10,000,000 = 20,000,000 lamports).
 */
export const METAPLEX_METADATA_CREATION_FEE_LAMPORTS = 10_000_000n;
/**
 * Rent-exempt reserve a fee payer must retain after `initializeVault`
 * (`getMinimumBalanceForRentExemption(0)`).
 */
export const FEE_PAYER_RENT_EXEMPT_RESERVE_LAMPORTS = 650_240n;

/** $5.00 seed committed $3 YES + $2 NO. */
const CANARY_SEED_USDC_E6 = 5_000_000n;
/** Co-host depositLiquidity from W1. */
const CANARY_LP_DEPOSIT_USDC_E6 = 1_000_000n;
/** User B gets 0.025 SOL (0.02 swap + wSOL rent buffer). */
const CANARY_USER_B_SOL_FUNDING_LAMPORTS = 25_000_000n;
/** ~60 base-fee transactions paid by W1. */
const CANARY_W1_MIN_TX_FEES_LAMPORTS = 300_000n;
/**
 * Priority-fee / slippage headroom. The 2×82B mint and 2×607B Metaplex
 * metadata rents are now modeled explicitly in the minimum (F4).
 */
const CANARY_W1_RECOMMENDED_EXTRA_LAMPORTS = 10_000_000n;
const CANARY_W1_RECOMMENDED_USDC_BUFFER_E6 = 1_500_000n;
/** initializeVault + resolveMarket base fees paid by W2. */
const CANARY_W2_MIN_TX_FEES_LAMPORTS = 20_000n;
/** Priority-fee headroom for W2's two authority transactions. */
const CANARY_W2_RECOMMENDED_EXTRA_LAMPORTS = 2_000_000n;

/**
 * Exact minimum & recommended balances for the two human-funded wallets.
 *
 * Assumptions (all modeled explicitly):
 *   - W1 pays ALL ATA rents (USDC ATAs for W1/W2/UserA/UserB, UserA/UserB
 *     outcome ATAs, and W1's LP outcome ATAs) + the $5 seed + $1 LP deposit +
 *     User A's $1.50 USDC funding + User B's 0.025 SOL funding.
 *   - W1 owns the commit position (106B) and LP position (145B).
 *   - W2 (authority) pays only the vault (288B) + vault-collateral (165B) rent
 *     from `initializeVault`, plus the resolve-market tx fee.
 *   - W2's total SOL spend stays well below `DEV_SAFETY_CAPS` 0.03 SOL.
 */
export function computeCanaryFundingRequirements(
  inputs: CanaryFundingRentInputs,
): CanaryFundingRequirements {
  const {
    solUsdE6,
    rentLamports165: r165,
    rentLamports106: r106,
    rentLamports145: r145,
    rentLamports288: r288,
    rentLamports443: r443,
    rentLamports82,
    rentLamports607,
  } = inputs;

  for (const value of [r165, r106, r145, r288, r443]) {
    if (value < 0n) throw new Error("Rent lamports cannot be negative");
  }
  if (rentLamports82 != null && rentLamports82 < 0n) {
    throw new Error("82B mint rent cannot be negative");
  }
  if (rentLamports607 != null && rentLamports607 < 0n) {
    throw new Error("607B metadata rent cannot be negative");
  }
  if (solUsdE6 <= 0n) {
    throw new Error("A live positive solUsdE6 quote is required");
  }

  // Exact SIMD-0437 Step 2 slope `(size + 128) * 5,080`. At today's rent,
  // 1,488,440 / 293 = 5,080 exactly, so these fallbacks are byte-exact.
  const r82 = rentLamports82 ?? (r165 * 210n) / 293n; // 82 + 128 = 210
  const r607 = rentLamports607 ?? (r165 * 735n) / 293n; // 607 + 128 = 735

  const relayerUsdcAtaRents = r165 * 4n; // W1, W2, UserA, UserB USDC ATAs
  const relayerOutcomeAtaRents = r165 * 6n; // UserA 2 + UserB 2 + W1 LP 2
  const relayerMarketVaultAtaRent = r165; // launch_vault_market market vault ATA
  const relayerCommitPositionRent = r106;
  const relayerLpPositionRent = r145;
  const relayerMarketRent = r443;
  const relayerMintRent = r82 * 2n; // 2 outcome mints at launch
  const relayerMetadataRent = r607 * 2n; // 2 Metaplex metadata accounts
  // F14: mainnet Metaplex creation fee (2 accounts × 0.01 SOL).
  const relayerMetadataCreationFee =
    METAPLEX_METADATA_CREATION_FEE_LAMPORTS * 2n;
  const relayerUserBFunding = CANARY_USER_B_SOL_FUNDING_LAMPORTS;
  const relayerTxFeeBuffer = CANARY_W1_MIN_TX_FEES_LAMPORTS;

  const userARentReimbursementUsdcE6 = calculateRentReimbursementUsdcE6({
    missing: { ataCount: 2 },
    rentLamportsBySize: { s165: r165 },
    solUsdE6,
  });
  // F5: dynamically cover $1 wager + live 2-ATA rent reimbursement + buffer.
  const userAFundingUsdcE6 =
    1_000_000n + userARentReimbursementUsdcE6 + 200_000n;

  const relayerMinSol =
    relayerUsdcAtaRents +
    relayerOutcomeAtaRents +
    relayerMarketVaultAtaRent +
    relayerCommitPositionRent +
    relayerLpPositionRent +
    relayerMarketRent +
    relayerMintRent +
    relayerMetadataRent +
    relayerMetadataCreationFee +
    relayerUserBFunding +
    relayerTxFeeBuffer;
  const relayerRecommendedSol =
    relayerMinSol + CANARY_W1_RECOMMENDED_EXTRA_LAMPORTS;

  const relayerMinUsdc =
    CANARY_SEED_USDC_E6 +
    CANARY_LP_DEPOSIT_USDC_E6 +
    userAFundingUsdcE6;
  const relayerRecommendedUsdc =
    relayerMinUsdc + CANARY_W1_RECOMMENDED_USDC_BUFFER_E6;

  const feeRouterVaultRent = r288;
  const feeRouterVaultCollateralRent = r165;
  // F14: W2 must retain the rent-exempt reserve after paying vault rent.
  const feeRouterRentExemptReserve = FEE_PAYER_RENT_EXEMPT_RESERVE_LAMPORTS;
  const feeRouterTxFeeBuffer = CANARY_W2_MIN_TX_FEES_LAMPORTS;
  const feeRouterMinSol =
    feeRouterVaultRent +
    feeRouterVaultCollateralRent +
    feeRouterRentExemptReserve +
    feeRouterTxFeeBuffer;
  const feeRouterRecommendedSol =
    feeRouterMinSol + CANARY_W2_RECOMMENDED_EXTRA_LAMPORTS;

  return {
    relayer: {
      minSolLamports: relayerMinSol,
      recommendedSolLamports: relayerRecommendedSol,
      minUsdcE6: relayerMinUsdc,
      recommendedUsdcE6: relayerRecommendedUsdc,
    },
    feeRouter: {
      minSolLamports: feeRouterMinSol,
      recommendedSolLamports: feeRouterRecommendedSol,
      minUsdcE6: 0n,
      recommendedUsdcE6: 0n,
    },
    breakdown: {
      relayerUsdcAtaRentsLamports: relayerUsdcAtaRents,
      relayerOutcomeAtaRentsLamports: relayerOutcomeAtaRents,
      relayerMarketVaultAtaRentLamports: relayerMarketVaultAtaRent,
      relayerCommitPositionRentLamports: relayerCommitPositionRent,
      relayerLpPositionRentLamports: relayerLpPositionRent,
      relayerMarketRentLamports: relayerMarketRent,
      relayerMintRentLamports: relayerMintRent,
      relayerMetadataRentLamports: relayerMetadataRent,
      relayerMetadataCreationFeeLamports: relayerMetadataCreationFee,
      relayerUserBFundingLamports: relayerUserBFunding,
      relayerTxFeeBufferLamports: relayerTxFeeBuffer,
      feeRouterVaultRentLamports: feeRouterVaultRent,
      feeRouterVaultCollateralRentLamports: feeRouterVaultCollateralRent,
      feeRouterRentExemptReserveLamports: feeRouterRentExemptReserve,
      feeRouterTxFeeBufferLamports: feeRouterTxFeeBuffer,
      userARentReimbursementUsdcE6,
      seedUsdcE6: CANARY_SEED_USDC_E6,
      lpDepositUsdcE6: CANARY_LP_DEPOSIT_USDC_E6,
      userAFundingUsdcE6,
    },
  };
}

// ---------------------------------------------------------------------------
// Spend caps
// ---------------------------------------------------------------------------

export interface WagerSpendCapsParams {
  readonly config: AppConfig;
  readonly userMaxTxUsdcE6: bigint;
  readonly inputAsset: "USDC" | "SOL";
  readonly amountRaw: bigint;
  readonly usdcEquivalentE6: bigint;
}

/**
 * Enforce floor, per-user cap, and DEV_SAFETY_CAPS before signing.
 *
 * Production (`DEV_SAFETY_CAPS=false`) additionally enforces a $10.00 ticket
 * minimum for both USDC and SOL (USD-equivalent) wagers. Dev keeps the $1.00
 * absolute floor and is bounded by the $2.00 `DEV_SAFETY_CAPS` ceiling; the
 * production minimum never applies under dev caps.
 */
export function assertWagerSpendCaps(params: WagerSpendCapsParams): void {
  const { config, userMaxTxUsdcE6, inputAsset, amountRaw, usdcEquivalentE6 } =
    params;

  if (amountRaw <= 0n) {
    throw new Error("Wager amount must be positive");
  }
  if (inputAsset === "USDC") {
    if (amountRaw < SAFETY_LIMITS.MIN_WAGER_USDC_E6) {
      throw new Error(
        `USDC wager below the $1.00 floor (${SAFETY_LIMITS.MIN_WAGER_USDC_E6}n)`,
      );
    }
    // Production-only ticket minimum ($10.00). Under dev caps the $2.00 ceiling
    // (below) rejects oversized wagers instead, so $1–$2 stays valid in dev.
    if (!config.devSafetyCaps && amountRaw < MIN_PRODUCTION_WAGER_USDC_E6) {
      throw new Error(
        `USDC wager below the $10.00 production minimum (${MIN_PRODUCTION_WAGER_USDC_E6}n micro-USDC)`,
      );
    }
  } else if (amountRaw < SAFETY_LIMITS.MIN_WAGER_LAMPORTS) {
    throw new Error(
      `SOL wager below the 0.01 SOL floor (${SAFETY_LIMITS.MIN_WAGER_LAMPORTS}n lamports)`,
    );
  }

  if (usdcEquivalentE6 <= 0n) {
    throw new Error("USDC-equivalent wager value must be positive");
  }
  // Production-only USD-equivalent floor for SOL wagers, checked after the
  // 0.01 SOL absolute floor and conversion. Exactly $10.00 is accepted (`<`).
  if (
    !config.devSafetyCaps &&
    inputAsset === "SOL" &&
    usdcEquivalentE6 < MIN_PRODUCTION_WAGER_USDC_E6
  ) {
    throw new Error(
      `SOL wager is worth $${(Number(usdcEquivalentE6) / 1_000_000).toFixed(2)}, below the $10.00 production minimum`,
    );
  }
  if (usdcEquivalentE6 > userMaxTxUsdcE6) {
    throw new Error(
      `Wager exceeds the user's per-transaction cap (${userMaxTxUsdcE6}n micro-USDC)`,
    );
  }

  if (config.devSafetyCaps) {
    // The $2.00 USDC and 0.03 SOL caps are parallel per-asset caps.
    if (inputAsset === "USDC") {
      if (usdcEquivalentE6 > DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6) {
        throw new Error(
          `DEV_SAFETY_CAPS: wager exceeds $2.00 USDC (${DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6}n)`,
        );
      }
    } else if (amountRaw > DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9) {
      throw new Error(
        `DEV_SAFETY_CAPS: wager exceeds 0.03 SOL (${DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9}n lamports)`,
      );
    }
  }
}

export interface SeedSpendCapParams {
  readonly config: AppConfig;
  readonly seedUsdcE6: bigint;
}

/** Enforce the $10.00 max vault/seed under DEV_SAFETY_CAPS. */
export function assertSeedSpendCap(params: SeedSpendCapParams): void {
  if (params.seedUsdcE6 <= 0n) {
    throw new Error("Seed amount must be positive");
  }
  if (
    params.config.devSafetyCaps &&
    params.seedUsdcE6 > DEV_SAFETY_CAPS.MAX_SEED_USDC_E6
  ) {
    throw new Error(
      `DEV_SAFETY_CAPS: seed exceeds $10.00 USDC (${DEV_SAFETY_CAPS.MAX_SEED_USDC_E6}n)`,
    );
  }
}

// ---------------------------------------------------------------------------
// Priority fees & ComputeBudget
// ---------------------------------------------------------------------------

interface HeliusPriorityFeeResult {
  priorityFeeEstimate?: number;
  priorityFeeLevels?: Record<string, number>;
}

/**
 * Query Helius `getPriorityFeeEstimate` and clamp it. The provider may return
 * `result.priorityFeeEstimate` or only `result.priorityFeeLevels.medium`
 * (observed live when `includeAllPriorityFeeLevels` is set).
 */
export async function getPriorityFeeMicroLamports(
  rpcUrl: string,
  accountKeys: Array<string | PublicKey>,
  config: AppConfig,
): Promise<number> {
  const keys = accountKeys.map((key) =>
    typeof key === "string" ? key : key.toBase58(),
  );
  const body = {
    jsonrpc: "2.0",
    id: 1,
    method: "getPriorityFeeEstimate",
    params: [
      {
        accountKeys: keys,
        options: {
          priorityLevel: "Medium",
          includeAllPriorityFeeLevels: true,
        },
      },
    ],
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`getPriorityFeeEstimate failed: HTTP ${response.status}`);
    }
    const json = (await response.json()) as {
      result?: HeliusPriorityFeeResult;
      error?: { message?: string };
    };
    if (json.error) {
      throw new Error(
        `getPriorityFeeEstimate error: ${json.error.message ?? "unknown"}`,
      );
    }

    const result = json.result;
    let estimate: number | undefined;
    if (typeof result?.priorityFeeEstimate === "number") {
      estimate = result.priorityFeeEstimate;
    } else if (typeof result?.priorityFeeLevels?.medium === "number") {
      estimate = result.priorityFeeLevels.medium;
    }
    if (estimate === undefined || !Number.isFinite(estimate)) {
      throw new Error("getPriorityFeeEstimate returned no usable estimate");
    }

    const cap = config.devSafetyCaps
      ? MAX_PRIORITY_FEE_MICRO_LAMPORTS_DEV
      : MAX_PRIORITY_FEE_MICRO_LAMPORTS_CEILING;
    // Sane mainnet landing floor: Helius `medium` often returns ~1.6k
    // µLamports/CU, which can expire before landing. 25k µLamports/CU is
    // ~5,000 lamports at 200k CU (~$0.0003) yet lands reliably, and the hard
    // dev cap still applies.
    const MIN_PRIORITY_FEE_MICRO_LAMPORTS = 25_000;
    return Math.max(
      MIN_PRIORITY_FEE_MICRO_LAMPORTS,
      Math.min(Math.floor(estimate), cap),
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Build ComputeBudget limit + price instructions (limit capped at 1.4MCU). */
export function buildComputeBudgetInstructions(
  units: number,
  microLamports: number,
): TransactionInstruction[] {
  const safeUnits = Math.max(1, Math.min(Math.floor(units), 1_400_000));
  const safePrice = Math.max(0, Math.floor(microLamports));
  const instructions: TransactionInstruction[] = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: safeUnits }),
  ];
  if (safePrice > 0) {
    instructions.push(
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: safePrice }),
    );
  }
  return instructions;
}

// ---------------------------------------------------------------------------
// Program whitelist (top-level only)
// ---------------------------------------------------------------------------

interface TopLevelInstruction {
  readonly programId: PublicKey;
  readonly data: Uint8Array;
}

function toTopLevelInstructions(
  input:
    | TransactionInstruction[]
    | VersionedTransaction
    | { instructions: TransactionInstruction[] },
): TopLevelInstruction[] {
  if (Array.isArray(input)) {
    return input.map((ix) => ({ programId: ix.programId, data: ix.data }));
  }
  if (input instanceof VersionedTransaction) {
    const message = input.message;
    const keys = message.staticAccountKeys;
    return message.compiledInstructions.map((compiled) => {
      const programId = keys[compiled.programIdIndex];
      if (!programId) {
        throw new Error("Compiled instruction references an unknown program");
      }
      return { programId, data: compiled.data };
    });
  }
  if (Array.isArray(input.instructions)) {
    return input.instructions.map((ix) => ({
      programId: ix.programId,
      data: ix.data,
    }));
  }
  throw new Error("assertProgramWhitelist: unsupported instruction container");
}

function assertSafeSystemInstruction(data: Uint8Array): void {
  if (data.length < 4) {
    throw new Error("Malformed SystemProgram instruction");
  }
  const index =
    (data[0] as number) |
    ((data[1] as number) << 8) |
    ((data[2] as number) << 16) |
    ((data[3] as number) << 24);
  // Only CreateAccount (0) and Transfer (2) are safe for a sponsored tx.
  if (index !== 0 && index !== 2) {
    throw new Error(
      `Unsafe SystemProgram instruction index ${index} is not allowed`,
    );
  }
}

function assertSafeComputeBudgetInstruction(data: Uint8Array): void {
  if (data.length < 1) {
    throw new Error("Malformed ComputeBudget instruction");
  }
  const tag = data[0] as number;
  // Only SetComputeUnitLimit (2) and SetComputeUnitPrice (3) are allowed.
  if (tag !== 2 && tag !== 3) {
    throw new Error(`Unsafe ComputeBudget instruction tag ${tag} is not allowed`);
  }
}

/**
 * Enforce the relayer program whitelist on TOP-LEVEL instructions only.
 *
 * Inspecting only top-level `instructions[].programId` is deliberate: Jupiter's
 * JUP6 swap instruction CPIs into route-dependent DEX programs itself, and
 * those CPI targets appear only as accounts — they must not false-positive.
 */
export function assertProgramWhitelist(
  instructionsOrTx:
    | TransactionInstruction[]
    | VersionedTransaction
    | { instructions: TransactionInstruction[] },
): void {
  for (const ix of toTopLevelInstructions(instructionsOrTx)) {
    const programId = ix.programId.toBase58();
    if (!RELAYER_PROGRAM_WHITELIST.has(programId)) {
      throw new Error(`Program ${programId} is not in the relayer whitelist`);
    }
    if (programId === SystemProgram.programId.toBase58()) {
      assertSafeSystemInstruction(ix.data);
    }
    if (programId === ComputeBudgetProgram.programId.toBase58()) {
      assertSafeComputeBudgetInstruction(ix.data);
    }
  }
}

/** Never sponsor 0%-fee YES↔NO swaps. */
export function assertSponsoredDirectionAllowed(direction: string): void {
  if (ZERO_FEE_DIRECTIONS.has(direction)) {
    throw new Error(
      `Refusing to sponsor 0%-fee direction "${direction}" (YES↔NO swaps are self-funded)`,
    );
  }
}

// ---------------------------------------------------------------------------
// Velocity limits + relayer balance alert
// ---------------------------------------------------------------------------

export class VelocityLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxPerMinute: number = SAFETY_LIMITS.VELOCITY_MAX_TX_PER_MIN,
    private readonly maxPerDay: number = SAFETY_LIMITS.VELOCITY_MAX_TX_PER_DAY,
  ) {}

  /** Throw if the actor would exceed either limit; otherwise record the hit. */
  consume(actorKey: string, nowMs = Date.now()): void {
    const dayAgo = nowMs - 86_400_000;
    const minuteAgo = nowMs - 60_000;
    const recent = (this.hits.get(actorKey) ?? []).filter((t) => t > dayAgo);
    const inMinute = recent.filter((t) => t > minuteAgo).length;

    if (inMinute >= this.maxPerMinute) {
      throw new Error(
        `Velocity limit exceeded: max ${this.maxPerMinute} transactions/minute`,
      );
    }
    if (recent.length >= this.maxPerDay) {
      throw new Error(
        `Velocity limit exceeded: max ${this.maxPerDay} transactions/day`,
      );
    }
    recent.push(nowMs);
    this.hits.set(actorKey, recent);
  }

  remaining(actorKey: string, nowMs = Date.now()): {
    perMinute: number;
    perDay: number;
  } {
    const dayAgo = nowMs - 86_400_000;
    const minuteAgo = nowMs - 60_000;
    const recent = (this.hits.get(actorKey) ?? []).filter((t) => t > dayAgo);
    return {
      perMinute: Math.max(
        0,
        this.maxPerMinute - recent.filter((t) => t > minuteAgo).length,
      ),
      perDay: Math.max(0, this.maxPerDay - recent.length),
    };
  }

  reset(): void {
    this.hits.clear();
  }
}

export type RelayerAlertHandler = (info: {
  lamports: bigint;
  pubkey: string;
}) => void | Promise<void>;

export interface RelayerBalanceInfo {
  readonly lamports: bigint;
  readonly isLow: boolean;
}

/** Read the relayer balance and fire the low-balance alert below 0.25 SOL. */
export async function checkRelayerBalance(
  connection: Connection,
  relayerPubkey: PublicKey,
  onAlert?: RelayerAlertHandler,
  thresholdLamports: bigint = SAFETY_LIMITS.RELAYER_LOW_BALANCE_LAMPORTS,
): Promise<RelayerBalanceInfo> {
  const lamports = BigInt(await connection.getBalance(relayerPubkey, "confirmed"));
  const isLow = lamports < thresholdLamports;
  if (isLow && onAlert) {
    await onAlert({ lamports, pubkey: relayerPubkey.toBase58() });
  }
  return { lamports, isLow };
}

// ---------------------------------------------------------------------------
// Idempotency + guarded send (zero blind retries)
// ---------------------------------------------------------------------------

export interface IdempotencyRecord {
  readonly signature: string;
  readonly recordedAt: number;
}

export class IdempotencyGuard {
  private readonly records = new Map<string, IdempotencyRecord>();

  get(key: string): IdempotencyRecord | undefined {
    return this.records.get(key);
  }

  has(key: string): boolean {
    return this.records.has(key);
  }

  record(key: string, signature: string): void {
    this.records.set(key, { signature, recordedAt: Date.now() });
  }

  forget(key: string): void {
    this.records.delete(key);
  }

  reset(): void {
    this.records.clear();
  }
}

export interface GuardedTransactionParams {
  readonly connection: Connection;
  readonly feePayer: PublicKey;
  readonly signers: Keypair[];
  readonly instructions: TransactionInstruction[];
  readonly alts?: AddressLookupTableAccount[];
  readonly config: AppConfig;
  readonly idempotencyKey: string;
  /** Optional acting user id for per-user velocity enforcement (5/min, 40/day). */
  readonly userId?: string;
  readonly expectedMaxBytes?: number;
  readonly dryRunOnly?: boolean;
  readonly guard?: IdempotencyGuard;
  readonly commitment?: Commitment;
}

export interface GuardedTransactionResult {
  readonly simulated: boolean;
  readonly sent: boolean;
  readonly unitsConsumed: number | null;
  readonly serializedBytes: number;
  readonly signature: string | null;
  readonly blockhash: string;
  readonly lastValidBlockHeight: number;
}

const defaultGuard = new IdempotencyGuard();
/**
 * Per-user velocity limiter (5/min, 40/day) for the HOT guarded send path.
 * Distinct from the authority-op limiter used by the isolated signer module.
 */
const userVelocityLimiter = new VelocityLimiter();

// ---------------------------------------------------------------------------
// Idempotent broadcast (same signed bytes, no re-signing) + dual-path RPC
// ---------------------------------------------------------------------------

let secondaryConnectionCache:
  | { url: string; connection: Connection }
  | undefined;

/**
 * Build (and cache) the OrbitFlare secondary mainnet connection when
 * `ORBITFLARE_RPC_URL` is configured. Used only to rebroadcast the exact same
 * signed bytes; polling stays on the primary connection.
 */
export function resolveSecondaryConnection(
  config: AppConfig,
): Connection | undefined {
  const baseUrl = config.orbitflareRpcUrl;
  if (!baseUrl) return undefined;
  const url = applyApiKeyQuery(baseUrl, config.ORBITFLARE_API_KEY);
  if (secondaryConnectionCache?.url === url) {
    return secondaryConnectionCache.connection;
  }
  const connection = new Connection(url, { commitment: "confirmed" });
  secondaryConnectionCache = { url, connection };
  return connection;
}

export interface BroadcastAndConfirmParams {
  readonly connection: Connection;
  /** Optional OrbitFlare path; rebroadcast only. */
  readonly secondaryConnection?: Connection;
  /** The exact signed bytes. Never mutated or re-signed by this helper. */
  readonly rawTx: Uint8Array;
  readonly signature: string;
  readonly lastValidBlockHeight: number;
  readonly rebroadcastIntervalMs?: number;
  readonly pollIntervalMs?: number;
  readonly maxWaitMs?: number;
  readonly commitment?: Commitment;
}

export interface BroadcastAndConfirmResult {
  readonly signature: string;
  readonly confirmationStatus: "confirmed" | "finalized" | null;
  readonly slot: number | null;
  readonly err: unknown;
  readonly rebroadcastCount: number;
}

/**
 * Broadcast the EXACT same signed transaction bytes and rebroadcast them
 * periodically while polling for confirmation.
 *
 * Solana deduplicates identical signatures at the runtime level, so repeated
 * sends of the same bytes can never double-execute. This helper NEVER re-signs
 * and NEVER builds a new transaction. On blockhash expiry it performs one final
 * history lookup and then throws `BlockhashExpired` for the caller to decide.
 */
export async function broadcastAndConfirmIdempotent(
  params: BroadcastAndConfirmParams,
): Promise<BroadcastAndConfirmResult> {
  const commitment = params.commitment ?? "confirmed";
  const rebroadcastIntervalMs = params.rebroadcastIntervalMs ?? 2_000;
  const pollIntervalMs = params.pollIntervalMs ?? 1_500;
  const maxWaitMs = params.maxWaitMs ?? 120_000;
  const startedAt = Date.now();

  const sendOnce = async (connection: Connection): Promise<void> => {
    await connection.sendRawTransaction(params.rawTx, {
      skipPreflight: true,
      maxRetries: 0,
      preflightCommitment: commitment,
    });
  };

  // Initial broadcast: primary (must succeed) + secondary (best-effort).
  await sendOnce(params.connection);
  if (params.secondaryConnection) {
    try {
      await sendOnce(params.secondaryConnection);
    } catch {
      // Secondary is an optional landing path; primary broadcast succeeded.
    }
  }
  let lastBroadcastAt = Date.now();
  let rebroadcastCount = 0;

  for (;;) {
    const statuses = await params.connection.getSignatureStatuses(
      [params.signature],
      { searchTransactionHistory: true },
    );
    const status = statuses.value[0];

    if (status?.err) {
      throw new Error(
        `Transaction ${params.signature} failed on-chain: ${JSON.stringify(status.err)}`,
      );
    }
    if (
      status?.confirmationStatus === "confirmed" ||
      status?.confirmationStatus === "finalized"
    ) {
      return {
        signature: params.signature,
        confirmationStatus: status.confirmationStatus,
        slot: status.slot ?? null,
        err: null,
        rebroadcastCount,
      };
    }

    const blockHeight = await params.connection.getBlockHeight(commitment);
    if (blockHeight > params.lastValidBlockHeight) {
      // One final history lookup before declaring expiry.
      const finalCheck = await params.connection.getSignatureStatuses(
        [params.signature],
        { searchTransactionHistory: true },
      );
      const finalStatus = finalCheck.value[0];
      if (finalStatus?.err) {
        throw new Error(
          `Transaction ${params.signature} failed on-chain: ${JSON.stringify(finalStatus.err)}`,
        );
      }
      if (
        finalStatus?.confirmationStatus === "confirmed" ||
        finalStatus?.confirmationStatus === "finalized"
      ) {
        return {
          signature: params.signature,
          confirmationStatus: finalStatus.confirmationStatus,
          slot: finalStatus.slot ?? null,
          err: null,
          rebroadcastCount,
        };
      }
      throw new Error(
        `BlockhashExpired: transaction ${params.signature} not found after block height ${blockHeight} > lastValidBlockHeight ${params.lastValidBlockHeight}. Refusing to re-sign; check the idempotency journal.`,
      );
    }

    if (Date.now() - startedAt > maxWaitMs) {
      throw new Error(
        `Transaction ${params.signature} confirmation timed out after ${maxWaitMs}ms; refusing to re-sign.`,
      );
    }

    // Rebroadcast the identical bytes every ~2s while polling.
    if (Date.now() - lastBroadcastAt >= rebroadcastIntervalMs) {
      try {
        await sendOnce(params.connection);
        rebroadcastCount += 1;
      } catch {
        // Transient send error; keep polling until blockhash expiry.
      }
      if (params.secondaryConnection) {
        try {
          await sendOnce(params.secondaryConnection);
        } catch {
          // Best-effort secondary path.
        }
      }
      lastBroadcastAt = Date.now();
    }

    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
}

// ---------------------------------------------------------------------------
// Fail-fast local Ed25519 signature verification (zero network)
// ---------------------------------------------------------------------------

/** DER SPKI prefix for a raw 32-byte Ed25519 public key. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * Verify every required signer on a signed `VersionedTransaction` locally
 * BEFORE any broadcast. This makes it mathematically impossible to send a tx
 * signed with a zeroed/invalid secret key.
 *
 * Uses Bun-native `node:crypto` (`createPublicKey` + `verify`) — zero network.
 */
export function assertValidTransactionSignatures(
  tx: VersionedTransaction,
): void {
  const required = tx.message.header.numRequiredSignatures;
  if (tx.signatures.length !== required) {
    throw new Error(
      `FATAL: transaction has ${tx.signatures.length} signatures but requires ${required}`,
    );
  }

  const messageBytes = tx.message.serialize();

  for (let i = 0; i < required; i += 1) {
    const signature = tx.signatures[i];
    const signerKey = tx.message.staticAccountKeys[i];
    const signerLabel = signerKey?.toBase58() ?? "unknown";

    if (!signerKey) {
      throw new Error(
        `FATAL: Missing static account key for required signer index ${i}`,
      );
    }
    if (
      !signature ||
      signature.length !== 64 ||
      signature.every((byte) => byte === 0)
    ) {
      throw new Error(
        `FATAL: Invalid Ed25519 signature for required signer index ${i} (${signerLabel})`,
      );
    }

    const spki = Buffer.concat([
      ED25519_SPKI_PREFIX,
      Buffer.from(signerKey.toBytes()),
    ]);
    let publicKeyObj;
    try {
      publicKeyObj = createPublicKey({
        key: spki,
        format: "der",
        type: "spki",
      });
    } catch {
      throw new Error(
        `FATAL: Invalid Ed25519 signature for required signer index ${i} (${signerLabel})`,
      );
    }

    const valid = verify(null, messageBytes, publicKeyObj, signature);
    if (!valid) {
      throw new Error(
        `FATAL: Invalid Ed25519 signature for required signer index ${i} (${signerLabel})`,
      );
    }
  }
}

/**
 * Compile → size-check → ALWAYS simulate → (optionally) send exactly once.
 *
 * `dryRunOnly || !config.liveTradingEnabled` returns after simulation with
 * `signature: null` and performs zero on-chain writes ($0 spend).
 */
export async function sendGuardedTransaction(
  params: GuardedTransactionParams,
): Promise<GuardedTransactionResult> {
  assertProgramWhitelist(params.instructions);

  const guard = params.guard ?? defaultGuard;
  const existing = guard.get(params.idempotencyKey);
  if (existing) {
    // A signature was already produced for this key. Never blindly re-sign.
    const statuses = await params.connection.getSignatureStatuses(
      [existing.signature],
      { searchTransactionHistory: true },
    );
    const status = statuses.value[0];
    if (
      status &&
      (status.confirmationStatus === "confirmed" ||
        status.confirmationStatus === "finalized" ||
        status.err)
    ) {
      return {
        simulated: true,
        sent: false,
        unitsConsumed: null,
        serializedBytes: 0,
        signature: existing.signature,
        blockhash: "",
        lastValidBlockHeight: 0,
      };
    }
    throw new Error(
      `Idempotency guard: ${existing.signature} is already recorded with unknown status; refusing to retry blindly`,
    );
  }

  const commitment = params.commitment ?? "confirmed";
  const maxBytes = params.expectedMaxBytes ?? MAX_TX_BYTES;

  // 1) Simulation-only build. The blockhash is irrelevant because simulation
  //    uses `replaceRecentBlockhash: true`.
  const simLatest = await params.connection.getLatestBlockhash(commitment);
  const simMessage = new TransactionMessage({
    payerKey: params.feePayer,
    recentBlockhash: simLatest.blockhash,
    instructions: params.instructions,
  }).compileToV0Message(params.alts ?? []);
  const simTransaction = new VersionedTransaction(simMessage);
  const simulationBytes = simTransaction.serialize().length;
  if (simulationBytes > maxBytes) {
    throw new Error(
      `Serialized transaction is ${simulationBytes} bytes; exceeds the ${maxBytes}-byte limit`,
    );
  }

  // Mandatory dry-run gate — always simulate before any broadcast.
  const simulation = await params.connection.simulateTransaction(simTransaction, {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment,
  });
  if (simulation.value.err) {
    const logs = (simulation.value.logs ?? []).slice(-4).join(" | ");
    throw new Error(
      `simulateTransaction failed: ${JSON.stringify(simulation.value.err)}${
        logs ? ` (${logs})` : ""
      }`,
    );
  }
  const unitsConsumed =
    typeof simulation.value.unitsConsumed === "number"
      ? simulation.value.unitsConsumed
      : null;

  if (params.dryRunOnly || !params.config.liveTradingEnabled) {
    return {
      simulated: true,
      sent: false,
      unitsConsumed,
      serializedBytes: simulationBytes,
      signature: null,
      blockhash: simLatest.blockhash,
      lastValidBlockHeight: simLatest.lastValidBlockHeight,
    };
  }

  if (params.signers.length === 0) {
    throw new Error("Live send requires at least one signer");
  }

  // 2) Fresh blockhash AFTER simulation, immediately before compile/sign/send.
  const latest = await params.connection.getLatestBlockhash(commitment);
  const finalMessage = new TransactionMessage({
    payerKey: params.feePayer,
    recentBlockhash: latest.blockhash,
    instructions: params.instructions,
  }).compileToV0Message(params.alts ?? []);
  const transaction = new VersionedTransaction(finalMessage);
  const unsignedBytes = transaction.serialize().length;
  if (unsignedBytes > maxBytes) {
    throw new Error(
      `Serialized transaction is ${unsignedBytes} bytes; exceeds the ${maxBytes}-byte limit`,
    );
  }

  // Per-user velocity enforcement at the actual (non-dry-run) send point.
  if (params.userId) {
    userVelocityLimiter.consume(params.userId, Date.now());
  }

  transaction.sign(params.signers);
  // Fail fast locally before recording/broadcasting: never send a tx signed
  // with a zeroed or otherwise invalid secret key.
  assertValidTransactionSignatures(transaction);
  const rawTx = transaction.serialize();
  if (rawTx.length > MAX_TX_BYTES) {
    throw new Error(
      `Signed transaction is ${rawTx.length} bytes; exceeds ${MAX_TX_BYTES}`,
    );
  }
  const signatureBytes = transaction.signatures[0];
  if (!signatureBytes) {
    throw new Error("Signed transaction is missing its primary signature");
  }
  const signature = bs58.encode(signatureBytes);
  // Record immediately so a crash can never cause a blind re-send.
  guard.record(params.idempotencyKey, signature);

  // 3) Broadcast the exact same signed bytes (primary + optional OrbitFlare)
  //    and rebroadcast until confirmed or the blockhash expires.
  const confirmation = await broadcastAndConfirmIdempotent({
    connection: params.connection,
    secondaryConnection: resolveSecondaryConnection(params.config),
    rawTx,
    signature,
    lastValidBlockHeight: latest.lastValidBlockHeight,
    commitment,
  });

  return {
    simulated: true,
    sent: true,
    unitsConsumed,
    serializedBytes: rawTx.length,
    signature: confirmation.signature,
    blockhash: latest.blockhash,
    lastValidBlockHeight: latest.lastValidBlockHeight,
  };
}
