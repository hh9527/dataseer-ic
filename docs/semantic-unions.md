# 联合与集合证明审计

## 当前入口

`query/src/surface.ts` 传递语法树、外部类型和源码位置。`ontology/src/surface_query.telora` 解析依赖和块内作用域，构造模型检查所需的计划。Dari 每份稿件调用一次 `compile_program`，接收查询类型、证据和执行计划。JS 在查询证明完成后检查 `tree!`，展示组件不再向模型发请求。当前验收见 [RFC 0005](../rfcs/0005-ontology-semantic-authority.md)。

## 迁移前审计记录

以下保留当时的实现名称及复现步骤。旧绑定模块、意图编码器和查询检查端口已移除。

公共关系的发现、所选成员能否执行该关系、能否按身份消除关联，是三个独立判断。Ontology 的查询前端位于 `vendors/lab-ontology/query/src`，证明与计划生成位于 `vendors/lab-ontology/ontology/src`。模型适配器位于 `vendors/dari/packages/dari-model/src`。

在 `vendors/dari` 下执行 `just test-query ../lab-ontology/dist/ontology_ic.wasm`。`tests/semantic-unions.ts` 对同一模型扰动前端视图，检查模型能否独立裁决。以下基线为 Dari `872fd79`。

## 独立联合来源绑定

`bindings.ts` 将可复用的顶层查询登记为 `@plan/`。零步骤查询直接保存来源调用。`node-bindings.ts` 将 `from_union!` 规范化为带 `unionSource` 的 `from`，独立联合计划经 `chain` 解包别名、保留选择参数，再经 `registerPlan` 登记为可复用输入。即便没有过滤步骤，`exists` 的右端也能识别该计划。普通数据集和局部节点仍走原有绑定路径。

## 裁决位置

| 判断 | 前端与适配器 | 模型证明与边界 |
|---|---|---|
| `UnionSet` 与选择 | `dari-model/src/abstract-dataset-unions.ts` 的 `readUnionSets` 校验结构、成员映射、键名、引用目标及键数。`query/src/node-bindings.ts` 按行类型和列表选集合，多个匹配取首项 | `union_lowering.telora` 的 `union_fields` 与查询展开解析选择。`abstract_union.telora` 的 `select_members` 按必需能力筛选，默认在 `datasets` 根下优先父集，否则取合格子集。显式选择检查重复、互斥、空集和 `require_all` 约束 |
| 公共关系 | 基线 `resolveNavRole` 先取联合正向首项，再查具体关系，再找带 `all` 的反向联合。`compiler.ts` 优先具体符号，再取 `unionCandidates[0]` | `publication.telora` 的 `resolve_navigation` 按锚点与角色返回候选。`union_lowering.telora` 的 `check_union_edge` 按符号校验联合首端和对端，单靠规范化端点无法恢复用户原始角色 |
| 成员覆盖 | 发布的关系和能力可用于提示。`readUnionSets` 允许部分映射 | `check_edge_coverage` 检查传入的成员，在分支裁剪路径检查 `survivor_members`。无映射报 `abstract-union-relation-coverage`。`absent` 表示已知无匹配，具体映射按 `reversed` 展开。内连接可丢弃空分支，外连接和存在性须保留相应语义 |
| 分组与投影 | `telora-model.ts` 调 `union_fields` 返回字段可空性、`groupKeys`、`attributes`。`compiler.ts` 的 `bindIdentityGroups` 消费分组键，`bindUnionDataset` 仍读 `identityKeys` | `group_members` 优先主体键，其次记录键。主体属性受 `subjectAttributes` 限制。`typed_query_protocol.telora` 对 `union_all!` 分别检查公开行或投影对齐、列名顺序、类型和可空性，再推导摘要 |
| 引用与身份 | `unionReferences` 按目标行类型展示键对。`dataset.ts` 的 `datasetKeys` 也优先主体键 | `union_keys.telora` 的 `catalog` 要求全局互斥键、各投影唯一实际关系映射、等值字段一致。完整引用还需 `CompleteReference`，单字段全局身份才可能给出 `identity_partition`。`restrict` 在过滤或缩小范围时撤销完整覆盖和分区证明 |

`ALL_DEVICES` 有 5 个默认根，`site` 有 8 个映射，含虚拟子集和一个 `absent`。数量比较无法证明覆盖。`Coverage` 描述引用能否保证命中，与上述逐成员映射检查分开。`union_lowering.telora` 的反向优化还要求可用的覆盖与身份分区。不能凭同名列、键数、`groupKeys` 或关系可见性省略关联。

## 验证矩阵

除显式标注外，测试执行到真实模型检查与 SQL 绑定。视图扰动仅替换传给查询前端的 `abstractDatasetUnions` 副本，保留原始 Wasm，模拟前后端契约偏差。它证明边界缺口，未观察到 IC 原始发布数据自身存在同名冲突。

| 条件 | 实测与归因 |
|---|---|
| 原始模型，独立 `data devices=query! {from_union!(ic::AbstractDevice,ic::ALL_DEVICES as d)};` 供告警反向存在性及投影后再匹配使用 | 基线误拦，`from requires a published Dataset symbol`，`check_type` 调用 0 次。去别名改报 `relation-scope`。保持别名并追加 `\|> filter(True)` 可通过。修复后三种写法均通过，带别名和无别名的独立来源生成相同 SQL |
| 显式选择网络和服务器设备 | 带别名和无别名的 `exists` 保留成员列表，重复成员仍被拒绝。`connect(allow_none(...))` 对右侧联合结果只做一次外连接，忽略自动分配的 `witness` 编号后两种写法生成相同 SQL |
| 视图删除 `main_alarms`，或将角色改成 `invented` | 基线删除后合法查询在 `check_type` 前被拦。虚构角色原本被拒，改名后误放，生成与真实告警查询完全相同的 SQL。当前制品下删除角色仍得到原 SQL，虚构角色被拒绝 |
| 视图把 `site` 角色改成 `main_alarms` | 基线同一文本随数组顺序生成告警或站点 SQL。只替换告警对端为站点时模型明确拒绝 `Invalid peer Dataset`，当前制品下四种视图扰动均得到与未扰动时完全相同的告警 SQL |
| 网络、服务器设备查 `fans`，重复成员，父子集和兄弟子集 | 无 `WithFan` 拒绝，添加后通过。重复成员和 PON 父集与 OLT 子集同时选择均拒绝，OLT 与 ONU 通过 |
| 协作设备 `site` 为 `absent` | 内存 SQLite 插入一行，`exists` 返回零行，`!exists` 返回该行。未构造 Wasm 内部缺映射，缺映射诊断仅据源码 |
| 设备、CPU 采样、风扇 | `union_fields` 分别返回 `[device_id]`、`[device_id]`、`[]`。设备按身份分组投影名称通过，采样键指主体 |
| 告警引用联合设备 | 资源域与设备 ID 组成复合维度，分组投影后再匹配通过。以告警序号替换设备 ID 被拒。此负例验证复合维度，未单独证明所有投影身份规则 |

## 联合来源上的连接顺序

D2-014 的首次提交前，考生连续收到 `exists requires a joined input node`。检查进入模型的意图，`connect` 已先绑定站点，嵌套 `exists` 再沿父站点关系导航。`union_lowering.telora` 在为各成员替换公共关系后，先输出了具体关系，再输出联合关系，使依赖站点的 `exists` 早于站点绑定。

现在按原始步骤 ID 恢复保留边的顺序，再按同一顺序重排 `exists` 引用。缺失关系生成的真假常量继续单独处理。`protocol_wire.telora` 仍检查锚点已经绑定且对端独立。`tests/semantic-unions.ts` 覆盖同一条件经投影和计数的两种消费方式。原始首稿在 10924 部署模型和数据库上完成检查与执行。

未做过滤和投影的联合来源可以作为独立的 `exists` 目标。直接 `connect` 到这样的来源时，保留扫描节点，避免连续连接同一关系时重复生成内部锚点列。`just test-composition` 验证三个独立别名，以及角色封装内连接策略的负例。
