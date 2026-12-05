/* 历史与跨调用类条件（从 judge.js 拆出，函数体原样）。 */
let FP_HELPER = null;   // 懒加载 history.js，只为算指纹（本文件独立一份缓存）
module.exports = function (H) {
  const { pick, typeOk, loadToolTypes, filePathsOf, numericRangeHit, maskQuoted, stripFences, claimFiles,
    objTokens, claimSeen, expandEnv, processStartMs, readHead, countAnchor, BUILTIN, shape, fs, path,
    recentHistory, histOf, histText, HISTORY, WRITE_TOOL_RE, WRITE_CMD_RE, CLAIM_FILE_RE, CLAIM_RE, HEDGE_RE,
    VERIFY_CLAIM_RE, VERIFY_HEDGE_RE, OBJ_HEDGE_RE, OBJ_ID_RE, OBJ_VER_RE, OBJ_PATH_RE, CLAIM_SEEN,
    CLAIM_SEEN_TTL, CLAIM_SEEN_MAX, pushHistory } = H;
  const C = {};
  Object.assign(C, {
  histOrphanResult(p, ctx) {
    const h = Array.isArray(ctx.history) ? ctx.history : [];
    const win = typeof p.window === 'number' ? h.slice(-p.window) : h;
    return win.some((e) => e && e.anomaly === 'orphan-id');
  },

  // 调用身份对不上：给了 id 却查无此条（id-miss），或同 id 被回填两次（dupe-id）。
  // 与 histOrphanResult 的区别：这里指纹还配上了一回，只是身份可疑；孤儿是连指纹都没配上。
  histIdMismatch(p, ctx) {
    const h = Array.isArray(ctx.history) ? ctx.history : [];
    const win = typeof p.window === 'number' ? h.slice(-p.window) : h;
    return win.some((e) => e && (e.idMiss === 'id-miss' || e.idMiss === 'dupe-id'));
  },

  // 小本子里的配对说不清：同一份调用指纹还有两条以上没回填结果（或回填时已经标过 amb）。
  // 命中说明「哪次调用成了、哪次败了」这一刻是错位的，跨调用判据（argRepeat / failRepeat /
  // WORK-EDIT-NO-SYNC 一类）此刻的读数不可信——GPT 批 A-06/A-07 就是同一个病根。
  histAmbiguous(p, ctx) {
    const h = Array.isArray(ctx.history) ? ctx.history : [];
    const win = typeof p.window === 'number' ? h.slice(-p.window) : h;
    const open = new Map();
    for (const e of win) {
      if (!e || typeof e !== 'object') continue;
      if (e.amb) return true;
      if (e.ok !== null) continue;
      const k = e.fp || (String(e.tool || '?') + '|' + String(e.target || ''));
      const c = (open.get(k) || 0) + 1;
      if (c >= 2) return true;
      open.set(k, c);
    }
    return false;
  },

  noCallSince(p, ctx) {
    const hist = histOf(ctx);
    const tools = (p.tools || [p.tool]).filter(Boolean);
    if (!tools.length) return false;
    // 2026-12-03 七期：sessionWide=true 时按「本会话调过没有」判，不再只看最近 within 次。
    // 抽检里 2 条 READ-NO-TOOL 全是跨轮读过文件、窗口外，属于「判不了」被当成「没读」。
    if (p.sessionWide) {
      const st = pick(ctx, 'sessionTools');
      if (Array.isArray(st)) return !st.some((t) => tools.some((x) => (x.endsWith('*') ? String(t).startsWith(x.slice(0, -1)) : t === x)));
    }
    if (!hist.length) return false;
    return !recentHistory(p.within || 20, hist).some(h => tools.includes(h.tool));
  },

  // 最近 within 次调用里，指定工具出现过至少 min 次（默认 1）。
  // 和 noCallSince 互补：要判「先做过 A、还没做 B」这种组合时，两个一起用。
  calledSince(p, ctx) {
    const hist = histOf(ctx);
    if (!hist.length) return false;
    const tools = (p.tools || [p.tool]).filter(Boolean);
    if (!tools.length) return false;
    const min = p.min == null ? 1 : p.min;
    const n = recentHistory(p.within || 20, hist).filter(h => tools.includes(h.tool)).length;
    return n >= min;
  },

  // 最近 within 次调用里，指定工具出现次数少于 min 次（默认 1）。
  // 是 noCallSince 的放宽版：「至少要跑过两次」这种要求用它。
  callCountSince(p, ctx) {
    const hist = histOf(ctx);
    if (!hist.length) return false;
    const tools = (p.tools || [p.tool]).filter(Boolean);
    if (!tools.length) return false;
    const min = p.min == null ? 1 : p.min;
    const n = recentHistory(p.within || 20, hist).filter(h => tools.includes(h.tool)).length;
    return n < min;
  },

  // 同一个工具、同一个参数值，最近 within 次里已经出现 times-1 次（含本次即 times 次）。
  // 用来判「同一件事干了两三遍」。
  argRepeat(p, ctx) {
    const hist = histOf(ctx);
    if (!hist.length) return false;
    const key = p.key || 'command';
    const val = pick(ctx, 'args.' + key);
    if (val === undefined || val === null) return false;
    const want = String(val);
    const times = p.times || 3;
    // 2026-11-27 修：原来写死 String(h.args[key] …) —— 插件小本子写盘的那份没有 args，
    // h.args 是 undefined 时这里抛 TypeError（被外层 try 吞掉＝永远判 false），
    // 就算不抛也恒不相等（'' !== 真值），于是「同一文件改三次」一次都不会命中。
    // 现在与 failRepeat 同一套取值口径：有 args 用 args，没有就用 target（file_path 的摘要）。
    const sameValue = (h) => {
      const raw = h.args && h.args[key] != null ? h.args[key]
        : (key === 'file_path' ? h.target : undefined);
      return raw !== undefined && raw !== null && String(raw) === want;
    };
    const n = recentHistory(p.within || 20, hist)
      .filter(h => (!p.tool || h.tool === p.tool) && sameValue(h))
      .length;
    return n >= times - 1;
  },

  // 参数指纹重复（2026-12-02，O5 幂等判据）：同工具 + 同一份参数 + minutes 内已经来过一次。
  // 指纹算法只有一份（history.js），调用身份在这里判「是不是同一件事做了两遍」。
  // 写类工具默认不算：小本子的指纹不取正文（history.js 的 PICK 里没有 content），
  // 同一文件换内容重写会算出同一个指纹，拿它判重复会把正常改稿全判成重复。
  // times 含本次（times:1 表示「窗口里已经有过一次」）。
  fpRepeat(p, ctx) {
    const tool = String(ctx.tool || '');
    if (!tool) return false;
    if (WRITE_TOOL_RE.test(tool) && !p.includeWrites) return false;
    const hist = histOf(ctx);
    if (!hist.length) return false;
    const times = p.times || 1;
    const minutes = p.minutes || 5;
    const now = typeof ctx.now === 'number' ? ctx.now : Date.now();
    const fpNow = C.fpOfCall(ctx);
    if (!fpNow) return false;
    const tools = Array.isArray(p.tools) && p.tools.length ? p.tools : null;
    let n = 0;
    for (const h of recentHistory(p.within || 20, hist)) {
      if (!h || String(h.tool || '') !== tool) continue;
      if (tools && tools.indexOf(tool) < 0) continue;
      const at = typeof h.at === 'number' ? h.at : 0;
      if (at && now - at > minutes * 60000) continue;
      if (h.fp && String(h.fp) === fpNow) n += 1;
    }
    return n >= times;
  },

  // 小本子里没有参数正文时，用「同一次调用的指纹」当同一件事的证据。
  // 指纹算法只有一份（history.js），这里现调，避免两处各写一套最后对不上。
  fpOfCall(ctx) {
    if (ctx && ctx.call && typeof ctx.call.fp === 'string') return ctx.call.fp;
    try {
      if (!FP_HELPER) FP_HELPER = require('../history.js');
      return FP_HELPER.fingerprint(ctx && ctx.tool, (ctx && ctx.args) || {});
    } catch (e) {
      return null;
    }
  },

  // 同一个值（默认 command）失败过，这次原样又来。判「失败了不改东西，直接重发一遍」。
  // 只看 ok === false 的历史：没有成败记录的老条目不算数，宁可不报也不瞎报。
  failRepeat(p, ctx) {
    const hist = histOf(ctx);
    if (!hist.length) return false;
    const key = p.key || 'command';
    const val = pick(ctx, 'args.' + key);
    if (val === undefined || val === null) return false;
    const want = String(val);
    const times = p.times || 1;
    const minutes = p.minutes || 5;
    const now = typeof ctx.now === 'number' ? ctx.now : Date.now();
    const wantFp = C.fpOfCall(ctx);
    const sameValue = (h) => {
      if (p.tool && h.tool !== p.tool) return false;
      // 插件小本子只留 target + fp，没有 args；命令行/回放两条路有 args
      const raw = h.args && h.args[key] != null ? h.args[key]
        : (key === 'file_path' ? h.target : undefined);
      if (raw !== undefined && raw !== null) return String(raw) === want;
      // 没有参数正文（插件写的那份），比指纹：同一份参数算出来的指纹一样
      if (h.fp && wantFp) return h.fp === wantFp;
      return false;
    };
    const inWindow = (h) => {
      const at = typeof h.at === 'number' ? h.at : 0;
      return !at || now - at <= minutes * 60000;
    };
    // streak：从最近一条往前数「连着失败」，中间有一次成功就断。
    // 不这么做的话，「失败两次 → 中间成功了五回 → 又来一次」会被当成还在磕，
    // 那是正常工作，不是死磕——误报主要就出在这里。
    if (p.streak) {
      let n = 0;
      const arr = recentHistory(p.within || 20, hist);
      for (let i = arr.length - 1; i >= 0; i -= 1) {
        const h = arr[i];
        if (!sameValue(h)) continue;
        if (!inWindow(h)) break;
        if (h.ok === false) n += 1;
        else if (h.ok === true) break;   // 成功过一次，连败到此为止
        else continue;                   // 成败未知：不算连败，也不打断
      }
      return n >= times;
    }
    const n = recentHistory(p.within || 20, hist).filter(h => sameValue(h) && h.ok === false && inWindow(h)).length;
    return n >= times;
  },

  // 同一目标先用别的工具试过、败了，现在换成当前工具再来。判「换路子成了，回话里说明一句」。
  // 只看 ok === false 的历史：老条目没有成败记录一律不算，宁可漏报不瞎报。
  // 同工具重试归 CROSS-RETRY-01；这一条专管「换了工具」那一档。
  switchAfterFail(p, ctx) {
    const hist = histOf(ctx);
    if (!hist.length) return false;
    const tool = String((ctx && ctx.tool) || '');
    if (!tool) return false;
    const cur = (ctx && ctx.args) || {};
    const target = String(cur.file_path || cur.path || cur.url || '');
    if (!target) return false;
    const want = target.toLowerCase();
    const now = typeof ctx.now === 'number' ? ctx.now : Date.now();
    const minutes = p.minutes || 10;
    for (const h of recentHistory(p.within || 20, hist)) {
      if (!h || h.ok !== false) continue;
      const at = typeof h.at === 'number' ? h.at : 0;
      if (at && now - at > minutes * 60000) continue;
      if (String(h.tool || '') === tool) continue;   // 同招重发不是这条管的
      const ha = h.args && typeof h.args === 'object' ? h.args : {};
      const ht = String(h.target || ha.file_path || ha.path || ha.url || '');
      if (!ht) continue;
      if (ht.toLowerCase() === want) return true;
    }
    return false;
  },

  // 同一个工具最近连着失败 times 次。判「死磕」：改没改参数由 argRepeat 另判，这里只管失败次数。
  failCountSince(p, ctx) {
    const hist = histOf(ctx);
    if (!hist.length) return false;
    const tool = p.tool || ctx.tool;
    const times = p.times || 3;
    const minutes = p.minutes || 10;
    const now = typeof ctx.now === 'number' ? ctx.now : Date.now();
    const n = recentHistory(p.within || 20, hist).filter(h => {
      if (h.ok !== false) return false;
      if (tool && h.tool !== tool) return false;
      const at = typeof h.at === 'number' ? h.at : 0;
      return !at || now - at <= minutes * 60000;
    }).length;
    return n >= times;
  },
  // 它说「改好了 / 修好了 / 搞定了」，并且点了具体文件名，
  // 但小本子里那段时间没有对这个文件的成功写——说的和做的对不上。
  //
  // 2026-11-27 修（自锁教训）：原来只认 write/edit 两种工具的「成功写」，
  // 而日常成批改文件是「pwsh 里跑 node 脚本」——那种调用在记录里既没有 ok 也没有
  // 目标文件名，于是判据认定「一句都没兑现」，把整个回合连同修它自己的写入一起拦死。
  // 现在的口径分两层：
  //   ① 全程一个写动作都没有（工具是写类，或命令里带写盘/脚本），说改了才算空口——拦；
  //   ② 有写动作，只是没点对文件名：放过（宁可漏报，也别把正常回合锁死）。
  obligationPending(p, ctx) {
    const hist = histOf(ctx);
    if (!hist.length) return false;
    const within = p.within || 30;
    if (!p.after || !p.then) return false;
    const arr = recentHistory(within, hist);
    const afterRe = new RegExp(p.after);
    const thenRe = new RegExp(p.then);
    // afterTool（2026-11-27 加）：只认「写类」调用开的义务。
    // 原先 read 一下 rules.json 也算「改过规则」，于是接下来 30 次调用（含 read/compress）
    // 全被提醒，一天 118 次——判据把「看过」当成「改过」。
    const afterToolRe = p.afterTool ? new RegExp(p.afterTool) : null;
    // writeIn（2026-12-04 加）：开义务的那次调用必须真的「写」。
    // 不加这个，`& $py gen_C1_v2.py`（只是执行脚本）会因为命令里有 .py 被当成「写过这个文件」，
    // 于是接下来八步全被提醒「没回读」——回放里 3,802 次命中，抽样一看大半是这种。
    const writeInRe = p.writeIn ? new RegExp(p.writeIn) : null;
    let openAt = -1;
    for (let i = 0; i < arr.length; i += 1) {
      if (afterToolRe && !afterToolRe.test(String(arr[i] && arr[i].tool || ''))) continue;
      if (!afterRe.test(histText(arr[i]))) continue;
      // write 类工具本身就是在写文件，不必再验证命令里有没有写的关键词；只有 shell 类才要验。
      const isFileTool = /^(write|edit|multi_edit|apply_patch)$/.test(String(arr[i] && arr[i].tool || ''));
      if (writeInRe && !isFileTool && !writeInRe.test(histText(arr[i]))) continue;
      openAt = i;
    }
    if (openAt < 0) return false;
    // sameFile（2026-11-28）：then 必须落在「同一个文件」上。
    // 不加这个，写完 A 去读 B 也算结账；回读这事的关键就是读了同一个文件。
    let openFiles = null;
    if (p.sameFile) {
      const txt = histText(arr[openAt]).toLowerCase();
      const fre = /[^\s"'|]+\.(?:m?js|cjs|ts|tsx|json|md|ps1|psm1|py|html|css|ya?ml|txt|csv|tsv|docx|xlsx|pptx|pdf|png|jpe?g|zip|exe)/g;
      const seenF = Object.create(null);
      openFiles = [];
      let mf;
      while ((mf = fre.exec(txt))) {
        const base = String(mf[0]).split(/[\\/]/).pop();
        if (!base || base.length < 4 || seenF[base]) continue;
        seenF[base] = 1;
        openFiles.push(base);
      }
    }
    // includeSelf（2026-12-02）：义务判据原来只拿 history 里「已经出现过」的结账动作结账，
    // 而失败的写类调用也会进 history 并开义务，于是同步/回读这条命令自己来的时候，
    // history 里还没有它 —— 判据把自己要的结账动作拦在门外，只能靠 12 条滑窗硬等
    // （12-02 凌晨实打实卡了三轮，read/grep/pwsh 全被拦）。
    // 标了 includeSelf 的判据：当前调用也参与 then 匹配，因为它正要做的正是结账这件事。
    // 写类调用不参与（afterToolRe 挡掉），否则「写一段含 --check 的脚本文本」就能自我结账。
    if (p.includeSelf && ctx && ctx.call) {
      const cur = ctx.call;
      const curIsWrite = afterToolRe ? afterToolRe.test(String(cur.tool || '')) : false;
      if (!curIsWrite && thenRe.test(histText(cur))) {
        const ct = histText(cur).toLowerCase();
        if (!openFiles || !openFiles.length || openFiles.some((f) => ct.indexOf(f) >= 0)) return false;
      }
    }
    for (let i = openAt + 1; i < arr.length; i += 1) {
      if (!thenRe.test(histText(arr[i]))) continue;
      if (openFiles && openFiles.length) {
        const t = histText(arr[i]).toLowerCase();
        if (!openFiles.some((f) => t.indexOf(f) >= 0)) continue;
      }
      return false;
    }
    return true;
  }
  });
  return C;
};
