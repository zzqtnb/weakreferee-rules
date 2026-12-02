// O8 预演（dry-run）：给定一批「打算发的调用」，报出会被哪条判据拦、哪条只提示，不执行任何真实动作
// 用法：
//   node tools/preflight.cjs --file batch.json            # [{tool,args,note}] 批量
//   node tools/preflight.cjs --tool pwsh --command "..."  # 单条或多条（--command 可重复）
//   node tools/preflight.cjs --stdin                      # 每行一条 pwsh 命令
//   node tools/preflight.cjs --file b.json --md 设计/xxx.md --json
// 选项：--packs a,b 覆盖装载的包；--quiet 只出汇总；--strict 把「判据条件抛错」也算问题
const fs = require('fs');
const path = require('path');

const ROOT = __dirname.replace(/[\\/]tools$/, '');
const argv = process.argv.slice(2);
function arg(name, hasValue = true) {
  const i = argv.indexOf('--' + name);
  if (i < 0) return hasValue ? null : false;
  if (!hasValue) return true;
  const v = argv[i + 1];
  return v && !v.startsWith('--') ? v : null;
}
function argAll(name) {
  const out = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === '--' + name) { const v = argv[i + 1]; if (v && !v.startsWith('--')) out.push(v); }
  return out;
}

const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return d; } };
const ex = require(path.join(ROOT, 'engine', 'judge.js'));
const EX = require(path.join(ROOT, 'engine', 'expand.js'));

// 装载：与插件同一条路径（judges-installed.json → rules/<pack>/rules.json → expandAll）
const inst = readJson(path.join(ROOT, 'data', 'judges-installed.json'), { packs: [] });
const packArg = arg('packs');
const packs = packArg ? packArg.split(',').map((s) => s.trim()).filter(Boolean) : inst.packs || [];
const acts = inst.actions || {};
const manual = [];
const per = {};
for (const p of packs) {
  const f = path.join(ROOT, 'rules', p, 'rules.json');
  if (!fs.existsSync(f)) { per[p] = 'missing'; continue; }
  const arr = readJson(f, []);
  per[p] = Array.isArray(arr) ? arr.length : 0;
  for (const r of arr) { if (acts[r.id]) r.action = acts[r.id]; manual.push(r); }
}
const expanded = EX.expandAll ? EX.expandAll(manual, { dir: path.join(ROOT, 'lib') }) : { rules: manual };
const ruleList = Array.isArray(expanded) ? expanded : expanded.rules || [];
const pre = ruleList.filter((r) => (r.when || 'tool:pre') === 'tool:pre');

// 取待预演的调用
const calls = [];
const file = arg('file');
if (file) {
  const arr = readJson(path.resolve(file), null);
  if (!Array.isArray(arr)) { console.error('--file 需要 JSON 数组：[{tool,args,note}]'); process.exit(2); }
  for (const c of arr) calls.push({ tool: c.tool, args: c.args || {}, note: c.note || '' });
}
const toolArg = arg('tool') || 'pwsh';
for (const cmd of argAll('command')) calls.push({ tool: toolArg, args: { command: cmd, description: 'preflight' }, note: '' });
if (arg('stdin', false)) {
  const lines = fs.readFileSync(0, 'utf8').split(/\r?\n/).filter((s) => s.trim());
  for (const line of lines) calls.push({ tool: toolArg, args: { command: line, description: 'preflight' }, note: '' });
}
if (!calls.length) {
  console.log('装载：' + JSON.stringify(per) + ' 手写 ' + manual.length + ' 展开后 ' + ruleList.length + ' pre ' + pre.length);
  console.log('没有待预演的调用。用 --file / --command / --stdin 给输入。');
  process.exit(0);
}

// 逐条预演
const rows = [];
const tally = { block: 0, steer: 0, clean: 0, threw: 0 };
const byRule = {};
for (const c of calls) {
  const call = { id: 'preflight', tool: c.tool, args: c.args, at: Date.now() };
  let out;
  try { out = ex.judgeEx(call, pre); } catch (e) { tally.threw++; rows.push({ ...c, error: e.message, hits: [] }); continue; }
  const hits = (out.hits || []).map((h) => ({ id: h.ruleId, action: h.action, severity: h.severity, message: h.message, hint: h.hint }));
  const blocked = hits.filter((h) => h.action === 'block');
  if (blocked.length) tally.block++;
  else if (hits.length) tally.steer++;
  else tally.clean++;
  for (const h of hits) byRule[h.id] = (byRule[h.id] || 0) + 1;
  rows.push({ ...c, action: out.action, hits, error: '' });
}

const short = (s, n = 90) => { const t = String(s || '').replace(/\s+/g, ' '); return t.length > n ? t.slice(0, n) + '…' : t; };
const quiet = arg('quiet', false);
if (!quiet) {
  console.log('装载：' + JSON.stringify(per) + '｜手写 ' + manual.length + '｜展开 ' + ruleList.length + '｜pre ' + pre.length);
  console.log('');
  rows.forEach((r, i) => {
    const tag = r.error ? '抛错' : (r.hits.some((h) => h.action === 'block') ? '拦下' : r.hits.length ? '提示' : '通过');
    console.log('[' + String(i + 1).padStart(2) + '] ' + tag + '  ' + r.tool + '  ' + short(r.args.command || JSON.stringify(r.args)));
    if (r.error) console.log('      抛错：' + r.error);
    for (const h of r.hits) {
      console.log('      ' + h.action.padEnd(5) + ' ' + h.id + '（' + (h.severity || '-') + '）' + short(h.message, 60));
      if (h.hint) console.log('            hint: field=' + (h.hint.field || '-') + ' expected=' + (h.hint.expected || '-') + ' actual=' + (h.hint.actual === undefined ? '-' : JSON.stringify(h.hint.actual)));
    }
  });
}
console.log('');
console.log('合计 ' + calls.length + ' 条：会拦下 ' + tally.block + '｜只提示 ' + tally.steer + '｜干净 ' + tally.clean + (tally.threw ? '｜判据抛错 ' + tally.threw : ''));
if (arg('strict', false) && tally.threw) { console.log('--strict：判据抛错按问题计，退出码 1'); }

const mdPath = arg('md');
if (mdPath) {
  const lines = [
    '# 预演报告 ' + new Date().toISOString().slice(0, 10), '',
    '- 输入 ' + calls.length + ' 条｜装载 ' + packs.length + ' 个包（手写 ' + manual.length + ' / 展开 ' + ruleList.length + ' / pre ' + pre.length + '）',
    '- 会拦下 ' + tally.block + '｜只提示 ' + tally.steer + '｜干净 ' + tally.clean + (tally.threw ? '｜抛错 ' + tally.threw : ''),
    '', '## 逐条', ''
  ];
  rows.forEach((r, i) => {
    const tag = r.error ? '抛错' : (r.hits.some((h) => h.action === 'block') ? '拦下' : r.hits.length ? '提示' : '通过');
    lines.push('### ' + (i + 1) + '. ' + tag + ' `' + r.tool + '`');
    lines.push('');
    lines.push('```');
    lines.push(short(r.args.command || JSON.stringify(r.args), 300));
    lines.push('```');
    if (r.hits.length) {
      lines.push('');
      lines.push('| 判据 | 动作 | 严重度 | 说什么 |');
      lines.push('|---|---|---|---|');
      for (const h of r.hits) lines.push('| `' + h.id + '` | ' + h.action + ' | ' + (h.severity || '-') + ' | ' + short(h.message, 80).replace(/\|/g, '/') + ' |');
    }
    lines.push('');
  });
  lines.push('## 按判据计数', '');
  for (const [id, n] of Object.entries(byRule).sort((a, b) => b[1] - a[1])) lines.push('- `' + id + '`：' + n);
  lines.push('');
  fs.mkdirSync(path.dirname(path.resolve(mdPath)), { recursive: true });
  fs.writeFileSync(path.resolve(mdPath), lines.join('\n'), 'utf8');
  console.log('报告：' + path.resolve(mdPath));
}
if (arg('json', false)) fs.writeFileSync(path.join(ROOT, 'data', 'preflight-last.json'), JSON.stringify({ at: new Date().toISOString(), tally, byRule, rows }, null, 1), 'utf8');
process.exit(arg('strict', false) && tally.threw ? 1 : 0);
