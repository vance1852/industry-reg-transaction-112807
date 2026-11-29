import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseProgram, diagnose, hasErrors } from './src/parser.mjs';
import { RegError } from './src/errors.mjs';

const source = () => readFile('fixtures/program.txt', 'utf8');

test('解析两代布局：字段、字宽、副作用与跨寄存器组', async () => {
  const program = parseProgram(await source(), 'program.txt');
  assert.deepEqual([...program.models.keys()], ['R1', 'R2']);
  const r1 = program.models.get('R1').registers.get('STATUS');
  const r2 = program.models.get('R2').registers.get('STATUS');
  assert.equal(r1.width, 8);
  assert.equal(r2.width, 8);
  assert.equal(r1.fields.find((f) => f.name === 'alarm').mode, 'w1c');
  assert.equal(r2.fields.find((f) => f.name === 'alarm').mode, 'w0c');
  assert.equal(r1.fields.find((f) => f.name === 'mark').readKind, 'ordinary');
  const group = program.models.get('R2').groups[0];
  assert.equal(group.name, 'picture');
  assert.deepEqual(
    group.members.map((m) => `${m.register}.${m.name}`),
    ['STATUS.shutter', 'GAIN.gain'],
  );
});

test('同一字段的合法版本内别名与真实占用重叠被区分，并带源位置', async () => {
  const text = `chip R2 STATUS width 8 { shutter [0..2] rw alias exposure; alarm [3] w0c; reserved [4..7] }
chip R2 GAIN width 8 { gain [0..3] rw; reserved [4..7] }
chip X STATUS width 8 { exposure [0..2] rw; alarm [2..3] w0c; reserved [4..7] }
alias R2 STATUS alarm_cfg as shutter
alias R2 STATUS shutter as alarm
`;
  const program = parseProgram(text, 'inline.txt');
  const { diagnostics } = diagnose(program);
  const legal = diagnostics.filter((d) => d.code === 'I_ALIAS_LEGAL');
  assert.ok(legal.some((d) => d.alias.name === 'exposure' && d.alias.canonical === 'shutter'));
  assert.ok(legal.some((d) => d.alias.name === 'alarm_cfg'));

  const conflict = diagnostics.find((d) => d.code === 'E_ALIAS_CONFLICT');
  assert.ok(conflict);
  assert.equal(conflict.site.line, 5);
  assert.equal(conflict.declaredAt.line, 1);
  assert.equal(conflict.occupantAt.line, 1);
  assert.match(conflict.message, /实际占用/);

  const overlap = diagnostics.find((d) => d.code === 'E_OVERLAP');
  assert.ok(overlap);
  assert.equal(overlap.model, 'X');
  assert.equal(overlap.site.line, 3);
  assert.equal(overlap.declaredAt.line, 3);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(diagnostics)));
});

test('夹具本身没有错误，只有一条信息级别名', async () => {
  const program = parseProgram(await source(), 'program.txt');
  const { diagnostics } = diagnose(program);
  assert.equal(hasErrors(diagnostics), false);
  assert.deepEqual(diagnostics.map((d) => d.code), ['I_ALIAS_LEGAL']);
});

test('声明错误带稳定代码与行列位置', async () => {
  await assert.rejects(
    async () => parseProgram('chip R1 STATUS width 8 { a [0..2] rw; a [3] rw }', 'bad.txt'),
    (err) => {
      assert.ok(err instanceof RegError);
      assert.equal(err.code, 'E_DUP_FIELD');
      assert.equal(err.site.line, 1);
      return true;
    },
  );
  await assert.rejects(
    async () => parseProgram('chip R1 STATUS width 8 { a [0..9] rw }', 'bad.txt'),
    (err) => err.code === 'E_RANGE' && err.site.col > 0,
  );
});
