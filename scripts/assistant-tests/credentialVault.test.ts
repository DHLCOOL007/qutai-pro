// Zero raw API keys in JS (AI-39): migration copy+verify+wipe, gateway
// routing with no credential header built in JS, index rotation, custom
// endpoint binding, and backup opt-in retrieval. A fake native bridge stands
// in for the Swift Keychain gateway. Run: npm run test:assistant.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  keyHash,
  registerNativeVault,
  refreshVaultState,
  vaultKeyCount,
  type NativeChunk,
  type NativeDispatchRequest,
  type NativeVaultBridge,
} from '../../src/ai/credentialVault.ts';
import { aiConsent } from '../../src/ai/consent.ts';
import { PROVIDERS, isConfigured, requestTarget } from '../../src/ai/providers.ts';
import { resetKeyRotation } from '../../src/ai/keyRotation.ts';
import { migrateCredentialsAtStartup } from '../../src/agent/agentRuntime/credentialMigration.ts';
import { DEFAULT_SETTINGS } from '../../src/storage/settings.ts';
import { mergeSettings } from '../../src/backup/backup.ts';

const FIXTURE_KEYS = ['sk-fixture-one', 'sk-fixture-two'];

class FakeBridge implements NativeVaultBridge {
  keys = new Map<string, string[]>();
  headers = new Map<string, { name: string; value: string }[]>();
  bindings = new Map<string, string>();
  dispatches: NativeDispatchRequest[] = [];
  listeners = new Set<(c: NativeChunk) => void>();
  /** Programmable answers: (req) => { status, body } */
  answer: (req: NativeDispatchRequest) => { status: number; body: string; headers?: Record<string, string> } =
    () => ({ status: 200, body: '{}' });
  failStore = false;

  async storeKeys(slot: string, keys: string[]) {
    if (this.failStore) return false;
    this.keys.set(slot, [...keys]);
    return true;
  }
  async keyInfo(slot: string) {
    const list = this.keys.get(slot) ?? [];
    return { count: list.length, hashes: list.map(keyHash) };
  }
  async clearKeys(slot: string) {
    this.keys.delete(slot);
    return true;
  }
  async copyKeys(fromSlot: string, toSlot: string) {
    const list = this.keys.get(fromSlot) ?? [];
    if (list.length) this.keys.set(toSlot, [...list]);
    else this.keys.delete(toSlot);
    return true;
  }
  async keysForBackup(slot: string) {
    return [...(this.keys.get(slot) ?? [])];
  }
  async storeCustomHeaders(slot: 'saved' | 'pending', headers: { name: string; value: string }[]) {
    const pool = new Map<string, string>();
    for (const row of this.headers.get('saved') ?? []) pool.set(row.name.toLowerCase(), row.value);
    for (const row of this.headers.get(slot) ?? []) pool.set(row.name.toLowerCase(), row.value);
    const rows = headers
      .filter((h) => h.name.trim())
      .map((h) => ({ name: h.name.trim(), value: h.value.trim() || pool.get(h.name.trim().toLowerCase()) || '' }))
      .filter((h) => h.value);
    if (rows.length) this.headers.set(slot, rows);
    else this.headers.delete(slot);
    return true;
  }
  async customHeaderInfo(slot: 'saved' | 'pending') {
    const rows = this.headers.get(slot) ?? [];
    return { names: rows.map((r) => r.name), hashes: rows.map((r) => keyHash(r.value)) };
  }
  async customHeadersForBackup() {
    return [...(this.headers.get('saved') ?? [])];
  }
  async bindCustomEndpoint(slot: 'saved' | 'pending', baseUrl: string) {
    if (baseUrl) this.bindings.set(`custom:${slot}`, baseUrl);
    else this.bindings.delete(`custom:${slot}`);
    return true;
  }
  async bindCreditsEndpoint(baseUrl: string) {
    this.bindings.set('credits', baseUrl);
    return true;
  }
  async dispatch(req: NativeDispatchRequest) {
    this.dispatches.push(req);
    const { status, body, headers } = this.answer(req);
    const emit = (chunk: NativeChunk) => this.listeners.forEach((fn) => fn(chunk));
    emit({
      requestId: req.requestId, seq: -1, kind: 'headers', status,
      headers: headers ?? {}, base64: '', done: false,
    });
    emit({
      requestId: req.requestId, seq: 0,
      base64: Buffer.from(body, 'utf8').toString('base64'), done: true,
    });
    return { status, headers: headers ?? {} };
  }
  async cancelDispatch() {}
  subscribeChunks(listener: (c: NativeChunk) => void) {
    this.listeners.add(listener);
    return { remove: () => this.listeners.delete(listener) };
  }
}

function migrationDeps(bridge: FakeBridge, legacy: Record<string, string>, wiped: string[]) {
  return {
    readLegacyKey: (p: string) => legacy[p] ?? null,
    hasNativeCredential: async (p: string) => (await bridge.keyInfo(p)).count > 0,
    storeNativeCredential: (p: string, key: string) => bridge.storeKeys(p, [key]),
    storeNativeKeys: (p: string, keys: string[]) => bridge.storeKeys(p, keys),
    nativeKeyHashes: async (p: string) => (await bridge.keyInfo(p)).hashes,
    wipeLegacyKey: async (p: string) => {
      wiped.push(p);
      delete legacy[p];
    },
    readLegacyCustomHeaders: () => [{ name: 'cf-aig-authorization', value: 'header-secret' }],
    storeNativeCustomHeaders: (h: { name: string; value: string }[]) => bridge.storeCustomHeaders('saved', h),
    nativeCustomHeaderInfo: () => bridge.customHeaderInfo('saved'),
    wipeLegacyCustomHeaders: async () => {
      wiped.push('customHeaders');
    },
  };
}

test('migration: multi-key copy, hash verify, then wipe; idempotent', async () => {
  const bridge = new FakeBridge();
  const legacy: Record<string, string> = {
    anthropic: FIXTURE_KEYS.join('\n'),
    custom: 'custom-key',
  };
  const wiped: string[] = [];
  const outcomes = await migrateCredentialsAtStartup(migrationDeps(bridge, legacy, wiped) as never);
  assert.equal(outcomes.anthropic, 'copied');
  assert.equal(outcomes.custom, 'copied');
  assert.equal(outcomes.openai, 'absent');
  assert.deepEqual(bridge.keys.get('anthropic'), FIXTURE_KEYS, 'keys stored natively as a list');
  assert.deepEqual(wiped.sort(), ['anthropic', 'custom', 'customHeaders'], 'SecureStore copies wiped after verify');
  assert.deepEqual(legacy, {}, 'no raw key left in the legacy store');
  assert.equal(bridge.headers.get('saved')?.[0].value, 'header-secret');

  // Second run: nothing legacy left, native presence reported, no rewrite.
  const again = await migrateCredentialsAtStartup(migrationDeps(bridge, legacy, []) as never);
  assert.equal(again.anthropic, 'already-present');
});

test('migration failure: unverified copy is never wiped', async () => {
  const bridge = new FakeBridge();
  bridge.failStore = true;
  const legacy: Record<string, string> = { anthropic: FIXTURE_KEYS[0] };
  const wiped: string[] = [];
  const outcomes = await migrateCredentialsAtStartup(migrationDeps(bridge, legacy, wiped) as never);
  assert.equal(outcomes.anthropic, 'failed');
  assert.deepEqual(wiped.filter((w) => w === 'anthropic'), [], 'no wipe on failure');
  assert.equal(legacy.anthropic, FIXTURE_KEYS[0], 'legacy copy remains authoritative');

  // A store that claims success but holds different keys also blocks the wipe.
  const lying = new FakeBridge();
  lying.storeKeys = async (slot: string) => {
    lying.keys.set(slot, ['someone-elses-key']);
    return true;
  };
  const legacy2: Record<string, string> = { openai: FIXTURE_KEYS[0] };
  const wiped2: string[] = [];
  const outcomes2 = await migrateCredentialsAtStartup(migrationDeps(lying, legacy2, wiped2) as never);
  assert.equal(outcomes2.openai, 'failed', 'hash mismatch fails verification');
  assert.equal(legacy2.openai, FIXTURE_KEYS[0]);
});

const anthropicJson = JSON.stringify({
  content: [{ type: 'text', text: 'hello' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 3, output_tokens: 2 },
});

function modelRequest(extra: Record<string, unknown> = {}) {
  return {
    apiKey: '',
    model: 'claude-sonnet-5-5',
    system: 'sys',
    tools: [],
    webSearch: false,
    turns: [{ role: 'user', text: 'hi' }],
    signal: new AbortController().signal,
    audit: { conversation: 'test', incognito: false, host: null },
    ...extra,
  } as never;
}

test('gateway routing: no credential header built in JS, rotation by index on 429', async () => {
  const bridge = new FakeBridge();
  bridge.keys.set('anthropic', [...FIXTURE_KEYS]);
  registerNativeVault(bridge);
  await refreshVaultState();
  resetKeyRotation();
  aiConsent.setAsker(async () => true);
  try {
    assert.equal(vaultKeyCount('anthropic'), 2, 'JS knows only the count');
    assert.equal(isConfigured(DEFAULT_SETTINGS, 'anthropic'), true, 'presence by count');
    const target = requestTarget(DEFAULT_SETTINGS, 'anthropic');
    assert.equal(target.apiKey, '', 'request target carries no raw key');
    assert.equal(target.keyCount, 2);

    let calls = 0;
    bridge.answer = () => {
      calls++;
      return calls === 1
        ? { status: 429, body: JSON.stringify({ error: { message: 'rate limited' } }) }
        : { status: 200, body: anthropicJson };
    };
    const reply = await PROVIDERS.anthropic.call(modelRequest({ keyCount: 2 }));
    assert.equal(reply.text, 'hello');
    assert.equal(bridge.dispatches.length, 2, '429 rotated to the next key');
    assert.deepEqual(bridge.dispatches.map((d) => d.keyIndex), [0, 1], 'selection by index');
    for (const dispatch of bridge.dispatches) {
      const names = Object.keys(dispatch.headers).map((h) => h.toLowerCase());
      assert.ok(!names.includes('authorization'), 'no Authorization header built in JS');
      assert.ok(!names.includes('x-api-key'), 'no x-api-key header built in JS');
      assert.ok(!JSON.stringify(dispatch).includes(FIXTURE_KEYS[0]), 'raw key never crosses to JS dispatch');
      assert.ok(!JSON.stringify(dispatch).includes(FIXTURE_KEYS[1]));
      assert.equal(dispatch.url, 'https://api.anthropic.com/v1/messages');
    }
    assert.ok(reply.usage, 'usage preserved on the native path');
  } finally {
    registerNativeVault(null);
    aiConsent.setAsker(null);
  }
});

test('custom endpoint: bound origin, stored headers injected natively, no key in JS', async () => {
  const bridge = new FakeBridge();
  bridge.keys.set('custom', ['custom-secret']);
  bridge.headers.set('saved', [{ name: 'cf-aig-authorization', value: 'header-secret' }]);
  registerNativeVault(bridge);
  await refreshVaultState();
  resetKeyRotation();
  aiConsent.setAsker(async () => true);
  try {
    bridge.answer = () => ({
      status: 200,
      body: JSON.stringify({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
    });
    const reply = await PROVIDERS.custom.call(
      modelRequest({
        model: 'local-model',
        keyCount: 1,
        endpoint: 'http://192.168.1.20:11434/v1',
        extraHeaders: [{ name: 'cf-aig-authorization', value: '' }],
      }),
    );
    assert.equal(reply.text, 'ok');
    const dispatch = bridge.dispatches[0];
    assert.equal(dispatch.url, 'http://192.168.1.20:11434/v1/chat/completions');
    assert.equal(bridge.bindings.get('custom:saved'), 'http://192.168.1.20:11434/v1', 'origin bound natively');
    assert.equal(dispatch.includeCustomHeaders, true, 'stored headers injected by Swift');
    assert.ok(!JSON.stringify(dispatch).includes('custom-secret'));
    assert.ok(!JSON.stringify(dispatch).includes('header-secret'));
  } finally {
    registerNativeVault(null);
    aiConsent.setAsker(null);
  }
});

test('typed unsaved key: deposited pending, dispatched natively, cleared after', async () => {
  const bridge = new FakeBridge();
  registerNativeVault(bridge);
  await refreshVaultState();
  resetKeyRotation();
  aiConsent.setAsker(async () => true);
  try {
    bridge.answer = () => ({ status: 200, body: anthropicJson });
    const reply = await PROVIDERS.anthropic.call(modelRequest({ apiKey: 'typed-fixture-key' }));
    assert.equal(reply.text, 'hello');
    assert.equal(bridge.dispatches[0].slot, 'pending:anthropic');
    assert.equal(bridge.keys.has('pending:anthropic'), false, 'pending slot cleared after dispatch');
    assert.ok(!JSON.stringify(bridge.dispatches[0]).includes('typed-fixture-key'));
  } finally {
    registerNativeVault(null);
    aiConsent.setAsker(null);
  }
});

test('backup merge: imported keys are staged for vault deposit, merge respects native presence', async () => {
  const bridge = new FakeBridge();
  bridge.keys.set('anthropic', ['saved-key']);
  registerNativeVault(bridge);
  await refreshVaultState();
  try {
    const payload = {
      apiKeys: { anthropic: 'backup-key', openai: 'backup-openai' },
    } as never;
    const merged = mergeSettings(DEFAULT_SETTINGS, payload, 'merge', true);
    assert.equal(merged.apiKeys.anthropic, '', 'merge does not overwrite a native key');
    assert.equal(merged.apiKeys.openai, 'backup-openai', 'imported key staged for saveSettings deposit');
    const replaced = mergeSettings(DEFAULT_SETTINGS, payload, 'replace', true);
    assert.equal(replaced.apiKeys.anthropic, 'backup-key');
    const withoutKeys = mergeSettings(DEFAULT_SETTINGS, payload, 'replace', false);
    assert.equal(withoutKeys.apiKeys.openai, '', 'keys excluded unless opted in');
  } finally {
    registerNativeVault(null);
  }
});
