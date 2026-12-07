/**
 * Helius Mainnet-Beta `accountSubscribe` listener for active PREDICT markets.
 *
 * Decodes the measured 443-byte `Market` account into the in-memory
 * `poolCache` (with a WS freshness timestamp), persists ONLY `yes_price_bps`,
 * and marks every syndicated card `is_dirty` so the broadcaster — never a trade
 * handler — owns message edits.
 *
 * Reconnect uses exponential backoff (1s..30s + jitter) and resyncs on-chain
 * state before re-subscribing. `stop()` unsubscribes and closes cleanly.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { PmAmmClient, type MarketAccount } from "@pm-amm/sdk";
import { eq, inArray } from "drizzle-orm";

import {
  MAINNET_USDC_MINT,
  MARKET_ACCOUNT_DATA_SIZE,
  PREDICT_PROGRAM_ID,
  type AppConfig,
} from "../config";
import type { Database } from "../db";
import { groupSyndications, markets } from "../db/schema";
import {
  ingestMarketAccount,
  poolCache,
  priceBpsFromPoolState,
  type PoolState,
} from "../core/poolCache";

/**
 * Maximum age of a WS heartbeat before the connection is considered a silent
 * zombie (no fresh price data). Configurable via `heartbeatStaleMs`.
 */
export const WS_HEARTBEAT_STALE_MS = 30_000;

// ---------------------------------------------------------------------------
// Coder client (no network I/O at construction)
// ---------------------------------------------------------------------------

let coderConnection: Connection | undefined;
let coderClient: PmAmmClient | undefined;

function getCoderClient(): PmAmmClient {
  if (!coderClient) {
    coderConnection ??= new Connection(
      "https://api.mainnet-beta.solana.com",
      "confirmed",
    );
    coderClient = PmAmmClient.readOnly(
      coderConnection,
      new PublicKey(PREDICT_PROGRAM_ID),
      new PublicKey(MAINNET_USDC_MINT),
    );
  }
  return coderClient;
}

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

function toBytes(data: string | Uint8Array): Uint8Array {
  if (typeof data === "string") {
    return Buffer.from(data, "base64");
  }
  return Uint8Array.from(data);
}

/**
 * Decode a 443-byte `Market` account. Enforces the exact measured size BEFORE
 * invoking the Anchor coder; rejects 429-byte (IDL-only) and 444-byte payloads.
 */
export function decodeMarketAccountData(
  data: string | Uint8Array,
  client: PmAmmClient = getCoderClient(),
): MarketAccount {
  const bytes = toBytes(data);
  if (bytes.length !== MARKET_ACCOUNT_DATA_SIZE) {
    throw new Error(
      `Market account data must be ${MARKET_ACCOUNT_DATA_SIZE} bytes (received ${bytes.length})`,
    );
  }
  const decoded = client.program.coder.accounts.decode(
    "market",
    Buffer.from(bytes),
  );
  if (!decoded || typeof decoded !== "object") {
    throw new Error("Market account decode returned no account");
  }
  return decoded as MarketAccount;
}

interface NotificationEnvelope {
  readonly subscription: number | null;
  readonly dataBase64: string | null;
}

function parseNotificationEnvelope(input: unknown): NotificationEnvelope | null {
  let msg: unknown = input;
  if (typeof msg === "string") {
    try {
      msg = JSON.parse(msg);
    } catch {
      return null;
    }
  }
  if (!msg || typeof msg !== "object") return null;
  const record = msg as Record<string, unknown>;
  if (record.method !== "accountNotification") return null;
  const params = record.params as Record<string, unknown> | undefined;
  if (!params || typeof params !== "object") return null;
  const result = params.result as Record<string, unknown> | undefined;
  if (!result || typeof result !== "object") return null;
  const value = result.value as Record<string, unknown> | null | undefined;
  if (!value || typeof value !== "object") return null;

  let dataBase64: string | null = null;
  const rawData = value.data;
  if (Array.isArray(rawData)) {
    const first = rawData[0];
    if (typeof first === "string") dataBase64 = first;
  } else if (typeof rawData === "string") {
    dataBase64 = rawData;
  }

  const subscription =
    typeof params.subscription === "number" ? params.subscription : null;
  return { subscription, dataBase64 };
}

/**
 * Parse an `accountNotification` and return the decoded `MarketAccount`, or
 * `null` for any malformed / unrelated / wrong-size notification.
 */
export function decodeAccountNotification(input: unknown): MarketAccount | null {
  const envelope = parseNotificationEnvelope(input);
  if (!envelope || envelope.dataBase64 == null) return null;
  try {
    return decodeMarketAccountData(envelope.dataBase64);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Injectable store (prompt contract) + db-backed default
// ---------------------------------------------------------------------------

/** Injected persistence/lookup surface for the listener. */
export interface MarketStateStore {
  listActiveMarketPdas(): Promise<string[]>;
  loadAccountData(marketPda: string): Promise<Uint8Array | null>;
  persistPoolState(marketPda: string, state: PoolState): Promise<void>;
  markSyndicationsDirty(marketPda: string): Promise<void>;
}

/** Postgres-backed store implementation used by the runtime boot. */
export function createPostgresMarketStateStore(
  db: Database,
  connection: Connection,
): MarketStateStore {
  return {
    async listActiveMarketPdas() {
      const rows = await db
        .select({ marketPda: markets.marketPda })
        .from(markets)
        .where(
          inArray(markets.status, ["FUNDING", "THIN", "LIVE", "LOCKED"]),
        );
      return rows.map((row) => row.marketPda);
    },
    async loadAccountData(marketPda: string) {
      const info = await connection.getAccountInfo(
        new PublicKey(marketPda),
        "confirmed",
      );
      return info?.data ? Uint8Array.from(info.data) : null;
    },
    async persistPoolState(marketPda: string, state: PoolState) {
      await db
        .update(markets)
        .set({
          yesPriceBps: priceBpsFromPoolState(state, Date.now() / 1000),
          updatedAt: new Date(),
        })
        .where(eq(markets.marketPda, marketPda));
    },
    async markSyndicationsDirty(marketPda: string) {
      // Shared pm-AMM pool ⇒ any trade/account change is global activity for
      // EVERY syndication (TG + Discord) of this market. Refreshing
      // last_activity_at here promotes each chat to the HOT (≤5s) tier so
      // trade-driven reprices sync cross-platform; it is intentional that the
      // update is NOT conditional on is_dirty and always resets activity.
      await db
        .update(groupSyndications)
        .set({ isDirty: true, lastActivityAt: new Date() })
        .where(eq(groupSyndications.marketPda, marketPda));
    },
  };
}

// ---------------------------------------------------------------------------
// Logger + WebSocket shapes
// ---------------------------------------------------------------------------

export interface ListenerLogger {
  trace?: (...args: unknown[]) => void;
  debug?: (...args: unknown[]) => void;
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
  fatal?: (...args: unknown[]) => void;
}

/** Minimal WebSocket surface (satisfied by Bun's global WebSocket / test fakes). */
export interface WebSocketLike {
  readyState?: number;
  send(data: string): void;
  close(): void;
  onopen: ((event?: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  onclose: ((event?: unknown) => void) | null;
}

function defaultWsFactory(url: string): WebSocketLike {
  const Ctor = (
    globalThis as unknown as { WebSocket: new (url: string) => WebSocketLike }
  ).WebSocket;
  return new Ctor(url);
}

export interface HeliusListenerOptions {
  readonly wsUrl: string;
  readonly db?: Database;
  readonly store?: MarketStateStore;
  readonly activeMarketPdas?:
    | readonly string[]
    | (() => Promise<readonly string[]>);
  readonly fetchAccountData?: (marketPda: string) => Promise<string | null>;
  readonly wsFactory?: (url: string) => WebSocketLike;
  readonly now?: () => number;
  readonly logger?: ListenerLogger;
  readonly persistIntervalMs?: number;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  /** Bound on how long `start()` waits for the first open. */
  readonly connectTimeoutMs?: number;
  /** Heartbeat freshness window (defaults to `WS_HEARTBEAT_STALE_MS`). */
  readonly heartbeatStaleMs?: number;
}

export interface HeliusListenerStatus {
  readonly running: boolean;
  readonly connected: boolean;
  readonly subscriptions: number;
  readonly markets: number;
  readonly lastMessageAtMs: number | null;
  readonly lastHeartbeatAtMs: number | null;
  readonly syncedMarkets: number;
  readonly reconnectAttempts: number;
  readonly lastError: string | null;
}

// ---------------------------------------------------------------------------
// Listener
// ---------------------------------------------------------------------------

export class HeliusMarketListener {
  private readonly wsUrl: string;
  private readonly db?: Database;
  private readonly store?: MarketStateStore;
  private readonly activeMarketPdas?:
    | readonly string[]
    | (() => Promise<readonly string[]>);
  private readonly fetchAccountData?: (marketPda: string) => Promise<string | null>;
  private readonly wsFactory: (url: string) => WebSocketLike;
  private readonly now: () => number;
  private readonly logger?: ListenerLogger;
  private readonly persistIntervalMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly connectTimeoutMs: number;
  private readonly heartbeatStaleMs: number;

  private socket?: WebSocketLike;
  private running = false;
  private connected = false;
  private hasConnected = false;
  private reconnectAttempts = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private resolveOpen?: () => void;
  private openGate?: Promise<void>;

  private nextRequestId = 1;
  private readonly pending = new Map<number, string>();
  private readonly subscriptions = new Map<number, string>();
  private readonly lastPersist = new Map<string, number>();
  /** Markets whose post-reconnect hydration has completed. */
  private readonly syncedMarkets = new Set<string>();
  private slotRequestId?: number;
  private slotSubscriptionId?: number;

  private lastMessageAtMs: number | null = null;
  private lastHeartbeatAtMs: number | null = null;
  private lastError: string | null = null;

  constructor(options: HeliusListenerOptions) {
    this.wsUrl = options.wsUrl;
    this.db = options.db;
    this.store = options.store;
    this.activeMarketPdas = options.activeMarketPdas;
    this.fetchAccountData = options.fetchAccountData;
    this.wsFactory = options.wsFactory ?? defaultWsFactory;
    this.now = options.now ?? Date.now;
    this.logger = options.logger;
    this.persistIntervalMs = options.persistIntervalMs ?? 1_000;
    this.reconnectBaseMs = options.reconnectBaseMs ?? 1_000;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 30_000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
    this.heartbeatStaleMs =
      options.heartbeatStaleMs ?? WS_HEARTBEAT_STALE_MS;
  }

  /**
   * Connect and resolve once the first subscription pass completes — OR after
   * `connectTimeoutMs`, so a dead/silent socket can never hang process boot.
   * Reconnect backoff continues in the background.
   */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.connected = false;
    this.hasConnected = false;
    this.openGate = new Promise<void>((resolve) => {
      this.resolveOpen = resolve;
    });
    this.connect();

    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<void>((resolve) => {
      timeout = setTimeout(() => {
        this.lastError = this.lastError ?? "connect_timeout";
        resolve();
      }, this.connectTimeoutMs);
      (timeout as { unref?: () => void }).unref?.();
    });

    try {
      await Promise.race([this.openGate, timedOut]);
    } finally {
      if (timeout) clearTimeout(timeout);
      // The gate has served its purpose; a later open still subscribes.
      this.resolveOpen = undefined;
    }
  }

  private resolveGate(): void {
    const resolve = this.resolveOpen;
    this.resolveOpen = undefined;
    resolve?.();
  }

  /** Fetch + ingest on-chain state for every active market, then subscribe. */
  async resync(): Promise<void> {
    for (const marketPda of await this.listPdas()) {
      const data = await this.loadData(marketPda);
      if (data != null) {
        try {
          const account = decodeMarketAccountData(data);
          await this.ingest(marketPda, account);
        } catch {
          this.lastError = "decode_failed";
          this.logger?.warn?.("helius: market decode failed");
        }
      }
      this.subscribe(marketPda);
    }
  }

  /** Unsubscribe from every market + the slot heartbeat, and close cleanly. */
  async stop(): Promise<void> {
    this.running = false;
    this.connected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const socket = this.socket;
    if (socket) {
      const ids = new Set<number>([
        ...this.subscriptions.keys(),
        ...this.pending.keys(),
      ]);
      for (const id of ids) {
        try {
          socket.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: this.nextRequestId++,
              method: "accountUnsubscribe",
              params: [id],
            }),
          );
        } catch {
          // Best-effort unsubscribe; the socket is closing regardless.
        }
      }
      const slotId = this.slotSubscriptionId ?? this.slotRequestId;
      if (slotId != null) {
        try {
          socket.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: this.nextRequestId++,
              method: "slotUnsubscribe",
              params: [slotId],
            }),
          );
        } catch {
          // Best-effort.
        }
      }
    }
    this.subscriptions.clear();
    this.pending.clear();
    this.syncedMarkets.clear();
    this.slotRequestId = undefined;
    this.slotSubscriptionId = undefined;
    this.lastHeartbeatAtMs = null;
    this.socket = undefined;
    try {
      socket?.close();
    } catch {
      // Already closed.
    }
  }

  /** Mark a market as hydrated (used by startup `poolCache` hydration). */
  markMarketHydrated(marketPda: string): void {
    this.syncedMarkets.add(marketPda);
  }

  /**
   * Phase 11: one-shot hydrate + subscribe a single market so a freshly created
   * market is correct immediately and WS-live without a restart. Idempotent —
   * re-subscribing the same PDA is a no-op and re-ingesting is harmless.
   * Returns the resulting `poolCache` state, or `null` when the account data is
   * unavailable/undecodable.
   */
  async subscribeMarket(marketPda: string): Promise<PoolState | null> {
    let state: PoolState | null = null;
    const data = await this.loadData(marketPda);
    if (data != null) {
      try {
        const account = decodeMarketAccountData(data);
        await this.ingest(marketPda, account);
        state = poolCache.get(marketPda) ?? null;
      } catch {
        this.lastError = "decode_failed";
        this.logger?.warn?.("helius: subscribeMarket decode failed");
      }
    }
    this.subscribe(marketPda);
    // `ingest` marks the market hydrated on success; keep that signal only for
    // a real state so freshness never trusts an empty cache entry.
    if (state != null) this.syncedMarkets.add(marketPda);
    return state;
  }

  /**
   * A market is fresh ONLY when the socket is connected, a recent heartbeat
   * arrived, and this market completed hydration after the last reconnect.
   */
  isMarketFresh(marketPda: string, nowMs = this.now()): boolean {
    if (!this.connected) return false;
    if (this.lastHeartbeatAtMs == null) return false;
    if (nowMs - this.lastHeartbeatAtMs > this.heartbeatStaleMs) return false;
    return this.syncedMarkets.has(marketPda);
  }

  getStatus(): HeliusListenerStatus {
    const marketSet = new Set(this.subscriptions.values());
    return {
      running: this.running,
      connected: this.connected,
      subscriptions: this.subscriptions.size,
      markets: marketSet.size,
      lastMessageAtMs: this.lastMessageAtMs,
      lastHeartbeatAtMs: this.lastHeartbeatAtMs,
      syncedMarkets: this.syncedMarkets.size,
      reconnectAttempts: this.reconnectAttempts,
      lastError: this.lastError,
    };
  }

  // ---- internals ----------------------------------------------------------

  private connect(): void {
    let socket: WebSocketLike;
    try {
      socket = this.wsFactory(this.wsUrl);
    } catch {
      // Pre-open failure: never let start() hang waiting for an open event.
      this.lastError = "connect_failed";
      this.resolveGate();
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    socket.onopen = () => {
      void this.handleOpen();
    };
    socket.onmessage = (event) => {
      void this.handleRaw(event?.data);
    };
    socket.onerror = () => {
      this.lastError = "socket_error";
      try {
        socket.close();
      } catch {
        // ignore
      }
    };
    socket.onclose = () => {
      const wasConnected = this.connected;
      this.connected = false;
      this.socket = undefined;
      this.subscriptions.clear();
      this.pending.clear();
      // Reconnect must re-hydrate every market before it can be "fresh".
      this.syncedMarkets.clear();
      this.slotRequestId = undefined;
      this.slotSubscriptionId = undefined;
      this.lastHeartbeatAtMs = null;
      // Pre-open close must also release start()'s gate.
      if (!wasConnected) this.resolveGate();
      if (this.running) this.scheduleReconnect();
    };
  }

  private async handleOpen(): Promise<void> {
    this.connected = true;
    this.reconnectAttempts = 0;
    try {
      if (this.hasConnected) {
        await this.resync();
      } else {
        this.hasConnected = true;
        for (const marketPda of await this.listPdas()) {
          this.subscribe(marketPda);
        }
      }
      // Heartbeat subscription (after account subs so request ids stay stable).
      this.subscribeSlot();
    } catch {
      this.lastError = "resync_failed";
    } finally {
      this.resolveGate();
    }
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return;
    this.reconnectAttempts += 1;
    const exponential = Math.min(
      this.reconnectMaxMs,
      this.reconnectBaseMs * 2 ** (this.reconnectAttempts - 1),
    );
    const jitter = Math.floor(Math.random() * 250);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.running) this.connect();
    }, exponential + jitter);
    // Never keep the process alive solely for a reconnect timer.
    (this.reconnectTimer as { unref?: () => void }).unref?.();
  }

  private async handleRaw(raw: unknown): Promise<void> {
    this.lastMessageAtMs = this.now();
    if (typeof raw !== "string") return;
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      this.logger?.warn?.("helius: malformed frame");
      return;
    }
    if (!msg || typeof msg !== "object") return;
    // Any valid JSON-RPC message (slotNotification, notification, ack) proves
    // the socket is still live.
    this.lastHeartbeatAtMs = this.now();
    const record = msg as Record<string, unknown>;

    if (record.method === "accountNotification") {
      const envelope = parseNotificationEnvelope(msg);
      if (!envelope || envelope.dataBase64 == null) return;
      const marketPda =
        envelope.subscription != null
          ? this.subscriptions.get(envelope.subscription)
          : undefined;
      if (!marketPda) return;
      let account: MarketAccount;
      try {
        account = decodeMarketAccountData(envelope.dataBase64);
      } catch {
        this.lastError = "decode_failed";
        this.logger?.warn?.("helius: notification decode failed");
        return;
      }
      try {
        await this.ingest(marketPda, account);
      } catch {
        // Never surface an unhandled rejection from decode/ingest/persist.
        this.lastError = "ingest_failed";
        this.logger?.warn?.("helius: notification ingest failed");
      }
      return;
    }

    if (typeof record.id === "number" && this.pending.has(record.id)) {
      const marketPda = this.pending.get(record.id);
      this.pending.delete(record.id);
      if (marketPda && typeof record.result === "number") {
        // Move the optimistic request-id mapping to the real subscription id.
        if (this.subscriptions.get(record.id) === marketPda) {
          this.subscriptions.delete(record.id);
        }
        this.subscriptions.set(record.result, marketPda);
      }
      return;
    }

    // slotSubscribe acknowledgement -> store the real subscription id.
    if (
      typeof record.id === "number" &&
      this.slotRequestId === record.id &&
      typeof record.result === "number"
    ) {
      this.slotSubscriptionId = record.result;
    }
  }

  private async listPdas(): Promise<readonly string[]> {
    if (this.store) return this.store.listActiveMarketPdas();
    const source = this.activeMarketPdas;
    if (typeof source === "function") return source();
    return source ?? [];
  }

  private async loadData(
    marketPda: string,
  ): Promise<string | Uint8Array | null> {
    if (this.store) return this.store.loadAccountData(marketPda);
    if (this.fetchAccountData) return this.fetchAccountData(marketPda);
    return null;
  }

  private subscribe(marketPda: string): void {
    const socket = this.socket;
    if (!socket) return;
    for (const existing of this.subscriptions.values()) {
      if (existing === marketPda) return;
    }
    const requestId = this.nextRequestId++;
    this.pending.set(requestId, marketPda);
    // Optimistic mapping so a notification keyed by the request id still works
    // before the server's subscription acknowledgement arrives.
    this.subscriptions.set(requestId, marketPda);
    try {
      socket.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: requestId,
          method: "accountSubscribe",
          params: [
            marketPda,
            { encoding: "base64", commitment: "confirmed" },
          ],
        }),
      );
    } catch {
      this.lastError = "subscribe_failed";
    }
  }

  private subscribeSlot(): void {
    const socket = this.socket;
    if (!socket || this.slotRequestId != null) return;
    const requestId = this.nextRequestId++;
    this.slotRequestId = requestId;
    // Optimistic id until the server acknowledges with the real subscription id.
    this.slotSubscriptionId = requestId;
    try {
      socket.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: requestId,
          method: "slotSubscribe",
          params: [],
        }),
      );
    } catch {
      this.lastError = "slot_subscribe_failed";
    }
  }

  private async ingest(
    marketPda: string,
    account: MarketAccount,
  ): Promise<void> {
    const nowMs = this.now();
    const state = ingestMarketAccount(marketPda, account);
    // Stamp the injected clock so staleness is testable/deterministic.
    const stamped: PoolState = { ...state, updatedAtMs: nowMs };
    poolCache.set(marketPda, stamped);
    await this.persist(marketPda, stamped, nowMs);
    // Hydration is complete for this market on this connection.
    this.syncedMarkets.add(marketPda);
  }

  private async persist(
    marketPda: string,
    state: PoolState,
    nowMs: number,
  ): Promise<void> {
    const last = this.lastPersist.get(marketPda);
    if (last !== undefined && nowMs - last < this.persistIntervalMs) {
      return;
    }
    this.lastPersist.set(marketPda, nowMs);
    try {
      if (this.store) {
        await this.store.persistPoolState(marketPda, state);
        await this.store.markSyndicationsDirty(marketPda);
        return;
      }
      if (this.db) {
        // Neon Decision D2: WS updates `yes_price_bps` ONLY — never overwrite
        // `pool_usdc_e6` (authoritative from trade persistence).
        const yesPriceBps = priceBpsFromPoolState(state, nowMs / 1000);
        await this.db
          .update(markets)
          .set({ yesPriceBps, updatedAt: new Date() })
          .where(eq(markets.marketPda, marketPda));
        await this.db
          .update(groupSyndications)
          .set({ isDirty: true, lastActivityAt: new Date() })
          .where(eq(groupSyndications.marketPda, marketPda));
      }
    } catch {
      this.lastError = "persist_failed";
      this.logger?.warn?.("helius: persistence failed");
    }
  }
}

/** Resolve config to a listener-friendly WS URL (never logged). */
export function listenerWsUrl(config: AppConfig): string {
  return config.heliusWsUrl;
}
