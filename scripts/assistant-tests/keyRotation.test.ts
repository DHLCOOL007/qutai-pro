import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keyStatus, parseApiKeys, resetKeyRotation, withKeyRotation } from '../../src/ai/keyRotation';

const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

test('parseApiKeys splits commas/newlines, trims and dedupes', () => {
  assert.deepEqual(parseApiKeys(' a, b\nc ; a ,, d '), ['a', 'b', 'c', 'd']);
  assert.deepEqual(parseApiKeys(''), []);
});

test('429 rotates to the next key immediately and marks cooldown', async () => {
  resetKeyRotation();
  const tried: string[] = [];
  const result = await withKeyRotation({ provider: 'gemini', keyField: 'k1,k2,k3', sleepFn: async () => {} }, async (key) => {
    tried.push(key);
    if (key === 'k1') throw httpError(429);
    return `ok-${key}`;
  });
  assert.equal(result, 'ok-k2');
  assert.deepEqual(tried, ['k1', 'k2']);
  assert.deepEqual(keyStatus('gemini', 'k1,k2,k3'), { index: 2, total: 3 });
  // Next request starts at k2 (k1 still cooling down).
  const again = await withKeyRotation({ provider: 'gemini', keyField: 'k1,k2,k3', sleepFn: async () => {} }, async (key) => key);
  assert.equal(again, 'k2');
});

test('503/500 rotate; 401 does not', async () => {
  resetKeyRotation();
  const result = await withKeyRotation({ provider: 'openai', keyField: 'a,b', sleepFn: async () => {} }, async (key) => {
    if (key === 'a') throw httpError(503);
    return key;
  });
  assert.equal(result, 'b');
  resetKeyRotation();
  await assert.rejects(
    withKeyRotation({ provider: 'openai', keyField: 'a,b', sleepFn: async () => {} }, async () => {
      throw httpError(401);
    }),
    /HTTP 401/,
  );
});

test('single key 429 backs off 15s/20s/20s (Phase 1 wait cap) then succeeds', async () => {
  resetKeyRotation();
  const waits: number[] = [];
  let calls = 0;
  const result = await withKeyRotation(
    { provider: 'anthropic', keyField: 'only', sleepFn: async (ms) => void waits.push(ms) },
    async () => {
      if (++calls < 4) throw httpError(429);
      return 'done';
    },
  );
  assert.equal(result, 'done');
  assert.deepEqual(waits, [15_000, 20_000, 20_000]);
});
