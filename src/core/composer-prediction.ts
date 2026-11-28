/** A published Codex result. A null text explicitly withdraws the prediction. */
export interface ComposerPrediction {
  readonly sourceTurnId: string;
  readonly text: string | null;
}

export function readComposerPrediction(value: unknown, latestTurnId: unknown): ComposerPrediction | undefined {
  if (!value || typeof value !== "object" || !("sourceTurnId" in value) || !("text" in value)) return;
  const { sourceTurnId, text } = value;
  if (typeof sourceTurnId !== "string" || !sourceTurnId || sourceTurnId !== latestTurnId
    || text !== null && typeof text !== "string") return;
  return { sourceTurnId, text: text && text.trim() && text.length <= 16_000 ? text : null };
}

export function readPredictionUpdate(params: Record<string, unknown>, latestTurnId: unknown): ComposerPrediction | undefined {
  if (!params.result || typeof params.result !== "object") return;
  const result = params.result as Record<string, unknown>;
  if (result.type !== "failed" && result.type !== "completed") return;
  return readComposerPrediction({ sourceTurnId: params.sourceTurnId,
    text: result.type === "failed" ? null : result.text ?? null }, latestTurnId);
}
