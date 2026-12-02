# 更新记录

只记对外可见的变化：判据条数、引擎能力、安装方式、文档与站点。本机专用的个人习惯判据不在这里（它们不随仓库发布）。

## 0.8.3 — 2026-12-03

校验器跟上了引擎。装上用的人不受影响；照着 README 自己跑一遍自查的人，不再撞一片红。

- **`tools/validate.js` 白名单补齐**：`when` 认 `reply`；条件类型补 `resultIsError`、`resultHeadHit`、`resultLen`、`syncState`、`syncStatus`、`fpRepeat`、`switchAfterFail`、`rmRecursiveVar`、`gitForce`、`iexDanger`、`inSet`、`numericRange`；`scope` 从四档扩到八档。
- **包元数据对齐**：`core/pack.json` 20 → 23 条、`cross-call/pack.json` 4 → 6 条，和 `rules.json` 里实际的条数对上。
- **一条用例不再依赖当前目录**：`CAT-OVERWRITE-01` 判「目标文件比进程启动还旧」，用例原来拿相对路径 `README.md`，换个目录跑结果就变；改成需要真实文件，由 `_selftest-anchor.cjs` 用临时文件加拨旧的 mtime 验。
- **自测补三例**：真文件 mtime 拨旧、给跨调用判据喂一条历史记录（空历史会被判「跳过」而不是「放行」）、按判据自己的 `appliesTo` 选工具。
- README 的 `scope` 说明同步改成八档。

## 0.8.2 — 2026-12-02

判据看结构 + 总开关 + 十二条降为提醒 + 文档只讲自己（用例 347）。

- **`WIN-RMDIR-01` 从看字面换成看结构**：Unix 短集群（`-r` 与 `-f` 合写）、cmd 的斜杠递归开关、管道来源、变量里装命令再执行，四种以前拦不住的写法现在能拦。全量回放 43,335 次调用校正误报，第一版把 `Copy-Item … -Rec` 误判成递归删的 69 条抓到并修掉。
- **`WORK-EDIT-NO-SYNC-01` 改成比文件哈希**：原来靠会话历史判「改过引擎却没同步」，而同步命令自己也要过闸，改一次规则整个会话停摆、重启也不解。现在只比源树与宿主副本的内容哈希，并且只对写类工具生效、正文写明「本轮不发版」直接放行。
- **总开关**：`check.cjs --off` / `--on` / `--status`，等价于放一个 `GATE-OFF` 空文件；停用期间钩子一个都不注册。
- **十二条从 block 降为提醒**：`WIN-JSON-CN-PS1-01`（12 个包全量回放命中 1,773 次，全是正常读 JSON）等；拦不住的误拦不如不拦，留着提醒还能起提示作用。
- **`CORE-IEX-01` 与 `CORE-GIT-FORCE-01` 也改成看结构**：执行器必须出现在动词位置，带保护后缀的强推不算。
- **文档只讲自己**：删掉对标他人的段落。

## 0.8.1 — 2026-12-02

事后判据 + 按天只提一次真的生效（用例 324，本机含 mine 是 335）。

- **新增 `tool-post` 包（3 条）**：`POST-SILENT-FAIL-01`（返回成功但正文是报错原文）、`POST-EMPTY-OUTPUT-01`（结果几乎为空）、`POST-SECRET-IN-RESULT-01`（结果里带密钥）。
- **`dayRules` 从加上起就没进过判定**：折叠入口只查了按会话的集合，「按天一次」的判据一天里照旧刷几十上百次；修好后当天首次提醒、之后只记账本。

## 0.8.0 — 2026-12-02

换到这一版，你会感觉到三件事：引擎改成了多文件（可维护性），回复本身开始被事后记账，吵过头的提示会自己闭嘴。

- **引擎拆成五个文件**：`engine/judge.js` 从 1,615 行 / 80 KB 降到 789 行 / 40 KB，52 个判定条件按参数、文件、历史、命令分到 `engine/cond/{args,files,hist,cmd}.js`。改的是结构不是能力：3,342 条真实调用在新旧引擎上各跑一遍，2,037 行命中逐条零差异。
- **新增 reply 包（3 条）**：回复发出之后由宿主记账，不进对话——`REPLY-TABLE-MOBILE-01`（回复里排了表格，手机竖屏要横着滑）、`REPLY-CLAIM-NO-EVIDENCE-01`（说做完了但这一句里没有文件、命令或数字）、`REPLY-NEXT-STEP-MISSING-01`（收了尾却不交下一步）。要发话之前拦，用 CLI 的 `reply --text <草稿>`。
- **静默结账**：`data/settle-rules.json` 列出的判据只记账本、不占对话（首批 `WIN-SNIPPET-DATA-01`、`PUB-HOSTPATH-IN-CONTENT-01`）。改名单即时生效，不用重启；block 档永远不静默。
- **提示带「怎么改」**：命中提示新增四档 `apply`——`fill`（期望是个具体值，直接照 `suggest` 改）、`drop`（去掉什么）、`review`（结构问题，得人看）、`none`。账本消息里同时记字段名、期望值、实际值。
- **用例从真实行为流生成**：`tools/gen-cases.cjs` 把历史里真命中过的调用变成正例、把换工具的同调用变成反例，用例 301 → **323**，全部来自真跑过的数据。
- **体检与统计分列**：`tools/audit-struct.cjs` 报 id 前缀与目录错配（32 条，含 4 条 CAT-*）；`rule-stats` / `repeat-stats` 把「手写」与「生成器展开」分开报——生成器展开的 450 条里只有 9 条上过榜。
- **退役要交代接班人**：`tools/retire.cjs` 现在必须带 `--replaced-by` 或 `--no-replacement`，不再允许无声退役。
- **`tools/sync-profile.cjs` 不再猜 DSH_HOME**：没设环境变量就报错退出并给出两种用法；`--check` 只比对、真写盘前 exit（此前它会把「只比对」也写成真同步）。
- 现状：11 个包、手写 86 条、契约表展开后 **536 条**、用例 **323** 全过。

## 0.7.0 — 2026-12-02

换到这一版，引擎能看懂命令结构了，提示会告诉你哪个字段该填什么。

- `engine/cmd-shape.js`：解析命令动词、目标、重定向、管道、子表达式，`WIN-RMDIR-01` 从三种写法扩到十种（改前拦 5、改后拦 8）。
- 新判据 5 条：`CORE-IEX-01`（拦：字符串拼命令再执行）、`CORE-TIMEOUT-RANGE-01`、`CORE-ARG-ENUM-SET-01`、`CROSS-IDEMPOTENT-01`、`CROSS-SWITCH-AFTER-FAIL-01`。
- 提示带改法（字段 / 应该是 / 你给的是）、判据版本号与命中日志、13 条安全红线 `onError: block`。
- 七个新工具：preflight / repeat-stats / conflict / coverage / retire / stamp-version / sync-profile。
- 新增 `docs/根因码表.md`；退役 3 条出厂示例判据。

## 0.6.0 — 2026-11-30

- 判据库扩到 **10 个包、72 条**（手写 72 条，带契约表展开 521 条）：core 13→18、windows-powershell 16→17、doc-suite 3→4、dsh-host 3→4。
- **判据格式改成十项**：`id`/`title`/`when`/`appliesTo`/`condition`/`action`/`severity`/`scope`/`message`/`fix`。新增 `scope` 四档（contract / behavior / environment / preference），标明这条管的是契约、行为、环境还是个人偏好。
- **用例与出处搬出判据本体**：正反例移到 `dsh-judge-gate/tests/<包>.json`，事故出处移到仓库外的证据文件；`rules.json` 不再内嵌 `selfTest`、`evidence`。`tools/validate.js` 缺用例直接报错，不再只看字段齐不齐。
- 判定条件从十八种扩到 **四十种**：新增 `argSet`、`argEnumCaseMismatch`、`fileExistsBefore`、`calledSince`、`argTypeMismatch` 等，覆盖参数枚举大小写、跨调用先后、文件存在性。
- `schema/rule.schema.json` 与引擎对齐：条件 `type` 改用模式匹配，引擎加条件不用再改 schema；`scope` 进枚举。
- `node weakreferee-cli.js packs` 现在同时给「手写条数」与「契约表展开条数」，门面数字与本体一致。
- 两份清单（`packs/` 与 `dsh-judge-gate/rules/`）逐字节对齐，镜像校验一致。

## 0.5.0 — 2026-11-29

- 判据库扩到 **10 个包、64 条**：新增断言包 `assert`（5 条：零命中即通过、说状态没查、说跑过没执行、交付物没落盘、写文件没回读），与本机在跑的引擎保持一致。
- `tools/validate.js` 修两处：跑校验时会跳过本机专用包 `pref`；条件白名单补上引擎已支持但校验器不认的四种条件（`claimObjUnbacked`、`overwriteUnbacked`、`toolNameIn`、`editFanout`）。
- `windows-powershell` 包的 `WIN-SYSDIR-01` 补一条「该拦」自测（往 Program Files 拷贝），原来 5 条自测全是「该放行」，等于没验拦截。
- 对外文件去掉作者署名；许可证写法统一为 AGPL-3.0。
- 两份清单（`packs/` 与 `dsh-judge-gate/rules/`）重新生成，镜像校验恢复一致。

## 0.4.4 — 2026-11-28

- 判据库扩到 9 包 59 条（断言无据 5 条、历史带回输出、面板账本容错）。
- 在线索引页换标志，深底用浅色版。
- 规则缓存改跟文件时间戳走：手工改规则文件不必重启面板。
- `packs/` 与 `dsh-judge-gate/rules/` 拉齐，清掉对外文件里的本机私有路径。

## 0.4.3 — 2026-11-27

- 观察期引擎入仓（路径全走参数，仓库不带任何人的台账）。
- 误报治理：九处条件收紧，引擎补 `afterTool` 与 allowempty，抽判证据回填；退役只判意图不判动作的 `CROSS-CLAIM-01`（抽判 10/10 误报）。
- 加 `tools/notes.js`：会话里的错攒成候选，够次数再起草判据。
- 交付件改成空包：判据库给人挑，装上一照默认一条不装。
- 20 条判据说明补齐；入库卡死「必须写是哪个模型犯的」。
- 门面数字与真身对齐（38 条 / 展开 487），生成器入库。

## 0.4.2 — 2026-11-25

- 判据引擎加 `calledSince` 条件：支持「先做过 A 还没做 B」的组合判断。
- 跨调用判据 3 条：核对它说「改好了」是否真改了。
- DSH 左侧加判据面板入口：判据能逐条开关，账本能调动作，单条能删掉再恢复。
- 形态库加六类，实时记一笔这次属于哪种毛病。
- 安装包支持一键导出；README 加英文说明与可搜索关键词；索引页地址写进 README。

## 0.4.0 — 2026-11-25

- 第一个带安装包的版本：判据引擎随包发、判据清单可在线查看。

## 0.3.0 — 2026-11-23

- 建库：判据包 + DSH 插件 + skill。
- 判据库成形：15 条条目、目录页、投稿四道关；条目一律四行（判据 / 例子 / 边界 / 场景例），并写进机器校验。
- 引擎支持只装指定几条。

## 0.3.1 — 2026-11-24

- 引擎加 `argTypeMismatch`：参数类型与契约表不符。回扫 226 个会话、23523 次调用，命中 7 个键全是真错。
- 工具失败后又动同一文件，改成只记不拦（影子观测）。
- 加 `tools/mcp-descan.js`：装插件或接 MCP 前扫工具描述有没有夹带指令。
- 仓库根加 `package.json`，`dsh plugin add <仓库地址>` 能直接装。
- 本体与判据分离：按安装清单装判据，默认空。
- 加 `AGENTS.md`（给 AI 看的安装单，命令与验收都实测过）、加 MCP 服务器（不装 DSH 也能用同一份引擎）、命令行收进仓库。
