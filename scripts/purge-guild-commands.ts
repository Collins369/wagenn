#!/usr/bin/env bun
/**
 * Purge obsolete GUILD-scoped Discord slash commands (they shadow global ones).
 *
 * Usage: bun run scripts/purge-guild-commands.ts [--guild <id>]
 * Guild id falls back to DISCORD_GUILD_ID. PUTs an empty command array (the
 * replace semantics remove all guild commands). Never logs the token.
 */
import { REST } from "discord.js";
import { Routes } from "discord-api-types/v10";

import { loadConfig } from "../src/config";

async function main(): Promise<number> {
  const config = loadConfig(process.env);
  const argv = process.argv.slice(2);
  const guildIdx = argv.indexOf("--guild");
  const guildId =
    (guildIdx >= 0 ? argv[guildIdx + 1] : undefined) ?? config.DISCORD_GUILD_ID;

  if (!config.DISCORD_BOT_TOKEN || !config.DISCORD_APP_ID) {
    console.error("[purge] DISCORD_BOT_TOKEN and DISCORD_APP_ID are required.");
    return 2;
  }
  if (!guildId) {
    console.error("[purge] guild id required (--guild <id> or DISCORD_GUILD_ID).");
    return 2;
  }

  const rest = new REST({ version: "10" }).setToken(config.DISCORD_BOT_TOKEN);
  try {
    const result = (await rest.put(
      Routes.applicationGuildCommands(config.DISCORD_APP_ID, guildId),
      { body: [] },
    )) as unknown[];
    const count = Array.isArray(result) ? result.length : 0;
    console.log(`[purge] guild ${guildId} now has ${count} registered commands.`);
    return 0;
  } catch (error) {
    console.error(
      `[purge] failed for guild ${guildId}: ${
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
