// Every registered tool is explicitly classified in agent/toolTable.ts and cannot bypass the
// site/outward/secret/personal/press/confirm gates (TOOL-30). Restored in Phase 1: this file
// was referenced by toolTable.ts but missing from the checkout.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GATE_ORDER, TOOL_TABLE } from '../../src/agent/toolTable.ts';
import { MEMORY_TOOLS, TOOLS } from '../../src/agent/tools.ts';

const registered = [...TOOLS, ...MEMORY_TOOLS].map((t) => t.name);

test('every registered tool has a toolTable row (no tool can skip the checks)', () => {
  const missing = registered.filter((name) => !(name in TOOL_TABLE));
  assert.deepEqual(missing, []);
});

test('every toolTable row is a registered tool (no stale classifications)', () => {
  const stale = Object.keys(TOOL_TABLE).filter((name) => !registered.includes(name));
  assert.deepEqual(stale, []);
});

test('gates are valid and in GATE_ORDER for every tool', () => {
  for (const [name, spec] of Object.entries(TOOL_TABLE)) {
    const idx = spec.gates.map((g) => GATE_ORDER.indexOf(g));
    assert.ok(idx.every((i) => i >= 0), `${name}: unknown gate`);
    assert.deepEqual(idx, [...idx].sort((a, b) => a - b), `${name}: gates out of order`);
    assert.equal(new Set(spec.gates).size, spec.gates.length, `${name}: duplicate gate`);
  }
});

test('page-acting tools always carry the site gate; presses carry press+confirm', () => {
  for (const [name, spec] of Object.entries(TOOL_TABLE)) {
    if (spec.page) assert.ok(spec.gates.includes('site'), `${name}: page tool without site gate`);
  }
  for (const name of ['click', 'type']) {
    assert.ok(TOOL_TABLE[name].gates.includes('press'), `${name}: missing press gate`);
    assert.ok(TOOL_TABLE[name].gates.includes('confirm'), `${name}: missing confirm gate`);
  }
});

test('removed Phase 1 tools are not registered or classified', () => {
  for (const name of ['click' + '_at', 'watch' + '_chart_signal']) {
    assert.ok(!registered.includes(name), `${name} still registered`);
    assert.ok(!(name in TOOL_TABLE), `${name} still classified`);
  }
});
