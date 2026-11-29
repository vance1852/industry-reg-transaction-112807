import { fail } from './errors.mjs';
import { resolveModel } from './parser.mjs';

/** 目标名 → 型号。R2-lite 这类同族设备没有独立布局时沿用 R2 的声明。 */
export function modelForTarget(program, target) {
  const model = resolveModel(program, target);
  if (!model) fail('E_UNKNOWN_MODEL', `没有型号或型号族能匹配 ${target}`);
  return { model, reused: model.name !== target };
}

/**
 * 在型号里解析参数名：REG.field > 字段原名 > 字段内联别名 > alias 语句。
 * 同名出现在多个寄存器时拒绝猜测。
 */
export function resolveTargetField(program, model, name) {
  if (name.includes('.')) {
    const [regName, fieldName] = name.split('.', 2);
    const register = model.registers.get(regName);
    if (!register) fail('E_UNKNOWN_REGISTER', `型号 ${model.name} 没有寄存器 ${regName}`);
    const field = register.fields.find((f) => f.name === fieldName);
    if (!field) fail('E_UNKNOWN_FIELD', `型号 ${model.name}.${regName} 没有字段 ${fieldName}`);
    return { field, register, via: 'qualified', declaredAs: field.name };
  }
  const direct = [];
  for (const register of model.registers.values()) {
    const field = register.fields.find((f) => f.name === name);
    if (field) direct.push({ field, register, via: 'field', declaredAs: field.name });
  }
  if (direct.length > 1) {
    fail('E_AMBIGUOUS_FIELD', `型号 ${model.name} 的 ${name} 出现在多个寄存器，请写成 寄存器.字段`);
  }
  if (direct.length === 1) return direct[0];

  for (const register of model.registers.values()) {
    for (const field of register.fields) {
      const alias = field.aliases.find((a) => a.name === name);
      if (alias) return { field, register, via: 'inline-alias', declaredAs: alias.name, aliasSite: alias.site };
    }
  }
  const alias = program.aliases.find((a) => a.model === model.name && a.name === name);
  if (alias) {
    const register = model.registers.get(alias.register);
    return { field: alias.canonicalField, register, via: 'alias', declaredAs: alias.name, aliasSite: alias.site };
  }
  return fail('E_UNKNOWN_FIELD', `型号 ${model.name} 没有字段或别名 ${name}`);
}

/** 字段在某个型号里的坐标，用于报告“涉及哪些字段”。 */
export function fieldRef(field) {
  return { model: field.model, register: field.register, field: field.name, range: [field.lo, field.hi] };
}

export function fieldLabel(field) {
  return `${field.model}.${field.register}.${field.name}`;
}

export function valueAt(field, word) {
  return Number((word & field.mask) >> BigInt(field.lo));
}

export function normalizeWord(register, value) {
  return BigInt(value) & register.wordMask;
}

export function registerHex(register, word) {
  const digits = Math.ceil(register.width / 4);
  return `0x${(BigInt(word) & register.wordMask).toString(16).padStart(digits, '0')}`;
}

export function decodeWord(register, word) {
  const normalized = normalizeWord(register, word);
  return {
    value: Number(normalized),
    hex: registerHex(register, normalized),
    fields: Object.fromEntries(register.fields.map((f) => [f.name, valueAt(f, normalized)])),
    reserved: register.reserved.map((bit) => Number((normalized >> BigInt(bit)) & 1n)),
  };
}

export function decodeRegisters(model, words) {
  const out = {};
  for (const register of model.registers.values()) {
    const raw = words?.[register.name] ?? words?.[model.name];
    if (raw === undefined) continue;
    out[register.name] = decodeWord(register, raw);
  }
  return out;
}

/**
 * 把一份观察装成“基地快照”：
 *   source=observe  可当作读前状态；
 *   source=ordinary 普通读会清掉带读取副作用的字段，那些位标成不可知。
 * 没提供的寄存器整体不可知。
 */
export function makeBasis(model, values, { epoch = null, source = 'observe', target = null, site = null } = {}) {
  const registers = new Map();
  for (const register of model.registers.values()) {
    const raw = values?.get(register.name) ?? values?.[register.name] ?? values?.[model.name];
    const provided = raw !== undefined;
    const unobserved = new Set();
    if (!provided) {
      for (let b = 0; b < register.width; b++) unobserved.add(b);
    } else if (source === 'ordinary') {
      for (const field of register.fields) {
        if (field.readKind === 'ordinary') {
          for (let b = field.lo; b <= field.hi; b++) unobserved.add(b);
        }
      }
    }
    registers.set(register.name, {
      register,
      provided,
      value: provided ? normalizeWord(register, raw) : 0n,
      unobserved,
    });
  }
  return { model: model.name, target, epoch, source, site, registers };
}

export function basisRegister(basis, register) {
  const snap = basis?.registers.get(register.name);
  if (snap) return snap;
  return {
    register,
    provided: false,
    value: 0n,
    unobserved: new Set(Array.from({ length: register.width }, (_, b) => b)),
  };
}

export function describeBasis(basis) {
  if (!basis) return null;
  const registers = {};
  for (const [name, snap] of basis.registers) {
    if (!snap.provided) continue;
    registers[name] = {
      value: Number(snap.value),
      hex: registerHex(snap.register, snap.value),
      fields: Object.fromEntries(snap.register.fields.map((f) => [f.name, valueAt(f, snap.value)])),
    };
  }
  return { model: basis.model, target: basis.target, epoch: basis.epoch, source: basis.source, registers };
}
