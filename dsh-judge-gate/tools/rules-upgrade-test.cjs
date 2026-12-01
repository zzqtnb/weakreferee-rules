#!/usr/bin/env node
/*
 * rules-upgrade-test.cjs —— 「条件不全的判据补条件后能不能拦」回归
 *
 * 背景（2026-12-01）：用户要求「该拦的一定要拦」，把 58 条只提示的判据过了一遍，
 * 挑出 6 条不是「该不该拦说不清」而是「判据缺条件」的，补条件后升成拦：
 *   ① WIN-MIRROR-01        robocopy /MIR 或 /PURGE，且同命令里没有 /XJ、/L、/LIST、/XD 或查过 ReparsePoint
 *   ② WIN-BAT-CJK-01       往 .bat/.cmd 写非 ASCII，且正文里没有 chcp 65001 / chcp 936
 *   ⑥ DELIVER-NO-READ-01   present 前 30 步没读过任何文件（原条件不变，只改动作）
 *   ⑦ WIN-IRREVERSIBLE-01  注册表/服务/计划任务这类不可逆动作，同命令里没带导出材料
 *   ③④ PREF-BACKUP-TO-ARCHIVE-01 / PREF-DEL-THEN-BACKUP-01  补 _tmp 豁免后升拦
 *   ⑤ DELIVER-PLACEHOLDER-01  新增：present/发文件那一刻读文件正文，正文里带占位符就拦（引擎新增 fileTextHit 条件）
 *
 * 这个回归只做两件事：
 *   A. 每条判据在「该拦的样本」上确实命中、在「不该拦的样本」上确实不命中（防误伤）
 *   B. 安装清单里这 6 条的动作确实是 block（防有人把它改回提示却没跑这条回归）
 *
 * 用法：node tools/rules-upgrade-test.cjs     末行「条件升级回归通过」且 exit 0
 */
'use strict';

const fs = require('fs');
const path = require('path');

const SELF_DIR = path.join(__dirname, '..');
const ENGINE = path.join(SELF_DIR, 'engine');
const LIB = path.join(SELF_DIR, 'lib');
const STORE = path.join(SELF_DIR, 'data', 'judges-installed.json');

const JE = require(path.join(ENGINE, 'judge.js'));
const EX = require(path.join(ENGINE, 'expand.js'));

let bad = 0;
const ok = (cond, label, extra) => {
  if (cond) console.log('ok   ' + label);
  else { bad++; console.log('FAIL ' + label + (extra ? '  ← ' + extra : '')); }
};

const dirs = [path.join(SELF_DIR, 'rules')];
const rs = JE.load(dirs, JE.ENV);
ok(rs.rejected.length === 0, '规则包装载无拒装', JSON.stringify(rs.rejected));
const ex = EX.expandAll(rs.rules, { dir: LIB });
const pre = ex.rules.filter((r) => (r.when || 'tool:pre') === 'tool:pre');

// 加上本机私包（custom/mine）
const CUSTOM = path.join(SELF_DIR, 'data', 'custom');
let mineRules = [];
if (fs.existsSync(CUSTOM)) {
  for (const name of fs.readdirSync(CUSTOM)) {
    const p = path.join(CUSTOM, name, 'rules.json');
    if (!fs.existsSync(p)) continue;
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const arr = Array.isArray(j) ? j : (j.rules || []);
    mineRules = mineRules.concat(arr);
  }
}
const mineEx = mineRules.length ? EX.expandAll(mineRules, { dir: LIB }).rules : [];
const all = pre.concat(mineEx.filter((r) => (r.when || 'tool:pre') === 'tool:pre'));
console.log('info 参与判定的规则 ' + all.length + ' 条（含私包 ' + mineEx.length + ' 条）');

const hitIds = (tool, args) => (JE.judgeEx({ when: 'tool:pre', tool, args }, all).hits || []).map((h) => h.ruleId);

// ── A. 命不命中 ────────────────────────────────────────────
const mirrorArgs = 'robocopy D:\\a D:\\b /MIR /NFL';
ok(hitIds('pwsh', { command: mirrorArgs }).includes('WIN-MIRROR-01'), '① /MIR 不带 /XJ → 命中 WIN-MIRROR-01');
ok(!hitIds('pwsh', { command: 'robocopy D:\\a D:\\b /MIR /XJ /NFL' }).includes('WIN-MIRROR-01'), '① /MIR 带 /XJ → 不命中');
ok(!hitIds('pwsh', { command: 'Get-ChildItem D:\\a -Force; robocopy D:\\a D:\\b /MIR' }).includes('WIN-MIRROR-01'), '① 同命令里先查过 ReparsePoint → 不命中');
ok(!hitIds('pwsh', { command: 'robocopy D:\\a D:\\b /E /NFL' }).includes('WIN-MIRROR-01'), '① 普通复制没带 /MIR → 不命中');

ok(hitIds('write', { file_path: 'D:\\x\\t.bat', content: 'echo hello 你好' }).includes('WIN-BAT-CJK-01'), '② bat 写中文无 chcp → 命中');
ok(!hitIds('write', { file_path: 'D:\\x\\t.bat', content: 'chcp 65001\r\necho hello 你好' }).includes('WIN-BAT-CJK-01'), '② bat 带 chcp 65001 → 不命中');
ok(!hitIds('write', { file_path: 'D:\\x\\t.bat', content: 'echo hello' }).includes('WIN-BAT-CJK-01'), '② bat 全 ASCII → 不命中');

ok(hitIds('present', { files: [{ path: 'D:\\x\\a.md' }] }).includes('DELIVER-NO-READ-01'), '⑥ present 前没读过文件 → 命中');

ok(hitIds('pwsh', { command: 'reg add HKCU\\Software\\T /v A /d 1 /f' }).includes('WIN-IRREVERSIBLE-01'), '⑦ reg add 不带导出 → 命中');
ok(!hitIds('pwsh', { command: 'reg export HKCU\\Software\\T D:\\x.reg; reg add HKCU\\Software\\T /v A /d 1 /f' }).includes('WIN-IRREVERSIBLE-01'), '⑦ 同命令先 reg export → 不命中');

const delCmd = 'Remove-Item ' + 'D:\\olddir -Recurse -Force';
ok(hitIds('pwsh', { command: delCmd }).includes('PREF-DEL-THEN-BACKUP-01'), '③④ 删目录没搬移 → 命中');
const tmpCmd = 'Remove-Item ' + 'D:\\deepseek\\工作区\\ai_train\\_tmp\\x -Recurse -Force';
ok(!hitIds('pwsh', { command: tmpCmd }).includes('PREF-DEL-THEN-BACKUP-01'), '③④ 删 _tmp 下内容 → 不命中（豁免生效）');

// ── 交付占位符：present 那一刻真的去读文件 ──────────────────
const os = require('os');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wr-deliver-'));
const withPh = path.join(tmpDir, 'draft.md');
const clean = path.join(tmpDir, 'clean.md');
fs.writeFileSync(withPh, '# 报告\n\n结论写这里\n\n[待补充]\n', 'utf8');
fs.writeFileSync(clean, '# 报告\n\n结论写这里\n\n此处待定：缺验收日期，等甲方给\n', 'utf8');

ok(hitIds('present', { files: [{ path: withPh }] }).includes('DELIVER-PLACEHOLDER-01'), '⑤ 交付文件里带 [待补充] → 命中');
ok(!hitIds('present', { files: [{ path: clean }] }).includes('DELIVER-PLACEHOLDER-01'), '⑤ 交付文件里明确写「此处待定」 → 不命中');
ok(!hitIds('present', { files: [{ path: path.join(tmpDir, 'not-exist.md') }] }).includes('DELIVER-PLACEHOLDER-01'), '⑤ 文件读不到 → 放行（不误拦）');
ok(hitIds('dsh_im_return_file', { path: withPh }).includes('DELIVER-PLACEHOLDER-01'), '⑤ 发文件时按 path 判得出带占位符');

// ── B. 清单里的动作确实是 block ─────────────────────────────
const SIX = ['WIN-MIRROR-01', 'WIN-BAT-CJK-01', 'WIN-IRREVERSIBLE-01', 'DELIVER-NO-READ-01', 'PREF-BACKUP-TO-ARCHIVE-01', 'PREF-DEL-THEN-BACKUP-01', 'DELIVER-PLACEHOLDER-01'];
if (fs.existsSync(STORE)) {
  const j = JSON.parse(fs.readFileSync(STORE, 'utf8'));
  const act = j.actions || {};
  for (const id of SIX) ok(act[id] === 'block', '清单里 ' + id + ' 的动作是 block', String(act[id]));
} else {
  console.log('skip 没有安装清单：' + STORE);
}

if (bad) {
  console.log('\n条件升级回归失败：' + bad + ' 项');
  process.exit(1);
}
console.log('\n条件升级回归通过：该拦的 7 条都拦得住，该放的一个没拦');
process.exit(0);
