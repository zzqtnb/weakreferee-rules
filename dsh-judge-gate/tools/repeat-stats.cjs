// O15 再犯率：把判据分成「常驻/间歇/偶发」三档，再算各档的再犯（同判据 30 分钟内连撞）
// 用法：node tools/repeat-stats.cjs [--md 路径] [--days N] [--window 分钟]
// 说明：账本第 2 列是来源（固定 plugin），不是会话，所以「按会话分组」不成立——改按「判据 × 时间链」算
const fs = require('fs');
const path = require('path');

const ROOT = __dirname.replace(/[\\/]tools$/, '');
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const MD = arg('md', '');
const DAYS = Number(arg('days', 0)) || 0;
const WINDOW_MIN = Number(arg('window', 30)) || 30;
const LEDGER_DIR = arg('dir', path.join(ROOT, '..', '..'));

const files = fs.readdirSync(LEDGER_DIR).filter((f) => /^拦截.*\.tsv$/.test(f)).map((f) => path.join(LEDGER_DIR, f));
const all = [];
const ID_RE = [
  /\[J\d+\]\s*([A-Za-z][A-Za-z0-9_]*(?:-[A-Za-z0-9]+)*(?::[^\s：:，]+)?)/,
  /^\[([A-Za-z][A-Za-z0-9_]*(?:-[A-Za-z0-9]+)*(?::[^\s，,\]]+)?)/,   // 拦下档：`[ID1,ID2] 文案`
  /判据\s*([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)/
];
for (const f of files) {
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    if (!line.trim() || /^时间\t/.test(line)) continue;
    const c = line.split('\t');
    if (c.length < 5) continue;
    const at = Date.parse(c[0]);
    let id = '(未标)';
    for (const re of ID_RE) { const m = (c[4] || '').match(re); if (m) { id = m[1]; break; } }
    all.push({ at: Number.isFinite(at) ? at : 0, tool: c[2] || '', action: c[3], id });
  }
}
all.sort((a, b) => a.at - b.at);
const cutoff = DAYS ? Date.now() - DAYS * 86400000 : 0;
const rows = all.filter((r) => r.at >= cutoff);
const callsByTool = {};
for (const r of rows) callsByTool[r.tool] = (callsByTool[r.tool] || 0) + 1;
const hits = rows.filter((r) => r.action !== '通过');

// 每判据：命中数、命中率（÷ 该工具调用数）、连撞链
const per = new Map();
for (const r of hits) {
  const e = per.get(r.id) || { id: r.id, hits: 0, tools: {}, actions: {}, ats: [] };
  e.hits++; e.tools[r.tool] = (e.tools[r.tool] || 0) + 1; e.actions[r.action] = (e.actions[r.action] || 0) + 1; e.ats.push(r.at);
  per.set(r.id, e);
}
for (const e of per.values()) {
  const tool = Object.keys(e.tools).sort((a, b) => e.tools[b] - e.tools[a])[0];
  e.rate = e.hits / (callsByTool[tool] || e.hits);
  let chain = 0, maxChain = 1, cur = 0;
  for (let i = 0; i < e.ats.length; i++) {
    if (i && e.ats[i] - e.ats[i - 1] <= WINDOW_MIN * 60000) { cur++; chain++; maxChain = Math.max(maxChain, cur + 1); }
    else cur = 0;
  }
  e.repeat = chain;          // 非链首的命中数
  e.maxChain = maxChain;
  e.tier = e.rate >= 0.25 ? '常驻' : e.rate >= 0.05 ? '间歇' : '偶发';
}

const tiers = { 常驻: [], 间歇: [], 偶发: [] };
for (const e of per.values()) tiers[e.tier].push(e);
const sum = (a, k) => a.reduce((n, e) => n + e[k], 0);
const pct = (a, b) => (b ? (a / b * 100).toFixed(1) : '0.0');

console.log('账本 ' + files.length + ' 个文件｜行 ' + rows.length + '｜非通过 ' + hits.length + '｜动作 ' + JSON.stringify(hits.reduce((m, r) => (m[r.action] = (m[r.action] || 0) + 1, m), {})));
console.log('判据数 ' + per.size + '｜未标判据号 ' + (per.get('(未标)') ? per.get('(未标)').hits : 0) + ' 次');
// 判据来源分两列（2026-12-02 S2）：榜上哪些是手写的、哪些是契约展开出来的，要能一眼分清
let genIds = new Set();
try {
  const { expandAll } = require(path.join(__dirname, '..', 'engine', 'expand.js'));
  const instFile = path.join(__dirname, '..', 'data', 'judges-installed.json');
  const packs2 = fs.existsSync(instFile) ? (JSON.parse(fs.readFileSync(instFile, 'utf8')).packs || []) : [];
  let manual2 = [];
  for (const pack of packs2) {
    const f2 = path.join(__dirname, '..', 'rules', pack, 'rules.json');
    if (!fs.existsSync(f2)) continue;
    const j2 = JSON.parse(fs.readFileSync(f2, 'utf8'));
    manual2 = manual2.concat(Array.isArray(j2) ? j2 : j2.rules || []);
  }
  const fileIds2 = new Set(manual2.map((x) => x.id));
  const { rules } = expandAll(manual2, { dir: path.join(__dirname, '..', 'lib') });
  genIds = new Set(rules.map((r) => String(r.id)).filter((id) => !fileIds2.has(id)));
} catch (e) { /* 装不上就不标，不拖累统计 */ }
if (genIds.size) {
  const onBoard = [...per.keys()].filter((id) => genIds.has(id));
  const genHits = onBoard.reduce((n, id) => n + (per.get(id) ? per.get(id).hits : 0), 0);
  console.log('来源分列：手写 ' + (per.size - onBoard.length) + ' 条上榜｜生成器产出 ' + onBoard.length + ' 条上榜（命中 ' + genHits + ' 次）｜生成器另有 ' + (genIds.size - onBoard.length) + ' 条从没上过榜');
}
for (const t of ['常驻', '间歇', '偶发']) {
  const arr = tiers[t];
  console.log('');
  console.log('【' + t + '】' + arr.length + ' 条判据｜命中 ' + sum(arr, 'hits') + ' 次｜连撞 ' + sum(arr, 'repeat') + ' 次 → 再犯率 ' + pct(sum(arr, 'repeat'), sum(arr, 'hits')) + '%');
  for (const e of arr.sort((a, b) => b.hits - a.hits)) {
    const tool = Object.keys(e.tools).sort((a, b) => e.tools[b] - e.tools[a])[0];
    console.log('  ' + (genIds.has(e.id) ? '[G] ' : '    ') + e.id.padEnd(26) + ' 命中 ' + String(e.hits).padStart(3) + '｜命中率 ' + (e.rate * 100).toFixed(1).padStart(5) + '%｜最长连撞 ' + String(e.maxChain).padStart(3) + '｜' + tool + '｜' + JSON.stringify(e.actions));
  }
}

if (MD) {
  const lines = ['# 再犯率（O15） ' + new Date().toLocaleDateString('sv-SE'), '',
    '- 账本 ' + files.map((f) => path.basename(f)).join('、') + '：' + rows.length + ' 行调用，非通过 ' + hits.length + ' 行',
    '- 口径：账本第 2 列是固定 `plugin`，没有会话号，所以按「判据 × 时间链」算——同一判据相邻两次命中间隔 ≤' + WINDOW_MIN + ' 分钟算连撞',
    '- 分档按命中率（命中次数 ÷ 该判据主工具的调用次数）：≥25% 常驻、5%–25% 间歇、<5% 偶发', ''];
  for (const t of ['常驻', '间歇', '偶发']) {
    const arr = tiers[t];
    lines.push('## ' + t + '（' + arr.length + ' 条，命中 ' + sum(arr, 'hits') + ' 次，连撞 ' + sum(arr, 'repeat') + ' 次，再犯率 ' + pct(sum(arr, 'repeat'), sum(arr, 'hits')) + '%）', '');
    lines.push('| 判据 | 命中 | 命中率 | 最长连撞 | 工具 | 动作 |');
    lines.push('|---|---|---|---|---|---|');
    for (const e of arr.sort((a, b) => b.hits - a.hits)) {
      const tool = Object.keys(e.tools).sort((a, b) => e.tools[b] - e.tools[a])[0];
      lines.push('| `' + e.id + '` | ' + e.hits + ' | ' + (e.rate * 100).toFixed(1) + '% | ' + e.maxChain + ' | ' + tool + ' | ' + Object.keys(e.actions).join('/') + ' |');
    }
    lines.push('');
  }
  fs.writeFileSync(path.resolve(MD), lines.join('\n'), 'utf8');
  console.log('\n报告：' + path.resolve(MD));
}
