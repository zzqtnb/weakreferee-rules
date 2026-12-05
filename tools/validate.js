#!/usr/bin/env node
// 结构校验器：只查"写得对不对"，不查"判得准不准"
//
// 判定引擎不在本仓库（它只认 condition.type，不进规则包），所以这里做的是格式守门：
//   · 字段齐不齐、枚举值合不合法、条件类型认不认识
//   · 每条规矩有没有「该拦」和「不该拦」两个自测用例
//   · 包元数据与规矩条数对不对得上
//
// 用法：
//   node tools/validate.js                校验 dsh-judge-gate/rules 下所有包
//   node tools/validate.js core           只校验一个包
//
// 退出码：0 全过 / 1 有问题

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// 2026-12-02 补 reply：回复级判据在 index.js:757 按 (r.when||'')==='reply' 取用，引擎已支持
// 2026-12-03 四期：后三个是位点格式预留。宿主当前只给两类挂点——guard（工具执行前，同步拒绝）
// 与 session/event（turn/start、user/message、turn/end）；llm/stream（回复发出前）与 fs/*-intent
// （落盘前）要宿主侧新增钩子才有，判据可以先用 at 声明，引擎未接之前不生效。
const WHEN = ['session:start', 'turn:start', 'completion:pre', 'tool:pre', 'tool:post', 'file:post', 'turn:end', 'session:end', 'reply', 'llm/stream', 'fs/write-intent', 'fs/edit-intent'];
const ACTION = ['block', 'warn', 'steer', 'default'];
// 2026-12-03 二期：承诺账本两字段的动作枚举。open/settle 只允许这三档——
// 'default' 是参数表的老档位，账本不认（写进来会静默变成 warn，等于白写）。
const OPEN_ACTION = ['block', 'warn', 'steer'];
const KIND = ['core', 'platform', 'model', 'host', 'scene', 'cross-call'];
const SEVERITY = ['S', 'A', 'B', 'C'];
const CONDITION = [
  'claimObjUnbacked', 'overwriteUnbacked', 'toolNameIn', 'editFanout',  'missingKey', 'emptyValue', 'missingAnyOf', 'wrongKey', 'extraKey', 'typeMismatch', 'argSet',
  'argTypeMismatch', 'argEnumCaseMismatch', 'argNotObject', 'histAmbiguous', 'histIdMismatch', 'histOrphanResult',
  'missingFlag', 'regexHit', 'regexMiss', 'fileLacksBom', 'fileHasBom',
  'fileAnchorMissing', 'fileAnchorMultiple', 'fileNewerThan', 'fileNewerThanProcessStart', 'fileExistsBefore',
  'unknownKey', 'pathOutside', 'cmdAbsPathWritten', 'fileTextHit',
  'noCallSince', 'callCountSince', 'calledSince', 'argRepeat',
  'failRepeat', 'failCountSince', 'claimUnbacked',
  'claimCmdUnbacked', 'obligationPending',
  // 2026-12-02 补：引擎当天新增的判定基础（结果面 res.js / 同步态 sync.js / 命令结构 cmd.js / 集合与区间）
  'resultIsError', 'resultHeadHit', 'resultLen', 'syncState', 'syncStatus',
  'lastResultIsError', 'replyClaimsSuccess', 'replyClaimsNumberNotInResult', 'replyIgnoresResult', 'hasOpenPromise',
  'fpRepeat', 'switchAfterFail', 'rmRecursiveVar', 'gitForce', 'iexDanger', 'inSet', 'numericRange', 'replyFirstSentenceHits',
  // 2026-12-03 一期：回复级判据回看「上一次工具结果」用
  'lastResultIsError', 'replyClaimsSuccess',
  // 2026-12-04 值类与自洽类（res.js 的 replyLen / turnToolCalls / replyNumberNoSource / resultSecretReal，
  // args.js 的 mathMismatch / dateOrder / partSum / totalMismatch）——白名单落在引擎后面，
  // 照 README 自己跑自查的人就会撞一片红，所以引擎新增条件时这里要同一批跟上。
  'replyLen', 'turnToolCalls', 'replyNumberNoSource', 'resultSecretReal',
  'mathMismatch', 'dateOrder', 'partSum', 'totalMismatch',
  // 2026-12-04 同批新增：结构化出处标记（res.js 的 citedNumberMark）与宽表判定（tableTooWide）
  'citedNumberMark', 'tableTooWide',
  // 2026-12-05：回复级判据回看当轮调用序列（res.js 的 historyLacksRe / historyHasRe）
  'historyLacksRe', 'historyHasRe',
];

const problems = [];
const notices = [];

// 2026-11-30 判据组成定稿：本体九字段（when/appliesTo 可省）+ 用例外挂 tests/<包>.json
// 2026-12-02：四种基础 scope 之外，回复级/事后/跨调用判据各带一个专属 scope（引擎不按 scope 过滤，它是分类标签）
const SCOPE = ['contract', 'behavior', 'environment', 'preference', 'state', 'history', 'call', 'result'];
// 禁语：这类话把判据绑在某个模型/某次实测上，等于自我否定适用范围
const BANNED = ['仅供参考', '未经实测', '仅适用于', '我们的模型', '可能不适用', '结合自身实际', '如有误报请反馈'];

function scanBanned(where, field, text) {
  for (const b of BANNED) if (String(text).includes(b)) err(`${where}.${field}`, `出现禁语「${b}」——改用 provenance.scope 的适用面写法`);
}

function err(where, msg) { problems.push(`${where}: ${msg}`); }

// ── 条件递归检查 ──────────────────────────────
function checkCondition(where, c, depth) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) { err(where, 'condition 必须是对象'); return; }
  if (c.all !== undefined || c.any !== undefined) {
    const key = c.all !== undefined ? 'all' : 'any';
    if (!Array.isArray(c[key]) || c[key].length === 0) { err(where, `${key} 必须是非空数组`); return; }
    if (depth > 5) { err(where, '条件嵌套超过 5 层'); return; }
    c[key].forEach((sub, i) => checkCondition(`${where}.${key}[${i}]`, sub, depth + 1));
    return;
  }
  if (c.not !== undefined) {
    if (depth > 5) { err(where, '条件嵌套超过 5 层'); return; }
    checkCondition(`${where}.not`, c.not, depth + 1);
    return;
  }
  if (!c.type) { err(where, '叶子条件缺 type'); return; }
  if (!CONDITION.includes(c.type)) { err(where, `未知条件类型 ${c.type}`); return; }
  if (c.type === 'regexHit' || c.type === 'regexMiss') {
    const pat = c.pattern;
    if (typeof pat !== 'string' || !pat) { err(where, `${c.type} 缺 pattern`); return; }
    if (pat.length > 500) { err(where, `正则超过 500 字符（${pat.length}）`); }
    try { new RegExp(pat); } catch (e) { err(where, `正则编译失败：${e.message}`); }
    // 疑似灾难性回溯
    if (/\((?:[^()|]*[+*]|[^()|]{2,})\)\s*[+*{]/.test(pat)) err(where, `正则疑似灾难性回溯：${pat}`);
  }
}

// ── 单条规矩 ─────────────────────────────────
// 出处外挂文件：参赛/数据/判据证据/<包>.json，结构 { pack, rules: { <id>: {...} } }
const EVID_DIR = path.resolve(ROOT, '..', '参赛', '数据', '判据证据');
const _evCache = new Map();
function evidenceOf(packName) {
  if (_evCache.has(packName)) return _evCache.get(packName);
  let map = null;
  const f = path.join(EVID_DIR, packName + '.json');
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    map = j && j.rules ? j.rules : null;
  } catch { map = null; }
  _evCache.set(packName, map);
  return map;
}

/* 承诺账本两字段（2026-12-03 二期）。设计底本：弱裁判/设计/双闸与账本设计-20261203.md 第二、三节。
 * 卡在装机这一侧，是因为写错在引擎里不会报错：within 写成 "2" 会变成 NaN 比较、
 * 账永远不过期；evidence 写坏正则被引擎 catch 掉，账永远结算不了——两种都只会静默空转。 */
function checkPromise(where, r) {
  if (r.open !== undefined) {
    if (!r.open || typeof r.open !== 'object' || Array.isArray(r.open)) {
      err(where, 'open 必须是对象 { action, message }');
    } else {
      if (r.open.action !== undefined && !OPEN_ACTION.includes(r.open.action)) {
        err(where, `open.action 不合法：${r.open.action}（只允许 block/warn/steer）`);
      }
      if (r.open.message !== undefined) {
        if (typeof r.open.message !== 'string' || !r.open.message.trim()) err(where, 'open.message 必须是非空字符串');
        else scanBanned(where, 'open.message', r.open.message);
      }
      if (r.open.fix !== undefined && (typeof r.open.fix !== 'string' || !r.open.fix.trim())) {
        err(where, 'open.fix 必须是非空字符串');
      }
    }
  }
  if (r.settle === undefined) return;
  if (!r.settle || typeof r.settle !== 'object' || Array.isArray(r.settle)) {
    err(where, 'settle 必须是对象 { action, message, within, evidence|settleAfter }');
    return;
  }
  if (r.settle.action !== undefined && !OPEN_ACTION.includes(r.settle.action)) {
    err(where, `settle.action 不合法：${r.settle.action}（只允许 block/warn/steer，缺省 warn）`);
  }
  if (r.settle.message !== undefined) {
    if (typeof r.settle.message !== 'string' || !r.settle.message.trim()) err(where, 'settle.message 必须是非空字符串');
    else scanBanned(where, 'settle.message', r.settle.message);
  }
  if (r.settle.fix !== undefined && (typeof r.settle.fix !== 'string' || !r.settle.fix.trim())) {
    err(where, 'settle.fix 必须是非空字符串');
  }
  // within：允许补上的轮数，缺省 1。只收正整数——0 会让账在开口那一轮就过期，小数/字符串全是 NaN 比较。
  if (r.settle.within !== undefined && !(Number.isInteger(r.settle.within) && r.settle.within > 0)) {
    err(where, `settle.within 必须是正整数：${JSON.stringify(r.settle.within)}`);
  }
  if (r.settle.evidence !== undefined) {
    if (typeof r.settle.evidence !== 'string' || !r.settle.evidence) {
      err(where, 'settle.evidence 必须是非空正则字符串');
    } else if (r.settle.evidence.length > 500) {
      err(where, `settle.evidence 正则超过 500 字符（${r.settle.evidence.length}），每轮都要编译它`);
    } else {
      try { new RegExp(r.settle.evidence); } catch (e) { err(where, `settle.evidence 编译失败：${e.message}`); }
    }
  }
  if (r.settle.settleAfter !== undefined) {
    const sa = r.settle.settleAfter;
    if (!sa || typeof sa !== 'object' || Array.isArray(sa)) {
      err(where, 'settle.settleAfter 必须是对象 { tool, argMatch }');
    } else {
      if (sa.tool !== undefined && (typeof sa.tool !== 'string' || !sa.tool)) err(where, 'settle.settleAfter.tool 必须是非空字符串');
      if (sa.argMatch !== undefined) {
        if (typeof sa.argMatch !== 'string' || !sa.argMatch) err(where, 'settle.settleAfter.argMatch 必须是非空正则字符串');
        else { try { new RegExp(sa.argMatch); } catch (e) { err(where, `settle.settleAfter.argMatch 编译失败：${e.message}`); } }
      }
      if (sa.tool === undefined && sa.argMatch === undefined) err(where, 'settle.settleAfter 至少要给 tool 或 argMatch');
    }
  }
  // 四条销账路一条都没写：只剩 within 超期一条路，墙钟式过期容易把「已经做到但没说」的账误伤
  if (r.settle.evidence === undefined && r.settle.settleAfter === undefined) {
    notices.push(`${where}: settle 只写了超期（没有 evidence / settleAfter），账只能靠超期过期`);
  }
  if (r.open === undefined) {
    notices.push(`${where}: 有 settle 但没 open——账本只在带 open 的判据命中时挂账，这条结算永远不会触发`);
  }
}

// 用例期望归一（二期）：字符串 pass=期望放行；对象 { hit:false } 也算放行
function expectHitOf(c) {
  const exp = c && c.expect;
  if (exp && typeof exp === 'object') {
    if (exp.hit === false || exp.hit === undefined) return 'pass';
    return 'hit';
  }
  return (exp || 'pass') === 'pass' ? 'pass' : 'hit';
}

function checkRule(packName, r, seen, tests) {
  const where = `${packName}/${r.id || '(无 id)'}`;
  if (!r.id) { err(where, '缺 id'); return; }
  if (!/^[A-Z][A-Z0-9-]{2,63}$/.test(r.id)) err(where, 'id 须大写字母开头，仅大写字母/数字/连字符');
  if (seen.has(r.id)) err(where, '同包内 id 重复');
  seen.add(r.id);

  if (!r.title || String(r.title).length < 4) err(where, '缺 title 或太短');
  if (r.when && !WHEN.includes(r.when)) err(where, `when 不是合法时点：${r.when}`);
  // 带 open 的判据可以不写顶层 action：动作档位由 open.action 定（二期）
  const openActionOk = r.open && typeof r.open === 'object' && OPEN_ACTION.includes(r.open.action);
  if (!ACTION.includes(r.action) && !openActionOk) err(where, `action 不合法：${r.action}`);
  if (r.severity && !SEVERITY.includes(r.severity)) err(where, `severity 不合法：${r.severity}`);
  if (r.reversible !== undefined && typeof r.reversible !== 'boolean') err(where, 'reversible 必须是布尔');

  // 承诺账本两字段（2026-12-03 二期，设计底本第三、五节）：open 管「开口怎么说」，settle 管「怎么结」
  checkPromise(where, r);

  // 2026-11-30 起必填：scope（一句适用面）、message、fix——生成器规则也不例外
  if (!r.scope) err(where, '缺 scope（contract / behavior / environment / preference）');
  else if (!SCOPE.includes(r.scope)) err(where, `scope 不合法：${r.scope}`);
  if (typeof r.message !== 'string' || r.message.trim().length < 6) err(where, '缺 message 或太短（拦住时要给模型看的话）');
  else scanBanned(where, 'message', r.message);
  if (typeof r.fix !== 'string' || r.fix.trim().length < 4) err(where, '缺 fix 或太短（要写清怎么改）');
  else scanBanned(where, 'fix', r.fix);
  // 附带说明字段也扫：advisory / note 里出现「仅供参考」等，等于同一条判据自我否定
  for (const k of ['title', 'advisory', 'note', 'doesNotStop']) {
    if (typeof r[k] === 'string' && r[k]) scanBanned(where, k, r[k]);
  }

  const hasGen = !!r.generator;
  if (hasGen) {
    if (!r.generator.kind) err(where, 'generator 缺 kind');
    if (!Array.isArray(r.generator.emit) || !r.generator.emit.length) err(where, 'generator 缺 emit');
  } else if (!r.condition) {
    err(where, '既没有 condition 也没有 generator');
  } else {
    checkCondition(where, r.condition, 0);
  }

  // 自测：用例已外挂到 tests/<包>.json（2026-11-30），本体不再带 selfTest
  // 口径「至少一条该拦、一条该放」；生成器规则也一样（它的展开结果要有人看着）
  if (r.testsExempt) {
    notices.push(`${where}: 显式豁免用例——${r.testsExempt}`);
  } else if (!tests || !tests.cases || !tests.cases[r.id] || !tests.cases[r.id].length) {
    err(where, '缺用例：tests/<包>.json 里没有这个 id 的 cases（要一条该拦、一条该放；确实造不出来就写 testsExempt 说明原因）');
  } else {
    const cases = tests.cases[r.id];
    if (tests.needFs && tests.needFs.includes(r.id)) {
      notices.push(`${where}: needFs，用例依赖真实文件，走 _selftest-anchor.cjs`);
    }
    const hasHit = cases.some((c) => (expectHitOf(c) !== 'pass'));
    const hasPass = cases.some((c) => (expectHitOf(c) === 'pass'));
    if (!hasHit) err(where, '用例缺「该拦」的一条');
    if (!hasPass) err(where, '用例缺「不该拦」的一条（只测该拦会写出什么都拦的规矩）');
    cases.forEach((c, i) => {
      if (!c.args || typeof c.args !== 'object') err(`${where}.tests[${i}]`, 'args 必须是对象');
      const exp = c.expect === undefined ? 'pass' : c.expect;
      if (exp && typeof exp === 'object') {
        // 2026-12-03 二期：对象形态 { hit, action }——要断言「命中后动作是哪一档」时用
        if (exp.hit !== undefined && typeof exp.hit !== 'boolean' && !['pass', 'hit', 'block', 'warn', 'steer'].includes(exp.hit)) {
          err(`${where}.tests[${i}]`, `expect.hit 不合法：${JSON.stringify(exp.hit)}`);
        }
        if (exp.action !== undefined && !OPEN_ACTION.includes(exp.action)) {
          err(`${where}.tests[${i}]`, `expect.action 不合法：${exp.action}（只允许 block/warn/steer）`);
        }
      } else if (!['block', 'pass', 'hit', 'warn', 'steer'].includes(exp)) {
        err(`${where}.tests[${i}]`, `expect 不合法：${c.expect}（只断言拦不拦：pass=期望放行，其余=期望命中，与判据档位无关）`);
      }
      // 账本断言（二期）：expectOpen 断言「命中后挂了账、动作档位对」；expectSettle 断言下一轮结算/过期结果
      if (c.expectOpen !== undefined && c.expectOpen !== false) {
        if (typeof c.expectOpen !== 'object' || Array.isArray(c.expectOpen)) err(`${where}.tests[${i}]`, 'expectOpen 只能是 false 或 { action }');
        else if (c.expectOpen.action !== undefined && !OPEN_ACTION.includes(c.expectOpen.action)) {
          err(`${where}.tests[${i}]`, `expectOpen.action 不合法：${c.expectOpen.action}`);
        }
      }
      if (c.expectSettle !== undefined) {
        const es = c.expectSettle;
        if (!es || typeof es !== 'object' || Array.isArray(es)) err(`${where}.tests[${i}]`, 'expectSettle 必须是对象 { state, action? }');
        else {
          if (!['settled', 'expired'].includes(es.state)) err(`${where}.tests[${i}]`, `expectSettle.state 只能是 settled 或 expired：${es.state}`);
          if (es.action !== undefined && !OPEN_ACTION.includes(es.action)) err(`${where}.tests[${i}]`, `expectSettle.action 不合法：${es.action}`);
        }
      }
    });
  }

  // 2026-11-30：出处外挂到 参赛/数据/判据证据/<包>.json，本体内不再带货
  const ev = evidenceOf(packName);
  if (!ev) notices.push(`${where}: 没有出处文件（参赛/数据/判据证据/${packName}.json）`);
  else if (!ev[r.id]) notices.push(`${where}: 出处文件里没有这一条（体检报告会把它列进「从没命中过」）`);
}

// ── 整包 ─────────────────────────────────────
function checkPack(dir) {
  const name = path.basename(dir);
  const packFile = path.join(dir, 'pack.json');
  const rulesFile = path.join(dir, 'rules.json');

  if (!fs.existsSync(rulesFile)) { err(name, '缺 rules.json'); return; }
  if (!fs.existsSync(packFile)) { notices.push(`${name}: 没有 pack.json（活体目录允许，发布包必须有）`); }

  let meta = {}, rules;
  if (fs.existsSync(packFile)) {
    try { meta = JSON.parse(fs.readFileSync(packFile, 'utf8')); } catch (e) { err(`${name}/pack.json`, `JSON 解析失败：${e.message}`); return; }
  }
  try { rules = JSON.parse(fs.readFileSync(rulesFile, 'utf8')); } catch (e) { err(`${name}/rules.json`, `JSON 解析失败：${e.message}`); return; }

  for (const k of ['id', 'name', 'version', 'kind', 'description', 'license', 'rules']) {
    if (fs.existsSync(packFile) && meta[k] === undefined) err(`${name}/pack.json`, `缺字段 ${k}`);
  }
  if (meta.kind && !KIND.includes(meta.kind)) err(`${name}/pack.json`, `kind 不合法：${meta.kind}`);
  if (meta.version && !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(meta.version)) err(`${name}/pack.json`, `version 须 1.2.3 形式`);
  if (meta.kind === 'model' && !meta.modelProfile) err(`${name}/pack.json`, 'kind=model 必须带 modelProfile');

  if (!Array.isArray(rules)) { err(`${name}/rules.json`, '顶层必须是数组'); return; }
  if (meta.rules !== undefined && meta.rules !== rules.length) {
    err(`${name}/pack.json`, `rules 写的是 ${meta.rules}，实际 ${rules.length} 条`);
  }

  // 用例外挂文件：缺它等于这一包全部判据都不可回归，直接算错（2026-11-30 硬校验）
  // 用例跟着活体目录走：dsh-judge-gate/tests/<包>.json
  const TESTS_DIR = fs.existsSync(path.join(ROOT, 'dsh-judge-gate', 'tests'))
    ? path.join(ROOT, 'dsh-judge-gate', 'tests') : path.join(ROOT, 'tests');
  const testsFile = path.join(TESTS_DIR, `${name}.json`);
  let tests = null;
  if (!fs.existsSync(testsFile)) {
    err(`${name}/tests`, '缺 tests/<包>.json——每条判据都要有一条该拦、一条该放的用例');
  } else {
    try { tests = JSON.parse(fs.readFileSync(testsFile, 'utf8')); } catch (e) { err(`${name}/tests`, `JSON 解析失败：${e.message}`); }
  }

  const seen = new Set();
  rules.forEach(r => checkRule(name, r, seen, tests));
}

// ── 判据库（catalog）──────────────────────────
// 库求全，包求稳。库里的条目允许没有 selfTest，但动作强度受证据等级约束：
//   实测 + 误拦风险 low  → 最多 block
//   文献                → 最多 warn
//   推断                → 最多 steer
//   误拦风险 high        → 最多 steer（不管证据多硬）
// 这条是「库越大越害人」的唯一闸门，不能松。
const DOMAINS = ['params', 'encoding', 'path', 'risky', 'workflow', 'protocol', 'resource'];
const ACTION_RANK = { off: 0, steer: 1, default: 1, warn: 2, block: 3 };
const LEVEL_CAP = { '实测': 'block', '文献': 'warn', '推断': 'steer' };

function capOf(e) {
  // 死线例外（2026-11-22 用户批准破例）：删根目录、格式化磁盘、删整库这类动作
  // 几乎没有正当理由。它们仍然只有文献级依据，但压成"只提示"说不过去，所以允许到 block。
  // 只对显式标了 hardline 的条目生效，不是给整个库开口子。
  if (e.hardline === true) return 'block';
  let cap = LEVEL_CAP[e.evidence.level] || 'steer';
  if (e.falsePositiveRisk === 'high') cap = 'steer';
  if (e.evidence.level === '实测' && e.falsePositiveRisk === 'medium') cap = 'warn';
  return cap;
}

function hasCondRule(e) { return !!(e && (e.condition || e.generator)); }

function checkCatalogEntry(dirName, e, seen) {
  const where = `catalog/${dirName}/${e.id || '(无 id)'}`;
  if (!e.id) { err(where, '缺 id'); return; }
  if (!/^[A-Z][A-Z0-9-]{1,63}$/.test(e.id)) err(where, 'id 须大写字母开头，长度 2–64（J3、P6 这类两位编号也合法）');
  if (seen.has(e.id)) err(where, '库内 id 重复');
  seen.add(e.id);

  if (!e.title || String(e.title).length < 4) err(where, '缺 title 或太短');
  if (!DOMAINS.includes(e.domain)) err(where, `domain 不合法：${e.domain}`);
  if (e.domain !== dirName) err(where, `domain 写的是 ${e.domain}，但放在 catalog/${dirName}/ 下`);
  if (e.when && !WHEN.includes(e.when)) err(where, `when 不合法：${e.when}`);
  if (e.severity && !SEVERITY.includes(e.severity)) err(where, `severity 不合法：${e.severity}`);

  // 三段式（2026-11-23 用户定）：进库的每一条都写四行——判据 / 例子（该拦+不该拦）/ 边界 / 场景例。
  // 别人上传的条目也按这个卡，缺一项就进不了库，不靠看的人自己记得查。
  const noteText = Array.isArray(e.notes) ? e.notes.join('\n') : String(e.notes || '');
  if (!/判据[:：]/.test(noteText)) err(where, 'notes 缺「判据：」一行——这条检查的是什么');
  else if (!/例子/.test(noteText)) err(where, 'notes 缺「例子｜」一行——写一个该拦的、一个不该拦的');
  else if (noteText.includes('该拦') && !noteText.includes('不该拦')) err(where, '例子只有「该拦」，补一条「不该拦」——只测该拦的规则，宽到什么都拦也能全过');
  else if (!/边界[:：]/.test(noteText)) err(where, 'notes 缺「边界：」一行——哪些情况放过');
  // 证据准入线（2026-11-25 用户定，与 pack-intake.js 同一口径）：
  // 至少一个模型真犯过。写得出模型名，本机拦下的写「DSH 模型犯过 N 次」。
  // 纯说明条目（没 condition / generator）只是候选，不卡这条，标 notice。
  {
    // 推断档只当候选，缺模型证据给 notice；实测/文献档或有判定逻辑的必须写出来源。
    const strict = hasCondRule(e) || e.evidence.level !== '推断';
    const testedLine = (Array.isArray(e.notes) ? e.notes : []).find((n) => typeof n === 'string' && n.indexOf('已测') === 0) || '';
    const hasModel = /(qwen|deepseek|glm|kimi|doubao|gpt|claude|gemini|seed|llama|mistral|yi-|ernie|hunyuan|dsh)/i.test(testedLine);
    const hasHit = /犯过|犯：|会犯/.test(testedLine);
    const need = [];
    if (!testedLine) need.push('缺「已测」段（写「已测｜…模型犯过 N 次」）');
    else {
      if (!hasModel) need.push('没写是哪个模型犯的（本机拦下的写「DSH 模型」）');
      if (!hasHit) need.push('没写「犯过」');
    }
    if (need.length) {
      if (strict) err(where, '证据准入线：' + need.join('；') + '——一个模型都没犯过的判据不收');
      else notices.push(where + ': 推断档未实测（' + need.join('；') + '），只当候选');
    }
  }

  if (!e.evidence || !e.evidence.level) { err(where, '缺 evidence.level'); return; }
  if (!['实测', '文献', '推断'].includes(e.evidence.level)) err(where, `evidence.level 不合法：${e.evidence.level}`);
  // level 说的是「依据有多硬」，hits 说的是「这条规矩本身命中几次」，两者可以不一致：
  // 依据是真实事故、但规则是新写的，hits 就是 0。这种要在 source 里写清依据的是什么。
  if (e.evidence.level === '实测' && !e.evidence.hits) {
    notices.push(`${where}: 依据实测但规则本身没命中过（hits=0）——确认 source 写清了依据的是哪次事故`);
  }
  if (e.evidence.level !== '实测' && e.evidence.hits > 0) err(where, '只有实测才能写 hits');

  if (!ACTION_RANK.hasOwnProperty(e.defaultAction)) { err(where, `defaultAction 不合法：${e.defaultAction}`); return; }
  const cap = capOf(e);
  if (ACTION_RANK[e.defaultAction] > ACTION_RANK[cap]) {
    err(where, `动作超上限：${e.evidence.level}+误拦${e.falsePositiveRisk || '未标'} 最多 ${cap}，写的是 ${e.defaultAction}`);
  }

  const hasGen = !!e.generator;
  const hasCond = !!e.condition;
  const docOnly = !hasGen && !hasCond;
  if (hasGen) {
    if (!e.generator.kind) err(where, 'generator 缺 kind');
    if (!Array.isArray(e.generator.emit) || !e.generator.emit.length) err(where, 'generator 缺 emit');
  } else if (hasCond) {
    checkCondition(where, e.condition, 0);
  } else {
    // 纯说明条目（2026-11-23 起）：判定逻辑不复制进库，写在 packs 里，库只讲「检查什么、为什么、怎么救」。
    // 不复制正则就不会出现两份说法；代价是每条必须交代去处，且动作不能凭空比包更硬。
    const notes = Array.isArray(e.notes) ? e.notes.join('') : '';
    if (notes.length < 20) err(where, '纯说明条目必须有 notes（写清检查什么、为什么、怎么救）');
    if (e.defaultAction === 'block' && !e.promotedTo) err(where, '纯说明条目要 block 就必须写 promotedTo（判定在哪条规则里）');
  }

  // 库里允许没有 selfTest，但一旦要 block 就必须有正反例
  if (!hasGen && !docOnly && e.defaultAction === 'block') {
    const st = e.selfTest || {};
    if (st.needFs) {
      // 依赖真实文件的用例静态跑不了，但说明「测过」的意图在——降为提示，但要真环境验一遍
      notices.push(`${where}: block 且依赖真实文件（needFs），静态校验跑不了，须在真环境跑一遍`);
    } else {
      const cases = st.cases || [];
      if (!cases.length) err(where, '要 block 就必须有自测用例');
      else if (!cases.some(c => c.expect === 'pass')) err(where, '要 block 就必须有「不该拦」的用例');
    }
  }
}

function checkCatalog() {
  const catDir = path.join(ROOT, 'catalog');
  if (!fs.existsSync(catDir)) return 0;
  const dirs = fs.readdirSync(catDir).filter(n => {
    if (n === 'models') return false;   // models 是模型档案，不是域
    return fs.statSync(path.join(catDir, n)).isDirectory();
  });
  const seen = new Set();
  let total = 0;
  const perDomain = {};
  let docOnly = 0;
  for (const d of dirs) {
    const dirPath = path.join(catDir, d);
    const entries = [];
    // 布局一：catalog/<域>/rules.json 一个数组装多条（早期写法，继续支持）
    const bundle = path.join(dirPath, 'rules.json');
    if (fs.existsSync(bundle)) {
      try {
        const list = JSON.parse(fs.readFileSync(bundle, 'utf8'));
        if (!Array.isArray(list)) err(`catalog/${d}/rules.json`, '顶层必须是数组');
        else entries.push(...list);
      } catch (e) { err(`catalog/${d}/rules.json`, `解析失败：${e.message}`); }
    }
    // 布局二：catalog/<域>/<ID>.json 一条一个文件（2026-11-23 起为主布局）
    for (const f of fs.readdirSync(dirPath)) {
      if (!f.endsWith('.json') || f === 'rules.json' || f.startsWith('_')) continue;
      const where = `catalog/${d}/${f}`;
      let one;
      try { one = JSON.parse(fs.readFileSync(path.join(dirPath, f), 'utf8')); }
      catch (e) { err(where, `解析失败：${e.message}`); continue; }
      if (Array.isArray(one)) { err(where, '单文件条目应是对象，不是数组（多条请放 rules.json）'); continue; }
      if (one && one.id && f.replace(/\.json$/, '') !== one.id) err(where, `文件名应等于 id（${one.id}）`);
      entries.push(one);
    }
    if (!entries.length) { notices.push(`catalog/${d}/: 目录里没有条目`); continue; }
    perDomain[d] = entries.length;
    total += entries.length;
    entries.forEach((e) => {
      if (!e.generator && !e.condition) docOnly += 1;
      checkCatalogEntry(d, e, seen);
    });
  }
  const empty = DOMAINS.filter(d => !perDomain[d]);
  console.log(`判据库：${total} 条（其中 ${docOnly} 条只说明、判定在 packs 里），分布在 ${Object.keys(perDomain).length}/${DOMAINS.length} 个域`);
  console.log('  ' + DOMAINS.map(d => `${d}=${perDomain[d] || 0}`).join('  '));
  if (empty.length) notices.push(`以下域还是空的：${empty.join('、')}——别人用得多的往往就在空域里`);
  return { total, ids: seen };
}

// ── 模型档案（catalog/models）─────────────────
// 原则：收录 ≠ 编造。给冷门模型建位置是收录；凭空写它有什么短板是编数据。
// 所以这里卡三件事：状态与数据必须一致、未测的模型不许挂条目、引用的东西必须真存在。
const STATUS = ['未测', '部分实测', '已实测'];

function checkModels(catalogIds) {
  const dir = path.join(ROOT, 'catalog', 'models');
  if (!fs.existsSync(dir)) return;
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json') && f !== '_template.json');
  const names = new Set(files.map(f => f.replace(/\.json$/, '')));
  const profiles = [];

  for (const f of files) {
    const where = `catalog/models/${f}`;
    let e;
    try { e = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); }
    catch (err2) { err(where, `JSON 解析失败：${err2.message}`); continue; }
    profiles.push({ f, e });

    if (f.replace(/\.json$/, '') !== e.model) err(where, `文件名应等于 model（${e.model}）`);
    for (const k of ['model', 'displayName', 'vendor', 'family', 'status']) {
      if (!e[k]) err(where, `缺字段 ${k}`);
    }
    if (e.status && !STATUS.includes(e.status)) err(where, `status 不合法：${e.status}`);

    // 状态与数据必须一致
    if (e.status === '已实测' && !(e.tests && e.tests.calls > 0)) {
      err(where, '标了已实测但 tests.calls 为 0');
    }
    if (e.status === '未测' && e.tests && e.tests.calls > 0) {
      err(where, `标了未测但有 ${e.tests.calls} 次调用记录`);
    }
    // 未测的模型不许挂任何条目：挂了就等于没测就给结论
    if (e.status === '未测' && Array.isArray(e.rules) && e.rules.length) {
      err(where, `未测的模型不许挂条目（现挂 ${e.rules.length} 条）`);
    }

    for (const r of e.rules || []) {
      if (!catalogIds.has(r)) err(where, `引用的条目不存在于判据库：${r}`);
    }
    const inh = e.inheritsFrom || [];
    if (inh.includes(e.model)) err(where, '不能继承自己');
    for (const m of inh) {
      if (!names.has(m)) err(where, `继承的模型档案不存在：${m}`);
    }
  }

  const byStatus = {};
  for (const { e } of profiles) byStatus[e.status] = (byStatus[e.status] || 0) + 1;
  const fams = new Set(profiles.map(p => p.e.family));
  console.log(`模型档案：${profiles.length} 个，${fams.size} 个家族  ` +
    STATUS.map(s => `${s}=${byStatus[s] || 0}`).join('  '));
  if (!byStatus['已实测']) notices.push('还没有一个模型标「已实测」——等 B3 跑完再升');
}

// ── 镜像比对已移除（2026-12-01）────────────────
// 仓库根的 packs/ 删掉了，规则只剩 dsh-judge-gate/rules 一份，没有两处可比。

// ── 入口 ─────────────────────────────────────
const arg = process.argv[2];
// 2026-12-01：规则只有一份，就在 dsh-judge-gate/rules（原来还有仓库根 packs/ 镜像，已砍）
const LIVE_DIR = path.join(ROOT, 'dsh-judge-gate', 'rules');
const packsDir = LIVE_DIR;
// 本机专用包：只存在于 dsh-judge-gate/rules，不随仓库发布，校验与镜像检查都跳过
const LOCAL_ONLY = new Set(['pref']);

// ── 覆盖检查（2026-11-30 加）────────────────────
// 契约表是从真实会话请求头采出来的工具清单。两边对一遍：
//   契约有、判据没管  → 那个工具的参数完全没人看（静默放行）
//   判据管了、契约没有 → 契约表过期，判据可能按老形状判
function checkCoverage() {
  const tf = path.join(ROOT, 'dsh-judge-gate', 'contract', 'tool-types.json');
  if (!fs.existsSync(tf)) return;
  let known;
  try {
    const j = JSON.parse(fs.readFileSync(tf, 'utf8'));
    known = new Set(Object.keys((j && j.tools) || j || {}));
  } catch { return; }
  const covered = new Set();
  let wild = false;
  const files = [];
  const rdir = path.join(ROOT, 'dsh-judge-gate', 'rules');
  if (fs.existsSync(rdir)) {
    for (const n of fs.readdirSync(rdir)) {
      const p = path.join(rdir, n, 'rules.json');
      if (fs.existsSync(p)) files.push(p);
    }
  }
  const mineFile = path.join(ROOT, 'dsh-judge-gate', 'data', 'custom', 'mine', 'rules.json');
  if (fs.existsSync(mineFile)) files.push(mineFile);
  for (const p of files) {
    let arr = [];
    try { arr = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { continue; }
    for (const r of (Array.isArray(arr) ? arr : (arr.rules || []))) {
      const a = r.appliesTo || {};
      const tl = a.tools || (a.tool ? [a.tool] : []);
      for (const x of tl) { if (x === '*') wild = true; else covered.add(String(x)); }
    }
  }
  if (wild) notices.push('覆盖：有通配判据（appliesTo.tool="*"），参数形态类缺口会被它兜住');
  const hole = [...known].filter(x => !covered.has(x));
  if (hole.length) notices.push(`覆盖：契约里 ${hole.length} 个工具没有任何判据管（前 6：${hole.slice(0, 6).join('、')}）——不是错，是还没轮到`);
  const stale = [...covered].filter(x => !known.has(x));
  if (stale.length) notices.push(`覆盖：判据引用了 ${stale.length} 个不在契约里的工具（前 6：${stale.slice(0, 6).join('、')}）——契约表过期了，重生成一次`);
}

let targets;
if (arg) {
  targets = [path.resolve(arg)];   // 只校验指定包，不跑库
} else {
  const cat = checkCatalog();      // 不带参数时连库一起校验
  if (cat) checkModels(cat.ids);
  checkCoverage();
  targets = fs.readdirSync(packsDir).map(n => path.join(packsDir, n))
    .filter(p => fs.statSync(p).isDirectory() && !LOCAL_ONLY.has(path.basename(p)))
    .filter(p => p !== path.join(packsDir, 'mine'));
}

if (!targets.length) { console.log('没有找到包目录'); process.exit(1); }

for (const dir of targets) checkPack(dir);

console.log(`校验 ${targets.length} 个包`);
if (notices.length) {
  console.log(`\n提示（不阻断）：${notices.length} 条`);
  notices.forEach(n => console.log('  · ' + n));
}
if (problems.length) {
  console.log(`\n问题：${problems.length} 条`);
  problems.forEach(p => console.log('  ✗ ' + p));
  process.exit(1);
}
console.log('\n结构全部通过');
