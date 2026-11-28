import test from 'node:test';
import assert from 'node:assert/strict';
import { readInput } from './input.mjs';

test('调参记录含暂存、期间报警和后续确认', async () => {
  const { records } = await readInput();
  const t = records.targets;
  assert.ok(t.R2.read.includes('observe') && !t['R2-lite'].read.includes('observe'));
  assert.equal(records.events[1].result, 'accepted');
  assert.equal(records.events[2].op, 'alarm');
  assert.equal(records.events[3].result, 'unknown');
  assert.equal(records.later[0].result, 'not_applied');
});
