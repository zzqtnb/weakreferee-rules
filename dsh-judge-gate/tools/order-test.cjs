#!/usr/bin/env node
/*
 * order-test.cjs —— 「拦住你的是哪一条」回归
 *
 * 背景（2026-12-01 用户实测）：一次工具调用同时踩到「提示级」和「拦下级」两条判据时，
 * 屏幕上显示的理由取的是 hits[0]（按装载顺序排），常常是那条只该提示的判据。
 * 人照着屏幕改，改的地方根本不对，重发还是被拦。
 *
 * 这个回归把两条判据故意按「提示在前、拦下在后」的顺序装进去，然后断言：
 *   1) adjudicate 认定的最重档是 block（不管装载顺序）；
 *   2) 主文案取的是拦下那条（TEST-BLOCK-01），不是提示那条；
 *   3) 提示那条进 others，仍然说得出来（一次说完，别让人改两轮）。
 *
 * 用法：node tools/order-test.cjs      末行「顺序回归通过」且 exit 0
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const SELF_DIR = path.join(__dirname, '..');
const ENGINE = path.join(SELF_DIR, 'engine');
const LIB = path.join(SELF_DIR, 'lib');

const RULES = [
  {
    id: 'TEST-WARN-01',
    title: '只该提示的一条',
    when: 'tool:pre',
    appliesTo: { tool: 'pwsh' },
    condition: { type: 'regexHit', in: 'args.command', pattern: 'Sort-Object' },
    action: 'warn',
    severity: 'C',
    message: '【提示】这条只是提醒，不该拦人',
    fix: '想改就改，不改也行',
  },
  {
    id: 'TEST-BLOCK-01',
    title: '真正该拦的一条',
    when: 'tool:pre',
    appliesTo: { tool: 'pwsh' },
    condition: { type: 'regexHit', in: 'args.command', pattern: 'Sort-Object' },
    action: 'block',
    severity: 'A',
    message: '【拦下】这条才是拦住你的规矩',
    fix: '按这条改',
  },
];

let bad = 0;
const ok = (cond, label, extra) => {
  if (cond) console.log('ok   ' + label);
  else { bad++; console.log('FAIL ' + label + (extra ? '  ← ' + extra : '')); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wr-order-'));
try {
  fs.writeFileSync(path.join(tmp, 'rules.json'), JSON.stringify(RULES, null, 2), 'utf8');

  const JE = require(path.join(ENGINE, 'judge.js'));
  const EX = require(path.join(ENGINE, 'expand.js'));
  const rs = JE.load([tmp], JE.ENV);
  const ex = EX.expandAll(rs.rules, { dir: LIB });
  const pre = ex.rules.filter((r) => (r.when || 'tool:pre') === 'tool:pre');

  ok(rs.rejected.length === 0, '两条判据装载无拒装', JSON.stringify(rs.rejected));
  ok(pre.length >= 2, '展开后可用于 tool:pre 的规则 ' + pre.length + ' 条');

  const call = { when: 'tool:pre', tool: 'pwsh', args: { command: 'Get-ChildItem | Sort-Object Name' } };
  const res = JE.judgeEx(call, pre);
  const hits = res.hits || [];
  ok(hits.length === 2, '同时命中两条（提示在前、拦下在后）', hits.map((h) => h.ruleId).join(','));

  const je = JE.judge(call, pre);
  const v = JE.adjudicate(hits);

  ok(v.action === 'block', '最重档是 block（不看装载顺序）', String(v.action));
  ok((v.hits[0] || {}).ruleId === 'TEST-BLOCK-01', '主判据是拦下那条', String((v.hits[0] || {}).ruleId));
  ok((v.notes || []).some((h) => h.ruleId === 'TEST-WARN-01'), '提示那条进了「同时命中」');

  // 模拟插件现在的取文案逻辑（index.js shadowJudge 的改法）
  const pickTop = (vv, hh) => ((vv && Array.isArray(vv.hits) && vv.hits.length) ? vv.hits : hh);
  const top = pickTop(v, hits);
  const main = (top[0] && top[0].message) || '';
  ok(/拦住你的规矩/.test(main), '主文案来自拦下那条', main);
  ok(!/只是提醒/.test(main), '主文案不是提示那条');

  // 旧口径（hits[0]）确实会取错——把差异打出来，免得以后有人改回去
  const oldMain = (hits[0] && hits[0].message) || '';
  console.log('info 旧口径会显示：' + oldMain);
  console.log('info 新口径现在显示：' + main);
  ok(/只是提醒/.test(oldMain), '旧口径确实取到了提示那条（证明这不是假想的问题）');
  if (je && je.action) ok(true, 'judge() 与 judgeEx() 同源可用（' + je.action + '）');
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 临时目录清不掉不影响结论 */ }
}

if (bad) {
  console.log('\n顺序回归失败：' + bad + ' 项');
  process.exit(1);
}
console.log('\n顺序回归通过：拦下理由来自真正拦下它的那条，其余进「同时命中」');
process.exit(0);
