import { fail } from './errors.mjs';

const SEPARATORS = new Set(['{', '}', '[', ']', '..', ';']);

/**
 * 词法分析。保留每个词的行列位置；`..` 只有在两个数字之间才是一个词，
 * 否则按两个字符处理，由语法分析给出可读的错误。
 */
export function tokenize(text, name) {
  const tokens = [];
  const source = { name, text };
  let i = 0;
  let line = 1;
  let col = 1;
  const len = text.length;

  const advance = (n = 1) => {
    for (let k = 0; k < n; k++) {
      if (text[i + k] === '\n') {
        line += 1;
        col = 1;
      } else {
        col += 1;
      }
    }
    i += n;
  };

  while (i < len) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      advance();
      continue;
    }
    const site = { source, line, col, offset: i };
    if (ch === '#') {
      while (i < len && text[i] !== '\n') advance();
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < len && text[i] !== '\n') advance();
      continue;
    }
    const two = text.slice(i, i + 2);
    if (SEPARATORS.has(two)) {
      tokens.push({ type: 'punct', value: two, text: two, ...site });
      advance(2);
      continue;
    }
    if (SEPARATORS.has(ch)) {
      tokens.push({ type: 'punct', value: ch, text: ch, ...site });
      advance();
      continue;
    }
    if (ch === '"') {
      let value = '';
      advance();
      let closed = false;
      while (i < len) {
        if (text[i] === '"') {
          closed = true;
          advance();
          break;
        }
        if (text[i] === '\n') break;
        value += text[i];
        advance();
      }
      if (!closed) fail('E_STRING', '字符串没有结束引号', site);
      tokens.push({ type: 'string', value, text: `"${value}"`, ...site });
      continue;
    }
    if (ch === '-' || ch === '0' || ch === '1' || ch === '2' || ch === '3' || ch === '4' || ch === '5' || ch === '6' || ch === '7' || ch === '8' || ch === '9') {
      let raw = '';
      while (i < len && /[0-9a-fA-FxX_]/.test(text[i])) {
        raw += text[i];
        advance();
      }
      let value;
      if (/^0[xX][0-9a-fA-F_]+$/.test(raw)) value = Number.parseInt(raw.slice(2).replaceAll('_', ''), 16);
      else if (/^[0-9][0-9_]*$/.test(raw)) value = Number.parseInt(raw.replaceAll('_', ''), 10);
      else value = Number.NaN;
      if (!Number.isSafeInteger(value) || value < 0) fail('E_NUMBER', `无法识别的数字 ${raw}`, site);
      tokens.push({ type: 'number', value, text: raw, ...site });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let value = '';
      while (i < len && /[A-Za-z0-9_.]/.test(text[i])) {
        // 不允许把 "a..b" 吞成一个标识符
        if (text[i] === '.' && text[i + 1] === '.') break;
        value += text[i];
        advance();
      }
      tokens.push({ type: 'ident', value, text: value, ...site });
      continue;
    }
    fail('E_CHAR', `无法识别的字符 ${JSON.stringify(ch)}`, site);
  }
  tokens.push({ type: 'eof', value: null, text: '', source, line, col, offset: i });
  return tokens;
}
