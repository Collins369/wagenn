/**
 * Phase 2 operator-gated market creation.
 *
 * This module is the ONLY Phase 2 path that may touch authority signing. It
 * delegates to the isolated Phase 1 `authoritySigner.ts` (gated by
 * `AUTHORITY_OPS_ENABLED`) and scrubs the loaded keypair in `finally`.
 *
 * It never reads the relayer key or master custody key.
 */
import type { Connection } from "@solana/web3.js";
import type { PmAmmClient } from "@pm-amm/sdk";

import { DEV_SAFETY_CAPS, type AppConfig } from "../config";
import {
  buildInitializeMarketInstruction,
  createPmammClient,
} from "../core/pmamm";
import {
  loadAuthorityKeypair,
  sendAuthorityTransaction,
  type AuthorityTransactionResult,
} from "../wallet/authoritySigner";

/** Thrown when authority operations are disabled by configuration. */
export class OperatorDisabledError extends Error {
  constructor(message = "Authority operations are disabled") {
    super(message);
    this.name = "OperatorDisabledError";
  }
}

export interface CreateMarketWithAuthorityParams {
  readonly connection: Connection;
  readonly config: AppConfig;
  readonly marketId: number | bigint;
  readonly endTs: number | bigint;
  readonly name: string;
  readonly initialPriceBps: number;
  readonly idempotencyKey: string;
  readonly client?: PmAmmClient;
  readonly maxSolSpendLamports?: bigint;
  readonly dryRunOnly?: boolean;
}

/**
 * Create a market with the isolated authority key. Refuses (without loading any
 * key) when `AUTHORITY_OPS_ENABLED` is false.
 */
export async function createMarketWithAuthority(
  params: CreateMarketWithAuthorityParams,
): Promise<AuthorityTransactionResult> {
  if (!params.config.authorityOpsEnabled) {
    throw new OperatorDisabledError(
      "Market creation is disabled (AUTHORITY_OPS_ENABLED=false)",
    );
  }

  const client = params.client ?? createPmammClient(params.connection);
  const keypair = loadAuthorityKeypair(params.config);
  try {
    const instruction = await buildInitializeMarketInstruction(client, {
      authority: keypair.publicKey,
      marketId: params.marketId,
      endTs: params.endTs,
      name: params.name,
      initialPriceBps: params.initialPriceBps,
    });

    return await sendAuthorityTransaction({
      connection: params.connection,
      config: params.config,
      authorityOp: "initializeMarket",
      instructions: [instruction],
      feePayer: keypair.publicKey,
      signers: [keypair],
      maxSolSpendLamports:
        params.maxSolSpendLamports ?? DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9,
      idempotencyKey: params.idempotencyKey,
      dryRunOnly: params.dryRunOnly,
    });
  } finally {
    keypair.secretKey.fill(0);
  }
}
