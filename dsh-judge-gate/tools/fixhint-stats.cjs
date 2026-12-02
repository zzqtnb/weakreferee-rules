// O10 验收：结构化修法 hint 的实测与覆盖率（2026-12-02）
// 两件事：
//   1) 三条真调用打进去，看 hint 的四段是不是齐的、值对不对（这是「改造后模型拿到的修法」）
//   2) 全部手写判据里，有多少条能自动出「字段 + 期望」——出不了的是哪些类型，列出来
// 用法：node tools/fixhint-stats.cjs [--md]
const fs = require('fs');
const path = require('path');
const JE = require('../engine/judge.js');
const EX = require('../engine/expand.js');

const BASE = path.join(__dirname, '..');
const dirs = fs.readdirSync(path.join(BASE, 'rules'), { withFileTypes: true })
  .filter((d) => d.isDirectory()).map((d) => d.name)
  .filter((n) => fs.existsSync(path.join(BASE, 'rules', n, 'rules.json')))
  .map((n) => path.join(BASE, 'rules', n));
const mine = path.join(BASE, 'data', 'custom', 'mine');
if (fs.existsSync(path.join(mine, 'rules.json'))) dirs.push(mine);
const raw = JE.load(dirs, JE.ENV).rules;
const pre = EX.expandAll(raw, { dir: path.join(BASE, 'lib') }).rules.filter((r) => (r.when || 'tool:pre') === 'tool:pre');

// 与 judge.js 里 condLeaf 同规则：找第一个带 type 的叶子
function leaf(c) {
  if (!c || typeof c !== 'object') return null;
  if (Array.isArray(c.all)) { for (const x of c.all) { const l = leaf(x); if (l) return l; } return null; }
  if (Array.isArray(c.any)) { for (const x of c.any) { const l = leaf(x); if (l) return l; } return null; }
  if (c.not) return leaf(c.not);
  return c.type ? c : null;
}
const STATIC_EXPECT = new Set(['numericRange', 'inSet', 'missingKey', 'emptyValue', 'typeMismatch', 'argTypeMismatch', 'argEnumCaseMismatch', 'unknownKey', 'extraKey', 'wrongKey', 'regexHit', 'regexMiss', 'fpRepeat']);

function pickRule(id) { return raw.filter((r) => r.id === id); }

function main() {
  const L = [];
  L.push('# 结构化修法（O10）实测与覆盖率（' + new Date().toLocaleDateString('zh-CN') + '）');
  L.push('');
  L.push('## 一、三条真调用看 hint');
  const cases = [
    { name: '数值越界', id: 'CORE-TIMEOUT-RANGE-01', call: { tool: 'pwsh', args: { command: 'echo hi', timeoutMs: 200 } } },
    { name: '枚举写错词', id: 'CORE-ARG-ENUM-SET-01', call: { tool: 'automation_create', args: { kind: 'everyday', name: '测试' } } },
    { name: '缺编号', id: 'HOST-MUTATE-NO-ID-01', call: { tool: 'memory_update', args: { content: 'x' } } },
    { name: '类型不对（按契约扫）', id: 'CORE-ARGTYPE-01', call: { tool: 'pwsh', args: { command: 123 } } }
  ];
  for (const c of cases) {
    const rs = pickRule(c.id);
    if (!rs.length) { L.push('- ' + c.name + '：没找到判据 ' + c.id); continue; }
    const res = JE.judgeEx(c.call, rs);
    const hit = res.hits.find((h) => h.ruleId === c.id);
    if (!hit) { L.push('- ' + c.name + '（' + c.id + '）：这次没命中，检查调用样例'); continue; }
    L.push('- ' + c.name + '｜' + c.id + '｜' + hit.action);
    L.push('  - 字段：' + (hit.hint.field || '(空)') + '｜应为：' + (hit.hint.expected || '(空)')
      + '｜实际：' + hit.hint.actual + (hit.hint.example ? '｜例：' + hit.hint.example : ''));
  }

  L.push('');
  L.push('## 二、覆盖率（' + pre.length + ' 条 tool:pre 判据）');
  let fieldOk = 0; let expectOk = 0; let noLeaf = 0;
  const bad = [];
  for (const r of pre) {
    const lf = leaf(r.condition);
    if (!lf) { noLeaf += 1; bad.push(r.id + '（条件里没有叶子）'); continue; }
    const rawField = lf.spec || lf.in || lf.key
      || (Array.isArray(lf.keys) ? lf.keys.join(',') : '')
      || (Array.isArray(lf.paths) ? lf.paths.join(',') : '')
      || (Array.isArray(lf.names) ? lf.names.join(',') : '');
    if (rawField) fieldOk += 1; else bad.push(r.id + '（' + lf.type + ' 无字段名）');
    if (STATIC_EXPECT.has(lf.type)) expectOk += 1;
  }
  L.push('- 字段名可算：' + fieldOk + '/' + pre.length + '（' + (100 * fieldOk / pre.length).toFixed(1) + '%）');
  L.push('- 期望值可写：' + expectOk + '/' + pre.length + '（' + (100 * expectOk / pre.length).toFixed(1) + '%）');
  L.push('- 条件里连叶子都找不到：' + noLeaf + ' 条');
  if (bad.length) L.push('- 出不全的明细（前 20）：' + bad.slice(0, 20).join('；'));
  L.push('');
  L.push('## 三、怎么算「改造后修法更省」');
  L.push('- 改造前：模型只拿到 fix 散文，得自己从 message 里抠字段名，改不对再撞一次闸（账本里 PARAM-MISSING 连着 4 次同秒命中就是这个形态）。');
  L.push('- 改造后：hit.hint 直接给字段、应为、实际，复述一句就能改；验收看「同一判据连撞次数」是否下降——后续按账本同秒同判据计数做回归。');
  const out = L.join('\n') + '\n';
  console.log(out);
  if (process.argv.includes('--md')) {
    const fp = path.join(BASE, '..', '..', '设计', '结构化修法-20261202.md');
    fs.writeFileSync(fp, out, 'utf8');
    console.log('已写入 ' + fp);
  }
}
main();
