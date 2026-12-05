#!/usr/bin/env node
'use strict';
/* ── 查看入口（tools/hits.cjs）─────────────────────────────────────────────────
 * 2026-12-04：用户要「一条命令看今天响得最多的判据和各自原话」。
 * 只读，不改任何东西。数据源：拦截.tsv（时间 / 来源 / 工具 / 状态 / 说明 / 毫秒）。
 *
 * 用法：
 *   node tools/hits.cjs                 今天，前 5 条
 *   node tools/hits.cjs --days 3        最近 3 天（--days 0 = 今天）
 *   node tools/hits.cjs --rule PREF-NO-STRAY-BAK-01   只看一条，列全部原话
 *   node tools/hits.cjs --status 拦下   只看拦下的
 *   node tools/hits.cjs --all --n 40    全列（不限 5 条）
 *   node tools/hits.cjs --tsv <路径>    换账本（默认 <仓库>/../../拦截.tsv）
 */
const fs = require('fs');
const path = require('path');

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return dflt;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}
const has = (n) => process.argv.includes('--' + n);

const LEDGER = String(arg('tsv', path.join(__dirname, '..', '..', '拦截.tsv')));
const DAYS = Number(arg('days', 0));
const TOPN = Number(arg('n', 5));
const ONLY = arg('rule', null);
const STATUS = arg('status', null);
const ALL = has('all');

function stamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

// 判据号：大写开头、含连字符、末尾两位数（PREF-NO-STRAY-BAK-01）；[J3] 这类内部编号单独列
const RULE_RE = /\b([A-Z][A-Z0-9]{1,}(?:-[A-Z0-9]+){1,}-\d{2})\b/g;
const J_RE = /\[(J\d+)\]/g;

function readRows() {
  let raw = '';
  try { raw = fs.readFileSync(LEDGER, 'utf8'); } catch (e) {
    console.error('读不到账本：' + LEDGER);
    process.exit(1);
  }
  const rows = [];
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    const c = s.split('\t');
    if (c.length < 4) continue;
    rows.push({ time: c[0], src: c[1] || '', tool: c[2] || '', status: c[3] || '', note: c[4] || '', ms: c[5] || '' });
  }
  return rows;
}

const rows = readRows();
const today = new Date();
const from = new Date(today.getTime() - DAYS * 86400000);
const fromKey = DAYS === 0 ? stamp(today) : stamp(from);
const inWindow = rows.filter((r) => r.time.slice(0, 10) >= fromKey);
const noise = inWindow.filter((r) => r.status === '提示' || r.status === '拦下');
const filtered = STATUS ? noise.filter((r) => r.status === STATUS) : noise;

// 一条账可能一次说好几条判据（notes 里「；同时命中 A、B」），逐条计数
const byRule = new Map();
const jOnly = new Map();
for (const r of filtered) {
  const hit = new Set();
  let m;
  RULE_RE.lastIndex = 0;
  while ((m = RULE_RE.exec(r.note))) hit.add(m[1]);
  if (!hit.size) {
    J_RE.lastIndex = 0;
    while ((m = J_RE.exec(r.note))) jOnly.set(m[1], (jOnly.get(m[1]) || 0) + 1);
  }
  for (const id of hit) {
    const e = byRule.get(id) || { id, n: 0, warn: 0, block: 0, last: '', lastNote: '' };
    e.n += 1;
    if (r.status === '拦下') e.block += 1; else e.warn += 1;
    if (!e.last || r.time > e.last) { e.last = r.time; e.lastNote = r.note; }
    byRule.set(id, e);
  }
}
const list = [...byRule.values()].sort((a, b) => b.n - a.n);

const cut = (s, n) => (String(s).length > n ? String(s).slice(0, n) + '…' : String(s));
const pad = (s, n) => {
  const w = [...String(s)].reduce((a, ch) => a + (ch.charCodeAt(0) > 255 ? 2 : 1), 0);
  return String(s) + ' '.repeat(Math.max(0, n - w));
};

console.log('账本 ' + LEDGER);
console.log('范围 ' + (DAYS === 0 ? '今天（' + fromKey + '）' : '最近 ' + DAYS + ' 天（' + fromKey + ' 起）') +
  '｜账本行 ' + rows.length + '｜范围内行 ' + inWindow.length + '｜真响声 ' + filtered.length +
  '（提示 ' + filtered.filter((r) => r.status === '提示').length + ' / 拦下 ' + filtered.filter((r) => r.status === '拦下').length + '）');
if (!filtered.length) { console.log('\n这段时间没有响声。'); process.exit(0); }

if (ONLY) {
  const e = byRule.get(String(ONLY));
  console.log('\n' + ONLY + '：' + (e ? e.n + ' 次（提示 ' + e.warn + ' / 拦下 ' + e.block + '）' : '这段时间没响'));
  const hits = filtered.filter((r) => r.note.includes(String(ONLY)));
  for (const r of hits) console.log('\n[' + r.time + '] ' + r.tool + '｜' + r.status + '\n  ' + cut(r.note, has('full') ? 4000 : 300));
  process.exit(0);
}

const show = ALL ? list : list.slice(0, Math.max(1, TOPN));
console.log('\n' + pad('判据', 34) + pad('次数', 6) + pad('提示', 5) + pad('拦下', 5) + '最近一次');
console.log('-'.repeat(86));
for (const e of show) {
  console.log(pad(e.id, 34) + pad(e.n, 6) + pad(e.warn, 5) + pad(e.block, 5) + e.last);
  console.log('  └ ' + cut(e.lastNote, 200));
}
if (list.length > show.length) console.log('\n还有 ' + (list.length - show.length) + ' 条没列（--all 看全，--rule <号> 看单条原话）');
if (jOnly.size) {
  const js = [...jOnly.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  console.log('\n内置编号（没有对应判据号的提示）：' + js.map(([k, v]) => k + '=' + v).join(' · '));
}
