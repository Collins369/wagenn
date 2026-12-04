/**
 * Drizzle + postgres.js client.
 *
 * `createDb` is explicit (tests / scripts); `getDb` is the lazy cached runtime
 * accessor used by Phase 1+ workers.
 */
import { drizzle } from "drizzle-orm/postgres-js";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { getConfig } from "../config";
import * as schema from "./schema";

export type Database = PostgresJsDatabase<typeof schema>;
export type SqlClient = ReturnType<typeof postgres>;

/** Connection options mandated for the Railway/proxy Postgres deployment. */
export const DB_CLIENT_OPTIONS = Object.freeze({
  max: 10,
  idle_timeout: 20,
  connect_timeout: 10,
  prepare: false,
} as const);

export function createDbClient(databaseUrl: string): SqlClient {
  return postgres(databaseUrl, DB_CLIENT_OPTIONS);
}

/** Create a Drizzle client for an explicit database URL. */
export function createDb(databaseUrl: string): Database {
  const sql = createDbClient(databaseUrl);
  return drizzle(sql, { schema });
}

let cachedClient: SqlClient | undefined;
let cachedDb: Database | undefined;

/** Lazily create (and cache) the process-wide Drizzle client from config. */
export function getDb(): Database {
  if (!cachedDb) {
    cachedClient = createDbClient(getConfig().databaseUrl);
    cachedDb = drizzle(cachedClient, { schema });
  }
  return cachedDb;
}

/** Close the cached connection pool (graceful shutdown / tests). */
export async function closeDb(): Promise<void> {
  const client = cachedClient;
  cachedClient = undefined;
  cachedDb = undefined;
  if (client) {
    await client.end({ timeout: 5 });
  }
}
