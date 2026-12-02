// 跑全库用例：每条判据的「该拦 / 该放」用例逐条验证
// 用例自 2026-11-30 起外挂在 tests/<包>.json（判据本体不再自带 selfTest）
// 用法：node _selftest-all.cjs [id 过滤]
// 退出码：有失败、或缺用例（且未显式豁免）= 1
const fs = require('fs');
const path = require('path');
const JE = require('./engine/judge.js');
const EX = require('./engine/expand.js');

const BASE = __dirname;
const PACKS = path.join(BASE, 'rules');
const TESTS = path.join(BASE, 'tests');
const filter = process.argv[2] || null;

const dirs = fs.readdirSync(PACKS, { withFileTypes: true })
  .filter((d) => d.isDirectory()).map((d) => d.name)
  .filter((n) => fs.existsSync(path.join(PACKS, n, 'rules.json')))
  .map((n) => path.join(PACKS, n))
  .concat([path.join(BASE, 'data', 'custom', 'mine')])
  .filter((p) => fs.existsSync(path.join(p, 'rules.json')));

// 用例库：id -> cases[]，同时记 needFs 与 note
const CASES = {}, NEEDFS = new Set(), dup = [];
if (fs.existsSync(TESTS)) {
  for (const f of fs.readdirSync(TESTS).filter((n) => n.endsWith('.json'))) {
    const t = JSON.parse(fs.readFileSync(path.join(TESTS, f), 'utf8'));
    for (const [id, cases] of Object.entries(t.cases || {})) {
      if (CASES[id]) dup.push(id);
      CASES[id] = cases;
    }
    for (const id of t.needFs || []) NEEDFS.add(id);
  }
}

const rs = JE.load(dirs, JE.ENV);
const declared = new Set(rs.rules.map((r) => r.id));   // 手写判据；generator 展开出来的派生规则不在其内
const pre = EX.expandAll(rs.rules, { dir: path.join(BASE, 'lib') }).rules
  // 2026-12-02 批次六：reply 阶段判据（when:"reply"）也要跑用例，不能只跑 tool:pre
  // 2026-12-02 tool:post：结果面判据（when:"tool:post"）同理，漏了这里新用例一条不跑、还报 exit 0
  .filter((r) => ['tool:pre', 'reply', 'tool:post'].includes(r.when || 'tool:pre'));

let total = 0, pass = 0, fail = 0, skipped = 0, exempt = 0;
const fails = [], missing = [];

// 先核「每条手写判据都得有用例」——展开出来的 PARAM-MISSING:<tool> 这类不要求
for (const r of rs.rules) {
  if (filter && !String(r.id).includes(filter)) continue;
  if (!CASES[r.id] || !CASES[r.id].length) {
    if (r.testsExempt) { exempt++; continue; }
    missing.push(r.id);
  }
}

for (const r of pre) {
  if (filter && !String(r.id).includes(filter)) continue;
  if (!declared.has(r.id)) continue;        // 派生规则：没有也不该有独立用例
  const cases = CASES[r.id];
  if (!cases || !cases.length) continue;    // 已在上面记入 missing
  if (NEEDFS.has(r.id)) { skipped++; continue; }   // 需要真实文件的用例走 _selftest-anchor.cjs
  // 声明了 needs 又没在用例里给 history 的，这个跑法验不了（judgeEx 会判「跳过」而不是放行）
  if (Array.isArray(r.needs) && r.needs.length && !cases.some((c) => Array.isArray(c.history))) {
    skipped++; continue;
  }
  for (const c of cases) {
    total++;
    const at = (r.appliesTo && (r.appliesTo.tool || (Array.isArray(r.appliesTo.tools) && r.appliesTo.tools[0]))) || '*';
    const call = { when: r.when || 'tool:pre', tool: c.tool || at, args: c.args || {} };
    if (Array.isArray(c.history)) call.history = c.history;
    // 带 history 的用例按「那次调用自己的时钟」判：否则写死的时间戳会随今天推移滑出窗口，用例集体腐烂
    if (Array.isArray(c.history) && c.history.length && typeof c.at !== 'number') {
      const last = Math.max(...c.history.map((h) => Number(h.at) || 0));
      if (last > 0) call.at = last + 30000;
    }
    if (typeof c.at === 'number') call.at = c.at;
    if (c.replyText !== undefined) call.replyText = c.replyText;
    // syncState 类判据读的是盘面，用例要能分别验「一致 / 不一致」：
    // 用例里给 syncState: "same"|"diverged" 就在本条用例期间覆盖
    const prevSync = process.env.WEAKJUDGE_SYNC_STATE;
    if (c.syncState) process.env.WEAKJUDGE_SYNC_STATE = String(c.syncState);
    // tool:post 用例外：结果正文与结果对象（isError 等），缺这两个字段的 post 判据恒不命中
    if (c.resultText !== undefined) call.resultText = c.resultText;
    if (c.result !== undefined) call.result = c.result;
    const hits = JE.judgeEx(call, [r]).hits;
    JE.resetHistory();   // 每条用例独立判，别让上一条用例的调用污染本条的历史窗口
    if (c.syncState) {
      if (prevSync === undefined) delete process.env.WEAKJUDGE_SYNC_STATE;
      else process.env.WEAKJUDGE_SYNC_STATE = prevSync;
    }
    // expect 只断言拦不拦，不绑档位（action 调档不该让用例变红）
    const got = hits.length ? 'hit' : 'pass';
    const want = (c.expect || 'pass') === 'pass' ? 'pass' : 'hit';
    if (got === want) { pass++; continue; }
    fail++;
    fails.push(`${r.id} 期望 ${want} 实际 ${got} | ${c.tool || '-'} ${JSON.stringify(c.args)}`);
  }
}

console.log(`用例 ${total}｜通过 ${pass}｜失败 ${fail}｜需真实文件跳过 ${skipped}｜显式豁免 ${exempt}｜缺用例 ${missing.length}`);
if (dup.length) console.log('⚠ 重复定义用例的 id：' + dup.join(', '));
if (missing.length) { console.log('--- 缺用例（无 tests 条目、也未标 testsExempt）---'); missing.forEach((m) => console.log('  ' + m)); }
if (fails.length) { console.log('--- 失败明细 ---'); fails.forEach((f) => console.log(f)); }
process.exit((fail || missing.length) ? 1 : 0);
