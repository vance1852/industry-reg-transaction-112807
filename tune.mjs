import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

import { parseProgram, diagnose, hasErrors, mergeProgram } from './src/parser.mjs';
import { normalizeTargets } from './src/capabilities.mjs';
import { modelForTarget, makeBasis } from './src/registers.mjs';
import { compileChanges, PlanError } from './src/planner.mjs';
import { TuningSession } from './src/session.mjs';
import { createSyntheticDevice } from './src/synthetic.mjs';
import { replayRecords } from './src/replay.mjs';
import { RegError } from './src/errors.mjs';

const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

const args = process.argv.slice(2);
const command = args[0] ?? 'help';
const flags = parseFlags(args.slice(1));

await main().catch((err) => {
  if (err instanceof RegError || err instanceof PlanError) {
    console.error(`${err.code}: ${err.message}`);
    const details = err.details ?? err.site;
    if (flags.json && details) console.error(JSON.stringify(details, null, 2));
    process.exitCode = 2;
  } else {
    console.error(err);
    process.exitCode = 1;
  }
});

async function main() {
  switch (command) {
    case 'doctor':
      return doctor();
    case 'plan':
      return plan();
    case 'replay':
      return replay();
    case 'simulate':
      return simulate();
    default:
      return help();
  }
}

function parseFlags(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      out._.push(arg);
      continue;
    }
    const [key, inline] = arg.slice(2).split('=', 2);
    const value = inline ?? argv[i + 1];
    if (inline === undefined && value !== undefined && !value.startsWith('--')) i += 1;
    const resolved = inline !== undefined ? inline : value === undefined || value.startsWith('--') ? true : value;
    const name = camel(key);
    // 少数选项可以重复：--import、--set。
    if ((name === 'import' || name === 'set') && out[name] !== undefined) {
      out[name] = [].concat(out[name], resolved);
    } else {
      out[name] = resolved;
    }
  }
  return out;
}

async function loadFolder(folder) {
  const dir = resolve(folder ?? 'fixtures');
  const programPath = join(dir, 'program.txt');
  if (!existsSync(programPath)) throw new RegError('E_INPUT', `目录里没有 program.txt：${dir}`);
  const programBytes = await readFile(programPath);
  const manifestPath = join(dir, 'manifest.json');
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (manifest['program.txt']) {
      const digest = createHash('sha256').update(programBytes).digest('hex');
      if (digest !== manifest['program.txt']) {
        throw new RegError('E_INPUT', `program.txt 与清单不符：${dir}`);
      }
    }
  }
  const program = parseProgram(programBytes.toString('utf8'), programPath);
  for (const importFlag of [].concat(flags?.import ?? [])) {
    const importPath = resolve(importFlag);
    const imported = parseProgram(await readFile(importPath, 'utf8'), importPath);
    mergeProgram(program, imported, importPath);
  }

  let records = null;
  const recordsPath = join(dir, 'records.json');
  if (existsSync(recordsPath)) records = JSON.parse(await readFile(recordsPath, 'utf8'));
  return { dir, program, records };
}

function printDiagnostics(diagnostics) {
  const order = { error: 0, warning: 1, info: 2 };
  for (const d of [...diagnostics].sort((a, b) => order[a.severity] - order[b.severity])) {
    const site = d.site ? `${d.site.source.name}:${d.site.line}:${d.site.col}` : '';
    const tag = d.severity === 'error' ? '错误' : d.severity === 'warning' ? '警告' : '信息';
    console.log(`[${tag}] ${d.code} ${d.message}`);
    if (site) console.log(`       位置 ${site}`);
    if (d.declaredAt) console.log(`       原名声明 ${d.declaredAt.source.name}:${d.declaredAt.line}:${d.declaredAt.col}`);
    if (d.occupantAt) console.log(`       占位字段 ${d.occupantAt.source.name}:${d.occupantAt.line}:${d.occupantAt.col}`);
    if (d.hint) console.log(`       建议 ${d.hint}`);
  }
}

async function doctor() {
  const { program } = await loadFolder(flags._[0]);
  const { diagnostics } = diagnose(program);
  if (flags.json) {
    console.log(JSON.stringify({ models: describeModels(program), diagnostics }, null, 2));
    return;
  }
  console.log(`型号 ${program.models.size} 个，声明 ${program.source.name}`);
  for (const model of program.models.values()) {
    console.log(`\n型号 ${model.name}`);
    for (const register of model.registers.values()) {
      console.log(`  寄存器 ${register.name} 字宽 ${register.width}（${register.wordType}），行 ${register.site.line}`);
      for (const field of register.fields) {
        const extras = [
          field.mode ?? '只读',
          field.effect ? `副作用=${field.effect}` : null,
          `回读=${field.readKind}`,
          field.aliases.length ? `别名=${field.aliases.map((a) => a.name).join(',')}` : null,
        ].filter(Boolean);
        console.log(`    ${field.name} [${field.lo}..${field.hi}] ${extras.join(' ')}`);
      }
      if (register.reserved.length) console.log(`    保留位 ${register.reserved.join(',')}`);
    }
    for (const group of model.groups) {
      console.log(`  组 ${group.name}: ${group.members.map((m) => `${m.register}.${m.name}`).join(', ')}`);
    }
  }
  console.log('');
  printDiagnostics(diagnostics);
  if (hasErrors(diagnostics)) process.exitCode = 1;
}

function describeModels(program) {
  return [...program.models.values()].map((model) => ({
    name: model.name,
    registers: [...model.registers.values()].map((r) => ({
      name: r.name,
      width: r.width,
      site: { line: r.site.line, col: r.site.col },
      fields: r.fields.map((f) => ({
        name: f.name,
        range: [f.lo, f.hi],
        mode: f.mode,
        effect: f.effect,
        read: f.readKind,
        aliases: f.aliases.map((a) => a.name),
        site: { line: f.site.line, col: f.site.col },
      })),
      reserved: r.reserved,
    })),
    groups: model.groups.map((g) => ({ name: g.name, members: g.members.map((m) => `${m.register}.${m.name}`) })),
  }));
}

function parseSets(spec) {
  const out = {};
  for (const entry of [].concat(spec ?? [])) {
    for (const pair of String(entry).split(',')) {
      if (!pair.trim()) continue;
      const [k, v] = pair.split('=');
      if (!k || v === undefined) throw new RegError('E_CLI', `参数要写成 名字=值，收到 ${pair}`);
      out[k.trim()] = Number(v.trim());
    }
  }
  return out;
}

function parseRegisters(spec) {
  const out = {};
  for (const pair of String(spec ?? '').split(',')) {
    if (!pair.trim()) continue;
    const [k, v] = pair.split('=');
    out[k.trim()] = Number(v.trim());
  }
  return out;
}

async function plan() {
  const { program, records } = await loadFolder(flags._[0]);
  if (flags.session) {
    // 时序文件模式：连续执行 observe/prepare/stage/ack/readback/commit 等步骤。
    const session = new TuningSession({ program, targets: records?.targets ?? {}, name: 'session' });
    for (const step of JSON.parse(await readFile(flags.session, 'utf8'))) {
      runSessionStep(session, step, flags.json);
    }
    printBoardIfRequested(session, flags);
    if (!flags.json) {
      const status = session.status();
      console.log(`\n调参台：待确认 ${status.pendingGroups.length}，已应用 ${status.appliedGroups.length}，` +
        `确证未应用 ${status.notAppliedGroups.length}；可以安全继续 ${status.safeToContinue ? '是' : '否'}`);
    }
    return;
  }
  const target = flags.target ?? flags.t;
  if (!target) throw new RegError('E_CLI', 'plan 需要 --target 型号');
  if (!flags.set) throw new RegError('E_CLI', 'plan 需要 --set 字段=值[,字段=值]');
  const params = parseSets(flags.set);

  const caps =
    flags.caps !== undefined
      ? typeof flags.caps === 'string'
        ? normalizeTargets({ [target]: JSON.parse(flags.caps) }).get(target)
        : null
      : records?.targets?.[target]
        ? normalizeTargets(records.targets).get(target)
        : null;
  if (!caps) throw new RegError('E_CAPS', `没有 ${target} 的能力声明，用 --caps 提供`);

  const { model, reused } = modelForTarget(program, target);
  let basis = null;
  if (flags.basis) {
    const raw = parseRegisters(flags.basis);
    const values = new Map(Object.entries(raw).map(([k, v]) => [k, BigInt(v)]));
    basis = makeBasis(model, values, {
      source: flags.source === 'ordinary' ? 'ordinary' : 'observe',
      epoch: flags.epoch != null ? Number(flags.epoch) : null,
      target,
    });
    basis.observationId = flags.observeId ?? 'cli-observe';
  }

  const compiled = compileChanges(program, model, params, { target, basis, caps });
  if (flags.json) {
    console.log(JSON.stringify({ ...compiled, modelReused: reused }, null, 2));
    return;
  }
  printPlan(compiled, { target, reused });
  if (compiled.blocked.length) process.exitCode = 1;
}

function formatRange(range) {
  return Array.isArray(range[0])
    ? range.map((r) => `[${r[0]}..${r[1]}]`).join('+')
    : `[${range[0]}..${range[1]}]`;
}

function printPlan(compiled, { target, reused }) {
  const modelNote = reused ? `（型号族复用 ${compiled.model} 的布局）` : '';
  console.log(`目标 ${target}，型号 ${compiled.model}${modelNote}`);
  console.log(`能力：${describeCaps(compiled.capabilities)}`);
  if (compiled.basis) {
    console.log(
      `基地：${compiled.basis.observationId ?? '—'} epoch=${compiled.basis.epoch ?? '—'} 来源=${compiled.basis.source ?? '—'}`,
    );
  }
  for (const step of compiled.steps) {
    console.log(`\n寄存器 ${step.register}（${step.writePath === 'masked' ? '掩码写' : '整字写'}）`);
    for (const change of step.changed) {
      console.log(`  改 ${change.field} [${change.range[0]}..${change.range[1]}] ← ${change.value}`);
    }
    for (const retain of step.retained) {
      if (retain.value === null) continue;
      console.log(`  保 ${retain.field}=${retain.value}（${retain.preservedBy}）`);
    }
    if (step.value !== null) console.log(`  写出 ${step.hex} = ${step.value}`);
    for (const blocker of step.blockers) {
      console.log(`  阻塞 ${blocker.field} [${formatRange(blocker.range)}] ${blocker.reason}：${blocker.message}`);
    }
  }
  if (compiled.allowed.length) {
    console.log(`\n可放行：${compiled.allowed.map((s) => `${s.register}=${s.hex}`).join('，')}`);
  }
  if (compiled.blocked.length) {
    console.log(`不可放行：${compiled.blocked.map((s) => s.register).join('，')}`);
    for (const step of compiled.blocked) {
      const fields = [...new Set(step.blockers.map((b) => `${b.field}[${formatRange(b.range)}]`))];
      const reasons = [...new Set(step.blockers.map((b) => b.reason))];
      console.log(`  涉及 ${fields.join('、')}（${reasons.join(',')}）`);
      for (const b of step.blockers) console.log(`    ${b.message}`);
    }
  }
  for (const alt of compiled.alternatives ?? []) {
    const kind = alt.breaksGroupAtomicity ? '可独立写入（会放弃组原子性）' : '可独立安全写入';
    console.log(`\n${kind}：${alt.register}（${alt.fields.join('、')}）`);
    for (const r of alt.released) console.log(`  放行 ${r.register} = ${r.hex}`);
    console.log(`  ${alt.note}`);
  }
  for (const w of compiled.warnings ?? []) {
    console.log(`\n警告 ${w.code}：${w.message}`);
    for (const f of w.fields) console.log(`  涉及 ${f.model}.${f.register}.${f.field} [${f.range[0]}..${f.range[1]}]`);
  }
}

function describeCaps(caps) {
  const write = [caps.whole ? 'whole' : null, caps.masked ? 'masked' : null].filter(Boolean).join('/');
  const read = [caps.observe ? 'observe' : null, caps.ordinary ? 'ordinary' : null].filter(Boolean).join('/');
  return `写 ${write}，读 ${read}${caps.stage ? '，stage' : ''}${caps.commit ? '，commit' : ''}`;
}


function runSessionStep(session, step, json) {
  const log = (obj) => (json ? console.log(JSON.stringify(obj)) : console.log(JSON.stringify(obj, null, 2)));
  switch (step.op) {
    case 'observe':
      log(session.observe(step.target, step.registers, { epoch: step.epoch, label: step.label }));
      return;
    case 'readback':
      log(session.readback(step.target, step.registers, { epoch: step.epoch, label: step.label, mode: step.mode }));
      return;
    case 'prepare':
      log(session.prepare(step.target, step.params, { epoch: step.epoch }).summarize());
      return;
    case 'stage': {
      // 未写 id 时按计划顺序取第一个还没暂存的操作，与现场“先第一个参数”一致。
      const target = step.id
        ? session.ops.get(step.id)
        : [...session.ops.values()].find((o) => o.status === 'prepared' && !o.retired);
      if (!target) throw new RegError('E_CLI', '没有可暂存的操作');
      session.stage(target.id, { epoch: step.epoch, result: step.result ?? 'accepted' });
      return;
    }
    case 'ack': {
      const target = step.id
        ? session.ops.get(step.id)
        : [...session.ops.values()].find((o) =>
            ['staged', 'stage-unknown'].includes(o.status) && !o.retired,
          );
      if (!target) throw new RegError('E_CLI', '没有可回执的操作');
      session.ack(target.id, step.result, { epoch: step.epoch });
      return;
    }
    case 'alarm':
      session.alarm({ epoch: step.epoch, target: step.target, detail: step.detail });
      return;
    case 'commit':
      log(session.commitGroup(step.group, step.result, { target: step.target, epoch: step.epoch }));
      return;
    case 'status':
      log(session.status(step.target ?? null));
      return;
    case 'rebuild':
      log(session.rebuild(step.runId ?? step.group, { epoch: step.epoch }).summarize());
      return;
    case 'explain':
      log(session.explainWrite(step.id));
      return;
    case 'board':
      log(session.board(step.target ?? null));
      return;
    default:
      throw new RegError('E_CLI', `未知会话步骤 ${step.op}`);
  }
}

function printBoardIfRequested(session, flags) {
  if (!flags.board) return;
  const board = session.board(flags.target ?? null);
  if (flags.json) console.log(JSON.stringify(board, null, 2));
  else console.log(JSON.stringify(board, null, 2));
}

async function replay() {
  const { program, records } = await loadFolder(flags._[0]);
  if (!records) throw new RegError('E_INPUT', 'replay 需要 records.json');
  const result = replayRecords(program, records);
  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          diagnostics: result.diagnostics,
          plan: result.firstPlan.summarize(),
          readbackAfterUnknownAck: {
            examined: result.readbackAtUnknown.examined.map((e) => ({ op: e.opId, state: e.state, fields: e.fields })),
            groups: result.readbackAtUnknown.groups.map((g) => ({
              group: g.group,
              state: g.state,
              canRebuild: g.canRebuild,
            })),
          },
          commit: result.commit,
          finalReadback: {
            examined: result.finalReadback.examined.map((e) => ({ op: e.opId, state: e.state })),
            groups: result.finalReadback.groups.map((g) => ({ group: g.group, state: g.state, canRebuild: g.canRebuild })),
          },
          status: result.status,
          rebuild: result.rebuild?.summarize() ?? null,
          independent: {
            independent: result.independent.independent,
            conflicts: result.independent.conflicts,
            plan: result.independent.summarize(),
          },
          otherGeneration: result.lite && {
            single: withExtras(result.lite.single),
            together: withExtras(result.lite.together),
          },
          handover: result.session.handover(),
        },
        null,
        2,
      ),
    );
    return;
  }
  printReplay(result);
}

function withExtras(plan) {
  return { ...plan.summarize(), alternatives: plan.alternatives, warnings: plan.warnings };
}

function printBoard(board) {
  const label = (list) => (list.length ? list.map((g) => `${g.target}/${g.group}(${g.state})`).join('、') : '无');
  console.log(`待确认：${label(board.pendingConfirmation)}`);
  console.log(`本次新参数已应用：${label(board.confirmedAppliedNow)}`);
  console.log(`旧参数仍生效：${label(board.confirmedOldParameters)}`);
  for (const old of board.confirmedOldParameters) {
    for (const item of old.stillInEffect) {
      console.log(`  ${item.register}: ${item.fields.map((f) => `${f.field}=${f.value}`).join('，')}`);
    }
  }
  for (const [target, registers] of Object.entries(board.independentRegisters)) {
    console.log(`可安全继续的独立寄存器：${target} ${registers.join('、') || '无'}`);
  }
  for (const [target, observation] of Object.entries(board.latestConfirmed)) {
    console.log(`最新确证状态：${target} ← ${observation.id}（epoch ${observation.epoch ?? '—'}，${observation.source}）`);
  }
}

function printReplay(result) {
  console.log('=== 声明诊断 ===');
  printDiagnostics(result.diagnostics);

  console.log('\n=== 编译第一组参数 ===');
  printPlan(result.firstPlan, { target: result.firstPlan.target, reused: result.firstPlan.modelReused });

  const [op1, op2] = result.firstPlan.ops;
  console.log('\n=== 现场时序 ===');
  console.log(`暂存 ${op1.id}（${op1.register}）→ accepted`);
  console.log('  期间报告新报警');
  console.log(`暂存 ${op2.id}（${op2.register}）→ 回执未到（unknown）`);

  console.log('\n=== 回执未到后的设备回读 ===');
  for (const e of result.readbackAtUnknown.examined) {
    console.log(`  ${e.opId} 状态 ${e.state}`);
    for (const f of e.fields) {
      console.log(`    ${f.field} 旧 ${f.before} → 期望 ${f.expected}，回读 ${f.now}`);
    }
  }
  for (const g of result.readbackAtUnknown.groups) {
    console.log(`  组 ${g.group}：${g.state}（可重建 ${g.canRebuild}）`);
  }

  console.log('\n=== 提交与再次回读 ===');
  console.log(`提交组 picture → ${result.commit.commit?.result ?? result.commit.state}`);
  for (const e of result.finalReadback.examined) console.log(`  ${e.opId} 状态 ${e.state}`);
  for (const g of result.finalReadback.groups) {
    console.log(`  组 ${g.group}：${g.state}（可重建 ${g.canRebuild}）`);
  }

  console.log('\n=== 当前状态 ===');
  console.log(`待确认组：${result.status.pendingGroups.map((g) => g.group).join('、') || '无'}`);
  console.log(`已应用组：${result.status.appliedGroups.map((g) => g.group).join('、') || '无'}`);
  console.log(`确证未应用组：${result.status.notAppliedGroups.map((g) => g.group).join('、') || '无'}`);
  console.log(`可以安全继续：${result.status.safeToContinue ? '是' : '仅限不冲突的独立操作'}`);

  if (result.rebuild) {
    console.log('\n=== 按最新确证状态重建 ===');
    printPlan(result.rebuild, { target: result.rebuild.target, reused: result.rebuild.modelReused });
  }

  console.log('\n=== 独立安全操作 ===');
  console.log(`目标 ${result.independent.target}，独立：${result.independent.independent ? '是' : '否'}`);
  if (result.independent.conflicts.length) {
    console.log(`  冲突寄存器：${result.independent.conflicts.map((c) => c.register).join('、')}`);
  }
  for (const s of result.independent.allowed) console.log(`  放行 ${s.register} = ${s.hex}`);

  if (result.lite) {
    console.log('\n=== 另一代设备（整字写 + 普通读取） ===');
    const single = result.lite.single.summarize();
    console.log(`单参数 exposure=${result.lite.single.changes[0]?.value}`);
    console.log(`  能否兑现：${single.allowed.length ? '是' : '否'}`);
    for (const b of single.blocked) {
      console.log(`  阻塞 ${b.fields.join('、')}：${[...new Set(b.details.map((d) => d.reason))].join(',')}`);
      for (const d of b.details) console.log(`    ${d.message}`);
    }
    const together = result.lite.together.summarize();
    console.log(`整组两个参数一起调：${together.allowed.length ? '可行' : '不可行'}`);
    for (const b of together.blocked) {
      console.log(`  阻塞 ${b.fields.join('、')}：${[...new Set(b.details.map((d) => d.reason))].join(',')}`);
    }
    for (const alt of result.lite.together.alternatives ?? []) {
      console.log(
        `  可独立写法：${alt.register}（${alt.fields.join('、')}）→ ${alt.released.map((r) => `${r.register}=${r.hex}`).join('，')}`,
      );
    }
    for (const w of result.lite.together.warnings ?? []) console.log(`  警告 ${w.code}：${w.message}`);
  }

  console.log('\n=== 调参台 ===');
  printBoard(result.session.board());

  console.log('\n=== 交班摘要 ===');
  const handover = result.session.handover();
  const sessionOps = [...result.session.ops.values()];
  console.log(`观察 ${handover.observations.length} 份，写入记录 ${sessionOps.length} 条`);
  for (const op of sessionOps) {
    console.log(
      `  ${op.id} ${op.target}/${op.register} 型号=${op.model}${op.modelReused ? '(复用布局)' : ''} ` +
        `依据=${op.basis?.observationId ?? '无'}@epoch=${op.basis?.epoch ?? '—'} 状态=${op.status}`,
    );
  }
}

async function simulate() {
  const { program, records } = await loadFolder(flags._[0]);
  const target = flags.target ?? records?.changes?.[0]?.target;
  if (!target) throw new RegError('E_CLI', 'simulate 需要 --target');
  const params = flags.set ? parseSets(flags.set) : records.changes[0].params;
  const caps = normalizeTargets(records.targets).get(target);
  const { model } = modelForTarget(program, target);

  const session = new TuningSession({ program, targets: records.targets, name: 'simulate' });
  const initial = Object.fromEntries(
    [...model.registers.values()].map((r) => [r.name, Number(flags.words ? parseRegisters(flags.words)[r.name] ?? 0 : 0)]),
  );
  const start = records.events?.[0]?.registers ?? initial;
  const device = createSyntheticDevice({
    model,
    words: Object.fromEntries(
      Object.entries(start).filter(([k]) => model.registers.has(k)),
    ),
    supports: {
      whole: caps.canWhole,
      masked: caps.canMasked,
      stage: caps.canStage,
      commit: caps.canCommit,
      observe: caps.canObserve,
      ordinary: caps.canOrdinary,
    },
    name: target,
  });

  // 设备只有普通读取时，合成设备也按普通读取取基线（会先清掉读取副作用位）。
  const initialWords = {};
  if (caps.canObserve) {
    Object.assign(initialWords, device.observe());
  } else {
    for (const register of model.registers.values()) {
      const result = device.ordinaryRead(register.name);
      initialWords[register.name] = result.value;
    }
  }
  const observation = session.readback(target, initialWords, {
    epoch: 1,
    label: '合成班前观察',
    mode: caps.canObserve ? 'observe' : 'ordinary',
  });
  const compiled = session.prepare(target, params, { epoch: 1 });
  if (compiled.blocked.length && !flags.force) {
    console.log('合成设备无法兑现本次调参：');
    printPlan(compiled, { target, reused: compiled.modelReused });
    process.exitCode = 1;
    return;
  }
  const results = [];
  for (const op of compiled.ops) {
    if (!op.feasible) continue;
    // 只有设备真的支持暂存时才走暂存；否则直接写入。
    if (caps.canStage) {
      session.stage(op.id, { epoch: 1 });
      device.stage({ register: op.register, value: op.expectedWord, mask: op.mask, writePath: op.writePath });
    }
  }
  const groupNames = new Set(compiled.groups.filter((g) => g.touched.length).map((g) => g.name));
  if (caps.canCommit) {
    for (const name of groupNames) session.commitGroup(name, 'accepted', { epoch: 1 });
    device.commit();
  }
  for (const op of compiled.ops) {
    if (!op.feasible) continue;
    if (!caps.canStage) session.stage(op.id, { epoch: 1 });
    const ack = device.write({
      register: op.register,
      value: op.expectedWord,
      mask: op.mask,
      writePath: op.writePath,
    });
    session.ack(op.id, ack.result, { epoch: 1 });
    results.push({ op: op.id, register: op.register, wrote: op.expectedHex });
  }
  const finalWords = {};
  if (caps.canObserve) {
    Object.assign(finalWords, device.observe());
  } else {
    for (const register of model.registers.values()) finalWords[register.name] = device.ordinaryRead(register.name).value;
  }
  const readback = session.readback(target, finalWords, {
    epoch: 2,
    label: '合成设备回读',
    mode: caps.canObserve ? 'observe' : 'ordinary',
  });
  const settled = session.status();
  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          observation,
          plan: compiled.summarize(),
          writes: results,
          device: device.snapshot(),
          readback: readback.examined.map((e) => ({ op: e.opId, state: e.state, fields: e.fields, drift: e.drift })),
          status: { applied: settled.appliedGroups, pending: settled.pendingGroups },
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log(`合成设备 ${target}（型号 ${compiled.model}）`);
  console.log(`观察 ${observation.observation}`);
  for (const w of results) console.log(`  写 ${w.op} ${w.register} = ${w.wrote}`);
  console.log(`写后寄存器 ${JSON.stringify(device.snapshot())}`);
  for (const e of readback.examined) {
    console.log(`  核对 ${e.opId}：${e.state}`);
    for (const f of e.fields) console.log(`    ${f.field} 期望 ${f.expected}，回读 ${f.now}`);
  }
  console.log(`已应用组：${settled.appliedGroups.map((g) => g.group).join('、') || '无'}`);
  console.log(`待确认组：${settled.pendingGroups.map((g) => g.group).join('、') || '无'}`);
  if (settled.appliedOps.length) {
    console.log(
      `已应用写入：${settled.appliedOps.map((o) => `${o.op} ${o.register} ${o.fields.map((f) => f.field).join(',')}`).join('；')}`,
    );
  }
  if (settled.pendingGroups.length) process.exitCode = 1;
}

function help() {
  console.log(`用法：
  node tune.mjs doctor   [目录]                         解析声明并输出诊断
  node tune.mjs plan     [目录] --target X --set f=v,...  编译一组参数
         可选 --caps '{"write":["whole"],"read":["ordinary"]}'
              --basis STATUS=152,GAIN=64 --source observe|ordinary --epoch N
              --session 时序文件.json（连续执行 observe/readback/prepare/stage/
                ack/alarm/commit/status/board/rebuild/explain）
  node tune.mjs replay   [目录]                         按 records.json 重放现场时序
  node tune.mjs simulate [目录] [--target X] [--set f=v]  在合成设备上落地并回读核对

通用选项：
  --import 文件        装入另一代设备的描述（可重复）
  --json               输出机器可读结果
  --board              会话模式下额外打印调参台

默认目录是 fixtures。示例见 examples/。`);
}
