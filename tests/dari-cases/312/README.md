# #312 告警查询与查询诊断回归稿

[A 类报告 §8](https://github.com/hh9527/lab-ontology/issues/312#issuecomment-8137957704)公开了三份提交失败代表原稿。[B 类报告 §5](https://github.com/hh9527/lab-ontology/issues/312#issuecomment-8141005659)公开了五份完整代表修正稿及其余用例的片段和路径。

`source-*` 保留报告中的历史稿件。 `bug-*` 用于复验执行阶段问题，预期通过编译。 `error-*` 用于复验编译诊断，预期被拒绝。 `ok-*` 预期通过编译。

## A 类执行阶段

| 用例 | 归档稿件 | 来源和验收 |
| --- | --- | --- |
| A1 R459 | [原稿](source-R459.dari)、[回归稿](bug-R459-site-exists.dari) | 回归稿仅将历史字段 `occur_utc` 改为当前模型的 `occurred_at`。UQL 将设备 ID 非空条件提到站点 `OR EXISTS` 外层。用有命中的数据验证多路径去重、空设备 ID 和反向筛选。 |
| A2 131 | [原稿](source-131.dari)、[回归稿](bug-131-null-group-key.dari) | 报告稿件缺少网段筛选，回归稿按 131_4 的 SQL 补入网络设备关系与 `10.` 前缀条件。UQL 使用 `NOT (分组输入 <=> NULL)` 过滤空级别，网络设备关系使用设备 ID 长度检查。 |
| A3 R93 | [原稿兼回归稿](bug-R93-pivot-detail-columns.dari) | 排名视口明细应声明 26 列。四个轴统计列使用显式别名，包含 `candidate_count`。 |

R459 代表 A1 的共享 SQL 形态。20、R456、R463a、R467 的报告条目仅引用原文件路径。

## B 类校验阶段

| 用例 | `error-*` 稿件 | 预期诊断 |
| --- | --- | --- |
| B1 YS059 | [可空策略包装投影列](error-YS059-allow-none-projection.dari) | `predicate-policy-type`，定位到 `allow_none(d.ip_address)`。 |
| B1 R186a | [Bool 回退](error-R186a-bool-fallback.dari)、[数组式 case_when](error-R186a-array-case-when.dari) | `fallback-left-not-optional`、`case-when-arity`。 |
| B2 67 | [投影列导航](error-67-navigation-base.dari) | `navigation-base`，定位到 `$.id`。 |
| B2 R97a | [导航内嵌列匹配](error-R97a-nested-column-exists.dari) | `navigation-endpoint-not-preserved`，定位到外层导航 `exists`。 |
| B3 YS049 | [内联查询](error-YS049-inline-exists.dari)、[知识卡前缀](error-YS049-time-bucket-namespace.dari) | `exists-inline-query`、`query-doc-namespace`。 |
| B4 113 | [未引用的无界查询](error-113-unreferenced-query.dari) | `remote-row-bound`，建议删除未引用的声明。 |
| B5 R83 | [分钟日历桶](error-R83-minute-bucket.dari)、[联合集子网筛选](error-R83-union-subnet.dari) | `query-bucket-unit`、`projected-subnet-unsupported`。 |

[YS059](ok-YS059.dari)、[R186a](ok-R186a.dari)、[R97a](ok-R97a.dari)、[YS049](ok-YS049.dari)、[R83](ok-R83.dari) 的 `ok-*` 文件来自报告中的完整修正稿。[67 的修正片段](ok-67-navigation-base.dari)补上时间窗口和答复节点后单独校验。所有 `error-*` 文件均由报告片段或修正稿还原触发写法，用于定向回归。

YS055、YS056、YS057 的投影问题由 YS059 覆盖同类写法。YS047、YS051、YS052 的内联子查询问题由 YS049 覆盖同类写法。YS061 第 2 轮和 YS062 的完整稿件需另行取得。归档中的诊断稿和片段不能代替逐例回放。

## 验收环境

使用包含 #312 A、B 类变更的 IC 组合制品，选择 UQL 方言。A 类需核对生成的 SQL 和运行时返回形状。B 类可直接用 Dari 编译检查。 `source-R459` 的历史字段在当前模型下会触发 `unknown-model-member`，执行阶段复验使用对应的 `bug-*` 稿件。
