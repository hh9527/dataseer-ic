# RFC 0001 · 设备 sum type 与显式转换

## 模型契约

跨域查询使用 `cast_as(ic::DeviceBase)`。模型为每个源数据集注册目标变体及逐列构造规则。转换是逐行的，保留基数。目标契约定义公共列的名称、顺序、业务类型和可空性。模型在发布时校验映射覆盖所有必需列，并校验每个表达式的业务类型。各域的分类保留各自的类型。公共分类只有在发布了明确的值映射后才能加入。

按 #6 的上游口径，网络、服务器、存储、PON、协作构成五个变体，FC 交换机属存储域，分光器单独建模。设备 ID 全局唯一。变体仍保留设备域，用于类型收窄及携带精确的域内身份。模型发布源键到目标键的映射，转换自动提供 `device_id`。相同实体的直接转换与经中间 sum type 的转换须产生相同的目标身份。IP 可跨设备重复，用于查找。

按 #7 的上游口径，`PonDevice` 的变体为 OLT 和 ONU。收窄到 ONU 后可沿台账发布的关系查询父 OLT。知识发现从变体声明定位角色，再沿已发布的关系寻找路径。KPI 通过其所属 ONU 获取归属。

## 转换声明与结果形状

每条声明以源数据集及目标 sum type 为键，包含目标变体、源身份键、目标身份构造和公共字段映射。字段映射以目标列名为键，可引用源成员或调用已发布的有类型转换。以 PON 为例，`pon_name` 映射为 `name`，`pon_id` 经过声明的身份构造后映射为 `device_id`，`variant` 由模型按转换声明生成。两个分支都须满足同一份目标契约。

用于去重的 `DeviceById` 是目标身份。变体判别符单独保留，使同一实体经不同合法转换路径仍能取得同一目标身份。网络设备、PON 设备等域内分类通过变体收窄访问。首版验证公共投影和身份列，下钻时使用收窄后的类型及模型发布的关系。

以下示意 C5-001 的组合方式，具体引用路径由语言实现确定。

```dari
data result = query_remote! {
    let servers = from(ic::SERVER_DEVICE).as!(s)
        |> filter(s.server_ip_address == address)
        |> cast_as(ic::DeviceBase);
    let storage = from(ic::STORAGE_DEVICE).as!(t)
        |> filter(t.storage_ip_address == address)
        |> cast_as(ic::DeviceBase);
    let devices = servers |> union_all(storage);
    devices |> count_distinct(devices.device_id)
};
```

## Dari 与模型边界

首版在远端查询块验证 `cast_as`。算子接受一个模型发布的目标类型，并由模型判断当前关系计划是否仍具备源身份。自动补身份列须基于行粒度证明，即使显式投影尚未选出身份列。若当前粒度无法唯一确定设备，例如按站点汇总，检查时拒绝转换。应用映射前的筛选及连接保持原语义。

模型负责将公共字段、变体和身份降为可传输的列，首版优先验证标量载体到 sum type 的解码契约。跨设备域的 `union_all` 先检查每个分支是否转换到同一目标，再逐列检查投影 Schema。同一设备数据集的分支可以沿用源契约。检查回执包含该转换步骤。运行执行已检查的模板。普通 `union_all` 的 Schema 不匹配诊断应标明分支、冲突列及两侧业务类型。

## 验收

- C5-007 或 C5-001 的各设备域独立筛选后转换并在远端合并。同 IP 的不同设备均保留，合并后可按设备身份计数
- C4-046 从 ONU 收窄后的身份沿关系查询父 OLT。ONU 直接转到 DeviceBase 和经 PonDevice 转到 DeviceBase 得到同一身份
- 检查拒绝未授权转换、缺少字段映射、需要非空列却可能返回空值，以及无法唯一确定设备身份的输入
- 首轮以 IC SQLite 验证查询与执行链路，随后核对 PostgreSQL 与 UQL 的降低和能力诊断

[dataseer-ic #6](https://github.com/hh9527/dataseer-ic/issues/6) · [dataseer-ic #7](https://github.com/hh9527/dataseer-ic/issues/7)
