#!/usr/bin/env node
/*
 * judge-inventory.mjs —— 按「判据」出一张表（不是按理由归并的 35 类）
 *
 * 为什么要有这一版（2026-12-01 用户质疑）：上一版按理由文本归并成 35 类，表里同一行
 * 出现「拦 4 次、提示 2 次」。那是统计口径错了——一次调用同时命中两条时，整行结果记「拦下」，
 * 于是把「更重那条判据的拦」算到了提示级判据头上。判据自己的动作是固定的：
 * block 永远拦，warn 永远只提示。
 *
 * 本表口径：
 *   它的动作   = 判据自己声明的 action（block→拦下 / warn→提示 / steer→提示）
 *   命中行数   = 这 200 条样本里出现过它的行数
 *   它是主因   = 这些行里最终结果与它动作一致的行数（拦下 in 拦下 / 提示级 in 提示）
 *
 * 用法：node tools/judge-inventory.mjs <key.json> <blind.tsv> <rulesDirsJSON> <outTsv>
 *   rulesDirsJSON 是实际装载的规则目录列表（JSON 字符串数组），一般由调用方从
 *   data/judges-installed.json 解析后传入。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const [keyPath, tsvPath, dirsJson, outPath] = process.argv.slice(2);
if (!keyPath || !tsvPath || !dirsJson || !outPath) {
  console.error('用法：node tools/judge-inventory.mjs <key.json> <blind.tsv> <rulesDirsJSON> <outTsv>');
  process.exit(2);
}

const SELF_DIR = path.join(__dirname, '..');
const JE = require(path.join(SELF_DIR, 'engine', 'judge.js'));

const dirs = fs.existsSync(dirsJson)
  ? JSON.parse(fs.readFileSync(dirsJson, 'utf8'))
  : JSON.parse(dirsJson);
const loaded = JE.load(dirs, JE.ENV);
const meta = new Map();
for (const r of loaded.rules) {
  meta.set(r.id, {
    action: r.action || 'warn',
    title: r.title || '',
    message: r.message || '',
    fix: r.fix || '',
  });
}

const key = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
const bySeq = new Map(key.items.map((i) => [String(i.seq), i]));

const tsv = fs.readFileSync(tsvPath, 'utf8').split(/\r?\n/);
const stat = new Map();
// 有些判据不来自规则包（paramcheck 的 J 系列、pref 偏好层），规则文件里查不到动作。
// 用「它单独命中时的行结果」反推动作：一行只有它，结果就是它的动作，这是最硬的证据。
const soloAction = new Map();
for (let i = 1; i < tsv.length; i += 1) {
  const f = tsv[i].split('\t');
  if (!f[0]) continue;
  const k = bySeq.get(f[0]);
  if (!k) continue;
  const ids = k.ruleIds || [];
  if (ids.length === 1) {
    const prev = soloAction.get(ids[0]);
    const act = k.result === '拦下' ? 'block' : 'warn';
    if (!prev) soloAction.set(ids[0], act);
    else if (prev !== act) soloAction.set(ids[0], 'mixed');
  }
}
for (let i = 1; i < tsv.length; i += 1) {
  const f = tsv[i].split('\t');
  if (!f[0]) continue;
  const k = bySeq.get(f[0]);
  if (!k) continue;
  const rowBlocked = k.result === '拦下';
  for (const rid of (k.ruleIds || [])) {
    const e = stat.get(rid) || { rows: 0, top: 0, solo: 0, tools: new Set(), ex: '' };
    e.rows += 1;
    // 动作优先取规则文件里声明的（那是判据自己的口径）；规则文件里没有的
    // （paramcheck 的 J 系列、pref 偏好层）才用「单独命中时的行结果」反推。
    const solo = soloAction.get(rid);
    const mm = meta.get(rid);
    const a = (mm && mm.action) ? mm.action : (solo === 'block' ? 'block' : (solo === 'warn' || solo === 'steer' ? 'warn' : 'unknown'));
    const isBlock = a === 'block';
    if (isBlock === rowBlocked) e.top += 1;
    e.tools.add(k.tool);
    if (!e.ex) e.ex = (k.note || '').replace(/^\[[^\]]*\]\s*/, '');
    stat.set(rid, e);
  }
}

const actionZh = (a) => (a === 'block' ? '拦下' : (a === 'warn' || a === 'steer') ? '提示' : '查不到（见备注）');
const rows = [...stat.entries()].map(([rid, e]) => {
  const m = meta.get(rid) || { action: 'warn', title: '', message: '', fix: '' };
  const solo = soloAction.get(rid);
  const act = m.title ? m.action : (solo === 'block' ? 'block' : (solo === 'warn' ? 'warn' : 'unknown'));
  const one = (m.title || m.message || '').replace(/\s+/g, ' ').slice(0, 60);
  const fix = (m.fix || '').replace(/\s+/g, ' ').slice(0, 40);
  const srcNote = m.title ? '' : (solo === 'mixed' ? '单独命中时两种结果都有，需人工看' : (solo ? '动作由单独命中推得' : '动作查不到'));
  return { rid, action: act, one, fix, rows: e.rows, top: e.top, tools: [...e.tools].join('/'), ex: e.ex.slice(0, 60), srcNote };
});

rows.sort((a, b) => b.rows - a.rows || a.rid.localeCompare(b.rid));

const header = ['序号', '判据号', '它的动作', '这条在管什么', '建议改法', '命中行数', '其中它是主因', '涉及工具', '它自己的话', '你判', '备注'];
const lines = [header.join('\t')];
rows.forEach((r, i) => {
  lines.push([i + 1, r.rid, actionZh(r.action), r.one, r.fix, r.rows, r.top, r.tools, r.ex, '', ''].join('\t'));
});
fs.writeFileSync(outPath, lines.join('\n'), 'utf8');

const withAction = rows.filter((r) => meta.has(r.rid)).length;
console.log('判据行数=' + rows.length + '（其中能在规则文件里对上动作的 ' + withAction + ' 条）');
console.log('规则文件装载 ' + loaded.rules.length + ' 条，拒装 ' + (loaded.rejected || []).length + ' 条');
const unknown = rows.filter((r) => !meta.has(r.rid));
if (unknown.length) console.log('规则文件里找不到的：' + unknown.map((r) => r.rid).join(', ') + '（多半是 paramcheck 的 J3/J6 之类，不是规则包判据）');
console.log('拦下档 ' + rows.filter((r) => r.action === 'block').length + ' 条，提示档 ' + rows.filter((r) => r.action !== 'block').length + ' 条');
console.log('写出：' + outPath);
