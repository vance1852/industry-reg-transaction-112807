import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseProgram } from './src/parser.mjs';
import { replayRecords } from './src/replay.mjs';

const records = JSON.parse(await readFile('fixtures/records.json', 'utf8'));
const program = parseProgram(await readFile('fixtures/program.txt', 'utf8'), 'program.txt');

test('现场记录重放：暂存未定案、旧参数仍生效、提交后按回读定案', () => {
  const result = replayRecords(program, records);

  // 回执未到的回读里两个参数都还是旧值：组不能算已应用。
  assert.deepEqual(
    result.readbackAtUnknown.examined.map((e) => e.state),
    ['not_applied', 'not_applied'],
  );
  assert.equal(result.readbackAtUnknown.groups[0].state, 'pending');
  assert.equal(result.readbackAtUnknown.groups[0].canRebuild, false);

  // 提交明确 not_applied + 之后的回读之后，才允许重建。
  assert.equal(result.commit.state, 'not_applied');
  assert.equal(result.finalReadback.groups[0].state, 'not_applied');
  assert.equal(result.finalReadback.groups[0].canRebuild, true);
  assert.ok(result.rebuild, '应能按最新回读重建');

  // 状态视图把三类分开：没有“已应用”，确认未应用，且能安全继续独立操作。
  assert.equal(result.status.appliedGroups.length, 0);
  assert.equal(result.status.notAppliedGroups.length, 1);
  assert.equal(result.status.pendingGroups.length, 0);
  assert.equal(result.status.safeToContinue, true);
});

test('重建计划沿用最新观察作基地，并保住期间出现的新报警', () => {
  const result = replayRecords(program, records);
  const handover = result.session.handover();
  const latestR2 = handover.latest.R2;
  for (const op of result.rebuild.ops) {
    assert.equal(op.basis.observationId, latestR2);
    assert.equal(op.basis.epoch, 7);
  }
});

test('独立操作可在未决组之外安全继续', () => {
  const result = replayRecords(program, records);
  assert.equal(result.independent.independent, true);
  assert.deepEqual(result.independent.allowed.map((s) => s.register), ['STATUS']);
  const allowed = result.independent.allowed[0];
  assert.equal(allowed.value, 0b010, '掩码写入只带曝光位，不动报警与保留位');
});

test('另一代设备（整字写 + 普通读取）不能兑现保持条件时说明涉及字段，并放行独立安全部分', () => {
  const result = replayRecords(program, records);
  const single = result.lite.single.summarize();
  assert.equal(single.allowed.length, 0);
  const blocked = single.blocked.find((b) => b.register === 'STATUS');
  assert.ok(blocked.fields.includes('mark'));
  assert.ok(blocked.details.some((d) => d.reason === 'read-cleared-by-basis'));
  assert.ok(single.warnings.some((w) => w.code === 'W_ORDINARY_READ'));

  // 同组两参数在这类设备上也不能原子落地。
  const together = result.lite.together.summarize();
  assert.ok(together.blocked.some((b) => b.details.some((d) => d.reason === 'group-atomicity')));
});

test('台账可回答每次写入依据哪个型号和哪份观察', () => {
  const result = replayRecords(program, records);
  const handover = result.session.handover();
  assert.ok(handover.ledger.some((e) => e.kind === 'stage' && e.model === 'R2'));
  assert.ok(handover.ledger.some((e) => e.kind === 'alarm'));
  assert.ok(handover.ledger.some((e) => e.kind === 'commit'));
  for (const [target, obsId] of Object.entries(handover.latest)) {
    const observed = handover.observations.find((o) => o.id === obsId);
    assert.ok(observed, `${target} 的最新观察应存在`);
    assert.ok(observed.model);
  }
  // R2-lite 没有独立声明，应标出复用 R2 布局。
  assert.equal(handover.observations.find((o) => o.target === 'R2-lite').modelReused, true);
});
