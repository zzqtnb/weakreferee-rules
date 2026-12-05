#!/usr/bin/env node
/*
 * 热加载夹具：证明「改 rules.json → 两秒内规则真的换了」，不必重启宿主。
 *
 * 做法：整份插件复制到临时目录跑（不碰真规则），改副本里的 rules.json，
 * 看 __testHooks.counts() 有没有跟着变；改坏 JSON 时要求「拒绝换、留旧规则」。
 *
 *   node tools/fixture-hotreload.mjs
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');
const TMP = mkdtempSync(join(tmpdir(), 'judge-hotreload-'));
const PLUG = join(TMP, 'pkg');
const skip = (s) => /node_modules|\.bak|\\_tmp\\|__pycache__/.test(s);

cpSync(SRC, PLUG, { recursive: true, filter: (s) => !skip(s) });

process.env.DSH_JUDGE_DATA = join(PLUG, 'data');
process.env.DSH_JUDGE_PROMISE_LEDGER = join(TMP, 'ledger.jsonl');
process.env.DSH_JUDGE_HISTORY_DIR = join(TMP, 'hist');
process.env.DSH_JUDGE_OFF_FILE = join(TMP, 'off');
process.env.DSH_JUDGE_PANEL_OFF = '1';
process.env.WR_PANEL_PORT = '17798';

const handlers = new Map();
const ctx = {
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  on(name, fn) { handlers.set(name, fn); },
  effect() {},
  tools: { guard(cb) { ctx.__guard = cb; } },
  root: null,
};

const mod = await import(pathToFileURL(join(PLUG, 'index.js')).href);
mod.apply(ctx, { dataDir: join(PLUG, 'data'), enforce: true, panelPort: 17798 });

const H = mod.__testHooks;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail) => results.push({ name, ok, detail });

check('热加载钩子已挂上', !!(H && H.reload && H.counts), H && H.counts ? JSON.stringify(H.counts()) : '没有钩子');
const base = H.counts();

// ── 1. 加一条回复级判据 ─────────────────────────────────
const mineFile = join(PLUG, 'data', 'custom', 'mine', 'rules.json');
const before = JSON.parse(readFileSync(mineFile, 'utf8'));
const arr = Array.isArray(before) ? JSON.parse(JSON.stringify(before)) : JSON.parse(JSON.stringify(before.rules || []));
arr.push({
  id: 'FIXTURE-HOTRELOAD-01', when: 'reply', action: 'warn', severity: 'C', root: 'E5',
  title: '夹具：热加载用的一条假判据',
  condition: { type: 'regexHit', in: 'replyText', pattern: '夹具热加载探针' },
  message: '夹具：看到这条说明新规则已经生效',
});
writeFileSync(mineFile, JSON.stringify(arr, null, 2), 'utf8');
await sleep(4000);
const afterAdd = H.counts();
check('加规则后 reply 桶 +1', afterAdd.reply === base.reply + 1,
  `改前 reply=${base.reply}，改后 reply=${afterAdd.reply}`);

// ── 2. 改坏 JSON：拒绝换，留旧规则 ───────────────────────
writeFileSync(mineFile, '[{"id": "FIXTURE-BROKEN", ', 'utf8');
await sleep(4000);
const afterBroken = H.counts();
check('写坏规则后仍保留旧桶', afterBroken.reply === afterAdd.reply && afterBroken.pre === afterAdd.pre,
  `坏文件后 reply=${afterBroken.reply}（应保持 ${afterAdd.reply}）`);

// ── 3. 改回来且删掉夹具规则 ─────────────────────────────
writeFileSync(mineFile, JSON.stringify(before, null, 2), 'utf8');
await sleep(4000);
const afterRevert = H.counts();
check('删掉夹具规则后回到原样', afterRevert.reply === base.reply,
  `恢复后 reply=${afterRevert.reply}（原 ${base.reply}）`);

console.log('');
for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + '｜' + r.detail);
const bad = results.filter((r) => !r.ok).length;
console.log('\n结论：' + (bad ? bad + ' 项没过' : '全部通过') + '（临时目录 ' + TMP + '）');
try { rmSync(TMP, { recursive: true, force: true }); } catch { /* 删不掉就留着 */ }
process.exit(bad ? 1 : 0);
