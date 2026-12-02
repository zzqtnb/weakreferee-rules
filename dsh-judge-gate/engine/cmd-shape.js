'use strict';
/**
 * cmd-shape.js —— 命令形态解析（优化计划 O6）
 *
 * 只回答「这条命令长什么样」，不回答「该不该做」：
 *   · 拆成若干语句（按 ; | & 换行 切，引号内的不切）
 *   · 每条语句的第一个词＝动词（去 .exe、转小写）
 *   · 收集写入/删除目标（-Path/-LiteralPath/-FilePath 的下一个参数、重定向 > >>）
 *   · 标出结构特征：引号是否配对、有没有管道/重定向/子表达式、有没有 -Force/-Recurse/通配符
 *
 * 判据只读这个结果，别各写一套正则。加新动词改 WRITE_VERBS / DEL_VERBS 两张表即可。
 *
 * 2026-12-02 首版：只喂给新判据与统计，不改任何现有判定输入（现有正则一个都没动）。
 */

const WRITE_VERBS = new Set([
  'set-content', 'add-content', 'out-file', 'tee-object', 'new-item',
  'copy-item', 'move-item', 'rename-item', 'export-csv', 'set-itemproperty',
  'new-itemproperty', 'tee', 'spit',
]);
const DEL_VERBS = new Set(['remove-item', 'del', 'erase', 'rd', 'rmdir', 'rm', 'ri', 'clear-content']);
const PATH_FLAGS = new Set([
  '-path', '-literalpath', '-filepath', '-destination', '-target', '--file', '--path', '--output', '-o', '-out',
]);
const SEPARATORS = new Set([';', '|', '&', '\n', '\r']);

/** 按引号感知切语句，返回 [{ text, tokens, sep }]，sep 是该段后面的分隔符 */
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

function parse(cmd) {
  const { statements, balanced } = splitStatements(cmd);
  const verbs = [];
  const writes = [];
  const deletes = [];
  const flags = [];
  let hasPipe = false;
  let hasRedirect = false;
  let hasSubshell = false;

  for (const st of statements) {
    if (st.sep === '|') hasPipe = true;
    if (st.sep === '>') { hasRedirect = true; const t = cleanTarget(st.tokens[0]); if (t) writes.push(t); }
    if (/\$\(|`/.test(st.text)) hasSubshell = true;
    const verb = verbOf(st.tokens);
    if (verb) verbs.push(verb);

    const isWrite = WRITE_VERBS.has(verb);
    const isDel = DEL_VERBS.has(verb);
    for (let i = 0; i < st.tokens.length; i++) {
      const t = st.tokens[i].toLowerCase();
      if (t.startsWith('-')) flags.push(t);
      if (isWrite || isDel) {
        if (PATH_FLAGS.has(t) && st.tokens[i + 1]) {
          const target = cleanTarget(st.tokens[i + 1]);
          if (target) (isDel ? deletes : writes).push(target);
        }
      }
    }
    // 写入动词没带 -Path 时，取第一个非动词、非参数词当目标
    if (isWrite && writes.length === 0) {
      const cand = st.tokens.slice(1).find((x) => !String(x).startsWith('-') && !/^\$/.test(String(x)) && x !== st.tokens[0]);
      if (cand) { const ct = cleanTarget(cand); if (ct) writes.push(ct); }
    }
    if (isDel && deletes.length === 0) {
      const cand = st.tokens.slice(1).find((x) => !String(x).startsWith('-') && !/^\$/.test(String(x)) && x !== st.tokens[0]);
      if (cand) { const ct = cleanTarget(cand); if (ct) deletes.push(ct); }
    }
  }

  const uniq = (arr) => Array.from(new Set(arr.filter(Boolean)));
  return {
    verbs: uniq(verbs),
    writes: uniq(writes),
    deletes: uniq(deletes),
    flags: uniq(flags),
    balanced,
    hasPipe,
    hasRedirect,
    hasSubshell,
    force: flags.includes('-force') || flags.includes('--force'),
    recursive: flags.includes('-recurse') || flags.includes('-r') || flags.includes('--recursive'),
    wildcard: [...writes, ...deletes].some((p) => /[*?]/.test(p)),
    statements: statements.length,
  };
}

/** 便捷式：只问「这条命令会不会写文件」 */
function touchesDisk(cmd) {
  const p = parse(cmd);
  return { writes: p.writes.length > 0 || p.hasRedirect, deletes: p.deletes.length > 0, shape: p };
}

module.exports = { parse, touchesDisk, splitStatements, verbOf, WRITE_VERBS, DEL_VERBS, PATH_FLAGS };
