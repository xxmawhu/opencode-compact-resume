# opencode-compact-resume

同时支持 **OpenCode v1** 与 **OpenCode v2** 的插件。会话压缩上下文后注入一条简短提醒，让 agent 先检查未完成的任务（issues、plan 待执行项、会话上下文与 memory 待办），再决定继续还是收尾。

上下文压缩只保留摘要、丢弃细节。没有提醒时，agent 常在压缩后直接结束回合，丢掉正在执行的任务。本插件每次压缩只发一条提醒，其余时间不介入。

读者：安装并使用插件的 OpenCode 用户。

## 工作方式

| 宿主        | 触发                                          | 投递                                       |
| ----------- | --------------------------------------------- | ------------------------------------------ |
| OpenCode v1 | `session.compacted` 挂起，`session.idle` 投递 | `client.session.promptAsync`（缺失时回退） |
| OpenCode v2 | `session.compaction.ended` 事件               | `ctx.session.synthetic`（缺失时回退）      |

两个入口共用同一套注入内核：

- **每次压缩注入一次** —— 每个压缩完成事件发出一条提醒；同一次事件的并发重复调用被丢弃。
- **v1 延迟到空闲投递** —— `session.compacted` 在压缩 run 内发布，此时 `promptAsync` 只落库、不排回合（opencode#46842）；v1 先挂起，收到 `session.idle` 或 `session.status(idle)` 后再投递一次。
- **投递被拒重试一次** —— 拒绝后等 1 秒重试一次；重试和最终失败都写入默认日志（warn/error，无需开启 `verbose`），失败后由下一次压缩事件重新尝试。
- **跳过子会话** —— 子代理由父会话编排；需要时用 `includeChildSessions` 打开。
- **失败不影响会话** —— 插件钩子从不向宿主抛错。
- **无运行时依赖** —— 只发布纯 ESM，只使用宿主 API。

## 维护原则

1. **提示词不足时按证据改提示词。** 压缩后的提醒是本插件唯一的功能输出。若观察到压缩后会话没有继续任务、找错位置或输出空闲汇报，先固定证据（会话记录、插件日志、宿主规则），再修改 `DEFAULT_TEXT` 或文档，并在提交信息里写明证据。禁止凭感觉改文案。
2. **运行故障时修逻辑 bug。** 注入失败、重复注入、加载失败等故障先定位逻辑（宿主契约、并发、重试、路径），补复现用例后修复。不得用改提示词、加日志或放宽容错掩盖逻辑缺陷。

当前默认文案的依据：

- 压缩只保留摘要，规则会丢失，故先要求重读 `memory/root.md` 与 `AGENTS.md`。
- 未完成项有确定位置：`memory/long-plan.md`、`plan/`、`issues/`；摘要的 `Pending user instructions`、`Active` / `Next Move` 也是来源，其中已下达但未执行的用户指令优先。
- 摘要可能把下一步写成「若用户要求」这类自设条件，恢复时会被误判为外部阻塞（issue `d3cfbe2a`），故「待办 / 计划 / 下一步 / Next Move / Active / TODO」等段落一律视为待办，不因措辞区别对待。
- 真实外部依赖不允许静默丢任务：只有写明阻塞原因、解锁判据与所需动作的 `BLOCKED:` 才算阻塞，且该待办仍须回显。
- 摘要可能丢掉刚下达的指令并把非空目录断言为空（issue `e1cc5012`），故要求用 `ls -A plan/ issues/` 核对，声明「无待办」前在内部逐条核对每个待办项的处理结论。
- 摘要是索引而非事实源：`Requirements` / `Decisions` / `Constraints` 等约束段落与仍保留在上下文中的原文优先于摘要，文件与命令输出优先于两者；摘要与原文冲突时容易照着摘要做错方向。
- 摘要开头「细节可能已丢失」与宿主「不提及压缩过程」的取向相反，且提示模型向用户复述丢失细节，故改为直接继续任务。
- 恢复执行可能重放压缩前已完成的动作，故第一项执行前先核实是否已完成。
- 逐条核对属于内部自检，复述恢复过程对用户是噪声；阻塞需要用户输入时必须写明需要用户做什么。
- 宿主未向插件提供 transcript 路径，无法在文案中指引回读压缩前原文，暂不处理。

## 安装

标准安装方式是把仓库里已构建好的插件文件复制到 OpenCode 配置目录。安装脚本不构建、不联网、不改配置文件。

克隆走 HTTPS，匿名只读，不需要 GitHub 账号、SSH 密钥或仓库访问权限。

```sh
git clone https://github.com/xxmawhu/opencode-compact-resume.git
cd opencode-compact-resume
bash install.sh
```

| 目标路径                                     | 作用                          |
| -------------------------------------------- | ----------------------------- |
| `<config>/plugin/opencode-compact-resume.ts` | 本地插件入口（v1 / v2）       |
| `<config>/opencode-compact-resume-lib/`      | 编译后的模块与 `package.json` |

模块目录刻意放在 `plugin/` 之外：opencode2 会把 `plugin/` 下每个一级子目录当作插件包加载，放在里面会同一次启动加载两次，只靠宿主按 `id` 去重才不会重复执行。本仓不依赖该隐式行为。

`<config>` 默认 `${XDG_CONFIG_HOME:-$HOME/.config}/opencode`，可用 `OPENCODE_CONFIG_DIR` 覆盖：

```sh
OPENCODE_CONFIG_DIR=/path/to/opencode bash install.sh
```

更新：`git pull && bash install.sh`；卸载：`bash install.sh --uninstall`。脚本只复制文件，重复执行覆盖旧副本。`dist/` 随后续提交更新；改动源码后先 `npm ci && npm run build` 再提交。

升级必须重跑 `install.sh`：`git pull` 只更新仓库，已安装副本不会被改写。旧版安装器留下的模块目录可能是 `2700`，重跑后才会变成可穿越的目录。旧版把模块目录放在 `plugin/opencode-compact-resume/`，重跑会移到 `opencode-compact-resume-lib/` 并删除旧目录。

安装产物固定为目录 `0755`、文件 `0644`。OpenCode 可能以另一个账号运行（运行账号 ≠ 执行 `install.sh` 的账号），目录不可穿越时 `import` 会在插件加载前失败，压缩后就不会有注入且没有插件日志。脚本在安装末尾校验这两项，不满足即报错退出。

安装与卸载写的日志和失败提示：

- 记录位置：仓库 `log/install.YYYYMMDD.log`，行格式 `[时间] [级别] [stage:install] 消息`。
- `OPENCODE_INSTALL_LOG_DIR` 改日志目录；目录不可写时降级为只打印 stderr。
- 失败时屏幕额外打印 `详见 <日志路径>`。
- repo-keeper 部署副本由 `post-merge` 调 `scripts/post-merge-hook.sh`，完整输出落 `log/post-merge-hook.YYYYMMDD.log`。
- `--verify` 只读，不写日志。

安装后可用只读自检确认宿主可读：

```sh
bash install.sh --verify
```

输出包含配置目录属主、当前账号、每个产物的模式与 `.install-info` 标记；失败非 0 退出。若 `plugin/opencode-compact-resume/` 仍在（旧布局），自检同样失败并提示重跑安装。

若曾用下面的宿主原生方式注册过本插件，先删掉 `opencode.json` 里的条目再运行 `install.sh`，否则同一次压缩会注入两条提醒。安装脚本发现残留注册会打印 warning。

### 安装契约（OpenCode 插件安装布局与双代入口契约 v1）

| 条款                  | 本仓落地                                                                                                                                                               |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1 扫描区只放入口     | `<config>/plugin/` 只有 `opencode-compact-resume.ts`；遗留 `plugin/opencode-compact-resume/` 与 `plugin/opencode-compact-resume-lib/` 由安装器删除                     |
| R2 共享库外置         | 库在 `<config>/opencode-compact-resume-lib/`；入口 `import "../opencode-compact-resume-lib/index.js"`（库内 `package.json` 为 `type: module`，ESM 语义与 `.mjs` 等价） |
| R3 默认导出形态       | 单一对象 `{ id, setup, server }`；无函数默认导出，无命名导出                                                                                                           |
| R4 单次生效           | 单入口混合对象，两个宿主各加载一次；每进程激活 1 次，不依赖宿主按 `id` 去重                                                                                            |
| R5 能力守卫           | `setup` / `server` 先判类型再调用；v1 形态 input 转交 `server()` 返回钩子表；缺能力时 inert，不抛错                                                                    |
| R6 幂等安装与遗留清理 | 重复安装结果一致；内容未变不更新时间戳；模块目录先同级暂存再 `rename`，入口用同目录临时文件 + `mv`；删除历史扫描路径                                                   |
| R7 零告警验收         | 两个宿主各跑 ≥3 轮：`failed to load plugin` = 0，每进程加载/激活 = 1                                                                                                   |
| R8 日志语义           | 设计内降级用 `info`（默认不输出）；`warn` 只用于能力缺失等真实降级且附可核验原因。宿主不提供文件日志 API，插件日志经宿主日志通道输出                                   |

零告警验收（隔离配置目录执行；`find` 只允许出现宿主原生插件包，本插件路径必须为空）：

```sh
CFG=${OPENCODE_CONFIG_DIR:-$HOME/.config/opencode}
find "$CFG/plugin" "$CFG/plugins" -mindepth 1 -maxdepth 2 -type d
```

按代次分别验收，不要混跑：`opencode debug info` 只存在于 v1，v2 下执行返回非 0、计数恒为 0。

**OpenCode v2**（`opencode --version` 输出 v2.x）。判据是启动日志里的加载行，必须在新建的空配置目录内执行，否则计数包含其他插件：

```sh
CFG=$(mktemp -d)
OPENCODE_CONFIG_DIR="$CFG" bash install.sh
LOG=$(mktemp)
OPENCODE_CONFIG_DIR="$CFG" opencode --standalone --print-logs --log-level debug run hi --model nonexistent/nonexistent >"$LOG" 2>&1
grep -c 'msg="loading plugin"' "$LOG"     # 期望 1
grep -c 'failed to load plugin' "$LOG"    # 期望 0
```

`hi --model nonexistent/nonexistent` 只为拉起宿主并加载插件，命令以非 0 退出属正常；只看上述两项计数。

**OpenCode v1**（`opencode --version` 输出 1.x）：

```sh
opencode debug info | grep -c opencode-compact-resume   # 期望 ≥1（只表示被发现）
opencode run hi --model nonexistent/nonexistent --print-logs --log-level DEBUG 2>&1 | grep -c 'failed to load plugin'   # 期望 0
```

同一代次内重复 ≥3 轮，计数一致即通过。

### 自动部署（repo-keeper 拉取侧）

由 repo-keeper 拉取的部署副本，例如 `regular_task/opencode-compact-resume`，靠 `post-merge` stage 在更新后执行 `install.sh`。
repo-keeper 按 `stages: [...]` 安装 git hook，该 stage 必须写成单行数组。
多行序列写法目前不会被识别（已报 repo-keeper issue `921be6a4`）。

### 备选：宿主原生安装

#### OpenCode v2

```sh
opencode plugin add git+https://github.com/xxmawhu/opencode-compact-resume.git
```

`plugin add` 负责安装并写入配置，跟随默认分支取最新版本，安装由宿主完成。需要自定义选项时改 `opencode.jsonc`：

```jsonc
{
  "plugins": [
    {
      "package": "git+https://github.com/xxmawhu/opencode-compact-resume.git",
      "options": { "text": "继续未完成的任务。" },
    },
  ],
}
```

说明符必须保持裸 URL。宿主按最后一个 `@` 切分 `name@version`，`name@git+https://…` 会被当作 `name` 加版本并回落到 registry；同理不要用 SSH 协议的说明符。

#### OpenCode v1（1.18.14 实测）

v1 以对象入口加载插件：宿主调用默认导出的 `server()`。本仓在 `1.18.14` 实测通过；更旧版本未验证。本地复制安装的入口与这里使用同一个对象定义。

`opencode.json`：

```jsonc
{
  "plugin": ["git+https://github.com/xxmawhu/opencode-compact-resume.git"],
}
```

宿主启动时自动安装。带选项用元组形式：

```jsonc
{
  "plugin": [
    [
      "git+https://github.com/xxmawhu/opencode-compact-resume.git",
      { "text": "继续未完成的任务。" },
    ],
  ],
}
```

### 重启宿主

插件在启动时加载，修改配置后重启 OpenCode。之后取最新：v2 用 `opencode plugin update`，v1 重新安装或重启宿主。

## 验证安装

1. `bash install.sh --verify` 退出码为 0，且副本目录显示 `drwxr-xr-x`（或带 setgid 的 `drwxr-sr-x`）。重复执行 `install.sh` 输出 `unchanged`，副本时间戳不变。
2. opencode2 只加载一个入口：启动日志中 `msg="loading plugin"` 恰有 1 条（本插件入口），`failed to load plugin` 为 0。`debug info` / `plugin list` 只表示被发现，不能替代加载日志。
3. v1 检查 `run` 日志有无插件加载错误；`debug info` 只表示被发现。
4. 两个宿主各重复 ≥3 轮，计数一致（零告警验收，见「安装契约」）。
5. 在任意会话触发一次压缩。
6. 会话收到一次提醒。

## 选项

| 选项                          | 类型      | 默认值   | 说明                                                 |
| ----------------------------- | --------- | -------- | ---------------------------------------------------- |
| `enabled`                     | `boolean` | `true`   | 总开关。                                             |
| `text`                        | `string`  | 内置提醒 | 压缩后注入的文案；空值或空白使用默认文案。           |
| `includeChildSessions`        | `boolean` | `false`  | 是否也向子会话（子代理）注入。                       |
| `suppressBuiltinAutoContinue` | `boolean` | `false`  | 仅 v1：关闭宿主自带的通用自动续接回合。              |
| `verbose`                     | `boolean` | `false`  | 是否额外记录 info/debug；warning 与 error 始终记录。 |

默认值无需配置：每次压缩一条提醒、不干预子会话、保留宿主自带的自动续接作为兜底。

默认文案：

```text
继续当前任务，按以下顺序恢复执行：
1. 读取 memory/root.md（最高准则）与 AGENTS.md（规则）。
2. 找出待办，按优先级：摘要的「Pending user instructions」> 摘要的「待办 / Next Move / 下一步 / Active / 计划 / TODO」等段落 > memory/long-plan.md 的 - [ ] 项 > plan/ 的待执行项 > issues/ 的未处理项。
3. 上述段落一律视为待办，不因措辞（待办 / 计划 / 下一步 / Next Move）区别对待；「若用户要求 / 视情况 / 待确认」等自设条件不构成跳过理由，默认执行并说明理由。
4. 摘要只作线索：Requirements / Decisions / Constraints 等约束段落同样要读，仍保留在上下文里的原文（最近消息、工具结果）优先于摘要；摘要与原文、与当前文件或命令输出冲突时，以原文和当前事实为准。
5. 执行第一项前先核实它是否已完成（查文件、git 历史、命令或进程输出）；已完成则跳过并简短说明，不重复动作。
6. 遇真实外部依赖时写 BLOCKED: 并说明阻塞原因、解锁判据与所需动作；需要用户提供信息或决策时写明需要用户做什么。仍须回显该待办，禁止静默丢弃任务。只有写明解锁判据的 BLOCKED: 才算阻塞。
7. 压缩摘要声称「目录为空 / 无待办」时用 ls -A plan/ issues/ 核对；摘要的其他断言也与文件系统、命令输出核对，不一致以文件系统为准并把差异列为待办。摘要没有「Pending user instructions」时明确说明该线索缺失，不得据此断言无待办。
8. 有待办就立即执行第一项：先调用工具，不要先输出计划、盘点或请示；存在默认推荐做法时直接采用，不要询问是否继续。
9. 判定「无待办」前在内部逐条回显每个待办项的处理结论（执行 / BLOCKED 原因 + 证据）；核对完直接继续，不向用户复述摘要或恢复过程。全部为空才保持静默，不输出空闲汇报。
```

## 环境变量

v1 宿主无法传选项时，环境变量是唯一配置通道；本地测试也常用。显式选项优先级高于环境变量。

| 变量                                                     | 对应选项                      |
| -------------------------------------------------------- | ----------------------------- |
| `OPENCODE_COMPACT_RESUME_DISABLED`                       | `enabled`（取反）             |
| `OPENCODE_COMPACT_RESUME_TEXT`                           | `text`                        |
| `OPENCODE_COMPACT_RESUME_INCLUDE_CHILD_SESSIONS`         | `includeChildSessions`        |
| `OPENCODE_COMPACT_RESUME_SUPPRESS_BUILTIN_AUTO_CONTINUE` | `suppressBuiltinAutoContinue` |
| `OPENCODE_COMPACT_RESUME_VERBOSE`                        | `verbose`                     |

布尔值接受 `true/false`、`1/0`、`yes/no`、`on/off`（不区分大小写）。

## 何时开启 `suppressBuiltinAutoContinue`

OpenCode v1 在压缩后追加一个通用的合成“继续”回合。若该回合已能让会话继续，保持此选项关闭（默认），自定义提醒叠加其上。

只有在希望由提醒文案驱动唯一一次续接时才开启。内置回合仍保留给子会话以及父会话查找失败的情况，会话不会失去续接。

## 排障

- **压缩后没有提醒**：先确认未设置 `OPENCODE_COMPACT_RESUME_DISABLED`、会话不是子会话、插件入口已加载（v1 查 `opencode debug info` 的 `plugins:` 列表，v2 无该子命令，查启动日志的 `msg="loading plugin"`）。
  再运行 `bash install.sh --verify`，非 0 退出时按输出修复；常见原因是模块目录对宿主账号不可穿越，或旧布局的 `plugin/opencode-compact-resume/` 仍在。
  缺少 `.install-info` 说明副本早于 0.1.5，重跑 `install.sh` 刷新。
  该故障没有插件日志，因为 `import` 在钩子注册前就失败。
- **1.x 宿主用 `setup` 加载插件**：部分 1.x 宿主把经典 input（`client` / `directory`）传给 `setup`。入口识别该形态后转交 `server()`，返回 v1 钩子表，提醒照常工作；若该 input 没有 `session.promptAsync` / `session.prompt`，插件保持 inert，仅在 `verbose` 下记一条 `info`，不再每次启动打印告警。1.18.14 实测只调用 `server()`。
- **v2 加载日志出现 `resume inactive`**：只有带 `session` 域的 v2 形态 ctx 才会告警。缺 `event.subscribe` 时告警附带 `keys` / `session` / `event` / `subscribe` / `directory`，可直接报告宿主路径；缺 `session.synthetic` 与 `session.prompt` 时另一条告警。非 v2 形态的 ctx（如宿主检查调用、`{}`）静默 inert，不再打印该行。
- **v2 安装失败**：说明符可能以 `name@` 开头。v2 按最后一个 `@` 切分后会尝试从 registry 安装；改用裸 `git+https://…`。
- **两个宿主都装不上**：克隆需要仓库可访问；仓库自带 `dist/`，宿主安装不再需要构建依赖。查看宿主日志中的 `Failed to install plugin`。
- **提醒文案没生效**：v1 需使用元组选项或环境变量；v2 在插件加载时读取 `options` 字段。
- **同一会话收到两条提醒**：插件被注册了两次，或宿主重复派发同一压缩事件；确认插件只注册一次。
- **日志里有投递错误**：warning 与 error 默认就写日志，带上会话 id、尝试次数与完整错误对象（v1 的真实原因常在 `data.message`，`message` 只剩 `UnknownError`）；`verbose` 才记录 info/debug。
- **v1 压缩后仍未续跑**：确认插件版本包含空闲投递修复（`session.compacted` 后等到 `session.idle` 再 `promptAsync`）；旧版在压缩 run 内投递会被 v1 丢弃（opencode#46842）。仍无日志时检查是否同时运行多个 OpenCode 实例抢答同一会话。

## 开发

```sh
NODE_ENV=development npm ci    # 安装开发依赖（本机默认 NODE_ENV=production，需显式指定）
npm run check                  # lint + 类型检查 + 测试（含 install.sh 用例）
npm run build                  # 重建 dist/
```

`dist/` 入库供 `install.sh` 直接复制；改完源码先构建再提交，避免仓库内副本过期。
