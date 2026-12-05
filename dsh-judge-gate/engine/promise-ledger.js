'use strict';
/* ── 承诺账本（promise-ledger.js）──────────────────────────────────────────────
 * 2026-12-03 二期骨架。设计底本：弱裁判/设计/双闸与账本设计-20261203.md 第三、五节。
 *
 * 和 engine/ledger.js 的区别（别混）：
 *   ledger.js      —— 记录「每次判定」，事后账，只读报表用；
 *   promise-ledger —— 记录「这条判据挂过的待办」，挂在盘上等结算或过期。
 *
 * 文件格式：一行一条 JSON，只追加不改写（设计底本第三节）：
 *   开口行 { id, ruleId, session, turn, at, text, state: "open" }
 *   结算行 { id, state: "settled"|"expired", at, by: "evidence"|"action"|"user"|"timeout" }
 * 读时按 id 折叠：后出现的 state 覆盖先前的 state，ruleId/session/turn/text 保留第一行。
 * 「只追加」是硬约束——账本坏了不能连累判定，任何一步读失败都当空账处理。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_FILE = path.join(__dirname, '..', 'data', '账本.jsonl');
const MAX_TEXT = 200;
const TERMINAL = new Set(['settled', 'expired']);

function filePath(p) {
  return p || process.env.DSH_JUDGE_PROMISE_LEDGER || DEFAULT_FILE;
}

/* 会话名：字符串原样；对象取 id/sessionId；取不到归 'unknown'（不跨会话 = 不拿它当通配）。 */
function normSession(s) {
  if (typeof s === 'string' && s) return s;
  if (s && typeof s === 'object') {
    if (typeof s.id === 'string' && s.id) return s.id;
    if (typeof s.sessionId === 'string' && s.sessionId) return s.sessionId;
  }
  return 'unknown';
}

function normTurn(t) {
  return Number.isInteger(t) && t >= 0 ? t : 0;
}

function clip(s) {
  const t = typeof s === 'string' ? s : (s === undefined || s === null ? '' : String(s));
  return t.length > MAX_TEXT ? t.slice(0, MAX_TEXT) : t;
}

function readRows(file) {
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const rows = [];
  for (const line of String(raw).split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const o = JSON.parse(s);
      if (o && typeof o === 'object' && typeof o.id === 'string' && o.id) rows.push(o);
    } catch { /* 坏行跳过：账本一行写坏不该让整本账读不出 */ }
  }
  return rows;
}

/* 折叠：id -> 记录（含当前 state）。顺序即文件顺序，后写覆盖 state。 */
function fold(file) {
  const map = new Map();
  for (const o of readRows(filePath(file))) {
    const cur = map.get(o.id);
    if (!cur) {
      map.set(o.id, {
        id: o.id,
        ruleId: typeof o.ruleId === 'string' ? o.ruleId : '',
        session: normSession(o.session),
        turn: normTurn(o.turn),
        at: typeof o.at === 'number' ? o.at : 0,
        text: typeof o.text === 'string' ? o.text : '',
        // 2026-12-04：结闸力度（warn/steer/block）。老账没有这个字段，按 warn 算。
        action: typeof o.action === 'string' ? o.action : 'warn',
        // 2026-12-04：事件簇与关系（StructMem 的两层结构落到账本上：event-level 绑定 + 跨事件关系）
        ep: typeof o.ep === 'string' ? o.ep : '',
        rel: typeof o.rel === 'string' ? o.rel : '',
        prev: typeof o.prev === 'string' ? o.prev : '',
        state: TERMINAL.has(o.state) ? o.state : 'open',
        stateAt: typeof o.at === 'number' ? o.at : 0,
        by: typeof o.by === 'string' ? o.by : '',
      });
      continue;
    }
    if (TERMINAL.has(o.state)) {
      cur.state = o.state;
      cur.stateAt = typeof o.at === 'number' ? o.at : cur.stateAt;
      cur.by = typeof o.by === 'string' ? o.by : cur.by;
    }
  }
  return map;
}

function append(file, rows) {
  if (!rows.length) return true;
  const f = filePath(file);
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    return true;
  } catch (e) {
    try { process.stderr.write('[promise-ledger] 写账失败：' + (e && e.message) + '\n'); } catch { /* stderr 也坏了就静默 */ }
    return false;
  }
}

function newId(taken) {
  for (let i = 0; i < 8; i += 1) {
    const id = crypto.randomBytes(3).toString('hex');
    if (!taken.has(id)) return id;
  }
  // 撞满 8 次只能是数据烂了：换个带时间戳的，宁可长一点也不重复
  return Date.now().toString(16) + crypto.randomBytes(2).toString('hex');
}

/* 开口：同判据 + 同会话 + 同轮 只开一次（幂等）。
 * 返回 { id, dup, state }：dup=true 表示这条早就在账上（引擎据此做开口去重渲染）。 */
function open(ruleId, ctx, text, opts) {
  const file = filePath(opts && opts.file);
  const session = normSession(ctx && (ctx.session !== undefined ? ctx.session : ctx.sid));
  const turn = normTurn(ctx && ctx.turn);
  // 2026-12-05：会话号取不到就别挂账。轮末结算是按会话查账的（listOpen(session)），
  // 'unknown' 的账谁也结不掉——2026-12-05 清理时 22 条死账里 19 条就是这么来的。
  // 跳过只影响「开提醒+结拦」这一路，warn/block 这些即时动作照常（调用方已经判过）。
  if (session === 'unknown') return { id: null, skipped: 'unknown-session', state: 'skipped' };
  const map = fold(file);
  for (const rec of map.values()) {
    if (rec.ruleId === ruleId && rec.session === session && rec.turn === turn) {
      return { id: rec.id, dup: true, state: rec.state };
    }
  }
  // 2026-12-04：事件之间的关系也要落账（StructMem, ACL26-short §3.1-3.2 的做法落到账本上）。
  // ep = 事件簇（同一会话同一轮），rel/prev = 这笔账跟同判据上一笔账的关系。
  // 只记「有没有前因」「前因怎么收场」，不给模型看，是给事后查「哪类错反复出、复发在什么之后」用的。
  let prev = null;
  for (const rec of map.values()) {
    if (rec.ruleId !== ruleId || rec.session !== session) continue;
    // 按「轮」排而不是按墙钟排：同一毫秒里连开三笔时，墙钟分不出先后，轮号一定分得清。
    if (!prev || rec.turn > prev.turn || (rec.turn === prev.turn && rec.at > prev.at)) prev = rec;
  }
  const rel = !prev ? 'first' : (prev.state === 'settled' ? 'repeat-after-fix' : (prev.state === 'expired' ? 'repeat-after-miss' : 'repeat-while-open'));
  const id = newId(map);
  // 2026-12-04：把结闸力度记进账（warn/steer/block）。塞回时按力度决定「只说一句」还是「先拦住这一下」，
  // 否则设计里的「开提醒+结拦」永远只是提醒——提示只落账本，模型根本看不见。
  const action = opts && typeof opts.action === 'string' ? opts.action : 'warn';
  const ok = append(file, [{
    id, ruleId: String(ruleId || ''), session, turn, at: Date.now(), text: clip(text), action, state: 'open',
    ep: session + '#' + turn, rel, prev: prev ? prev.id : '',
  }]);
  return { id, dup: false, state: ok ? 'open' : 'lost' };
}

/* 未结账：给 session 就只看这一个会话（默认行为）；不给 = 全量视图，只给报告/工具用。 */
function listOpen(session, opts) {
  const file = filePath(opts && opts.file);
  const want = session === undefined || session === null ? null : normSession(session);
  const out = [];
  for (const rec of fold(file).values()) {
    if (rec.state !== 'open') continue;
    if (want !== null && rec.session !== want) continue;
    out.push(rec);
  }
  out.sort((a, b) => (a.at - b.at) || (a.turn - b.turn));
  return out;
}

function closeState(id, state, by, opts) {
  const file = filePath(opts && opts.file);
  const rec = fold(file).get(id);
  if (!rec || TERMINAL.has(rec.state)) return false;
  // 2026-12-04：结算行也带轮号，事后能直接算「隔了几轮才补上」——原来只有墙钟时间，跨轮对齐要重解会话
  const row = { id, state, at: Date.now(), by: by || state };
  if (opts && Number.isInteger(opts.turn)) row.turn = opts.turn;
  const ok = append(file, [row]);
  return ok;
}

/* 证据销账 / 用户销账 / 动作销账都走这里，by 只做记录，不改行为。 */
function settle(id, how, opts) {
  return closeState(id, 'settled', how || 'evidence', opts);
}

function expire(id, opts) {
  return closeState(id, 'expired', 'timeout', opts);
}

/* 一次销掉本会话的所有未结账（用户说「不用做了」时用），返回销掉的条数。 */
function settleSession(session, how, opts) {
  const rows = listOpen(session, opts);
  let n = 0;
  for (const rec of rows) if (settle(rec.id, how || 'user', opts)) n += 1;
  return n;
}

/* 人读视图（命令行试判用，不进判定链路）。 */
function format(rows) {
  if (!rows || !rows.length) return '（没有未结账的承诺）';
  return rows.map((r) => [
    '#' + r.id,
    'turn ' + r.turn,
    r.ruleId,
    r.state,
    r.text ? '「' + r.text.slice(0, 40) + '」' : '',
  ].join('  ')).join('\n');
}

module.exports = {
  open,
  listOpen,
  settle,
  expire,
  settleSession,
  fold,
  readRows,
  filePath,
  format,
  normSession,
  normTurn,
  DEFAULT_FILE,
  MAX_TEXT,
};
