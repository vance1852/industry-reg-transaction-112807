import { fail } from './errors.mjs';

const SHORTHANDS = new Set(['whole', 'masked', 'stage', 'commit', 'read', 'ordinary', 'observe']);
const CAPABILITY_KEYS = new Set(['write', 'read', 'readback', 'stage', 'commit', 'word']);

/**
 * 把关卡资料归一成能力集合：
 *   write:  whole | masked        一次写入如何落地
 *   read:   observe | ordinary    可用的回读方式（observe 不带副作用）
 *   readback: observe | ordinary  确认时允许用的回读方式，缺省优先 observe
 *   stage/commit: boolean         暂存与组提交；commit 蕴含 stage
 */
export function normalizeTargets(rawTargets) {
  const targets = new Map();
  for (const [name, raw] of Object.entries(rawTargets ?? {})) {
    const caps = normalizeOne(name, raw);
    targets.set(name, caps);
  }
  return targets;
}

function normalizeOne(name, raw) {
  if (raw == null || typeof raw !== 'object') fail('E_CAPS', `设备 ${name} 的能力声明必须是对象`);
  const writes = new Set();
  const reads = new Set();
  let stage = false;
  let commit = false;
  let readback = null;

  const addShort = (s, where) => {
    if (s === 'whole' || s === 'masked') writes.add(s);
    else if (s === 'observe' || s === 'ordinary') reads.add(s);
    else if (s === 'stage') stage = true;
    else if (s === 'commit') { commit = true; stage = true; }
    else if (s === 'read') { /* write 列表里的 read 只是读回写，按 masked 处理 */ writes.add('masked'); }
    else fail('E_CAPS', `设备 ${name} 的 ${where} 有未知能力 ${s}`);
  };

  const { write, read, readback: rawReadback, stage: rawStage, commit: rawCommit, word } = raw;
  for (const key of Object.keys(raw)) {
    if (!CAPABILITY_KEYS.has(key)) fail('E_CAPS', `设备 ${name} 的能力字段 ${key} 无法识别`);
  }
  if (write !== undefined) for (const s of [].concat(write)) addShort(s, 'write');
  else if (word !== undefined) addShort(word, 'word');
  if (read !== undefined) for (const s of [].concat(read)) addShort(s, 'read');
  if (rawReadback !== undefined) {
    for (const s of [].concat(rawReadback)) addShort(s, 'readback');
    readback = [].concat(rawReadback).find((s) => s === 'observe' || s === 'ordinary') ?? null;
    if (!readback) fail('E_CAPS', `设备 ${name} 的 readback 必须是 observe 或 ordinary`);
    if (!reads.has(readback)) fail('E_CAPS', `设备 ${name} 的 readback=${readback} 不在 read 能力里`);
  }
  if (rawStage !== undefined) {
    stage = Boolean(rawStage);
    if (!stage) commit = false;
  }
  if (rawCommit !== undefined) {
    commit = Boolean(rawCommit);
    if (commit) stage = true;
  }
  if (writes.size === 0) fail('E_CAPS', `设备 ${name} 没有可用的写入方式`);
  if (reads.size === 0) fail('E_CAPS', `设备 ${name} 没有可用的回读方式`);

  return {
    name,
    canWhole: writes.has('whole'),
    canMasked: writes.has('masked'),
    canStage: stage,
    canCommit: commit && stage,
    canObserve: reads.has('observe'),
    canOrdinary: reads.has('ordinary'),
    readback: readback ?? (reads.has('observe') ? 'observe' : 'ordinary'),
    declared: raw,
  };
}
