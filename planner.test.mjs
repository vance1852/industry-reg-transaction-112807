import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseProgram } from './src/parser.mjs';
import { normalizeTargets } from './src/capabilities.mjs';
import { makeBasis, modelForTarget } from './src/registers.mjs';
import { compileChanges, PlanError } from './src/planner.mjs';

async function setup() {
  const program = parseProgram(await readFile('fixtures/program.txt', 'utf8'), 'program.txt');
  const targets = normalizeTargets(JSON.parse(await readFile('fixtures/records.json', 'utf8')).targets);
  return { program, targets };
}

test('整字写入保住未改字段、保留位，并把 w0c 报警位写成不清除的常量', async () => {
  const { program, targets } = await setup();
  const { model } = modelForTarget(program, 'R2');
  // STATUS=152：shutter=0 alarm=1 mark=1 reserved=4；GAIN=64
  const basis = makeBasis(model, new Map([['STATUS', 152n], ['GAIN', 64n]]), { source: 'observe', epoch: 4 });
  const plan = compileChanges(program, model, { exposure: 5, gain: 3 }, { target: 'R2', basis, caps: targets.get('R2') });

  const status = plan.steps.find((s) => s.register === 'STATUS');
  assert.equal(status.writePath, 'whole');
  // shutter=5，alarm(w0c) 写 1 表示“不清除”，mark=1、reserved=4 原样保留。
  assert.equal(status.value, 0b10011101);
  const alarm = status.retained.find((f) => f.field === 'alarm');
  assert.equal(alarm.preservedBy, 'write-1');
  // 寄存器里没有未声明位，reserved 值只是未声明位拼成的占位值。
  assert.equal(status.reserved.value, 0);

  const gain = plan.steps.find((s) => s.register === 'GAIN');
  assert.equal(gain.value, 0b01000011);
  assert.equal(gain.reserved.value, 0);
  assert.equal(gain.retained.find((f) => f.field === 'reserved').value, 4);
});

test('没有基地时整字写入拒绝，并列出会被破坏的未改字段', async () => {
  const { program, targets } = await setup();
  const { model } = modelForTarget(program, 'R2');
  const plan = compileChanges(program, model, { exposure: 5 }, { target: 'R2', basis: null, caps: targets.get('R2') });
  assert.equal(plan.allowed.length, 0);
  const reasons = plan.blocked[0].blockers.map((b) => b.reason);
  assert.ok(reasons.includes('no-basis'));
  const fields = plan.blocked[0].blockers.map((b) => b.field);
  assert.ok(fields.includes('alarm') || fields.includes('mark') || fields.includes('reserved'));
});

test('普通读取作基地时，被读清的保留字段会阻塞并给出警告', async () => {
  const { program } = await setup();
  const { model } = modelForTarget(program, 'R2-lite');
  const caps = normalizeTargets({ 'R2-lite': { write: ['whole'], read: ['ordinary'] } }).get('R2-lite');
  // 普通读取已经清掉 mark（第 4 位）。
  const basis = makeBasis(model, new Map([['STATUS', 136n], ['GAIN', 64n]]), { source: 'ordinary', epoch: 8 });
  const plan = compileChanges(program, model, { exposure: 2 }, { target: 'R2-lite', basis, caps });
  assert.equal(plan.allowed.length, 0);
  assert.ok(plan.blocked[0].blockers.some((b) => b.reason === 'read-cleared-by-basis' && b.field === 'mark'));
  assert.ok(plan.warnings.some((w) => w.code === 'W_ORDINARY_READ' && w.fields.some((f) => f.field === 'mark')));
  // 不碰读取副作用位的 GAIN 寄存器仍可单独安全写入。
  const gainOnly = compileChanges(program, model, { gain: 3 }, { target: 'R2-lite', basis, caps });
  assert.deepEqual(gainOnly.allowed.map((s) => s.register), ['GAIN']);
});

test('掩码写入能力可保住基地未知的未改字段', async () => {
  const { program } = await setup();
  const { model } = modelForTarget(program, 'R1');
  const caps = normalizeTargets({ R1: { write: ['masked'], read: ['ordinary', 'observe'] } }).get('R1');
  const plan = compileChanges(program, model, { exposure: 2 }, { target: 'R1', basis: null, caps });
  assert.deepEqual(plan.allowed.map((s) => s.register), ['STATUS']);
  assert.equal(plan.allowed[0].value, 0b010);
  assert.equal(plan.allowed[0].writePath, 'masked');
});

test('直接调整状态位被拒绝', async () => {
  const { program, targets } = await setup();
  const { model } = modelForTarget(program, 'R2');
  const basis = makeBasis(model, new Map([['STATUS', 152n], ['GAIN', 64n]]), { source: 'observe' });
  const alarm = compileChanges(program, model, { alarm: 1 }, { target: 'R2', basis, caps: targets.get('R2') });
  assert.equal(alarm.allowed.length, 0);
  assert.equal(alarm.blocked[0].blockers[0].reason, 'clear_on_write-not-tunable');
  const mark = compileChanges(program, model, { mark: 1 }, { target: 'R2', basis, caps: targets.get('R2') });
  assert.equal(mark.blocked[0].blockers[0].reason, 'read_clear');
});

test('组内两参数在没有 stage/commit 的设备上不能原子落地，但单个寄存器可独立放行', async () => {
  const { program } = await setup();
  const { model } = modelForTarget(program, 'R2-nostage');
  const caps = normalizeTargets({ 'R2-nostage': { write: ['whole'], read: ['observe'] } }).get('R2-nostage');
  const basis = makeBasis(model, new Map([['STATUS', 152n], ['GAIN', 64n]]), { source: 'observe' });
  const plan = compileChanges(program, model, { exposure: 5, gain: 3 }, { target: 'R2-nostage', basis, caps });
  assert.equal(plan.allowed.length, 0);
  assert.ok(plan.blocked.every((s) => s.blockers.some((b) => b.reason === 'group-atomicity')));
  const single = compileChanges(program, model, { exposure: 5 }, { target: 'R2-nostage', basis, caps });
  assert.deepEqual(single.allowed.map((s) => s.register), ['STATUS']);
});

test('参数越界、未知字段和保留位都有明确错误', async () => {
  const { program, targets } = await setup();
  const { model } = modelForTarget(program, 'R2');
  const basis = makeBasis(model, new Map([['STATUS', 152n], ['GAIN', 64n]]), { source: 'observe' });
  assert.throws(
    () => compileChanges(program, model, { shutter: 99 }, { target: 'R2', basis, caps: targets.get('R2') }),
    (err) => err instanceof PlanError && err.code === 'E_RANGE',
  );
  assert.throws(
    () => compileChanges(program, model, { nonexistent: 1 }, { target: 'R2', basis, caps: targets.get('R2') }),
    (err) => err.code === 'E_PARAM',
  );
  assert.throws(
    () => compileChanges(program, model, { 'STATUS.reserved': 1 }, { target: 'R2', basis, caps: targets.get('R2') }),
    (err) => err.code === 'E_RESERVED',
  );
});
