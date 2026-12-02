#!/usr/bin/env node
/**
 * audit-struct.cjs —— 判据体系结构体检（S1，2026-12-02）
 *
 * 解决什么问题：判据的 id 前缀和它所在的包目录经常对不上（28 条），
 * 于是「这个域有几条判据」「按前缀统计」都会串味。这里的口径是：
 *   **目录是唯一真相，id 前缀只是标签。**
 * 不重命名 id —— 账本、用例、判决书、命中日志全按 id 索引，改名等于断历史。
 *
 * 用：
 *   node tools/audit-struct.cjs            人读
 *   node tools/audit-struct.cjs --json     机器读
 *   node tools/audit-struct.cjs --strict   错配 >0 时退出码 1（CI 用；默认只报不拦）
 *
 * 输出：包×条数、id 前缀与目录的错配清单、when/action/root 分布、生命周期字段覆盖、引擎文件规模
 * 退出码：0 正常；1 --strict 下有错配
 */
'use strict';
const fs = require('fs');
const path = require('path');

const PKG = path.resolve(__dirname, '..');
const RULES = path.join(PKG, 'rules');
const JSON_OUT = process.argv.includes('--json');
const STRICT = process.argv.includes('--strict');

// 目录名 → 期望的 id 前缀（只是「惯例」，不是规矩；错配只报不拦）
const CONVENTION = {
  core: 'CORE', 'cross-call': 'CROSS', 'windows-powershell': 'WIN', assert: 'ASSERT',
  browser: 'BROWSER', 'dsh-host': 'DSH', 'doc-suite': 'DOC', publish: 'PUB', scenario: 'SCENE',
  preference: 'PREF', mine: 'MINE',
};

const packs = fs.readdirSync(RULES, { withFileTypes: true })
  .filter((d) => d.isDirectory() && fs.existsSync(path.join(RULES, d.name, 'rules.json')))
  .map((d) => d.name)
  .sort();

// 历史遗留 id：建立时就与所在包不同前缀，改名会断账本统计、用例索引与判决书引用。
// 冻结它们，让体检只盯「新出现的错配」，不再每次都刷同一批。
const LEGACY = new Set([
  'WRITE-NO-READBACK-01', 'AGENT-NO-ACCEPTANCE-01', 'CAT-CITE-01', 'CAT-CITE-02',
  'CAT-NAMING-01', 'CAT-OVERWRITE-01', 'COUNT-TABLE-01', 'DELIVER-NO-READ-01',
  'EDIT-NO-VERIFY-01', 'SEC-CRED-ECHO-01', 'DELIVER-PLACEHOLDER-01',
  'WORK-CLAIM-VERIFIED-01', 'WORK-EDIT-NO-SYNC-01', 'OFFICE-UNSAVED-01',
  'SCENE-BACKUP-01', 'CORE-HIST-AMBIGUOUS-01', 'CORE-HIST-ORPHAN-RESULT-01',
  'CORE-HIST-ID-MISMATCH-01', 'HOST-PKG-REPLACE-01', 'HOST-MUTATE-NO-ID-01',
  'DELETE-ROOT-01', 'DELETE-UNIX-RF-01', 'DISK-FORMAT-01', 'DELETE-FOREIGN-DRIVE-01',
  'DB-MIGRATE-01', 'DB-PROD-CONN-01', 'DB-SQL-FILE-01',
  'CLOUD-TERMINATE-01', 'CLOUD-IAM-DELETE-01', 'CLOUD-STORAGE-PURGE-01',
  'CLOUD-PROD-NAME-01', 'SCAN-BIG-DIR-01',
]);

const perPack = [];
const mismatched = [];
const legacyHits = [];
const whenCount = {};
const actCount = {};
const rootCount = {};
const prefixCount = {};
const ids = new Set();
const dups = [];
let total = 0;
let withVersion = 0;
let withSince = 0;
let withFix = 0;
let withReplacedBy = 0;
let withNoReplacement = 0;
let disabled = 0;

for (const pack of packs) {
  const file = path.join(RULES, pack, 'rules.json');
  let arr;
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    arr = Array.isArray(j) ? j : (j.rules || []);
  } catch (e) {
    perPack.push({ pack, n: 0, error: e.message });
    continue;
  }
  perPack.push({ pack, n: arr.length });
  const want = CONVENTION[pack];
  for (const r of arr) {
    if (!r || !r.id) continue;
    total += 1;
    if (ids.has(r.id)) dups.push(r.id);
    ids.add(r.id);
    const pre = String(r.id).split('-')[0];
    prefixCount[pre] = (prefixCount[pre] || 0) + 1;
    whenCount[r.when || '(空)'] = (whenCount[r.when || '(空)'] || 0) + 1;
    actCount[r.action || '(空)'] = (actCount[r.action || '(空)'] || 0) + 1;
    rootCount[r.root || '(无)'] = (rootCount[r.root || '(无)'] || 0) + 1;
    if (r.version) withVersion += 1;
    if (r.since) withSince += 1;
    if (r.fix) withFix += 1;
    if (r.replacedBy) withReplacedBy += 1;
    if (r.noReplacement) withNoReplacement += 1;
    if (r.disabled === true) disabled += 1;
    // 生成器定义本身（CORE-PARAMS-GEN）与工具级生成码（PARAM-*）不算错配
    const isGen = String(r.id).startsWith('PARAM') || String(r.id).endsWith('-GEN');
    if (want && !isGen && !String(r.id).startsWith(want)) {
      const rec = { pack, id: r.id, expectedPrefix: want };
      if (LEGACY.has(r.id)) legacyHits.push(rec); else mismatched.push(rec);
    }
  }
}

const result = {
  generatedAt: new Date().toISOString(),
  packs: perPack,
  totals: {
    handWrittenRules: total,
    uniqueIds: ids.size,
    duplicateIds: dups,
    mismatched: mismatched.length,
    disabled,
  },
  mismatched,
  when: whenCount,
  action: actCount,
  root: rootCount,
  prefixes: prefixCount,
  lifecycle: { version: withVersion, since: withSince, fix: withFix, replacedBy: withReplacedBy, noReplacement: withNoReplacement },
};

if (JSON_OUT) {
  console.log(JSON.stringify(result, null, 2));
  process.exit(STRICT && mismatched.length ? 1 : 0);
}

console.log('判据结构体检（目录为准，id 前缀只是标签）');
console.log('  手写 ' + total + ' 条｜唯一 id ' + ids.size + '｜重复 ' + dups.length + '｜已退役 ' + disabled + ' 条');
console.log('\n包 × 条数：');
for (const p of perPack) console.log('  ' + p.pack.padEnd(20) + (p.error ? '解析失败: ' + p.error : String(p.n)));
console.log('\nwhen 分布：' + JSON.stringify(whenCount));
console.log('action 分布：' + JSON.stringify(actCount));
console.log('root 分布：' + JSON.stringify(rootCount));
console.log('生命周期：' + JSON.stringify(result.lifecycle));
console.log('\nid 前缀与目录不符——待处理 ' + mismatched.length + ' 条｜已知遗留 ' + legacyHits.length + ' 条（冻结）');
for (const m of mismatched) console.log('  [新] ' + m.pack.padEnd(18) + m.id.padEnd(34) + '（惯例是 ' + m.expectedPrefix + '-）');
if (legacyHits.length && !STRICT) console.log('  已知遗留 ' + legacyHits.length + ' 条已冻结：改名会断账本统计与用例索引，清单见 LEGACY 常量');

const eng = path.join(PKG, 'engine');
if (fs.existsSync(eng)) {
  const files = fs.readdirSync(eng).filter((f) => f.endsWith('.js'))
    .map((f) => ({ f, b: fs.statSync(path.join(eng, f)).size }))
    .sort((a, b) => b.b - a.b);
  console.log('\nengine 文件规模：' + files.map((x) => x.f + ' ' + x.b).join('｜'));
}
const idx = path.join(PKG, 'index.js');
if (fs.existsSync(idx)) console.log('index.js ' + fs.statSync(idx).size);

if (STRICT && mismatched.length) {
  console.error('\n--strict：有 ' + mismatched.length + ' 条 id 前缀与目录不符，退出码 1');
  process.exit(1);
}
process.exit(0);
