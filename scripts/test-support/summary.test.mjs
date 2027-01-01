// The runner's exact test counting (summary.mjs): last summary block
// wins, ANSI and indentation are tolerated, and a missing summary
// falls back to top-level result lines without double-counting
// indented subtests.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTestSummary } from './summary.mjs';

test('plain summary block is counted exactly', () => {
  const out = '✔ a\n✔ b\nℹ tests 2\nℹ suites 0\nℹ pass 2\nℹ fail 0\nℹ skipped 0\nℹ todo 0\n';
  assert.deepEqual(parseTestSummary(out), {
    tests: 2, pass: 2, fail: 0, skipped: 0, todo: 0, source: 'summary',
  });
});

test('the last summary block wins over an earlier partial one', () => {
  const out =
    'ℹ tests 3\nℹ pass 3\nℹ fail 0\n' +
    '✔ more\nℹ tests 67\nℹ pass 65\nℹ fail 1\nℹ skipped 1\nℹ todo 0\n';
  const parsed = parseTestSummary(out);
  assert.equal(parsed.tests, 67);
  assert.equal(parsed.pass, 65);
  assert.equal(parsed.fail, 1);
  assert.equal(parsed.skipped, 1);
});

test('ANSI colour and indentation do not break the count', () => {
  const out = '\u001b[34mℹ tests 10\u001b[39m\n  ℹ pass 9\n\tℹ fail 1\n';
  const parsed = parseTestSummary(out);
  assert.equal(parsed.tests, 10);
  assert.equal(parsed.pass, 9);
  assert.equal(parsed.fail, 1);
});

test('a test name containing summary words is not a summary', () => {
  const out = '✔ ℹ pass 999 is a lie\nℹ tests 1\nℹ pass 1\nℹ fail 0\n';
  assert.equal(parseTestSummary(out).pass, 1);
});

test('missing summary falls back to top-level lines, subtests excluded', () => {
  const out = '✔ parent\n  ✔ child\n  ✔ child two\n✖ broken\n  ✖ child broken\n';
  const parsed = parseTestSummary(out);
  assert.deepEqual(parsed, { tests: 2, pass: 1, fail: 1, skipped: 0, todo: 0, source: 'lines' });
});

test('TAP summary (Node 22 in CI) is counted exactly', () => {
  const out = 'TAP version 13\nok 1 - a\nok 2 - b\n1..2\n# tests 2\n# suites 0\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
  assert.deepEqual(parseTestSummary(out), {
    tests: 2, pass: 2, fail: 0, skipped: 0, todo: 0, source: 'summary',
  });
});

test('empty output counts zero', () => {
  assert.deepEqual(parseTestSummary(''), {
    tests: 0, pass: 0, fail: 0, skipped: 0, todo: 0, source: 'lines',
  });
});
