/**
 * check.cjs — 手动问一句「这次调用会不会被拦」，以及自检零件齐不齐。
 *
 * 用法：
 *   node check.cjs --selfcheck
 *       零件与规则自检：paramcheck 能不能载入、三份契约表在不在、
 *       清单里装了几个包、装了几条、被拒装几条。exit 0 全好 / 1 有问题。
 *
 *   node check.cjs <工具名> key=value [key=value ...]
 *       主判定（paramcheck）与新引擎（规则包）各判一次并排输出。
 *       exit 0 通过 / 1 拦下 / 2 未验（判定不了）。
 *
 *   node check.cjs <工具名> --arg '{"command":"..."}'
 *       参数里带空格、引号、中文时用这个，整段 JSON 传进来更省事。
 *
 *   node check.cjs ... --all-packs
 *       不管清单，按 rules/ 下全部包判一次（改判据的人看全量用）。
 *
 * 它只读、不写日志、不挂 guard：问完就退，跟真闸判的是同一份代码。
 *
 * 2026-12-01 改：装着哪几个包按 data/judges-installed.json 读，跟真闸同口径。
 * 之前这里把 core / windows-powershell / dsh-host 三个目录写死，清单一条都没装时
 * 它照样报「装 48 条」、照样打出 CORE-HTTPS-01——拿它当安装验收，空转和装齐长得
 * 一模一样，等于体温计不管有病没病都显示 37 度。要全量看用 --all-packs。
 */
'use strict';

const path = require('path');
const fs = require('fs');

const SELF_DIR = __dirname;
const LIB = path.join(SELF_DIR, 'lib');
const ENGINE = path.join(SELF_DIR, 'engine');
const RULES = path.join(SELF_DIR, 'rules');
const DATA_DIR = process.env.DSH_JUDGE_DATA || path.join(SELF_DIR, 'data');
if (!process.env.DSH_JUDGE_TOOLS_DIR) process.env.DSH_JUDGE_TOOLS_DIR = LIB;

// 条目级启用名单（2026-11-23 加）：只想判目录里点名的几条时用它。
//   node check.cjs pwsh "command=…" --only J8,J12
//   node check.cjs --selfcheck --skip J9
// 要在 load 之前落进环境变量，load 时才读得到；不写＝全开，老行为不变。
function preArg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/* ── 总开关（2026-12-02）：闸自己死锁时的逃生口。
 * 为什么会死锁：有的判据按「会话历史」判（改过引擎后十几个调用里没出现同步就拦），
 * 而执行同步命令本身也要先过闸，于是整个会话停摆，连 read/grep 都停，重启不解。
 * 用法：
 *   node check.cjs --off     停用（建开关文件；等价于在资源管理器里新建一个空文件）
 *   node check.cjs --on      恢复（删开关文件）
 *   node check.cjs --status  看现在开没开
 * 真闸（index.js）与 paramcheck.js 读的是同一个文件，改完不用重启就生效（下一轮读文件时判断）。
 */
const OFF_FILE = process.env.DSH_JUDGE_OFF_FILE
  || path.join(SELF_DIR, '..', '..', 'GATE-OFF');
{
  const f = process.argv[2];
  if (f === '--off' || f === '--on' || f === '--status') {
    if (f === '--off') {
      fs.writeFileSync(OFF_FILE, '判据闸已停用（' + new Date().toISOString() + '）\n删掉本文件即恢复，或 node check.cjs --on\n');
      console.log('已停用：' + OFF_FILE + '\n恢复：node check.cjs --on');
    } else if (f === '--on') {
      if (fs.existsSync(OFF_FILE)) { fs.unlinkSync(OFF_FILE); console.log('已恢复：删掉了 ' + OFF_FILE); }
      else console.log('本来就是开的（没有 ' + OFF_FILE + '）');
    } else {
      console.log((fs.existsSync(OFF_FILE) ? '已停用' : '在跑') + '：' + OFF_FILE);
    }
    process.exit(0);
  }
}

// 与真闸同口径：开着开关时这条命令也不该判出「会拦」，否则拿它做安装验收会自相矛盾。
if (fs.existsSync(OFF_FILE)) {
  console.log('[已停用] ' + OFF_FILE + '\n真闸此刻不判任何调用；恢复：node check.cjs --on');
  process.exit(0);
}
const onlyArg = preArg('--only');
const skipArg = preArg('--skip');
if (onlyArg) process.env.DSH_JUDGE_ONLY = onlyArg;
if (skipArg) process.env.DSH_JUDGE_SKIP = skipArg;

// rules/ 下所有带 rules.json 的包目录（--all-packs 与自检的「能装哪些」都用它）
function listPackDirs() {
  try {
    return fs.readdirSync(RULES, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(RULES, d.name, 'rules.json')))
      .map((d) => path.join(RULES, d.name))
      .sort();
  } catch { return []; }
}

// 装哪几个包：默认读安装清单，与 index.js 的解析同一套口径。
function resolvePacks() {
  const all = process.argv.includes('--all-packs') || process.env.DSH_JUDGE_ALL_PACKS === '1';
  if (all) {
    const dirs = listPackDirs();
    return { source: 'rules/ 下全部包（--all-packs）', packs: null, dirs, listFile: null, missing: [] };
  }
  let packs = (process.env.DSH_JUDGE_PACKS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const listFile = path.join(DATA_DIR, 'judges-installed.json');
  const hasFile = fs.existsSync(listFile);
  if (!packs.length && hasFile) {
    try {
      const j = JSON.parse(fs.readFileSync(listFile, 'utf8').replace(/^\uFEFF/, ''));
      packs = Array.isArray(j.packs) ? j.packs : [];
    } catch { packs = []; }
  }
  const dirs = [];
  const missing = [];
  for (const p of packs) {
    if (p === 'mine' || p === 'custom') {
      // 自建包不走 rules/，在 data/custom/<名字>/rules.json
      const cr = path.join(DATA_DIR, 'custom');
      try {
        for (const d of fs.readdirSync(cr, { withFileTypes: true })) {
          const fp = path.join(cr, d.name);
          if (d.isDirectory() && fs.existsSync(path.join(fp, 'rules.json'))) dirs.push(fp);
        }
      } catch { /* 还没有自建包 */ }
      continue;
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(p)) { missing.push(p); continue; }
    if (fs.existsSync(path.join(RULES, p, 'rules.json'))) dirs.push(path.join(RULES, p));
    else missing.push(p);
  }
  const source = hasFile ? '安装清单 ' + listFile : '没有安装清单（' + listFile + ' 不存在）';
  return { source, packs, dirs, listFile: hasFile ? listFile : null, missing };
}

function loadMain() {
  const pc = require(path.join(LIB, 'paramcheck.js'));
  if (typeof pc.check !== 'function') throw new Error('lib/paramcheck.js 没有导出 check()');
  return { check: pc.check, checkText: typeof pc.checkText === 'function' ? pc.checkText : null };
}

function loadEngine(resolved) {
  const JE = require(path.join(ENGINE, 'judge.js'));
  const EX = require(path.join(ENGINE, 'expand.js'));
  const rs0 = JE.load(resolved.dirs, JE.ENV);
  const ex = EX.expandAll(rs0.rules, { dir: LIB });
  const pre = ex.rules.filter((r) => (r.when || 'tool:pre') === 'tool:pre');
  return { JE, loaded: rs0.rules.length, rejected: rs0.rejected, expanded: pre.length, pre,
    filtered: rs0.filtered || [], missing: rs0.missing || [], only: rs0.only || [], skip: rs0.skip || [] };
}

function selfcheck() {
  const need = [
    'lib/paramcheck.js',
    'lib/tool-params.json',
    'lib/tool-schema.json',
    'lib/tool-types.json',
    'lib/package.json',
    'engine/package.json',
    'engine/judge.js',
    'engine/expand.js',
  ];
  let bad = 0;
  for (const rel of need) {
    const fp = path.join(SELF_DIR, rel);
    const ok = fs.existsSync(fp);
    if (!ok) bad++;
    console.log((ok ? 'OK   ' : 'MISS ') + rel + (ok ? '  ' + fs.statSync(fp).size + ' B' : ''));
  }
  try {
    const m = loadMain();
    console.log('主判定 paramcheck: 可载入（check' + (m.checkText ? ' + checkText' : '') + '）');
  } catch (e) {
    bad++;
    console.log('主判定 paramcheck: 载入失败 ' + e.message);
  }
  const resolved = resolvePacks();
  const allPacks = listPackDirs().map((d) => path.basename(d));
  console.log('判据来源: ' + resolved.source);
  console.log('能装哪些: ' + (allPacks.length ? allPacks.join('、') + '（共 ' + allPacks.length + ' 个包）' : 'rules/ 下一个包都没有'));
  if (resolved.packs) console.log('清单里装: ' + (resolved.packs.length ? resolved.packs.join('、') : '一个包都没装'));
  if (resolved.missing.length) {
    bad++;
    console.log('  ⚠ 清单里这些包找不到: ' + resolved.missing.join('、'));
  }
  try {
    const e = loadEngine(resolved);
    if (!resolved.dirs.length) {
      console.log('规则包: 空转（清单里一个包都没装，这是正常状态——装什么由使用者决定）');
      console.log('  要看全部包的判定效果: 加 --all-packs');
    } else {
      console.log('规则包: 装 ' + e.loaded + ' 条，展开后 ' + e.expanded + ' 条，拒装 ' + e.rejected.length + ' 条');
    }
    if (e.only.length || e.skip.length) {
      console.log('  名单: ' + (e.only.length ? '只装 ' + e.only.join('、') : '不限')
        + (e.skip.length ? '，排除 ' + e.skip.join('、') : '') + '，没装 ' + e.filtered.length + ' 条');
    }
    if (e.missing.length) {
      bad++;
      console.log('  ⚠ 名单里这些没找到: ' + e.missing.join('、') + '（名字写错了，或者不在包里）');
    }
    for (const r of e.rejected) console.log('  拒装 ' + r.id + ' ← ' + r.errors.join('; '));
  } catch (e) {
    bad++;
    console.log('规则包: 载入失败 ' + e.message);
  }
  console.log(bad ? '自检未过：缺 ' + bad + ' 项' : '自检通过');
  return bad ? 1 : 0;
}

function parseArgs(argv) {
  let tool = '';
  let json = null;
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--arg') { json = argv[++i]; continue; }
    if (a.startsWith('--')) continue;
    if (!tool) { tool = a; continue; }
    const eq = a.indexOf('=');
    if (eq < 0) { args[a] = true; continue; }
    args[a.slice(0, eq)] = a.slice(eq + 1);
  }
  if (json) {
    try { return { tool, args: JSON.parse(json) }; } catch (e) { throw new Error('--arg 不是合法 JSON: ' + e.message); }
  }
  return { tool, args };
}

function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
    console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^\/\*\*/, ''));
    return 0;
  }
  if (argv[0] === '--selfcheck') return selfcheck();

  const { tool, args } = parseArgs(argv);
  if (!tool) { console.log('没给工具名。用法见 node check.cjs --help'); return 2; }

  const out = { tool, args, main: null, engine: null };
  const resolved = resolvePacks();

  // 主判定（真闸用的那份）
  try {
    const m = loadMain();
    const r = m.check(tool, args, false);
    let status = r.status;
    let notes = r.notes || '';
    let judge = 'J3';
    if (status !== '拦下' && m.checkText) {
      const r2 = m.checkText(tool, args);
      if (r2 && r2.notes) {
        notes = notes ? notes + '；' + r2.notes : r2.notes;
        if (r2.status === '拦下') { status = '拦下'; judge = r2.judge || 'J3'; }
      }
    }
    out.main = { status, judge, notes };
  } catch (e) {
    out.main = { status: '错误', judge: '-', notes: e.message };
  }

  // 新引擎（规则包，按清单装载）
  let engineEmpty = false;
  try {
    const e = loadEngine(resolved);
    if (!resolved.dirs.length) {
      engineEmpty = true;
      out.engine = { action: '空转', rules: [] };
    } else {
      const hits = e.JE.judge({ when: 'tool:pre', tool, args }, e.pre);
      const v = e.JE.adjudicate(hits);
      // 2026-12-01：命中按严重度排，决定拦不拦的那条放最前面——原来按装载顺序打，
      // 屏幕上第一条常是只该提示的判据，人照着改也改不对。
      const top = (v && Array.isArray(v.hits) && v.hits.length) ? v.hits : hits;
      const rest = (v && Array.isArray(v.notes)) ? v.notes : [];
      out.engine = {
        action: (v && v.action) || 'pass',
        rules: top.concat(rest).map((h) => (h.ruleId || (h.rule && h.rule.id) || '?') + ':' + (h.action || '?')),
        count: e.expanded,
      };
    }
  } catch (e) {
    out.engine = { action: '错误', rules: [e.message] };
  }

  console.log('工具    : ' + tool);
  console.log('主判定  : ' + out.main.status + (out.main.judge !== 'J3' || out.main.status === '拦下' ? ' [' + out.main.judge + ']' : '') +
    (out.main.notes ? ' ' + out.main.notes : ''));
  if (engineEmpty) {
    console.log('新引擎  : 空转（没装任何判据包，规则一条都没生效；装判据用 tools/judge-packs.cjs add <包名>）');
    console.log('判据来源: ' + resolved.source);
  } else {
    console.log('新引擎  : ' + out.engine.action + (out.engine.rules.length ? ' [' + out.engine.rules.join(' ') + ']' : ''));
    console.log('判据来源: ' + resolved.source + '｜本次装载 ' + (out.engine.count || 0) + ' 条');
    const a0 = out.main.status === '拦下';
    const b0 = out.engine.action === 'block';
    console.log('一致    : ' + (a0 === b0 ? '是（都' + (a0 ? '拦' : '放') + '）' : '否（主判定' + (a0 ? '拦' : '放') + '、新引擎' + (b0 ? '拦' : '放') + '）'));
  }

  const a = out.main.status === '拦下';
  const b = out.engine.action === 'block';
  if (a || b) return 1;
  return out.main.status === '未验' ? 2 : 0;
}

process.exit(main());
