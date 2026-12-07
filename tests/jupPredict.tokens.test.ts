/**
 * Phase 8 — prediction callback tokens (`src/bots/predictTokens.ts`).
 *
 * Byte-safety is proven against Telegram's 64-byte callback_data ceiling and
 * Discord's 100-character custom-ID ceiling.
 */
import { describe, expect, test } from "bun:test";

import {
  PREDICT_TOKEN_TTL_MS,
  PredictTokenStore,
  encodePredictCallback,
  generatePredictToken,
  parsePredictCallback,
} from "../src/bots/predictTokens";

const TELEGRAM = "TELEGRAM" as const;
const DISCORD = "DISCORD" as const;

function binding(
  overrides: Partial<Parameters<PredictTokenStore["issue"]>[0]> = {},
) {
  return {
    platform: TELEGRAM,
    userId: "700",
    action: "ticket" as const,
    payload: { marketId: "POLY-1", isYes: true },
    ...overrides,
  };
}

describe("token format", () => {
  test("8-character token, j: callback is 10 bytes", () => {
    const token = generatePredictToken();
    expect(token.length).toBe(8);
    const callback = encodePredictCallback(token);
    expect(callback.startsWith("j:")).toBe(true);
    expect(Buffer.byteLength(callback, "utf8")).toBe(10);
    expect(Buffer.byteLength(callback, "utf8")).toBeLessThanOrEqual(64);
    expect(callback.length).toBeLessThanOrEqual(100);
  });
});

describe("TTL and binding", () => {
  test("ticket TTL is 120s; market TTL is 300s", () => {
    let clock = 0;
    const store = new PredictTokenStore({ now: () => clock });
    const ticket = store.issue(binding({ action: "ticket" }));
    const market = store.issue(binding({ action: "market" }));

    clock = 120_000;
    expect(store.peek(ticket, { platform: TELEGRAM, userId: "700" })).toBeNull();
    expect(store.peek(market, { platform: TELEGRAM, userId: "700" })).not.toBeNull();

    clock = 300_000;
    expect(store.peek(market, { platform: TELEGRAM, userId: "700" })).toBeNull();
  });

  test("enforces per-platform, per-user, and per-action binding", () => {
    const store = new PredictTokenStore({ now: () => 0 });
    const token = store.issue(binding({ action: "ticket" }));

    expect(
      store.peek(token, { platform: TELEGRAM, userId: "999" }),
    ).toBeNull();
    expect(
      store.peek(token, { platform: DISCORD, userId: "700" }),
    ).toBeNull();
    expect(
      store.peek(token, { platform: TELEGRAM, userId: "700", action: "buy" }),
    ).toBeNull();
    expect(
      store.peek(token, { platform: TELEGRAM, userId: "700", action: "ticket" }),
    ).not.toBeNull();
  });

  test("consume is single-use", () => {
    const store = new PredictTokenStore({ now: () => 0 });
    const token = store.issue(binding({ action: "buy" }));
    const match = { platform: TELEGRAM, userId: "700", action: "buy" as const };
    expect(store.consume(token, match)).not.toBeNull();
    expect(store.consume(token, match)).toBeNull();
  });

  test("wrong binding does not burn the real owner's token", () => {
    const store = new PredictTokenStore({ now: () => 0 });
    const token = store.issue(binding({ action: "buy" }));
    expect(
      store.consume(token, {
        platform: TELEGRAM,
        userId: "999",
        action: "buy",
      }),
    ).toBeNull();
    expect(
      store.consume(token, {
        platform: TELEGRAM,
        userId: "700",
        action: "buy",
      }),
    ).not.toBeNull();
  });

  test("release drops a token", () => {
    const store = new PredictTokenStore({ now: () => 0 });
    const token = store.issue(binding({ action: "cancel" }));
    expect(store.release(token)).toBe(true);
    expect(store.peek(token, { platform: TELEGRAM, userId: "700" })).toBeNull();
  });
});

describe("parsePredictCallback", () => {
  test("accepts exactly j:<8 base64url chars>", () => {
    const token = generatePredictToken();
    expect(parsePredictCallback(`j:${token}`)).toEqual({ token });
  });

  test("rejects malformed payloads", () => {
    const token = generatePredictToken();
    for (const bad of [
      `j:${token.slice(0, 7)}`,
      `j:${token}x`,
      `j:${token}!`,
      `x:${token}`,
      token,
      "j:",
      "",
      null,
      undefined,
      123,
      {},
    ]) {
      expect(parsePredictCallback(bad)).toBeNull();
    }
  });

  test("encodePredictCallback rejects a bad token", () => {
    expect(() => encodePredictCallback("short")).toThrow();
    expect(() => encodePredictCallback("bad token!")).toThrow();
  });
});

describe("capacity", () => {
  test("evicts the oldest entry at maxEntries", () => {
    const store = new PredictTokenStore({ now: () => 0, maxEntries: 2 });
    const first = store.issue(binding({ action: "event" }));
    const second = store.issue(binding({ action: "event" }));
    const third = store.issue(binding({ action: "event" }));
    expect(store.size).toBe(2);
    expect(store.peek(first, { platform: TELEGRAM, userId: "700" })).toBeNull();
    expect(store.peek(second, { platform: TELEGRAM, userId: "700" })).not.toBeNull();
    expect(store.peek(third, { platform: TELEGRAM, userId: "700" })).not.toBeNull();
  });

  test("sweep removes expired entries", () => {
    let clock = 0;
    const store = new PredictTokenStore({ now: () => clock });
    store.issue(binding({ action: "ticket" }));
    clock = PREDICT_TOKEN_TTL_MS.ticket + 1;
    expect(store.sweep()).toBe(1);
    expect(store.size).toBe(0);
  });
});
