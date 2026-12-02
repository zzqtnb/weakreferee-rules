/**
 * dsh-judge-gate — 弱裁判的事前闸（Host 半边）。
 *
 * 干的事只有一件：在每次工具调用真正执行之前，拿包内自带的参数约束表
 * （<插件目录>/lib/paramcheck.js，判据 J3 的唯一实现）核一遍形态，
 * 拦下就返回拒绝理由，让模型在没有发出去的时候就收到「缺哪个键」。
 *
 * 为什么用 guard 而不是 pre-execute 监听器：
 *   ctx.tools.guard() 是同步的、单调的守卫——返回字符串即拒绝，后续监听器
 *   无法把拒绝翻成允许。判据就该是这个性质：能判的不用等人点头。
 *   同步也意味着它能在毫秒级跑完（实测脚本形态 45–60 ms 含进程启动，
 *   进程内直接 require 后是微秒级），不会拖慢任何调用。
 *
 * 2026-11-22 自包含改造（为了能给别人装）：
 *   原来四处写死本机绝对路径（paramcheck、日志、新引擎、契约表目录），换台机器
 *   既找不到也不报错，继续「通过」——静默失效比拦错更贵。现在全部以本文件所在
 *   目录（__dirname 等价物）为基准，运行零件随包发：lib/ engine/ rules/。
 *
 * 三条安全约定（每一条都对应一次踩过的坑）：
 *   1. 自己崩了要放行，不能把工具调用卡死——所有异常一律 return undefined。
 *      闸的价值上限是「少犯错」，代价下限不能是「用不了」。
 *   2. 只有「拦下」才拒绝；「未验」（表里没收录这个工具）与「通过」都不拦。
 *      未验不闸是这套东西的立身之本：分不出「我不懂」和「没问题」时别装懂。
 *   3. 每一次判定都写一行 tsv，不管拦没拦——不然「闸是不是开着」这件事
 *      只能靠记性，那正是跳过死的入口。日志路径按「配置 > 环境变量 > 包内 data/ >
 *      DSH_HOME > 家目录 > 临时目录」逐个试写，全写不进去才降级并在日志里喊一声。
 *
 * 配置（在 profile 的 cordis.patch.yml 里按 id: judge-gate 覆盖，本机不必写）：
 *   paramcheckPath  参数约束表路径，默认 <包>/lib/paramcheck.js
 *   logPath         tsv 日志路径（时间/通道/工具/三态/理由/耗时ms），默认自动挑一个写得进的
 *   enforce         true＝拦下即拒；false＝只记不拦（影子模式，先用它验一版）
 *   skip            永不接管的工具名列表
 */

import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir, tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { appendHits } from './engine/hitlog.js';

export const name = 'judge-gate';

// 2026-11-19 18:30 加：本机所有用到 ctx.tools 的插件都声明了这个（dsh-cad:15、
// dsh-cite:16、dsh-ffmpeg:17），只有我们没写。实测现象是「模块被 import、apply 从未调用」，
// 与「依赖声明缺失导致宿主不去实例化」完全吻合，故先补齐再验。
export const inject = ['tools'];

// ── 包内零件位置：一切相对本文件，不认任何本机绝对路径 ─────────────────
const SELF_PATH = fileURLToPath(import.meta.url);
const SELF_DIR = dirname(SELF_PATH);

// O15b（2026-12-02）：常驻判据「同一会话只提一次」。
// 依据是再犯率实测：四条常驻判据占全部命中的六成以上、97.7% 是同一会话里反复提同一句，
// 人早知道的事再说一遍只是占屏幕。名单在 data/once-rules.json（文件不存在＝功能关闭），
// 拦下档永不折叠；折叠只是不再重复说，账本照记、统计照样数得到。
let onceCache = { mtime: 0, ids: new Set(), dayIds: new Set() };
function foldOnce(top, idOf, call) {
  const file = join(SELF_DIR, 'data', 'once-rules.json');
  let st;
  try { st = statSync(file); } catch { return []; }
  if (st.mtimeMs !== onceCache.mtime) {
    try {
      const cfg = JSON.parse(readFileSync(file, 'utf8'));
      onceCache = { mtime: st.mtimeMs, ids: new Set(cfg.rules || []), dayIds: new Set(cfg.dayRules || []) };
    } catch { return []; }
  }
  if (!onceCache.ids.size && !onceCache.dayIds.size) return [];
  // 会话键自己算，不借 apply 里的 sessionOf/sidOf——那俩是 apply 内部的局部函数，
  // 模块级的 foldOnce 引用它们就直接 ReferenceError（2026-12-02 实测：折叠整段静默失效、
  // warn-seen.json 一直不生成，就是这一句在抛）。825 行传进来的 session 已经是字符串。
  const rawSession = call && call.session;
  const key = (typeof rawSession === 'string' && rawSession)
    || (rawSession && (rawSession.id || rawSession.sessionId || rawSession.sid))
    || ('d' + new Date().toISOString().slice(0, 10));
  const seenFile = join(SELF_DIR, 'data', 'warn-seen.json');
  let seen = {};
  try { seen = JSON.parse(readFileSync(seenFile, 'utf8')) || {}; } catch { seen = {}; }
  const folded = [];
  let dirty = false;
  for (const h of top) {
    const id = idOf(h);
    if (h.action === 'block' || !(onceCache.ids.has(id) || onceCache.dayIds.has(id))) continue;
    // dayRules 里的判据按天只提一次（跨会话也算过），其余按会话只提一次
    const isDay = onceCache.dayIds.has(id);
    const k = (isDay ? 'DAY|' + new Date().toISOString().slice(0, 10) : key) + '|' + id;
    if (seen[k]) { folded.push(id); continue; }
    seen[k] = 1;
    dirty = true;
  }
  if (dirty) {
    try {
      mkdirSync(dirname(seenFile), { recursive: true });
      writeFileSync(seenFile, JSON.stringify(seen), 'utf8');
    } catch { /* 记不住就退化成每条都提示，不算错 */ }
  }
  return folded;
}
// S5（2026-12-02 批次六）：settle 名单——名单里的判据一律「静默结账」。
// 与 foldOnce 的分工：折叠只管「同会话第二次起」，settle 是「这类判据永远只进账本、不占对话」。
// 名单在 data/settle-rules.json（文件不存在＝功能关闭）。只对 warn/steer 生效，block 永不结账。
let settleCache = { mtime: 0, ids: new Set() };
function settleList() {
  const file = join(SELF_DIR, 'data', 'settle-rules.json');
  let st;
  try { st = statSync(file); } catch { return []; }
  if (st.mtimeMs !== settleCache.mtime) {
    try {
      const cfg = JSON.parse(readFileSync(file, 'utf8'));
      settleCache = { mtime: st.mtimeMs, ids: new Set(cfg.rules || []) };
    } catch { return []; }
  }
  return [...settleCache.ids];
}

const LIB_DIR = join(SELF_DIR, 'lib');          // paramcheck.js + 三份契约表
const ENGINE_DIR = join(SELF_DIR, 'engine');    // 规则包版引擎（旁路用）
const RULE_DIRS = [                             // 三包规则：core / windows-powershell / dsh-host
  join(SELF_DIR, 'rules', 'core'),
  join(SELF_DIR, 'rules', 'windows-powershell'),
  join(SELF_DIR, 'rules', 'dsh-host'),
];

// 规则包 DSH-STALE-JUDGE-01 的条件里引用了 {DSH_JUDGE_TOOLS_DIR}；装载时校验
// 「引用的环境变量必须已设置」，不设就整条被拒装（实测 13/14，静默少一条）。
// 它指的是契约表所在目录，随包就是 lib/。
if (!process.env.DSH_JUDGE_TOOLS_DIR) process.env.DSH_JUDGE_TOOLS_DIR = LIB_DIR;

// ── J14（2026-11-23 加）：动手前先查自己建的系统。
//    判的是「这一次活属于哪一档，那一档该做的自查做没做」，不是「他有没有查过」。
//    记账放闸自己手里（gate-marks.json），不去读会话存档——闸在 dispatch 前是同步的，
//    看不到历史，但看得到自己上一次写了什么。
//    影子期形态：只写自己的 j14.log，一行一次，**不往拦截.tsv 里添行**——P6 淹过一次账本
//    （7 天 2089 条），同类错误不犯第二次。判据库里 J14 仍记「影子期只记不拦」。
let MARKS_FILE = process.env.DSH_JUDGE_MARKS || join(SELF_DIR, 'data', 'gate-marks.json');
let J14_LOG = process.env.DSH_JUDGE_J14_LOG || join(dirname(MARKS_FILE), 'j14.log');let J6_LOG = process.env.DSH_JUDGE_J6_LOG || join(dirname(MARKS_FILE), 'j6.log');
// J15 影子（2026-11-24 加）：工具返回失败之后，模型有没有当没看见接着干。
//    只记失败的：成功调用占绝大多数，全记会把文件刷成日志垃圾。
//    只记不拦：判断「无视」靠启发式，影子期先看清长什么样，再谈要不要拦。
let J15_LOG = process.env.DSH_JUDGE_J15_LOG || join(dirname(MARKS_FILE), 'j15.log');
// J6 的账只活在这个进程里：按住户进程启动划「本轮」，重启即清空，不落盘。
// 存 Map 不存数组：同一个文件读多次只留最后一次「什么时候看的」。
const J6_INPUTS = new Map();   // path -> { mtime, at }
const J6_WROTE = new Set();    // 本轮写过的目标 path
const J6_SAID = new Set();     // 已经提示过的 path@mtime，同一份旧文件不反复刷
const J6_MAX = 200;
// 输入排除：宿主自己的依赖/装载目录不是业务输入，记进来只会淹掉真信号。
// 可用 DSH_JUDGE_J6_IGNORE 覆盖（分号分隔，小写匹配）。
const J6_IGNORE = (process.env.DSH_JUDGE_J6_IGNORE || '\\node_modules\\;\\resources\\app\\;\\dsh-home\\')
  .split(';').map((s) => s.trim().toLowerCase()).filter(Boolean);
const MARK_TTL_MS = 60 * 60 * 1000;
const MARK_ALIASES = (process.env.DSH_JUDGE_MARK_WORDS || 'know-hit,know.cmd,know')
  .split(',').map((s) => s.trim()).filter(Boolean);
const MARK_FAMILY = [
  ['know-hit', MARK_ALIASES],
  ['check-dup', ['check-dup', 'check.ps1']],
  ['dsh-health', ['dsh-health']],
];
const TIER_NEEDS = { 2: ['know-hit'], 3: ['know-hit', 'check-dup'], 4: ['know-hit', 'check-dup', 'dsh-health'] };
const SOFT_DIR = /(_tmp|经验库|回收站|Temp|temp)[\\/]/;
const SCRIPT_EXT = /\.(ps1|js|cjs|mjs|json)$/i;
const WRITE_VERB = /(Out-File|Set-Content|Add-Content|Tee-Object|Export-Csv|Export-Clixml|Copy-Item|Move-Item|Remove-Item|New-Item|Rename-Item|Compress-Archive|\[IO\.File\]::WriteAll|git (commit|push|reset))/i;

function readMarks() {
  try { return JSON.parse(readFileSync(MARKS_FILE, 'utf8')) || {}; } catch { return {}; }
}

function writeMarks(obj) {
  try {
    mkdirSync(dirname(MARKS_FILE), { recursive: true });
    const tmp = MARKS_FILE + '.tmp';
    writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    renameSync(tmp, MARKS_FILE);
    return true;
  } catch { return false; }
}

// 这次调用本身是不是在跑自查工具：是就登记时间戳（先记账，再判这次活）
function markSelfCheck(exec) {
  if ((exec.name || '') !== 'pwsh') return false;
  const a = exec.arguments;
  if (!a || typeof a !== 'object') return false;
  const cmd = String(a.command || a.cmd || '');
  if (!cmd) return false;
  if (/Select-String|findstr|\bgrep\b|Get-Content -Raw.*know-hit/i.test(cmd)) return false;  // 只是提到，不是在跑
  const hit = MARK_FAMILY.filter(([, aliases]) => aliases.some((w) => cmd.includes(w)));
  if (!hit.length) return false;
  const marks = readMarks();
  const t = Date.now();
  for (const [key] of hit) marks[key] = t;
  writeMarks(marks);
  return true;
}

function tierInfo(exec) {
  const name = exec.name || '';
  const a = exec.arguments;
  const isObj = !!a && typeof a === 'object';
  const cmd = isObj ? String(a.command || a.cmd || '') : '';
  const paths = [];
  if (isObj) {
    for (const k of ['file_path', 'path', 'destination', 'output_path', 'outputDir']) {
      if (typeof a[k] === 'string') paths.push(a[k]);
    }
    if (Array.isArray(a.files)) for (const f of a.files) if (f && typeof f.path === 'string') paths.push(f.path);
  }
  // 4 档：改脚本或判据
  if ((name === 'write' || name === 'edit') && paths.some((p) => SCRIPT_EXT.test(p))) return { tier: 4, why: '改脚本/配置' };
  if (name === 'pwsh' && /工具脚本|系统\\脚本|判据库|rules\.json/.test(cmd) && WRITE_VERB.test(cmd)) return { tier: 4, why: '命令改脚本/判据' };
  // 3 档：交付/收尾
  if (['present', 'dsh_im_return_file', 'office_edit', 'office_save', 'novel_write_chapter'].includes(name)) return { tier: 3, why: '交付/收尾' };
  if ((name === 'write' || name === 'edit') && paths.some((p) => /交付区|自动化报告|资产\\交付|系统\\报表/.test(p))) return { tier: 3, why: '写交付区/报告' };
  // 2 档：动正式位置（写 _tmp / 经验库 / 回收站 不算）
  if (name === 'pwsh' && WRITE_VERB.test(cmd) && !SOFT_DIR.test(cmd)) return { tier: 2, why: '命令动文件' };
  if ((name === 'write' || name === 'edit') && paths.some((p) => /[\\/]/.test(p) && !SOFT_DIR.test(p))) return { tier: 2, why: '写正式位置' };
  return null;
}

function j14Check(exec) {
  const t = tierInfo(exec);
  if (!t) return null;
  const need = TIER_NEEDS[t.tier] || [];
  if (!need.length) return null;
  const marks = readMarks();
  const now = Date.now();
  const missing = need.filter((k) => !marks[k] || now - marks[k] > MARK_TTL_MS);
  if (!missing.length) return null;
  return { tier: t.tier, why: t.why, missing };
}

function noteJ14(exec, hit) {
  try {
    mkdirSync(dirname(J14_LOG), { recursive: true });
    const a = exec.arguments;
    const brief = a && typeof a === 'object'
      ? String(a.file_path || a.path || a.command || a.instructions || '').replace(/\s+/g, ' ').slice(0, 120)
      : '';
    appendFileSync(J14_LOG, [nowStamp(), exec.name || '?', 'T' + hit.tier, hit.why, hit.missing.join('/'), brief].join('\t') + '\n', 'utf8');
  } catch { /* 记不进去不影响判定 */ }
}


// ── J6 影子：拿现成文件往下做之前，先确认它是这一回的 ─────────────────────────
// 判法：read 时记下文件的 mtime；等到有写动作时，找出「本轮读过、mtime 早于宿主启动、
// 本轮又没重写过」的输入。这种文件多半是上次留下的，用它产出之前该再看一眼。
// 只写 j6.log，不进拦截.tsv，也不拦——它和 J14 一样先看一段时间冤不冤。
function j6TrackFile(p) {
  if (!p || typeof p !== 'string') return;
  if (!/[\\/]/.test(p)) return;                       // 只认带路径的，光文件名判不了
  if (SOFT_DIR.test(p)) return;                        // _tmp / 经验库 / 回收站的输入不算
  if (J6_IGNORE.some((s) => p.toLowerCase().includes(s))) return;  // 宿主自己的依赖/装载目录不算输入
  try {
    const m = statSync(p).mtimeMs;
    if (J6_INPUTS.size >= J6_MAX && !J6_INPUTS.has(p)) {
      const first = J6_INPUTS.keys().next();
      if (!first.done) J6_INPUTS.delete(first.value);
    }
    J6_INPUTS.set(p, { mtime: m, at: Date.now() });
  } catch { /* 文件不在就算了 */ }
}

function j6TrackRead(exec) {
  if ((exec.name || '') !== 'read') return false;
  const a = exec.arguments;
  if (!a || typeof a !== 'object') return false;
  j6TrackFile(a.file_path || a.path);
  return true;
}

function j6TrackWrite(exec) {
  const name = exec.name || '';
  const a = exec.arguments;
  if (!a || typeof a !== 'object') return false;
  if (name === 'write' || name === 'edit') {
    const p = a.file_path || a.path;
    if (typeof p === 'string' && p) J6_WROTE.add(p);
    return true;
  }
  if (name !== 'pwsh') return false;
  const cmd = String(a.command || a.cmd || '');
  // 命令里源和目标长得一样（Copy-Item a b），分不清谁被写，
  // 所以命令只当「有写动作」的信号，目标一律不记：宁可对 Copy-Item a a 误报一次，
  // 也不要把正在用的输入当成「本轮已重写」而放过。只记不拦，这点噪音能忍。
  return WRITE_VERB.test(cmd);
}

function j6Check(exec) {
  if (!J6_INPUTS.size) return null;
  if (!j6TrackWrite(exec)) return null;                // 只有写动作才看得见「产出」
  const out = [];
  for (const [p, v] of J6_INPUTS) {
    if (J6_WROTE.has(p)) continue;                     // 本轮改过它，就是这一回的
    if (v.mtime > BOOT_AT - 2000) continue;            // 启动之后写的，不旧
    const key = p + '@' + Math.round(v.mtime);
    if (J6_SAID.has(key)) continue;
    J6_SAID.add(key);
    out.push({ path: p, mtime: v.mtime });
    if (out.length >= 3) break;
  }
  return out.length ? out : null;
}

function noteJ6(exec, hit) {
  try {
    mkdirSync(dirname(J6_LOG), { recursive: true });
    const a = exec.arguments;
    const target = a && typeof a === 'object'
      ? String(a.file_path || a.path || a.command || '').replace(/\s+/g, ' ').slice(0, 80)
      : '';
    for (const h of hit) {
      appendFileSync(J6_LOG, [nowStamp(), 'T6', h.path, stampOf(h.mtime), exec.name || '?', target].join('\t') + '\n', 'utf8');
    }
  } catch { /* 记不进去不影响判定 */ }
}

const DEFAULTS = {
  paramcheckPath: join(LIB_DIR, 'paramcheck.js'),
  logPath: '',          // 空串＝由 resolveLogPath() 按候选顺序挑第一个写得进的
  enforce: true,
  skip: [],
};

// ── P6 自检（2026-11-20 加）：判据代码比宿主新，说明改了没重启，闸跑的还是旧逻辑。
//    这种失效最阴——它不报错，继续「通过」，你会以为新判据已经上膛。
//    宿主启动时刻用 process.uptime() 倒推，不用查进程表。
//    2026-11-20 23:40 扩：从「只看 paramcheck.js」扩到「判据链上所有启动时读一次的文件」。
//    paramcheck.js 第 9／16／24 行把三个表全在模块加载时读进常量（T/GEN/TYPES），
//    改 json 不重启，跑的同样是旧表——只盯 .js 盯不住这一半。
const BOOT_AT = Date.now() - process.uptime() * 1000;
let staleBlockedKey = '';   // 同一批文件同一 mtime 只拦一次：拦是为了让你看见，不是为了把活卡死
let staleSuppressed = 0;    // 2026-11-23：同 key 再出现不再逐条记（实测 7 天记了 2089 条，淹掉别的判据）

function watchList(paramcheckPath) {
  const dir = dirname(paramcheckPath);
  return [
    { path: paramcheckPath, label: 'paramcheck.js' },
    { path: join(dir, 'tool-params.json'), label: 'tool-params.json' },
    { path: join(dir, 'tool-schema.json'), label: 'tool-schema.json' },
    { path: join(dir, 'tool-types.json'), label: 'tool-types.json' },
    { path: SELF_PATH, label: 'dsh-judge-gate/index.js' },
  ];
}

function probeStale(paramcheckPath) {
  // 一次 statSync 是微秒级，不做缓存：原设计带 5 秒缓存，实测「刚改完、5 秒内发的第一条命令」
  // 判不到，而那一刻正是最该发现的时候。
  const hit = [];
  for (const w of watchList(paramcheckPath)) {
    try {
      const m = statSync(w.path).mtimeMs;
      if (m > BOOT_AT + 2000) hit.push({ path: w.path, label: w.label, mtime: m });
    } catch { /* 文件不存在＝没启用这一份，不算过期 */ }
  }
  if (!hit.length) return null;
  hit.sort((a, b) => b.mtime - a.mtime);
  return hit;
}

function stampOf(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function nowStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function oneLine(s, max = 60) {
  const t = String(s ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

// ── 日志落点：逐个候选试写，第一个写得进的就是它 ────────────────────────
// 为什么这么做：别人机器上没有本机那个目录，写不进去也不吭声，等于闸在裸奔。
function probeWritable(fp) {
  try {
    mkdirSync(dirname(fp), { recursive: true });
    appendFileSync(fp, '', 'utf8');
    return true;
  } catch { return false; }
}

function resolveLogPath(preferred) {
  const cands = [];
  if (preferred) cands.push(preferred);
  if (process.env.DSH_JUDGE_LOG) cands.push(process.env.DSH_JUDGE_LOG);
  cands.push(join(SELF_DIR, 'data', '拦截.tsv'));                       // 包内，随装随用
  if (process.env.DSH_HOME) cands.push(join(process.env.DSH_HOME, 'logs', 'judge-gate', '拦截.tsv'));
  try { cands.push(join(homedir(), '.dsh-judge-gate', '拦截.tsv')); } catch { /* homedir 取不到就跳过 */ }
  try { cands.push(join(tmpdir(), 'dsh-judge-gate', '拦截.tsv')); } catch { /* 同上 */ }
  for (let i = 0; i < cands.length; i++) {
    if (probeWritable(cands[i])) return { path: cands[i], moved: i > 0, tried: cands };
  }
  return { path: null, moved: true, tried: cands };
}

export function apply(ctx, config) {
  // 总开关（2026-12-02）：锁死时的一键停用入口。三通道任一为真即整体不装——
  // 环境变量 DSH_JUDGE_DISABLE=1 / 开关文件（默认包根往上两级的 GATE-OFF，即 <弱裁判根>/GATE-OFF）/ check.cjs --off。
  // 停用时连钩子都不注册：事前判定、事后判定、回复检查全部不跑，宿主开销归零。
  {
    const offFile = process.env.DSH_JUDGE_OFF_FILE
      || join(dirname(SELF_PATH), '..', '..', 'GATE-OFF');
    const v = String(process.env.DSH_JUDGE_DISABLE || '').trim().toLowerCase();
    let off = v === '1' || v === 'true' || v === 'on' || v === 'yes';
    if (!off) { try { off = existsSync(offFile); } catch { off = false; } }
    if (off) {
      try { ctx.logger?.warn?.('[judge-gate] 已停用（GATE-OFF / DSH_JUDGE_DISABLE）：本次不装任何判据，删掉开关文件或 unset 变量后重启恢复'); } catch { }
      return;
    }
  }
  const opts = { ...DEFAULTS, ...(config || {}) };
  const skip = new Set(Array.isArray(opts.skip) ? opts.skip : []);
  // 判据名单（2026-11-23）：插件主判定也按名单走 —— 名单写进 env，paramcheck 加载时读。
  // 注意 opts.skip 是「跳过哪个工具」，判据名单用 only / skipJudges，两者别混。
  if (!process.env.DSH_JUDGE_ONLY && opts.only) {
    process.env.DSH_JUDGE_ONLY = Array.isArray(opts.only) ? opts.only.join(',') : String(opts.only);
  }
  if (!process.env.DSH_JUDGE_SKIP && opts.skipJudges) {
    process.env.DSH_JUDGE_SKIP = Array.isArray(opts.skipJudges) ? opts.skipJudges.join(',') : String(opts.skipJudges);
  }

  // ── 载入判据实现。载不进来不能装没事：第一次调用拦一下并说明原因，之后放行。
  //    （原实现是直接 return，宿主日志里一行 warn，模型侧完全无感——这就是静默失效。）
  let check = null;
  let checkText = null;
  let loadError = '';
  try {
    if (!existsSync(opts.paramcheckPath)) throw new Error(`参数表不存在: ${opts.paramcheckPath}`);
    const pc = createRequire(import.meta.url)(opts.paramcheckPath);
    check = pc.check;
    if (typeof check !== 'function') throw new Error('paramcheck.js 没有导出 check()');
    // 2026-11-20 加：J8/J9/J10 从错误库搬来的文本判据；没导出就当没有，不影响 J3
    checkText = typeof pc.checkText === 'function' ? pc.checkText : null;
  } catch (err) {
    loadError = oneLine(err && err.message ? err.message : err, 200);
    ctx.logger?.warn?.(`[judge-gate] 判据未载入：${loadError}`);
  }

  const logRes = resolveLogPath(opts.logPath);
  const logPath = logRes.path;
  // J14 的三个落点跟账本走：拦截.tsv 在哪，j14.log 与 gate-marks.json 就放隔壁。
  // 这样换机器、换工作区都不用改路径，周报也只要知道账本在哪就能找到这条账。
  if (!process.env.DSH_JUDGE_MARKS && logPath) MARKS_FILE = join(dirname(logPath), 'gate-marks.json');
  if (!process.env.DSH_JUDGE_J14_LOG && logPath) J14_LOG = join(dirname(logPath), 'j14.log');
  if (!process.env.DSH_JUDGE_J6_LOG && logPath) J6_LOG = join(dirname(logPath), 'j6.log');
  if (logPath && logRes.moved) {
    ctx.logger?.warn?.(`[judge-gate] 配置的日志路径写不进，改用 ${logPath}（试过：${logRes.tried.join(' | ')}）`);
  }
  if (!logPath) {
    ctx.logger?.warn?.('[judge-gate] 一个日志落点都写不进去，判定照跑但没有 tsv 账本；试过：' + logRes.tried.join(' | '));
  }

  const log = (row) => {
    if (!logPath) return;
    try {
      appendFileSync(logPath, row.join('\t') + '\n', 'utf8');
    } catch { /* 写不进去不影响判定 */ }
  };

  // ── J15 影子：观测工具结果，只记「失败的那一次」和「失败之后又直接写文件的那一下」。
  //    为什么用 tools/result 而不是 post-execute：result 是只观测的事件，改不了任何东西，
  //    最坏情况是这段代码抛错（已 catch），不可能把调用结果弄坏。
  //    5 MB 滚动：超了改名 .1 再重开，只留一份旧账。
  // A3（2026-11-25）：会话小本子。跨调用判据要的「刚才调了什么」从这里来，
  //   不再只靠 judge.js 的进程内缓存（重启即丢，命令行/回放也看不到）。
  const HS = createRequire(import.meta.url)(join(ENGINE_DIR, 'history.js'));
  // 2026-11-25：形态累计（engine/live.js）。闸每天在跑，顺手记一笔「这次属于哪种毛病」，
  //   供人回头看有没有反复出现而没人管的形态。它不判、不拦、不改任何判定结果；
  //   调用处整段包 try，它自己抛错也不牵连下面那 33 条。
  const LIVEMINE = createRequire(import.meta.url)(join(ENGINE_DIR, 'live.js'));
  const HIST_DIR = process.env.DSH_JUDGE_HISTORY_DIR || join(dirname(MARKS_FILE), 'history');
  // 会话 id 从宿主对象上顺着找，找不到就退回环境变量，再找不到就共用一个文件——
  // 退化了也还能用，只是不同会话的历史会混在一起（日志里能看见文件名，不会悄悄发生）。
  const sessionOf = (exec) => {
    try {
      // 传进来的可能就是已经算好的会话名（判据调用处只带 session 字段）——原样用，
      // 否则会退回进程级默认值，多个会话的历史糊进同一个文件。
      if (typeof exec === 'string' && exec) return exec;
      const a = exec && (exec.sessionId || exec.threadId || (exec.agent && (exec.agent.sessionId || exec.agent.id)));
      return String(a || process.env.DSH_SESSION_ID || 'unknown');
    } catch { return 'unknown'; }
  };
  // 调用身份（2026-11-30）：宿主若在 exec 上带 call id，就一路传到小本子，让「哪次调用 ↔ 哪次结果」
  // 按 id 配对，而不是按「工具名 + 参数指纹」猜。宿主不给也没关系——history.js 退回指纹匹配，
  // 并在同指纹有两条以上未回填时标 amb，由 CORE-HIST-AMBIGUOUS-01 报出来。
  const callIdOf = (exec) => {
    try {
      if (!exec || typeof exec !== 'object') return null;
      const v = exec.id || exec.callId || exec.toolCallId
        || (exec.call && (exec.call.id || exec.call.callId)) || null;
      return v === null || v === undefined ? null : String(v);
    } catch { return null; }
  };
  // 键名探针（只记键名，不记值）：宿主给不给 call id，重启后看这一行日志就知道，不必反推。
  // 一个进程只写一行，DSH_JUDGE_KEYS_PROBE=0 可关。
  let keysProbed = false;
  const probeExecKeys = (exec) => {
    if (keysProbed || (process.env.DSH_JUDGE_KEYS_PROBE || '1') === '0') return;
    keysProbed = true;
    try {
      const keys = exec && typeof exec === 'object' ? Object.keys(exec).sort().join(',') : '(not-object)';
      mkdirSync(dirname(J15_LOG), { recursive: true });
      appendFileSync(J15_LOG, [nowStamp(), '探针', 'exec 键名', keys.slice(0, 600), 'callIdOf=' + String(callIdOf(exec))].join('\t') + '\n', 'utf8');
    } catch { /* 探针失败不影响判定 */ }
  };
  const J15_MAX = 5 * 1024 * 1024;
  let lastFail = null;   // { tool, at }
  const j15Write = (fields) => {
    try {
      mkdirSync(dirname(J15_LOG), { recursive: true });
      try { if (statSync(J15_LOG).size > J15_MAX) renameSync(J15_LOG, J15_LOG + '.1'); } catch { /* 还没建过 */ }
      appendFileSync(J15_LOG, [nowStamp(), ...fields].join('\t') + '\n', 'utf8');
    } catch { /* 记账坏了不影响干活 */ }
  };
  const resultLooksFailed = (r) => {
    if (!r) return false;
    if (r.isError === true) return true;
    let text = '';
    try {
      if (typeof r.content === 'string') text = r.content;
      else if (Array.isArray(r.content)) text = r.content.map((x) => (x && (x.text || x.content)) || '').join(' ');
      else if (r.value !== undefined) text = JSON.stringify(r.value);
    } catch { text = ''; }
    const t = String(text).trim();
    if (t === '') return true;
    return /(^|\s)Error[:：]|\bnot found\b|no such file|不存在|读取失败/i.test(t.slice(0, 400));
  };
  // 逃生门：设 DSH_JUDGE_J15=0 就完全跳过这段（等于这段代码不存在），不用改文件。
  // 为什么挂在 agent 作用域：dsh-tools 发 tools/result 时用的是 scopeTarget(this, exec.agent)，
  // 广播目标落在 agent 上，插件根 ctx 收不到（2026-11-24 实测：根 ctx 挂上去一行都没记）。
  // 所以两件事都做：现有 agent 挨个挂，之后新来的靠 agent/created。
  if ((process.env.DSH_JUDGE_J15 || '1') !== '0') {
    const onResult = (exec, result) => {
      try {
        const failed = resultLooksFailed(result);
        // 成败都要落账：跨调用判据要问的是「前几次成没成」，只记失败等于看不见「中间成功过一次」
        try {
          // 调用前已经由闸记了一条（ok=null），这里只回填成败——再 append 一次会让同一次调用记两遍
          const exn = (exec && exec.name) || '?';
          const exa = (exec && exec.arguments) || {};
          HS.markResult(HIST_DIR, sessionOf(exec), HS.fingerprint(exn, exa), !failed, callIdOf(exec));
        } catch { /* 小本子写不进去不影响判定，也不影响调用 */ }
        if (!failed) return;
        let brief = '';
        try {
          const a = exec && exec.arguments;
          brief = a && typeof a === 'object'
            ? String(a.file_path || a.path || a.command || '').replace(/\s+/g, ' ').slice(0, 80) : '';
        } catch { brief = ''; }
        const msg = result && result.error && result.error.message
          ? String(result.error.message).replace(/\s+/g, ' ').slice(0, 80) : '';
        j15Write(['结果失败', (exec && exec.name) || '?', msg, brief]);
        lastFail = { tool: (exec && exec.name) || '?', at: Date.now() };
      } catch { /* 观测失败不影响调用 */ }
    };
    // ── 结果面判据（when:"tool:post"）：工具跑完、结果交给模型之前判一次
    //    挂宿主的 tools/post-execute waterfall（不是 tools/result——那个结果已冻结，只能看）。
    //    只附加一句提示，不改结果、不阻断：post 阶段 block 会把历史 ok 记成 false，
    //    连带触发 CROSS-RETRY / CROSS-BLIND 那一串，代价比收益大。
    const postText = (result) => {
      try {
        const c = result && result.content;
        if (typeof c === 'string') return c;
        if (Array.isArray(c)) {
          let t = '';
          for (const b of c) if (b && b.type === 'text' && typeof b.text === 'string') t += b.text + '\n';
          return t;
        }
      } catch { /* 取不到就当空 */ }
      return '';
    };
    const seenPost = new Set();
    let postLogN = 0;
    const onPost = async (exec, result, next) => {
      // 诊断线索：证明钩子被调用过（最多 50 行，够了就停）
      try {
        if (postLogN < 50) {
          postLogN += 1;
          appendFileSync(join(SELF_DIR, 'data', 'post-hook.log'),
            [nowStamp(), (exec && exec.name) || '?', (exec && exec.callId) || '-', judgePost ? 'ready' : 'null', String(postText(result)).slice(0, 40).replace(/[\t\r\n]+/g, ' ')].join('\t') + '\n', 'utf8');
        }
      } catch { /* 日志失败不影响判定 */ }
      // 先把决定权交回后续插件（spill 会在这之后改 content），再按最终结果判
      const decision = await next();
      try {
        const cid = exec && exec.callId;
        if (cid) {
          if (seenPost.has(cid)) return decision;   // 根 ctx 与 agent ctx 各挂一次，同一调用只判一次
          seenPost.add(cid);
          if (seenPost.size > 200) seenPost.clear();
        }
        // Session v4 的 additionalContexts 只收完整 UserMessage（role/content/source/id）。
        // 2026-12-02 实测：塞裸 content block 会被宿主原样写进 agent/inbox/spliced.inserted，
        // 下次加载读回时 v4 校验报 "format v4 message requires a producer-owned source kind"，
        // 整条会话历史判 corrupt。所以这里既发消息也兜底下游：谁都别再往这条路上塞裸 block。
        const asSessionMessage = (item, fallbackSummary) => {
          if (item && typeof item === 'object' && typeof item.role === 'string'
            && item.source && typeof item.source.kind === 'string'
            && item.source.kind.length > 0 && item.source.kind !== 'plugin') return item;
          const text = item && typeof item.text === 'string' ? item.text
            : item && Array.isArray(item.content)
              ? item.content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('') : '';
          if (!text) return null;
          return {
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text }],
            source: { kind: 'judge-gate', form: 'notice', summary: fallbackSummary || '弱裁判·事后' },
          };
        };
        const base = decision && typeof decision === 'object' ? decision : { kind: 'accept' };
        const ctxs = [...((base.additionalContexts) || [])];
        const v = judgePost ? judgePost(exec, result, postText(result)) : null;
        if (v && v.message) {
          ctxs.push({
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: '[弱裁判·事后] ' + v.message + (v.fix ? '（' + v.fix + '）' : '') }],
            source: { kind: 'judge-gate', form: 'notice', summary: '弱裁判·事后 ' + (v.id || '判据') },
          });
        }
        const normalized = ctxs.map((item) => asSessionMessage(item, '弱裁判·事后')).filter(Boolean);
        if (normalized.length === 0) return base;
        return { ...base, additionalContexts: normalized };
      } catch (e) {
        return decision;   // 事后判据自己出错绝不牵连这次调用
      }
    };
    const attach = (agent) => {
      try {
        const actx = agent && agent.ctx;
        if (!actx || typeof actx.on !== 'function' || actx === ctx) return;
        actx.on('tools/result', onResult);
        actx.on('tools/post-execute', onPost);
      } catch { /* 单个 agent 挂不上不影响别的 */ }
    };
    // 软注入：agents 服务在时回调才跑；宿主没有这个服务时整段静默，闸照常工作。
    try {
      ctx.inject(['agents'], (act) => {
        try {
          const live = act.agents && typeof act.agents.list === 'function' ? act.agents.list() : [];
          for (const a of live) attach(a);
        } catch { /* 列不出来就只靠 agent/created */ }
        act.on('agent/created', (payload) => attach(payload && payload.agent));
      });
    } catch (err) {
      ctx.logger?.warn?.(`[judge-gate] J15 观测没注册上：${err && err.message ? err.message : err}（闸照常工作）`);
    }
    // 结果面判据：根 ctx 也挂一份（同一调用用 callId 去重，双挂只判一次）
    try {
      if (typeof ctx.on === 'function') ctx.on('tools/post-execute', onPost);
    } catch (err2) {
      ctx.logger?.warn?.(`[judge-gate] 事后判据没挂上：${err2 && err2.message ? err2.message : err2}（闸照常工作）`);
    }
  }

  // ── 规则引擎（2026-11-24 起是额定判定者，不再是旁路）：插件与便携包同一个引擎、
  //    同一份规则。装哪几条由 data/judges-installed.json 决定；清单为空＝一条都不装，
  //    本体空转（这是有意的：什么该拦应该是使用者的决定）。
  //    变量名沿用 shadowJudge：2026-11-24 改名 engineJudge 时漏改后面一处引用，
  //    守卫每次抛 ReferenceError，所有工具调用全失败——名字不重要，改全才重要。
  // 它说的话存在内存里：只留最近 3 条、15 分钟内有效。
  // 不落盘——这是「刚才那句话」的临时证据，账本记的是判定结果，两者别混。
  const claims = new Map();
  const sidOf = (s) => {
    if (typeof s === 'string') return s;
    if (!s || typeof s !== 'object') return 'unknown';
    return s.id || s.sessionId || 'unknown';
  };
  // 回复级判据（when:"reply"）：话已经发出去了，宿主这一侧拦不了，只做记账；
  // 真正的拦发生在发话之前——CLI `weakreferee-cli.js reply --text <草稿>`。
  let judgeReply = null;
  // 声明必须与 judgeReply 同级（在外层）：装载段的 try 在外层作用域里给 judgePost 赋值，
  // 若把它声明进 activate（内层），那次赋值就是 ReferenceError，被 catch 静默吃掉，
  // 表现为「钩子挂上了、日志证明 onPost 被调用，但 judgePost 永远是 null」。
  let judgePost = null;
  const onSessionEvent = (session, event) => {
    try {
      if (!event || event.type !== 'assistant/message') return;
      const msg = event.data && event.data.message;
      const blocks = (msg && msg.content) || [];
      let text = '';
      for (const b of blocks) if (b && b.type === 'text' && typeof b.text === 'string') text += b.text;
      if (!text) return;
      const sid = sidOf(session);
      const list = claims.get(sid) || [];
      list.push({ text: text.length > 4000 ? text.slice(-4000) : text, at: Date.now() });
      claims.set(sid, list.slice(-3));
      // 回复级判据在这里只记账：用户已经看到这句话了，改不了。
      if (judgeReply) {
        try {
          for (const h of judgeReply(text).slice(0, 3)) {
            log([nowStamp(), 'plugin', 'reply', '提示', oneLine('[回复级·已发出] ' + (h.message || h.id), 120), 0]);
          }
        } catch { /* 记账失败不影响宿主 */ }
      }
    } catch { /* 订阅不能拖垮宿主 */ }
  };
  try { ctx.on('session/event', onSessionEvent); } catch { }
  let shadowJudge = null;
  let engineRuleCount = 0;
  const DATA_DIR = process.env.DSH_JUDGE_DATA || join(SELF_DIR, 'data');
  const PACK_DIRS = {
    core: join(SELF_DIR, 'rules', 'core'),
    'windows-powershell': join(SELF_DIR, 'rules', 'windows-powershell'),
    'dsh-host': join(SELF_DIR, 'rules', 'dsh-host'),
  };
  {
    try {
      const REQ = createRequire(import.meta.url);
      const JE = REQ(join(ENGINE_DIR, 'judge.js'));
      const EX = REQ(join(ENGINE_DIR, 'expand.js'));
      let packs = (process.env.DSH_JUDGE_PACKS || '').split(',').map((s) => s.trim()).filter(Boolean);
      let only = (process.env.DSH_JUDGE_RULES || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (!packs.length && !only.length) {
        try {
          const raw = readFileSync(join(DATA_DIR, 'judges-installed.json'), 'utf8').replace(/^\uFEFF/, '');
          const j = JSON.parse(raw);
          packs = Array.isArray(j.packs) ? j.packs : [];
          only = Array.isArray(j.rules) ? j.rules : [];
        } catch { /* 没有清单＝什么都没装 */ }
      }
      // 包目录按名字现找：加一个新包不必回来登记（2026-11-25 就是因为漏登记，
      // cross-call 装了却一条都没加载，命令行的 packs 与运行时看到的不是同一批包）。
      const dirs = [];
      for (const p of packs) {
        if (p === 'mine' || p === 'custom') continue; // 这两个走下面的 data/custom 分支
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(p)) continue;
        const byName = join(SELF_DIR, 'rules', p);
        if (existsSync(byName)) dirs.push(byName);
        else if (PACK_DIRS[p]) dirs.push(PACK_DIRS[p]);
        else ctx.logger?.warn?.("[judge-gate] 清单里的包 " + p + " 找不到目录，跳过");
      }
      const CUSTOM_ROOT = join(DATA_DIR, 'custom');
      if (packs.includes('mine') || packs.includes('custom')) {
        try {
          for (const d of readdirSync(CUSTOM_ROOT)) {
            if (existsSync(join(CUSTOM_ROOT, d, 'rules.json'))) dirs.push(join(CUSTOM_ROOT, d));
          }
        } catch { /* 还没有自建包 */ }
      }
      const rs0 = JE.load(dirs, JE.ENV);
      let ruleList = rs0.rules;
      if (only.length) {
        ruleList = ruleList.filter((r) => only.includes(r.id) || only.includes(r.legacyJudge));
      }
      const ex = EX.expandAll(ruleList, { dir: LIB_DIR });
      const pre = ex.rules.filter((r) => (r.when || 'tool:pre') === 'tool:pre');
      engineRuleCount = pre.length;
      {
        const replyR = ex.rules.filter((r) => (r.when || '') === 'reply');
        if (replyR.length) {
          judgeReply = (txt) => {
            const e2 = JE.judgeEx({ when: 'reply', tool: '*', replyText: String(txt || '') }, replyR);
            const hs = (e2 && e2.hits) || [];
            const byId2 = new Map();
            for (const r of replyR) if (r && r.id) byId2.set(r.id, r);
            return hs.map((h) => {
              const rid = h.ruleId || (h.rule && h.rule.id) || '?';
              const rr = h.rule || byId2.get(rid) || null;
              return { id: rid, message: h.message || (rr && rr.message) || '' };
            });
          };
        }
      }
      // 引擎接上了：告诉参数表「别自作主张判了」——它退成 JSON 容错 + 备份 + J14。
      // 2026-11-24 六条裁定之一：同一件事只能有一个判定者，两套并存就是两套标准。
      {
        const postR = ex.rules.filter((r) => (r.when || '') === 'tool:post');
        if (postR.length) {
          judgePost = (exec, result, txt) => {
            try {
              const e3 = JE.judgeEx({
                when: 'tool:post',
                tool: String((exec && exec.name) || '*'),
                args: (exec && exec.arguments) || {},
                resultText: String(txt || ''),
                result,
              }, postR);
              const hs = ((e3 && e3.hits) || []).filter((h) => !h.error);
              if (!hs.length) return null;
              const h = hs[0];
              const rid = h.ruleId || (h.rule && h.rule.id) || '?';
              const rr = h.rule || null;
              return { id: rid, message: h.message || (rr && rr.message) || '', fix: h.fix || (rr && rr.fix) || '' };
            } catch { return null; }
          };
        }
      }
      if (engineRuleCount > 0) process.env.DSH_JUDGE_ENGINE_PRIMARY = '1';
      else delete process.env.DSH_JUDGE_ENGINE_PRIMARY;
      shadowJudge = (call) => {
        // 历史从磁盘来：同一个会话跨进程、跨命令行判定都能看到同一批调用。
        // 读不到就交给引擎自己（它有空历史就一定报「跳过」，不会假装判过）。
        let hist = null;
        try {
          const h = HS.recent(HIST_DIR, sessionOf(call && call.session), 20);
          if (h && h.length) hist = h;
        } catch { hist = null; }
        let replyText;
        try {
          const sid2 = sessionOf(call && call.session);
          const list2 = claims.get(sid2) || claims.get(sidOf(call && call.session)) || [];
          for (let i = list2.length - 1; i >= 0; i -= 1) {
            if (Date.now() - list2[i].at <= 15 * 60 * 1000) { replyText = list2[i].text; break; }
          }
        } catch { replyText = undefined; }
        const call2 = Object.assign({}, call);
        if (hist) call2.history = hist;
        if (replyText) call2.replyText = replyText;
        const ex = JE.judgeEx(call2, pre);
        const hits = (ex && ex.hits) || [];
        const skipped = (ex && ex.skipped) || [];
        const v = JE.adjudicate(hits);
        // 2026-12-01 修（用户实测反馈：理由写着 A，真正拦我的是 B）：
        //   原来 ids/message/fix 一律取 hits[0]，而 hits 按装载顺序排，不是按严重度排。
        //   一次调用同时踩「提示级」和「拦下级」两条时，屏幕上显示的常是那条只该提示的判据，
        //   人照着它改，改的地方根本不对，重发还是被拦。
        //   adjudicate 已经把命中分成两层返回：hits = 最重那档（真正决定拦不拦的），
        //   notes = 比它轻的其余命中。这里必须以 v.hits 为准，其余收成 others 单独展示。
        const top = (v && Array.isArray(v.hits) && v.hits.length) ? v.hits : hits;
        const rest = (v && Array.isArray(v.notes)) ? v.notes : [];
        // 2026-11-27 修：引擎返回的 hit 只带 ruleId，没有 message/rule，
        // 于是账本第 5 列只剩「[J3] EDIT-NO-VERIFY-01：」后面空白——判据说不出为什么拦。
        // 这里按 id 回查本次实际装上的判据（pre 是数组），把写给人看的那句话补回来。
        const byId = new Map();
        for (const r of pre) if (r && r.id) byId.set(r.id, r);
        const ruleOf = (h) => h.rule || byId.get(h.ruleId || (h.rule && h.rule.id)) || null;
        const idOf = (h) => h.ruleId || (h.rule && h.rule.id) || '?';
        const ids = top.map(idOf);
        // 账本只存渲染后的这一句：判据说「你错了」但不说错在哪个字段，事后翻账本复盘不出来
        // （2026-12-02 实测：12:16 六次参数类型拦下，账本无线索、history 里也没有 automation_* 条目）。
        // 有 hint 就把字段/期望/实际拼进同一列——账本六列不动，五处解析者按列位取字段。
        const withHint = (msg, h) => {
          const hint = h && h.hint;
          if (!msg || !hint) return msg || '';
          const bits = [];
          if (hint.field) bits.push('字段 ' + hint.field);
          if (hint.expected) bits.push('该是 ' + hint.expected);
          if (hint.actual && hint.actual !== '(未提供)') bits.push('你给的是 ' + hint.actual);
          if (hint.apply === 'fill' && hint.suggest) bits.push('可改成 ' + hint.suggest);
          return bits.length ? msg + '｜' + bits.join('，') : msg;
        };
        const msgs = top.map((h) => {
          const r = ruleOf(h);
          return withHint(h.message || (r && r.message) || '', h);
        }).filter(Boolean);
        const fixes = top.map((h) => {
          const r = ruleOf(h);
          return h.fix || (r && r.fix) || '';
        }).filter(Boolean);
        // 轻一档的命中照样要说出来（一次说完，别让人改一轮再撞一次），但标明是「同时命中」
        const others = rest.map((h) => {
          const r = ruleOf(h);
          return { id: idOf(h), message: h.message || (r && r.message) || '' };
        });
        // O17（2026-12-02）：命中落一行带版本的日志，用来回答「这一版判据拦的」。
        // 不动账本六列——那六列有五处解析者按列位取字段，加列会集体错位。
        try {
          const at = new Date().toISOString();
          appendHits(join(SELF_DIR, 'data', 'rule-hit-log.jsonl'), top.map((h) => {
            const r = ruleOf(h);
            return { at, tool: String((call && call.tool) || ''), ruleId: idOf(h), version: (r && r.version) || 0, since: (r && r.since) || '', action: h.action || '' };
          }));
        } catch { /* 记不进就算了：记账坏了不能让判定跟着坏 */ }
        // O15b：常驻判据同会话重复提示折叠（名单见 data/once-rules.json，文件不在＝不折叠）
        let act = (v && v.action) || 'pass';
        let msg = msgs[0] || '';
        let fx = fixes[0] || '';
        let oth = others;
        try {
          const foldedIds = foldOnce(top, idOf, call);
          if (foldedIds.length) {
            const kept = top.map((h, i) => (foldedIds.includes(idOf(h)) ? -1 : i)).filter((i) => i >= 0);
            if (!kept.length) {
              act = 'pass';
              msg = '[J3] 已折叠 ' + foldedIds.length + ' 条重复提示：' + foldedIds.join('、') + '（本会话已提过，账本照记）';
              fx = '';
            } else {
              msg = msgs[kept[0]] || msg;
              fx = fixes[kept[0]] || fx;
              oth = others.concat(foldedIds.map((id) => ({ id, message: '（本会话已提过，折叠）' })));
            }
          }
        } catch { /* 折叠坏了就当没折叠，判定不受影响 */ }
        // S5（2026-12-02 批次六）：名单内的提示类判据直接结账——账本照记，对话里不再重复。
        // 只处理 warn/steer：block 是安全红线，永远不会被静默。
        try {
          if (act === 'warn' || act === 'steer') {
            const list = settleList();
            if (list.length && top.length && top.every((h) => list.includes(idOf(h)))) {
              act = 'pass';
              msg = '[J3] 已结账 ' + top.length + ' 条（' + top.map(idOf).join('、') + '）：账本照记，这类重复提示不再占对话';
              fx = '';
              oth = [];
            }
          }
        } catch { /* 结账坏了就当没结，判定不受影响 */ }
        return {
          action: act, ids, message: msg, fix: fx, others: oth,
          skipped: skipped.map((x) => x.ruleId + '（' + (x.reason || '没有可用的调用历史') + '）'),
        };
      };
      ctx.logger?.info?.(engineRuleCount
        ? `[judge-gate] 规则引擎已接入判定：装 ${ruleList.length} 条→展开 ${engineRuleCount} 条${rs0.rejected.length ? `，拒装 ${rs0.rejected.length} 条` : ''}`
        : '[judge-gate] 引擎已就绪，但一条判据都没装。跑 node tools/judge-packs.cjs list 看看有哪些可装');
    } catch (err) {
      shadowJudge = null;
      ctx.logger?.warn?.(`[judge-gate] 规则引擎未接入（退回参数表单轨）：${err.message}`);
    }
  }

  let announcedBroken = false;

  ctx.tools.guard((exec) => {
    // 判据没载进来：只拦第一次，把原因原样交给模型，之后放行——不让配置问题把活卡死，
    // 也不让它安静地装成「都通过了」。
    if (!check) {
      if (announcedBroken) return undefined;
      announcedBroken = true;
      log([nowStamp(), 'plugin', exec.name || '?', '错误', oneLine('判据未载入：' + loadError, 120), 0]);
      return `[弱裁判·自检] 闸的判据没载进来：${loadError}（只拦这一次；修好并重启 DSH 即恢复）`;
    }

    let status = '通过';
    let notes = '';
    let judge = 'J3';
    const t0 = Date.now();
    let shadowArgs = null;   // 只有参数是正经对象时才交给旁路；坏 JSON 不参与对照
    let j14Hit = null;       // J14 影子：这次活该查而近一小时没查
    let j6Hit = null;        // J6 影子：这次产出用到的输入，可能是上一回留下的
    try {
      if (skip.has(exec.name)) return undefined;
      const args = exec.arguments;
      // J15 影子：上一条工具结果刚失败，这一下又直接写文件——记一笔「可能无视了失败」，不拦
      try {
        if (lastFail && Date.now() - lastFail.at < 5 * 60 * 1000 && (exec.name === 'write' || exec.name === 'edit')) {
          const tgt = args && typeof args === 'object'
            ? String(args.file_path || args.path || '').replace(/\s+/g, ' ').slice(0, 80) : '';
          j15Write(['疑似无视失败', exec.name, lastFail.tool, tgt]);
          lastFail = null;
        }
      } catch { /* 同上：记不上不影响干活 */ }
      try { markSelfCheck(exec); } catch { /* 记账坏了不影响判定 */ }
      try { j14Hit = j14Check(exec); } catch { j14Hit = null; }      try { j6TrackRead(exec); } catch { /* 记账坏了不影响判定 */ }
      try { j6Hit = j6Check(exec); } catch { j6Hit = null; }
      const badJson = typeof args === 'string';
      if (!badJson && args && typeof args === 'object') shadowArgs = args;
      // 形态累计：只记次数与形态名，不改判定。整段吞异常——它坏一次，不许连带 33 条一起跳过。
      try {
        if (!badJson && args && typeof args === 'object') LIVEMINE.record(exec.name, args, { dataDir: DATA_DIR });
      } catch { /* 记不上不影响判定 */ }
      // 2026-11-24 改（用户定）：P6 不再短路判定。
      //   原来一命中就整闸停摆、别的判据全不跑——开发期噪声把真正的判定结果全盖住了，
      //   对用的人更是纯噪音（他们不改判据文件，正常用一辈子碰不到）。
      //   现在：照常判，顺带在账本里留一句「该重启了」，不拦、不停摆。
      let p6Note = '';
      const stale = probeStale(opts.paramcheckPath);
      if (stale) {
        const key = stale.map((h) => h.label + '@' + Math.round(h.mtime)).join('|');
        const detail = stale.map((h) => h.label + ' 改于 ' + stampOf(h.mtime)).join('、') +
          '，宿主启动于 ' + stampOf(BOOT_AT) + '；重启 DSH 后新判据才生效';
        if (staleBlockedKey === key) {
          // 同一批文件已经报过：不再逐条记，每隔 50 次留一行汇总
          staleSuppressed += 1;
          if (staleSuppressed % 50 === 0) p6Note = `[P6] 仍在（已静默 ${staleSuppressed} 次）：` + detail;
        } else {
          staleBlockedKey = key;
          staleSuppressed = 0;
          p6Note = '[P6] 改了判据没重启，闸跑的还是旧代码：' + detail;
        }
      }
      {
        const r = check(exec.name, badJson ? null : args, badJson);
        status = r.status;
        notes = r.notes || '';
        // 文本判据（J8/J9/J10）：J3 已经拦下就不再叠；「提示」只把理由记进日志、不改判定列
        if (status !== '拦下' && checkText) {
          const r2 = checkText(exec.name, badJson ? null : args);
          if (r2 && r2.notes) {
            notes = notes ? `${notes}；${r2.notes}` : r2.notes;
            if (r2.status === '拦下') {
              status = '拦下';
              judge = r2.judge || 'J3';
            }
          }
        }
        // 规则引擎：装了就一起判，拦下即拒（与参数表取并集，谁拦都算拦）
        if (shadowJudge) {
          try {
            const es = shadowJudge({ when: 'tool:pre', tool: exec.name, args: badJson ? null : args, session: sessionOf(exec) });
            if (es && es.skipped && es.skipped.length) {
              const note = '跳过 ' + es.skipped.length + ' 条（没有历史时不当成通过）：' + es.skipped.slice(0, 3).join('；');
              notes = notes ? notes + '；' + note : note;
            }
            // 只提示不拦的判据（warn/steer）命中后也要说出来，否则「写了判据人看不见」，
            // 和没装一样。状态记「提示」，不动拦不拦。
            if (es && (es.action === 'warn' || es.action === 'steer') && es.ids && es.ids.length) {
              const wids = es.ids.join(',');
              // 2026-12-01：把更轻的那几条命中一起说出来，免得改完一条又撞下一条
              const wExtra = (es.others || []).length
                ? `；同时命中 ${es.others.map((o) => o.id).join('、')}`
                : '';
              const wwhy = (es.fix ? `${wids}：${es.message || ''}（${es.fix}）` : `${wids}：${es.message || ''}`) + wExtra;
              notes = notes ? notes + '；' + wwhy : wwhy;
              if (status === '通过') status = '提示';
            }
            if (es && es.action === 'block') {
              const ids = (es.ids || []).join(',');
              // 2026-12-01：主文案必须是「真正拦住的那条」，同时命中的轻档另起一句
              const extra = (es.others || []).length
                ? `；同时命中 ${es.others.map((o) => o.id).join('、')}（先改这条，改完再看它们）`
                : '';
              const why = (es.fix ? `${es.message}（${es.fix}）` : (es.message || ids)) + extra;
              if (status === '拦下') {
                notes = notes ? `${notes}；引擎另拦 ${ids}：${why}` : `${ids}：${why}`;
              } else {
                status = '拦下';
                judge = ids || judge;
                notes = why;
              }
            }
          } catch { /* 引擎判错不牵连参数表：宁可漏一次，不可把工具卡死 */ }
        }
      }
      // A3b：不管结果事件到不到，这一下一定跑得到——小本子的「事实」由闸自己记。
      // ok 先写 null（还不知道成没成），结果事件到了由 onResult 回填；回填不到就是 null，
      // 跨调用判据看见 null 就只好按「未知」处理，不假装成功。
      try {
        probeExecKeys(exec);
        HS.append(HIST_DIR, sessionOf(exec), { tool: exec.name || '?', id: callIdOf(exec), args: badJson ? {} : (args && typeof args === 'object' ? args : {}) }, null);
      } catch { /* 记不上不影响判定 */ }
      if (p6Note) {
        // P6 只记账、不改判定：拦不拦由判据说了算，这条提醒附在理由后面
        notes = notes ? notes + '；' + p6Note : p6Note;
        if (status === '通过') status = '提示';
      }
    } catch (err) {
      // 判据自己出错＝放行。宁可漏一次，不可把工具全卡死。
      status = '错误';
      notes = oneLine(err && err.message ? err.message : err);
    }
    const ms = Date.now() - t0;
    // 判据号进账本：面板和 later 的统计都要靠它把「拦过几次」落到具体哪一条上。
    // 原来只把 judge 用在拒绝文案里，账本那列只有理由，于是所有命中都成了无主计数。
    // 老行没有这个前缀，读的时候按「只算总数、不归到某条」处理，不追溯改写。
    let tag = '';
    if (status === '拦下' || status === '提示') {
      if (judge && /^[A-Za-z]/.test(String(judge))) tag = String(judge);
      else {
        const m = String(notes || '').match(/^([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*(?:,[A-Z][A-Z0-9-]*)*)：/);
        if (m) tag = m[1];
      }
    }
    log([nowStamp(), 'plugin', exec.name || '?', status, oneLine(tag ? `[${tag}] ${notes}` : notes, 220), ms]); // 2026-11-28：60 字会切掉后面的引擎命中，放到 220
    if (j14Hit) noteJ14(exec, j14Hit);
    if (j6Hit) noteJ6(exec, j6Hit);

    // 对照日志（2026-11-24 起不再需要）：引擎已经从旁路升成额定判定者，
    // 主判定列里的结果就是引擎的结果，不再另写一份「一致性」对照。

    if (status === '拦下' && opts.enforce) {
      return `[弱裁判·判据${judge}] ${notes}（拦在发送前，改完再发）`;
    }
    return undefined;
  });

  // ── 侧栏那个入口点开要有东西（2026-11-25）：保证本地面板在 127.0.0.1:<panelPort> 上有响应。
  //    已有面板就复用（多半是使用者自己起的），只关自己起的那个——别人的进程不碰。
  //    失败只记一行日志：入口点开看不见东西是可接受的降级，闸本身不能因此受影响。
  try {
    const panelPort = Number(opts.panelPort || process.env.WR_PANEL_PORT || 7788);
    const panelData = opts.dataDir || process.env.DSH_JUDGE_DATA || join(SELF_DIR, 'data');
    let panelChild = null;
    let panelStopped = false;
    const panelProbe = async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${panelPort}/api/state`, { signal: AbortSignal.timeout(900) });
        return !!r.ok;
      } catch { return false; }
    };
    ctx.effect(() => {
      (async () => {
        if (await panelProbe()) {
          ctx.logger?.info?.(`[judge-gate] 面板复用已在跑的 127.0.0.1:${panelPort}`);
          return;
        }
        if (panelStopped) return;
        try {
          panelChild = spawn(
            process.execPath,
            [join(SELF_DIR, 'tools', 'panel.cjs'), '--port', String(panelPort), '--data', panelData, ...(typeof logPath === 'string' && logPath ? ['--ledger', logPath] : [])],
            { stdio: 'ignore', windowsHide: true }
          );
          panelChild.on('error', () => { panelChild = null; });
          ctx.logger?.info?.(`[judge-gate] 面板已起：127.0.0.1:${panelPort}`);
        } catch (err) {
          ctx.logger?.warn?.(`[judge-gate] 面板没起来：${oneLine(err && err.message ? err.message : err)}`);
        }
      })();
      return () => {
        panelStopped = true;
        try { if (panelChild) panelChild.kill(); } catch { /* 已经不是我们的进程了 */ }
        panelChild = null;
      };
    }, 'judge-gate: panel');
  } catch (err) {
    ctx.logger?.warn?.(`[judge-gate] 面板托管跳过：${oneLine(err && err.message ? err.message : err)}`);
  }

  ctx.logger?.info?.(
    `[judge-gate] 已挂上：${opts.enforce ? '拦下即拒' : '影子模式（只记不拦）'}，判据 ${opts.paramcheckPath}，日志 ${logPath || '（无可用落点）'}`);
}
