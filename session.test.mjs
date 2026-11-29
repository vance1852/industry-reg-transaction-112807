import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseProgram } from './src/parser.mjs';
import { TuningSession } from './src/session.mjs';
import { createSyntheticDevice } from './src/synthetic.mjs';
import { modelForTarget } from './src/registers.mjs';

const targets = JSON.parse(await readFile('fixtures/records.json', 'utf8')).targets;
const text = await readFile('fixtures/program.txt', 'utf8');

function fresh() {
  const program = parseProgram(text, 'program.txt');
  const { model } = modelForTarget(program, 'R2');
  return { program, model };
}

function applyOp(session, device, op, epoch) {
  session.stage(op.id, { epoch });
  if (device.supports.stage) device.stage({ register: op.register, value: op.expectedWord, mask: op.mask, writePath: op.writePath });
  return op;
}

test('暂存成功 + 第二个回执未到：整组保持待确认，不当作已应用', () => {
  const { program, model } = fresh();
  const session = new TuningSession({ program, targets });
  session.observe('R2', { STATUS: 152, GAIN: 64 }, { epoch: 4 });
  const plan = session.prepare('R2', { exposure: 5, gain: 3 }, { epoch: 4 });
  const [statusOp, gainOp] = plan.ops;

  session.stage(statusOp.id, { epoch: 4 });
  session.alarm({ epoch: 5, detail: '新报警' });
  session.stage(gainOp.id, { epoch: 5 });
  session.ack(gainOp.id, 'unknown', { epoch: 5 });

  // 只有第一个参数真的落地，报警期间设备还新置了报警位。
  const device = createSyntheticDevice({ model, words: { STATUS: 152, GAIN: 64 } });
  device.write({ register: statusOp.register, value: statusOp.expectedWord, mask: statusOp.mask, writePath: statusOp.writePath });
  device.raise('STATUS', 1 << 3);

  const readback = session.readback('R2', device.observe(), { epoch: 6 });
  assert.equal(readback.examined.find((e) => e.opId === statusOp.id).state, 'applied');
  assert.equal(readback.examined.find((e) => e.opId === gainOp.id).state, 'not_applied');

  // 组内一半到位、一半没到位，又夹着回执未知：只能是 split，不能当已应用。
  const group = readback.groups.find((g) => g.group === 'picture');
  assert.equal(group.state, 'split');
  assert.equal(group.canRebuild, false);
  assert.equal(session.status().safeToContinue, false);

  // 任何未定案期间都不允许直接排新计划，必须先回读。
  assert.throws(
    () => session.prepare('R2', { exposure: 3 }, { epoch: 6 }),
    (err) => err.code === 'E_UNCONFIRMED_WRITE',
  );
});

test('组提交明确未应用后，按最新回读重建而不是重放旧字', () => {
  const { program, model } = fresh();
  const session = new TuningSession({ program, targets });
  session.observe('R2', { STATUS: 152, GAIN: 64 }, { epoch: 4 });
  const plan = session.prepare('R2', { exposure: 5, gain: 3 }, { epoch: 4 });
  for (const op of plan.ops) session.stage(op.id, { epoch: 4 });

  // 现场：两个暂存都没落地，设备只是多了新报警（第 6 位）和 mark 被清。
  session.readback('R2', { STATUS: 200, GAIN: 64 }, { epoch: 6 });
  session.commitGroup('picture', 'not_applied', { epoch: 6 });
  const after = session.readback('R2', { STATUS: 200, GAIN: 64 }, { epoch: 7 });

  const group = after.groups.find((g) => g.group === 'picture');
  assert.equal(group.state, 'not_applied');
  assert.equal(group.canRebuild, true);

  const rebuilt = session.rebuild(group.runId, { epoch: 7 });
  // 新计划用 obs（epoch 7）作基地：报警位保持基地值（第 3 位已是 1），
  // 其他未改位原样带回，而不会拿旧计划里的 0x9d 硬重放。
  const status = rebuilt.ops.find((o) => o.register === 'STATUS');
  assert.notEqual(status.basis.observationId, plan.ops[0].basis.observationId);
  assert.equal(status.basis.epoch, 7);
  assert.equal(status.expectedWord, (200 & ~0b111) | 0b101);
  assert.equal(rebuilt.changes.find((c) => c.field === 'shutter').value, 5);
});

test('回执未知且回读无法定案时拒绝重发', () => {
  const { program } = fresh();
  const session = new TuningSession({ program, targets });
  session.observe('R2', { STATUS: 152, GAIN: 64 }, { epoch: 1 });
  const plan = session.prepare('R2', { exposure: 5, gain: 3 }, { epoch: 1 });
  for (const op of plan.ops) {
    session.stage(op.id, { epoch: 1 });
    session.ack(op.id, 'unknown', { epoch: 1 });
  }
  // 回读缺失 GAIN：无法判断 gain 到底写没写。
  const readback = session.readback('R2', { STATUS: 152 }, { epoch: 2 });
  assert.equal(readback.examined.find((e) => e.opId === plan.ops[1].id).state, 'unknown');
  const group = readback.groups.find((g) => g.group === 'picture');
  assert.equal(group.state, 'needs-review');
  assert.throws(
    () => session.rebuild(group.runId, { epoch: 2 }),
    (err) => err.code === 'E_NEEDS_CONFIRMATION',
  );
});

test('发送之前的回读不能给未应用定案', () => {
  const { program } = fresh();
  const session = new TuningSession({ program, targets });
  session.observe('R2', { STATUS: 152, GAIN: 64 }, { epoch: 2 });
  const plan = session.prepare('R2', { exposure: 5, gain: 3 }, { epoch: 2 });
  for (const op of plan.ops) session.stage(op.id, { epoch: 4 });
  // 回读的 epoch 早于发送，不能作为“没写进去”的证据。
  const readback = session.readback('R2', { STATUS: 152, GAIN: 64 }, { epoch: 3 });
  const group = readback.groups.find((g) => g.group === 'picture');
  assert.equal(group.state, 'pending');
  assert.equal(group.verification.observedAfterSend, false);
  assert.throws(() => session.rebuild(group.runId), (err) => err.code === 'E_NEEDS_CONFIRMATION');
});

test('独立安全操作不碰未决寄存器，也不登记成待写入', () => {
  const { program } = fresh();
  const session = new TuningSession({ program, targets });
  session.observe('R2', { STATUS: 152, GAIN: 64 }, { epoch: 1 });
  const plan = session.prepare('R2', { exposure: 5, gain: 3 }, { epoch: 1 });
  session.stage(plan.ops[0].id, { epoch: 1 });
  session.stage(plan.ops[1].id, { epoch: 1 });
  session.ack(plan.ops[1].id, 'unknown', { epoch: 1 });
  session.readback('R2', { STATUS: 152, GAIN: 64 }, { epoch: 2 });

  const before = session.ops.size;
  const onOtherDevice = session.independentPlan('R1', { exposure: 2 }, { epoch: 2 });
  assert.equal(onOtherDevice.independent, true);
  assert.deepEqual(onOtherDevice.allowed.map((s) => s.register), ['STATUS']);
  assert.equal(session.ops.size, before, '预演不应登记待写入操作');

  const sameRegister = session.independentPlan('R2', { exposure: 2 }, { epoch: 2 });
  assert.equal(sameRegister.independent, false);
  assert.deepEqual(sameRegister.conflicts.map((c) => c.register), ['STATUS']);
});

test('交班查询能追到型号和具体一份观察', () => {
  const { program } = fresh();
  const session = new TuningSession({ program, targets });
  const obs = session.observe('R2', { STATUS: 152, GAIN: 64 }, { epoch: 4, label: '班前观察' });
  const plan = session.prepare('R2', { exposure: 5 }, { epoch: 4 });
  session.stage(plan.ops[0].id, { epoch: 4 });
  const explained = session.explainWrite(plan.ops[0].id);
  assert.equal(explained.modelUsed, 'R2');
  assert.equal(explained.declaredTarget, 'R2');
  assert.equal(explained.basisObservation.id, obs.id);
  assert.equal(explained.basisObservation.epoch, 4);
  // 编译与暂存两条台账都能按 op 追到。
  assert.ok(explained.ledgerSeq.length >= 1);
});

test('合成设备回读区分 applied 与外部新报警造成的漂移', () => {
  const { program, model } = fresh();
  const session = new TuningSession({ program, targets });
  session.observe('R2', { STATUS: 152, GAIN: 64 }, { epoch: 1 });
  const plan = session.prepare('R2', { exposure: 5 }, { epoch: 1 });
  const op = plan.ops[0];
  const device = createSyntheticDevice({ model, words: { STATUS: 152, GAIN: 64 } });
  applyOp(session, device, op, 1);
  device.write({ register: op.register, value: op.expectedWord, mask: op.mask, writePath: op.writePath });

  const clean = session.readback('R2', device.observe(), { epoch: 2 });
  assert.equal(clean.examined[0].state, 'applied');

  // 再抬一次不相关的中断位，写入本身仍算 applied，但回读会标出漂移。
  session.observe('R2', { STATUS: 152, GAIN: 64 }, { epoch: 1 });
  const plan2 = session.prepare('R2', { exposure: 5 }, { epoch: 1 });
  const device2 = createSyntheticDevice({ model, words: { STATUS: 152, GAIN: 64 } });
  applyOp(session, device2, plan2.ops[0], 1);
  device2.write({ register: plan2.ops[0].register, value: plan2.ops[0].expectedWord, mask: plan2.ops[0].mask, writePath: plan2.ops[0].writePath });
  device2.raise('STATUS', 1 << 6);
  const drifted = session.readback('R2', device2.observe(), { epoch: 3 });
  const examined = drifted.examined.find((e) => e.opId === plan2.ops[0].id);
  assert.equal(examined.state, 'applied-with-drift');
  assert.deepEqual(examined.drift.map((d) => d.field), ['reserved']);
});

test('回读发现未改位被外部改动时，参数仍算应用，但要单列漂移', () => {
  const program = parseProgram(
    'chip A R width 8 { x [0..1] rw; y [2] w0c; reserved [3..7] }\n' +
      'chip A S width 8 { g [0..1] rw; reserved [2..7] }\n' +
      'group grp on A { x; g }',
    'drift.txt',
  );
  const session = new TuningSession({
    program,
    targets: { A: { write: ['whole', 'stage', 'commit'], read: ['observe'] } },
  });
  session.observe('A', { R: 0, S: 0 }, { epoch: 1 });
  const model = program.models.get('A');
  const device = createSyntheticDevice({ model, words: { R: 0, S: 0 } });
  const plan = session.prepare('A', { x: 3, g: 2 }, { epoch: 1 });
  for (const op of plan.ops) {
    session.stage(op.id, { epoch: 1 });
    device.write({ register: op.register, value: op.expectedWord, mask: op.mask, writePath: op.writePath });
  }
  session.commitGroup('grp', 'accepted', { epoch: 1 });
  // 写入之后设备自己报了新报警（w0c 位被外部置 1）。
  device.raise('R', 1 << 2);
  const readback = session.readback('A', device.observe(), { epoch: 2 });
  assert.equal(readback.groups[0].state, 'applied-with-drift');
  assert.deepEqual(readback.groups[0].ops.flatMap((o) => o.drift).map((d) => d.field), ['y']);
  const status = session.status();
  assert.equal(status.appliedGroups.length, 1);
  assert.equal(status.driftGroups.length, 1);
  assert.equal(status.pendingGroups.length, 0);
  // 定案后维护员可以基于新观察继续下一组，新字沿用当前报警位。
  session.observe('A', device.observe(), { epoch: 3 });
  const next = session.prepare('A', { x: 1 }, { epoch: 3 });
  assert.equal(next.ops[0].expectedWord, (device.snapshot().R & ~0b11) | 0b01);
});
