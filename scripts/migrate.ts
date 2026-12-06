#!/usr/bin/env bun
/**
 * Idempotent Drizzle migration runner (runtime, never at `docker build`).
 *
 * Uses `drizzle-orm/postgres-js/migrator` against the `./drizzle` folder. Logs
 * start/success/failure with secrets redacted; always closes the client.
 */
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

function redact(message: string): string {
  return message
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "[redacted-db]")
    .replace(/\b(?:https?|wss?):\/\/[^\s"']+/gi, "[redacted-url]")
    .slice(0, 240);
}

/** Apply all pending migrations from `./drizzle`. Safe to run repeatedly. */
export async function runMigrations(
  databaseUrl: string | undefined = process.env.DATABASE_URL,
): Promise<void> {
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required to run migrations");
  }
  // Resolve the migrations folder relative to this script so it works from any
  // cwd (local or the Docker `/app` WORKDIR).
  const migrationsFolder = new URL("../drizzle", import.meta.url).pathname;
  console.log("[migrate] applying migrations…");
  const client = postgres(databaseUrl, { max: 1, prepare: false });
  try {
    await migrate(drizzle(client), { migrationsFolder });
    console.log("[migrate] migrations applied successfully.");
  } catch (error) {
    console.error(
      `[migrate] migration failed: ${
        error instanceof Error ? redact(error.message) : "unknown"
      }`,
    );
    throw error;
  } finally {
    try {
      await client.end({ timeout: 5 });
    } catch {
      // Already closed.
    }
  }
}

if (import.meta.main) {
  runMigrations()
    .then(() => process.exit(0))
    .catch(() => process.exit(1));
}
