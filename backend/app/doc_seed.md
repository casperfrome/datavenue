> 这是一篇示例文档，演示「文档」页面支持的 Markdown 写法。可以点右上角「编辑」修改，也可以删除它。

## 背景

订单 DWB 把 ERP 与销售中台两套来源合成一张口径统一的订单表，供看板和指标直接使用。下游**按单据替换**，不要按行追加。

## 数仓分层

1. **ODS**：源表原样抽取，字段名和类型不改。
2. **DWB**：多来源选源合并，统一字段口径。
3. **DWS / ADS**：按主题汇总，直接给看板和指标使用。

## 主要字段口径

| 字段 | 含义 | 口径 |
| --- | --- | --- |
| `Order_ID` | 订单号 | ERP 原值；中台取 `trade_no` |
| `Order_Date` | 下单时间 | 精确到秒，Asia/Shanghai |
| `Order_Status` | 有效状态 | 中台 `trade_status = 0` 记为 1 |
| `data_source_system` | 来源系统 | `ERP` / `中台` |

## 选源规则

同一单号在多个渠道都存在时，按 零售 → 门店 → 分销 → ERP 的优先级保留一条：

```sql
SELECT *
FROM (
  SELECT o.*,
         ROW_NUMBER() OVER (PARTITION BY Order_ID ORDER BY src_priority, modify_time DESC) AS rn
  FROM order_union o
) t
WHERE rn = 1
```

## 注意事项

- 高优先级主单没有明细时，仍然压制 ERP，**不混补**低优先级商品行。
- 业务键为空时不拼造替代键。
- 数量按 `INT` 截断，源数据带小数的需要单独核对。

## 待办

- [x] 六张 DWB 表字段对齐
- [ ] 补充退货、换货口径
- [ ] 接入指标管理

---

更多说明见 [Markdown 语法](https://commonmark.org/help/)。
