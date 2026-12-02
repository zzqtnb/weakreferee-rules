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

// 判据号两种形态：长码 WIN-ENC-01 / CROSS-RETRY-01 / PREF-X-01，组码 J3（账本前缀，非判据）
const RE_LONG = /\b([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+-\d{2})\b/g;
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

const rows = [...stats.entries()].map(([id, s]) => ({
  id, hit: s.hit, ...s.byAction, known: known.has(id), first: s.first, last: s.last,
})).sort((a, b) => b.hit - a.hit);

// 组码 J3/J16 不是判据，单独拎出来不计入
const groupCodes = rows.filter(r => /^J\d+$/.test(r.id));
const ruleRows = rows.filter(r => !/^J\d+$/.test(r.id));
const unknownInLedger = ruleRows.filter(r => !r.known);
const inLedger = new Set(ruleRows.map(r => r.id));
const neverFired = [...known].filter(id => !inLedger.has(id)).sort();

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({
    ledgerLines: lines, parsed, withRuleId: withId,
    rulesInFiles: known.size, packDetail: ruleDetail,
    rulesSeenInLedger: ruleRows.length,
    neverFired, unknownInLedger: unknownInLedger.map(r => r.id),
    groupCodes: groupCodes.map(r => ({ id: r.id, hit: r.hit })),
    rows: ruleRows,
  }, null, 2));
} else {
  console.log(`账本行 ${lines} / 可解列 ${parsed} / 带判据号 ${withId}（${(withId / parsed * 100).toFixed(1)}%）`);
  console.log(`判据文件内 ${known.size} 条：${Object.entries(ruleDetail).map(([k, v]) => `${k}${v}`).join(' ')}`);
  console.log(`账本里出现过 ${ruleRows.length} 条 / 从未出现 ${neverFired.length} 条`);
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
