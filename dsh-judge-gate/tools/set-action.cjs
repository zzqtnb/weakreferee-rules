#!/usr/bin/env node
/* set-action.cjs — 调某条判据的档位（改 judges-installed.json 的 actions 覆盖表，不动包文件）
 * 用：node tools/set-action.cjs <RULE_ID> <block|warn|default> [--dry]
 *     node tools/set-action.cjs --list            看现有覆盖与包内默认值的差异
 * 说明：action-override.js 的设计意图就是「包文件不动，松紧在覆盖表里调」，
 *       直接改 rules.json 会被下次升级冲掉，也分不清作者意图与用户选择。
 * 依据：Heal@1 < 50% 且仍是 warn 的判据，考虑升 block（见 设计/Heal统计-20261202.md）
 */
'use strict';
const fs = require('fs');
const path = require('path');

const GATE = path.resolve(__dirname, '..');
// 运行时副本位置靠 JUDGE_RUNTIME 指认；不设就只算源码树（DST 与 SRC 同一份，写两次无害）
const RUNTIME = process.env.JUDGE_RUNTIME || GATE;
const FILE_REL = path.join('data', 'judges-installed.json');
const SRC = path.join(GATE, FILE_REL);
const DST = path.join(RUNTIME, FILE_REL);
const ACTIONS = ['block', 'warn'];

function loadRuleDefaults() {
  const map = new Map();
  const dirs = [path.join(GATE, 'rules'), path.join(GATE, 'data', 'custom', 'mine')];
  const walk = d => {
    if (!fs.existsSync(d)) return;
    for (const n of fs.readdirSync(d)) {
      const fp = path.join(d, n);
      if (fs.statSync(fp).isDirectory()) { walk(fp); continue; }
      if (!n.endsWith('.json') || n.toLowerCase() === 'pack.json') continue;
      let j; try { j = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { continue; }
      const arr = Array.isArray(j) ? j : (j.rules || []);
      for (const r of arr) if (r && r.id) map.set(r.id, r.action);
    }
  };
  for (const d of dirs) walk(d);
  return map;
}

const args = process.argv.slice(2);
const DRY = args.includes('--dry');
const store = JSON.parse(fs.readFileSync(SRC, 'utf8').replace(/^\uFEFF/, ''));
store.actions = store.actions || {};

if (args.includes('--list') || args.length === 0) {
  const defs = loadRuleDefaults();
  const rows = [];
  for (const [id, act] of Object.entries(store.actions)) {
    const d = defs.get(id) || '(未知)';
    if (d !== act) rows.push({ id, def: d, now: act });
  }
  console.log(`覆盖表 ${Object.keys(store.actions).length} 条 / 与包内默认不同 ${rows.length} 条：`);
  for (const r of rows) console.log(`  ${r.id.padEnd(30)} 包内 ${String(r.def).padEnd(6)} → 生效 ${r.now}`);
  const missing = [...defs.keys()].filter(k => !store.actions[k]);
  if (missing.length) { console.log(`\n尚未写进覆盖表（仍按包内默认）${missing.length} 条：${missing.slice(0, 12).join(' ')}…`); }
  process.exit(0);
}

const id = String(args[0] || '').toUpperCase();
const want = String(args[1] || '').toLowerCase();
if (!id) { console.error('缺判据号'); process.exit(2); }
if (want !== 'default' && !ACTIONS.includes(want)) { console.error('档位只能是 block / warn / default'); process.exit(2); }

const before = store.actions[id];
if (want === 'default') delete store.actions[id];
else store.actions[id] = want;

console.log(`${id}：${before || '(按包内默认)'} → ${want === 'default' ? '(按包内默认)' : want}`);
if (DRY) { console.log('（干跑，未写）'); process.exit(0); }

// 备份（两份都备份）
const d = new Date();
const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
const bakRoot = process.env.JUDGE_BAK_ROOT || require('os').tmpdir();
const bak = path.join(bakRoot, `${stamp}-判据调档`);
fs.mkdirSync(bak, { recursive: true });
for (const [tag, f] of [['源码', SRC], ['运行时', DST]]) {
  if (fs.existsSync(f)) fs.copyFileSync(f, path.join(bak, `judges-installed.${tag}.json`));
}

const out = JSON.stringify(store, null, 2) + '\n';
fs.writeFileSync(SRC, out, 'utf8');
if (fs.existsSync(DST)) fs.writeFileSync(DST, out, 'utf8');

// 回读验证
for (const [tag, f] of [['源码', SRC], ['运行时', DST]]) {
  if (!fs.existsSync(f)) { console.log(`  ${tag}：文件不存在，跳过`); continue; }
  const back = JSON.parse(fs.readFileSync(f, 'utf8'));
  const got = back.actions[id];
  const ok = want === 'default' ? !got : got === want;
  console.log(`  ${tag}回读：${got || '(无)'} → ${ok ? 'OK' : '**不一致**'}`);
}
console.log(`备份：${bak}`);
