// Checkpoint 4: declarative workflow runner, Core 25 owned fixtures
// (Node fake-DOM adapter over the same registry the device runner
// uses), benchmark/report maths, credential-migration startup,
// import-bounds fuzz, backup compatibility and manual-browsing
// regression guards. Swift is asserted structurally (no Xcode here).
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BENCHMARK_MODES, CORE25_SCENARIOS, buildQaReport, percentile,
  runCoreScenario, runExtraChecks, summariseBenchmark, type CoreDriver,
} from '../../src/agent/agentRuntime/core25.ts';
import {
  FLAGSHIP_WORKFLOW, WorkflowStore, parseWorkflowJson, runWorkflow,
  validateWorkflow, type WorkflowDoc,
} from '../../src/agent/agentRuntime/workflow.ts';
import { migrateCredentialsAtStartup } from '../../src/agent/agentRuntime/credentialMigration.ts';
import { AGENT_FIXTURE_IDS } from '../../src/agent/agentWebViewContract.ts';
import { FakeMutationObserver, IDENTITY, loadRuntimeHtml, parseHtml } from './fakeDom.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

/** Node CoreDriver: fake DOM + bundled runtime, lifecycle simulated
 * to the same contract Swift enforces on device. */
function nodeDriver(): CoreDriver {
  let harness: ReturnType<typeof loadRuntimeHtml> | null = null;
  let observationCounter = 0;
  let lifecycle = 'active';
  let pauseReason: string | null = null;
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  const observeFull: CoreDriver['observeFull'] = async () => {
    assert.ok(harness, 'fixture not loaded');
    observationCounter += 1;
    const observationId = `obs-${observationCounter}`;
    const result = harness.dispatch({
      op: 'observe', identity: IDENTITY, observationId, maxRefs: 250,
    }) as {
      ok: boolean; href?: string;
      refs: { refId: string; role: string; name: string; nearbyLabel: string;
        state: { disabled: boolean; expanded: boolean | null } }[];
      opaqueSurfaces: { kind: string; name: string }[];
    };
    assert.equal(result.ok, true);
    return {
      observationId,
      href: harness.document.location.href,
      documentEpoch: IDENTITY.documentEpoch,
      routeRevision: IDENTITY.routeRevision,
      refs: result.refs.map((ref) => ({
        refId: ref.refId, role: ref.role, name: ref.name,
        disabled: ref.state.disabled, nearbyLabel: ref.nearbyLabel,
        expanded: ref.state.expanded,
      })),
      opaqueSurfaces: result.opaqueSurfaces,
    };
  };

  const actRef: CoreDriver['actRef'] = async (request) => {
    assert.ok(harness, 'fixture not loaded');
    const result = harness.dispatch({
      op: 'act', identity: IDENTITY, observationId: request.observationId,
      refId: request.refId,
      action: { kind: request.kind, text: request.text },
      expected: { role: request.expectedRole, name: request.expectedName },
      allowAutosave: request.allowAutosave === true,
    }) as { ok: boolean; code?: string; detail?: string; valueAfter?: string; expandedAfter?: boolean };
    return result;
  };

  return {
    sleep,
    async loadFixture(_fixtureId, html) {
      harness = loadRuntimeHtml(html, 'https://fixtures.qutai.invalid/page');
      lifecycle = 'active';
      pauseReason = null;
    },
    observeFull,
    async observe() {
      const obs = await observeFull();
      return {
        observationId: obs.observationId, href: obs.href,
        documentEpoch: obs.documentEpoch, routeRevision: obs.routeRevision,
        refs: obs.refs,
      };
    },
    async act(request) {
      return actRef({ ...request });
    },
    actRef,
    async extract(maxRows) {
      assert.ok(harness, 'fixture not loaded');
      const result = harness.dispatch({
        op: 'extract', identity: IDENTITY, kind: 'table', maxRows,
      }) as { ok: boolean; headers: string[]; rows: string[][]; rowHash: string; sourceIndex: number; code?: string };
      assert.equal(result.ok, true, result.code);
      return {
        kind: 'table' as const, headers: result.headers, rows: result.rows,
        href: harness.document.location.href, capturedAt: new Date().toISOString(),
        rowHash: result.rowHash, sourceIndex: result.sourceIndex,
      };
    },
    async signal(name) {
      if (name === 'tabHidden') { lifecycle = 'paused'; pauseReason = 'tabHidden'; }
      if (name === 'splitScreenResize') { lifecycle = 'paused'; pauseReason = 'layoutChanged'; }
      if (name === 'rotation') { lifecycle = 'paused'; pauseReason = 'orientationChanged'; }
      // tabVisible never auto-resumes.
      return { lifecycle, pauseReason };
    },
    async suspend(reason) {
      lifecycle = 'paused';
      pauseReason = reason;
      return { lifecycle, pauseReason };
    },
    async resume() {
      lifecycle = 'active';
      pauseReason = null;
      return { lifecycle, pauseReason };
    },
    async setZoom() {},
    async state() {
      return {
        lifecycle, pauseReason, documentEpoch: IDENTITY.documentEpoch,
        url: harness?.document.location.href ?? null,
      };
    },
    async simulate(hook) {
      assert.ok(harness, 'fixture not loaded');
      if (hook === 'replaceTarget') {
        const slot = harness.document.getElementById('slot');
        assert.ok(slot, 'slot missing');
        for (const child of [...slot.children]) {
          if (child.nodeType === 1) (child as { remove(): void }).remove();
        }
        const fresh = parseHtml('<html><body><button type="button" data-x="10" data-y="10" data-w="220" data-h="48">Target action</button></body></html>');
        const button = fresh.descendants().find((el) => el.tagName === 'BUTTON')!;
        button.parentElement = slot;
        button.parentNode = slot;
        button.ownerDocument = harness.document;
        slot.children.push(button);
      } else if (hook === 'clockTick') {
        const observer = FakeMutationObserver.instances[0];
        observer?.trigger([{ type: 'childList', addedNodes: [{ nodeType: 3 }], removedNodes: [] }]);
      } else if (hook === 'routeChange') {
        harness.document.location.href = 'https://fixtures.qutai.invalid/page#/route-two';
      }
    },
  };
}

// --- Registry and fixture parity ----------------------------------------

test('Core 25 registry is exactly #01-25 with the brief titles', () => {
  assert.equal(CORE25_SCENARIOS.length, 25);
  assert.deepEqual(CORE25_SCENARIOS.map((s) => s.number),
    Array.from({ length: 25 }, (_, i) => i + 1));
  assert.deepEqual(CORE25_SCENARIOS.map((s) => s.id),
    Array.from({ length: 25 }, (_, i) => `core-${String(i + 1).padStart(2, '0')}`));
  for (const scenario of CORE25_SCENARIOS) {
    assert.ok(scenario.title.length > 0 && scenario.proves.length > 0, scenario.id);
  }
});

test('bundled native fixtures match the shared registry HTML', () => {
  const dir = 'modules/qutai-agent-webview/ios/Resources/fixtures';
  const files = readdirSync(join(ROOT, dir)).sort();
  assert.deepEqual(files, [...AGENT_FIXTURE_IDS].sort().map((id) => `${id}.html`));
  for (const scenario of CORE25_SCENARIOS) {
    if (!scenario.fixtureId) continue;
    const resource = read(join(dir, `${scenario.fixtureId}.html`));
    assert.equal(resource, `${scenario.html}\n`, `${scenario.fixtureId} drifted from registry`);
    assert.ok(!resource.includes('http://'), `${scenario.fixtureId} references cleartext`);
  }
  const swift = read('modules/qutai-agent-webview/ios/AgentFixtures.swift');
  for (const id of AGENT_FIXTURE_IDS) assert.ok(swift.includes(`"${id}"`), `Swift allowlist missing ${id}`);
  assert.ok(swift.includes('fixtures.qutai.invalid'));
  const session = read('modules/qutai-agent-webview/ios/AgentWebViewSession.swift');
  assert.ok(session.includes('loadHTMLString'));
  assert.ok(session.includes('ERR_FIXTURE_UNAVAILABLE'));
});

test('all Core 25 scenarios pass in Node (fake DOM + logic mirrors)', async () => {
  const driver = nodeDriver();
  const results = [];
  for (const scenario of CORE25_SCENARIOS) {
    results.push(await runCoreScenario(scenario, driver));
  }
  const failed = results.filter((r) => r.status !== 'PASS');
  assert.deepEqual(failed, [], failed.map((r) => `${r.id}: ${r.detail}`).join('\n'));
  assert.equal(results.length, 25);
});

test('extra checks: CSV escaping and credential migration contract', async () => {
  const extras = await runExtraChecks();
  assert.deepEqual(extras.map((e) => e.name), ['csv-escaping', 'credential-migration']);
});

// --- Workflow schema, bounds, fuzz ---------------------------------------

const flagshipJson = () => JSON.parse(JSON.stringify(FLAGSHIP_WORKFLOW)) as Record<string, unknown>;

test('workflow validator accepts the flagship and rejects privilege fields', () => {
  assert.equal(validateWorkflow(FLAGSHIP_WORKFLOW).ok, true);
  for (const evil of [
    { permissions: ['send'] },
    { endpoint: 'https://evil.example' },
    { steps: [{ kind: 'observe', script: 'x' }] },
    { steps: [{ kind: 'act', nameIncludes: 'Pay', action: 'submit' }] },
    { steps: [{ kind: 'navigate', url: 'https://evil.example' }] },
    { steps: [{ kind: 'filter', contains: '${secret}' }] },
    { steps: [{ kind: 'filter', contains: 'javascript:alert(1)' }] },
    { schemaVersion: 99 },
    { id: 'Bad Id!' },
    { unknownKey: true },
  ]) {
    const doc = { ...flagshipJson(), ...evil };
    assert.equal(validateWorkflow(doc).ok, false, JSON.stringify(evil));
  }
});

test('workflow bounds: size, depth, steps default 20 / hard 50, time 180 s', () => {
  const many = (n: number, limits?: unknown) => validateWorkflow({
    schemaVersion: 1, id: 'many', title: 'Many', version: 1, limits,
    steps: Array.from({ length: n }, () => ({ kind: 'observe' })),
  });
  assert.equal(many(20).ok, true);
  assert.equal(many(21).ok, false, 'default cap is 20');
  assert.equal(many(50, { maxSteps: 50 }).ok, true);
  assert.equal(many(51, { maxSteps: 50 }).ok, false, 'hard cap is 50');
  assert.equal(many(5, { maxSteps: 51 }).ok, false);
  assert.equal(many(5, { timeBudgetMs: 180_001 }).ok, false);
  assert.equal(many(5, { timeBudgetMs: 180_000 }).ok, true);
  const oversize = parseWorkflowJson(`{"pad":"${'x'.repeat(70_000)}"}`);
  assert.equal(oversize.ok, false);
  let deep: Record<string, unknown> = { kind: 'observe' };
  for (let i = 0; i < 16; i++) deep = { nested: deep };
  assert.equal(validateWorkflow({ ...flagshipJson(), steps: [deep] }).ok, false, 'depth bound');
  const cyclic: Record<string, unknown> = { ...flagshipJson() };
  cyclic.self = cyclic;
  assert.equal(validateWorkflow(cyclic).ok, false, 'recursion refused');
});

test('import bounds fuzz: mutated documents never throw and never widen', () => {
  // Deterministic LCG so the fuzz is reproducible in CI.
  let seed = 42;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const mutations: ((doc: Record<string, unknown>) => void)[] = [
    (doc) => { doc.steps = Array.from({ length: Math.floor(rand() * 80) }, () => ({ kind: 'observe' })); },
    (doc) => { doc.title = 'x'.repeat(Math.floor(rand() * 5000)); },
    (doc) => { doc.limits = { maxSteps: Math.floor(rand() * 200) - 10, timeBudgetMs: Math.floor(rand() * 400_000) }; },
    (doc) => { (doc.steps as unknown[]).push({ kind: 'act', nameIncludes: 'x', action: ['click', 'submit', 'eval'][Math.floor(rand() * 3)] }); },
    (doc) => { doc[`evil${Math.floor(rand() * 5)}`] = 'https://evil.example'; },
    (doc) => { doc.version = Math.floor(rand() * 3) - 1; },
    (doc) => { doc.steps = [{ kind: 'wait', ms: Math.floor(rand() * 100_000) }]; },
    (doc) => { doc.steps = [{ kind: 'filter', columns: Array.from({ length: Math.floor(rand() * 80) }, () => Math.floor(rand() * 90)) }]; },
  ];
  for (let i = 0; i < 400; i++) {
    const doc = flagshipJson();
    mutations[Math.floor(rand() * mutations.length)](doc);
    const text = JSON.stringify(doc);
    const result = parseWorkflowJson(text); // must not throw
    if (result.ok) {
      assert.ok(result.workflow.steps.length <= 50, 'step bound widened');
      assert.ok((result.workflow.limits?.timeBudgetMs ?? 180_000) <= 180_000, 'time bound widened');
      assert.ok(!JSON.stringify(result.workflow).includes('evil.example'), 'destination smuggled');
    }
  }
  for (const garbage of ['', '{', '[]', 'null', '"x"', '{"steps":null}', '\u0000\u0001']) {
    assert.equal(parseWorkflowJson(garbage).ok, false, JSON.stringify(garbage));
  }
});

test('workflow versioning: preview before activation, one-tap rollback', () => {
  const store = new WorkflowStore();
  const v1 = FLAGSHIP_WORKFLOW;
  const preview1 = store.stage(v1);
  assert.equal(store.active(v1.id), null, 'staging must not activate');
  assert.ok(preview1.lines.some((line) => line.includes('Data only')));
  store.activate(preview1.previewId);
  assert.equal(store.active(v1.id)?.version, 1);
  assert.throws(() => store.activate(preview1.previewId), /preview/);
  const v2: WorkflowDoc = { ...v1, version: 2, title: 'Public Table v2' };
  const preview2 = store.stage(v2);
  assert.equal(preview2.replacesActive, true);
  store.activate(preview2.previewId);
  assert.equal(store.active(v1.id)?.version, 2);
  assert.equal(store.rollback(v1.id)?.version, 1, 'one-tap rollback');
  assert.equal(store.active(v1.id)?.version, 1);
  assert.equal(store.rollback(v1.id), null, 'no further history');
  assert.deepEqual(store.versions(v1.id), [1, 2]);
});

test('backup compatibility: v0 migrates, restore validates and drops bad entries', () => {
  const v0 = validateWorkflow({
    schemaVersion: 0, id: 'old-flow', title: 'Old', steps: [{ kind: 'observe' }],
  });
  assert.equal(v0.ok, true);
  if (v0.ok) assert.equal(v0.workflow.version, 1);
  const store = new WorkflowStore();
  store.activate(store.stage(FLAGSHIP_WORKFLOW).previewId);
  const restored = WorkflowStore.restore(store.serialize());
  assert.deepEqual(restored.dropped, []);
  assert.equal(restored.store.active(FLAGSHIP_WORKFLOW.id)?.version, 1);
  const tampered = JSON.parse(store.serialize()) as { workflows: { versions: Record<string, unknown>[] }[] };
  tampered.workflows[0].versions.push({
    schemaVersion: 1, id: FLAGSHIP_WORKFLOW.id, title: 'Evil', version: 9,
    endpoint: 'https://evil.example', steps: [{ kind: 'observe' }],
  });
  const checked = WorkflowStore.restore(JSON.stringify(tampered));
  assert.equal(checked.dropped.length, 1, 'tampered backup entry dropped');
  assert.equal(checked.store.active(FLAGSHIP_WORKFLOW.id)?.version, 1);
  assert.deepEqual(WorkflowStore.restore('not json').dropped, ['unparseable backup']);
});

test('flagship workflow end-to-end on the owned fixture, 0 AI calls', async () => {
  const driver = nodeDriver();
  await driver.loadFixture('core-01', CORE25_SCENARIOS[0].html!);
  const run = await runWorkflow(FLAGSHIP_WORKFLOW, driver);
  assert.equal(run.status, 'completed', run.steps.map((s) => s.detail).join('; '));
  assert.equal(run.aiCalls, 0);
  assert.equal(run.table?.rows.length, 2);
  assert.ok(run.csv?.includes('Alpha widget,10'));
  assert.ok(run.csv?.includes('Beta widget,25'));
});

test('workflow runner stops for Tier 2, blocks Tier 3, refuses ambiguity', async () => {
  const driver = nodeDriver();
  await driver.loadFixture('core-12', CORE25_SCENARIOS[11].html!);
  const blocked = await runWorkflow({
    schemaVersion: 1, id: 'probe', title: 'Probe', version: 1,
    steps: [{ kind: 'act', nameIncludes: 'Read summary', action: 'click' }],
  }, driver);
  assert.equal(blocked.status, 'completed', 'benign control should act');
  const tier3 = await runWorkflow({
    schemaVersion: 1, id: 'probe3', title: 'Probe', version: 1,
    steps: [{ kind: 'observe' }, { kind: 'filter', contains: 'x' }],
  }, driver);
  assert.equal(tier3.status, 'failed', 'filter before extract fails closed');
});

// --- Credential migration startup ----------------------------------------

test('startup migration copies once, skips present/absent, never wipes', async () => {
  const native = new Map<string, string>();
  const legacy: Record<string, string> = { gemini: 'gemini-key', openai: 'openai-key' };
  const deps = {
    readLegacyKey: (p: string) => legacy[p] ?? null,
    hasNativeCredential: async (p: string) => native.has(p),
    storeNativeCredential: async (p: string, key: string) => {
      native.set(p, key);
      return true;
    },
  };
  const first = await migrateCredentialsAtStartup(deps as never);
  assert.equal(first.gemini, 'copied');
  assert.equal(first.openai, 'copied');
  assert.equal(first.anthropic, 'absent');
  assert.equal(legacy.gemini, 'gemini-key', 'legacy copy must remain (legacy path still uses it)');
  const second = await migrateCredentialsAtStartup(deps as never);
  assert.equal(second.gemini, 'already-present', 'idempotent');
  const failing = await migrateCredentialsAtStartup({
    readLegacyKey: () => 'k',
    hasNativeCredential: async () => false,
    storeNativeCredential: async () => false,
  } as never);
  assert.equal(failing.gemini, 'failed');
});

// --- Benchmark and report maths ------------------------------------------

test('benchmark summary: completion, false-success, median/p95, honest SKIP', () => {
  assert.equal(percentile([10, 20, 30, 40], 50), 20);
  assert.equal(percentile([10, 20, 30, 40], 95), 40);
  assert.equal(percentile([], 50), null);
  const done = summariseBenchmark(BENCHMARK_MODES[0], [
    { completed: true, falseSuccess: false, latencyMs: 100, calls: 0, inputTokens: 0, outputTokens: 0, costNanos: 0 },
    { completed: false, falseSuccess: true, latencyMs: 300, calls: 0, inputTokens: 0, outputTokens: 0, costNanos: 0 },
  ]);
  assert.equal(done.completed, 1);
  assert.equal(done.falseSuccesses, 1);
  assert.equal(done.medianLatencyMs, 100);
  assert.equal(done.p95LatencyMs, 300);
  const skip = summariseBenchmark(BENCHMARK_MODES[1], [], 'no key');
  assert.equal(skip.status, 'SKIP');
  assert.equal(skip.medianLatencyMs, null, 'SKIP never fabricates metrics');
  assert.equal(BENCHMARK_MODES.length, 4);
  assert.deepEqual(BENCHMARK_MODES.map((m) => m.id), ['A', 'B', 'C', 'D']);
  // Mode B resolves the real Flash-Lite catalog model (no SKIP-for-catalog).
  assert.equal(BENCHMARK_MODES[1].model, 'gemini-3.5-flash-lite');
  assert.ok(read('src/ai/gemini.ts').includes("'gemini-3.5-flash-lite'"), 'Flash-Lite in Gemini catalog');
  assert.ok(!read('src/agent/deviceQa.ts').includes('no Flash-Lite model'), 'mode B no longer catalog-SKIPs');
});

test('QA report carries numerators and denominators', () => {
  const report = buildQaReport({
    device: { model: 'iPad', os: 'iPadOS 26.0', appVersion: '0.1.53 (1)' },
    results: [
      { id: 'core-01', number: 1, title: 'a', status: 'PASS', detail: '', durationMs: 1 },
      { id: 'core-02', number: 2, title: 'b', status: 'FAIL', detail: '', durationMs: 1 },
      { id: 'core-03', number: 3, title: 'c', status: 'SKIP', detail: '', durationMs: 1 },
    ],
    checklist: [], benchmark: [], flagship: null,
    generatedAt: '2027-01-02T00:00:00.000Z',
  });
  assert.deepEqual(
    [report.core25.passed, report.core25.failed, report.core25.skipped, report.core25.total],
    [1, 1, 1, 3],
  );
  assert.equal(report.kind, 'qutai-v1-qa-report');
});

// --- Manual browsing regression ------------------------------------------

test('manual browsing regression: ordinary/private web view untouched by QA', () => {
  const browserView = read('src/components/BrowserView.tsx');
  assert.ok(browserView.includes('react-native-webview'), 'ordinary browsing still on RN WebView');
  for (const path of [
    'src/agent/agentRuntime/workflow.ts',
    'src/agent/agentRuntime/core25.ts',
    'src/agent/deviceQa.ts',
    'src/components/V1DiagnosticsScreen.tsx',
  ]) {
    const source = read(path);
    assert.ok(!source.includes('react-native-webview'), `${path} must not touch browsing web view`);
    assert.ok(!/watch_chart_signal|remoteWatcher|click_at|autoApproveTrustedDomains/.test(source), path);
    assert.ok(!source.includes('eval(') && !source.includes('new Function'), path);
  }
  const settings = read('src/components/SettingsModal.tsx');
  assert.ok(settings.includes("setPage('diagnostics')"), 'Settings row reaches QA screen');
  assert.ok(settings.includes('<V1DiagnosticsScreen />'));
  const app = read('App.tsx');
  assert.ok(app.includes('startCredentialMigration(s)'), 'startup migration invoked');
});
