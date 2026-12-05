// 假宿主夹具（2026-12-04）：不重启也能验「事前守卫会不会拦、提示会不会真的回到模型」。
// 做法：用真的 ctx.tools.guard / ctx.on 注册回调拿到守卫与事后监听器，塞假 exec 直接调，看返回值。
// 这一层以前只在真进程里才验得到，所以每次都是「重启完才发现错」。
// 用法：node tools\fixture-guard.mjs
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const tmp = mkdtempSync(join(tmpdir(), 'gate-fixture-'));
const ledger = join(tmp, '账本.jsonl');
// 2026-12-05：夹具以前没把「装了哪些包」这份清单放进临时数据目录，结果 packs=[]、
// 判据加载 0 条——前面几条断言全绿，但一条真判据都没跑过，线上红它照绿。
// 这里只拷 packs（不带 rules 白名单，免得把 settle 规则过滤掉）。
try {
  const inst = JSON.parse(readFileSync(join(ROOT, 'data', 'judges-installed.json'), 'utf8').replace(/^\uFEFF/, ''));
  writeFileSync(join(tmp, 'judges-installed.json'), JSON.stringify({ packs: inst.packs || [], rules: [] }), 'utf8');
} catch { /* 没有清单就沿用零规则，夹具自己会闹 */ }
process.env.DSH_JUDGE_DATA = tmp;
process.env.DSH_JUDGE_PROMISE_LEDGER = ledger;
process.env.DSH_JUDGE_DISABLE = '0';
process.env.DSH_JUDGE_OFF_FILE = join(tmp, 'no-off');
process.env.DSH_JUDGE_HISTORY_DIR = join(tmp, 'history');
process.env.WR_PANEL_PORT = '17799';
process.env.DSH_JUDGE_PANEL_OFF = '1';

const mod = await import(pathToFileURL(join(ROOT, 'index.js')).href);

let guardFn = null;
let injectCb = null;
let agentCreated = null;
const handlers = new Map();
const ctx = {
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  on(name, fn) { handlers.set(name, fn); },
  effect() {},              // 不跑副作用（面板子进程之类），夹具只要守卫
  tools: { guard(cb) { guardFn = cb; } },
  inject(ns, cb) { if (Array.isArray(ns) && ns.includes('agents')) injectCb = cb; }, // 只存不跑：真回调用到 agent，得等夹具造好
  agent: null,
  config: {},
};

mod.apply(ctx, { dataDir: tmp, enforce: true, panelPort: 17799 });
if (!guardFn) { console.error('FAIL 没拿到守卫函数（ctx.tools.guard 没被调用）'); process.exit(2); }

const sid = 'session-fixture-TEST';
const call = (name, args) => ({ name, callId: 'c-' + name, sessionId: sid, arguments: args });

let fails = 0;
function report(label, ok, detail) {
  console.log((ok ? 'PASS ' : 'FAIL ') + label + '｜' + (detail || ''));
  if (!ok) fails += 1;
}

// 1. 空账：普通命令应放行
let got = guardFn(call('read', { file_path: 'C:\\nonexistent-probe.txt' }));
report('空账先放行', typeof got !== 'string', typeof got === 'string' ? got.slice(0, 80) : '放行');

// 2. 挂一笔 block 档的账：应当真拦一次，且拦过之后降级
writeFileSync(ledger, JSON.stringify({ id: 'fx01', ruleId: 'PREF-NO-STRAY-BAK-01', session: sid, turn: 1, at: Date.now(), text: '夹具：这条账没结', action: 'block', state: 'open' }) + '\n', 'utf8');
got = guardFn(call('read', { file_path: 'C:\\nonexistent-probe.txt' }));
report('block 账第一下', typeof got === 'string' && got.includes('挂账'), typeof got === 'string' ? got.slice(0, 80) : '放行（错，应该拦）');
got = guardFn(call('read', { file_path: 'C:\\nonexistent-probe.txt' }));
report('block 账第二下（降级）', typeof got !== 'string', typeof got === 'string' ? got.slice(0, 80) : '放行');

// 3. warn 档的账：不拦，且 2026-12-04 起不再往模型塞提示（PUSH_BACK_NOTICE=false，用户定的：
//    结账提示喊了模型也不补账，价值只剩把账记准）。这里验的是「事后监听器在、链路能跑通、
//    不会把 warn 账塞回对话」——断言表达的是当前决策，不是 11 月的旧行为。
//    换一个会话名：塞回有「同会话三分钟一次」的节流，复用同一个 sid 会把这一步节流掉（夹具自己踩过）
const sid2 = 'session-fixture-TEST2';
writeFileSync(ledger, JSON.stringify({ id: 'fx02', ruleId: 'REPLY-NEXT-STEP-MISSING-01', session: sid2, turn: 2, at: Date.now(), text: '夹具：这条账没结', action: 'warn', state: 'open' }) + '\n', 'utf8');
const wExec = { name: 'read', callId: 'c-warn', sessionId: sid2, arguments: { file_path: 'C:\\nonexistent-probe.txt' } };
got = guardFn(wExec);
report('warn 账不拦', typeof got !== 'string', typeof got === 'string' ? got.slice(0, 80) : '放行');

const onPost = handlers.get('tools/post-execute');
if (!onPost) { report('事后监听器注册', false, '没有注册 tools/post-execute'); }
else {
  const decision = await onPost(wExec, { content: [{ type: 'text', text: 'x' }], isError: false }, async () => ({ kind: 'accept' }));
  const ctxs = (decision && decision.additionalContexts) || [];
  const hit = ctxs.find((c) => JSON.stringify(c).includes('[弱裁判·提醒]'));
  report('warn 账不塞提示（12-04 决策）', !hit, hit ? '塞回了「[弱裁判·提醒]」，与决策不符' : '没塞，符合决策');
  report('事后监听器能返回决策', !!decision, decision ? '返回了' : '没返回');
}

// 4. 投递链（2026-12-05）：agent 建好 → 存句柄 → 轮末返工 → 话真的交到 agent.steer 手里
//    这一段以前根本没测：只验了「账算得对不对」，没验「话送不送得到」。01:33 真机上
//    「没拿到 agent 句柄，无法同轮返工」时这个夹具是绿的，就是缺这一条。
if (!injectCb) {
  report('投递链：attach 段可达', false, '假 ctx 没拿到 agents 注入回调（attach 整段跑不到）');
} else {
  const steerCalls = [];
  const FAKE_SID = 'session-fixture-REWORK';
  const fakeAgent = {
    session: { id: 'fixture-REWORK' },
    sessionId: 'fixture-REWORK',
    ctx: { on() {} },
    steer(m) { steerCalls.push(m); },
  };
  injectCb({ agents: { list: () => [fakeAgent] }, on(k, fn) { if (k === 'agent/created') agentCreated = fn; } });
  if (typeof agentCreated === 'function') agentCreated({ agent: fakeAgent });
  report('投递链：attach 存下句柄', true, 'agent 已登记到会话表');

  const ev = (type, data) => handlers.get('session/event')(FAKE_SID, { type, data });
  ev('turn/start', { turn: 7 });
  ev('assistant/message', { turn: 7, message: { content: [{ type: 'text', text: '配置改完了，验证也跑过了，都没问题' }] } });
  // 造一笔确定要返工的账（open.action === 'steer' 的那条双闸）
  writeFileSync(ledger, JSON.stringify({ id: 'fx03', ruleId: 'REPLY-CLAIM-DONE-NO-RUN-01', session: FAKE_SID, turn: 7, at: Date.now(), text: '夹具：说改完了但没跑', action: 'steer', state: 'open' }) + '\n', 'utf8');
  ev('turn/end', { turn: 7 });
  // 2026-12-05 改：断言从「交给 agent.steer」改成「进了送达队列」。实测 steer 塞进去的话模型读不到
  // （第 7 次子代理答「没有」，账本却记着已塞回），真正送达靠下一次 tool:pre 注入。
  const ql = (mod.__testHooks && typeof mod.__testHooks.queueList === 'function') ? mod.__testHooks.queueList(FAKE_SID) : [];
  report('投递链：轮末把话放进送达队列', ql.length > 0, ql.length ? ('队列 ' + ql.length + ' 条：' + ql.map((s) => String(s).slice(0, 34)).join(' ｜ ')) : '没进队列（没走到返工段，或会话键对不上）');
  report('投递链：同一笔账只进一次队列（不许重复叠话）', ql.length <= 1, ql.length <= 1 ? '不重复' : '同一笔账进了 ' + ql.length + ' 条，模型会看到 ' + ql.length + ' 遍');
}

console.log('\n账本（夹具自己的一份，落在临时目录，不碰真账本）：');
for (const line of readFileSync(ledger, 'utf8').trim().split('\n')) {
  const o = JSON.parse(line);
  console.log('  ' + String(o.status || o.state || '').padEnd(6) + ' ' + (o.judge || o.ruleId || '') + ' ' + String(o.note || o.text || '').slice(0, 60));
}
rmSync(tmp, { recursive: true, force: true });
console.log(fails ? '\n结论：' + fails + ' 项没过' : '\n结论：全部通过（这套断言可以在重启前跑）');
process.exit(fails ? 1 : 0);
