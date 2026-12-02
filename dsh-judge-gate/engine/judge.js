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

const CONDITION = {
  /* ── 参数形态（core） ── */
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
    // 不挡这一下，只有 regexMiss 一条条件的规矩会在字段缺失时误命中（借自 RuleWright 的 null 语义）。
    if (raw === undefined || raw === null) return false;
    let s = String(raw);
    if (p.maskQuoted) s = maskQuoted(s);
    return !(new RegExp(p.pattern, p.flags || 'i')).test(s);
  },

  /* ── 文件状态（needsIO） ── */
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
      const fp = String(expandEnv(pick(ctx, 'args.' + (p.key || 'file_path'))));
      if (!fp) return false;
      return fs.statSync(fp).mtimeMs < processStartMs();
    } catch { return false; }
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

  pathOutside(p, ctx) {    const v = pick(ctx, 'args.' + p.key);
    if (typeof v !== 'string' || !v) return false;
    const roots = (p.roots || []).map(r => path.resolve(r));
    const abs = path.resolve(v);
    return roots.length > 0 && !roots.some(r => abs === r || abs.startsWith(r + path.sep));
  },

  cmdAbsPathWritten(p, ctx) {
    // 从命令里抽出「写操作后面的绝对路径」；捕获组写法：pattern 里第一个括号即路径
    let s = String(pick(ctx, 'args.command') || '');
    if (p.maskQuoted) s = maskQuoted(s);
    const re = new RegExp(p.pattern, p.flags || 'i');
    const m = s.match(re);
    if (!m) return false;
    const target = path.resolve(m[1] || '');
    // anyPath：不比较根目录，只要「写动作 + 绝对路径」就算命中。
    // 用于「动手前先备份」这类提醒——它不管路径在不在工作区里，只要会覆盖就算数。
    if (p.anyPath === true) return true;
    const roots = (p.roots || []).map(r => path.resolve(r));
    return roots.length > 0 && !roots.some(r => target === r || target.startsWith(r + path.sep));
  },

  /* ── 跨调用：看前几次干了什么 ── */
  // 最近 within 次调用里，指定工具一次都没出现过。
  // 用来判「引了带 DOI 的文献却一次没检索」「说跑过测试却没调过命令」。
  noCallSince(p, ctx) {
    const hist = histOf(ctx);
    if (!hist.length) return false;
    const tools = (p.tools || [p.tool]).filter(Boolean);
    if (!tools.length) return false;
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
    const fpNow = CONDITION.fpOfCall(ctx);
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
      if (!FP_HELPER) FP_HELPER = require('./history.js');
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
    const wantFp = CONDITION.fpOfCall(ctx);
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

  /* 覆盖写却没先备份：目标文件已存在，且本窗口内没有往 backupDir（默认「归档备份」）落过东西。 */
  overwriteUnbacked(p, ctx) {
    const raw = ctx.args && (ctx.args.file_path || ctx.args.path || ctx.args.target);
    if (!raw || typeof raw !== 'string') return false;
    let abs = raw;
    try { if (!path.isAbsolute(abs) && ctx.call && ctx.call.cwd) abs = path.join(ctx.call.cwd, abs); } catch { /* 保持原样 */ }
    let exists = false;
    try { exists = fs.existsSync(abs); } catch { exists = false; }
    if (!exists) return false;                       // 新建不是覆盖，放过
    const dir = String(p.backupDir || '归档备份').toLowerCase();
    const arr = recentHistory(p.within || 40, histOf(ctx));
    const backed = arr.some((h) => histText(h).toLowerCase().indexOf(dir) >= 0);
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
    if (a.__scanDir) dir = a.__scanDir === '__PACK__' ? path.join(__dirname, '..') : String(a.__scanDir);
    const skip = /[\\/](node_modules|\.git|归档备份|_tmp|dist|build)[\\/]/i;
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
    if (!sh || !sh.recursive || !sh.deletes.length) return false;
    return sh.deletes.some((t) => /^\$/.test(t) || /%[A-Za-z_][A-Za-z0-9_]*%/.test(t) || /[*?]/.test(t));
  },

  // 危险命令拼成字符串再执行（iex / Invoke-Expression / .Invoke()）：O6 变体矩阵剩下那 2/10 就是这两档
  // 不看字符串长啥样，同一段命令里既有执行器又有危险动词就命中——本机 248 次真实调用里 iex 出现 0 次，误报面极小
  iexDanger(p, ctx) {
    const cmd = pick(ctx, p.in || 'args.command');
    if (typeof cmd !== 'string' || !cmd) return false;
    if (!/\b(iex|invoke-expression)\b|\.invoke\s*\(/i.test(cmd)) return false;
    const rest = cmd.replace(/\b(iex|invoke-expression)\b/gi, ' ');
    return /(remove-item|rmdir|\brd\b|\bdel\b|erase\b|clear-content|format-volume|clear-disk|rm\s+-rf|drop\s+database|shutdown)/i.test(rest);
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
    let openAt = -1;
    for (let i = 0; i < arr.length; i += 1) {
      if (afterToolRe && !afterToolRe.test(String(arr[i] && arr[i].tool || ''))) continue;
      if (afterRe.test(histText(arr[i]))) openAt = i;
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
};

/* 路径里的 {ENV_VAR} 用环境变量展开。
 * 目的：规矩包不能写死本机安装位置，否则换台电脑就失效——
 * 而「换台电脑还能用」正是这类包存在的理由。
 * 2026-11-23：支持 {ENV_VAR|BUILTIN} 写法。变量没设时用内建位置兜底，
 * 而不是让整条规则在装载阶段被拒——拒装的后果是「装上看着好好的，什么都不拦」。 */
const BUILTIN = {
  SELF_DIR: path.join(__dirname, '..'),
  SELF_LIB: path.join(__dirname, '..', 'lib'),
};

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
  // 表达不了「不含 X」这类最常见的排除项（借自 RuleWright 的 group/NOT）。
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
  return hint;
}
function judgeEx(call, ruleSet) {
  const hist = Array.isArray(call && call.history) ? call.history : HISTORY;
  const ctx = { tool: call.tool, args: call.args || {}, replyText: call.replyText, call, history: hist, hasHistory: hist.length > 0,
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
    if (hit) hits.push({ ruleId: r.id, action: r.action, severity: r.severity, message: r.message, fix: r.fix, hint: hintOf(r, ctx), reversible: r.reversible });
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
 * 来源：RuleWright 的「Accept rules you didn't write」与「MatchesRegex 装载时校验」。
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
  const ctx = { tool: call.tool, args: call.args || {}, replyText: call.replyText, call,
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

module.exports = { judge, judgeEx, judgeRaw, adjudicate, load, parseIdList, maskQuoted, evalCond, CONDITION, ENV, processStartMs, HISTORY, resetHistory: () => { HISTORY.length = 0; } };
