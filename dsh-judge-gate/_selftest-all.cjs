// 跑全库用例：每条判据的「该拦 / 该放」用例逐条验证
// 用例自 2026-11-30 起外挂在 tests/<包>.json（判据本体不再自带 selfTest）
// 用法：node _selftest-all.cjs [id 过滤]
// 退出码：有失败、或缺用例（且未显式豁免）= 1
const fs = require('fs');
const os = require('os');
const path = require('path');
const JE = require('./engine/judge.js');
const EX = require('./engine/expand.js');

const BASE = __dirname;
const PACKS = path.join(BASE, 'rules');
const TESTS = path.join(BASE, 'tests');
const filter = process.argv[2] || null;

// 2026-12-05：用例里的路径占位符必须换成真绝对路径，否则验不了文件类条件——
//   __NEWFILE__ → 临时目录下确定不存在的文件（测「新建文件没查目录」该命中）
//   __OLDFILE__ → 仓库内确定存在且早于宿主启动的文件（测「覆盖旧文件」该放行）
// 以前这些占位符原样传给引擎，引擎 stat 一个叫 __NEWFILE__ 的相对路径 → 永远失败，
// 用例写什么、期望都恒成立，等于没验。
const CASE_NEWFILE = path.join(os.tmpdir(), 'weakjudge-case-new-' + process.pid + '.txt');
const CASE_OLDFILE = path.join(BASE, 'package.json');
function substArgs(v) {
  if (typeof v === 'string') return v.split('__NEWFILE__').join(CASE_NEWFILE).split('__OLDFILE__').join(CASE_OLDFILE);
  if (Array.isArray(v)) return v.map(substArgs);
  if (v && typeof v === 'object') { const r = {}; for (const k of Object.keys(v)) r[k] = substArgs(v[k]); return r; }
  return v;
}
// 2026-12-03 二期：带 open 的判据会真的往账本里写。用例必须写进临时目录，
// 否则跑一次自测就往 data/账本.jsonl 里灌几百条「开口」——那就是假账。
const LEDGER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'weakjudge-selftest-ledger-'));
// 2026-12-05：这条必须在这里就设，不能等循环里那句——第一次跑（或换机器后第一次）会有一条用例
// 在 env 还没设时挂账，于是写进真账本 data\账本.jsonl。实测：清空真账本后连跑，第一次多 6 行，
// 第二三次不再涨；宿主的 19 条 session=unknown 死账里就混着这种自测产物。
process.env.DSH_JUDGE_PROMISE_LEDGER = path.join(LEDGER_DIR, 'selftest-ledger.jsonl');
const wantOf = (c) => {
  const e = c && c.expect;
  if (e && typeof e === 'object') return (e.hit === false || e.hit === undefined) ? 'pass' : 'hit';
  return (e || 'pass') === 'pass' ? 'pass' : 'hit';
};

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
  .filter((r) => ['tool:pre', 'reply', 'tool:post', 'turn:end', 'fs/write-intent', 'fs/edit-intent'].includes(r.when || 'tool:pre'));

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
    const call = { when: r.when || 'tool:pre', tool: c.tool || at, args: substArgs(c.args || {}) };
    if (Array.isArray(c.history)) call.history = c.history;
    // 带 history 的用例按「那次调用自己的时钟」判：否则写死的时间戳会随今天推移滑出窗口，用例集体腐烂
    if (Array.isArray(c.history) && c.history.length && typeof c.at !== 'number') {
      const last = Math.max(...c.history.map((h) => Number(h.at) || 0));
      if (last > 0) call.at = last + 30000;
    }
    if (typeof c.at === 'number') call.at = c.at;
    if (c.replyText !== undefined) call.replyText = c.replyText;
    // 2026-12-04：回复级判据要看「用户上一句说了什么」（如接活整批与否），用例里给 userText 才验得动
    if (c.userText !== undefined) call.userText = c.userText;
    // syncState 类判据读的是盘面，用例要能分别验「一致 / 不一致」：
    // 用例里给 syncState: "same"|"diverged" 就在本条用例期间覆盖
    const prevSync = process.env.WEAKJUDGE_SYNC_STATE;
    const baseLedger = process.env.DSH_JUDGE_PROMISE_LEDGER;
    if (c.syncState) process.env.WEAKJUDGE_SYNC_STATE = String(c.syncState);
    // tool:post 用例外：结果正文与结果对象（isError 等），缺这两个字段的 post 判据恒不命中
    if (c.resultText !== undefined) call.resultText = c.resultText;
    if (c.result !== undefined) call.result = c.result;
    // 2026-12-03 一期：回复级判据要回看「上一次工具结果」，用例里给 lastResult 才验得动
    if (c.lastResult !== undefined) call.lastResult = c.lastResult;
    // 2026-12-03 五期：回复级判据的证据池（本轮更早结果的拼接文本），用例要能验「数字来自本轮」的放行分支
    if (c.turnEvidence !== undefined) call.turnEvidence = c.turnEvidence;
    if (c.turnTools !== undefined) call.turnTools = c.turnTools;
    // 2026-12-03 二期：断言挂账/结算的用例要一个确定的会话与轮号，账本也要写到临时文件
    const needPromise = c.expectOpen !== undefined || c.expectSettle !== undefined;
    const session = 'selftest';
    const turn = Number.isInteger(c.turn) ? c.turn : 1;
    if (needPromise) {
      process.env.DSH_JUDGE_PROMISE_LEDGER = path.join(LEDGER_DIR, `${r.id}-${total}.jsonl`);
      call.session = session;
      call.turn = turn;
    }
    // 2026-12-05 第二处：用例之间的账本环境不能串——上一条用例塞的 seed 账本会让本条误命中。
    if (!c.seedPromise && !needPromise && c.expectOpen === undefined && c.expectSettle === undefined) {
      if (baseLedger === undefined) delete process.env.DSH_JUDGE_PROMISE_LEDGER;
      else process.env.DSH_JUDGE_PROMISE_LEDGER = baseLedger;
    }
    // 2026-12-05：读承诺账本的判据（hasOpenPromise）要能验「账上挂着旧待办」这一面。
    //   用例给 seedPromise:{agoMs, ruleId?} 就先往本条用例的临时账本里塞一笔 open 并按 agoMs 回拨时间。
    if (c.noPromiseFile) {
      // 用例要验「账上没有未结待办」这一面：给一个空账本，别让同批其它用例挂的账串进来
      const emptyFile = path.join(LEDGER_DIR, `${r.id}-${total}-empty.jsonl`);
      process.env.DSH_JUDGE_PROMISE_LEDGER = emptyFile;
      call.session = session;
      call.turn = turn;
    }
    if (c.seedPromise) {
      const seedFile = path.join(LEDGER_DIR, `${r.id}-${total}-seed.jsonl`);
      process.env.DSH_JUDGE_PROMISE_LEDGER = seedFile;
      call.session = session;
      call.turn = turn;
      JE.promiseLedger.open(c.seedPromise.ruleId || 'SEED-PROMISE-01', { session, turn }, c.seedPromise.text || 'seed', { file: seedFile });
      const ago = Number(c.seedPromise.agoMs) || 0;
      if (ago > 0) {
        const atOld = Date.now() - ago;
        const rows = fs.readFileSync(seedFile, 'utf8').split('\n').filter((x) => x.trim()).map((x) => {
          const o = JSON.parse(x);
          o.at = atOld;
          return JSON.stringify(o);
        });
        fs.writeFileSync(seedFile, rows.join('\n') + '\n', 'utf8');
      }
    }
    const hits = JE.judgeEx(call, [r]).hits;
    JE.resetHistory();   // 每条用例独立判，别让上一条用例的调用污染本条的历史窗口
    if (c.syncState) {
      if (prevSync === undefined) delete process.env.WEAKJUDGE_SYNC_STATE;
      else process.env.WEAKJUDGE_SYNC_STATE = prevSync;
    }
    // expect 只断言拦不拦，不绑档位（action 调档不该让用例变红）
    const got = hits.length ? 'hit' : 'pass';
    const want = wantOf(c);
    const problems = [];
    // turn:end 判据没有 condition，它的用例只验证结算，不验证「该拦/该放」
    if ((r.when || 'tool:pre') !== 'turn:end' && got !== want) problems.push(`期望 ${want} 实际 ${got}`);
    // ── 承诺账本断言（2026-12-03 二期）──
    //   expectOpen   { action? }   命中后必须挂上一笔账，动作档位对得上
    //   expectSettle { state, action? } 把这笔账放到下一轮 turn:end 跑，断言结算/过期结果
    if (c.expectOpen !== undefined && c.expectOpen !== false) {
      const h = hits[0];
      if (!h || !h.promiseId) problems.push('expectOpen：命中但没挂账（promiseId 缺失）');
      else if (c.expectOpen.action && h.action !== c.expectOpen.action) {
        problems.push(`expectOpen.action 期望 ${c.expectOpen.action} 实际 ${h.action}`);
      }
      const rec = JE.promiseLedger.listOpen(session).find((x) => x.ruleId === r.id);
      if (!rec) problems.push('expectOpen：账本里查不到这笔账');
    }
    if (c.expectSettle !== undefined) {
      const es = c.expectSettle;
      if (!r.settle) {
        problems.push('expectSettle：这条判据没有 settle 字段');
      } else {
        const e5 = JE.judgeEx({ when: 'turn:end', session, turn: turn + 1,
          replyText: c.settleReply || '', userText: c.settleUser || '' }, [r]);
        const all = [...JE.promiseLedger.fold(process.env.DSH_JUDGE_PROMISE_LEDGER).values()]
          .filter((x) => x.ruleId === r.id);
        const acc = all[all.length - 1];
        if (!acc) problems.push('expectSettle：账本里没有这条账');
        else if (acc.state !== es.state) problems.push(`expectSettle.state 期望 ${es.state} 实际 ${acc.state}`);
        const hitCount = ((e5 && e5.hits) || []).length;
        if (es.state === 'expired') {
          if (hitCount !== 1) problems.push(`expectSettle：轮末应报 1 次过期，实际 ${hitCount}`);
          const h5 = ((e5 && e5.hits) || [])[0];
          if (h5 && es.action && h5.action !== es.action) problems.push(`expectSettle.action 期望 ${es.action} 实际 ${h5.action}`);
        } else if (hitCount !== 0) {
          problems.push(`expectSettle：已结算不该再报，实际报 ${hitCount} 次`);
        }
      }
    }
    if (!problems.length) { pass++; continue; }
    fail++;
    fails.push(`${r.id} ${problems.join('；')} | ${c.tool || '-'} ${JSON.stringify(c.args)}`);
  }
}

console.log(`用例 ${total}｜通过 ${pass}｜失败 ${fail}｜需真实文件跳过 ${skipped}｜显式豁免 ${exempt}｜缺用例 ${missing.length}`);
console.log(`账本（用例写这里，不碰 data/账本.jsonl）：${LEDGER_DIR}`);
if (dup.length) console.log('⚠ 重复定义用例的 id：' + dup.join(', '));
if (missing.length) { console.log('--- 缺用例（无 tests 条目、也未标 testsExempt）---'); missing.forEach((m) => console.log('  ' + m)); }
if (fails.length) { console.log('--- 失败明细 ---'); fails.forEach((f) => console.log(f)); }
process.exit((fail || missing.length) ? 1 : 0);
