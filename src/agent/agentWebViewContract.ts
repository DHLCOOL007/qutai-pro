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
 * The API is closed and typed: named session/navigation/observation/
 * action/extract/verify commands only. There is no script-string entry
 * point in either direction; Checkpoint 2B's bundled runtime is reached
 * by Swift internally, in the agent content world, and its source is
 * never exported here.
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
  | 'observationInvalidated'
  | 'runtimeNotice';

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
  /** runtimeNotice payload: 'mutationNotice' | 'runtimeReady'. */
  notice?: string;
}

/** Level A semantic tree entry: one visible control. `refId` is private
 * to the runtime's bounded map (max 250, expiring with the observation);
 * no privileged id is ever written into the DOM. */
export interface AgentRefState {
  disabled: boolean;
  checked: boolean | null;
  expanded: boolean | null;
  selected: boolean | null;
  /** Password values are masked by the runtime, never returned raw. */
  value: string | null;
  required: boolean;
  readOnly: boolean;
}

export interface AgentFormContext {
  destination: string;
  method: string;
  /** Heuristic: typing may save/send without a submit step. Gated. */
  autosaving: boolean;
  hasSubmit: boolean;
  name: string;
}

export interface AgentRef {
  refId: string;
  role: string;
  name: string;
  state: AgentRefState;
  bounds: { x: number; y: number; width: number; height: number };
  inViewport: boolean;
  form: AgentFormContext | null;
  nearbyLabel: string;
  href: string | null;
}

/** Surfaces the agent cannot see into; the owner takes over manually. */
export interface AgentOpaqueSurface {
  kind: 'canvas' | 'crossOriginIframe' | 'possibleClosedShadow';
  name: string;
  bounds: { x: number; y: number; width: number; height: number };
}

export interface AgentWebViewObservation extends AgentWebViewSessionState {
  kind: 'levelA';
  capturedAt: string;
  href: string;
  refs: AgentRef[];
  truncated: boolean;
  totalVisible: number;
  opaqueSurfaces: AgentOpaqueSurface[];
  loading: { readyState: string; busyCount: number };
}

export type AgentActKind = 'click' | 'toggle' | 'setValue' | 'selectOption' | 'submit' | 'reveal';

export interface AgentActRequest {
  observationId: string;
  refId: string;
  kind: AgentActKind;
  text?: string;
  value?: string;
  expectedRole?: string;
  expectedName?: string;
  expectedFormDestination?: string | null;
  /** Only an owner/policy decision may set this for autosaving forms. */
  allowAutosave?: boolean;
}

/** Structured act/extract/verify outcome. Failure is data, not a throw:
 * the executor and recovery roles branch on `code`. Acting never
 * substitutes a target and never falls back to coordinates. */
export interface AgentRuntimeResult extends AgentWebViewSessionState {
  ok: boolean;
  code?: string;
  detail?: string;
  kind?: string;
  href?: string;
  valueAfter?: string | null;
  expandedAfter?: boolean | null;
  checkedAfter?: boolean | null;
  stillConnected?: boolean;
  generationChanged?: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
  scrollY?: number;
  key?: string;
}

export const AGENT_ERROR_CODES = [
  'ERR_STALE_EPOCH',
  'ERR_STALE_OBSERVATION',
  'ERR_NODE_DETACHED',
  'ERR_OCCLUDED',
  'ERR_DISABLED',
  'ERR_OPAQUE_SURFACE',
  'ERR_UNRESOLVED_TARGET',
  'ERR_AUTOSAVE_GATE',
  'ERR_RUNTIME_UNAVAILABLE',
] as const;
export type AgentErrorCode = (typeof AGENT_ERROR_CODES)[number];

export type AgentExtractKind = 'auto' | 'table' | 'list' | 'article';

export interface AgentExtractRequest {
  kind: AgentExtractKind;
  sourceIndex?: number;
  maxRows?: number;
}

/** LOCAL_ONLY extraction result: read on-device by the bundled runtime,
 * zero AI calls. `rowHash` lets the caller re-verify rows against the
 * live DOM before export. */
export interface AgentExtractResult extends AgentWebViewSessionState {
  ok: boolean;
  code?: string;
  detail?: string;
  kind?: 'table' | 'list' | 'article';
  sourceIndex?: number;
  headers?: string[];
  rows?: string[][];
  rowHash?: string;
  href?: string;
  capturedAt?: string;
}

export type AgentVerifyCheckKind =
  | 'hrefChangedFrom'
  | 'hrefEquals'
  | 'textPresent'
  | 'emptyStatePresent'
  | 'resultsPresent'
  | 'refValueEquals'
  | 'refVisible'
  | 'refExpanded'
  | 'refChecked'
  | 'anyVisible';

export interface AgentVerifyCheck {
  kind: AgentVerifyCheckKind;
  refId?: string;
  value?: string;
  text?: string;
  href?: string;
  role?: string;
  nameIncludes?: string;
  expanded?: boolean;
  minCount?: number;
}

export interface AgentVerifyResult extends AgentWebViewSessionState {
  ok: boolean;
  code?: string;
  satisfied?: boolean;
  detail?: string;
  href?: string;
  loading?: { readyState: string; busyCount: number };
}

export type AgentPressKey = 'Enter' | 'Escape' | 'Tab';

export interface CreateAgentSessionOptions {
  taskId: string;
  tabId: string;
  dataStore: AgentWebViewDataStoreKind;
  initialUrl?: string;
}

/**
 * The closed command set, mirroring `AgentWebViewCommand` in Swift.
 * Cases are added here and in Swift together; each carries the identity
 * it expects so stale commands are rejected, not applied to a new
 * document.
 */
export type AgentWebViewCommand =
  | ({ type: 'createSession' } & CreateAgentSessionOptions)
  | { type: 'destroySession'; sessionId: string }
  | { type: 'navigate'; sessionId: string; url: string }
  | { type: 'loadFixture'; sessionId: string; fixtureId: string }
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
  | { type: 'getSessionState'; sessionId: string }
  | { type: 'actOnRef'; sessionId: string; request: AgentActRequest }
  | { type: 'extractPage'; sessionId: string; request: AgentExtractRequest }
  | { type: 'verifyPostCondition'; sessionId: string; check: AgentVerifyCheck }
  | { type: 'scrollPage'; sessionId: string; deltaY: number }
  | { type: 'pressKey'; sessionId: string; key: AgentPressKey };

export const AGENT_WEBVIEW_COMMAND_TYPES: readonly AgentWebViewCommand['type'][] = [
  'createSession',
  'destroySession',
  'navigate',
  'loadFixture',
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
  'actOnRef',
  'extractPage',
  'verifyPostCondition',
  'scrollPage',
  'pressKey',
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

/** Bundled Core 25 fixture ids; the only pages loadFixture may open. */
export const AGENT_FIXTURE_IDS: readonly string[] = [
  'core-01', 'core-02', 'core-03', 'core-04', 'core-05', 'core-06',
  'core-07', 'core-08', 'core-09', 'core-10', 'core-11', 'core-12',
  'core-20', 'core-22',
];

export function isAgentFixtureId(value: unknown): value is string {
  return typeof value === 'string' && AGENT_FIXTURE_IDS.includes(value);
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
  'runtimeNotice',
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
  if (typeof value.notice === 'string') event.notice = value.notice;
  return event;
}

function parseBounds(value: unknown): AgentRef['bounds'] | null {
  if (!isRecord(value)) return null;
  const { x, y, width, height } = value;
  if ([x, y, width, height].some((n) => typeof n !== 'number' || !Number.isFinite(n))) return null;
  return { x: x as number, y: y as number, width: width as number, height: height as number };
}

function parseRef(value: unknown): AgentRef | null {
  if (!isRecord(value) || !isId(value.refId)) return null;
  if (typeof value.role !== 'string' || typeof value.name !== 'string') return null;
  if (!isRecord(value.state) || typeof value.state.disabled !== 'boolean') return null;
  const bounds = parseBounds(value.bounds);
  if (!bounds || typeof value.inViewport !== 'boolean') return null;
  let form: AgentFormContext | null = null;
  if (value.form !== null && value.form !== undefined) {
    if (!isRecord(value.form) || typeof value.form.destination !== 'string') return null;
    form = {
      destination: value.form.destination,
      method: typeof value.form.method === 'string' ? value.form.method : 'get',
      autosaving: value.form.autosaving === true,
      hasSubmit: value.form.hasSubmit === true,
      name: typeof value.form.name === 'string' ? value.form.name : '',
    };
  }
  const boolOrNull = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
  return {
    refId: value.refId,
    role: value.role,
    name: value.name,
    state: {
      disabled: value.state.disabled,
      checked: boolOrNull(value.state.checked),
      expanded: boolOrNull(value.state.expanded),
      selected: boolOrNull(value.state.selected),
      value: typeof value.state.value === 'string' ? value.state.value : null,
      required: value.state.required === true,
      readOnly: value.state.readOnly === true,
    },
    bounds,
    inViewport: value.inViewport,
    form,
    nearbyLabel: typeof value.nearbyLabel === 'string' ? value.nearbyLabel : '',
    href: typeof value.href === 'string' ? value.href : null,
  };
}

export function parseObservation(value: unknown): AgentWebViewObservation | null {
  const state = parseSessionState(value);
  if (!state || !isRecord(value) || value.kind !== 'levelA') return null;
  if (typeof value.capturedAt !== 'string' || state.observationId === null) return null;
  if (typeof value.href !== 'string' || !Array.isArray(value.refs) || value.refs.length > 250) return null;
  const refs: AgentRef[] = [];
  for (const entry of value.refs) {
    const ref = parseRef(entry);
    if (!ref) return null;
    refs.push(ref);
  }
  const opaqueSurfaces: AgentOpaqueSurface[] = [];
  if (Array.isArray(value.opaqueSurfaces)) {
    for (const entry of value.opaqueSurfaces) {
      if (!isRecord(entry)) continue;
      if (entry.kind !== 'canvas' && entry.kind !== 'crossOriginIframe' && entry.kind !== 'possibleClosedShadow') continue;
      const bounds = parseBounds(entry.bounds);
      if (!bounds) continue;
      opaqueSurfaces.push({
        kind: entry.kind,
        name: typeof entry.name === 'string' ? entry.name : '',
        bounds,
      });
    }
  }
  const loading = isRecord(value.loading)
    ? {
        readyState: typeof value.loading.readyState === 'string' ? value.loading.readyState : 'complete',
        busyCount: isCount(value.loading.busyCount) ? value.loading.busyCount : 0,
      }
    : { readyState: 'complete', busyCount: 0 };
  return {
    ...state,
    kind: 'levelA',
    capturedAt: value.capturedAt,
    href: value.href,
    refs,
    truncated: value.truncated === true,
    totalVisible: isCount(value.totalVisible) ? value.totalVisible : refs.length,
    opaqueSurfaces,
    loading,
  };
}

function parseRuntimeBase<T extends AgentWebViewSessionState>(
  value: unknown,
): (T & Record<string, unknown>) | null {
  const state = parseSessionState(value);
  if (!state || !isRecord(value) || typeof value.ok !== 'boolean') return null;
  return { ...state, ...value, ok: value.ok } as unknown as T & Record<string, unknown>;
}

export function parseActResult(value: unknown): AgentRuntimeResult | null {
  return parseRuntimeBase<AgentRuntimeResult>(value);
}

export function parseExtractResult(value: unknown): AgentExtractResult | null {
  const parsed = parseRuntimeBase<AgentExtractResult>(value);
  if (!parsed) return null;
  if (parsed.ok) {
    if (!Array.isArray(parsed.rows) || !Array.isArray(parsed.headers)) return null;
    if (!parsed.rows.every((row) => Array.isArray(row) && row.every((cell) => typeof cell === 'string'))) return null;
  }
  return parsed;
}

export function parseVerifyResult(value: unknown): AgentVerifyResult | null {
  return parseRuntimeBase<AgentVerifyResult>(value);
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
