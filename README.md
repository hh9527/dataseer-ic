# dataseer-ic

伞仓库（umbrella）：把编译器、领域模型、引擎插件和考卷体系组装成一套可部署、可考核的问数产品。编译器、模型、引擎与测评仓库以 git submodule 引入，互不引用；本仓只做构建、部署与本机运行编排。

## WasmGC 运行时

在构建机安装 Rust 目标 `rustup target add wasm32-unknown-unknown`。离线构建需要预置该目标和锁文件对应的 Cargo 依赖。
`just build-host-wasm` 从 `vendors/telora` 生成 `dist/telora/telora-host.wasm`。同一检出还负责编译 `dist/dari_ic.wasm`。
`just build-dsh-dari` 默认构建 Host，通过 `TELORA_HOST_WASM` 把绝对路径交给 DARI，CLI 和 DSH 插件都随包携带这份文件。
集成构建可以预设该变量，指向同一 Telora 版本生成的文件。部署机仅需运行制品。

## 目录

| 路径 | 内容 |
|---|---|
| `composition/` | Dari、Ontology 与 model_ic 的组合入口，构建生成 `dist/dari_ic.wasm` |
| `vendors/telora` | 编译器（Rust），把领域模型编成 wasm |
| `vendors/lab-ontology` | IC 领域模型定义，产物 `dist/ontology_ic.wasm` |
| `vendors/dari` | 引擎与 DSH 插件（`packages/dsh/*` 发布插件制品） |
| `runtime/` | DSH 运行时版本锁定（`pnpm-lock.yaml`）与本地补丁 |
| `exam/` | 测评子模块：题目、考官方法、工具、IC 数据生成与覆盖检查 |
| `scripts/` | token 捕获与编辑器启动脚本 |
| `tests/` | 安装和测评命令转调的隔离测试 |
| `.deploy/` | 部署与跑批产物（不入库） |

`runtime/` 是安装输入：`install-profile` 将其中的依赖声明、锁文件和补丁复制到部署目录，使用 `--frozen-lockfile` 安装 DSH 运行时。

模型发布件命名为 `ontology_<领域>.wasm`。模型口径随包发布为同名目录下的 `domain-defaults.md`。首次部署 IC 时会安装 `ontology_ic/domain-defaults.md`，后续部署保留现场已有文件。点读使用该文件的当前正文，删除后对应知识点不再提供。

## 快速开始

安装 Git 和 mise，然后克隆仓库并安装项目固定版本的工具链。

```sh
git clone --recurse-submodules https://github.com/hh9527/dataseer-ic.git
cd dataseer-ic
mise trust
mise install
```

已有工作副本可用 `git submodule update --init --recursive` 补齐子模块。工具版本见 [mise.toml](mise.toml)。

```sh
mise exec -- just deploy 10924
mise exec -- just run 10924
```

`just deploy` 默认通过 `just build-composition` 从当前子模块源码构建 IC 组合模块和 Dari 插件，并更新端口独立的模型、插件和运行时。安装成功后会通知该端口的 `just run` 监听器重启 DSH Web。首次部署后用 `just run` 在前台启动服务，打开终端打印的访问地址即可体验问数。部署和运行命令需显式指定端口，示例使用 `10924`。

`just deploy 10924` 会在该端口缺少数据库时调用 `just generate-data 10924`。数据库和元数据分别保存在 `.deploy/10924/dsh/db.sqlite` 和 `.deploy/10924/dsh/db.sqlite.json`。后续部署校验 SHA-256 并复用该端口的数据。主动执行 `just generate-data 10924` 会刷新该端口的数据和 UTC 截至时刻。可通过 `just deploy 10924 <模型> <数据库>` 指定其他来源，数据库旁须有同名的 `.json` 元数据文件。

## 考核

用 `mise exec -- just run-exam 10922` 在前台启动考官 DSH。其 Web profile、运行状态和登录 URL 保存在 `.deploy/exam/10922/dsh`，运行时使用与考生 DSH 相同的版本和仓库补丁。启动后可用 `touch .deploy/exam/10922/dsh/.ctrl` 重启。

考官在 DSH 中使用 `@local/dsh-plugin-exam`。题库由 `exam` 子模块维护，考务纪律和澄清规则见 [考官须知](exam/考官须知.md)。

### 独立考官

先启动本机考生 DSH。在终端把 `PORT` 设为考生端口，再运行下列命令。前台进程由 `watchexec` 管理，CLI 通过同一部署目录中的 Unix 套接字连接。需要 Linux 的 `flock`。

```sh
mise exec -- just exam-service "$PORT"
```

另一个终端使用相同的 `PORT`。每次调用输出 JSON，失败返回非零退出码。

```sh
just exam "$PORT" create s1
just exam "$PORT" enqueue s1 _OPENING D2-014 D6-001
just exam "$PORT" advance s1
just exam "$PORT" wait 60
```

按每次回执的 `pending` 逐项处理。入队只追加任务，首轮 `advance` 派发开场白。题号用正式文件名去掉扩展名，周回归清单使用其中引用的正式题号。

- `Completed` 表示本问结束。再次运行 `advance s1` 派下一问，直到 `decisions` 返回 `progress: finished`。
- `Clarification` 带有相对 `exam/` 的题目路径。只按「可澄清点」回答，使用返回的待办 ID 和每个问题的 ID。示例为 `just exam "$PORT" answer s1 "$ITEM_ID" '{"unit":"按十进制换算"}'`。
- `Approval` 需要考官审核后执行 `just exam "$PORT" approve s1 "$ITEM_ID" Allow` 或选择 `Reject`。
- 没有待办时继续 `wait`。用 `list` 查看会话和剩余队列，用 `report s1` 生成逐问统计报告。用 `help` 查看其他命令。

多会话可沿用插件的决策格式，例如 `just exam "$PORT" decide '{"decides":{"s1":{"kind":"Advance"},"s2":{"kind":"Follow"}},"timeout":60}'`。决策默认立即返回，`wait` 默认等 60 秒。等待不阻塞其他 CLI。批量决策若有失败，先核对各项回执，避免重发成功项。

用 `touch "${DEPLOY_ROOT:-.deploy}/$PORT/exam-service/.ctrl"` 重启考官。重启后从本地进度恢复队列和派发记录，向考生重新订阅待办。考生登录链接更换后也要重启考官。若 `list` 返回 `retryAdvance: true`，用 `advance` 复用原请求 ID 重试。已有会话可用 `attach` 接入，再通过 `decide` 发送 `Follow` 关注，接入前的派题记录不计入本服务报告。

运行 `just test-exam-service` 可在 `TMPDIR` 中用模拟 DSH 验收。

### 数据生成

配套数据由测评子模块生成，读取选定模型版本发布的 JSON 契约：

```sh
just generate-data 10924 --anchor-utc 2026-11-25T02:44:00Z
```

生成器在发布前执行逐题数据覆盖检查；固定日期题需选择覆盖题面的窗口。题目、场景与工具的维护说明见 [测评仓库](exam/README.md)，抽取来源与边界见 [迁移记录](exam/MIGRATION.md)。数据库、轨迹和测评记录放在 `.deploy/` 或外部目录，不进入 submodule。

## 编辑器（LSP）

`.dari` 的补全、诊断与定义跳转由 `scripts/dari-lsp.sh` 提供。Helix 的 `~/.config/helix/languages.toml` 指向它即可：

```toml
[language-server.dari]
command = "/absolute/path/to/dataseer-ic/scripts/dari-lsp.sh"

[[language]]
name = "dari"
file-types = ["dari"]
roots = ["dari.json", "package.json", ".git"]
language-servers = ["dari"]
grammar = "dari"
```

LSP 以打开的文件为准，向上找到最近的 `dari.json` 作为工作区，读其中的 `model`；`DARI_LSP_ROOT` 可强制指定工作区。`DARI_LSP_MODEL` 可强制指定模型，`DARI_LSP_DEPLOY` 可指定运行时所在的部署；工作区在 `.deploy/<端口>/dsh/demo-ws` 下时自动用同一个部署的运行时。模型缺失时 LSP 仍会启动，模型相关检查退化为 `model-unavailable` 诊断。

## 目录约定

```text
.deploy/<port>/dsh/       部署与运行状态：DSH_HOME、demo-ws 工作区、run.sh、token
.deploy/<port>/exam-service/    独立考官的队列、套接字、重启文件和报告
.deploy/runs/             跑批记录（每轮一份 markdown）
```

`.deploy/` 整体被 `.gitignore` 排除，跑批记录也不入库。

## 环境变量

| 变量 | 作用 |
|---|---|
| `DEPLOY_ROOT` | 部署根目录，默认 `$PWD/.deploy` |
| `DARI_DOMAIN` | 领域标识，默认 `ic`，写进 `dari.json` |
| `DARI_REPO` | 插件来源仓库，默认 `vendors/dari` |
| `TELORA_BIN` | 编译模型用的 telora，伞内固定用 `vendors/telora/target/release/telora` |
| `DSH_CMD` | 覆盖启动 dsh 的命令，默认用 `runtime/` 里锁定的版本 |

## 子模块

子模块通过父仓库 gitlink 固定提交。首次获取和复现当前版本：

```sh
git submodule update --init --recursive
```

升级时在子模块的工作分支完成改动与验收，经授权提交后，再在父仓更新对应 gitlink。`exam` 的题目、数据生成与模型契约需要联合核对。

`just build-composition` 使用 `vendors/telora` 固定的编译器构建 IC 组合模块。构建时先从 `vendors/dari/grammar/src/syntax.telora` 生成预编译文法表和强类型 CST 访问器。可用 `just generate-dari-syntax dist/syntax.telora` 单独查看生成模块。`just build-model` 生成的独立模型仅适用于模型接口测试，缺少 Dari 程序编译入口。


### 查询表达式与证明回归

投影、分组、分区平均和相对筛选使用上游列的类型、度量能力和来源证据。直接别名保留身份。计算列记录输入依赖，只有已证明空值位置保持一致时才传递对应证据。分组前的计算列使用独立名称，不能遮蔽用户投影。

构建组合模块后，在已有数据的本地实验端口运行下列检查。示例端口为 `10924`。

```sh
just test-frontend
just test-membership 10924
just test-feature-relations 10924
```

后两项用 SQLite 和本地 UQL 参考执行器对照直接表达式、显式投影和跨查询匹配，并验证非法单位换算、缺失身份和不允许的聚合仍会被拒绝。
