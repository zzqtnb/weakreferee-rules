# 弱裁判 · dsh-judge-gate

一个挂在 DSH 工具调用路上的闸：**调用前同步核参数，拦下才拒，其余只记账**。

判定只看机器当场能判的东西——缺必填键、形近错键、多余键、非法 JSON；写文本文件漏 `-Encoding`；给 PowerShell 自动变量赋值；往 `.ps1` 写中文不带 BOM；往 `.bat`/`.cmd` 写中文（控制台按 GBK 读，必乱码）；判据代码比宿主新（改了没重启，闸跑的还是旧逻辑）；一次写了多个文件没备份；命令里有删/改绝对路径的文件动词而没先备份。判不了的它不猜，只记一行。

包里带十个判据包（`rules/` 下各一个目录：assert、browser、core、cross-call、doc-suite、dsh-host、preference、publish、scenario、windows-powershell）。**条数与包清单不写死在文档里**——跑 `node tools/judge-packs.cjs list` 看这台机器装了哪些，或读 `rules/manifest.json` 看一共能装哪些。

包里自带全部运行零件（判据代码、引擎、规则包、契约表），**装到哪台机器都从自己所在的目录找**，不认本机路径。

---

## 装：三行

在 cmd 里逐行跑（Windows 自带 PowerShell 就够）：

1. `git clone https://github.com/zzqtnb/weakreferee-rules.git "%USERPROFILE%\weakreferee-rules"`
2. `powershell -NoProfile -ExecutionPolicy Bypass -File "%USERPROFILE%\weakreferee-rules\dsh-judge-gate\install.ps1"`
3. 完全退出 DSH（含托盘图标）再打开 —— 这一行是动手，不是命令

没有 git 就下 ZIP（仓库页 Code → Download ZIP），解压到 `%USERPROFILE%\weakreferee-rules`，第二行的路径照上面写。

装完你会看到 `STEP 1 … STEP 8` 和一行 `自检通过`。装到一半报错，`install.ps1` 不会留下半死状态：`package.json` 每次都先备份成 `.bak-judge-gate-<时间>`，删掉插件目录即回到装之前。

若 `DSH_HOME` 没在环境变量里（非桌面版启动方式），第二行后面补 `-DshHome "<你的 dsh 数据目录>"`。

---

## 验一句

```bash
node tools/fixture-guard.mjs      # 假宿主夹具：不重启就验事前守卫会不会拦（空账放行 / block 账拦一次 / 拦过降级 / warn 账不拦 / 提示回到模型）
node tools/fixture-hotreload.mjs  # 热加载夹具：改 rules.json → 规则真的换了；写坏了 → 整批不换、旧规则继续跑
```

它用真的 `ctx.tools.guard` 注册回调，拿假 `exec` 直接调，账本落在临时目录。改完守卫、重启之前先跑这一条——很多问题只在这里才看得见，别等到重启后。

## 改判据不用重启

插件盯着每个包的 `rules.json`（含 `data/custom/*/rules.json`），改完两秒内生效。换规则前会先把每个文件解析一遍：哪个包写坏了就整批不换，旧规则继续跑，账本记一行「热加载失败」——一个逗号不会把闸静默关掉一角。改 `index.js`（引擎与钩子）仍要重启。

```
node "%USERPROFILE%\weakreferee-rules\dsh-judge-gate\check.cjs" pwsh "command=Out-File D:\a.ps1 -InputObject 中文"
```

会打印并排的两行判定（主判定 / 新引擎）和「一致」，被拦时退出码 1。

`node "<插件目录>\check.cjs" --selfcheck` 只查零件齐不齐，不判任何调用——装完自检跑的就是它。

---

## 账本在哪

每判一次落一行 tsv：时间、工具、结果、判据号、一句说明。默认写在 `<插件目录>\data\拦截.tsv`；那个位置写不进就按下面「配置」一节的顺序换个地方，并在启动日志里说是哪一个。

「结果」四档：`拦下`（调用被拒，模型会改写重试）、`提示`（只提醒，照常执行——影子期与 warn 档都落这里）、`通过`（判了没命中）、`未验`（判据要现场条件，比如文件在不在，当场判不了，不算通过）。

想统计「某条判据撞了多少次」，按说明列里的判据号数行，别只看结果列——影子期命中落在「通过」里。

## 今天响了什么：一条命令

```bash
node tools/hits.cjs                    # 今天，前 5 条，带各自最近一次原话
node tools/hits.cjs --days 3 --n 10    # 最近三天
node tools/hits.cjs --rule PREF-NO-STRAY-BAK-01   # 单条判据的全部原话（--full 不截断）
node tools/hits.cjs --status 拦下      # 只看拦下的
node tools/hits.cjs --all              # 全部列出来
```

它只读账本，不改任何东西；先给总数（提示 / 拦下分开），再按次数排序列出判据、每次命中的说明原文。账本在别的路径时用 `--tsv <路径>`。

---

## 万一它把活拦死了：一键停用

有一类判据按「会话历史」判（改过规则或引擎之后，一段时间内没出现同步动作就拦）。这类判据有个通病：执行补救动作本身也是一次工具调用、也要先过闸；万一补救动作也被拦，整个会话就停摆——连读文件、搜字符串都不行，重启也不解。

所以留了总开关，任一生效就整体不判：

1. **建一个文件**（被锁死时最省事，不用改代码）：在 `弱裁判` 目录下新建空文件 `GATE-OFF`；资源管理器右键新建即可
2. **命令行**：`node check.cjs --off` 停用（等价于上面那个文件）、`node check.cjs --on` 恢复、`node check.cjs --status` 看现在开没开
3. **环境变量**：`DSH_JUDGE_DISABLE=1`（只影响当前进程，适合临时试一下）

停用期间：所有判据都不判，账本不新增；插件照常加载但不注册任何钩子，开销为零。恢复只需删掉文件（或 `--on`、unset 变量），下一轮生效，不用重装。

---

## 卸

```
powershell -NoProfile -ExecutionPolicy Bypass -File "%USERPROFILE%\weakreferee-rules\dsh-judge-gate\install.ps1" -Uninstall
```

删插件目录、删掉 profile `package.json` 里那两行，DSH 照常启动。再启动就不加载它了。

---

## 配置

profile 的 `cordis.patch.yml` 里对这一条：

```yaml
- id: judge-gate
  name: dsh-judge-gate
  config:
    enforce: true            # false = 只记账不拦（影子模式）
    logPath: ''              # 空 = 自动挑一个可写的地方（见下）
    skip: []                 # 跳过的工具名
```

日志落点按顺序试，第一个能写进的就用：配置的 `logPath` → 环境变量 `DSH_JUDGE_LOG` → 插件自己的 `data\拦截.tsv` → `$DSH_HOME\logs\judge-gate\` → 用户目录 `.dsh-judge-gate\` → 临时目录。全都不行就空转并在启动日志里喊一句，**不会假装记上了**。

想同时看规则包的判定：设 `DSH_JUDGE_ENGINE=shadow`，两边结论落在 `新引擎对照.tsv`，不参与拦截。

`DSH_JUDGE_SHELL` 可以指定判据里认的 shell（默认 pwsh）。

`DSH_JUDGE_J15=0` 关掉影子观测（工具返回失败后 5 分钟内又动同一文件就在 `data\j15.log` 记一行，只记不拦；默认开，2026-11-24 起）。

只想用其中几条：`check.cjs` 支持 `--only J8,J12` / `--skip J9`，环境变量 `DSH_JUDGE_ONLY` / `DSH_JUDGE_SKIP` 也认（逗号、分号、空格都行），名字写错会当场点名。**名单两侧都管**（2026-11-23 改）：插件在工具调用前拦的那一下也按同一份名单走，名单外的判据直接跳过；`J3` 被排除时参数形态整条不判并写明「J3 已按名单关闭」。配置也能写在 profile 的 `judges.only` / `judges.skipJudges`。仍有一处例外：`J6`、`J14`、`J15` 的状态记在进程内，名单对它们不起作用。

---

## 目录

```
index.js            闸本体（ctx.tools.guard 在 dispatch 前核参）
check.cjs           手动问一句 + 零件自检
install.ps1         装 / 卸
lib/                主判定 paramcheck.js 与三份契约表
engine/             规则引擎（载入、展开、判定、账本、挖掘、重放）
rules/              规则包三份：core / windows-powershell / dsh-host
CHANGELOG.md        每版换了什么
LICENSE             GPL-3.0 全文
```

判据的编号与条数以规则包为准，改判据只动 `rules/` 与 `lib/`，不改 `index.js`。

---

## 别人机器上可能没有的东西

这插件是从我本机长出来的，有几样东西别人不一定有，逐个说清会怎样：

- **没有 D 盘**：备份与自查标记默认落在插件自己的 `data\`（0.3.0 起），不再指向任何固定盘符。想换地方设 `DSH_JUDGE_DATA`，或单独设 `DSH_JUDGE_BACKUP` / `DSH_JUDGE_MARKS`
- **没有装 node**：安装照走，`install.ps1` 先找 PATH 里的 node，再找 DSH 自带的 `resources\runtime\primary-runtime\dependencies\node\bin\node.exe` 与 `tools\bin\node.exe`；都没有就跳过自检并打印一句，安装本身不受影响
- **没设 `DSH_HOME`**：安装命令后面补 `-DshHome "<你的 dsh 数据目录>"`；桌面版启动时自己会设这个变量
- **没有「每轮自动记错」这类插件**：不影响拦截。那套东西只喂给我自己的判据挖掘脚本（`judge-errors.js` 读它的 state 文件），闸的运行时不读它，缺了就是少一路候选来源
- **不是 Windows**：未验证。`windows-powershell` 那 9 条只对 pwsh 与批处理有意义，`core` 那 2 条判的是参数形态、理论上与平台无关，但没在 Linux / macOS 上跑过——别当成「支持」
- **判据要现场条件的**（比如「改文件前原句还在不在」要看真文件），在别人机器上判不了就记 `未验`，不会记成 `通过`——这是有意的，宁可说不知道

---

## 边界

- 它只报警不纠错：拦下的调用不执行，放行的调用不动。
- 插件自己崩了会放行——闸的代价下限不能是「用不了」。
- 判不了的记「未验」，不记「通过」。

许可见 `LICENSE`（AGPL-3.0）。
