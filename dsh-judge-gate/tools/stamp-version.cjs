// O17 判据版本化：按内容哈希自动升版，写回 rules.json 并落快照 data/rule-versions.json
// 用法：
//   node tools/stamp-version.cjs --dry      只看会改哪些
//   node tools/stamp-version.cjs            落盘（第一次给全部判据 version=1，之后内容变才 +1）
// 口径：指纹 = sha1(condition + message + action + appliesTo + severity) 前 12 位；指纹没变就不动 version，
//      变了就 version+1 并把 since 改成今天——这样「这一版判据拦的」可以回溯到具体改动。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname.replace(/[\\/]tools$/, '');
const RULES = path.join(ROOT, 'rules');
const SNAP = path.join(ROOT, 'data', 'rule-versions.json');
const dry = process.argv.includes('--dry');
const today = new Date().toLocaleDateString('sv-SE');

const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return d; } };
const snap = readJson(SNAP, { at: '', rules: {} });
const rules = snap.rules || {};

const fp = (r) => crypto.createHash('sha1').update(JSON.stringify([r.condition, r.message, r.action, r.appliesTo, r.severity])).digest('hex').slice(0, 12);

const report = { added: [], bumped: [], same: 0, files: [] };
for (const pack of fs.readdirSync(RULES)) {
  const f = path.join(RULES, pack, 'rules.json');
  if (!fs.existsSync(f)) continue;
  const arr = readJson(f, []);
  if (!Array.isArray(arr)) continue;
  let dirty = false;
  for (const r of arr) {
    if (!r || !r.id) continue;
    const h = fp(r);
    const old = rules[r.id];
    if (!old) {
      r.version = 1; r.since = today;
      rules[r.id] = { version: 1, since: today, hash: h, pack };
      report.added.push(r.id); dirty = true;
      continue;
    }
    if (old.hash !== h) {
      r.version = (Number(old.version) || 0) + 1; r.since = today;
      rules[r.id] = { version: r.version, since: today, hash: h, pack };
      report.bumped.push(r.id + ' v' + r.version); dirty = true;
      continue;
    }
    // 指纹没变：只在字段丢了时补回，不升版
    if (r.version !== old.version || r.since !== old.since) {
      r.version = old.version; r.since = old.since; dirty = true;
    }
    report.same++;
  }
  if (dirty && !dry) {
    fs.writeFileSync(f, JSON.stringify(arr, null, 2) + '\n', 'utf8');
    const back = readJson(f, []);
    const bad = back.filter((r) => r.id && (!r.version || !r.since)).map((r) => r.id);
    console.log(pack + '：' + arr.length + ' 条写入，回读缺 version 的 ' + (bad.length ? bad.slice(0, 5).join(',') : '0'));
  } else if (dirty) {
    console.log(pack + '：[dry] 会写 ' + arr.length + ' 条');
  }
  report.files.push(pack);
}

if (!dry) {
  fs.writeFileSync(SNAP, JSON.stringify({ at: new Date().toISOString(), rules }, null, 1), 'utf8');
  const back = readJson(SNAP, { rules: {} });
  console.log('快照 ' + Object.keys(back.rules).length + ' 条 → ' + SNAP);
}
console.log('包 ' + report.files.length + ' 个｜首次落版 ' + report.added.length + ' 条｜升版 ' + report.bumped.length + ' 条' + (report.bumped.length ? '（' + report.bumped.slice(0, 8).join('、') + '）' : '') + '｜未变 ' + report.same + ' 条');
