#!/usr/bin/env bun
/**
 * Production entrypoint: apply pending Drizzle migrations at runtime, then boot.
 *
 * Migrations run here (never at `docker build`) so a Railway restart against a
 * fresh managed Postgres initializes schema idempotently before traffic. The
 * generated `drizzle/` folder is committed and copied into the image; the
 * runtime migrator (`scripts/migrate.ts`) relies only on runtime deps
 * (`drizzle-orm` + `postgres`), so no devDependency is needed in the image.
 *
 * Flags stay at rest by default; production flags come from the environment.
 */
import { runMigrations } from "./migrate";
import { start } from "../src/index";

async function main(): Promise<void> {
  await runMigrations();
  console.log("[start-prod] migrations complete; starting server…");
  await start();
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(
      `[start-prod] fatal: ${error instanceof Error ? error.name : typeof error}`,
    );
    process.exit(1);
  });
}
