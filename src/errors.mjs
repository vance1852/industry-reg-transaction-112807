const PREFIX = 'CAM-REG';

/**
 * 带稳定代码和源位置的错误。source 形如 { name, text }，
 * message 附带“第 N 行第 M 列”，便于维护员直接回到声明处。
 */
export class RegError extends Error {
  constructor(code, message, site = null, details = null) {
    let where = '';
    if (site?.source) {
      where = ` (${site.source.name}:${site.line}:${site.col})`;
    }
    super(`${code}: ${message}${where}`);
    this.name = 'RegError';
    this.code = code;
    this.site = site ? { ...site } : null;
    this.details = details;
  }
}

export function fail(code, message, site, details) {
  throw new RegError(code, message, site, details);
}
