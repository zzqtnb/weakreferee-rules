#!/usr/bin/env node
/* rule-stats.cjs — 从账本倒算每条判据的命中数（O2 判据效果三计数的数据源）
 * 用：node tools/rule-stats.cjs [--json]
 * 输入：弱裁判/拦截.tsv（新）+ 弱裁判/项目/数据/拦截.tsv（旧段）
 * 输出：每条判据的 命中次数 / 动作分布 / 零命中清单
 * 说明：不写任何文件，纯读；口径见 设计/优化计划-20261203.md O2
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const LEDGERS = [
  { name: '新', file: path.join(ROOT, '拦截.tsv') },
  { name: '旧', file: path.join(ROOT, '项目', '数据', '拦截.tsv') },
];
const RULES_DIR = path.join(__dirname, '..', 'rules');
// mine 包两处都在：源码处 + 运行时处（进程实际读的是 node_modules 里那份，2026-11-29 踩过坑）
// 运行时位置靠 JUDGE_RUNTIME 指认；不设就只统计源码处，不猜别人机器的路径
const MINE_FILES = [
  path.join(__dirname, '..', 'data', 'custom', 'mine', 'rules.json'),
];
if (process.env.JUDGE_RUNTIME) {
  MINE_FILES.push(path.join(process.env.JUDGE_RUNTIME, 'data', 'custom', 'mine', 'rules.json'));
}

// 判据号三种形态：长码 WIN-ENC-01 / CROSS-RETRY-01 / PREF-X-01，工具级生成码 PARAM-MISSING:web_search，组码 J3（账本前缀，非判据）
const RE_LONG = /\b([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+-\d{2})\b/g;
const RE_PARAM = /\b(PARAM-[A-Z]+:[a-z0-9_]+)\b/g;
const RE_SHORT = /\[(J\d{1,3})\]/g;

function loadRuleIds() {
  const ids = new Set();
  const detail = {};
  for (const pack of fs.readdirSync(RULES_DIR)) {
    const f = path.join(RULES_DIR, pack, 'rules.json');
    if (!fs.existsSync(f)) continue;
    let j;
    try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { continue; }
    const arr = j.rules || j;
    let n = 0;
    for (const r of arr) if (r && r.id) { ids.add(String(r.id)); n++; }
    detail[pack] = n;
  }
  for (const f of MINE_FILES) {
    if (!fs.existsSync(f)) continue;
    let j;
    try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { continue; }
    const arr = j.rules || j;
    let n = 0;
    for (const r of arr) if (r && r.id) { ids.add(String(r.id)); n++; }
    detail['mine@' + (f.includes('node_modules') ? '运行时' : '源码')] = n;
  }
  return { ids, detail };
}

function scan() {
  const stats = new Map();   // id -> {hit, byAction:{}, packs:Set}
  let lines = 0, parsed = 0, withId = 0;
  const unmapped = new Map(); // 账本里出现但 rules.json 里没有
  for (const L of LEDGERS) {
    if (!fs.existsSync(L.file)) { console.error(`[跳过] 账本不存在：${L.file}`); continue; }
    const txt = fs.readFileSync(L.file, 'utf8');
    for (const line of txt.split('\n')) {
      if (!line.trim()) continue;
      lines++;
      const col = line.split('\t');
      if (col.length < 5) continue;
      parsed++;
      const action = col[3] || '';
      const msg = col[4] || '';
      const found = new Set();
      let m;
      RE_LONG.lastIndex = 0;
      while ((m = RE_LONG.exec(msg))) found.add(m[1]);
      RE_PARAM.lastIndex = 0;
      while ((m = RE_PARAM.exec(msg))) found.add(m[1]);
      RE_SHORT.lastIndex = 0;
      while ((m = RE_SHORT.exec(msg))) found.add(m[1]);
      if (!found.size) continue;
      withId++;
      for (const id of found) {
        if (!stats.has(id)) stats.set(id, { hit: 0, byAction: {}, first: col[0], last: col[0] });
        const s = stats.get(id);
        s.hit++;
        s.byAction[action] = (s.byAction[action] || 0) + 1;
        s.last = col[0];
      }
    }
  }
  return { stats, lines, parsed, withId };
}

const { ids: known, detail: ruleDetail } = loadRuleIds();
const { stats, lines, parsed, withId } = scan();

// ── 判据规模分两列（2026-12-02 S2）：手写是文件里人写的，生成是契约展开出来的。
// 合成一个数会虚胖——533 里 450 条是同一形态的 PARAM 族，报数必须分开。
// 判「是不是生成」不能看 r.generator 字段（展开出来的规则没这个字段，实跑踩到），
// 要拿装载后的 id 集合减去文件里的 id 集合，差集就是生成器吐出来的。
let genInfo = { generators: 0, emitted: 0, disabled: 0, installedPacks: 0 };
let gen = new Set();
let loadedIds = new Set();
try {
  const { expandAll } = require(path.join(__dirname, '..', 'engine', 'expand.js'));
  const instFile = path.join(__dirname, '..', 'data', 'judges-installed.json');
  const packs = fs.existsSync(instFile) ? (JSON.parse(fs.readFileSync(instFile, 'utf8')).packs || []) : [];
  const manual = [];
  for (const pack of packs) {
    const f = path.join(RULES_DIR, pack, 'rules.json');
    if (!fs.existsSync(f)) continue;
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      manual.push(...(Array.isArray(j) ? j : j.rules || []));
    } catch (e) { /* 坏文件跳过，不拖累统计 */ }
  }
  const { rules, report } = expandAll(manual, { dir: path.join(__dirname, '..', 'lib') });
  genInfo = { generators: report.generators || 0, emitted: report.emitted || 0, disabled: report.disabled || 0, installedPacks: packs.length };
  loadedIds = new Set(rules.map((r) => String(r.id)));
  gen = new Set([...loadedIds].filter((id) => !known.has(id)));
} catch (e) {
  console.error('[警告] 生成器展开失败：' + e.message);
}
// 手写＝文件里有的 id（含未装载包与 mine）；生成＝装载后有、文件里没有的
const handWritten = [...known];
const generated = [...gen];
// 装载口径：装载后的 id 集合为准，手写里没进装载的单独数（现在只有未装载的 preference 3 条）
const handInLoad = handWritten.filter((id) => loadedIds.has(id));
// 2026-12-04：mine 包是运行时单独装载的（不进 pack 展开），不该混进「未进装载」里吓人
const mineIds = new Set();
try {
  for (const f of MINE_FILES) {
    if (!fs.existsSync(f)) continue;
    const jj = JSON.parse(fs.readFileSync(f, 'utf8'));
    for (const r of (jj.rules || jj)) if (r && r.id) mineIds.add(String(r.id));
  }
} catch { /* 读不到就当没有 */ }
const handNotLoaded = handWritten.filter((id) => !loadedIds.has(id) && !mineIds.has(id));

const rows = [...stats.entries()].map(([id, s]) => ({
  id, hit: s.hit, ...s.byAction, known: known.has(id) || gen.has(id), generated: gen.has(id), first: s.first, last: s.last,
})).sort((a, b) => b.hit - a.hit);

// 组码 J3/J16 不是判据，单独拎出来不计入
const groupCodes = rows.filter(r => /^J\d+$/.test(r.id));
const ruleRows = rows.filter(r => !/^J\d+$/.test(r.id));
const unknownInLedger = ruleRows.filter(r => !r.known);
// 2026-12-04：已下线判据（库里已无此 id）的旧账单独统计，不进命中榜与误报评估。
// 账本只追加不删，旧账永远在盘上；统计口径必须跟「当前装载」对齐，否则报出的命中量含水。
const retiredRows = ruleRows.filter(r => !r.known);
const inLedger = new Set(ruleRows.map(r => r.id));
// 零命中以「装载集」为底（以前用文件集，生成器那 450 条永远进不了零命中清单，等于看不见）
const neverFired = [...loadedIds].filter((id) => !inLedger.has(id)).sort();
const neverHand = neverFired.filter((id) => !gen.has(id));
const neverGen = neverFired.filter((id) => gen.has(id));

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({
    ledgerLines: lines, parsed, withRuleId: withId,
    scale: {
      loadedTotal: loadedIds.size,
      handInLoad: handInLoad.length,
      generated: generated.length,
      handNotLoaded: handNotLoaded.length,
      handNotLoadedIds: handNotLoaded,
      filesTotal: handWritten.length,
      ...genInfo,
    },
    rulesInFiles: known.size, packDetail: ruleDetail,
    rulesSeenInLedger: ruleRows.length,
    neverFired, neverFiredHand: neverHand, neverFiredGenerated: neverGen,
    unknownInLedger: unknownInLedger.map(r => r.id),
    groupCodes: groupCodes.map(r => ({ id: r.id, hit: r.hit })),
    rows: ruleRows,
  }, null, 2));
} else {
  console.log(`账本行 ${lines} / 可解列 ${parsed} / 带判据号 ${withId}（${(withId / parsed * 100).toFixed(1)}%）`);
  console.log(`判据规模：装载 ${loadedIds.size} 条 ＝ 手写 ${handInLoad.length} 条 ＋ 生成器展开 ${generated.length} 条（${genInfo.generators} 个生成器，装载 ${genInfo.installedPacks} 个包，已退役 ${genInfo.disabled} 条）`);
  if (handNotLoaded.length) console.log(`  未进装载的手写：${handNotLoaded.length} 条（${handNotLoaded.join(' ')}）`);
  console.log(`按包（目录为准，id 前缀只是标签）：${Object.entries(ruleDetail).map(([k, v]) => `${k} ${v}`).join('｜')}`);
  if (retiredRows.length) console.log(`已下线判据的旧账 ${retiredRows.length} 条、共 ${retiredRows.reduce((a, b) => a + b.hit, 0)} 次（不进命中榜，仅备查：${retiredRows.slice(0, 6).map(r => r.id).join(' ')}${retiredRows.length > 6 ? ' …' : ''}）`);
console.log(`账本里出现过 ${ruleRows.length} 条 / 从未出现 ${neverFired.length} 条（手写 ${neverHand.length}｜生成 ${neverGen.length}）`);
  console.log('');
  console.log('命中前 25（不含组码）：');
  for (const r of ruleRows.slice(0, 25)) {
    const acts = Object.entries(r).filter(([k]) => ['通过', '提示', '拦下', '跳过'].includes(k)).map(([k, v]) => `${k}${v}`).join(' ');
    console.log(`  ${String(r.hit).padStart(5)}  ${r.id.padEnd(28)} ${acts}`);
  }
  if (groupCodes.length) {
    console.log('');
    console.log('组码（账本前缀，非判据）：' + groupCodes.map(r => `${r.id}(${r.hit})`).join(' '));
  }
  if (neverFired.length) {
    console.log('');
    console.log(`从未命中（${neverFired.length} 条）：`);
    console.log('  ' + neverFired.join(' '));
  }
  if (unknownInLedger.length) {
    console.log('');
    console.log(`账本里有、判据文件里没有（${unknownInLedger.length} 条，已退役或笔误，需人工看）：`);
    console.log('  ' + unknownInLedger.map(r => `${r.id}(${r.hit})`).join(' '));
  }
}
