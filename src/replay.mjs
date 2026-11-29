import { normalizeTargets } from './capabilities.mjs';
import { diagnose } from './parser.mjs';
import { TuningSession } from './session.mjs';

/**
 * 按 fixtures/records.json 的叙事重放一次现场调参：
 * 观察 → 编译 → 暂存 1 成功 → 期间报警 → 暂存 2 回执未到 → 回读 → 提交未应用 → 再次回读。
 * 返回结构化结果，供 CLI 与测试共用；所有判断都来自回读，不靠重发猜测。
 */
export function replayRecords(program, records) {
  const targets = normalizeTargets(records.targets);
  const session = new TuningSession({ program, targets: records.targets, name: 'replay' });
  const diagnostics = diagnose(program).diagnostics;
  const events = records.events;
  const [initial, stage1, alarm, stage2, observeAfterUnknown] = events;
  const [commitEvent, finalObserve] = records.later;

  const target = records.changes[0].target;
  session.observe(target, initial.registers, { epoch: initial.epoch, label: '班前观察' });
  const firstPlan = session.prepare(target, records.changes[0].params, { epoch: initial.epoch });
  const [shutterOp, gainOp] = firstPlan.ops;

  session.stage(shutterOp.id, { epoch: stage1.epoch, result: stage1.result });
  session.alarm({ epoch: alarm.epoch, target, detail: '暂存期间报告新报警' });
  session.stage(gainOp.id, { epoch: stage2.epoch, result: 'accepted' });
  session.ack(gainOp.id, stage2.result, { epoch: stage2.epoch });

  const readbackAtUnknown = session.readback(target, observeAfterUnknown.registers, {
    epoch: observeAfterUnknown.epoch,
    label: '回执未到后的设备回读',
  });

  const commit = session.commitGroup(commitEvent.group, commitEvent.result, { epoch: commitEvent.epoch });

  const finalReadback = session.readback(target, finalObserve.registers, {
    epoch: finalObserve.epoch,
    label: '提交未应用后的设备回读',
  });

  const notApplied = session.status().notAppliedGroups[0] ?? null;
  const rebuild = notApplied ? session.rebuild(notApplied.runId, { epoch: finalObserve.epoch }) : null;

  // 未决期间，维护员可以在不冲突的独立设备上继续安全操作。
  const independent = session.independentPlan(
    records.independent.target,
    { [records.independent.field]: records.independent.value },
    { epoch: finalObserve.epoch },
  );

  // 另一代设备：只有整字写入和普通读取。
  const liteTarget = records.changes[1].target;
  const liteCaps = targets.get(liteTarget);
  let lite = null;
  if (liteCaps) {
    const base = pickBase(records, targets, liteTarget);
    const statusWord = base.STATUS;
    // 普通读取会先清掉读取副作用位，再返回读值。
    const ordinaryStatus = liteCaps.canObserve ? statusWord : statusWord & ~(1 << 4);
    session.readback(
      liteTarget,
      { STATUS: ordinaryStatus, GAIN: base.GAIN },
      { epoch: finalObserve.epoch, label: `${liteTarget} 现场回读`, mode: liteCaps.canObserve ? 'observe' : 'ordinary' },
    );
    const single = session.prepare(liteTarget, records.changes[1].params, { epoch: finalObserve.epoch });
    // 试着把整组两个参数一起调：整字设备无法原子落地时，必须按字段说明。
    const together = session.prepare(liteTarget, { ...records.changes[0].params }, { epoch: finalObserve.epoch });
    lite = { single, together };
  }

  return {
    diagnostics,
    firstPlan,
    shutterOp,
    gainOp,
    readbackAtUnknown,
    commit,
    finalReadback,
    status: session.status(),
    rebuild,
    independent,
    lite,
    session,
  };
}

function pickBase(records, targets, liteTarget) {
  // 同族设备共用布局，用同一时刻的 R2 观察作合成现场值。
  const source = records.events[0].registers;
  return { STATUS: source.STATUS, GAIN: source.GAIN };
}
