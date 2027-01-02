import { Platform } from 'react-native';
import { t } from '../i18n';
import { wellFormedJson } from '../utils/wellFormed';
import { classifyFailure, type FailureKind, serverMessage } from './serverError';
import { createSseDecoder, type SseEvent } from './sse';
import { readOrStall, STREAM_STALL_MS } from './stall';
import { isPrivateHost } from './customEndpoint';
import { nativeRequest, nativeRequestText, nativeRouteAvailable, type NativeRoute } from './nativeTransport';

/**
 * The provider answered with an error status; `code` is its machine-readable error code, when it gave one, and `kind`
 * what the failure means (serverError.ts), e.g. 'path' when nothing at the address answers Chat Completions.
 */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly kind?: FailureKind,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * Provider requests are https-only, except plain http to a private/loopback host on iOS
 * (ATS local-networking exception). Enforced at dispatch, not only when the endpoint was
 * saved, so a restored/imported public cleartext endpoint is still rejected.
 */
export function assertSecureUrl(url: string): void {
  if (/^https:\/\//i.test(url)) return;
  const m = /^http:\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::\d+)?(?:[/?#]|$)/i.exec(url.trim());
  const host = m ? m[1].replace(/^\[|\]$/g, '').toLowerCase() : '';
  if (m && Platform.OS === 'ios' && isPrivateHost(host)) return;
  throw new Error(t('custom.httpsOnlyAndroid'));
}
function assertSecure(url: string) {
  assertSecureUrl(url);
}

/** The longest wait before a retry, whatever the server asks for: the user is watching the answer start. */
const MAX_RETRY_WAIT_MS = 20_000;

/**
 * How long to wait before retry number `attempt` (0, 1, 2): 1 s, 2 s, 4 s, or the server's `Retry-After` when that
 * is longer (seconds, or an HTTP date), never more than 20 s.
 */
export function retryDelay(attempt: number, retryAfter: string | null, now = Date.now()): number {
  const backoff = 1000 * 2 ** attempt;
  const text = retryAfter?.trim() ?? '';
  const asked = /^\d+(\.\d+)?$/.test(text) ? Number(text) * 1000 : text ? Date.parse(text) - now : NaN;
  if (!Number.isFinite(asked) || asked <= backoff) return backoff;
  return Math.min(asked, MAX_RETRY_WAIT_MS);
}

/**
 * POSTs JSON exactly once. Retries live in ONE layer only (ai/keyRotation.ts, bounded by the
 * per-task AttemptBudget) so http x rotation can never multiply attempts.
 */
async function postOnce(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal,
): Promise<Response> {
  assertSecure(url);
  const payload = wellFormedJson(body);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: payload,
    signal,
  });
  if (res.ok) return res;
  throw await toApiError(res);
}

/**
 * An error response to an ApiError with the provider's own short message, when it gave one (in any of the shapes
 * serverError.ts reads, credentials removed), so the chat shows "API error 400: No route for that URI" rather than
 * the status alone.
 */
async function toApiError(res: Response): Promise<ApiError> {
  let text = '';
  try {
    text = await res.text();
  } catch {}
  return apiErrorFromText(res.status, text);
}

/** The same ApiError from a collected body (the native gateway returns status + bytes). */
export function apiErrorFromText(status: number, text: string): ApiError {
  let err: unknown;
  try {
    err = JSON.parse(text);
  } catch {}
  // Anthropic, OpenAI and OpenRouter use { error: { message, code } }; Gemini may also return an array.
  const e = (Array.isArray(err) ? err[0]?.error : (err as { error?: unknown } | undefined)?.error) as
    | { code?: unknown }
    | undefined;
  const code = typeof e?.code === 'string' ? e.code : undefined;
  const detail = serverMessage(text, err);
  return new ApiError(
    `${t('error.api', { status })}${detail ? `: ${detail}` : ''}`,
    status,
    code,
    classifyFailure(status, text, err),
  );
}

/**
 * A GET for JSON (model lists), without retries: the user asked for it and can ask again.
 * With a native route (AI-39) the request goes through the Swift gateway and
 * the key is injected from the Keychain; without one (no native module) the
 * legacy fetch path sends the headers as built, key included.
 */
export async function getJson<T>(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
  route?: NativeRoute,
): Promise<T> {
  assertSecure(url);
  if (route && nativeRouteAvailable()) {
    const res = await nativeRequestText(
      route,
      { method: 'GET', url, headers: { accept: 'application/json', ...headers } },
      signal,
    );
    if (res.status < 200 || res.status >= 300) throw apiErrorFromText(res.status, res.text);
    return JSON.parse(res.text) as T;
  }
  const res = await fetch(url, { headers: { accept: 'application/json', ...headers }, signal });
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as T;
}

export async function postJson<T>(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal,
  route?: NativeRoute,
): Promise<T> {
  assertSecure(url);
  if (route && nativeRouteAvailable()) {
    const res = await nativeRequestText(
      route,
      {
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json', ...headers },
        body: wellFormedJson(body),
      },
      signal,
    );
    if (res.status < 200 || res.status >= 300) throw apiErrorFromText(res.status, res.text);
    return JSON.parse(res.text) as T;
  }
  const res = await postOnce(url, headers, body, signal);
  return (await res.json()) as T;
}

/**
 * POSTs a streaming request once and hands each server-sent event to onEvent as it arrives.
 * No retry here: the single retry layer is ai/keyRotation.ts (attempt-budget bounded), and a
 * stream that already delivered events is never repeated.
 */
export async function postSse(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal,
  onEvent: (event: SseEvent) => void,
  route?: NativeRoute,
): Promise<void> {
  assertSecure(url);
  if (route && nativeRouteAvailable()) {
    // Gateway chunk events into the same SSE decoder the fetch path uses.
    // An error status is collected as text and thrown as an ApiError before
    // any event reaches the parser, exactly as postOnce does.
    const decoder = createSseDecoder();
    const textDecoder = new TextDecoder();
    let status = 0;
    let errorText = '';
    const head = await nativeRequest(
      route,
      {
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...headers },
        body: wellFormedJson(body),
      },
      signal,
      (bytes) => {
        if (status >= 200 && status < 300) {
          for (const event of decoder.push(bytes)) onEvent(event);
        } else {
          errorText += textDecoder.decode(bytes, { stream: true });
        }
      },
      (h) => {
        status = h.status;
      },
      STREAM_STALL_MS,
    );
    if (head.status < 200 || head.status >= 300) {
      throw apiErrorFromText(head.status, errorText + textDecoder.decode());
    }
    decoder.end().forEach(onEvent);
    return;
  }
  const res = await postOnce(url, { accept: 'text/event-stream', ...headers }, body, signal);
  if (!res.body) throw new Error('Streaming is not supported here');
  const reader = res.body.getReader();
  const decoder = createSseDecoder();
  for (;;) {
    const { done, value } = await readOrStall(reader);
    if (done) break;
    for (const event of decoder.push(value)) onEvent(event);
  }
  decoder.end().forEach(onEvent);
}
