# Dari 与 IC 模型的组合构建

在伞仓执行以下命令。`build-composition` 在 `dist` 下创建临时 Telora workspace，使用子模块固定的编译器、模型运行预算和源码，生成 `dist/dari_ic.wasm`。构建不会替换独立模型或部署文件。

```sh
just build-composition
just test-frontend
just test-model-proof surface_rows
just test-model-proof connection_scope
just test-composition dist/dari_ic.wasm
just test-reference-sql 10924 .deploy/10924/next-n1-raw '.' dist/dari_ic.wasm
```

`composition` 是服务入口。它把 `model_ic::published` 作为 `ontology::publication::PublishedModel` 传给 Dari。Dari 库不引用具体业务模型。宿主通过原有 `ontology/model` 服务调用 `dari.parse`，输入为源码字符串。返回的 `contract_id` 标识模型契约，`text` 由 CST 还原，`declarations` 和 `errors` 使用 UTF-8 字节偏移，右端不包含在范围内。编辑器使用 UTF-16 偏移，接入前需转换。

当前 `dari.parse` 用于验证语法和错误恢复。语法通过不能代替语义检查。`test-frontend` 直接调用 Telora 前端，`test-composition` 覆盖模型接口和三种方言的 SQL 导出。`test-reference-sql` 仅用于对照旧实现，它读取指定端口的 SQLite 数据，UQL 使用参考执行器。

## 名称绑定

`bindings` 按源码顺序包含每个声明的符号、局部变量、引用和绑定诊断。同一源码快照内用声明名称的起始字节定位符号。通过 `target` 可追踪普通引用对前序声明或局部变量的依赖。`do` 的局部声明在初始化完成后可见，`if let` 的变量只在成功分支可见。上游绑定出错后仍保留声明位置，便于下游定位根因。

`query!` 内的引用只记录可能匹配的 `external_candidate`，其 `target` 保持空值。关系别名、投影后可见的字段以及同名冲突由 Ontology 根据查询作用域判定。内置类型和模型类型留给后续类型检查。

## 标量类型推导进度

`inferences` 按声明顺序返回 `at`、`logical`、`nullable` 和 `errors`。`logical` 为空时没有类型证明，即使诊断列表为空也不能据此执行。首次分析确定普通表达式类型和查询参数。查询证明返回后，第二次分析消费结果列和行数证据。完整编译遇到语法错误时停止。编辑模式保留原始字节偏移，只分析带分号且未覆盖错误位置的完整声明。

Dari 从名称绑定取得引用目标，使用模型发布的类型与单位。`ontology::typed_expression::infer_scalar` 直接接收带类型的操作数，复用查询算子的检查逻辑。非谓词场景必须保留可选值回退的语义。宿主从编译结果恢复运行时类型。

## tree! 的结果类型 TreeNodes

`TreeNode` 表示单个文本、组件或条件节点。`TreeNodes` 是有序节点序列，也是 `tree!` 的结果类型。空序列 `[]`、单个节点和任意节点序列都能组合为 `TreeNodes`。按顺序拼接时，空序列不改变结果，嵌套序列不引入额外组件。`Answer` 和 `Report` 的根节点约束由声明检查负责。

编辑器可以分析上述片段。完整编译要求唯一的 `answer` 声明。

`if` 和 `if let Some(x)` 出现在组件的子节点列表内。两个分支都参与静态检查，渲染时只有选中分支的子节点按顺序插入父组件。两边可以有不同种类、不同数量的子节点，`else []` 合法。两个分支的结果类型均为 `TreeNodes`。

普通条件要求非空 `Bool`。模式条件要求 `Option(T)`，只在成功分支将新名称绑定为 `T`，失败分支和后续兄弟节点沿用外层作用域。解构可选行不会改变字段自身的可空性。`guards` 记录各个条件的检查状态。依赖尚未提供的类型时，`resolved` 为假，不据此判定分支合法。

## 编译产物和宿主

`.dari` 的编译产物只描述计算、依赖、查询计划、节点与动作。加载产物后，Dari host 提供运行时输入和上下文，绑定参数并执行 SQL，按选中的分支渲染，按显式请求推送消息。编译、检查和编辑器分析均不触发这些动作。类型检查可以使用 `Context::Now` 的类型，不读取当前时刻。

## 查询证明入口

`dari.queries` 接收 `{source, dialect}`，一次提交完整源码。Dari 从 CST 提取查询和普通表达式对结果的需求，调用发布模型的 `compile_program(Program) -> ProgramResult`。查询 AST、嵌套来源和部分算子参数使用 Telora 的 `Value` 表达。导航、查询根节点和结果证明通过类型化接口传递。跨查询关系、投影和结果的证明由 Ontology 完成。

返回的 `parsed` 包含语法、绑定和普通表达式分析，`diagnostics` 包含批次级错误。重复声明导致绑定歧义时 `batch` 为空。单个名称未绑定时仍检查独立声明。编辑器可以使用部分类型进行补全，存在错误时不生成执行指令。`batch.queries` 按声明顺序给出各查询的证明、诊断和阻塞依赖。仅作为上游关系的查询可以没有独立执行计划。`batch.variants` 包含额外要求的行转换和完整视图，调用方还要检查所需变体的诊断。`batch.accepted` 只表示查询主批次通过，不能授权执行整份程序。

`just test-frontend` 在没有执行器的条件下，分别用 SQLite 和 UQL 对比新入口和迁移前入口的查询计划、参数、常量、依赖与变体。模型集成的 `check`、`prepare`、CLI 和 SQL 导出都调用 `dari.compile`，完整程序必须声明 `answer`。编辑器使用 `dari.queries`，允许片段缺少 `answer`。两者调用同一个程序分析函数。

## 查询算子的证明边界

每个关系算子接收直接输入的特征和计划，输出新的特征和计划。`surface_query` 在声明处绑定名称和参数，离开作用域前把分组身份展开为模型发布的完整键。跨声明复用已经生成的关系，合并输入时重定位参数与常量。列名只用于引用，重命名不能改变计数、身份或行数证明。

`protocol_wire` 和 `protocol_projected` 在处理当前算子时更新列来源、可空性、有限域、结果键、行数上下界和聚合输入范围。连接消费已绑定的身份与角色。半连接只有在正向匹配完整身份时才能引入对应的导航候选。多路径连接产生的重复风险随投影和改名传递，直到去重或对重复不敏感的聚合消除风险。截断可能改变聚合范围，后续的 `pivot` 和 `include_empty` 必须重新满足各自的前提。

`latest` 依赖原始观测的采样顺序。直接投影、改名和可重放的筛选保留这一能力。投影中的 `deny_none` 也会筛掉行。重放省略的计算仍按中间关系检查，无需给中间结果添加展示上界。计算列本身不继承观测顺序，依赖无法重放的计算列进行筛选时也不能沿用原始观测。

计划翻译可以识别协议节点、拆分排名和生成公共表表达式。证明所需的事实由输入提供。检查 SQL 时要按顺序读取 `prefix` 与末尾语句，各片段拥有独立的参数绑定。

用以下命令对比单段、跨声明和改名后的等价写法，并验证丢失必要证据的表达式被拒绝。端口对应的部署目录需有 SQLite 数据。UQL 在本地使用参考执行器。

```sh
just test-feature-operators 10924
just test-feature-relations 10924
just test-membership 10924
just test-model-proof ic_model
```

## 消费查询结果

Ontology 在模块内通过 `SurfacePlan` 接收查询根节点，返回 `Proof`。角色查找使用类型化的 `NavigationRequest` 和 `Navigation`，外部协议仍接收 `Envelope`。跨查询参数和 Dari 表达式直接读取同一份列摘要、基数和透视轴上界。服务输出时才编码计划和证据。列改名保留实体身份，结果键由当前粒度决定。至多一行时空元组就是结果键。

`dari.queries` 的 `parsed.inferences` 包含查询证明后的类型。`shape.source` 关联原查询或转换变体，`shape.columns` 保留逻辑类型、存储类型、量纲和可空性。`shape.bounds` 提供行数、透视行键和列键上界。普通别名保留来源。标量查询可以直接进入算术表达式，可选行需要先解构或用 `map_opt` 选择字段。`table` 字面量从记录推导列类型和精确行数。

本地表和查询共用 Ontology 的行数判定。`into_one()` 要求恰好一行，`into_opt()` 要求至多一行。查询还必须提供对应转换的证明。`map_opt(rows |> into_opt(), $.name)` 与 `rows |> into_opt() |> map_opt($.name)` 使用同一投影指令，指令携带输入行的列类型，Host 无需根据变量名查找原表。

`components` 按树的遍历顺序记录组件位置、输入类型与错误。属性诊断用 `error_spans` 指向非法值、未知属性名和重复属性的后一次出现。组件级问题定位到组件名。名称绑定失败只抑制相关位置的级联错误。`UseValue` 消费标量引用，`UseReport` 消费报告声明。表格和图表从结果类型读取展示上界。完整透视表需要完整结果的证明，不能从某个视口的大小推断全表上界。两条条件分支都参与检查。只有成功分支可以读取 `if let Some` 绑定的行，列的可空性保持不变。

`lookup!` 的静态列表要求键与目标类型一致、键唯一、标签类型一致。普通表达式的结果是可选标签，展示映射额外要求字符串标签。数据表映射由编译器选定键列、标签列和来源。只有同一来源的视口可以共享当前页，别名保留来源。独立查询即使文本相同也必须提供完整的标签表。宿主按编译结果执行查找。

DSH 插件只使用集成提供的整份程序编译器。自定义集成要提供 `checkProgram`。执行线程加载已编译产物时不需要编译器。旧 TS 检查器使用的查询请求、录制和回放在 `vendors/dari/tests/legacy-model.ts` 中，供迁移对照使用。独立 CLI 的无模型检查和无模型 LSP 编辑保留现状，不在本轮迁移范围内。

## 验证宿主执行边界

`just test-dari-types` 验证引擎和插件的类型。`just build-dsh-dari` 后运行 `just test-dari-workers 10924 dist/dari_ic.wasm`，检查线程生成结构化克隆产物后退出。独立执行线程验证源码与契约，再生成回答和下一次视口切片。`just test-dari-hydration` 检查签名附件的冷启动与视口恢复。

`just test-reference-sql 10924 .deploy/10924/next-artifact-final '.' dist/dari_ic.wasm` 让仅检查的集成编译源码，再由独立的执行端加载产物，验证执行期间模型请求数不增加。此命令只在测试中构造迁移前的对照产物。

## 类型和诊断

`dari.queries` 在同一次请求中解析源码、推导外部参数、证明查询并检查结果的使用方式。`issues` 汇总语法、名称绑定、查询、声明、条件和组件诊断。`start_byte` 与 `end_byte` 给出原文中的 UTF-8 半开区间，`asset` 标识相关声明。模型诊断优先使用模型报告的 `<input>` 区间，缺少区间时定位到查询表达式。宿主用 `SourceOffsets.toChars` 从同一份源码转换到 UTF-16。

编辑器分析会同时返回 `hints`，以别名在源码中的位置标识可补全的字段和作用域终点。即使投影未写完，已完整解析的 `from` 和 `from_union!` 仍由 Ontology 选择来源与 Trait。补全直接使用当前快照，投影结束后不再提示输入别名。提示不提供执行凭据。

`batch.accepted` 仅描述查询证明。即使它为真，表达式或组件检查仍可能报告错误。查询之间的中间关系可以直接内联，只有独立消费的声明才要求单独的结果类型。上游失败时，依赖该值的声明不重复报告缺失类型，同一棵树中的独立条件和组件仍可报告错误。

模型类型名来自 `PublishedModel.type_symbols`。构造器按发布的存储类型检查参数，静态枚举成员按模型目录验证。记录、别名和可选值保留业务类型。`input()` 的 Schema 在编译时确定，查询计划引用参数字段，运行时由宿主提供值。

## 程序指令

同一份 `dari.queries` 响应的 `operations` 按声明顺序列出供宿主加载的指令。`Query` 按名称引用 `batch.queries` 内已证明的计划，内联关系没有独立执行槽。`ValueExpr` 描述普通表达式，`Tree` 描述有序节点序列。`Branch` 保留判断表达式、可选的模式变量和两个节点序列。空分支是空数组，嵌套序列在编译时展开。生成指令无需读取上下文、执行数据库查询、渲染或投递消息。检查报告错误时，`operations` 为空值。

宿主将这些指令与组件配置、编解码和执行所需的类型信息一起装配。当前 `just test-frontend` 核对所有参考答案的声明顺序、表达式、组件、属性、条件和分支内容。`just test-frontend-sql` 执行生产编译器的产物。

## 独立执行 Telora 产物

`just test-frontend-execution 10924` 在检查线程中禁用旧查询证明入口，每份完整源码发出一次 `dari.compile` 请求。关闭编译器后再加载结构化克隆产物，验证输入槽、可选行、日历、交互回答和翻页。

`just test-frontend-sql 10924 .deploy/10924/next-frontend-sql` 对两种方言执行新前端生成的计划和树指令。`just test-reference-sql` 继续作为迁移期对照，两条测试共用宿主、数据、时间和结果采集逻辑。输出包含实际数据，仅保存在本地。执行器从查询凭据恢复类型与编码，按运行时上下文绑定参数。编译期间不访问数据库、渲染图表或发送消息。

新前端的图表配置和诊断覆盖仍在扩展。IC 服务加载 `dist/dari_ic.wasm`，部署目录沿用 `ontology_ic.wasm`。组合模块包含 Dari、Ontology 和 model_ic。通用的 `telora-host.wasm` 随宿主提供，负责 WasmGC 接口适配。旧的独立模型没有程序编译接口，无法供新版 IC 服务使用。

## 标量执行信息

Telora 对每个表达式推导逻辑类型、存储类型、可空性和度量。`parsed.inferences` 中的 `scalar` 保留声明结果，`steps` 用源码的 UTF-8 起止位置标识需要特殊执行的子表达式。单位换算、比较和求比的缩放系数、日历运算、区间重载和时间桶模式由编译器给出。Host 只按 `Calendar` 指令选择日历执行器，不再根据函数名推断重载。记录、本地表、局部绑定和树条件保留各自子表达式的指令。引用已经计算过的值只继承类型。

`UseValue` 和图表共用时间格式检查。`time_zone` 要求非空 `TimeZone`，`LocalDate` 只能使用日期样式且不能指定时区。共享格式保留声明处的词法绑定，使用处的同名分支变量不会覆盖它。`UseValue` 的精度可以引用静态整数表达式，范围为 0 到 12。

`UseValue` 取得当前作用域内的标量契约。即使值来自 `if let Some` 分支，宿主也可以按其量纲呈现。`just test-frontend-execution 10924` 覆盖换算、量纲冲突、时间运算和编译器退出后的分支渲染。`just test-deployed-compiler 10924` 使用已安装的插件和模型验证编译与执行线程的交接。

## 外部 UQL 执行验收

准备与本地 SQLite 同一快照的目标库和受信任的只读执行器模块。模块导出 `openUqlExecutor({ model })`，返回 Dari 的 `UqlExecutor`。连接配置由模块管理。先用单题核对环境，再换新目录并省略题号运行全卷。

```sh
just test-external-uql 10924 .deploy/10924/uql-single /path/to/executor.mjs '^D2-001$'
```

命令将 UQL 和绑定交给指定模块，逐题对比 SQLite 与外部执行结果和展示文档。输出目录必须不存在且父目录已存在。记录中的 `externalExecutor` 仅标识模块文件名。真实 OneQuery 验收还需确认模块连接的目标环境和数据快照。加载失败会终止运行，不会切换到本地模拟器。结果含业务数据，仅限本地保存。
