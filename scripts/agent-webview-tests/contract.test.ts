// The dedicated agent web view contract (src/agent/agentWebViewContract.ts): identity/state/event parsing,
// freshness and observation currency, bridge-reply validation, and URL/origin rules. Swift
// (modules/qutai-agent-webview) is the authority; these tests pin the TypeScript mirror.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AGENT_WORLD_NAME,
  eventFreshness,
  isAgentWebUrl,
  isObservationCurrent,
  originOf,
  originsEqual,
  parseEvent,
  parseIdentity,
  parseObservation,
  parseSessionState,
  validateBridgeReply,
  type AgentWebViewSessionState,
} from '../../src/agent/agentWebViewContract.ts';

const identity = {
  taskId: 'task-1',
  tabId: 'tab-1',
  webViewInstanceId: 'wv-1',
  sessionId: 'session-1',
  documentEpoch: 2,
  routeRevision: 3,
  observationId: 'obs-1',
  layoutRevision: 1,
  activeGeneration: 7,
  isSuspendedForNavigation: false,
};

const state: AgentWebViewSessionState = {
  ...identity,
  dataStore: 'nonPersistent',
  lifecycle: 'active',
  pauseReason: null,
  needsObservation: false,
  url: 'https://example.com/path',
  title: 'Example',
  isLoading: false,
  canGoBack: true,
  canGoForward: false,
  origin: { scheme: 'https', host: 'example.com', port: 443 },
  droppedBridgeMessages: 0,
};

test('identity and state parse exactly, and malformed payloads are refused', () => {
  assert.deepEqual(parseIdentity(identity), identity);
  assert.deepEqual(parseSessionState(state), state);
  assert.equal(parseIdentity({ ...identity, sessionId: '' }), null);
  assert.equal(parseIdentity({ ...identity, documentEpoch: -1 }), null);
  assert.equal(parseIdentity({ ...identity, activeGeneration: 1.5 }), null);
  assert.equal(parseIdentity({ ...identity, observationId: 42 }), null);
  assert.equal(parseIdentity(null), null);
  assert.equal(parseSessionState({ ...state, dataStore: 'shared' }), null);
  assert.equal(parseSessionState({ ...state, lifecycle: 'zombie' }), null);
  assert.equal(parseSessionState({ ...state, pauseReason: 'because' }), null);
  assert.equal(parseSessionState({ ...state, origin: { scheme: 'ftp', host: 'x', port: 21 } }), null);
  assert.equal(parseSessionState({ ...state, origin: null })?.origin, null);
});

test('events parse with proposal payloads; unknown kinds are dropped', () => {
  const event = parseEvent({ ...state, kind: 'newWindowProposed', proposalUrl: 'https://example.com/other' });
  assert.equal(event?.kind, 'newWindowProposed');
  assert.equal(event?.proposalUrl, 'https://example.com/other');
  assert.equal(event?.url, 'https://example.com/path');
  assert.equal(parseEvent({ ...state, kind: 'PROCESS_TERMINATED' })?.kind, 'PROCESS_TERMINATED');
  assert.equal(parseEvent({ ...state, kind: 'pageSaidSomething' }), null);
  assert.equal(parseEvent({ kind: 'stateChanged' }), null);
});

test('Level A observation requires a minted id and a bounded ref tree', () => {
  const levelA = {
    ...state,
    kind: 'levelA',
    capturedAt: '2027-01-02T00:00:00Z',
    href: 'https://example.com/path',
    refs: [
      {
        refId: 'r1', role: 'button', name: 'Save',
        state: { disabled: false, checked: null, expanded: null, selected: null, value: null, required: false, readOnly: false },
        bounds: { x: 0, y: 0, width: 100, height: 40 },
        inViewport: true, form: null, nearbyLabel: '', href: null,
      },
    ],
    truncated: false,
    totalVisible: 1,
    opaqueSurfaces: [{ kind: 'canvas', name: 'Chart', bounds: { x: 0, y: 0, width: 10, height: 10 } }],
    loading: { readyState: 'complete', busyCount: 0 },
  };
  const obs = parseObservation(levelA);
  assert.equal(obs?.kind, 'levelA');
  assert.equal(obs?.refs[0].name, 'Save');
  assert.equal(obs?.opaqueSurfaces[0].kind, 'canvas');
  assert.equal(parseObservation({ ...levelA, observationId: null }), null);
  assert.equal(parseObservation({ ...levelA, kind: 'stub' }), null);
  assert.equal(parseObservation({ ...levelA, refs: Array.from({ length: 251 }, () => levelA.refs[0]) }), null);
  assert.equal(parseObservation({ ...levelA, refs: [{ refId: 'r1' }] }), null);
});

test('freshness: same identity fresh, older generation/epoch stale, newer ahead, other session stale', () => {
  assert.equal(eventFreshness(state, state), 'fresh');
  assert.equal(eventFreshness({ ...state, activeGeneration: 6 }, state), 'stale');
  assert.equal(eventFreshness({ ...state, documentEpoch: 1 }, state), 'stale');
  assert.equal(eventFreshness({ ...state, activeGeneration: 8 }, state), 'ahead');
  assert.equal(eventFreshness({ ...state, documentEpoch: 3 }, state), 'ahead');
  assert.equal(eventFreshness({ ...state, sessionId: 'session-2' }, state), 'stale');
  assert.equal(eventFreshness({ ...state, webViewInstanceId: 'wv-2' }, state), 'stale');
  assert.equal(eventFreshness({ ...state, tabId: 'tab-2' }, state), 'stale');
});

test('an observation is current only while every revision and lifecycle still match', () => {
  assert.equal(isObservationCurrent(state, state), true);
  assert.equal(isObservationCurrent(state, { ...state, routeRevision: 4 }), false);
  assert.equal(isObservationCurrent(state, { ...state, layoutRevision: 2 }), false);
  assert.equal(isObservationCurrent(state, { ...state, observationId: 'obs-2' }), false);
  assert.equal(isObservationCurrent(state, { ...state, lifecycle: 'paused', pauseReason: 'tabHidden' }), false);
  assert.equal(isObservationCurrent(state, { ...state, isSuspendedForNavigation: true }), false);
  assert.equal(isObservationCurrent({ ...state, observationId: null }, state), false);
});

test('bridge replies: world, frame, web view, identity and origin are all checked', () => {
  const expected = {
    identity,
    origin: { scheme: 'https' as const, host: 'example.com', port: 443 },
    worldName: AGENT_WORLD_NAME,
    isMainFrame: true,
    webViewInstanceId: 'wv-1',
  };
  const reply = {
    sessionId: 'session-1',
    documentEpoch: 2,
    activeGeneration: 7,
    origin: { scheme: 'https', host: 'example.com', port: 443 },
  };
  assert.deepEqual(validateBridgeReply(reply, expected), { ok: true });
  assert.equal(validateBridgeReply(reply, { ...expected, worldName: 'page' }).ok, false);
  assert.equal(validateBridgeReply(reply, { ...expected, isMainFrame: false }).ok, false);
  assert.equal(validateBridgeReply(reply, { ...expected, webViewInstanceId: 'wv-2' }).ok, false);
  assert.equal(validateBridgeReply({ ...reply, activeGeneration: 6 }, expected).ok, false);
  assert.equal(validateBridgeReply({ ...reply, documentEpoch: 3 }, expected).ok, false);
  assert.equal(validateBridgeReply({ ...reply, sessionId: 'session-2' }, expected).ok, false);
  assert.equal(
    validateBridgeReply({ ...reply, origin: { scheme: 'https', host: 'evil.example', port: 443 } }, expected).ok,
    false,
  );
  assert.equal(
    validateBridgeReply({ ...reply, origin: { scheme: 'http', host: 'example.com', port: 80 } }, expected).ok,
    false,
  );
  assert.equal(validateBridgeReply('not a reply', expected).ok, false);
});

test('only http(s) URLs load; origins normalize default ports and case', () => {
  assert.equal(isAgentWebUrl('https://example.com'), true);
  assert.equal(isAgentWebUrl('http://example.com:8080/x'), true);
  assert.equal(isAgentWebUrl('javascript:alert(1)'), false);
  assert.equal(isAgentWebUrl('file:///etc/passwd'), false);
  assert.equal(isAgentWebUrl('data:text/html,hi'), false);
  assert.equal(isAgentWebUrl('myapp://open'), false);
  assert.equal(isAgentWebUrl('https://'), false);
  assert.equal(isAgentWebUrl(42), false);
  assert.deepEqual(originOf('https://EXAMPLE.com/path'), { scheme: 'https', host: 'example.com', port: 443 });
  assert.deepEqual(originOf('http://example.com:8080/'), { scheme: 'http', host: 'example.com', port: 8080 });
  assert.equal(originOf('myapp://open'), null);
  assert.equal(originsEqual(originOf('https://example.com/a'), originOf('https://example.com/b')), true);
  assert.equal(originsEqual(originOf('https://example.com'), originOf('https://sub.example.com')), false);
  assert.equal(originsEqual(null, originOf('https://example.com')), false);
});
