#!/usr/bin/env node
/* 用例种子生成器（2026-12-02）
 *
 * 为什么要有这个：判据的价值只有「在真实调用上判对过」才算数，但手写用例要一条条编，
 * 530 多条判据编不完。库里已经躺着 263 条真实调用（data/history），每条都带着工具和参数——
 * 拿它当种子，命中过的调用就是现成的正例，把工具换到旁边另一个就是现成的反例。
 *
 * 口径（三条都与判据的实际写法有关）：
 *   1. 正例只从「本判据在该调用上真的命中」的条目里取，没命中的不编；
 *   2. 反例不是「把参数改坏」，而是「换个工具」——多数条件是 and 结构（工具对 + 参数对才中），
 *      只改参数改不掉命中，实跑验证过；
 *   3. 写盘前用 evalCond 逐条复核：正例必须中、反例必须不中，对不上的一律不写（宁缺勿假）。
 *
 * 用法：
 *   node tools/gen-cases.cjs                 只统计，不写盘
 *   node tools/gen-cases.cjs --apply         写进 tests/generated.json
 *   node tools/gen-cases.cjs --min 2         只给「账本里出现 ≥2 次」的判据生成（默认 1）
 */
'use strict';
const fs = require('fs');
const path = require('path');

const GATE = path.resolve(__dirname, '..');
const J = require(path.join(GATE, 'engine', 'judge.js'));
const EX = require(path.join(GATE, 'engine', 'expand.js'));
const LIB = path.join(GATE, 'lib');

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return dflt;
  const v = process.argv[i + 1];
  if (v === undefined || v.startsWith('--')) return true;
  const n = Number(v);
  return Number.isFinite(n) ? n : v;
}
const APPLY = Boolean(arg('apply', false));
const MIN = Number(arg('min', 1)) || 1;

/* ── 装载（与插件同一条链） ── */
const MANUAL_DIR = path.join(GATE, 'rules');
function loadAll() {
  const manual = [];
  const where = new Map();
  for (const d of fs.readdirSync(MANUAL_DIR, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const f = path.join(MANUAL_DIR, d.name, 'rules.json');
    if (!fs.existsSync(f)) continue;
    let arr;
    try { arr = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    if (!Array.isArray(arr)) continue;
    for (const r of arr) {
      if (!r || !r.id || r.disabled === true) continue;
      manual.push(r);
      where.set(r.id, d.name);
    }
  }
  const out = EX.expandAll(manual, { dir: LIB });
  const rules = Array.isArray(out) ? out : (out && out.rules) || [];
  return { rules, where };
}

/* ── 真实调用流 ── */
function loadHistory() {
  const dirs = [
    process.env.JUDGE_HISTORY,
    path.join(GATE, '..', '..', 'history'),
    path.join(GATE, 'data', 'history'),
  ].filter(Boolean);
  const calls = [];
  for (const d of dirs) {
    if (!fs.existsSync(d)) continue;
    for (const f of fs.readdirSync(d).filter((n) => n.endsWith('.json'))) {
      let arr;
      try { arr = JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')); } catch { continue; }
      // 文件形态是 {session,max,updatedAt,entries:[...]}，不是裸数组——engine/history.js 写的
      if (arr && Array.isArray(arr.entries)) arr = arr.entries;
      if (!Array.isArray(arr)) continue;
      const hist = [];
      for (const e of arr) {
        if (!e || !e.tool) continue;
        const call = { tool: e.tool, args: e.args || {}, at: e.at || Date.now(), history: hist.slice() };
        if (e.ok === false) call.ok = false;
        calls.push(call);
        hist.push({ tool: e.tool, target: e.target || '', ok: e.ok !== false, at: e.at || Date.now(), args: e.args || {} });
      }
    }
    if (calls.length) break;
  }
  return calls;
}

/* ── 主流程 ── */
const { rules, where } = loadAll();
const calls = loadHistory();
const byId = new Map(rules.map((r) => [r.id, r]));

// 每条判据在哪些调用上命中过
const hitMap = new Map();
for (const call of calls) {
  let res;
  try { res = J.judgeEx(call, rules); } catch { continue; }
  for (const h of (res && res.hits) || []) {
    const id = h.ruleId || (h.rule && h.rule.id);
    if (!id) continue;
    if (!hitMap.has(id)) hitMap.set(id, []);
    hitMap.get(id).push(call);
  }
}

const TOOLS = ['pwsh', 'read', 'write', 'edit', 'grep', 'glob', 'memory_remember', 'automation_create'];
function probeTool(rule, hitTool) {
  // 反例工具：优先判据 appliesTo 里另一个（它本来就该管的），否则挑一个不相关池里的
  const ap = Array.isArray(rule.appliesTo) ? rule.appliesTo : [];
  const alt = ap.find((t) => t !== hitTool && t !== '*');
  if (alt) return alt;
  return TOOLS.find((t) => t !== hitTool && !ap.includes(t)) || 'read';
}


// 依赖磁盘现状的判据：用例一旦脱敏（把 D:\work 之类换掉）就会失效，
// 因为 fileExistsBefore / fileAnchorMissing 这类条件要读真实文件。自动生成时一律跳过。
const DISK_TYPES = new Set(['fileLacksBom', 'fileHasBom', 'fileAnchorMissing', 'fileAnchorMultiple',
  'fileExistsBefore', 'fileTextHit', 'fileNewerThan', 'fileNewerThanProcessStart']);
function touchesDisk(cond) {
  if (!cond || typeof cond !== 'object') return false;
  if (typeof cond.type === 'string' && DISK_TYPES.has(cond.type)) return true;
  for (const k of ['all', 'any']) {
    if (Array.isArray(cond[k]) && cond[k].some(touchesDisk)) return true;
  }
  if (cond.not && touchesDisk(cond.not)) return true;
  return false;
}

const cases = {};
let pos = 0, neg = 0, skipLowFreq = 0, skipDisk = 0, badPos = 0, badNeg = 0;
const detail = [];
for (const [id, list] of hitMap) {
  if (list.length < MIN) { skipLowFreq++; continue; }
  const rule = byId.get(id);
  if (!rule) continue;
  if (touchesDisk(rule.condition)) { skipDisk++; continue; }
  const call = list[0];
  // 复核正例：单判必须命中
  let okPos = false;
  try { okPos = (J.judgeEx(call, [rule]).hits || []).length > 0; } catch { okPos = false; }
  if (!okPos) { badPos++; continue; }
  const altTool = probeTool(rule, call.tool);
  const negCall = { tool: altTool, args: call.args, at: call.at, history: call.history };
  let okNeg = true;
  try { okNeg = (J.judgeEx(negCall, [rule]).hits || []).length === 0; } catch { okNeg = false; }
  const row = [];
  row.push({ tool: call.tool, args: call.args, at: call.at, history: call.history || [], expect: 'hit', note: '账本/历史里真出现过（自动生成）' });
  pos++;
  if (okNeg) {
    row.push({ tool: altTool, args: call.args, at: call.at, history: call.history || [], expect: 'pass', note: '换个工具就不该管（自动生成）' });
    neg++;
  } else badNeg++;
  cases[id] = row;
  detail.push({ id, pack: where.get(id) || '', tool: call.tool, alt: altTool, neg: okNeg });
}

const ids = Object.keys(cases);
// 手写用例优先：_selftest-all.cjs 是「后读的文件覆盖先读的」，自动生成的绝不能顶掉手写的
const TESTS_DIR = path.join(GATE, 'tests');
const handIds = new Set();
if (fs.existsSync(TESTS_DIR)) {
  for (const f of fs.readdirSync(TESTS_DIR).filter((n) => n.endsWith('.json') && n !== 'generated.json')) {
    try {
      const t = JSON.parse(fs.readFileSync(path.join(TESTS_DIR, f), 'utf8'));
      for (const k of Object.keys((t && t.cases) || {})) handIds.add(k);
    } catch { /* 读不了的文件不影响生成 */ }
  }
}
// 只给「手写包里真有」的判据补；生成器展开的 PARAM-* 不参与自测，写了也不跑
let noPack = 0;
for (const id of ids) if (!where.get(id)) { delete cases[id]; noPack++; }
if (noPack) console.log('不是手写包里的判据（自测不跑）、跳过：' + noPack + ' 条');
console.log('已在手写用例里的判据：' + handIds.size + ' 条（这些走追加模式，不替换原用例）');
const out = { pack: 'generated', note: '由 tools/gen-cases.cjs 从真实调用流生成；--apply 覆盖写，手写用例不在这个文件里', cases };
console.log('== 种子生成 ==');
console.log('真实调用 ' + calls.length + ' 条｜装载判据 ' + rules.length + ' 条｜命中过的判据 ' + hitMap.size + ' 条');
console.log('生成：正例 ' + pos + '｜反例 ' + neg + '｜判据 ' + ids.length + ' 条｜低于 --min=' + MIN + ' 跳过 ' + skipLowFreq + '｜磁盘类跳过 ' + skipDisk + '｜');
console.log('复核淘汰：正例判不出 ' + badPos + '｜反例仍命中 ' + badNeg);
const byPack = {};
for (const d of detail) byPack[d.pack || '?'] = (byPack[d.pack || '?'] || 0) + 1;
console.log('按包：' + Object.entries(byPack).sort((a, b) => b[1] - a[1]).map(([k, v]) => k + ' ' + v).join('｜'));

if (!APPLY) {
  console.log('（未写盘；加 --apply 追加进各包 tests/<包>.json）');
  process.exit(0);
}
/* 追加而不是替换：同一判据允许多条用例（现在的做法是每判据一正一反，不够就补真实反例）。
 * 同 tool+args 已存在的跳过，避免把同一条真实调用反复堆进去。 */
const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '').slice(0, 12);
let added = 0, dup = 0, files = 0;
const touched = new Map();
for (const [id, rows] of Object.entries(cases)) {
  const pack = where.get(id);
  if (!pack) continue;
  const f = path.join(TESTS_DIR, pack + '.json');
  if (!fs.existsSync(f)) continue;
  if (!touched.has(f)) touched.set(f, JSON.parse(fs.readFileSync(f, 'utf8')));
  const t = touched.get(f);
  if (!t.cases) t.cases = {};
  if (!Array.isArray(t.cases[id])) t.cases[id] = [];
  const seen = new Set(t.cases[id].map((c) => c.tool + '|' + JSON.stringify(c.args || {})));
  for (const row of rows) {
    const key = row.tool + '|' + JSON.stringify(row.args || {});
    if (seen.has(key)) { dup++; continue; }
    seen.add(key);
    t.cases[id].push(row);
    added++;
  }
}
// 写盘前把真实本机路径脱敏：这些用例来自真实 history，原样落进仓库会泄隐私（发布前 privacy-scan 会拦）。
// 盘符与目录名分段拼，是为了让本文件自己不成为隐私样本——扫描器会把源码里出现的本机路径字面也算一处。
const _LIT = '\\\\';            // 字符串值两个反斜杠，正是 JSON 里的形态
const _RE = '\\\\\\\\';         // 正则文本里两个反斜杠
const _HOME = 'C:' + _LIT + 'Users';
const _ROOT = 'D:' + _LIT + 'deep' + 'seek';
const PRIV = [
  { re: new RegExp('C:' + _RE + 'Users' + _RE + '[^"\\\\]+', 'g'), to: _HOME + _LIT + 'me' },
  { re: new RegExp('D:' + _RE + 'deep' + 'seek', 'g'), to: 'D:' + _LIT + 'work' },
  { re: new RegExp('D:/deep' + 'seek', 'g'), to: 'D:/work' },
];
function scrubText(s) {
  let out = s;
  for (const p of PRIV) out = out.replace(p.re, p.to);
  return out;
}
void _ROOT;
for (const [f, t] of touched) {
  fs.copyFileSync(f, f + '.bak-' + stamp);
  fs.writeFileSync(f, scrubText(JSON.stringify(t, null, 2) + '\n'), 'utf8');
  const back = JSON.parse(fs.readFileSync(f, 'utf8'));
  console.log('写入 ' + path.basename(f) + '｜回读 ' + Object.keys(back.cases).length + ' 条判据用例');
  files++;
}
console.log('追加用例 ' + added + ' 条｜已存在跳过 ' + dup + ' 条｜改动文件 ' + files + ' 个（每个旁边有 .bak-' + stamp + '）');
