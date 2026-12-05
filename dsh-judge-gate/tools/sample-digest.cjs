// 抽样摘要：把 samples.json 变人读摘要（一份文件按规则分组编号，方便逐条判真命中/误报）
const fs = require('fs');
const path = require('path');
const argv = process.argv.slice(2);
const IN = argv[0];
const OUT = argv[1];
const CAP = {  // 每条规则最多列几条（按体积加权：命中的规则多给，长尾少给）
  'REPLY-NUMBER-NOT-IN-RESULT-01': 8,
  'POST-RESULT-UNUSED-01': 6,
  'REPLY-TABLE-MOBILE-01': 4,
  'POST-SILENT-FAIL-01': 4,
  'POST-SECRET-IN-RESULT-01': 4,
  'REPLY-CLAIM-NO-EVIDENCE-01': 4,
  'REPLY-NEXT-STEP-MISSING-01': 3,
  'REPLY-STOP-AFTER-FAIL-01': 2,
  'REPLY-CLAIM-READ-NO-TOOL-01': 2,
  'REPLY-SUCCESS-CONTRADICT-01': 2,
  'REPLY-CLAIM-DONE-NO-RUN-01': 2,
  'PREF-NEVER-WITHOUT-COUNT-01': 2,
};
const j = JSON.parse(fs.readFileSync(IN, 'utf8'));
const L = [];
let n = 0;
const cut = (s, k) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').slice(0, k) : '');
for (const [rid, arr] of Object.entries(j.samples)) {
  const take = arr.slice(0, CAP[rid] || 2);
  L.push(`\n## ${rid}（总命中 ${j.meta.hits[rid]}，列 ${take.length} 条）`);
  for (const s of take) {
    n++;
    L.push(`\n### [${n}] ${s.sid}  turn ${s.turn !== undefined ? s.turn : s.openTurn}${s.expiredTurn ? ' → expiry@' + s.expiredTurn : ''}`);
    if (s.reply !== undefined) {
      L.push(`- 回复：${cut(s.reply, 700)}`);
      if (s.lastResult) L.push(`- 上次工具结果（${s.lastResult.tool}，isError=${s.lastResult.isError}）：${cut(s.lastResult.text, 450)}`);
      else L.push('- 上次工具结果：无（本会话到此刻没有工具结果）');
      if (s.nextReply) L.push(`- 下一轮回复：${cut(s.nextReply, 260)}`);
    } else {
      if (s.openText !== undefined) {
        L.push(`- 开口那轮回复：${cut(s.openText, 700)}`);
        L.push(`- 之后一轮：${cut(s.nextText, 300)}`);
        L.push(`- 到期那轮：${cut(s.expiredText, 300)}`);
        L.push(`- 开口时用户说：${cut(s.userAfter, 200)}`);
      } else {
        L.push(`- 工具：${s.tool} 参数：${cut(JSON.stringify(s.args), 240)}`);
        L.push(`- 结果（非空白 ${s.resultLen} 字，isError=${s.isError}）：${cut(s.resultText, 700)}`);
      }
    }
  }
}
fs.writeFileSync(OUT, L.join('\n'), 'utf8');
console.log(`写入 ${OUT}：${n} 条`);
