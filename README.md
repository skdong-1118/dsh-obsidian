# dsh-obsidian

在 DeepSeek Harness（DSH）里用自然语言操作本地 Obsidian 笔记库。可以直接整理 Markdown 笔记、更新属性、编辑 Canvas，也可以连接 Obsidian 桌面端，查询 Bases 视图、处理日记和任务。

中文 | [English](README.en.md) · [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) · [Obsidian](https://obsidian.md)

[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) [![Node: >=22.12.0](https://img.shields.io/badge/Node-%3E%3D22.12.0-339933.svg)](https://nodejs.org) [![DSH: v0.4.1-alpha.1](https://img.shields.io/badge/DSH-v0.4.1--alpha.1-4D6BFE.svg)](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.1-alpha.1)

## 快速开始

在运行 agent 的 DSH profile 中安装插件。下面以 `web` 为例，使用终端界面时换成自己的 profile。

```sh
dsh plugin --profile web add dsh-obsidian
```

插件会从 Obsidian 的配置中寻找笔记库。要指定库，打开 **插件 → dsh-obsidian → obsidian 组件 → 配置**，将库的绝对路径填入 `vaultPath`，点击 **保存配置**。DSH 宿主日志会显示实际使用的路径。

安装后，可以在 DSH 对话里试试这条指令。

> 列出库里的 Markdown 笔记，最多 5 篇。选第一篇，读出它的标题和属性。

这一步直接读取本地文件。要操作桌面当前笔记或查询项目看板，请在 Obsidian 中启用 CLI、打开目标库，再在 DSH 插件配置中开启 `useCli`。如果看不到 `obsidian_base_query`，先确认运行 DSH 的环境能执行 `obsidian version`。

## 常用操作

| 想做什么 | 在 DSH 中可以这样说 | 运行条件 |
| --- | --- | --- |
| 更新项目状态 | 把「项目/设计稿.md」的 status 改为「待验收」，再读回来确认。 | 本地笔记库 |
| 编辑流程图 | 在「评审.canvas」里把 ID 为 review 的节点改成「等待验收」，保留现有连线。 | 本地笔记库 |
| 查询项目看板 | 查询「项目看板.base」的「待验收」视图，按视图顺序列出实际返回的行。 | 桌面 CLI |
| 处理日记任务 | 列出我今天日记里未完成的任务，带上行号。 | 桌面 CLI、库中已启用日记 |

## 配置

也可以在当前 profile 的 `cordis.patch.yml` 中设置这些值，或在运行环境设置 `DSH_OBSIDIAN_VAULT_PATH` 指定库路径。

| 配置项 | 默认值 | 作用 |
| --- | --- | --- |
| `vaultPath` | 自动探测 | 指定主笔记库在 DSH 宿主机上的绝对路径。留空时依次尝试环境变量 `DSH_OBSIDIAN_VAULT_PATH` 与 `obsidian.json`。 |
| `vaults` | `[]` | 附加命名笔记库列表（`{ name, path, clientVaultName? }`）。配置多库时自动注册 `obsidian_vaults_list`，并在所有工具中开放 `vault` 参数按需切换。 |
| `windowsCompatible` | `true` | Windows / Samba 跨端兼容模式：在 Linux 宿主机上同样拦截 Windows 非法文件名与大小写冲突、保留 CRLF 行尾与 POSIX 权限位，并忽略 `Thumbs.db`/`desktop.ini`/`~$*` 等杂项文件。 |
| `watchVault` | `true` | 启用本地文件系统实时增量索引（Linux `inotify`），自动感知外部（如 Windows Obsidian 经 Samba）对笔记的修改。 |
| `writeMode` | `"atomic"` | 写入模式：默认 `"atomic"`（临时文件原子替换并继承原权限）；若 Samba 锁策略严格可设为 `"in-place"` 原地覆写。 |
| `clientVaultName` | `""` | 客户端桌面 Obsidian 显示的主库名（如 Windows 端库名）。填写后，工具输出会附带可点击的 `obsidian://` 跳转链接。 |
| `useCli` | `false` | 当桌面端 Obsidian 与 DSH 运行在同一主机且检测到桌面 CLI 时，额外注册 108 个桌面 CLI 工具。 |
| `vaultWorkspaceOnly` | `false` | 开启后，仅向工作目录在已配置笔记库或 `allowedWorkspaces` 内的 agent 提供工具。 |
| `allowedWorkspaces` | `[]` | 额外允许访问笔记库的工作区目录白名单（例如通过 SSH 开发的 Linux 代码仓库），配合 `vaultWorkspaceOnly` 使用。 |
| `excludeDirs` | `[".obsidian", ".git", ".trash"]` | 本地搜索、索引和文件列表跳过的目录。 |

Windows 的 `vaultPath` 支持本地路径和 UNC 路径。库内文件可用正斜杠或反斜杠指定，文件系统工具返回的路径统一使用 `/`。

## 工具参考

### 本地笔记库（Linux Headless 原生引擎，无需桌面端）

默认启用 **29 个本地原生工具**（配置多库时增加 `obsidian_vaults_list`，并在所有工具开放 `vault` 参数；`obsidian_search` 与 `obsidian_tasks_query` 支持 `vault: "*"` 跨库检索），由单遍 `@lezer/markdown` 解析器、低内存增量索引（精准目录级 `fs.watch`，跳过 `.git`/`.obsidian`）和 Samba 安全存储层驱动，支持 ETag 乐观并发与二进制防误读保护：

| 操作 | 工具 | 行为 |
| --- | --- | --- |
| 查找和读取 | `obsidian_list`、`obsidian_search`、`obsidian_read` | 默认列 Markdown，也可按扩展名列文件；`obsidian_search` 支持全文 + `tag` + `frontmatter` 复合过滤及多库 `vault: "*"`；`obsidian_read` 支持 `full`/`outline`/`frontmatter`/`section`/`range` 模式、二进制安全拦截与超长输出智能截断。 |
| 写入与精准编辑 | `obsidian_write`、`obsidian_append`、`obsidian_patch`、`obsidian_edit_section` | `obsidian_write` 支持 `expectedEtag` 防并发覆盖；`obsidian_patch` 支持局部精确替换与 `dryRun: true` 预览；`obsidian_edit_section` 支持按标题追加/前插/替换或 Frontmatter 后前插。 |
| 读写属性 | `obsidian_frontmatter`、`obsidian_set_property`、`obsidian_delete_property`、`obsidian_properties_batch` | 读取、单项或批量原子增删改 YAML 属性，保留注释与原有 LF/CRLF 换行符，并在写后回读核对。 |
| 图谱、链接与元数据 | `obsidian_backlinks`、`obsidian_graph`、`obsidian_tags`、`obsidian_vault_metadata` | 由内存索引毫秒级查询反链、出链、未解析链接、孤立笔记、死胡同笔记、标签统计、全库属性与别名。 |
| 日记、任务与模板 | `obsidian_daily_note`、`obsidian_tasks_query`、`obsidian_task_update`、`obsidian_vault_templates` | 直接读取库内 `.obsidian/daily-notes.json` 与 `.obsidian/templates.json`，无需桌面端即可操作日记、展开模板、跨库查询（`vault: "*"`）和带文本校验地更新任务状态。 |
| Bases 查询 | `obsidian_base_query` | 内置纯 JS Bases 视图查询引擎（支持 `filters`、`today()`/`now()`/日期加减、`in`/数组字面量、`this.file`、`groupBy`、`displayName`、`formulas`、`sort` 与 `json`/`csv`/`tsv`/`md`/`paths` 输出）。 |
| 移动与回收站 | `obsidian_move`、`obsidian_delete`、`obsidian_trash` | 移动/重命名笔记或附件时，基于索引候选集快速更新双链、`![[]]` 嵌入、Markdown 链接及 `.canvas` 文件节点引用，支持 `dryRun: true` 预览；删除移入 `.trash/`，可用 `obsidian_trash` 查看与一键还原。 |
| 编辑 Canvas | `obsidian_canvas_add_node`、`obsidian_canvas_add_edge`、`obsidian_canvas_edit`、`obsidian_canvas_mutate` | 单项或原子批量增删改节点和连线（删除节点自动清理关联连线），保持完整 JSON Canvas 结构校验。 |
| 健康诊断与 Samba 体检 | `obsidian_vault_health` | 返回索引与 `fs.watch` 状态、外部命令检测、Git 脏状态，并扫描存量库里的 Windows 非法文件名、大小写碰撞、库外符号链接、混合 LF/CRLF 行尾和 Samba 杂项文件。 |
| Git 版本历史 | `obsidian_vault_history` | 当笔记库为 Git 仓库时，只读查询 `status`（含未提交的 Samba 外部修改）、`log`、`diff` 与指定历史版本 `show`。 |
| 多库路由 | `obsidian_vaults_list`（多库启用） | 列出所有已配置笔记库；任意工具（含伴随 CLI）传 `vault` 参数即可跨库操作，并自动匹配各自库的 `clientVaultName` 生成 `obsidian://` 链接。 |

### Obsidian 桌面 CLI

桌面工具使用 Obsidian 的活动文件、链接索引和视图设置。例如，`obsidian_base_query` 默认返回 JSON 行，保留视图的排序和公式值；`obsidian_cli_delete` 显式传入 `permanent:true` 会永久删除文件。

<details>
<summary>查看文件、属性、Bases、日记和任务工具及参数示例</summary>

| 工具 | 作用 |
| --- | --- |
| `obsidian_files` | 按桌面索引列出文件，可用 `folder`、`ext` 过滤，`total:true` 返回总数。 |
| `obsidian_bases` | 列出当前库的所有 `.base` 文件。 |
| `obsidian_cli_backlinks` | 查询指定或活动文件的原生反链索引，支持 `counts`、`total` 和 JSON、TSV、CSV 输出。 |
| `obsidian_property_set` | 按笔记名、路径或活动笔记写属性。`type` 支持 `text`、`list`、`number`、`checkbox`、`date`、`datetime`，`value` 传 CLI 字符串。 |
| `obsidian_property_remove` | 从指定或活动笔记移除一个属性。 |
| `obsidian_cli_move` | 按文件名、路径或活动文件移动，`to` 可传目标目录或新文件路径，链接随桌面设置更新。 |
| `obsidian_rename` | 在原目录重命名指定或活动文件，由桌面端处理扩展名及链接。 |
| `obsidian_cli_delete` | 交给桌面 CLI 移入回收站，返回原生命令的状态消息。显式传 `permanent:true` 会跳过回收站。 |
| `obsidian_base_views` | 列出桌面当前打开的 Base 的视图。 |
| `obsidian_base_create` | 在指定 Base 视图中新建一条笔记，可传 `name`、`content`，用 `open` 和 `newtab` 打开。 |
| `obsidian_file`、`obsidian_cli_read` | 查看桌面文件信息或读取正文；省略目标使用该库的活动笔记，也可传 `file` 或 `path` |
| `obsidian_open`、`obsidian_create` | 打开文件或创建笔记。新标签页打开用 `{"path":"项目/方案.md","newtab":true}`；创建后打开需加 `open:true` |
| `obsidian_cli_search`、`obsidian_search_context`、`obsidian_search_open` | 原生搜索返回文件、返回带行号的匹配，或打开搜索面板。前两项支持目录、大小写和文件数限制，例如 `{"query":"TokenBlue","path":"项目","case":true,"format":"json"}` |
| `obsidian_cli_append`、`obsidian_prepend` | 在活动或指定笔记追加、前插正文，支持 `heading` 和 `inline`；未指定标题时，前插位置在 YAML 属性之后 |
| `obsidian_random`、`obsidian_random_read`、`obsidian_unique` | 按可选目录随机打开或读取笔记；按库的「唯一笔记创建器」设置创建笔记（需启用该核心插件） |
| `obsidian_properties`、`obsidian_aliases`、`obsidian_property_read` | 列全库属性及频次、列别名及来源、按键读单个值。统计用 `{"counts":true,"sort":"count","format":"json"}`；读取活动笔记属性用 `{"name":"status"}` |
| `obsidian_cli_tags`、`obsidian_tag` | 查询原生标签索引；按标签列文件用 `{"name":"team/review","verbose":true}` |
| `obsidian_daily_path`、`obsidian_daily_read`、`obsidian_daily` | 分别获取当天的预期路径、读取、打开日记。只查路径不会创建文件；读取或打开时 Obsidian 可以按模板创建日记 |
| `obsidian_daily_append`、`obsidian_daily_prepend` | 追加或前插 `content`，支持 `heading`、`inline`、`open`、`paneType` |
| `obsidian_tasks` | 列出全库、单篇、活动笔记或今日日记中的任务。支持 `todo`、`done`、自定义 `status`、计数和格式。例如 `{"daily":true,"todo":true,"format":"json"}` |
| `obsidian_task` | 用 `ref` 或目标笔记和行号读取、勾选、取消、切换或设置自定义状态。例如 `{"ref":"项目/计划.md:8","done":true}` |
| `obsidian_links`、`obsidian_unresolved` | 查单篇笔记的出链或全库未解析链接。未解析链接支持次数和来源，例如 `{"counts":true,"verbose":true,"format":"json"}` |
| `obsidian_orphans`、`obsidian_deadends` | 分别列出无入链、无出链文件。支持原生 `all` 和 `total` 选项，文件范围以桌面索引为准（1.15.1 默认也会列出 .txt 文件） |
| `obsidian_base_query` | 用桌面 CLI 查询指定视图，返回筛选、排序和公式计算后的行。例如 `{"path":"项目.base","view":"待评审"}`。省略 `view` 时查询第一个视图。可用 `{"file":"项目.base"}`、库内路径或活动 Base 查询；默认返回 JSON 行，`format` 还支持 `csv`、`tsv`、`md`、`paths` 文本 |

</details>

<details>
<summary>查看模板、工作区、历史恢复、桌面管理和 Sync / Publish 工具</summary>

**原生模板**　列出模板，读取并展开日期、时间和标题变量，向活动笔记插入模板。

`obsidian_templates`, `obsidian_template_read`, `obsidian_template_insert`

**笔记结构和统计**　查询标题大纲、字数与字符数、目录信息和子目录。

`obsidian_outline`, `obsidian_wordcount`, `obsidian_folder`, `obsidian_folders`

**库、书签和工作区**　查看或打开已注册的库，列出或添加书签、操作标签页和布局、查看最近文件，使用网页查看器打开 URL。

`obsidian_vault_open`, `obsidian_vault`, `obsidian_vaults`, `obsidian_bookmarks`, `obsidian_bookmark`, `obsidian_workspace`, `obsidian_workspaces`, `obsidian_workspace_save`, `obsidian_workspace_load`, `obsidian_workspace_delete`, `obsidian_tabs`, `obsidian_tab_open`, `obsidian_recents`, `obsidian_web`

**历史与恢复**　列出、读取、比较和恢复本地或 Sync 版本。还原操作会改写所选笔记。

`obsidian_history`, `obsidian_history_list`, `obsidian_history_read`, `obsidian_history_restore`, `obsidian_history_open`, `obsidian_diff`, `obsidian_sync_history`, `obsidian_sync_read`, `obsidian_sync_restore`, `obsidian_sync_open`

**桌面应用管理**　执行命令、查询快捷键、管理插件、主题和 CSS 片段，以及重载库和重启应用。

`obsidian_commands`, `obsidian_command`, `obsidian_hotkeys`, `obsidian_hotkey`, `obsidian_plugins`, `obsidian_plugins_enabled`, `obsidian_plugin`, `obsidian_plugin_enable`, `obsidian_plugin_disable`, `obsidian_plugin_install`, `obsidian_plugin_uninstall`, `obsidian_plugins_restrict`, `obsidian_themes`, `obsidian_theme`, `obsidian_theme_set`, `obsidian_theme_install`, `obsidian_theme_uninstall`, `obsidian_snippets`, `obsidian_snippets_enabled`, `obsidian_snippet_enable`, `obsidian_snippet_disable`, `obsidian_reload`, `obsidian_restart`

**插件开发与桌面检查**　重载插件、截图、检查 DOM/CSS、查看日志及错误。使用 `obsidian_dev_debug` 开启或停止捕获。

`obsidian_plugin_reload`, `obsidian_dev_debug`, `obsidian_dev_screenshot`, `obsidian_dev_dom`, `obsidian_dev_css`, `obsidian_dev_console`, `obsidian_dev_errors`

**桌面同步和发布**　暂停或恢复同步、查看状态及删除记录、预览发布变更、发布或撤下文件。需要相应订阅。

`obsidian_sync`, `obsidian_sync_status`, `obsidian_sync_deleted`, `obsidian_publish_site`, `obsidian_publish_status`, `obsidian_publish_list`, `obsidian_publish_add`, `obsidian_publish_remove`, `obsidian_publish_open`

</details>

### 可选命令行工具

DSH 会在加载插件时检测以下可执行文件。安装后重新加载插件即可使用对应工具。

| 命令 | DSH 工具 | 用途 |
| --- | --- | --- |
| `defuddle` | `obsidian_extract_web` | 从网页地址、库内 HTML 文件或 HTML 字符串提取正文。默认返回 Markdown，传 `format:"json"` 可读取元数据。 |
| `knap` | `obsidian_knap_validate`、`obsidian_knap_render`、`obsidian_knap_batch` | 用模板和 CSV / JSON 数据生成笔记。批量生成可用 `dryRun:true` 预览路径，覆盖已有文件需传 `overwrite:true`。 |
| `ob`（`obsidian-headless`） | `obsidian_headless_*` | 在终端运行 `ob login` 后，可在无桌面环境中使用 Sync 和 Publish。发布默认预览，传 `yes:true` 才发布。 |

## 更新与卸载

重新运行安装命令即可更新。用 `dsh plugin --profile web list` 查看已安装版本，用 `dsh plugin --profile web remove dsh-obsidian` 卸载。

## 开发

插件需要 Node.js ≥ 22.12.0。通过 npm 或源码运行 DSH 时，也要满足所用宿主版本的 Node.js 要求。[DSH 宿主升级指南](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/docs/upgrade-guide/v0.2.3-alpha.1/node-24-22-3/guide.zh.md)

```sh
npm ci
npm run typecheck
npm test
npm run build
```

## 许可证

[MIT](LICENSE) © 2026 MingZeng
