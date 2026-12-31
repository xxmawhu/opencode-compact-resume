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
- **多 location 按归属过滤** —— v2 服务端向所有 location 广播事件，插件按事件 `location.directory` 过滤，只有归属实例处理。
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

插件以 npm 包 `opencode-compact-resume` 发布，按 OpenCode 官方方式安装。

### OpenCode v2

```sh
opencode plugin add opencode-compact-resume
```

`plugin add` 安装并写入全局配置 `plugins`。需要自定义选项时改 `opencode.jsonc`：

```jsonc
{
  "plugins": [
    {
      "package": "opencode-compact-resume",
      "options": { "text": "继续未完成的任务。" },
    },
  ],
}
```

常用命令：`opencode plugin list` 查看，`opencode plugin update` 更新，`opencode plugin remove opencode-compact-resume` 卸载。

### OpenCode v1（1.18.14 实测）

v1 在 `opencode.json` 的 `plugin` 数组写 npm 包名，宿主启动时自动安装：

```jsonc
{
  "plugin": ["opencode-compact-resume"],
}
```

带选项用元组：

```jsonc
{
  "plugin": [["opencode-compact-resume", { "text": "继续未完成的任务。" }]],
}
```

v1 没有 `plugin add` 命令；修改配置后重启宿主。

### 包结构

- 入口：`exports["."]` 指向 `dist/index.js`（纯 ESM），默认导出单一混合对象 `{ id, setup, server }`。
- 运行时无命名导出：v1 把命名导出当作插件函数，导出值会触发加载错误。
- 无运行时依赖，只使用宿主 API；`files` 只含 `dist`、`README.md`、`LICENSE`。
- 单次生效：同一进程内两个宿主各加载一次，不依赖宿主按 `id` 去重。
- 能力守卫：`setup` / `server` 先判类型再调用；v1 形态 input 转交 `server()`；缺能力时 inert，不抛错。
- 日志语义：设计内降级用 `info`（默认不输出）；`warn` 只用于能力缺失等真实降级并附原因；日志经宿主日志通道输出。

### 从旧版本地复制安装迁移

旧版通过 `install.sh` 把文件复制到配置目录。迁移到 npm 安装前先删除旧副本，否则会重复加载并注入两条提醒：

```sh
rm -f "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugin/opencode-compact-resume.ts"
rm -rf "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/opencode-compact-resume-lib"
```

同时检查 `opencode.json(c)` 是否仍有旧的本仓条目，确保只保留 npm 安装写入的一条。

### 验证安装

1. v2：`opencode plugin list` 列出 `opencode-compact-resume`；启动日志中 `msg="loading plugin"` 含本插件且 `failed to load plugin` 为 0。
2. v1：`opencode debug info` 的 `plugins:` 列表包含 `opencode-compact-resume`，`run` 日志无插件加载错误。
3. 在任意会话触发一次压缩，会话收到一次提醒。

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

- **压缩后没有提醒**：先确认未设置 `OPENCODE_COMPACT_RESUME_DISABLED`、会话不是子会话、插件已加载（v2 用 `opencode plugin list` 与启动日志 `msg="loading plugin"`；v1 查 `opencode debug info` 的 `plugins:` 列表）。
  再确认 `opencode.json(c)` 中只有一条本插件注册，且没有旧版 `install.sh` 留下的 `plugin/opencode-compact-resume.ts` 或 `opencode-compact-resume-lib/`。
  该故障没有插件日志，因为 `import` 在钩子注册前就失败。
- **1.x 宿主用 `setup` 加载插件**：部分 1.x 宿主把经典 input（`client` / `directory`）传给 `setup`。入口识别该形态后转交 `server()`，返回 v1 钩子表，提醒照常工作；若该 input 没有 `session.promptAsync` / `session.prompt`，插件保持 inert，仅在 `verbose` 下记一条 `info`，不再每次启动打印告警。1.18.14 实测只调用 `server()`。
- **v2 加载日志出现 `resume inactive`**：只有带 `session` 域的 v2 形态 ctx 才会告警。缺 `event.subscribe` 时告警附带 `keys` / `session` / `event` / `subscribe` / `directory`，可直接报告宿主路径；缺 `session.synthetic` 与 `session.prompt` 时另一条告警。非 v2 形态的 ctx（如宿主检查调用、`{}`）静默 inert，不再打印该行。
- **v2 安装失败**：确认包名写成裸名 `opencode-compact-resume`（或 `opencode-compact-resume@<version>`），且 npm registry 可访问；查看宿主日志中的 `Failed to install plugin`。
- **两个宿主都装不上**：确认 npm registry 可访问、包名拼写正确；包已包含构建好的 `dist/`，宿主安装不需要构建依赖。查看宿主日志中的 `Failed to install plugin`。
- **提醒文案没生效**：v1 需使用元组选项或环境变量；v2 在插件加载时读取 `options` 字段。
- **同一会话收到两条提醒**：插件被注册了两次，或宿主重复派发同一压缩事件；确认插件只注册一次。
- **日志里有投递错误**：warning 与 error 默认就写日志，带上会话 id、尝试次数与完整错误对象（v1 的真实原因常在 `data.message`，`message` 只剩 `UnknownError`）；`verbose` 才记录 info/debug。
- **v1 压缩后仍未续跑**：确认插件版本包含空闲投递修复（`session.compacted` 后等到 `session.idle` 再 `promptAsync`）；旧版在压缩 run 内投递会被 v1 丢弃（opencode#46842）。仍无日志时检查是否同时运行多个 OpenCode 实例抢答同一会话。

## 开发

```sh
NODE_ENV=development npm ci    # 安装开发依赖（本机默认 NODE_ENV=production，需显式指定）
npm run check                  # lint + 类型检查 + 测试
npm run build                  # 重建 dist/
```

`dist/` 入库随包发布；改完源码先构建再提交，避免仓库内副本过期。

### 发布

发布走 npm 官方流程：GitHub Actions 工作流 `.github/workflows/publish.yml` 使用 npm Trusted Publishing（OIDC）发布，无长期 token。

1. 更新 `package.json` 与 `package-lock.json` 的版本号，提交并推送。
2. 打标签并推送：`git tag -a v<version> -m "opencode-compact-resume <version>" && git push origin refs/tags/v<version>`。
3. 工作流运行 `npm ci`、`npm run check`、校验标签与版本一致后执行 `npm publish --access public`。
4. 核对上线：`npm view opencode-compact-resume versions --json` 与 `npm view opencode-compact-resume dist-tags --json`。

新包首次发布须先在本地完成（npm 只允许已存在的包配置 Trusted Publisher）：`npm login` 后执行 `npm publish --access public`，再配置 Trusted Publisher（仓库 `xxmawhu/opencode-compact-resume`，workflow 文件名 `publish.yml`，勾选 `Allow npm publish`，或执行 `npm trust github opencode-compact-resume --file publish.yml --repo xxmawhu/opencode-compact-resume --allow-publish --yes --browser=false`）。后续版本全部由标签触发工作流发布。
