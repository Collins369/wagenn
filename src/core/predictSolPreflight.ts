/**
 * Phase 15 — `/predict` Solana-gas preflight.
 *
 * Jupiter `/predict` mutations (buy/sell/claim) are built with the USER as fee
 * payer and sole signer (`src/core/jupPredict.ts`). A fresh custodial wallet has
 * 0 SOL, so the transaction can never simulate/broadcast. This module fails
 * closed with a clear, actionable message BEFORE any Jupiter mutation call.
 *
 * It is intentionally side-effect free (no Jupiter import, no signing) and
 * skips itself when no `Connection` is injected (unit-test fakes).
 */
import { PublicKey, type Connection } from "@solana/web3.js";

/** Minimum user SOL balance required to trade global markets (0.005 SOL). */
export const PREDICT_MIN_SOL_LAMPORTS = 5_000_000n;

/** Exact user-facing gas message required by the Phase 15 contract. */
export const PREDICT_MIN_SOL_MESSAGE =
  "Jupiter /predict trades require user-paid Solana gas. Deposit at least 0.01 SOL to your /wallet address to trade global markets.";

/** Fail-closed retry message when the SOL balance cannot be read. */
export const PREDICT_SOL_READ_FAILED_MESSAGE =
  "Could not read your Solana balance to check gas. Please try again in a moment.";

export type PredictSolPreflightRejection =
  | {
      readonly ok: false;
      readonly reason: "INSUFFICIENT_SOL";
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly reason: "BALANCE_READ_FAILED";
      readonly message: string;
    };

export type PredictSolPreflightResult =
  | { readonly ok: true }
  | PredictSolPreflightRejection;

export interface PredictSolPreflightParams {
  /** Optional live connection. Absent ⇒ skip (unit fakes). */
  readonly connection?: Connection;
  /** User wallet public key (base58) used as fee payer. */
  readonly walletPubkey: string;
  /** Test seam: overrides `connection.getBalance`. */
  readonly getBalanceLamports?: (pubkey: PublicKey) => Promise<number>;
}

/**
 * Check whether `walletPubkey` holds enough SOL to pay its own Jupiter gas.
 *
 * - no connection and no balance seam → `{ ok: true }` (skip preflight);
 * - balance < `PREDICT_MIN_SOL_LAMPORTS` → reject with the exact gas message;
 * - balance read throws → reject (fail closed) with a clear retry message.
 */
export async function checkPredictSolBalance(
  params: PredictSolPreflightParams,
): Promise<PredictSolPreflightResult> {
  const reader =
    params.getBalanceLamports ??
    (params.connection
      ? (pubkey: PublicKey) => params.connection!.getBalance(pubkey)
      : null);
  if (!reader) return { ok: true };

  let lamports: number;
  try {
    lamports = await reader(new PublicKey(params.walletPubkey));
  } catch {
    return {
      ok: false,
      reason: "BALANCE_READ_FAILED",
      message: PREDICT_SOL_READ_FAILED_MESSAGE,
    };
  }

  if (!Number.isFinite(lamports) || BigInt(Math.trunc(lamports)) < PREDICT_MIN_SOL_LAMPORTS) {
    return {
      ok: false,
      reason: "INSUFFICIENT_SOL",
      message: PREDICT_MIN_SOL_MESSAGE,
    };
  }
  return { ok: true };
}
