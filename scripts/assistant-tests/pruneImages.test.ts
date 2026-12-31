import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pruneScreenshots, PRUNED_SCREENSHOT_NOTE } from '../../src/ai/pruneImages';
import type { Turn } from '../../src/ai/types';

const shot = (n: number) => ({ mediaType: 'image/jpeg' as const, data: `data-${n}` });
const result = (n: number): Turn => ({
  role: 'tool_results',
  results: [{ callId: `c${n}`, name: 'view_screenshot', content: `Screenshot ${n}.`, isError: false, images: [shot(n)] }],
});

test('pruneScreenshots keeps only the newest N image-bearing messages, without mutating history', () => {
  const turns: Turn[] = [
    { role: 'user', text: 'watch the chart' },
    result(1),
    { role: 'assistant', text: '', toolCalls: [], raw: null, rawProvider: 'gemini', rawModel: 'm' },
    result(2),
    result(3),
    { role: 'user', text: 'photo', images: [shot(4)] },
  ];
  const before = JSON.stringify(turns);
  const out = pruneScreenshots(turns, 2);
  assert.equal(JSON.stringify(turns), before, 'stored history untouched');
  const withImages = out.filter(
    (t) =>
      (t.role === 'user' && t.images?.length) ||
      (t.role === 'tool_results' && t.results.some((r) => r.images?.length)),
  );
  assert.equal(withImages.length, 2);
  const pruned = out[1];
  assert.ok(pruned.role === 'tool_results' && pruned.results[0].content.includes(PRUNED_SCREENSHOT_NOTE));
  assert.ok(pruned.role === 'tool_results' && !pruned.results[0].images);
  // Text and tool results stay intact.
  assert.equal(out[0].role === 'user' && out[0].text, 'watch the chart');
});

test('pruneScreenshots is a no-op when within the limit', () => {
  const turns: Turn[] = [result(1), result(2)];
  assert.equal(pruneScreenshots(turns, 2), turns);
});
