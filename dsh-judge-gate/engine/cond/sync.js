'use strict';
/* 判据「改过引擎/规则却没同步」的判定基础（2026-12-02 重建）
 *
 * 旧版 WORK-EDIT-NO-SYNC-01 用 obligationPending 靠「会话历史」判：
 *   history 里出现过写引擎/规则 → 之后 12 次操作里没出现同步字样 → 拦。
 * 它有两个结构性缺陷：
 *   ① 同步命令本身也是工具调用，也在被拦的范围内，而 history 要等它执行完才有记录
 *      → 改一次规则，整个会话的工具调用全部停摆（含 read/grep），重启也不解（历史在账本里）；
 *   ② appliesTo 为空 = 全工具，只读工具也被拦，等于把「看」和「改」一起罚。
 *
 * 新版只比文件状态：源树与运行副本逐个文件比「大小 + 修改时间」，一致即视为已同步。
 * 静态可验，不依赖任何历史，天然没有闭环。
 *
 * 三条口径（2026-12-02 任务定了）：
 *   1. 只对写类工具生效，read/grep/glob 这类只读工具一律放行；
 *   2. 源与副本一致时放行（这就是「做过了」的证据）；
 *   3. 当前调用里写明「本轮不发版」时放行——提示里承诺的逃生口，现在代码里有对应分支。
 */
const fs = require('fs');
const path = require('path');

// 参与比对的文件：引擎、条件实现、判据包、工具契约、公共库
const TARGET_RE = /^(engine[\\/][^\\/]+\.js|engine[\\/]cond[\\/][^\\/]+\.js|rules[\\/][^\\/]+[\\/]rules\.json|contract[\\/][^\\/]+\.json|lib[\\/][^\\/]+\.js)$/;
const SUBDIRS = ['engine', 'engine/cond', 'contract', 'lib'];
// 一次判定要读 190 个文件算哈希，几十毫秒；缓存只为挡同一批调用里的重复判定。
// 设得太长会让「刚同步完」的人继续看到提示，以为没生效（2026-12-02 实测 30 秒时踩到）。
const CACHE_MS = 3000;
let CACHE = { at: 0, key: '', verdict: 'unknown', detail: '' };

function safeReadJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; }
}

// 源树位置：环境变量 → 两侧 data/gate-source.json（sync 时写入）→ 未知
function sourceDir(runRoot) {
  const env = process.env.DSH_JUDGE_GATE_SOURCE;
  if (env && fs.existsSync(env)) return env;
  const candidates = [
    path.join(runRoot, 'data', 'gate-source.json'),
    path.join(runRoot, '..', '..', 'data', 'gate-source.json'),
  ];
  for (const c of candidates) {
    const j = safeReadJson(c);
    if (j && typeof j.source === 'string' && fs.existsSync(j.source)) return j.source;
  }
  return '';
}

function fingerprints(root) {
  const map = Object.create(null);
  const push = (rel) => {
    try {
      // 用内容哈希而非 mtime：把文件还原成原内容后 mtime 仍然变了，
      // 拿时间戳比会一直报「不一致」，人就会开始无视这条提醒
      const buf = fs.readFileSync(path.join(root, rel));
      map[rel] = buf.length + ':' + require('crypto').createHash('sha1').update(buf).digest('hex').slice(0, 16);
    } catch (e) { /* 缺文件就是差异，下面统一判 */ }
  };
  for (const d of SUBDIRS) {
    let ents = [];
    try { ents = fs.readdirSync(path.join(root, d), { withFileTypes: true }); } catch (e) { continue; }
    for (const e of ents) {
      if (!e.isFile()) continue;
      const rel = d + '/' + e.name;
      if (TARGET_RE.test(rel)) push(rel);
    }
  }
  let pkgs = [];
  try { pkgs = fs.readdirSync(path.join(root, 'rules'), { withFileTypes: true }); } catch (e) { pkgs = []; }
  for (const e of pkgs) {
    if (!e.isDirectory()) continue;
    const rel = 'rules/' + e.name + '/rules.json';
    if (fs.existsSync(path.join(root, rel))) push(rel);
  }
  return map;
}

// 'same' | 'diverged' | 'unknown'
function verdictOf(runRoot, force) {
  const now = Date.now();
  // 用例钩子：自测要能分别验「一致」与「不一致」两条路，盘面只有一个，
  // 所以留一个显式覆盖口（只在自测进程里设，生产不设）
  const forced = process.env.WEAKJUDGE_SYNC_STATE;
  if (forced === 'same' || forced === 'diverged') return forced;
  if (!force && CACHE.at && now - CACHE.at < CACHE_MS && CACHE.key === runRoot) return CACHE.verdict;
  const src = sourceDir(runRoot);
  let v = 'unknown';
  let detail = '';
  if (src && path.resolve(src) !== path.resolve(runRoot)) {
    const a = fingerprints(src);
    const b = fingerprints(runRoot);
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    const diff = [];
    for (const k of keys) if (a[k] !== b[k]) diff.push(k);
    v = diff.length ? 'diverged' : 'same';
    detail = diff.slice(0, 6).join(', ');
  }
  CACHE = { at: now, key: runRoot, verdict: v, detail };
  return v;
}

module.exports = (H) => {
  const C = {};
  C.syncState = (p, ctx) => {
    const call = ctx && ctx.call;
    if (!call) return false;
    const tool = String(call.tool || '');
    const writeRe = p.afterTool ? new RegExp(p.afterTool) : (H && H.WRITE_TOOL_RE ? H.WRITE_TOOL_RE : /^(write|edit|multi_edit|apply_patch)$/);
    // ① 只读工具一律放行：罚「改」，不罚「看」
    if (!writeRe.test(tool)) return false;
    // ③ 逃生口：本轮明说不发版，就不为「还没同步」发提醒
    // 文本要连参数一起看：写类工具的要写内容在 new_string/content 里，histText 只取路径
    const text = (H && H.histText ? H.histText(call) : '') + ' ' + JSON.stringify(call.args || {});
    const claimRe = new RegExp(p.claim || '本轮不发版|这次不发版|不发版|not[-_ ]?publishing');
    if (claimRe.test(text)) return false;
    // ② 源与副本一致 = 已同步
    const runRoot = path.join(__dirname, '..', '..');
    const v = verdictOf(runRoot, false);
    if (v !== 'diverged') return false;
    return true;
  };
  C.syncStatus = () => {
    const runRoot = path.join(__dirname, '..', '..');
    return { verdict: verdictOf(runRoot, true), detail: CACHE.detail, source: sourceDir(runRoot) };
  };
  return C;
};
