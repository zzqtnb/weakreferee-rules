// O15 reply 判据回放（2026-12-03）
// 数据源：档案库 _档案\会话\<工作区>\<会话>\session.v4.jsonl.zstd（多帧 zstd，要按魔数切分逐帧解）
// 做什么：把每个会话按轮拆开，配对「这轮的工具调用 + 这轮的回复文本」，喂给 when==='reply' 的判据，
//         统计每条 reply 判据在真实历史里命中多少次，并留三条原文例子。
// 用法：node tools/replay-reply.cjs [--limit 20] [--md] [--out 路径]
// 注意：只读，不改判据、不写账本。
const fs = require('fs');
const path = require('path');
const zlib = require('node:zlib');
const JE = require('../engine/judge.js');

const BASE = path.join(__dirname, '..');
const ARCHIVE = process.env.DSH_WR_REPLY_ARCHIVE || path.join(BASE, '..', '..', '_档案', '会话');
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

const argv = process.argv.slice(2);
const LIMIT = (() => { const i = argv.indexOf('--limit'); return i >= 0 ? parseInt(argv[i + 1], 10) || 0 : 0; })();
const AS_MD = argv.includes('--md');
const OUT_IDX = argv.indexOf('--out');
const OUT = OUT_IDX >= 0 ? argv[OUT_IDX + 1] : '';

// 多帧 zstd：按魔数切分，每帧单独解压（zstdDecompressSync 只解第一帧，流式也一样）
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
    const wsDir = path.join(ARCHIVE, ws.name);
    for (const s of fs.readdirSync(wsDir, { withFileTypes: true })) {
      if (!s.isDirectory()) continue;
      const f = path.join(wsDir, s.name, 'session.v4.jsonl.zstd');
      if (fs.existsSync(f)) out.push({ ws: ws.name, sid: s.name, file: f });
    }
  }
  return out;
}

// 一个会话 → 若干轮：{ turn, replyText, history:[{tool,args,ok,at}] }
function turnsOf(file) {
  let text = '';
  try { text = unzstdFrames(fs.readFileSync(file)); } catch { return []; }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* 坏行跳过 */ }
  }
  // 先收工具调用与结果（按 callId 配）
  const calls = new Map();
  const byTurn = new Map();
  const turnCalls = new Map();   // 2026-12-05：按轮汇总调用，供 history 字段用
  // 按「轮-步」分组：一个 step 的 assistant/message 里那段 text 就是那一步的回复。
  // 只按 turn 分组会把整个会话的所有 step 文本拼成一条（自动化会话常常整会话只有 turn 1），
  // 那样 reply 判据看到的是几万字的混合物，全部失真。
  const keyOf = (d) => `${Number.isInteger(d.turn) ? d.turn : 0}|${Number.isInteger(d.step) ? d.step : 0}`;
  const pushTurn = (d) => {
    const k = keyOf(d);
    if (!byTurn.has(k)) byTurn.set(k, { turn: Number.isInteger(d.turn) ? d.turn : 0, step: Number.isInteger(d.step) ? d.step : 0, history: [], replyParts: [] });
    return byTurn.get(k);
  };
  for (const r of rows) {
    const d = r && r.data;
    if (!d) continue;
    if (r.type === 'tool/call' || (r.type === 'assistant/message')) {
      const rec = pushTurn(d);
      const msg = d.message;
      const content = msg && Array.isArray(msg.content) ? msg.content : null;
      if (content) {
        for (const c of content) {
          if (c && c.type === 'tool-call' && c.name) {
            let args = {};
            try { args = typeof c.arguments === 'string' ? JSON.parse(c.arguments) : (c.arguments || {}); } catch { args = {}; }
            calls.set(c.id, { tool: c.name, args, at: r.time });
            rec.history.push({ tool: c.name, args, ok: true, at: r.time });
            const tk = Number.isInteger(d.turn) ? d.turn : 0;
            if (!turnCalls.has(tk)) turnCalls.set(tk, []);
            turnCalls.get(tk).push({ tool: c.name, args, ok: true, at: r.time });
          } else if (c && c.type === 'text' && typeof c.text === 'string') {
            rec.replyParts.push(c.text);
          }
        }
      }
    } else if (r.type === 'tool/result' && d.toolCallId) {
      const c = calls.get(d.toolCallId);
      if (c) {
        const isErr = d.isError === true || (d.message && d.message.isError === true);
        c.ok = !isErr;
      }
    }
  }
  return [...byTurn.values()]
    .map((t) => ({ turn: t.turn, step: t.step, history: turnCalls.get(t.turn) || t.history, replyText: t.replyParts.join('\n').trim() }))
    .filter((t) => t.replyText);
}

// 装载全部判据，只留 when==='reply'
const dirs = fs.readdirSync(path.join(BASE, 'rules'), { withFileTypes: true })
  .filter((d) => d.isDirectory()).map((d) => d.name)
  .filter((n) => fs.existsSync(path.join(BASE, 'rules', n, 'rules.json')))
  .map((n) => path.join(BASE, 'rules', n));
const mine = path.join(BASE, 'data', 'custom', 'mine');
if (fs.existsSync(path.join(mine, 'rules.json'))) dirs.push(mine);
const rs = JE.load(dirs, JE.ENV);
const EX = require('../engine/expand.js');
const all = EX.expandAll(rs.rules, { dir: path.join(BASE, 'lib') }).rules;
const replyRules = all.filter((r) => (r.when || '') === 'reply');

const sessions = listSessions();
const use = LIMIT > 0 ? sessions.slice(0, LIMIT) : sessions;

const stat = new Map();   // ruleId -> { hits, samples: [] }
for (const r of replyRules) stat.set(r.id, { hits: 0, samples: [] });
let totalTurns = 0, totalSessions = 0, readErr = 0;

for (const s of use) {
  let turns = [];
  try { turns = turnsOf(s.file); } catch { readErr++; continue; }
  if (!turns.length) continue;
  totalSessions++;
  for (const t of turns) {
    if (!t.replyText || t.replyText.length < 10) continue;
    totalTurns++;
    let hits = [];
    try {
      const res = JE.judgeEx({ when: 'reply', tool: '*', replyText: t.replyText, history: t.history, session: s.sid, turn: t.turn }, replyRules);
      hits = (res && (res.hits || res)) || [];
      if (!Array.isArray(hits)) hits = [];
    } catch { continue; }
    for (const h of hits) {
      // judgeEx 返回的命中项字段是 ruleId（不是 id）——用 h.id 会全部落空，统计成 0 命中
      const rid = h.id || h.ruleId;
      const rec = stat.get(rid);
      if (!rec) continue;
      rec.hits++;
      if (rec.samples.length < 3) rec.samples.push({ ws: s.ws, sid: s.sid, turn: t.turn, text: t.replyText.slice(0, 160).replace(/\s+/g, ' ') });
    }
  }
}

const rows = [...stat.entries()].map(([id, v]) => ({ id, hits: v.hits, samples: v.samples }))
  .sort((a, b) => b.hits - a.hits || a.id.localeCompare(b.id));

const L = [];
L.push('reply 判据回放报告（2026-12-03）');
L.push('');
L.push(`数据源：${ARCHIVE}`);
L.push(`会话：扫描 ${use.length} 个，可用 ${totalSessions} 个，读失败 ${readErr} 个`);
L.push(`轮次：有回复文本的 ${totalTurns} 轮`);
L.push(`reply 判据：${replyRules.length} 条`);
L.push('');
L.push('| 判据 | 命中 | 命中率 |');
L.push('|---|---|---|');
for (const r of rows) {
  const rate = totalTurns ? (r.hits / totalTurns * 100).toFixed(2) + '%' : '-';
  L.push(`| ${r.id} | ${r.hits} | ${rate} |`);
}
L.push('');
const hot = rows.filter((r) => r.hits > 0);
if (hot.length) {
  L.push('命中例子：');
  for (const r of hot) {
    L.push(`- ${r.id}（${r.hits} 次）`);
    for (const s of r.samples) L.push(`  - ${s.ws}/${s.sid.slice(0, 8)} 第 ${s.turn} 轮：${s.text}`);
  }
} else {
  L.push('全部 reply 判据 0 命中——要么档案里没人这么说话，要么条件写得太窄，需要人工看几条回复原文再定。');
}

const text = L.join('\n') + '\n';
if (OUT) { fs.writeFileSync(OUT, text, 'utf8'); console.log(`已写入 ${OUT}（${text.length} 字节）`); }
if (!AS_MD || !OUT) console.log('\n' + text);
