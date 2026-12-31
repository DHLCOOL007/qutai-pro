import type { Turn } from './types';

/** The text that replaces a pruned screenshot/image block in an outgoing request. */
export const PRUNED_SCREENSHOT_NOTE = '[previous screenshot pruned to save context]';

/**
 * Rolling screenshot pruning for every provider request (Gemini/OpenAI/Anthropic/OpenRouter/Custom/Qutai Credits):
 * only the most recent `keep` image-bearing messages keep their base64 image payloads; older image blocks are
 * replaced with PRUNED_SCREENSHOT_NOTE. Text, tool calls and tool results stay intact, so thread continuity is
 * kept while multi-hour sessions stay far below per-minute token caps (e.g. Gemini free tier 250K TPM).
 * Pure: returns a new array (unchanged turns shared); the stored history is never mutated.
 */
export function pruneScreenshots(turns: Turn[], keep = 2): Turn[] {
  const limit = Math.max(0, Math.floor(keep) || 0);
  let kept = 0;
  let changed = false;
  const out: Turn[] = new Array(turns.length);
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    const hasImages =
      (turn.role === 'user' && !!turn.images?.length) ||
      (turn.role === 'tool_results' && turn.results.some((r) => r.images?.length));
    if (!hasImages) {
      out[i] = turn;
      continue;
    }
    if (kept < limit) {
      kept++;
      out[i] = turn;
      continue;
    }
    changed = true;
    if (turn.role === 'user') {
      const text = turn.text.includes(PRUNED_SCREENSHOT_NOTE) ? turn.text : `${turn.text}\n${PRUNED_SCREENSHOT_NOTE}`;
      out[i] = { ...turn, text, images: undefined };
    } else if (turn.role === 'tool_results') {
      out[i] = {
        role: 'tool_results',
        results: turn.results.map((r) =>
          r.images?.length
            ? {
                ...r,
                images: undefined,
                content: r.content.includes(PRUNED_SCREENSHOT_NOTE)
                  ? r.content
                  : `${r.content}\n${PRUNED_SCREENSHOT_NOTE}`,
              }
            : r,
        ),
      };
    } else {
      out[i] = turn;
    }
  }
  return changed ? out : turns;
}
