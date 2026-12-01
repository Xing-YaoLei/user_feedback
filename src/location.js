'use strict';

/**
 * 声明操作的文件位置（跳回原编辑处的锚点）。
 *
 * 规范化后的 Location 是 JSON 安全的普通对象：
 *   { file: 'config/base.yaml', line: 20, column: 7 }
 * column 可选；输入支持对象别名与 'file:line[:column]' 字符串。
 */

/**
 * 把任意位置输入规范化为 Location。
 * @param {any} input 位置对象 / 字符串 / null
 * @param {string} [fallbackFile] 操作所在层声明的默认文件
 * @returns {Location|null}
 */
function normalizeLocation(input, fallbackFile) {
  if (input == null || input === '') {
    return fallbackFile ? { file: String(fallbackFile) } : null;
  }

  if (typeof input === 'string') {
    return parseLocationString(input, fallbackFile);
  }

  if (typeof input === 'object') {
    const file =
      input.file ??
      input.path ??
      input.filePath ??
      input.filename ??
      input.sourceFile ??
      fallbackFile;

    const line = pickPositiveInt(input.line ?? input.startLine ?? input.lineno ?? input.lineNumber);
    const column = pickPositiveInt(
      input.column ?? input.col ?? input.startColumn ?? input.columnNumber ?? input.column_0,
    );
    const endLine = pickPositiveInt(input.endLine ?? input.end_line);
    const endColumn = pickPositiveInt(input.endColumn ?? input.end_col);

    const location = {};
    location.file = file == null ? '<unknown>' : String(file);
    if (line != null) location.line = line;
    if (column != null) location.column = column;
    if (endLine != null) location.endLine = endLine;
    if (endColumn != null) location.endColumn = endColumn;
    return location;
  }

  // 数字只可能是行号
  if (typeof input === 'number' && Number.isFinite(input)) {
    return { file: fallbackFile == null ? '<unknown>' : String(fallbackFile), line: input };
  }

  return null;
}

function parseLocationString(text, fallbackFile) {
  const trimmed = String(text).trim();
  const parts = trimmed.split(':');
  let line;
  let column;
  let fileParts = parts;

  // 末尾最多两个纯数字段，依次解释为 column、line（约定 file:line[:column]）。
  // 从尾部消费可以正确处理路径中自带冒号的情况（如 Windows 盘符）。
  if (parts.length >= 2 && /^\d+$/.test(parts[parts.length - 1]) && /^\d+$/.test(parts[parts.length - 2])) {
    column = Number(parts.pop());
    line = Number(parts.pop());
    fileParts = parts;
  } else if (parts.length >= 2 && /^\d+$/.test(parts[parts.length - 1])) {
    line = Number(parts.pop());
    fileParts = parts;
  }

  const file = fileParts.join(':') || fallbackFile || '<unknown>';
  const location = { file };
  if (line != null && Number.isInteger(line) && line > 0) location.line = line;
  if (column != null && Number.isInteger(column) && column > 0) location.column = column;
  return location;
}

function pickPositiveInt(value) {
  if (value == null) return null;
  const n = typeof value === 'string' ? Number(value.trim()) : Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** 渲染为编辑器可跳转的 'file:line' 或 'file:line:column'。 */
function formatLocation(location) {
  if (!location) return '<unknown>';
  const file = location.file ?? '<unknown>';
  if (location.line == null) return String(file);
  let out = `${file}:${location.line}`;
  if (location.column != null) out += `:${location.column}`;
  return out;
}

/** 位置去重键。 */
function locationKey(location) {
  if (!location) return '';
  return [location.file ?? '', location.line ?? '', location.column ?? '', location.endLine ?? '', location.endColumn ?? ''].join(
    ':',
  );
}

/** 两个位置是否指向同一处（比较 file/line/column）。 */
function sameLocation(a, b) {
  if (!a || !b) return a == null && b == null;
  return (
    (a.file ?? null) === (b.file ?? null) &&
    (a.line ?? null) === (b.line ?? null) &&
    (a.column ?? null) === (b.column ?? null)
  );
}

/**
 * 把一组位置按出现顺序去重（按 locationKey）。
 * @param {Array<Location|null|undefined>} locations
 * @returns {Location[]}
 */
function dedupeLocations(locations) {
  const seen = new Set();
  const out = [];
  for (const location of locations) {
    if (!location) continue;
    const key = locationKey(location);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...location });
  }
  return out;
}

module.exports = {
  normalizeLocation,
  parseLocationString,
  formatLocation,
  locationKey,
  sameLocation,
  dedupeLocations,
};
