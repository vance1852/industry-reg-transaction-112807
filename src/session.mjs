import { fail } from './errors.mjs';
import { normalizeTargets } from './capabilities.mjs';
import { makeBasis, modelForTarget, resolveTargetField, valueAt } from './registers.mjs';
import { compileChanges } from './planner.mjs';

let seqCounter = 0;
const nextId = (prefix) => `${prefix}${++seqCounter}`;

/**
 * 调参会话：观察 → 编译 → 暂存/提交 → 设备回读核对，全部留在可交班的台账里。
 *
 * 不变式：
 *  - 暂存被接受 ≠ 已应用；回执未到 ≠ 成功；只有发送之后的回读才能定案。
 *  - 带写副作用（w1c/w0c）的位不能靠重发猜测，必须有发送之后的无副作用回读。
 *  - 组提交结果未知时，整组只能是“待确认”，哪怕回读看起来像已应用。
 *  - 重发不重放旧字：按最新确证状态重新编译。
 */
export class TuningSession {
  constructor({ program, targets = {}, name = 'session' }) {
    if (!program) fail('E_PROGRAM', '调参会话需要已解析的声明');
    this.program = program;
    this.name = name;
    this.targets = normalizeTargets(targets);
    this.observations = [];
    this.latest = new Map();
    this.ops = new Map();
    this.runs = new Map();
    this.runSeq = 0;
    this.ledger = [];
    this.pending = new Map();
  }

  get modelNames() {
    return [...this.program.models.keys()];
  }

  targetInfo(target) {
    const caps = this.targets.get(target);
    if (!caps) fail('E_UNKNOWN_TARGET', `没有设备 ${target} 的能力声明`);
    const { model, reused } = modelForTarget(this.program, target);
    return { target, caps, model, reused, modelName: model.name };
  }

  #log(kind, detail, extra = {}) {
    const entry = { seq: this.ledger.length + 1, kind, target: extra.target ?? null, ...extra, detail };
    this.ledger.push(entry);
    return entry;
  }

  #recordObservation(target, registers, { epoch, label, mode }) {
    const info = this.targetInfo(target);
    const values = normalizeRegisterMap(registers);
    const basis = makeBasis(info.model, values, { source: mode, target, epoch });
    const observation = {
      id: nextId('obs'),
      target,
      model: info.model.name,
      modelReused: info.reused,
      epoch,
      source: mode,
      label,
      registers: Object.fromEntries(
        [...basis.registers].filter(([, s]) => s.provided).map(([n, s]) => [n, Number(s.value)]),
      ),
      unobserved: Object.fromEntries(
        [...basis.registers]
          .filter(([, s]) => s.provided && s.unobserved.size > 0)
          .map(([n, s]) => [n, [...s.unobserved].sort((a, b) => a - b)]),
      ),
    };
    this.observations.push(observation);
    this.latest.set(target, { basis, observation });
    this.#log(mode === 'observe' ? 'observe' : 'readback', label ?? `回读 ${target}（${mode}）`, {
      target,
      model: info.model.name,
      epoch,
      observation: observation.id,
      mode,
      registers: observation.registers,
      unobserved: observation.unobserved,
    });
    return { basis, observation, info };
  }

  /** 记录一份无副作用的观察，作为后续编译的基地。 */
  observe(target, registers, { epoch = null, label = null } = {}) {
    const info = this.targetInfo(target);
    if (!info.caps.canObserve) {
      fail('E_NO_OBSERVE', `设备 ${target} 不支持无副作用观察；普通读取会清掉状态位，不能作保持基线`);
    }
    return this.#recordObservation(target, registers, { epoch, label, mode: 'observe' }).observation;
  }

  /**
   * 设备回读：能 observe 就 observe，否则普通读取（并标出被读清的位）。
   * 同时核对所有未决写入，并刷新组状态。
   */
  readback(target, registers, { epoch = null, label = null, mode = null } = {}) {
    const info = this.targetInfo(target);
    const useMode = mode ?? (info.caps.canObserve ? 'observe' : 'ordinary');
    if (useMode === 'ordinary' && !info.caps.canOrdinary) fail('E_NO_READBACK', `设备 ${target} 不能普通读取`);
    if (useMode === 'observe' && !info.caps.canObserve) fail('E_NO_READBACK', `设备 ${target} 不能无副作用观察`);
    const { basis, observation } = this.#recordObservation(target, registers, { epoch, label, mode: useMode });
    const words = new Map([...basis.registers].filter(([, s]) => s.provided).map(([n, s]) => [n, s.value]));

    const examined = [];
    for (const op of this.#activeOps(target)) {
      const opId = op.id;
      const result = verifyOp(op, words, info.model, { mode: useMode });
      const previous = op.verification;
      op.verification = result;
      op.verifiedAt = observation.id;
      examined.push({ opId, ...result });
      if (previous && previous.state !== result.state) {
        this.#log('state-change', `${opId} 状态 ${previous.state} → ${result.state}`, {
          target,
          model: info.model.name,
          epoch,
          observation: observation.id,
          op: opId,
          from: previous.state,
          to: result.state,
        });
      }
      if (result.state === 'applied' || result.state === 'applied-with-drift') {
        op.status = op.acks.some((a) => a.result === 'accepted') ? 'accepted' : 'confirmed';
      } else if (result.state === 'not_applied') {
        op.status = op.status === 'staged' ? 'staged-not-applied' : 'not_applied';
      }
    }

    for (const run of [...this.runs.values()]) {
      if (run.target !== target) continue;
      run.verification = this.#aggregateGroup(run);
    }
    // 定案（已应用/确证未应用）的旧计划退役，后续回读不再拿它比对。
    this.#retireSettled();

    this.#log('verify', `用 ${observation.id} 核对 ${examined.length} 条未决写入`, {
      target,
      model: info.model.name,
      epoch,
      observation: observation.id,
      examined: examined.map((e) => ({ op: e.opId, state: e.state })),
    });

    return {
      observation: observation.id,
      mode: useMode,
      epoch,
      decoded: Object.fromEntries(
        [...basis.registers].filter(([, s]) => s.provided).map(([n, s]) => [n, decodeRegister(s.register, s.value)]),
      ),
      basisIncomplete: Object.entries(observation.unobserved).map(([register, bits]) => ({ register, unobserved: bits })),
      examined,
      groups: [...this.runs.values()].filter((r) => r.target === target).map((r) => this.groupReport(r)),
    };
  }

  /** 编译一组参数；默认用该目标最新一份回读作基地。 */
  prepare(target, params, { epoch = null, supersede = false } = {}) {
    const info = this.targetInfo(target);
    // 已有“已发出但未定案”的写入时，不允许再排一份计划：那会让两组写入互相覆盖。
    if (!supersede) {
      const active = (this.pending.get(target) ?? [])
        .map((id) => this.ops.get(id))
        .filter((op) => op.sentEpoch != null && !this.#isTerminalOp(op));
      if (active.length) {
        fail(
          'E_UNCONFIRMED_WRITE',
          `设备 ${target} 还有 ${active.map((op) => op.id).join('、')} 未定案，` +
            `先用设备回读确认，再据最新状态重新编译`,
          { target, ops: active.map((op) => op.id) },
        );
      }
    }
    // 还没发出的计划只是草稿，新的编译直接取代它，避免同一寄存器挂两份计划。
    for (const id of this.pending.get(target) ?? []) {
      const op = this.ops.get(id);
      if (op && op.sentEpoch == null && !op.retired && op.status === 'prepared') {
        op.retired = true;
        op.supersededAt = this.ledger.length + 1;
      }
    }
    const chosen = this.latest.get(target);
    const basis = chosen?.basis ?? null;
    const plan = compileChanges(this.program, info.model, params, { target, basis, caps: info.caps });

    const touchedGroups = plan.groups.filter((g) => g.touched.length > 0);
    const runIds = [];
    for (const group of touchedGroups) {
      const id = `run${++this.runSeq}`;
      this.runs.set(id, {
        id,
        target,
        group: group.name,
        model: info.model.name,
        ops: [],
        needsAtomic: group.needsAtomic,
        atomicPath: group.needsAtomic && group.atomic,
        sent: [],
        commit: null,
        verification: null,
        createdAtObservation: chosen?.observation.id ?? null,
      });
      runIds.push(id);
    }

    const ops = plan.steps.map((step) => {
      const changed = step.changed.map((c) => {
        const field = info.model.registers.get(c.register).fields.find((f) => f.name === c.field);
        const snap = chosen?.basis?.registers.get(c.register);
        return {
          field: c.field,
          register: c.register,
          value: c.value,
          before: snap?.provided ? valueAt(field, snap.value) : null,
          effect: field.effect,
          mode: field.mode,
        };
      });
      const op = {
        id: nextId('op'),
        model: info.model.name,
        modelReused: info.reused,
        declaredTarget: target,
        target,
        register: step.register,
        writePath: step.writePath,
        changed,
        retained: step.retained,
        reserved: step.reserved,
        mask: step.mask,
        expectedWord: step.value,
        expectedHex: step.hex,
        basisWord: chosen?.basis?.registers.get(step.register)?.provided
          ? Number(chosen.basis.registers.get(step.register).value)
          : null,
        basisFieldValues: chosen?.basis?.registers.get(step.register)?.provided
          ? Object.fromEntries(
              info.model.registers
                .get(step.register)
                .fields.map((f) => [f.name, valueAt(f, chosen.basis.registers.get(step.register).value)]),
            )
          : null,
        basis: chosen
          ? {
              observationId: chosen.observation.id,
              epoch: chosen.observation.epoch,
              source: chosen.observation.source,
              model: chosen.observation.model,
            }
          : null,
        groups: step.groups,
        runIds: [...runIds],
        feasible: step.feasible,
        blockers: step.blockers,
        status: 'prepared',
        sentEpoch: null,
        acks: [],
        alarmDuring: [],
        verification: null,
        verifiedAt: null,
      };
      this.ops.set(op.id, op);
      for (const runId of runIds) this.runs.get(runId).ops.push(op.id);
      return op;
    });

    if (!this.pending.has(target)) this.pending.set(target, []);
    for (const op of ops) if (op.feasible) this.pending.get(target).push(op.id);

    this.#log('prepare', `编译 ${target} 参数 ${Object.keys(params).join('、')}`, {
      target,
      model: info.model.name,
      modelReused: info.reused,
      epoch,
      basis: chosen
        ? { observationId: chosen.observation.id, epoch: chosen.observation.epoch, source: chosen.observation.source, model: chosen.observation.model }
        : null,
      changes: plan.changes,
      ops: ops.map((o) => ({
        id: o.id,
        register: o.register,
        writePath: o.writePath,
        expected: o.expectedHex,
        feasible: o.feasible,
        blockers: o.blockers.map((b) => ({ field: b.field, reason: b.reason })),
      })),
    });

    if (plan.basis && chosen) plan.basis.observationId = chosen.observation.id;
    else if (plan.basis) plan.basis.observationId = null;
    return {
      ...plan,
      ops,
      runIds,
      summarize: () =>
        plan.summarize
          ? {
              ...plan.summarize(),
              modelReused: info.reused,
              ops: ops.map((o) => ({ id: o.id, register: o.register, expected: o.expectedHex, feasible: o.feasible })),
            }
          : null,
    };
  }

  /** 暂存：只表示设备收下暂存，不代表参数已应用。 */
  stage(opId, { epoch = null, result = 'accepted' } = {}) {
    const op = this.#op(opId);
    if (!op.feasible) fail('E_OP_BLOCKED', `${opId} 不可行，不能暂存`);
    op.acks.push({ kind: 'stage', result, epoch });
    op.status = result === 'accepted' ? 'staged' : 'stage-unknown';
    op.sentEpoch = epoch ?? op.sentEpoch;
    for (const runId of op.runIds) {
      const run = this.runs.get(runId);
      if (!run.sent.includes(opId)) run.sent.push(opId);
    }
    this.#log('stage', `暂存 ${opId}（${op.register}）结果 ${result}`, {
      target: op.target,
      model: op.model,
      register: op.register,
      fields: op.changed.map((c) => c.field),
      epoch,
      basis: op.basis,
      op: opId,
      result,
    });
    this.#refreshAll();
    return this.#opView(op);
  }

  /** 写入（或暂存）回执。unknown 是“回执未到”，不是成功。 */
  ack(opId, result, { epoch = null, error = null } = {}) {
    const op = this.#op(opId);
    if (!['accepted', 'unknown', 'failed'].includes(result)) fail('E_ACK', `未知回执 ${result}`);
    op.acks.push({ kind: 'ack', result, epoch, error });
    op.sentEpoch = epoch ?? op.sentEpoch;
    if (result === 'accepted') op.status = 'accepted';
    else if (result === 'unknown') op.status = 'ack-unknown';
    else op.status = 'failed';
    this.#log('ack', `写入 ${opId} 回执 ${result}${error ? `（${error}）` : ''}`, {
      target: op.target,
      model: op.model,
      register: op.register,
      fields: op.changed.map((c) => c.field),
      epoch,
      basis: op.basis,
      op: opId,
      result,
      error,
    });
    this.#refreshAll();
    return this.#opView(op);
  }

  alarm({ epoch = null, target = null, detail = null } = {}) {
    for (const [t, ids] of this.pending) {
      if (target && t !== target) continue;
      for (const id of ids) {
        const op = this.ops.get(id);
        if (['prepared', 'staged', 'ack-unknown'].includes(op.status)) op.alarmDuring.push({ epoch, detail });
      }
    }
    this.#log('alarm', detail ?? '期间报告新报警', { target, epoch, detail });
  }

  commitGroup(groupName, result, { target = null, epoch = null } = {}) {
    const candidates = [...this.runs.values()].filter(
      (r) => r.group === groupName && (!target || r.target === target),
    );
    if (candidates.length === 0) fail('E_UNKNOWN_GROUP', `没有组 ${groupName} 的写入记录`);
    const run = candidates.filter((r) => r.sent.length > 0).at(-1) ?? candidates.at(-1);
    if (!run.atomicPath) fail('E_NO_COMMIT', `设备 ${run.target} 不支持原子提交组 ${groupName}`);
    if (!['accepted', 'unknown', 'not_applied', 'failed'].includes(result)) {
      fail('E_COMMIT', `未知提交结果 ${result}`);
    }
    run.commit = { result, epoch };
    this.#log('commit', `提交组 ${groupName} 结果 ${result}`, {
      target: run.target,
      model: run.model,
      epoch,
      group: groupName,
      result,
      ops: run.ops,
    });
    this.#refreshAll();
    return this.groupReport(run);
  }

  #op(opId) {
    const op = this.ops.get(opId);
    if (!op) fail('E_UNKNOWN_OP', `没有写入记录 ${opId}`);
    return op;
  }

  #refreshAll() {
    for (const run of this.runs.values()) {
      if (run.verification) run.verification = this.#aggregateGroup(run);
    }
    this.#retireSettled();
  }

  #retireSettled() {
    for (const run of this.runs.values()) {
      const state = run.verification?.state;
      if (state === 'applied' || state === 'not_applied' || state === 'applied-with-drift') {
        run.closedAt = run.closedAt ?? this.ledger.length;
        // 定案的计划不再参与后续回读核对；状态保留在组报告里供交班查看。
        for (const id of run.ops) this.ops.get(id).retired = true;
      }
    }
  }

  #isTerminalOp(op) {
    // 无组操作直接看自己的回读结论；有组的操作看组的最终状态。
    if (op.runIds.length === 0) {
      const state = op.verification?.state;
      return state === 'applied' || state === 'not_applied' || state === 'diverged';
    }
    for (const runId of op.runIds) {
      const run = this.runs.get(runId);
      if (!run?.verification) continue;
      if (['applied', 'not_applied', 'applied-with-drift'].includes(run.verification.state)) return true;
    }
    return false;
  }

  /** 只核对未退役的写入；重建后旧计划退役，避免新旧字混在一起。 */
  #activeOps(target) {
    return (this.pending.get(target) ?? [])
      .map((id) => this.ops.get(id))
      .filter((op) => !op.retired);
  }

  /**
   * 组状态：
   *   applied       回读证实已落地，且（原子组）提交已接受
   *   not_applied   回读证实未落地，且原子组提交明确未应用
   *   await-commit  字已到位但提交结果未知/未到——不能当作已应用
   *   pending       有回执未知、有未核对操作，或提交未发
   *   split         组内一部分已应用、一部分未应用：矛盾，必须人工复核
   *   needs-review  回读与新旧值都对不上
   */
  #aggregateGroup(run) {
    const ops = run.ops.map((id) => this.ops.get(id));
    const states = ops.map((op) => op.verification?.state ?? 'unread');
    const verifyObs = ops
      .map((op) => (op.verifiedAt ? this.observations.find((o) => o.id === op.verifiedAt) : null))
      .filter(Boolean);
    const lastObs = verifyObs.length
      ? verifyObs.reduce((a, b) => ((a.epoch ?? -1) >= (b.epoch ?? -1) ? a : b))
      : null;
    const runSentAt = ops.reduce((m, op) => Math.max(m, op.sentEpoch ?? -Infinity), -Infinity);
    // 没有 epoch 就无法证明回读晚于发送；这类回读只能当参考，不能定案。
    const orderingKnown = lastObs != null && lastObs.epoch != null && Number.isFinite(runSentAt);
    const observedAfterSend = orderingKnown && lastObs.epoch >= runSentAt;
    const observedAfterCommit =
      !run.commit ||
      (lastObs != null &&
        lastObs.epoch != null &&
        run.commit.epoch != null &&
        lastObs.epoch >= run.commit.epoch);
    const commitAccepted = run.commit?.result === 'accepted';
    const commitRejected = run.commit?.result === 'not_applied' || run.commit?.result === 'failed';

    let state;
    if (states.every((s) => s === 'applied' || s === 'applied-with-drift')) {
      if (!run.atomicPath) state = states.includes('applied-with-drift') ? 'applied-with-drift' : 'applied';
      else if (commitAccepted) {
        state = observedAfterCommit
          ? states.includes('applied-with-drift') ? 'applied-with-drift' : 'applied'
          : 'pending';
      }
      else if (commitRejected) state = 'pending';
      else state = 'await-commit';
    } else if (states.every((s) => s === 'not_applied')) {
      if (!observedAfterSend || !observedAfterCommit) state = 'pending';
      else if (run.atomicPath && !commitRejected) state = 'pending';
      else state = 'not_applied';
    } else if (
      states.some((s) => s === 'applied' || s === 'applied-with-drift') &&
      states.some((s) => s === 'not_applied')
    ) {
      state = 'split';
    } else if (states.every((s) => s === 'unread')) {
      state = run.sent.length ? 'pending' : 'prepared';
    } else if (states.some((s) => s === 'partial' || s === 'diverged' || s === 'unknown')) {
      state = 'needs-review';
    } else {
      state = 'pending';
    }

    const canRebuild =
      state === 'not_applied' &&
      observedAfterSend &&
      observedAfterCommit &&
      ops.every((op) => {
        const obs = this.observations.find((o) => o.id === op.verifiedAt);
        if (!obs) return false;
        const touchesClear =
          op.changed.some((c) => c.effect === 'clear_on_write') ||
          (op.writePath === 'whole' && op.retained.some((r) => r.effect === 'clear_on_write'));
        return obs.source === 'observe' || !touchesClear;
      });

    return {
      state,
      perOp: states,
      observedAfterSend: Boolean(observedAfterSend),
      observedAfterCommit: Boolean(observedAfterCommit),
      observations: verifyObs.map((o) => o.id),
      commit: run.commit,
      canRebuild,
    };
  }

  #opView(op) {
    return {
      id: op.id,
      model: op.model,
      modelReused: op.modelReused,
      target: op.target,
      register: op.register,
      writePath: op.writePath,
      changed: op.changed.map((c) => ({ field: c.field, value: c.value, before: c.before })),
      expected: op.expectedHex,
      basis: op.basis,
      status: op.status,
      verification: op.verification?.state ?? null,
      verifiedAt: op.verifiedAt,
      drift: op.verification?.drift ?? [],
      alarmDuring: op.alarmDuring,
    };
  }

  groupReport(run) {
    return {
      runId: run.id,
      group: run.group,
      target: run.target,
      model: run.model,
      atomicPath: run.atomicPath,
      needsAtomic: run.needsAtomic,
      ops: run.ops.map((id) => this.#opView(this.ops.get(id))),
      sent: run.sent,
      commit: run.commit,
      verification: run.verification,
      state: run.verification?.state ?? (run.sent.length ? 'pending' : 'prepared'),
      canRebuild: run.verification?.canRebuild ?? false,
    };
  }

  status(target = null) {
    const groups = [...this.runs.values()]
      .filter((r) => !target || r.target === target)
      .map((r) => this.groupReport(r));
    const openStates = new Set(['pending', 'await-commit', 'split', 'needs-review']);
    const pendingGroups = groups.filter((g) => openStates.has(g.state));
    const appliedGroups = groups.filter((g) => g.state === 'applied' || g.state === 'applied-with-drift');
    const driftedGroups = groups.filter((g) => g.state === 'applied-with-drift');
    const notAppliedGroups = groups.filter((g) => g.state === 'not_applied');
    return {
      target,
      groups,
      pendingGroups: pendingGroups.map((g) => ({ runId: g.runId, group: g.group, target: g.target, state: g.state })),
      appliedGroups: appliedGroups.map((g) => ({ runId: g.runId, group: g.group, target: g.target })),
      notAppliedGroups: notAppliedGroups.map((g) => ({ runId: g.runId, group: g.group, target: g.target })),
      // 参数已应用但回读看到未改位被外部改动（如期间新报警）：要交代，不算失败。
      driftGroups: driftedGroups.map((g) => ({
        runId: g.runId,
        group: g.group,
        target: g.target,
        drift: g.ops.flatMap((o) => o.drift ?? []),
      })),
      appliedOps: appliedGroups.flatMap((g) =>
        g.ops.map((o) => ({ op: o.id, target: g.target, register: o.register, fields: o.changed })),
      ),
      // 有未决组时，只允许在“未决组不碰的寄存器/设备”上做独立操作。
      safeToContinue: pendingGroups.length === 0,
    };
  }

  /**
   * 调参台视图：把“待确认”“新参数已应用”“旧参数仍在生效”“可安全继续的独立寄存器”
   * 分开列出。每一项都带最后一份确证观察，供交班复核。
   */
  board(target = null) {
    const runs = [...this.runs.values()].filter((r) => !target || r.target === target);
    const pendingStates = new Set(['pending', 'await-commit', 'split', 'needs-review']);
    const pending = runs.filter((r) => pendingStates.has(r.verification?.state ?? (r.sent.length ? 'pending' : 'prepared')));
    const applied = runs.filter((r) => r.verification?.state === 'applied');
    const oldStillActive = runs.filter((r) => r.verification?.state === 'not_applied');

    const pendingRegisters = new Set();
    for (const run of pending) {
      for (const id of run.ops) pendingRegisters.add(`${run.target}/${this.ops.get(id).register}`);
    }

    const latestConfirmed = {};
    for (const [t, { observation }] of this.latest) {
      if (target && t !== target) continue;
      latestConfirmed[t] = observation;
    }

    const independentRegisters = {};
    for (const t of new Set([...this.targets.keys()])) {
      if (target && t !== target) continue;
      let info;
      try {
        info = this.targetInfo(t);
      } catch {
        continue;
      }
      independentRegisters[t] = [...info.model.registers.values()]
        .filter((r) => !pendingRegisters.has(`${t}/${r.name}`))
        .map((r) => r.name);
    }

    const view = (run) => ({
      runId: run.id,
      group: run.group,
      target: run.target,
      state: run.verification?.state ?? (run.sent.length ? 'pending' : 'prepared'),
      commit: run.commit,
      observations: run.verification?.observations ?? [],
      operations: run.ops.map((id) => {
        const op = this.ops.get(id);
        return {
          op: op.id,
          register: op.register,
          changed: op.changed.map((c) => ({ field: c.field, value: c.value, before: c.before })),
          verification: op.verification?.state ?? null,
          verifiedAt: op.verifiedAt,
          alarmDuring: op.alarmDuring,
        };
      }),
    });

    return {
      target,
      pendingConfirmation: pending.map(view),
      confirmedAppliedNow: applied.map(view),
      confirmedOldParameters: oldStillActive.map((run) => ({
        ...view(run),
        // 回读证明这些字段仍是写入前的值：旧的产线参数没有被这次变更替换。
        stillInEffect: run.ops.map((id) => {
          const op = this.ops.get(id);
          return {
            register: op.register,
            fields: op.changed.map((c) => ({ field: c.field, value: c.before })),
          };
        }),
      })),
      independentRegisters,
      latestConfirmed,
      safeToContinue: pending.length === 0,
    };
  }

  /**
   * 独立安全操作预演：只编译、不登记为待写入，所以不会和未决组混淆，
   * 也不会在两份计划之间制造“谁先写”的歧义。
   */
  independentPlan(target, params, { epoch = null } = {}) {
    const info = this.targetInfo(target);
    const chosen = this.latest.get(target);
    const proposed = compileChanges(this.program, info.model, params, {
      target,
      basis: chosen?.basis ?? null,
      caps: info.caps,
    });
    const pendingRegisters = new Set();
    for (const run of this.runs.values()) {
      const state = run.verification?.state ?? (run.sent.length ? 'pending' : 'prepared');
      if (!['pending', 'await-commit', 'split', 'needs-review'].includes(state)) continue;
      for (const id of run.ops) pendingRegisters.add(`${run.target}/${this.ops.get(id).register}`);
    }
    const conflicts = proposed.steps
      .filter((step) => pendingRegisters.has(`${target}/${step.register}`))
      .map((step) => ({ register: step.register }));
    return {
      ...proposed,
      independent: conflicts.length === 0 && proposed.blocked.length === 0,
      conflicts,
      pendingRegisters: [...pendingRegisters],
    };
  }

  /**
   * 用最新确证状态重建计划。不重放旧字；条件不成则拒绝并说明缺什么。
   */
  rebuild(runOrId, { epoch = null } = {}) {
    const run =
      typeof runOrId === 'object'
        ? runOrId
        : this.runs.get(runOrId) ??
          [...this.runs.values()].filter((r) => r.group === runOrId).at(-1);
    if (!run) fail('E_UNKNOWN_GROUP', '没有可重建的组');
    const ops = run.ops.map((id) => this.#op(id));
    const verification = run.verification;
    if (!verification) fail('E_NEEDS_CONFIRMATION', `组 ${run.group} 还没有任何回读`, { group: run.group });
    if (verification.state !== 'not_applied') {
      fail(
        'E_NEEDS_CONFIRMATION',
        `组 ${run.group} 当前状态是 ${verification.state}，不能重发；` +
          `需要发送之后的无副作用回读确认整组未应用，且原子组提交明确为 not_applied`,
        { group: run.group, state: verification.state, perOp: verification.perOp, commit: run.commit },
      );
    }
    const params = {};
    for (const op of ops) {
      for (const c of op.changed) params[`${c.register}.${c.field}`] = c.value;
    }
    // 旧组定案为未应用后退役，避免后续回读继续拿旧计划比对。
    for (const id of run.ops) this.ops.get(id).retired = true;
    this.#log('rebuild', `按最新回读重建组 ${run.group}`, {
      target: run.target,
      model: run.model,
      epoch,
      group: run.group,
      basis: this.latest.get(run.target)
        ? { observationId: this.latest.get(run.target).observation.id, epoch: this.latest.get(run.target).observation.epoch }
        : null,
      params,
    });
    return this.prepare(run.target, params, { epoch });
  }

  /** 交班查询：这次写入依据哪个型号、哪份观察。 */
  explainWrite(opId) {
    const op = this.#op(opId);
    const observation = op.basis?.observationId
      ? this.observations.find((o) => o.id === op.basis.observationId)
      : null;
    return {
      op: this.#opView(op),
      declaredTarget: op.declaredTarget,
      modelUsed: op.model,
      modelReused: op.modelReused,
      basisObservation: observation,
      basis: op.basis,
      ledgerSeq: this.ledger.filter((e) => e.op === op.id).map((e) => e.seq),
    };
  }

  handover() {
    return {
      session: this.name,
      board: this.board(),
      models: this.modelNames,
      observations: this.observations,
      latest: Object.fromEntries([...this.latest].map(([target, { observation }]) => [target, observation.id])),
      pending: Object.fromEntries(
        [...this.pending].map(([target, ids]) => [
          target,
          ids
            .map((id) => this.ops.get(id))
            .filter((op) => op && !op.retired)
            .map((op) => this.#opView(op)),
        ]),
      ),
      groups: [...this.runs.values()].map((run) => this.groupReport(run)),
      ledger: this.ledger,
    };
  }
}

/**
 * 用回读字核对一次写入。状态：
 *  applied            改的字段都已是新值
 *  applied-with-drift 改的字段到位，但保留位被外部改动（如期间新报警）
 *  not_applied        改的字段仍是旧值
 *  partial            部分到位、部分仍是旧值
 *  diverged           改的字段既非新值也非旧值
 *  unknown            缺该寄存器，或改的位全是无法用回读判断的副作用位
 */
export function verifyOp(op, words, model, { mode = 'observe' } = {}) {
  const register = model.registers.get(op.register);
  if (!register) return { state: 'unknown', reason: 'register-missing' };
  const after = words.get(op.register);
  if (after === undefined) return { state: 'unknown', reason: 'readback-missing' };

  let applied = 0;
  let notApplied = 0;
  let ambiguous = 0;
  let mismatch = 0;
  const fields = [];
  for (const change of op.changed) {
    const field = register.fields.find((f) => f.name === change.field);
    const now = valueAt(field, after);
    const entry = { field: change.field, before: change.before, expected: change.value, now };
    if (field.effect === 'clear_on_write') {
      entry.sideEffect = 'ambiguous';
      entry.note = `${field.mode} 位：回读无法证明本次写入是否触发清除`;
      ambiguous += 1;
    } else if (field.effect === 'clear_on_read') {
      entry.sideEffect = mode === 'ordinary' ? 'cleared-by-read' : 'read-clears';
      entry.note = '读取清除位：回读本身会改变它';
      ambiguous += 1;
    } else if (now === change.value) applied += 1;
    else if (change.before != null && now === change.before) notApplied += 1;
    else {
      entry.mismatch = true;
      mismatch += 1;
    }
    fields.push(entry);
  }

  const drift = [];
  if (op.writePath === 'whole' && op.expectedWord != null) {
    const expected = BigInt(op.expectedWord);
    for (const field of register.fields) {
      if (op.changed.some((c) => c.field === field.name)) continue;
      if (field.effect === 'clear_on_read' && mode === 'ordinary') continue;
      if (field.effect === 'clear_on_write') {
        // 清除位不按“期望字里的常量”比：常量只表示“不触发清除”。
        // 与写入前的基底相比若变了，只能是外部事件（期间新报警）造成的。
        const before = op.basisFieldValues?.[field.name];
        const now = valueAt(field, after);
        if (before !== undefined && now !== before) {
          drift.push({
            field: field.name,
            expected: before,
            now,
            external: true,
            note: `${field.mode} 位在写入后由外部改变；本次写入回填的是“不清除”常量，没有触发清除`,
          });
        }
        continue;
      }
      const want = valueAt(field, expected);
      const now = valueAt(field, after);
      if (want !== now) drift.push({ field: field.name, expected: want, now, external: true });
    }
    if ((after & register.wordMask) === (expected & register.wordMask) && drift.length === 0) {
      return { state: 'applied', via: 'whole-word-match', fields, drift: [] };
    }
  }

  let state;
  if (mismatch > 0 && applied === 0 && notApplied === 0) state = 'diverged';
  else if (applied > 0 && notApplied === 0) state = drift.length ? 'applied-with-drift' : 'applied';
  else if (applied === 0 && notApplied > 0) state = 'not_applied';
  else if (applied > 0 && notApplied > 0) state = 'partial';
  else if (ambiguous > 0) state = 'unknown';
  else state = 'unknown';

  if (op.basisWord != null && after === BigInt(op.basisWord) && notApplied > 0) state = 'not_applied';
  return { state, via: 'field-values', fields, drift };
}

function decodeRegister(register, word) {
  return {
    value: Number(word),
    hex: `0x${(word & register.wordMask).toString(16).padStart(Math.ceil(register.width / 4), '0')}`,
    fields: Object.fromEntries(register.fields.map((f) => [f.name, valueAt(f, word)])),
    reserved: register.reserved.map((bit) => Number((word >> BigInt(bit)) & 1n)),
  };
}

function normalizeRegisterMap(registers) {
  const out = new Map();
  for (const [name, value] of Object.entries(registers ?? {})) {
    const n = typeof value === 'bigint' ? value : Number(value);
    if (!Number.isSafeInteger(Number(n)) || n < 0) {
      fail('E_OBSERVE', `回读 ${name}=${value} 不是合法的非负整数`);
    }
    out.set(name, BigInt(n));
  }
  return out;
}
