# 分组、聚合、排名与结果形态审计

## 当前入口

`query/src/surface.ts` 传递语法树、外部类型和源码位置。`ontology/src/surface_query.telora` 解析依赖和块内作用域，构造模型检查所需的计划。Dari 每份稿件调用一次 `compile_program`，接收查询类型、证据和执行计划。JS 在查询证明完成后检查 `tree!`，展示组件不再向模型发请求。当前验收见 [RFC 0005](../rfcs/0005-ontology-semantic-authority.md)。

## 迁移前审计记录

以下保留当时的实现名称及复现步骤。旧绑定模块、意图编码器和查询检查端口已移除。

查询编译入口为 `vendors/lab-ontology/query/src/compiler.ts`。表中的模型源码位于 `vendors/lab-ontology/ontology/src/`。Ontology 前端负责块内解析、作用域、意图编码与回执核对。Telora 模型针对完整计划裁决，Dari 负责使用结果。

## 裁决与证据

| 场景 | Ontology 查询前端 | 模型证据 |
|---|---|---|
| 多路径分组 | `modelQuery` 保留绑定、关系和缺失策略，递归传递子计划。外层有 `group_by` 不能证明去重键完整 | `typed_query_protocol.telora` 检查根节点和 `allow_missing`，`protocol_projected.telora` 检查完整来源键的去重计数，`protocol_wire.telora` 拒绝普通扇出 |
| 分组投影 | `lowerAggregate` 保留聚合前的来源列。重复字段、未知引用和无显式分组的聚合属于语言错误 | `protocol_projected.telora` 用输入摘要和分组键检查非聚合列的函数依赖与聚合粒度 |
| 配对聚合 | `sum`、`avg`、`min`、`max` 需要一个成员参数。前端将成员原样交给模型 | `protocol_wire.telora` 检查成员是否为可投影的行级维度、直接样本及允许的运算。`typed_query_pair.telora` 检查两侧数据集与排序操作数 |
| 排名 | `top` 保留业务排序、稳定次键和并列探测请求。分区操作检查可见列名、方向及静态数量。`top_per` 的每组数量不能充当全局行数上界 | `protocol_projected.telora` 检查分区排名，`typed_query_protocol.telora` 从原始观测和聚合投影构造窗口排名 |
| 透视排名 | 检查排名表达式的语法和轴选择，核对返回列与请求一致 | `protocol_wire.telora` 和 `typed_query_protocol.telora` 共用 `check_pivot_rank`。求和需要数值度量且允许 `Sum`，首尾降幅需要数值度量。引用、身份、时间、枚举和 IP 类型不能凭数值存储参与排名 |
| 透视容量 | `axisBound` 只接受模型给出的非负安全整数。缺失按未知处理。显式业务选列限制输出列数，视口开窗允许索引总数未知。完整表的独立计划须再次验证两轴 | `pivot_summary` 在打包前使用 `partition_bound` 和值域证明完整轴上界。`encode_checked_plan` 发布 `pivot_column_bound` 和 `pivot_index_bound`。展示预算不构成完整性证明 |
| 单行与计数 | `proveQuery` 将转换追加到最外层，校验回执、转换种类、容器及同一结果的行数范围。`checkBoundRow` 穿透别名，重送原始意图并核对列类型。字面量表在本地核对长度 | `typed_query_protocol.telora` 的 `check_result` 证明 `into_opt` 至多一行，`into_one` 恰好一行，`into_scalar` 还需证明计数来源和唯一非空整数列 |

## 回归证据

`vendors/dari/tests/semantic-results-test.ts` 使用可观察的模型接口。拒绝用例断言请求确实到达模型并返回模型错误，避免把前端误拦当作负例通过。

- 配对聚合传入度量，多路径分组传入 `allow_none`，分别验证模型收到聚合调用和缺失策略
- 分组计数后执行 `top(1, asc($.key))` 和 `into_opt()`，验证步骤顺序、次键方向与并列探测
- 直接转换与别名转换分别覆盖模型批准、空可选行、错误转换种类和矛盾上下界。`top(0)` 与带参数的 `into_one` 在模型调用前失败
- 等值过滤推测只有一列，模型给出三列而展示预算为两列时拒绝。上界为 `NaN` 时拒绝，上界为一列时通过

## 剩余风险与协调项

- `dimensionGroupKeys` 仍依据发布的复合键检查完整性和可空策略。`protocol_projected.telora` 检查 `dimension_null_key` 的参数，但普通列展平后可能丢失复合维度意图。因此前端在展平前核对完整维度与空值策略
- 透视轴的等值证明依赖类型的单射等值能力。`filter_bounds` 只对每个析取分支均限制的同一列合并上界，重复参数可能使上界偏宽。跨列析取和无法证明的表达式保留未知。普通长表折线图的 `projectedKeyBound` 不属于透视证明
- 接口替身仅验证裁决归属，实际模型行为依赖配套的 Wasm 产物。`semantic-optional-groups.ts` 用真实 SQL 核对完整身份键、同名设备、缺失行和跨来源负例。

## 透视专项验收

在 `$TMPDIR` 独立副本用 `just build ic` 构建模型。以下测试通过内联 `just` 配方在 Dari 目录运行，两个脚本均可显式传入对应的 Wasm。插件类型检查通过，转换失败时只传递具有完整起止位置的诊断范围。

| 用例 | 验证内容 |
|---|---|
| `tests/semantic-pivot.ts <ontology_ic.wasm>` | SQLite 方言下直接扫描和再分组的百分比求和返回 `pivot-rank-sum`，非数值降幅返回 `pivot-rank-numeric`。计数求和与百分比降幅通过。覆盖源过滤、投影后过滤、跨列析取、枚举两轴和未知索引 |
| `tests/viewport-overview-test.ts <ontology_ic.wasm>` | 两个设备 ID 的析取经过分组和别名投影后，模型证明列上界为 2，时间轴未知。实际图表只含这两个设备。三个设备超出两列预算时拒绝 |
| `tests/semantic-results-test.ts` | 模型缺少任一必需轴的证明时拒绝完整表，即使前端可见等值过滤。非法数值和超预算上界不能通过 |

2026-12-25 在同一份查询代码上复核，工作区 18:11 的旧 Wasm 对两设备查询返回未知列上界，触发 `pivot-column-bound`。从本次源码隔离构建后返回 2。默认测试路径仍为 `../lab-ontology/dist/ontology_ic.wasm`，验收时需核对模型版本。

## 类型与运行计划的配合

`tests/query-compiler-boundary-test.ts` 对比相同列类型、不同取行上界的两个结果，检查别名和 `tree!` 消费，以及复制元数据后的拒绝路径。`tests/semantic-scan-roles.ts` 对真实模型核对列来源、可空性及 SQL 模板。`tests/issue-240-fixes-test.ts` 同时读取视口别名的总数并渲染表格，验证别名沿用原查询的执行计划。
