// 判据冲突检测（优化计划 O16，2026-12-02）
// 只做机器能证的四类：
//   D1 条件完全相同（同一批工具、同一组条件）——重复报警，人看一条就够
//   D2 regex 包含关系（同 in、同工具集合，一条的正则字面包含另一条）——宽的那条大概率多余
//   D3 方向相反（同 in、同工具集合、pattern 一样，一个 regexHit 一个 regexMiss）——必然有一条是错的
//   D4 与 lib/paramcheck.js 影子检查重复（参数形态类条件在 paramcheck 已查一遍）
// 不做：语义矛盾（两条判据对同一事实给出相反要求）——那要人判，不进本脚本结论
// 用法：node tools/conflict.cjs [--md]
const fs = require('fs');
const path = require('path');

const BASE = path.join(__dirname, '..');
const JE = require('../engine/judge.js');
const EX = require('../engine/expand.js');

function toolsOf(r) {
  const a = r.appliesTo || {};
  const t = a.tools || (a.tool ? [a.tool] : ['*']);
  return t.slice().sort().join('|');
}

function norm(c) {
  if (!c || typeof c !== 'object') return JSON.stringify(c);
  if (Array.isArray(c)) return '[' + c.map(norm).join(',') + ']';
  const keys = Object.keys(c).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + norm(c[k])).join(',') + '}';
}

const PARAM_TYPES = new Set([
  'missingKey', 'emptyValue', 'missingAnyOf', 'wrongKey', 'extraKey', 'unknownKey', 'argSet',
  'argNotObject', 'argTypeMismatch', 'argEnumCaseMismatch', 'typeMismatch', 'inSet',
]);

function regOf(c, neg) {
  if (!c || typeof c !== 'object') return null;
  if (c.type === 'regexHit' || c.type === 'regexMiss') {
    // neg 记「这条正则是不是在 not 底下」：`not: {regexHit: '-WhatIf'}` 的意思是「没有 -WhatIf」，
    // 它跟 `regexHit: '-WhatIf'` 方向相反，两条放在一起比包含关系毫无意义（2026-12-02 首跑 17 对全是这类）。
    return { type: c.type, neg: !!neg, in: c.in || 'args.command', pattern: String(c.pattern || '') };
  }
  return null;
}

function collectRegs(c, out, neg) {
  if (!c || typeof c !== 'object') return out;
  if (Array.isArray(c.all)) c.all.forEach((x) => collectRegs(x, out, neg));
  if (Array.isArray(c.any)) c.any.forEach((x) => collectRegs(x, out, neg));
  if (c.not) collectRegs(c.not, out, !neg);
  const r = regOf(c, neg);
  if (r) out.push(r);
  return out;
}

function typesOf(c, out) {
  if (!c || typeof c !== 'object') return out;
  if (Array.isArray(c.all)) c.all.forEach((x) => typesOf(x, out));
  if (Array.isArray(c.any)) c.any.forEach((x) => typesOf(x, out));
  if (c.not) typesOf(c.not, out);
  if (c.type) out.push(c.type);
  return out;
}

const dirs = fs.readdirSync(path.join(BASE, 'rules'), { withFileTypes: true })
  .filter((d) => d.isDirectory()).map((d) => d.name)
  .filter((n) => fs.existsSync(path.join(BASE, 'rules', n, 'rules.json')))
  .map((n) => path.join(BASE, 'rules', n));
const mine = path.join(BASE, 'data', 'custom', 'mine');
if (fs.existsSync(path.join(mine, 'rules.json'))) dirs.push(mine);

const rs = JE.load(dirs, JE.ENV);
const all = EX.expandAll(rs.rules, { dir: path.join(BASE, 'lib') }).rules;

const D1 = new Map();   // 条件相同
const D2 = [];          // regex 包含
const D3 = [];          // 方向相反
const D4 = [];          // 与 paramcheck 重复

for (const r of all) {
  if (!r.condition) continue;
  const key = toolsOf(r) + ' ## ' + norm(r.condition);
  if (!D1.has(key)) D1.set(key, []);
  D1.get(key).push(r);
}

const regs = all.filter((r) => r.condition).map((r) => ({ r, regs: collectRegs(r.condition, [], false) }));
for (let i = 0; i < regs.length; i += 1) {
  for (let j = i + 1; j < regs.length; j += 1) {
    const A = regs[i], B = regs[j];
    if (toolsOf(A.r) !== toolsOf(B.r)) continue;
    for (const a of A.regs) for (const b of B.regs) {
      if (a.in !== b.in) continue;
      // 只在「同方向」下比：一条在 not 里、一条不在，包含关系会被反向解释，报了也是噪音
      if (a.neg !== b.neg) continue;
      if (a.pattern === b.pattern) {
        if (a.type !== b.type) D3.push([A.r.id, B.r.id, a.in, a.pattern]);
        continue;
      }
      // 只认同为 regexHit 的包含：regexMiss 的「包含」讲的是「没命中更宽的那条」，不构成重复
      if (a.type !== 'regexHit' || b.type !== 'regexHit') continue;
      const shortP = a.pattern.length <= b.pattern.length ? a.pattern : b.pattern;
      const longP = a.pattern.length <= b.pattern.length ? b.pattern : a.pattern;
      const shortR = a.pattern.length <= b.pattern.length ? A.r.id : B.r.id;
      const longR = a.pattern.length <= b.pattern.length ? B.r.id : A.r.id;
      if (shortP.length >= 6 && longP.indexOf(shortP) >= 0) D2.push([shortR, longR, a.in, shortP.slice(0, 60)]);
    }
  }
}

for (const r of all) {
  if (!r.condition) continue;
  const ts = typesOf(r.condition, []).filter((t) => PARAM_TYPES.has(t));
  if (ts.length) D4.push([r.id, ts.join('+')]);
}

function todayLocal() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
const TODAY = todayLocal();

// ── 输出
const dupGroups = [...D1.values()].filter((g) => g.length > 1);
const lines = [];
lines.push('# 判据冲突清单（O16，' + TODAY + '）');
lines.push('');
lines.push('装载判据 ' + all.length + ' 条（含生成器派生）。四类机器可证的冲突如下，语义矛盾不在本脚本结论里。');
lines.push('');
lines.push('## D1 条件完全相同：' + dupGroups.length + ' 组');
for (const g of dupGroups) {
  lines.push('- ' + g.map((r) => r.id).join(' ≡ ') + ' ｜ 工具 ' + toolsOf(g[0]) + ' ｜ 条件 ' + norm(g[0].condition).slice(0, 160));
}
if (!dupGroups.length) lines.push('- 无');
lines.push('');
lines.push('## D2 regex 字面包含（宽的那条可能多余）：' + D2.length + ' 对');
for (const [shortR, longR, inKey, p] of D2.slice(0, 40)) lines.push('- `' + shortR + '` ⊂ `' + longR + '` ｜ ' + inKey + ' ｜ 短式 ' + p);
if (!D2.length) lines.push('- 无');
lines.push('');
lines.push('## D3 同 in 同 pattern 但方向相反（必有一条错）：' + D3.length + ' 对');
for (const [a, b, inKey, p] of D3) lines.push('- `' + a + '` vs `' + b + '` ｜ ' + inKey + ' ｜ ' + p.slice(0, 80));
if (!D3.length) lines.push('- 无');
lines.push('');
lines.push('## D4 与 lib/paramcheck.js 影子检查重叠：' + D4.length + ' 条');
const byType = {};
for (const [, ts] of D4) byType[ts] = (byType[ts] || 0) + 1;
lines.push('- 按条件类型：' + Object.entries(byType).map(([k, v]) => k + '×' + v).join('，'));
lines.push('- paramcheck 的枚举/类型检查默认只提示不拦（lib/paramcheck.js:171-188）；这些判据在闸里再判一次是**有意重复**，不是失误，但重复的文案要合并成一句，别让同一次错报两遍。');
lines.push('- 明细（前 12 条，全量见下方「D4 全量」）：' + D4.slice(0, 12).map(([id, ts]) => id + '(' + ts + ')').join(', ') + ' …共 ' + D4.length + ' 条');
lines.push('');
lines.push('## 结论');
lines.push('- D1 有重复就先合并成一条（同条件两条判据等于一次错记两笔，Heal@1 会被稀释）；D3 必须人工裁定保留哪条；D2 只在「宽的那条从来没命中过」时才删。');
lines.push('');
lines.push('## D4 全量');
for (const [id, ts] of D4) lines.push('- ' + id + ' ｜ ' + ts);

const out = lines.join('\n') + '\n';
const outPath = path.join(BASE, '..', '..', '设计', '判据冲突清单-' + TODAY.replace(/-/g, '') + '.md');
if (process.argv.includes('--md')) {
  fs.writeFileSync(outPath, out, 'utf8');
  console.log('已写入 ' + outPath);
} else {
  console.log(out);
}
console.log('汇总：D1=' + dupGroups.length + ' 组 D2=' + D2.length + ' 对 D3=' + D3.length + ' 对 D4=' + D4.length + ' 条');
