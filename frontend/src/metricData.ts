/**
 * Sample metrics for an apparel merchandiser, written against the sample ontology: atomic metrics read the warehouse
 * tables the object types are bound to, derived metrics combine them. Two have no SQL yet and one was written for an
 * older definition, so every status shows.
 */
import type { MetricKind, Spec, Tech } from './metrics'

export interface SampleMetric extends Omit<Spec, 'row' | 'seq' | 'remark'> {
  kind: MetricKind
  remark?: string
  /** The warehouse side as shipped; absent for a metric that is still to be developed. */
  tech?: Partial<Tech>
  /** The definition the shipped SQL was written for, when the definition has moved on since. */
  basis?: Pick<Spec, 'definition' | 'formula'>
}

const atomic = (m: Omit<SampleMetric, 'kind'>): SampleMetric => ({ ...m, kind: 'atomic' })
const derived = (m: Omit<SampleMetric, 'kind'>): SampleMetric => ({ ...m, kind: 'derived' })

export const SAMPLE_METRICS: SampleMetric[] = [
  // 销售
  atomic({
    group: '销售', name: '销售数量', unit: '件', objects: ['sale'],
    definition: '零售成交的商品件数，退货冲减。', formula: '∑ 销售订单明细的销售数量',
    tech: { code: 'sale_qty', timeField: 'sale_date', devOwner: '王工', sql: 'SELECT SUM(qty) AS sale_qty\nFROM dwd_sale_order_detail' },
  }),
  atomic({
    group: '销售', name: '实销金额', unit: '元', objects: ['sale'],
    definition: '顾客实际支付的金额，已扣除折扣和优惠。', formula: '∑ 销售订单明细的实销金额',
    tech: { code: 'sale_amount', timeField: 'sale_date', devOwner: '王工', sql: 'SELECT SUM(amount) AS sale_amount\nFROM dwd_sale_order_detail' },
  }),
  atomic({
    group: '销售', name: '吊牌金额', unit: '元', objects: ['sale'],
    definition: '售出商品按吊牌价计算的金额，是折扣率的分母。', formula: '∑ 销售订单明细的吊牌金额',
    tech: { code: 'tag_amount', timeField: 'sale_date', devOwner: '王工', sql: 'SELECT SUM(tag_amount) AS tag_amount\nFROM dwd_sale_order_detail' },
  }),
  atomic({
    group: '销售', name: '动销款色数', unit: '个', objects: ['sale', 'skc'],
    definition: '统计周期内有销售的款色个数。', formula: '有销售的款色去重计数', remark: '去重计数，不同店铺、不同日期的结果不能相加。',
    tech: {
      code: 'sale_skc_cnt', timeField: 'sale_date', additivity: 'non', devOwner: '王工',
      sql: 'SELECT COUNT(DISTINCT skc_code) AS sale_skc_cnt\nFROM dwd_sale_order_detail',
    },
  }),
  derived({
    group: '销售', name: '折扣率', unit: '%', objects: ['sale'],
    definition: '实际成交价相对吊牌价的比例，越低说明让利越多。', formula: '实销金额 ÷ 吊牌金额',
    tech: { code: 'discount_rate', devOwner: '李工', sql: 'SELECT sale_amount / NULLIF(tag_amount, 0) AS discount_rate' },
  }),
  derived({
    group: '销售', name: '件单价', unit: '元', objects: ['sale'],
    definition: '平均每件商品的成交价。', formula: '实销金额 ÷ 销售数量',
    tech: { code: 'avg_unit_price', devOwner: '李工', sql: 'SELECT sale_amount / NULLIF(sale_qty, 0) AS avg_unit_price' },
  }),
  derived({
    group: '销售', name: '近 7 天销售数量', unit: '件', objects: ['sale', 'skc'],
    definition: '款色最近 7 天的销售件数，用来判断是否需要补货或调拨。', formula: '近 7 天的销售数量，按款色统计',
    tech: {
      code: 'sale_qty_7d', devOwner: '李工',
      sql: 'SELECT skc_code, sale_qty AS sale_qty_7d\nWHERE sale_date >= DATE_SUB(CURRENT_DATE, 7)\nGROUP BY skc_code',
    },
  }),

  // 库存
  atomic({
    group: '库存', name: '期末库存数量', unit: '件', objects: ['inventory'],
    definition: '统计周期最后一天，店铺和仓库的在库件数。', formula: '库存日快照的在库数量，取期末一天',
    remark: '跨日期不能相加：一周的库存是周日那天的快照，不是七天之和。',
    tech: {
      code: 'stock_qty', timeField: 'stat_date', additivity: 'semi', devOwner: '王工',
      sql: 'SELECT SUM(on_hand_qty) AS stock_qty\nFROM dwd_inventory_snapshot_1d',
    },
  }),
  atomic({
    group: '库存', name: '在途库存数量', unit: '件', objects: ['inventory'],
    definition: '已发出、还没有入库的件数，包括仓库发店铺和店间调拨。', formula: '库存日快照的在途数量，取期末一天',
  }),
  atomic({
    group: '库存', name: '有库存款色数', unit: '个', objects: ['inventory', 'skc'],
    definition: '期末有在库库存的款色个数，是动销率的分母。', formula: '在库数量大于 0 的款色去重计数',
    tech: {
      code: 'stock_skc_cnt', timeField: 'stat_date', additivity: 'semi', devOwner: '王工',
      sql: 'SELECT COUNT(DISTINCT skc_code) AS stock_skc_cnt\nFROM dwd_inventory_snapshot_1d\nWHERE on_hand_qty > 0',
    },
  }),
  atomic({
    group: '库存', name: '调拨数量', unit: '件', objects: ['transfer'],
    definition: '店铺之间调拨的件数，按调出记。', formula: '∑ 调拨明细的调拨数量',
    tech: { code: 'transfer_qty', timeField: 'transfer_date', devOwner: '王工', sql: 'SELECT SUM(qty) AS transfer_qty\nFROM dwd_transfer_detail' },
  }),
  derived({
    group: '库存', name: '库销比', unit: '', objects: ['inventory', 'sale', 'skc'],
    definition: '期末库存够卖多久：库存相对近 30 天销量的倍数。数值越大越滞销。', formula: '期末库存数量 ÷ 近 30 天销售数量',
    tech: {
      code: 'stock_sale_ratio', devOwner: '李工',
      sql: 'SELECT skc_code, stock_qty / NULLIF(sale_qty, 0) AS stock_sale_ratio\nWHERE sale_date >= DATE_SUB(CURRENT_DATE, 30)\nGROUP BY skc_code',
    },
  }),
  derived({
    group: '库存', name: '动销率', unit: '%', objects: ['inventory', 'sale'],
    definition: '有库存的款色里，近 7 天卖出过的占多少。', formula: '动销款色数 ÷ 有库存款色数',
    tech: {
      code: 'active_sale_rate', devOwner: '李工',
      sql: 'SELECT sale_skc_cnt / NULLIF(stock_skc_cnt, 0) AS active_sale_rate\nWHERE sale_date >= DATE_SUB(CURRENT_DATE, 7)',
    },
  }),
  derived({
    group: '库存', name: '库存周转天数', unit: '天', objects: ['inventory', 'sale'],
    definition: '按近 30 天的销售速度，期末库存还能卖多少天。', formula: '期末库存数量 ÷ 近 30 天日均销售数量',
  }),

  // 订货
  atomic({
    group: '订货', name: '订货数量', unit: '件', objects: ['buy_order'],
    definition: '向供应商下单的件数，首单和追单都算。', formula: '∑ 订货单明细的订货数量',
    tech: { code: 'buy_qty', timeField: 'order_date', devOwner: '王工', sql: 'SELECT SUM(qty) AS buy_qty\nFROM dwd_buy_order_detail' },
  }),
  atomic({
    group: '订货', name: '订货金额', unit: '元', objects: ['buy_order'],
    definition: '订货单的采购金额。', formula: '∑ 订货单明细的订货金额',
    tech: { code: 'buy_amount', timeField: 'order_date', devOwner: '王工', sql: 'SELECT SUM(amount) AS buy_amount\nFROM dwd_buy_order_detail' },
  }),
  derived({
    group: '订货', name: '售罄率', unit: '%', objects: ['spu', 'sale', 'buy_order'],
    definition: '一个款从上市到现在，订进来的货卖掉了多少。MD 判断追单还是清仓的核心指标。', formula: '累计销售数量 ÷ 累计订货数量',
    remark: '不限定统计周期，按款累计。',
    tech: { code: 'sell_through_rate', devOwner: '李工', sql: 'SELECT spu_code, sale_qty / NULLIF(buy_qty, 0) AS sell_through_rate\nGROUP BY spu_code' },
  }),

  // 企划
  atomic({
    group: '企划', name: 'OTB 金额', unit: '元', objects: ['merch_plan'],
    definition: '商品企划批准的采购预算（Open-To-Buy）。', formula: '∑ 商品企划的 OTB 金额',
    tech: { code: 'otb_amount', devOwner: '王工', sql: 'SELECT SUM(otb_amount) AS otb_amount\nFROM dwd_merch_plan' },
  }),
  derived({
    group: '企划', name: 'OTB 执行率', unit: '%', objects: ['merch_plan', 'buy_order'],
    definition: '采购预算已经用掉的比例，只算首单，追单另行审批。', formula: '首单订货金额 ÷ OTB 金额',
    basis: { definition: '采购预算已经用掉的比例。', formula: '订货金额 ÷ OTB 金额' },
    tech: { code: 'otb_use_rate', devOwner: '李工', sql: 'SELECT buy_amount / NULLIF(otb_amount, 0) AS otb_use_rate' },
  }),
]
