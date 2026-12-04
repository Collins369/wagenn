/**
 * Wagenn runtime entry point (Phase 0: minimal bootable server).
 *
 * Boots Hono `/health`, verifies Solana Mainnet-Beta genesis, then serves.
 * Phase 1+ workers (bots, Helius listener, card broadcaster, Pyth resolver)
 * are intentionally NOT started here yet.
 */
import { Connection } from "@solana/web3.js";
import { Hono } from "hono";
import { assertMainnetGenesis, getConfig } from "./config";

const SERVICE_NAME = "wagenn";
const SERVICE_VERSION = "0.0.0";

const app = new Hono();

let verifiedGenesisHash: string | null = null;

app.get("/health", (c) => {
  const config = getConfig();
  return c.json({
    status: "ok",
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
    phase: 0,
    chain: "mainnet-beta",
    genesisVerified: verifiedGenesisHash !== null,
    genesisHash: verifiedGenesisHash,
    devSafetyCaps: config.devSafetyCaps,
    liveTradingEnabled: config.liveTradingEnabled,
    timestamp: new Date().toISOString(),
  });
});

app.notFound((c) => c.json({ error: "not_found" }, 404));

export interface StartedServer {
  readonly server: ReturnType<typeof Bun.serve>;
  readonly genesisHash: string;
  readonly port: number;
}

/**
 * Validate config, assert Mainnet-Beta, and start the HTTP server.
 * Throws (and callers should exit non-zero) on any genesis mismatch.
 */
export async function start(): Promise<StartedServer> {
  const config = getConfig();

  const connection = new Connection(config.heliusRpcUrl, {
    commitment: "confirmed",
    wsEndpoint: config.heliusWsUrl,
  });

  const genesisHash = await assertMainnetGenesis(connection);
  verifiedGenesisHash = genesisHash;

  const server = Bun.serve({
    port: config.port,
    fetch: (request) => app.fetch(request),
  });

  // Never log RPC URLs / API keys.
  console.log(
    `[${SERVICE_NAME}] Mainnet-Beta genesis verified (${genesisHash}); listening on :${server.port}`,
  );

  return { server, genesisHash, port: server.port ?? config.port };
}

if (import.meta.main) {
  start().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[${SERVICE_NAME}] FATAL startup failure: ${message}`);
    process.exit(1);
  });
}
