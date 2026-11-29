import { fail, RegError } from './errors.mjs';
import { tokenize } from './tokenize.mjs';

const READ_ALIASES = { observe: 'observe', ordinary: 'ordinary' };
const WRITE_ALIASES = { rw: 'rw', wo: 'wo', w1c: 'w1c', w0c: 'w0c', write_clear: 'write_clear', rc: 'rc' };
const SIDE_ALIASES = {
  write_clear: 'write_clear',
  clears_on_write: 'write_clear',
  read_clear: 'read_clear',
  clears_on_read: 'read_clear',
  write_once: 'write_once',
  volatile: 'volatile',
};

/**
 * 寄存器声明语言。语法（逐条，分号结束）：
 *   chip 型号 寄存器 width 8 { 字段 [lo..hi] 读写 [alias 别名[, ...]] [read_clear|write_once|volatile]; ... }
 *   alias 型号 寄存器 别名 as 原字段
 *   group 组名 on 型号 { 字段; 字段; ... }
 * 同一个型号可以声明多个寄存器；组可以跨同型号的多个寄存器。
 */
export function parseProgram(text, name = '<program>') {
  const tokens = tokenize(text, name);
  const source = { name, text };
  const program = { source, models: new Map(), aliases: [], warnings: [] };
  let pos = 0;

  const peek = () => tokens[pos];
  const describe = (t) => (t.type === 'eof' ? '文件结尾' : `“${t.text}”`);
  const at = (t) => ({ source, line: t.line, col: t.col, offset: t.offset });
  const unexpected = (t, expected) => fail('E_SYNTAX', `此处需要${expected}，实际是${describe(t)}`, at(t));
  const expectPunct = (value) => {
    const t = peek();
    if (t.type !== 'punct' || t.value !== value) unexpected(t, `“${value}”`);
    pos += 1;
    return t;
  };
  const expectIdent = (what) => {
    const t = peek();
    if (t.type !== 'ident') unexpected(t, what);
    pos += 1;
    return t;
  };
  const expectNumber = (what) => {
    const t = peek();
    if (t.type !== 'number') unexpected(t, what);
    pos += 1;
    return t;
  };
  const isPunct = (value) => peek().type === 'punct' && peek().value === value;
  // 顶层声明以 } 自界，分号可有可无（夹具与现场稿都这样写）。
  const endStatement = () => {
    if (isPunct(';')) pos += 1;
  };

  while (peek().type !== 'eof') {
    const t = peek();
    if (t.type !== 'ident') unexpected(t, 'chip、alias 或 group 声明');
    if (t.value === 'chip') parseChip();
    else if (t.value === 'alias') parseAlias();
    else if (t.value === 'group') parseGroup();
    else fail('E_SYNTAX', `未知声明 ${t.value}`, at(t));
  }
  linkGroupMembers();
  return program;

  function parseChip() {
    const chipTok = expectIdent('chip');
    const modelTok = expectIdent('型号名');
    const regTok = expectIdent('寄存器名');
    const kwWidth = expectIdent('word 或 width');
    if (kwWidth.value !== 'width' && kwWidth.value !== 'word') {
      fail('E_SYNTAX', '寄存器宽度要用 width（或同义词 word）声明', at(kwWidth));
    }
    const widthTok = expectNumber('字宽（1..32）');
    const width = widthTok.value;
    // 32 位以内可以用 Number 安全承载，便于台账与 JSON 输出。
    if (!(width >= 1 && width <= 32)) fail('E_WIDTH', `字宽必须在 1..32 之间，实际 ${width}`, at(widthTok));

    let model = program.models.get(modelTok.value);
    if (!model) {
      model = { name: modelTok.value, registers: new Map(), groups: [], site: at(modelTok) };
      program.models.set(model.name, model);
    }
    if (model.registers.has(regTok.value)) {
      fail('E_DUP_REGISTER', `型号 ${model.name} 重复声明寄存器 ${regTok.value}`, at(regTok));
    }
    const register = {
      model: model.name,
      name: regTok.value,
      width,
      wordType: width <= 8 ? 'u8' : width <= 16 ? 'u16' : 'u32',
      wordMask: (1n << BigInt(width)) - 1n,
      fields: [],
      site: at(chipTok),
    };
    expectPunct('{');
    let atBit = 0;
    while (!isPunct('}')) {
      if (peek().type === 'eof') unexpected(peek(), '“}”');
      const field = parseField(register);
      atBit = Math.max(atBit, field.hi + 1);
      register.fields.push(field);
      if (isPunct(';')) pos += 1;
      else if (!isPunct('}')) unexpected(peek(), '“;”或“}”');
    }
    expectPunct('}');
    endStatement();
    register.reserved = reservedBits(register);
    model.registers.set(register.name, register);
  }

  function parseField(register) {
    const nameTok = expectIdent('字段名');
    expectPunct('[');
    const firstTok = expectNumber('起始位');
    const lo = firstTok.value;
    let hi = lo;
    if (isPunct('..')) {
      pos += 1;
      hi = expectNumber('结束位').value;
    }
    expectPunct(']');
    if (hi < lo) fail('E_RANGE', `字段 ${nameTok.value} 的区间 [${lo}..${hi}] 起点高于终点`, at(firstTok));
    if (hi >= register.width) {
      fail('E_RANGE', `字段 ${nameTok.value} 的第 ${hi} 位超出 ${register.width} 位字宽`, at(firstTok));
    }

    let mode = null;
    let side = null;
    const aliases = [];
    for (;;) {
      const t = peek();
      if (t.type !== 'ident') break;
      if (t.value in READ_ALIASES) {
        if (mode !== null) fail('E_DUP_MODE', `字段 ${nameTok.value} 重复声明读写方式`, at(t));
        mode = READ_ALIASES[t.value];
        pos += 1;
      } else if (t.value in WRITE_ALIASES) {
        if (mode !== null) fail('E_DUP_MODE', `字段 ${nameTok.value} 重复声明读写方式`, at(t));
        mode = WRITE_ALIASES[t.value];
        pos += 1;
      } else if (t.value in SIDE_ALIASES) {
        if (side !== null && side !== SIDE_ALIASES[t.value]) {
          fail('E_DUP_SIDE_EFFECT', `字段 ${nameTok.value} 声明了互相冲突的副作用`, at(t));
        }
        side = SIDE_ALIASES[t.value];
        pos += 1;
      } else if (t.value === 'alias') {
        pos += 1;
        for (;;) {
          const a = expectIdent('别名');
          aliases.push({ name: a.value, site: at(a) });
          if (!isPunct(',')) break;
          pos += 1;
        }
      } else {
        break;
      }
    }
    for (const other of register.fields) {
      if (other.name === nameTok.value) {
        fail('E_DUP_FIELD', `寄存器 ${register.model}.${register.name} 重复声明字段 ${nameTok.value}`, at(nameTok));
      }
    }

    const w1c = mode === 'w1c' || mode === 'write_clear';
    const w0c = mode === 'w0c';
    const readClear = side === 'read_clear';
    const effect =
      w1c || w0c ? 'clear_on_write'
      : readClear ? 'clear_on_read'
      : side === 'volatile' ? 'volatile'
      : side === 'write_once' ? 'write_once'
      : null;
    const readKind = readClear || side === 'volatile' ? 'ordinary' : 'observe';
    const write =
      mode === null ? { kind: 'none', clearsOn: null }
      : mode === 'rw' ? { kind: 'rw', clearsOn: null }
      : mode === 'wo' ? { kind: 'rw', clearsOn: null, writeOnly: true }
      : mode === 'w1c' || mode === 'write_clear' ? { kind: 'w1c', clearsOn: 'write-1' }
      : mode === 'w0c' ? { kind: 'w0c', clearsOn: 'write-0' }
      : { kind: 'read_clear', clearsOn: null };

    const field = {
      name: nameTok.value,
      lo,
      hi,
      size: hi - lo + 1,
      mask: ((1n << BigInt(hi - lo + 1)) - 1n) << BigInt(lo),
      // 名为 reserved/rsvd 的字段也是保留位，调参工具不允许把参数指过去。
      reserved: /^(reserved|rsvd|res)$/i.test(nameTok.value),
      mode,
      side,
      effect,
      readKind,
      write,
      aliases,
      site: at(nameTok),
      model: register.model,
      register: register.name,
    };
    for (const a of aliases) a.field = field;
    return field;
  }

  function parseAlias() {
    const aliasTok = expectIdent('alias');
    const modelTok = expectIdent('型号名');
    const registerTok = expectIdent('寄存器名');
    const nameTok = expectIdent('别名');
    const kwAs = peek();
    if (!(kwAs.type === 'ident' && kwAs.value === 'as')) {
      fail('E_SYNTAX', '版本内别名要写成 alias 型号 寄存器 别名 as 原名', at(kwAs));
    }
    pos += 1;
    const targetTok = expectIdent('原名');
    const model = program.models.get(modelTok.value);
    if (!model) fail('E_UNKNOWN_MODEL', `别名指向的型号 ${modelTok.value} 尚未声明`, at(modelTok));
    const register = model.registers.get(registerTok.value);
    if (!register) {
      fail('E_UNKNOWN_REGISTER', `型号 ${model.name} 没有寄存器 ${registerTok.value}`, at(registerTok));
    }
    const canonical = register.fields.find((f) => f.name === targetTok.value);
    if (!canonical) {
      fail(
        'E_UNKNOWN_FIELD',
        `型号 ${model.name} 的寄存器 ${register.name} 中没有字段 ${targetTok.value}`,
        at(targetTok),
      );
    }
    program.aliases.push({
      name: nameTok.value,
      model: model.name,
      register: register.name,
      canonical: canonical.name,
      canonicalField: canonical,
      site: at(aliasTok),
    });
    endStatement();
  }

  function parseGroup() {
    const groupTok = expectIdent('group');
    const nameTok = expectIdent('组名');
    const kwOn = expectIdent('on');
    if (kwOn.value !== 'on') fail('E_SYNTAX', '组要写成 group 组名 on 型号 { 字段; ... }', at(kwOn));
    const modelTok = expectIdent('型号名');
    const model = program.models.get(modelTok.value);
    if (!model) fail('E_UNKNOWN_MODEL', `组引用了尚未声明的型号 ${modelTok.value}`, at(modelTok));
    if (model.groups.some((g) => g.name === nameTok.value)) {
      fail('E_DUP_GROUP', `型号 ${model.name} 已有组 ${nameTok.value}`, at(nameTok));
    }
    expectPunct('{');
    const members = [];
    while (!isPunct('}')) {
      if (peek().type === 'eof') unexpected(peek(), '“}”');
      const fieldTok = expectIdent('字段名');
      if (members.some((m) => m.name === fieldTok.value)) {
        fail('E_DUP_MEMBER', `组 ${nameTok.value} 重复列出字段 ${fieldTok.value}`, at(fieldTok));
      }
      members.push({ name: fieldTok.value, site: at(fieldTok) });
      if (isPunct(';')) pos += 1;
      else if (!isPunct('}')) unexpected(peek(), '“;”或“}”');
    }
    expectPunct('}');
    endStatement();
    model.groups.push({ name: nameTok.value, model: model.name, members, site: at(groupTok) });
  }

  // 组声明时两个 R2 寄存器可能尚未全部出现；等整个文件读完再解析成员。
  function linkGroupMembers() {
    for (const model of program.models.values()) {
      for (const group of model.groups) {
        for (const member of group.members) {
          const hit = findFieldInModel(model, member.name);
          if (!hit) {
            fail(
              'E_UNKNOWN_FIELD',
              `组 ${group.name} 引用了型号 ${model.name} 不存在的字段 ${member.name}`,
              member.site,
            );
          }
          member.field = hit.field;
          member.register = hit.register.name;
        }
        const byRegister = new Map();
        for (const member of group.members) {
          byRegister.set(member.register, (byRegister.get(member.register) ?? 0) + 1);
        }
        group.registers = [...byRegister.keys()];
      }
    }
  }
}

/**
 * 装入另一代设备的描述：外部文件先解析，再并入当前声明。
 * 同名型号、同名寄存器、重复别名会被拒绝，避免“装入后悄悄覆盖现有布局”。
 */
export function mergeProgram(base, extra, name = '<import>') {
  for (const [modelName, model] of extra.models) {
    if (base.models.has(modelName)) {
      throw new RegError('E_IMPORT_CONFLICT', `装入的声明重复了型号 ${modelName}（${name}）`, {
        source: extra.source?.name ?? name,
        line: model.site?.line ?? null,
        col: model.site?.col ?? null,
      });
    }
    base.models.set(modelName, model);
  }
  for (const alias of extra.aliases) {
    const duplicate = base.aliases.find(
      (a) => a.model === alias.model && a.name === alias.name && a.register === alias.register,
    );
    if (duplicate) {
      fail('E_IMPORT_CONFLICT', `装入的声明重复了别名 ${alias.model}.${alias.register}.${alias.name}`, {
        alias: alias.name,
        source: extra.source?.name,
      });
    }
    base.aliases.push(alias);
  }
  base.imports ??= [];
  base.imports.push({ name, source: extra.source?.name ?? null, models: [...extra.models.keys()] });
  return base;
}

export function findFieldInModel(model, name) {
  if (name.includes('.')) {
    const [regName, fieldName] = name.split('.', 2);
    const register = model.registers.get(regName);
    if (!register) return null;
    const field = register.fields.find((f) => f.name === fieldName);
    return field ? { field, register } : null;
  }
  for (const register of model.registers.values()) {
    const field = register.fields.find((f) => f.name === name);
    if (field) return { field, register };
  }
  return null;
}

export function resolveModel(program, name) {
  if (program.models.has(name)) return program.models.get(name);
  // 型号族：R2-lite 复用 R2 的布局。只接受唯一前缀，避免猜错。
  const candidates = [...program.models.values()].filter((m) => name.startsWith(`${m.name}-`));
  if (candidates.length === 1) return candidates[0];
  return null;
}

export function reservedBits(register) {
  const bits = [];
  for (let b = 0; b < register.width; b++) {
    const bit = 1n << BigInt(b);
    if (!register.fields.some((f) => (f.mask & bit) !== 0n)) bits.push(b);
  }
  return bits;
}


const READ_NAME = (field) => (field.readKind === 'ordinary' ? 'ordinary' : 'observe');

/**
 * 诊断：
 *  - E_OVERLAP      同一型号同一寄存器内真实区间重叠
 *  - E_ALIAS_CONFLICT 别名与“实际占用”的字段重叠或读取语义不同
 *  - I_ALIAS_LEGAL  同一字段的合法版本内别名
 * 所有报告都带 source:line:col，别名冲突还带原名/占用段的位置。
 */
export function diagnose(program) {
  const diagnostics = [];
  const emitted = new Set();
  const push = (d) => {
    const key = JSON.stringify([d.code, d.site?.source?.name, d.site?.line, d.site?.col, d.message]);
    if (emitted.has(key)) return;
    emitted.add(key);
    diagnostics.push(d);
  };
  for (const w of program.warnings ?? []) push({ severity: 'warning', ...w });

  for (const model of program.models.values()) {
    for (const register of model.registers.values()) {
      for (let i = 0; i < register.fields.length; i++) {
        for (let j = i + 1; j < register.fields.length; j++) {
          const first = register.fields[i];
          const later = register.fields[j];
          if (later.lo > first.hi) continue;
          push({
            severity: 'error',
            code: 'E_OVERLAP',
            message:
              `型号 ${model.name}.${register.name} 的字段 ${later.name} [${later.lo}..${later.hi}] ` +
              `与先声明的 ${first.name} [${first.lo}..${first.hi}] 区间相交`,
            site: { ...later.site },
            declaredAt: { ...first.site },
            involved: [first.name, later.name],
            model: model.name,
            register: register.name,
            hint: `把 ${later.name} 或 ${first.name} 移到不重叠的位`,
          });
        }
      }
      diagnoseInlineAliases(model, register, push);
    }
    diagnoseAliasStatements(program, model, push);
  }
  return { diagnostics };
}

function diagnoseInlineAliases(model, register, push) {
  for (const field of register.fields) {
    for (const alias of field.aliases) {
      const occupant = register.fields.find((f) => f.name === alias.name);
      if (occupant && occupant !== field) {
        push({
          severity: 'error',
          code: 'E_ALIAS_CONFLICT',
          message:
            `型号 ${model.name}.${register.name} 的别名 ${alias.name}（声明属于 ${field.name}）` +
            `实际占用 [${occupant.lo}..${occupant.hi}]，与 ${field.name} [${field.lo}..${field.hi}] 不一致`,
          site: { ...alias.site },
          declaredAt: { ...field.site },
          occupantAt: { ...occupant.site },
          alias: { name: alias.name, canonical: field.name, model: model.name, register: register.name },
          hint: occupancyHint(alias.name, occupant, field),
        });
      } else if (occupant && READ_NAME(occupant) !== READ_NAME(field)) {
        push({
          severity: 'error',
          code: 'E_ALIAS_CONFLICT',
          message:
            `别名 ${alias.name} 与 ${field.name} 同区间，但回读副作用不同` +
            `（${READ_NAME(occupant)} 对 ${READ_NAME(field)}），不能视为同一字段`,
          site: { ...alias.site },
          declaredAt: { ...field.site },
          alias: { name: alias.name, canonical: field.name, model: model.name, register: register.name },
        });
      } else {
        const elsewhere = findFieldInModel(model, alias.name);
        push({
          severity: elsewhere && elsewhere.field !== field ? 'error' : 'info',
          code: elsewhere && elsewhere.field !== field ? 'E_ALIAS_CONFLICT' : 'I_ALIAS_LEGAL',
          message:
            `型号 ${model.name}.${register.name} 的 ${alias.name} 是字段 ${field.name} ` +
            `[${field.lo}..${field.hi}] 的合法版本内别名` +
            (elsewhere && elsewhere.field !== field
              ? `；但同名在 ${elsewhere.register.name} 已被 ${elsewhere.field.name} 占用`
              : ''),
          site: { ...alias.site },
          alias: { name: alias.name, canonical: field.name, model: model.name, register: register.name },
          ...(elsewhere && elsewhere.field !== field ? { occupantAt: { ...elsewhere.field.site } } : {}),
        });
      }
    }
  }
}

function diagnoseAliasStatements(program, model, push) {
  for (const alias of program.aliases) {
    if (alias.model !== model.name) continue;
    const register = model.registers.get(alias.register);
    const canonical = alias.canonicalField;
    const occupant = register.fields.find((f) => f.name === alias.name);
    if (occupant && occupant !== canonical) {
      push({
        severity: 'error',
        code: 'E_ALIAS_CONFLICT',
        message:
          `型号 ${model.name}.${register.name} 的别名 ${alias.name} → ${canonical.name} 不能成立：` +
          `${alias.name} 实际占用 [${occupant.lo}..${occupant.hi}]，` +
          `而 ${canonical.name} 在 [${canonical.lo}..${canonical.hi}]`,
        site: { ...alias.site },
        declaredAt: { ...canonical.site },
        occupantAt: { ...occupant.site },
        alias: { name: alias.name, canonical: canonical.name, model: model.name, register: register.name },
        hint: occupancyHint(alias.name, occupant, canonical),
      });
    } else if (occupant && READ_NAME(occupant) !== READ_NAME(canonical)) {
      push({
        severity: 'error',
        code: 'E_ALIAS_CONFLICT',
        message:
          `别名 ${alias.name} 与 ${canonical.name} 同区间，但回读副作用不同` +
          `（${READ_NAME(occupant)} 对 ${READ_NAME(canonical)}），不能视为同一字段`,
        site: { ...alias.site },
        declaredAt: { ...canonical.site },
        alias: { name: alias.name, canonical: canonical.name, model: model.name, register: register.name },
      });
    } else {
      const elsewhere = [...model.registers.values()]
        .filter((r) => r.name !== register.name)
        .flatMap((r) => r.fields.filter((f) => f.name === alias.name).map((f) => ({ field: f, register: r })));
      push({
        severity: elsewhere.length ? 'error' : 'info',
        code: elsewhere.length ? 'E_ALIAS_CONFLICT' : 'I_ALIAS_LEGAL',
        message:
          `型号 ${model.name}.${register.name} 的 ${alias.name} 是字段 ${canonical.name} ` +
          `[${canonical.lo}..${canonical.hi}] 的合法版本内别名` +
          (elsewhere.length
            ? `；但同名在 ${elsewhere[0].register.name} 已被 ${elsewhere[0].field.name} 占用`
            : ''),
        site: { ...alias.site },
        alias: { name: alias.name, canonical: canonical.name, model: model.name, register: register.name },
        ...(elsewhere.length ? { occupantAt: { ...elsewhere[0].field.site } } : {}),
      });
    }
  }
}

function occupancyHint(aliasName, occupant, canonical) {
  return `若 ${aliasName} 是另一字段，删除这条别名；若同一字段换了名字，请把区间对齐到 ` +
    `[${canonical.lo}..${canonical.hi}]，或把 ${occupant.name} 移出该区间`;
}

export function hasErrors(diagnostics) {
  return diagnostics.some((d) => d.severity === 'error');
}
