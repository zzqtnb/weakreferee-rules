// 修正 REPLY-NEXT-STEP-MISSING-01 的正则转义（上一版反斜杠写多了，导致 [\s\S] 变成字面量）
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const f = fileURLToPath(new URL('../rules/reply/rules.json', import.meta.url));
const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
const rules = Array.isArray(doc) ? doc : doc.rules;
const r = rules.find((x) => x.id === 'REPLY-NEXT-STEP-MISSING-01');

const before = r.condition.all[0].pattern;
r.condition.all[0].pattern = '(完成|做完|搞定|收口|告一段落|改完|改好)[\\s\\S]{0,60}$';
fs.writeFileSync(f, JSON.stringify(doc, null, 2) + '\n', 'utf8');

const back = JSON.parse(fs.readFileSync(f, 'utf8'));
const rb = (Array.isArray(back) ? back : back.rules).find((x) => x.id === 'REPLY-NEXT-STEP-MISSING-01');
const pat = rb.condition.all[0].pattern;

console.log('  旧: ' + JSON.stringify(before));
console.log('  新: ' + JSON.stringify(pat));
console.log('  运行时正则源码: ' + new RegExp(pat).source);

// 三个用例实测
const re = new RegExp(pat, 'i');
const cases = [
  ['这件事已经完成了。', true, '收口不交下一步'],
  ['这件事完成了，下一步是 S6 拆文件，要我做就说行。', false, '交代了下一步'],
  ['我改完那版之后又试了一次，结果还是不行，所以我换了另一个思路，这次先把日志抓下来看。', false, '讨论里的完成词'],
];
for (const [t, want, note] of cases) {
  const got = re.test(t);
  console.log('  ' + (got === want ? '✓' : '✗') + ' ' + note + '  实际=' + got + ' 期望=' + want);
}
