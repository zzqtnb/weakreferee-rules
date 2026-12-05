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
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, watchFile, writeFileSync } from 'node:fs';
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

// 夹具用：热加载与各个桶的计数。只在测试里读，生产路径不碰它。
// （有了它才能在重启之前证明「改文件→规则真的换了」，而不是等重启后才发现没生效）
export const __testHooks = { reload: null, counts: null, logLines: [] };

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
  // 2026-12-05：名单挪到 rules/settle.json——随仓库发布，别人克隆后与本机行为一致；
  // 老位置 data/settle-rules.json 仍然优先读，作为本机的临时覆盖。
  const shipped = join(SELF_DIR, 'rules', 'settle.json');
  const local = join(SELF_DIR, 'data', 'settle-rules.json');
  const file = existsSync(local) ? local : shipped;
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
// 2026-12-04：承诺账本（engine/promise-ledger.js）——挂账塞回第一句要用，读写失败一律当空账。
let promiseLedger = null;
try { promiseLedger = createRequire(import.meta.url)(join(ENGINE_DIR, 'promise-ledger.js')); } catch { promiseLedger = null; }
const pushBackAt = new Map();
const pushDebugged = new Set();
const pushBlocked = new Set();
// 2026-12-04：提示档要靠事后这趟车回到模型。guard 只回字符串（=拦），
// 提示原来只落账本，模型看不见——一千多次提示等于白报。这里按 callId 暂存，post-execute 里发出去。
const pendingNotices = new Map();
// 会话事件 / 轮收口的处理函数引用：attach 先于函数定义执行，所以用模块级 ref 中转。
let onSessionEventRef = null;
let onTurnStoppingRef = null;
// ── 提醒去重（2026-12-04，用户定）──────────────────────────────────────────
// 起因：同一条判据在条件没变前会反复触发，J14 八分钟喊了 40 次，喊到后面就是背景噪音。
// 用户否掉了「每 N 轮喊一次」那种拍脑袋的间隔，定的是：按「判据 + 撞在哪个对象上」记账，
// 同一笔账没结之前不再重复送达。实测今天 47 条提醒按这个键去重只剩 12 条（74% 是重复）。
// 对象指纹：写文件看路径末两段，命令看里面第一个绝对路径，都没有就退回工具名。
const noticeSent = new Map();
// 2026-12-04：事件去重表（根 ctx 与 agent ctx 双挂时，同一事件只处理一次）
const seenEvents = new Map();
const reworkSent = new Set();
// 2026-12-04：会话 → agent 句柄。turn/end 的回调只给会话名，轮末要把话塞回去（agent.steer）
// 必须先有这张表；attach 时写入，超过 200 条整表清空（长跑不涨内存）。
const agentBySession = new Map();
// 2026-12-05：返工队列的键统一去掉 `session-` 前缀。
// assistant/message 里的会话名与 tool:pre 里的 pSid 形态不一（一个带前缀一个不带），
// 以前入队用 sid0、出队用 pSid，键对不上＝排了队永远送不出去。
function qkey(sid) { return String(sid || '').replace(/^session-/, ''); }
// 2026-12-05：句柄查找统一走这里。会话名有三种形态（`session-<uuid>`、裸 uuid、带前缀的自动化会话名），
// 以前只在需要的时候 agentBySession.get(sid)，键形态对不上就当没有——01:33 那条
// 「没拿到 agent 句柄，无法同轮返工：VALUE-NO-SOURCE-01」就是这么来的（attach 明明存过）。
function agentOfSid(sid) {
  if (!sid) return null;
  try {
    const s = String(sid);
    const bare = s.replace(/^session-/, '');
    const direct = agentBySession.get(s) || agentBySession.get(bare);
    if (direct) return direct;
    for (const [k, v] of agentBySession) {
      const ks = String(k);
      if (ks === s || ks === bare || ks.endsWith(bare) || ks.includes(bare)) return v;
    }
  } catch { /* 查不到就当没有句柄 */ }
  return null;
}
// 2026-12-04：会话 → 待送达的返工话术。turn/end 里排队，下一次 tool:pre 拼进 notes 送达模型。
// 这条通道不依赖 turn-stopping（本宿主不触发），也不依赖 agent.steer 是否可用。
const reworkQueue = new Map();
// 2026-12-05：夹具要能看见「话有没有进队列」。steer 那条路 12-05 实测送不到（子代理答「没有」），
// 队列才是真通道，所以投递链断言改成看队列长度，这里把读取口子挂在 __testHooks 上。
__testHooks.queuePeek = (sid) => (reworkQueue.get(qkey(String(sid))) || []).length;
__testHooks.queueList = (sid) => (reworkQueue.get(qkey(String(sid))) || []).slice();
// 结账闸对模型的提示（[挂账] 上回挂的账还没结）2026-12-04 起关闭：账照记，话不说。
// 回放证据：结账提示喊过之后模型回头补账的极少（见设计\双闸反事实结论-20261204.md 第十一节），
// 这半边的价值只剩「账本记准」，提示本身是噪音。要恢复把它改成 true 即可。
const PUSH_BACK_NOTICE = false;
const NOTICE_SENT_MAX = 800;
function noticeSig(tool, args) {
  const a = args && typeof args === 'object' ? args : {};
  const p = String(a.file_path || a.path || a.pattern || a.url || a.query || '');
  if (p) return p.replace(/\//g, '\\').split('\\').slice(-2).join('\\');
  const c = String(a.command || a.content || '');
  if (c) {
    const m = c.match(/[A-Za-z]:\\[^\s"'|;>)]+/);
    if (m) return m[0].split('\\').slice(-2).join('\\');
    return c.replace(/\s+/g, ' ').trim().slice(0, 40);
  }
  return String(tool || '?');
}
// true＝这笔账已经喊过，跳过这次送达
function noticeDup(sid, id, sig) {
  const k = String(sid || '-') + '|' + String(id || '?') + '|' + String(sig || '-');
  if (noticeSent.has(k)) return true;
  noticeSent.set(k, Date.now());
  if (noticeSent.size > NOTICE_SENT_MAX) noticeSent.clear();
  return false;
}
  const HIST_DIR = process.env.DSH_JUDGE_HISTORY_DIR || join(dirname(MARKS_FILE), 'history');
  // 会话 id 从宿主对象上顺着找，找不到就退回环境变量，再找不到就共用一个文件——
  // 退化了也还能用，只是不同会话的历史会混在一起（日志里能看见文件名，不会悄悄发生）。
  // 2026-12-05：钩子里拿不到会话号时退回的兜底值。原来直接 return 'unknown'，
  // 结果 22 条死账里 19 条 session=unknown——轮末结算按会话查账，这批永远结不掉。
  // 现在记住最近一次真见过的会话号（turn/start、回复事件、工具事件里都能拿到），
  // 拿不到时才退回它，最后才是 'unknown'。
  let currentSid = '';
  const sessionOf = (exec) => {
    try {
      // 传进来的可能就是已经算好的会话名（判据调用处只带 session 字段）——原样用，
      // 否则会退回进程级默认值，多个会话的历史糊进同一个文件。
      if (typeof exec === 'string' && exec) { currentSid = exec; return exec; }
      const a = exec && (exec.sessionId || exec.threadId || (exec.agent && (exec.agent.sessionId || exec.agent.id)));
      if (a) { currentSid = String(a); return String(a); }
      if (currentSid) return currentSid;
      return String(process.env.DSH_SESSION_ID || 'unknown');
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
        // 2026-12-05 A 路：结果尾部盖 [#cN]。只在 accept 且没有 value 时动 content
        // （value 形态的决策按类型不许带 content）；追加纯文本块，不动原有块。
        try {
          if (base.kind === 'accept' && !Object.hasOwn(base, 'value')) {
            const n = nextCallNo();
            const cur = Array.isArray(base.content) ? base.content
              : (result && Array.isArray(result.content)) ? result.content : [];
            base.content = [...cur, { type: 'text', text: '\n[#c' + n + ']' }];
            if (process.env.DSH_JUDGE_DEBUG) console.error('[call-mark] c' + n + ' ' + String((exec && exec.name) || '?'));
          }
        } catch { /* 盖不上标记不影响判定 */ }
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
        // 事前那一下的提示档随结果一起回到模型（否则提示只落账本，模型永远看不见）
        try {
          const pid = exec && exec.callId;
          const pn2 = pid ? pendingNotices.get(pid) : null;
          if (pn2) {
            pendingNotices.delete(pid);
            // 2026-12-04：提醒真送进对话时留一行——「提醒有没有用」只能按送达/未送达分组比，
            // 以前只写拦截.tsv，事后分不出这句话模型到底看没看见。
            try {
              const sid2 = (exec && (exec.sessionId || exec.threadId || (exec.agent && (exec.agent.sessionId || exec.agent.id)))) || '';
              const dir2 = process.env.DSH_JUDGE_DATA || join(SELF_DIR, 'data');
              mkdirSync(dir2, { recursive: true });
              appendFileSync(join(dir2, 'notices.jsonl'), JSON.stringify({
                at: Date.now(), session: String(sid2), callId: String(pid), text: String(pn2).slice(0, 2000),
              }) + '\n', 'utf8');
            } catch { /* 记不上不影响送达 */ }
            ctxs.push({
              id: randomUUID(),
              role: 'user',
              content: [{ type: 'text', text: '[弱裁判·提醒] ' + pn2 }],
              source: { kind: 'judge-gate', form: 'notice', summary: '弱裁判·提醒' },
            });
          }
        } catch { /* 提示送不出去不影响结果 */ }
        const normalized = ctxs.map((item) => asSessionMessage(item, '弱裁判·事后')).filter(Boolean);
        if (normalized.length === 0) return base;
        return { ...base, additionalContexts: normalized };
      } catch (e) {
        // 夹具排错用：DSH_JUDGE_FIXTURE_DEBUG=1 时把异常打出来，平时静默
        if (process.env.DSH_JUDGE_FIXTURE_DEBUG) console.error('[judge-gate][post] ' + (e && e.stack ? e.stack : e));
        return decision;   // 事后判据自己出错绝不牵连这次调用
      }
    };
    // 2026-12-04：会话事件与轮收口都要能挂到「agent 自己的 ctx」上。
    // 根 ctx 上挂的那份只在部分宿主形态里收得到事件（实测重启后跑几轮就哑了），
    // agent.ctx 才是事件真正的发出地——attach 里两个都挂，谁收到都只判一次。
    // 两个 ref 在模块作用域声明（apply 外层那块不是同一个词法域，放这儿会 ReferenceError）。
    const attach = (agent) => {
      try {
        const actx = agent && agent.ctx;
        if (!actx || typeof actx.on !== 'function' || actx === ctx) return;
        // 2026-12-04：把 agent 句柄按会话存下来。turn:end 里只有一个字符串会话名，没有 agent，
        // 想在轮末把话塞回去（agent.steer）就必须从这张表里取——这是「同轮返工」唯一能用的把手。
        // 2026-12-05：三种键形态全都存一遍（agent.session 有时是对象、sessionId 是裸 uuid、
        // sidOf 出来带前缀），只存一种会出现「表里有货、钥匙不对」——实测 01:03 存的是裸 uuid。
        try {
          if (agentBySession.size > 600) agentBySession.clear();
          const rawS = agent && (agent.session || agent.sessionId);
          const keys = [sidOf(rawS), sidOf(agent && agent.sessionId), sidOf(agent && agent.session && agent.session.id), String(rawS || '')];
          const kept = [];
          for (const k of keys) { const ks = String(k || ''); if (ks) { agentBySession.set(ks, agent); kept.push(ks); } }
          if (process.env.DSH_JUDGE_DEBUG) console.error('[attach-keys] ' + JSON.stringify(kept));
        } catch { /* 存不下不影响事件 */ }
        actx.on('tools/result', onResult);
        actx.on('tools/post-execute', onPost);
        actx.on('session/event', (p1, p2) => { try { if (onSessionEventRef) onSessionEventRef(p1, p2); } catch { /* 单个 agent 出错不牵连 */ } });
        actx.on('agent/turn-stopping', async (p) => {
          try { if (onTurnStoppingRef) await onTurnStoppingRef(p && p.agent ? p : { agent, turn: p && p.turn }); } catch { /* 复核失败不能挡住收口 */ }
        });
        log([nowStamp(), 'plugin', 'attach', '调试', '会话事件已挂到 agent ctx：' + String(sidOf(agent && agent.session || agent && agent.sessionId) || '?').slice(0, 44), 0]);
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
    // 2026-12-03 四期：落盘前判据的注册挪到 fsWriteRules 赋值之后（见下方「fs 位点判据组」块）。
    // 原来挂在这里会踩两个坑：① fsWriteRules 是后面才声明的 let，这里取到的是 TDZ 报错（被 catch 吞掉，
    // 钩子根本没挂上）；② 即便不报错，denyAt 捕获的是空数组引用，之后重新赋值也不会生效。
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
  // 2026-12-03 一期：上一次工具结果的快照。工具结果先产生、回复文本后产生，
  // 回复级判据要判「工具报错了却说完成」，必须能在 reply 阶段回看这份结果。
  let lastToolResult = null;
  // 2026-12-03 十一期：本轮工具调用次数。CLAIM-NO-EVIDENCE 原来只判「说了完成词、没写证据词」，
  // 抽检 8 条 7 误：讲方案、报进度、引旧账都会被判成空口宣称。真正能机器判的形态是
  // 「这一轮一个工具都没调，却说自己做完了」——没有工具调用就没有证据来源，这条不会误伤。
  let turnToolCount = 0;
  let turnToolTurn = null;
  // 2026-12-04：缺勤型信号——本轮有没有派过子代理、动过几个不同文件（轮末判「大活没派」用）
  let turnAgentUsed = false;
  const turnFiles = new Set();
  // 2026-12-04：接活提醒——派工判断必须响在开工前，不是轮末算账。
  // startChecked 保证每个会话只判一次（第一条回复）；startReminded 记下已提醒的会话，
  // 轮末那条 PREF-DISPATCH-MISSED-01 就不再补一遍（同一件事一轮只能响一次）。
  const startChecked = new Set();
  const startReminded = new Set();
  // 2026-12-03 五期：回复级判据的证据池。
  // 原来只喂 lastResult 一格，回复里九成数字来自本轮更早的结果或上一轮，判据只能判成「编造」——
  // 回放 2304 次命中、抽 8 条全误。这里留最近 12 条工具结果（30 分钟、1.2 万字上限），
  // 每条只存尾 3000 字（结果的结论/数字一般在尾部），拼成一段给 reply 判据当证据。
  const EVIDENCE_TTL_MS = 30 * 60 * 1000;
  const EVIDENCE_MAX_CHARS = 12000;
  const EVIDENCE_KEEP = 12;
  const recentEvidence = [];
  let recentEvidenceChars = 0;
  // 2026-12-03 七期：会话级证据与工具集。抽检里 NUMBER 的误报全来自「数字在更早轮次出现过」，
  // READ-NO-TOOL 的误报全是「跨轮读过、窗口外」。这两样都只能按会话累积，不能只看最近 12 条。
  const SESSION_EVIDENCE_MAX = 30000;
  const sessionEvidence = new Map();   // sid -> 累积文本（尾 3 万字）
  const sessionTools = new Map();      // sid -> Set(工具名)
  let lastSid = 'unknown';             // tool/post 钩子拿不到 session，用最近一次会话号
  // 2026-12-05 A 路：给每次工具结果尾部加 [#cN]（N＝本轮第几次工具调用），
  // 回复里就能写「这个数来自 [#c3]」，VALUE-NO-SOURCE-01 的结闸证据认这个标记。
  // 轮次边界（turn/start）清零，跟账本的「第几轮」同一个号。
  let turnCallNo = 0;
  const nextCallNo = () => { turnCallNo += 1; if (turnCallNo > 999) turnCallNo = 0; return turnCallNo; };
  const seTextOf = (sid) => sessionEvidence.get(String(sid || lastSid)) || '';
  const seToolsOf = (sid) => Array.from(sessionTools.get(String(sid || lastSid)) || []);
  const pushEvidence = (tool, txt) => {
    try {
      const text = String(txt || '');
      if (!text) return;
      if (turnToolTurn !== String(lastSid)) { turnToolTurn = String(lastSid); turnToolCount = 0; }
      turnToolCount += 1;
      const keep = text.length > 3000 ? text.slice(-3000) : text;
      recentEvidence.push({ at: Date.now(), tool: String(tool || '?'), text: keep });
      recentEvidenceChars += keep.length;
      while (recentEvidence.length > EVIDENCE_KEEP || recentEvidenceChars > EVIDENCE_MAX_CHARS) {
        const d = recentEvidence.shift();
        if (!d) break;
        recentEvidenceChars -= d.text.length;
      }
      const sid = String(lastSid);
      let acc = (sessionEvidence.get(sid) || '') + '\n' + (text.length > 2000 ? text.slice(-2000) : text);
      if (acc.length > SESSION_EVIDENCE_MAX) acc = acc.slice(-SESSION_EVIDENCE_MAX);
      sessionEvidence.set(sid, acc);
      const ts = sessionTools.get(sid) || new Set();
      ts.add(String(tool || '?'));
      sessionTools.set(sid, ts);
    } catch { /* 证据池坏了不影响判定 */ }
  };
  const evidenceText = () => {
    const now = Date.now();
    try {
      return recentEvidence.filter((e) => now - e.at <= EVIDENCE_TTL_MS).map((e) => e.text).join('\n');
    } catch { return ''; }
  };
  // 声明必须与 judgeReply 同级（在外层）：装载段的 try 在外层作用域里给 judgePost 赋值，
  // 若把它声明进 activate（内层），那次赋值就是 ReferenceError，被 catch 静默吃掉，
  // 表现为「钩子挂上了、日志证明 onPost 被调用，但 judgePost 永远是 null」。
  let judgePost = null;
  // 2026-12-03 二期：承诺账本的四个外层变量
  //   judgeTurnEnd —— 装载段赋值，turn:end 事件里调（结算 + 过期，judge.js 的 judgeTurnEnd）
  //   openSeen     —— 开口去重表：`${session}|${ruleId}` -> 上次开口的 turn（同一判据同一轮最多开口一次）
  //   lastTurn     —— session -> 最近一次 turn 号（宿主 turn/start、turn/end 都给；工具闸不知道自己在第几轮）
  //   turnReply / turnUser —— 本轮模型说的话 / 最近一条用户消息（结算时判「有没有补上」「用户是不是说不用做了」）
  let judgeTurnEnd = null;
  // 2026-12-03 四期：fs 位点判据。宿主确实提供了 fs/write-intent 与 fs/edit-intent 两个
  // waterfall（见 @deepseek-ai/dsh-tool-cordis 的 api-catalog.js），只是本插件此前没注册。
  // handler 抛带 code 的 Error 即拒绝这次写入——工具层按 error.code 分支，不看消息文本。
  let judgeFsIntent = null;
  let fsWriteRules = [];
  let fsEditRules = [];
  const openSeen = new Map();
  const lastTurn = new Map();
  const turnReply = new Map();
  // 本轮最后一条回复（单独存一份）：同轮返工要重写的是「这一句」，不是整轮的流水
  const turnLast = new Map();
  const turnUser = new Map();
  // 用户消息取文本：UserMessage.content 可能是字符串，也可能是 [{type:'text',text}] 块
  const userTextOf = (m) => {
    try {
      const c = m && m.content;
      if (typeof c === 'string') return c;
      if (Array.isArray(c)) return c.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n');
    } catch { /* 取不到就当空 */ }
    return '';
  };
  const onSessionEvent = (session, event) => {
    try {
      if (!event) return;
      const sid0 = sidOf(session);
      // 2026-12-04：同一事件被挂了两遍（根 ctx 与 agent ctx 各一遍），一次判定变两次、
      // 返工发两条、账本记双份。这里按「会话|类型|轮|文本指纹|1.5 秒桶」只处理第一次。
      const evd = event.data || {};
      const evTxt = String(evd.text || (evd.message && JSON.stringify(evd.message.content || '')) || '').slice(0, 400);
      let evHash = 0;
      for (let ei = 0; ei < evTxt.length; ei++) evHash = (evHash * 31 + evTxt.charCodeAt(ei)) | 0;
      const evKey = sid0 + '|' + event.type + '|' + (Number.isInteger(evd.turn) ? evd.turn : '-') + '|' + evHash + '|' + Math.floor(Date.now() / 1500);
      if (seenEvents.has(evKey)) return;
      seenEvents.set(evKey, 1);
      if (seenEvents.size > 4000) seenEvents.clear();
      // 轮次边界（二期）：账本的「第几轮」直接取宿主给的号——自己数轮次迟早和宿主对不上，
      // 而「同一判据同一轮最多开口一次」全靠这个号。
      if (event.type === 'turn/start') {
        const t = event.data && event.data.turn;
        if (Number.isInteger(t)) { lastTurn.set(sid0, t); turnReply.delete(sid0); }
        if (sid0 && sid0 !== 'unknown') currentSid = sid0;
        turnCallNo = 0;
        turnToolCount = 0;
        turnToolTurn = sid0;
        turnAgentUsed = false;
        turnFiles.clear();
        return;
      }
      if (event.type === 'user/message') {
        const txt = userTextOf(event.data);
        if (txt) turnUser.set(sid0, txt.length > 4000 ? txt.slice(-4000) : txt);
        return;
      }
      if (event.type === 'turn/end') {
        const t = event.data && event.data.turn;
        if (Number.isInteger(t)) lastTurn.set(sid0, t);
        const rb = turnReply.get(sid0);
        const replyText = rb && rb.turn === t ? rb.text : '';
        const userText = turnUser.get(sid0) || '';
        if (judgeTurnEnd) {
          try {
            // judgeTurnEnd 返回的是对象 { hits, skipped, settled, expired }，不是数组——
            // 2026-12-03 前这里直接 for...of 它，抛 TypeError 被下面 catch 吞掉，
            // 生产里轮末结算一次都没报出来过（回放 3816 次结算才查出来）。
            const te = judgeTurnEnd({ session: sid0, turn: Number.isInteger(t) ? t : (lastTurn.get(sid0) || 0), replyText, userText });
            const expiredHits = ((te && te.hits) || []).filter((h) => h && h.by === 'expired');
            for (const h of expiredHits) {
              log([nowStamp(), 'plugin', 'turn:end', '提示', oneLine('[弱裁判·轮末] ' + (h.ruleId || '?') + '：' + (h.message || '到期未兑现'), 220), 0]);
            }
            // 一行调试账：证明这半截真跑了（0 结算 0 过期也要留痕，否则下次还是不知道它有没有活）
            log([nowStamp(), 'plugin', 'turn:end', '调试', '轮末结算 settled=' + ((te && te.settled && te.settled.length) || 0) + ' expired=' + ((te && te.expired && te.expired.length) || 0), 0]);
          } catch (e) { log([nowStamp(), 'plugin', 'turn:end', '异常', oneLine('轮末结算失败：' + String((e && e.message) || e), 160), 0]); }
        }
        // 2026-12-04：缺勤型判据 PREF-DISPATCH-MISSED-01——「大活没派」。
        // 该派没派是「没发生的事」，工具前位点看不见，只能轮末按结果算：
        // 这一轮调了 40 次以上工具、动过 5 个以上不同文件、一次子代理都没派 → 提醒。
        // 阈值取的是 232 个历史会话回放（2817 轮）：40工具+5文件 命中 112 轮 = 4.0%，
        // 30工具+3文件 是 209 轮 7.4%，20 工具 是 11.0%——再低就成噪声。
        try {
          if (turnToolCount >= 40 && turnFiles.size >= 5 && !turnAgentUsed && !startReminded.has(sid0)) {
            log([nowStamp(), 'plugin', 'turn:end', '提示', oneLine('[弱裁判·轮末] PREF-DISPATCH-MISSED-01：这一轮调了 ' + turnToolCount + ' 次工具、动了 ' + turnFiles.size + ' 个文件，一次子代理都没派——先过派工三判据（体量够 / 能并行 / 验收一句话写死），能拆的下次拆出去'), 0]);
          }
        } catch { /* 统计失败不影响结算 */ }
        // 2026-12-04：同轮返工改挂在 turn/end 上。实测 agent/turn-stopping 在本宿主一次都没触发过
        // （gate.tsv 里 turn:stop 零行），而 turn/end 每轮都到；agent 句柄从 attach 时存的表里取。
        try { turnEndRework(sid0, Number.isInteger(t) ? t : (lastTurn.get(sid0) || 0), turnReply.get(sid0) ? String((turnReply.get(sid0) || {}).text || '') : ''); } catch { /* 返工失败不影响轮末 */ }
        turnReply.delete(sid0);
        turnToolCount = 0;
        turnAgentUsed = false;
        turnFiles.clear();
        return;
      }
      if (event.type !== 'assistant/message') return;
      const msg = event.data && event.data.message;
      const blocks = (msg && msg.content) || [];
      let text = '';
      for (const b of blocks) if (b && b.type === 'text' && typeof b.text === 'string') text += b.text;
      if (!text) return;
      const sid = sidOf(session);
      lastSid = sid;
      const list = claims.get(sid) || [];
      list.push({ text: text.length > 4000 ? text.slice(-4000) : text, at: Date.now() });
      claims.set(sid, list.slice(-3));
      // 本轮回复累加（turn:end 结算时「这一轮有没有补上」看的就是它）
      const t2 = event.data && event.data.turn;
      if (Number.isInteger(t2)) {
        const prev = turnReply.get(sid);
        turnReply.set(sid, { turn: t2, text: (prev && prev.turn === t2 ? prev.text : '') + text });
        // 同轮返工复核读的是「最后这一句」，不是整轮流水——整轮流水里还带着「我先查一下」这类话，
        // 拿它判「有没有补来源」会把别的段落的措辞算进来。
        turnLast.set(sid, { turn: t2, text });
      }
      // 回复级判据在这里只记账：用户已经看到这句话了，改不了。
      if (judgeReply) {
        try {
          // 2026-12-04：把用户这一句也带上——「接的是不是整批活」这类判据要看用户说了什么，
          // 不带的话 ctx.userText 恒空、regexHit in:"userText" 永远 miss。
          const hs1 = judgeReply(text, { session, turn: Number.isInteger(t2) ? t2 : (lastTurn.get(sid0) || 0), sessionEvidence: seTextOf(sid), sessionTools: seToolsOf(sid), userText: turnUser.get(sid0) || '' }).slice(0, 3);
          try { turnJudged.add(sid0 + '|' + (Number.isInteger(t2) ? t2 : (lastTurn.get(sid0) || 0))); } catch { /* 记账失败不影响判定 */ }
          for (const h of hs1) {
            log([nowStamp(), 'plugin', 'reply', '提示', oneLine('[回复级·已发出] ' + (h.message || h.id), 120), 0]);
          }
          // ── 同轮返工的兜底（2026-12-04）────────────────────────────
          // 轮收口事件 agent/turn-stopping 在本宿主一次都没触发过（日志零命中），
          // 所以不等收口：回复刚产生、还没结束这一轮，就把「这数没来源」塞回去让它重写。
          // steer 之后模型会在同一轮里再跑一步，用户看到的是改过之后的版本。
          try {
            // 2026-12-05：句柄三条来源。原来只读 session.agent，实测这个字段经常是空的，
            // 读不到就 break，整段兜底等于没跑（01:33 那条日志就是它）。attach 存的表也必须查。
            const ag = (session && (session.agent || (session.ctx && session.ctx.agent))) || agentOfSid(sid0) || null;
            const canSteer = !!(ag && typeof ag.steer === 'function');
            const tn = Number.isInteger(t2) ? t2 : (lastTurn.get(sid0) || 0);
            for (const h of hs1) {
              if (!h || !h.ruleId || !h.promiseId) continue;   // 只有会挂账的（双闸判据）才返工
              const r1 = (RULES.settle || []).find((x) => x && x.id === h.ruleId) || (RULES.reply || []).find((x) => x && x.id === h.ruleId);
              if (!r1) continue;
              const kD = sid0 + '|' + tn + '|' + h.ruleId;
              if (reworkDone.has(kD)) { continue; }
              const kT = sid0 + '|' + tn;
              if ((reworkTurn.get(kT) || 0) >= REWORK_PER_TURN) {
                try { promiseLedger.expire(h.promiseId); } catch { /* 记账失败不影响本轮 */ }
                log([nowStamp(), 'plugin', 'rework', '提示', oneLine('超限放行：本轮已返工 ' + REWORK_PER_TURN + ' 次，不再塞回（' + h.ruleId + '）'), 0]);
                continue;
              }
              reworkDone.set(kD, Date.now());
              // 2026-12-05：这一笔账已经返过工了，按「账 id」也记一笔。轮末兜底段与 turn:stop 段
              // 查的就是 acc.id；只用 sid|turn|ruleId 记，它们认不出来，同一笔账会被再返工一次
              // （实测子代理上下文里出现 [弱裁判·提醒][弱裁判·返工][弱裁判·返工] 叠三层的怪串）。
              try { reworkDone.set(String(h.promiseId), 1); } catch { /* 账 id 记不上不影响本轮 */ }
              reworkTurn.set(kT, (reworkTurn.get(kT) || 0) + 1);
              const st1 = (r1.settle && typeof r1.settle === 'object') ? r1.settle : {};
              const txt = reworkTextOf(r1, st1);
              const oneMsg = makeSteerMessage(txt);
              // 塞得进去就当场塞；塞不进去不放弃，进队列等下一次工具调用前送达（turnEndRework 同一条通道）。
              const plain = String((oneMsg && oneMsg.content && oneMsg.content[0] && oneMsg.content[0].text) || txt || '');
              // 2026-12-05：塞进去了就不要再入队。两条路同时走 = 模型同一句话看到两遍
              // （队列那条会在下一次工具调用前再拼成 [弱裁判·提醒] 送一次）。
              // 2026-12-05 实测（第 6、7 次模拟对照）：agent.steer 塞进去的话，这一轮结束就读不到了
              // （第 7 次子代理答「没有」，账本却记着「已塞回」）；真正能送达的是这条队列——
              // 下一次工具调用前由 tool:pre 注入。两条同时走会让同一句出现两遍（第 6 次子代理上下文里
              // [弱裁判·提醒][弱裁判·返工][弱裁判·返工] 三层叠串就是这么来的）。故只走队列：
              // 要改它就得动手，动手前一定经过 tool:pre。
              try {
                const old = reworkQueue.get(qkey(sid0)) || [];
                // 同一笔账不许在队列里躺两条：内联段（回复刚产生）与轮末段（turn/end）都会入队，
                // 两段的账 id 对不上时同一句话会送两遍（夹具实测队列 2 条、文本完全相同）。
                if (old.length < 3 && !old.some((s) => String(s).indexOf(h.ruleId) >= 0)) {
                  reworkQueue.set(qkey(sid0), old.concat([plain.slice(0, 300)]));
                }
              } catch { /* 队列写不进去只影响送达 */ }
              log([nowStamp(), 'plugin', 'rework', '提示', oneLine('[同轮返工·已入队，下一次工具调用前送达] ' + h.ruleId + '：' + txt.slice(0, 100), 160), 0]);
            }
          } catch (e3) { log([nowStamp(), 'plugin', 'rework', '异常', oneLine('返工失败：' + String((e3 && e3.message) || e3), 160), 0]); }
        } catch { /* 记账失败不影响宿主 */ }
      }
      // 2026-12-04：接活提醒 PREF-DISPATCH-AT-START-01——判断必须落在开工前。
      // 口径来自 公司制\派工规则.md：接活第一步量体量，第一个回复先报三样
      // （几个文件 / 能不能拆 / 验收能不能一句话写死），三样一报，派不派自然有答案。
      // 只在会话第一条回复判一次；用户首条消息不足 80 字（追问、判断题）不判；
      // 子代理工单会话不判（执行员不派工）。回放 232 会话：57 个「长需求非工单」会话里 45 个开头没报（79%）。
      try {
        if (!startChecked.has(sid)) {
          startChecked.add(sid);
          const uFirst = (turnUser.get(sid0) || '').replace(/\s/g, '');
          const isOrder = /本岗资源|工单|执行员|你负责/.test(uFirst);
          const said = /(派|拆|子代理|自己干|我自己|体量|验收|几个文件)/.test(text);
          if (!isOrder && uFirst.length >= 80 && !said) {
            log([nowStamp(), 'plugin', 'reply', '提示', oneLine('[弱裁判·接活] PREF-DISPATCH-AT-START-01：开头没报体量——几个文件 / 能不能拆 / 验收能不能一句话写死；三样一报完，派不派自然有答案（能拆的下次拆出去）'), 0]);
            startReminded.add(sid);
          }
        }
      } catch { /* 提醒失败不影响宿主 */ }
      // 2026-12-03 七期：自己说过的话也进会话证据——下一轮引用「上一轮说过的数」不算编造。
      {
        const prevAcc = sessionEvidence.get(sid) || '';
        const addTxt = text.length > 2000 ? text.slice(-2000) : text;
        sessionEvidence.set(sid, (prevAcc + '\n' + addTxt).slice(-SESSION_EVIDENCE_MAX));
      }
    } catch { /* 订阅不能拖垮宿主 */ }
  };
  try { ctx.on('session/event', onSessionEvent); } catch { }
  onSessionEventRef = onSessionEvent;   // attach 里挂到 agent ctx 的那份也指向它
  let shadowJudge = null;
  let engineRuleCount = 0;
  // 2026-12-04 热加载：判据数组放桶里，改完 rules.json 就地换桶，不必重启宿主。
  const RULES = { pre: [], reply: [], post: [], settle: [] };
  // ── 双闸同轮闭环（2026-12-04 用户定）────────────────────────────────
  // 语义：第一闸在回复发出时提醒；第二闸在「这一轮要关」之前复核，没核实就把话塞回去重写，
  //       返工完这一轮才关。问题不许带到下一轮（带过去等于已经输出过一份错数据）。
  // 宿主口子：agent/turn-stopping（serial）——轮要关之前等监听器，监听器里 agent.steer 一句
  //       回去，机器会重读收件箱再跑一步，轮不关。见 dsh-tool-cordis/lib/types/api-catalog.js。
  const REWORK_LIMIT = 1;       // 同一判据同一轮最多返工几次
  const REWORK_PER_TURN = 2;    // 一轮总共最多返工几次
  const REWORK_BUDGET_MS = 50;  // 复核时间预算：超了就放过，不许因为核账拖慢每一轮
  const reworkDone = new Map(); // session|turn|ruleId -> 次数
  const reworkTurn = new Map(); // session|turn -> 本轮已返工次数
  const turnJudged = new Set(); // session|turn：这一轮已过回复级判定（消息事件判过 或 收口补判过）
  let steerFactory = null;      // createUserMessage，取不到就手搓消息对象
  const makeSteerMessage = (text) => {
    const content = [{ type: 'text', text }];
    const source = { kind: 'weakreferee-rework' };
    if (steerFactory) { try { return steerFactory({ content, source }); } catch { /* 落到手搓 */ } }
    // 2026-12-05：宿主侧 createUserMessage 在本机解析不到（profile 的 node_modules 里没有
    // @deepseek-ai/dsh-llm，ERR_MODULE_NOT_FOUND），steerFactory 一直是 null，一直在走手搓分支。
    // 而 UserMessage 是 MessageBase，必须带 id（id/content/source 三件）；手搓消息缺 id 时
    // agent.steer 不报错、账本还写「已塞回」，但模型上下文里看不到那句话——第五次模拟实测如此。
    // 这里照宿主 createMessage 的同一做法补 id（{...input, id: randomUUID()}），让话真能被读到。
    try { return { id: randomUUID(), role: 'user', content, source }; } catch { return null; }
  };
  // 返工话术：一句话、带口径、不给选择题。用判据自己的 fix 打底，没有就退回 message。
  const reworkTextOf = (r, st) => {
    // 光写「待核」不算交代（回放里 7/17 就是这样被回来的）——要求指向出处，或说清怎么查。
  const tail = '要么指向具体出处（哪个文件第几行／哪个页面／哪次调用），要么写「这个数待核」并一句话说清从哪能拿到。改完再给我。';
    const body = oneLine(st.fix || r.fix || st.message || r.message || '这条还没交代清楚', 200);
    return '[弱裁判·返工] ' + (r.id || '?') + '：' + body + '\n' + tail;
  };
  // 2026-12-04：turn/end 兜底返工。turn-stopping 在本宿主从不触发，回复消息事件也时有时无，
  // 所以把「判一次 + 塞回去重写」搬到每轮必到的 turn/end 上：判完若发现带 open.action==='steer'
  // 的活账，就用 attach 存下的 agent 句柄 steer。同一 (会话|轮) 只做一次。
  // 已叫过、还没改的账：认账放行（记成超限），绝不无限返工。turn-stopping 与 turn/end 两条路共用。
  const releaseExhausted = (sid) => {
    let n = 0;
    try {
      const open = promiseLedger.listOpen(sid) || [];
      if (process.env.DSH_JUDGE_DEBUG) console.error('[release] sid=' + sid + ' open=' + open.length + ' keys=' + JSON.stringify([...reworkDone.keys()]));
      for (const acc of open) {
        if ((reworkDone.get(acc.id) || 0) < REWORK_LIMIT) continue;
        try { promiseLedger.expire(acc.id); } catch { continue; }
        n++;
        log([nowStamp(), 'plugin', 'turn:stop', '提示', oneLine('[双闸·超限放行] ' + acc.ruleId + '：' + String(acc.text || '').slice(0, 60), 200), 0]);
      }
    } catch { /* 放行失败不牵连 */ }
    return n;
  };
  const turnEndRework = (sid, turn, replyText) => {
    try {
      if (!promiseLedger || !replyText || String(replyText).trim().length < 10) return 0;
      const tk = sid + '|' + turn;
      if ((reworkTurn.get(tk) || 0) > REWORK_PER_TURN) return 0;
      const judgedKey = sid + '|' + turn;
      if (!turnJudged.has(judgedKey) && typeof judgeReply === 'function') {
        turnJudged.add(judgedKey);
        try { judgeReply(replyText, { session: sid, turn, userText: turnUser.get(sid) || '' }); } catch { /* 判不了就只记账 */ }
      }
      const accs = promiseLedger.listOpen(sid) || [];
      if (!accs.length) return 0;
      const agent = agentOfSid(sid) || null;
      // 2026-12-05：轮末返工为什么没动静，长期没有一行日志可查（线上只见到「没拿到句柄」）。
      // 三个数就够了：有没有回复文本、有没有未结账、句柄找没找到。
      if (process.env.DSH_JUDGE_DEBUG) console.error('[te-rework] sid=' + sid + ' turn=' + turn + ' replyLen=' + String(replyText || '').length + ' open=' + accs.length + ' agent=' + !!agent + ' settleRules=' + ((RULES && RULES.settle && RULES.settle.length) || 0));
      let steered = 0;
      for (const acc of accs) {
        const r = (RULES.settle || []).find((x) => x && x.id === acc.ruleId);
        const openAction = (r && r.open && r.open.action) || (r && r.action) || '';
        if (openAction !== 'steer') continue;
        // 上限按「这一笔账」算，不按轮算：同一笔账叫过一次还没改，下一次轮末就认账放行。
        const byJudge = acc.id;
        if ((reworkDone.get(byJudge) || 0) >= REWORK_LIMIT) {
          // 已经叫过一次还没改：认账放行，账上记成超限（绝不无限返工）
          try { promiseLedger.expire(acc.id); } catch { /* 单笔失败不牵连 */ }
          log([nowStamp(), 'plugin', 'turn:end', '提示', oneLine('[双闸·超限放行] ' + acc.ruleId + '：' + String(acc.text || '').slice(0, 60), 200), 0]);
          continue;
        }
        const st = (r && r.settle && typeof r.settle === 'object') ? r.settle : {};
        const msg = makeSteerMessage(reworkTextOf(r || { id: acc.ruleId }, st));
        if (!msg) continue;
        // 先试真塞回去（宿主支持才有效），无论成不成都把话放进队列——下一次工具调用前一定送达。
        // 2026-12-05：与回复事件里的那段同一口径——只入队，不调 steer（steer 的话这一轮结束即读不到）。
        try {
          const old = reworkQueue.get(qkey(sid)) || [];
          const ptxt = String(msg && (msg.content && msg.content[0] && msg.content[0].text) || '').slice(0, 300);
          // 与内联段同一去重口径：同一 ruleId 已在队列里就不再入队。
          if (old.length < 3 && !old.some((s) => String(s).indexOf(acc.ruleId) >= 0)) {
            reworkQueue.set(qkey(sid), old.concat([ptxt]));
          }
        } catch { /* 队列写不进去只影响送达 */ }
        reworkDone.set(byJudge, (reworkDone.get(byJudge) || 0) + 1);
        reworkTurn.set(tk, (reworkTurn.get(tk) || 0) + 1);
        steered++;
        log([nowStamp(), 'plugin', 'turn:end', '提示', oneLine('[双闸·轮末返工·已入队，下一次工具调用前送达] ' + acc.ruleId + '：' + String(acc.text || '').slice(0, 60), 200), 0]);
      }
      return steered;
    } catch { return 0; }
  };
  try {
    const onTurnStopping = async ({ agent, turn }) => {
      try {
        if (!agent || !promiseLedger) return;
        if (process.env.DSH_JUDGE_DEBUG) console.error('[rework][t1] agent=' + !!agent + ' ledger=' + !!promiseLedger + ' settleRules=' + ((RULES && RULES.settle && RULES.settle.length) || 0));
        const rules = (RULES && RULES.settle) || [];
        if (!rules.length) return;
        const sidEarly = sidOf(agent && agent.session);
        // 每次收口先把「已叫过还没改」的账放行掉——这一步与是否重复处理无关，必须最先做，
        // 否则账会永远挂着（2026-12-04 夹具里就是这个坑：第二遍走 early return，放行被跳过）。
        try { const n0 = releaseExhausted(sidEarly); if (process.env.DSH_JUDGE_DEBUG) console.error('[release-call] n=' + n0); } catch (e) { if (process.env.DSH_JUDGE_DEBUG) console.error('[release-err] ' + String((e && e.message) || e)); }
        const sid = sidOf(agent && agent.session);
        const last = turnLast.get(sid);
        const replyText = last && last.turn === turn ? last.text : '';
        if (process.env.DSH_JUDGE_DEBUG) console.error('[rework][t2] sid=' + sid + ' last=' + JSON.stringify(last && { t: last.turn, n: (last.text || '').length }) + ' turn=' + turn);
        if (!replyText || replyText.length < 10) return;
        const tk = sid + '|' + turn;
        // 2026-12-04：两个 ctx 都挂了同一个监听，不加这道锁会同一轮返工两次、发两条。
        // 键＝会话|轮，处理过的下一轮不再拦（同一轮只让第一次挂上的那个干活）。
        if (reworkSent.has(tk)) { try { releaseExhausted(sid); } catch { /* 放行失败不影响 */ } return; }
        reworkSent.add(tk);
        if (reworkSent.size > 4000) reworkSent.clear();
        const used0 = reworkTurn.get(tk) || 0;
        let accs = [];
        // 2026-12-04 事件簇判法（StructMem 的 event-level binding 落到本插件上）：
        // 回复级判据原来挂在「每来一条 assistant 消息」的事件上，实测这句会漏（16:05 那句带着数字
        // 的回复压根没进判定）。收口前补一次「整轮判」：这一轮的用户话 + 本轮最后一句回复一起判，
        // 判完再走下面的复核。判过就记一笔，避免与消息事件那次重复挂账（open 本身也按轮幂等）。
        try {
          const judgedKey = sid + '|' + turn;
          if (!turnJudged.has(judgedKey) && typeof judgeReply === 'function') {
            turnJudged.add(judgedKey);
            const uTxt = turnUser.get(sid) || '';
            judgeReply(replyText, { session, turn, userText: uTxt });
            log([nowStamp(), 'plugin', 'turn:stop', '调试', oneLine('收口补判：本轮消息事件没到判定，按整轮补判一次（' + String(replyText.length) + ' 字）', 140), 0]);
          }
        } catch { /* 补判失败不影响复核 */ }
        try { accs = promiseLedger.listOpen(sid) || []; } catch { accs = []; }
        if (!accs.length) {
          if (process.env.DSH_JUDGE_DEBUG) console.error('[rework][t3] listOpen(' + sid + ')=0 全量=' + JSON.stringify((function () { try { return (promiseLedger.listOpen() || []).map((a) => a.session + '/' + a.ruleId); } catch (e) { return 'ERR:' + e.message; } })()));
          return;
        }
        if (process.env.DSH_JUDGE_DEBUG) console.error('[rework]', 'sid=' + sid, 'turn=' + turn, 'rules=' + rules.length, 'accs=' + accs.length, 'text=' + replyText.slice(0, 30));
        const t0 = Date.now();
        let steered = 0;
        for (const acc of accs) {
          if (process.env.DSH_JUDGE_DEBUG) console.error('[loop] acc.id=' + String(acc.id) + ' rule=' + acc.ruleId + ' done=' + JSON.stringify([...reworkDone.entries()]));
          const r0 = rules.find((x) => x && x.id === acc.ruleId);
          if (r0 && (reworkDone.get(acc.id) || 0) >= REWORK_LIMIT) {
            // 放行不受时间预算限制：这一步只是写一行账，很快，而且必须做（否则账永远挂着）
            try { promiseLedger.expire(acc.id); } catch { /* 单笔失败不牵连 */ }
            log([nowStamp(), 'plugin', 'turn:stop', '提示', oneLine('[双闸·超限放行] ' + acc.ruleId + '：' + String(acc.text || ''), 200), 0]);
            continue;
          }
          if (Date.now() - t0 > REWORK_BUDGET_MS) break;
          const r = rules.find((x) => x && x.id === acc.ruleId);
          if (!r) continue;
          const byJudge = acc.id;
          const st = r.settle && typeof r.settle === 'object' ? r.settle : {};
          // 已经返工过一次：认账放行（绝不无限返工），账上标 exhausted
          if ((reworkDone.get(byJudge) || 0) >= REWORK_LIMIT) {
            try { promiseLedger.expire(acc.id); } catch { /* 单笔失败不牵连 */ }
            log([nowStamp(), 'plugin', 'turn:stop', '提示', oneLine('[双闸·超限放行] ' + r.id + '：' + String(acc.text || ''), 200), 0]);
            continue;
          }
          let ok = false;
          if (st.evidence) {
            try { ok = new RegExp(st.evidence, 'i').test(replyText); } catch { ok = false; }
          }
          if (ok) {
            try { promiseLedger.settle(acc.id, 'evidence'); } catch { /* 同轮结清 */ }
            log([nowStamp(), 'plugin', 'turn:stop', '调试', oneLine('[双闸·同轮结清] ' + r.id, 120), 0]);
            continue;
          }
          if (used0 + steered >= REWORK_PER_TURN) break;
          // 2026-12-05：这里原来调 agent.steer，实测塞进去的话这一轮结束就读不到（第 7 次模拟：
          // 账本记「已塞回」，子代理答「没有」）。改成与另外两段同一口径——只入队，下一次 tool:pre 送达。
          const msg = makeSteerMessage(reworkTextOf(r, st));
          if (!msg) break;
          try {
            const old = reworkQueue.get(qkey(sid)) || [];
            const ptxt = String((msg.content && msg.content[0] && msg.content[0].text) || '').slice(0, 300);
            if (ptxt && old.length < 3 && !old.some((s) => String(s).indexOf(r.id) >= 0)) {
              reworkQueue.set(qkey(sid), old.concat([ptxt]));
            }
          } catch (e) { log([nowStamp(), 'plugin', 'turn:stop', '异常', oneLine('入队失败：' + String((e && e.message) || e), 160), 0]); }
          steered++;
          reworkDone.set(byJudge, 1);
          reworkTurn.set(tk, used0 + steered);
          log([nowStamp(), 'plugin', 'turn:stop', '提示', oneLine('[双闸·同轮返工·已入队] ' + r.id + '：' + String(acc.text || ''), 200), 0]);
        }
      } catch { /* 复核失败不能挡住这一轮收口 */ }
    };
    // 两处都挂：根 ctx（部分宿主形态收得到）与 agent ctx（attach 里挂，事件真正的发出地）。
    onTurnStoppingRef = onTurnStopping;
    try { ctx.on('agent/turn-stopping', onTurnStopping); } catch { /* 宿主没有这个事件就只靠 agent ctx */ }
  } catch { /* 宿主没有这个事件就退回旧行为 */ }
  // 顺手把 createUserMessage 拿到：宿主包能解析就用官方的，解析不到就用手搓对象兜住。
  try {
    import('@deepseek-ai/dsh-llm').then((m) => { if (m && typeof m.createUserMessage === 'function') steerFactory = m.createUserMessage; }).catch(() => { });
  } catch { /* 老宿主没这个包 */ }
  let reloadRules = null;
  // 2026-12-04：代码热加载（用户定「别来回重启」）。判定逻辑与参数表改完即生效，
  // 只有改 event 接线（本文件）才需要重启。
  let hotCodeRefresh = null;
  let watchFiles = [];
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
      // ── 代码热加载（2026-12-04）──────────────────────────────────────────
      // 只认「纯函数」这几个：判一句话违不违规、展开判据、看命令形态。它们不存状态，
      // 重新 require 一遍就等于换了脑子。带状态的（history/ledger/promise-ledger/hitlog/
      // packmgr/probation/live）一律不碰——换掉它们等于把内存里的游标和缓存清零。
      // 做法不是换引用，而是把新模块的导出【原地覆盖】到旧对象上：index.js 里所有
      // `JE.judgeEx(...)` 这类调用点都不用改一行。
      const HOT_FILES = [
        join(ENGINE_DIR, 'cmd-shape.js'),
        join(ENGINE_DIR, 'scan.js'),
        join(ENGINE_DIR, 'schema.js'),
        join(ENGINE_DIR, 'action-override.js'),
        join(ENGINE_DIR, 'expand.js'),
        join(ENGINE_DIR, 'judge.js'),
      ];
      const HOT_ORIGIN = new Map();
      for (const f of HOT_FILES) { try { HOT_ORIGIN.set(f, REQ(f)); } catch { /* 缺文件不影响别的 */ } }
      const stampOf = () => {
        let s = '';
        for (const f of HOT_FILES) { try { s += statSync(f).mtimeMs + ';'; } catch { s += '0;'; } }
        try { s += statSync(opts.paramcheckPath).mtimeMs; } catch { s += '0'; }
        return s;
      };
      // 第一次调用只建基线不重载：Windows 上 statSync 偶尔会因占用/杀软扫盘瞬时失败，
      // 那一次读出来的 '0' 会让基线跟真实 mtime 对不上，于是开局就白换一次脑子。
      let hotStamp = null;
      if (process.env.DSH_JUDGE_NO_HOTCODE !== '1') {
        hotCodeRefresh = () => {
          let st;
          try { st = stampOf(); } catch { return false; }
          if (hotStamp === null) { hotStamp = st; return false; }
          if (st === hotStamp) return false;
          const prev = hotStamp;
          hotStamp = st;
          const REQ2 = createRequire(import.meta.url);
          try {
            // 先删缓存再按依赖顺序 require：cmd-shape/scan/schema 是 judge 的下游，
            // 顺序反了 judge 会拿到旧的子模块。
            for (const f of HOT_FILES) { try { delete REQ2.cache[REQ2.resolve(f)]; } catch { /* 没解析到就跳过 */ } }
            for (const f of HOT_FILES) {
              const fresh = REQ2(f);
              const box = HOT_ORIGIN.get(f);       // JE / EX 就是这两个对象本身
              if (!box || box === fresh) continue;
              for (const k of Object.keys(fresh)) { try { box[k] = fresh[k]; } catch { /* 只读导出跳过 */ } }
            }
            // 参数表：check/checkText 是解构出来的函数引用，得手动换
            try {
              delete REQ2.cache[REQ2.resolve(opts.paramcheckPath)];
              const pc2 = REQ2(opts.paramcheckPath);
              if (typeof pc2.check === 'function') check = pc2.check;
              checkText = typeof pc2.checkText === 'function' ? pc2.checkText : null;
            } catch { /* 参数表读不了就先用旧的 */ }
            // 展开要重跑一次：新的 expand/judge 换上去之后，RULES 里存的还是旧函数结果
            if (typeof reloadRules === 'function') reloadRules();
            log([nowStamp(), 'plugin', 'hotcode', '调试', '代码热加载：引擎与参数表已换新（判据重新展开）', 0]);
            return prev !== st;
          } catch (e5) {
            log([nowStamp(), 'plugin', 'hotcode', '错误', oneLine('代码热加载失败，继续用旧代码：' + String((e5 && e5.message) || e5), 160), 0]);
            return false;
          }
        };
        ctx.logger?.info?.('[judge-gate] 代码热加载已开：改 engine/{judge,expand,cmd-shape,scan,schema,action-override}.js 或 lib/paramcheck.js 不用重启');
      }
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
      // 带 at 的判据归对应位点跑（fs/write-intent、fs/edit-intent、llm/stream），
      // 不再在 tool:pre 重复跑一遍——否则同一条判据两个位点各开一次口。
      RULES.pre = ex.rules.filter((r) => (r.when || 'tool:pre') === 'tool:pre' && !r.at);
      engineRuleCount = RULES.pre.length;
      {
        RULES.reply = ex.rules.filter((r) => (r.when || '') === 'reply');
        {
          judgeReply = (txt, extra) => {
            // 2026-12-04：带调用历史。回复级判据大多数声明 needs:["history"]（要对照「最近有没有真跑过、
            // 有没有读过文件」），这里不传的话引擎一律判「跳过」——线上回复级判据因此从来没有真命中过，
            // 也就从来没有开出过一笔账（宿主 data 目录里 promise-ledger.jsonl 一直不存在就是这个原因）。
            let hist2 = null;
            // 会话名可能以三种形态到这里：id 字符串、agent 对象、或者干脆是 undefined。
            // 历史文件名是 safeName(原始 id) 算出来的，名字差一个字符就读不到（safeName 末尾带 sha1 后缀），
            // 所以这里逐个候选试一遍，谁读得到用谁——线上就是这样一直读空、回复级判据全部跳过的。
            try {
              const cands = [];
              const raw0 = extra && extra.session;
              try { cands.push(sessionOf(raw0 || lastSid)); } catch { /* 取不到就跳过 */ }
              if (typeof raw0 === 'string') cands.push(raw0);
              if (process.env.DSH_SESSION_ID) cands.push(process.env.DSH_SESSION_ID);
              if (lastSid) { try { cands.push(sessionOf(lastSid)); } catch { /* 同上 */ } if (typeof lastSid === 'string') cands.push(lastSid); }
              for (const c of cands) {
                if (!c) continue;
                const got = HS.recent(HIST_DIR, c, 20);
                if (got && got.length) { hist2 = got; break; }
              }
            } catch { hist2 = null; }
            const e2 = JE.judgeEx(Object.assign({
              when: 'reply', tool: '*', replyText: String(txt || ''),
              lastResult: lastToolResult, turnEvidence: evidenceText(),
              turnTools: turnToolCount, history: hist2 || undefined,
            }, extra || {}), RULES.reply);
            const hs = (e2 && e2.hits) || [];
            // 2026-12-04 排查：回复级判据为什么在真机上不开口——每进一次就留一行证据
            // （字数 / 历史条数 / 判据数 / 命中数 / 跳过原因）。设 DSH_JUDGE_NO_REPLYLOG=1 可关掉。
            if (process.env.DSH_JUDGE_NO_REPLYLOG !== '1') {
              try {
                const sk2 = (e2 && e2.skipped) || [];
                const why = sk2.slice(0, 4).map((s) => (s.ruleId || '?') + ':' + (s.reason || s.needs || '')).join('|');
                log([nowStamp(), 'plugin', 'replydbg', '调试', oneLine('reply 判定 字数=' + String(txt || '').length
                  + ' 历史=' + ((hist2 && hist2.length) || 0) + '/' + RULES.reply.length + '条 命中=' + hs.length
                  + (why ? ' 跳过=' + why : ''), 240), 0]);
              } catch { /* 日志失败不影响判定 */ }
            }
            const byId2 = new Map();
            for (const r of RULES.reply) if (r && r.id) byId2.set(r.id, r);
            // 2026-12-04：命中之后要真挂账。原来这里是「算出命中 → 直接 return」，账根本没开过——
            // 同轮返工那段拿 h.promiseId 判断，promiseId 恒空，所以返工一次都不会发生。
            // 事件簇按「会话#轮」记，关系（首次/复发）由 promise-ledger 自己算。
            const sid2 = sessionOf((extra && extra.session) || lastSid);
            const tn2 = Number.isInteger(extra && extra.turn) ? extra.turn : (lastTurn.get(sid2) || 0);
            return hs.map((h) => {
              const rid = h.ruleId || (h.rule && h.rule.id) || '?';
              const rr = h.rule || byId2.get(rid) || null;
              let promiseId = '';
              if (rr && rr.open && promiseLedger) {
                try {
                  const r2 = promiseLedger.open(rid, { session: sid2, turn: tn2 }, String(txt || ''),
                    { action: (rr.open && rr.open.action) || 'warn' });
                  if (r2 && r2.id) promiseId = r2.id;
                } catch { /* 开账失败不影响这次提示 */ }
              }
              return { id: rid, ruleId: rid, promiseId, message: h.message || (rr && rr.message) || '' };
            });
          };
        }
      }
      // 引擎接上了：告诉参数表「别自作主张判了」——它退成 JSON 容错 + 备份 + J14。
      // 2026-11-24 六条裁定之一：同一件事只能有一个判定者，两套并存就是两套标准。
      {
        RULES.post = ex.rules.filter((r) => (r.when || '') === 'tool:post');
        {
          judgePost = (exec, result, txt) => {
            // 2026-12-03 一期：先记结果快照，再判本批 tool:post 判据。
            // 顺序不能反：回复级判据读的是「已经发生过的结果」，post 判据自己只看本次。
            lastToolResult = {
              tool: String((exec && exec.name) || ''),
              isError: !!(result && result.isError === true),
              text: String(txt || '').slice(0, 2000),
              at: Date.now(),
            };
            // 同一条结果也进证据池：回复级判据要能回看本轮更早的结果（不只是最后一格）
            pushEvidence((exec && exec.name) || '', txt);
            // 2026-12-04：缺勤型判据要的两样只有钩子这里拿得到——工具名（是不是派了子代理）
            // 与写类工具的目标路径（这一轮动了几个不同文件）。轮末拿它们算「大活有没有派」。
            try {
              const tname = String((exec && exec.name) || '');
              if (/^(agent|subagent|task)/i.test(tname)) turnAgentUsed = true;
              if (/^(write|edit)$/i.test(tname)) {
                const a2 = (exec && exec.arguments) || {};
                const fp2 = String(a2.file_path || a2.path || a2.filePath || '');
                if (fp2) turnFiles.add(fp2.toLowerCase());
              }
            } catch { /* 统计失败不影响判据 */ }
            try {
              const e3 = JE.judgeEx({
                when: 'tool:post',
                tool: String((exec && exec.name) || '*'),
                args: (exec && exec.arguments) || {},
                resultText: String(txt || ''),
                result,
              }, RULES.post);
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
      {
        // 2026-12-03 四期：fs 位点判据组。判据里写 at:"fs/write-intent" / "fs/edit-intent"
        // 的进这里，由 onFsWriteIntent / onFsEditIntent 在落盘前跑。
        fsWriteRules = ex.rules.filter((r) => (r.at || '') === 'fs/write-intent');
        fsEditRules = ex.rules.filter((r) => (r.at || '') === 'fs/edit-intent');
        if (fsWriteRules.length || fsEditRules.length) {
          // 落盘前判据的 handler：拿 getter 而不是数组，避免闭包捕获空数组
          const denyAt = (getList, at) => (target) => {
            const list = getList();
            if (!judgeFsIntent || !list || !list.length) return undefined;
            let h = null;
            try { h = judgeFsIntent(list, at, target); } catch { return undefined; }
            if (!h) return undefined;
            const rid = h.ruleId || (h.rule && h.rule.id) || '?';
            const rr = h.rule || null;
            const txt = h.message || (rr && rr.message) || '弱裁判：这次写入不通过';
            try { log([nowStamp(), 'plugin', at, '拦下', oneLine('[' + rid + '] ' + txt, 220), 0]); } catch { /* 记账失败不影响拦 */ }
            const e = new Error(txt);
            e.code = 'FS_NOT_OBSERVED';
            throw e;
          };
          judgeFsIntent = (list, at, target) => {
            const tp = String((target && (target.displayPath || target.path || target.targetKey)) || '').replace(/\\/g, '/');
            // 2026-12-03：tool 必须报真实工具名（write / edit），不能写 'fs'——
            // 判据的 appliesTo 写的是 {tool:"write"}，报 'fs' 会被 appliesTo 过滤掉，命中恒空。
            const toolName = at === 'fs/edit-intent' ? 'edit' : 'write';
            const e5 = JE.judgeEx({ when: at, at, tool: toolName, args: { file_path: tp }, file_path: tp }, list);
            const hs = ((e5 && e5.hits) || []).filter((h) => !h.error);
            return hs[0] || null;
          };
          // 钩子直接挂，不包 ctx.effect：cordis 的 effect 是「副作用登记」，回调里的注册
          // 在真实宿主里不会像 mock 那样当场执行（第四轮实测：包了 effect 后钩子一次都没被调到）
          //
          // ⚠ 2026-12-03 实测结论：本机 profile 的 bundles 里没有 @deepseek-ai/dsh-tool-fs，
          //   也没有 dsh-fs-observation-policy，write/edit 工具是 @deepseek-ai/dsh-base 内置的，
          //   它不发 fs/write-intent 事件——所以这两行在本机永不触发（不是 bug，是环境没有这个事件源）。
          //   要这个位点生效：装 dsh-tool-fs（会跟 base 的 write 工具撞名，需先决定留哪个）。
          //   在此之前，判据一律走 tool:pre，判的是同一件事，只是时机早一步。
          try {
            if (typeof ctx.on === 'function') {
              // 必须注册到 root：cordis 的 waterfall 只沿「调用方 ctx 及其祖先」分发，
              // 插件自己 ctx 注册的监听，宿主的工具插件（另一个子 ctx）根本调不到
              // （2026-12-03 用真实 cordis 实测：root.on + 子 ctx 调=收到；插件 ctx.on + 别个 ctx 调=收不到）
              const ev = ctx && ctx.root ? ctx.root : ctx;
              // prepend: true 是关键。cordis 的 waterfall 是「第一个 listener 不调 next 就定局」，
              // 官方 dsh-fs-observation-policy 先注册（lib/index.js 注释自述 listener 签名为
              // (target, actor, next) 且它不调 next），会挡住后面所有 listener。插到队首要先判。
              const fsOpts = { prepend: true };
              ev.on('fs/write-intent', denyAt(() => fsWriteRules, 'fs/write-intent'), fsOpts);
              ev.on('fs/edit-intent', denyAt(() => fsEditRules, 'fs/edit-intent'), fsOpts);
            }
          } catch (err4) {
            ctx.logger?.warn?.('[judge-gate] 落盘前判据没挂上：' + (err4 && err4.message ? err4.message : err4) + '（闸照常工作）');
          }
        }
      }
      {
        // 承诺账本（2026-12-03 二期）：结算名单是「所有带 settle 的判据」，不按 when 过滤——
        // 挂账可能发生在 tool:pre / reply / tool:post 任一阶段，只按 when 取会漏掉一半的账。
        RULES.settle = ex.rules.filter((r) => r && r.settle);
        {
          judgeTurnEnd = (ev) => {
            const e4 = JE.judgeEx({
              when: 'turn:end',
              tool: '*',
              session: ev && ev.session,
              turn: ev && ev.turn,
              replyText: ev && ev.replyText,
              userText: ev && ev.userText,
              history: (() => { try { return HS.recent(HIST_DIR, sessionOf(ev && ev.session), 20) || []; } catch { return []; } })(),
            }, RULES.settle);
            return (e4 && e4.hits) || [];
          };
        }
      }
      // 2026-12-04 热加载：改了 rules.json 不必重启宿主（用户口径：改判据是最日常的活，
      // 每次都要重启机器就不叫工具了）。只重读规则，不重挂监听、不清账本——
      // 账本与历史是数据，不该随规则一起换；改错了解析失败就留着旧桶继续跑。
      reloadRules = () => {
        try {
          // 先自己把每个 rules.json 读一遍：引擎遇到坏包是「跳过这个包」，
          // 直接换桶会让那个包的判据整体消失（等于闸被静默关掉一角）。
          // 改错了宁可不换——旧规则继续跑，账本记一笔。
          const bad = [];
          for (const f4 of watchFiles) {
            try { JSON.parse(readFileSync(f4, 'utf8')); } catch (e4) { bad.push(f4 + ' → ' + (e4 && e4.message)); }
          }
          if (bad.length) throw new Error('有包读不出来，不换规则：' + bad.join('；'));
          const rs1 = JE.load(dirs, JE.ENV);
          let list1 = rs1.rules;
          if (only.length) list1 = list1.filter((r) => only.includes(r.id) || only.includes(r.legacyJudge));
          const ex1 = EX.expandAll(list1, { dir: LIB_DIR });
          RULES.pre = ex1.rules.filter((r) => (r.when || 'tool:pre') === 'tool:pre' && !r.at);
          RULES.reply = ex1.rules.filter((r) => (r.when || '') === 'reply');
          RULES.post = ex1.rules.filter((r) => (r.when || '') === 'tool:post');
          RULES.settle = ex1.rules.filter((r) => r && r.settle);
          fsWriteRules = ex1.rules.filter((r) => (r.at || '') === 'fs/write-intent');
          fsEditRules = ex1.rules.filter((r) => (r.at || '') === 'fs/edit-intent');
          engineRuleCount = RULES.pre.length;
          if (engineRuleCount > 0) process.env.DSH_JUDGE_ENGINE_PRIMARY = '1';
          log([nowStamp(), 'plugin', 'reload', '调试',
            '热加载：原始 ' + list1.length + ' 条｜tool:pre ' + RULES.pre.length + '｜reply ' + RULES.reply.length
            + '｜post ' + RULES.post.length + '｜双闸 ' + RULES.settle.length], 0);
          return true;
        } catch (e1) {
          ctx.logger?.warn?.('[judge-gate] 热加载失败，继续用旧规则：' + (e1 && e1.message ? e1.message : e1));
          log([nowStamp(), 'plugin', 'reload', '错误', '热加载失败：' + (e1 && e1.message ? e1.message : e1)], 0);
          return false;
        }
      };
      {
        // 盯每个包的 rules.json（间隔两秒轮询 mtime，Windows 上比 fs.watch 稳，
        // 编辑器「先写临时文件再改名」的保存方式也能看到）。自定义包也算——mine 改得最勤。
        const files = [];
        for (const d of dirs) files.push(join(d, 'rules.json'));
        try {
          for (const d of readdirSync(CUSTOM_ROOT)) {
            const f2 = join(CUSTOM_ROOT, d, 'rules.json');
            if (existsSync(f2)) files.push(f2);
          }
        } catch { /* 没有自建包 */ }
        watchFiles = files;
        let timer = null;
        for (const f3 of files) {
          try {
            watchFile(f3, { interval: 2000 }, (cur, prev) => {
              if (!prev || cur.mtimeMs === prev.mtimeMs) return;
              if (timer) clearTimeout(timer);
              timer = setTimeout(() => { timer = null; reloadRules(); }, 300);
            });
          } catch { /* 盯不住的包不影响别的包 */ }
        }
        ctx.logger?.info?.('[judge-gate] 热加载已开：盯 ' + files.length + ' 个 rules.json，改完两秒内生效');
        try {
          __testHooks.reload = reloadRules;
          __testHooks.counts = () => ({
            pre: RULES.pre.length, reply: RULES.reply.length,
            post: RULES.post.length, settle: RULES.settle.length,
          });
        } catch { /* 夹具钩子挂不上不影响闸 */ }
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
        const sid3 = sessionOf(call && call.session);
        // 工具闸自己不知道在第几轮：轮号取最后一次 turn/start 或 turn/end 给的号（拿不到就是 0）
        const turnNo = Number.isInteger(call && call.turn) ? call.turn : (lastTurn.get(sid3) || 0);
        const call2 = Object.assign({}, call);
        if (hist) call2.history = hist;
        if (replyText) call2.replyText = replyText;
        call2.turn = turnNo;
        const ex = JE.judgeEx(call2, RULES.pre);
        // 开口去重（2026-12-03 二期）：同一判据同一轮最多开口一次。
        // block 不去重——拦人必须每次拦，否则同一轮第二次踩同一条就静悄悄过去了。
        let hits = (ex && ex.hits) || [];
        const kept = [];
        for (const h of hits) {
          if (h && h.open && h.action !== 'block') {
            const k = sid3 + '|' + (h.ruleId || '?');
            if (openSeen.get(k) === turnNo) continue;
            openSeen.set(k, turnNo);
            if (openSeen.size > 2000) openSeen.clear();
          }
          kept.push(h);
        }
        hits = kept;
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
        for (const r of RULES.pre) if (r && r.id) byId.set(r.id, r);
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
    // 代码热加载：判定逻辑/参数表改过就先换脑子（statSync 几个文件，微秒级）
    try { if (hotCodeRefresh) hotCodeRefresh(); } catch { /* 换不成就用旧的 */ }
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
          let r2 = checkText(exec.name, badJson ? null : args);
          // 2026-12-04：J14 同一会话同一档位只说一次。它原来不看喊过没有，
          // 条件（近一小时没查过）在查之前一直成立，于是每次动正式位置都再喊一遍，
          // 实测八分钟喊了 40 次——喊成背景噪音，等于没喊。拦下的文案不参与去重。
          if (r2 && r2.status !== '拦下' && r2.judge === 'J14' && r2.notes) {
            const lbl = (String(r2.notes).match(/「([^」]+)」/) || [null, 'J14'])[1];
            if (noticeDup(sessionOf(exec), 'J14', lbl)) r2 = null;
          }
          if (r2 && r2.notes) {
            notes = notes ? `${notes}；${r2.notes}` : r2.notes;
            if (r2.status === '拦下') {
              status = '拦下';
              judge = r2.judge || 'J3';
            } else if (status === '通过') {
              // 2026-12-04：J14 这类「只提示」的文本判据原来只把文字拼进 notes，status 仍是「通过」，
              // 而提示只在 status==='提示' 时才挂到 callId 上送回模型——于是 J14 单个命中时一句也发不出去，
              // 只有恰好同时撞上别的引擎提示才搭车露一次脸。这正是「喊了等于没喊」的一半原因。
              status = '提示';
              if (r2.judge) judge = r2.judge;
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
              // 2026-12-04：按「判据 + 撞在哪个对象」记账，同一笔账没结之前不再重复送达。
              // 原来同一个文件连改五次就喊五次，五次说的是同一句话。
              const nSid = sessionOf(exec);
              const nSig = noticeSig(exec.name, args);
              const liveIds = es.ids.filter((id) => !noticeDup(nSid, id, nSig));
              const liveOthers = (es.others || []).filter((o) => !noticeDup(nSid, o.id, nSig));
              if (liveIds.length) {
              const wids = liveIds.join(',');
              // 2026-12-01：把更轻的那几条命中一起说出来，免得改完一条又撞下一条
              const wExtra = liveOthers.length
                ? `；同时命中 ${liveOthers.map((o) => o.id).join('、')}`
                : '';
              const wwhy = (es.fix ? `${wids}：${es.message || ''}（${es.fix}）` : `${wids}：${es.message || ''}`) + wExtra;
              notes = notes ? notes + '；' + wwhy : wwhy;
              if (status === '通过') status = '提示';
              }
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
          } catch (e) { if (process.env.DSH_JUDGE_DEBUG) console.error('[engine-catch]', (e && e.message) || e); /* 引擎判错不牵连参数表：宁可漏一次，不可把工具卡死 */ }
        }
      }
      // 2026-12-04：挂账塞回——设计底本（双闸与账本设计-20261203.md 第 117 行）要求
      // 「轮末记账、下一轮开头把『你上轮说要做 A 但没做』塞回去」。没有这一句，
      // 账本只是账本，模型下一轮根本不知道还欠着账。每会话三分钟最多塞一次，只列前三条。
      try {
        const pSid = sessionOf(exec);
        const pNow = Date.now();
        const pLast = pushBackAt.get(pSid) || 0;
        // 每会话记一行调试账：塞回没生效时，先看这里判是不是会话名对不上（一次一条，不刷屏）
        if (!pushDebugged.has(pSid)) {
          pushDebugged.add(pSid);
          log([nowStamp(), 'plugin', 'tool:pre', '调试', '挂账塞回会话名=' + String(pSid).slice(0, 40) + ' 全量未结=' + ((promiseLedger && (promiseLedger.listOpen() || []).length) || 0), 0]);
        }
        // 2026-12-04 用户定：结账闸不再对模型说话——账照样记（结清/过期都落盘），
        // 但「上回挂的账还没结」这句不再注入。理由：实测结账提示喊了之后模型回头补账的极少，
        // 它现在的价值只剩「把账记准」，价值在账本不在提示；留着提示只是噪音。
        // 2026-12-04：轮末返工改走「下一次工具调用前把话塞回去」这条稳妥通道。
        // 原因：agent.steer 依赖 turn-stopping，而 turn-stopping 在本宿主从未触发；tool:pre 每次都到。
        try {
          const rq = reworkQueue.get(qkey(pSid));
          if (rq && rq.length) {
            reworkQueue.delete(qkey(pSid));
            const rk = rq.slice(0, 2).join('；');
            // 2026-12-05：队列条目本身已经带「[弱裁判·返工] 」前缀（reworkTextOf 生成的），
            // 这里再套一层就会变成 [弱裁判·返工] [弱裁判·返工] … 的叠串。只补不加前缀。
            notes = notes ? (rk + '；' + notes) : rk;
            if (status === '通过') status = '提示';
            log([nowStamp(), 'plugin', 'tool:pre', '提示', oneLine('[双闸·返工送达] ' + rk, 200), 0]);
          }
        } catch { /* 送达失败不影响判定 */ }
        // 2026-12-05：这层 if 以前是 `PUSH_BACK_NOTICE && …`——一个叫「提示」的开关
        // 把 block 档的拦截也一起关掉了（夹具 tools\fixture-guard.mjs 两条 FAIL 抓到的就是它）。
        // 现在拆开：block 照拦（拦一次后降级成提示），warn 档仍按 12-04 的决策不对模型说话。
        if (promiseLedger && pNow - pLast > 3 * 60 * 1000) {
          // 会话名两处写法不一（env 带 session- 前缀、exec.sessionId 可能不带），比较前统一去前缀，
          // 否则挂账永远塞不回去（2026-12-04 实测：造了挂账但工具结果里没有 [挂账]）。
          const bare = (s) => String(s || '').replace(/^session-/, '');
          const accs = (promiseLedger.listOpen(pSid) || []).length
            ? promiseLedger.listOpen(pSid)
            : (promiseLedger.listOpen() || []).filter((a) => bare(a.session) === bare(pSid));
          if (accs.length) {
            const head = accs.slice(0, 3).map((a) => (a.ruleId || '?') + '（' + String(a.text || '').replace(/\s+/g, ' ').slice(0, 40) + '）').join('；');
            const more = accs.length > 3 ? ` 等 ${accs.length} 笔` : '';
            const pn = '[挂账] 上回挂的账还没结：' + head + more + '——要么补上，要么明说「这个不做了」';
            // 结闸力度是 block 的账，先真拦这一下（提示只落账本，模型看不见，等于没塞）；
            // 拦过一次就降级成提示，免得同一笔账把活卡死。
            const blk = accs.filter((a) => a.action === 'block' && !pushBlocked.has(a.id));
            if (blk.length) {
              blk.forEach((a) => pushBlocked.add(a.id));
              pushBackAt.set(pSid, pNow);
              status = '拦下';
              judge = blk[0].ruleId || judge;
              notes = pn;
              log([nowStamp(), 'plugin', 'tool:pre', '拦下', oneLine('[双闸·挂账拦截] ' + pn, 200), 0]);
            } else if (PUSH_BACK_NOTICE) {
              pushBackAt.set(pSid, pNow);
              notes = notes ? notes + '；' + pn : pn;
              if (status === '通过') status = '提示';
            }
          }
        }
      } catch { /* 塞不回去不影响判定 */ }
      // A3b：不管结果事件到不到，这一下一定跑得到——小本子的「事实」由闸自己记。      // ok 先写 null（还不知道成没成），结果事件到了由 onResult 回填；回填不到就是 null，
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
    if (process.env.DSH_JUDGE_DEBUG) console.error('[guard]', exec.name, status, '|', oneLine(notes, 200));
    if (j14Hit) noteJ14(exec, j14Hit);
    if (j6Hit) noteJ6(exec, j6Hit);

    // 对照日志（2026-11-24 起不再需要）：引擎已经从旁路升成额定判定者，
    // 主判定列里的结果就是引擎的结果，不再另写一份「一致性」对照。

    // 提示档：拦不住，但得让模型看见——挂到这次调用的 callId 上，post-execute 里当会话消息发出去
    if (status === '提示' && notes) {
      try {
        const nid = callIdOf(exec);
        if (nid) {
          pendingNotices.set(nid, notes);
          if (pendingNotices.size > 200) pendingNotices.clear();
        }
      } catch { /* 塞不进去不影响判定 */ }
    }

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

