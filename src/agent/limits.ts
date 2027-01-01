/** Frozen V1 task limits (Phase 1). Zero is never infinite. */
export const DEFAULT_MAX_STEPS = 20;
export const HARD_MAX_STEPS = 50;
export const TASK_DEADLINE_MS = 180_000;
export const MAX_PROVIDER_ATTEMPTS = 25;
export const MAX_WAIT_SECONDS = 20;

export function clampTaskSteps(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_STEPS;
  const rounded = Math.round(value);
  if (rounded <= 0 || rounded === 5000) return DEFAULT_MAX_STEPS;
  return Math.min(HARD_MAX_STEPS, Math.max(1, rounded));
}

export type LoopVerdict = { loop: true; code: 'LOOP_NO_PROGRESS' | 'LOOP_ABAB' } | { loop: false };

/**
 * Semantic loop detection over per-step signatures (tool calls + result digest).
 * Halts on 3 identical consecutive signatures (no progress) or an A-B-A-B alternation.
 */
export class LoopDetector {
  private signatures: string[] = [];
  observe(signature: string): LoopVerdict {
    this.signatures.push(signature);
    const s = this.signatures;
    const n = s.length;
    if (n >= 3 && s[n - 1] === s[n - 2] && s[n - 2] === s[n - 3]) return { loop: true, code: 'LOOP_NO_PROGRESS' };
    if (n >= 4 && s[n - 4] === s[n - 2] && s[n - 3] === s[n - 1] && s[n - 4] !== s[n - 3])
      return { loop: true, code: 'LOOP_ABAB' };
    return { loop: false };
  }
}

export function stepSignature(calls: { name: string; input: unknown }[], results: { content: string; isError: boolean }[]): string {
  const callPart = calls.map((c) => `${c.name}:${stable(c.input)}`).join('|');
  const resultPart = results.map((r) => `${r.isError ? 'E' : 'O'}:${digest(r.content)}`).join('|');
  return `${callPart}=>${resultPart}`;
}

function stable(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? '';
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${k}:${stable(obj[k])}`)
    .join(',')}}`;
}

function digest(text: string): string {
  let h = 0x811c9dc5;
  const sample = text.slice(0, 2000);
  for (let i = 0; i < sample.length; i++) h = Math.imul(h ^ sample.charCodeAt(i), 0x01000193);
  return `${text.length}.${(h >>> 0).toString(36)}`;
}
