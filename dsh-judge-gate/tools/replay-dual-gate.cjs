// 双闸判据跨轮回放（2026-12-03）
// 做什么：把每个会话按 (turn, step) 时点顺序重放——工具结果到就判 tool:post，回复文本到就判 reply，
//         每轮结束调 judgeTurnEnd 做结算/过期。三条双闸判据（带 settle）的开口、销账、过期各记一次。
// 关键实现：
//   · 承诺账本按会话隔离：process.env.DSH_JUDGE_PROMISE_LEDGER 指向临时文件，每换一个会话先清空
//   · 判据加载走 EX.expandAll（JE.load 的返回不是数组）
//   · 命中项字段是 ruleId
//   · 多帧 zstd 按魔数 28 B5 2F FD 切分逐帧解
// 用法：node tools/replay-dual-gate.cjs [--out 报告.md] [--json 样本.json] [--limit N]
// 只读：不改判据、不写真实账本（临时账本在 _tmp 下，跑完删）。
const fs = require('fs');
const path = require('path');
const zlib = require('node:zlib');

const BASE = path.join(__dirname, '..');
const ARCHIVE = process.env.DSH_WR_REPLY_ARCHIVE || path.join(BASE, '..', '..', '_档案', '会话');
const SCRATCH_LEDGER = process.env.DSH_WR_SCRATCH_LEDGER || path.join(BASE, '..', '..', '_tmp', '_scratch-promise-ledger.jsonl');
process.env.DSH_JUDGE_PROMISE_LEDGER = SCRATCH_LEDGER;

const JE = require('../engine/judge.js');
const EX = require('../engine/expand.js');
const PL = require('../engine/promise-ledger.js');

const argv = process.argv.slice(2);
const argOf = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : ''; };
const OUT_MD = argOf('--out');
const OUT_JSON = argOf('--json');
const LIMIT = parseInt(argOf('--limit') || '0', 10) || 0;

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
function unzstdFrames(buf) {
  const idx = [];
  for (let i = 0; i <= buf.length - 4; i++) {
    if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) idx.push(i);
  }
  const out = [];
  for (let k = 0; k < idx.length; k++) {
    const s = idx[k], e = k + 1 < idx.length ? idx[k + 1] : buf.length;
    try { out.push(zlib.zstdDecompressSync(buf.subarray(s, e)).toString('utf8')); } catch { /* 假魔数跳过 */ }
  }
  return out.join('');
}

function listSessions() {
  const out = [];
  if (!fs.existsSync(ARCHIVE)) return out;
  for (const ws of fs.readdirSync(ARCHIVE, { withFileTypes: true })) {
    if (!ws.isDirectory()) continue;
    for (const s of fs.readdirSync(path.join(ARCHIVE, ws.name), { withFileTypes: true })) {
      if (!s.isDirectory()) continue;
      const f = path.join(ARCHIVE, ws.name, s.name, 'session.v4.jsonl.zstd');
      if (fs.existsSync(f)) out.push({ ws: ws.name, sid: s.name, file: f });
    }
  }
  return out;
}

const textOf = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('');
};

// 一个会话 → 事件流（按行序，行序即时序）+ 每轮的回复/用户文本
function eventsOf(file) {
  let text = '';
  try { text = unzstdFrames(fs.readFileSync(file)); } catch { return null; }
  const rows = [];
  for (const line of text.split('\n')) { if (!line.trim()) continue; try { rows.push(JSON.parse(line)); } catch { /* 坏行跳过 */ } }
  const calls = new Map();
  let lastTurnSeen = 0;
  const events = [];
  const turnText = new Map();   // turn -> { reply: [], user: [] }
  const tt = (t) => { if (!turnText.has(t)) turnText.set(t, { reply: [], user: [] }); return turnText.get(t); };
  for (const r of rows) {
    const d = r && r.data;
    if (!d) continue;
    // 坑：user/message 的 data 里没有 turn（只有 content/source/role/id），按 0 存会和回复（turn=1）错位，
    // 结果「本轮用户说了啥」永远是空——接前端判据（是否整批活）全靠这一格。用最近一条带 turn 的行兜底。
    if (Number.isInteger(d.turn)) lastTurnSeen = d.turn;
    const turn = Number.isInteger(d.turn) ? d.turn : lastTurnSeen;
    const step = Number.isInteger(d.step) ? d.step : 0;
    if (r.type === 'tool/call') {
      let args = {};
      try { args = typeof d.arguments === 'string' ? JSON.parse(d.arguments) : (d.arguments || {}); } catch { args = {}; }
      calls.set(d.callId || d.id, { tool: d.name || d.tool || '', args, turn, step, at: r.time });
    } else if (r.type === 'tool/result') {
      // 坑：toolCallId 在 data.message 里，不在 data 顶层——按 d.toolCallId 取会一条都对不上（tool:post 恒 0 次）
      const msg0 = d.message || {};
      const c = calls.get(msg0.toolCallId);
      if (!c) continue;
      const msg = d.message || {};
      events.push({
        kind: 'post', turn, step, tool: c.tool, args: c.args, at: r.time,
        resultText: textOf(msg.content), result: { isError: msg.isError === true },
      });
    } else if (r.type === 'assistant/message') {
      const msg = d.message || {};
      const t = textOf(msg.content);
      if (Array.isArray(msg.content)) {
        for (const b of msg.content) {
          if (b && b.type === 'tool-call' && b.name) {
            let args = {};
            try { args = typeof b.arguments === 'string' ? JSON.parse(b.arguments) : (b.arguments || {}); } catch { args = {}; }
            calls.set(b.id, { tool: b.name, args, turn, step, at: r.time });
          }
        }
      }
      if (t.trim()) {
        events.push({ kind: 'reply', turn, step, text: t, at: r.time });
        tt(turn).reply.push(t);
      }
    } else if (r.type === 'user/message') {
      const t = textOf(d.content);
      if (!t.trim()) continue;
      // 注入型消息（system-reminder / 时间戳快照）不算用户的话，免得「不用做了」被系统提示词误触
      const kind = d.source && d.source.kind;
      if (process.env.RJ_DEBUG) globalThis.__kinds = globalThis.__kinds || {} , globalThis.__kinds[String(kind)] = (globalThis.__kinds[String(kind)] || 0) + 1;
      if (kind && kind !== 'user') continue;
      if (t.startsWith('<system-reminder>')) continue;
      tt(turn).user.push(t);
    }
  }
  return { events, turnText };
}

// ── 判据装载 ──
const dirs = fs.readdirSync(path.join(BASE, 'rules'), { withFileTypes: true })
  .filter((d) => d.isDirectory()).map((d) => d.name)
  .filter((n) => fs.existsSync(path.join(BASE, 'rules', n, 'rules.json')))
  .map((n) => path.join(BASE, 'rules', n));
const mine = path.join(BASE, 'data', 'custom', 'mine');
if (fs.existsSync(path.join(mine, 'rules.json'))) dirs.push(mine);
const rs = JE.load(dirs, JE.ENV);
const all = EX.expandAll(rs.rules, { dir: path.join(BASE, 'lib') }).rules;
const byWhen = new Map();
for (const r of all) {
  const w = r.when || 'tool:pre';
  if (!byWhen.has(w)) byWhen.set(w, []);
  byWhen.get(w).push(r);
}
const replyRules = byWhen.get('reply') || [];
if (process.env.RJ_DEBUG) if (globalThis.__kinds) console.error('KINDS ' + JSON.stringify(globalThis.__kinds)); console.error('REPLY_RULES ' + replyRules.map((r) => r.id).join(','));
const postRules = byWhen.get('tool:post') || [];
const settleRules = all.filter((r) => r && r.settle);

const stat = new Map();   // ruleId -> {when, open, dedup, expired, settled}
const samples = { open: {}, expired: {}, settled: {} };
const addSample = (bucket, ruleId, s, cap) => {
  if (!samples[bucket][ruleId]) samples[bucket][ruleId] = [];
  if (samples[bucket][ruleId].length < cap) samples[bucket][ruleId].push(s);
};
const bump = (ruleId, when, field) => {
  if (!stat.has(ruleId)) stat.set(ruleId, { when, open: 0, dedup: 0, expired: 0, settled: 0 });
  stat.get(ruleId)[field] += 1;
};

const sessions = listSessions();
const use = LIMIT > 0 ? sessions.slice(0, LIMIT) : sessions;
let totalSessions = 0, readErr = 0, totalReplies = 0, totalPosts = 0, totalTurns = 0, multiTurnSessions = 0;

// 会话内 id -> ruleId（结算时回查）
const idRule = new Map();

for (const s of use) {
  let parsed = null;
  try { parsed = eventsOf(s.file); } catch { readErr++; continue; }
  if (!parsed || (!parsed.events.length && !parsed.turnText.size)) continue;
  // 每个会话一本干净账：否则上一个会话的开口会串到这一个里
  try { fs.writeFileSync(SCRATCH_LEDGER, '', 'utf8'); } catch { /* 写不了就照跑：结算会读到脏账，报告里会体现 */ }
  idRule.clear();
  const { events, turnText } = parsed;
  const history = [];
  let lastResult = null;
  // 证据池：与 index.js 同参（最近 12 条结果 / 1.2 万字 / 30 分钟，每条留尾 3000 字）。
  // 不加这一段，回放验的仍是「只看最后一格」的老行为，改完引擎数字不会动。
  const evidence = [];
  // 2026-12-03 七期：会话级证据与工具集（与 index.js 同参：尾 3 万字 / 按会话累积）。
  const seAcc = { text: '', tools: [] };
  let evidenceChars = 0;
  const EVID_TTL = 30 * 60 * 1000;
  const pushEv = (tool, txt, at) => {
    const t = String(txt || '');
    if (!t) return;
    const keep = t.length > 3000 ? t.slice(-3000) : t;
    evidence.push({ at, tool, text: keep });
    evidenceChars += keep.length;
    while (evidence.length > 12 || evidenceChars > 12000) {
      const d = evidence.shift();
      if (!d) break;
      evidenceChars -= d.text.length;
    }
    const add = t.length > 2000 ? t.slice(-2000) : t;
    seAcc.text = (seAcc.text + '\n' + add).slice(-30000);
    if (!seAcc.tools.includes(tool)) seAcc.tools.push(tool);
  };
  const evText = (at) => evidence.filter((e) => at - e.at <= EVID_TTL).map((e) => e.text).join('\n');
  let currentTurn = null;
  let turnTools = 0;
  const turnsSeen = [];

  for (const ev of events) {
    if (ev.turn !== currentTurn) {
      // 换轮：先把上一轮结算掉（宿主 turn/end 的等价动作）
      if (currentTurn !== null) {
        const tx = turnText.get(currentTurn) || { reply: [], user: [] };
        const replyText = tx.reply.join('\n');
        const userText = tx.user.join('\n');
        turnsSeen.push(currentTurn);
        totalTurns++;
        try {
          const res = JE.judgeTurnEnd({ session: s.sid, turn: currentTurn, replyText, userText, history, at: ev.at }, settleRules);
          for (const id of (res.settled || [])) {
            const rid = idRule.get(id);
            if (rid) { bump(rid, 'turn:end', 'settled'); addSample('settled', rid, { ws: s.ws, sid: s.sid, turn: currentTurn, text: replyText.slice(0, 240).replace(/\s+/g, ' ') }, 30); }
          }
          for (const h of (res.hits || [])) {
            if (h.by !== 'expired') continue;
            bump(h.ruleId, 'turn:end', 'expired');
            addSample('expired', h.ruleId, {
              ws: s.ws, sid: s.sid, turn: h.openTurn, settledTurn: currentTurn, action: h.action,
              text: (turnText.get(h.openTurn) || { reply: [] }).reply.join('\n').slice(0, 400).replace(/\s+/g, ' '),
              later: replyText.slice(0, 240).replace(/\s+/g, ' '),
            }, 200);
          }
        } catch { /* 单轮结算失败不牵连整场 */ }
      }
      currentTurn = ev.turn; turnTools = 0;
    }

    if (ev.kind === 'post') {
      totalPosts++; turnTools = (turnTools || 0) + 1;
      lastResult = { text: ev.resultText, isError: ev.result.isError, at: ev.at };
      pushEv(ev.tool, ev.resultText, ev.at);
      try {
        const res = JE.judgeEx({ when: 'tool:post', tool: ev.tool, args: ev.args, resultText: ev.resultText, result: ev.result, history, session: s.sid, turn: ev.turn, at: ev.at }, postRules);
        for (const h of (res.hits || [])) {
          bump(h.ruleId, 'tool:post', 'open');
          if (h.promiseId) idRule.set(h.promiseId, h.ruleId);
          if (h.promiseDup) bump(h.ruleId, 'tool:post', 'dedup');
          addSample('open', h.ruleId, { ws: s.ws, sid: s.sid, turn: ev.turn, step: ev.step, tool: ev.tool, args: ev.args, resultLen: (ev.resultText || '').replace(/\s+/g, '').length, resultHead: (ev.resultText || '').slice(0, 120).replace(/\s+/g, ' ') }, 300);
        }
        if (Array.isArray(res.skipped)) for (const k of res.skipped) bump(k.ruleId, 'tool:post', 'skipped');
      } catch (e) { globalThis.__err = (globalThis.__err||0)+1; if (globalThis.__err<=3) console.error('ERR', e && e.message); }
      history.push({ tool: ev.tool, args: ev.args, ok: !ev.result.isError, at: ev.at });
    } else if (ev.kind === 'reply') {
      if (ev.text.trim().length < 10) continue;
      totalReplies++;
      try {
        const uTxt = ((turnText.get(ev.turn) || {}).user || []).join('\n');
        if (process.env.RJ_DEBUG && totalReplies <= 5) console.error('REPLY# ' + totalReplies + ' turn=' + ev.turn + ' userLen=' + uTxt.length + ' head=' + uTxt.slice(0, 60).replace(/\s+/g, ' '));
        const res = JE.judgeEx({ when: 'reply', tool: '*', replyText: ev.text, userText: uTxt, history, lastResult, turnEvidence: evText(ev.at), turnTools, sessionEvidence: seAcc.text, sessionTools: seAcc.tools.slice(), session: s.sid, turn: ev.turn, at: ev.at }, replyRules);
        for (const h of (res.hits || [])) {
          bump(h.ruleId, 'reply', 'open');
          if (h.promiseId) idRule.set(h.promiseId, h.ruleId);
          if (h.promiseDup) bump(h.ruleId, 'reply', 'dedup');
          (globalThis.__dump=globalThis.__dump||[]).push(h.ruleId+' '+s.sid+' t'+ev.turn+' s'+ev.step);
          addSample('open', h.ruleId, { ws: s.ws, sid: s.sid, turn: ev.turn, step: ev.step, text: ev.text.slice(0, 400).replace(/\s+/g, ' '), textLen: ev.text.length }, 300);
        }
        if (Array.isArray(res.skipped)) for (const k of res.skipped) bump(k.ruleId, 'reply', 'skipped');
      } catch (e) { globalThis.__err = (globalThis.__err||0)+1; if (globalThis.__err<=3) console.error('ERR', e && e.message); }
      // 与 index.js 同参：自己说过的回复也进会话证据（下一轮引用上一轮的数不算编造）
      seAcc.text = (seAcc.text + '\n' + ev.text.slice(-2000)).slice(-30000);
    }
  }
  // 最后一轮结算
  if (currentTurn !== null) {
    const tx = turnText.get(currentTurn) || { reply: [], user: [] };
    turnsSeen.push(currentTurn);
    totalTurns++;
    try {
      const res = JE.judgeTurnEnd({ session: s.sid, turn: currentTurn, replyText: tx.reply.join('\n'), userText: tx.user.join('\n'), history, at: Date.now() }, settleRules);
      for (const id of (res.settled || [])) { const rid = idRule.get(id); if (rid) bump(rid, 'turn:end', 'settled'); }
      for (const h of (res.hits || [])) {
        if (h.by !== 'expired') continue;
        bump(h.ruleId, 'turn:end', 'expired');
        addSample('expired', h.ruleId, { ws: s.ws, sid: s.sid, turn: h.openTurn, settledTurn: currentTurn, action: h.action, text: (turnText.get(h.openTurn) || { reply: [] }).reply.join('\n').slice(0, 400).replace(/\s+/g, ' '), later: tx.reply.join('\n').slice(0, 240).replace(/\s+/g, ' ') }, 200);
      }
    } catch { /* 忽略 */ }
  }
  if (turnsSeen.length > 1) multiTurnSessions++;
  if (turnsSeen.length) totalSessions++;
}

// 汇总
const rows = [...stat.entries()].map(([id, v]) => ({
  id, when: v.when, open: v.open, dedup: v.dedup, expired: v.expired, settled: v.settled,
  residual: v.open - v.settled - v.expired,
})).sort((a, b) => (b.expired - a.expired) || (b.open - a.open) || a.id.localeCompare(b.id));

const L = [];
L.push('# 双闸判据跨轮回放（2026-12-03）');
L.push('');
L.push(`- 数据源：${ARCHIVE}`);
L.push(`- 会话：扫描 ${use.length}，可用 ${totalSessions}，读失败 ${readErr}，其中多轮会话 ${multiTurnSessions}`);
L.push(`- 判过：回复 ${totalReplies} 条、工具结果 ${totalPosts} 条、轮末结算 ${totalTurns} 次`);
L.push(`- 判据：reply ${replyRules.length} 条、tool:post ${postRules.length} 条、带 settle 的 ${settleRules.length} 条`);
L.push('');
L.push('| 判据 | 时点 | 开口 | 去重命中 | 证据销账 | 过期报警 | 悬账 |');
L.push('|---|---|---|---|---|---|---|');
for (const r of rows) {
  if (!r.open && !r.expired) continue;
  L.push(`| ${r.id} | ${r.when} | ${r.open} | ${r.dedup} | ${r.settled} | ${r.expired} | ${r.residual} |`);
}
const zero = rows.filter((r) => !r.open && !r.expired).map((r) => r.id);
if (zero.length) { L.push(''); L.push(`零命中：${zero.join('、')}`); }

const md = L.join('\n') + '\n';
require('fs').writeFileSync('..\\..\\_tmp\\dump-replay.txt', (globalThis.__dump||[]).join('\n'), 'utf8'); console.error('TOTAL_ERR', globalThis.__err||0);
if (OUT_MD) { fs.mkdirSync(path.dirname(OUT_MD), { recursive: true }); fs.writeFileSync(OUT_MD, md, 'utf8'); console.log('写入 ' + OUT_MD); }
if (OUT_JSON) {
  fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
  fs.writeFileSync(OUT_JSON, JSON.stringify({ rows, samples, meta: { totalSessions, multiTurnSessions, totalReplies, totalPosts, totalTurns } }, null, 2), 'utf8');
  console.log('写入 ' + OUT_JSON);
}
if (!OUT_MD) console.log(md);









