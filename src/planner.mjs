import { fail } from './errors.mjs';
import { fieldRef, resolveTargetField, valueAt } from './registers.mjs';

export class PlanError extends Error {
  constructor(code, message, details = null) {
    super(`${code}: ${message}`);
    this.name = 'PlanError';
    this.code = code;
    this.details = details;
  }
}

export function fieldLabel(field) {
  return `${field.model}.${field.register}.${field.name}`;
}

const hex = (register, word) =>
  `0x${(word & register.wordMask).toString(16).padStart(Math.ceil(register.width / 4), '0')}`;

/**
 * 把一次参数变更编译成按寄存器分裂的计划。每个寄存器一步，独立判定可行性。
 *
 * 写入路径由设备能力和声明共同决定：
 *  - masked：只写被改字段的位，未改字段与保留位不被触碰，因此不需要基地；
 *  - whole ：用一份观察作基地，未改字段、保留位原样回填；
 *  - 清除位在整字里写“不清除”的常量（w1c→0、w0c→1），绝不原样回填读回值；
 *  - 同组必须一起生效的字段，只有设备支持 stage/commit 才可能原子落地。
 */
export function compileChanges(program, model, changes, { target = null, basis = null, caps = null, alternatives: withAlternatives = true } = {}) {
  if (!model) fail('E_UNKNOWN_MODEL', '没有可用的型号声明');
  const capabilities = caps ?? {
    canWhole: true,
    canMasked: false,
    canStage: false,
    canCommit: false,
    canObserve: true,
    canOrdinary: true,
  };

  const requested = new Map();
  for (const [name, value] of Object.entries(changes ?? {})) {
    let hit;
    try {
      hit = resolveTargetField(program, model, name);
    } catch (err) {
      throw new PlanError('E_PARAM', err.message, { param: name });
    }
    if (hit.field.reserved) {
      throw new PlanError('E_RESERVED', `参数 ${name} 指向保留字段 ${fieldLabel(hit.field)}，不能调`, {
        field: fieldRef(hit.field),
      });
    }
    if (requested.has(hit.field)) {
      throw new PlanError(
        'E_DUP_PARAM',
        `参数 ${name} 与 ${requested.get(hit.field).name} 都指向 ${fieldLabel(hit.field)}`,
        { field: fieldRef(hit.field) },
      );
    }
    const max = (1n << BigInt(hit.field.size)) - 1n;
    if (!Number.isSafeInteger(value) || value < 0 || BigInt(value) > max) {
      throw new PlanError('E_RANGE', `参数 ${name}=${value} 超出 ${fieldLabel(hit.field)} 的 0..${max}`, {
        field: fieldRef(hit.field),
        value,
        max: Number(max),
      });
    }
    requested.set(hit.field, { ...hit, name, value });
  }

  if (requested.size === 0) {
    throw new PlanError('E_NO_PARAMS', `按型号 ${model.name} 解析后没有可写字段`, { model: model.name });
  }

  const warnings = [];

  // 组原子性：点名的成员之间“一起生效”是否可能。
  const groups = [];
  for (const group of model.groups) {
    const touched = group.members.filter((m) => requested.has(m.field));
    if (touched.length === 0) continue;
    const needsAtomic = touched.length > 1;
    const atomic = !needsAtomic || (capabilities.canStage && capabilities.canCommit);
    const blockers = atomic
      ? []
      : [
          {
            model: model.name,
            register: touched[0].register,
            field: touched.map((m) => m.field.name).join(','),
            range: touched.map((m) => [m.field.lo, m.field.hi]),
            reason: 'group-atomicity',
            message:
              `组 ${group.name} 的 ${touched.map((m) => m.field.name).join('、')} 必须一起生效，` +
              `但设备 ${target ?? model.name} 不支持 stage/commit，无法原子落地`,
          },
        ];
    groups.push({
      name: group.name,
      members: group.members.map((m) => ({ ...fieldRef(m.field), change: requested.get(m.field)?.value ?? null })),
      touched: touched.map((m) => fieldRef(m.field)),
      needsAtomic,
      atomic,
      mode: capabilities.canStage && capabilities.canCommit ? 'stage-commit' : 'direct',
      blockers,
    });
  }

  const steps = [];
  for (const register of model.registers.values()) {
    const explicit = register.fields.filter((f) => requested.has(f));
    if (explicit.length === 0) continue;
    steps.push(buildStep({ model, register, explicit, requested, basis, capabilities, target }));
  }

  // 组原子性阻塞按寄存器落回对应步骤。
  for (const group of groups) {
    if (group.blockers.length === 0) continue;
    for (const step of steps) {
      if (group.touched.some((t) => t.register === step.register)) {
        step.blockers.push(...group.blockers);
      }
    }
  }

  if (basis && basis.source === 'ordinary') {
    for (const step of steps) {
      const register = model.registers.get(step.register);
      const lost = register.fields.filter((f) => f.readKind === 'ordinary' && basis.registers.get(step.register)?.provided);
      if (!lost.length) continue;
      warnings.push({
        model: model.name,
        register: register.name,
        fields: lost.map((f) => fieldRef(f)),
        code: 'W_ORDINARY_READ',
        message:
          `基地来自普通读取：${lost.map((f) => f.name).join('、')} 已在读取时被清掉，` +
          `任何后续写入都无法把它们的读取前状态找回；本次只保证不改写这些位`,
      });
    }
  }

  const finished = steps.map(finalizeStep);
  // 如果同组另一个寄存器被阻塞，这个寄存器即便自己能写，也不能单独落地。
  const blockedRegisters = new Set(finished.filter((s) => !s.feasible).map((s) => s.register));
  for (const step of finished) {
    if (step.feasible && step.groups.some((g) => {
      const gp = groups.find((x) => x.name === g);
      return gp && gp.touched.some((t) => blockedRegisters.has(t.register));
    })) {
      step.groupCoupledBlock = true;
    }
  }

  // 每个被阻塞的寄存器单独试一试：若不是“同组一起生效”绑住的，
  // 这里能说明“这一组寄存器本身可以独立安全写入”。
  const alternatives = [];
  if (withAlternatives) {
    for (const step of finished) {
      if (step.feasible && !step.groupCoupledBlock) continue;
      const coupledGroups = step.groups.filter((name) => {
        const group = groups.find((g) => g.name === name);
        return group && group.needsAtomic;
      });
      const soloParams = {};
      for (const change of step.changed) soloParams[`${change.register}.${change.field}`] = change.value;
      let solo;
      try {
        solo = compileChanges(program, model, soloParams, {
          target: `${target ?? model.name}/${step.register}`,
          basis,
          caps: capabilities,
          alternatives: false,
        });
      } catch {
        continue;
      }
      if (solo.allowed.length) {
        alternatives.push({
          register: step.register,
          fields: Object.keys(soloParams),
          released: solo.allowed.map((s) => ({ register: s.register, hex: s.hex })),
          breaksGroupAtomicity: coupledGroups.length > 0,
          groups: coupledGroups,
          note: coupledGroups.length
            ? `单独写 ${step.register} 本身安全，但组 ${coupledGroups.join('、')} 不再一起生效；` +
              `采用它等于放弃原子性，需维护员明确接受`
            : '这些寄存器没有和别的必需参数绑定，可以单独安全写入',
        });
      }
    }
  }

  const summarize = () => ({
    target: target ?? model.name,
    model: model.name,
    allowed: allowedSteps.map((s) => ({ register: s.register, writePath: s.writePath, hex: s.hex })),
    blocked: blockedSteps.map((s) => ({
      register: s.register,
      fields: [...new Set(s.blockers.map((b) => b.field))],
      details: s.blockers,
    })),
    groups: groups.map((g) => ({
      group: g.name,
      needsAtomic: g.needsAtomic,
      atomic: g.atomic,
      blockers: g.blockers,
    })),
    alternatives,
    warnings,
    changes: [...requested.values()].map((r) => ({
      name: r.name,
      register: r.register.name,
      field: r.field.name,
      value: r.value,
    })),
  });

  const allowedSteps = finished.filter((s) => s.feasible && !s.groupCoupledBlock);
  const blockedSteps = finished.filter((s) => !s.feasible || s.groupCoupledBlock);

  return {
    summarize,
    target: target ?? model.name,
    model: model.name,
    capabilities: {
      whole: capabilities.canWhole,
      masked: capabilities.canMasked,
      stage: capabilities.canStage,
      commit: capabilities.canCommit,
      observe: capabilities.canObserve,
      ordinary: capabilities.canOrdinary,
    },
    basis: basis
      ? { ...summarizeBasis(basis), observationId: basis.observationId ?? null }
      : null,
    changes: [...requested.values()].map((r) => ({
      name: r.name,
      model: model.name,
      register: r.register.name,
      field: r.field.name,
      range: [r.field.lo, r.field.hi],
      value: r.value,
      via: r.via,
    })),
    groups,
    warnings,
    steps: finished,
    alternatives,
    allowed: allowedSteps,
    blocked: blockedSteps,
  };
}

function finalizeStep(step) {
  const blockers = [];
  const seen = new Set();
  for (const b of step.blockers) {
    const key = `${b.reason}|${b.field}|${b.range}`;
    if (seen.has(key)) continue;
    seen.add(key);
    blockers.push(b);
  }
  return { ...step, blockers, feasible: blockers.length === 0 && step.value !== null };
}

function summarizeBasis(basis) {
  const registers = {};
  for (const [name, snap] of basis.registers) {
    if (!snap.provided) continue;
    registers[name] = { value: Number(snap.value), unobserved: [...snap.unobserved].sort((a, b) => a - b) };
  }
  return { target: basis.target, model: basis.model, epoch: basis.epoch, source: basis.source, registers };
}

function buildStep({ model, register, explicit, requested, basis, capabilities, target }) {
  const snap = basis?.registers.get(register.name) ?? {
    register,
    provided: false,
    value: 0n,
    unobserved: new Set(Array.from({ length: register.width }, (_, b) => b)),
  };
  const basisSource = basis?.source ?? null;
  const blockers = [];
  const hazards = [];
  const changedMask = explicit.reduce((m, f) => m | f.mask, 0n);
  const mustWhole = explicit.some((f) => f.effect === 'clear_on_write') || !capabilities.canMasked;
  const useMasked = !mustWhole && capabilities.canMasked;
  const groups = new Set(
    model.groups
      .filter((g) => g.members.some((m) => m.field.register === register.name && requested.has(m.field)))
      .map((g) => g.name),
  );

  // 1) 字段自身的写入语义。
  for (const field of explicit) {
    if (field.effect === 'clear_on_write') {
      blockers.push({
        ...fieldRef(field),
        reason: 'clear_on_write-not-tunable',
        message:
          `字段 ${fieldLabel(field)} 是 ${field.mode} 状态位，不是可调参数；` +
          `写 ${field.write.clearsOn === 'write-1' ? '1' : '0'} 会清除它，回读也无法证明是否误清`,
      });
    } else if (field.effect === 'clear_on_read') {
      blockers.push({
        ...fieldRef(field),
        reason: 'read_clear',
        message: `字段 ${fieldLabel(field)} 靠读取清除，没有普通写入语义，无法写出并确认`,
      });
    } else if (field.effect === 'volatile') {
      blockers.push({
        ...fieldRef(field),
        reason: 'volatile',
        message: `字段 ${fieldLabel(field)} 是易变位，写入结果无法用回读确认`,
      });
    } else if (field.side === 'write_once' && snap.provided) {
      const current = valueAt(field, snap.value);
      if (requested.get(field).value !== current) {
        blockers.push({
          ...fieldRef(field),
          reason: 'write_once',
          message: `字段 ${fieldLabel(field)} 是一次性写入位，已有值 ${current}，不能改成 ${requested.get(field).value}`,
        });
      }
    }
  }

  // 2) 组装。
  let value = null;
  if (useMasked) {
    let payload = 0n;
    let ok = true;
    for (const field of explicit) {
      if (field.effect === 'clear_on_read' || field.effect === 'volatile' || field.reserved) {
        ok = false;
        continue;
      }
      payload |= BigInt(requested.get(field).value) << BigInt(field.lo);
    }
    value = ok ? payload & register.wordMask : null;
    hazards.push({
      kind: 'write-path',
      message: `掩码写入：只写 ${explicit.map((f) => f.name).join('、')} 的位，未改字段与保留位不被触碰`,
    });
  } else if (!snap.provided) {
    for (const field of register.fields) {
      if (requested.get(field)) continue;
      blockers.push({
        ...fieldRef(field),
        reason: 'no-basis',
        message:
          `寄存器 ${register.name} 没有已知值作基地；整字写入会` +
          `${field.reserved ? '写坏保留字段' : '破坏未改字段'} ${field.name}`,
      });
    }
    for (const bit of register.reserved) {
      blockers.push({
        model: model.name,
        register: register.name,
        field: 'reserved',
        range: [bit, bit],
        reason: 'no-basis',
        message: `保留位第 ${bit} 位没有已知值，整字写入会写坏它`,
      });
    }
  } else {
    const unknown = new Set(snap.unobserved);
    for (const field of register.fields) {
      if (requested.get(field) || field.reserved) continue;
      if (field.effect === 'clear_on_write') continue; // 用常量保证不清除
      if (field.effect === 'clear_on_read' && basisSource === 'ordinary') {
        blockers.push({
          ...fieldRef(field),
          reason: 'read-cleared-by-basis',
          message:
            `未改字段 ${fieldLabel(field)} 被作基地的普通读取清掉了，` +
            `设备没有无副作用回读，整字写入无法保住它`,
        });
        continue;
      }
      if (field.effect === 'volatile') {
        blockers.push({
          ...fieldRef(field),
          reason: 'volatile-retained',
          message: `未改字段 ${fieldLabel(field)} 是易变位，整字写入会把不稳定值写回去`,
        });
        continue;
      }
      for (let b = field.lo; b <= field.hi; b++) {
        if (!unknown.has(b)) continue;
        blockers.push({
          ...fieldRef(field),
          reason: 'retain-unknown',
          message: `未改字段 ${fieldLabel(field)} 的第 ${b} 位在基地里不可知，整字写入会写错`,
        });
        break;
      }
    }
    for (const field of register.fields) {
      if (!field.reserved || requested.get(field)) continue;
      for (let b = field.lo; b <= field.hi; b++) {
        if (!unknown.has(b)) continue;
        blockers.push({
          ...fieldRef(field),
          reason: 'retain-unknown',
          message: `保留字段 ${fieldLabel(field)} 的第 ${b} 位在基地里不可知，整字写入会写错`,
        });
        break;
      }
    }
    for (const bit of register.reserved) {
      if (unknown.has(bit)) {
        blockers.push({
          model: model.name,
          register: register.name,
          field: 'reserved',
          range: [bit, bit],
          reason: 'retain-unknown',
          message: `保留位第 ${bit} 位在基地里不可知，整字写入会写错`,
        });
      }
    }
    value = assembleWhole(register, requested, snap);
  }

  return {
    target,
    model: model.name,
    register: register.name,
    width: register.width,
    wordMask: Number(register.wordMask),
    writePath: useMasked ? 'masked' : 'whole',
    changed: explicit.map((f) => ({ ...fieldRef(f), value: requested.get(f).value, via: requested.get(f).via })),
    retained: register.fields
      .filter((f) => !requested.has(f))
      .map((f) => ({
        ...fieldRef(f),
        value: snap.provided ? valueAt(f, snap.value) : null,
        effect: f.effect,
        preservedBy:
          f.effect === 'clear_on_write'
            ? f.write.clearsOn === 'write-1' ? 'write-0' : 'write-1'
            : f.reserved ? (useMasked ? 'mask' : 'base')
            : useMasked ? 'mask' : 'base',
      })),
    reserved: {
      bits: register.reserved,
      known: snap.provided && !register.reserved.some((b) => snap.unobserved.has(b)),
      value:
        snap.provided
          ? register.reserved.reduce((acc, bit, i) => acc | (Number((snap.value >> BigInt(bit)) & 1n) << i), 0)
          : null,
      preservedBy: useMasked ? 'mask' : 'base',
    },
    groups: [...groups],
    mask: Number(changedMask),
    value: value === null ? null : Number(value),
    hex: value === null ? null : hex(register, value),
    blockers,
    hazards,
    basis: {
      target: basis?.target ?? null,
      epoch: basis?.epoch ?? null,
      source: basisSource,
      provided: snap.provided,
      unknownBits: [...snap.unobserved].sort((a, b) => a - b),
    },
  };
}

/**
 * 组装整字：从基地取未改字段和保留位；被改字段写新值；
 * 所有未改的 clear-on-write 字段写清除常量（w1c→0，w0c→1），
 * 这样即使基地里该位是“报警中”，回写也不会触发清除。
 */
function assembleWhole(register, requested, snap) {
  if (!snap.provided) return null;
  let word = snap.value & register.wordMask;
  for (const field of register.fields) {
    if (requested.has(field)) {
      const { value } = requested.get(field);
      word = (word & ~field.mask) | (BigInt(value) << BigInt(field.lo));
    } else if (field.effect === 'clear_on_write') {
      if (field.write.clearsOn === 'write-1') word &= ~field.mask;
      else if (field.write.clearsOn === 'write-0') word |= field.mask;
    }
  }
  return word & register.wordMask;
}
