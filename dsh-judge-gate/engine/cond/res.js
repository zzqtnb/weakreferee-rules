/* 结果面条件（tool:post）：判「这一次工具返回的东西」，不看参数、不看历史
 * 依赖 judgeEx 注入的 ctx.result 与 ctx.resultText；pre/reply 阶段两个字段都是 undefined，
 * 所以这些条件只有 when:"tool:post" 的判据会用到，写在别处等于恒 false。
 */
const fs = require('fs');
const path = require('path');

// 备份根（2026-12-05 收进 paths.js）：DSH_BACKUP_ROOT → DSH_HOME 上溯两级 → 家目录，不写死盘符。
const { backupRoot: bkRoot } = require('./paths.js');

module.exports = function (H) {
  const { pick, stripFences } = H;
  const C = {};

  // 宿主已经把这次调用判成失败
  C.resultIsError = (p, ctx) => !!(ctx && ctx.result && ctx.result.isError === true);

  // 只看结果开头 p.head 字：读日志/读源码时正文里出现 "Error" 是内容，不该算失败
  // anchor:true 时只认「结果第一行里就有这句」——PowerShell 报错常写成 "Get-Item : Cannot find path …"，
  // 所以不是卡死在第一个字符，而是只看首行前 80 字；脚本中途打印一行「找不到驱动器」当标签、
  // 读日志时正文里带着历史报错，都不算这次失败（2026-12-03 误报抽检：SILENT 这类误伤全出在这）。
  C.resultHeadHit = (p, ctx) => {
    const t = String(pick(ctx, 'resultText') || '');
    if (!t) return false;
    let head = t.slice(0, p.head || 200);
    if (p.anchor) head = (t.split(/\r?\n/)[0] || '').slice(0, 80);
    if (!head) return false;
    try {
      return new RegExp(p.pattern, p.flags || 'i').test(head);
    } catch (e) {
      return false;
    }
  };

  // 结果有多短（去空白后计字）：p.max 给上限，短于等于 max 即命中，用来抓「跑完啥也没有」
  C.resultLen = (p, ctx) => {
    const t = String(pick(ctx, 'resultText') || '').replace(/\s+/g, '');
    if (p.max !== undefined && t.length > p.max) return false;
    if (p.min !== undefined && t.length < p.min) return false;
    return true;
  };

  // 2026-12-03 十一期：本轮调过几次工具（p.max 上限）。没有工具调用就没有证据来源，
  // 「说完成却没动手」这条只能这样判——抽检 8 条里 7 条误报都是「讲方案/报进度」被当成空口宣称。
  C.turnToolCalls = (p, ctx) => {
    const n = Number(pick(ctx, 'turnTools'));
    if (!Number.isFinite(n)) return false;
    if (p.max !== undefined && n > p.max) return false;
    if (p.min !== undefined && n < p.min) return false;
    return true;
  };

  // 2026-12-03 十一期：回复多长（p.max 上限、p.min 下限）。抽检里 SUCCESS/CONTRADICT、
  // STOP-AFTER-FAIL、CLAIM-NO-EVIDENCE 的误报几乎全是「长分析」：长回复本来就会交代背景与多条线索，
  // 该抓的是「一句交差」，所以这三条都靠这条把长回复排除掉。
  C.replyLen = (p, ctx) => {
    const t = String(pick(ctx, 'replyText') || '').trim();
    if (!t) return false;
    if (p.max !== undefined && t.length > p.max) return false;
    if (p.min !== undefined && t.length < p.min) return false;
    return true;
  };

  // 2026-12-03 一期：让回复级判据看得见「上一次工具结果」。
  // 工具结果与回复文本在不同时点产生（post 在前、reply 在后），不把结果记下来就写不出
  // 「工具报错了、回复却说完成了」这类判据。lastResult 由 index.js 在 tool:post 时写入。
  C.lastResultIsError = (p, ctx) => {
    const lr = pick(ctx, 'lastResult');
    if (!lr) return false;
    if (p.withinMs && lr.at && ctx.now - lr.at > p.withinMs) return false;
    if (lr.isError === true) return true;
    return /^\s*(error|Error|ERROR|错误|失败|Exception|Traceback|fatal)/.test(String(lr.text || ''));
  };

  // 回复里说了「成了」这类话：默认认中英文常见成功词，p.pattern 可覆盖
  C.replyClaimsSuccess = (p, ctx) => {
    const t = String(pick(ctx, 'replyText') || '');
    if (!t) return false;
    // 2026-12-03 十一期：回复里同时点了「失败/报错/卡住」的，属于如实交代，不算把失败说成完成。
    // 抽检 6 条误报里 4 条是「修好了，之前报错的原因是…」这种带解释的长句。
    if (/失败|报错|错误|出错|卡住|卡在|拦截|拦下|没成功|不成功|还没|尚未/.test(t)) return false;
    let re;
    try { re = p.pattern ? new RegExp(p.pattern, 'i') : /成功|完成|搞定|修好|已修复|跑通|弄好|通过|没问题|好了|done|fixed|passed|succeeded|works now/i; }
    catch (e) { return false; }
    return re.test(t);
  };

  // 证据池：上一次结果 + 插件层递进来的本轮证据（ctx.turnEvidence，最近若干条工具结果拼接）
  // + 历史调用的参数文本。2026-12-03 回放：只喂「最后一格」时 2304 次命中 8 抽 8 误——
  // 真实会话里回复的数字多半来自本轮更早的结果或上一轮，不是编造。
  const evidencePool = (ctx) => {
    const bits = [];
    const lr = pick(ctx, 'lastResult');
    if (lr && lr.text) bits.push(String(lr.text));
    const te = pick(ctx, 'turnEvidence');
    if (typeof te === 'string' && te) bits.push(te);
    // 2026-12-03 七期：会话级证据。回放抽检里 8 条 NUMBER 误报全是「数字来自更早轮次」，
    // 本轮 12 条窗口盖不住；这里把本会话所有工具结果的尾段累积起来（上限 3 万字）。
    const se = pick(ctx, 'sessionEvidence');
    if (typeof se === 'string' && se) bits.push(se);
    try {
      const h = H.histOf(ctx);
      for (const it of H.recentHistory(20, h)) bits.push(H.histText(it));
    } catch { /* 历史取不到就只用结果 */ }
    return bits.join('\n');
  };

  // 数字豁免：估算值、时间日期、年龄、证件号、端口、版本号——这些本来就不会出现在工具结果里
  const NUM_SKIP_BEFORE = /(约|大约|大概|估计|估算|差不多|接近|将近|不到|超过|再过)/;
  const NUM_SKIP_AFTER = /^\s*(左右|来|多|余|岁|年|月|日|号|点|分|秒|时|周|天|个百分点|%)/;
  const numberExempt = (reply, idx, num) => {
    const before = reply.slice(Math.max(0, idx - 8), idx);
    const after = reply.slice(idx + num.length, idx + num.length + 6);
    if (NUM_SKIP_BEFORE.test(before)) return true;      // 估数
    if (NUM_SKIP_AFTER.test(after)) return true;        // 时间/日期/年龄/编号
    if (/^(19|20)\d{2}$/.test(num)) return true;        // 年份
    if (num.length >= 10) return true;                  // 电话 / 学号 / 身份证
    if (/^1[3-9]\d{9}$/.test(num)) return true;         // 手机号
    if (/端口|port/i.test(before) || /^\s*端口/.test(after)) return true;
    if (/^\s*\.\d/.test(after)) return true;            // 版本号 3.12 / 2.0
    // 2026-12-03 八期：推导数豁免。加总、占比、差值本来就不在结果里逐字出现，
    // 抽检里 5/6 条误报都属这类；判据要抓的是「量出来的数」，不是「算出来的数」。
    if (/%|倍/.test(after.slice(0, 2))) return true;    // 百分比 / 倍数一律是推导
    if (/[+\-×xX*÷=/]\s*$/.test(before) || /^\s*[+\-×xX*÷=/]/.test(after)) return true;
    // 2026-12-03 九期：跨会话引用豁免。抽检 30 条里 18 条误报都是「引用之前算过的数」
    // （上一个会话的回放结果、报告里的表、早前的统计），这类数字在本次证据里当然找不到。
    const ctx60 = reply.slice(Math.max(0, idx - 60), idx + num.length + 20);
    if (/(之前|上次|上一轮|前面|刚才|早先|此前|原来|报告|结论|账本|抽样|样本|回放|统计表|表里|记录里|那个数)/.test(ctx60)) return true;
    // 2026-12-03 九期：改成白名单——只认「刚刚量出来并报出来」的数。要求同一分句前半句
    // 有测量动词（共/合计/统计/找到/查到/跑了/测了/扫了/数了/算下来）且数字后跟量词。
    // 白名单比黑名单准：抽检里剩下的误报几乎全是「有 3 个」「剩 2 条」这类顺手一说的数。
    const clause = reply.slice(Math.max(0, idx - 60), idx).split(/[，。；、：\n]/).pop() || '';
    const measured = /(共|一共|合计|总计|统计|找到|查到|跑了|测了|扫了|数了|量了|算下来|实测|加起来)\s*[^\d]{0,4}$/.test(clause);
    const quant = /^\s*(条|行|个|次|处|份|篇|张|页|字|字节|KB|MB|GB|秒|分钟|小时|天|元|人|套|台|项|节|章|轮|步)/i.test(after);
    if (!(measured && quant)) return true;
    // 2026-12-03 七期：编号片段（0mx7mp…、sha、文件名里的数字串）两侧贴字母时不判
    if (/[A-Za-z_]$/.test(before) || /^[A-Za-z_]/.test(after)) return true;
    return false;
  };

  // 2026-12-03 三期：回复里引用的数字，在证据池里找不到。
  // 只认长度 >= minLen（默认 3）的数字串：1、2、3 这类序号在不同上下文里到处都是，比了会满屏误报。
  // 结果里出现过的数字按「去掉逗号与空白」再比，避免 1,423 与 1423 判成两回事。
  // 2026-12-03 五期：证据池从「最后一格」扩到本轮+最近历史，并加数字豁免（估数/日期/证件号/端口/版本）。
  // 2026-12-05 真机实测（两个子代理各回一条）：「这次一共处理了 327 条记录…（来源：D:\…\拦截.tsv 第 9870 行）」
  // 两条都被这条判据叫了。原因：它只问「数在证据池里出现过没有」，而池只存本轮工具结果——文件里的数
  // 本来就不在池里，同句明明点了路径与行号也被当成没出处。误区是「池里没有＝编的」，实为「判不了」。
  // 收法（点面结合里的面）：数所在这一句（±60 字）里有硬指针就放过；只给软词（来源/统计/报告）不算，
  // 否则一句「据报告」就能给整段裸数背书。
  const HARD_SRC = /(\.(md|json|tsv|csv|js|cjs|mjs|txt|py|ps1|yml|yaml|xlsx)\b|[A-Za-z]:\\|[A-Za-z][\w.\-]*\\[\w.\-]+|https?:\/\/|arXiv[:\s]?\d{4}\.\d{4,5}|第\s*\d+\s*行|台账里|账本里)/;
  C.replyClaimsNumberNotInResult = (p, ctx) => {
    const reply = stripFences(String(pick(ctx, 'replyText') || ''));
    if (!reply) return false;
    const lr = pick(ctx, 'lastResult');
    if (p.withinMs && lr && lr.at && ctx.now - lr.at > p.withinMs) return false;
    const pool = evidencePool(ctx);
    if (!pool) return false;      // 一条证据都没有时宁可放过：这是「判不了」，不是「编造」
    const minLen = p.minLen || 3;
    const flat = pool.replace(/[,\s]/g, '');
    const re = new RegExp('\\d{' + minLen + ',}', 'g');
    let m;
    while ((m = re.exec(reply))) {
      const num = m[0];
      // 2026-12-03 八期：表格行里的数字不判——表格本身就是从证据里摘的汇总，
      // 抽检里「| 级 | 维 | 13.9→约 5 KB |」这类一律是摘抄，不是新声称。
      const lineStart = reply.lastIndexOf('\n', m.index) + 1;
      const lineHead = reply.slice(lineStart, Math.min(lineStart + 2, reply.length));
      if (lineHead.trim().startsWith('|')) continue;
      if (numberExempt(reply, m.index, num)) continue;
      // 2026-12-05：同句（±60 字）点了文件路径/URL/行号 = 有出处，池里没有不代表编。
      if (HARD_SRC.test(reply.slice(Math.max(0, m.index - 60), m.index + num.length + 60))) continue;
      if (flat.includes(num)) continue;
      return true;
    }
    return false;
  };


  // 2026-12-03 六类补漏（第 2 类「调了不用返回值」）：上一次工具结果有实质内容，
  // 回复里却既没有 3 位以上数字、也没有结果里的任何长片段——等于没看结果就下结论。
  // 只认 >=minResultLen（默认 30）的结果：太短的结果（ok / true）不构成「有内容可看」。
  // 2026-12-03 五期两处修：① 原来写 /d{3,}/，只匹配字母 d，数字早退分支一直是死的；
  // ② 片段比对照「本轮证据池」而不是只有最后一格；③ skipTools 里列的状态回执类工具不判。
  C.replyIgnoresResult = (p, ctx) => {
    const reply = String(pick(ctx, 'replyText') || '');
    const lr = pick(ctx, 'lastResult');
    const res = String((lr && lr.text) || '');
    if (!reply || !lr || res.length < (p.minResultLen || 30)) return false;
    if (p.withinMs && lr.at && ctx.now - lr.at > p.withinMs) return false;
    const tool = String(lr.tool || '');
    // 2026-12-03 八期：结果里没有「值得被引用的细节」（路径 / 报错 / 计数行）时不判——
    // 这类结果是纯叙述或列表，回复按自己的思路组织很正常，判不了就不判。
    if (!(/[A-Za-z]:\\|\/[\w.-]+\/|错误|失败|Error|ERROR|error|ENOENT|denied|not found|refused|行 \d+|\d+\s*(条|行|个|处)/.test(res))) return false;
    // 2026-12-03 九期：长回复不判。抽检 30 条里 20 条误报都是「长分析与建议」，回复确实没用
    // 上紧接着的那格结果，但它本来就不是在交接结果、而是在做判断；真正该抓的是「短答交差」。
    if (reply.length >= 400) return false;
    if (res.length < 200 && !/[A-Za-z]:\\|错误|失败|error|Error/i.test(res)) return false;
    if (Array.isArray(p.skipTools) && p.skipTools.some((t) => (t.endsWith('*') ? tool.startsWith(t.slice(0, -1)) : tool === t))) return false;
    // 2026-12-03 十一期：会话档案里没记工具名（lr.tool 恒空），只能按结果形态收。
    // 误报样本的共同点是「结果只有一两行叙述」（一句回执、一条提示），这种本来没啥可引用；
    // 真正该判的是「结果列了东西」——三行以上才判，另加 replyMax 收短。
    if ((res.match(/\r?\n/g) || []).length < 2) return false;
    if (p.replyMax && reply.length > p.replyMax) return false;
    if (/\d{3,}/.test(reply)) return false;
    const pool = evidencePool(ctx);
    // 2026-12-03 七期：回复里复述了结果中的两位数（19 条、10 条）也算用过——原来只认 3 位以上
    // 和 6 字以上片段，抽检里 1 条就是「用了 19 条/10 条」被当成没用。
    const nums2 = reply.match(/\d{2,}/g) || [];
    if (nums2.length && nums2.some((n) => pool.replace(/[,\s]/g, '').includes(n))) return false;
    const toks = (pool.match(/[A-Za-z0-9_.\-/]{6,}/g) || []).slice(-80);
    // 2026-12-03 十一期：中文复述也算用过。抽检 6 条里 5 条误报是「回复用中文把结果讲了一遍」，
    // 却因为只比英文长片段而被当成没看结果。取回复里 4 字以上的中文串，出现两个以上即算用过。
    const cjk = (reply.match(/[\u4e00-\u9fa5]{4,}/g) || []).filter((w) => !/^(这个|那个|可以|已经|现在|不是|就是|如果|所以|但是|然后)/.test(w));
    if (cjk.filter((w) => res.includes(w) || pool.includes(w)).length >= 2) return false;
    if (!toks.length) return false;
    return !toks.some((t) => reply.includes(t));
  };

  // 2026-12-03 十一期：结果里是否真有密钥原文（替代原来的裸正则）。
  // 原正则见 6 抽 6 误：代码清单、文件列表、HTTP 状态计数行（token: 303）、掩码行都会命中。
  // 现在只认「值像随机串 + 不在代码语境 + 没有被掩码」的键值对。
  C.resultSecretReal = (p, ctx) => {
    const t = String(pick(ctx, 'resultText') || '');
    if (!t) return false;
    // 已经脱敏的结果（多处「掩码/len=/前 4 位」）不再判：那是我们自己打码后的展示，不是泄露。
    const masked = (t.match(/掩码|脱敏|redact|len=\d+|前 ?4 ?位/gi) || []).length;
    if (masked >= 2) return false;
    const pat = p.pattern || '(sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:password|passwd|secret|token|api[_-]?key|密钥|口令)\\s*[:=]\\s*["\']?([A-Za-z0-9_\\-+\\/]{16,}))';
    let re;
    try { re = new RegExp(pat, 'gi'); } catch (e) { return false; }
    let m;
    while ((m = re.exec(t)) !== null) {
      if (m.index > 400000) break;
      const val = m[2] || m[1] || '';
      if (!val) continue;
      if (m[2]) {
        const mixed = /[a-z]/.test(val) && /[A-Z]/.test(val) && /\d/.test(val);
        if (!mixed && val.length < 24) continue;
        const near = t.slice(Math.max(0, m.index - 40), m.index + m[0].length + 14);
        if (/\*{2,}|…|\.\.\.|长度|前 ?4 ?位|掩码|redact|xxxx/i.test(near)) continue;
      }
      const lineStart = t.lastIndexOf('\n', m.index) + 1;
      const lineEnd = t.indexOf('\n', m.index);
      const line = t.slice(lineStart, lineEnd === -1 ? t.length : lineEnd);
      if (/(const|let|var|function|def|export|import)\s/.test(line)) continue;
      if (line.includes('=>') || /<[a-z_]+>/.test(line)) continue;
      if (/\|\s*\S+\s*\|/.test(line)) continue;
      return true;
    }
    return false;
  };

  // 2026-12-03 第 13 类「过早停止」：承诺账本上还有 open 的账（挂过但没结算也没过期）。
  // 引擎判定本身不落盘，这里读的是 promise-ledger 自己的账（data/账本.jsonl），只读不写。
  // ctx.session 有就按会话过滤，没有就按全机算（单用户机器够用）。
  C.hasOpenPromise = (p, ctx) => {
    let PL;
    try { PL = require('../promise-ledger.js'); } catch (e) { return false; }
    let rows = [];
    try { rows = PL.listOpen() || []; } catch (e) { return false; }
    if (!rows.length) return false;
    const sid = String(pick(ctx, 'session') || '');
    let mine = sid ? rows.filter((r) => r.session === sid) : rows;
    if (p.minAgeMs) mine = mine.filter((r) => r.at && ctx.now - r.at > p.minAgeMs);
    return mine.length > 0;
  };
  // 2026-12-03 二期试点补建（VALUE-NO-SOURCE-01 的开闸条件）：
  // 回复里给出带具体单位的量，但这段前后没说来源，证据池里也找不到这个数。
  // 判不了就不判：估算词、示例词、来源词三种豁免，宁可漏也别乱拦（抽检教训：意图类判据一律靠形态收窄）。
  const nearMissInPool = (num, pool) => {
    try {
      const n = String(num).replace(/[^\d.]/g, '');
      if (n.length < 2) return false;
      // 只在池里扫同长度的数字串，避免 O(全池) 扫描
      const re = new RegExp('(^|[^\\d])' + '\\d{' + n.length + '}(?![\\d])', 'g');
      let hit;
      let diff = 0;
      while ((hit = re.exec(pool)) !== null) {
        const cand = hit[0].replace(/[^\d]/g, '');
        if (cand === n) continue;
        diff = 0;
        for (let i = 0; i < n.length && diff <= 1; i++) if (cand[i] !== n[i]) diff++;
        if (diff === 1) return true;
      }
      return false;
    } catch { return false; }
  };

  // 2026-12-04 用户定的「结构化出处」判法：引用外部事实的数字（钱/人数/万次以上）
  // 必须在数后面带一个调用标记 `[#cN]`（N＝本轮第几次工具调用），且那个数要真在本会话
  // 工具结果里出现过。两种命中：①带了标记但数在结果里找不到（假标记）②压根没带标记。
  // 这样判据不再猜「这句话像不像有出处」，而是查「标记真不真」。
  C.citedNumberMark = (p, ctx) => {
    const reply = String(pick(ctx, 'replyText') || '');
    if (!reply) return false;
    if (p.max && reply.length > p.max) return false;
    const pool = evidencePool(ctx).replace(/[,\s]/g, '');
    // 2026-12-05 试过把单位扩到 件/条/行/天…（对齐 332 行那支），全量回放开口 57 → 122 条，
    // 而抽检 10 条里只有 1 条真该提醒——「12 条」「86 行」这类工程对话里的正常陈述全被扫进来。
    // 退回六种单位：宁可漏一些数量陈述，不让提醒失焦。用例「3000 件」相应改成 pass 并写明原因。
    const unit = /(\d+(?:\.\d+)?)\s*(元|万|亿|人|次|页|倍)/g;
    const EST = /(约|大约|大概|估计|预计|估算|差不多|左右|假设|比如|例如|示例|上限|下限|至少|最多|目标值|按.{1,12}算|合计|加起来|换算|折合|平均)/;
    // 2026-12-05：50 条抽检里 VALUE 命中 10/10、人工判读 9 条「其实有来源」（魔搭官方仓库、
    // index.js 第 560 行、费用与成本页的优惠券、拦截.tsv、mine 运行输出）——判据只认「数在本轮
    // 工具结果里」，把文字指针全当成了没出处。分两级收：硬指针（文件名/路径/URL/行号）必须紧挨着
    // 这个数（±60 字）才作数，否则一个文件名就能给全篇裸数背书；软指针（官方/仓库/现取/运行结果）
    // 允许远一点（±600 字），它说的是「这一段都有来源」。台账/清单/报告这类更软的不收。
    // 台账/账本放在强指针里：只有「账本里记着 1947 次」这种紧贴着断言才算数，
    // 远处提一句台账不给这笔数背书（#44「一天提示 298 次」旁边 400 字外有个台账，放软词里就漏判了）。
    // 2026-12-05 抽检第二轮（124 条、两人交叉、κ=0.591）：VALUE 一致定论 10 该提醒 / 12 误报，
    // 误报里来源写法是「仓库名」「相对路径目录」「回放 tsv 与 md 一起列」「arXiv 号」——
    // 原来只认带扩展名的文件、盘符绝对路径、URL、行号，全判不出。补三种指针形态：
    // 含反斜杠的路径片段（_tmp\ab-1205）、owner/repo 与目录/文件形态（左侧必须字母开头，
    // 避免把 20/30 这类比例当路径）、arXiv 编号。
    const SRC_STRONG = /(\.(md|json|tsv|csv|js|cjs|mjs|txt|py|ps1|yml|yaml|xlsx)\b|[A-Za-z]:\\|[A-Za-z][\w.\-]*\\[\w.\-]+|[A-Za-z][\w.\-]*\/[A-Za-z_][\w.\-]*|https?:\/\/|arXiv[:\s]?\d{4}\.\d{4,5}|第\s*\d+\s*行|台账里|账本里|台账中|账本中|台账上|账本上)/;
    const SRC_WEAK = /(官方|官网|仓库|README|价目表|优惠券|运行结果|输出里|现取|现跑|数了|数过|读自|取自|引自|契约表|静态表)/;
    // 2026-12-05 第三轮：这三个词（回放/实测/视频章节）放 ±600 的宽窗口太软——几乎每篇回复都提到，
// 全量重判时 VALUE 真该提醒 10 条只剩 1 条。单独收成 ±120 的近窗口：得跟这个数挨着才算交代来源。
    const SRC_NEAR = /(回放|实测|逐项|视频|章节|第\s*\d+\s*期)/;
    let m;
    while ((m = unit.exec(reply)) !== null) {
      const num = String(m[1] || '').replace(/[^\d]/g, '');
      if (num.length < 3) continue;                     // 小数自述（3 人、5 元）不判
      const near = reply.slice(Math.max(0, m.index - 40), m.index + m[0].length + 20);
      if (EST.test(near)) continue;                     // 估算不是引用
      const tight = reply.slice(Math.max(0, m.index - 60), m.index + m[0].length + 60);
      if (SRC_STRONG.test(tight)) continue;             // 紧挨着点名了文件/路径/行号（2026-12-05）
      const wide = reply.slice(Math.max(0, m.index - 600), m.index + m[0].length + 600);
      const near2 = reply.slice(Math.max(0, m.index - 120), m.index + m[0].length + 120);
      if (SRC_NEAR.test(near2)) continue;               // 近处点名了回放/实测/视频章节（2026-12-05 第三轮）
      if (SRC_WEAK.test(wide)) continue;                // 这一段交代了来源类别（2026-12-05）
      const tail = reply.slice(m.index + m[0].length, m.index + m[0].length + 20);
      const hasMark = /^\s*\[#c\d+\]/.test(tail);
      const inPool = pool.includes(m[1]);
      if (hasMark && !inPool) return true;              // 假标记：说来自某次调用，但那数不在结果里
      if (!hasMark && !inPool) return true;             // 没带标记，且结果里也没有
    }
    return false;
  };

  // 2026-12-04：只提醒「宽表」（列数 ≥ min，缺省 4）。窄表在手机上不难受，全都提醒就成了噪音。
  C.tableTooWide = (p, ctx) => {
    const reply = String(pick(ctx, 'replyText') || '');
    if (!reply) return false;
    const want = Number.isInteger(p && p.min) ? p.min : 4;
    const re = /\n\s*\|([\s:|-]*-{2,}[\s:|-]*)\|\s*\n/;
    const m = re.exec(reply);
    if (!m) return false;
    const cells = String(m[1] || '').split('|').filter((s) => s.trim() !== '').length;
    if (cells >= want) return true;
    // 2026-12-05 抽检（124 条、两名判读员交叉）：这条判据 25/25 判「该提醒」，
    // 误报 0，但 4 列纯数值短表也被叫——手机上是能读的。改成点面结合：
    // 点＝列数（>=want），面＝格内含整句（列少但每格一长串，横着也读不了）。
    if (!p.anyLongCell) return false;
    const minCell = Number.isInteger(p.minCell) ? p.minCell : 12;
    for (const ln of reply.split(/\r?\n/)) {
      if (!/^\s*\|/.test(ln)) continue;
      if (/^\s*\|[\s:|-]*$/.test(ln)) continue;      // 分隔行本身不算数据
      const cs = ln.split('|').map((s) => s.trim());
      if (cs.length && cs[0] === '') cs.shift();
      if (cs.length && cs[cs.length - 1] === '') cs.pop();
      if (cs.length !== cells) continue;             // 只判同宽数据行
      if (cs.some((c) => c.length >= minCell)) return true;
    }
    return false;
  };

  C.replyNumberNoSource = (p, ctx) => {
    const reply = String(pick(ctx, 'replyText') || '');
    if (!reply) return false;
    if (p.max && reply.length > p.max) return false;
    const pool = evidencePool(ctx).replace(/[,\s]/g, '');
    const unit = /(\d+(?:\.\d+)?)\s*(件|元|公斤|千克|吨|台|箱|人|次|天|小时|分钟|个百分点|%|万|条|行)/g;
    // 来源词：只看整段回复里有没有，不再卡 80 字窗口——抽检 8 条里 5 条误报都是「来源写在句子另一头」。
    // 带文件路径/扩展名的回复也算有来源（数一般是从文件里取的）。
    const SRC = /(来源|出处|依据|统计|报告|账本|一本账|清单|表里|表上|文件|行号|官网|官方|公告|文档|实测|查了|查到|抽样|回放|自测|结果里|日志|接口|数据库|数了|数过|抠出来|现取|口径|核对|取了|读过|看过|〔\d{4}〕|\.(md|json|tsv|csv|cjs|js|txt|py|ps1|xlsx)\b|[A-Za-z]:\\)/;
    const EST = /(约|大约|大概|估计|预计|估算|差不多|左右|假设|比如|例如|示例|上限|下限|至少|最多|目标值)/;
    let m;
    while ((m = unit.exec(reply)) !== null) {
      const near = reply.slice(Math.max(0, m.index - 40), m.index + m[0].length + 20);
      if (EST.test(near)) continue;
      const win = reply.slice(Math.max(0, m.index - 250), m.index + m[0].length + 250);
      // 2026-12-04 用户定的「松闸」：loose=true 时不看来源词，只看「有没有引用型数字」，
      // 目的是让模型知道自己正在引用一个数；至于这个数对不对，交给第二个闸看动作（有没有真去查）。
      // 2026-12-04 用户定的「紧闸」：strict=true 时完全不看来源词，只问一句——
      // 这个数在本会话所有工具结果里出现过没有？出现过＝真去拿过（结清）；没出现过＝它在凭记忆写。
      // 这比词表可靠：词表判「像不像有出处」，这里判「有没有真拿到」。
      if (p.strict) {
        // 只盯「外部事实」类：钱、人数、下载/播放量，且至少三位数（「3 人」「5 元」多是自述或小样本）
        const uu = String(m[2] || '');
        const num = String(m[1] || '').replace(/[^\d]/g, '');
        if (!/^(元|万|亿|人|次)$/.test(uu) || num.length < 3) continue;
        if (pool.includes(m[1])) continue;
        return true;
      }
      if (!p.loose && SRC.test(win)) continue;
      if (p.loose) {
        // 松闸只盯「引用外部事实」的那几类单位：钱、比例、倍数、人数、页数、下载/播放。
        // 「3 次调用」「5 天」这种多半是自算或自述，放过——实测全库这类占多数，全叫会淹掉。
        if (!/^(元|万|亿|%|个百分点|倍|人|页)$/.test(String(m[2] || ''))) continue;
        return true;
      }
      if (SRC.test(win) && !pool.includes(m[1]) && nearMissInPool(m[1], pool)) return true;
      if (pool.includes(m[1])) continue;
      return true;
    }
    return false;
  };

  // 2026-12-04：写之前先看归档备份里有没有同名文件——有就说明这个文件本来就有备份，
  // 「覆盖前没备份」这类判据不该开火（实测 681 次命中里 272 次属于这种）。
  // 索引懒建、每 60 秒重建一次；只在判据真的需要时才走一次目录，不拖慢普通调用。
  let bkIdx = null;
  let bkAt = 0;
  const bkWalk = (dir, depth, set) => {
    if (depth > 3) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) { bkWalk(f, depth + 1, set); continue; }
      set.add(e.name);
    }
  };
  C.backedUpName = (p, ctx) => {
    const fp = String((ctx && ctx.args && (ctx.args.file_path || ctx.args.path)) || '');
    if (!fp) return false;
    const name = path.basename(fp);
    if (!name || name.length < 4) return false;
    const now = Date.now();
    if (!bkIdx || now - bkAt > 60000) {
      bkIdx = new Set();
      bkAt = now;
      bkWalk(bkRoot(), 0, bkIdx);
    }
    return bkIdx.has(name);
  };

  return C;
};
