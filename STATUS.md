# 测试状态报告（`T27`）

更新时间：2027-01-01

## 分支与提交基线（按引擎 / 模型 / 稿件三版本记录）

| 维度 / 仓库 | 分支 | 当前提交 | 说明 |
| --- | --- | --- | --- |
| `dataseer-ic`（伞仓） | `T27` | 本次提交 | 完成 Review-30 Batch 1–3：必选窄化守卫与单臂事实统一、静态类型化 Trait 映射与能力交集、手算入口等价预言机 + 5/5 故障注入、版本化参考卷与 UQL 审计脚本、固定 Node 热态延迟与稳态 RSS 基准（均本地 `T27` 提交，未推送） |
| 引擎 + 模型 `vendors/lab-ontology` | `T27` | `35969d3` | 含 `?Trait`（`e374b62`）、Review-30 Batch 1–3（`400163c` / `928ad62` / `2419824`）、`dfb8361`（局部化 `single_arm_collapse_allowed`）、`39be939`（`pred_asts` + `missed_impl_guard`）、`569ffaf`（收紧 `navigation-base`）及 `35969d3`（引号与标识符边界安全的 `Expr::Raw` 改写 + 结构化 `impl ... where field == val`） |
| 稿件 `exam` | `T27` | `1eb876f` | 含 `f9f37a5`（`D1-019`、`D2-001`、`D5-041` 修正达 `237/237`）、`1eb876f`（25 份稿件迁移至 `ALL_DEVICES \|> narrow(Trait)`，已逐份核对 `EntPonElement` 等实际 `WHERE` 成员范围） |
| `vendors/dari` | `T27` | `83584ba` | 含 `524954c`（`wire_decode` 端到端往返）与 `83584ba`（`codec-descriptors.ts`：可空 `wire_decode` 在非空 fallback 之前保留 SQL `NULL`） |
| `vendors/telora` | `T27` | `5455ff3b` | 修复 `DisplayBool` 模板插值 `LocalTee` 栈泄漏（改用 `LocalSet`），新增 `string_interpolation_bool_executes` |

构建产物：`dist/dari_ic.wasm`（`8,875,909 B` = `8.46 MiB`）、`vendors/lab-ontology/dist/capability_runner.wasm`（`7.91 MiB`）、`vendors/lab-ontology/dist/sql_opt_oracle_runner.wasm`（`3.85 MiB`）、`vendors/lab-ontology/dist/proof_oracle_runner.wasm`（`4.20 MiB`）。运行时：`@deepseek-ai/dsh` **`0.4.0-rc.2`**。

## 测试总览（分列报告：可编译性 / 证明声音性 / 优化等价性）

| 套件 | 命令 | 结果 |
| --- | --- | --- |
| **稿件可编译与一致性（Sqlite + UQL）** — `exam/questions` | `node scripts/check-exam-corpus.mjs --dialect=both` | **Sqlite 237/237 PASS**（parity **237/237**，`BAD_BALANCE=0`，`PREPARE_MAIN=393/393`，`PREPARE_TOTAL=242/242`，`PREPARE_ERRS=0`；`mainLj=98`、`mainJ=53`、`maxSqlBytes=5,821 B`，总 SQL **614,959 B** = 主 `412,387 B` + `total_sql` `202,572 B`）；**UQL 237/237 PASS**（`main=393` 最长 `7,272` 字符 / `7,288 B` [`D2/D2-004:series`]，`total=242` 最长 `4,657` 字符 / `4,683 B` [`D5/D5-003:rows`]，`OVER_64000=0`、`BINDING_MISMATCH=0`、`BAD_BALANCE=0`；注：`COLLATE BINARY` 出现 `210` 次，待生产 UQL 方言核实） |
| **JS `wire_decode` 端到端** | `node vendors/lab-ontology/scripts/test_wire_decode_e2e.mjs` | **7/7 ALL PASS**（#1–#6 同前；新增 #7 直接测试 `wrapCodecWithWireDecode` 可空 `NULL` 保护、非空 fallback 与 `Number.MAX_SAFE_INTEGER` 边界） |
| **迁移成员核对** — 25 份 `narrow` 稿件 | `review12_sqlite_verify.mjs` | **25/25 PASS**（`IsManaged` 的 `EntPonElement` 臂均严格限定 `olt`/`onu`、排除 `spl`；纯交换机过滤的 `D5-016` 等已自动剪除死臂） |
| **手算入口等价性预言机 + 故障注入 / 真实变异** | `oracle_entrypoint_equiv.mjs`（含 `--self-test`）+ `test_producer_mutations.mjs` | **36/36 PASS，0 失败**（`collapse=16`、`req_opt=10` [含结构化 `where flag == Y` 与 `'$alias.example'` raw 字面量反例]、`order_commute=2`、`decl_order=4`、`typed_maps=4`）；`--self-test` **6/6 CAUGHT**；`test_producer_mutations.mjs` 隔离重编 6 处真实 `.telora` 变异 **6/6 KILLED**（`missed_subset_guard`、`missed_impl_guard`、`ref_only_key_upgrade`、`collapse_dropped_col`、`first_impl_misuse`、`using_degraded_to_null`） |
| **证明声音性** — 证明体系 ↔ SQLite 预言机（7 族） | `node vendors/lab-ontology/scripts/oracle_proof_soundness.mjs --rebuild` | **1,324/1,324 PASS**（**394** 用例：`fd_join_ref` 104/416、`scalar_chain` 25/100、`bounds_order` 44/176、`measure_fanout` 149/473、`member_barrier` **42/129**（含 `mb/pos/narrow_opt_partial_subset` 与非空操作 `distinct`/`slice`/`group_count` 屏障负例）、`repr_wire` **19/19**、`join_cert` **11/11**（`issued=4,kept=5,pruned=2`）；`coverage=PASS golden=PASS`，**0 失败**） |
| **证明预言机故障注入自检**（含关键 ID 门槛） | `node vendors/lab-ontology/scripts/oracle_proof_soundness.mjs --self-test` | **21/21 CAUGHT**（含新增 `mb_narrow_opt_leaks_non_trait`） |
| **优化等价性** — SQL 优化器穷举预言机（10 族） | `node vendors/lab-ontology/scripts/oracle_sql_optimizer.mjs --rebuild` | **6,288/6,288 PASS**（**1,556** 用例、**745** 触发改写 `opt!=ref`，4 个对抗 SQLite 库，10/10 族均 `fired > 0`，`prune` **311/46/1,244**，`left_join_prune` **19/13/76/76 PASS**，**0 失败**） |
| **优化局部证明义务反例**（SQLite 实跑） | `node vendors/lab-ontology/scripts/test_opt_soundness.mjs` | **8/8 PASS**（含新增 `#8` `D1-002`/`D1-035` 消除与 1:N `LEFT JOIN` 保守保留校验） |
| **Review-12 & 隐藏补键 SQLite 实跑** | `step3_sqlite_verify.mjs` + `review12_sqlite_verify.mjs` | **ALL PASS**（边界并列 `LIMIT 3`、`D2-001` `fan_page`+`total_sql` 零 `__onto_tie_*` 泄漏且无冗余 `device`、`D1-001`/`D5-040` 排除 `SPL`、`include_empty` 过滤后补全 `(Major, 0)`、`order_by(name,id) \|> project(name,ip) \|> fit_to_view()`） |
| **Review-20/22/?Trait/Review-30/nav-base 端到端声音性** | `node vendors/lab-ontology/scripts/test_review20_soundness.mjs` | **11/11 PASS**（含 #11 `connect`/`exists` 拒绝 `x.id->peer` 与 `$.id->peer`，精确 `navigation-base` span） |
| **`onto` 全量单测（27 套）** | `telora -C vendors/lab-ontology/onto test <suite>` | **27/27 套全绿**（含 `hidden_tie_and_narrow_tests` **17/17**、`p2_localized_boundaries` **8/8**、`sql_ast_tests` **23/23** [新增 `test_rewrite_raw_alias_skips_literals_and_ident_prefixes`]） |
| **能力套件（17 组 / 163 用例）** | `node vendors/lab-ontology/scripts/run_capability_cases.mjs --rebuild` | **163/163 匹配**（`OK-Acc=102, OK-Rej=61, F-Rej=0, F-Acc=0, BlkQ=0, BlkO=0`；`05-trait` **6/6**、`17-uql length-cases: 10/10`） |
| **验收器故障注入测试** | `node vendors/lab-ontology/scripts/test_capability_verifier.mjs` | **9+2 PASS**（含双诊断拼装拦截、`hasRuntimeDiag` 拦截、仅长度失败 `computeRunVerdict` 拦截、CLI `--json` 退出码校验） |
| `tests/dari-cases` 历史评测集 | 内存 `# -> //` 适配旧注释后按前缀核验 | **TOTAL=50**：`ok-*` **11/15**（`FN=4`）、`error-*` **28/28**（**`FP=0`**；`312/error-67-navigation-base.dari` 已按 `navigation-base` 精准拒绝 `$.id`）、`bug-*/source-*` **5 通过 / 2 拒绝**（废弃字段 `main_resource_domain`），详见下方分类表（与 163 能力套件独立统计） |
| `vendors/dari` 类型检查 | `npm --prefix vendors/dari run typecheck` | **PASS**（`@local/dari-core`、`@local/dari-model`、`@local/dari` 均为 0 error） |
| `packages/dsh` 类型检查 | `pnpm --dir vendors/dari/packages/dsh run typecheck` | **PASS**（`dsh-plugin-dari`、`dsh-plugin-exam`、`dsh-plugin-dari-client` 3/3 均为 0 error） |
| `packages/dsh` 打包构建 | `TELORA_HOST_WASM=dist/telora/telora-host.wasm pnpm --dir vendors/dari/packages/dsh run build` | **PASS**（已打包 `dist/dsh-plugin-exam`、`dist/dsh-plugin-dari`、`dist/dsh-plugin-dari-client`） |
| `dari-model` 回归与阶段测试 | `vendors/dari/tests/{info-receipt-test,route-search-test,knowledge-ssot-discovery-test,phase3-vocab-info-test,phase4-routes-intent-test}.ts` | **5/5 PASS**（含合成用例与真实 `dist/dari_ic.wasm`） |
| `dsh-plugin-dari` 全量测试 | `node vendors/dari/packages/dsh/dsh-plugin-dari/scripts/run-tests.mjs` | **36/36 PASS**（`web-hydration-test.ts` 已对齐 `alarm_sequence_number`） |
| `dsh` 安装与启动验证 | `node --test tests/install-profile.test.mjs` + 真实 `install-profile 19999` & `run-dsh.sh` | **6/6 PASS**；`dsh@0.4.0-rc.2` frozen install 与 Web 启动零报错 |
| 旧语法残留检查 | `grep -rn "from_union!" vendors/dari/packages/{dari-model,dsh/dsh-plugin-dari}/src/` | **0 处残留** |

## 能力套件明细（17 组 / 163 用例）

| 分组 | Total | OK-Acc | OK-Rej | F-Rej | F-Acc | BlkQ | BlkO |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `01-dataset` | 6 | 3 | 3 | 0 | 0 | 0 | 0 |
| `02-subset` | 5 | 4 | 1 | 0 | 0 | 0 | 0 |
| `03-extension` | 5 | 3 | 2 | 0 | 0 | 0 | 0 |
| `04-unionset` | 5 | 4 | 1 | 0 | 0 | 0 | 0 |
| `05-trait` | 6 | 4 | 2 | 0 | 0 | 0 | 0 |
| `06-relation` | 8 | 6 | 2 | 0 | 0 | 0 | 0 |
| `07-dimension` | 5 | 3 | 2 | 0 | 0 | 0 | 0 |
| `08-measure` | 7 | 4 | 3 | 0 | 0 | 0 | 0 |
| `09-term` | 8 | 5 | 3 | 0 | 0 | 0 | 0 |
| `10-units` | 6 | 3 | 3 | 0 | 0 | 0 | 0 |
| `11-time` | 8 | 6 | 2 | 0 | 0 | 0 | 0 |
| `12-order` | 6 | 5 | 1 | 0 | 0 | 0 | 0 |
| `13-null` | 5 | 5 | 0 | 0 | 0 | 0 | 0 |
| `14-grain` | 5 | 2 | 3 | 0 | 0 | 0 | 0 |
| `15-tree-types` | 36 | 18 | 18 | 0 | 0 | 0 | 0 |
| `16-result-metadata` | 26 | 13 | 13 | 0 | 0 | 0 | 0 |
| `17-uql` | 16 | 14 | 2 | 0 | 0 | 0 | 0 |
| **TOTAL** | **163** | **102** | **61** | **0** | **0** | **0** | **0** |

说明：`reject span hits=41/61`，`17-uql length-cases: 10/10`，**0 不匹配**。

### `?Trait` 可选 Trait 窄化已落地（`163/163`）

- **语法与绑定**：`dari_grammar/src/syntax.telora` 新增前缀 `Optional`（`?`）并重生成 `daric/src/syntax.telora`（同步更新 `tree-sitter-dari/grammar.js`）；`daric/src/query_ast.telora` 支持任意位置的 `?Trait`（含独立 `narrow(?T)`）并拒绝 `narrow(...)` 外的 `?`；`surface_lower.telora` 与 `query_bind.telora` 透传 `optional` 并分发至 `proof::narrow_optional`，通过 `narrow_trait_cols` 解析可选 trait 字段（绝不污染 `active_traits`）。
- **证明与 SQL 发射**：新增 `PlanNode::NarrowOptional((parent_rel, trait_id, added_cols))` 与 `proof::narrow_optional`（完整保留行集/population/arms/subsets/barrier 约束，精确计算 `nullable_slots`/`known_null_slots`）；`onto/src/sql.telora` 在 `unionset_arms_filtered` 与具体表/折叠分支中对部分子集臂（如 `EntPonElement` 的 `olt`/`onu` vs `spl`）与守卫实现生成 `CASE WHEN ... ELSE NULL END`，缺失实现发射 `NULL`。
- **关键修复**：`r20opt` SQLite E2E 实测捕获当 trait 字段复用已有字段（如 `alarm_ref = id`）时，`resolve_alias_field` / `find_slot*` 折叠取末尾会误返回 `narrow_trait_cols` 槽位；现已让名称查找严格跳过 `narrow_trait_cols`，`proof_context::find_slot` 与 `find_slot_for_alias_fid` 采用两遍优先（优先非 `narrow_trait_cols`，未命中再回退以兼容 `associate_declared_priority`）。
- **真库实测**：`ic::ALL_DEVICES |> narrow(?ic::IsManaged) |> project({ id: d.device_id, ref: d.primary_alarm_reference }) |> order_by(asc($.id)) |> top(10)` 在 `dist/dari_ic.wasm` 生成 `EntPonElement` `CASE WHEN _b."classification" = 'ne.category.olt' ... WHEN 'ne.category.pon.onu' ... ELSE NULL END` 与 `EntCollaborationElement` `_b."sn"`，在 `icloud.sqlite` 上成功 `prepare` 并返回精确结果。

## Review-30 收口汇总（Batch 1 / Batch 2 / Batch 3）

- **Batch 1（`lab-ontology 400163c` / `dataseer-ic 25cd7fc`）**：必选 Trait 窄化保留守卫与 2 级 `DS_SUBSET` 单臂折叠；抽出 `DsInstanceFacts` / `init_ds_instance_facts` 统一 `scan` 与单臂折叠的行键、引用专用键、私有槽、时间编码与别名唯一键；`RelFeatures.optional_traits` + `rebind_optional_traits_after_collapse` 让可选字段在单臂折叠后继续存活（`narrow(?T1 + T2) == narrow(T2 + ?T1)`）。
- **Batch 2（`dari 83584ba` / `lab-ontology 928ad62` / `dataseer-ic b99ed99`）**：静态表扩展类型化 `TraitFieldMap`（`FIELD`/`NONE`/`CONST`/`USING`）、`SlotTypeHint::TraitField` 与 `table::expr_may_yield_null`（修复偏映射 `enum_map ... ELSE NULL` 标为 `nullable: false` 与 `wire_decode.fallback: null` 矛盾的问题）；实现与声明顺序无关的能力交集（禁止零实现借用权限）；移除跨兄弟子集 `S1(a)`/`S2(b)` 的 `orig_expr` 盲复用；补齐 `narrow` 模块前缀校验与精确错误 span；修复 `SERVER_FAN |> narrow(ic::FanComponent)` 真实 `ic.onto` 冒烟中暴露的同字段名遮蔽 Bug（`resolve_alias_field` 对 `alias_idx == 0` 优先 `narrow_trait_cols`）；`codec-descriptors.ts` 在非空 `fallback` 前保留可空 `NULL`。
- **Batch 3（`lab-ontology 2419824` / `dataseer-ic 35ce8be`）**：
  - 新增独立手算预言机 `vendors/lab-ontology/scripts/oracle_entrypoint_equiv.mjs`：**30/30 PASS**（直扫 vs 单臂折叠、必选 vs 可选、双序交换、臂/实现/子集声明顺序不变性、类型化映射与越界页/总数），`--self-test` **5/5 FAULT INJECTIONS CAUGHT**。
  - 将 `scripts/check-exam-corpus.mjs`（支持 `--dialect=Sqlite|Uql|both`）与 `scripts/bench-runtime.mjs` 纳入版本控制；UQL 237 题审计显示 **0** 失败、**0** 超 `64,000` 字符、**0** 绑定不匹配、**0** 括号失衡（观察到 `COLLATE BINARY` 出现 `210` 次）。
- **架构债收口（`lab-ontology dfb8361` / `39be939`）**：删除递归回溯执行计划的 `is_clean_narrow_chain`（确认 `onto/src/proof.telora` 已无任何递归 `.plan` 遍历），改为局部特征标志 `RelFeatures.single_arm_collapse_allowed`（`scan` 发布 `True`，`narrow`/`narrow_optional` 透传，单臂折叠与其余全部 `transform` 显式撤销为 `False`）；修复 `ontoc/src/lower.telora` `pack_implementations` 漏发直写 `impl ... where "..."` 守卫的 `pred_asts`；`scripts/test_producer_mutations.mjs` 现区分 `missed_subset_guard`（子集限制）与 `missed_impl_guard`（Trait 实现守卫），隔离重编 6 处真实 `.telora` 变异实测 **6/6 KILLED**（`oracle_entrypoint_equiv.mjs` **34/34 PASS**，`--self-test` **6/6 CAUGHT**）。

### 固定 Node 热态延迟与稳态 RSS 基准（`node scripts/bench-runtime.mjs`）

环境：`Node v24.21.0`、`linux/x64`、`Intel(R) Xeon(R) Gold 6266C CPU @ 3.00GHz`、`dist/dari_ic.wasm = 8,862,498 B (8.45 MiB)`，预热 1 轮后执行 3 轮 × 237 题（各 `711` 次热态调用），`initMs = 267.1 ms`。

| 阶段 | Calls | Avg | P50 | P90 | P95 | Max | 目标 `P90 < 10 ms` | 各轮 RSS (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| `check`（`checkSummary`） | 711 | 3.94 ms | 3.61 ms | **6.22 ms** | 7.10 ms | 12.34 ms | **PASS** | `[485.3, 486.3, 484.8]` |
| `compile`（SQL + bindings） | 711 | 5.04 ms | 4.44 ms | **8.41 ms** | 9.97 ms | 21.09 ms | **PASS** | `[489.3, 488.0, 488.5]` |

内存轨迹：`initial 176.2 MiB → load 271.5 MiB → warmup 473.4 MiB → final 488.5 MiB → peak 489.8 MiB`（满足 `< 500 MiB`，但当前余量约 `10 MiB`）。

### `tests/dari-cases` 非 TP/TN 条目分类（与 163 能力套件独立）

| 分类 | 用例 | 当前表现 | 说明 |
| --- | --- | --- | --- |
| **有效契约 / 待确认（FN）** | `312/ok-R83.dari` | `unknown-field: site_name` on `k` | 未先通过关联/Trait 暴露 `site_name` |
| **有效契约 / 待确认（FN）** | `312/ok-R97a.dari` | `query-viewport: requires explicit deterministic order_by` | 视口要求显式确定性排序 |
| **有效契约 / 待确认（FN）** | `312/ok-YS049.dari` | `query-identity: exists/not_exists requires matching reviewed semantic identity` | 跨集 `exists` 需要已审阅语义身份 |
| **有效契约 / 待确认（FN）** | `312/ok-YS059.dari` | `query-syntax: grouped project: expected field reference, found 'call'` | 分组投影语法差异 |
| **废弃历史字段（Undec）** | `312/bug-R459-site-exists.dari`、`312/source-R459.dari` | `unknown-field: main_resource_domain` | 历史模型字段名已退役 |
| **通过（Undec / bug-*）** | `102/bug-renamed-group-key.dari`、`312/bug-131-null-group-key.dari`、`312/bug-R93-pivot-detail-columns.dari`、`312/source-131.dari`、`D1-025/bug-optional-time-row.dari` | Accepted | 已通过当前编译器校验 |

## `review-22` 后续：Span 索引与 3 向继承穷举一致性预言机（`ea06903`）

- **按数据集 `[start, len]` Span 索引**：在 `StaticModel` 新增 `ds_resolved_trait_spans` 与 `ds_resolved_role_spans`（stride 2，`[start_row, len_rows]`），`onto/src/table.telora` 的 `resolve_trait_impl` / `find_rel_by_role` 优先按 span 切片查找（表为空才回退到全表扫描或动态推导），`ontoc/{lower,emit}.telora` 与 `scripts/compile_model.mjs` 同步序列化；真实 IC 模型（68 数据集）`ds_resolved_trait_spans=136`、`ds_resolved_role_spans=136` 全量不变量校验通过（51 条 Trait 行、463 条角色行，单表最大 28、中位 3）。
- **237 题编译基准（热身、空闲 CPU）**：优化前 `total=1,733.7 ms / avg=7.32 ms / median=5.53 ms / p95=17.84 ms` → 优化后 `total=1,814.6 ms / avg=7.66 ms / median=5.52 ms / p95=18.31 ms`（证实当前 IC 规模下继承查表并非瓶颈，但 span 索引为更大模型封顶 `O(deg(ds))`）。
- **小规模 3 向穷举继承一致性预言机（`onto/tests/inheritance_parity_oracle_tests.telora`）**：对 **380** 个穷举小模型（252 条深度 1–10 链 × 字段/键/Trait 覆盖及部分字段覆盖、32 棵分支树、64 个角色重名/重复字符串池/容器优先级模型、32 个嵌套 unionset 与双跳 Trait 守卫模型）逐项核对 **11 类继承 API**（含 `-1` 与 `ds_count` 越界），验证 `raw dynamic fallback == precomputed span-indexed == precomputed full-table scan` 零差异，且 **5/5** 定向故障注入（删角色 span、反转 Trait 覆盖、篡改 `ds_eff_key`、截断 `ds_pred_chain_spans`、偏移角色 span 起点）全部精确捕获。

## `review-22` 集中继承预计算与 `cte_iso` 暴露的 P0 修复（`b888576`）

- **`StaticModel` 集中预计算继承事实**：新增 7 张平坦表 `ds_eff_schema`、`ds_eff_key`、`ds_root_base`、`ds_pred_chain_spans`、`ds_pred_chain_ds`、`ds_resolved_trait_impls`、`ds_resolved_rel_roles`（不改写自有声明 `trait_impls`/`rel_roles`），由 `ontoc` 调用 `table::populate_inheritance_tables`（`O(n * rel_role_count)` 两遍法）一次计算并随 `emit.telora` / `compile_model.mjs` 发布，已重新生成 `onto_ic/src/generated.telora`（41.0s，零 fuel 错误）。预计算表非空时查表未命中直接返回 `None`；空表（合成单测）回退到同一套动态深度逻辑。
- **彻底清零硬编码深度 `8` 与单跳父级截断**：在 `ontoc/src/lower.telora` 新增 `ds_max_depth_parsed`，全文件替换 **84 行** `, 8)` / `, 8, `（grep 确认 `onto/src` 与 `ontoc/src` 均 **0** 处硬编码深度-8 继承调用）；修复 `onto/src/table.telora`（`effective_schema_ds`、`effective_key_ds`、`domain_determines`、`find_trait_field_id`、`ds_child_subsets_with_trait`）、`onto/src/proof.telora`（`find_alias_for_ds`、`filter_member` 改为 `ds_root_unionset`、`resolve_owner_slot` 复用 `table::find_trait_field_id`）、`onto/src/set_algebra.telora`（复用预计算链与 `table::resolve_trait_impl`）及 `ontoc/src/lower.telora`（`collect_union_extra_trait_fields`、`build_arm_extra_trait_expr`、`pack_priority_relations` 物理表与 `pack_field_metadata` PK/FK `sem_id` 根数据集对齐）。
- **P0 修复：`cte_iso` 去掉静默跳过后捕获的 4 处成员传播 Bug（`onto/src/sql.telora`）**：移除 `test_review20_soundness.mjs` 中 `if (cteRes?.batch?.accepted)` 改为强制断言并补齐 `answer tree!` 与 `all_q` 后，立即捕获到 `from(base as b) |> filter(is_member(PON_OLT))` 将 `t_net` 臂漏入 `olt_q`/`onu_q`！根因与修复：`apply_from_query` 透传 `narrowed_arm_ds` 与 `eff_arms`（原传 `-1, None`）；`apply_associate_priority_query` 与 `apply_resolve_ref_query` 左侧透传 `eff_arms`（原传 `None`）；`ScalarSubqueryCmp` 与 `apply_filter_rel_exists_query` 右侧子查询改用 `clear_narrow_env(env)` 防止外层 `narrow_arm_*` 泄漏。
- **9 层端到端与单测回归**：`test_review20_soundness.mjs` 新增 Check 7 `r22deep`（9 层 `L0_BASE -> L1..L9` 实跑 SQLite 验证直扫、键继承 `top(1)`、角色继承 `x->owner`、`ALL_ITEMS |> is_member(L9)`）达 **7/7 PASS**；`hidden_tie_and_narrow_tests` 新增 `test_review22_deep_inheritance_and_precomputed_parity`（含原始/预计算双表全轴等价与 `compose_from |> is_member(PON_OLT)` 回归）达 **12/12 PASS**。

## `review-21` 收口汇总（`23bae91`）

- **P0 多级 `subset` 祖先谓词链全路径统一**：在 `onto/src/set_algebra.telora` 新增并导出 `subset_chain_to_base(m, ds_id)`（显式报告循环、非法父级与 unionset 根）并为 `subset_chain_to_ancestor` / `resolve_trait_impl_chain` 补 `visited` 环保护（父→叶序）；在 `onto/src/sql.telora` 抽取共享 `push_subset_chain_preds`（多级链 `pcb < 0` fail-closed），接入全部 5 条发射路径（`emit_target_table_source`、`emit_scan_query`、`apply_associate_query`、`apply_via_assoc_query`、`emit_via_hops_chain`），修复 `from(CORE_OLT)` 直扫遗漏祖先谓词的问题。
- **P0 `apply_associate_query` 右侧目标 Bug（由新预言机 `mb/pos/left_join_core` 捕获）**：`apply_associate_query` 原先通过 `proof::slot_origin_ds(ctx, jp0.1)` 解析 `actual_right_ds`，返回的是基表 `PON_DEV` 而非被连接的多级子集 `CORE_OLT`，导致 `LEFT JOIN CORE_OLT` 漏放 `onu_core`/`olt_edge`/`null_core`；改为优先读取 `rel.features.alias_ds[right_alias]` 后完全修复。
- **P1 编译期多级子集与环检测**：`ontoc/src/lower.telora` 新增 `is_descendant_subset_depth` 与 `resolve_subset_root_table_loop`（修复三级子集 `sql_table` 为空并在编译期拒绝循环 `subset` 声明），替换 `build_subset_of_union_view_sql`、`build_subset_of_union_view_ast` 与 `enrich_base_resolve_sql_cols` 中的单跳父级判断。
- **P1 消除硬编码深度 `8` 与非活跃臂歧义**：`onto/src/table.telora` 新增并导出 `ds_max_depth(m) = ds_count(m) + 1`，替换 `table.telora`、`set_algebra.telora`、`proof.telora` 中所有硬编码深度 `8`；`proof::filter_member` 的 `ambig_arm` 仅检查存活的 `cur_arm_idxs`（目标归属仍检查全部 `arms`），避免已被剪枝的臂造成伪歧义。
- **预言机与测试加固**：`proof_oracle` 新增 `SRC_LINK -> CORE_OLT` 关系与 5 条 `mb/pos/*` 用例（直扫、`A\B|>A`、`A\B|>B`、`LEFT JOIN CORE_OLT`），`t_mpon` 扩展为完整 3×3 笛卡尔网格 `cls ∈ {OLT, ONU, NULL} × tier ∈ {CORE, EDGE, NULL}`；`--self-test` 新增 4 项 `expectFailMatch` 精确子串断言故障注入（`13/13 CAUGHT`）；`hidden_tie_and_narrow_tests` 扩至 `11/11`、`localized_phase9d_proofs`（为合成 `MGD_DEVS` 补 `ds_view_sql`）保持 `14/14`、`test_review20_soundness.mjs` Check 6 覆盖 `direct_core`/`CORE_OLT_L3`/`LEFT JOIN CORE_OLT`/`CTE iso`/`top_per` 边界（`6/6 PASS`）。

## `review-20` 收口汇总（`ddb36cf` / `05c48cc`）

- **P0 方向化 `is_member` 子集分类与 3VL 补集**：`RelFeatures` 新增 `active_arm_excl_subsets`，`BuildEnv` 新增 `narrow_arm_excl_subsets`（`merge_narrow_arm_excl_subsets` 按臂去重取并集）；`proof::filter_member` 拒绝 `f.sliced` 与 `f.grain != GRAIN_DETAIL`，按 `ds_is_or_sub` / `ds_disjoint` 方向化分类（未知交集 fail-closed），`narrow` 在存在排除子集时不坍缩单臂；`sql::apply_arm_subset_wheres` 以 `CASE WHEN (<ep>) THEN 0 ELSE 1 END = 1` 实现 3VL 安全二值补集，使 `NULL` 分类行归入 `!is_member` 且正反分区严格互斥并集复原。
- **P0 空 `FilterMember` / `FilterExists` 保留列形状**：抽出 `build_pruned_empty_query`，以 `FromSource::Subquery((SELECT NULL AS "<col>", ... WHERE 0, "t0"))` 保留完整 `visible_slots` 列别名，确保后续 `project` / `group_by` / 全局 `count()` 均能解析且无真实表扫描。
- **P1 `include_empty` 域分块与视口上下界**：抽取共享 `validate_include_empty_enum`；`build_include_empty_domain_node` 将超过 200 项的枚举域分块为 `SELECT _ie_c."<key>" AS "<key>" FROM (...) AS _ie_c`（不被 `fold_subqueries_at` 展平），避免触碰 SQLite 默认 `SQLITE_MAX_COMPOUND_SELECT=500`；`daric/src/surface_lower.telora` 在 `is_viewport` 时置 `min_rows = 0`（保留 `total_sql`），保证 `0 <= min_rows <= max_rows <= 100`。
- **P1 能力验收器可靠性**：`run_capability_cases.mjs` 将 `!hasRuntimeDiag` 纳入 `actualAccept`，要求单条诊断同时满足 `codeOk && stageOk`（及 `strict_span && at` 下的 `spanMatch`），抽出并导出 `computeRunVerdict(totals, lengthAudit)` 覆盖 `lengthAudit` 失败并在 `--json` 分支前统一设置 `process.exitCode`；`test_capability_verifier.mjs` 扩至 **9+2** 项故障注入（含 CLI `--json` 退出码校验）。
- **P2 适配器 / 路由 / 测试卫生**：`dari-integration.ts` 导出唯一 `finalizeBoundaryTie` 并显式校验 `hasOwnProperty && !== undefined`（缺列报错含列名与排名）；`dataset-routes.ts` 与 `navigation-receipt.ts` 将 `unionCoverage` 键改为 `${union.id}\0${edge.relation}`（匹配 `edge.from` / `edge.to`）；对齐 `localized_phase9e_proofs.telora:290`（`COUNT(CASE WHEN ... THEN 1 ELSE NULL END`）与 `web-hydration-test.ts:349`（`a.alarm_sequence_number`）；新增受版本控制的 `vendors/lab-ontology/scripts/test_review20_soundness.mjs`。

## 第二波穷举预言机捕获与修复（`cd3c53c`）

- **Bug 1（声音性，`onto/src/sql.telora`）**：`DISTINCT |> GROUP BY / SUM` 原先直接输出 `SELECT DISTINCT ts, SUM(watts) ... GROUP BY ts` 而未将 `DISTINCT` 包装为子查询，导致 `measure_fanout` 去重恢复后 `SUM(watts)` 翻倍（`400 -> 800`、`300 -> 400`）。已统一在 `wrap_query_for_slice_stage`、`apply_group_sum_query`、`apply_reduce_many_query`、`apply_reduce_many_cond_query` 与 `apply_reduce_query` 中先包装子查询，并补单测 `test_distinct_then_reduce_sum_wraps_subquery`。
- **Bug 2（声音性，`onto/src/proof_join.telora` + `onto/src/proof.telora`）**：`associate_via_dir` 原本在 `!es.preserves_grain` 时仍原样复制 `f.observations`，错误放行 `VIA_POWER_EDGE_SITE`（`POWER -> EDGE -> SITE`）双跳 M:N 扇出上的 `SUM`/`MEAN`。已抽取纯局部函数 `proof_join::derive_via_observations`，按正/反向 `preserves_grain` 同步维护左右观测源 `fanout` 与 `padded`，并补单测 `test_derive_via_observations_isolated`。
- **Bug 3（完整性，`onto/src/edge.telora`）**：`primitive_endpoints` 反转 `rkind == 0` 直接关系时仅将 `CARD_ONE_TO_ONE` 判为保粒度，遗漏 `CARD_ONE_TO_MANY`（`ontoc/src/lower.telora:2848-2868` 保证其源端键唯一），导致 `D5/D5-029.dari`（`NETWORK_DEVICE_FAN_COLLECTION`）误报 `group_count` 拒绝。已修复为 `card == CARD_ONE_TO_ONE || card == CARD_ONE_TO_MANY`，补单测 `test_edge_reverse_one_to_many_preserves_grain` 与预言机 `via_1n` 正/反向用例（`D5/D5-029.dari` 恢复 PASS）。

## `review-11` 三批加固与修复（`e92c7f3` / `55d602d` / `2b61f76`）

- **Batch A（`e92c7f3`，预言机验收自检加固）**：`proof_oracle/lib.telora` 支持部分可见 RHS 的 FD 投影（记录 `dropped_fd_lhs_hidden`）、显式 `seed_expected` / `expected_err_code` / `expected_err_substr`、`emit_pre_obs_sql -> Result`（缺失必报错）、拆分 `SUM`/`MEAN`/`COUNT_DISTINCT`/`MIN`/`MAX` 模式、`count_if` 前置观测精确 3VL 核对、从 `PlanNode::OrderBy` + `sort_certs` 提取排序方向与 `NULLS FIRST/LAST`；`oracle_proof_soundness.mjs` 改为负例单次校验（`reject=39`）、双向组集合一致校验、原始操作数极值校验、手算黄金小表基准 `golden=PASS`，以及 `--self-test`（**6/6** 故障注入全部拦截）；重新归类了 6 组此前被静默丢弃的种子。
- **Batch B（`55d602d`，两个 P0 证明修复）**：
  - **P0-1（已扩行左输入 + `via`）**：`proof_join::derive_via_observations` 原先仅看静态 `rev_preserves_grain`，修复为 `rev_preserves_grain && src_unique_in_left`（在非引用键上用 `fd::determines_with_fixed` 证明当前左输入源键唯一）；新增 `p2_localized_boundaries` 场景 5–7 与预言机 `p0_via_fanned`（`via 5` `VIA_DEV_POWER`：未扩行放行 / 扩行拒绝 / 固定边恢复 / 去重恢复）。
  - **P0-2（LEFT JOIN 补空 vs 可空左部 FD）**：在共享 `onto/src/fd.telora` 新增 `pad_right_fds`（按补空前可空集合保留含必非空左部分量的规则，全可空或空左部仅保留恒等 RHS），统一替换 `proof_join.telora` 与 `reference.telora` 的两处 `strip_empty_lhs_fds` 并接入 `derive_join_fds` / `derive_via_fds` / `derive_resolve_fds` / `derive_priority_fds`；新增 `test_pad_right_fds_isolated` 与预言机 `null_pad_fd/coal_ps`（`SITE LEFT JOIN DEV(COALESCE(p_site, 'fb'))` 实时触发真实 NULL 与补空 NULL 碰撞）。
- **Batch C（`2b61f76`，`UNION ALL` 按列位置裁剪）**：重构 `onto/src/sql_ast.telora` 的 `try_prune_node_cols`（`node_output_names` / `try_prune_select_by_positions` / `try_prune_node_by_positions`），从首臂解析位置索引并按位置同步裁剪全部分支，拒绝重复列名与嵌套 `UNION DISTINCT`；新增 `test_union_all_column_pruning_by_position`、`sql_opt_oracle` 4 组列位置置换用例（`prune` 触发改写 `28 -> 45`）以及 `test_opt_soundness.mjs` #7（`('A','1')`/`('B','2')` 精确得到 `['2','A']`）。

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

## 已知限制与待办

- `pnpm` 由 `mise` 管理（`v12.31.0`）；当前 `rustup` 仅安装 `x86_64-unknown-linux-gnu`（未安装 `wasm32-unknown-unknown`），因此构建 `packages/dsh` 需传入 `TELORA_HOST_WASM=dist/telora/telora-host.wasm` 复用现有宿主 wasm（或执行 `rustup target add wasm32-unknown-unknown` 从源码重编）。
- `tests/dari-cases` 历史评测集明细见上方分类表（与 163 能力套件独立统计），已达成 **`error-*` 28/28、`FP=0`**（`312/error-67-navigation-base.dari` 已按 `navigation-base` 精准定位 `$.id` 拒绝，`312/ok-67-navigation-base.dari` 通过）。
- UQL 审计中发现 `onto/src/sql_ast.telora:3585`（及 `pivot.telora:310`、`reference.telora:73`）在 `Uql` 方言下仍输出 `COLLATE BINARY`（`210` 处），需在生产 UQL 环境确认兼容性或按方言门控。
- 稳态 RSS `488.5 MiB` / 峰值 `489.8 MiB` 虽低于 `500 MiB` 目标，但余量约 `10 MiB`，后续需持续关注内存增长。
- 伞仓验证脚本：`scripts/check-exam-corpus.mjs`（Sqlite + UQL 审计）与 `scripts/bench-runtime.mjs`（固定 Node 热态延迟 + RSS 基准）已纳入 `dataseer-ic` 版本控制；Review-20/22/`?Trait`/Review-30 端到端断言固化于 `vendors/lab-ontology/scripts/test_review20_soundness.mjs` 与 `vendors/lab-ontology/scripts/oracle_entrypoint_equiv.mjs`。
- 架构补充：全量 AST 仅保留闭集逻辑算子 `sql_ast::LogicalOp` 与开放物理算子 `sql_ast::Expr::Physical`，仅支持 `Sqlite` 与 `Uql` 两个方言（已移除 `Postgres`）；模型层 `StaticModel` 固化 `field_exprs` / `unionset_arm_asts` / `ds_view_asts` / `pred_asts` 及类型化 `trait_field_types` / `trait_field_domains` / `trait_map_kinds` / `trait_map_exprs`。
