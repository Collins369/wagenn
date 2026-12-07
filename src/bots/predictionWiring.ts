/**
 * Phase 10 — shared bot prediction wiring.
 *
 * `src/index.ts` builds ONE Jupiter Prediction service (only when
 * `JUP_PREDICT_ENABLED=true`) and must hand the SAME instance to BOTH the
 * Telegram and Discord bot factories. This tiny pure helper is the single
 * source of truth for that decision, so the wiring can be exercised at runtime
 * without booting a server, opening a gateway, or touching Postgres/RPC.
 *
 * It returns a spreadable deps fragment:
 *   - enabled + service present → `{ prediction: <instance> }`
 *   - otherwise                 → `{}` (no `prediction` key at all)
 *
 * No network, secrets, or side effects.
 */
import type { JupPredictBotPort } from "../core/jupPredict";

export interface PredictionBotWiring {
  readonly prediction?: JupPredictBotPort;
}

export interface BuildPredictionWiringParams {
  /** `config.JUP_PREDICT_ENABLED` — the operator feature flag. */
  readonly enabled: boolean;
  /** The single shared prediction service (undefined when the flag is off). */
  readonly prediction?: JupPredictBotPort;
}

/**
 * Resolve the prediction deps fragment handed to BOTH bot factories.
 *
 * The same `prediction` reference is returned for whichever factory consumes
 * the fragment, guaranteeing the two bots share one service instance.
 */
export function buildPredictionWiring(
  params: BuildPredictionWiringParams,
): PredictionBotWiring {
  if (params.enabled && params.prediction) {
    return { prediction: params.prediction };
  }
  return {};
}
