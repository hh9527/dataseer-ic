# 测试状态报告（`T27`）

更新时间：2026-12-31

## 分支与提交基线

| 仓库 | 分支 | 当前提交 | 说明 |
| --- | --- | --- | --- |
| `dataseer-ic`（伞仓） | `T27` | 本次提交 | 新增 `STATUS.md`、推进子仓指针并升级 `@deepseek-ai/dsh` 至 `0.4.0-rc.2` |
| `vendors/lab-ontology` | `T27` | `4ede407` | 含 `41c18e3`（`ontoc` 权威 `PublicationManifest`）、`1ed0eca`（恢复 `via_members` 联合集合及 `orderable` 发布）、`4ede407`（发布 `QueryResult.ordering` 排序方向元数据） |
| `vendors/dari` | `T27` | `3a08847` | 含 `66e7ab2`（回执去漂移）、`804d375`（`info` 卡片与 `vocab`/`discover` 对齐）、`8c430ef`（`routes` 意图约束、风险摘要与覆盖排序）、`3a08847`（更新 `help-test`、`resource-test`、`web-hydration-test`） |
| `vendors/telora` | — | `e5de491` | 未变更 |
| `exam` | `T27` | `c2e2287` | 未变更 |

构建产物：`dist/dari_ic.wasm`（`7,152,305 B` = `6.82 MiB`）。运行时：`@deepseek-ai/dsh` **`0.4.0-rc.2`**（由 `0.3.0-rc.4` 升级，已移除废弃的 `ui-workflow-run`）。

## 测试总览

| 套件 | 命令 | 结果 |
| --- | --- | --- |
| IC 模型知识发现与契约校验 | `node vendors/lab-ontology/onto_ic/scripts/verify_knowledge_and_contract.mjs dist/dari_ic.wasm` | **PASS**（`datasets=52, relations=119, types=118, unions=14, subsets=9, poly_refs=1, rel_paths=8, facts=3112, terms=3112, links=205`；`resolve_navigation` OK） |
| IC 组合端到端测试 | `node vendors/lab-ontology/onto_ic/scripts/verify_composition_e2e.mjs dist/dari_ic.wasm` | **12/12 PASS** |
| 权威单源发布不变量 | `node vendors/lab-ontology/scripts/test_authoritative_publication.mjs` | **5/5 PASS** |
| 能力套件（17 组 / 163 用例） | `node vendors/lab-ontology/scripts/run_capability_cases.mjs` | **135/163 匹配**（`OK-Acc=74, OK-Rej=61, F-Rej=27, F-Acc=1, BlkQ=0, BlkO=0`；`17-uql length-cases: 10/10`） |
| `exam/questions` 语料 | `check_ic_corpus.mjs` | **224/237 PASS**（`syntaxErr=0`） |
| `tests/dari-cases` 评测集 | `check_ic_corpus.mjs` | **TP=13, TN=29, FP=0, FN=7, Undec=1**（total=50，`FP=0`） |
| `vendors/dari` 类型检查 | `npm --prefix vendors/dari run typecheck` | **PASS**（`@local/dari-core`、`@local/dari-model`、`@local/dari` 均为 0 error） |
| `packages/dsh` 类型检查 | `pnpm --dir vendors/dari/packages/dsh run typecheck` | **PASS**（`dsh-plugin-dari`、`dsh-plugin-exam`、`dsh-plugin-dari-client` 3/3 均为 0 error） |
| `packages/dsh` 打包构建 | `TELORA_HOST_WASM=dist/telora/telora-host.wasm pnpm --dir vendors/dari/packages/dsh run build` | **PASS**（已打包 `dist/dsh-plugin-exam`、`dist/dsh-plugin-dari`、`dist/dsh-plugin-dari-client`） |
| `dari-model` 回归与阶段测试 | `vendors/dari/tests/{info-receipt-test,route-search-test,knowledge-ssot-discovery-test,phase3-vocab-info-test,phase4-routes-intent-test}.ts` | **5/5 PASS**（含合成用例与真实 `dist/dari_ic.wasm`） |
| `dsh-plugin-dari` 全量测试 | `node vendors/dari/packages/dsh/dsh-plugin-dari/scripts/run-tests.mjs` | **36/36 PASS**（含 `help-test.ts`、`resource-test.ts`、`web-hydration-test.ts`） |
| `dsh` 安装与启动验证 | `node --test tests/install-profile.test.mjs` + 真实 `install-profile 19999` & `run-dsh.sh` | **6/6 PASS**；`dsh@0.4.0-rc.2` frozen install 与 Web 启动零报错 |
| 旧语法残留检查 | `grep -rn "from_union!" vendors/dari/packages/{dari-model,dsh/dsh-plugin-dari}/src/` | **0 处残留** |

## 能力套件明细（17 组 / 163 用例）

| 分组 | Total | OK-Acc | OK-Rej | F-Rej | F-Acc | BlkQ | BlkO |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `01-dataset` | 6 | 2 | 3 | 1 | 0 | 0 | 0 |
| `02-subset` | 5 | 4 | 1 | 0 | 0 | 0 | 0 |
| `03-extension` | 5 | 0 | 2 | 3 | 0 | 0 | 0 |
| `04-unionset` | 5 | 3 | 1 | 1 | 0 | 0 | 0 |
| `05-trait` | 6 | 1 | 2 | 3 | 0 | 0 | 0 |
| `06-relation` | 8 | 2 | 2 | 4 | 0 | 0 | 0 |
| `07-dimension` | 5 | 1 | 2 | 2 | 0 | 0 | 0 |
| `08-measure` | 7 | 1 | 3 | 3 | 0 | 0 | 0 |
| `09-term` | 8 | 5 | 3 | 0 | 0 | 0 | 0 |
| `10-units` | 6 | 2 | 3 | 1 | 0 | 0 | 0 |
| `11-time` | 8 | 4 | 2 | 2 | 0 | 0 | 0 |
| `12-order` | 6 | 5 | 1 | 0 | 0 | 0 | 0 |
| `13-null` | 5 | 3 | 0 | 1 | 1 | 0 | 0 |
| `14-grain` | 5 | 0 | 3 | 2 | 0 | 0 | 0 |
| `15-tree-types` | 36 | 18 | 18 | 0 | 0 | 0 | 0 |
| `16-result-metadata` | 26 | 13 | 13 | 0 | 0 | 0 | 0 |
| `17-uql` | 16 | 10 | 2 | 4 | 0 | 0 | 0 |
| **TOTAL** | **163** | **74** | **61** | **27** | **1** | **0** | **0** |

说明：`reject span hits=41/61`，`17-uql length-cases: 10/10`。

### 28 例不匹配归类

- **26 例 `F-Rej`（`[remote-row-bound]`）**：查询未声明 `fit_to_view()`、`top(n)`、`slice(n, off)` 或封闭域分组，按严格行上界策略拒绝（涉及 `01`、`03`、`04`、`05`、`06`、`07`、`08`、`10`、`11`、`13`、`14`、`17` 组）。
- **1 例 `F-Rej`（`05-trait/ok-optional.dari`）**：可选 Trait `?` 语法尚未开放（`expected expression, found '?'`）。
- **1 例 `F-Acc`（`13-null/reject-unknown.dari`）**：按 3VL 设计决策，可空否定谓词当前为 Warning 而非 Error。

## IC 语料失败分类（`exam/questions`：13 例）

- **行上界（3 例）**：`D1/D1-004.dari`、`D1/D1-016.dari`、`D6/D6-013.dari`
- **确定性排序（3 例）**：`D1/D1-021.dari`、`D1/D1-038.dari`、`D2/D2-004.dari`
- **分组函数依赖（3 例）**：`D1/D1-015.dari`、`D6/D6-001.dari`、`D6/D6-015.dari`
- **`exists` 身份匹配（1 例）**：`D2/D2-001.dari`
- **未支持阶段 `include_empty`（1 例）**：`D5/D5-040.dari`
- **Trait 字段未 `narrow`（1 例）**：`D5/D5-041.dari`
- **不可过滤列（1 例）**：`D5/D5-056.dari`

## 权威发布与 `review-4` 验证点

- `ontoc` 单源发布：删除 `compile_model.mjs` 中正则 `parseIcOnto` 与按字段名猜测 Measure 逻辑；字段改名保持 `metric` / `allowed_reductions`，`filter_eq` 仅输出 `Eq`，跨域同编码保持分离，词典变更失效 `contract_id` / `revision`，恢复 `via_members` 联合集合（`unions=14`）。
- 回执与导航：零 `from_union!` 残留，移除无条件 `connect(deny_none(...))` 默认骨架；自环关系双向保留独立角色（`parent_device` / `child_devices`、`parent_site` / `child_sites`）；过滤字面 `"none"` 角色；`disj` 关系不再出现“优先”。
- `info` 与 `vocab` / `discover`：`dari_kg_info` 支持 `detail?: "brief" | "full"`；`Measure` 展示声明允许归约、无 `sum` 提示、可加轴非自动授权提示与同指标其他提供方；`vocab` 保留完整 `metric`、带范围角色及短枚举业务值（`up`/`on`/`off`），`discover` 支持按 `metric` 与导航角色发现。
- `routes` 意图约束：`dari_kg_routes` 支持 `intent?: "filter_source" | "read_target" | "count_target"` 与 `preserve_source?: boolean`，对冲突参数返回 `route-invalid-arguments`；区分 `已建模` / `明确无此关系` / `尚未建模`（未建模禁止用于 `!exists` 证明）；`count_target + preserve_source: true` 警示 `allow_none` 后直接 `count()` 的误计风险且不编造未验证保零模板。

## 已知限制与待办

- `pnpm` 由 `mise` 管理（`v12.31.0`）；当前 `rustup` 仅安装 `x86_64-unknown-linux-gnu`（未安装 `wasm32-unknown-unknown`），因此构建 `packages/dsh` 需传入 `TELORA_HOST_WASM=dist/telora/telora-host.wasm` 复用现有宿主 wasm（或执行 `rustup target add wasm32-unknown-unknown` 从源码重编）。
- `05-trait/ok-optional.dari`（可选 Trait `?` 语法）与 `D5-040`（`include_empty`）尚未进入当前已验收语法集。
