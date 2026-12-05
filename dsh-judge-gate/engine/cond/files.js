/* 文件与磁盘类条件（从 judge.js 拆出，函数体原样）。 */
const { backupNames, isBackupName, skipDirRe } = require('./paths.js');
module.exports = function (H) {
  const { pick, typeOk, loadToolTypes, filePathsOf, numericRangeHit, maskQuoted, stripFences, claimFiles,
    objTokens, claimSeen, expandEnv, processStartMs, readHead, countAnchor, BUILTIN, shape, fs, path,
    recentHistory, histOf, histText, HISTORY, WRITE_TOOL_RE, WRITE_CMD_RE, CLAIM_FILE_RE, CLAIM_RE, HEDGE_RE,
    VERIFY_CLAIM_RE, VERIFY_HEDGE_RE, OBJ_HEDGE_RE, OBJ_ID_RE, OBJ_VER_RE, OBJ_PATH_RE, CLAIM_SEEN,
    CLAIM_SEEN_TTL, CLAIM_SEEN_MAX, pushHistory } = H;
  const C = {};
  Object.assign(C, {
  fileLacksBom(p, ctx) {
    const b = readHead(ctx, p);
    return b ? !(b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) : false;
  },

  fileHasBom(p, ctx) {
    const b = readHead(ctx, p);
    return b ? (b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) : false;
  },

  fileAnchorMissing(p, ctx) {
    const r = countAnchor(ctx, p);
    return r ? r.n === 0 : false;
  },

  fileAnchorMultiple(p, ctx) {
    const r = countAnchor(ctx, p);
    if (!r) return false;
    if (ctx.args && ctx.args.replace_all === true) return false;
    return r.n > 1;
  },

  /* ── 时间／路径 ── */
  fileNewerThan(p, ctx) {
    try {
      const a = fs.statSync(pick(ctx, 'args.' + p.key));
      const b = fs.statSync(p.file);
      return a.mtimeMs > b.mtimeMs;
    } catch { return false; }
  },

  fileNewerThanProcessStart(p, ctx) {
    try {
      const f = String(expandEnv(p.file));
      if (f.startsWith('<')) {                    // <dir> 形式：取其下所有文件 mtime 最大值
        const dir = path.dirname(expandEnv(p.dirOf) || '.');
        if (!fs.existsSync(dir)) return false;
        const newest = Math.max(...fs.readdirSync(dir)
          .filter(n => n.endsWith('.js') || n.endsWith('.json'))
          .map(n => fs.statSync(path.join(dir, n)).mtimeMs), 0);
        return newest > processStartMs();
      }
      const st = fs.statSync(f);
      return st.mtimeMs > processStartMs();
    } catch { return false; }
  },

  // 目标文件已经存在，而且不是本轮新建的（mtime 早于宿主启动）。
  // 判「要覆盖一份旧文件」用它；**不能靠 not fileNewerThanProcessStart 取反**——
  // 那个函数在文件不存在时返回 false，取反后会把「文件根本没有」也算成命中。
  fileExistsBefore(p, ctx) {
    try {
      const raw = String(expandEnv(pick(ctx, 'args.' + (p.key || 'file_path'))));
      if (!raw) return false;
      if (!path.isAbsolute(raw)) {
        // 2026-12-05 修：相对路径以前直接交给 fs.statSync，按宿主进程 cwd 解析，
        // 绝大多数会话传的是相对于工作区的路径 → 永远 stat 失败 → 「新建文件没查目录」误报。
        // 现在按「宿主 cwd + ctx.cwd（若引擎给了）」两个根试；两个根都解析不到时按「存在」处理：
        // 宁可漏一次提醒，也不要把看不见的路径一律报成新建。
        const roots = [process.cwd()];
        if (ctx && ctx.cwd) roots.push(String(ctx.cwd));
        let st = null;
        for (const r of roots) {
          try { st = fs.statSync(path.resolve(r, raw)); break; } catch { /* 换下一个根 */ }
        }
        if (!st) return true;
        return st.mtimeMs < processStartMs();
      }
      return fs.statSync(raw).mtimeMs < processStartMs();
    } catch { return false; }
  },

  fileTextHit(p, ctx) {
    let re;
    try { re = new RegExp(p.pattern, p.flags || 'i'); } catch { return false; }
    const maxBytes = typeof p.maxBytes === 'number' ? p.maxBytes : 262144;
    const keys = Array.isArray(p.keys) ? p.keys : (p.key ? [p.key] : null);
    const files = filePathsOf(ctx.args, keys);
    for (const f of files) {
      const fp = String(expandEnv(f));
      if (!fp || fp.startsWith('<')) continue;
      try {
        const st = fs.statSync(fp);
        if (!st.isFile() || st.size > maxBytes) continue;
        if (re.test(fs.readFileSync(fp).toString('utf8'))) return true;
      } catch { /* 读不到就当没命中 */ }
    }
    return false;
  },

  overwriteUnbacked(p, ctx) {
    const raw = ctx.args && (ctx.args.file_path || ctx.args.path || ctx.args.target);
    if (!raw || typeof raw !== 'string') return false;
    let abs = raw;
    try { if (!path.isAbsolute(abs) && ctx.call && ctx.call.cwd) abs = path.join(ctx.call.cwd, abs); } catch { /* 保持原样 */ }
    let exists = false;
    try { exists = fs.existsSync(abs); } catch { exists = false; }
    if (!exists) return false;                       // 新建不是覆盖，放过
    // 备份目录的几种叫法（中文「归档备份」、英文 backup/backups，或 DSH_BACKUP_ROOT 的目录名）
    const names = p.backupDir ? [String(p.backupDir)] : backupNames();
    const dirs = names.map((x) => x.toLowerCase());
    const arr = recentHistory(p.within || 40, histOf(ctx));
    const backed = arr.some((h) => { const t = histText(h).toLowerCase(); return dirs.some((d) => t.indexOf(d) >= 0); });
    return !backed;
  },

  /* 改共用名只改一处：把本次要替换的旧串拿到仓库里数一遍，出现在 >1 个文件就先提醒。
   * 只认够长的旧串（默认 ≥6 字），太短的名字（如 id）扫出来全是噪音。 */
  editFanout(p, ctx) {
    const a = (ctx.args && typeof ctx.args === 'object') ? ctx.args : {};
    const needle = String(a.old_string || a.oldText || a.old || a.find || a.old_str || '');
    if (needle.trim().length < (p.minLen || 6)) return false;
    // __scanDir 只给自测用：用例不能依赖「从哪个目录跑」，改成一个固定标记 '__PACK__'
    // 表示「从本包根目录扫」，这样在任何 cwd 下跑出来的结果都一样。
    // 2026-11-28：宿主 process.cwd() 不是工作区，改成优先用被改文件所在目录（否则这条在活宿主里永远扫不到东西）
    let dir = p.dir || (a.file_path ? path.dirname(String(a.file_path)) : null) || (ctx.call && ctx.call.cwd) || process.cwd();
    if (a.__scanDir) dir = a.__scanDir === '__PACK__' ? path.join(path.join(__dirname, '..'), '..') : String(a.__scanDir);
    const skip = skipDirRe();
    const exts = /\.(m?js|cjs|ts|tsx|json|md|ps1|psm1|py|ya?ml|txt)$/i;
    let files = 0, hits = 0;
    const walk = (d, depth) => {
      if (depth > (p.depth || 4) || files > (p.maxFiles || 500)) return;
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const full = path.join(d, e.name);
        // 跳目录要按「相对扫描根」判：包本身住在 node_modules 下，按绝对路径判会把整棵树都跳掉。
        if (skip.test(path.relative(dir, full) + path.sep)) continue;
        if (e.isDirectory()) { walk(full, depth + 1); continue; }
        if (!exts.test(e.name)) continue;
        files++;
        try {
          const t = fs.readFileSync(full, 'utf8');
          if (t.indexOf(needle) >= 0) hits++;
        } catch { /* 读不了就跳过 */ }
        if (hits > 1) return;
      }
    };
    walk(dir, 0);
    return hits > 1;
  },

  /* ── 回复风格三条（2026-11-28）：判的是「我准备发出去的话」 ──
   * 代码块里的内容一律不判：写代码时句号、空行都是正常的。 */

  });
  return C;
};
