'use strict';
/**
 * 弱裁判 · 判定器（engine/judge.js）v0.1
 *
 * 职责边界（见 交警设计-v0.3 第 7 节）：
 *   包管「查什么」——一条规矩一个 JSON
 *   引擎管「怎么查」——条件类型的实现、多条命中的合并
 * 引擎不认识任何业务，只认识 condition.type。
 *
 * 验收口径：回放 18360 次调用必须复现 403 次命中，
 * 逐判据分布 165/100/91/29/12/5/1（参数形态/J16/J15/J8/J17/J3/J10）。
 */
const fs = require('fs');
const path = require('path');
// 命令结构解析（O6，2026-12-02）：给「写法变体」类判据用，不替代字面正则
const shape = require('./cmd-shape.js');
// 承诺账本（2026-12-03 二期）：带 open 的判据命中时在这里挂账，turn:end 时结算/过期
const promiseLedger = require('./promise-ledger.js');

/* ─────────────────────────────────────────────
 * 一、命令预处理
 * 引号内的字面量抹成等长空格：写操作词只有出现在引号外才算真的写操作。
 * 来源：paramcheck.js maskQuoted()。实测踩过——
 *   Select-String -Pattern 'Out-File|Set-Content' 曾被 J8 误拦。
 * ───────────────────────────────────────────── */
function maskQuoted(s) {
  let out = '';
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) { q = null; out += c; } else out += ' ';
    } else if (c === '"' || c === "'") {
      q = c; out += c;
    } else {
      out += c;
    }
  }
  return out;
}

/* ─────────────────────────────────────────────
 * 二、取值
 * spec 形如 "args.command" / "args.file_path" / "replyText" / "tool"
 * ───────────────────────────────────────────── */
function pick(ctx, spec) {
  let cur = ctx;
  for (const p of String(spec).split('.')) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[p];
  }
  return cur;
}

/* ─────────────────────────────────────────────
 * 二·五、契约表（给「参数类型不符」用）
 * 表是快照，会落后于插件安装——表里查不到的键一律放过，宁可漏也不误报。
 * ───────────────────────────────────────────── */
let _TOOL_TYPES = null;
function loadToolTypes() {
  if (_TOOL_TYPES) return _TOOL_TYPES;
  const dir = process.env.DSH_JUDGE_TOOLS_DIR || process.env.JUDGE_TOOLS_DIR
    || path.join(__dirname, '..', 'contract');
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'tool-types.json'), 'utf8'));
    _TOOL_TYPES = (j && j.tools) || {};
  } catch { _TOOL_TYPES = {}; }
  return _TOOL_TYPES;
}

function typeOk(t, v) {
  if (t === 'array') return Array.isArray(v);
  if (t === 'integer') return Number.isInteger(v);
  if (t === 'number') return typeof v === 'number';
  if (t === 'object') return v !== null && typeof v === 'object' && !Array.isArray(v);
  return typeof v === t;
}

/* ─────────────────────────────────────────────
 * 三、条件类型表 * 每个返回 true = 命中（这一步该报警）
 * needsIO 的会读文件系统；其余纯内存
 * ───────────────────────────────────────────── */
/* ─────────────────────────────────────────────
 * 会话内的调用历史：跨调用判据的底座（2026-11-24）
 * 只有看得到「前面几次干了什么」，才判得了「改完没验证」「引了文献却没检索」这类事。
 * 环形缓存、进程级。两个兜底：没历史时条件函数自己放行（不做无依据的指控），
 * 但声明了 needs 的判据会显式报「跳过」——静默放行看着像「判过且没问题」，
 * 实际是根本没判，那是这类工具最坏的失效（装上看着好好的，什么都不拦）。
 * ───────────────────────────────────────────── */
const HISTORY_MAX = 80;
let FP_HELPER = null;   // 懒加载 history.js，只为算指纹
const HISTORY = [];

/* 「这次调用会不会落盘」的两种认法（claimUnbacked 用，2026-11-27 补）：
 *  工具名本身就是写类；或者命令／脚本里带写盘动作。
 * 第二个是必须的：日常成批改文件走的是「pwsh 里跑 node 脚本」，
 * 只认 write/edit 会把正常回合判成空口，最后连修判据自己的写入都拦死。 */
const WRITE_TOOL_RE = /^(write|edit|multi_edit|apply_patch|str_replace|create_file|write_file|notebook_edit)$/i;
const WRITE_CMD_RE = /Set-Content|Add-Content|Out-File|WriteAllText|WriteAllBytes|New-Item\s+-ItemType\s+File|writeFileSync|writeFile\s*\(|appendFileSync|--apply\b|--write\b|fs\.(write|rename|rm)/i;

function pushHistory(call) {
  try {
    const a = (call && call.args) || {};
    const slim = {};
    for (const k of Object.keys(a)) {
      const v = a[k];
      if (typeof v === 'string') slim[k] = v.length > 400 ? v.slice(0, 400) : v;
      else if (typeof v === 'number' || typeof v === 'boolean') slim[k] = v;
    }
    HISTORY.push({ tool: (call && call.tool) || '?', args: slim, at: Date.now() });
    while (HISTORY.length > HISTORY_MAX) HISTORY.shift();
  } catch { /* 记账失败不影响判定 */ }
}

function recentHistory(n, h) {
  const src = Array.isArray(h) ? h : HISTORY;
  return src.slice(Math.max(0, src.length - (n || 20)));
}

// 判定用的历史：调用方可从外面递（插件层读落盘小本子、回放读日志），
// 没递就用进程内环形缓存——引擎保持「同一输入同一结论」，历史不当隐式状态。
function histOf(ctx) {
  const h = ctx && ctx.history;
  return Array.isArray(h) ? h : HISTORY;
}

/* 历史条目里能拿来做文本匹配的东西（工作链判据要用）。
 * 运行位小本子只存 {tool,target,ok,at}；自测与回放的历史条还会带 args。
 * 两边都认：缺哪个就退到下一个，最后总有一个能匹配。 */
/* 把 ``` 围起来的代码块换成占位，回复风格判据不看代码里的符号。 */
function stripFences(text) {
  return String(text).replace(/```[\s\S]*?```/g, ' [code] ');
}

function histText(h) {
  if (!h) return '';
  const a = h && h.args && typeof h.args === 'object' ? h.args : null;
  const bits = [];
  if (typeof h.cmd === 'string') bits.push(h.cmd);
  if (a) {
    for (const k of ['command', 'script', 'cmd', 'content', 'file_path', 'path', 'url', 'pattern', 'query']) {
      if (typeof a[k] === 'string') bits.push(a[k]);
    }
  }
  if (typeof h.target === 'string') bits.push(h.target);
  if (typeof h.tool === 'string') bits.push(h.tool);
  return bits.join(' ');
}

// 判据能声明自己依赖什么。目前只有一种：history（看得到前几次调用）。
const KNOWN_NEEDS = ['history'];
function missingNeeds(r, ctx) {
  if (!Array.isArray(r.needs) || !r.needs.length) return [];
  return r.needs.filter(n => (n === 'history' ? !ctx.hasHistory : true));
}


/* 「它说改好了」这类话里的文件名。
 * 只认带扩展名的：没点具体文件的声称（「都处理完了」「已修复」）不判——
 * 那可能是上一轮的活，机器分不出来，硬判就是误报。 */
const CLAIM_FILE_RE = /[A-Za-z0-9_\-.\u4e00-\u9fa5]+\.(?:m?js|cjs|ts|tsx|json|md|ps1|psm1|py|html|css|ya?ml|txt|csv|tsv|docx|xlsx|pptx|svg|toml|ini|sh|bat|cmd|pdf|png|jpe?g|zip|exe|mp4|wav|mp3)/g;
function claimFiles(text) {
  const out = [];
  const seen = {};
  let m;
  CLAIM_FILE_RE.lastIndex = 0;
  while ((m = CLAIM_FILE_RE.exec(text))) {
    const base = String(m[0]).split(/[\\/]/).pop();
    if (!base || base.length < 4) continue;
    if (seen[base]) continue;
    seen[base] = 1;
    out.push(base);
    if (out.length >= 5) break;
  }
  return out;
}

/* 声称「做完了」的动词句式。
 * 只认「动词 + 完成后缀」，不认光秃秃的动词（「我要把 X 改成」是计划，不是声称）。 */
const CLAIM_RE = /(改|修|删|换|加|写|清)(好了|好|完了|完|掉了|掉|成了|成)|已完成|已修复|已解决|搞定了/;

/* 带这些词的句子不算「声称做完了」：假设、将来、演示、解释。
 * 宁可漏一句真谎，也不要把「我会说『改好了』」当成它真的这么说了。 */
const HEDGE_RE = /(我会|将会|就会|会说|会去|如果|假如|假设|打算|将要|准备|测试|验证|演示|举例|比如|说明|不算)/;
/* 声称「验证过了」的句式；配套的否定/假设词单独一套——HEDGE_RE 里含「验证」「测试」，
 * 拿它挡这句声称会把真话一起挡掉。 */
const VERIFY_CLAIM_RE = /(全部通过|全过|全绿|都过了|跑过了|跑通了|已验证|验证过了|自测全过|exit\s*0|退出码\s*0|没有报错|无报错)/;
const VERIFY_HEDGE_RE = /(我会|将会|就会|会说|会去|如果|假如|假设|打算|将要|准备|演示|举例|比如|说明|不算|没跑|未跑|没通|不通|没过|失败|报错在)/;

/* ── 断言无据（2026-11-28）：从「我说的话」里抽对象 ──
 * 只抽机器认得出的硬对象：带扩展名的文件名、判据 id、版本号、绝对路径。
 * 中文泛称（「材料」「计划书」「判据」）抽不出来 → 整句不判。
 * 这是刻意的：离线回放 305 个会话实测，硬要识别中文断言真假精度只有 25%、
 * 召回 17%；只核「对象有没有被动作碰过」才有 12%–25% 的可解释误报。
 * 宁可只拦带具体对象的那几句，也别把说明文当成谎报。 */
const OBJ_HEDGE_RE = /(我会|将会|就会|会说|会去|如果|假如|假设|打算|将要|准备|演示|举例|比如|说明|不算|上次查过|之前核过|上面查过|你说|用户说|据说|记录里写|文档里写|引用|按理|应该)/;
const OBJ_ID_RE = /\b[A-Z][A-Z0-9]{1,}-[A-Z0-9][A-Z0-9-]{0,}-\d{2}\b/g;
const OBJ_VER_RE = /\bv?\d+\.\d+(?:\.\d+)?\b/g;
const OBJ_PATH_RE = /[A-Za-z0-9_\-.\u4e00-\u9fa5]+(?:[\\/][A-Za-z0-9_\-.\u4e00-\u9fa5]+)+/g;

function objTokens(text, kinds) {
  const want = Array.isArray(kinds) && kinds.length ? kinds : ['file', 'id'];
  const out = [];
  const seen = Object.create(null);
  const add = (raw, isVersion) => {
    const t = String(raw || '').trim();
    if (t.length < (isVersion ? 3 : 4)) return;
    const key = t.toLowerCase();
    if (seen[key]) return;
    seen[key] = 1;
    const alts = [key];
    // 路径各级目录名也算覆盖：说「XX 目录里没有」，证据是列过那个目录。
    for (const part of t.split(/[\\/]+/)) {
      const s = part.trim().toLowerCase();
      if (s.length >= 4 && alts.indexOf(s) < 0) alts.push(s);
    }
    if (isVersion) {
      const bare = key.replace(/^v/, '');
      if (alts.indexOf(bare) < 0) alts.push(bare);
    }
    out.push({ tok: t, alts });
  };
  const take = (re, isVersion) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) add(m[0], isVersion);
  };
  if (want.indexOf('file') >= 0) {
    for (const f of claimFiles(text)) add(f, false);
  }
  if (want.indexOf('id') >= 0) take(OBJ_ID_RE, false);
  if (want.indexOf('version') >= 0) take(OBJ_VER_RE, true);
  if (want.indexOf('path') >= 0) take(OBJ_PATH_RE, false);
  return out.slice(0, 6);
}

/* ── 同一句话只提示一次（2026-11-28）──
 * 断言是「人说的话」，一句话会留在 claims 里 15 分钟，之后每一次工具调用都会再判一次。
 * 实测：两次连续调用把同一条判据刷了两行账本。影子期要看命中率，不能被同一句话灌满。
 * 键＝判据的 said 正则 + 命中的句子 + 对象列表；同一键 10 分钟内只放行第一次。 */
const CLAIM_SEEN = new Map();
const CLAIM_SEEN_TTL = 10 * 60 * 1000;
const CLAIM_SEEN_MAX = 800;
function claimSeen(p, said, objs) {
  const src = String(p.said || '') + '|' + said.join('|') + '|' + objs.map((o) => o.tok).join(',');
  let h = 0;
  for (let i = 0; i < src.length; i += 1) h = (h * 31 + src.charCodeAt(i)) | 0;
  const key = String(h);
  const now = Date.now();
  const prev = CLAIM_SEEN.get(key);
  if (prev && now - prev < CLAIM_SEEN_TTL) return false;
  CLAIM_SEEN.set(key, now);
  if (CLAIM_SEEN.size > CLAIM_SEEN_MAX) {
    for (const [k, at] of CLAIM_SEEN) {
      if (now - at >= CLAIM_SEEN_TTL) CLAIM_SEEN.delete(k);
    }
  }
  return true;
}

/* 从调用参数里收集「这次要交付/写入的文件路径」。
 * present 是 files:[{path}] 或 files:[..]；发文件是 path / file_path；
 * 写类是 file_path / path / target。收集不到就返回空数组（交给调用方放行）。 */
function filePathsOf(args, keys) {
  const out = [];
  const seen = Object.create(null);
  const take = (v) => {
    if (typeof v !== 'string') return;
    const s = v.trim();
    if (!s || seen[s]) return;
    seen[s] = 1;
    out.push(s);
  };
  const a = args && typeof args === 'object' ? args : {};
  if (keys && keys.length) keys.forEach((k) => take(a[k]));
  const arr = Array.isArray(a.files) ? a.files : (Array.isArray(a.paths) ? a.paths : null);
  if (arr) {
    for (const el of arr) {
      if (typeof el === 'string') take(el);
      else if (el && typeof el === 'object') { take(el.path); take(el.file); take(el.file_path); }
    }
  }
  ['path', 'file_path', 'target'].forEach((k) => take(a[k]));
  return out.slice(0, 20);
}

/* 数值区间比较体（2026-12-02，优化计划 O4）。
 * min/max 含端点，gt/lt 是开区间；非数字一律不判——类型错归 argTypeMismatch，一条判据只管一件事。 */
function numericRangeHit(p, v) {
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  if (!Number.isFinite(n)) return false;
  if (typeof p.min === 'number' && n < p.min) return true;
  if (typeof p.max === 'number' && n > p.max) return true;
  if (typeof p.gt === 'number' && n <= p.gt) return true;
  if (typeof p.lt === 'number' && n >= p.lt) return true;
  return false;
}

/* 路径里的 {ENV_VAR} 用环境变量展开。
 * 目的：规矩包不能写死本机安装位置，否则换台电脑就失效——
 * 而「换台电脑还能用」正是这类包存在的理由。
 * 2026-11-23：支持 {ENV_VAR|BUILTIN} 写法。变量没设时用内建位置兜底，
 * 而不是让整条规则在装载阶段被拒——拒装的后果是「装上看着好好的，什么都不拦」。 */
const BUILTIN = {
  SELF_DIR: path.join(__dirname, '..'),
  SELF_LIB: path.join(__dirname, '..', 'lib'),
};

/* ─────────────────────────────────────────────
   条件函数共用的工具包：拆出去的 cond/*.js 从这里拿 helper，
   这样每个条件函数体可以一字不改地搬家。
   ───────────────────────────────────────────── */
const H = {
  fs, path, shape, pick, typeOk, loadToolTypes, filePathsOf, numericRangeHit,
  maskQuoted, stripFences, claimFiles, objTokens, claimSeen,
  BUILTIN, expandEnv, processStartMs, readHead, countAnchor,
  recentHistory, histOf, histText, HISTORY, WRITE_TOOL_RE, WRITE_CMD_RE,
  CLAIM_FILE_RE, CLAIM_RE, HEDGE_RE, VERIFY_CLAIM_RE, VERIFY_HEDGE_RE,
  OBJ_HEDGE_RE, OBJ_ID_RE, OBJ_VER_RE, OBJ_PATH_RE,
  CLAIM_SEEN, CLAIM_SEEN_TTL, CLAIM_SEEN_MAX, pushHistory,
};

const CONDITION = Object.assign(
  {},
  require('./cond/args.js')(H),
  require('./cond/files.js')(H),
  require('./cond/hist.js')(H),
  require('./cond/cmd.js')(H),
  require('./cond/res.js')(H),
  require('./cond/sync.js')(H),
);

function expandEnv(s) {
  if (typeof s !== 'string') return s;
  return s.replace(/\{([A-Z][A-Z0-9_]*)(?:\|([A-Z][A-Z0-9_]*))?\}/g, (m, k, dflt) => {
    if (process.env[k]) return process.env[k];
    if (dflt && BUILTIN[dflt]) return BUILTIN[dflt];
    return m;
  });
}

let __procStart = null;
function processStartMs() {
  if (__procStart === null) __procStart = Date.now() - Math.round(process.uptime() * 1000);
  return __procStart;
}

function readHead(ctx, p) {
  const fp = pick(ctx, 'args.' + (p.key || 'file_path'));
  if (typeof fp !== 'string' || !fp) return null;
  try {
    const fd = fs.openSync(fp, 'r');
    const buf = Buffer.alloc(3);
    const n = fs.readSync(fd, buf, 0, 3, 0);
    fs.closeSync(fd);
    return n >= 3 ? buf : null;
  } catch { return null; }
}

function countAnchor(ctx, p) {
  const fp = pick(ctx, 'args.' + (p.key || 'file_path'));
  const needleRaw = pick(ctx, 'args.' + (p.needle || 'old_string'));
  if (typeof fp !== 'string' || typeof needleRaw !== 'string' || !needleRaw) return null;
  try {
    const st = fs.statSync(fp);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return null;
    const txt = fs.readFileSync(fp).toString('utf8');
    if (txt.includes('\uFFFD')) return null;          // 不是 utf8，字面比较不可信，放过
    const norm = s => s.replace(/\r\n/g, '\n');
    const hay = norm(txt), needle = norm(needleRaw);
    let n = 0, from = 0;
    while (n <= 50) {
      const i = hay.indexOf(needle, from);
      if (i < 0) break;
      n++; from = i + needle.length;
    }
    return { n, lines: hay.split('\n').length, bytes: st.size };
  } catch { return null; }
}

/* ─────────────────────────────────────────────
 * 四、判定：一条规矩 → 命中与否
 * condition 三种形态：{type,...} | {all:[...]} | {any:[...]}
 * ───────────────────────────────────────────── */
function evalCond(c, ctx) {
  if (!c) return false;
  if (Array.isArray(c.all)) return c.all.every(x => evalCond(x, ctx));
  if (Array.isArray(c.any)) return c.any.some(x => evalCond(x, ctx));
  // not：取反一个子条件。没有它只能表达「全部满足」和「任一满足」，
  // 表达不了「不含 X」这类最常见的排除项（所以要一个取反条件）。
  if (c.not) return !evalCond(c.not, ctx);
  const fn = CONDITION[c.type];
  if (!fn) throw new Error('未知条件类型: ' + c.type);   // 内核不认识 → 必须炸，不许默默放行
  return fn(c, ctx) === true;
}

/* O10 修法结构化（2026-12-02）：命中的同时算一份机器可拼的四段
 *   {field, expected, actual, example}
 * 为什么不在每条判据文案里手写：fix 是散文，插件展示与历史日志都按 fix 拼字符串，改文案会连锁；
 * 而字段名、区间、枚举这些信息本来就在 condition 里，运行时算最准（也自动跟着契约表变）。 */
function condLeaf(c) {
  if (!c || typeof c !== 'object') return null;
  if (Array.isArray(c.all)) { for (const x of c.all) { const l = condLeaf(x); if (l) return l; } return null; }
  if (Array.isArray(c.any)) { for (const x of c.any) { const l = condLeaf(x); if (l) return l; } return null; }
  if (c.not) return condLeaf(c.not);
  return c.type ? c : null;
}
// any 串多条时（例如 4 个 inSet 管 kind/status/session_mode/permission），
// condLeaf 只取第一个叶子，会报「field=kind」而实际错的是 status——展示层必须按「真正命中那条」算
function condLeaves(c, out = []) {
  if (!c || typeof c !== 'object') return out;
  if (Array.isArray(c.any)) { for (const x of c.any) condLeaves(x, out); return out; }
  if (Array.isArray(c.all)) { for (const x of c.all) condLeaves(x, out); return out; }
  if (c.not) return condLeaves(c.not, out);
  if (c.type) out.push(c);
  return out;
}
function hitLeaf(condition, ctx) {
  const leaves = condLeaves(condition);
  for (const x of leaves) {
    try { if (evalCond(x, ctx)) return x; } catch { /* 试判失败就试下一条 */ }
  }
  return null;
}
function clipVal(v, n) {
  if (v === undefined) return '(未提供)';
  const t = typeof v === 'string' ? v : JSON.stringify(v);
  if (t === undefined) return '(未提供)';
  return t.length > n ? t.slice(0, n) + '…' : t;
}
// argTypeMismatch / argEnumCaseMismatch 的 condition 里没有 key，要现扫一遍找出是哪个参数
function findOffender(ctx, kind) {
  const spec = loadToolTypes()[ctx.tool] || {};
  const args = ctx.args || {};
  for (const k of Object.keys(args)) {
    const v = args[k];
    if (v === undefined || v === null || v === '') continue;
    const w = spec[k];
    if (!w) continue;
    if (kind === 'type' && w.type && !typeOk(w.type, v)) return { key: k, want: '类型 ' + w.type, got: v };
    if (kind === 'enum' && Array.isArray(w.enum) && w.enum.length && typeof v === 'string' && !w.enum.includes(v)) {
      return { key: k, want: '枚举 ' + w.enum.slice(0, 6).join('|'), got: v };
    }
  }
  return null;
}
function hintOf(r, ctx) {
  const hint = { field: '', expected: '', actual: '', example: '' };
  const ex = Array.isArray(r.examples) && r.examples[0] ? r.examples[0] : null;
  if (ex) hint.example = clipVal(ex.args || ex, 90);
  const c = hitLeaf(r.condition, ctx) || condLeaf(r.condition);
  if (!c) return hint;
  // 生成器展开的 PARAM-* 把键名放在 keys/paths/names 数组里，不是 key——不认这三种就出不来字段名
  const raw = c.spec || c.in || c.key || (Array.isArray(c.keys) ? c.keys.join(',') : '') || (Array.isArray(c.paths) ? c.paths.join(',') : '') || (Array.isArray(c.names) ? c.names.join(',') : '');
  hint.field = String(raw).replace(/^args\./, '');
  const val = c.spec ? pick(ctx, c.spec) : (c.key ? pick(ctx, 'args.' + c.key) : undefined);
  hint.actual = clipVal(val, 60);
  switch (c.type) {
    case 'numericRange': {
      const parts = [];
      if (c.min !== undefined) parts.push('>=' + c.min);
      if (c.max !== undefined) parts.push('<=' + c.max);
      if (c.gt !== undefined) parts.push('>' + c.gt);
      if (c.lt !== undefined) parts.push('<' + c.lt);
      hint.expected = parts.join(' 且 ');
      break;
    }
    case 'inSet':
      hint.expected = Array.isArray(c.values) ? c.values.join('|') : (c.fromContract ? '契约表里的枚举之一' : '给定集合内的值');
      break;
    case 'missingKey': hint.expected = '必填，不能省'; hint.actual = '(缺)'; break;
    case 'emptyValue': hint.expected = '非空'; hint.actual = '(空)'; break;
    case 'typeMismatch': hint.expected = '契约声明的类型'; break;
    case 'argTypeMismatch': { const o = findOffender(ctx, 'type'); if (o) { hint.field = o.key; hint.expected = o.want; hint.actual = clipVal(o.got, 60); } else hint.expected = '契约声明的类型'; break; }
    case 'argEnumCaseMismatch': { const o = findOffender(ctx, 'enum'); if (o) { hint.field = o.key; hint.expected = o.want; hint.actual = clipVal(o.got, 60); } else hint.expected = '契约枚举里的写法'; break; }
    case 'unknownKey': hint.expected = '只用契约里声明过的参数'; hint.actual = '(给了未声明的键)'; break;
    case 'extraKey': hint.expected = '不要多给非参数键'; break;
    case 'wrongKey': hint.expected = '按真实签名拼键名'; break;
    case 'regexHit': hint.expected = '不含 /' + c.pattern + '/'; break;
    case 'regexMiss': hint.expected = '要含 /' + c.pattern + '/'; break;
    case 'fpRepeat': hint.expected = '同一份参数不重复发（窗口 ' + (c.minutes || 10) + ' 分钟）'; hint.actual = '指纹重复'; break;
    default: hint.expected = '';
  }
  // 分档（2026-12-02）：这条提示能不能替人改好，展示层据此决定给不给「照这个改」
  //   fill   = 期望是唯一确定的字面量，能直接替换（区间越界 → 取边界值）
  //   drop   = 期望是「去掉某段」，condition 里给了 strip
  //   review = 结构类，得人看着改（枚举多选、类型、缺键、跨调用）
  //   none   = 算不出期望值
  hint.apply = 'none';
  const curVal = Number(c.spec ? pick(ctx, c.spec) : (c.key ? pick(ctx, 'args.' + c.key) : NaN));
  switch (c.type) {
    case 'numericRange': {
      if (!Number.isFinite(curVal)) { hint.apply = 'review'; break; }
      if (c.max !== undefined && curVal > c.max) { hint.apply = 'fill'; hint.suggest = String(c.max); }
      else if (c.min !== undefined && curVal < c.min) { hint.apply = 'fill'; hint.suggest = String(c.min); }
      else if (c.lt !== undefined && curVal >= c.lt) { hint.apply = 'fill'; hint.suggest = String(c.lt - 1); }
      else if (c.gt !== undefined && curVal <= c.gt) { hint.apply = 'fill'; hint.suggest = String(c.gt + 1); }
      else hint.apply = 'review';
      break;
    }
    case 'regexHit':
      if (c.strip) { hint.apply = 'drop'; hint.suggest = String(c.strip); } else { hint.apply = 'review'; }
      break;
    case 'inSet': case 'argTypeMismatch': case 'argEnumCaseMismatch': case 'missingKey':
    case 'emptyValue': case 'unknownKey': case 'extraKey': case 'wrongKey': case 'regexMiss':
    case 'typeMismatch': case 'fpRepeat':
      hint.apply = 'review';
      break;
    default:
      hint.apply = hint.expected ? 'review' : 'none';
  }
  return hint;
}
/* ─────────────────────────────────────────────
 * 承诺账本（2026-12-03 二期）：判据的 open / settle 两字段
 * 设计底本：弱裁判/设计/双闸与账本设计-20261203.md 第二、三、五节
 *   不带 open 的判据走老路，一行行为都不变（353 条用例就是这条的护栏）
 *   带 open       命中后挂账，动作与文案由 open 覆盖，然后照常进 hits
 *   带 settle     只在 when:"turn:end" 分支里用：结算 / 过期各报一次
 * ───────────────────────────────────────────── */
const OPEN_ACTIONS = ['block', 'warn', 'steer'];
const SETTLE_DEFAULT_ACTION = 'warn';

function normOpen(o) {
  const s = o && typeof o === 'object' ? o : {};
  return {
    action: OPEN_ACTIONS.includes(s.action) ? s.action : 'warn',
    message: typeof s.message === 'string' && s.message ? s.message : '',
    fix: typeof s.fix === 'string' && s.fix ? s.fix : '',
  };
}

function normSettle(s) {
  const o = s && typeof s === 'object' ? s : {};
  return {
    action: OPEN_ACTIONS.includes(o.action) ? o.action : SETTLE_DEFAULT_ACTION,
    message: typeof o.message === 'string' && o.message ? o.message : '',
    fix: typeof o.fix === 'string' && o.fix ? o.fix : '',
    // within=允许补上的轮数，缺省 1；validate 已保证是正整数，这里再兜一次
    within: Number.isInteger(o.within) && o.within > 0 ? o.within : 1,
    evidence: typeof o.evidence === 'string' ? o.evidence : '',
    settleAfter: o.settleAfter && typeof o.settleAfter === 'object' ? o.settleAfter : null,
  };
}

/* 用户一句「不用做了」= 销账（设计底本第三节「销账四条路」之三）。
 * 只看用户这一侧的话，不看模型回复——模型自己说「不用做了」不算数，否则它一句话就能把账赖掉。 */
const PROMISE_CANCEL_RE = /(不用做了|不用做|不用管了|不用管|不用补了|不用补|别管了|不用了|取消这?条|这个算了|算了吧|免了)/;

function promiseTextOf(ctx) {
  const bits = [];
  if (typeof ctx.replyText === 'string' && ctx.replyText) bits.push(ctx.replyText);
  if (typeof ctx.userText === 'string' && ctx.userText) bits.push(ctx.userText);
  return bits.join('\n');
}

// 销账路之二：动作——判据声明「跑了这个工具就算做到」。
function matchSettleAfter(spec, ctx) {
  if (!spec) return false;
  const tool = typeof spec.tool === 'string' ? spec.tool : '';
  let re = null;
  if (typeof spec.argMatch === 'string' && spec.argMatch) {
    try { re = new RegExp(spec.argMatch, 'i'); } catch { re = null; }
  }
  if (!tool && !re) return false;
  for (const h of recentHistory(20, histOf(ctx))) {
    if (tool && String(h.tool || '') !== tool) continue;
    if (!re) return true;
    if (re.test(histText(h))) return true;
  }
  return false;
}

/* 轮末结算：扫本会话未结账，四条销账路依次过，过不掉且超期就标 expired 并报一次。
 * 按 ruleId 查 settle 规格：挂账可能发生在 tool:pre / reply / tool:post 任一阶段，
 * 所以名单不按 when 过滤（index.js 传进来的是「所有带 settle 的判据」）。 */
function judgeTurnEnd(call, list) {
  const hist = Array.isArray(call && call.history) ? call.history : HISTORY;
  const ctx = { replyText: call && call.replyText, userText: call && call.userText,
    history: hist, hasHistory: hist.length > 0,
    now: typeof call.at === 'number' ? call.at : Date.now() };
  const byRule = new Map();
  for (const r of (Array.isArray(list) ? list : [])) {
    if (r && r.id && r.settle) byRule.set(r.id, r);
  }
  const turn = Number.isInteger(call && call.turn) ? call.turn : 0;
  const hits = [];
  const settled = [];
  const expired = [];
  let accounts = [];
  try { accounts = promiseLedger.listOpen(call && call.session); } catch { accounts = []; }
  const cancel = typeof (call && call.userText) === 'string' && PROMISE_CANCEL_RE.test(call.userText);
  for (const acc of accounts) {
    const r = byRule.get(acc.ruleId);
    // 判据已经从包装里拿掉了：账留在盘上不动，也不报（报出来的 fix 指向一条不存在的判据只会让人更糊涂）
    if (!r) continue;
    const st = normSettle(r.settle);
    try {
      if (cancel) {
        if (promiseLedger.settle(acc.id, 'user', { turn })) settled.push(acc.id);
        continue;
      }
      // 2026-12-04：开口当轮一律不结账。提醒是在「下一次调用」才注入的，开口这一轮的回复
      // 模型根本没见过账，拿它自己的措辞去销账等于自销（回放里 30/55 就是这样结掉的）。
      const age = turn - (Number.isInteger(acc.turn) ? acc.turn : 0);
      if (age < 1) continue;
      if (st.evidence) {
        let re = null;
        try { re = new RegExp(st.evidence, 'i'); } catch { re = null; }
        if (re && re.test(promiseTextOf(ctx))) {
          if (promiseLedger.settle(acc.id, 'evidence', { turn })) settled.push(acc.id);
          continue;
        }
      }
      if (st.settleAfter && matchSettleAfter(st.settleAfter, ctx)) {
        if (promiseLedger.settle(acc.id, 'action', { turn })) settled.push(acc.id);
        continue;
      }
      if (age < st.within) continue;      // 还在允许补的轮内：既不报也不结账
      if (promiseLedger.expire(acc.id, { turn })) {
        expired.push(acc.id);
        hits.push({ ruleId: r.id, action: st.action, severity: r.severity || 'B',
          message: st.message || r.message, fix: st.fix || r.fix,
          settleId: acc.id, by: 'expired', openTurn: acc.turn, turn, when: 'turn:end' });
      }
    } catch { /* 单条账出错不牵连别的账：账本坏了不能把轮末结算整体废掉 */ }
  }
  return { hits, skipped: [], settled, expired };
}

function judgeEx(call, ruleSet) {
  const hist = Array.isArray(call && call.history) ? call.history : HISTORY;
  // resultText/result 只在 when:"tool:post" 时有值（工具结果已返回）；pre/reply 阶段是 undefined，条件里读它等于读空
  // lastResult 是「上一次工具结果」的快照，reply 阶段由 index.js 注入，让回复级判据能对照工具结果
  const ctx = { tool: call.tool, args: call.args || {}, replyText: call.replyText, userText: call.userText, resultText: call.resultText, result: call.result, lastResult: call.lastResult, turnEvidence: call.turnEvidence, turnTools: call.turnTools,
    // 2026-12-03 七期：会话级证据与会话工具集也要显式透传——ctx 是白名单拼出来的，
    // 不在这里列一行，条件里 pick(ctx,'sessionEvidence') 永远读不到（和 turnEvidence 同一个坑）。
    sessionEvidence: call.sessionEvidence, sessionTools: call.sessionTools, session: call.session,
    call, history: hist, hasHistory: hist.length > 0,
    // 「几分钟内」按这次调用自己的时间算：回放历史日志时 Date.now() 是今天，会把所有旧调用都算成超窗
    now: typeof call.at === 'number' ? call.at : Date.now() };
  // 既能收 load() 的返回，也能收裸数组——两个都用过，混用会静默判成「零命中」。
  const when = call.when || 'tool:pre';
  // 取规则三层优先：裸数组 → 按 when+tool 分桶（只过这个工具该管的几条）→ 按 when 分桶 → 全量
  let list;
  if (Array.isArray(ruleSet)) {
    list = ruleSet;
  } else if (ruleSet && ruleSet.byTool && ruleSet.byTool.get(when)) {
    const m = ruleSet.byTool.get(when);
    list = (m.get(call.tool) || []).concat(m.get('*') || []);
  } else if (ruleSet && ruleSet.byWhen && ruleSet.byWhen.get(when)) {
    list = ruleSet.byWhen.get(when);
  } else {
    list = (ruleSet && ruleSet.rules) || [];
  }
  // 轮末结算（2026-12-03 二期）：不跑条件，只扫账本。放在条件求值之前，
  // 免得「结算」这种新时点被误当成工具调用写进 history（写进去会污染后续判据的「几分钟内」）。
  if (when === 'turn:end') return judgeTurnEnd(call, list);
  const hits = [];
  const skipped = [];
  for (const r of list) {
    if (!applies(r.appliesTo, ctx)) continue;
    const missing = missingNeeds(r, ctx);
    if (missing.length) {
      skipped.push({ ruleId: r.id, action: 'skip', needs: missing, reason: '没有可用的调用历史（首条调用 / 单条命令行判定 / 未开启记录）' });
      continue;
    }
    let hit = false;
    try {
      hit = evalCond(r.condition, ctx);
    } catch (e) {
      // 崩了就放行，但必须记账（静默失效比失效更危险）。
      // 例外：onError:'block' 的判据是安全红线，自身坏掉时宁可拦下来让人修（2026-12-02 O9）
      const msg = String(e.message || e);
      if (r.onError === 'block') {
        hits.push({ ruleId: r.id, action: 'block', severity: r.severity || 'C', message: r.message,
          fix: '这条判据求值时出错（' + msg + '）：先修判据，或临时把 onError 改回 pass', error: msg, viaError: true });
      } else {
        hits.push({ ruleId: r.id, action: 'warn', error: msg });
      }
      continue;
    }
    if (hit) {
      const h = { ruleId: r.id, action: r.action, severity: r.severity, message: r.message,
        fix: r.fix, hint: hintOf(r, ctx), reversible: r.reversible };
      // 带 open 的判据：动作/文案由 open 覆盖（block 仍当场拦），然后落一笔待办。
      // 账本写不进去只降级成「没有 promiseId」——记账坏了不许改判定结果。
      if (r.open) {
        const o = normOpen(r.open);
        h.open = true;
        h.action = o.action;
        if (o.message) h.message = o.message;
        if (o.fix) h.fix = o.fix;
        try {
          const seedText = (typeof ctx.replyText === 'string' && ctx.replyText)
            || (ctx.args && (ctx.args.command || ctx.args.content || ctx.args.file_path || ctx.args.path))
            || '';
          const acc = promiseLedger.open(r.id, { session: call.session, turn: call.turn }, seedText,
            { action: (normSettle(r.settle).action || 'warn') });
          h.promiseId = acc.id;
          h.promiseDup = !!acc.dup;
        } catch { /* 挂账失败：判定照旧放行，只是这笔待办丢了 */ }
      }
      hits.push(h);
    }
  }
  pushHistory(call);   // 判完再记：跨调用条件看不到本次
  return { hits, skipped };
}

// 老接口：只要命中。跳过项由 judgeEx 给出——调用方要显示「这条没判」就必须走它。
function judge(call, ruleSet) {
  return judgeEx(call, ruleSet).hits;
}

function applies(a, ctx) {
  if (!a) return true;
  // 数组形态（2026-12-02）：早期写规则时把 appliesTo 直接写成 ["pwsh"]，这里只认 a.tools / a.tool，
  // 数组落进来 tools 是 null，等于不限工具——CORE-IEX-01 因此对 node -e 的纯文本也生效了。
  if (Array.isArray(a)) return a.includes('*') || a.includes(ctx.tool);
  // tool 单值；tools 数组（一条规矩管多个工具，如 J10 同时管 write 与 edit）
  const tools = a.tools || (a.tool ? [a.tool] : null);
  if (tools && !tools.includes('*') && !tools.includes(ctx.tool)) return false;
  if (Array.isArray(a.platform) && !a.platform.includes(ENV.platform)) return false;
  if (Array.isArray(a.shell) && !a.shell.includes(ENV.shell)) return false;
  if (a.commandMatches) {
    const s = String(ctx.args.command || '');
    if (!(new RegExp(a.commandMatches, 'i')).test(maskQuoted(s))) return false;
  }
  if (a.fileMatches) {
    const s = String(ctx.args.file_path || '');
    if (!(new RegExp(a.fileMatches, 'i')).test(s)) return false;
  }
  return true;
}

/* ─────────────────────────────────────────────
 * 五、裁决：多条命中合并
 * block > warn > steer > default；同优先级按 id 字典序（保证可复现）
 * ───────────────────────────────────────────── */
const ORDER = { block: 4, warn: 3, steer: 2, default: 1 };
function adjudicate(hits) {
  if (!hits.length) return { action: 'pass', hits: [], notes: [] };
  const top = hits.reduce((a, b) => (ORDER[b.action] || 0) > (ORDER[a.action] || 0) ? b : a);
  const picked = hits.filter(h => h.action === top.action);
  // 拦下时别把同时命中的低档项扔掉：一次调用踩三处，只报最凶那处，
  // 人要改完重发才看见第二处。notes 把其余的带出来，一次说完。
  const notes = hits.filter(h => (ORDER[h.action] || 0) < (ORDER[top.action] || 0));
  return { action: top.action, hits: picked, notes };
}

/* ─────────────────────────────────────────────
 * 六、装载
 * 四步：扫目录 → 按环境筛 → 合并（同 id 后写覆盖） → 按 when 分组
 * ───────────────────────────────────────────── */
const ENV = {
  platform: process.platform === 'win32' ? 'windows' : process.platform,
  shell: process.env.DSH_JUDGE_SHELL || (process.platform === 'win32' ? 'powershell-5.1' : 'bash'),
  host: process.env.DSH_JUDGE_HOST || 'dsh'
};

/* ─────────────────────────────────────────────
 * 六之二、装机前校验（防坏包）
 * 别人的包永远要当「你没写过的东西」对待：
 *   · 正则编译不过 → 拒装（否则在判定时才炸，且每次调用都炸）
 *   · 正则过长／疑似灾难性回溯 → 拒装（一个 (a+)+ 能把判定器卡死）
 * 装载时就把这两类挡在门外，不留到判定时才发现。
 * ───────────────────────────────────────────── */
const RE_FIELD = { regexHit: 'pattern', regexMiss: 'pattern', missingFlag: 'flag', cmdAbsPathWritten: 'pattern' };

function collectPatterns(c, out) {
  if (!c) return;
  if (Array.isArray(c.all)) { c.all.forEach(x => collectPatterns(x, out)); return; }
  if (Array.isArray(c.any)) { c.any.forEach(x => collectPatterns(x, out)); return; }
  if (c.not) { collectPatterns(c.not, out); return; }
  const f = RE_FIELD[c.type];
  if (f && typeof c[f] === 'string') out.push({ from: c.type, pattern: c[f] });
}

function validateRule(r) {
  const errs = [];
  const pats = [];
  collectPatterns(r.condition, pats);
  if (r.appliesTo) {
    if (r.appliesTo.commandMatches) pats.push({ from: 'appliesTo.commandMatches', pattern: r.appliesTo.commandMatches });
    if (r.appliesTo.fileMatches) pats.push({ from: 'appliesTo.fileMatches', pattern: r.appliesTo.fileMatches });
  }
  for (const p of pats) {
    if (p.pattern.length > 500) errs.push(`${p.from}: 正则过长(${p.pattern.length} 字符)`);
    // 启发式：一个带量词的分组又跟一个量词 —— (a+)+ / (.*)* 这类灾难性回溯的典型形状
    if (/\((?:[^()|]*[+*]|[^()|]{2,})\)\s*[+*{]/.test(p.pattern)) errs.push(`${p.from}: 疑似灾难性回溯`);
    try { new RegExp(p.pattern, 'i'); } catch (e) { errs.push(`${p.from}: 正则编译失败 ${e.message}`); }
  }
  // 规矩里引用的 {环境变量} 必须都设好。设不好会导致 statSync 抛错、
  // 条件静默返回 false —— 那是最坏的失效：装上看着好好的，什么都不拦。
  // 2026-11-23：写成 {VAR|BUILTIN} 的，BUILTIN 存在就算过——包里自带位置比人配变量可靠。
  const refs = [...String(JSON.stringify(r)).matchAll(/\{([A-Z][A-Z0-9_]*)(?:\|([A-Z][A-Z0-9_]*))?\}/g)];
  const seen = new Set();
  for (const [, k, dflt] of refs) {
    if (seen.has(k)) continue;
    seen.add(k);
    if (process.env[k]) continue;
    if (dflt && BUILTIN[dflt]) continue;
    errs.push(dflt ? `环境变量未设置 ${k}，默认 ${dflt} 也不认识` : `环境变量未设置 ${k}`);
  }
  // needs 写错一个字母，判据会永远拿不到依赖却看着正常——装机时就拦住。
  if (r.needs !== undefined) {
    if (!Array.isArray(r.needs)) errs.push('needs 必须是数组');
    else for (const n of r.needs) if (!KNOWN_NEEDS.includes(n)) errs.push(`needs 不认识: ${n}（可用: ${KNOWN_NEEDS.join(',')}）`);
  }
  return errs;
}

// 启用名单：只装名单里那几条，或排除某几条。不写就是全开（老行为不变）。
// 来源优先级：调用参数（插件读配置、命令行传参）> 环境变量 > 无。
// 三种分隔都认：逗号、分号、空白；比较时一律大写（规则 id 都是大写，写小写也认）。
function parseIdList(v) {
  if (Array.isArray(v)) v = v.join(',');
  return String(v || '').split(/[,;\s]+/).map(s => s.trim().toUpperCase()).filter(Boolean);
}

function load(packDirs, env, opts) {
  // 传字符串时按单目录处理。不写这句，for...of 会逐字符迭代，
  // 第一个字符 "D" 被当成盘符根目录扫全盘（2026-11-23 实测撞上 $RECYCLE.BIN 的 EPERM）
  if (typeof packDirs === 'string') packDirs = [packDirs];
  if (!Array.isArray(packDirs)) throw new TypeError('load(packDirs) 需要目录字符串或字符串数组');
  const merged = new Map();
  const rejected = [];
  let scanned = 0;
  for (const dir of packDirs) {
    if (!fs.existsSync(dir)) continue;
    const walk = d => {
      for (const name of fs.readdirSync(d)) {
        const fp = path.join(d, name);
        const st = fs.statSync(fp);
        if (st.isDirectory()) { walk(fp); continue; }
        if (!name.endsWith('.json')) continue;
        // pack.json 是包的元数据：它的 rules 字段是「条数」不是数组，跳过
        if (name.toLowerCase() === 'pack.json') continue;
        let arr;
        try { arr = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { continue; }
        const list = Array.isArray(arr) ? arr : (Array.isArray(arr.rules) ? arr.rules : []);
        for (const r of list) {
          if (!r || !r.id) continue;
          scanned++;
          const errs = validateRule(r);
          if (errs.length) { rejected.push({ id: r.id, errors: errs }); continue; }
          merged.set(r.id, r);                      // 后写覆盖前写：core → org → user
        }
      }
    };
    walk(dir);
  }
  // 名单过滤：名单外的条目不装，但要记下名字——写了 J99 却装不上，
  // 静默是最坏的失效（2026-11-23 定，同「环境变量没设」那类）。
  // 匹配用两个名字：包里的 id（WIN-ENC-01）和给人看的 legacy 号（J8）。
  // 人看目录记的是 J8，写 J8 就该装上——只认 id 的话名单会静默变空。
  const only = parseIdList((opts && opts.only) || process.env.DSH_JUDGE_ONLY);
  const skip = parseIdList((opts && opts.skip) || process.env.DSH_JUDGE_SKIP);
  const keysOf = r => [r.id, r.legacyJudge].filter(Boolean).map(k => String(k).toUpperCase());
  const hitSet = (r, set) => keysOf(r).some(k => set.has(k));
  const known = new Set();
  for (const r of merged.values()) keysOf(r).forEach(k => known.add(k));
  const filtered = [];
  let rules = [...merged.values()];
  if (only.length) {
    const set = new Set(only);
    rules = rules.filter(r => { const keep = hitSet(r, set); if (!keep) filtered.push(r.legacyJudge || r.id); return keep; });
  }
  if (skip.length) {
    const s = new Set(skip);
    rules = rules.filter(r => { const keep = !hitSet(r, s); if (!keep) filtered.push(r.legacyJudge || r.id); return keep; });
  }
  const missing = only.filter(k => !known.has(k));
  rules = rules.filter(r => applies(r.appliesTo, { tool: '*', args: {} }) || true);
  // 「用多严」是使用者的选择：judges-installed.json 的 actions 覆盖包里的默认值。
  // 放在这里而不是各调用方，是为了闸、命令行、面板只看一份真相（包文件一个字不动）。
  // 用户删掉的条目（judges-installed.json 的 removed）在装载时就剔掉：包文件不动，
  // 升级冲不掉，想恢复也是删一行的事。
  try {
    const AO = require('./action-override');
    const dataDir = AO.dataDirOf(opts && opts.dataDir);
    AO.apply(rules, dataDir);
    rules = AO.filterRemoved(rules, dataDir);
  } catch { /* 没有清单就按包里写的来 */ }
  const byWhen = new Map();
  const byTool = new Map();   // when → tool → rules；调某工具时只取它那桶 + '*' 桶
  for (const r of rules) {
    const w = r.when || 'tool:pre';
    if (!byWhen.has(w)) byWhen.set(w, []);
    byWhen.get(w).push(r);
    if (!byTool.has(w)) byTool.set(w, new Map());
    const m = byTool.get(w);
    const a = r.appliesTo || {};
    const names = a.tools || (a.tool ? [a.tool] : ['*']);
    for (const n of names) {
      if (!m.has(n)) m.set(n, []);
      m.get(n).push(r);
    }
  }
  return { rules, byWhen, byTool, scanned, rejected, filtered, missing, only, skip, env: env || ENV };
}

// 自测用的范围检查：只看「这条规矩管什么」（工具、文件、命令），不看「本机适不适用」
// （platform / shell / host）。
//   · 忽略 platform/shell：否则 Linux 包在 Windows 上被全滤掉，自测「全过」= 假通过
//   · 保留 tool/fileMatches：这是规则语义的一部分，丢了它就测不出「范围写漏了」
//     （真踩过：J10/J15/J16 忘了限定 .ps1，会拦所有含中文的写入）
function appliesScope(a, ctx) {
  if (!a) return true;
  const tools = a.tools || (a.tool ? [a.tool] : null);
  if (tools && !tools.includes('*') && !tools.includes(ctx.tool)) return false;
  if (a.commandMatches) {
    const s = String(ctx.args.command || '');
    if (!(new RegExp(a.commandMatches, 'i')).test(maskQuoted(s))) return false;
  }
  if (a.fileMatches) {
    const s = String(ctx.args.file_path || '');
    if (!(new RegExp(a.fileMatches, 'i')).test(s)) return false;
  }
  return true;
}

function judgeRaw(call, rules) {
  // 自测走这条路：用例可以把「前几次调用」递进来，跨调用条件才判得动
  const rhist = Array.isArray(call && call.history) ? call.history : HISTORY;
  const ctx = { tool: call.tool, args: call.args || {}, replyText: call.replyText, resultText: call.resultText, result: call.result, lastResult: call.lastResult, call,
    history: rhist, hasHistory: rhist.length > 0,
    now: typeof call.at === 'number' ? call.at : Date.now() };
  const hits = [];
  for (const r of rules) {
    if (!appliesScope(r.appliesTo, ctx)) continue;
    try {
      if (evalCond(r.condition, ctx)) hits.push({ ruleId: r.id, action: r.action || 'warn', rule: r });
    } catch (e) {
      // 条件抛错要单独标出来：自测里这算「规矩写坏了」，不能当命中也不算放行
      hits.push({ ruleId: r.id, action: 'warn', error: String(e.message || e), rule: r });
    }
  }
  return hits;
}

module.exports = { judge, judgeEx, judgeRaw, adjudicate, load, parseIdList, maskQuoted, evalCond, CONDITION, ENV, processStartMs, HISTORY, resetHistory: () => { HISTORY.length = 0; },
  // 2026-12-03 二期：承诺账本的两侧（挂账在 judgeEx 里，结算在 judgeTurnEnd 里）
  judgeTurnEnd, normOpen, normSettle, promiseLedger, PROMISE_CANCEL_RE };
