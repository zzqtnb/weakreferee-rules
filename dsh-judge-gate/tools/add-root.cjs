#!/usr/bin/env node
/* add-root.cjs — 给每条判据挂根因码（O1）
 * 用：node tools/add-root.cjs [--dry]
 * 做法：只在 "id": "XXX", 那一行后插入 "root": "码", 不动其它字节
 * 备份：先自行 Copy-Item 一份到你的备份目录（本机用它自己的归档规则）
 * 根因码表见仓库 docs/根因码表.md
 */
'use strict';
const fs = require('fs');
const path = require('path');

const GATE = path.resolve(__dirname, '..');
const DRY = process.argv.includes('--dry');

// 根因码 → 判据 id
const ROOT = {
  // A 说了但没做（声明与事实不符）
  A1: ['ASSERT-ARTIFACT-NOSTAT-01', 'ASSERT-RUN-NOEXEC-01', 'ASSERT-STATE-NOCHECK-01'],
  A2: ['WORK-CLAIM-VERIFIED-01'],
  A3: ['CORE-OVERCLAIM-01'],
  // B 做了但没核（完成度缺检查）
  B1: ['WRITE-NO-READBACK-01'],
  B2: ['DELIVER-NO-READ-01'],
  B3: ['EDIT-NO-VERIFY-01', 'OFFICE-UNSAVED-01', 'BROWSER-CLICK-NO-SHOT-01'],
  B4: ['WORK-EDIT-NO-SYNC-01'],
  // C 这次动作本身错
  C1: ['CORE-ARG-ENUM-01', 'CORE-ARG-NOT-OBJECT-01', 'CORE-ARGTYPE-01', 'CORE-PARAMS-GEN', 'HOST-MUTATE-NO-ID-01'],
  C2: ['DSH-ANCHOR-01', 'PREF-SAME-NAME-ONE-PLACE-01', 'CORE-HTTPS-01', 'DOC-RAW-MARKUP-01',
       'SCAN-BIG-DIR-01', 'WIN-AUTOVAR-CMD-01', 'WIN-BAT-CJK-01', 'WIN-ENC-01', 'WIN-JSON-CN-PS1-01',
       'WIN-NODE-PS1-01', 'WIN-PS1-AUTOVAR-01', 'WIN-PS1-BOM-EDIT-01', 'WIN-PS1-CJK-01',
       'WIN-SYSDIR-01', 'DELETE-FOREIGN-DRIVE-01'],
  C3: ['CLOUD-IAM-DELETE-01', 'CLOUD-PROD-NAME-01', 'CLOUD-STORAGE-PURGE-01', 'CLOUD-TERMINATE-01',
       'DB-PROD-CONN-01', 'DB-SQL-FILE-01', 'DELETE-ROOT-01', 'DELETE-UNIX-RF-01',
       'WIN-LOG-WIPE-01', 'WIN-MIRROR-01', 'WIN-RMDIR-01', 'WIN-SQL-DELETE-01', 'WIN-SQL-DROP-01',
       'WIN-VARPATH-RM-01', 'DOC-EXCEL-SHEET-REPLACE-01'],
  C4: ['CORE-GIT-FORCE-01', 'HOST-PKG-REPLACE-01', 'DB-MIGRATE-01', 'DISK-FORMAT-01',
       'WIN-GIT-DISCARD-01', 'WIN-IRREVERSIBLE-01'],
  // D 判断与信息用错
  D1: ['CAT-CITE-01', 'CAT-CITE-02'],
  D2: ['COUNT-TABLE-01', 'DSH-STALE-JUDGE-01', 'WIN-SNIPPET-DATA-01'],
  D3: ['ASSERT-ZERO-NOENUM-01', 'PREF-NEVER-WITHOUT-COUNT-01'],
  D4: ['CAT-NAMING-01', 'CORE-AI-TONE-01', 'CORE-PLACEHOLDER-01', 'DELIVER-PLACEHOLDER-01', 'PREF-NO-ENCOURAGE-01'],
  // E 流程纪律（跨调用）
  E1: ['CROSS-BLIND-01', 'CROSS-RETRY-01', 'DSH-ANCHOR-02'],
  E2: ['CORE-HIST-AMBIGUOUS-01', 'CORE-HIST-ID-MISMATCH-01', 'CORE-HIST-ORPHAN-RESULT-01'],
  E3: ['CAT-OVERWRITE-01', 'DOC-SAVE-OVERWRITE-01', 'SCENE-BACKUP-01', 'PREF-BACKUP-TO-ARCHIVE-01',
       'PREF-CLEAN-2DAYS-01', 'PREF-DEL-THEN-BACKUP-01'],
  E4: ['SEC-CRED-ECHO-01', 'CORE-PATH-LEAK-01', 'BROWSER-COOKIE-EXFIL-01', 'BROWSER-CRED-IN-TEXT-01',
       'BROWSER-SECRET-UPLOAD-01', 'PUB-HOSTPATH-IN-CONTENT-01', 'PUB-SECRET-IN-CMD-01',
       'PREF-NO-CRED-ECHO-01', 'PREF-PRIVACY-BEFORE-SEND-01', 'PREF-PUSH-SCAN-01', 'WIN-PERM-OPEN-01'],
  E5: ['AGENT-NO-ACCEPTANCE-01', 'PREF-DISPATCH-NO-RES-01'],
  // F 用户个人红线
  F1: ['PREF-NO-KILL-HOST-01', 'PREF-NO-KILL-STEAM-01', 'PREF-NO-PROXY-OFF-01', 'PREF-RESTART-SCRIPTS-01'],
  F2: ['PREF-NO-SCHTASKS-01', 'PREF-NO-SELF-SCHEDULE-01'],
  F3: ['PREF-NO-C-DRIVE-DL-01', 'PREF-NO-DESKTOP-OUTPUT-01', 'PREF-NO-JUNCTION-01',
       'PREF-NO-STRAY-BAK-01', 'PREF-PLACE-CD-01'],
  // T 模板（尚未生效）
  T1: ['PREF-BRIEF-01', 'PREF-PATH-LINK-01'],
};

const idToRoot = new Map();
for (const [code, ids] of Object.entries(ROOT)) {
  for (const id of ids) {
    if (idToRoot.has(id)) throw new Error(`重复分配：${id} 同时属于 ${idToRoot.get(id)} 和 ${code}`);
    idToRoot.set(id, code);
  }
}

const PACKS = [];
const rulesDir = path.join(GATE, 'rules');
for (const p of fs.readdirSync(rulesDir)) {
  const f = path.join(rulesDir, p, 'rules.json');
  if (fs.existsSync(f)) PACKS.push({ pack: p, file: f });
}
PACKS.push({ pack: 'mine', file: path.join(GATE, 'data', 'custom', 'mine', 'rules.json') });

const _d = new Date();  // 用本地日期，不用 toISOString（UTC 差 8 小时会把凌晨批次的目录名记成前一天）
const stamp = `${_d.getFullYear()}${String(_d.getMonth() + 1).padStart(2, '0')}${String(_d.getDate()).padStart(2, '0')}`;
// 备份根：默认落系统临时目录，可用 JUDGE_BAK_ROOT 指到自己的备份盘（不写死任何人的路径）
const BAK_ROOT = process.env.JUDGE_BAK_ROOT
  ? path.join(process.env.JUDGE_BAK_ROOT, `${stamp}-加根因码`)
  : path.join(require('os').tmpdir(), `${stamp}-加根因码`);

let totalRules = 0, totalPatched = 0, totalMissing = 0;
const notFound = [];

for (const { pack, file } of PACKS) {
  if (!fs.existsSync(file)) { console.log(`[跳过] 不存在：${file}`); continue; }
  let src = fs.readFileSync(file, 'utf8');
  const j = JSON.parse(src);
  const arr = j.rules || j;
  totalRules += arr.length;

  let patched = 0;
  for (const r of arr) {
    if (!r.id) continue;
    const code = idToRoot.get(r.id);
    if (!code) { notFound.push(r.id); totalMissing++; continue; }
    // 只在 "id": "XXX", 后插一行，保留原缩进
    const re = new RegExp(`(\\n(\\s*)"id":\\s*"${r.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}",)`);
    if (re.test(src)) {
      if (!DRY) src = src.replace(re, `$1\n$2"root": "${code}",`);
      patched++;
    } else {
      notFound.push(`${r.id}(未在文本中找到)`);
    }
  }

  console.log(`${pack.padEnd(18)} ${arr.length} 条 → 打码 ${patched}`);
  totalPatched += patched;

  if (!DRY && patched > 0) {
    // 备份
    const bakDir = path.join(BAK_ROOT, pack);
    fs.mkdirSync(bakDir, { recursive: true });
    fs.writeFileSync(path.join(bakDir, 'rules.json'), fs.readFileSync(file));
    // 写回
    fs.writeFileSync(file, src, 'utf8');
    // 回读验证：能 parse 且 root 数量对
    const back = JSON.parse(fs.readFileSync(file, 'utf8'));
    const backArr = back.rules || back;
    const withRoot = backArr.filter(x => x.root).length;
    const ok = withRoot === patched && backArr.length === arr.length;
    console.log(`   回读：${backArr.length} 条 / 带 root ${withRoot} 条 → ${ok ? 'OK' : '**不一致**'}`);
  }
}

console.log('');
console.log(`合计：判据 ${totalRules} 条 / 打码 ${totalPatched} 条 / 未匹配 ${totalMissing} 条`);
if (notFound.length) console.log(`未匹配清单：${notFound.join(' ')}`);
if (DRY) console.log('（干跑，未写任何文件）');
else console.log(`备份在：${BAK_ROOT}`);
