#!/usr/bin/env bun
/**
 * Manual Telegram webhook (re-)registration. Idempotent. Logs host only.
 *
 * Requires TG_MODE=webhook, TG_BOT_TOKEN, TG_WEBHOOK_SECRET, PUBLIC_BASE_URL.
 */
import { Bot } from "grammy";

import { loadConfig } from "../src/config";

async function main(): Promise<number> {
  const config = loadConfig(process.env);
  if (config.tgMode !== "webhook") {
    console.error("[set-webhook] TG_MODE must be 'webhook'.");
    return 2;
  }
  if (!config.TG_BOT_TOKEN || !config.TG_WEBHOOK_SECRET || !config.PUBLIC_BASE_URL) {
    console.error(
      "[set-webhook] TG_BOT_TOKEN, TG_WEBHOOK_SECRET and PUBLIC_BASE_URL are required.",
    );
    return 2;
  }
  const base = config.PUBLIC_BASE_URL.replace(/\/+$/, "");
  const url = `${base}/webhook/tg`;
  let host = "(invalid-url)";
  try {
    host = new URL(base).host;
  } catch {
    // Keep placeholder.
  }
  const bot = new Bot(config.TG_BOT_TOKEN);
  try {
    await bot.api.setWebhook(url, {
      secret_token: config.TG_WEBHOOK_SECRET,
      drop_pending_updates: false,
    });
    console.log(`[set-webhook] registered (host=${host})`);
    return 0;
  } catch (error) {
    console.error(
      `[set-webhook] failed (host=${host}): ${
        error instanceof Error ? error.name : typeof error
      }`,
    );
    return 1;
  }
}

if (import.meta.main) {
  main()
    .then((code) => process.exit(code))
    .catch(() => process.exit(1));
}
