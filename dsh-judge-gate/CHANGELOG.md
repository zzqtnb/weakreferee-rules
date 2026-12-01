# 变更记录

只写「换到这一版会有什么不同」，不写内部重构过程。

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
