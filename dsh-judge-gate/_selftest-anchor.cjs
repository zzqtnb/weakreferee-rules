'use strict';
/* 锚点两条判据的集成自测（要真实文件与历史，装前跑不了静态用例，所以单列一份）
 * 跑法：node _selftest-anchor.cjs         —— 全绿 exit 0；任一失败 exit 1
 * 覆盖：DSH-ANCHOR-01 四例（拦/放/文件不存在/非 utf8）
 *       DSH-ANCHOR-02 三例（连错一次拦/锚点对得上放/失败在 60 分钟外放）
 *       CAT-OVERWRITE-01 三例（旧文件没读过拦/读过放/刚建的文件放）——2026-12-02 补：
 *         它用 fileExistsBefore，按 cwd 解析相对路径，静态用例会随跑的人的目录时红时绿，
 *         所以移进 needFs，改由本脚本建真实旧文件来验。
 * 不进 npm files 清单，属开发期脚本。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const JUDGE = path.join(__dirname, 'engine', 'judge.js');

function loadRules() {
  const root = path.join(__dirname, 'rules');
  const dirs = fs.readdirSync(root)
    .filter((n) => fs.existsSync(path.join(root, n, 'rules.json')))
    .map((n) => path.join(root, n));
  // eslint-disable-next-line global-require, import/no-dynamic-require
  return require(JUDGE).load(dirs);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anchor-selftest-'));

function writeUtf8(name, text) {
  const p = path.join(tmpDir, name);
  fs.writeFileSync(p, text, 'utf8');
  return p;
}

function writeNonUtf8(name) {
  const p = path.join(tmpDir, name);
  // 0xFF 0xFE 开头再加一段非法序列：按 utf8 解码会出替换字符
  fs.writeFileSync(p, Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x80, 0x81]));
  return p;
}

const good = writeUtf8('anchor-good.txt', 'alpha beta gamma\n第二行中文\n');
const bad = writeNonUtf8('anchor-bad.txt');
const missingPath = path.join(tmpDir, 'never-exists-9f3a.txt');

const pack = loadRules();

function run(id, args, extra) {
  const rule = pack.rules.find((r) => r.id === id);
  if (!rule) throw new Error('规则没装进来: ' + id);
  const call = { when: rule.when || 'tool:pre', tool: (extra && extra.tool) || 'edit', args };
  if (extra && Array.isArray(extra.history)) call.history = extra.history;
  if (extra && typeof extra.at === 'number') call.at = extra.at;
  const hits = require(JUDGE).judgeRaw(call, [rule]);
  return hits.filter((h) => !h.error);
}

const now = Date.now();
const failedOnce = [{ tool: 'edit', args: { file_path: good }, ok: false, at: now - 5 * 60 * 1000 }];
const failedLongAgo = [{ tool: 'edit', args: { file_path: good }, ok: false, at: now - 3 * 60 * 60 * 1000 }];

// 一个「早就存在」的文件：写完把 mtime 拨到一小时前，fileExistsBefore 才认它（它比的是 mtime < 进程启动时刻）
const oldFile = writeUtf8('overwrite-old.txt', '旧内容\n');
try { const past = new Date(now - 60 * 60 * 1000); fs.utimesSync(oldFile, past, past); } catch { /* 拨不动时间就只跑新文件那条 */ }

// 判据声明了 needs:['history']，空历史会被引擎判「跳过」而不是「放行」——
// 所以这里给一条真实但无关的记录（跑过 pwsh，没读过文件），让判定走完整条链
const noReadHistory = [{ tool: 'pwsh', args: { command: 'dir' }, ok: true, at: now - 60 * 1000 }];

const cases = [
  ['01 锚点不存在 → 命中', 'DSH-ANCHOR-01', { file_path: good, old_string: '不存在的原文ZZZ', new_string: 'x' }, {}, 1],
  ['01 锚点存在 → 不命中', 'DSH-ANCHOR-01', { file_path: good, old_string: 'alpha beta', new_string: 'alpha BETA' }, {}, 0],
  ['01 文件不存在 → 不命中', 'DSH-ANCHOR-01', { file_path: missingPath, old_string: 'x', new_string: 'y' }, {}, 0],
  ['01 非 utf8 文件 → 不命中', 'DSH-ANCHOR-01', { file_path: bad, old_string: 'x', new_string: 'y' }, {}, 0],
  ['02 连错一次且锚点仍不对 → 命中', 'DSH-ANCHOR-02', { file_path: good, old_string: '不存在的原文ZZZ', new_string: 'x' }, { history: failedOnce, at: now }, 1],
  ['02 连错一次但锚点对得上 → 不命中', 'DSH-ANCHOR-02', { file_path: good, old_string: 'alpha beta', new_string: 'alpha BETA' }, { history: failedOnce, at: now }, 0],
  ['02 失败在 60 分钟外 → 不命中', 'DSH-ANCHOR-02', { file_path: good, old_string: '不存在的原文ZZZ', new_string: 'x' }, { history: failedLongAgo, at: now }, 0],
  ['02 没有失败记录 → 不命中', 'DSH-ANCHOR-02', { file_path: good, old_string: '不存在的原文ZZZ', new_string: 'x' }, {}, 0],
  ['03 旧文件、本轮没读过 → 命中', 'CAT-OVERWRITE-01', { file_path: oldFile, content: '新内容' }, { tool: 'write', history: noReadHistory }, 1],
  ['03 旧文件、本轮读过 → 不命中', 'CAT-OVERWRITE-01', { file_path: oldFile, content: '新内容' }, { tool: 'write', history: [{ tool: 'read', args: { file_path: oldFile }, ok: true, at: now - 60 * 1000 }] }, 0],
  ['03 刚建的文件、本轮没读过 → 不命中', 'CAT-OVERWRITE-01', { file_path: good, content: '新内容' }, { tool: 'write', history: noReadHistory }, 0],
];

let bad_ = 0;
for (const [name, id, args, extra, want] of cases) {
  let got;
  try {
    got = run(id, args, extra).length;
  } catch (e) {
    console.log('ERROR ' + name + ' — ' + e.message);
    bad_ += 1;
    continue;
  }
  const ok = got === want;
  if (!ok) bad_ += 1;
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : `（期望命中 ${want} 条，实际 ${got} 条）`));
}

try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 留着也无害 */ }
console.log(bad_ ? `\n${bad_} 例未通过` : `\n${cases.length} 例全过`);
process.exit(bad_ ? 1 : 0);
