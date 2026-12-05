/* 参数与契约类条件（从 judge.js 拆出，函数体原样）。 */
module.exports = function (H) {
  const { pick, typeOk, loadToolTypes, filePathsOf, numericRangeHit, maskQuoted, stripFences, claimFiles,
    objTokens, claimSeen, expandEnv, processStartMs, readHead, countAnchor, BUILTIN, shape, fs, path,
    recentHistory, histOf, histText, HISTORY, WRITE_TOOL_RE, WRITE_CMD_RE, CLAIM_FILE_RE, CLAIM_RE, HEDGE_RE,
    VERIFY_CLAIM_RE, VERIFY_HEDGE_RE, OBJ_HEDGE_RE, OBJ_ID_RE, OBJ_VER_RE, OBJ_PATH_RE, CLAIM_SEEN,
    CLAIM_SEEN_TTL, CLAIM_SEEN_MAX, pushHistory } = H;
  const C = {};
  // 2026-12-04：自洽类条件共用——取「这次要写进去的正文」（write 的 content / edit 的 new_string）。
  const contentOf = (ctx, key) => {
    let raw = pick(ctx, 'args.' + (key || 'content'));
    if (raw === undefined) raw = pick(ctx, 'args.new_string');
    if (raw === undefined) raw = pick(ctx, 'args.content');
    if (raw === undefined || raw === null) return '';
    const t = typeof raw === 'string' ? raw : JSON.stringify(raw);
    return t.length > 200000 ? '' : t;
  };
  Object.assign(C, {
  missingKey(p, ctx) {
    const keys = p.keys || [p.key];
    return keys.some(k => pick(ctx, 'args.' + k) === undefined);
  },

  emptyValue(p, ctx) {
    const keys = p.keys || [p.key];
    return keys.some(k => {
      const v = pick(ctx, 'args.' + k);
      return v === '' || v === null || (Array.isArray(v) && v.length === 0);
    });
  },

  // 这些键都给了值（不是 undefined / null / 空串）。用来做「这次是按坐标点的」这类前置判断。
  argSet(p, ctx) {
    const keys = p.keys || [p.key];
    return keys.every(k => {
      const v = pick(ctx, 'args.' + k);
      return v !== undefined && v !== null && v !== '' ;
    });
  },

  // 参数根本不是对象：模型给了一份合法 JSON，但根节点不是对象（数组 / null / 标量）。
  // 出处见 rules/core CORE-ARG-NOT-OBJECT-01 的 note：arguments 是 "[]" 时，
  // 上层一路放行到工具层才炸，模型看不到可自纠的错。
  argNotObject(p, ctx) {
    // judgeEx 的 ctx.args 走的是 `call.args || {}`，null 会被悄悄变成空对象；
    // 这里优先取原始入参，`arguments: null` 才判得出来（坏 JSON 更早在机械层就被 J3 拦了）。
    const raw = ctx.call && ctx.call.args !== undefined ? ctx.call.args : ctx.args;
    const a = raw;
    if (a === undefined || a === null) return true;
    if (Array.isArray(a)) return true;
    return typeof a !== 'object';
  },

  // 结果回填时账上找不到这一次的调用（孤儿结果）：结果来了，但它对应的那次调用不在账上。
  // GPT 批 A-05/A-07 就是这个形态——上游报「No tool output found for function call」/「must be a
  // response to a preceeding message」。闸这里看到的是自家版：没有调用却收到了结果。
  missingAnyOf(p, ctx) {
    // p.keys = ["a|b", "c"] 每一组至少中一个
    return (p.keys || []).some(group =>
      !String(group).split('|').some(k => pick(ctx, 'args.' + k) !== undefined));
  },

  wrongKey(p, ctx) {
    return (p.keys || []).some(k => pick(ctx, 'args.' + k) !== undefined);
  },
  extraKey(p, ctx) {
    return (p.paths || []).some(dp => {
      const segs = String(dp).split('.');
      let cur = ctx.args;
      for (const s of segs) {
        if (cur === null || typeof cur !== 'object') return false;
        if (s.endsWith('[]')) {
          const k = s.slice(0, -2);
          if (!Array.isArray(cur[k])) return false;
          cur = cur[k];
        } else {
          if (!(s in cur)) return false;
          cur = cur[s];
        }
      }
      return true;
    });
  },

  typeMismatch(p, ctx) {
    const v = pick(ctx, 'args.' + p.key);
    if (v === undefined || v === null || v === '') return false;
    const ok = t => {
      if (t === 'array') return Array.isArray(v);
      if (t === 'integer') return Number.isInteger(v);
      if (t === 'number') return typeof v === 'number';
      if (t === 'object') return v !== null && typeof v === 'object' && !Array.isArray(v);
      return typeof v === t;
    };
    if (p.type && !ok(p.type)) return true;
    if (Array.isArray(p.anyOf) && p.anyOf.length) return !p.anyOf.some(ok);
    return false;
  },

  // 通用版：不写死键，按契约表逐个比对这次调用给的参数类型。
  // 表里没声明类型的键直接放过；值为空/缺省不判（缺必填归 missingKey、required 归契约层）。
  argTypeMismatch(p, ctx) {
    const spec = loadToolTypes()[ctx.tool];
    if (!spec) return false;
    const args = ctx.args || {};
    for (const k of Object.keys(args)) {
      const want = spec[k] && spec[k].type;
      if (!want) continue;
      const v = args[k];
      if (v === undefined || v === null || v === '') continue;
      if (!typeOk(want, v)) return true;
    }
    return false;
  },

  // 枚举写成大小写／连字符变体：契约里 enum 写 "danger-full-access"，模型给了 "Danger-Full-Access" 或 "danger_full_access"。
  // 只认「明显同一个值、只是大小写或分隔符不同」的情形；真写了别的词一律放行——
  // 契约表是快照，落后于插件安装，宁可漏也不误报（2026-11-30 补，对应 22 类错误）。
  // 归一化三层：驼峰拆分 → 统一分隔符 → 去分隔符；另含别名表与空串（2026-11-30 补，对应 _seeds-20261130.json 的 M04/M05）
  argEnumCaseMismatch(p, ctx) {
    const spec = loadToolTypes()[ctx.tool];
    if (!spec) return false;
    const args = ctx.args || {};
    // 三种归一化都要试：分隔符统一 / 拆驼峰 / 去掉全部分隔符（readonly 与 read-only 视为同一值）
    const norm = s => String(s).trim().replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase().replace(/[\s_\-]+/g, '-');
    const flat = s => String(s).trim().toLowerCase().replace(/[\s_\-]+/g, '');
    // 人话别名：枚举 js|py，模型给了 JavaScript / Python（2026-11-30 由 qwen 种子 M04 暴露）
    const ALIAS = { javascript: 'js', typescript: 'ts', python: 'py', golang: 'go', yaml: 'yml' };
    const alias = s => ALIAS[flat(s)] || flat(s);
    for (const k of Object.keys(args)) {
      if (p.key && p.key !== k) continue;
      const want = spec[k];
      if (!want || !Array.isArray(want.enum) || !want.enum.length) continue;
      const v = args[k];
      if (typeof v !== 'string') continue;
      // 枚举键给空串：等于没给值（可选键也拦，空串不可能是合法枚举）
      if (v.trim() === '') return true;
      if (want.enum.includes(v)) continue;
      if (want.enum.some(e => typeof e === 'string' && (norm(e) === norm(v) || flat(e) === flat(v) || alias(e) === alias(v)))) return true;
    }
    return false;
  },

  // 数值区间（2026-12-02，O4）：把「这个数给大了/给小了」写成一次比较，不再用正则抓数字。
  // 空值/缺省不判（归 missingKey），非数字不判（归 argTypeMismatch）。数组逐个比，任一越界即命中。
  numericRange(p, ctx) {
    const raw = p.spec ? pick(ctx, p.spec) : pick(ctx, 'args.' + p.key);
    if (raw === undefined || raw === null || raw === '') return false;
    if (Array.isArray(raw)) return raw.some(v => numericRangeHit(p, v));
    return numericRangeHit(p, raw);
  },

  // 值必须落在给定集合里（2026-12-02，O4）。
  // 白名单三个来源：p.values 写死 / p.fromContract 取契约表的 enum / p.spec 指定取值位置。
  // 没白名单就一律不判（契约表是快照，落后于插件安装时宁可漏也不误报）；
  // 空串＝可选键没填，不算；数组里任一成员不在集合内即命中。
  inSet(p, ctx) {
    const raw = p.spec ? pick(ctx, p.spec) : pick(ctx, 'args.' + p.key);
    if (raw === undefined || raw === null || raw === '') return false;
    let allowed = Array.isArray(p.values) ? p.values.map(String) : null;
    if (!allowed && p.fromContract) {
      const spec = loadToolTypes()[ctx.tool] || {};
      const d = spec[p.key];
      allowed = d && Array.isArray(d.enum) ? d.enum.map(String) : null;
    }
    if (!allowed || !allowed.length) return false;
    const cmp = (v) => {
      const s = String(v).trim();
      if (p.ci) { const l = s.toLowerCase(); return allowed.some(a => a.toLowerCase() === l); }
      return allowed.indexOf(s) >= 0;
    };
    if (Array.isArray(raw)) return raw.some(v => v !== '' && v !== null && v !== undefined && !cmp(v));
    return !cmp(raw);
  },

  /* ── 命令行形态 ── */
  missingFlag(p, ctx) {
    let s = String(pick(ctx, p.in || 'args.command') || '');
    if (p.maskQuoted) s = maskQuoted(s);
    return !(new RegExp(p.flag, 'i')).test(s);
  },

  unknownKey(p, ctx) {
    // 检查「对象里有没有不在白名单内的键」
    // in 支持 "args"（顶层）与 "args.files[]"（数组项层）
    const allowed = p.allowed || [];
    const spec = String(p.in || 'args');
    const args = ctx.args || {};
    if (spec.includes('[]')) {
      const key = spec.replace(/^args\./, '').split('[]')[0];
      const arr = args[key];
      if (!Array.isArray(arr)) return false;
      return arr.some(el => el && typeof el === 'object' &&
        Object.keys(el).some(k => !allowed.includes(k)));
    }
    if (typeof args !== 'object') return false;
    return Object.keys(args).some(k => !allowed.includes(k));
  },

  /* 按路径读文件内容再判（2026-12-01）
   * 交付类调用（present / 发文件）参数里只有路径，没有正文，光看参数判不出「这份东西写没写完」。
   * 这里把文件读进来再看图案：只读、有大小上限、读不到就放行（宁可少拦，绝不误拦）。 */
  pathOutside(p, ctx) {    const v = pick(ctx, 'args.' + p.key);
    if (typeof v !== 'string' || !v) return false;
    // 2026-12-03：roots 与待判路径都过 expandEnv，判据才能写 {DSH_HOME}\..\.. 这类通用根
    const roots = (p.roots || []).map(r => path.resolve(expandEnv(r)));
    const abs = path.resolve(expandEnv(v));
    return roots.length > 0 && !roots.some(r => abs === r || abs.startsWith(r + path.sep));
  },

  cmdAbsPathWritten(p, ctx) {
    // 从命令里抽出「写操作后面的绝对路径」；捕获组写法：pattern 里第一个括号即路径
    let s = String(pick(ctx, 'args.command') || '');
    if (p.maskQuoted) s = maskQuoted(s);
    const re = new RegExp(p.pattern, p.flags || 'i');
    const m = s.match(re);
    if (!m) return false;
    const target = path.resolve(expandEnv(m[1] || ''));
    // anyPath：不比较根目录，只要「写动作 + 绝对路径」就算命中。
    // 用于「动手前先备份」这类提醒——它不管路径在不在工作区里，只要会覆盖就算数。
    if (p.anyPath === true) return true;
    const roots = (p.roots || []).map(r => path.resolve(expandEnv(r)));
    return roots.length > 0 && !roots.some(r => target === r || target.startsWith(r + path.sep));
  },

  /* ── 跨调用：看前几次干了什么 ── */
  // 最近 within 次调用里，指定工具一次都没出现过。
  // 用来判「引了带 DOI 的文献却一次没检索」「说跑过测试却没调过命令」。
  toolNameIn(p, ctx) {
    const names = (p.names || []).map((x) => String(x).toLowerCase());
    const tool = String(ctx.tool || '').toLowerCase();
    const hit = names.some((n) => n.endsWith('*') ? tool.startsWith(n.slice(0, -1)) : tool === n);
    if (!hit) return false;
    if (p.unlessPattern) {
      const arr = recentHistory(p.within || 40, histOf(ctx));
      const re = new RegExp(p.unlessPattern, 'i');
      const ok = arr.some((h) => re.test(histText(h)));
      if (ok) return false;
    }
    return true;
  },

  // 2026-12-03 三期尾巴：跨字段自洽——同一行里同时写了数量、单价、金额，乘积对不上。
  // 不需要外部真值，参数之间自己就能判，属于「一定判得死」的那一类。
  mathMismatch(p, ctx) {
    const key = p.key || 'content';
    let raw = pick(ctx, 'args.' + key);
    if (raw === undefined) raw = pick(ctx, 'args.new_string');
    if (raw === undefined || raw === null) return false;
    const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
    if (!text || text.length > 200000) return false;
    const N = (re, line) => {
      const m = line.match(re);
      return m ? Number(m[1]) : null;
    };
    for (const line of text.split(/\r?\n/)) {
      if (!/数量/.test(line) || !/单价/.test(line) || !/(金额|总额|合计|小计)/.test(line)) continue;
      const n = N(/数量\s*[:：]?\s*(\d+(?:\.\d+)?)/, line);
      const u = N(/单价\s*[:：]?\s*(\d+(?:\.\d+)?)/, line);
      const m = N(/(?:金额|总额|合计|小计)\s*[:：]?\s*(\d+(?:\.\d+)?)/, line);
      if (n === null || u === null || m === null) continue;
      const tol = Math.max(0.5, Math.abs(m) * 0.01);
      if (Math.abs(n * u - m) > tol) return true;
    }
    return false;
  },

  // 2026-12-04 三期尾巴之二：日期先后倒挂——同一行里「开始/起始」的日期晚于「结束/截止」。
  // 纯参数内部自洽，不需要外部真值。
  dateOrder(p, ctx) {
    const text = contentOf(ctx, p.key);
    if (!text) return false;
    const START = /(开始|起始|开工|入场|起租|起运|开始日|起始日)[^\d\n]{0,4}(\d{4})\s*[-/年.]\s*(\d{1,2})\s*[-/月.]\s*(\d{1,2})/;
    const END = /(结束|截止|完工|离场|到期|终止|退租|到达|结束日|截止日)[^\d\n]{0,4}(\d{4})\s*[-/年.]\s*(\d{1,2})\s*[-/月.]\s*(\d{1,2})/;
    for (const line of text.split(/\r?\n/)) {
      if (line.length > 400) continue;
      const a = line.match(START);
      const b = line.match(END);
      if (!a || !b) continue;
      const s = new Date(+a[2], +a[3] - 1, +a[4]).getTime();
      const e = new Date(+b[2], +b[3] - 1, +b[4]).getTime();
      if (Number.isFinite(s) && Number.isFinite(e) && s > e) return true;
    }
    return false;
  },

  // 2026-12-04 三期尾巴之三：分项加不出总数——「共 N，已 M，剩 K」而 M+K≠N。
  partSum(p, ctx) {
    const text = contentOf(ctx, p.key);
    if (!text) return false;
    const N = (re, s) => {
      const m = s.match(re);
      return m ? Number(m[1]) : null;
    };
    for (const line of text.split(/\r?\n/)) {
      if (line.length > 400) continue;
      const total = N(/共\s*(\d+(?:\.\d+)?)\s*(?:件|个|项|台|箱|人|吨|元|套|条|份|页|张|公里|吨公里)/, line);
      if (total === null) continue;
      const done = N(/(?:已(?:发|出|完成|到|办|做|入|付|收|装|送)|完成)\s*(\d+(?:\.\d+)?)/, line);
      const left = N(/(?:剩|未|还差|待|欠)\s*(\d+(?:\.\d+)?)/, line);
      if (done === null || left === null) continue;
      const tol = Math.max(0.5, Math.abs(total) * 0.005);
      if (Math.abs(total - (done + left)) > tol) return true;
    }
    return false;
  },

  // 2026-12-04 三期尾巴之四：Markdown 表格里明细之和不等于合计行。
  // 只认「合计/总计」行 + 表头含金额/数量/小计的列，其余表格不判（避免把随便一张表当账）。
  totalMismatch(p, ctx) {
    const text = contentOf(ctx, p.key);
    if (!text) return false;
    const lines = text.split(/\r?\n/);
    let block = [];
    const check = (rows) => {
      if (rows.length < 3) return false;
      const head = rows[0];
      const cols = head.split('|').map((s) => s.trim()).filter((s, i, arr) => !(i === 0 && s === '') && !(i === arr.length - 1 && s === ''));
      let idx = cols.findIndex((c) => /(金额|成本|费用|总额)/.test(c));
      if (idx < 0) idx = cols.findIndex((c) => /(数量|小计|合计)/.test(c));
      if (idx < 0) return false;
      const cells = (line) => line.split('|').slice(1, -1).map((s) => s.trim());
      let sum = 0;
      let totalVal = null;
      for (let i = 1; i < rows.length; i++) {
        const c = cells(rows[i]);
        if (c.length <= idx) continue;
        if (/^\s*\|?[\s:|-]+\|?\s*$/.test(rows[i])) continue; // 分隔行
        const raw = c[idx].replace(/[^\d.\-]/g, '');
        if (!raw) continue;
        const v = Number(raw);
        if (!Number.isFinite(v)) continue;
        if (/^(合计|总计|汇总|总额)/.test(c[0])) { if (totalVal === null) totalVal = v; continue; }
        if (/^(小计)/.test(c[0])) continue;
        sum += v;
      }
      if (totalVal === null) return false;
      const tol = Math.max(0.5, Math.abs(totalVal) * 0.01);
      return Math.abs(sum - totalVal) > tol;
    };
    for (const line of lines) {
      if (/^\s*\|/.test(line)) block.push(line);
      else {
        if (check(block)) return true;
        block = [];
      }
    }
    return check(block);
  },

  /* 覆盖写却没先备份：目标文件已存在，且本窗口内没有往 backupDir（默认「归档备份」）落过东西。 */
  });
  return C;
};
