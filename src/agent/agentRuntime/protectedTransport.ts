import { AttemptBudget } from '../../ai/attemptBudget';
import { createChatAccumulator } from '../../ai/chatWire';
import { createGeminiAccumulator } from '../../ai/geminiStream';
import { createSseDecoder, type SseEvent } from '../../ai/sse';
import { checkSerializedBody, resolvePrivacyMode, type PrivacyTaskConfig } from './privacy';

/**
 * Checkpoint 3 protected transport (TypeScript side). The Swift gateway
 * (`AgentProtectedTransport.swift`) owns credential storage/retrieval in
 * the iOS Keychain, fixed allowlisted provider endpoints, redirect/cookie
 * refusal, the final serialized-body privacy check, Keychain header
 * injection and URLSession dispatch. Raw keys never enter the RN JS heap
 * for protected tasks: this file only ever sees a provider id, a model id
 * and an already-formatted request body.
 *
 * TS keeps what it already does well: request formatting, the streaming
 * parsers (src/ai/sse.ts, chatWire.ts, geminiStream.ts) and cost pricing
 * (src/ai/cost.ts) are reused unchanged. Swift delivers response bytes as
 * chunk events; `ProtectedChunkFeed` feeds them through the existing SSE
 * decoder and provider accumulators, so parser behaviour is identical to
 * the legacy path. Honest limitation: chunk events cross the Expo bridge
 * as base64 strings, so delivery is buffered+chunked (Swift flushes at
 * most every 50 ms or 16 KB) rather than true socket-streaming into JS;
 * the parsers are split-safe, so results are the same, only latency
 * granularity differs.
 *
 * Zero cross-provider failover: a protected task pins one provider; a
 * failure is a failure, never a silent switch. Budgets: 25 attempts per
 * task (Phase 1 AttemptBudget), plus per-project and daily call/cost caps.
 */

export type ProtectedProviderId = 'anthropic' | 'openai' | 'gemini' | 'openrouter';

/**
 * Fixed allowlisted endpoints for protected tasks (mirrored in Swift; Swift
 * is authority). The legacy assistant — custom endpoint included, through
 * its natively bound origin — dispatches through the same gateway under
 * AI-39 (src/ai/nativeTransport.ts); protected tasks keep this fixed list.
 */
export const PROTECTED_ENDPOINTS: Record<ProtectedProviderId, readonly string[]> = {
  anthropic: ['https://api.anthropic.com/v1/messages'],
  openai: ['https://api.openai.com/v1/chat/completions'],
  gemini: ['https://generativelanguage.googleapis.com/v1beta/interactions'],
  openrouter: ['https://openrouter.ai/api/v1/chat/completions'],
};

export function isAllowlistedEndpoint(provider: string, url: string): boolean {
  const list = (PROTECTED_ENDPOINTS as Record<string, readonly string[]>)[provider];
  return !!list && list.includes(url);
}

/** Redirects are never followed by the gateway; any 3xx is a hard failure. */
export function redirectDecision(status: number, location: string | null): { follow: false; reason: string } | null {
  if (status >= 300 && status < 400) {
    return { follow: false, reason: `redirect-refused:${status}:${location ?? 'no-location'}` };
  }
  return null;
}

export interface ProtectedRequest {
  taskId: string;
  projectId: string;
  provider: ProtectedProviderId;
  model: string;
  endpoint: string;
  /** Already-formatted serialized body (src/ai formatting reused). */
  body: string;
  privacy: PrivacyTaskConfig;
}

export class ProtectedTransportError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'ProtectedTransportError';
  }
}

/**
 * Pre-dispatch validation mirrored in Swift on the final bytes. Fails
 * closed: wrong mode, wrong provider pin, non-allowlisted endpoint,
 * credential-shaped fields in the body, or a privacy violation all abort
 * before any network or Keychain access.
 */
export function validateProtectedRequest(req: ProtectedRequest): void {
  const resolved = resolvePrivacyMode(req.privacy);
  if (resolved.mode === 'LOCAL_ONLY') {
    throw new ProtectedTransportError('ERR_PRIVACY_LOCAL_ONLY', `Protected transport refused: ${resolved.reason}`);
  }
  if (req.privacy.provider !== req.provider) {
    throw new ProtectedTransportError('ERR_PROVIDER_PIN', 'Protected task is pinned to a single provider; no failover');
  }
  if (!isAllowlistedEndpoint(req.provider, req.endpoint)) {
    throw new ProtectedTransportError('ERR_ENDPOINT_NOT_ALLOWLISTED', `Endpoint not allowlisted for ${req.provider}`);
  }
  if (/"(apiKey|api_key|authorization|x-api-key)"/i.test(req.body)) {
    throw new ProtectedTransportError('ERR_CREDENTIAL_IN_BODY', 'Credential fields must never enter the JS-built body');
  }
  const check = checkSerializedBody(req.body);
  if (!check.ok) {
    throw new ProtectedTransportError('ERR_PRIVACY_BODY', `Serialized body blocked: ${check.violations.join(', ')}`);
  }
}

/** Per-task (25), per-project and daily call/cost budgets. */
export class ProtectedBudgets {
  private taskBudgets = new Map<string, AttemptBudget>();
  private projectCalls = new Map<string, number>();
  private dailyCalls = 0;
  private dailyCostNanos = 0;
  private dayKey: string;

  constructor(
    private limits: { perTask?: number; perProjectCalls: number; dailyCalls: number; dailyCostNanos: number },
    private now: () => number = () => Date.now(),
  ) {
    this.dayKey = this.today();
  }

  private today(): string {
    return new Date(this.now()).toISOString().slice(0, 10);
  }

  /** Claim one dispatch attempt across all three budgets, or throw. */
  claim(taskId: string, projectId: string): void {
    if (this.today() !== this.dayKey) {
      this.dayKey = this.today();
      this.dailyCalls = 0;
      this.dailyCostNanos = 0;
    }
    let budget = this.taskBudgets.get(taskId);
    if (!budget) {
      budget = new AttemptBudget(this.limits.perTask ?? 25);
      this.taskBudgets.set(taskId, budget);
    }
    budget.claim(); // throws AttemptBudgetExceededError at 25
    const project = (this.projectCalls.get(projectId) ?? 0) + 1;
    if (project > this.limits.perProjectCalls) {
      throw new ProtectedTransportError('ERR_PROJECT_BUDGET', 'Per-project call budget exceeded');
    }
    if (this.dailyCalls + 1 > this.limits.dailyCalls) {
      throw new ProtectedTransportError('ERR_DAILY_BUDGET', 'Daily call budget exceeded');
    }
    if (this.dailyCostNanos > this.limits.dailyCostNanos) {
      throw new ProtectedTransportError('ERR_DAILY_COST_BUDGET', 'Daily cost budget exceeded');
    }
    this.projectCalls.set(projectId, project);
    this.dailyCalls++;
  }

  recordCost(nanos: number): void {
    this.dailyCostNanos += Math.max(0, nanos);
  }

  snapshot(): { dailyCalls: number; dailyCostNanos: number } {
    return { dailyCalls: this.dailyCalls, dailyCostNanos: this.dailyCostNanos };
  }
}

/** Chunk event as delivered by Swift (base64 bytes + sequence). */
export interface ProtectedChunkEvent {
  requestId: string;
  seq: number;
  base64: string;
  done: boolean;
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Feeds Swift chunk events through the existing streaming parsers.
 * Out-of-order or duplicate chunks fail closed rather than corrupting the
 * parse. `finish()` returns the provider accumulator result.
 */
export class ProtectedChunkFeed {
  private decoder = createSseDecoder();
  private chat = createChatAccumulator();
  private gemini = createGeminiAccumulator();
  private nextSeq = 0;
  private events: SseEvent[] = [];

  constructor(private provider: ProtectedProviderId) {}

  push(event: ProtectedChunkEvent): SseEvent[] {
    if (event.seq !== this.nextSeq) {
      throw new ProtectedTransportError('ERR_CHUNK_ORDER', `Chunk ${event.seq} arrived, expected ${this.nextSeq}`);
    }
    this.nextSeq++;
    const parsed = event.base64 ? this.decoder.push(base64ToBytes(event.base64)) : [];
    this.ingest(parsed);
    return parsed;
  }

  finish(): unknown {
    const tail = this.decoder.end();
    this.ingest(tail);
    if (this.provider === 'gemini') return this.gemini.finish();
    // Anthropic's adapter consumes SseEvents itself (src/ai/anthropic.ts).
    if (this.provider === 'anthropic') return this.events;
    return this.chat.finish();
  }

  private ingest(events: SseEvent[]): void {
    for (const event of events) {
      this.events.push(event);
      if (this.provider === 'gemini') this.gemini.push(event.data);
      else if (this.provider !== 'anthropic') this.chat.push(event.data);
    }
  }

  get eventCount(): number {
    return this.events.length;
  }
}

/**
 * Credential migration contract: existing keys are handed to the native
 * Keychain store once; the JS/plain copy is wiped only after the native
 * store confirms success. On failure nothing is wiped and the legacy copy
 * remains authoritative. Never logs key material.
 */
export async function migrateCredential(
  provider: string,
  readLegacy: () => Promise<string | null>,
  storeNative: (provider: string, key: string) => Promise<boolean>,
  wipeLegacy: () => Promise<void>,
): Promise<'migrated' | 'absent' | 'failed'> {
  const key = await readLegacy();
  if (!key) return 'absent';
  let stored = false;
  try {
    stored = await storeNative(provider, key);
  } catch {
    stored = false;
  }
  if (!stored) return 'failed';
  await wipeLegacy();
  return 'migrated';
}
