/**
 * check-manifest-test.cjs — 回归：check.cjs 必须按安装清单说话。
 *
 * 为什么要有这条：2026-12-01 之前 check.cjs 把 core / windows-powershell / dsh-host
 * 三个包目录写死，清单一条都没装时它照样报「装 48 条」、照样打出 CORE-HTTPS-01。
 * 拿它做安装验收，空转和装齐长得一模一样。这个脚本专门盯这一点：
 *
 *   状态一 清单空着（或没有清单）→ 引擎行必须说「空转」，且不许出现 CORE-HTTPS-01
 *   状态二 清单里装了 core        → 引擎行必须出现 CORE-HTTPS-01
 *
 * 两态一起跑，输出不一样才算过。
 *
 * 跑法：node tools/check-manifest-test.cjs
 *   exit 0 通过 / 1 不过（打印两边的实际输出）
 */
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const SELF_DIR = path.join(__dirname, '..');
const CHECK = path.join(SELF_DIR, 'check.cjs');
const NODE = process.execPath;

function run(args, dataDir) {
  const r = spawnSync(NODE, [CHECK].concat(args), {
    encoding: 'utf8',
    env: Object.assign({}, process.env, { DSH_JUDGE_DATA: dataDir }),
  });
  return { out: (r.stdout || '') + (r.stderr || ''), code: r.status };
}

function mkState(packs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wr-manifest-'));
  if (packs) {
    fs.writeFileSync(path.join(dir, 'judges-installed.json'),
      JSON.stringify({ packs, rules: [], actions: {}, removed: [] }, null, 2) + '\n', 'utf8');
  }
  return dir;
}

const ARGS = ['web_fetch', 'url=http://example.com'];
let bad = 0;

function check(name, cond, detail) {
  console.log((cond ? 'ok   ' : 'FAIL ') + name);
  if (!cond) { bad++; if (detail) console.log('     ' + detail.split('\n').join('\n     ')); }
}

// 状态一：清单空着
{
  const d = mkState(null);
  const r = run(ARGS, d);
  check('空清单：引擎行说「空转」', /新引擎\s*:\s*空转/.test(r.out), r.out);
  check('空清单：不许出现 CORE-HTTPS-01', !/CORE-HTTPS-01/.test(r.out), r.out);
  check('空清单：说清单里一个包都没装', /一个包都没装|没有安装清单/.test(r.out), r.out);
  fs.rmSync(d, { recursive: true, force: true });
}

// 状态二：装了 core
{
  const d = mkState(['core']);
  const r = run(ARGS, d);
  check('装了 core：出现 CORE-HTTPS-01', /CORE-HTTPS-01/.test(r.out), r.out);
  check('装了 core：引擎行是 block', /新引擎\s*:\s*block/.test(r.out), r.out);
  check('装了 core：不再说空转', !/新引擎\s*:\s*空转/.test(r.out), r.out);
  fs.rmSync(d, { recursive: true, force: true });
}

// 状态三：--all-packs 不看清单，全量判
{
  const d = mkState(null);
  const r = run(ARGS.concat('--all-packs'), d);
  check('--all-packs：清单空也照全量判，出现 CORE-HTTPS-01', /CORE-HTTPS-01/.test(r.out), r.out);
  fs.rmSync(d, { recursive: true, force: true });
}

console.log(bad ? '两态对照不通过：' + bad + ' 项' : '两态对照通过：空清单与装齐的输出确实不同');
process.exit(bad ? 1 : 0);
