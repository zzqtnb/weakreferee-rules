#!/usr/bin/env node
/**
 * sync-profile.cjs —— 把源码树里的引擎/判据/用例同步进宿主 profile 的那份副本。
 *
 * 为什么要有这个脚本（2026-12-02）：宿主编译器只加载
 *   %DSH_HOME%\profiles\desktop\node_modules\dsh-judge-gate\
 * 而人改的是
 *   <你的仓库>\dsh-judge-gate\
 * 两边是两份文件，改了源码树不同步，重启也白搭——12-02 凌晨 CORE-TIMEOUT-RANGE-01
 * 明明写好了却判不出来，就是因为副本还停在 12-01 的 65KB 旧版。
 * 原来那步靠 judge-sync.ps1，脚本后来丢了，只剩回收站里一份副本。
 *
 * 用法：
 *   node tools/sync-profile.cjs            同步（默认目标 = %DSH_HOME%\profiles\desktop\node_modules\dsh-judge-gate）
 *   node tools/sync-profile.cjs --check    只比对，有差异 exit 1
 *   node tools/sync-profile.cjs --dry      列出将要复制的文件，不落盘
 *   node tools/sync-profile.cjs -d <目录>  指定目标
 *
 * 退出码：0 = 一致（或同步成功）；1 = 仍有差异 / 同步失败；2 = 目标不存在
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SRC = path.resolve(__dirname, '..');
const SUBDIRS = ['engine', 'rules', 'tests', 'contract', 'lib', 'tools'];
const EXT = new Set(['.js', '.cjs', '.mjs', '.json']);
// 这些不进宿主：历史本子、账本、备份、依赖
const SKIP_DIRS = new Set(['node_modules', 'data', '.git', '回收站', '_backup', 'tmp']);

function arg(name, hasValue) {
  const i = process.argv.indexOf(name);
  // 不带值开关：没找到必须是 false —— 写成 true 会让 --dry/--check 恒定生效，
  // 于是「同步」这条路径一次都没跑过（2026-12-02 首次真同步时踩到，工具里最贵的坑）
  if (i < 0) return hasValue ? null : false;
  return hasValue ? (process.argv[i + 1] || null) : true;
}

const dry = Boolean(arg('--dry'));
const checkOnly = Boolean(arg('--check'));
const targetArg = arg('-d', true) || arg('--dest', true);
const dest = targetArg
  ? path.resolve(targetArg)
  : (process.env.DSH_HOME
    ? path.join(process.env.DSH_HOME, 'profiles', 'desktop', 'node_modules', 'dsh-judge-gate')
    : null);

// 不猜路径：别人机器上的 DSH_HOME 位置与本机不同，
// 猜错了会把文件同步到一个空目录里，还回来一句「同步成功」。（2026-12-02 发布前改）
if (!dest) {
  console.error('没设 DSH_HOME：同步目标不确定。两种用法——');
  console.error('  1) set DSH_HOME=<你的 DSH 家目录>，再跑本脚本');
  console.error('  2) 直接指目标：node tools/sync-profile.cjs -d <宿主副本目录>');
  process.exit(2);
}

if (!fs.existsSync(dest)) {
  console.error('目标不存在：' + dest);
  process.exit(2);
}

function walk(dir, out) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      walk(path.join(dir, e.name), out);
    } else if (e.isFile() && EXT.has(path.extname(e.name).toLowerCase())) {
      out.push(path.join(dir, e.name));
    }
  }
  return out;
}

function sha(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

const files = [];
for (const sub of SUBDIRS) {
  const full = path.join(SRC, sub);
  if (fs.existsSync(full)) walk(full, files);
}
// 顶层脚本（index.js / client.js / check.cjs / mcp-server.cjs / _selftest-*.cjs）全带：
// 原来只带 index.js + package.json，副本里的 client.js 与自测脚本一直停在旧版——
// 2026-12-02 实测两边自测跑出 327 vs 341，用例明明一致、差的是脚本本身。
for (const e of fs.readdirSync(SRC, { withFileTypes: true })) {
  if (!e.isFile()) continue;
  const ext = path.extname(e.name).toLowerCase();
  if (!EXT.has(ext)) continue;
  if (/\.bak/i.test(e.name)) continue;
  files.push(path.join(SRC, e.name));
}

// 2026-12-04：本机偏好包（data\custom\<包>\rules.json，如 mine 的 25 条）不在 SUBDIRS 里，
// 以前靠手拷，漏一次就等于这些判据从来没生效过。这里显式带上。
try {
  const custom = path.join(SRC, 'data', 'custom');
  if (fs.existsSync(custom)) walk(custom, files);
} catch { /* 没有自定义包就跳过 */ }

// 2026-12-05：静默结账名单（data\settle-rules.json）同样不在 SUBDIRS 里，data 目录整体不参与同步，
// 结果源树写了「这几条只记账不吭声」，宿主那边还是空名单——判据照旧在对话里响，而且没人发现。
// 和 custom 一样显式带上。
try {
  const settle = path.join(SRC, 'data', 'settle-rules.json');
  if (fs.existsSync(settle)) files.push(settle);
} catch { /* 没有就跳过 */ }

let same = 0;
const diff = [];
for (const srcFile of files) {
  const rel = path.relative(SRC, srcFile);
  const dstFile = path.join(dest, rel);
  if (fs.existsSync(dstFile) && sha(srcFile) === sha(dstFile)) { same += 1; continue; }
  diff.push({ rel, srcFile, dstFile });
}

// 把源树位置写进两侧 data/gate-source.json：判据 syncState 靠它找源树，
// 这样判据代码里不必写死绝对路径（路径一搬家判据就瞎了）。
// data 目录不参与同步，坐标只落本地（2026-12-02 加）。
try {
  const pointer = JSON.stringify({ source: SRC, updatedAt: new Date().toISOString() }, null, 1);
  for (const base of [SRC, dest]) {
    const ddir = path.join(base, 'data');
    fs.mkdirSync(ddir, { recursive: true });
    fs.writeFileSync(path.join(ddir, 'gate-source.json'), pointer, 'utf8');
  }
} catch (e) { /* 写不了坐标不影响同步本身 */ }

const head = `源 ${SRC}\n目标 ${dest}\n文件 ${files.length}｜一致 ${same}｜${dry ? '待复制' : '差异'} ${diff.length}`;
console.log(head);

if (!diff.length) {
  console.log('结论：宿主副本与源码树一致' + (checkOnly ? '（--check 通过）' : ''));
  process.exit(0);
}

for (const d of diff) console.log('  ' + (dry ? '将复制 ' : '差异 ') + d.rel);

if (dry) process.exit(0);

// --check 必须在同步之前收口：原来这段放在同步之后，于是「只比对」的命令照样写了 11 个文件，
// 屏幕上还再说一句「只比对，不落盘」——自相矛盾，而且人会以为副本没被动过（2026-12-02 修）
if (checkOnly) {
  console.log('--check 模式只比对，不落盘；差异 ' + diff.length + ' 个（退出码 1）');
  process.exit(1);
}

let ok = 0;
const bad = [];
for (const d of diff) {
  try {
    fs.mkdirSync(path.dirname(d.dstFile), { recursive: true });
    fs.copyFileSync(d.srcFile, d.dstFile);
    if (sha(d.srcFile) === sha(d.dstFile)) ok += 1;
    else bad.push(d.rel + '（复制后哈希不一致）');
  } catch (err) {
    bad.push(d.rel + '（' + (err && err.message ? err.message : err) + '）');
  }
}

console.log(`\n同步完成：写入 ${ok}｜失败 ${bad.length}`);
for (const b of bad) console.log('  失败 ' + b);
process.exit(bad.length ? 1 : 0);
