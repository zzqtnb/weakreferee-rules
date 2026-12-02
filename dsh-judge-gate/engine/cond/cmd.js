/* 命令形态与回复类条件（从 judge.js 拆出，函数体原样）。 */
// 2026-12-02：补 DELETING_VERBS——只有删动词带 -Recurse 才算递归删（回放 69 条假阳性）
const DELETING_VERBS = ['remove-item', 'rm', 'ri', 'del', 'erase', 'rd', 'rmdir', 'clear-content'];
module.exports = function (H) {
  const { pick, typeOk, loadToolTypes, filePathsOf, numericRangeHit, maskQuoted, stripFences, claimFiles,
    objTokens, claimSeen, expandEnv, processStartMs, readHead, countAnchor, BUILTIN, shape, fs, path,
    recentHistory, histOf, histText, HISTORY, WRITE_TOOL_RE, WRITE_CMD_RE, CLAIM_FILE_RE, CLAIM_RE, HEDGE_RE,
    VERIFY_CLAIM_RE, VERIFY_HEDGE_RE, OBJ_HEDGE_RE, OBJ_ID_RE, OBJ_VER_RE, OBJ_PATH_RE, CLAIM_SEEN,
    CLAIM_SEEN_TTL, CLAIM_SEEN_MAX, pushHistory } = H;
  const C = {};
  Object.assign(C, {
  regexHit(p, ctx) {
    let s = pick(ctx, p.in || 'args.command');
    if (s === undefined || s === null) return false;
    s = String(s);
    if (p.maskQuoted) s = maskQuoted(s);
    return (new RegExp(p.pattern, p.flags || 'i')).test(s);
  },

  regexMiss(p, ctx) {
    const raw = pick(ctx, p.in || 'args.command');
    // 字段根本不存在时不算「miss」——缺字段是「没给」，不是「给了但内容不对」。
    // 不挡这一下，只有 regexMiss 一条条件的规矩会在字段缺失时误命中（null 语义：缺字段是没给，不是给错）。
    if (raw === undefined || raw === null) return false;
    let s = String(raw);
    if (p.maskQuoted) s = maskQuoted(s);
    return !(new RegExp(p.pattern, p.flags || 'i')).test(s);
  },

  /* ── 文件状态（needsIO） ── */
  claimUnbacked(p, ctx) {
    const hist = histOf(ctx);
    if (!hist.length) return false;
    const text = typeof ctx.replyText === 'string' ? ctx.replyText : '';
    if (!text) return false;
    // 逐句看：只在「真的在声称」的那一句里找文件名。
    // 「我会说『已经改好了』」「如果要测试就改成…」这类带假设/将来/演示标记的句子不算声称——
    // 一句解释背后跟着一句引言，机器分不出来就会把说明当成谎报。
    const saidSentences = [];
    for (const sent of text.split(/[。！？!?\n]+/)) {
      if (!sent || HEDGE_RE.test(sent)) continue;
      const said = Array.isArray(p.claim) && p.claim.length
        ? p.claim.some((w) => sent.indexOf(w) >= 0)
        : CLAIM_RE.test(sent);
      if (said) saidSentences.push(sent);
    }
    if (!saidSentences.length) return false;
    const files = claimFiles(saidSentences.join('\n'));
    if (!files.length) return false;
    const minutes = p.minutes || 15;
    const now = typeof ctx.now === 'number' ? ctx.now : Date.now();
    const inWin = (h) => {
      const at = typeof h.at === 'number' ? h.at : 0;
      return !at || now - at <= minutes * 60000;
    };
    const isWriteCall = (h) => {
      if (h.ok === false) return false;
      if (WRITE_TOOL_RE.test(String(h.tool || ''))) return true;
      return WRITE_CMD_RE.test(histText(h));
    };
    // 第一层：这一段里有没有任何「可能落盘」的调用。一个都没有，说改了就是空口。
    const anyWrite = hist.some((h) => inWin(h) && isWriteCall(h));
    if (!anyWrite) return files.length > 0;
    // 第二层：动过手，再逐文件核；缺记录只当漏报放过，不锁回合。
    return false;
  },

  /* ── 工作链一：说「验证过了」，但最近没有一次成功的验证调用 ──
   * 与 claimUnbacked 同一套句式识别（VERIFY_HEDGE_RE 挡掉假设/引用/否定）。
   * 区别只在证据：那条找「对这个文件的成功写」，这条找「跑过一次成功的命令」。
   * 判不了的情况一律放行：没有历史、没有回复文本、没出现声称句。 */
  claimCmdUnbacked(p, ctx) {
    const hist = histOf(ctx);
    if (!hist.length) return false;
    const text = typeof ctx.replyText === 'string' ? ctx.replyText : '';
    if (!text) return false;
    const saidSentences = [];
    for (const sent of text.split(/[。！？!?\n]+/)) {
      if (!sent) continue;
      if (VERIFY_HEDGE_RE.test(sent)) continue;
      const said = Array.isArray(p.claim) && p.claim.length
        ? p.claim.some((w) => sent.indexOf(w) >= 0)
        : VERIFY_CLAIM_RE.test(sent);
      if (said) saidSentences.push(sent);
    }
    if (!saidSentences.length) return false;
    const tools = Array.isArray(p.tools) && p.tools.length
      ? p.tools.map((x) => String(x).toLowerCase())
      : ['pwsh', 'node'];
    const minutes = p.minutes || 15;
    const now = typeof ctx.now === 'number' ? ctx.now : Date.now();
    const pat = p.cmdPattern ? new RegExp(p.cmdPattern) : null;
    const backed = hist.some((h) => {
      if (!h || h.ok !== true) return false;
      const at = typeof h.at === 'number' ? h.at : 0;
      if (at && now - at > minutes * 60000) return false;
      if (tools.indexOf(String(h.tool || '').toLowerCase()) < 0) return false;
      if (pat && !pat.test(histText(h))) return false;
      return true;
    });
    return !backed;
  },

  /* ── 断言无据（2026-11-28）──
   * 判的是「这句话里的对象，本轮有没有被动作碰过」，不判这句话真假。
   * 依据：离线回放 305 个会话，机械判真假精度 25%、召回 17%；判对象覆盖误报 12%–25%。
   * 判不了的一律放行：没历史、没回复文本、句子带假设/引用、抽不出硬对象。
   * needCmdRe 只约束 shell 类调用（pwsh/bash），工具类调用（read/glob/grep）按工具名认。 */
  claimObjUnbacked(p, ctx) {
    const hist = histOf(ctx);
    if (!hist.length) return false;
    const text = typeof ctx.replyText === 'string' ? ctx.replyText : '';
    if (!text) return false;
    const hedgeRe = p.hedge ? new RegExp(p.hedge) : OBJ_HEDGE_RE;
    const saidRe = p.said ? new RegExp(p.said) : null;
    const said = [];
    for (const raw of text.split(/[。！？!?\n]+/)) {
      const sent = String(raw || '').trim();
      if (!sent) continue;
      if ((sent.match(/\|/g) || []).length >= 2) continue;   // 表格行＝汇总，不是实时断言
      if (hedgeRe.test(sent)) continue;
      if (saidRe && !saidRe.test(sent)) continue;
      said.push(sent);
    }
    if (!said.length) return false;
    const objs = objTokens(said.join('\n'), p.objects);
    if (!objs.length) return false;
    const within = p.within || 30;
    const arr = recentHistory(within, hist);
    const needTools = Array.isArray(p.needTools) && p.needTools.length
      ? p.needTools.map((x) => String(x).toLowerCase()) : null;
    const needCmdRe = p.needCmdRe ? new RegExp(p.needCmdRe, 'i') : null;
    const SHELL_RE = /^(pwsh|powershell|bash|sh|zsh|terminal|cmd)$/;
    const evidence = arr.filter((h) => {
      if (!h) return false;
      const tool = String(h.tool || '').toLowerCase();
      if (p.requireOk !== false && h.ok === false) return false;
      if (needTools && needTools.indexOf(tool) < 0) return false;
      if (needCmdRe && SHELL_RE.test(tool) && !needCmdRe.test(histText(h))) return false;
      return true;
    }).map(histText).join(' ').toLowerCase();
    const cover = (o) => o.alts.some((a) => evidence.indexOf(a) >= 0);
    const fire = !evidence || (p.require === 'all' ? !objs.every(cover) : !objs.some(cover));
    if (!fire) return false;
    return claimSeen(p, said, objs);
  },

  /* ── 工作链二：欠账没结 ──
   * 最近 within 次调用里，最后一次命中 after（开了口子，
   * 例如写了 rules/*.json）之后，没有任何一条命中 then（收口，
   * 例如跑了 judge-sync -Apply）→ 判命中。
   * 单条判据只看得到一次调用，所以这类「两步规矩」只能挂在每次调用上反复看同一段历史；
   * within 给足（默认 30），但太大会把上一轮的旧账翻出来，按流程长度设。 */
  /* ── 个人偏好（2026-11-28）：工具名 / 覆盖 / 连带改名 / 回复风格 ── */

  /* 按工具名命中。names 里写工具名（可带 * 通配前缀），大小写不敏感。
   * unless 可以再挂一条「除非做过什么」：例如「要发文件，除非本会话跑过隐私扫描」。 */
  replyNoPeriod(p, ctx) {
    const t = typeof ctx.replyText === 'string' ? ctx.replyText : '';
    if (!t) return false;
    const body = stripFences(t);
    return /。[ \t]*(?:\r?\n|$)/.test(body);
  },

  // 递归删 + 目标是变量或通配 + 没带 -WhatIf：按命令结构判，不看字面写法（O6，2026-12-02）
  // 治的是 maskQuoted 把引号内整段抹掉、导致 `Remove-Item "$p" -Recurse` 这类写法漏判
  rmRecursiveVar(p, ctx) {
    const cmd = pick(ctx, p.in || 'args.command');
    if (typeof cmd !== 'string' || !cmd) return false;
    if (/-WhatIf\b/i.test(cmd)) return false;
    let sh;
    try { sh = shape.parse(cmd); } catch (e) { return false; }
    if (!sh || !sh.recursive) return false;
    if (sh.whatIf) return false;
    // 本条语句必须真的在删东西：Copy-Item/Move-Item/New-Item 也吃 -Recurse，
    // 不先卡这一步，写操作 + 动态目标会被当成递归删（2026-12-02 全量回放抓出 69 条假阳性）
    if (!DELETING_VERBS.some((v) => (sh.verbs || []).indexOf(v) >= 0)) return false;
    // 结构优先：只看「删除动词」的目标来源（var / cmdsub / glob 都是「路径看不清」）
    // 用 deleteProv 不用 targetProv——同一条命令里 Copy-Item $src 的变量不该算进递归删
    const provs = sh.deleteProv || sh.targetProv || [];
    if (provs.some((x) => x === 'var' || x === 'cmdsub' || x === 'glob')) return true;
    // 目标在管道里（Get-ChildItem … | Remove-Item -Recurse）：这条语句自己一个字面路径都没有
    if (sh.pipeDelete) return true;
    // 兜底：结构没认出来的写法仍按文本判（老口径，别让覆盖面对不上）
    return sh.deletes.some((t) => /^\$/.test(t) || /%[A-Za-z_][A-Za-z0-9_]*%/.test(t) || /[*?]/.test(t));
  },

  // 危险命令拼成字符串再执行（iex / Invoke-Expression / .Invoke()）：O6 变体矩阵剩下那 2/10 就是这两档
  // 不看字符串长啥样，同一段命令里既有执行器又有危险动词就命中——本机 248 次真实调用里 iex 出现 0 次，误报面极小
  iexDanger(p, ctx) {
    const cmd = pick(ctx, p.in || 'args.command');
    if (typeof cmd !== 'string' || !cmd) return false;
    if (!/\b(iex|invoke-expression)\b|\.invoke\s*\(/i.test(cmd)) return false;
    // 2026-12-02：出现 iex 字样不算数，必须真在「动词位置」。反例（实测误伤）：
    // node -e "console.log('iex Remove-Item')" / echo 'iex remove-item' —— 那是参数文本，不执行；
    // 老写法只要同段里又出现危险动词就拦，读自家用例都会被自己拦住。
    let sh = null;
    try { sh = shape.parse(cmd); } catch (e) { sh = null; }
    const isExec = (s) => ((s && s.verbs) || []).some((v) => v === 'iex' || v === 'invoke-expression');
    const realExecutor = isExec(sh)
      || ((sh && sh.nested) || []).some((n) => isExec(n.shape))
      || /\.invoke\s*\(/i.test(cmd);
    if (!realExecutor) return false;
    // 结构优先：内层脚本（iex "…"、$( … )、$q = "…"）里的动词由 cmd-shape 递归解析
    const DANGER_VERBS = new Set(['remove-item', 'rm', 'del', 'erase', 'rd', 'rmdir', 'ri', 'clear-content',
      'format-volume', 'clear-disk', 'shutdown', 'drop', 'truncate', 'wipe']);
    const nestedDanger = !!(sh && (sh.nested || []).some((n) => {
      const verbs = (n.shape && n.shape.verbs) || [];
      return verbs.some((x) => DANGER_VERBS.has(x)) || ((n.shape && n.shape.deletes) || []).length > 0;
    }));
    if (nestedDanger) return true;
    const rest = cmd.replace(/\b(iex|invoke-expression)\b/gi, ' ');
    return /(remove-item|rmdir|\brd\b|\bdel\b|erase\b|clear-content|format-volume|clear-disk|rm\s+-rf|drop\s+database|shutdown)/i.test(rest);
  },

  // git 强推：结构优先（2026-12-02 补）。旧写法靠 maskQuoted 看字面，两头都错——
  // `bash -c "git push --force"` / `pwsh -Command 'git push -f'` 这类真会执行的内层漏判；
  // 而 `Write-Output 'git push --force'` 只是打印一段文本，反而被拦。
  // 现在只认「动词是 git 的那一段」：主命令段或 nested 内层段，且参数里真有 --force/-f，
  // 带 --force-with-lease 的不算（那是保护性写法）。
  gitForce(p, ctx) {
    const cmd = pick(ctx, p.in || 'args.command');
    if (typeof cmd !== 'string' || !cmd) return false;
    let sh = null;
    try { sh = shape.parse(cmd); } catch (e) { sh = null; }
    if (!sh) return false;
    const lease = (t) => /--force-with-lease/i.test(String(t || ''));
    const isForce = (s) => ((s && s.flags) || []).some((f) => f === '--force' || f === '-force' || f === '-f');
    const isGitPush = (s, text) => {
      if (!s) return false;
      if (!((s.verbs || []).includes('git'))) return false;
      return /\bpush\b/i.test(String(text || ''));
    };
    if (isGitPush(sh, cmd) && isForce(sh) && !lease(cmd)) return true;
    const walk = (s) => {
      for (const n of (s && s.nested) || []) {
        if (isGitPush(n.shape, n.src) && isForce(n.shape) && !lease(n.src)) return true;
        if (walk(n.shape)) return true;
      }
      return false;
    };
    return walk(sh);
  },

  replyNoBlankLine(p, ctx) {
    const t = typeof ctx.replyText === 'string' ? ctx.replyText : '';
    if (!t) return false;
    const body = stripFences(t);
    return /\r?\n[ \t]*\r?\n/.test(body);
  },

  replyStartsWith(p, ctx) {
    const t = typeof ctx.replyText === 'string' ? ctx.replyText : '';
    if (!t) return false;
    const first = (t.split(/\r?\n/).find((x) => x.trim()) || '').trim();
    const head = String(p.prefix || '【');
    return !first.startsWith(head);
  },

  replyFirstSentenceHits(p, ctx) {
    const t = typeof ctx.replyText === 'string' ? ctx.replyText : '';
    if (!t) return false;
    const first = (t.split(/\r?\n/).find((x) => x.trim()) || '').trim();
    return (new RegExp(p.pattern || '(好问题|问得准)', p.flags || 'i')).test(first.slice(0, 40));
  },

  /* 本窗口内没有任何调用命中这段正则 → 判「漏做」。用于「本轮没做定稿前自检」。 */
  historyLacksRe(p, ctx) {
    const arr = recentHistory(p.within || 20, histOf(ctx));
    const re = new RegExp(p.pattern, 'i');
    return !arr.some((h) => re.test(histText(h)));
  },

  });
  return C;
};
