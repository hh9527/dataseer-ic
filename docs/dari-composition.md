# Dari 与 IC 模型的组合构建

在伞仓执行以下命令。`build-composition` 在 `dist` 下创建临时 Telora workspace，使用子模块固定的编译器、模型运行预算和源码，生成 `dist/dari_ic.wasm`。构建不会替换独立模型或部署文件。

```sh
just build-composition
just test-frontend
just test-composition dist/dari_ic.wasm
just test-reference-sql 10924 .deploy/10924/next-n1-raw '.' dist/dari_ic.wasm
```

`composition` 是服务入口。它把 `model_ic::published` 作为 `ontology::publication::PublishedModel` 传给 Dari。Dari 库不引用具体业务模型。宿主通过原有 `ontology/model` 服务调用 `dari.parse`，输入为源码字符串。返回的 `contract_id` 标识模型契约，`text` 由 CST 还原，`declarations` 和 `errors` 使用 UTF-8 字节偏移，右端不包含在范围内。编辑器使用 UTF-16 偏移，接入前需转换。

当前 `dari.parse` 用于验证语法和错误恢复。语法通过不能代替语义检查。`test-frontend` 直接调用 Telora 前端，`test-composition` 和 `test-reference-sql` 仍由现有 TypeScript 前端发起查询证明。后者读取指定端口的 SQLite 数据，UQL 使用参考执行器。

## 名称绑定

`bindings` 按源码顺序包含每个声明的符号、局部变量、引用和绑定诊断。同一源码快照内用声明名称的起始字节定位符号。通过 `target` 可追踪普通引用对前序声明或局部变量的依赖。`do` 的局部声明在初始化完成后可见，`if let` 的变量只在成功分支可见。上游绑定出错后仍保留声明位置，便于下游定位根因。

`query!` 内的引用只记录可能匹配的 `external_candidate`，其 `target` 保持空值。关系别名、投影后可见的字段以及同名冲突由 Ontology 根据查询作用域判定。内置类型和模型类型留给后续类型检查。

## 标量类型推导进度

`inferences` 按声明顺序返回 `at`、`logical`、`nullable` 和 `errors`。`logical` 为空时没有类型证明，即使诊断列表为空也不能据此执行。当前推导能独立确定的普通标量和树片段的结构类型。查询、宿主和其他复合值依赖留待后续阶段处理。语法有错误时不进入标量检查。

Dari 从名称绑定取得引用目标，使用模型发布的类型与单位。`ontology::typed_expression::infer_scalar` 直接接收带类型的操作数，复用查询算子的检查逻辑。非谓词场景必须保留可选值回退的语义。当前没有把检查结果接入执行器。

## tree! 的结果类型 TreeNodes

`TreeNode` 表示单个文本、组件或条件节点。`TreeNodes` 是有序节点序列，也是 `tree!` 的结果类型。空序列 `[]`、单个节点和任意节点序列都能组合为 `TreeNodes`。按顺序拼接时，空序列不改变结果，嵌套序列不引入额外组件。`Answer` 和 `Report` 的根节点约束由声明检查负责。

新前端可独立分析上述片段。现有生产入口仍要求完整的 `answer` 或 `report` 声明。

`if` 和 `if let Some(x)` 出现在组件的子节点列表内。两个分支都参与静态检查，渲染时只有选中分支的子节点按顺序插入父组件。两边可以有不同种类、不同数量的子节点，`else []` 合法。两个分支的结果类型均为 `TreeNodes`。

普通条件要求非空 `Bool`。模式条件要求 `Option(T)`，只在成功分支将新名称绑定为 `T`，失败分支和后续兄弟节点沿用外层作用域。解构可选行不会改变字段自身的可空性。`guards` 记录各个条件的检查状态。依赖尚未提供的类型时，`resolved` 为假，不据此判定分支合法。
