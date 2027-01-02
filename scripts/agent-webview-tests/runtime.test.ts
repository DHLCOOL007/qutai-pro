// The bundled isolated-world runtime (modules/qutai-agent-webview/ios/Resources/
// qutai-agent-runtime.js) executed in Node vm against owned HTML fixtures and a
// fake DOM: Level A tree, atomic revalidate+act, occlusion, controlled inputs,
// route/epoch expiry, opaque surfaces, extraction and mutation relevance.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeMutationObserver, IDENTITY, loadRuntime, loadRuntimeHtml, observe } from './fakeDom.ts';

function act(harness: ReturnType<typeof loadRuntime>, ref: { refId: string; role: string; name: string }, action: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return harness.dispatch({
    op: 'act',
    identity: IDENTITY,
    observationId: 'obs-1',
    refId: ref.refId,
    action,
    expected: { role: ref.role, name: ref.name },
    ...extra,
  }) as { ok: boolean; code?: string; detail?: string; valueAfter?: string; expandedAfter?: boolean };
}

test('Level A tree: visible controls with role, name, state, form context; hidden excluded; password masked', () => {
  const harness = loadRuntime('controls.html');
  const result = observe(harness);
  assert.equal(result.ok, true);
  const names = result.refs.map((r) => r.name);
  assert.ok(names.includes('Email address'));
  assert.ok(names.includes('Save changes'));
  assert.ok(names.includes('Next page'));
  assert.ok(!names.includes('Hidden button'));
  const email = result.refs.find((r) => r.name === 'Email address')!;
  assert.equal(email.role, 'textbox');
  assert.equal((email.state as { value: string }).value, 'a@example.com');
  const form = email.form as { destination: string; method: string; autosaving: boolean; hasSubmit: boolean };
  assert.equal(form.destination, 'https://example.com/save');
  assert.equal(form.method, 'post');
  assert.equal(form.hasSubmit, true);
  const password = result.refs.find((r) => r.name === 'Password')!;
  assert.equal((password.state as { value: string }).value, '••••');
  const disabled = result.refs.find((r) => r.name === 'Delete account')!;
  assert.equal((disabled.state as { disabled: boolean }).disabled, true);
  const checkbox = result.refs.find((r) => r.role === 'checkbox')!;
  assert.equal((checkbox.state as { checked: boolean }).checked, true);
});

test('opaque surfaces are reported for manual handoff (canvas, cross-origin iframe)', () => {
  const harness = loadRuntime('controls.html');
  const result = observe(harness);
  const kinds = result.opaqueSurfaces.map((s) => s.kind);
  assert.ok(kinds.includes('canvas'));
  assert.ok(kinds.includes('crossOriginIframe'));
});

test('refs are bounded at 250 and expire on a new observation', () => {
  const buttons = Array.from({ length: 300 }, (_, i) => `<button data-y="${i * 50}">B${i}</button>`).join('');
  const harness = loadRuntimeHtml(`<html><body>${buttons}</body></html>`);
  const result = observe(harness);
  assert.equal(result.refs.length, 250);
  assert.equal(result.truncated, true);
  assert.equal(harness.refCount(), 250);
  const staleRef = result.refs[0];
  observe(harness, 'obs-2');
  const outcome = harness.dispatch({
    op: 'act', identity: IDENTITY, observationId: 'obs-1', refId: staleRef.refId,
    action: { kind: 'click' }, expected: { role: 'button', name: staleRef.name },
  }) as { ok: boolean; code?: string };
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, 'ERR_STALE_OBSERVATION');
});

test('atomic act: click revalidates and executes once; drawer expands', () => {
  const harness = loadRuntime('controls.html');
  const result = observe(harness);
  const drawer = result.refs.find((r) => r.name === 'Open filters')!;
  const outcome = act(harness, drawer, { kind: 'click' });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.expandedAfter, true);
  const verify = harness.dispatch({
    op: 'verify', identity: IDENTITY, check: { kind: 'refExpanded', refId: drawer.refId },
  }) as { satisfied: boolean };
  assert.equal(verify.satisfied, true);
});

test('act failures are structured: disabled, detached, renamed, unknown ref', () => {
  const harness = loadRuntime('controls.html');
  const result = observe(harness);
  const disabled = result.refs.find((r) => r.name === 'Delete account')!;
  assert.equal(act(harness, disabled, { kind: 'click' }).code, 'ERR_DISABLED');

  const save = result.refs.find((r) => r.name === 'Save changes')!;
  const renamed = act(harness, { ...save, name: 'Save everything' }, { kind: 'click' });
  assert.equal(renamed.code, 'ERR_UNRESOLVED_TARGET');

  const unknown = act(harness, { refId: 'r9999', role: 'button', name: 'Save changes' }, { kind: 'click' });
  assert.equal(unknown.code, 'ERR_UNRESOLVED_TARGET');

  harness.document.querySelectorAll('button').find((b) => b.textContent.includes('Save'))!.remove();
  assert.equal(act(harness, save, { kind: 'click' }).code, 'ERR_NODE_DETACHED');
});

test('epoch and route changes expire refs with stale codes', () => {
  const harness = loadRuntime('controls.html');
  const result = observe(harness);
  const save = result.refs.find((r) => r.name === 'Save changes')!;
  const epochOutcome = harness.dispatch({
    op: 'act', identity: { ...IDENTITY, documentEpoch: 2 }, observationId: 'obs-1',
    refId: save.refId, action: { kind: 'click' }, expected: { role: save.role, name: save.name },
  }) as { code?: string };
  assert.equal(epochOutcome.code, 'ERR_STALE_EPOCH');

  harness.document.location.href = 'https://example.com/other-route';
  assert.equal(act(harness, save, { kind: 'click' }).code, 'ERR_STALE_OBSERVATION');
});

test('occlusion: covered and clipped controls fail ERR_OCCLUDED, clear control acts', () => {
  const harness = loadRuntime('occluded.html');
  const result = observe(harness);
  const covered = result.refs.find((r) => r.name === 'Pay now')!;
  assert.equal(act(harness, covered, { kind: 'click' }).code, 'ERR_OCCLUDED');
  const clipped = result.refs.find((r) => r.name === 'Clipped away')!;
  assert.equal(act(harness, clipped, { kind: 'click' }).code, 'ERR_OCCLUDED');
  const clear = result.refs.find((r) => r.name === 'Continue')!;
  assert.equal(act(harness, clear, { kind: 'click' }).ok, true);
});

test('controlled input: setValue writes through the native setter and verifies', () => {
  const harness = loadRuntime('controls.html');
  const result = observe(harness);
  const email = result.refs.find((r) => r.name === 'Email address')!;
  const outcome = act(harness, email, { kind: 'setValue', text: 'b@example.com' });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.valueAfter, 'b@example.com');
  const verify = harness.dispatch({
    op: 'verify', identity: IDENTITY,
    check: { kind: 'refValueEquals', refId: email.refId, value: 'b@example.com' },
  }) as { satisfied: boolean };
  assert.equal(verify.satisfied, true);
});

test('autosaving search form is gated before typing unless allowed', () => {
  const harness = loadRuntime('search.html');
  const result = observe(harness);
  const search = result.refs.find((r) => r.role === 'searchbox')!;
  const gated = act(harness, search, { kind: 'setValue', text: 'widget' });
  assert.equal(gated.code, 'ERR_AUTOSAVE_GATE');
  const allowed = act(harness, search, { kind: 'setValue', text: 'widget' }, { allowAutosave: true });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.valueAfter, 'widget');
});

test('extraction: table, list and article with row hash; re-extract verifies', () => {
  const harness = loadRuntime('search.html');
  const table = harness.dispatch({ op: 'extract', identity: IDENTITY, kind: 'table' }) as {
    ok: boolean; headers: string[]; rows: string[][]; rowHash: string; sourceIndex: number;
  };
  assert.equal(table.ok, true);
  assert.deepEqual(table.headers, ['Name', 'Price', 'Note']);
  assert.equal(table.rows.length, 4);
  const again = harness.dispatch({
    op: 'extract', identity: IDENTITY, kind: 'table', sourceIndex: table.sourceIndex,
  }) as { rowHash: string };
  assert.equal(again.rowHash, table.rowHash);

  const list = harness.dispatch({ op: 'extract', identity: IDENTITY, kind: 'list' }) as { rows: string[][] };
  assert.deepEqual(list.rows, [['Alpha widget'], ['Beta widget'], ['Gamma widget']]);

  const articleHarness = loadRuntime('article.html');
  const article = articleHarness.dispatch({ op: 'extract', identity: IDENTITY, kind: 'article' }) as {
    kind: string; rows: string[][];
  };
  assert.equal(article.kind, 'article');
  assert.ok(article.rows.some((row) => row[0].includes('First paragraph')));
});

test('mutation notices: relevant changes notify, clock text churn does not', () => {
  // Deterministic: the harness injects a manual clock, so the runtime's
  // 300 ms notice debounce fires only when runPendingTimers() is called.
  // (Sleeping 350 ms of wall-clock time flaked under load.)
  const harness = loadRuntime('controls.html');
  observe(harness);
  const observer = FakeMutationObserver.instances[0];
  assert.ok(observer, 'runtime installed a mutation observer');
  // Text-only churn (a clock): no notice is even scheduled.
  observer.trigger([{ type: 'childList', addedNodes: [{ nodeType: 3 }], removedNodes: [] }]);
  assert.equal(harness.pendingTimerCount(), 0);
  harness.runPendingTimers();
  assert.equal(harness.bridgeMessages.length, 0);
  // A new interactive node: one debounced notice, stamped identity.
  const button = harness.document.querySelectorAll('button')[0];
  observer.trigger([{ type: 'childList', addedNodes: [button], removedNodes: [] }]);
  assert.equal(harness.pendingTimerCount(), 1);
  assert.equal(harness.bridgeMessages.length, 0, 'notice is debounced, not immediate');
  harness.runPendingTimers();
  assert.equal(harness.bridgeMessages.length, 1);
  const message = harness.bridgeMessages[0] as Record<string, unknown>;
  assert.equal(message.kind, 'mutationNotice');
  assert.equal(message.sessionId, 'session-1');
  assert.equal(message.documentEpoch, 1);
});

test('no privileged ids are written into DOM attributes', () => {
  const harness = loadRuntime('controls.html');
  observe(harness);
  for (const el of harness.document.documentElement.descendants()) {
    for (const name of el.attributes.keys()) {
      assert.ok(!name.toLowerCase().includes('qutai'), `attribute ${name} leaked`);
      assert.ok(!/^data-(qutai|ref)/.test(name.toLowerCase()), `attribute ${name} leaked`);
    }
  }
});
