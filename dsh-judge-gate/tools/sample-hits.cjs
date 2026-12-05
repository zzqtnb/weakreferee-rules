// 命中样本抽样（2026-12-03）：给误报率抽检提供足够上下文
// 做什么：按规则名抽 N 条命中，把「回复全文 + 上一次工具结果（打码后） + 之后一轮的回复」一起落盘，
//         供人工判真命中/误报。只读档案，不写账本（临时账本指向 _tmp）。
// 用法：node tools/sample-hits.cjs --rule REPLY-NUMBER-NOT-IN-RESULT-01 --n 10 --out 文件.json
//       node tools/sample-hits.cjs --all --n 6 --out 文件.json
const fs = require('fs');
const path = require('path');
const zlib = require('node:zlib');

const BASE = path.join(__dirname, '..');
const ARCHIVE = path.join(BASE, '..', '..', '_档案', '会话');
process.env.DSH_JUDGE_PROMISE_LEDGER = path.join(BASE, '..', '..', '_tmp', '_scratch-sample-ledger.jsonl');
const JE = require('../engine/judge.js');
const EX = require('../engine/expand.js');

const argv = process.argv.slice(2);
const argOf = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : ''; };
const RULE = argOf('--rule');
const ALL = argv.includes('--all');
const N = parseInt(argOf('--n') || '6', 10);
const OUT = argOf('--out') || path.join(BASE, '..', '..', '_tmp', 'samples.json');
const SEED = parseInt(argOf('--seed') || '7', 10);

const MAGIC = [0x28, 0xb5, 0x2f, 0xfd];
function unz(buf) {
  const idx = [];
  for (let i = 0; i <= buf.length - 4; i++) if (buf[i] === MAGIC[0] && buf[i + 1] === MAGIC[1] && buf[i + 2] === MAGIC[2] && buf[i + 3] === MAGIC[3]) idx.push(i);
  const out = [];
  for (let k = 0; k < idx.length; k++) { const s = idx[k], e = k + 1 < idx.length ? idx[k + 1] : buf.length; try { out.push(zlib.zstdDecompressSync(buf.subarray(s, e)).toString('utf8')); } catch {} }
  return out.join('');
}
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b && b.type === 'text' ? b.text : '')).join('') : '');

// 打码：只留键名、长度与前 4 位，绝不回显值本体
function maskSecret(s) {
  return String(s || '')
    .replace(/((?:token|password|passwd|secret|api[_-]?key|access[_-]?key|authorization|cookie)\s*[:=]\s*)([^\s,;]{4,})/gi,
      (_, k, v) => `${k}<掩码 len=${v.length} 前4=${v.slice(0, 4)}>`)
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, (m) => `<掩码 sk- len=${m.length} 前4=${m.slice(0, 4)}>`)
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{10,})\b/g, (m) => `<掩码 ghp len=${m.length} 前4=${m.slice(0, 4)}>`);
}

function sessions() {
  const out = [];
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

const dirs = fs.readdirSync(path.join(BASE, 'rules'), { withFileTypes: true }).filter((d) => d.isDirectory())
  .map((d) => d.name).filter((n) => fs.existsSync(path.join(BASE, 'rules', n, 'rules.json'))).map((n) => path.join(BASE, 'rules', n));
const mine = path.join(BASE, 'data', 'custom', 'mine');
if (fs.existsSync(path.join(mine, 'rules.json'))) dirs.push(mine);
const all = EX.expandAll(JE.load(dirs, JE.ENV).rules, { dir: path.join(BASE, 'lib') }).rules;
const replyRules = all.filter((r) => (r.when || 'tool:pre') === 'reply');
const postRules = all.filter((r) => r.when === 'tool:post');
const settleRules = all.filter((r) => r && r.settle);

let REPLY_TOTAL = 0;
const pick = new Map();   // ruleId -> [样本]
const hitCount = new Map();
let seedState = SEED;
const rnd = () => { seedState = (seedState * 1103515245 + 12345) & 0x7fffffff; return seedState / 0x7fffffff; };
const want = (rid) => (ALL ? N : rid === RULE ? N : 0);
// 蓄水池抽样：命中均匀取样，不偏向会话开头
const reservoir = (rid, item) => {
  if (rid === 'REPLY-CLAIM-NO-EVIDENCE-01') (globalThis.__all = globalThis.__all || []).push(rid + ' ' + (item.sid || '') + ' t' + (item.turn !== undefined ? item.turn : item.openTurn) + ' s' + (item.step !== undefined ? item.step : ''));
  const cap = want(rid);
  if (!cap) return;
  hitCount.set(rid, (hitCount.get(rid) || 0) + 1);
  if (!pick.has(rid)) pick.set(rid, []);
  const arr = pick.get(rid);
  if (arr.length < cap) { arr.push(item); return; }
  const j = Math.floor(rnd() * (hitCount.get(rid)));
  if (j < cap) arr[j] = item;
};

for (const s of sessions()) {
  let rows;
  try { rows = unz(fs.readFileSync(s.file)).split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { continue; }
  try { fs.writeFileSync(process.env.DSH_JUDGE_PROMISE_LEDGER, '', 'utf8'); } catch {}
  const calls = new Map();
  const replyByTurn = new Map();
  const userByTurn = new Map();
  const evs = [];
  for (const r of rows) {
    const d = r && r.data; if (!d) continue;
    const turn = Number.isInteger(d.turn) ? d.turn : 0;
    const step = Number.isInteger(d.step) ? d.step : 0;
    if (r.type === 'tool/call') {
      let args = {}; try { args = typeof d.arguments === 'string' ? JSON.parse(d.arguments) : (d.arguments || {}); } catch {}
      calls.set(d.callId, { tool: d.name, args, turn, step, at: r.time });
    } else if (r.type === 'tool/result') {
      const m = d.message || {}; const c = calls.get(m.toolCallId); if (!c) continue;
      const t = textOf(m.content);
      evs.push({ kind: 'post', turn, step, tool: c.tool, args: c.args, resultText: t, result: { isError: m.isError === true }, at: r.time });
    } else if (r.type === 'assistant/message') {
      const m = d.message || {}; const t = textOf(m.content);
      if (t.trim()) {
        evs.push({ kind: 'reply', turn, step, text: t, at: r.time });
        if (!replyByTurn.has(turn)) replyByTurn.set(turn, []);
        replyByTurn.get(turn).push(t);
      }
    } else if (r.type === 'user/message') {
      const t = textOf(d.content); const kind = d.source && d.source.kind;
      if (!t.trim() || (kind && kind !== 'user') || t.startsWith('<system-reminder>')) continue;
      if (!userByTurn.has(turn)) userByTurn.set(turn, []);
      userByTurn.get(turn).push(t);
    }
  }
  const history = [];
  let lastResult = null;
  // 证据池（与 index.js / replay-dual-gate.cjs 同参）：抽样必须按生产的新行为找命中，
  // 否则抽到的还是旧口径下的那批。
  const evidence = [];
  // 2026-12-03 七期：会话级证据与工具集（与 index.js 同参）。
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
  let curTurn = null;
  let turnTools = 0;
  for (const ev of evs) {
    if (ev.turn !== curTurn) {
      if (curTurn !== null) {
        const res = JE.judgeTurnEnd({ session: s.sid, turn: curTurn, replyText: (replyByTurn.get(curTurn) || []).join('\n'), userText: (userByTurn.get(curTurn) || []).join('\n'), history, at: ev.at }, settleRules);
        for (const h of (res.hits || [])) {
          if (h.by !== 'expired') continue;
          reservoir(h.ruleId, {
            ruleId: h.ruleId, action: h.action, ws: s.ws, sid: s.sid, openTurn: h.openTurn, expiredTurn: curTurn,
            openText: (replyByTurn.get(h.openTurn) || []).join('\n').slice(0, 1200),
            nextText: (replyByTurn.get(h.openTurn + 1) || []).join('\n').slice(0, 600),
            expiredText: (replyByTurn.get(curTurn) || []).join('\n').slice(0, 600),
            userAfter: (userByTurn.get(h.openTurn) || []).join('\n').slice(0, 300),
          });
        }
      }
      curTurn = ev.turn;
      turnTools = 0;
    }
    if (ev.kind === 'post') {
      turnTools += 1;
      lastResult = { text: ev.resultText, isError: ev.result.isError, at: ev.at };
      pushEv(ev.tool, ev.resultText, ev.at);
      const res = JE.judgeEx({ when: 'tool:post', tool: ev.tool, args: ev.args, resultText: ev.resultText, result: ev.result, lastResult, history, session: s.sid, turn: ev.turn, at: ev.at }, postRules);
      for (const h of (res.hits || [])) reservoir(h.ruleId, {
        ruleId: h.ruleId, ws: s.ws, sid: s.sid, turn: ev.turn, step: ev.step, tool: ev.tool,
        args: JSON.parse(maskSecret(JSON.stringify(ev.args || {}))),
        resultLen: (ev.resultText || '').replace(/\s+/g, '').length,
        resultText: maskSecret(ev.resultText || '').slice(0, 1500),
        isError: ev.result.isError === true,
      });
      history.push({ tool: ev.tool, args: ev.args, ok: !ev.result.isError, at: ev.at });
    } else if (ev.kind === 'reply' && ev.text.trim().length >= 10) {
      REPLY_TOTAL++;
      const res = JE.judgeEx({ when: 'reply', tool: '*', replyText: ev.text, history, lastResult, turnEvidence: evText(ev.at), turnTools, sessionEvidence: seAcc.text, sessionTools: seAcc.tools.slice(), session: s.sid, turn: ev.turn, at: ev.at }, replyRules);
      for (const h of (res.hits || [])) reservoir(h.ruleId, {
        ruleId: h.ruleId, ws: s.ws, sid: s.sid, turn: ev.turn, step: ev.step,
        reply: maskSecret(ev.text).slice(0, 1500),
        _k: h.ruleId+' '+s.sid+' t'+ev.turn+' s'+ev.step,
        lastResult: lastResult ? { tool: (history[history.length - 1] || {}).tool, text: maskSecret(lastResult.text || '').slice(0, 1200), isError: lastResult.isError } : null,
        nextReply: (replyByTurn.get(ev.turn + 1) || []).join('\n').slice(0, 600),
      });
    }
  }
}
try { fs.writeFileSync(path.join(BASE,'..','..','_tmp','dump-sample.txt'), (globalThis.__all||[]).join('\n'), 'utf8'); } catch {}
const out = { meta: { rule: ALL ? 'all' : RULE, n: N, seed: SEED, hits: Object.fromEntries(hitCount) }, samples: Object.fromEntries(pick) };
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(out, null, 2), 'utf8');
console.log('写入 ' + OUT);
console.log('判过回复 ' + REPLY_TOTAL);
console.log('总命中：' + JSON.stringify(Object.fromEntries(hitCount)));
for (const [k, v] of pick) console.log(`${k}: 抽 ${v.length}/${hitCount.get(k) || 0}`);



