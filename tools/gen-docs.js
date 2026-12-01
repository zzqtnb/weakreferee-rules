#!/usr/bin/env node
'use strict';
/**
 * 弱裁判 · 文档页生成器（tools/gen-docs.js）
 *
 * 为什么要有这个文件：
 *   docs/index.html 是给人看的门面，早先是手写的，判据从 34 条涨到 38 条之后
 *   页面上还写着「4 个包、34 条」，cross-call 还写「3 条」——门面数字和真身对不上，
 *   第一个来看的人就会觉得这项目自己都没在核事实。
 *
 * 做什么：
 *   只改 docs/index.html 里「会变的部分」，其余版式一字不动：
 *     1) 开头那句 lead 里的「N 个包、M 条判据」
 *     2) 每个 section 的 <span class="n">N 条</span>
 *     3) 每个 section 的 note 句「N 条里 X 条会拦下，Y 条只提示不拦截。」
 *     4) 每个 section 的表格行（按 packs 现读生成；已有的「累计命中」数字原样保留）
 *
 * 用法：
 *   node tools/gen-docs.js            # 干跑，只报会改什么
 *   node tools/gen-docs.js --apply    # 落盘（先写 .bak-<时间戳>）
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DOCS = path.join(ROOT, 'docs', 'index.html');
// 2026-12-01 砍掉仓库根的 packs/ 镜像：规则只有一份，就在插件包里
const PACKS = path.join(ROOT, 'dsh-judge-gate', 'rules');
const APPLY = process.argv.includes('--apply');
// 真命中：账本回填出来的 _tmp/hits-map.json（tools/stats-carry.js --apply 生成）。
// 有它就覆盖「保留旧 HTML 里那列」，站点展示的是账本里的真实次数，而不是历史遗留的一堆「—」。
const HITS_ARG = (process.argv.find((a) => a.startsWith('--hits=')) || '').slice(7);
// 命中数的来源按优先级找：命令行 --hits=、本机 _tmp/hits-map.json、仓库里的 docs/hits.json。
// 仓库那份是提交进 git 的快照，CI 在干净克隆里跑也读得到，所以「文档与判据包一致」这项才验得出来。
const HITS_CANDIDATES = [
  HITS_ARG,
  require('path').resolve(__dirname, '..', '_tmp', 'hits-map.json'),
  require('path').resolve(__dirname, '..', 'docs', 'hits.json'),
].filter(Boolean);
let HITS_MAP = null;
for (const f of HITS_CANDIDATES) {
  try { if (require('fs').existsSync(f)) { HITS_MAP = JSON.parse(require('fs').readFileSync(f, 'utf8')); break; } } catch { HITS_MAP = null; }
}

// 包清单不再写死：按 rules/ 下的目录现读，再用 pack.json 的 loadOrder 排
// （2026-11-27 加了 browser / doc-suite / publish 三包，写死的名单会把新包漏在页面外）
function packNames() {
  return fs.readdirSync(PACKS)
    .filter((n) => fs.existsSync(path.join(PACKS, n, 'rules.json')))
    .sort((a, b) => {
      const la = loadMeta(a).loadOrder ?? 99;
      const lb = loadMeta(b).loadOrder ?? 99;
      return la - lb || a.localeCompare(b);
    });
}

function loadMeta(name) {
  const f = path.join(PACKS, name, 'pack.json');
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; }
}

function loadPack(name) {
  const f = path.join(PACKS, name, 'rules.json');
  if (!fs.existsSync(f)) return null;
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// 包的中文名：给人看的那一层用中文，英文 id 仍留在括号里（仓库、命令行、文档锚点都靠它）
const PACK_CN = {
  core: '核心判据',
  'cross-call': '连着几次动作',
  'dsh-host': 'DSH 自身',
  'windows-powershell': 'Windows 命令',
  browser: '浏览器',
  'doc-suite': '文档与表格',
  publish: '对外发布',
  preference: '个人偏好',
};
const packCn = (n) => PACK_CN[n] || n;

const ACTION_LABEL = { block: ['block', '直接拦'], warn: ['warn', '只提醒'], steer: ['warn', '只提醒'] };

function rowHtml(r, legacyHits) {
  const [cls, label] = ACTION_LABEL[r.action] || ['warn', '只提示'];
  const hits = legacyHits.has(r.id) ? legacyHits.get(r.id) : '—';
  const idCell = esc(r.id) + (r.legacyJudge ? `<span class="legacy">${esc(r.legacyJudge)}</span>` : '');
  const exHtml = (Array.isArray(r.examples) ? r.examples : [])
    .map(s => `<div style="color:#6b7280;font-size:.84em;margin-top:3px">${esc(s)}</div>`)
    .join('');
  return [
    '<tr>',
    `        <td class="id">${idCell}</td>`,
    `        <td class="t">${esc(r.title)}</td>`,
    `        <td class="m">${esc(r.message)}${exHtml}</td>`,
    `        <td class="f">${esc(r.fix || '—')}</td>`,
    `        <td class="a ${cls}">${label}</td>`,
    `        <td class="h">${esc(hits)}</td>`,
    '      </tr>'
  ].join('\n');
}

/** 从现有 tbody 里摘出「编号 → 累计命中」的数字，重排表格时不丢真数据 */
function existingHits(tbody) {
  const m = new Map();
  const re = /<td class="id">([^<]+)(?:<span[^>]*>[^<]*<\/span>)?<\/td>[\s\S]*?<td class="h">([^<]*)<\/td>/g;
  let x;
  while ((x = re.exec(tbody)) !== null) {
    const id = x[1].trim();
    const h = x[2].trim();
    if (id && h && h !== '—') m.set(id, h);
  }
  return m;
}

function main() {
  // 行尾统一按 LF 比：CI 在 Windows runner 上检出可能是 CRLF，按原文比会永远判「不一致」
  let html = fs.readFileSync(DOCS, 'utf8').replace(/\r\n/g, '\n');
  const before = html;
  const report = [];

  // 1) 汇总
  const packs = packNames().map((n) => ({ name: n, rules: loadPack(n), meta: loadMeta(n) })).filter((p) => p.rules);
  const total = packs.reduce((s, p) => s + p.rules.length, 0);

  // lead 那句：「一共 4 个包、34 条判据」——两个数字都按现读改
  html = html.replace(/(一共\s*)\d+(\s*个包、)\d+(\s*条判据)/, `$1${packs.length}$2${total}$3`);

  // 2)–4) 每个 section
  for (const p of packs) {
    const secRe = new RegExp(`(<section id="${p.name}">)([\\s\\S]*?)(</section>)`);
    const hit = html.match(secRe);
    if (!hit) {
      // 新包：页面上还没有这一节 —— 按现有版式生成一节，插在 </main> 之前
      const blockN = p.rules.filter((r) => r.action === 'block').length;
      const warnN = p.rules.length - blockN;
      const rows = p.rules.map((r) => rowHtml(r, new Map())).join('\n');
      const where = esc(p.meta.description || '');
      const sec = [
        `<section id="${p.name}">`,
        `    <h2>${packCn(p.name)} <span class="en">${p.name}</span> <span class="n">${p.rules.length} 条</span></h2>`,
        `    <p class="what">${where}</p>`,
        `    <p class="note">由 pack.json 的 description 说明。　${p.rules.length} 条里 ${blockN} 条会当场拦住，${warnN} 条只提醒（记着，不拦）不拦截。</p>`,
        `    <div class="cmd"><code>node tools/judge-packs.cjs add ${p.name}</code><button data-cmd="node tools/judge-packs.cjs add ${p.name}">复制</button></div>`,
        '    <table>',
        '      <thead><tr><th>编号</th><th>它看什么</th><th>命中时说什么</th><th>怎么改</th><th>后果</th><th>累计命中</th></tr></thead>',
        '      <tbody>',
        rows,
        '      </tbody>',
        '    </table>',
        '  </section>',
      ].join('\n');
      if (!html.includes('</main>')) { report.push(`  ! 找不到 </main>，新增 section#${p.name} 放弃`); continue; }
      html = html.replace('</main>', `  ${sec}\n</main>`);
      report.push(`  ${p.name}: ${p.rules.length} 条（拦下 ${blockN} / 只提示 ${warnN}），新增一节`);
      continue;
    }
    let body = hit[2];
    const blockN = p.rules.filter((r) => r.action === 'block').length;
    const warnN = p.rules.length - blockN;

    // 标题：中文名 + 英文 id + 条数
    body = body.replace(/<h2>[\s\S]*?<span class="n">\d+\s*条<\/span><\/h2>/,
      `<h2>${packCn(p.name)} <span class="en">${p.name}</span> <span class="n">${p.rules.length} 条</span></h2>`);
    // note 句整段重写（旧版靠正则改数字，措辞一变就失效）
    const desc = (p.meta && p.meta.description) ? p.meta.description : '';
    body = body.replace(/<p class="note">[\s\S]*?<\/p>/,
      `<p class="note">${desc}　${p.rules.length} 条里 ${blockN} 条会当场拦住，${warnN} 条只提醒（记着，不拦）。</p>`);

    // 表格行
    const tbRe = /(<tbody>)([\s\S]*?)(<\/tbody>)/;
    const tb = body.match(tbRe);
    if (tb) {
      const hits = existingHits(tb[2]);
      if (HITS_MAP) for (const [id, n] of Object.entries(HITS_MAP)) hits.set(id, String(n));
      const rows = p.rules.map((r) => rowHtml(r, hits)).join('\n');
      body = body.replace(tbRe, `$1\n${rows}\n      $3`);
      report.push(`  ${p.name}: ${p.rules.length} 条（拦下 ${blockN} / 只提示 ${warnN}），表格行重排，保留累计命中 ${hits.size} 个`);
    } else {
      report.push(`  ! section#${p.name} 里没有 <tbody>，只改了条数`);
    }
    html = html.replace(secRe, `$1${body}$3`);
  }

  console.log(`判据包 ${packs.length} 个、共 ${total} 条`);
  report.forEach((l) => console.log(l));

  if (!APPLY) {
    if (html === before) console.log('干跑：文档已经是最新的，没有要改的');
    else console.log(`干跑：将改动 ${before.length} → ${html.length} 字符（加 --apply 落盘）`);
    return;
  }
  if (html === before) { console.log('没有要改的，不落盘'); return; }
  html = html.replace(/\r\n/g, '\n');
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
  // 备份不再落在 docs/ 下：散落 .bak 会被验收 A15 记账，统一放归档备份（守则 33）
  const bakDir = process.env.DSH_BACKUP_DIR || path.join(process.cwd(), '_backup', 'docs');
  let bak = DOCS + `.bak-${stamp}`;
  try {
    fs.mkdirSync(bakDir, { recursive: true });
    bak = path.join(bakDir, `index.html.bak-${stamp}`);
  } catch { /* 目录建不出来就退回原处，但不静默 */ console.warn('备份目录不可用，退回 docs/ 下'); }
  fs.copyFileSync(DOCS, bak);
  fs.writeFileSync(DOCS, html, 'utf8');
  console.log(`已写 ${DOCS}（${fs.statSync(DOCS).size} B），备份 ${bak}`);
}

main();
