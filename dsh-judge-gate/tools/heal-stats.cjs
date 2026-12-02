#!/usr/bin/env node
/* heal-stats.cjs — 算 Heal@1：被拦/被提示之后，同一个工具的下一次调用还犯不犯同一类错
 * 用：node tools/heal-stats.cjs [--json] [--min N]
 * 口径（对齐 StructBench 的 Heal@1）：拿到错误报文后，下一次同类请求能否通过
 *   一次"出现" = 某条判据在某次调用里说话（拦下 或 提示）
 *   "下一次" = 同工具调用序列中紧接的那一条（不管它是通过还是又出错）
 *   healed  = 下一次调用里没有同一条判据再说话
 *   not healed = 下一次又被同一条判据拦/提示
 * 注意：只统计带判据号的出现；一次调用可命中多条判据，按 (工具, 判据) 分别计数
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const LEDGERS = [
  path.join(ROOT, '项目', '数据', '拦截.tsv'),   // 旧的先读，保证时间序
  path.join(ROOT, '拦截.tsv'),
];
const RE_LONG = /\b([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+-\d{2})\b/g;
const MIN = (() => { const i = process.argv.indexOf('--min'); return i > 0 ? Number(process.argv[i + 1]) : 8; })();

// 1) 读成事件序列
const events = [];
for (const f of LEDGERS) {
  if (!fs.existsSync(f)) continue;
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const c = line.split('\t');
    if (c.length < 5) continue;
    const t = c[0], tool = c[2] || '', action = c[3] || '', msg = c[4] || '';
    const rules = new Set();
    let m; RE_LONG.lastIndex = 0;
    while ((m = RE_LONG.exec(msg))) rules.add(m[1]);
    events.push({ t, tool, action, rules: [...rules] });
  }
}
events.sort((a, b) => a.t < b.t ? -1 : a.t > b.t ? 1 : 0);

// 2) 按工具分组，保持时间序
const byTool = new Map();
for (const e of events) {
  if (!byTool.has(e.tool)) byTool.set(e.tool, []);
  byTool.get(e.tool).push(e);
}

// 3) 对每个 (工具,判据) 算
const perRule = new Map();   // rule -> {appear, healed, notHealed, byAction}
let totalAppear = 0, totalHealed = 0, totalNot = 0;
const byActionAll = { 拦下: { healed: 0, notHealed: 0 }, 提示: { healed: 0, notHealed: 0 } };

for (const [tool, seq] of byTool) {
  for (let i = 0; i < seq.length; i++) {
    const e = seq[i];
    if (e.action !== '拦下' && e.action !== '提示') continue;
    if (!e.rules.length) continue;
    const next = i + 1 < seq.length ? seq[i + 1] : null;
    if (!next) continue;   // 没有下一次，不计入（避免把账本末尾当成已愈）
    for (const r of e.rules) {
      if (!perRule.has(r)) perRule.set(r, { appear: 0, healed: 0, notHealed: 0, block: { healed: 0, notHealed: 0 }, warn: { healed: 0, notHealed: 0 } });
      const s = perRule.get(r);
      s.appear++;
      const again = next.rules.includes(r);
      if (again) { s.notHealed++; totalNot++; } else { s.healed++; totalHealed++; }
      const bucket = e.action === '拦下' ? s.block : s.warn;
      if (again) bucket.notHealed++; else bucket.healed++;
      if (again) byActionAll[e.action].notHealed++; else byActionAll[e.action].healed++;
      totalAppear++;
    }
  }
}

const rate = (h, n) => n ? (h / n * 100).toFixed(1) + '%' : '—';

if (process.argv.includes('--json')) {
  const rows = [...perRule.entries()].map(([id, s]) => ({
    id, appear: s.appear, healed: s.healed, notHealed: s.notHealed,
    healRate: s.appear ? +(s.healed / s.appear * 100).toFixed(1) : null,
    block: s.block, warn: s.warn,
  })).sort((a, b) => b.appear - a.appear);
  console.log(JSON.stringify({ events: events.length, totalAppear, totalHealed, totalNot, healRate: +(totalHealed / totalAppear * 100).toFixed(1), rows }, null, 2));
} else {
  console.log(`事件 ${events.length} 条 / 可算出现 ${totalAppear} 次`);
  console.log(`Heal@1 总：已愈 ${totalHealed} / 未愈 ${totalNot} → **${rate(totalHealed, totalAppear)}**`);
  console.log('');
  console.log('按动作分（关键对照）：');
  for (const [act, v] of Object.entries(byActionAll)) {
    const n = v.healed + v.notHealed;
    console.log(`  ${act}  ${String(n).padStart(5)} 次 → Heal@1 ${rate(v.healed, n)}（已愈 ${v.healed} / 未愈 ${v.notHealed}）`);
  }
  const diff = (byActionAll.拦下.healed / (byActionAll.拦下.healed + byActionAll.拦下.notHealed) - byActionAll.提示.healed / (byActionAll.提示.healed + byActionAll.提示.notHealed)) * 100;
  console.log(`  差值：拦下比提示高 ${diff.toFixed(1)} 个百分点`);
  console.log('');
  const rows = [...perRule.entries()]
    .map(([id, s]) => ({ id, ...s }))
    .filter(r => r.appear >= MIN)
    .sort((a, b) => b.appear - a.appear);
  console.log(`出现 ≥${MIN} 次的判据（${rows.length} 条）：`);
  console.log('  出现   已愈  未愈  Heal@1   拦下(愈/未)     提示(愈/未)     判据');
  for (const r of rows) {
    console.log(
      `  ${String(r.appear).padStart(5)}  ${String(r.healed).padStart(5)}  ${String(r.notHealed).padStart(4)}  ${rate(r.healed, r.appear).padStart(7)}  ` +
      `${String(r.block.healed + '/' + r.block.notHealed).padStart(10)}  ${String(r.warn.healed + '/' + r.warn.notHealed).padStart(12)}  ${r.id}`
    );
  }
  const chronic = rows.filter(r => r.appear >= MIN && r.healed / r.appear < 0.5).sort((a, b) => a.healed / a.appear - b.healed / b.appear);
  if (chronic.length) {
    console.log('');
    console.log(`顽固判据（出现 ≥${MIN} 且 Heal@1 < 50%，共 ${chronic.length} 条）——反复提醒也没改：`);
    for (const r of chronic.slice(0, 15)) console.log(`  ${rate(r.healed, r.appear).padStart(6)}  ${String(r.appear).padStart(5)} 次  ${r.id}`);
  }
  const dead = rows.filter(r => r.appear >= MIN && r.healed / r.appear >= 0.9);
  if (dead.length) {
    console.log('');
    console.log(`一次就改对（Heal@1 ≥ 90%，共 ${dead.length} 条）：${dead.map(r => r.id).join(' ')}`);
  }
}
