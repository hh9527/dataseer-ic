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
