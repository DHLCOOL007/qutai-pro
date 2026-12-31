/**
 * Multi-key auto-rotation (Settings API key fields accept several keys, comma- or
 * newline-separated). On HTTP 429/503/500 the failing key goes on cooldown (65s for 429,
 * shorter for 5xx) and the request is immediately retried with the next healthy key, so the
 * agent loop never stops for a rate limit. With a single key, 429 waits with backoff
 * (15s -> 30s -> 60s, up to 3 retries). Non-retryable 4xx (400/401/403...) never rotate.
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
  const keys = parseApiKeys(field);
  if (keys.length < 2) return null;
  const idx = Math.min(activeIndex.get(provider) ?? 0, keys.length - 1);
  return { index: idx + 1, total: keys.length };
}

export function errorStatus(e: unknown): number | null {
  const status = (e as { status?: unknown })?.status;
  return typeof status === 'number' && status > 0 ? status : null;
}

export const ROTATE_STATUSES = new Set([429, 500, 503]);
export function cooldownMsFor(status: number): number {
  return status === 429 ? 65_000 : status === 503 ? 15_000 : 5_000;
}
export const SINGLE_KEY_429_BACKOFF_MS = [15_000, 30_000, 60_000];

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
  /** Raw key field from settings (may hold several keys). */
  keyField: string;
  signal?: AbortSignal;
  /** Injectable for tests. */
  now?: () => number;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/**
 * Runs `attempt(key)` with rotation/retry. With 0 keys (custom endpoint without a key, Qutai
 * Credits) it runs once with ''. Throws the last error when retries are exhausted.
 */
export async function withKeyRotation<T>(opts: RotationOptions, attempt: (key: string) => Promise<T>): Promise<T> {
  const keys = parseApiKeys(opts.keyField);
  const now = opts.now ?? Date.now;
  const wait = opts.sleepFn ?? sleep;
  if (keys.length <= 1) {
    const key = keys[0] ?? '';
    let retries = 0;
    for (;;) {
      try {
        const result = await attempt(key);
        if (keys.length === 1) {
          activeIndex.set(opts.provider, 0);
          emit();
        }
        return result;
      } catch (e) {
        if (errorStatus(e) === 429 && retries < SINGLE_KEY_429_BACKOFF_MS.length && !opts.signal?.aborted) {
          await wait(SINGLE_KEY_429_BACKOFF_MS[retries++], opts.signal);
          continue;
        }
        throw e;
      }
    }
  }

  let start = Math.min(activeIndex.get(opts.provider) ?? 0, keys.length - 1);
  let lastError: unknown;
  // Up to 3 rounds over the key list; between rounds wait for the earliest cooldown to end.
  for (let round = 0; round < 3; round++) {
    for (let n = 0; n < keys.length; n++) {
      const idx = (start + n) % keys.length;
      const fp = fingerprint(opts.provider, keys[idx]);
      if ((cooldownUntil.get(fp) ?? 0) > now()) continue;
      activeIndex.set(opts.provider, idx);
      emit();
      try {
        return await attempt(keys[idx]);
      } catch (e) {
        lastError = e;
        const status = errorStatus(e);
        if (status === null || !ROTATE_STATUSES.has(status) || opts.signal?.aborted) throw e;
        cooldownUntil.set(fp, now() + cooldownMsFor(status));
        emit();
        // Immediately try the next healthy key.
      }
    }
    // Every key is cooling down: wait for the earliest one, then another round.
    const earliest = Math.min(...keys.map((k) => cooldownUntil.get(fingerprint(opts.provider, k)) ?? 0));
    const waitMs = earliest - now();
    if (round < 2 && waitMs > 0 && !opts.signal?.aborted) {
      start = keys.findIndex((k) => (cooldownUntil.get(fingerprint(opts.provider, k)) ?? 0) === earliest);
      await wait(waitMs, opts.signal);
    }
  }
  throw lastError;
}

/** Test hook: clears cooldown/active state. */
export function resetKeyRotation(): void {
  cooldownUntil.clear();
  activeIndex.clear();
  emit();
}
