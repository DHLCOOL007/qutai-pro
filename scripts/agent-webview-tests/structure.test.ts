// Native structure of the dedicated agent web view (modules/qutai-agent-webview): autolinking shape,
// podspec pattern, the single agent-world bridge registration, teardown, delegate coverage, and the
// closed API surface — in particular that no script-string API is exported on either side. These read
// the Swift/TypeScript sources as text; the Swift compile itself is CI's job (no Xcode here).
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AGENT_WEBVIEW_COMMAND_TYPES } from '../../src/agent/agentWebViewContract.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

const moduleDir = 'modules/qutai-agent-webview';
const swiftFiles = readdirSync(join(ROOT, moduleDir, 'ios')).filter((f) => f.endsWith('.swift'));
const swift = swiftFiles.map((f) => read(join(moduleDir, 'ios', f))).join('\n');
const session = read(join(moduleDir, 'ios/AgentWebViewSession.swift'));
const moduleSwift = read(join(moduleDir, 'ios/QutaiAgentWebViewModule.swift'));
const tsContract = read('src/agent/agentWebViewContract.ts');
const tsNative = read('src/agent/agentWebViewNative.ts');
const tsHost = read('src/agent/AgentWebViewHost.tsx');

test('autolinking config and podspec follow the existing local-module pattern', () => {
  const config = JSON.parse(read(join(moduleDir, 'expo-module.config.json')));
  assert.deepEqual(config, { platforms: ['apple'], apple: { modules: ['QutaiAgentWebViewModule'] } });
  const podspec = read(join(moduleDir, 'ios/QutaiAgentWebView.podspec'));
  for (const needle of [
    "s.name           = 'QutaiAgentWebView'",
    ":ios => '16.4'",
    "s.swift_version  = '5.9'",
    's.static_framework = true',
    "s.dependency 'ExpoModulesCore'",
    "s.frameworks = 'WebKit'",
    '\'DEFINES_MODULE\' => \'YES\'',
    "'SWIFT_COMPILATION_MODE' => 'wholemodule'",
  ]) {
    assert.ok(podspec.includes(needle), `podspec missing: ${needle}`);
  }
  assert.ok(swift.includes('public class QutaiAgentWebViewModule: Module'));
  assert.ok(moduleSwift.includes('Name("QutaiAgentWebView")'));
});

test('zero script-string API exports; JS evaluation is confined to AgentRuntime.swift', () => {
  const runtimeSwift = read(join(moduleDir, 'ios/AgentRuntime.swift'));
  for (const file of swiftFiles) {
    if (file === 'AgentRuntime.swift') continue;
    const source = read(join(moduleDir, 'ios', file));
    assert.ok(!source.includes('evaluateJavaScript'), `${file} must not evaluate JavaScript`);
    assert.ok(!source.includes('callAsyncJavaScript'), `${file} must not dispatch JavaScript`);
  }
  // The one evaluator only ever runs the bundled runtime source or the
  // fixed dispatch body with typed arguments.
  assert.ok(runtimeSwift.includes('__qutaiAgentRuntime.dispatch(payload)'));
  assert.ok(runtimeSwift.includes('WKUserScript'));
  assert.ok(runtimeSwift.includes('forMainFrameOnly: true'));
  for (const [name, source] of [
    ['contract', tsContract],
    ['native', tsNative],
    ['host', tsHost],
  ] as const) {
    assert.ok(!source.includes('evaluateJavaScript'), `${name} must not expose evaluateJavaScript`);
    assert.ok(!source.includes('injectJavaScript'), `${name} must not expose injectJavaScript`);
  }
  // CI grep guards: none of the retired watcher literals in the new src/ files.
  for (const source of [tsContract, tsNative, tsHost]) {
    assert.ok(!/watch_chart_signal|remoteWatcher|click_at|autoApproveTrustedDomains/.test(source));
    assert.ok(!source.includes('eval(') && !source.includes('new Function'));
  }
});

test('the bridge handler is registered exactly once, in the named agent world only', () => {
  assert.equal(swift.split('addScriptMessageHandler').length - 1, 1);
  assert.ok(session.includes('WKContentWorld.world(name: Self.agentWorldName)'));
  assert.ok(session.includes('"com.dhl.qutai.agent"'));
  assert.ok(session.includes('contentWorld: world, name: Self.bridgeName'));
  assert.ok(!swift.includes('WKContentWorld.page') && !swift.includes('contentWorld: .page'), 'no page-world registration');
  assert.ok(session.includes('WKScriptMessageHandlerWithReply'));
});

test('bridge validation checks web view, world, main frame, origin and stamped identity', () => {
  for (const needle of [
    'message.webView === view',
    'message.world === world',
    'message.frameInfo.isMainFrame',
    'message.frameInfo.securityOrigin',
    'body["sessionId"]',
    'body["documentEpoch"]',
    'body["activeGeneration"]',
    'mutationNotice',
    'ERR_BRIDGE_KIND',
  ]) {
    assert.ok(session.includes(needle), `bridge validation missing: ${needle}`);
  }
});

test('explicit data stores and deterministic destroySession teardown', () => {
  assert.ok(session.includes('WKWebsiteDataStore = dataStoreKind == .default ? .default() : .nonPersistent()'));
  const destroy = session.slice(session.indexOf('func destroy()'), session.indexOf('// MARK: - Hosting'));
  for (const needle of [
    'removeScriptMessageHandler',
    'stopLoading()',
    'navigationDelegate = nil',
    'uiDelegate = nil',
    'removeAllUserScripts()',
    'removeFromSuperview()',
    'observations.forEach { $0.invalidate() }',
    'removeObserver',
    'inFlight.removeAll()',
    'webView = nil',
    'dataStore = nil',
    'agentWorld = nil',
  ]) {
    assert.ok(destroy.includes(needle), `destroy() missing: ${needle}`);
  }
});

test('navigation lifecycle: suspend, epoch on commit, re-observe on failure, process death never resubmits', () => {
  for (const needle of [
    'didStartProvisionalNavigation',
    'isSuspendedForNavigation = true',
    'didCommit',
    'documentEpoch += 1',
    'didFailProvisionalNavigation',
    'navigationFailed',
    'webViewWebContentProcessDidTerminate',
    'PROCESS_TERMINATED',
    'didReceiveServerRedirectForProvisionalNavigation',
  ]) {
    assert.ok(swift.includes(needle), `navigation lifecycle missing: ${needle}`);
  }
  const terminated = session.slice(
    session.indexOf('webViewWebContentProcessDidTerminate'),
    session.indexOf('didReceive challenge'),
  );
  assert.ok(!terminated.includes('.load(') && !terminated.includes('reload()'), 'no auto-reload on process death');
  assert.ok(!terminated.includes('goBack') && !terminated.includes('goForward'));
});

test('new windows, custom schemes, downloads and permissions are proposals or safe defaults', () => {
  for (const needle of [
    'newWindowProposed',
    'externalLinkProposed',
    'downloadProposed',
    'permissionRequested',
    'createWebViewWith',
    'shouldPerformDownload',
    'canShowMIMEType',
    'requestMediaCapturePermissionFor',
    'requestDeviceOrientationAndMotionPermissionFor',
    'decisionHandler(.deny)',
    'completionHandler(false)',
    'performDefaultHandling',
  ]) {
    assert.ok(session.includes(needle), `safe handling missing: ${needle}`);
  }
  assert.ok(!swift.includes('UIApplication.shared.open'), 'deep links are never opened by the module');
});

test('background, lock, scene, layout, zoom and orientation invalidate and pause', () => {
  for (const needle of [
    'didEnterBackgroundNotification',
    'protectedDataWillBecomeUnavailableNotification',
    'willDeactivateNotification',
    'willResignActiveNotification',
    'orientationDidChangeNotification',
    'noteHostLayout',
    'pageZoom',
    'layoutChanged',
    'tabHidden',
  ]) {
    assert.ok(swift.includes(needle), `lifecycle invalidation missing: ${needle}`);
  }
});

test('the closed command set agrees across Swift enum, module functions and TypeScript', () => {
  const enumCases = [...read(join(moduleDir, 'ios/AgentWebViewTypes.swift')).matchAll(/^\s+case (\w+)\(/gm)].map(
    (m) => m[1],
  );
  assert.deepEqual([...enumCases].sort(), [...AGENT_WEBVIEW_COMMAND_TYPES].sort());
  const asyncFunctions = [...moduleSwift.matchAll(/AsyncFunction\("(\w+)"\)/g)].map((m) => m[1]);
  // Checkpoint 3 adds the policy/ledger/transport functions beside the
  // closed session command set; AI-39 adds the credential-vault functions;
  // nothing else may appear.
  const checkpoint3 = [
    'policyClassifyAndAuthorize', 'policyConsumeApproval', 'policyPause',
    'policyResume', 'policyStop', 'policyInvalidateApprovals',
    'ledgerBeginDispatch', 'ledgerTransition', 'ledgerState',
    'ledgerRecoveryCard', 'ledgerResolveUnknown', 'protectedStoreCredential',
    'protectedHasCredential', 'protectedDispatch', 'protectedRecordCost',
    'vaultStoreKeys', 'vaultKeyInfo', 'vaultClearKeys', 'vaultCopyKeys',
    'vaultKeysForBackup', 'vaultStoreCustomHeaders', 'vaultCustomHeaderInfo',
    'vaultCustomHeadersForBackup', 'vaultBindCustomEndpoint',
    'vaultBindCreditsEndpoint', 'vaultDispatch', 'vaultCancelDispatch',
  ];
  assert.deepEqual(
    [...asyncFunctions].sort(),
    [...AGENT_WEBVIEW_COMMAND_TYPES, ...checkpoint3].sort(),
  );
  assert.ok(moduleSwift.includes('View(QutaiAgentWebViewHostView.self)'));
  assert.ok(moduleSwift.includes('Events("onAgentWebViewEvent", "onAgentPolicyEvent", "onProtectedChunk")'));
  assert.ok(tsNative.includes("requireOptionalNativeModule"));
  assert.ok(tsNative.includes('requireNativeView'));
});

test('identity carries every required field on both sides', () => {
  for (const field of [
    'taskId',
    'tabId',
    'webViewInstanceId',
    'sessionId',
    'documentEpoch',
    'routeRevision',
    'observationId',
    'layoutRevision',
    'activeGeneration',
    'isSuspendedForNavigation',
  ]) {
    assert.ok(swift.includes(field), `Swift identity missing ${field}`);
    assert.ok(tsContract.includes(field), `TS identity missing ${field}`);
  }
});

test('2B runtime is bundled as a podspec resource and never exported to TypeScript', () => {
  const podspec = read(join(moduleDir, 'ios/QutaiAgentWebView.podspec'));
  assert.ok(podspec.includes('s.resource_bundles'));
  assert.ok(podspec.includes("'QutaiAgentWebViewResources' => ['Resources/*.js', 'Resources/fixtures/*.html']"));
  const runtimeJs = read(join(moduleDir, 'ios/Resources/qutai-agent-runtime.js'));
  assert.ok(runtimeJs.includes('__qutaiAgentRuntime'));
  assert.ok(runtimeJs.includes('ERR_OCCLUDED') && runtimeJs.includes('ERR_OPAQUE_SURFACE'));
  assert.ok(runtimeJs.includes('elementsFromPoint'));
  // No coordinate fallback and no DOM attribute writes for refs.
  assert.ok(!runtimeJs.includes('setAttribute'), 'runtime must not write DOM attributes');
  for (const source of [tsContract, tsNative, tsHost]) {
    assert.ok(!source.includes('qutai-agent-runtime'), 'runtime source is never exported to RN');
    assert.ok(!source.includes('__qutaiAgentRuntime'));
  }
  // Session installs the runtime in the agent world and dispatches typed payloads.
  assert.ok(session.includes('AgentRuntime.install'));
  assert.ok(session.includes('AgentRuntime.dispatch'));
  assert.ok(!swift.includes('RUNTIME_NOT_INSTALLED'));
});

test('2B commands exist on all three sides with structured error codes', () => {
  for (const command of ['actOnRef', 'extractPage', 'verifyPostCondition', 'scrollPage', 'pressKey']) {
    assert.ok(AGENT_WEBVIEW_COMMAND_TYPES.includes(command as never), `TS missing ${command}`);
    assert.ok(moduleSwift.includes(`AsyncFunction("${command}")`), `module missing ${command}`);
  }
  for (const code of [
    'ERR_STALE_EPOCH', 'ERR_STALE_OBSERVATION', 'ERR_NODE_DETACHED', 'ERR_OCCLUDED',
    'ERR_DISABLED', 'ERR_OPAQUE_SURFACE', 'ERR_UNRESOLVED_TARGET', 'ERR_AUTOSAVE_GATE',
  ]) {
    assert.ok(swift.includes(code), `Swift missing ${code}`);
    assert.ok(tsContract.includes(code), `TS contract missing ${code}`);
  }
});
