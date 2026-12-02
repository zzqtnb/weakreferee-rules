// O5 验收：拿真实历史小本子回放 CROSS-IDEMPOTENT-01，数它到底能抓出多少条重复调用
// 用法：node tools/idempotent-replay.cjs [--days N]
const fs = require('fs');
const path = require('path');
const JE = require('../engine/judge.js');

const BASE = path.join(__dirname, '..');
const HIST = process.env.DSH_JUDGE_HISTORY_DIR || path.join(BASE, '..', '..', 'history');

function loadEntries() {
  if (!fs.existsSync(HIST)) return [];
  const out = [];
  for (const f of fs.readdirSync(HIST).filter((n) => n.endsWith('.json'))) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(HIST, f), 'utf8'));
      const arr = Array.isArray(j) ? j : (j.entries || j.history || []);
      for (const e of arr) if (e && e.tool) out.push(Object.assign({ __file: f }, e));
    } catch { /* 单文件坏了跳过，别让回放整批失败 */ }
  }
  return out.sort((a, b) => (a.at || 0) - (b.at || 0));
}

function main() {
  const rp = path.join(BASE, 'rules', 'cross-call', 'rules.json');
  const j = JSON.parse(fs.readFileSync(rp, 'utf8'));
  const rules = (Array.isArray(j) ? j : j.rules).filter((r) => r.id === 'CROSS-IDEMPOTENT-01');
  if (!rules.length) { console.log('没找到 CROSS-IDEMPOTENT-01'); process.exit(1); }
  const entries = loadEntries();
  if (!entries.length) { console.log('没有历史小本子：' + HIST); process.exit(0); }
  const byTool = {};
  let hits = 0;
  const samples = [];
  const windows = new Map();
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    const call = { tool: e.tool, args: e.args || {}, at: typeof e.at === 'number' ? e.at : undefined, fp: e.fp };
    // 只把同一个文件里的前序条目当历史：不同会话的小本子不该互相串
    const prev = (windows.get(e.__file) || []).slice(-20);
    const res = JE.judgeEx(Object.assign({ history: prev }, call), rules);
    if (res.hits.length) {
      hits += 1;
      byTool[e.tool] = (byTool[e.tool] || 0) + 1;
      if (samples.length < 12) samples.push(e.tool + ' | ' + String(e.target || '').slice(0, 50) + ' | ' + e.__file.slice(0, 26));
    }
    const arr = windows.get(e.__file) || [];
    arr.push({ tool: e.tool, fp: e.fp, at: e.at, ok: e.ok, target: e.target, args: e.args });
    windows.set(e.__file, arr);
  }
  console.log('历史条目 ' + entries.length + ' 条（' + windows.size + ' 个会话文件）｜CROSS-IDEMPOTENT-01 命中 ' + hits + ' 条｜占比 ' + (100 * hits / entries.length).toFixed(1) + '%');
  console.log('按工具：' + JSON.stringify(byTool));
  if (samples.length) console.log('样本：\n  ' + samples.join('\n  '));
}
main();
