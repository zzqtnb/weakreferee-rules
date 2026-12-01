'use strict';
/** 挖掘相关自测：错误说明 → 判据候选（mine-notes）与影子期判定（probation） */
const assert = require('assert');
const path = require('path');
const M = require(path.join(__dirname, 'engine', 'mine.js'));
const P = require(path.join(__dirname, 'engine', 'probation.js'));
const fs = require('fs');
const os = require('os');

let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('  通过 ' + name); } catch (e) { fail++; console.log('  失败 ' + name + ' —— ' + e.message); } };

console.log('一、错误说明分拣');
t('缺参算判据类', () => assert.ok(M.classifyNote({ note: '必填参数没给，工具报 id 不能为空' }).ok));
t('口径取舍不算', () => assert.ok(!M.classifyNote({ note: '这条汇报的口径该改，先说结论' }).ok));
t('空说明判不了', () => assert.ok(!M.classifyNote({ note: '' }).ok));
t('编码乱码算判据类', () => assert.ok(M.classifyNote({ note: '写中文脚本没带 BOM，读成乱码' }).ok));
t('行尾不一致算判据类', () => assert.ok(M.classifyNote({ note: '清单指纹按 CRLF 算错了，行尾得统一' }).ok));

console.log('二、候选生成');
t('三类混在一起只留两类', () => {
  const r = M.mineNotes([
    { note: '命令里路径带空格没加引号，被拆成两段', tool: 'pwsh' },
    { note: '汇报先给结论还是先给过程，我偏好先结论' },
    { note: '删之前没备份，删错了没法回滚', tool: 'pwsh' },
  ]);
  assert.strictEqual(r.candidates.length, 2);
  assert.strictEqual(r.skipped.length, 1);
});
t('候选一律标「条件待确认」', () => {
  const r = M.mineNotes([{ note: '必填参数没给', tool: 'memory_update' }]);
  assert.strictEqual(r.candidates[0].conditionGuessed, true);
  assert.strictEqual(r.candidates[0].action, 'warn');
});

console.log('三、影子期判定（满 7 天或满 10 次不重复命中）');
const old = P.plusDays(-8), fresh = P.today();
t('满 10 次不重复即到期 → 升拦', () => assert.strictEqual(P.verdict({ since: fresh, hits: 10, distinct: 10 }).action, 'promote'));
t('刚加进来没响 → 延长', () => assert.strictEqual(P.verdict({ since: fresh, hits: 0, distinct: 0 }).action, 'extend'));
t('满 7 天没响 → 退役', () => assert.strictEqual(P.verdict({ since: old, hits: 0, distinct: 0 }).action, 'retire'));
t('满 7 天命中 5 误报 0 → 升拦', () => assert.strictEqual(P.verdict({ since: old, hits: 5, distinct: 5, false_alarms: 0 }).action, 'promote'));
t('满 7 天误报高 → 延长', () => assert.strictEqual(P.verdict({ since: old, hits: 4, distinct: 4, false_alarms: 2 }).action, 'extend'));

console.log('四、台账读写');
t('写一行读回一致', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prob-'));
  P.append(dir, { id: 'X-01', pack: 'core', hits: 2, distinct: 2 });
  const rows = P.read(dir);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].id, 'X-01');
  assert.strictEqual(rows[0].hits, 2);
});

console.log('用例 ' + (pass + fail) + '｜通过 ' + pass + '｜失败 ' + fail);
process.exit(fail ? 1 : 0);
