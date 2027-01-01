/**
 * Contract for the dedicated agent web view (Checkpoint 2A): pure types and
 * validators, no React Native imports, so the rules are unit-testable
 * off-device (scripts/agent-webview-tests).
 *
 * Native side: modules/qutai-agent-webview (Swift). Swift is the authority
 * for identity and bridge validation; this file mirrors the same rules so
 * stale events and replies can also be dropped in TypeScript. Where the
 * two disagree, Swift wins and this file is the bug.
 *
 * The API is closed and typed: named session/navigation/observation
 * commands only. There is no script-string entry point in either
 * direction, and Checkpoint 2B extends the command union with typed
 * observation/action cases instead of adding one.
 */

export const AGENT_WEBVIEW_MODULE_NAME = 'QutaiAgentWebView';
export const AGENT_WEBVIEW_HOST_VIEW_NAME = 'QutaiAgentWebViewHostView';
/** Named WKContentWorld the bridge handler is registered in, exclusively. */
export const AGENT_WORLD_NAME = 'com.dhl.qutai.agent';
export const AGENT_BRIDGE_NAME = 'qutaiAgentBridge';

/** Chosen once at createSession; switching stores means a new session. */
export type AgentWebViewDataStoreKind = 'default' | 'nonPersistent';

export type AgentWebViewPauseReason =
  | 'ownerSuspended'
  | 'appBackgrounded'
  | 'deviceLocked'
  | 'sceneDeactivated'
  | 'tabHidden'
  | 'layoutChanged'
  | 'pageZoomChanged'
  | 'orientationChanged'
  | 'processTerminated'
  | 'permissionRequested';

/** RN-reported tab signals. They only pause/invalidate; visibility
 * returning never resumes — resuming is an owner action plus a fresh
 * observation. */
export type AgentWebViewLifecycleSignal = 'tabHidden' | 'tabVisible' | 'splitScreenResize' | 'rotation';

export interface AgentWebViewIdentity {
  taskId: string;
  tabId: string;
  webViewInstanceId: string;
  sessionId: string;
  /** Increments on every committed document (incl. history restoration
   * and web-content process replacement). */
  documentEpoch: number;
  /** Increments on route changes (SPA history, redirects) and commits. */
  routeRevision: number;
  observationId: string | null;
  layoutRevision: number;
  /** Increments on every invalidation; older-stamped callbacks are late. */
  activeGeneration: number;
  isSuspendedForNavigation: boolean;
}

export interface AgentWebViewOrigin {
  scheme: 'http' | 'https';
  host: string;
  port: number;
}

export interface AgentWebViewSessionState extends AgentWebViewIdentity {
  dataStore: AgentWebViewDataStoreKind;
  lifecycle: 'active' | 'paused' | 'destroyed';
  pauseReason: AgentWebViewPauseReason | null;
  needsObservation: boolean;
  url: string | null;
  title: string | null;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  origin: AgentWebViewOrigin | null;
  droppedBridgeMessages: number;
}

/** Proposal kinds mean the page asked and native did not act; only an
 * owner decision may follow up. Deep links are proposed, never opened. */
export type AgentWebViewEventKind =
  | 'sessionCreated'
  | 'sessionDestroyed'
  | 'stateChanged'
  | 'navigationSuspended'
  | 'documentCommitted'
  | 'navigationFinished'
  | 'navigationFailed'
  | 'PROCESS_TERMINATED'
  | 'newWindowProposed'
  | 'externalLinkProposed'
  | 'downloadProposed'
  | 'permissionRequested'
  | 'paused'
  | 'resumed'
  | 'observationInvalidated';

export interface AgentWebViewEvent extends AgentWebViewSessionState {
  kind: AgentWebViewEventKind;
  /** Proposal payloads, when present. Distinct from the session `url`. */
  proposalUrl?: string;
  scheme?: string;
  mimeType?: string;
  isMainFrame?: boolean;
  permission?: string;
  host?: string;
  errorCode?: number;
  errorDomain?: string;
}

/** 2A observation stub: identity-bound page facts native already knows.
 * 2B replaces the payload with the bundled runtime's snapshot, validated
 * against this same identity. */
export interface AgentWebViewObservation extends AgentWebViewSessionState {
  kind: 'stub';
  capturedAt: string;
}

export interface CreateAgentSessionOptions {
  taskId: string;
  tabId: string;
  dataStore: AgentWebViewDataStoreKind;
  initialUrl?: string;
}

/**
 * The closed command set, mirroring `AgentWebViewCommand` in Swift.
 * 2B adds cases here and in Swift together; each new case must carry the
 * identity it expects so stale commands are rejected, not applied to a
 * new document.
 */
export type AgentWebViewCommand =
  | ({ type: 'createSession' } & CreateAgentSessionOptions)
  | { type: 'destroySession'; sessionId: string }
  | { type: 'navigate'; sessionId: string; url: string }
  | { type: 'goBack'; sessionId: string }
  | { type: 'goForward'; sessionId: string }
  | { type: 'reload'; sessionId: string }
  | { type: 'stopLoading'; sessionId: string }
  | { type: 'suspendSession'; sessionId: string; reason: AgentWebViewPauseReason }
  | { type: 'resumeSession'; sessionId: string }
  | { type: 'requestObservation'; sessionId: string }
  | { type: 'invalidateObservation'; sessionId: string; reason: string }
  | { type: 'setPageZoom'; sessionId: string; zoom: number }
  | { type: 'signalLifecycle'; sessionId: string; signal: AgentWebViewLifecycleSignal }
  | { type: 'getSessionState'; sessionId: string };

export const AGENT_WEBVIEW_COMMAND_TYPES: readonly AgentWebViewCommand['type'][] = [
  'createSession',
  'destroySession',
  'navigate',
  'goBack',
  'goForward',
  'reload',
  'stopLoading',
  'suspendSession',
  'resumeSession',
  'requestObservation',
  'invalidateObservation',
  'setPageZoom',
  'signalLifecycle',
  'getSessionState',
];

/** Only http(s) may load in the agent web view. */
export function isAgentWebUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 8192) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.length > 0;
  } catch {
    return false;
  }
}

export function originOf(value: string | null | undefined): AgentWebViewOrigin | null {
  if (!isAgentWebUrl(value)) return null;
  const url = new URL(value);
  const scheme = url.protocol === 'https:' ? 'https' : 'http';
  return {
    scheme,
    host: url.hostname.toLowerCase(),
    port: url.port ? Number(url.port) : scheme === 'https' ? 443 : 80,
  };
}

export function originsEqual(a: AgentWebViewOrigin | null, b: AgentWebViewOrigin | null): boolean {
  return a !== null && b !== null && a.scheme === b.scheme && a.host === b.host && a.port === b.port;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

const PAUSE_REASONS: readonly string[] = [
  'ownerSuspended',
  'appBackgrounded',
  'deviceLocked',
  'sceneDeactivated',
  'tabHidden',
  'layoutChanged',
  'pageZoomChanged',
  'orientationChanged',
  'processTerminated',
  'permissionRequested',
];

const EVENT_KINDS: readonly string[] = [
  'sessionCreated',
  'sessionDestroyed',
  'stateChanged',
  'navigationSuspended',
  'documentCommitted',
  'navigationFinished',
  'navigationFailed',
  'PROCESS_TERMINATED',
  'newWindowProposed',
  'externalLinkProposed',
  'downloadProposed',
  'permissionRequested',
  'paused',
  'resumed',
  'observationInvalidated',
];

export function parseIdentity(value: unknown): AgentWebViewIdentity | null {
  if (!isRecord(value)) return null;
  if (!isId(value.taskId) || !isId(value.tabId) || !isId(value.webViewInstanceId) || !isId(value.sessionId)) {
    return null;
  }
  if (
    !isCount(value.documentEpoch) ||
    !isCount(value.routeRevision) ||
    !isCount(value.layoutRevision) ||
    !isCount(value.activeGeneration)
  ) {
    return null;
  }
  if (value.observationId !== null && !isId(value.observationId)) return null;
  if (typeof value.isSuspendedForNavigation !== 'boolean') return null;
  return {
    taskId: value.taskId,
    tabId: value.tabId,
    webViewInstanceId: value.webViewInstanceId,
    sessionId: value.sessionId,
    documentEpoch: value.documentEpoch,
    routeRevision: value.routeRevision,
    observationId: value.observationId,
    layoutRevision: value.layoutRevision,
    activeGeneration: value.activeGeneration,
    isSuspendedForNavigation: value.isSuspendedForNavigation,
  };
}

function parseOrigin(value: unknown): AgentWebViewOrigin | null {
  if (value === null) return null;
  if (!isRecord(value)) return null;
  if (value.scheme !== 'http' && value.scheme !== 'https') return null;
  if (typeof value.host !== 'string' || value.host.length === 0) return null;
  if (!isCount(value.port) || value.port > 65535) return null;
  return { scheme: value.scheme, host: value.host.toLowerCase(), port: value.port };
}

export function parseSessionState(value: unknown): AgentWebViewSessionState | null {
  const identity = parseIdentity(value);
  if (!identity || !isRecord(value)) return null;
  if (value.dataStore !== 'default' && value.dataStore !== 'nonPersistent') return null;
  if (value.lifecycle !== 'active' && value.lifecycle !== 'paused' && value.lifecycle !== 'destroyed') return null;
  if (value.pauseReason !== null && !PAUSE_REASONS.includes(value.pauseReason as string)) return null;
  if (typeof value.needsObservation !== 'boolean') return null;
  if (value.url !== null && typeof value.url !== 'string') return null;
  if (value.title !== null && typeof value.title !== 'string') return null;
  if (typeof value.isLoading !== 'boolean' || typeof value.canGoBack !== 'boolean' || typeof value.canGoForward !== 'boolean') {
    return null;
  }
  if (!isCount(value.droppedBridgeMessages)) return null;
  const origin = parseOrigin(value.origin);
  if (value.origin !== null && origin === null) return null;
  return {
    ...identity,
    dataStore: value.dataStore,
    lifecycle: value.lifecycle,
    pauseReason: value.pauseReason as AgentWebViewPauseReason | null,
    needsObservation: value.needsObservation,
    url: value.url,
    title: value.title,
    isLoading: value.isLoading,
    canGoBack: value.canGoBack,
    canGoForward: value.canGoForward,
    origin,
    droppedBridgeMessages: value.droppedBridgeMessages,
  };
}

export function parseEvent(value: unknown): AgentWebViewEvent | null {
  const state = parseSessionState(value);
  if (!state || !isRecord(value) || !EVENT_KINDS.includes(value.kind as string)) return null;
  const event: AgentWebViewEvent = { ...state, kind: value.kind as AgentWebViewEventKind };
  if (typeof value.proposalUrl === 'string') event.proposalUrl = value.proposalUrl;
  if (typeof value.scheme === 'string') event.scheme = value.scheme;
  if (typeof value.mimeType === 'string') event.mimeType = value.mimeType;
  if (typeof value.isMainFrame === 'boolean') event.isMainFrame = value.isMainFrame;
  if (typeof value.permission === 'string') event.permission = value.permission;
  if (typeof value.host === 'string') event.host = value.host;
  if (typeof value.errorCode === 'number') event.errorCode = value.errorCode;
  if (typeof value.errorDomain === 'string') event.errorDomain = value.errorDomain;
  return event;
}

export function parseObservation(value: unknown): AgentWebViewObservation | null {
  const state = parseSessionState(value);
  if (!state || !isRecord(value) || value.kind !== 'stub') return null;
  if (typeof value.capturedAt !== 'string' || state.observationId === null) return null;
  return { ...state, kind: 'stub', capturedAt: value.capturedAt };
}

/**
 * An event is fresh only for the exact session/document/generation the
 * caller currently believes in. Anything older is a late callback and is
 * discarded; a newer generation means the caller's identity is stale and
 * it must re-read state instead of applying the event blindly.
 */
export function eventFreshness(
  event: AgentWebViewIdentity,
  current: AgentWebViewIdentity,
): 'fresh' | 'stale' | 'ahead' {
  if (
    event.sessionId !== current.sessionId ||
    event.webViewInstanceId !== current.webViewInstanceId ||
    event.taskId !== current.taskId ||
    event.tabId !== current.tabId
  ) {
    return 'stale';
  }
  if (event.documentEpoch < current.documentEpoch || event.activeGeneration < current.activeGeneration) {
    return 'stale';
  }
  if (event.documentEpoch > current.documentEpoch || event.activeGeneration > current.activeGeneration) {
    return 'ahead';
  }
  return 'fresh';
}

/** An observation may be acted on only while every revision it was minted
 * under is still current and the session is neither paused nor navigating. */
export function isObservationCurrent(
  observation: AgentWebViewSessionState,
  current: AgentWebViewSessionState,
): boolean {
  return (
    observation.observationId !== null &&
    observation.observationId === current.observationId &&
    eventFreshness(observation, current) === 'fresh' &&
    observation.routeRevision === current.routeRevision &&
    observation.layoutRevision === current.layoutRevision &&
    current.lifecycle === 'active' &&
    !current.isSuspendedForNavigation
  );
}

export interface BridgeReplyExpectation {
  identity: AgentWebViewIdentity;
  /** The committed origin the reply must come from. */
  origin: AgentWebViewOrigin;
  /** Content world the message arrived in; must be the agent world. */
  worldName: string;
  isMainFrame: boolean;
  /** Instance id of the web view the message arrived from. */
  webViewInstanceId: string;
}

/**
 * Mirror of the Swift bridge validation, for replies that reach
 * TypeScript in 2B. Swift validates first (web view identity, world
 * identity, main frame, security origin); this re-checks the stamped
 * identity so a reply minted for an older document/generation is dropped
 * even if it was valid when sent.
 */
export function validateBridgeReply(
  reply: unknown,
  expected: BridgeReplyExpectation,
): { ok: true } | { ok: false; code: string } {
  if (expected.worldName !== AGENT_WORLD_NAME) return { ok: false, code: 'ERR_BRIDGE_WORLD' };
  if (!expected.isMainFrame) return { ok: false, code: 'ERR_BRIDGE_FRAME' };
  if (expected.webViewInstanceId !== expected.identity.webViewInstanceId) {
    return { ok: false, code: 'ERR_BRIDGE_WEBVIEW' };
  }
  if (!isRecord(reply)) return { ok: false, code: 'ERR_BRIDGE_IDENTITY' };
  if (
    reply.sessionId !== expected.identity.sessionId ||
    reply.documentEpoch !== expected.identity.documentEpoch ||
    reply.activeGeneration !== expected.identity.activeGeneration
  ) {
    return { ok: false, code: 'ERR_BRIDGE_IDENTITY' };
  }
  const replyOrigin = parseOrigin(reply.origin);
  if (!originsEqual(replyOrigin, expected.origin)) return { ok: false, code: 'ERR_BRIDGE_ORIGIN' };
  return { ok: true };
}
