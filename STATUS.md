# 测试状态报告（`T27`）

更新时间：2026-12-31

## 分支与提交基线

| 仓库 | 分支 | 当前提交 | 说明 |
| --- | --- | --- | --- |
| `dataseer-ic`（伞仓） | `T27` | 本次提交 | 完成第二波小规模穷举验证（`measure_fanout` 族 + `sql_opt_oracle` 的 `count_if`/`count_distinct`），修复预言机捕获的 2 个声音性 bug 与 1 个反向 1:N 粒度完整性 bug，更新 `STATUS.md` 与子仓指针（本地 `T27` 提交，未推送） |
| `vendors/lab-ontology` | `T27` | `cd3c53c` | 含 `df8d120`（`least`/`greatest` + 通用 `group_by` 标量键）、`6a6902c`（第一波 3 族 P0 预言机 + `scalar_chain`）、`cd3c53c`（第二波 `measure_fanout` + `count_if`/`count_distinct` + 3 处修复：`sql.telora` `DISTINCT |> GROUP BY/SUM`、`proof_join::derive_via_observations`、`edge.telora` 反向 `CARD_ONE_TO_MANY`） |
| `vendors/dari` | `T27` | `52e6fb2` | 含 `42ecce8`（`dari.check`/`dari.analyze`）、`005687f`（`fc_switch`）、`52e6fb2`（`least`/`greatest` `pure.ts` 运行时、`editorFunctions` 与帮助条目） |
| `vendors/telora` | `T27` | `5455ff3b` | 修复 `DisplayBool` 模板插值 `LocalTee` 栈泄漏（改用 `LocalSet`），新增 `string_interpolation_bool_executes` |
| `exam` | `T27` | `d5178aa` | 124 份 `questions/D[1-6]/*.dari` 对齐至 `model_ic` 语义化命名；`d5178aa` 将 `D5/D5-056.dari` 改用 `least`/`greatest` |

构建产物：`dist/dari_ic.wasm`（`7,879,099 B` = `7.51 MiB`）、`vendors/lab-ontology/dist/capability_runner.wasm`（`7,152,915 B` = `6.82 MiB`）、`vendors/lab-ontology/dist/sql_opt_oracle_runner.wasm`（`3,024,292 B` = `2.88 MiB`）、`vendors/lab-ontology/dist/proof_oracle_runner.wasm`（`3,047,155 B` = `2.91 MiB`）。运行时：`@deepseek-ai/dsh` **`0.4.0-rc.2`**（由 `0.3.0-rc.4` 升级，已移除废弃的 `ui-workflow-run`）。

## 测试总览

| 套件 | 命令 | 结果 |
| --- | --- | --- |
| IC 模型知识发现与契约校验 | `node vendors/lab-ontology/onto_ic/scripts/verify_knowledge_and_contract.mjs dist/dari_ic.wasm` | **PASS**（`datasets=51, relations=119, types=118, unions=14, subsets=8, poly_refs=1, rel_paths=8, facts=3028, terms=3028, links=200`；`resolve_navigation` OK） |
| IC 组合端到端测试 | `node vendors/lab-ontology/onto_ic/scripts/verify_composition_e2e.mjs dist/dari_ic.wasm` | **12/12 PASS** |
| 权威单源发布不变量 | `node vendors/lab-ontology/scripts/test_authoritative_publication.mjs dist/dari_ic.wasm` | **5/5 PASS** |
| 验收器故障注入测试（Review-10 #11） | `node vendors/lab-ontology/scripts/test_capability_verifier.mjs` | **5+2 PASS**（拦截缺失结果、重复结果、无诊断静默拒绝等） |
| Review-10 P0 反例集（#1–#3） | `node vendors/lab-ontology/scripts/test_review10_p0.mjs` | **ALL 3 P0 PASS**（隐藏分组键/`DISTINCT`、切片边界过滤、Pivot 严格绑定与重放 SQL） |
| Review-10 Batch 2 反例集（#4–#7） | `node vendors/lab-ontology/scripts/test_review10_batch2.mjs` | **ALL 5 PASS**（`count_if` 空输入/UQL `COALESCE`、严格签名 arity、`#5b` 3 参 `time_bucket` SQLite `dari_calendar_bucket` & UQL `date_trunc`/拒绝 `Year`、字面量安全 SQL 与结构化 AST 引用、前缀 `ordering`；已移除废弃 `Postgres` 用例） |
| Review-10 Batch 3 验证集（#8–#10） | `node vendors/lab-ontology/scripts/test_review10_batch3.mjs` | **ALL PASS**（70+ 层 `has_nested_exists`、40+ 层 `slot_hints`、`top_per`、`_esub` 嵌套关联 SQLite 实跑、双向基数、无量纲 3 态指标） |
| 优化局部证明义务反例（SQLite 实跑） | `node vendors/lab-ontology/scripts/test_opt_soundness.mjs` | **6/6 PASS**（`UNION` 去重列裁剪保留 2 行、`DISTINCT` 后 `project` 保留 2 行、空表无分组 `COUNT(*)` 返回 1 行 `0`、Pivot `window_measure` 重放选 `B`、析取 `o->site` FD 推导与 `group_by(o)`、**`least`/`greatest` 对称空值传播与无序端点对分组/筛选**） |
| 证明体系 ↔ SQLite 声音性预言机（4 族） | `node vendors/lab-ontology/scripts/oracle_proof_soundness.mjs --rebuild` | **1,064/1,064 PASS**（**266** 用例：`fd_join_ref` 86/344、`scalar_chain` 25/100、`bounds_order` 38/152、`measure_fanout` 117/468，含 1:N `via` 正/反向；4 个对抗 SQLite 库，non-vacuous：`fd=1356, uk=776, null=1696, bound=448, order=48, extremum=32, measure=136, reject=56, count_if=252`，**0 失败**） |
| SQL 优化器穷举等价性预言机（8 族） | `node vendors/lab-ontology/scripts/oracle_sql_optimizer.mjs --rebuild` | **5,040/5,040 PASS**（**1,244** 用例、**434** 触发改写 `opt!=ref`，含 `plan_linear` `count_if`/`count_distinct` `420/137/1680` 与 `scalar_chain` `100/20/400`，4 个对抗 SQLite 库，每族均 `fired > 0`，**0 失败**） |
| `onto` SQL AST 与回归单测 | `telora test`（7 套：`p2_localized_boundaries`、`batch2_measure_proofs`、`oracle_soundness_proofs`、`sql_ast_tests`、`batch4_pivot_ref_comp_proofs`、`localized_phase9d_proofs`、`p5_scalar_rules`） | **ALL PASS**（`7/7`、`6/6`、`4/4`、`16/16`、`5/5`、`14/14`、`3/3`） |
| 能力套件（17 组 / 163 用例） | `node vendors/lab-ontology/scripts/run_capability_cases.mjs --rebuild` | **135/163 匹配**（`OK-Acc=74, OK-Rej=61, F-Rej=27, F-Acc=1, BlkQ=0, BlkO=0`；`17-uql length-cases: 10/10`） |
| `exam/questions` 语料 | `dari.compile` / `dari.check` 全量校验 | **227/237 PASS**（parity **237/237**，**`BAD_BALANCE=0`**；新增 1 例真实声音性拒绝 `D1/D1-019.dari`） |
| `tests/dari-cases` 评测集 | 内存 `# -> //` 适配旧注释后校验 | **TP=13, TN=29, FP=0, FN=7, Undec=1**（total=50，`FP=0`；`312/bug-R93-pivot-detail-columns.dari` 已通过） |
| `vendors/dari` 类型检查 | `npm --prefix vendors/dari run typecheck` | **PASS**（`@local/dari-core`、`@local/dari-model`、`@local/dari` 均为 0 error） |
| `packages/dsh` 类型检查 | `pnpm --dir vendors/dari/packages/dsh run typecheck` | **PASS**（`dsh-plugin-dari`、`dsh-plugin-exam`、`dsh-plugin-dari-client` 3/3 均为 0 error） |
| `packages/dsh` 打包构建 | `TELORA_HOST_WASM=dist/telora/telora-host.wasm pnpm --dir vendors/dari/packages/dsh run build` | **PASS**（已打包 `dist/dsh-plugin-exam`、`dist/dsh-plugin-dari`、`dist/dsh-plugin-dari-client`） |
| `dari-model` 回归与阶段测试 | `vendors/dari/tests/{info-receipt-test,route-search-test,knowledge-ssot-discovery-test,phase3-vocab-info-test,phase4-routes-intent-test}.ts` | **5/5 PASS**（含合成用例与真实 `dist/dari_ic.wasm`） |
| `dsh-plugin-dari` 全量测试 | `node vendors/dari/packages/dsh/dsh-plugin-dari/scripts/run-tests.mjs` | **35/36 PASS**（`web-hydration-test.ts` 含既有旧字段名 `a.csn` 待对齐） |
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
- **1 例 `F-Acc`（`13-null/reject-unknown.dari`）**：该用例使用的是**正向等值谓词** `w.region == "West"`（而非否定）。按 `vendors/lab-ontology` 提交 `006cc96` 的 3VL 策略，正向过滤（`==, >, >=`）允许省略 `unwrap_or`（SQL 中 `UNKNOWN` 自然被筛除）；而反向/否定谓词（`!=, <, <=, !`）则由提交 `4ec589f` 降级为 Warning 提示。

## IC 语料失败分类（`exam/questions`：10 例）

- **行上界（3 例）**：`D1/D1-004.dari`、`D1/D1-016.dari`、`D6/D6-013.dari`
- **确定性排序（3 例）**：`D1/D1-021.dari`、`D1/D1-038.dari`、`D2/D2-004.dari`
- **M:N 扇出未去重计数（1 例，第二波真实声音性拦截）**：`D1/D1-019.dari`（`d->links->attached_devices |> group_by(n) |> project({..., n_links: count()})`，`[query-reduction]` 正确拦截双跳 M:N 上的 `count()`，应改用 `count_distinct(l.id)`）
- **`exists` 身份匹配（1 例）**：`D2/D2-001.dari`
- **未支持阶段 `include_empty`（1 例）**：`D5/D5-040.dari`
- **未声明字段 / Trait 未 `narrow`（1 例）**：`D5/D5-041.dari`（`reported_device_code`）

## 第二波穷举预言机捕获与修复（`cd3c53c`）

- **Bug 1（声音性，`onto/src/sql.telora`）**：`DISTINCT |> GROUP BY / SUM` 原先直接输出 `SELECT DISTINCT ts, SUM(watts) ... GROUP BY ts` 而未将 `DISTINCT` 包装为子查询，导致 `measure_fanout` 去重恢复后 `SUM(watts)` 翻倍（`400 -> 800`、`300 -> 400`）。已统一在 `wrap_query_for_slice_stage`、`apply_group_sum_query`、`apply_reduce_many_query`、`apply_reduce_many_cond_query` 与 `apply_reduce_query` 中先包装子查询，并补单测 `test_distinct_then_reduce_sum_wraps_subquery`。
- **Bug 2（声音性，`onto/src/proof_join.telora` + `onto/src/proof.telora`）**：`associate_via_dir` 原本在 `!es.preserves_grain` 时仍原样复制 `f.observations`，错误放行 `VIA_POWER_EDGE_SITE`（`POWER -> EDGE -> SITE`）双跳 M:N 扇出上的 `SUM`/`MEAN`。已抽取纯局部函数 `proof_join::derive_via_observations`，按正/反向 `preserves_grain` 同步维护左右观测源 `fanout` 与 `padded`，并补单测 `test_derive_via_observations_isolated`。
- **Bug 3（完整性，`onto/src/edge.telora`）**：`primitive_endpoints` 反转 `rkind == 0` 直接关系时仅将 `CARD_ONE_TO_ONE` 判为保粒度，遗漏 `CARD_ONE_TO_MANY`（`ontoc/src/lower.telora:2848-2868` 保证其源端键唯一），导致 `D5/D5-029.dari`（`NETWORK_DEVICE_FAN_COLLECTION`）误报 `group_count` 拒绝。已修复为 `card == CARD_ONE_TO_ONE || card == CARD_ONE_TO_MANY`，补单测 `test_edge_reverse_one_to_many_preserves_grain` 与预言机 `via_1n` 正/反向用例（`D5/D5-029.dari` 恢复 PASS）。

## 权威发布与 `review-4` 验证点

- `ontoc` 单源发布：删除 `compile_model.mjs` 中正则 `parseIcOnto` 与按字段名猜测 Measure 逻辑；字段改名保持 `metric` / `allowed_reductions`，`filter_eq` 仅输出 `Eq`，跨域同编码保持分离，词典变更失效 `contract_id` / `revision`，恢复 `via_members` 联合集合（`unions=14`）。
- 回执与导航：零 `from_union!` 残留，移除无条件 `connect(deny_none(...))` 默认骨架；自环关系双向保留独立角色（`parent_device` / `child_devices`、`parent_site` / `child_sites`）；过滤字面 `"none"` 角色；`disj` 关系不再出现“优先”。
- `info` 与 `vocab` / `discover`：`dari_kg_info` 支持 `detail?: "brief" | "full"`；`Measure` 展示声明允许归约、无 `sum` 提示、可加轴非自动授权提示与同指标其他提供方；`vocab` 保留完整 `metric`、带范围角色及短枚举业务值（`up`/`on`/`off`），`discover` 支持按 `metric` 与导航角色发现。
- `routes` 意图约束：`dari_kg_routes` 支持 `intent?: "filter_source" | "read_target" | "count_target"` 与 `preserve_source?: boolean`，对冲突参数返回 `route-invalid-arguments`；区分 `已建模` / `明确无此关系` / `尚未建模`（未建模禁止用于 `!exists` 证明）；`count_target + preserve_source: true` 警示 `allow_none` 后直接 `count()` 的误计风险且不编造未验证保零模板。

## `review-10` 关键修复汇总

- **Batch 1（`4f1c919`）**：
  - #11 验收器加固：`run_capability_cases.mjs` 移除缺失结果空对象兜底，区分缺失/重复/无诊断静默拒绝与错误码/位置/SQL/绑定校验。
  - P0 #1 隐藏分组键：`proof_reduction.telora` 仅在 `kept_base`（含固定槽）能函数决定原 `groups` 时发布唯一键与派生 FD，防止伪唯一键消除所需 `DISTINCT`。
  - P0 #2 切片边界：`sql.telora` 中 `OrderBy`、`FilterInRange`、`FilterScalar`、`Filter*Exists` 统一改走 `wrap_query_for_slice_stage`，避免谓词穿透 `LIMIT/OFFSET`。
  - P0 #3 Pivot 排名凭证：收紧绑定校验（方向/评分名/目标/实参个数），由 `pack_pivot_sql` 直接消费 `pivot_compiled` 权威重放 SQL，移除硬编码 `SUM(pivot_value) DESC`。
- **Batch 2（`7d10c76`）**：
  - #4 `count_if` 空输入：`COUNT(CASE WHEN ... THEN 1 ELSE NULL END)` 保证空输入/全假/全 `UNKNOWN` 返回 `0`，并统一 UQL 未分组计数的 `COALESCE(..., 0)` 包装。
  - #5 调用签名 arity：收紧 `time_bucket`（仅 2 参 UTC）、`fixed_bucket`（3–4 参）、`count_if`、`asc`/`desc`、`nth`、`slice`、`distinct`、`fit_to_view`、`deny_none`/`allow_none`/`is_some`/`is_none` 参数个数校验并定位多余实参。
  - #6 字面量安全 SQL 与结构化 AST 引用：扫描器跳过 `'...'`（含 `''` 转义）和 `"..."`（含 `""` 转义）；`extract_referenced_now` 仅在存在 `CAST(? AS INTEGER)` 时消歧时钟；`referenced_later` 改为结构化 `ref` 节点遍历（不再匹配字符串字面量或子串）。
  - #7 前缀排序与并列探针：`result_ordering` 改为严格沿 `rel.features.order_slots` 前缀输出，遇到首个不可见排序列即停止；`top_probe` 禁止猜测物理列名或静默丢弃业务并列键。
- **Batch 3（`f21fb04` / `c87ea17`）**：
  - #8 消除深度预算回溯：删除 `has_nested_exists_plan(..., 64)` 与 `describe_synthetic_slot_depth(..., 32)`，改为在 `RelFeatures` / `ProofCtx` 局部维护 `has_nested_exists` 与 `slot_hints`；`top_per` 派生分区槽识别 `Real` 并拒绝；修复嵌套 `FilterEdgeExists` 共用 `_esub` 导致 SQL 别名遮蔽的 Bug（改为 `_esub_<right_rel>`）。
  - #9 & #10 权威双向基数与 3 态指标授权：`ontoc` `PublicationManifest` 导出 `from_card`/`to_card` 与 `allow_declared`；`compile_model.mjs` 移除硬编码 `fromCard="Many0"`、无量纲指标挂载限制与空允许列表 `"Avg"` 兜底，输出 `allow_state`（`explicit`/`forbidden`/`inferred`/`undeclared`）；`dari-model` 透传并渲染 `allow_state`。

## 编译性能与 SQL 体积基线（全量 `onto::sql_ast` + 局部证明义务后）

环境：warm uncached，Node `v24.21.0`。

### SQL 体积对比（`exam/questions` 237 题，224 通过）

| 指标 / 用例 | `02ab3df` 基线 | `712f09e`（全量 AST） | 变化 |
| --- | ---: | ---: | ---: |
| 语料 SQL 总字节 | `1,227,827 B` | **`527,242 B`** | **`-57.1%`** |
| `badBalance`（括号失衡） | `75` | **`0`** | 清零 |
| `D1-025` | `78,689 B` | **`10,005 B`** | **`-87.3%`** |
| `D2-035` | `56,679 B` | **`11,476 B`** | **`-79.8%`** |
| `D3-001` | `54,817 B` | **`10,104 B`** | **`-81.6%`** |
| `D2-036` | `44,413 B` | **`17,949 B`** | **`-59.6%`** |
| `D2-007` | `34,452 B` | **`6,588 B`** | **`-80.9%`** |
| `D4-032` | `19,708 B` | **`6,002 B`** | **`-69.5%`** |

### 编译与检查延迟对比

| 用例 | 原始基线 | `02ab3df`（全量） | `712f09e`（全量） | `712f09e`（`checkOnly`） |
| --- | ---: | ---: | ---: | ---: |
| `D2-036`（5q + pivot） | `105.8 ms` | p50 `26.8 ms` | **p50 `14.4 ms`**（**-46%**） | **p50 `10.5 ms`** |
| `D4-032`（3q） | `86.0 ms` | p50 `16.2 ms` | **p50 `7.8 ms`**（**-52%**） | **p50 `5.8 ms`** |
| `D2-035`（3q / 55 UNION ALL） | `117.9 ms` | p50 `25.0 ms` | **p50 `11.6 ms`**（**-54%**） | **p50 `6.5 ms`** |
| `exam/questions` 全量 237 题 | p50 `5.5` / mean `8.6` / p95 `21.8` / max `115.5 ms` | p50 `3.5` / mean `5.0` / p95 `12.9` / max `46.0 ms` | **p50 `3.6` / mean `5.2` / p95 `12.2` / max `65.0 ms`** | **p50 `2.8` / mean `3.3` / p95 `6.8` / max `11.1 ms`** |

补充：
- 全量 AST 仅保留闭集逻辑算子 `sql_ast::LogicalOp` 与开放物理算子 `sql_ast::Expr::Physical`，仅支持 `Sqlite` 与 `Uql` 两个方言（已移除 `Postgres`）；模型层 `StaticModel` 固化 `field_exprs` / `unionset_arm_asts` / `ds_view_asts` / `pred_asts`。
- 局部优化证明义务覆盖：`UNION` 去重禁止列裁剪、`UNION ALL` 分支位置对齐校验、无分组聚合防坍缩、未限定 `ORDER BY`/`GROUP BY` 别名保护、位置参数与 `Raw` 节点防丢弃/防重复、重复非平凡表达式防折叠放大、变量捕获避免的别名改写与非 `$` CTE 隔离、`dedup_or_exprs` 参数分支保护、`Project`/`ProjectAliased` 遇 `DISTINCT`/聚合先包装、`analyze_plan` `Narrow` 守卫与传递 `disq` 及自底向上 `subtree_has_pos`。
- `dari.check` vs `dari.compile` 全量 **237/237** 题（224 通过）非 SQL 字段完全一致；6 个重点报表 SQLite `EXPLAIN` 语法错误 `0`、`NOT ((` 出现次数 `0`。

## 已知限制与待办

- `pnpm` 由 `mise` 管理（`v12.31.0`）；当前 `rustup` 仅安装 `x86_64-unknown-linux-gnu`（未安装 `wasm32-unknown-unknown`），因此构建 `packages/dsh` 需传入 `TELORA_HOST_WASM=dist/telora/telora-host.wasm` 复用现有宿主 wasm（或执行 `rustup target add wasm32-unknown-unknown` 从源码重编）。
- `05-trait/ok-optional.dari`（可选 Trait `?` 语法）与 `D5-040`（`include_empty`）尚未进入当前已验收语法集。
- `D6/D6-001.dari` 与 `312/bug-R93-pivot-detail-columns.dari` 使用 3 参 `time_bucket(..., tz)`，当前按 `review-10 #5` 严格拒绝（仅支持 2 参 UTC 签名）；如需支持本地自然日桶须补齐时区桶语义与 SQL 发射。
