// O17 命中日志：一行一条 JSON，带判据版本。不动账本六列（那六列有五处解析者按列位取字段）。
// 目的：以后能回答「这一版判据拦的」——判据改过之后，新老命中不会混成一个数。
const fs = require('fs');
const path = require('path');

/**
 * @param {string} file 目标 jsonl 路径
 * @param {Array<object>} rows 每行一个对象
 * @returns {number} 写入条数；-1 表示写失败（调用方应当忽略，不能因为记账坏了拦人）
 */
function appendHits(file, rows) {
  if (!file || !Array.isArray(rows) || !rows.length) return 0;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    return rows.length;
  } catch {
    return -1;
  }
}

/** 读回最近 N 行（调试用），解析不了的行跳过 */
function readHits(file, n = 20) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
    return lines.slice(-n).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch {
    return [];
  }
}

module.exports = { appendHits, readHits };
