import { requireNativeView, requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';
import type { ComponentType } from 'react';
import type { ViewProps } from 'react-native';
import {
  AGENT_WEBVIEW_HOST_VIEW_NAME,
  AGENT_WEBVIEW_MODULE_NAME,
  parseActResult,
  parseEvent,
  parseExtractResult,
  parseObservation,
  parseSessionState,
  parseVerifyResult,
  type AgentActRequest,
  type AgentExtractRequest,
  type AgentExtractResult,
  type AgentPressKey,
  type AgentRuntimeResult,
  type AgentVerifyCheck,
  type AgentVerifyResult,
  type AgentWebViewEvent,
  type AgentWebViewLifecycleSignal,
  type AgentWebViewObservation,
  type AgentWebViewPauseReason,
  type AgentWebViewSessionState,
  type CreateAgentSessionOptions,
} from './agentWebViewContract';
import type { NativePolicyKernel, PolicyActionDescriptor } from './agentRuntime/policy';
import type { ProtectedChunkEvent, ProtectedRequest } from './agentRuntime/protectedTransport';
import { validateProtectedRequest } from './agentRuntime/protectedTransport';
import {
  registerNativeVault,
  type NativeDispatchRequest,
  type NativeVaultBridge,
} from '../ai/credentialVault';

/**
 * The only importer of the QutaiAgentWebView native module
 * (modules/qutai-agent-webview). iOS only: elsewhere, or
 * in a build without the module, every call reports unavailable instead of
 * throwing at import time. Ordinary and private browsing
 * (react-native-webview) are untouched by this module.
 *
 * Events: subscribe through `subscribeAgentWebViewEvents` (module event)
 * or the host view's `onAgentWebViewEvent` prop — exactly one channel,
 * never both, or every event arrives twice.
 */

type NativeAgentWebViewModule = {
  createSession(options: CreateAgentSessionOptions): Promise<unknown>;
  destroySession(sessionId: string): Promise<unknown>;
  navigate(sessionId: string, url: string): Promise<unknown>;
  loadFixture(sessionId: string, fixtureId: string): Promise<unknown>;
  goBack(sessionId: string): Promise<unknown>;
  goForward(sessionId: string): Promise<unknown>;
  reload(sessionId: string): Promise<unknown>;
  stopLoading(sessionId: string): Promise<unknown>;
  suspendSession(sessionId: string, reason: string): Promise<unknown>;
  resumeSession(sessionId: string): Promise<unknown>;
  requestObservation(sessionId: string): Promise<unknown>;
  invalidateObservation(sessionId: string, reason: string): Promise<unknown>;
  setPageZoom(sessionId: string, zoom: number): Promise<unknown>;
  signalLifecycle(sessionId: string, signal: string): Promise<unknown>;
  getSessionState(sessionId: string): Promise<unknown>;
  actOnRef(sessionId: string, request: AgentActRequest): Promise<unknown>;
  extractPage(sessionId: string, request: AgentExtractRequest): Promise<unknown>;
  verifyPostCondition(sessionId: string, check: AgentVerifyCheck): Promise<unknown>;
  scrollPage(sessionId: string, deltaY: number): Promise<unknown>;
  pressKey(sessionId: string, key: string): Promise<unknown>;
  // Checkpoint 3 native kernel/ledger/transport (Swift authority).
  policyClassifyAndAuthorize(descriptor: unknown): Promise<unknown>;
  policyConsumeApproval(approvalId: string, descriptor: unknown): Promise<unknown>;
  policyPause(): Promise<unknown>;
  policyResume(): Promise<unknown>;
  policyStop(taskId: string): Promise<unknown>;
  policyInvalidateApprovals(taskId: string, reason: string): Promise<unknown>;
  ledgerBeginDispatch(actionId: string): Promise<unknown>;
  ledgerTransition(actionId: string, state: string, confirmation: string | null): Promise<unknown>;
  ledgerState(actionId: string): Promise<unknown>;
  ledgerRecoveryCard(actionId: string): Promise<unknown>;
  ledgerResolveUnknown(options: unknown): Promise<unknown>;
  protectedStoreCredential(provider: string, key: string): Promise<unknown>;
  protectedHasCredential(provider: string): Promise<unknown>;
  protectedDispatch(request: unknown): Promise<unknown>;
  protectedRecordCost(nanos: number): Promise<unknown>;
  // AI-39 legacy-assistant vault + gateway dispatch.
  vaultStoreKeys(slot: string, keys: string[]): Promise<unknown>;
  vaultKeyInfo(slot: string): Promise<unknown>;
  vaultClearKeys(slot: string): Promise<unknown>;
  vaultCopyKeys(fromSlot: string, toSlot: string): Promise<unknown>;
  vaultKeysForBackup(slot: string): Promise<unknown>;
  vaultStoreCustomHeaders(slot: string, headers: unknown): Promise<unknown>;
  vaultCustomHeaderInfo(slot: string): Promise<unknown>;
  vaultCustomHeadersForBackup(): Promise<unknown>;
  vaultBindCustomEndpoint(slot: string, baseUrl: string): Promise<unknown>;
  vaultBindCreditsEndpoint(baseUrl: string): Promise<unknown>;
  vaultDispatch(request: unknown): Promise<unknown>;
  vaultCancelDispatch(requestId: string): Promise<unknown>;
  addListener(
    event: 'onAgentWebViewEvent' | 'onAgentPolicyEvent' | 'onProtectedChunk',
    listener: (payload: unknown) => void,
  ): { remove(): void };
};

const native: NativeAgentWebViewModule | null =
  Platform.OS === 'ios'
    ? requireOptionalNativeModule<NativeAgentWebViewModule>(AGENT_WEBVIEW_MODULE_NAME)
    : null;

export function isAgentWebViewAvailable(): boolean {
  return native !== null;
}

export class AgentWebViewUnavailableError extends Error {
  readonly code = 'ERR_AGENT_WEBVIEW_UNAVAILABLE';
  constructor() {
    super('The dedicated agent web view is not available in this build');
    this.name = 'AgentWebViewUnavailableError';
  }
}

function requireNative(): NativeAgentWebViewModule {
  if (!native) throw new AgentWebViewUnavailableError();
  return native;
}

async function state(promise: Promise<unknown>): Promise<AgentWebViewSessionState> {
  const parsed = parseSessionState(await promise);
  if (!parsed) throw new Error('Agent web view returned a malformed session state');
  return parsed;
}

export function createAgentSession(options: CreateAgentSessionOptions): Promise<AgentWebViewSessionState> {
  return state(requireNative().createSession(options));
}

export function destroyAgentSession(sessionId: string): Promise<AgentWebViewSessionState> {
  return state(requireNative().destroySession(sessionId));
}

export function navigateAgentSession(sessionId: string, url: string): Promise<AgentWebViewSessionState> {
  return state(requireNative().navigate(sessionId, url));
}

/** Load a bundled Core 25 fixture by id. No HTML or URL crosses from JS:
 * Swift owns the fixture resources and refuses unknown ids. */
export function loadAgentFixture(sessionId: string, fixtureId: string): Promise<AgentWebViewSessionState> {
  return state(requireNative().loadFixture(sessionId, fixtureId));
}

export function agentSessionGoBack(sessionId: string): Promise<AgentWebViewSessionState> {
  return state(requireNative().goBack(sessionId));
}

export function agentSessionGoForward(sessionId: string): Promise<AgentWebViewSessionState> {
  return state(requireNative().goForward(sessionId));
}

export function reloadAgentSession(sessionId: string): Promise<AgentWebViewSessionState> {
  return state(requireNative().reload(sessionId));
}

export function stopAgentSessionLoading(sessionId: string): Promise<AgentWebViewSessionState> {
  return state(requireNative().stopLoading(sessionId));
}

export function suspendAgentSession(
  sessionId: string,
  reason: AgentWebViewPauseReason = 'ownerSuspended',
): Promise<AgentWebViewSessionState> {
  return state(requireNative().suspendSession(sessionId, reason));
}

/** Owner resume: clears the pause; a fresh observation is still required
 * before acting (state.needsObservation). */
export function resumeAgentSession(sessionId: string): Promise<AgentWebViewSessionState> {
  return state(requireNative().resumeSession(sessionId));
}

export async function requestAgentObservation(sessionId: string): Promise<AgentWebViewObservation> {
  const parsed = parseObservation(await requireNative().requestObservation(sessionId));
  if (!parsed) throw new Error('Agent web view returned a malformed observation');
  return parsed;
}

export function invalidateAgentObservation(
  sessionId: string,
  reason: string,
): Promise<AgentWebViewSessionState> {
  return state(requireNative().invalidateObservation(sessionId, reason));
}

export function setAgentPageZoom(sessionId: string, zoom: number): Promise<AgentWebViewSessionState> {
  return state(requireNative().setPageZoom(sessionId, zoom));
}

export function signalAgentLifecycle(
  sessionId: string,
  signal: AgentWebViewLifecycleSignal,
): Promise<AgentWebViewSessionState> {
  return state(requireNative().signalLifecycle(sessionId, signal));
}

export function getAgentSessionState(sessionId: string): Promise<AgentWebViewSessionState> {
  return state(requireNative().getSessionState(sessionId));
}

/** One atomic act on one observed ref. Structured failure codes resolve,
 * they do not throw; only session/paused errors reject. */
export async function actOnAgentRef(sessionId: string, request: AgentActRequest): Promise<AgentRuntimeResult> {
  const parsed = parseActResult(await requireNative().actOnRef(sessionId, request));
  if (!parsed) throw new Error('Agent web view returned a malformed act result');
  return parsed;
}

/** LOCAL_ONLY extraction (table/list/article) by the bundled runtime. */
export async function extractAgentPage(
  sessionId: string,
  request: AgentExtractRequest,
): Promise<AgentExtractResult> {
  const parsed = parseExtractResult(await requireNative().extractPage(sessionId, request));
  if (!parsed) throw new Error('Agent web view returned a malformed extract result');
  return parsed;
}

/** One post-condition probe; the verifier role polls it with a deadline. */
export async function verifyAgentPostCondition(
  sessionId: string,
  check: AgentVerifyCheck,
): Promise<AgentVerifyResult> {
  const parsed = parseVerifyResult(await requireNative().verifyPostCondition(sessionId, check));
  if (!parsed) throw new Error('Agent web view returned a malformed verify result');
  return parsed;
}

export async function scrollAgentPage(sessionId: string, deltaY: number): Promise<AgentRuntimeResult> {
  const parsed = parseActResult(await requireNative().scrollPage(sessionId, deltaY));
  if (!parsed) throw new Error('Agent web view returned a malformed scroll result');
  return parsed;
}

export async function pressAgentKey(sessionId: string, key: AgentPressKey): Promise<AgentRuntimeResult> {
  const parsed = parseActResult(await requireNative().pressKey(sessionId, key));
  if (!parsed) throw new Error('Agent web view returned a malformed press-key result');
  return parsed;
}

/** Module-event channel. Malformed payloads are dropped, never delivered. */
export function subscribeAgentWebViewEvents(
  listener: (event: AgentWebViewEvent) => void,
): { remove(): void } {
  if (!native) return { remove() {} };
  return native.addListener('onAgentWebViewEvent', (payload) => {
    const event = parseEvent(payload);
    if (event) listener(event);
  });
}

export interface AgentWebViewHostProps extends ViewProps {
  /** Session to attach, or null to detach. Unmounting does not destroy
   * the session; destroying the session detaches the host. */
  sessionId: string | null;
  /** View-event channel; do not also subscribe to the module event. */
  onAgentWebViewEvent?: (event: { nativeEvent: AgentWebViewEvent }) => void;
}

let hostView: ComponentType<AgentWebViewHostProps> | null | undefined;

/** The native host view class, resolved lazily so importing this file on
 * Android or in Expo Go cannot throw. Null when unavailable. */
export function agentWebViewHostView(): ComponentType<AgentWebViewHostProps> | null {
  if (hostView !== undefined) return hostView;
  if (Platform.OS !== 'ios' || !native) {
    hostView = null;
    return hostView;
  }
  try {
    hostView = requireNativeView<AgentWebViewHostProps>(
      AGENT_WEBVIEW_MODULE_NAME,
      AGENT_WEBVIEW_HOST_VIEW_NAME,
    );
  } catch {
    hostView = null;
  }
  return hostView;
}

/**
 * Checkpoint 3 native surfaces. Swift is the authority for policy,
 * approvals, the SQLite WAL ledger and the protected transport; these are
 * thin typed wrappers. Raw credentials go one way (into the Keychain via
 * `protectedStoreCredential`, used once by migration) and never come back.
 */

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object') throw new Error('Native checkpoint-3 call returned a malformed result');
  return value as Record<string, unknown>;
}

export const nativePolicyKernel: NativePolicyKernel = {
  async classifyAndAuthorize(descriptor: PolicyActionDescriptor) {
    const result = asRecord(await requireNative().policyClassifyAndAuthorize(descriptor));
    const tier = result.tier;
    const decision = result.decision;
    if (tier !== 0 && tier !== 1 && tier !== 2 && tier !== 3) throw new Error('Malformed policy tier');
    if (decision !== 'allow' && decision !== 'deny' && decision !== 'needsOwner') {
      throw new Error('Malformed policy decision');
    }
    return {
      tier,
      decision,
      approvalId: typeof result.approvalId === 'string' ? result.approvalId : undefined,
      reason: typeof result.reason === 'string' ? result.reason : '',
    };
  },
};

export async function policyConsumeApproval(approvalId: string, descriptor: PolicyActionDescriptor): Promise<boolean> {
  return asRecord(await requireNative().policyConsumeApproval(approvalId, descriptor)).ok === true;
}
export async function policyPause(): Promise<void> { await requireNative().policyPause(); }
export async function policyResume(): Promise<void> { await requireNative().policyResume(); }
export async function policyStop(taskId: string): Promise<void> { await requireNative().policyStop(taskId); }
export async function policyInvalidateApprovals(taskId: string, reason: string): Promise<void> {
  await requireNative().policyInvalidateApprovals(taskId, reason);
}
/** Write-ahead gate: false means the DISPATCHING commit failed; abort. */
export async function ledgerBeginDispatch(actionId: string): Promise<boolean> {
  return asRecord(await requireNative().ledgerBeginDispatch(actionId)).ok === true;
}
export async function ledgerTransition(actionId: string, state: string, confirmation: string | null = null): Promise<boolean> {
  return asRecord(await requireNative().ledgerTransition(actionId, state, confirmation)).ok === true;
}
export async function ledgerState(actionId: string): Promise<string> {
  const state = asRecord(await requireNative().ledgerState(actionId)).state;
  return typeof state === 'string' ? state : '';
}
export async function ledgerRecoveryCard(actionId: string): Promise<Record<string, unknown>> {
  return asRecord(await requireNative().ledgerRecoveryCard(actionId));
}
export async function ledgerResolveUnknown(options: {
  actionId: string; outcome: string; confirmation: string; duplicateWarningShown: boolean;
}): Promise<boolean> {
  return asRecord(await requireNative().ledgerResolveUnknown(options)).ok === true;
}
/** Migration only: hand an existing key to the Keychain once. */
export async function protectedStoreCredential(provider: string, key: string): Promise<boolean> {
  return asRecord(await requireNative().protectedStoreCredential(provider, key)).ok === true;
}
export async function protectedHasCredential(provider: string): Promise<boolean> {
  return asRecord(await requireNative().protectedHasCredential(provider)).ok === true;
}
export function subscribeProtectedChunks(listener: (event: ProtectedChunkEvent) => void): { remove(): void } {
  if (!native) return { remove() {} };
  return native.addListener('onProtectedChunk', (payload) => {
    const record = payload as Partial<ProtectedChunkEvent> | null;
    if (record && typeof record.requestId === 'string' && typeof record.seq === 'number') {
      listener({
        requestId: record.requestId, seq: record.seq,
        base64: typeof record.base64 === 'string' ? record.base64 : '',
        done: record.done === true,
      });
    }
  });
}
export function subscribeAgentPolicyEvents(
  listener: (event: { kind: string; entry?: string; paused?: boolean; stopped?: boolean }) => void,
): { remove(): void } {
  if (!native) return { remove() {} };
  return native.addListener('onAgentPolicyEvent', (payload) => {
    const record = payload as Record<string, unknown> | null;
    if (record && typeof record.kind === 'string') {
      listener({
        kind: record.kind,
        entry: typeof record.entry === 'string' ? record.entry : undefined,
        paused: record.paused === true,
        stopped: record.stopped === true,
      });
    }
  });
}
/**
 * Dispatch a protected request through the Swift gateway. The body is
 * validated in TS and re-checked in Swift on the final bytes; no key is
 * present on this side at any point.
 */
export async function protectedDispatch(requestId: string, req: ProtectedRequest): Promise<{ status: number }> {
  validateProtectedRequest(req);
  const result = asRecord(await requireNative().protectedDispatch({
    requestId, taskId: req.taskId, projectId: req.projectId, provider: req.provider,
    endpoint: req.endpoint, body: req.body, privacy: req.privacy,
  }));
  return { status: typeof result.status === 'number' ? result.status : 0 };
}
export async function protectedRecordCost(nanos: number): Promise<void> {
  await requireNative().protectedRecordCost(nanos);
}

/**
 * AI-39: register the credential vault bridge (src/ai/credentialVault.ts).
 * Keys go into the Keychain one way; presence/hash info comes back; the
 * only raw-key return path is the explicit backup opt-in. Dispatch goes
 * through the same Swift gateway as protected tasks, with the key for the
 * requested index injected natively.
 */
function okOf(value: unknown): boolean {
  return asRecord(value).ok === true;
}

const vaultBridge: NativeVaultBridge = {
  async storeKeys(slot, keys) {
    return okOf(await requireNative().vaultStoreKeys(slot, keys));
  },
  async keyInfo(slot) {
    const result = asRecord(await requireNative().vaultKeyInfo(slot));
    return {
      count: typeof result.count === 'number' ? result.count : 0,
      hashes: Array.isArray(result.hashes) ? result.hashes.filter((h): h is string => typeof h === 'string') : [],
    };
  },
  async clearKeys(slot) {
    return okOf(await requireNative().vaultClearKeys(slot));
  },
  async copyKeys(fromSlot, toSlot) {
    return okOf(await requireNative().vaultCopyKeys(fromSlot, toSlot));
  },
  async keysForBackup(slot) {
    const result = asRecord(await requireNative().vaultKeysForBackup(slot));
    return Array.isArray(result.keys) ? result.keys.filter((k): k is string => typeof k === 'string') : [];
  },
  async storeCustomHeaders(slot, headers) {
    return okOf(await requireNative().vaultStoreCustomHeaders(slot, headers));
  },
  async customHeaderInfo(slot) {
    const result = asRecord(await requireNative().vaultCustomHeaderInfo(slot));
    return {
      names: Array.isArray(result.names) ? result.names.filter((n): n is string => typeof n === 'string') : [],
      hashes: Array.isArray(result.hashes) ? result.hashes.filter((h): h is string => typeof h === 'string') : [],
    };
  },
  async customHeadersForBackup() {
    const result = asRecord(await requireNative().vaultCustomHeadersForBackup());
    if (!Array.isArray(result.headers)) return [];
    return result.headers.flatMap((h) => {
      const row = h as { name?: unknown; value?: unknown } | null;
      return row && typeof row.name === 'string' && typeof row.value === 'string'
        ? [{ name: row.name, value: row.value }]
        : [];
    });
  },
  async bindCustomEndpoint(slot, baseUrl) {
    return okOf(await requireNative().vaultBindCustomEndpoint(slot, baseUrl));
  },
  async bindCreditsEndpoint(baseUrl) {
    return okOf(await requireNative().vaultBindCreditsEndpoint(baseUrl));
  },
  async dispatch(req: NativeDispatchRequest) {
    const result = asRecord(await requireNative().vaultDispatch({ ...req }));
    const headers: Record<string, string> = {};
    if (result.headers && typeof result.headers === 'object') {
      for (const [k, v] of Object.entries(result.headers as Record<string, unknown>)) {
        if (typeof v === 'string') headers[k] = v;
      }
    }
    return { status: typeof result.status === 'number' ? result.status : 0, headers };
  },
  async cancelDispatch(requestId) {
    await requireNative().vaultCancelDispatch(requestId);
  },
  subscribeChunks(listener) {
    return subscribeProtectedChunks(listener);
  },
};

if (native) registerNativeVault(vaultBridge);
