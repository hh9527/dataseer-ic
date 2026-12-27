# `query!` 算子与证明证据清单

**复核结论**　`query!` 的 3 个来源和 20 个管道算子已有统一的默认效果分类。具体一步能保留哪些证据，取决于当前输入、绑定后的表达式和本步证明。行键、端点重放和有序观测各自传递，消费时分别检查。

| 审查层次 | 当前结论 |
|---|---|
| 证据转移 | 算子按实际效果更新形态、粒度、总体和端点。投影重映射列来源，过滤按可重绑的限制更新观测。分区计数在产生它的阶段闭合。保留分组特征并不保证能重放观测。 |
| 绑定与物理特例 | 作用域、身份归属和算子实参在绑定时检查。扫描导出、分支裁剪、半连接选型和透视打包决定执行方式。改写条件不足时，应检查能否保留原计划。仅有 SQL 写法差异不能判定误拦。 |
| 尚待验证 | 改写前后的原始样本多重集、多输入连接后的计数展示和 PostgreSQL 执行等价性仍需验证。排名边和对齐的内部投影约定本身不足以判定用户查询遭到误拦。 |

**冻结范围**　独立 `RowKey` 和 `mixed latest`（有序观测与普通归约混用）均已通过隔离的 SQLite 与 UQL 回归。文末区分参考执行与仅检查 SQL 的用例。

**清点口径**　以 `operator_contract.effect` 的公开段为索引，与 `scan_source`、`lower_block`、`lower` 交叉核对。`take`、带计数的 `top_per`、`viewport` 和 `into_scalar` 等内部表示不重复计数。`exists` 属于谓词，`latest` 属于组内表达式。本文不覆盖 `tree!` 和宿主执行。

## 从代码追踪一个算子

下文的字母指向 `vendors/lab-ontology/ontology/src` 内的文件，点号后是可搜索的定义、枚举分支或字段。

| 标记 | 文件 | 负责的实际数据 |
|---|---|---|
| S | [surface_query.telora](../vendors/lab-ontology/ontology/src/surface_query.telora) | `State` 的作用域、粒度、列来源、采样绑定、排名、参数槽和计划。`link`、`compile_program`、`lower_block`、`import_relation` 组织跨查询输入，`relation_step` 和 `keyed_pipeline` 共用 `predicate_step` |
| O | [operator_contract.telora](../vendors/lab-ontology/ontology/src/operator_contract.telora) | `Features` 记录端点、同粒度、相对总体和结果形态 `Shape`。`bound_edge` 独立证明至多一和保证匹配，`edge_effect` 再结合连接策略 |
| P | [plan_summary.telora](../vendors/lab-ontology/ontology/src/plan_summary.telora) | `ColumnSummary`、`Factor`、`PlanSummary` 承载声明类型、各分支事实、键与函数依赖、行数上下界、排序及重复风险 |
| F | [predicate_facts.telora](../vendors/lab-ontology/ontology/src/predicate_facts.telora) | `facts_for` 从当前谓词要求的真值提取事实，`infer_with_equality` 限制等值证明 |
| E | [typed_expression.telora](../vendors/lab-ontology/ontology/src/typed_expression.telora) | `CheckedExpression(Plan)` 把逻辑类型、存储、编码、可空性、量纲与表达式计划放在一起 |
| W | [protocol_wire.telora](../vendors/lab-ontology/ontology/src/protocol_wire.telora) | `check_leaf` 检查原始扫描。`CheckedTemplate` 携带摘要和模板，`CheckedLeaf.continuation` 可保存后续需要的 `ProjectedStage` |
| R | [protocol_projected.telora](../vendors/lab-ontology/ontology/src/protocol_projected.telora) | `finish_projected_effects` 消费行或待投影的组，按操作重建阶段，显式保留排序、聚合、截断等附加证据 |
| T | [typed_query_protocol.telora](../vendors/lab-ontology/ontology/src/typed_query_protocol.telora) | `check_plan_internal` 用 `ProvenRelation` 返回检查结果、已注入的可选端点和导航证据（锚点模板或首个失效原因），递归检查输入，组合端点、连接、联合、透视和终结证明 |
| U / C | [union_lowering.telora](../vendors/lab-ontology/ontology/src/union_lowering.telora) / [protocol_cast.telora](../vendors/lab-ontology/ontology/src/protocol_cast.telora) | 按发布模型选择分支、校验边、对齐公共行，处理缺失成员和来源 |

### 可复用的审查模式

以下是逐项审查的固定格式，代码中没有要求所有算子实现这个签名的接口。

```text
输入 = [(当前关系特征, 当前计划)] + 当前算子实参 + 模型契约
绑定 = 在当前可见作用域解析实参，得到 [(标量特征, 表达式或参数槽)]
证明 = 检查本算子的前置条件，记录用于结论的键、依赖、来源与边界
输出 = (保留并重映射的事实 + 新证明的事实, 本次产生的计划)
失效 = 明确删除无法证明继续成立的事实，必要时在消费点拒绝
```

审查时将上游替换为具有相同证据的别名、拆分投影或命名查询。比较可接受性、输出特征、参数对应和值。仅仅 SQL 拼写不同不说明证明有差异。若结论依赖观测重放，还要比较受限后的原始样本及其重复次数。只比较输出列的名称和基础类型不足以断言两个输入等价。

### 契约实际覆盖的层次

| 契约 | 当前实现与失效条件 | 覆盖及限制 |
|---|---|---|
| O `initial`、`transform` | 仅 `initial` 建立新比较基准。`Forward`、`Permute`、`RetainEndpoint`、全量 `Project` 保留四项特征。`Restrict`、`ProjectRestricted` 把 `Exact` 收窄为 `Restricted`。`Select` 丢端点，记录 `Selected`。已有 `Lost` 不会升级 | `pipeline_composition` 比较一组操作的不同分段和插入 `regroup`，`projection_totality`、`no_resurrection`、`selection_is_not_a_filter` 检查失效。这是样例组合律，未穷举所有效果序列 |
| O `effect`、`transform` 的边界 | 对旧输入，`Source`、`Expand`、`Group`、`Collapse`、`Complete`、`Wide`、`Combine` 清除端点和同粒度证明，总体变为 `Lost`。`Align` 丢端点并按可能筛行处理。未知名称直接报错 | `unknown_effect_rejected`、`terminal_effects`。`preserves_population` 只检查同粒度和总体，继续组合还须检查 `shape` |
| O `bound_edge`、`edge_effect`、`join` | 按两端数据集、方向和关系唯一解析。至多一和保证匹配分别证明，后者还要求锚点存在。可能多匹配为 `Expand`。至多一时，可选或保证匹配为 `Extend`，否则为 `Match`。两者均丢端点，只有前者保全总体。已绑定的扫描边可由 `anchored_edge` 将 `Extend` 精化为 `RetainEndpoint` | `join_cardinality_matrix`、`unresolved_edges` 覆盖分类和默认值。同一测试文件中的 `left_join_null_extension`、`fanout_survives_narrowing`、`empty_peer` 用例检查补空、重复与下界。分类矩阵本身未覆盖所有模型角色解析 |
| R `finish_projected_effects` → T `bind_navigation` | R 在本步证明后输出 `(步骤 ID, Effect)`。投影看实际删行，整行已唯一的 `distinct`、覆盖上界的 `take`、完整的普通 `top_per` 可精化为 `Forward`。`nth` 还要求位置为 1。完整但新增计数列的分区是 `Extend`。T 在生产端按作用域、步骤 ID 和种类绑定，向下游传递导航证据与物理投影槽，缺少证明时采用保守分类，原生分组投影另按 `Group` 处理 | `feature-evidence`、`feature-group`、`feature-selection`。同名操作并不共享证明。原生、图展开和辅助步骤没有普遍的精化结果，不能把某个派生路径的结论复制过去 |
| P `PlanSummary`、`Factor`、`refine` | 声明可空性保存在 `columns`，分支事实保存在 `factors`。`proves_present` 要求声明非空或每个存活分支都证明该列存在。`RequirePresent` 才显式改变输出声明。唯一键、上下界、重复风险各自检查 | `presence_and_lower_bound`、`feature-proof`、`feature-composition`。排除未匹配分支不会自动消除一对多贡献，非空也不推出唯一 |
| S `State.samples`、W `bind_observations`、R `project_aggregation` | 聚合前 `SampleScan` 描述采样绑定。扫描和派生聚合都用 `Aggregation`。`feature.series` 将当前列映射到组键，`measures` 标识度量。`source` 保存受限观测计划，`value.slots` 和 `value.outputs` 分别绑定组键和归约表达式。投影按别名更新映射 | `feature-latest`、`feature-pivot`、`feature-composition`。丢失 `source` 后仍可能保留补空所需特征。有来源也须检查系列、度量和贡献粒度 |

### 形态与聚合证据的状态转移

O `next_shape` 决定哪些后继合法。`Table` 经 `wide_per` 重新分组，输出仍是可投影、排序的 `Table`。`pivot` 保留当前总体，进入待打包的 `Pivot`，此后只接受 `fit_to_view`。`Table` 和 `Pivot` 均可进入 `Viewport`。结果转换从 `Table` 进入 `Scalar`。`Viewport` 和 `Scalar` 均无后继。T 在 `check_result` 单独验证结果转换的行数与类型条件。

R `finish_projected_effects` 先检查输入形态，再用本步证明的 `transition.effect` 计算相对本步输入的总体变化，并核对输出形态。`advance_aggregation` 只消费上一步留下的证据和本步绑定。分组归约按新粒度建立自己的聚合证据。

O `effect("filter")` 默认按行过滤。R `ProjectedOp::Filter` 绑定谓词后调用 `filter_effect`，通过 `reads_population` 同时检查本步的总体表达式和已物化的总体依赖列。只有新窗口需要 `filter_population` 生成窗口 SQL，直接读取旧窗口结果也会影响证明。`$.n > 0` 只读当前组的计数，属于 `Restrict`，可保留补空所需的组特征，但无法用原始观测计算该计数。`$.n > avg($.n)` 需要整个输入，带分区的均值同样属于 `Select`。它保留行粒度，撤销端点和上游聚合证据。后续投影或行过滤不能恢复导航、补空或窗口重放。`bound_filter` 和 `feature-proof` 分别检查效果转移与实际消费。

R `ProjectedOp::Project` 将列的总体依赖与本步是否删行分开记录。`restrict_inputs` 在引入私有槽和输出别名前绑定各字段。O `population_read` 在表达式直接计算窗口、自由输入命中上游依赖列，或上游有依赖列且自由输入未知时返回真。R 用对应的输出名重建 `ProjectedStage.population_columns`。同粒度的非投影步骤保留这组列，改变粒度时清空。T 的派生续接沿用阶段，`Lookup` 显式转交原列依赖。

例如 `m:avg($.x,$.key)` 改名为 `limit`，或用 `is_some($.m)` 产生布尔列，后续按这些列过滤仍为 `Select`。投影中的输入删行守卫或实际生效的输出非空要求若读取总体依赖，也判为 `Select`。仅计算均值且保留全部行时，可以再投影掉该列，或用独立的 `m:$.x` 覆盖旧名。若先按均值删行，之后去掉该列不能恢复端点。`population_reads` 和 `feature-proof` 覆盖这些区别。

| 本步总体 | O `aggregate_action` 与 R 的处理 |
|---|---|
| `Exact` | `Carry` 保留已有证据。投影按别名重映射系列、度量和输出槽。已证非空的 `deny_none` 只收窄声明，不新增删行谓词。 |
| `Restricted` | 有绑定时走 `Rebind`。投影先处理输入限制，再映射别名并处理输出限制。过滤谓词必须能在原观测上等价重绑。缺少绑定时走 `FeatureOnly`，重绑失败也要撤销对应重放能力。分组键和计数特征仍可供 `include_empty` 检查。 |
| `Selected`、`Lost` | `Drop` 清除上游聚合证据。后续全量投影或排序不能恢复已丢失的观测。 |

直测见 `wide_and_pivot_shapes`、`pivot_cannot_project`、`pivot_cannot_become_scalar`、`viewport_cannot_project`、`result_cannot_restart` 和 `replay_policy`。`feature-proof` 对照检查过滤后补空与窗口重放，`feature-group` 对照检查已证非空和可能删行的投影。

### 如何区分原始扫描和派生关系

1. S `link` 按词法引用建立依赖。`compile_program` 在每个查询输出处用 `require_input` 检查行形态。`lower_block` 分别导入当前表和同级关系，`import_relation` 重定位参数、常量及采样步骤。命名查询可以内联，单个查询也可产生多层计划。判断路径要看降低后的 `RelSource`。
2. T `check_plan_internal` 处理导航需求后，依次执行 `prepare_scan`、`lower_ranked_scan`、U `lower_with_consumers`、T `lower_relation_path_connects` 和 `scan_selection`。最后一步把普通排序、取行、分区选择、视口及所有透视等后缀转到派生层。双根专用排名有例外。
3. **原始扫描**走 T `scan_projection` → W `check_leaf`。先处理末尾的 `count_distinct` 和 C `lower_cast`，常量投影会拆出参数。W 检查模型图、列、过滤和模型度量，生成带摘要的叶计划。双根另交给 [typed_query_pair.telora](../vendors/lab-ontology/ontology/src/typed_query_pair.telora) 的 `check_type_with_types`。
4. **派生关系**由 T 递归取得子计划。连接、标签查找和联合先组合输入，普通后续步骤由 R `finish_projected_effects` 消费 `RelationInput::Rows` 或 `Groups`，T 再处理透视打包等结果。S `regular_group` 即使从模型节点起步，也会导出输入并用 `regroup` 进入此路径。双根分组和有序观测另走专门路径。
5. **结果转换**由 T `prove_with_union_catalog` 与 `check_result` 处理。子计划不得内嵌结果转换。`into_scalar` 还要验证单列、非空 Int 和 `Count` 来源。行数界、可空声明、分支非空事实各有用途。

## 三个来源

| 来源 | 输入特征 | 新输出 | 失效或拒绝 | 实际生产和消费点 |
|---|---|---|---|---|
| `from` | 已发布数据集或联合，或已准备好的开放关系与参数 | 新扫描绑定节点实例，普通数据集得到端点粒度。引用已有结果时导入计划、重定位参数、绑定可见列 | 同数据集的不同实例不能互换。导入表不会重新获得原模型作用域。未完成分组、透视或视口不能作为普通续查输入 | S `scan_source`、`import_relation`、`lower_block` → T `check_plan_internal`、W `check_leaf` |
| `from_union!` | 发布的 UnionSet、所选成员集、必需 Trait | 联合节点及成员约束，按分支提供公共列、身份域和能力 | 此入口拒绝可选 Trait。抽象节点不自动具有某个具体端点的粒度。分支重复或缺列不能假设消失 | S `union_source`、`scan_source` → U `lower_with_consumers`、`lower_scan_union`、`select_union_members` → P `union_summary` |
| `union_all!` | 公共行目标、非空分支列表、必需或可选 Trait，各分支保留可对齐端点 | 分支 `cast_as` 后按需投影并保留重复行。合并行数和分支证据 | 已投影或命名分支需有完整、无歧义且已匹配的身份。挂起分组不能对齐。分支内唯一不推出全局唯一，跨分支需分离证据。排序失效 | S `aligned_union`、`aligned_projected`、`aligned_source`、`aligned_layout` → C `lower_cast`、`cast_result`、T `check_plan_internal` → P `UnionAll`、`FanoutUnion` |

## 二十个管道算子

表中“保留”均限于能通过当前列绑定、分支条件和对应消费点复核的证据。每一行的最后一列给出实际执行证明的位置，不能用 O 的分类代替这些检查。

| # | 算子 | 输入特征 | 新输出 | 失效或拒绝 | 实际生产和消费点 |
|---|---|---|---|---|---|
| 1 | `pair` | 两个 `Endpoint`，各自开放、同粒度且总体为 `Exact` 或 `Restricted` | 双根扫描，记录左右成员集合。分组时各取一个身份 | 不能沿用单侧的行唯一性。每侧恰好一个身份和一个模型度量，行谓词不可跨侧，拒绝挂起匹配或直接标量计数 | S `advance_grain`、`pair_projection`、`population`、`require_grain`、`lower_pair`、`pair_project` → W `check_leaf`、[typed_query_pair.telora](../vendors/lab-ontology/ontology/src/typed_query_pair.telora) |
| 2 | `connect` | 角色与锚点或两表共同身份、完整匹配键、边基数、空值策略 | 导航或身份连接。右侧至多一且可选时保留左行，必选可能筛行，多匹配可能扩行。左连接另建未匹配分支 | 取右列且未声明扩行的身份连接必须证明右键唯一。半连接、反连接不要求右键唯一。扩行可能破坏左键和度量贡献次数。未匹配分支不能使用已匹配分支的等值和非空事实 | S `navigate`、`connected_step` → O `bound_edge`、`edge_effect`，S `projected_connection`、`connect_peer` → T `inferred_keys`、`identity_join`、`transport_anchor` → P `identity_join`、`aggregate_safe` |
| 3 | `filter` | 已绑定的谓词、当前列、可比较能力和可选观测映射 | 保留真值行，收窄分支、值域和行数上界。组键限制可同步限制观测来源 | 通常清除正下界和顺序证明。聚合值过滤、相对总体过滤或无法绑定的依赖不能沿用原始全窗总体。声明仍为 Option | S `filter_step` → W `source_filter`、`filter_bounds` 或 R `bind_filter_expression`、`ProjectedOp::Filter`、`filter_population` → F `facts_for`、P `refine`、R `restrict_observations` |
| 4 | `project` | 可见列、标量特征、来源、键、空值掩码及可选聚合证据 | 重命名或计算新列。`population_columns` 按新列名传递总体依赖。直接别名另映射身份和系列，显式 `deny_none` 产生行限制与非空输出 | 删除必要键可能失去唯一性。普通计算不自动继承直接来源或可逆性。无法重映射的顺序、度量和采样绑定失效 | S `bind_scalar`、`projection_slots`、`project_inputs`、`project_values`、`sample_projection` → R `bind_expression`、`restrict_inputs`、`project_rows`、`project_aggregation`、`require_observations` → P `project_grain`、`project_masks` |
| 5 | `group_by` | 命名键、完整身份或空键，值域、依赖、贡献粒度 | 先形成待消费的组，随后投影。按组建立新行身份、可见键、组数上界和聚合槽。空键全局聚合产生一行 | 原行键和顺序不直接沿用。非聚合列必须由组决定。丢掉部分组键后须重新证明剩余列决定组 | S `grouping`、`group_scan`、`group_rows`、`bind_group_keys`、`regular_group` → R `form_groups`、`consume_groups`、`project_group` → P `GroupProject`、`group_domain_bound` |
| 6 | `include_empty` | 当前聚合的一列唯一枚举键，封闭无载荷枚举，当前组的计数列 | 为缺失枚举值补零，保留已有空键组。下界为枚举大小，可选键的上界多一 | 非唯一键、开放域、超预算、普通数值或对计数再计算均不满足。补行后重建粒度，不能重放旧观测 | R `ProjectedOp::IncludeEmpty`、`complete_groups` → P `new_grain` |
| 7 | `distinct` | 全部输出列和现有唯一性 | 若整行已唯一，保留基数与聚合总体。否则折叠重复行并建立整行键 | 清除排序。实际折叠后不能沿用原贡献次数和聚合重放。导航只可略过已证明无折叠的去重 | S `visible_key` → O `distinct_effect`，R `ProjectedOp::Distinct` → P `is_unique`、`Distinct`，T `transport_anchor` |
| 8 | `count()` | 当前行总体，或待消费的非空分组键 | 行计数。直接跟随非空分组时先生成每组行见证再数分组。输出单个 Int | 不按可空列的非空数量替代行数。未消除的重复风险、特殊分组路径或无行见证会受限。终结后不能续查 | S `lower`、`group_rows`、`regular_group`、`scalar_count` → R `project_group`。原始协议的行见证由 W `prepare_row_count` 生成，两条路径均由 T `check_result` 验证 |
| 9 | `count_distinct(x)` | 可绑定、允许去重的单个值 | 已有列直接复用，表达式先投影。生成单行去重计数并转标量 | 不保留原行身份和顺序。不能把单列去重当成复合身份计数 | S `lower`、`project_values` → R `count_projected_distinct` 或 T `check_plan_internal` 的扫描末步 → P `CountDistinct`、T `check_result` |
| 10 | `lookup_identity` | 投影身份与域、同源对齐信息、有限域和每域唯一发布目标 | 保留左行并增加可空标签，域和身份决定标签 | 目标不唯一、域来源不兼容、列名冲突时拒绝。标签不能反推身份，左键可重复 | S `lower` → R `identity_lookup` → P `extend` |
| 11 | `order_by` | 可见输出、排序能力、方向、空值和枚举次序 | 产生排序项和有序关系，行总体不变 | 排序本身不证明唯一或无并列。投影丢失排序项、重新分组等可能撤销排序。后续取行要另查边界 | S `order_term` → R `projected_order_terms`、`ProjectedOp::OrderBy` → P `OrderBy`、R `ProjectedOp::Take` |
| 12 | `top` | 有序输入、正整数上限、可选破同序项、行数界 | 限制上下界，按需产生边界并列探测与总数计划 | 只有能证明覆盖全部输入才保留聚合总体。上限 1 不保证存在一行 | S `lower` → T `scan_selection` → R `ProjectedOp::Take`、P `Take`、W `TopProbe` |
| 13 | `nth` | 有序投影和从 1 开始的位置 | 跳过前面的行，至多返回一行。原下界覆盖位置才保证存在 | 非首位有偏移，即使只返回一行也不能视为全量。越界可能为空 | S `lower` → R `ProjectedOp::Take` → P `Nth`、T `check_result` |
| 14 | `top_per` | 分区键或身份、区内排序、正整数和可选破同序项 | 每区至多 N 行，根据分区界收紧总界，N 为 1 时分区键成为结果键 | 分区键已唯一或 N 覆盖总上界时可证明未丢行。其他情况撤销全量重放。不保证全局顺序 | S `lower_rank` → T `lower_ranked_scan`、R `rank_projected` → P `TopPer`、`partition_bound` |
| 15 | `truncate_per` | 同分区选择，另要求保留分区计数及最终输出完整性 | 生成 `count_rows` 的 `top_per` 和 `counted_partition` 约束 | 过滤、扩行、会删行的投影或最终上限不足会破坏计数对应关系。不能把局部条数当完整总数 | S `rank_counted`、`lower_rank` → T `lower_ranked_scan`、`concrete_edge`、`rank_expand` → O `bound_edge`、`edge_effect` → W `PartitionDuty`、R `finish_projected_effects`、`check_partition_limit` |
| 16 | `wide_per` | 分区、排名、N、非键值列和列预算 | 每区一行，按名次展开多个槽。第二槽起可能缺行，槽列清除原实体和来源 | 重新分组，原观测粒度失效。空值列集、重复键、计数模式或列预算超限拒绝 | S `lower_rank` 和 R `rank_projected` 共用 W `wide_slots` → P `TopPer`、`GroupProject` |
| 17 | `pivot` | 互异的索引、系列、值列，轴非空、组合唯一、预算和可选排名证据 | 按轴打包，计算轴域上界，按需生成列排名计划 | 两轴必须决定整行。窗口排名还需重放。后续仅接受视口包装 | S `lower_pivot` → T `scan_selection`、`prove_pivot` → P `proves_present`、`is_unique`，W `check_pivot_rank`、`pivot_summary` |
| 18 | `fit_to_view` | 开放结果或透视，展示预算，可能有列排名与总数计划 | `viewport` 容器、显示上界、按需提供总数和概览 | 视口不能作完整表再连接或聚合。列排序只适用于透视，必须与已有排名一致 | S `fit_to_view` → R `ProjectedOp::Viewport`、T `check_plan_internal` → W `ViewportContract` |
| 19 | `into_opt` | 开放表且可证明至多一行 | 可选记录，允许零行 | 无法证明上界时拒绝。不会隐式选第一行，也不消除记录内部的 Option | S `lower` → T `bind_result`、`check_result` → P `proves_single_row` |
| 20 | `into_one` | 开放表且上下界证明恰好一行 | 必有的单条记录 | `0..1` 不够。过滤、偏移或可能为空的输入会丢失正下界。终结后不能继续关系管道 | S `lower` → T `check_result` → P `proves_single_row` |

## 嵌套算子及内部表达式

下表按输入契约分组。同一格中的名字共用所列变换，重载分行说明。E 能解码某个协议节点，不足以证明 S 在任意上下文都能生成该节点。R 的 `check_projection` 递归组合子表达式，同时携带 `free_inputs`、`alias`、`mask`、`aggregate`。R `bind_expression` 先得到 `BoundExpression`，收集 `free_inputs`、`population`、`restrictions`、`required` 和 `keep_null`。`row_scalar` 返回 `CheckedScalar {feature, value}`。这是当前实现中最直接对应“特征与值”的位置。`derived_features` 只为已识别的单输入保空操作保留掩码，普通派生值不会继承别名。

### 名称、类型和时间

| 调用或形式 | 输入特征 | 输出 | 失效或限制 | 实际消费点 |
|---|---|---|---|---|
| `as`、`node.member`、`$.column`、命名表列 | 实例作用域、可见列、当前行或组形态 | 绑定到确定的成员、组键或输出槽 | 不能用别名字符串代替身份。投影隐藏节点，存在性子作用域退出后不能继续使用其别名 | S `bind`、`reference`、`step_input`、`import_relation` → R `projected_atom` |
| `node->role`、`$->role` | 端点身份、方向、角色、模型路径及可选性 | 关联边或存在性检查的输入 | 不是标量。多个路径不能任选一条，锚点不可见或粒度改变时可能拒绝 | S `navigate`、`connected_step` → O `bound_edge`、`edge_effect`，S `projected_connection` → T `resolve_scan_roles`、`bind_endpoint` |
| 公共行、必需 Trait、可选 Trait、内部 `cast_as` | 发布的行对齐、变体、字段和身份映射 | 公共列、变体标记、`CastField` 来源或可选缺失值 | 必需能力约束分支。可选能力缺失不能推出有值。`from_union!` 和 `union_all!` 的可选 Trait 入口不同 | S `scan_source`、`aligned_union` → U `select_union_members`、C `cast_result` |
| 字面量、外部标量、模型构造器、IPv4、枚举成员 | 声明的逻辑类型、存储、可空性和可取得的静态值 | 类型化参数、常量槽或 `mapped_comparison` | 同为字符串不代表同一业务类型。模型构造器检查底层字面量，IPv4 另校验规范格式。枚举比较有方向限制 | S `scalar_binding`、`external_parameter`、`expr`、`bind_scalar` → E `read_parameter`、R `projected_atom` |
| 单位构造器、`convert!` | 数值、发布单位、源量纲和度量能力 | 带单位参数或转换表达式，可传递非空事实 | 转换可能舍入，不推导可逆等值、主体身份或新增可加性 | S `quantity_literal`、`conversion` → E `apply_operator`、R `check_projection`、F `presence` |
| `in_range` | 可绑定的时刻表达式、非空外部 `TimeRange` | 起点含、终点不含的两个比较和对应参数 | 范围通过名字绑定。有成员来源时检查共同编码，派生时刻交给类型化行表达式检查。没有从范围谓词自动推导任意桶必定有值 | S `range_filter`、`timestamp_storage` → W `source_filter` 或 R `projected_filter_sql` |
| `time_bucket` | 时间、桶单位、可选时区 | UTC 或带时区的日历桶，可用于投影或分组 | 多对一映射，不能从桶反推原时刻。时区与粒度要被对应方言支持 | S `bucket`、`group_expr` → W `prepare_time_projection`、R `row_expression`、`bucket_zone` |
| `fixed_bucket` | 时间、非空时刻参数、静态正宽度和桶数 | 半开窗口内输出桶起点，越界给 NULL，桶数提供有限上界 | 起点仍要求参数槽。宽度或桶数不可知、非正或跨度超精确范围时拒绝。不能仅凭起点非空断言结果非空 | S `fixed_bucket`、`static_size` → R `fixed_bucket_key`、`row_expression` → P `group_domain_bound` |
| `milliseconds`、`seconds`、`minutes`、`hours`、`days`，`TimeZone` | 时长数值或时区文字、外部时区绑定 | 桶宽毫秒或时区参数 | 静态时长要求精确整数。日历边界与固定毫秒跨度不能替换。外部时间窗口的构造不计为关系算子 | S `duration_millis`、`static_size`、`expr` 的时间分桶分支 → R `fixed_bucket_key`、`bucket_zone` |
| 内部 `calendar_part`、`to_datetime_utc`、`utc_bucket`、`calendar_bucket` | 时间存储、时区或单位 | 日历成分、标准化时间或桶表达式 | 只标记已见的协议消费点。不能由这些名字推断存在同名公开调用。部分重写要求直接输出槽 | R `row_expression`、`instant_utc`、`rewrite_group_key_exprs` |

### 谓词、空值与标量

| 算子 | 输入特征 | 输出 | 失效或限制 | 实际消费点 |
|---|---|---|---|---|
| `==`、`!=`、`<`、`<=`、`>`、`>=` | 可比较的逻辑类型、量纲和存储 | 布尔表达式。严格比较得到真或假都排除操作数为 NULL。等值成立可产生列等值、枚举常量或固定参数 | 等值推导须通过单射能力检查。不同参数槽不共享固定值证明，大小比较不自动证明唯一 | E `comparison_filter_op`、`apply_operator` → F `facts_for`、W `infer_facts_for_columns` → P `refine` |
| `in` 的量值列表、枚举 `==` 和 `!=` | 左侧来源及单位、非空量值列表或发布枚举成员 | 多选等值析取或成员比较 | 列表分支仅保留共有事实。S 中的量值列表路径要求右侧数组和单位调用，不能据此承诺任意集合成员运算 | S `expr`、`quantity_choices` → F `facts_for`、W `filter_bounds` |
| `&&`、`\|\|`、`!` | 布尔值和目标真值 | AND 为真、OR 为假时并合两侧事实。AND 为假、OR 为真时交集。NOT 交换真与假 | UNKNOWN 不能当 FALSE。`A 或 B` 不能单凭 A 推出右表已匹配。反向列等值视作相同事实 | E `operator_expression` → F `facts_for` → P `refine_factor` |
| `is_some`、`is_none` | 声明为 Option 的值 | 非空布尔。`is_some(x)` 真或 `is_none(x)` 假时产生 `NotNull` | 不为 `is_none(x)` 真生成非空结论。不会改写原声明，也没有一般的 `IsNull` 约束 | E `NullTest` → F `presence` → P `proves_present` |
| `deny_none`、`allow_none` 用于谓词 | 可空布尔 | 分别将 UNKNOWN 当假或真 | 前者为真、后者为假才可向内推导对应真值。默认分支本身能满足条件时不推导内层事实 | S `predicate_default`、`filter_step` → F `facts_for`、R `bind_filter_expression` |
| `deny_none` 用于投影，`allow_none`、`deny_none` 用于身份、分组或连接 | 可选列、身份策略或边匹配策略 | 投影显式排除空行并输出非空列。身份分组选择保留或排除空组。连接选择保留或要求匹配 | `deny_none(d.id)` 对原生非空成员仍拒绝。已过滤的 Option 仍可显式消除。要求匹配不证明一定有匹配 | W `check_leaf`、R `required_columns`、`require_present`、`projected_group_keys` → P `RequirePresent`、T `identity_join` |
| `unwrap_or`、`or` | Option 与兼容的必有或可选后备值 | 前者消除可选性，后者保留可选结果 | 后备可能掩盖缺失，不能逆推原值存在或保持唯一。布尔 `unwrap_or` 的字面量后备与目标真值相反时有专门推断 | E `Default`、`Alternative` → F `facts_for`、R `uql_filter_sql` |
| `case_when` | 条件、可兼容的两个分支 | 合成分支类型与空值特性，保留自由输入依赖 | 不能由最终非空推出每个分支均非空，也不继承分支身份 | E `Conditional`、`scalar_sql` → R `check_projection` |
| `contains`、`not_contains`、`starts_with`、`ends_with`、`contains_exact`、`starts_with_exact`、`ends_with_exact` | 文本及模式，区分折叠大小写与精确匹配 | 严格文本谓词，确定真值可推导直接操作数存在 | 复杂操作数可由 `needs_filter_rows` 转入行表达式路径。文本匹配不提供等值键 | S `expr` → E `text_filter_op`、`text_match_sql` → F `presence` |
| `in_subnet`、`not_in_subnet` | IPv4 与 CIDR 字面量 | 子网谓词，确定真值时可推导地址存在 | CIDR 要求文字常量。F 能识别 `subnet` 不表明 R 的每个标量入口都能渲染它 | S `expr` → W `source_filter`、F `facts_for` |
| `+`、`-`、`*`、`difference`、`ratio`、`growth_rate` | 兼容数值、量纲或允许的时间运算 | 结果类型、单位、可空性和计算表达式。比值与增长率处理零分母 | 输入存在不足以证明除法结果存在。E 支持这些协议操作，S `group_expr` 能传递一般函数调用，S `bind_scalar` 的普通行调用白名单不等同于 E | E `operator_expression`、`apply_operator`、`scalar_sql` → R `check_projection`、F `presence` |
| `exists` 导航、带条件或最小数量的导航 | 角色、子作用域、局部谓词和可选数量 | 存在性布尔槽，子记录不扩展外层输出 | 子别名局部可见。原始 `bind_scalar` 支持最小数量，投影导航仅识别单个导航或绑定导航加谓词 | S `bind_scalar` → W `source_filter`、U `source_membership`。投影路径 S `navigation_test`、`predicate_step`、`projected_connection` → T `identity_join` |
| `exists` 外部表、`!exists`、组合谓词中的存在性 | 由模型或可见列确定的匹配键与对端计划 | 半连接、反连接或临时布尔标记。正半连接可证明匹配键存在，标记列本身不筛行 | 反连接不能反推非空。不能将可空键上的 `NOT IN` 当作存在性取反。若要移过分组，匹配键必须由组决定 | S `predicate_demand`、`membership`、`bind_match`、`apply_matches`、`apply_membership`、`bind_tests` → T `identity_join` → P `identity_join` |

### 聚合、分区和展示排名

| 算子 | 输入特征 | 输出 | 失效或限制 | 实际消费点 |
|---|---|---|---|---|
| `count()`、`count(x)` 组内 | 当前组行或标量，允许 Count，贡献次数安全 | 分别数行、数非空值，产生非空 Int 和 `Count` 来源 | 可能重复贡献时拒绝。`count() + 1` 不保留直接计数来源 | R `project_group` → `complete_groups`，原始路径 W `prepare_row_count` |
| `count(collection)` 非分组 | 联合根节点、已声明 Trait 的集合成员 | `collection_count`，按所属行计算集合数量 | 不等价于全表行数。普通字段、非根联合或未声明 Trait 不适用 | S `collection_count` → U `lower_plan` |
| `count_if` | 组内可检查谓词、Count 能力和贡献安全 | 只计真值行，输出非空计数 | 假和 UNKNOWN 不计。保留计数来源不代表任意改写后的表达式仍可补零 | R `project_group`、`count_if_call` → `complete_groups` |
| `count_distinct(x)` 组内 | 单个标量、Count 与 Distinct 能力 | 每组非空不同值数 | 不提供原行唯一证明，不等同先对整行 `distinct` | R `project_group` → `complete_groups` |
| `sum` | 声明 Sum 的度量、方言能力、贡献次数 | 可空总和及其量纲 | 换算 Percent 和 Ratio 不会增加 Sum。重复贡献不能靠投影改名消除 | W `scalar_aggregate`、`prepare_aggregate_projection` 或 R `project_group` → P `aggregate_safe`、能力检查 |
| `avg(x)` | Mean 能力、合法结果类型、观测贡献安全 | 当前组的均值与结果量纲 | 不能把每桶均值的平均替代原始样本均值。重复贡献、缺少 Mean 或结果类型时受限 | R `project_group`、`mean_column`，W `prepare_aggregate_projection`、`window_replay` |
| `min`、`max` | 相应 Min 或 Max 能力及模型允许的聚合 | 可空极值，保留相关类型 | 不从极值反推原记录唯一或同一行的其他列。R 对极值与对求和的重复风险检查不同 | W `scalar_aggregate`、R `project_group` |
| `latest` | 分组、已绑定的有序观测、模型采样时钟和破同序粒度 | 选中最新行后计算值，保留该行的空值。支持同一观测成员上的单位换算、算术及其别名 | 多个不同观测成员不能合成一个有序参数。依赖总体的筛选、实际截断或失去绑定会阻止重放。计算组键与普通归约另行绑定，见「八项之外的组合边界与待验证事项」第 2 项 | S `group_rows`、`sample_operand`、`sample_projection`、`observation_scalar`、`sample_expression`、`latest_project` → R `project_group` → W `rank_observations`。原生扫描由 W `prepare_aggregate_projection` 绑定 |
| `avg(x, partition)` 逐行 | 已投影列、分区键、Partition 与 Avg 能力 | 逐行增加分区均值，保留原明细行 | 允许在可组合的标量表达式内引用。逐行窗口只接受双参数 `avg`，嵌套总体依赖需分步 | R `bind_expression`、`project_rows`、`population_value`、`mean_column` |
| 总体谓词内的 `sum`、`avg`、`min`、`max` | 已投影总体、比较数值、阈值聚合及可选空值策略 | 对输入总体产生聚合阈值，再筛选行 | 按绑定依赖计算窗口，可带分区。不可把阈值谓词当行局部条件下推，不能嵌套总体或混入删行要求 | S `filter_step` → R `bind_filter_expression`、`population_value`、`filter_population` |
| `asc`、`desc` | 可排序列和方向 | 有序项，按语境用于主序、破同序或列排名 | 不能建立唯一性。普通 `order_by` 需投影引用，分区排序和透视评分各有不同槽位 | S `order_term`、`lower_rank`、`pivot_rank` → R `projected_order_terms`、`rank_projected` |
| `desc(sum(value))` | 可加数值、透视值列、系列升序破同序项 | 按各系列的值之和排名 | `check_pivot_rank` 排除非数值语义和无 Sum 能力的列。不能用它替代全窗均值 | S `pivot_rank` → W `check_pivot_rank` → [pivot_sql.telora](../vendors/lab-ontology/ontology/src/pivot_sql.telora) |
| `window_measure` | 可重放的受限观测、系列绑定、无自由组键的聚合输出 | 按系列去掉索引粒度，从观测重新归约。有序度量使用 `ReductionSlot.order` | 系列必须在归约槽的 `allowed` 中。度量过滤、丢失系列或真实截断后不能回退到原始总体 | S `pivot_rank` → T `prove_pivot`、`check_plan_internal` → W `window_replay` |
| `first_last_decline` | 数值度量、索引顺序、系列和破同序项 | 按首末有效值之差排名 | 不为非数值或身份类型提供算术能力，不复用求和或观测重放证明 | S `pivot_rank`、`fit_to_view` → W `check_pivot_rank`、透视 SQL 生成 |

## 语法、执行与证明的边界

判断标准是替换上游后，若绑定列、关系特征和算子实参都相同，能否得到同样的证明。下面用函数名和分支条件定位。S 通常读取 Dari 语法，T、W、R、U、C 读取已降低的协议或计划。后者的结构依赖同样可能导致误拒，但不能据此推断用户必须采用某个源码写法。

### 原八项复核

“已消除”只针对原先指出的依赖。“仍影响证明”表示等价变形可能在绑定、计划生成或证明处被拒绝。“物理”表示只选择如何执行，缺少等价性证据时应保留原语义。下面的“执行”指用例比较了执行结果，“检查”指编译、诊断或计划断言。

#### 1. `union_all!` 与 `cast_as`　身份选择、去重与回连

以下五项均以 [feature-union.mjs](../tests/feature-union.mjs) 的 SQLite 和 UQL 回归为依据。

- **核验 1 · 私有列与 `distinct()`**　跨查询 `exists` 后，S `open_rows` 保留各实例的私有身份键。联合分支未显式投影时，隐式去重先取对齐实例的完整身份，排除槽位键和匹配列。显式投影则按全部输出列去重。测试在未截断的输入上逐行比较排序后的设备键多重集。隐式去重与显式仅按设备键去重相等。显式保留槽位键后去重与原始多重集相等。存在同设备多槽位时，仅按设备键去重得到原始多重集的真子多重集。另见 [issue-240-fixes-test.ts](../vendors/dari/tests/issue-240-fixes-test.ts) 5c。
- **核验 2 · 回连恰好一次**　U `covered_key` 要求同一已匹配实例的完整、非空、未改写身份。`aligned_lookup` 从同一数据集构造未过滤的单节点右侧，C `lower_cast` 排除可能删行的路径与前缀，导出只转发列。这保证每个左键至少命中一次。T `identity_join` 另验同键与右侧唯一性，保证至多一次。重复左行的总数和去重数与直接对齐一致，带过滤前缀的右侧回连被拒绝。
- **核验 4 · 原始与投影端点选择**　S `alignment_identity` 从原始作用域或投影来源选取能对齐到目标的唯一已匹配实例。`aligned_filter` 按实例更新非空事实，改名、拆分投影和计算旁列可保留直接键。设备和父设备同时具备完整身份时，原始分支、双键投影及跨查询匹配后均报歧义。分别只保留其中一个键，与直接选该实例的计数一致。不会默认选根或最后一个成员。

| 剩余结构依赖的性质 | 位置与判断 |
|---|---|
| 语义限制 | 多个候选实例没有唯一目标，或可选端点仍可能缺失时，不能自行选取或用内连接丢弃左行。显式丢键且无法恢复身份时拒绝。对齐后只能读取公共行的 `$.device_id`，原始 `$.id` 已离开作用域。 |
| 证据不足 | U `covered_key` 依赖直接键来源，尚不能从一般等值或函数依赖重建身份。带路径或受限右侧缺少全覆盖证明。 |
| 物理实现与优化 | C `lower_cast` 用 W `alignment_presence` 检查前缀。单个非配对图叶只做一次对齐，至多导出一个记录。后续步骤由派生层 R 检查。将图叶切开本身不会限制后续投影次数。回连仍不支持配对扫描或覆盖显式 `keep_keys`。 |
| 已修复的误拒 | U `endpoint_cast` 按 `endpoint_complete` 和 `endpoint_matched` 选择唯一实例。W `bind_presence` 在引入连接时按方向传递匹配事实。非根设备保留完整键和计算旁列后回连，执行计数与直接转发一致。父子设备都有完整键时须明确选定实例，指定节点也不能补回丢失的键或匹配证据。 |

[union_order_identity.telora](../vendors/lab-ontology/ontology/tests/union_order_identity.telora) 直接检查 `covered_key`。复合身份 `region` 与 `number` 同实例改名后通过，缺少 `number` 或从另一实例拼入 `number` 均拒绝。该测试独立于分组补键。

#### 2. 联合扫描与投影后导航　按实例传递存在事实与桥接锚点

- **核验 3 · 多实例与中间步骤**　U `refine_outer` 为每条引入可选联合实例的边分别保存事实。连接和存在性检查保留先前实例的值。P `infer` 证明该实例的补空行无法通过过滤后，`emit_outer` 才收紧对应边，过滤仍在原位。`matched_tests` 仅消去所有选定实现均保证非空的成员测试。两个可选设备分别过滤，以及中间插入告警到站点、设备到站点或 `exists` 时，后续导航计数均与显式内连接一致。仅一个析取分支证明非空时仍拒绝收紧。
- **核验 5 · 桥接析取与额外导航**　U `bridge_terms` 只拆顶层合取，`finish_bridge_join` 按绑定实例和存在性槽分派单端条件。跨端 `OR` 保留到两端可见，以桥接粒度和端点完整身份关联布尔标记。`bridge_functional` 按方向、两端数据集和每个选定实现验证至多一次匹配。设备到站点可传递锚点，站点有子站点或另一端属于网络设备的行数等于两个互斥子集之和。设备到多条告警后再检查告警站点时，当前键不能区分告警，拒绝复用标记。另已核验交换操作数、否定和双存在性槽。

| 剩余结构依赖的性质 | 位置与判断 |
|---|---|
| 语义限制 | U `check_union_edge`、`check_edge_coverage` 在引入边时检查角色、Trait 和成员覆盖，后续过滤不能补证。`require_union_member` 区分部分实现缺字段与全部实现均无映射。可能改变总体或删行的计算不能随意移过连接。 |
| 证据不足 | `refine_outer` 在分组、行选择、投影等边界结束本段事实推导。缺少独立来源时，`optional_union_join` 不能把同时依赖联合端与 `exists_ref` 的过滤直接移过左连接。多值导航后的标记需要额外实例键或其他函数依赖证明。 |
| 物理实现与优化 | `endpoint_project` 保留直接绑定槽，`endpoint_complete` 检查同实例完整键，计算旁列仍交 R。`endpoint_layout` 只将可交换的投影留在图层，进入 `Rows` 后可由派生层继续处理。`build_join_through_bridge` 和 `optional_union_join` 按首个投影或分组切分并要求完整源粒度，桥接还要求至少两个不同的必选联合端点。切分失败不能单独判定查询非法。 |
| 已修复的误拒 | U `endpoint_layout` 通过 `endpoint_complete` 和 `endpoint_matched` 验证边所绑定的联合实例，无需该实例是根。原生协议从告警引入设备，连续投影改名后导航到站点，设备去重计数与直接导航一致。可选设备经非空过滤后得到相同结果。未证匹配与丢键分别报告匹配和身份问题。 |

[feature-evidence.mjs](../tests/feature-evidence.mjs) 另有命名目标、拆分投影和可选连接的执行对照。第 3、5 项比较计数，尚未逐列核对所有输出行的多重集。

#### 3. 导航端点与逐步效果　生产端传递锚点，支持保粒度的 Lookup

- **上游输出**　T `bind_navigation` 在每个关系生成时组合当前效果与输入的 `ProvenRelation.route`。`Navigation::Available` 携带绑定端点、参与节点、粒度与总体特征、可见列和物理投影槽。`Lost` 保存第一个失效原因及位置，后续投影、改名和查找都不能恢复它。消费端 `bind_endpoint` 只读这些证据和发布关系，按方向、角色和数据集唯一绑定左侧锚点及完整身份键。
- **多节点与多输入**　单根扫描可带多个节点。已绑定边可选且至多匹配一行，或已保证必然且唯一匹配时，`anchored_edge` 保留端点。联合边逐成员核对方向与基数，只有 Trait 约束时按发布成员全集保守判断。`from_union!` 的单个逻辑根可在物理层展开。双根 `pair`、独立 `Join`、`UnionAll`、`FanoutUnion` 尚未提供跨输入的统一锚点，生产端直接输出失效原因。当前不支持把旁支重新定为根，结果键完整也不足以证明跨输入端点。
- **Lookup**　R `identity_lookup` 校验身份与域的来源、目标键唯一性和域互斥。按域和身份左连接时，每个输入行恰好保留一次，未匹配的标签为空。T `extend_navigation` 根据已检查的输出列增加可见标签并预留名称，保留上游限制、行粒度与端点。一般的 `Extend` 缺少这些保证，仍会丢失端点。
- **集合与能力**　正向 `exists` 通过身份匹配绑定的集合保留声明的 Trait。先匹配实际集合，仅当没有直接候选时才尝试类型引用。`samples |> connect(deny_none($->fans) as f)` 缺少 `ic::WithFan` 时给出 `union-relation-trait`，补齐后可通过。实际候选仍有多个时拒绝歧义。
- **两次证明的触发条件**　T `public_edge` 只在 `Join` 指定的关系符号由联合目录发布且具体关系列表中没有同名关系时成立。第一次 `prove_input` 按原右表生成 `route`，`bind_endpoint` 据此选择锚点和方向。第二次带 `Some(need)` 将锚点设为扫描根并注入连接，沿 `Derived`、`Lookup` 传递私有键。`transport_anchor` 按作用域和步骤 ID 填槽，跳过首次已精化为 `Forward` 的去重或覆盖性选择，避免用扩行后的键和行界重新裁决它们。
- **直接导航的输出检查**　T 在 `public_edge` 分支绑定端点后、第二次 `prove_input` 前检查 `population_outputs(logical.checked)`。只要目标仍导出依赖总体的列，即使未过滤也拒绝注入锚点，因为换根会改变窗口输入。检查范围是整个目标输出。`feature-proof` 对照直接目标与拆表改名后的目标，单独查询均值合法，直接导航到该均值被拒绝。先投影掉未参与选行的均值可通过。按键连接已物化结果无需在锚点下重算窗口，不受此检查限制。
- **复验边界**　第二次仍从原右表解码并进入 `check_plan_internal`。带需求的层跳过 `bind_navigation`，`proved_input` 只复用本轮已注入的子层。联合展开、扫描检查、Lookup 和保留的投影步骤仍按新输入重新检查，最终还须验证锚点键及非空性。路由决定注入方式，但不保证改写后的计划一定通过。若换根或增加私有列改变绑定或可证明的约束，第二次仍可能拒绝。当前审计未发现仅因等价步骤历史不同而误拒的实例。
- **覆盖**　`feature-evidence` 对照直接投影、可选站点和 Lookup 的告警数，另用 SQLite 独立的 Lookup 右表快照移除一台设备，验证关联它的两条告警各保留一次，原设备键不变，仅标签为空。双方言执行新增标签过滤、私有名冲突、分层改名、排序与覆盖性选择。调换域和身份、Lookup 前后真实截断、可能丢行、扩行、候选歧义和越权读槽均拒绝。

#### 4. `pair` 的端点、完整行键与限制重放

- **独立行键**　S `scan_source` 在首个非联合根有非空模型行键时建立 `State.row_key`。`RowKey` 保存根实例、键成员和行特征。`advance_key` 按本步效果更新特征，`original_rows` 要求普通表、同粒度且总体为 `Exact` 或 `Restricted`。投影还由 `visible_key` 检查同一根实例的可见列来源是否覆盖全部键成员。改名可保键，分组身份本身不足以证明完整行键。
- **去重恒等**　S 按 `visible_key` 调用 O `distinct_effect`。键完整时 `Forward` 保留已有端点与观测，即使 `pair` 无法重放限制，仍可保留独立有效的观测。缺证据时 S 按 `Collapse` 处理。R 另按 P 的唯一性摘要判定。去重不能恢复失效的端点或观测。
- **投影守卫与过滤**　`projection_slots` 把输入限制和最终值的非空要求收集到 `slot.guards`。`pair_projection` 与 `pair_filter` 共用 `pair_scalar`，逐一把行局部表达式的输入槽绑定到同一根实例的成员，再重建表达式。前者对每个守卫值追加 `is_some`，后者重放整个谓词。`needs_filter_rows` 决定过滤的执行方式，不参与端点证明。`feature-link` 用含空值的输入对照换算内外两种 `deny_none` 和显式非空过滤，并验证左右输入去重、丢键、选行与扩行。
- **执行边界**　`lower_pair` 解析右侧扫描或命名输入。`pair_peer` 要求命名右侧具有可重放的投影，重定位图节点和步骤并保留原计划检查。两侧只能访问各自可见的模型成员，计算列能参与限制不代表它能充当模型度量。双根执行仍要求独立身份和各侧度量，拒绝跨侧行谓词。上述检查无需回看过滤与投影的先后写法。

#### 5. 延迟 `exists` 的表达式依赖与交换条件

- **绑定**　S `predicate_step` 对可直接用半连接或反连接表示的过滤调用 `bind_match`。非双根输入上的键可以是成员、投影槽或组合标量。`scalar_slots` 提取去重后的输入槽，`local_scalar` 用 `bind_expression` 核对全部自由输入，排除总体依赖和未处理的行限制。延迟匹配至少需要一个可定位的槽。无法挂起时走即时绑定，布尔组合中的存在测试由 `bind_tests` 生成标记。
- **总体谓词的顺序**　先做 `exists` 再与均值比较时，均值只能使用匹配后的行。S `predicate_step` 对已投影输入的普通过滤先调用 `finish_matches`。未投影路径读取 `filter_step` 返回的绑定效果。总体谓词是 `Select` 且没有产生新分区排名，不能移动待处理的匹配。S 先用 `open_rows` 落实匹配，再在该输入上执行过滤。行局部的 `Restrict` 仍须通过 `transport_matches` 的槽和布局检查。
- **跨选行**　`transport_matches` 按 `rank.generation` 和 `rank.last` 逐轮检查新分区。每个表达式的每个输入都要在分区内恒定。有来源的槽按实例和成员重绑到分区键，无模型来源的计算输出只允许使用前后均可见且本身列入分区键的同名槽。任一依赖失配就先落实整批匹配。`feature-link` 对照复合表达式跨完整分区、下一轮分区丢键、投影改名、否定和右侧重复匹配，检查执行结果和允许移动时的计划。
- **分组与执行边界**　已投影输入遇到非选行步骤先由 `finish_matches` 落实匹配。复合键没有直接列来源时，在分组或计数前求值。`latest_project` 将待执行的匹配交给 `regular_group`，由 `apply_matches` 在排名和聚合前完成半连接或反连接。完整采样顺序允许全局 `latest`，匹配键不会成为隐藏组键，跨组投影仍须证明组内恒定。投影布局切换、双根或计数义务阻止继续延迟。`truncate_per` 计数未闭合时再过滤会直接报错。
- **结构依赖**　`predicate_step` 仍按当前过滤的布尔上下文选择连接或标记，按分组、投影、计数分派物理计划。能否跨选行取决于绑定槽和分区证据，无需相邻算子或特定上游写法。当前证明不推导任意表达式等价或一般函数依赖。

#### 6. 排名生产槽与分区计数的阶段边界

- **排名输入**　S `ranked_project` 将组交给 `group_scan`，行交给 `project_values`。T `lower_ranked_scan` 在 `rank_input` 建立生产槽和可选身份。分区前允许投影，`rank_identity_after` 按列映射更新身份。`wide_per` 可直接消费输入。重复 `rank_input` 或最终没有分区消费仍会拒绝。S 和 R 共用 W `wide_slots` 确定列名、顺序和预算，R 按实际行预算复核。
- **计数传递**　S `RankScope.duty`、T `RankFlow.duty` 和 R `counted_partition` 共用 W `PartitionDuty`。`rank_counted` 直接读取当前义务。`truncate_per` 记录产生步骤 `origin`，初始 `covered` 为假。此前的 `top` 可以收紧行数上界，不能代替计数后的展示上限。S `rank_outer` 让计数与收尾留在同一阶段。`import_relation` 将带计数义务的命名输入封装为独立子计划，由 R 验证内层收尾，外层从空义务开始。
- **覆盖与失效**　R 要求后续每步仍为 `Table`、同粒度且保全所选行。投影必须按原名和来源保留 `partition_total_count`、`partition_fetched_count`。收尾选择按本次覆盖证明更新 `covered`。覆盖后仍检查后续步骤。改变总体时报告 `truncate_per counts`，只有总体保全但未完成展示时才报告缺少收尾排序和上限。
- **绑定与导出**　`rank_leaf` 将成员绑定到私有槽，用 `bind_expression` 检查逐行计算、总体依赖和删行限制，再由普通投影检查类型。直接成员可由扫描直接导出。对端槽不能越权读取其他节点或捕获外部输出。
- **内部协议与物理切分**　S `rank_peer` 生成私有 `project`，`rank_export` 填充生产槽，`rank_alignment` 调整对齐导出。T `lower_ranked_scan` 用内部投影消费待展开的边和可选的 `cast_as`。`rank_align_root` 只处理单一生产者、无额外 `keep_keys` 且无未结计数的分支，对齐后结束该分支。这些约定不要求用户在 `connect` 后紧接 `project` 或 `top_per`。双根单项排序和对应 `take` 仍走双根排名协议。
- **计数保全**　`rank_expand` 合并计数生产槽时须证明边恰好保留每行，并要求没有待处理的对齐。S 在计数义务存在时保守拒绝过滤和 `wide_per`。
- **覆盖**　`feature-selection` 检查直接排名、插入投影、隐式身份改名、缺少分区消费和多次分区。SQLite 与 UQL 参考执行对照直接和先投影的宽表槽值、缺位空值及计数结果。`feature-group` 检查计数列互换、覆盖顺序和后续删行，`feature-link` 检查 `exists` 改变总体时的错误。`feature-selection` 另检查身份丢失，在小库对照对端表达式、未匹配补空和同一设备的多次引用，并执行跨层计数。

#### 7. `pivot` 的合法性与窗口重放　统一前置证明和双轴排序

- **契约**　T `scan_selection` 将透视交给派生阶段，`prove_pivot` 统一检查直接扫描、拆表、改名、原始 `business_pivot` 与可视透视。三列必须互异，两轴非空且能唯一确定行。同步检查预算、排名能力和两轴 `order_strategy`。视口不得改变轴、值、行预算或已有排名，也不能扩大列预算。
- **执行**　`pivot_sql` 按两轴分别使用直接顺序或业务枚举次序，拒绝无序枚举、缺少比较能力和不支持的策略。分页前后、并列破同序、首末有效值、打包槽和概览沿用该次序。概览按桶内位置取首尾，值列缺少 `Mean`、`Min`、`Max` 或 `Compare` 时仍可返回明细，省略概览。W 已删除 `state.pivot` 和旧的单独排名路径。排名嵌入打包计划，协议保留 `pivot` 和 `pivot_packed`，不再序列化 `pivot_rank`。
- **共享概览能力**　普通视口逐列调用 R `supports_overview`，透视由 T `prove_pivot` 对值列调用同一谓词。`infer_for_measure` 须确认数值能力、均值结果类型和 `Compare`、`Min`、`Max`、`Mean`。时间、枚举、引用、身份和 IPv4 不作概览指标。普通表还需要排序子句，混合列只为合格指标生成统计。`feature-evidence` 中 `max(online_rate_effective_count)` 仍受度量限制，单独使用时两种布局都只返回明细。加入 `count()` 后普通表只概览计数。`latest(cpu_usage)` 在两种布局都可生成概览。
- **UQL 排序物化**　`pivot_sql.pack` 在 `coordinates` 中把两轴排序值投影为 `__key_order` 和 `__index_order`。枚举顺序的 `CASE` 在投影中计算，后续窗口和最终排序引用列。求和排名先按缺值标记和总和排序。降幅排名用缺值标记和索引轴顺序取得首末有效值。两者同分时均按业务键排序。普通透视和视口共用选列过程，视口在打包后分页。`feature-pivot` 用同分枚举检查 `Lldp` 优先于 `Cdp`、翻页、概览、参数和私有列不外泄。测试在 SQLite 上执行生成的 UQL，未验证外部服务。
- **分组证据**　`typed_query.check_type_with_plan` 对非空公开维度集和实际 `plan.grouping` 做双向函数依赖（FD）检查。公开维度须决定全部物理分组槽，实际分组也须决定全部公开维度。半开域的判别槽和去重后剩余的隐藏身份都参与证明。显式键能决定隐藏身份时可重放，额外判别列无法确定时拒绝。W 以同一证明建立分组唯一键，同槽的重复维度别名可相互决定。
- **绑定和贡献粒度**　生产端按实际投影中的归约位置取槽，核对槽种类与输出别名。隐藏分组列不占投影槽。原生非去重 `Sum`、`Avg`、`Count` 还须证明系列键与度量来源记录共同决定贡献行。连接保留这一粒度时可重算，可能扩行时拒绝。W `bind_observations` 和 R `consume_groups` 都生成 `Aggregation`。W `window_replay` 只读取仍有效的 `source`、原系列槽和允许该系列的归约槽。`latest` 按系列重排，时钟降序空值在后，破同序列升序空值在前。
- **观测界**　W `bind_observations` 只用有来源的分组槽建立映射。P `observation_grain` 在原命名空间解析 `shared_bounds` 的完整属性元组和守卫，再改名到观测列。任一属性或守卫缺失就丢弃整条界，多个别名可对应同一观测槽。维度组合至多四种时，每组最多取三行可推出至多十二行，原始观测本身仍可重复。重建后下界为零、上界无界，不继承分组唯一性或排序。直测见 `observation_tuple_bound`、`observation_guard_bound` 和 `observation_rejects_group_evidence`。
- **时间标量**　R `time_operand` 为 `calendar_part`、`fixed_bucket`、`utc_bucket`、`calendar_bucket` 和 `to_datetime_utc` 识别一个行输入。`bind_expression` 传递它的自由列、删行限制和总体依赖。起点、时区、单位、宽度和桶数保留原绑定。`map_scalar_operands` 重写组键和派生表达式时保留归约内部的输入作用域。`require_observations` 对总体依赖撤销聚合证据，对未知自由输入只撤销重放来源。`feature-composition` 对照固定桶的非空守卫、直接谓词和派生布尔列，覆盖 UTC 和带时区的嵌套桶，并检查时间守卫不能恢复已失效的来源。
- **三种过滤**　原生度量的局部 `call.filter` 使用独立条件槽，含 `latest` 时复用采样阶段的条件槽。`CASE WHEN` 只遮蔽该度量的参数，保留绑定值和其他度量的样本。聚合后的组键过滤由 R `restrict_observations` 重绑到观测来源。若依赖实际聚合值或有输入无法绑定，撤销 `source`，后续改名和键过滤不能恢复它。
- **计算绑定**　R `project_rows` 在输入作用域绑定所有自由列均有观测槽的行标量，存入独立的 `value.derived`，可改名并供后续过滤使用。计算槽没有直接源列身份，不能凭它精化某个原始列或充当 `window_measure` 的系列键。只有能映射回源列的事实才用于精化 `source.summary`。原生计划含 `having`、分区、限制或偏移时 W 不导出观测模板。补行、原生投影的 `deny_none` 等也限制原生来源导出。
- **覆盖**　`feature-evidence` 对照直接与派生协议，执行物理链路来源枚举的翻页、三种排名并列、首尾降幅和概览边界，检查无序轴、超预算及缺少 Mean 的有效计数。`union_order_identity` 检查只有 Sum、缺少 Compare 的数值列不能作透视轴。`feature-latest`、`feature-pivot` 和 `feature-composition` 覆盖观测筛选、改名、时间桶、拆表及窗口重算。
- **断言范围**　[feature-latest](../tests/feature-latest.mjs) 的 `observationCases` 对比直接换算过滤、投影改名后过滤、`deny_none` 和换算后的数值比较，核对并列时钟、空值和实际行。协议用例 `grouped`、`repeated` 对照显式键、隐藏身份组合、重复维度和交错度量，并拒绝以显示名代替身份。双方言检查重放 SQL，协议层仅 SQLite 执行结果。半开域判别槽和度量局部过滤只在隔离注入模型中验证，未进入该文件的常规回归。

#### 8. 消费需求、分区替换与对端消除　保留等价性证明

- **改写条件**　U `input_demand`、`projection_demand` 逆向追踪分区需求。直接别名和直接输出上的 `count_distinct` 可传递需求。未知表达式或同时展示原值时按观察完整值处理。`substitute_partition` 要求非配对的两节点扫描、单身份键、覆盖与身份分区证明。首个投影须全为直接成员，且对端只贡献一个仅观察分区的身份列。前缀还需满足连接及过滤用途限制。
- **物理边界**　分区相同的键可能显示不同的值。第 1 项回连单独要求全覆盖和唯一性，分区等价不能代替这两项证明。`select_unique_peer_rewrite` 用 `PeerUsage` 核对匹配、关联过滤和对端引用，避免消除连接后改变成员资格、空值或重复次数。`lower_scan_union` 在替换未命中时按连接语义选择可选连接、其他对端改写或联合展开。此次复核未发现独立由分区替换条件导致的误拦，后备路径仍受第 2 项限制。
- **覆盖**　[complete_references.telora](../vendors/lab-ontology/ontology/tests/complete_references.telora) 检查完整覆盖、受限成员、目标过滤、分区及分组的证明与 SQL。仍需在同一数据上比较改写命中与未命中时的行多重集，包括同时展示原值、计算旁列、相关过滤、可选端和复合键。

### 当前调用的绑定、输入契约与证据失效

| 位置 | 约束与原因 |
|---|---|
| S `step_input`、`require_input`、`compile_program`，R `consume_groups` | `group_by` 产生待消费的组。S 允许投影或计数组，输出边界要求行。R 消费展开后的组投影。这里检查的是输入类型，不需要回看上一条语句 |
| S `bind_scalar`、`range_filter`、`static_size`、`lower_rank`、`pivot_rank` | 枚举和量值列表有参数位置约束。范围需绑定到 `TimeRange`，左值经 `expr` 绑定。桶宽和桶数允许可求值别名，排名数量和评分写法另有语法限制。`direct_member`、`inspect_warning` 用于局部诊断，不能替代后端类型检查 |
| S `predicate_demand`、`membership`、`predicate_step`、`bind_tests`、`projected_connection` | 整个筛选谓词要求真，连续 `!` 反转该要求。直接匹配生成半连接或反连接。混合条件和标量位置生成正向布尔标记，保留外层表达式，不把否定移进子作用域。导航子谓词在对端重新绑定。普通扫描导航仍可用 `exists_ref`。这是当前谓词的真值语境，不是要求上游存在特定调用链 |
| R `bind_expression`、`restrict_inputs`、`prepare_keys`、`required_columns` | 区分结果要求非空、急切求值子项的删行限制和总体依赖。条件分支、短路、后备值以及总体窗口不可任意提前删行。分组键先物化，再处理 `deny_none`。没有可用的条件守卫时需拆分投影 |
| S `group_expr`、`group_rows`、`sample_projection`、`observation_scalar`、`latest_project` | `BoundMeasure.requirement` 中有 `Ordered` 即进入有序路径。`State.samples` 传递来源实例、成员、采样能力和可选标量表达式。过滤和投影的非空限制在原始行上重绑该表达式。有序参数按选中行求值，普通归约按各输入行求值后再聚合。隐藏键仍参与分组，`latest` 可嵌在外层标量中 |
| R `bind_filter_expression`、`filter_population`、`restrict_observations`，W `bind_observations`、`window_replay` | 总体依赖从表达式递归收集，同一输入上计算窗口再筛选。普通过滤通过 `free_inputs` 查分组系列与原始槽的映射。不能重放就撤销相应证据。仅有函数依赖不能生成缺失的观测表达式 |
| S `connected_step`、`may_miss`，T `prepare_scan`、`concrete_edge` | 默认连接按必需匹配执行，存活行的端点可见。可选连接只有锚点存在且边保证匹配时才保证对端存在。具体边共用 O `bound_edge`，联合角色另查发布契约。行上端点存在不推出原总体无损 |

### 仅用于物理生成的判断与仍有限制的绑定

| 分类 | 位置 | 必要理由与边界 |
|---|---|---|
| 物理裁列 | S `aligned_layout`、`aligned_reads` | 仅在原联合来源未变且步骤全为过滤或投影时按引用裁列。跨关系边界保留完整行，避免丢掉其他输入依赖。裁列不证明身份 |
| 物理内联 | S `keyed_pipeline`、`inline_union` | 无投影、无子来源、无步骤的单联合节点可内联。其他输入走 `related_step`，保留右表限制。是否内联不证明匹配基数，后备导航仍受第 3 项约束 |
| 物理模板 | T `scan_projection`、`compose_tables`，W `prepare_time_projections` | 分离常量列，在当前作用域重建 CTE 与参数，按已绑定字段准备模型度量。W `bind_observations` 从已验证行计划提取观测表达式，有序归约还读取 `latest_stage` 的输入和排序槽 |
| 方言实现 | R `uql_filter_sql`、`union_page_tiebreaker`，T `identity_join` | 根据空值和排序证据选择比较、分页与成员查询实现。生成的 SQL 不能反过来补出身份或唯一性 |
| 绑定和可接受性 | S `needs_filter_rows`、`filter_step`、`project_inputs` | 复杂标量需要导出行槽并重新绑定。排名和双根排除在自动导出条件外，等价谓词未必都可表达，不能归为纯性能优化 |
| 绑定和可接受性 | S `fixed_bucket`、R `fixed_bucket_key`，T `check_plan_internal`、`check_result` | 固定桶起点要求非空参数槽，宽度和跨度需要精确值才能证明桶界。扫描末尾去重计数和连接首步属于协议编码。终结消费已证形态、上下界和列来源，不能只看末步名称 |

### 八项之外的组合边界与待验证事项

1. **行键与重放分别验证。** `feature-link` 在换算别名上分别使用非空过滤和 `deny_none`。守卫可在采样表达式上重放，完整行键证明 `distinct` 不改变受限行集，因此 `latest` 与省略去重的结果一致。同一守卫无法重绑到 `pair` 的根成员时，双根路径仍拒绝。丢失时钟键、实际截断或扩行后，去重不能重新建立有序观测。
2. **有序参数、行谓词和普通归约的绑定范围不同。** `sample_operand` 允许单位换算、算术和参数，但所有观测叶子须指向同一实例的同一成员。`latest(convert!($.x,Ratio))` 与先投影再取 `latest($.r)` 都可绑定。行谓词可比较两个分别绑定的标量，`latest($.x + $.y)` 跨两个成员、`latest(is_some($.x))` 则被拒绝。`latest_project` 重绑显式组键和计算槽，重复输出相同的 `time_bucket` 可复用已绑定的键。混合归约中，普通 `avg` 先逐行计算换算或比值，再求均值。`feature-latest` 对照直接计算、别名和拆表，检查逐行比值的均值，防止改写成总量之比。R 要求观测可追溯至同一实例的完整采样时钟和破同序键，且组键与采样粒度能确定行。不同排序的多个 `latest` 不能共用一次排名。普通标量可计算并不保证它可作为有序参数。协议原生直接成员路径与派生路径的并列样本有对照，任意计算表达式的原生支持未由该测试证明。
3. **组键上的派生标量可以重放，但不提供轴身份。** R `project_rows` 将已检查标量的自由输入逐一绑定到组键槽或已绑定的派生值，保存观测作用域中的 SQL 和以稳定组键名表示的 `DerivedScalar.expression`。`project_aggregation` 只传递当前输出仍绑定的值。度量和总体依赖不能充当组键输入。
   - **表达式语义求值**　`filter($.ok)` 消费上游已经绑定的 `ok`。`group_filter_facts` 将当前谓词中的引用替换为对应语义表达式，只把可证明的事实映射回仍可见的组键别名。它无需读取先前的 `project` 步骤、顺序或层数。`group_expression` 只递归处理标量的操作数，保留参数、单位、时区和位置等元数据。`keep_null` 统一编码为 `unwrap_or(谓词, true)`，推断、行过滤和 `restrict_observations` 重放使用相同的空值语义。
   - **身份与失效**　同组内 `device == "B"` 的结果恒定，因此可以在观测上重放。多个设备都可能得到 `false`，布尔值无法反推设备。派生值独立保存在 `derived`，不会补入 `series` 或原始分组槽，也不能补齐丢失的轴键。观测来源一旦失效，改名、全量去重和后续合法过滤都不能恢复它。
   - **覆盖**　`feature-composition` 在 SQLite 和 UQL 上对照直接过滤、派生布尔列、改名与可空桶的组合谓词，检查排名和桶值。反例覆盖不保证非空的析取、度量与总体依赖、同名覆盖、丢键和截断后再投影。尚未逐行比较重放前后的原始样本多重集。
4. **形态跨层消费已统一。** S `surface_shape`、W `stage_shape` 和 `checked_shape` 用 O `relation_shape` 区分普通表、待打包透视和视口。带业务透视的视口保留打包参数，形态优先认作 `Viewport`。O `accepts_input` 仅在线性主输入允许续接 `Pivot`，T `prove_input` 延后打包，R `finish_projected_effects` 按 `next_shape` 只允许它接视口。连接和并集的输入仍须是普通表。T `bind_result` 正向绑定唯一的最外层末尾转换，`check_result` 只允许普通表进入 `Scalar`，另验行界和列来源。W `Proof.shape` 保存内部结果形态。`Proof.boundary_probe` 从转换前的普通表保留 `top_probe`，供 S `shape` 和 W `encode_checked_plan` 共用。`into_opt` 后并列标记属于可选结果，解包后的行没有该字段。`Viewport`、`Scalar` 均不能继续。`feature-proof` 的 `checkResultShapes` 对照同层和派生层的视口及三种 `into_*`，跨层转换发生在外层，子计划内转换仍拒绝。
5. **计数义务在本层闭合。** S、T 和 R 共用 `PartitionDuty` 定义，各自在本层建立和传递。R `finish_projected_effects` 返回前拒绝未覆盖的义务，已覆盖则清空 `counted_partition`。内层上界可以传递，内层的覆盖结论不能替外层新计数收尾，外层上限也不能补救内层未闭合的义务。已闭合的子查询仍可输出计数值，外层再过滤时这些值描述内层选行。`feature-selection` 验证内层截断后仍保留原分区总数，外层可独立限额或过滤，丢掉旧计数列后按当前行重新计数。两层分别检查缺收尾和限额不足。多输入连接后计数列的展示语义仍需单独验证。
6. **检查、执行和等价性覆盖不同。** `checkWire` 能发现绕过 S 时的协议差异。只比较列或 SQL 无法证明值与重复次数一致，比较 `count_distinct` 也可能掩盖重复行。需要同时检查输出、绑定、行多重集和拒绝原因。当前默认套件没有覆盖所有 Telora 专项，也没有验证 PostgreSQL 执行等价性。

## 可核查的组合边界

1. **可空声明与事实分离。** `filter(is_some($.bucket))` 后，pivot 可使用存在性证明。原列仍可接 `deny_none` 或 `unwrap_or`。未匹配的左连接分支只有在谓词排除它时才消失。只过滤左表或使用能保留空值的 OR 不足以证明右列存在。W 原始分组只转移必有节点上直接维度的非空事实，双根和补空聚合不走此转移。
2. **存在性与唯一性分离。** 设备 ID、名称和桶一起分组后投影掉 ID，即使名称和桶都已证非空，仍须证明它们能决定完整组。没有名称到身份的依赖就不能放行透视。显式 `deny_none` 也不能补出丢失的键。
3. **行数与总体分离。** `top(1)` 通常只证明至多一行。若已有上界足够小，R 可以证明这次选择没有删行。`nth(2)` 有偏移。`distinct` 在已有整行唯一证明时可保留聚合来源，T 只有拿到该层的 `Forward` 精化才可在导航重放时略过这一步。
4. **组过滤与观测过滤分离。** 可重绑的组键谓词能下推到观测。按桶均值筛选会改变保留的组，不能直接复用原总体。D4-023 以不同样本权重的桶区分全窗样本均值与桶均值的简单平均，同时检查窗口外观测是否被排除。

## 验收与未决事项

### 验收入口

`just test-operator-contract` 覆盖 6 个模块。以下按入口顺序核对公开 `test::Test` 声明，共 **164 项**。执行结果以对应版本的测试摘要为准。

| 模块 | 直测数 |
|---|---:|
| `operator_contract` | 20 |
| `plan_summary` | 27 |
| `audit_soundness` | 27 |
| `relational_proofs` | 34 |
| `union_order_identity` | 28 |
| `complete_references` | 28 |

`complete_references` 单独检验回连的保证匹配证据。键唯一只能证明至多匹配一次。消除存在性检查还需完整引用覆盖当前目标范围，目标过滤、关系守卫或成员范围收窄都可能使保证失效。

| 入口 | 验收内容 |
|---|---|
| `just test-feature-operators <端口>` | 先运行上述直测，再执行 `latest`、`union`、`group`、`count`、`pivot`、`evidence`、`link`、`proof`、`selection`、`composition`。核对模型制品与待验源码一致。 |
| `just test-feature-relations <端口>` | 独立检查关系组合、关联基数和补空。 |
| `just test-frontend-sql <端口> <输出目录>` | 在相同上下文下保存两种方言的 SQL、绑定和输出列，检查执行结果、文档一致性及告警。跨版本 SQL 差异需另行比较保存的文件。 |

### 参考题 SQL 对照

**本轮与伞仓 `6bcd016` 的对照**　各方言分别与基线比较。绑定、执行结果、文档和告警均无差异。

| 方言 | 对照数 | SQL 有变化 |
|---|---:|---:|
| SQLite | 650 | 0 |
| UQL | 650 | 22 |

### 历史 SQL 差异归因

下表保留伞仓 `6bcd016` 收录的历史对照。该次前后两版保存的输出列、执行结果、文档和告警一致。表中题号与归因仅适用于该次历史对照，不用于解释本轮的 22 项 UQL 变化。下表按主要原因归类，每题只列一次。绑定变化仅见于消除身份回连、裁剪联合分支和调整计数投影三类。

| SQL 变化原因 | 题号 |
|---|---|
| 透视概览按桶内位置取首尾，部分明细显式指定排序规则 | D1-013、D1-024、D2-004、D2-036、D4-023、D4-025、D4-030、D4-035 |
| 导航保留内部锚点列 | D2-029、D3-004、D3-021、D4-032 |
| 消除未消费且不扩行的身份回连 | D1-027 |
| 裁剪无法满足类别条件的联合分支 | D5-016、D5-017 |
| 调整计数投影和匹配键 | D5-044 |
| SQLite 正向半连接从 `EXISTS` 改用 `IN` | D1-025 |
| 相对总体均值统一按分区窗口计算 | D3-010 |
| 已有非空保证，省去重复过滤 | D5-041 |
| 仅内部关系别名变化 | D2-024、D2-035、D4-037、D5-021、D5-051、D6-012 |

该次历史对照没有发现可疑差异。回连消除依赖匹配键唯一，分支裁剪依赖类别映射，正向半连接的结论不能直接推广到否定谓词。样例结果一致不能替代这些证明。

### 独立行键与混合归约的隔离验收

| 用例 | SQLite 与 UQL 验收范围 |
|---|---|
| `feature-link` 独立 `RowKey` | 执行对照换算别名受限后保留或省略去重的有序观测。另检查双根无法重放、缺键、截断和扩行的拒绝。 |
| `feature-latest` 混合归约 | 对照直接计算、换算改名、可空过滤、拆表和重复时间桶。去掉 `latest` 后单独计算普通归约，核对逐行比值的均值。`exists` 和反选与显式筛选一致，空匹配保留空值与计数语义。 |
| 原生与派生协议 | 双方言检查时钟降序、资源与租户升序及空值顺序。仅 SQLite 执行并列样本，确认两条路径选中同一结果。 |
