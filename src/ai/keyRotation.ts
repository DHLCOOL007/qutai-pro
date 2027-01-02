import { AttemptBudget, AttemptBudgetExceededError } from './attemptBudget';
/**
 * Multi-key auto-rotation (Settings API key fields accept several keys, comma- or
 * newline-separated). On HTTP 429/503/500 the failing key goes on cooldown (65s for 429,
 * shorter for 5xx) and the request is immediately retried with the next healthy key, so the
 * agent loop never stops for a rate limit. With a single key, 429 waits with backoff
 * (bounded backoff, waits capped at 20s). This is the ONLY retry layer (ai/http.ts dispatches
 * once); every attempt claims from the shared per-task AttemptBudget (25 incl. retries), and one
 * request makes at most MAX_ATTEMPTS_PER_REQUEST attempts. Non-retryable 4xx never rotate.
 * Keys are never logged; cooldown state is keyed by a non-reversible fingerprint.
 */

/** Splits a key field into individual keys (comma/newline/semicolon separated, trimmed, deduped). */
export function parseApiKeys(field: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of String(field ?? '').split(/[\n\r,;]+/)) {
    const key = part.trim();
    if (key && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

/** First key of a field (for catalogue/test calls that take a single key). */
export function firstApiKey(field: string): string {
  return parseApiKeys(field)[0] ?? '';
}

function fingerprint(provider: string, key: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const s = `${provider}:${key}`;
  for (let i = 0; i < s.length; i++) {
    h1 = Math.imul(h1 ^ s.charCodeAt(i), 0x01000193);
    h2 = Math.imul(h2 + s.charCodeAt(i), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(36)}.${(h2 >>> 0).toString(36)}`;
}

const cooldownUntil = new Map<string, number>();
const activeIndex = new Map<string, number>(); // provider -> index last used successfully/attempted
const listeners = new Set<() => void>();
let version = 0;

function emit() {
  version++;
  listeners.forEach((fn) => fn());
}
export function subscribeKeyRotation(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function keyRotationVersion(): number {
  return version;
}

/** { index (1-based), total } for the "Key i/N" badge, or null when fewer than 2 keys. */
export function keyStatus(provider: string, field: string): { index: number; total: number } | null {
  return keyStatusForCount(provider, parseApiKeys(field).length);
}

/** The same badge from a key count alone (native vault: JS never sees the keys, AI-39). */
export function keyStatusForCount(provider: string, total: number): { index: number; total: number } | null {
  if (total < 2) return null;
  const idx = Math.min(activeIndex.get(provider) ?? 0, total - 1);
  return { index: idx + 1, total };
}

export function errorStatus(e: unknown): number | null {
  const status = (e as { status?: unknown })?.status;
  return typeof status === 'number' && status > 0 ? status : null;
}

export const ROTATE_STATUSES = new Set([429, 500, 503, 529]);
export const MAX_ATTEMPTS_PER_REQUEST = 4;
export const MAX_RETRY_WAIT_MS = 20_000;
export function cooldownMsFor(status: number): number {
  return status === 429 ? 65_000 : status === 503 ? 15_000 : 5_000;
}
export const SINGLE_KEY_429_BACKOFF_MS = [15_000, 20_000, 20_000];

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Stopped by the user.'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Stopped by the user.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export type RotationOptions = {
  provider: string;
  /** Raw key field from settings (may hold several keys). Legacy/fallback path only (AI-39). */
  keyField: string;
  signal?: AbortSignal;
  /** Shared per-task attempt budget; every attempt claims one. */
  budget?: AttemptBudget;
  /** Injectable for tests. */
  now?: () => number;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

export type IndexRotationOptions = {
  provider: string;
  /** How many keys the native vault holds for this provider (JS never sees them, AI-39). */
  keyCount: number;
  signal?: AbortSignal;
  budget?: AttemptBudget;
  now?: () => number;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/**
 * The rotation core, over key *slots*: each slot is an opaque id used only
 * for cooldown bookkeeping. The legacy path's ids are key fingerprints; the
 * native path's are `provider:index`, so no key material is needed to rotate.
 * Semantics are identical either way: 429/500/503/529 rotate with cooldown,
 * a single key backs off on 429, every attempt claims the shared budget and
 * one request is capped at MAX_ATTEMPTS_PER_REQUEST attempts.
 */
async function withSlotRotation<T>(
  opts: { provider: string; signal?: AbortSignal; budget?: AttemptBudget; now?: () => number; sleepFn?: RotationOptions['sleepFn'] },
  slots: string[],
  attempt: (index: number) => Promise<T>,
): Promise<T> {
  const now = opts.now ?? Date.now;
  const wait = opts.sleepFn ?? sleep;
  let attempts = 0;
  const run = async (index: number): Promise<T> => {
    attempts++;
    opts.budget?.claim();
    return attempt(index);
  };
  const retryable = (e: unknown): boolean => {
    if (e instanceof AttemptBudgetExceededError || opts.signal?.aborted) return false;
    const status = errorStatus(e);
    return status === null || ROTATE_STATUSES.has(status);
  };

  if (slots.length <= 1) {
    let retries = 0;
    for (;;) {
      try {
        const result = await run(0);
        if (slots.length === 1) {
          activeIndex.set(opts.provider, 0);
          emit();
        }
        return result;
      } catch (e) {
        if (!retryable(e) || attempts >= MAX_ATTEMPTS_PER_REQUEST) throw e;
        const backoff =
          errorStatus(e) === 429
            ? SINGLE_KEY_429_BACKOFF_MS[Math.min(retries, SINGLE_KEY_429_BACKOFF_MS.length - 1)]
            : Math.min(1000 * 2 ** retries, MAX_RETRY_WAIT_MS);
        retries++;
        await wait(backoff, opts.signal);
      }
    }
  }

  let start = Math.min(activeIndex.get(opts.provider) ?? 0, slots.length - 1);
  let lastError: unknown;
  for (let round = 0; round < 3 && attempts < MAX_ATTEMPTS_PER_REQUEST; round++) {
    for (let n = 0; n < slots.length && attempts < MAX_ATTEMPTS_PER_REQUEST; n++) {
      const idx = (start + n) % slots.length;
      const fp = slots[idx];
      if ((cooldownUntil.get(fp) ?? 0) > now()) continue;
      activeIndex.set(opts.provider, idx);
      emit();
      try {
        return await run(idx);
      } catch (e) {
        lastError = e;
        if (!retryable(e)) throw e;
        const status = errorStatus(e);
        if (status !== null) cooldownUntil.set(fp, now() + cooldownMsFor(status));
        emit();
      }
    }
    if (attempts >= MAX_ATTEMPTS_PER_REQUEST) break;
    // Every key cooling down: wait (capped at 20s) for the earliest, else surface the error
    // rather than sleeping past the frozen wait bound.
    const earliest = Math.min(...slots.map((slot) => cooldownUntil.get(slot) ?? 0));
    const waitMs = earliest - now();
    if (round < 2 && waitMs > 0 && !opts.signal?.aborted) {
      if (waitMs > MAX_RETRY_WAIT_MS) break;
      start = slots.findIndex((slot) => (cooldownUntil.get(slot) ?? 0) === earliest);
      await wait(waitMs, opts.signal);
    }
  }
  throw lastError;
}

/**
 * Runs `attempt(key)` with rotation/retry — the single retry layer for provider requests.
 * Each attempt claims from opts.budget (when given) and one request is capped at
 * MAX_ATTEMPTS_PER_REQUEST attempts, so retries can never multiply across layers.
 * Retryable: 429/500/503/529 and network errors (no HTTP status). 0 keys runs with ''.
 * Legacy/fallback path (no native vault): the key itself is handed to the attempt.
 */
export async function withKeyRotation<T>(opts: RotationOptions, attempt: (key: string) => Promise<T>): Promise<T> {
  const keys = parseApiKeys(opts.keyField);
  return withSlotRotation(opts, keys.map((key) => fingerprint(opts.provider, key)), (index) =>
    attempt(keys[index] ?? ''),
  );
}

/**
 * Native-vault rotation (AI-39): `attempt(index)` runs with the index of the
 * key to use; the key itself is read from the Keychain and injected by Swift.
 * 0 keys runs once with index -1 (the custom endpoint's optional key).
 */
export async function withKeyIndexRotation<T>(
  opts: IndexRotationOptions,
  attempt: (index: number) => Promise<T>,
): Promise<T> {
  const slots = Array.from({ length: Math.max(0, opts.keyCount) }, (_, i) => `${opts.provider}:native:${i}`);
  return withSlotRotation(opts, slots, (index) => attempt(slots.length ? index : -1));
}

/** Test hook: clears cooldown/active state. */
export function resetKeyRotation(): void {
  cooldownUntil.clear();
  activeIndex.clear();
  emit();
}
