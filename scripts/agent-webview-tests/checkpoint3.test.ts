// Checkpoint 3: four-tier policy, approval binding/expiry, seven-state WAL
// ledger with crash recovery + UNKNOWN_OUTCOME, privacy leak markers in
// every context, credential-never-in-JS audit, redirect/endpoint/billing/
// fallback guards. Swift is asserted structurally (no Xcode here); the TS
// mirrors carry the executable state machines.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ApprovalStore, TaskControl, TIER3_PATTERNS, bindingFor, classifyAction,
  createPolicyHook, payloadHash, type PolicyActionDescriptor,
} from '../../src/agent/agentRuntime/policy.ts';
import {
  ActionLedger, LedgerCommitError, MemoryWalStore,
} from '../../src/agent/agentRuntime/ledger.ts';
import {
  FORBIDDEN_ATTACHMENT_CONTEXTS, billingDescription, buildSanitisedPayload,
  buildVisualPayload, checkSerializedBody, resolvePrivacyMode,
  visualPayloadMatchesObservation,
} from '../../src/agent/agentRuntime/privacy.ts';
import {
  PROTECTED_ENDPOINTS, ProtectedBudgets, ProtectedChunkFeed,
  isAllowlistedEndpoint, migrateCredential, redirectDecision,
  validateProtectedRequest,
} from '../../src/agent/agentRuntime/protectedTransport.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

function descriptor(over: Partial<PolicyActionDescriptor> = {}): PolicyActionDescriptor {
  return {
    actionId: 'a1', taskId: 't1', target: 'ref-1:button:Next', effect: 'paginate',
    label: 'Next page', origin: 'https://example.com', documentEpoch: 1, routeRevision: 2,
    ...over,
  };
}

// --- Policy tiers -----------------------------------------------------------

test('tier 0 observation and tier 1 known-reversible are auto', () => {
  assert.equal(classifyAction(descriptor({ effect: 'observe', label: 'Read' })).tier, 0);
  assert.equal(classifyAction(descriptor({ effect: 'extract', label: 'Table' })).tier, 0);
  assert.equal(classifyAction(descriptor({ effect: 'filter', label: 'Filter by size' })).tier, 1);
  assert.equal(classifyAction(descriptor({ effect: 'accordion', label: 'Expand details' })).tier, 1);
  assert.equal(classifyAction(descriptor({ effect: 'searchInScope', label: 'Search' })).tier, 1);
});

test('tier 2 external consequences need owner approval', () => {
  for (const effect of ['message', 'publish', 'submit', 'upload', 'accountEdit'] as const) {
    assert.equal(classifyAction(descriptor({ effect, label: 'Go' })).tier, 2, effect);
  }
  assert.equal(classifyAction(descriptor({ crossOrigin: true })).tier, 2);
  assert.equal(classifyAction(descriptor({ effect: 'typeLocal', autosaving: true, label: 'Note' })).tier, 2);
});

test('unknown semantics default upward, never to auto', () => {
  assert.equal(classifyAction(descriptor({ effect: 'unknown', label: 'Zqx' })).tier, 2);
  // Reversible-looking effect with a consequential label goes up too.
  assert.equal(classifyAction(descriptor({ effect: 'toggleReversible', label: 'Send' })).tier, 2);
});

test('tier 3 hard block: effects and labels, wins over tier 2 vocabulary', () => {
  for (const effect of ['purchase', 'trade', 'transfer', 'walletSign', 'password', 'otp',
    'accountDeletion', 'credentialExport', 'securityChange', 'arbitraryCode'] as const) {
    assert.equal(classifyAction(descriptor({ effect, label: 'Go' })).tier, 3, effect);
  }
  assert.equal(classifyAction(descriptor({ effect: 'message', label: 'Send payment' })).tier, 3);
  assert.equal(classifyAction(descriptor({ effect: 'submit', label: 'Delete account' })).tier, 3);
  assert.equal(classifyAction(descriptor({ effect: 'unknown', label: 'Enter OTP' })).tier, 3);
});

test('approval is single-use, short-lived and bound to the exact effect', () => {
  const store = new ApprovalStore();
  const d = descriptor({ effect: 'message', label: 'Send', recipient: 'sam@example.com', payloadPreview: 'hello' });
  const record = store.issue(bindingFor(d), 1_000);
  // Modified payload voids it.
  const modified = descriptor({ ...d, payloadPreview: 'hello!' });
  assert.deepEqual(store.consume(record.approvalId, bindingFor(modified), 2_000), { ok: false, reason: 'modified' });

  const second = store.issue(bindingFor(d), 1_000);
  assert.deepEqual(store.consume(second.approvalId, bindingFor(d), 2_000), { ok: true });
  assert.deepEqual(store.consume(second.approvalId, bindingFor(d), 2_000), { ok: false, reason: 'already-used' });

  const third = store.issue(bindingFor(d), 1_000);
  assert.deepEqual(store.consume(third.approvalId, bindingFor(d), 1_000 + 61_000), { ok: false, reason: 'expired' });

  // Epoch/route movement (navigation) is a binding change.
  const fourth = store.issue(bindingFor(d), 1_000);
  assert.equal(store.consume(fourth.approvalId, bindingFor(descriptor({ ...d, documentEpoch: 2 })), 2_000).ok, false);
});

test('auto-reject on background/navigation/cancel; stop revokes and blocks work', () => {
  const store = new ApprovalStore();
  const control = new TaskControl(store);
  const d = descriptor({ effect: 'publish', label: 'Post' });
  const a = store.issue(bindingFor(d), 0);
  store.rejectAll('background');
  assert.deepEqual(store.consume(a.approvalId, bindingFor(d), 1), { ok: false, reason: 'background' });
  const b = store.issue(bindingFor(d), 0);
  control.pause();
  assert.equal(control.mayStartWork().ok, false);
  control.resume();
  assert.equal(control.mayStartWork().ok, true);
  control.stop('t1');
  assert.deepEqual(store.consume(b.approvalId, bindingFor(d), 1), { ok: false, reason: 'stopped' });
  assert.equal(control.mayStartWork().ok, false);
  control.resume(); // stop is terminal for the task
  assert.equal(control.mayStartWork().ok, false);
});

test('payload hash is SHA-256 over UTF-8: known vectors, stable, edit-sensitive', () => {
  // FIPS 180-4 known vectors, with the version prefix the ledger persists.
  assert.equal(
    payloadHash(''),
    'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
  assert.equal(
    payloadHash('abc'),
    'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  assert.equal(
    payloadHash('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
    'sha256:248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
  );
  assert.match(payloadHash('hello'), /^sha256:[0-9a-f]{64}$/);
  assert.equal(payloadHash('hello'), payloadHash('hello'));
  assert.notEqual(payloadHash('hello'), payloadHash('hellp'));
  // Oracle cross-check (node:crypto, UTF-8): padding boundaries, multi-block,
  // non-ASCII and lone surrogates must hash byte-identically to Swift's
  // CryptoKit over Data(preview.utf8).
  for (const s of [
    'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'a'.repeat(119),
    'a'.repeat(1000), 'नमस्ते दुनिया', 'emoji 😀🔐', 'café — naïve',
    '\ud800 lone', 'lone \udfff', 'mixed Aé😀z'.repeat(50),
  ]) {
    assert.equal(
      payloadHash(s),
      `sha256:${createHash('sha256').update(s, 'utf8').digest('hex')}`,
      JSON.stringify(s.slice(0, 24)),
    );
  }
});

test('one-byte payload drift voids the approval binding', () => {
  const store = new ApprovalStore();
  const d = descriptor({
    effect: 'message', label: 'Send', recipient: 'sam@example.com', payloadPreview: 'hello',
  });
  const record = store.issue(bindingFor(d), 1_000);
  // Single byte changed, same length: hash must differ and consume must fail.
  const drifted = descriptor({ ...d, payloadPreview: 'hellp' });
  assert.notEqual(bindingFor(drifted).payloadHash, bindingFor(d).payloadHash);
  assert.deepEqual(
    store.consume(record.approvalId, bindingFor(drifted), 2_000),
    { ok: false, reason: 'modified' },
  );
  // A legacy bare 16-hex hash (pre-V1.0.1 ledger row) can never match a
  // fresh binding, so it can never authorise dispatch.
  const legacy = { ...bindingFor(d), payloadHash: '0123456789abcdef' };
  const second = store.issue(legacy, 1_000);
  assert.deepEqual(
    store.consume(second.approvalId, bindingFor(d), 2_000),
    { ok: false, reason: 'modified' },
  );
});

test('policy hook without native kernel fails closed; with kernel defers to Swift', async () => {
  const workspace = { taskId: 't1' } as never;
  const observation = {
    documentEpoch: 1, routeRevision: 1, href: 'https://example.com/',
    origin: { scheme: 'https', host: 'example.com', port: 443 },
  } as never;
  const ref = (name: string) => ({
    refId: 'r1', role: 'button', name, form: null, href: null,
  }) as never;
  const local = createPolicyHook();
  assert.equal((await local.beforeAct({ action: 'click', ref: ref('Next page'), observation, workspace })).allow, true);
  const tier2 = await local.beforeAct({ action: 'submit', ref: ref('Send'), observation, workspace });
  assert.equal(tier2.allow, false);
  const tier3 = await local.beforeAct({ action: 'click', ref: ref('Buy now'), observation, workspace });
  assert.equal(tier3.allow, false);
  assert.ok('denied' in tier3);

  let seen: PolicyActionDescriptor | undefined;
  const kernel = {
    async classifyAndAuthorize(d: PolicyActionDescriptor) {
      seen = d;
      return { tier: 2 as const, decision: 'allow' as const, approvalId: 'approval-9', reason: 'owner' };
    },
  };
  const wired = createPolicyHook(kernel);
  const decision = await wired.beforeAct({ action: 'submit', ref: ref('Send'), observation, workspace });
  assert.equal(decision.allow, true);
  if (decision.allow) assert.equal(decision.approvalId, 'approval-9');
  assert.equal(seen?.taskId, 't1');
});

// --- Ledger -----------------------------------------------------------------

function propose(ledger: ActionLedger, id = 'a1') {
  return ledger.propose({
    actionId: id, taskId: 't1', tier: 2, summary: 'Send message',
    origin: 'https://example.com', recipient: 'sam@example.com',
    payloadHash: payloadHash('secret body'),
  });
}

test('ledger seven states and legal transitions only', () => {
  const ledger = new ActionLedger(new MemoryWalStore(), { privateMode: false });
  propose(ledger);
  assert.equal(ledger.get('a1')?.state, 'PENDING_APPROVAL');
  assert.throws(() => ledger.beginVerify('a1'));
  ledger.policyChecked('a1', 'tier 2');
  ledger.authorized('a1', 'approval-1');
  ledger.beginDispatch('a1');
  assert.equal(ledger.get('a1')?.state, 'DISPATCHING');
  ledger.beginVerify('a1');
  ledger.confirm('a1', 'machine');
  assert.equal(ledger.get('a1')?.state, 'CONFIRMED');
  assert.equal(ledger.get('a1')?.confirmation, 'machine');
  assert.throws(() => ledger.cancel('a1'));
  assert.deepEqual(
    ledger.auditTrail().map((e) => e.kind),
    ['proposed', 'policy_checked', 'authorized', 'dispatched'],
  );
});

test('write-ahead: failed DISPATCHING commit aborts and state does not move', () => {
  const store = new MemoryWalStore();
  const ledger = new ActionLedger(store, { privateMode: false });
  propose(ledger);
  store.failNextAppend = true;
  assert.throws(() => ledger.beginDispatch('a1'), LedgerCommitError);
  assert.equal(ledger.get('a1')?.state, 'PENDING_APPROVAL');
});

test('crash recovery: DISPATCHING/VERIFYING reconcile to UNKNOWN_OUTCOME', () => {
  const store = new MemoryWalStore();
  const before = new ActionLedger(store, { privateMode: false });
  propose(before, 'a1');
  before.beginDispatch('a1'); // crash after write-ahead, before outcome
  propose(before, 'a2');
  before.beginDispatch('a2');
  before.beginVerify('a2'); // crash while verifying
  propose(before, 'a3');
  before.beginDispatch('a3');
  before.beginVerify('a3');
  before.confirm('a3', 'machine');

  const recovered = ActionLedger.recover(store);
  assert.equal(recovered.get('a1')?.state, 'UNKNOWN_OUTCOME');
  assert.equal(recovered.get('a2')?.state, 'UNKNOWN_OUTCOME');
  assert.equal(recovered.get('a3')?.state, 'CONFIRMED');
  assert.ok(recovered.auditTrail().some((e) => e.kind === 'reconciling'));
  // Never auto-retried: no transition back to DISPATCHING exists.
  assert.throws(() => recovered.beginDispatch('a1'));
});

test('UNKNOWN resolution: receipt check or owner decision with duplicate warning', () => {
  const store = new MemoryWalStore();
  const ledger = new ActionLedger(store, { privateMode: false });
  propose(ledger, 'a1');
  ledger.beginDispatch('a1');
  ledger.markUnknown('a1');
  assert.throws(() => ledger.resolveUnknown('a1', {
    route: 'ownerDecision', outcome: 'confirmed', duplicateWarningShown: false,
  }));
  const card = ledger.recoveryCard('a1');
  assert.equal(card.duplicateWarning, true);
  assert.ok(!JSON.stringify(card).includes('secret body'), 'recovery card must not carry raw payload');
  ledger.resolveUnknown('a1', { route: 'ownerDecision', outcome: 'confirmed', duplicateWarningShown: true });
  assert.equal(ledger.get('a1')?.confirmation, 'ownerAttested');

  propose(ledger, 'a2');
  ledger.beginDispatch('a2');
  ledger.markUnknown('a2');
  ledger.resolveUnknown('a2', { route: 'receiptCheck', found: true });
  assert.equal(ledger.get('a2')?.confirmation, 'machine');
});

test('private ledger is memory-only and exports nothing; backups carry no approvals', () => {
  assert.throws(() => new ActionLedger(new MemoryWalStore(), { privateMode: true }));
  const priv = new ActionLedger(null, { privateMode: true });
  propose(priv);
  priv.beginDispatch('a1');
  assert.equal(priv.persisted, false);
  assert.deepEqual(priv.exportForBackup(), { actions: [], audit: [] });

  const ledger = new ActionLedger(new MemoryWalStore(), { privateMode: false });
  propose(ledger);
  const backup = ledger.exportForBackup();
  assert.ok(!JSON.stringify(backup).includes('approval-'), 'approvals are never backed up/reinstated');
});

// --- Privacy ----------------------------------------------------------------

test('privacy modes: local default, sensitive/private forced local, single provider', () => {
  const base = { billing: 'paid' as const, sensitiveAuthenticatedPage: false, privateMode: false };
  assert.equal(resolvePrivacyMode({ ...base, mode: 'LOCAL_ONLY', provider: null }).mode, 'LOCAL_ONLY');
  assert.equal(resolvePrivacyMode({ ...base, mode: 'SANITISED_CLOUD_AI', provider: null }).mode, 'LOCAL_ONLY');
  assert.equal(resolvePrivacyMode({ ...base, mode: 'SANITISED_CLOUD_AI', provider: 'openai' }).mode, 'SANITISED_CLOUD_AI');
  assert.equal(resolvePrivacyMode({
    ...base, mode: 'OWNER_REVIEWED_VISUAL_AI', provider: 'openai', sensitiveAuthenticatedPage: true,
  }).mode, 'LOCAL_ONLY');
  assert.equal(resolvePrivacyMode({
    ...base, mode: 'SANITISED_CLOUD_AI', provider: 'openai', privateMode: true,
  }).mode, 'LOCAL_ONLY');
});

test('billing is descriptive; unknown/unpaid Gemini gets strictest handling', () => {
  const base = { sensitiveAuthenticatedPage: false, privateMode: false, mode: 'SANITISED_CLOUD_AI' as const };
  assert.equal(resolvePrivacyMode({ ...base, provider: 'gemini', billing: 'unknown' }).mode, 'LOCAL_ONLY');
  assert.equal(resolvePrivacyMode({ ...base, provider: 'gemini', billing: 'unpaid' }).mode, 'LOCAL_ONLY');
  assert.equal(resolvePrivacyMode({ ...base, provider: 'gemini', billing: 'paid' }).mode, 'SANITISED_CLOUD_AI');
  assert.match(billingDescription('gemini', 'unknown'), /strictest/);
});

test('zero-attachment isolation: forbidden contexts cannot enter the payload', () => {
  const attachments = Object.fromEntries(
    FORBIDDEN_ATTACHMENT_CONTEXTS.map((c) => [c, `LEAK-${c}`]),
  );
  const payload = buildSanitisedPayload({
    taskGoal: 'Summarise', observationId: 'obs-1', origin: 'https://example.com',
    controls: [{ role: 'button', name: 'Next' }], ownerInstruction: 'Go', attachments,
  });
  const body = JSON.stringify(payload);
  for (const context of FORBIDDEN_ATTACHMENT_CONTEXTS) {
    assert.ok(!body.includes(`LEAK-${context}`), context);
    assert.ok(!body.includes(`"${context}"`), context);
  }
  assert.equal(checkSerializedBody(body).ok, true);
  // And if a marker is smuggled into any field, the final check catches it.
  for (const context of FORBIDDEN_ATTACHMENT_CONTEXTS) {
    assert.equal(checkSerializedBody(`{"${context}":"x"}`).ok, false, context);
  }
});

test('tier 3 secrets blocked in every cloud mode regardless of preview/billing', () => {
  for (const body of [
    '{"note":"password: hunter2"}', '{"note":"otp: 123456"}',
    '{"note":"seed phrase here"}', '{"note":"sk-abcdefghijklmnopqrstuv"}',
    '{"card":"4111111111111111"}',
  ]) {
    assert.equal(checkSerializedBody(body).ok, false, body);
  }
  const tier3 = descriptor({ effect: 'purchase', label: 'Buy now' });
  assert.equal(checkSerializedBody('{"ok":true}', [tier3]).ok, false);
});

test('visual payload: redacted numbered marks bound to observation, never authorises', () => {
  assert.throws(() => buildVisualPayload({
    observationId: 'obs-1', controls: [], ownerReviewedPreview: false,
  }));
  const visual = buildVisualPayload({
    observationId: 'obs-1',
    controls: [{ role: 'button', name: 'Next' }, { role: 'textbox', name: 'sam@example.com', sensitive: true }],
    ownerReviewedPreview: true,
  });
  assert.equal(visual.authorises, false);
  assert.deepEqual(visual.marks.map((m) => m.number), [1, 2]);
  assert.equal(visual.marks[1].name, '[redacted]');
  assert.ok(!visual.preview.includes('sam@example.com'));
  assert.equal(visualPayloadMatchesObservation(visual, 'obs-1'), true);
  assert.equal(visualPayloadMatchesObservation(visual, 'obs-2'), false);
});

// --- Protected transport ------------------------------------------------------

const cloudPrivacy = {
  mode: 'SANITISED_CLOUD_AI' as const, provider: 'openai', billing: 'paid' as const,
  sensitiveAuthenticatedPage: false, privateMode: false,
};

test('endpoint allowlist, provider pin, no failover, redirect refusal', () => {
  assert.equal(isAllowlistedEndpoint('openai', PROTECTED_ENDPOINTS.openai[0]), true);
  assert.equal(isAllowlistedEndpoint('openai', 'https://evil.example/v1/chat/completions'), false);
  assert.equal(isAllowlistedEndpoint('custom', 'https://example.com/v1'), false);
  assert.equal(redirectDecision(200, null), null);
  assert.equal(redirectDecision(302, 'https://evil.example')?.follow, false);

  const req = {
    taskId: 't1', projectId: 'p1', provider: 'openai' as const, model: 'm',
    endpoint: PROTECTED_ENDPOINTS.openai[0], body: '{"messages":[]}', privacy: cloudPrivacy,
  };
  validateProtectedRequest(req);
  assert.throws(() => validateProtectedRequest({ ...req, provider: 'anthropic', endpoint: PROTECTED_ENDPOINTS.anthropic[0] }));
  assert.throws(() => validateProtectedRequest({ ...req, endpoint: 'https://evil.example/' }));
  assert.throws(() => validateProtectedRequest({ ...req, body: '{"apiKey":"x"}' }));
  assert.throws(() => validateProtectedRequest({ ...req, body: '{"note":"password: x"}' }));
  assert.throws(() => validateProtectedRequest({
    ...req, privacy: { ...cloudPrivacy, mode: 'LOCAL_ONLY' as const, provider: null },
  }));
});

test('budgets: 25 per task, per-project and daily caps', () => {
  const budgets = new ProtectedBudgets({ perProjectCalls: 3, dailyCalls: 100, dailyCostNanos: 1_000 });
  budgets.claim('t1', 'p1');
  budgets.claim('t1', 'p1');
  budgets.claim('t1', 'p1');
  assert.throws(() => budgets.claim('t1', 'p1')); // project cap
  const task = new ProtectedBudgets({ perProjectCalls: 100, dailyCalls: 100, dailyCostNanos: 1_000 });
  for (let i = 0; i < 25; i++) task.claim('t1', 'p1');
  assert.throws(() => task.claim('t1', 'p1')); // 25/task
  const daily = new ProtectedBudgets({ perProjectCalls: 100, dailyCalls: 1, dailyCostNanos: 1_000 });
  daily.claim('t1', 'p1');
  assert.throws(() => daily.claim('t2', 'p1'));
  daily.recordCost(2_000);
  const cost = new ProtectedBudgets({ perProjectCalls: 100, dailyCalls: 100, dailyCostNanos: 10 });
  cost.recordCost(11);
  assert.throws(() => cost.claim('t1', 'p1'));
});

test('chunk feed reuses existing SSE + chat/gemini parsers, split-safe, ordered', () => {
  const sse = 'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n'
    + 'data: {"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}\n\n'
    + 'data: [DONE]\n\n';
  const bytes = new TextEncoder().encode(sse);
  const feed = new ProtectedChunkFeed('openai');
  // Split mid-line across chunks, as buffered+chunked delivery may.
  const cut = 17;
  feed.push({ requestId: 'r', seq: 0, base64: Buffer.from(bytes.slice(0, cut)).toString('base64'), done: false });
  feed.push({ requestId: 'r', seq: 1, base64: Buffer.from(bytes.slice(cut)).toString('base64'), done: true });
  const result = feed.finish() as { message: { content: string } };
  assert.equal(result.message.content, 'Hello');
  assert.throws(() => new ProtectedChunkFeed('openai').push(
    { requestId: 'r', seq: 3, base64: '', done: false },
  ));
});

test('credential migration wipes the legacy copy only after Keychain success', async () => {
  let wiped = false;
  const ok = await migrateCredential('openai', async () => 'k', async () => true, async () => { wiped = true; });
  assert.equal(ok, 'migrated');
  assert.equal(wiped, true);
  wiped = false;
  const failed = await migrateCredential('openai', async () => 'k', async () => false, async () => { wiped = true; });
  assert.equal(failed, 'failed');
  assert.equal(wiped, false);
  assert.equal(await migrateCredential('openai', async () => null, async () => true, async () => {}), 'absent');
});

// --- Swift structure / credential audit ---------------------------------------

test('Swift kernel/ledger/privacy/transport structure and shared vocabulary', () => {
  const dir = 'modules/qutai-agent-webview/ios';
  const kernel = read(join(dir, 'AgentPolicyKernel.swift'));
  const ledger = read(join(dir, 'AgentLedger.swift'));
  const privacy = read(join(dir, 'AgentPrivacy.swift'));
  const transport = read(join(dir, 'AgentProtectedTransport.swift'));
  const moduleSwift = read(join(dir, 'QutaiAgentWebViewModule.swift'));
  const podspec = read(join(dir, 'QutaiAgentWebView.podspec'));

  for (const pattern of TIER3_PATTERNS) {
    assert.ok(kernel.includes(`"${pattern}"`), `Swift kernel missing tier3 pattern ${pattern}`);
  }
  assert.ok(kernel.includes('UIAlertController'), 'native HITL sheet');
  assert.ok(kernel.includes('AgentTimelineHUD'), 'native HUD');
  // Approval binding hash: CryptoKit SHA-256 over UTF-8, version-prefixed,
  // mirrored by payloadHash in policy.ts. No legacy 64-bit hash remains in
  // the policy kernel or the ledger (filterLists.ts is unrelated).
  assert.ok(kernel.includes('import CryptoKit'), 'CryptoKit imported');
  assert.ok(kernel.includes('CryptoKit.SHA256.hash'), 'SHA-256 approval binding');
  assert.ok(kernel.includes('Data(payloadPreview.utf8)'), 'UTF-8 bytes, matching TS');
  assert.ok(kernel.includes('"sha256:"'), 'hash version prefix persisted in ledger');
  assert.ok(!/fnv/i.test(kernel), 'no legacy hash in policy kernel');
  assert.ok(!/fnv/i.test(ledger), 'no legacy hash in ledger');
  assert.ok(!/fnv/i.test(read('src/agent/agentRuntime/policy.ts')), 'no legacy hash in TS policy');
  assert.ok(!kernel.includes('evaluateJavaScript'));
  assert.ok(ledger.includes('PRAGMA journal_mode=WAL'));
  assert.ok(ledger.includes('sqlite3_open'));
  for (const state of ['PENDING_APPROVAL', 'DISPATCHING', 'VERIFYING', 'CONFIRMED',
    'UNKNOWN_OUTCOME', 'FAILED', 'CANCELLED']) {
    assert.ok(ledger.includes(state), state);
  }
  for (const kind of ['proposed', 'policy_checked', 'authorized', 'dispatched',
    'reconciling', 'owner_resolved']) {
    assert.ok(ledger.includes(`"${kind}"`) || moduleSwift.includes(`"${kind}"`), kind);
  }
  assert.ok(privacy.includes('LOCAL_ONLY') && privacy.includes('OWNER_REVIEWED_VISUAL_AI'));
  assert.ok(transport.includes('kSecClassGenericPassword'), 'Keychain storage');
  assert.ok(transport.includes('willPerformHTTPRedirection'), 'redirect refusal');
  assert.ok(transport.includes('httpCookieStorage = nil'), 'no ambient cookies');
  for (const [provider, endpoints] of Object.entries(PROTECTED_ENDPOINTS)) {
    for (const endpoint of endpoints) {
      assert.ok(transport.includes(endpoint), `${provider} endpoint mirrored in Swift`);
    }
  }
  for (const fn of ['policyClassifyAndAuthorize', 'policyConsumeApproval', 'policyPause',
    'policyResume', 'policyStop', 'ledgerBeginDispatch', 'ledgerTransition',
    'ledgerRecoveryCard', 'ledgerResolveUnknown', 'protectedStoreCredential',
    'protectedHasCredential', 'protectedDispatch', 'protectedRecordCost']) {
    assert.ok(moduleSwift.includes(`AsyncFunction("${fn}")`), fn);
    assert.ok(read('src/agent/agentWebViewNative.ts').includes(fn), `TS bridge ${fn}`);
  }
  assert.ok(podspec.includes("s.libraries = 'sqlite3'"));
});

test('credential-never-in-JS audit: protected TS surface carries no key material', () => {
  const files = [
    'src/agent/agentRuntime/policy.ts', 'src/agent/agentRuntime/ledger.ts',
    'src/agent/agentRuntime/privacy.ts', 'src/agent/agentRuntime/protectedTransport.ts',
  ];
  for (const file of files) {
    const source = read(file);
    assert.ok(!/apiKeys\[|settings\.apiKey|SecureStore\.getItem/.test(source), file);
    assert.ok(!source.includes('eval(') && !source.includes('new Function'), file);
    assert.ok(!/watch_chart_signal|remoteWatcher|click_at|autoApproveTrustedDomains/.test(source), file);
  }
  // The native bridge only ever sends a key one-way (migration), never reads one back.
  const native = read('src/agent/agentWebViewNative.ts');
  assert.ok(!/protectedGetCredential|readCredential|exportCredential/.test(native));
  const swiftFiles = readdirSync(join(ROOT, 'modules/qutai-agent-webview/ios'))
    .filter((f) => f.endsWith('.swift'));
  for (const file of swiftFiles) {
    const source = read(join('modules/qutai-agent-webview/ios', file));
    assert.ok(!/print\(.*(key|credential)/i.test(source), `${file} must never log keys`);
  }
});

test('private paths persist nothing: nonPersistent + memory-only guards present', () => {
  const privacy = read('src/agent/agentRuntime/privacy.ts');
  assert.ok(privacy.includes("'private-task'"));
  const ledger = read('src/agent/agentRuntime/ledger.ts');
  assert.ok(ledger.includes('Private tasks are memory-only'));
  const session = read('modules/qutai-agent-webview/ios/AgentWebViewSession.swift');
  assert.ok(session.includes('.nonPersistent()'));
});
