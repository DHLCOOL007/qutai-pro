// Phase 1 (clean & hardened baseline): watcher/remote-JS/coordinate removal, frozen caps,
// loop detection, single-layer bounded retries, cleartext guard, legacy migration.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { clampTaskSteps, LoopDetector, MAX_PROVIDER_ATTEMPTS, TASK_DEADLINE_MS } from '../../src/agent/limits.ts';
import { AttemptBudget } from '../../src/ai/attemptBudget.ts';
import { assertSecureUrl } from '../../src/ai/http.ts';
import { MAX_ATTEMPTS_PER_REQUEST, resetKeyRotation, withKeyRotation } from '../../src/ai/keyRotation.ts';
import { LEGACY_CACHE_DIR, LEGACY_SECURE_KEYS, wipeLegacyWatcherDataWith } from '../../src/storage/legacyCleanup.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const BANNED = ['watch' + '_chart_signal', 'remote' + 'Watcher', 'click' + '_at', 'autoApprove' + 'TrustedDomains', 'autoApprove' + 'Domains'];

function productionFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...productionFiles(full));
    else if (/\.(ts|tsx|js|json)$/.test(entry)) out.push(full);
  }
  return out;
}

test('(a) zero watcher/remote-JS/coordinate/auto-approve references in production code', () => {
  assert.equal(existsSync(join(ROOT, 'remote')), false);
  const files = [join(ROOT, 'App.tsx'), ...productionFiles(join(ROOT, 'src'))];
  const hits: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const banned of BANNED) if (text.includes(banned)) hits.push(`${file.slice(ROOT.length + 1)}: ${banned}`);
  }
  assert.deepEqual(hits, []);
  // Owned fixture exists for later DOM-action tests; it has no coordinate-click surface.
  const fixture = readFileSync(join(ROOT, 'scripts/page-tests/phase1.html'), 'utf8');
  assert.match(fixture, /id="counter"/);
});

test('(b) legacy migration wipes exactly the legacy keys and cache dir, idempotently', async () => {
  const deleted: string[] = [];
  const deps = {
    deleteSecureKey: async (key: string) => void deleted.push(`key:${key}`),
    deleteCacheDir: async (name: string) => void deleted.push(`dir:${name}`),
  };
  await wipeLegacyWatcherDataWith(deps);
  await wipeLegacyWatcherDataWith(deps); // second run: same no-op deletes, nothing else touched
  const expected = [...LEGACY_SECURE_KEYS.map((k) => `key:${k}`), `dir:${LEGACY_CACHE_DIR}`];
  assert.deepEqual(deleted, [...expected, ...expected]);
});

test('(c) frozen caps: steps default 20 / hard max 50 / zero never infinite; 180s deadline', () => {
  assert.equal(clampTaskSteps(undefined), 20);
  assert.equal(clampTaskSteps(0), 20);
  assert.equal(clampTaskSteps(5000), 20);
  assert.equal(clampTaskSteps(999), 50);
  assert.equal(clampTaskSteps(7), 7);
  assert.equal(TASK_DEADLINE_MS, 180_000);
  assert.equal(MAX_PROVIDER_ATTEMPTS, 25);
});

test('(c) loop detection halts no-progress and A-B-A-B, not progress', () => {
  const d1 = new LoopDetector();
  assert.equal(d1.observe('A').loop, false);
  assert.equal(d1.observe('A').loop, false);
  assert.deepEqual(d1.observe('A'), { loop: true, code: 'LOOP_NO_PROGRESS' });
  const d2 = new LoopDetector();
  d2.observe('A');
  d2.observe('B');
  d2.observe('A');
  assert.deepEqual(d2.observe('B'), { loop: true, code: 'LOOP_ABAB' });
  const d3 = new LoopDetector();
  for (const s of ['A', 'B', 'C', 'D', 'E']) assert.equal(d3.observe(s).loop, false);
});

test('(d) retry budget never multiplies: one request capped, task budget counted', async () => {
  resetKeyRotation();
  const budget = new AttemptBudget(25);
  let calls = 0;
  await assert.rejects(
    withKeyRotation({ provider: 'gemini', keyField: 'only', budget, sleepFn: async () => {} }, async () => {
      calls++;
      throw Object.assign(new Error('HTTP 500'), { status: 500 });
    }),
    /HTTP 500/,
  );
  assert.equal(calls, MAX_ATTEMPTS_PER_REQUEST);
  assert.equal(budget.used, MAX_ATTEMPTS_PER_REQUEST);
  // http.ts dispatches once (no retry loop of its own to multiply with rotation).
  const http = readFileSync(join(ROOT, 'src/ai/http.ts'), 'utf8');
  assert.match(http, /async function postOnce/);
  assert.doesNotMatch(http, /postWithRetry|MAX_RETRIES/);
});

test('(d) task budget exhausts at 25 attempts across requests', async () => {
  resetKeyRotation();
  const budget = new AttemptBudget(25);
  let calls = 0;
  const fail = async () => {
    calls++;
    throw Object.assign(new Error('HTTP 503'), { status: 503 });
  };
  for (let i = 0; i < 10 && budget.remaining > 0; i++) {
    await assert.rejects(
      withKeyRotation({ provider: 'openai', keyField: 'only', budget, sleepFn: async () => {} }, fail),
    );
  }
  assert.equal(calls, 25);
  assert.equal(budget.used, 25);
});

test('(e) cleartext public HTTP rejected at transport; https and private http allowed', () => {
  assert.throws(() => assertSecureUrl('http://api.example.com/v1/chat/completions'));
  assert.throws(() => assertSecureUrl('http://8.8.8.8:11434/v1'));
  assert.doesNotThrow(() => assertSecureUrl('https://api.example.com/v1'));
  // Test loader reports iOS: private/loopback http is the ATS local-networking exception.
  assert.doesNotThrow(() => assertSecureUrl('http://192.168.1.20:11434/v1'));
  assert.doesNotThrow(() => assertSecureUrl('http://localhost:11434/v1'));
});
