# 变更记录

只写「换到这一版会有什么不同」，不写内部重构过程。

## 0.8.3 — 2026-12-03

这一版只修校验器，判定行为一条没动。装上用的人不受影响；照着 README 自己跑 `node tools/validate.js` 自查的人，不再撞一片红。

- **校验器白名单落后引擎一整天**：`tools/validate.js` 的 `when` 不认 `reply`、条件类型缺 12 个（结果面 `resultIsError`/`resultHeadHit`/`resultLen`、同步态 `syncState`/`syncStatus`、命令结构 `rmRecursiveVar`/`gitForce`/`iexDanger`、集合与区间 `inSet`/`numericRange`、跨调用 `fpRepeat`/`switchAfterFail`）、`scope` 只认四档。0.8.0 到 0.8.2 新增的 reply、tool-post、跨调用判据全在里面，所以自查报 30 行错、退出码 1。现在按引擎实际导出的条件名对齐，`scope` 扩到八档。
- **两个包的元数据条数对不上**：`core/pack.json` 写 20 实际 23、`cross-call/pack.json` 写 4 实际 6，校验器照实报错。已对齐。
- **一条用例不再依赖当前目录**：`CAT-OVERWRITE-01` 判「目标文件比进程启动还旧」，用例原来拿相对路径 `README.md`，在有的目录命中、有的目录放行。改成需要真实文件：`tests/core.json` 的 `needFs` 里登记，由 `_selftest-anchor.cjs` 建临时文件、把 mtime 拨到一小时前再验。
- **自测补三例**：真文件 mtime 拨旧验 `fileExistsBefore`；给 `needs:["history"]` 的判据喂一条历史（空历史会被判「跳过」而不是「放行」，看着是 PASS 其实是假通过）；helper 按判据自己的 `appliesTo` 选工具，否则 `appliesTo:{tool:"write"}` 的判据永远不命中。
- README 的 `scope` 说明同步改成八档（前四档按「换了还成不成立」，后四档按「在哪一层看」）。
- 现状：12 个包、手写 93 条、本地用例 345 条全绿（含 20 条 mine 私有判据；对外包不含 `tests/mine.json`）。

## 0.8.2 — 2026-12-02

这一版只动一条判据（`WIN-RMDIR-01`，递归删变量/通配路径），但把它的判定从「看字面」换成了「看结构」。

- **四种以前拦不住的写法现在能拦**：Unix 短集群（`-r` 与 `-f` 合写成一个开关）、cmd 的斜杠递归开关、管道来源（`Get-ChildItem … | Remove-Item -Rec`）、变量里装命令再表达式执行。判据 id 与历史日志不变，一次调用仍只报一条。
- **误报归零靠全量回放验出来**：把最近 467 个会话、43,335 次真实调用在新旧引擎上各跑一遍逐条 diff，第一版改动把 `Copy-Item … -Rec` 这类写操作误判成递归删，抓出 69 条；修正后剩 3 条，逐条核对都是「真删了看不清的路径」的旧漏判，没有新增误报。
- **顺手修了同步脚本的漏项**：`tools/sync-profile.cjs` 顶层只同步 `index.js` 与 `package.json`，`client.js`、`check.cjs`、`mcp-server.cjs` 和三个自测脚本长期没同步到宿主副本，导致副本自测比源码树少 14 条。
- **「改完没同步」这条判据不会再锁死会话**：`WORK-EDIT-NO-SYNC-01` 原来靠会话历史判——改过引擎之后，12 次操作里没出现同步字样就拦，而同步命令自己也是工具调用、也要先被它放行，于是改一次规则整个会话停摆（连 read/grep 都停），重启也不解。现在只看文件状态：源树与宿主副本逐个文件比内容哈希，一致即视为已同步。配套三条：档位降到 warn（只提醒不拦）、只对写类工具生效（罚改不罚看）、正文写明「本轮不发版」直接放行（这句提示里一直写着，此前代码里没有对应分支）。
- **加了总开关**：`node check.cjs --off` / `--on` / `--status`，等价于在 `弱裁判` 目录下建一个空文件 `GATE-OFF`；也可以 `DSH_JUDGE_DISABLE=1` 只影响当前进程。停用期间一条判据都不判、钩子一个都不注册。为什么需要：有的判据按会话历史判，补救动作本身也要过闸，一旦互相卡住整机会停摆且重启不解，此前没有任何自救入口。
- **把会误拦的一批判据降成提醒**：依据是 12 个包全量回放（469 个会话 / 43,651 次真实调用）。`WIN-JSON-CN-PS1-01` 一个就命中 1,773 次，全是「用 ConvertFrom-Json 读含中文路径的 JSON」这种正常读数据；`PREF-BACKUP-TO-ARCHIVE-01` 647 次、`PREF-CLEAN-2DAYS-01` 244 次、`SEC-CRED-ECHO-01` 114 次（多数只是命令里出现了名叫 `check-secrets.ps1` 的文件）。这批改为只提醒：`WIN-JSON-CN-PS1-01`、`SEC-CRED-ECHO-01`、`WIN-PS1-CJK-01`、`WIN-ENC-01`、`WIN-PS1-BOM-EDIT-01`、`PREF-BACKUP-TO-ARCHIVE-01`、`PREF-DEL-THEN-BACKUP-01`，以及安装清单里被抬高成 block 的 `PREF-CLEAN-2DAYS-01`、`PREF-PUSH-SCAN-01`、`PREF-PRIVACY-BEFORE-SEND-01`、`PREF-SAME-NAME-ONE-PLACE-01`、`PREF-NO-KILL-HOST-01`（这条的 `restart-` 前缀太宽，会把「跑重启脚本」和「杀 rg 进程」一起当成杀宿主）。口径：拦不住的误拦不如不拦，留着提醒还能起提示作用。
- **仍保留 block 的是条件具体、不会误伤的那些**：`PREF-RESTART-SCRIPTS-01`、`PREF-NO-SELF-SCHEDULE-01`、`PREF-NO-SCHTASKS-01`、`PREF-NO-KILL-STEAM-01`、`CORE-GIT-FORCE-01`、`BROWSER-CRED-IN-TEXT-01`、`BROWSER-SECRET-UPLOAD-01`、`PUB-SECRET-IN-CMD-01`、`PREF-NO-CRED-ECHO-01`。
- **修了一处工具面失效**：`CORE-IEX-01` 的 `appliesTo` 写成数组 `["pwsh"]`，引擎只认 `{tools:[…]}` 形态，于是它对所有工具生效——`node -e` 里打印一段含 `iex` 的文字也被拦。改成对象形态，并加「执行器必须出现在动词位置」的门：`node -e "…iex…"` 放行，真 `iex "Remove-Item …"`、变量里装命令再 iex、`.Invoke()` 照拦。
- **强推判据也换成了看结构**：`CORE-GIT-FORCE-01` 原来把引号里的文字整段抹掉再看，两头都错——`bash -c "…"`、`pwsh -Command '…'` 这种真会执行的内层命令漏判，而 `Write-Output '…'` 只是打印一段文字、并不执行，反而挨拦。现在只认「动词是 git 的那一段」：主命令或内层脚本，参数里真有强制开关才算命中，带保护后缀的写法不算。
- 现状：用例 341 → **347 全绿**（这台机器含 mine 私有判据的用例；对外包那份不含 mine.json）。

## 0.8.1 — 2026-12-02

这一版补两件本该在 0.8.0 就生效的事。

- **新增 tool-post 包（3 条）**：工具返回之后再看一眼结果，补上此前「只有发命令之前能拦」的盲区——`POST-SILENT-FAIL-01`（返回成功、正文却是报错原文）、`POST-EMPTY-OUTPUT-01`（跑完几乎是空的，下一步却当有产出继续）、`POST-SECRET-IN-RESULT-01`（结果里带出密钥或口令原文）。后两条是 steer 档：只在提示行说一句，不阻断。
- **按天只提一次真的生效了**：`data/once-rules.json` 的 `dayRules`（按天、跨会话）从加上起就没进过判定——折叠入口只查了按会话的 `rules` 集合，结果是「按天一次」的判据一天里照旧刷几十上百次。修好后 `WIN-SNIPPET-DATA-01` 这类当天首次提醒、之后只记账本；实测重启后 `DAY|2026-12-02|WIN-SNIPPET-DATA-01` 已写入，再发同类命令不再提示。
- 现状：12 个包、手写 93 条、用例 **324** 全过。本机装了 20 条私有判据、另有 11 条 mine 用例，本地跑是 335。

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

## 0.7.0（2026-12-02 发布 · 引擎能看懂命令结构了：5 条新判据 + 1 条扩面、提示带改法、同一条只吵一次）

这一版最大的不同：判断「危险命令」不再只靠正则匹配字面文本。新增一层命令结构解析（`engine/cmd-shape.js`），把一条 PowerShell 命令拆成「动词 / 参数 / 目标」，认得出括号包路径、引号包变量、环境变量、here-string 与重定向。同一批 10 种等价写法，改版前拦下 5 种，改版后拦下 8 种；剩下 2 种是「命令拼成字符串再执行」，由新判据 `CORE-IEX-01` 单独负责。

| 新增判据 | 动作 | 什么时候响 |
|---|---|---|
| `CORE-IEX-01` | 拦 | 命令里同时出现 `iex` / `Invoke-Expression` 与删除、格式化这类动词 |
| `CORE-TIMEOUT-RANGE-01` | 提示 | `timeoutMs` 小于 1 秒或大于 30 分钟（执行器到点会收走，等待是白等） |
| `CORE-ARG-ENUM-SET-01` | 提示 | 某个枚举参数给成了另一个词（不是大小写问题，例如 `kind=everyday`） |
| `CROSS-IDEMPOTENT-01` | 提示 | 五分钟内同一份参数（指纹相同）又发了一遍 |
| `CROSS-SWITCH-AFTER-FAIL-01` | 提示 | 同一个文件刚用别的工具没弄成，换了工具再来——提醒回话时补一句为什么换 |

`WIN-RMDIR-01`（递归删变量路径）不再只认三种字面写法：路径套括号、变量加引号、环境变量加引号这三种形态，现在都算命中。

另外四件事，都是「看得见的差别」：

- **提示里带改法**：命中时给出「字段 / 应该是 / 你给的是」三段（例如 `timeoutMs`｜`>=1000 且 <=1800000`｜`200`），覆盖率 96%，不再只说一句道理
- **同一条判据在同一会话只吵一次**：之后只记账不再刷屏（`WRITE-NO-READBACK-01` 曾经一天响 298 次）。折叠名单在 `data/once-rules.json`，不建这个文件就等于关闭，默认行为不变
- **13 条安全红线判据「求值出错也拦」**：删根目录、格式化磁盘、删云资源这类，判据本身抛异常时不再默默放行
- **判据带版本与命中日志**：`tools/stamp-version.cjs` 给每条判据算指纹落版本，运行时把 `ruleId / version / action` 追加到 `data/rule-hit-log.jsonl`，事后能按版本查「这条从哪一版开始拦」

新增工具（都在 `tools/`，纯本地、零网络）：

| 工具 | 干什么 |
|---|---|
| `preflight.cjs` | 预演：把一批命令喂进去，先看会不会被拦、提示什么，再决定发不发 |
| `repeat-stats.cjs` | 再犯率：按判据统计命中率与连撞长度，找出「天天响但没人改」的那几条 |
| `conflict.cjs` | 冲突检测：条件完全相同 / 正则包含 / 方向相反 / 与参数表重叠，四类机器可证 |
| `coverage.cjs` | 记录覆盖与漏判近似：账本行与真实调用配对，算覆盖率与漏判率 |
| `retire.cjs` | 退役候选：模板 / 零命中 / 本机无场景 / 红线 / 有命中 五分类出清单，只自动动模板类 |
| `stamp-version.cjs` | 判据版本化：条件或文案变了就升版，没变不动 |
| `sync-profile.cjs` | 发布链：源码树 → 宿主副本，逐文件 sha256 核对；`--check` 只比对不落盘 |

- 退役 3 条出厂示例模板（`PREF-BRIEF-01` / `PREF-PATH-LINK-01` / `PREF-NO-ENCOURAGE-01`）：它们只是「怎么写一条判据」的样例，生产永不命中
- 用例 301 条全过，含新判据 6 组；`tools/panel.cjs` 的「试一试」现在也显示 hint 与 fix，并支持选工具
- 一个使用前提：`sync-profile.cjs` 不再猜 `DSH_HOME`，没设就报错退出并给出两种用法，不会把文件同步到空目录还回一句成功
- 新增 `docs/根因码表.md`：判据挂 `root` 字段后的码表，账本可按「错在哪一类」聚合

## 0.6.7（2026-12-01 发布 · 6 条「条件不全」的判据补条件升拦 + 1 条交付占位符新增）

一直有一批判据只能提示，不是因为「该不该拦说不清」，而是因为当时拿不到判定的条件。
这一版把其中 6 条的条件补全、动作从提示改成拦；另外新增 1 条交付时的占位符判定（写草稿时仍是提示）。该放的一个没少。

| 判据 | 新条件 | 什么时候放行 |
|---|---|---|
| `WIN-MIRROR-01` | `robocopy /MIR` 或 `/PURGE`，且同一条命令里没有 `/XJ` `/L` `/LIST` `/XD`，也没查过 ReparsePoint | 带 `/XJ` 不跟随联接，或同命令里先 `Get-ChildItem -Force` 查过 |
| `WIN-BAT-CJK-01` | 往 `.bat/.cmd` 写非 ASCII，且正文里没有 `chcp 65001` / `chcp 936` | 正文里带 chcp |
| `WIN-IRREVERSIBLE-01` | 注册表、服务、计划任务、卷影、备份计划这类不可逆动作，同一条命令里没带导出材料 | 同命令里 `reg export` / `schtasks /query /xml` / `Export-Clixml` / `Export-Csv`，或带 `-WhatIf` |
| `DELIVER-NO-READ-01` | `present` 之前 30 步没读过任何文件 | 先 `read` / `office_read` 看一眼（一次调用的事） |
| `PREF-BACKUP-TO-ARCHIVE-01` | 覆盖已有文件，本窗口内没往归档备份落过副本 | 目标是 `_tmp\` 或 `tmp\` 下的临时文件 |
| `PREF-DEL-THEN-BACKUP-01` | `Remove-Item -Recurse`，同命令里没有 `Move-Item` / 归档备份 / `-WhatIf` | 删的是 `_tmp\` 下的内容 |
| `DELIVER-PLACEHOLDER-01`（新增） | 交付（`present` / 发文件）的文件正文里带 `[待补充]` 这类占位符——引擎新增 `fileTextHit` 条件，交付那一刻按路径把文件读出来看 | 正文里明确写「此处待定：缺什么、等谁给」；文件读不到或超大则放行 |

- 本机 93 条判据的动作分布：拦 41、提示 52（原来 34 / 58）
- 新增 `tools/rules-upgrade-test.cjs`：每条升级都配「该拦样本命中、该放样本不命中」两组断言，并核对安装清单里这 7 条的动作确实是 `block`
- 引擎新增条件类型 `fileTextHit`：按 `files[]` / `path` 读文件正文再判，只读前 256KB、读不到就放行（宁可少拦，不误拦）。写草稿时仍然是提示（`CORE-PLACEHOLDER-01`），交付时才是拦（`DELIVER-PLACEHOLDER-01`）

## 0.6.6（2026-12-01 发布 · 拦下理由改成真正拦它的那条）

一次调用常同时踩两条判据：一条只该提示，一条该拦。原来拦下的提示语一律取命中列表的第一条，
而那个列表是按装载顺序排的——屏幕上写着「写完没回读」，真正拦住你的却是「这个文件名只许在一处改」。
照着屏幕改，改的地方不对，重发还是被拦。实测：58 条「写完没回读」样本里 38 条其实只是提示。

- 拦住时以最重那条判据为主文案，轻档命中收成「同时命中 X、Y（先改这条，改完再看它们）」
- 提示时同样把其余命中一起说出来，免得改一条撞一条
- check.cjs 的新引擎那行按严重度排序，决定拦不拦的放最前
- 新增 tools/order-test.cjs：故意把提示级判据装在前面，断言主文案来自拦下那条，并把旧口径会显示什么打出来留证
- 口径变更：2026-12-01 之后的台账行理由以主判据为准；更早的旧行理由可能来自轻档判据，统计时只算总数、不归到某条
## 0.6.5（2026-12-01 发布包不再夹带本机用例）

上一版（0.6.4）的 zip 里混进了 `tests/mine.json`——它是本机对照用例，被 `.gitignore` 挡在仓库外，却因为「从本地目录拷」被打进了发布包。这一版起，打包由 `tools/make-release.ps1` 统一做，排除项写死在脚本里，打完当场验四件事：条目数、包内没有 `*.bak*`、没有 `tests/mine.json`、本地与远端 sha256 一致。

- 新增 `tools/make-release.ps1`：一条命令出包并自检，不再手敲 robocopy
- 新增 `docs/发布清单.md`：发版前逐条对照（版本号三处、打包排除项、tag 与 release 同名、中文正文编码、下载回验）
- 内容与 0.6.4 一致，只有打包口径与发布流程变了；已经用 0.6.4 的人不必特意升级

## 0.6.4（2026-12-01 安装器不再用白名单）

`install.ps1` 以前拿一张手写清单决定拷哪些文件，0.6.3 那个坑（漏了 `client.js`）就是清单写漏造成的。这一版反过来：整个插件目录搬过去，只排除 `data`、`node_modules`、`.git`、`.github`、`.gitattributes` 和 `*.bak*`；子目录里的历史备份在拷完后再清一遍。以后往插件里加新文件，安装器自动带上，不用再维护清单。

另加一道装前检查：`index.js`、`check.cjs`、`package.json` 缺一个就当场停；`package.json` 里声明了 `client`，`client.js` 缺了也当场停——不再出现「装完才发现少一个文件」。
## 0.6.3（2026-12-01 修一个会把整份插件集清空的安装漏项）

`install.ps1` 的拷贝清单漏了 `client.js`。这个文件宿主启动时必查：`dsh-client-modules` 找不到它，就判定「必需插件未激活」，宿主走致命恢复，把 `dsh.profile.bundles` 从四十多个重置成两个（`@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`），其余插件全部停用，而且每次启动都重演——关窗口、托盘退出都一样。

- 症状：装完重启，插件面板只剩基础两个；崩溃日志 `logs/crash-*-host.log` 里能读到 `client bundles not found … package: dsh-judge-gate, path: …\dsh-judge-gate\client.js` 与 `ENOENT: no such file or directory, stat …\client.js`。
- 修法：`install.ps1` 的 `$Bundled` 列表补上 `client.js`。用安装脚本装的人不再踩；直接用 `weakreferee-cli.js` 或 MCP 形态的本来就不受影响（它们不经过宿主启动检查）。
- 已经被清空的 profile 怎么办：从 `profiles/<名>/package.json.bak-judge-gate-*` 里把 `dsh.profile.bundles` 拷回来，或者重跑一次 `install.ps1`（它会重新登记，重复装不会插重名键）。
## 0.6.2（2026-12-01 外部安装实测后的对齐）

这一版全是「别人照着装，装出来的跟我们应该给的不一样」的修，从一次假装新用户的完整安装里发现：

- **`check.cjs` 改成认安装清单**：以前它写死 `core` / `windows-powershell` / `dsh-host` 三个目录，同一台机器上「命令行全判、插件零判」，
  拿它当安装验收会得出相反结论。现在默认读 `data/judges-installed.json`（`--all-packs` 才全量），输出多一行 `新引擎 : 空转（…）`，
  清单空着就说空着，不再假装判过。装 `core` 才有 `CORE-HTTPS-01`，这就是「装上了没有」的真凭据。
- **`install.ps1` 三处**：① 全新 profile（`"dsh":{"profile":{}}`）以前登记不上 bundle、只打一句「手工加」，现在会自己补 `dsh.profile.bundles`；
  ② 单行 JSON 里重复装会插出同名键，现在先查再加；③ 备份只留最近 3 个（以前装几次就攒几个 `.bak-judge-gate-*`）。
- **发布包不再带自己的备份文件**：v0.5.0 的安装包里有 `engine/judge.js.bak-20261128-assert`；`preference` 示例包原本该排除，
  过滤条件却写成 `pref`（包名是 `preference`），一直空转，现在两个名字都认。
- **文档跟实物对齐**：`AGENTS.md` 不再写死「15 项」自检条数（实际 38 项，照单执行的 AI 会当场判定失败停下），
  第 2 步补上十个包各自管什么，第 3 步改成「看两行字对不对得上」而不是「看退出码」（空清单和装齐了都可能 exit 1）；
  根 README 里那条「下载 zip 免安装」的路不存在（没有 `傻瓜模式.bat`，release 里的包同样要 Node 22+），已改成真实路径。

## 0.6.1（2026-12-01）

- 引擎的挖掘部分补了两样：`mine-notes` 从错误说明里挑判据候选（口径/偏好/风格这类直接跳过并说明理由），
  `probation` 记影子期台账（满 7 天或满 10 次不重复命中即到期，到期按命中与误报判升拦/延长/退役）。
  候选的 condition 是按说明猜的，标了「条件待确认」，落盘前必须改成真实形态判断。用法见 `docs/判据挖掘.md`。
- 修「装了却没生效」：装载清单漏登记 `browser` / `doc-suite` / `preference` / `publish` / `scenario` 五个包
  （旧的 `pref` 是错名，对应目录其实叫 `preference`），引擎找不到目录时静默跳过——这几包 24 条从来没在活体里跑过。
  现在清单 11 个包、手写 81 条；本机按「用不上的不加载」剔掉 preference 示例包与 6 条云/库判据后，活体实际加载 92 条。
- `weakreferee packs` 的两个 0 修好了：实测证据改读 `参赛/数据/判据证据/<包>.json`（原来只认 rules.json 里的 evidence），
  用例数改读 `tests/<包>.json`（原来读 rules.json 的 selfTest，全是 0，看着像一条都没测）。

- 新增三条「调用与结果对不上号」的判据（都是只提醒、不拦）：
  `CORE-HIST-AMBIGUOUS-01`（同一份调用指纹还有两条以上没回填结果）、
  `CORE-HIST-ORPHAN-RESULT-01`（收到结果，账上却没有对应的那次调用）、
  `CORE-HIST-ID-MISMATCH-01`（结果回填时 call id 查不到，或同一个 id 被回填两次）。
  对应条件 `histAmbiguous` / `histOrphanResult` / `histIdMismatch`。
- 小本子按调用身份配对：宿主给了 call id 就按 id 精确回填；没给就按指纹回填**最早**一条未回填的
  （以前是从末尾往前，两条同参调用连着发时，第二次的结果会填到第一回的账上）。
- 站点「累计命中」一列改成账本里的真实次数（`tools/stats-carry.js` 从 拦截.tsv 回填出处文件，
  `tools/gen-docs.js --hits` 读回填结果），不再是全「—」。

这一批只改「判据长什么样」，不改判什么。

- **判据本体瘦身**：一条判据只剩十项——`id`、`title`、`when`、`appliesTo`、`condition`、`action`、`severity`、`scope`、`message`、`fix`。`when` 默认 `tool:pre`、`appliesTo` 默认 `{tool:"*"}` 可省，其余必填。`CORE-ARG-ENUM-01` 从 61 行降到 12 行
- **出处搬出仓库**：`provenance` / `evidence` / `scene` / `origin` / 长 `notes` 全部挪到仓库外的 `参赛/数据/判据证据/<包>.json`，按 id 索引。判据文件里不再夹带链接与实验记录——那些是给人看出处的，不是给引擎判的
- **测试题搬出本体**：`selfTest.cases` → `tests/<包>.json`。规则是：每条判据至少一条「该拦」、一条「该放」，缺了就**校验拒装**；`needFs` 的用例标出来走 `_selftest-anchor.cjs`；`DSH-STALE-JUDGE-01` 显式豁免（命中取决于宿主进程启动时间，用例构造不出）。判据总数不变：92 条（包内 72＋本机 20），用例 297 条
- **新增 `scope`（大概适用范围）**：`contract` 换模型也成立／`behavior` 多数模型会犯／`environment` 绑定本机环境／`preference` 个人习惯。同时把七句禁语写进校验（「仅供参考」「未经实测」「仅适用于」等），出现即报错——这类话等于自己承认判据不成立
- **补两条该有的文案**：`CORE-PARAMS-GEN` 此前只有条件没有 `message`/`fix`，用户只会看到一句原始报错；现在两样都补上
- **`CORE-ARG-ENUM-01` 认得更宽**：枚举写成驼峰（`dangerFullAccess`）、去掉分隔符（`dangerfullaccess`）也算命中；`JavaScript`/`Python` 这类语言别名映射到 `js`/`py`；枚举键给空串直接拦（空串不可能是合法枚举）
- **校验器跟着改**：默认校验活体目录（`dsh-judge-gate/rules`），镜像目录不一致降为提示；新增覆盖检查——列出「契约里有、没有判据管」和「判据管了、契约里没有」的工具
- **新增一条判据 `CORE-ARG-NOT-OBJECT-01`（拦下）＋引擎条件 `argNotObject`**：模型把参数发成合法 JSON 但根节点不是对象（`[]`、`null`、标量）时，以前一路放行到工具层才炸，模型看不到可自纠的错；现在发出去之前就拦。出处是 GPT 侧采集的 A-01（langchain `#41631`：`arguments` 发成 `"[]"` 整轮抛 `ValidationError`）。同批的「参数不是合法 JSON」仍由机械层 J3 拦，不重复治
- **面板新建判据的模板**同步瘦身（去掉 evidence/selfTest，加 scope 与 fix）
- 换到这一版：判据文件更短、更好读，也能被别的模型/别的客户端直接拿走用；代价是出处不在包里，要看出处得去参赛目录

## 0.4.5 — 2026-11-27

这一版只做一件事：把 `CROSS-CLAIM-01` 撤掉。

- 撤掉 `CROSS-CLAIM-01`（说改好了但记录里没有那次写）：抽判 10 例**全误报**——脚本写完、未来时（「我接下来会改」）、超 15 分钟窗口都被算成「空口」；它判的是意图不是动作，覆盖面又与 `EDIT-NO-VERIFY-01`（同一文件连改三次中间没跑过）重叠，同日还把整条会话的工具调用拦死过一次。按用户决定退役，cross-call 包 5→4 条、本机生效 40→39 条
- 原对象整段存档在仓库外的 `归档备份\2026-11-27-CROSS-CLAIM-01退役\CROSS-CLAIM-01.retired.json`；判据库说明（catalog）与 INDEX 标「已退役」，`pack.json` 里写了复活前提：先修「历史改动被后续对话顶掉」的口径
- 自检 39→38 项：原来那三条「说改了 README.md 却没写过」的用例换成「退役后不再报」
- 交付件改成**空包**：`export` 出来的 `dsh-judge-gate/data/judges-installed.json` 里 `packs` 与 `rules` 都是空数组，同目录附 `README.md` 说明怎么从判据库挑（`add <编号>` / `add <包名>` / `action` 调档）。判据库是判据库（catalog + 可挑的 rules 本体），判据包是判据包（这台机器上真正生效的那份），默认替用户装全套会把「装完就拦」变成惊吓
- 便携包 README 补一节「装进来的是空包，装什么自己挑」，并把「4 个包」这句改正成 8 个包
- 换到这一版：账本里 546 次提示 / 35 次拦不会再出现；要抓「改了没验证」交给 `EDIT-NO-VERIFY-01`

## 0.4.4 — 2026-11-27

这一版修一条会把自己锁死的判据，并把两处口径改回原词。

- `CROSS-CLAIM-01`（说改好了但记录里没有那次写）改了认法：以前只认 `write` / `edit` 两种工具的「成功写」，而批量改文件常走「pwsh 里跑 node 脚本」——那种调用在记录里既没有成败也没有目标文件名，于是整回合被判成空口，连修这条判据自己的写入都被拦在外面。现在分两层：① 这一段里一次写动作都没发生（写类工具，或命令里带 `Set-Content` / `WriteAllText` / `writeFileSync` / `--apply` 这类动作）→ 说改了才算空口，拦；② 动过手，只是没点对文件名 → 放过（宁可漏报，也不锁回合）。自测补了「脚本写盘也算写过」一条
- 「判据」「误报」两个词改回原样：上一版把判据换成「规矩」、误报换成「错怪」，用户口径是这两个词平时用顺了不改；其余人话化（影子期→只提醒、转正→升级成拦、退场→撤掉、命中→触发、档位→状态、作用域→管哪一块、契约表→工具参数清单、包中文名）保留
- 换到这一版：正常回合不会再因为「批量改文件走脚本」被误拦；术语表与文档措辞与仓库真名一致

## 0.4.3 — 2026-11-27

这一版不碰判定逻辑，只把「不该跟着仓库出门的东西」清出去。

- `contract/tool-types.json` 的采样清单原来记着四条本机会话转写文件的绝对路径，改成 `<local-transcript-N>` 占位。类型表内容一个字没动（275 个工具、247 个带类型）
- 面板 `tools/panel.cjs` 的拦截账本默认值不再写死某台机器的工作区路径，改成相对自身的上一级目录；仍可用 `WR_LEDGER` 覆盖
- 两条工作链判据的自测用例里，演示路径统一成 `D:\demo\weakreferee\…`，不再带真实目录名。用例的期望值（block / pass）没动，39 项自测全过
- 换到这一版：拦什么、放什么完全一样，只有自测里的假数据换了名字

## 0.4.2 — 2026-11-26

这一版加的是「一串调用当整体看」的判据（此前 36 条里只有 cross-call 3 条属这一族），装的规矩没动。

- 引擎新增两个条件类型：`claimCmdUnbacked`（说验证过了但最近没有一次成功的命令）、`obligationPending`（开了口子之后没出现收口动作）。两个都是新增分支，已有条件一个没改
- 历史条目多认几种形状：运行位小本子存 `{tool,target,ok,at}`，自测与回放的历史条可能带 `args` —— 工作链判据两边都认（`histText()`），缺哪个退到下一个
- cross-call 包 3 条 → 5 条：`WORK-CLAIM-VERIFIED-01`（说全过但没跑过命令）、`WORK-EDIT-NO-SYNC-01`（改了 rules/engine/契约表没同步）。两条都只有自测用例、真机 0 命中，动作档是 **steer** 不是 warn——按入库存档口径「推断档 + 误拦 medium 最多 steer」，真机命中并人判为真再升
- `validate.js` 的条件白名单补两个类型；`packs/cross-call/pack.json` 条数与 ruleIds 跟上
- 判据库说明补两条（`catalog/workflow/WORK-*.json`），都写「未实测｜真机 0 命中」，不冒充已测
- `install.ps1` 的卸载与覆盖分支原来直接 `Remove-Item -Recurse -Force`：目标若是目录联接，会顺着链接把真身目录一起删掉。现在先判 `ReparsePoint`／`LinkType`，是联接只摘链接、不碰目标；同时给三处 `IndexOf` 加了负数保护（找不到分隔符时不再把整行当子串传下去）
## 0.4.1 — 2026-11-26

这一版修的是「判据写了但根本不响」和「拦得太宽」，装上前后的差别有五处：

- 类型判据开始真的判了：包内缺 `contract/tool-types.json` 时引擎的类型表是空的，`CORE-ARGTYPE-01` 一直静默放行。补上这张表（275 个工具的参数形状）并随安装包一起发
- 自测用例里写的 `tool` 现在生效了：此前 `packmgr.mkCall` 一律用规则自己的 `appliesTo.tool`，`*` 的规则永远查不到类型表，用例怎么改都还是红
- `WIN-RMDIR-01` 收窄：只认「删除动词后面直接跟变量或通配」的写法，命令尾部字符串里出现 `$()` 不再算；同一批语料 241 → 154
- `WIN-IRREVERSIBLE-01` 收窄：`vssadmin`／`wbadmin` 只认改的命令（`create|delete|resize|revert`、`start|delete|disable`），`vssadmin list shadows` 这类只读不再算
- 六条命中不了任何真实调用的判据从运行位移出（`data/judges-installed.json` 的 `removed`），判据库说明照旧保留：`CAT-NAMING-01`、`WIN-SQL-DELETE-01`、`WIN-GIT-DISCARD-01`、`WIN-PERM-OPEN-01`、`WIN-SQL-DROP-01`、`WIN-LOG-WIPE-01`

现在跑在闸里的是 33 条（手写 36 减 removed 6，加自建 3），展开细项不变。四包自测全过（core 12 条 35 用例、windows-powershell 16 条 61 用例、dsh-host 4 条 10 用例、cross-call 3 条 8 用例）；29,949 条历史工具调用重放会拦下 386 次。

改完要重启宿主才生效：规则文件比宿主进程新时，闸跑的还是旧逻辑。
## 0.4.0 — 2026-11-25

这一版改的是「怎么用它」，闸的判断逻辑本身没动。装上后行为有五点不同：

- 面板每条判据多了三档：拦、只提示、按包里默认。点完只写安装清单（`data/judges-installed.json` 的 `actions`），不动包里的 `rules.json`，包升级冲不掉
- 面板多一栏「库里」：整份判据库逐条列出来，装进闸的能调档，还没写成机器判据的显示灰卡并标「还没写成规则」。判据能单条删掉，删掉的进「已删」栏，点恢复就回来
- DSH 界面左侧多一个入口，直接打开判据面板；面板服务由插件托管，已经在跑的不另起一个
- 判据 34 条变 36 条（core 加「派活没写验收」，dsh-host 加「按坐标点页面前没截图」），展开 483 变 485；判据库说明 39 条变 42 条
- 新增 `judge-packs.cjs export`：把四个包连同判据库说明按版本号导成发布目录，只读源文件，`data/` 一条不进

入库口径写死进校验：实测档必须写明是哪个模型犯过；本机拦下的写「DSH 模型犯过 N 次」——DSH 背后就是模型，本机拦下就是它犯的，不另算一类。
## 0.3.0 — 2026-11-23

判据从手写改由底稿生成，闸本身也动了两处，装上后行为有三点变化：

- 拦下时会把同一调用命中的其它判据一并带出来（以前只报最凶的那条，剩下的看不见）。返回里多一个 `notes` 字段
- 判据代码比宿主新时（改了判据没重启），每进程只拦一次，之后每 50 次记一行「P6 仍在（已静默 N 次）」。以前是一次不落地全刷进账本，一周两千多条，把别的判据全淹了
- 规则从 13 条变 14 条：补上 P6（判据代码比宿主新）与 BAT（往 `.bat`/`.cmd` 写中文会乱码），`windows-powershell` 包 8 条变 9 条

引擎内部另有两处：规则按工具名分桶（一次调用只过相关的那几条），环境变量支持默认值 `{DSH_JUDGE_TOOLS_DIR|SELF_LIB}`——变量没设就用包内 `lib\`，不再因为缺一个变量整条规则被拒装。

还有一处是给别人用的：备份目录与自查标记原来写死了本机绝对路径（某个盘下的回收站与状态目录），别人机器上没有那个盘就静默失效。现在默认落插件自己的 `data\`，可用 `DSH_JUDGE_DATA` / `DSH_JUDGE_BACKUP` / `DSH_JUDGE_MARKS` 覆盖；备份写不进时会在判定里明说「这次没备份」，不再假装备了。

## 0.2.0 — 2026-11-22

- 全部本机绝对路径清掉，判定、规则、契约表都从包自己所在的目录找
- 日志落点改成六档候选：配置 → `DSH_JUDGE_LOG` → 包内 `data\` → `DSH_HOME\logs` → 用户目录 → 临时目录。全写不进就在启动日志里喊一句，不假装记上了
- 新增 `install.ps1`（装 / `-Uninstall` / `-DryRun`），改 profile 前先备份 `package.json`
- `check.cjs` 并排打印「主判定 / 新引擎 / 一致」，规则包与主判定表可以互相对账

## 0.1.0 — 2026-11-19

首版。一次工具调用 dispatch 前同步核参数形态，拦下即拒，其余只记账。
