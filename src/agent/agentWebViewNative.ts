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
  addListener(
    event: 'onAgentWebViewEvent',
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
