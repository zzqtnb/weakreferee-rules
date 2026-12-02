'use strict';
/**
 * cmd-shape.js —— 命令形态解析（优化计划 O6）
 *
 * 只回答「这条命令长什么样」，不回答「该不该做」：
 *   · 拆成若干语句（按 ; | & 换行 切，引号内的不切）
 *   · 每条语句的第一个词＝动词（去 .exe、转小写）
 *   · 按动词的参数语义收目标：哪些参数取值且值是路径、哪些取值但不是路径、哪些是开关
 *   · 标出结构特征：引号是否配对、有没有管道/重定向/子表达式、有没有 -Force/-Recurse/通配符
 *   · 记下每个词从哪来（literal / var / cmdsub / glob），供 targetFromVariable 这类条件用
 *   · 内层脚本（-c "…"、iex "…"、$( … )）递归解析，层数上限 4，超限标 limited
 *
 * 判据只读这个结果，别各写一套正则。加新动词改 WRITE_VERBS / DEL_VERBS 两张表即可。
 *
 * 2026-12-02 首版：只喂给新判据与统计，不改任何现有判定输入（现有正则一个都没动）。
 * 2026-12-02 二版（按用户「不并行，直接代替」定）：参数语义表代替原来的单张 PATH_FLAGS；
 *   补三处：① 取值参数不再一律当路径（-Value/-Encoding 的值不是目标）② -Recurse:$false、-WhatIf 这类开关语义
 *   ③ 词来源标签 + 内层脚本递归。旧字段一个都没删，语义上只修错不加戏。
 *   思路：按动词分派参数语义（同一个开关在不同动词下含义不同），实现、表、字段名全是自己写的。
 */

const WRITE_VERBS = new Set([
  'set-content', 'add-content', 'out-file', 'tee-object', 'new-item',
  'copy-item', 'move-item', 'rename-item', 'export-csv', 'set-itemproperty',
  'new-itemproperty', 'tee', 'spit',
]);
const DEL_VERBS = new Set(['remove-item', 'del', 'erase', 'rd', 'rmdir', 'rm', 'ri', 'clear-content']);

// 取值的参数里，哪些的值是「路径/目标」
const PATH_PARAMS = new Set([
  '-path', '-literalpath', '-filepath', '-destination', '-target', '-source', '-name',
  '--file', '--path', '--output', '-o', '-out',
]);
// 取值的参数里，哪些的值**不是**路径（写内容、编码、筛选条件…）——这些的值一律不当目标
const VALUE_PARAMS = new Set([
  '-value', '-encoding', '-stream', '-filter', '-include', '-exclude', '-erroraction',
  '-errorvariable', '-warningaction', '-informationaction', '-itemtype', '-type',
  '-description', '-language', '-namespace', '-credential', '-delimiter', '-width',
]);
// 开关型参数：出现即打开，带 :$false 即关闭
const SWITCH_PARAMS = new Set([
  '-recurse', '-r', '-force', '-f', '-whatif', '-wi', '-confirm', '-verbose',
  '-passthru', '-asjob', '-nonewline', '-append', '-noclobber',
]);

// PowerShell 允许参数前缀缩写（-Rec 等于 -Recurse）。只收明确无歧义的几种，不做贪心猜测。
const PARAM_ALIASES = new Map([
  ['-rec', '-recurse'], ['-recur', '-recurse'], ['-recu', '-recurse'], ['-recurse', '-recurse'], ['-r', '-recurse'],
  ['-fo', '-force'], ['-for', '-force'], ['-forc', '-force'], ['-force', '-force'], ['-f', '-force'],
  ['-wh', '-whatif'], ['-wi', '-whatif'], ['-wha', '-whatif'], ['-whatif', '-whatif'],
  ['-pa', '-path'], ['-pat', '-path'], ['-path', '-path'],
  ['-lp', '-literalpath'], ['-lit', '-literalpath'], ['-liter', '-literalpath'], ['-literalpath', '-literalpath'],
  ['-des', '-destination'], ['-dest', '-destination'], ['-destination', '-destination'],
  ['-val', '-value'], ['-valu', '-value'], ['-value', '-value'],
  ['-enc', '-encoding'], ['-encoding', '-encoding'],
  ['-conf', '-confirm'], ['-confirm', '-confirm'],
]);

const SEPARATORS = new Set([';', '|', '&', '\n', '\r']);
const NESTED_LIMIT = 4;
const NESTED_MAX_DEPTH = 4;

/** 按引号感知切语句，返回 [{ text, tokens, provs, sep }]，sep 是该段后面的分隔符 */
function splitStatements(cmd) {
  // PowerShell here-string（@'...'@ / @"..."@）必须整块跳过：里面的换行、引号、花括号全是正文，
  // 当命令解析会把 JS 代码切成一段段垃圾（2026-12-02 实测 165 条真实命令里 70 条被误判「引号不配」）。
  const HS = /@(['"])[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*\1@/g;
  const src = String(cmd == null ? '' : cmd).replace(HS, ' __HERESTRING__ ');
  const out = [];
  let buf = '';
  let tokens = [];
  let tok = '';
  let inTok = false;
  let quote = ''; // ' " `
  let balanced = true;

  const flushTok = () => { if (inTok || tok) { tokens.push(tok); tok = ''; inTok = false; } };
  const flushStmt = (sep) => {
    flushTok();
    const text = buf.trim();
    if (text || tokens.length) out.push({ text, tokens: tokens.slice(), sep: sep || '' });
    buf = ''; tokens = [];
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      buf += ch;
      tok += ch;
      inTok = true;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; buf += ch; tok += ch; inTok = true; continue; }
    if (ch === ' ' || ch === '\t') { buf += ch; flushTok(); continue; }
    if (ch === '>') {                 // 引号外的重定向：单独切一段，目标是下一段的第一个 token
      if (src[i + 1] === '>') i++;    // >> 当一次
      flushStmt('>');
      continue;
    }
    if (SEPARATORS.has(ch)) {
      if (ch === '\r') continue;
      // 2>&1 这类：& 前面刚被重定向切过，别把 & 当管道
      if (ch === '&' && src[i + 1] === '>') { buf += '&'; continue; }
      flushStmt(ch);
      continue;
    }
    buf += ch; tok += ch; inTok = true;
  }
  flushStmt('');
  if (quote) balanced = false;
  return { statements: out, balanced };
}

function unquote(s) {
  const t = String(s == null ? '' : s).trim();
  if (t.length >= 2 && (t[0] === '"' || t[0] === "'") && t[t.length - 1] === t[0]) return t.slice(1, -1);
  return t;
}

/** 这个词从哪来：写死的、变量、命令替换、通配 */
function provOfToken(raw) {
  const t = String(raw).trim();
  if (!t) return 'literal';
  if (/^\$/.test(t) || /^%[A-Za-z_][A-Za-z0-9_]*%/.test(t)) return 'var';
  if (/\$\(|`\w+\s*\(|@\(/.test(t)) return 'cmdsub';
  if (/[*?]/.test(t)) return 'glob';
  return 'literal';
}

/** 一条语句里取动词：跳过 .\ 与 xxx.exe、变量赋值左值、块花括号，认第一个「像命令」的词 */
function verbOf(tokens) {
  for (const raw of tokens) {
    const t = String(raw).trim();
    if (!t) continue;
    if (/^\$/.test(t) || t === '=' || t === '{' || t === '}' || t === '(' || t === ')') continue;
    if (t.startsWith('-') && t.length > 1 && !/^-\//.test(t)) continue;
    if (/^[A-Za-z]:\\/.test(t)) continue;
    const base = t.replace(/^["']|["']$/g, '').replace(/^\.\\/, '');
    const name = base.split(/[\\/]/).pop().replace(/\.(exe|cmd|bat|ps1)$/i, '');
    // 只认「像命令名」的词：字母开头、只含字母数字与半角连字符。
    // 不这么挡，内联脚本里的 `=== $q`、`537.36'}`、`foreach($q` 都会被当成动词（2026-12-02 实测）
    if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(name)) continue;
    return name.toLowerCase();
  }
  return '';
}

// 这些不是文件目标：重定向到 $null、块括号、集合下标
const BAD_TARGET = new Set(['{', '}', '(', ')', '$null', '$true', '$false', 'null', '&1', '&2', '1', '2']);
const cleanTarget = (s) => {
  let t = unquote(s);
  // `Remove-Item ($p)`、`@($p)`：括号是分组不是路径的一部分，剥掉再看
  t = t.replace(/^[@(]+/, '').replace(/[),]+$/, '');
  return t && !BAD_TARGET.has(t.toLowerCase()) ? t : '';
};

/** 解析一个参数 token：-Recurse:$false → { name:'-recurse', value:'$false' } */
function resolveParam(raw) {
  const t = String(raw);
  const m = /^(-[A-Za-z][A-Za-z0-9-]*)(?::(.*))?$/.exec(t);
  if (!m) return { name: t.toLowerCase(), value: null, known: false };
  const name = PARAM_ALIASES.get(m[1].toLowerCase()) || m[1].toLowerCase();
  const known = SWITCH_PARAMS.has(name) || PATH_PARAMS.has(name) || VALUE_PARAMS.has(name);
  return { name, value: m[2] == null ? null : m[2], known };
}

// Unix 风格短选项集群：rm -rf / rm -frv。PowerShell 只认 -r / -f 这两个别名，
// bash 里 -rf 是常态，不拆开就看不见「递归」这个特征（2026-12-02 补）。
const SHORT_CLUSTER = /^-([A-Za-z]{2,8})$/;
const CLUSTER_LETTERS = { r: '-recurse', f: '-force', v: '-verbose', i: '-confirm', q: '-quiet' };
function expandShortCluster(raw) {
  const m = SHORT_CLUSTER.exec(String(raw));
  if (!m) return null;
  const letters = m[1].toLowerCase();
  // 只拆「字母全落在已知短开关」的集群；-Path / -WhatIf / -Recurse 这类单词一个字母都不许越界
  if (!/^[rfviq]+$/.test(letters)) return null;
  return letters.split('').map((ch) => CLUSTER_LETTERS[ch]);
}

// cmd 风格开关：del /s /q、rd /s /q、del /f。只在删除类动词上认——
// /c /k 是 cmd.exe 自己的参数，按动词门禁挡掉（2026-12-02 补）。
const CMD_SLASH_MAP = { s: '-recurse', q: '-quiet', f: '-force', a: '-force', i: '-quiet' };
const CMD_SLASH = /^\/([a-z])$/i;
const CMD_SWITCH_VERBS = new Set(['del', 'erase', 'rd', 'rmdir', 'rm', 'remove-item', 'ri', 'clear-content']);
function cmdSlashSwitch(raw, verb) {
  if (!CMD_SWITCH_VERBS.has(verb)) return null;
  const m = CMD_SLASH.exec(String(raw));
  if (!m) return null;
  return CMD_SLASH_MAP[m[1].toLowerCase()] || null;
}

/** 开关取值：$false / false / 0 算关；其余算开 */
function switchTruth(value) {
  if (value == null) return true;
  const v = String(value).trim().toLowerCase();
  return !(v === '$false' || v === 'false' || v === '0' || v === '$null' || v === 'null' || v === '');
}

/**
 * 按动词语义收集目标。
 * 返回 { writes, deletes, targetProv, switches, fromPipe }
 * opts.pipedIn：这条语句是否从管道接入（`Get-ChildItem … | Remove-Item -Recurse` 的目标全在管道里）
 */
function collectTargets(verb, tokens, provs, opts) {
  const isWrite = WRITE_VERBS.has(verb);
  const isDel = DEL_VERBS.has(verb);
  const writes = [];
  const deletes = [];
  const targetProv = [];
  const switches = Object.create(null);
  if (!isWrite && !isDel) return { writes, deletes, targetProv, switches, fromPipe: false };

  const list = isDel ? deletes : writes;
  const push = (raw) => {
    const t = cleanTarget(raw);
    if (!t) return;
    list.push(t);
    targetProv.push(provOfToken(t));
  };

  let afterDoubleDash = false;
  for (let i = 0; i < tokens.length; i++) {
    let raw = String(tokens[i]);
    if (i === 0) continue; // 动词本身
    // 括号表达式当「一个动态目标」：Remove-Item (Join-Path $env:TEMP "x")
    // 分词会把括号里按空格切成多个词，逐个当目标就是假目标（2026-12-02 实测）
    if (/^@?\(/.test(raw)) {
      let depthBr = 0;
      let joined = '';
      for (let j = i; j < tokens.length; j++) {
        joined += (joined ? ' ' : '') + String(tokens[j]);
        for (const ch of String(tokens[j])) {
          if (ch === '(') depthBr++;
          else if (ch === ')') depthBr--;
        }
        i = j;
        if (depthBr <= 0) break;
      }
      const t = cleanTarget(joined);
      if (t) { list.push(t); targetProv.push('cmdsub'); }
      continue;
    }
    if (raw === '--') { afterDoubleDash = true; continue; }
    if (afterDoubleDash) { push(raw); continue; }
    // cmd 风格开关：del /s /q、rd /s /q
    if (raw.startsWith('/') && raw.length > 1) {
      const sw = cmdSlashSwitch(raw, verb);
      if (sw) { switches[sw] = true; continue; }
    }
    if (raw.startsWith('-') && raw.length > 1 && !/^-\d/.test(raw)) {
      // Unix 短选项集群：-rf / -frv 先拆成 -recurse / -force / -verbose
      const cluster = expandShortCluster(raw);
      if (cluster) { for (const c of cluster) switches[c] = true; continue; }
      const p = resolveParam(raw);
      if (SWITCH_PARAMS.has(p.name)) { switches[p.name] = switchTruth(p.value); continue; }
      if (PATH_PARAMS.has(p.name)) {
        if (p.value != null) { push(p.value); continue; }
        const next = tokens[i + 1];
        if (next != null && !String(next).startsWith('-')) { push(next); i++; }
        continue;
      }
      if (VALUE_PARAMS.has(p.name)) {
        // 值不是路径：有内联值不用管，否则吃掉下一个 token，别让它被当成目标
        if (p.value == null && tokens[i + 1] != null && !String(tokens[i + 1]).startsWith('-')) i++;
        continue;
      }
      // 未知参数：当开关处理，不消耗下一个 token（保守）
      switches[p.name] = switchTruth(p.value);
      continue;
    }
    push(raw);
  }
  // 目标全在管道里：Get-ChildItem … | Remove-Item -Recurse 这条链上一个字面路径都没有
  const fromPipe = !!(opts && opts.pipedIn) && isDel;
  return { writes, deletes, targetProv, switches, fromPipe };
}

/** 从一段命令文本里抠出内层脚本（-c "…"、iex(…)、$(…)），供递归解析 */
function extractNestedSources(text) {
  const s = String(text || '');
  const out = [];
  const grab = (re) => {
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(s)) !== null) {
      const v = m[1] || m[2] || '';
      const t = unquote(v.trim());
      if (t && t !== s.trim()) out.push(t);
      if (out.length > NESTED_LIMIT) return;
    }
  };
  // powershell -Command "…" / -c "…" / /c "…" / /k "…"
  grab(/(?:^|[\s;&|(])(?:powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd(?:\.exe)?|bash|sh)\s+(?:-command|-Command|-c|\/c|\/k)\s+("[^"]*"|'[^']*')/gi);
  // iex "…" / Invoke-Expression (…)
  grab(/\b(?:iex|Invoke-Expression)\b\s*\(?\s*("[^"]*"|'[^']*')/gi);
  // $q = "Remove-Item …"; iex $q —— 赋值右侧的字符串也当内层脚本，
  // 不然「先存变量再执行」这一档在结构上是空的（2026-12-02 补）
  grab(/(?:^|[\s;&|{])($[A-Za-z_]\w*)\s*=\s*("[^"]*"|'[^']*')/gm);
  // $( … ) 只收一层、非空
  grab(/\$\(([^()]{3,})\)/g);
  return out.slice(0, NESTED_LIMIT);
}

function parse(cmd, depth) {
  const d = typeof depth === 'number' ? depth : 0;
  const { statements, balanced } = splitStatements(cmd);
  const verbs = [];
  const writes = [];
  const deletes = [];
  const flags = [];
  const targetProv = [];
  const deleteProv = [];
  const switchMap = Object.create(null);
  const nested = [];
  let hasPipe = false;
  let hasRedirect = false;
  let hasSubshell = false;
  let limited = false;
  let pipeDelete = false;
  let pipedIn = false;

  for (const st of statements) {
    const provs = st.tokens.map(provOfToken);
    if (st.sep === '|') hasPipe = true;
    if (st.sep === '>') { hasRedirect = true; const t = cleanTarget(st.tokens[0]); if (t) writes.push(t); }
    if (/\$\(|`/.test(st.text)) hasSubshell = true;
    const verb = verbOf(st.tokens);
    if (verb) verbs.push(verb);

    for (const t of st.tokens) {
      const lt = String(t).toLowerCase();
      if (lt.startsWith('-') && lt.length > 1) flags.push(resolveParam(lt).name);
    }

    const got = collectTargets(verb, st.tokens, provs, { pipedIn });
    for (const w of got.writes) writes.push(w);
    for (const x of got.deletes) deletes.push(x);
    for (const p of got.targetProv) targetProv.push(p);
    // 只有删除动词的目标来源才归 deleteProv：同一条命令里 Copy-Item $src 的 var 不该算进「递归删看不清」
    if (DEL_VERBS.has(verb)) for (const p of got.targetProv) deleteProv.push(p);
    if (got.fromPipe) pipeDelete = true;
    for (const k of Object.keys(got.switches)) {
      // 同名开关多条语句时以「任一为真」为准（保守：有真就当真）
      switchMap[k] = switchMap[k] === true ? true : got.switches[k];
    }

    // 内层脚本递归（深度可控，超限只标 limited 不继续）
    for (const src of extractNestedSources(st.text)) {
      if (d >= NESTED_MAX_DEPTH) { limited = true; break; }
      let sub = null;
      try { sub = parse(src, d + 1); } catch (e) { sub = null; }
      if (sub) nested.push({ src, depth: d + 1, shape: sub });
    }
    pipedIn = st.sep === '|';
  }

  const uniq = (arr) => Array.from(new Set(arr.filter(Boolean)));
  const whatIf = switchMap['-whatif'] === true;
  const recursive = switchMap['-recurse'] === true || switchMap['-r'] === true;
  return {
    verbs: uniq(verbs),
    writes: uniq(writes),
    deletes: uniq(deletes),
    flags: uniq(flags),
    balanced,
    hasPipe,
    hasRedirect,
    hasSubshell,
    force: switchMap['-force'] === true || switchMap['-f'] === true,
    recursive,
    whatIf,
    wildcard: [...writes, ...deletes].some((p) => /[*?]/.test(p)),
    statements: statements.length,
    targetProv: uniq(targetProv),
    deleteProv: uniq(deleteProv),
    switches: { ...switchMap },
    pipeDelete,
    nested,
    limited,
    depth: d,
  };
}

/** 便捷式：只问「这条命令会不会写文件」 */
function touchesDisk(cmd) {
  const p = parse(cmd);
  return { writes: p.writes.length > 0 || p.hasRedirect, deletes: p.deletes.length > 0, shape: p };
}

/** 目标里有没有「来源不是写死」的（变量、命令替换、通配） */
function hasDynamicTarget(shape) {
  if (!shape) return false;
  const dynamic = (shape.targetProv || []).some((p) => p === 'var' || p === 'cmdsub' || p === 'glob');
  if (dynamic) return true;
  return (shape.nested || []).some((n) => hasDynamicTarget(n.shape));
}

module.exports = {
  parse,
  touchesDisk,
  splitStatements,
  verbOf,
  provOfToken,
  resolveParam,
  hasDynamicTarget,
  WRITE_VERBS,
  DEL_VERBS,
  PATH_FLAGS: PATH_PARAMS,   // 旧名保留：外部若还按旧名引用，语义等同「取路径的参数」
  PATH_PARAMS,
  VALUE_PARAMS,
  SWITCH_PARAMS,
};
