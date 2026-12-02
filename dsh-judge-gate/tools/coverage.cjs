// O13 记录覆盖 + O14 漏判近似（2026-12-02）
// O13：历史小本子每次工具调用一条，账本每次判定一行——两份对齐，算「账本有没有漏记」。
//      对齐用 (工具名 + 时间差 ≤ 120 秒) 贪心一对一，一条账本行只能配一条调用。
// O14：把历史条目按「现在的全量判据」重判一遍，挑出「账本记通过、但现在会命中」的，
//      这些是**漏判候选**（可能是当时判据没装、当时判据写错，或今天新加的判据），不是定论。
// 误判（拦错）要靠人看拦下行，本脚本不出数——只把拦下行原样铺出来。
// 用法：node tools/coverage.cjs [--md]
const fs = require('fs');
const path = require('path');
const JE = require('../engine/judge.js');
const EX = require('../engine/expand.js');

const BASE = path.join(__dirname, '..');
const LEDGER = process.env.DSH_JUDGE_LEDGER || path.join(BASE, '..', '..', '拦截.tsv');
const HIST = process.env.DSH_JUDGE_HISTORY_DIR || path.join(BASE, '..', '..', 'history');
const WIN_MS = 120000;

function parseTs(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(s));
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}

function loadLedger() {
  if (!fs.existsSync(LEDGER)) return [];
  const out = [];
  for (const line of fs.readFileSync(LEDGER, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const c = line.split('\t');
    out.push({ at: parseTs(c[0]), src: c[1], tool: c[2], action: c[3], note: c[4], ms: c[5] });
  }
  return out;
}

function loadHistory() {
  if (!fs.existsSync(HIST)) return [];
  const out = [];
  for (const f of fs.readdirSync(HIST).filter((n) => n.endsWith('.json'))) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(HIST, f), 'utf8'));
      const arr = Array.isArray(j) ? j : (j.entries || j.history || []);
      for (const e of arr) if (e && e.tool && typeof e.at === 'number') out.push(Object.assign({ file: f }, e));
    } catch { /* 坏文件跳过 */ }
  }
  return out.sort((a, b) => a.at - b.at);
}

// 全部判据（含生成器派生）
const dirs = fs.readdirSync(path.join(BASE, 'rules'), { withFileTypes: true })
  .filter((d) => d.isDirectory()).map((d) => d.name)
  .filter((n) => fs.existsSync(path.join(BASE, 'rules', n, 'rules.json')))
  .map((n) => path.join(BASE, 'rules', n));
const mine = path.join(BASE, 'data', 'custom', 'mine');
if (fs.existsSync(path.join(mine, 'rules.json'))) dirs.push(mine);
const rs = JE.load(dirs, JE.ENV);
// 历史小本子的 args 被 ARGS_KEEP 裁过（只留 file_path/path/url/query/command 等短键），
// 所以只有「只读这几个键」的判据能在历史样本上诚实回放；读 content/正文、读磁盘文件、
// 读调用成败与计数的，一律排除——用它们判必填/内容会全中，那是数据源缺字段，不是漏判。
const KEPT = new Set(['file_path', 'path', 'url', 'query', 'command', 'pattern', 'name', 'tool']);
const CMD_ONLY = new Set(['regexHit', 'regexMiss', 'toolNameIn', 'cmdAbsPathWritten']);
const KIND_ONLY = new Set(['missingKey', 'emptyValue', 'typeMismatch', 'argTypeMismatch', 'inSet', 'numericRange', 'argSet', 'argEnumCaseMismatch', 'unknownKey', 'extraKey']);
function replayable(c) {
  if (!c || typeof c !== 'object') return false;
  if (Array.isArray(c.all)) return c.all.every(replayable);
  if (Array.isArray(c.any)) return c.any.every(replayable);
  if (c.not) return replayable(c.not);
  const t = c.type;
  if (CMD_ONLY.has(t)) return true;
  if (KIND_ONLY.has(t)) return KEPT.has(String(c.key || '').split('.').pop());
  return false;
}
const allPre = EX.expandAll(rs.rules, { dir: path.join(BASE, 'lib') }).rules
  .filter((r) => (r.when || 'tool:pre') === 'tool:pre')
  .filter((r) => !/^PARAM-/.test(r.id));
const pre = allPre.filter((r) => replayable(r.condition));

function main() {
  const ledger = loadLedger();
  const hist = loadHistory();
  const lines = [];
  lines.push('# 记录覆盖与漏判近似（O13/O14，' + new Date().toISOString().slice(0, 10) + '）');
  lines.push('');
  if (!ledger.length || !hist.length) {
    lines.push('- 账本或历史为空：账本 ' + ledger.length + ' 行｜历史 ' + hist.length + ' 条，无法对齐');
    console.log(lines.join('\n'));
    return;
  }
  const lmin = Math.min(...ledger.map((r) => r.at)), lmax = Math.max(...ledger.map((r) => r.at));
  const inWin = hist.filter((e) => e.at >= lmin - WIN_MS && e.at <= lmax + WIN_MS);

  // 贪心一对一配对：同一工具，时间最近优先
  const used = new Set();
  const pairs = [];
  let unmatched = 0;
  for (const e of inWin) {
    let best = -1, bestD = Infinity;
    ledger.forEach((r, i) => {
      if (used.has(i) || r.tool !== e.tool || r.at === null) return;
      const d = Math.abs(r.at - e.at);
      if (d <= WIN_MS && d < bestD) { bestD = d; best = i; }
    });
    if (best >= 0) { used.add(best); pairs.push({ e, r: ledger[best] }); }
    else unmatched += 1;
  }
  const cov = (100 * pairs.length / inWin.length);
  const byTool = {};
  for (const e of inWin) byTool[e.tool] = byTool[e.tool] || { calls: 0, matched: 0 };
  for (const e of inWin) byTool[e.tool].calls += 1;
  for (const p of pairs) byTool[p.e.tool].matched += 1;

  lines.push('## O13 覆盖率');
  lines.push('- 账本 ' + ledger.length + ' 行（' + new Date(lmin).toLocaleString('zh-CN') + ' 至 ' + new Date(lmax).toLocaleString('zh-CN') + '）');
  lines.push('- 同时段历史调用 ' + inWin.length + ' 条，配上账本行 ' + pairs.length + ' 条 → 覆盖率 ' + cov.toFixed(1) + '%（差 ≤' + (WIN_MS / 1000) + ' 秒、同工具、一对一）');
  lines.push('- 未配上账本的调用 ' + unmatched + ' 条＝这些调用没有留下判定行');
  lines.push('- 按工具（调用/配上）：' + Object.entries(byTool).map(([t, v]) => t + ' ' + v.calls + '/' + v.matched).join('，'));
  const orphan = ledger.length - pairs.length;
  lines.push('- 反方向：账本有行、同时段没有对应调用的 ' + orphan + ' 行（多半是更早会话的历史文件已轮转掉，历史目录现在只剩 ' + fs.readdirSync(HIST).filter((n) => n.endsWith('.json')).length + ' 个文件）');
  lines.push('');

  // O14 漏判近似：账本=通过 但今天的全量判据会命中
  const passRows = pairs.filter((p) => p.r.action === '通过');
  const miss = [];
  for (const p of passRows) {
    const call = { tool: p.e.tool, args: p.e.args || {}, at: p.e.at, fp: p.e.fp, history: [] };
    const res = JE.judgeEx(call, pre);
    JE.resetHistory();
    if (res.hits.length) miss.push({ tool: p.e.tool, ids: res.hits.map((h) => h.ruleId + ':' + h.action).join('+'), target: p.e.target || '' });
  }
  const rate = passRows.length ? (100 * miss.length / passRows.length) : 0;
  lines.push('## O14 漏判近似');
  lines.push('- 分母：账本记「通过」且能配上调用的 ' + passRows.length + ' 条（这就是抽样量，不是全量）');
  lines.push('- 分子：按现在装载的 ' + pre.length + ' 条判据重判会命中的 ' + miss.length + ' 条 → ' + rate.toFixed(1) + '%');
  lines.push('- 这分子叫「漏判候选」不叫漏判：可能是当时这条判据还没装、当时写错了，或今天新加的判据在旧调用上生效。逐条看才能定性。');
  if (miss.length) {
    lines.push('- 明细（最多 25 条）：');
    for (const m of miss.slice(0, 25)) lines.push('  - ' + m.tool + ' ｜ ' + m.ids + ' ｜ ' + String(m.target).slice(0, 60));
  }
  lines.push('');
  const blocked = ledger.filter((r) => r.action === '拦下');
  lines.push('## O14 误判（要人看，脚本只铺清单）');
  lines.push('- 账本里「拦下」共 ' + blocked.length + ' 条，全量列出，逐条判真拦/误伤：');
  for (const r of blocked) lines.push('  - ' + new Date(r.at).toLocaleString('zh-CN') + ' ｜ ' + r.tool + ' ｜ ' + String(r.note || '').slice(0, 150));

  const out = lines.join('\n') + '\n';
  console.log(out);
  if (process.argv.includes('--md')) {
    const p = path.join(BASE, '..', '..', '设计', '记录覆盖与漏判-20261202.md');
    fs.writeFileSync(p, out, 'utf8');
    console.log('已写入 ' + p);
  }
}
main();
