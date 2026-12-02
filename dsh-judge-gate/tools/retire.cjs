#!/usr/bin/env node
/**
 * retire.cjs —— O18 自动退役：零命中的判据按「能不能自动判」分四类，只对无争议的那一类打标。
 *
 * 为什么要分四类：判据零命中不等于该退。红线类没人敢碰所以永远零命中，
 * 场景类本机可能确实没遇上，自动删就是自废武功。只有「出厂示例模板」这种
 * 写了就是为了当例子看的，才轮得到机器自己关。
 *
 * 用法：
 *   node tools/retire.cjs              出清单（只读）
 *   node tools/retire.cjs --md         出报告到 设计\自动退役-<日期>.md
 *   node tools/retire.cjs --apply --no-replacement        只给「模板类」打 disabled:true，明确写「这摊事不接」
 *   node tools/retire.cjs --apply --replaced-by <id>      同上，但写明谁接手
 *   node tools/retire.cjs --window 7   只看最近 N 天的账本（默认全部）
 *
 * 退休必须交代接班人（2026-12-02 S3）：--apply 时 --replaced-by 与 --no-replacement
 * 二选一，两个都没给就拒绝执行（exit 2）。理由是退掉的判据原来管的那摊事不能凭空消失，
 * CROSS-CLAIM-01 退役后账本里 546 次命中没人接管，就是这一栏空着的后果。
 *
 * 退出码：0 正常；1 有失败；2 装载不上或 --apply 参数不全
 */
'use strict';

const fs = require('fs');
const path = require('path');

const PKG = path.resolve(__dirname, '..');
// 账本与设计目录都靠环境变量指认，不写死任何人的磁盘布局
const LEDGER = process.env.JUDGE_LEDGER || path.join(PKG, 'data', '拦截.tsv');
const RETIRED = path.join(PKG, 'data', 'retired.json');
const DESIGN = process.env.JUDGE_DESIGN || path.join(PKG, 'data');

const arg = (name, hasValue) => {
  const i = process.argv.indexOf(name);
  if (i < 0) return hasValue ? null : false;
  return hasValue ? (process.argv[i + 1] || null) : true;
};
const APPLY = Boolean(arg('--apply'));
const MD = Boolean(arg('--md'));
const WINDOW_DAYS = Number(arg('--window', true) || 0);
// 退休必须写接班人：谁接手，或者明确写「不接」。空着不许退（2026-12-02 S3）
const REPLACED_BY = arg('--replaced-by', true);
const NO_REPLACEMENT = Boolean(arg('--no-replacement'));

const { expandAll } = require(path.join(PKG, 'engine', 'expand.js'));

// ── 1. 装载（与插件同路径：judges-installed.json → rules/<pack>/rules.json）
function loadInstalled() {
  const inst = JSON.parse(fs.readFileSync(path.join(PKG, 'data', 'judges-installed.json'), 'utf8'));
  const packs = inst.packs || [];
  const installed = new Set(packs);
  const manual = [];
  const byId = new Map();
  // 扫 rules 下所有带 rules.json 的包：没装载的包也要进来（PREF-* 三条就在未装载的 preference 里，
  // 只按 packs 扫会看不见它们，模板类永远是 0 —— 2026-12-02 首跑踩到）
  const allPacks = fs.readdirSync(path.join(PKG, 'rules'), { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(PKG, 'rules', d.name, 'rules.json')))
    .map((d) => d.name);
  for (const pack of allPacks) {
    const f = path.join(PKG, 'rules', pack, 'rules.json');
    const arr = JSON.parse(fs.readFileSync(f, 'utf8'));
    const list = Array.isArray(arr) ? arr : [];
    if (installed.has(pack)) manual.push(...list);
    for (const r of list) {
      if (r && r.id && !r.generator) byId.set(r.id, { rule: r, pack, file: f, installed: installed.has(pack) });
    }
  }
  const { rules, report } = expandAll(manual, { dir: path.join(PKG, 'lib') });
  // expandAll 只报「已装载包里被跳过」的条数，未装载包里的 disabled 它看不见
  const disabledAll = [...byId.values()].filter((v) => v.rule.disabled === true).length;
  return { packs, allPacks, manual, loaded: rules, report, byId, disabledAll };
}

// ── 2. 账本命中数（三式提取，含拦下档；与 repeat-stats.cjs 同口径）
const RE_J3 = /\[J\d+\]\s*([A-Za-z][\w-]*(?::[^\s：:，]+)?)/;
const RE_LEAD = /^\[([A-Za-z][\w-]*(?::[^\s，,\]]+)?)/;
const RE_WORD = /判据\s*([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)/;
function ruleIdOf(msg) {
  const s = String(msg || '');
  let m = s.match(RE_J3);
  if (m) return m[1];
  m = s.match(RE_LEAD);
  if (m) return m[1];
  m = s.match(RE_WORD);
  if (m) return m[1];
  return null;
}
function countHits() {
  const hits = new Map();
  if (!fs.existsSync(LEDGER)) return { hits, lines: 0, from: '', to: '' };
  const lines = fs.readFileSync(LEDGER, 'utf8').split(/\r?\n/).filter(Boolean);
  const since = WINDOW_DAYS > 0 ? Date.now() - WINDOW_DAYS * 86400000 : 0;
  let used = 0, from = '', to = '';
  for (const ln of lines) {
    const cols = ln.split('\t');
    if (cols.length < 5) continue;
    const at = cols[0];
    const t = Date.parse(at.replace(' ', 'T'));
    if (since && (!Number.isFinite(t) || t < since)) continue;
    used += 1;
    if (!from) from = at;
    to = at;
    const id = ruleIdOf(cols[4]);
    if (id) hits.set(id, (hits.get(id) || 0) + 1);
  }
  return { hits, lines: used, from, to };
}

// ── 3. 四分类
const TEMPLATE_ID = /^PREF-/;
const TEMPLATE_TXT = /示例规则|出厂示例|demo|示例用途/i;
function classify(rule, hits) {
  const h = hits.get(rule.id) || 0;
  if (h > 0) return { kind: 'H', why: '有命中 ' + h + ' 次' };
  const msg = String(rule.message || '');
  const cond = JSON.stringify(rule.condition || {});
  if (TEMPLATE_ID.test(rule.id) || TEMPLATE_TXT.test(msg) || /PREFERENCE-DEMO/.test(cond)) {
    return { kind: 'T', why: '出厂示例模板（只在 demo 参数下触发）' };
  }
  if (/DELETE-ROOT|FORMAT|TERMINATE|IAM|PURGE|DROP|IRREVERSIBLE|RED-|REDLINE/i.test(rule.id) || rule.severity === 'A') {
    return { kind: 'R', why: '红线类（没人碰所以永远零命中，不许自动退）' };
  }
  if (/本机|这台机器|当前环境/.test(msg)) return { kind: 'N', why: '本机没有这类场景' };
  return { kind: 'Z', why: '零命中，待人工定' };
}

// ── 4. 打标
function applyRetire(rows, meta) {
  const retired = fs.existsSync(RETIRED) ? JSON.parse(fs.readFileSync(RETIRED, 'utf8')) : [];
  const byFile = new Map();
  for (const row of rows) byFile.set(row.file, (byFile.get(row.file) || []).concat(row));
  let changed = 0;
  for (const [file, list] of byFile) {
    const arr = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const row of list) {
      const r = arr.find((x) => x && x.id === row.id);
      if (!r || r.disabled === true) continue;
      r.disabled = true;
      if (meta.replacedBy) r.replacedBy = meta.replacedBy;
      if (meta.noReplacement) r.noReplacement = true;
      changed += 1;
      retired.push({
        id: row.id,
        pack: row.pack,
        at: new Date().toISOString().slice(0, 10),
        reason: row.why,
        version: row.version || 1,
        lastHit: 0,
        replacedBy: meta.replacedBy || null,
        noReplacement: Boolean(meta.noReplacement),
      });
    }
    fs.writeFileSync(file, JSON.stringify(arr, null, 2) + '\n', 'utf8');
    const back = JSON.parse(fs.readFileSync(file, 'utf8'));
    const n = back.filter((x) => x && x.disabled === true).length;
    console.log('  写回 ' + path.relative(PKG, file) + '｜disabled 累计 ' + n);
  }
  fs.mkdirSync(path.dirname(RETIRED), { recursive: true });
  fs.writeFileSync(RETIRED, JSON.stringify(retired, null, 2) + '\n', 'utf8');
  return changed;
}

// ── 5. 主流程
const inst = loadInstalled();
const { hits, lines, from, to } = countHits();
const versions = fs.existsSync(path.join(PKG, 'data', 'rule-versions.json'))
  ? JSON.parse(fs.readFileSync(path.join(PKG, 'data', 'rule-versions.json'), 'utf8'))
  : {};

const rows = [];
for (const [id, { rule, pack, file, installed }] of inst.byId) {
  const c = classify(rule, hits);
  rows.push({ id, pack, file, installed, kind: c.kind, why: c.why, hits: hits.get(id) || 0, version: (versions[id] && versions[id].version) || rule.version || 1, disabled: rule.disabled === true });
}
const order = ['T', 'Z', 'N', 'R', 'H'];
rows.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.pack.localeCompare(b.pack) || a.id.localeCompare(b.id));
const byKind = {};
for (const r of rows) byKind[r.kind] = (byKind[r.kind] || 0) + 1;

// 控制台摘要
console.log('装载 ' + inst.loaded.length + ' 条（手写 ' + inst.byId.size + '｜生成器 ' + inst.report.generators + ' 个展开 ' + inst.report.emitted + ' 条｜已退役 ' + inst.disabledAll + ' 条，其中装载包内 ' + inst.report.disabled + ' 条）');
console.log('账本 ' + lines + ' 行' + (from ? '（' + from + ' → ' + to + '）' : '（没读到账本）') + '｜出现过的判据 ' + hits.size + ' 个');
const label = { T: '模板类（可自动退役）', Z: '零命中待人工定', N: '本机无场景', R: '红线（不许自动退）', H: '有命中' };
for (const k of order) console.log('  ' + label[k] + '：' + (byKind[k] || 0));
const tRows = rows.filter((r) => r.kind === 'T');
if (tRows.length) {
  console.log('\n模板类明细：');
  for (const r of tRows) console.log('  ' + r.id + '｜' + r.pack + '｜v' + r.version + '｜' + (r.disabled ? '已退役' : '在装') + '｜' + r.why);
}

let changed = 0;
if (APPLY) {
  const todo = tRows.filter((r) => !r.disabled);
  // 退休必须交代接班人：--replaced-by <id> 与 --no-replacement 二选一，缺一个就不许退
  if (!REPLACED_BY && !NO_REPLACEMENT) {
    console.error('\n--apply 被拒：退役必须交代接班人。');
    console.error('  两种写法二选一：');
    console.error('    node tools/retire.cjs --apply --replaced-by <接手判据id>');
    console.error('    node tools/retire.cjs --apply --no-replacement   （明确写「这摊事不接」）');
    process.exit(2);
  }
  if (REPLACED_BY && NO_REPLACEMENT) {
    console.error('\n--apply 被拒：--replaced-by 与 --no-replacement 不能同时给。');
    process.exit(2);
  }
  if (REPLACED_BY && !/^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+$/.test(REPLACED_BY)) {
    console.error('\n--apply 被拒：--replaced-by 的值不像判据 id（要写成 CORE-XXX-01 这种）。');
    process.exit(2);
  }
  console.log('\n--apply：待退役 ' + todo.length + ' 条｜接班人 ' + (REPLACED_BY || '不接'));
  changed = applyRetire(todo, { replacedBy: REPLACED_BY, noReplacement: NO_REPLACEMENT });
  console.log('  实际打标 ' + changed + ' 条｜退役记录 ' + path.relative(PKG, RETIRED));
}

if (MD) {
  const today = new Date();
  const d = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
  const out = path.join(DESIGN, '自动退役-' + d.replace(/-/g, '') + '.md');
  const L = [];
  L.push('# 自动退役清单（' + d + '）', '');
  L.push('- 装载 ' + inst.loaded.length + ' 条（手写 ' + inst.byId.size + '｜生成器 ' + inst.report.generators + ' 个展开 ' + inst.report.emitted + ' 条｜已退役 ' + inst.disabledAll + ' 条，其中装载包内 ' + inst.report.disabled + ' 条）');
  L.push('- 账本 ' + lines + ' 行' + (from ? '（' + from + ' → ' + to + '）' : '') + '｜出现过的判据 ' + hits.size + ' 个');
  L.push('- 四分类：模板 ' + (byKind.T || 0) + '｜零命中待定 ' + (byKind.Z || 0) + '｜本机无场景 ' + (byKind.N || 0) + '｜红线 ' + (byKind.R || 0) + '｜有命中 ' + (byKind.H || 0), '');
  L.push('## 一、模板类（机器可判，--apply 只动这一档）', '');
  L.push('| 判据 | 包 | 版本 | 状态 | 依据 |', '|---|---|---|---|---|');
  for (const r of tRows) L.push('| `' + r.id + '` | ' + r.pack + ' | v' + r.version + ' | ' + (r.disabled ? '已退役' : '在装') + ' | ' + r.why + ' |');
  for (const k of ['Z', 'N', 'R']) {
    L.push('', '## ' + (k === 'Z' ? '二、零命中待人工定' : k === 'N' ? '三、本机无场景' : '四、红线（不许自动退）'), '');
    const list = rows.filter((r) => r.kind === k);
    if (!list.length) { L.push('（无）'); continue; }
    L.push('| 判据 | 包 | 版本 | 依据 |', '|---|---|---|---|');
    for (const r of list) L.push('| `' + r.id + '` | ' + r.pack + ' | v' + r.version + ' | ' + r.why + ' |');
  }
  L.push('', '## 五、口径', '');
  L.push('- 零命中 ≠ 该退：红线类没人敢碰、场景类本机没遇上，都会零命中');
  L.push('- 自动退役只打 `disabled: true`，不删判据——历史日志、判决书、退役记录还要靠 id 对照');
  L.push('- 装载侧在 `engine\\expand.js` 的 `expandAll` 里跳过，`report.disabled` 会报条数');
  L.push('- 退役台账 `data\\retired.json`，要复活就删 `disabled` 字段（台账里留一行历史）');
  L.push('- 退休必须交代接班人（2026-12-02 S3）：`--apply` 要带 `--replaced-by <id>` 或 `--no-replacement`，两个都没给直接拒（exit 2）——退掉的判据原来管的那摊事不能凭空消失');
  fs.writeFileSync(out, L.join('\n') + '\n', 'utf8');
  console.log('\n报告：' + out + '（' + Buffer.byteLength(fs.readFileSync(out)) + ' B）');
}

process.exit(0);
