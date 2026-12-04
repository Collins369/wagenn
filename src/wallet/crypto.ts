/// <reference types="node" />
/**
 * DM wallet custody — AES-256-GCM envelope encryption (Check #4).
 *
 * Strictness rules:
 *   - Uses Bun's native `node:crypto` AES-256-GCM implementation. ZERO native
 *     C/Rust npm bindings, so the `oven/bun:1-alpine` musl image is safe.
 *   - 32-byte key (KEK), random 12-byte IV, 16-byte GCM auth tag.
 *   - Secret-key buffers are always zero-filled in `finally`.
 *   - Plaintext keys are never logged, serialized, or included in errors.
 */
// Bun resolves the Node builtin `node:crypto` to its native implementation.
// Imported prefix-less only to keep the pinned @types/node v12 typings happy.
import { createCipheriv, createDecipheriv, randomBytes } from "crypto";
import { Keypair } from "@solana/web3.js";

/** AES-256 key length in bytes. */
export const KEK_BYTES = 32;
/** GCM nonce length in bytes. */
export const IV_BYTES = 12;
/** GCM authentication tag length in bytes. */
export const AUTH_TAG_BYTES = 16;
/** Ed25519 secret key length in bytes (seed + public key). */
export const SECRET_KEY_BYTES = 64;

/** Envelope matching the `users.enc_*` columns exactly. */
export interface EncryptedKeyEnvelope {
  readonly encSecretKeyB64: string;
  readonly encIvB64: string;
  readonly encAuthTagB64: string;
}

/**
 * Parse `WAGENN_MASTER_KEK_HEX` into a 32-byte key.
 * Throws a non-secret-bearing error on any malformed input.
 */
export function parseKekHex(hex: string): Buffer {
  if (typeof hex !== "string" || !/^[0-9a-fA-F]{64}$/.test(hex.trim())) {
    throw new Error(
      "WAGENN_MASTER_KEK_HEX must be exactly 64 hexadecimal characters (32 bytes)",
    );
  }
  const key = Buffer.from(hex.trim(), "hex");
  if (key.length !== KEK_BYTES) {
    key.fill(0);
    throw new Error("WAGENN_MASTER_KEK_HEX did not decode to 32 bytes");
  }
  return key;
}

/** Narrow an unknown object to a well-formed envelope. */
export function isEncryptedEnvelope(
  value: unknown,
): value is EncryptedKeyEnvelope {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.encSecretKeyB64 === "string" &&
    typeof candidate.encIvB64 === "string" &&
    typeof candidate.encAuthTagB64 === "string"
  );
}

function assertKek(kek: Uint8Array): void {
  if (!(kek instanceof Uint8Array) || kek.length !== KEK_BYTES) {
    throw new Error("AES-256-GCM key must be a 32-byte Uint8Array");
  }
}

/**
 * Encrypt a 64-byte Ed25519 secret key. The caller retains ownership of
 * `secret`; this function never mutates it.
 */
export function encryptSecretKey(
  secret: Uint8Array,
  kek: Uint8Array,
): EncryptedKeyEnvelope {
  if (!(secret instanceof Uint8Array) || secret.length !== SECRET_KEY_BYTES) {
    throw new Error("Ed25519 secret key must be exactly 64 bytes");
  }
  assertKek(kek);

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", kek, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    encSecretKeyB64: ciphertext.toString("base64"),
    encIvB64: iv.toString("base64"),
    encAuthTagB64: authTag.toString("base64"),
  };
}

/**
 * Decrypt an envelope into a fresh 64-byte secret key. The returned buffer is
 * owned by the caller and MUST be zero-filled after use.
 */
export function decryptSecretKey(
  envelope: EncryptedKeyEnvelope,
  kek: Uint8Array,
): Buffer {
  assertKek(kek);
  if (!isEncryptedEnvelope(envelope)) {
    throw new Error("Malformed encrypted key envelope");
  }

  const iv = Buffer.from(envelope.encIvB64, "base64");
  const authTag = Buffer.from(envelope.encAuthTagB64, "base64");
  if (iv.length !== IV_BYTES || authTag.length !== AUTH_TAG_BYTES) {
    iv.fill(0);
    authTag.fill(0);
    throw new Error("Encrypted envelope has an invalid IV or auth tag length");
  }

  const decipher = createDecipheriv("aes-256-gcm", kek, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  decipher.setAuthTag(authTag);

  let plaintext: Buffer;
  try {
    plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.encSecretKeyB64, "base64")),
      decipher.final(),
    ]);
  } catch {
    // Never surface GCM internals (could aid tamper probing).
    throw new Error(
      "Failed to decrypt key envelope (wrong KEK or tampered ciphertext)",
    );
  } finally {
    iv.fill(0);
    authTag.fill(0);
  }

  if (plaintext.length !== SECRET_KEY_BYTES) {
    plaintext.fill(0);
    throw new Error("Decrypted key had an unexpected length");
  }
  return plaintext;
}

/**
 * Generate a fresh Ed25519 wallet and return its public key plus an encrypted
 * envelope suitable for the `users` table. The generated secret key is
 * zero-filled before returning.
 */
export function generateEncryptedWallet(kek: Uint8Array): {
  publicKey: string;
  envelope: EncryptedKeyEnvelope;
} {
  assertKek(kek);
  const keypair = Keypair.generate();
  try {
    const envelope = encryptSecretKey(keypair.secretKey, kek);
    return { publicKey: keypair.publicKey.toBase58(), envelope };
  } finally {
    keypair.secretKey.fill(0);
  }
}

/**
 * Decrypt a wallet, run `fn` with the live keypair, and ALWAYS scrub both the
 * plaintext secret buffer and the keypair's internal secret key afterwards.
 */
export async function withDecryptedKeypair<T>(
  envelope: EncryptedKeyEnvelope,
  kek: Uint8Array,
  fn: (keypair: Keypair) => T | Promise<T>,
): Promise<T> {
  const secret = decryptSecretKey(envelope, kek);
  let keypair: Keypair | undefined;
  try {
    keypair = Keypair.fromSecretKey(secret);
    return await fn(keypair);
  } finally {
    secret.fill(0);
    keypair?.secretKey.fill(0);
  }
}
