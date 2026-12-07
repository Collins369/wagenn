/**
 * Card-only `group_syndications` persistence (Phase 11).
 *
 * Posts by `/create` (Telegram + Discord) must persist the real public card
 * message id WITHOUT clobbering Co-Host / LP / admin-fee state that a prior
 * `/join` (or the create orchestration) already established. The shared
 * `upsertSyndication` conflict update is unsuitable here because it resets
 * `join_tier`, `admin_fee_unlocked` and `lp_deposited_usdc_e6`.
 *
 * This helper inserts a fresh row using schema defaults (MIRROR / unlocked
 * false / 0 LP) and, on the `(market_pda, platform, chat_id)` unique target,
 * updates ONLY the card-render fields. Co-Host accounting is never touched.
 */
import { groupSyndications } from "../db/schema";
import type { Database } from "../db";

export interface PersistCardMessageParams {
  readonly db: Database | undefined;
  readonly platform: "TELEGRAM" | "DISCORD";
  readonly marketPda: string;
  readonly chatId: string;
  readonly messageId: string;
  readonly renderedBps?: number | null;
  readonly chatTitle?: string | null;
  readonly nowMs?: number;
}

/** Insert/update ONLY the card fields for a syndication row (best-effort). */
export async function persistCardMessage(
  params: PersistCardMessageParams,
): Promise<void> {
  const db = params.db;
  if (!db) return;
  const at = new Date(params.nowMs ?? Date.now());
  try {
    await db
      .insert(groupSyndications)
      .values({
        marketPda: params.marketPda,
        platform: params.platform,
        chatId: params.chatId,
        chatTitle: params.chatTitle ?? null,
        cardMessageId: params.messageId,
        cardCreatedAt: at,
        lastRenderedBps: params.renderedBps ?? null,
        lastEditedAt: at,
        lastActivityAt: at,
        isDirty: false,
      })
      .onConflictDoUpdate({
        target: [
          groupSyndications.marketPda,
          groupSyndications.platform,
          groupSyndications.chatId,
        ],
        // Card fields ONLY — never join_tier / admin_fee_unlocked / lp_deposited.
        set: {
          cardMessageId: params.messageId,
          cardCreatedAt: at,
          lastRenderedBps: params.renderedBps ?? null,
          lastEditedAt: at,
          lastActivityAt: at,
          isDirty: false,
          ...(params.chatTitle !== undefined
            ? { chatTitle: params.chatTitle }
            : {}),
        },
      });
  } catch {
    // Duplicate / transient DB errors must not fail an already-posted card.
  }
}
