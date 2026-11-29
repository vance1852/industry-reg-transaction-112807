import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseProgram, mergeProgram, diagnose } from './src/parser.mjs';
import { modelForTarget } from './src/registers.mjs';
import { normalizeTargets } from './src/capabilities.mjs';
import { compileChanges } from './src/planner.mjs';

test('可装入另一代设备描述并按它编译', async () => {
  const base = parseProgram(await readFile('fixtures/program.txt', 'utf8'), 'fixtures/program.txt');
  const imported = parseProgram(await readFile('examples/alt-generation.txt', 'utf8'), 'examples/alt-generation.txt');
  mergeProgram(base, imported);
  assert.deepEqual([...base.models.keys()], ['R1', 'R2', 'R3']);

  const { model, reused } = modelForTarget(base, 'R3');
  assert.equal(reused, false);
  assert.equal(model.registers.get('STATUS').width, 16);

  const caps = normalizeTargets({ R3: { write: ['whole', 'stage', 'commit'], read: ['observe'] } }).get('R3');
  // R3 也把 exposure 声明成 shutter 的版本内别名。
  const plan = compileChanges(
    base,
    model,
    { exposure: 21, gain: 33 },
    {
      target: 'R3',
      caps,
      basis: { source: 'observe', epoch: 1, registers: new Map() },
    },
  );
  // 没有基地，整字写入被拒，且原因指向 16 位寄存器里的未改字段。
  assert.equal(plan.allowed.length, 0);
  const reasons = new Set(plan.blocked.flatMap((s) => s.blockers.map((b) => b.reason)));
  assert.ok(reasons.has('no-basis'));
});

test('装入重名型号会被拒绝而不是悄悄覆盖', async () => {
  const base = parseProgram(await readFile('fixtures/program.txt', 'utf8'), 'fixtures/program.txt');
  const duplicate = parseProgram(await readFile('fixtures/program.txt', 'utf8'), 'again.txt');
  assert.throws(() => mergeProgram(base, duplicate), (err) => err.code === 'E_IMPORT_CONFLICT');
  assert.equal(base.models.get('R2').registers.get('STATUS').fields.length, 4);
});

test('装入后的声明仍能正常诊断', async () => {
  const base = parseProgram(await readFile('fixtures/program.txt', 'utf8'), 'fixtures/program.txt');
  mergeProgram(base, parseProgram(await readFile('examples/alt-generation.txt', 'utf8'), 'alt.txt'));
  const { diagnostics } = diagnose(base);
  assert.ok(diagnostics.every((d) => d.severity !== 'error'));
});
