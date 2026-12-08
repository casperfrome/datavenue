/** Sample ontology for an apparel merchandiser (MD): schema layer, warehouse bindings and SPU master data. Brands are made up. */
import type { ApiKey, CallLog, Cardinality, MasterRecord, ObjectType, OntologyState, Property, Relation, TableBinding, TableColumn } from './ontology'

type P = [code: string, name: string, type?: string, extra?: Partial<Property>]
const KEY = { key: true, required: true }

/** A table column that is not one of the object's properties. */
type C = [name: string, type: string, comment: string, extra?: Partial<TableColumn>]
type T = [table: string, layer: string, role: string, columns?: C[]]
const ETL: C = ['etl_time', 'TIMESTAMP', '入仓时间']
const STAT_DATE: C = ['stat_date', 'DATE', '统计日期', { pk: true }]
/** Keys a detail table carries redundantly, so a metric can be grouped by them without a join. */
const SKC: C = ['skc_code', 'STRING', '款色编码（冗余）']
const SPU: C = ['spu_code', 'STRING', '款号（冗余）']

/** An object type; properties map to the same-named column of its first table unless they say otherwise. */
function obj(code: string, name: string, domain: string, col: number, row: number, desc: string, props: P[], tables: T[],
  extra: Partial<ObjectType> = {}): ObjectType {
  const bound: TableBinding[] = tables.map(([table, layer, role, columns = []]) => ({
    table, layer, role, columns: [...columns, ETL].map(([n, type, comment, x]) => ({ name: n, type, comment, ...x })),
  }))
  return {
    id: code, code, name, domain, kind: 'entity', grain: false, desc, col, row, tables: bound,
    props: props.map(([c, n, type = 'STRING', x]) => ({ code: c, name: n, type, field: bound[0] && `${bound[0].table}.${c}`, ...x })),
    ...extra,
  }
}

const GRAIN = { grain: true }
const EVENT = { kind: 'event' as const }

function objects(): ObjectType[] {
  return [
    // 左列：企划、采购，以及款的各种归属
    obj('merch_plan', '商品企划', 'plan', 0, 0, '按季节 × 品类制定的 OTB（Open-To-Buy）计划：买多少钱、多少款、每款多深。', [
      ['plan_id', '企划编号', 'STRING', KEY], ['season_code', '季节'], ['category_code', '品类'], ['otb_amount', 'OTB 金额', 'DECIMAL'],
      ['spu_width', '宽度（款数）', 'INT'], ['depth', '深度（单款件数）', 'INT'], ['target_sell_through', '目标售罄率', 'DECIMAL'],
    ], [['dwd_merch_plan', 'DWD', '商品企划明细']]),
    obj('category', '品类', 'goods', 0, 1, '商品的分类树，分大类、中类、小类三级；企划和分析都按它切分。', [
      ['category_code', '品类编码', 'STRING', KEY], ['category_name', '品类名称', 'STRING', { required: true }],
      ['level', '层级', 'STRING', { options: ['大类', '中类', '小类'] }], ['parent_code', '上级品类'],
    ], [['dim_category', 'DIM', '品类维表']]),
    obj('season', '季节', 'goods', 0, 2, '商品年份季节，如 2026 夏；企划、订货、上市都以它为周期。', [
      ['season_code', '季节编码', 'STRING', KEY], ['year', '年份', 'INT'], ['season_name', '季节', 'STRING', { options: ['春', '夏', '秋', '冬'] }],
      ['start_date', '开始日期', 'DATE'], ['end_date', '结束日期', 'DATE'],
    ], [['dim_season', 'DIM', '季节维表']]),
    obj('brand', '品牌', 'goods', 0, 3, '公司旗下品牌，各有独立的客群定位和价格带。', [
      ['brand_code', '品牌编码', 'STRING', KEY], ['brand_name', '品牌名称', 'STRING', { required: true }], ['positioning', '品牌定位'],
    ], [['dim_brand', 'DIM', '品牌维表']]),
    obj('supplier', '供应商', 'plan', 0, 4, '成衣加工厂或面料供应商；交期和起订量直接决定能不能追单。', [
      ['supplier_code', '供应商编码', 'STRING', KEY], ['supplier_name', '供应商名称', 'STRING', { required: true }], ['origin', '产地'],
      ['lead_time_days', '交期（天）', 'INT'], ['moq', '起订量', 'INT'], ['grade', '合作等级', 'STRING', { options: ['A', 'B', 'C'] }],
    ], [['dim_supplier', 'DIM', '供应商维表']], GRAIN),
    obj('buy_order', '订货单', 'plan', 0, 5.25, '向供应商下的首单或追单，订到款色。', [
      ['order_no', '订货单号', 'STRING', KEY], ['skc_code', '款色'], ['supplier_code', '供应商'], ['plan_id', '所属企划'],
      ['order_type', '订单类型', 'STRING', { options: ['首单', '追单'] }], ['qty', '订货数量', 'INT'], ['amount', '订货金额', 'DECIMAL'],
      ['order_date', '下单日期', 'DATE'], ['delivery_date', '交货日期', 'DATE'],
    ], [['dwd_buy_order_detail', 'DWD', '订货单明细', [SPU]]], EVENT),
    obj('color', '颜色', 'goods', 0, 6.5, '标准色卡，归到色系上做色彩结构分析。', [
      ['color_code', '颜色编码', 'STRING', KEY], ['color_name', '颜色名称', 'STRING', { required: true }], ['color_family', '色系'],
    ], [['dim_color', 'DIM', '颜色维表']]),
    obj('size', '尺码', 'goods', 0, 7.75, '尺码及所属尺码组，用于配码和断码分析。', [
      ['size_code', '尺码编码', 'STRING', KEY], ['size_name', '尺码', 'STRING', { required: true }], ['size_group', '尺码组'], ['sort_no', '排序', 'INT'],
    ], [['dim_size', 'DIM', '尺码维表']]),

    // 中列：商品主干，款 → 款色 → 款色码
    obj('spu', 'SPU（款）', 'goods', 1, 2.5, '一个款式。MD 做企划、定价、调价和售罄分析的基本单位。', [
      ['spu_code', '款号', 'STRING', KEY], ['spu_name', '款名', 'STRING', { required: true }],
      ['brand', '品牌', 'STRING', { options: ['序白', '山屿'], field: 'dim_spu.brand_name' }],
      ['category_l1', '大类', 'STRING', { options: ['上装', '下装', '外套', '连衣裙', '配饰'], filter: true, field: 'dim_spu.category_l1_name' }],
      ['category_l2', '中类', 'STRING', { field: 'dim_spu.category_l2_name' }], ['category_l3', '小类', 'STRING', { field: 'dim_spu.category_l3_name' }],
      ['year', '年份', 'INT'], ['season', '季节', 'STRING', { options: ['春', '夏', '秋', '冬'], filter: true }],
      ['band', '波段', 'STRING', { field: 'dim_spu.band_name' }], ['series', '系列', 'STRING', { field: 'dim_spu.series_name' }],
      ['gender', '性别', 'STRING', { options: ['女', '男', '中性'] }], ['tag_price', '吊牌价', 'DECIMAL', { required: true }], ['fabric', '面料'],
      ['launch_date', '上市日期', 'DATE'], ['supplier', '供应商', 'STRING', { field: 'dim_spu.supplier_name' }],
      ['positioning', '商品定位', 'STRING', { options: ['形象款', '主推款', '基本款', '引流款'] }],
      ['lifecycle', '生命周期', 'STRING', { options: ['新品', '在售', '清仓', '下架'], filter: true }],
    ], [
      ['dim_spu', 'DIM', '款主数据维表', [
        ['brand_code', 'STRING', '品牌编码'], ['category_l3_code', 'STRING', '小类编码'], ['season_code', 'STRING', '季节编码'],
        ['band_code', 'STRING', '波段编码'], ['series_code', 'STRING', '系列编码'], ['supplier_code', 'STRING', '供应商编码'],
      ]],
      ['dws_spu_sale_1d', 'DWS', '款日销售汇总', [
        STAT_DATE, ['spu_code', 'STRING', '款号', { pk: true, prop: 'spu_code' }],
        ['sale_qty', 'INT', '销售数量', { metric: 'sale_qty' }], ['sale_amount', 'DECIMAL', '实销金额', { metric: 'sale_amount' }],
        ['tag_amount', 'DECIMAL', '吊牌金额', { metric: 'tag_amount' }], ['sale_store_cnt', 'INT', '动销店铺数'],
      ]],
      ['ads_spu_sell_through', 'ADS', '款售罄分析', [
        STAT_DATE, ['spu_code', 'STRING', '款号', { pk: true, prop: 'spu_code' }],
        ['cum_sale_qty', 'INT', '累计销售数量'], ['cum_buy_qty', 'INT', '累计订货数量'],
        ['sell_through_rate', 'DECIMAL', '售罄率', { metric: 'sell_through_rate' }], ['discount_rate', 'DECIMAL', '折扣率', { metric: 'discount_rate' }],
      ]],
    ], GRAIN),
    obj('skc', 'SKC（款色）', 'goods', 1, 5.25, '款 + 颜色。订货、调拨和陈列的基本单位。', [
      ['skc_code', '款色编码', 'STRING', KEY], ['spu_code', '款号', 'STRING', { required: true }], ['color_code', '颜色'],
      ['is_main_color', '是否主推色', 'BOOLEAN'], ['image_url', '款色图'],
    ], [
      ['dim_skc', 'DIM', '款色主数据维表'],
      ['dws_skc_stock_1d', 'DWS', '款色日库存汇总', [
        STAT_DATE, ['skc_code', 'STRING', '款色编码', { pk: true, prop: 'skc_code' }],
        ['stock_qty', 'INT', '期末库存数量', { metric: 'stock_qty' }], ['in_transit_qty', 'INT', '在途库存数量', { metric: 'in_transit_qty' }],
        ['stock_store_cnt', 'INT', '有库存店铺数'],
      ]],
    ], GRAIN),
    obj('sku', 'SKU（款色码）', 'goods', 1, 7.25, '款 + 颜色 + 尺码。销售和库存记账的最小单位。', [
      ['sku_code', 'SKU 编码', 'STRING', KEY], ['skc_code', '款色', 'STRING', { required: true }], ['size_code', '尺码'], ['barcode', '条码'],
    ], [['dim_sku', 'DIM', 'SKU 主数据维表']], GRAIN),

    // 右列：款的上市节奏，以及围绕商品发生的业务事件
    obj('band', '波段', 'goods', 2, 1.25, '一季内分批上市的批次，如夏一波、夏二波，控制上新节奏。', [
      ['band_code', '波段编码', 'STRING', KEY], ['band_name', '波段名称', 'STRING', { required: true }], ['season_code', '季节'], ['launch_date', '计划上市日期', 'DATE'],
    ], [['dim_band', 'DIM', '波段维表']]),
    obj('series', '系列', 'goods', 2, 2.5, '同一主题故事下的一组款，陈列和推广时成组出现。', [
      ['series_code', '系列编码', 'STRING', KEY], ['series_name', '系列名称', 'STRING', { required: true }], ['theme', '主题故事'],
    ], [['dim_series', 'DIM', '系列维表']]),
    obj('markdown', '调价', 'ops', 2, 3.75, '对一个款调整零售价，常见于促销和季末清仓。', [
      ['markdown_no', '调价单号', 'STRING', KEY], ['spu_code', '款号'], ['old_price', '原价', 'DECIMAL'], ['new_price', '现价', 'DECIMAL'],
      ['effective_date', '生效日期', 'DATE'], ['reason', '调价原因', 'STRING', { options: ['季末清仓', '活动促销', '竞品跟价'] }],
    ], [['dwd_price_adjust', 'DWD', '调价明细']], EVENT),
    obj('transfer', '调拨', 'ops', 2, 5, '把款色从卖得慢的店调到卖得快的店。', [
      ['transfer_no', '调拨单号', 'STRING', KEY], ['skc_code', '款色'], ['from_store', '调出店铺'], ['to_store', '调入店铺'], ['qty', '调拨数量', 'INT'],
      ['transfer_date', '调拨日期', 'DATE'], ['reason', '调拨原因'],
    ], [['dwd_transfer_detail', 'DWD', '调拨明细', [SPU]]], EVENT),
    obj('sale', '销售', 'ops', 2, 6.25, '一笔零售成交，记到 SKU 和店铺。', [
      ['order_no', '订单号', 'STRING', KEY], ['sku_code', 'SKU'], ['store_code', '店铺'], ['sale_date', '销售日期', 'DATE'], ['qty', '销售数量', 'INT'],
      ['amount', '实销金额', 'DECIMAL'], ['tag_amount', '吊牌金额', 'DECIMAL'],
    ], [
      ['dwd_sale_order_detail', 'DWD', '销售订单明细', [SKC, SPU, ['order_line_no', 'INT', '订单行号']]],
      ['dws_store_sku_sale_1d', 'DWS', '店铺 SKU 日销售汇总', [
        STAT_DATE, ['store_code', 'STRING', '店铺编码', { pk: true, prop: 'store_code' }], ['sku_code', 'STRING', 'SKU 编码', { pk: true, prop: 'sku_code' }],
        ['sale_qty', 'INT', '销售数量', { metric: 'sale_qty' }], ['sale_amount', 'DECIMAL', '实销金额', { metric: 'sale_amount' }],
      ]],
    ], EVENT),
    obj('inventory', '库存', 'ops', 2, 7.5, '每天各店、各仓每个 SKU 的在库和在途数量。', [
      ['stat_date', '统计日期', 'DATE', KEY], ['sku_code', 'SKU'], ['location_code', '店铺 / 仓库'], ['on_hand_qty', '在库数量', 'INT'], ['in_transit_qty', '在途数量', 'INT'],
    ], [['dwd_inventory_snapshot_1d', 'DWD', '库存日快照', [SKC, SPU, ['location_type', 'STRING', '库位类型：店铺 / 仓库']]]], EVENT),

    // 最右列：渠道
    obj('channel', '渠道', 'channel', 3, 4.25, '销售通路：直营、加盟、电商。', [
      ['channel_code', '渠道编码', 'STRING', KEY], ['channel_name', '渠道名称', 'STRING', { required: true }],
      ['channel_type', '渠道类型', 'STRING', { options: ['直营', '加盟', '电商'] }],
    ], [['dim_channel', 'DIM', '渠道维表']]),
    obj('store', '店铺', 'channel', 3, 5.5, '线下门店或线上店铺，是铺货、调拨和业绩考核的单位。', [
      ['store_code', '店铺编码', 'STRING', KEY], ['store_name', '店铺名称', 'STRING', { required: true }], ['channel_code', '渠道'], ['region_code', '区域'],
      ['store_level', '店铺等级', 'STRING', { options: ['A', 'B', 'C'] }], ['open_date', '开业日期', 'DATE'], ['area', '面积（㎡）', 'DECIMAL'],
    ], [['dim_store', 'DIM', '店铺主数据维表']], GRAIN),
    obj('region', '区域', 'channel', 3, 6.75, '大区、省、市三级行政与管理区域。', [
      ['region_code', '区域编码', 'STRING', KEY], ['region_name', '区域名称', 'STRING', { required: true }], ['level', '层级', 'STRING', { options: ['大区', '省', '市'] }],
    ], [['dim_region', 'DIM', '区域维表']]),
    obj('warehouse', '仓库', 'channel', 3, 8, '总仓和区域仓，向店铺配发货品。', [
      ['warehouse_code', '仓库编码', 'STRING', KEY], ['warehouse_name', '仓库名称', 'STRING', { required: true }],
      ['warehouse_type', '仓库类型', 'STRING', { options: ['总仓', '区域仓'] }], ['region_code', '区域'],
    ], [['dim_warehouse', 'DIM', '仓库维表']], GRAIN),
  ]
}

type R = [from: string, to: string, name: string, card: Cardinality, join: string, desc: string, via?: string]

function relations(): Relation[] {
  const rows: R[] = [
    ['spu', 'category', '归类于', 'N:1', 'dim_spu.category_l3_code = dim_category.category_code', '每个款挂在一个小类上，沿品类树上卷到中类、大类。', 'category_l3'],
    ['spu', 'season', '归属季节', 'N:1', 'dim_spu.season_code = dim_season.season_code', '款属于哪一年哪一季的货。', 'season'],
    ['spu', 'brand', '隶属', 'N:1', 'dim_spu.brand_code = dim_brand.brand_code', '款所属的品牌。', 'brand'],
    ['spu', 'supplier', '供货自', 'N:1', 'dim_spu.supplier_code = dim_supplier.supplier_code', '款的主供应商。', 'supplier'],
    ['spu', 'band', '上市于', 'N:1', 'dim_spu.band_code = dim_band.band_code', '款在哪个波段上市。', 'band'],
    ['spu', 'series', '属于系列', 'N:1', 'dim_spu.series_code = dim_series.series_code', '款所在的主题系列。', 'series'],
    ['skc', 'spu', '属于', 'N:1', 'dim_skc.spu_code = dim_spu.spu_code', '一个款下有多个款色。', 'spu_code'],
    ['skc', 'color', '使用颜色', 'N:1', 'dim_skc.color_code = dim_color.color_code', '款色对应的标准色。', 'color_code'],
    ['sku', 'skc', '属于', 'N:1', 'dim_sku.skc_code = dim_skc.skc_code', '一个款色下有多个尺码。', 'skc_code'],
    ['sku', 'size', '使用尺码', 'N:1', 'dim_sku.size_code = dim_size.size_code', 'SKU 对应的尺码。', 'size_code'],
    ['merch_plan', 'category', '规划品类', 'N:1', 'dwd_merch_plan.category_code = dim_category.category_code', '企划按品类拆分 OTB。', 'category_code'],
    ['merch_plan', 'season', '规划季节', 'N:1', 'dwd_merch_plan.season_code = dim_season.season_code', '企划针对的季节。', 'season_code'],
    ['buy_order', 'merch_plan', '执行企划', 'N:1', 'dwd_buy_order_detail.plan_id = dwd_merch_plan.plan_id', '订货占用对应企划的 OTB 额度。', 'plan_id'],
    ['buy_order', 'supplier', '下单给', 'N:1', 'dwd_buy_order_detail.supplier_code = dim_supplier.supplier_code', '订货单的承接供应商。', 'supplier_code'],
    ['buy_order', 'skc', '订购', 'N:1', 'dwd_buy_order_detail.skc_code = dim_skc.skc_code', '订货订到款色，再按配码比拆到尺码。', 'skc_code'],
    ['markdown', 'spu', '调价对象', 'N:1', 'dwd_price_adjust.spu_code = dim_spu.spu_code', '调价以款为单位执行。', 'spu_code'],
    ['transfer', 'skc', '调拨货品', 'N:1', 'dwd_transfer_detail.skc_code = dim_skc.skc_code', '调拨的款色。', 'skc_code'],
    ['transfer', 'store', '调出', 'N:1', 'dwd_transfer_detail.from_store = dim_store.store_code', '货品从哪家店调出。', 'from_store'],
    ['transfer', 'store', '调入', 'N:1', 'dwd_transfer_detail.to_store = dim_store.store_code', '货品调到哪家店。', 'to_store'],
    ['sale', 'sku', '售出', 'N:1', 'dwd_sale_order_detail.sku_code = dim_sku.sku_code', '成交的 SKU。', 'sku_code'],
    ['sale', 'store', '发生于', 'N:1', 'dwd_sale_order_detail.store_code = dim_store.store_code', '成交的店铺。', 'store_code'],
    ['inventory', 'sku', '库存货品', 'N:1', 'dwd_inventory_snapshot_1d.sku_code = dim_sku.sku_code', '库存记到 SKU。', 'sku_code'],
    ['inventory', 'store', '存于店铺', 'N:1', 'dwd_inventory_snapshot_1d.location_code = dim_store.store_code', '店铺库存。', 'location_code'],
    ['inventory', 'warehouse', '存于仓库', 'N:1', 'dwd_inventory_snapshot_1d.location_code = dim_warehouse.warehouse_code', '仓库库存。', 'location_code'],
    ['store', 'channel', '属于渠道', 'N:1', 'dim_store.channel_code = dim_channel.channel_code', '店铺所属的销售通路。', 'channel_code'],
    ['store', 'region', '位于', 'N:1', 'dim_store.region_code = dim_region.region_code', '店铺所在的区域。', 'region_code'],
    ['warehouse', 'region', '位于', 'N:1', 'dim_warehouse.region_code = dim_region.region_code', '仓库所在的区域。', 'region_code'],
  ]
  return rows.map(([from, to, name, card, join, desc, via], i) => ({ id: 'r' + (i + 1), from, to, name, card, join, desc, via }))
}

const SPU_COLUMNS = ['spu_code', 'spu_name', 'brand', 'category_l1', 'category_l2', 'category_l3', 'year', 'season', 'band', 'series', 'gender',
  'tag_price', 'fabric', 'launch_date', 'supplier', 'positioning', 'lifecycle']

/** A few cells are left empty on purpose, to show how missing values look. */
const SPU_ROWS = [
  ['XB26S1001', '亚麻混纺短袖衬衫', '序白', '上装', '衬衫', '短袖衬衫', '2026', '夏', '夏一波', '度假亚麻', '女', '399', '55% 亚麻 45% 棉', '2026-04-10', '华昇制衣', '主推款', '清仓'],
  ['XB26S1002', '冰丝圆领 T 恤', '序白', '上装', 'T恤', '短袖 T 恤', '2026', '夏', '夏一波', '基础通勤', '女', '169', '冰丝针织', '2026-04-10', '锦和针织', '基本款', '清仓'],
  ['XB26S1015', '碎花吊带连衣裙', '序白', '连衣裙', '连衣裙', '吊带裙', '2026', '夏', '夏二波', '度假亚麻', '女', '599', '雪纺', '2026-05-20', '华昇制衣', '形象款', '清仓'],
  ['XB26S1020', '高腰直筒牛仔短裤', '序白', '下装', '牛仔', '牛仔短裤', '2026', '夏', '夏二波', '基础通勤', '女', '259', '棉弹牛仔', '2026-05-20', '新塘牛仔', '引流款', '下架'],
  ['XB26A2003', '垂感休闲西装外套', '序白', '外套', '西装', '休闲西装', '2026', '秋', '秋一波', '新通勤', '女', '799', '聚酯纤维混纺', '2026-08-15', '华昇制衣', '主推款', '在售'],
  ['XB26A2008', '圆领羊毛针织开衫', '序白', '上装', '针织衫', '开衫', '2026', '秋', '秋一波', '新通勤', '女', '499', '30% 羊毛混纺', '2026-08-15', '锦和针织', '主推款', '在售'],
  ['XB26A2016', '高腰阔腿西裤', '序白', '下装', '休闲裤', '阔腿裤', '2026', '秋', '秋二波', '新通勤', '女', '399', '垂感西装料', '2026-09-10', '华昇制衣', '基本款', '在售'],
  ['XB26A2021', '法式长袖衬衫', '序白', '上装', '衬衫', '长袖衬衫', '2026', '秋', '秋二波', '', '女', '359', '天丝', '2026-09-10', '华昇制衣', '基本款', '在售'],
  ['XB26W3002', '双面呢中长大衣', '序白', '外套', '大衣', '双面呢大衣', '2026', '冬', '冬一波', '暖冬羊毛', '女', '1899', '100% 羊毛', '2026-10-20', '恒远毛纺', '形象款', '新品'],
  ['XB26W3005', '白鹅绒短款羽绒服', '序白', '外套', '羽绒服', '短款羽绒服', '2026', '冬', '冬一波', '暖冬羊毛', '女', '1299', '90% 白鹅绒', '2026-10-20', '雪域羽绒', '主推款', '新品'],
  ['XB26W3011', '半高领打底针织衫', '序白', '上装', '针织衫', '套头衫', '2026', '冬', '冬一波', '基础通勤', '女', '299', '', '2026-10-20', '锦和针织', '基本款', '新品'],
  ['SY26A5001', '三合一冲锋衣', '山屿', '外套', '户外外套', '冲锋衣', '2026', '秋', '秋一波', '山系机能', '中性', '1099', '防水透湿面料', '2026-08-25', '拓野户外', '主推款', '在售'],
  ['SY26A5007', '抓绒立领卫衣', '山屿', '上装', '卫衣', '立领卫衣', '2026', '秋', '秋二波', '山系机能', '中性', '399', '摇粒绒', '2026-09-15', '拓野户外', '基本款', '在售'],
  ['SY26W6003', '工装束脚加绒长裤', '山屿', '下装', '休闲裤', '工装裤', '2026', '冬', '冬一波', '山系机能', '男', '', '加绒斜纹棉', '', '拓野户外', '基本款', '新品'],
]

const spuRecords = (): MasterRecord[] => SPU_ROWS.map((row) => Object.fromEntries(SPU_COLUMNS.map((c, i) => [c, row[i]])))

function keys(): ApiKey[] {
  return [
    { id: 'k1', name: 'Claude 桌面端', masked: 'gdw_demo_7f3a…c91e', scope: 'all', createdAt: '2026-10-28T10:12:00+08:00', lastUsed: '2026-11-10T09:41:00+08:00', revoked: false },
    { id: 'k2', name: '观远 ChatBI 问数', masked: 'gdw_demo_02bd…5a40', scope: 'graph', createdAt: '2026-11-03T16:30:00+08:00', lastUsed: '2026-11-09T18:05:00+08:00', revoked: false },
    { id: 'k3', name: '补货建议 Agent（旧）', masked: 'gdw_demo_e19c…77d2', scope: 'master', createdAt: '2026-09-15T11:00:00+08:00', lastUsed: '2026-10-02T08:20:00+08:00', revoked: true },
  ]
}

function logs(): CallLog[] {
  return [
    { id: 'l1', at: '2026-11-10T09:41:12+08:00', caller: 'Claude 桌面端', endpoint: 'find_relation_path', status: 200, ms: 148, summary: 'sale → spu，3 步' },
    { id: 'l2', at: '2026-11-10T09:41:03+08:00', caller: 'Claude 桌面端', endpoint: 'resolve_entity', status: 200, ms: 96, summary: '「白色羽绒服」→ XB26W3005' },
    { id: 'l3', at: '2026-11-10T09:40:55+08:00', caller: 'Claude 桌面端', endpoint: 'get_ontology_schema', status: 200, ms: 231, summary: '21 个对象类型，27 条关系' },
    { id: 'l4', at: '2026-11-09T18:05:40+08:00', caller: '观远 ChatBI 问数', endpoint: 'list_master_data', status: 403, ms: 12, summary: '凭证权限范围不含主数据' },
    { id: 'l5', at: '2026-11-09T18:05:31+08:00', caller: '观远 ChatBI 问数', endpoint: 'get_object_type', status: 200, ms: 74, summary: 'spu，17 个属性' },
    { id: 'l6', at: '2026-11-09T14:22:08+08:00', caller: 'Claude 桌面端', endpoint: 'get_master_record', status: 404, ms: 41, summary: 'spu / XB26W9999 不存在' },
  ]
}

/** A fresh copy of the sample, so resetting never shares objects with an edited state. */
export function sampleState(): OntologyState {
  return {
    domains: [{ id: 'goods', name: '商品' }, { id: 'plan', name: '企划采购' }, { id: 'ops', name: '运营' }, { id: 'channel', name: '渠道' }],
    objects: objects(),
    relations: relations(),
    records: { spu: spuRecords() },
    syncedAt: '2026-11-10T06:30:00+08:00',
    disabled: [],
    keys: keys(),
    logs: logs(),
  }
}
