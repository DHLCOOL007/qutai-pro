import { StreamStalledError } from './stall';
import {
  nativeVault,
  vaultAvailable,
  type NativeChunk,
} from './credentialVault';

/**
 * Legacy-assistant dispatch through the Swift protected-transport gateway
 * (AI-39): the request is built in JS without any credential, Swift checks
 * the URL against the provider allowlist (or the natively bound custom /
 * credits origin), injects the Keychain key for `keyIndex` as a header, and
 * streams the response back as chunk events into the existing parsers.
 *
 * Only used when the native vault bridge is registered (iOS with the agent
 * module). Elsewhere callers keep the fetch path in http.ts — see
 * credentialVault.ts for the documented fallback.
 */

/** Where a native dispatch gets its credential and which allowlist applies. */
export interface NativeRoute {
  provider: string;
  /** Keychain slot; defaults to the provider's saved slot. */
  slot?: string;
  /** Index into the slot's key list (rotation); undefined/null sends no key. */
  keyIndex?: number | null;
  includeCustomHeaders?: boolean;
  customHeadersSlot?: 'saved' | 'pending';
}

export function nativeRouteAvailable(): boolean {
  return vaultAvailable();
}

const CREDENTIAL_HEADERS = new Set(['authorization', 'x-api-key', 'x-goog-api-key', 'cookie']);

/**
 * Defence in depth: even if a caller built a credential header (it must not
 * on the native path — adapters only add one when a JS-held key exists),
 * it is removed here and Swift strips it again before injecting its own.
 */
export function stripCredentialHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!CREDENTIAL_HEADERS.has(name.toLowerCase())) out[name] = value;
  }
  return out;
}

let nextRequestId = 1;

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export interface NativeResponseHead {
  status: number;
  headers: Record<string, string>;
}

function abortError(): Error {
  const e = new Error('Stopped by the user.');
  e.name = 'AbortError';
  return e;
}

/**
 * One native dispatch. `onHead` fires with the status + response headers
 * before any body byte (so callers can refuse a wrong-format answer before
 * feeding a parser, and turn an error status into their error type);
 * `onBytes` receives body chunks in order. Resolves with the head once the
 * body is complete; rejects on transport failure or abort. An HTTP error
 * status is not a rejection — the body still arrives, as with fetch.
 */
export async function nativeRequest(
  route: NativeRoute,
  init: { method: string; url: string; headers: Record<string, string>; body?: string | null },
  signal: AbortSignal | undefined,
  onBytes?: (bytes: Uint8Array) => void,
  onHead?: (head: NativeResponseHead) => void,
  /** Give up after this long with no bytes (streaming reads; ai/stall.ts). */
  stallMs?: number,
): Promise<NativeResponseHead> {
  const bridge = nativeVault();
  if (!bridge) throw new Error('Native transport is not available in this build');
  if (signal?.aborted) throw abortError();
  const requestId = `legacy-${Date.now()}-${nextRequestId++}`;
  let head: NativeResponseHead | null = null;
  let nextSeq = 0;
  const pending = new Map<number, NativeChunk>();
  let failure: Error | null = null;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  let stalled = false;
  const armStall = () => {
    if (!stallMs) return;
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      stalled = true;
      void bridge.cancelDispatch(requestId).catch(() => undefined);
    }, stallMs);
  };

  const deliver = (chunk: NativeChunk) => {
    armStall();
    if (chunk.base64) onBytes?.(base64ToBytes(chunk.base64));
  };
  const subscription = bridge.subscribeChunks((chunk) => {
    if (chunk.requestId !== requestId) return;
    if (chunk.kind === 'headers') {
      head = { status: chunk.status ?? 0, headers: chunk.headers ?? {} };
      onHead?.(head);
      return;
    }
    // Chunks cross the bridge in order, but never feed a parser out of order.
    pending.set(chunk.seq, chunk);
    while (pending.has(nextSeq)) {
      const next = pending.get(nextSeq)!;
      pending.delete(nextSeq);
      nextSeq++;
      try {
        deliver(next);
      } catch (e) {
        failure = e instanceof Error ? e : new Error(String(e));
      }
    }
  });
  const onAbort = () => {
    void bridge.cancelDispatch(requestId).catch(() => undefined);
  };
  armStall();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const result = await bridge.dispatch({
      requestId,
      provider: route.provider,
      slot: route.slot ?? route.provider,
      keyIndex: route.keyIndex ?? null,
      method: init.method,
      url: init.url,
      headers: stripCredentialHeaders(init.headers),
      body: init.body ?? null,
      includeCustomHeaders: route.includeCustomHeaders ?? false,
      customHeadersSlot: route.customHeadersSlot ?? 'saved',
    });
    if (signal?.aborted) throw abortError();
    if (stalled) throw new StreamStalledError();
    if (failure) throw failure;
    const finalHead: NativeResponseHead = head ?? { status: result.status, headers: result.headers };
    if (!head) onHead?.(finalHead);
    return finalHead;
  } catch (e) {
    if (signal?.aborted) throw abortError();
    if (stalled) throw new StreamStalledError();
    throw e;
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    signal?.removeEventListener('abort', onAbort);
    subscription.remove();
  }
}

/** A native dispatch whose whole body is collected as text (JSON answers, errors). */
export async function nativeRequestText(
  route: NativeRoute,
  init: { method: string; url: string; headers: Record<string, string>; body?: string | null },
  signal?: AbortSignal,
): Promise<NativeResponseHead & { text: string }> {
  const decoder = new TextDecoder();
  let text = '';
  const head = await nativeRequest(route, init, signal, (bytes) => {
    text += decoder.decode(bytes, { stream: true });
  });
  text += decoder.decode();
  return { ...head, text };
}

/**
 * A fetch-shaped adapter over native dispatch, for clients written against
 * fetch (Qutai Credits). The Authorization header the caller built is
 * stripped and replaced natively from the route's slot; the returned object
 * carries the subset of Response those clients read (status, ok, headers,
 * body reader, json, text).
 */
export function nativeFetch(route: NativeRoute): (input: string, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    const headers: Record<string, string> = {};
    const raw = (init?.headers ?? {}) as Record<string, string>;
    for (const [name, value] of Object.entries(raw)) headers[name] = value;
    const queue: Uint8Array[] = [];
    let notify: (() => void) | null = null;
    let finished = false;
    let failure: unknown = null;
    let head: NativeResponseHead | null = null;
    const wake = () => {
      notify?.();
      notify = null;
    };
    const done = nativeRequest(
      route,
      {
        method: init?.method ?? 'GET',
        url: input,
        headers,
        body: typeof init?.body === 'string' ? init.body : null,
      },
      init?.signal ?? undefined,
      (bytes) => {
        queue.push(bytes);
        wake();
      },
      (h) => {
        head = h;
        wake();
      },
    ).then(
      (h) => {
        head = h;
        finished = true;
        wake();
        return h;
      },
      (e) => {
        failure = e;
        finished = true;
        wake();
        throw e;
      },
    );
    // The head must be known before the caller reads headers/status, as with fetch.
    while (!head && !finished) {
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }
    if (!head) {
      // Transport failed before any answer: surface it like a fetch rejection.
      await done;
      throw failure instanceof Error ? failure : new Error('Native transport failed');
    }
    const finalHead: NativeResponseHead = head;
    const headerMap = new Map(
      Object.entries(finalHead.headers).map(([k, v]) => [k.toLowerCase(), v]),
    );
    let textCache: string | null = null;
    const readAll = async (): Promise<string> => {
      if (textCache !== null) return textCache;
      const decoder = new TextDecoder();
      let text = '';
      for (;;) {
        while (queue.length) text += decoder.decode(queue.shift()!, { stream: true });
        if (finished) break;
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
      text += decoder.decode();
      if (failure) throw failure;
      textCache = text;
      return text;
    };
    const response = {
      status: finalHead.status,
      ok: finalHead.status >= 200 && finalHead.status < 300,
      headers: {
        get: (name: string) => headerMap.get(name.toLowerCase()) ?? null,
      },
      body: {
        getReader: () => ({
          read: async (): Promise<{ done: boolean; value?: Uint8Array }> => {
            for (;;) {
              const value = queue.shift();
              if (value) return { done: false, value };
              if (finished) {
                if (failure) throw failure;
                return { done: true };
              }
              await new Promise<void>((resolve) => {
                notify = resolve;
              });
            }
          },
          cancel: async () => {
            // The caller gave up reading; the native side is cancelled by the
            // abort signal the client owns. Nothing to do here.
          },
        }),
      },
      text: readAll,
      json: async () => JSON.parse(await readAll()) as unknown,
    };
    return response as unknown as Response;
  };
}
