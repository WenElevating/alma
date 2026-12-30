/**
 * The stream watchdog's automatic idle tier (Settings → Network → "Stream
 * idle timeout" at 0): how long a turn's stream may go without a chunk
 * outside a tool call.
 *
 * - cron jobs: 5× (heavy unattended work);
 * - image models: 3× (large gaps between chunks);
 * - ACP agents: 10× (10 minutes at the 60s base). Matches ZCode's own
 *   single model-stream idle budget (modelStream.idleTimeoutMs = 600,000 ms):
 *   an ACP agent's internal native compaction or long silent thinking emits
 *   no token chunks to Alma, and 4× (240s) cut off normal turns.
 * - reasoning models: 4×.
 * - everything else: 1×.
 */
export function autoStreamIdleTimeoutMs(baseMs: number, turn: { cron: boolean; imageGen: boolean; reasoning: boolean; acp: boolean }): number {
    if (turn.cron) return baseMs * 5;
    if (turn.imageGen) return baseMs * 3;
    if (turn.acp) return baseMs * 10;
    if (turn.reasoning) return baseMs * 4;
    return baseMs;
}
