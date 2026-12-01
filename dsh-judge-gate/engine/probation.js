'use strict';
/**
 * 影子期台账（probation.tsv）—— 新判据从「只提醒」到「真能拦」之间那段时间的记录
 *
 * 口径（发出去的包按这个走，本机要跳过影子期由使用者的 actions 覆盖表决定，不走这里）：
 *   **满 7 天或满 10 次不重复命中**，两条任一条达成即到期。
 * 到期按它自己的账判：升成拦 / 延长 / 退役，不靠人拍脑袋。
 *
 * 台账一行一条，制表符分隔：
 *   since  id  pack  until  hits  distinct  false_alarms  status  note
 *
 * 判定：
 *   retire   —— 到期且一次没响（装了不响等于没装）
 *   promote  —— 不重复命中 ≥10，或到期且命中 ≥3、误报率 ≤0.2
 *   extend   —— 其余（影子期未满，或误报偏高，最长再给一轮）
 */
const fs = require('fs');
const path = require('path');

const HEADER = ['since', 'id', 'pack', 'until', 'hits', 'distinct', 'false_alarms', 'status', 'note'];
const SHADOW_DAYS = 7;
const SHADOW_HITS = 10;

const tsvPath = (dirOf) => path.join(dirOf || process.cwd(), 'probation.tsv');

function ensure(file) {
  if (!fs.existsSync(file)) fs.writeFileSync(file, HEADER.join('\t') + '\n', 'utf8');
  return file;
}

function read(dirOf) {
  const f = tsvPath(dirOf);
  if (!fs.existsSync(f)) return [];
  const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean);
  const rows = [];
  for (const line of lines.slice(1)) {
    const c = line.split('\t');
    if (c.length < HEADER.length) continue;
    rows.push({
      since: c[0], id: c[1], pack: c[2], until: c[3],
      hits: Number(c[4]) || 0, distinct: Number(c[5]) || 0,
      false_alarms: Number(c[6]) || 0, status: c[7], note: c[8],
    });
  }
  return rows;
}

function append(dirOf, entry) {
  const f = ensure(tsvPath(dirOf));
  const row = [
    entry.since || today(), entry.id, entry.pack || '', entry.until || plusDays(SHADOW_DAYS),
    String(entry.hits || 0), String(entry.distinct || 0), String(entry.false_alarms || 0),
    entry.status || 'running', (entry.note || '').replace(/[\t\r\n]/g, ' '),
  ];
  fs.appendFileSync(f, row.join('\t') + '\n', 'utf8');
  return row;
}

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function plusDays(n) {
  const d = new Date(Date.now() + n * 86400000);
  const p = (x) => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/** 到期没到期：满期限，或不重复命中满 10 次，二者取早 */
function expired(row) {
  const since = Date.parse(row.since + 'T00:00:00');
  const days = Number.isFinite(since) ? Math.floor((Date.now() - since) / 86400000) : SHADOW_DAYS;
  return days >= SHADOW_DAYS || (Number(row.distinct) || 0) >= SHADOW_HITS;
}

/** 判：返回 {action: 'promote'|'retire'|'extend', why} */
function verdict(row) {
  const hits = Number(row.hits) || 0;
  const distinct = Number(row.distinct) || hits;
  const fa = Number(row.false_alarms) || 0;
  if (!expired(row)) return { action: 'extend', why: '影子期未满（' + distinct + '/' + SHADOW_HITS + ' 次且不足 ' + SHADOW_DAYS + ' 天）' };
  if (hits === 0) return { action: 'retire', why: '到期一次都没响，装了等于没装' };
  if (distinct >= SHADOW_HITS) return { action: 'promote', why: '不重复命中 ' + distinct + ' 次，过影子期' };
  const rate = hits ? fa / hits : 1;
  if (hits >= 3 && rate <= 0.2) return { action: 'promote', why: '到期，命中 ' + hits + ' 次、误报率 ' + rate.toFixed(2) };
  return { action: 'extend', why: '到期但命中 ' + hits + '、误报 ' + fa + '，样本不够或误报偏高' };
}

module.exports = { HEADER, SHADOW_DAYS, SHADOW_HITS, tsvPath, read, append, expired, verdict, today, plusDays };
