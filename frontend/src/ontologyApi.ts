/**
 * The interfaces that would let an AI client read the knowledge graph and the master data, each as an MCP tool with a
 * REST twin. Nothing here is served by the backend yet: `run` answers from the page's own state, so the console shows
 * what a real call would return for the ontology as it currently stands.
 */
import { linkIndex } from './metricLinks'
import { getMetricState, statusOf } from './metrics'
import {
  dimTable, domainName, findPath, grainsOf, keyProp, objectOf, relationsOf, tableColumns,
  type ObjectType, type OntologyState, type Relation, type Scope,
} from './ontology'

export const MCP_URL = 'http://127.0.0.1:8765/mcp/ontology'
export const REST_BASE = '/api/ontology/v1'

export interface ApiParam {
  name: string
  in: 'path' | 'query'
  type: string
  required?: boolean
  desc: string
  example: string
  /** Values to offer in the console, read from the current ontology. */
  options?: (s: OntologyState) => string[]
}

export interface ApiResult { status: number; body: unknown; summary: string }

export interface Endpoint {
  /** The MCP tool name. */
  id: string
  group: Exclude<Scope, 'all'>
  title: string
  method: 'GET'
  path: string
  desc: string
  params: ApiParam[]
  run: (s: OntologyState, args: Record<string, string>) => ApiResult
}

export const GROUP_LABEL: Record<Endpoint['group'], string> = { graph: '知识图谱', master: '主数据' }

const fail = (status: number, code: string, message: string): ApiResult => ({ status, body: { error: { code, message } }, summary: message })
const objectCodes = (s: OntologyState) => s.objects.map((o) => o.code)
const grainCodes = (s: OntologyState) => grainsOf(s).map((o) => o.code)
const noObject = (code: string) => fail(404, 'object_type_not_found', `对象类型 ${code} 不存在`)

const relationJson = (s: OntologyState, r: Relation) => ({
  name: r.name, from: objectOf(s, r.from)?.code, to: objectOf(s, r.to)?.code, cardinality: r.card, join: r.join || null,
})

const objectJson = (s: OntologyState, o: ObjectType, withData: boolean) => ({
  code: o.code,
  name: o.name,
  domain: domainName(s, o.domain),
  kind: o.kind,
  is_grain: o.grain,
  description: o.desc,
  properties: o.props.map((p) => ({
    code: p.code, name: p.name, type: p.type, ...(p.key && { is_key: true }), ...(p.options && { enum: p.options }), ...(withData && { field: p.field ?? null }),
  })),
  ...(withData && {
    tables: o.tables.map((t) => ({
      table: t.table, layer: t.layer, role: t.role,
      columns: tableColumns(o, t).map((c) => ({ name: c.name, type: c.type, comment: c.comment, ...(c.pk && { is_key: true }), ...(c.prop && { property: c.prop }) })),
    })),
  }),
})

/** A grain and its rows, or the error to answer with. */
function grainOf(s: OntologyState, code: string) {
  const o = s.objects.find((x) => x.code === code)
  if (!o) return { error: noObject(code) }
  if (!o.grain) return { error: fail(400, 'not_a_grain', `${o.name} 不是主数据粒度，可用粒度：${grainCodes(s).join('、')}`) }
  return { object: o, rows: s.records[o.id] ?? [] }
}

const GRAIN_PARAM: ApiParam = { name: 'grain', in: 'path', type: 'string', required: true, desc: '主数据粒度，即对象类型编码', example: 'spu', options: grainCodes }

export const ENDPOINTS: Endpoint[] = [
  {
    id: 'get_ontology_schema', group: 'graph', title: '读取模式层', method: 'GET', path: '/schema',
    desc: '返回全部对象类型和关系。AI 开始回答业务问题前先读它，弄清有哪些业务概念、彼此怎么关联。',
    params: [
      { name: 'domain', in: 'query', type: 'string', desc: '只返回某个业务域', example: '', options: (s) => s.domains.map((d) => d.name) },
      { name: 'include_data_layer', in: 'query', type: 'boolean', desc: '同时返回数仓表绑定和属性的字段映射', example: 'false', options: () => ['false', 'true'] },
    ],
    run(s, a) {
      const objects = s.objects.filter((o) => !a.domain || domainName(s, o.domain) === a.domain)
      if (a.domain && !objects.length) return fail(404, 'domain_not_found', `业务域 ${a.domain} 不存在或没有对象类型`)
      const ids = new Set(objects.map((o) => o.id))
      const relations = s.relations.filter((r) => ids.has(r.from) && ids.has(r.to))
      return {
        status: 200,
        summary: `${objects.length} 个对象类型，${relations.length} 条关系`,
        body: {
          domains: s.domains.map((d) => d.name),
          object_types: objects.map((o) => objectJson(s, o, a.include_data_layer === 'true')),
          relations: relations.map((r) => relationJson(s, r)),
        },
      }
    },
  },
  {
    id: 'search_objects', group: 'graph', title: '搜索业务概念', method: 'GET', path: '/search',
    desc: '按关键词在对象类型和属性里找业务概念，用来把用户说的词对到图谱上，比如「吊牌价」是哪个对象的哪个属性。',
    params: [{ name: 'q', in: 'query', type: 'string', required: true, desc: '关键词，匹配名称、编码和说明', example: '吊牌价' }],
    run(s, a) {
      const q = a.q.trim().toLowerCase()
      const has = (...xs: string[]) => xs.some((x) => x.toLowerCase().includes(q))
      const hits = s.objects.flatMap((o) => [
        ...(has(o.name, o.code, o.desc) ? [{ match: 'object_type', object_type: o.code, name: o.name, description: o.desc }] : []),
        ...o.props.filter((p) => has(p.name, p.code)).map((p) => ({ match: 'property', object_type: o.code, property: p.code, name: `${o.name}.${p.name}`, field: p.field ?? null })),
      ])
      return { status: 200, summary: `「${a.q}」命中 ${hits.length} 处`, body: { query: a.q, total: hits.length, hits } }
    },
  },
  {
    id: 'get_object_type', group: 'graph', title: '对象类型详情', method: 'GET', path: '/objects/{code}',
    desc: '一个对象类型的完整定义：属性、关系、数据层的表和字段，以及相关的指标。写 SQL 前用它确认字段在哪张表。',
    params: [{ name: 'code', in: 'path', type: 'string', required: true, desc: '对象类型编码', example: 'spu', options: objectCodes }],
    run(s, a) {
      const o = s.objects.find((x) => x.code === a.code)
      if (!o) return noObject(a.code)
      const relations = relationsOf(s, o.id).map((r) => relationJson(s, r))
      const metrics = (linkIndex(getMetricState(), s).byObject.get(o.id) ?? [])
        .map((m) => ({ name: m.name, code: m.code || null, kind: m.kind, status: statusOf(m), definition: m.definition }))
      return { status: 200, summary: `${o.code}，${o.props.length} 个属性，${metrics.length} 个相关指标`, body: { ...objectJson(s, o, true), relations, metrics } }
    },
  },
  {
    id: 'find_relation_path', group: 'graph', title: '查找关系路径', method: 'GET', path: '/path',
    desc: '两个对象类型之间最短的关系链，每一步带数据层的关联键。AI 用它推导跨表查询的 JOIN，比如销售怎么关联到款。',
    params: [
      { name: 'from', in: 'query', type: 'string', required: true, desc: '起点对象类型编码', example: 'sale', options: objectCodes },
      { name: 'to', in: 'query', type: 'string', required: true, desc: '终点对象类型编码', example: 'spu', options: objectCodes },
    ],
    run(s, a) {
      const from = s.objects.find((x) => x.code === a.from), to = s.objects.find((x) => x.code === a.to)
      if (!from) return noObject(a.from)
      if (!to) return noObject(a.to)
      const path = findPath(s, from.id, to.id)
      if (!path) return fail(404, 'no_path', `${from.name} 和 ${to.name} 之间没有关系路径`)
      return {
        status: 200,
        summary: `${from.code} → ${to.code}，${path.length} 步`,
        body: {
          from: from.code, to: to.code, hops: path.length,
          steps: path.map(({ relation: r, forward }) => ({
            from: objectOf(s, forward ? r.from : r.to)?.code, to: objectOf(s, forward ? r.to : r.from)?.code,
            relation: r.name, direction: forward ? 'forward' : 'reverse', cardinality: r.card, join: r.join || null,
          })),
        },
      }
    },
  },
  {
    id: 'list_master_data', group: 'master', title: '查询主数据', method: 'GET', path: '/master/{grain}',
    desc: '按粒度分页读取主数据，可按属性筛选和关键词搜索。',
    params: [
      GRAIN_PARAM,
      { name: 'filter', in: 'query', type: 'string', desc: '属性筛选，`属性编码=值`，多个用逗号分隔', example: 'season=冬,lifecycle=新品' },
      { name: 'q', in: 'query', type: 'string', desc: '关键词，匹配任意属性', example: '' },
      { name: 'limit', in: 'query', type: 'integer', desc: '最多返回多少条，默认 20', example: '5' },
    ],
    run(s, a) {
      const g = grainOf(s, a.grain)
      if (g.error) return g.error
      const conds = (a.filter ?? '').split(/[,，]/).map((x) => x.trim()).filter(Boolean).map((x) => x.split('=').map((y) => y.trim()))
      const bad = conds.find(([k, v]) => v == null || !g.object.props.some((p) => p.code === k))
      if (bad) return fail(400, 'bad_filter', `筛选条件 ${bad.join('=')} 无效：属性不存在或缺少取值`)
      const limit = a.limit ? Number(a.limit) : 20
      if (!Number.isInteger(limit) || limit < 1) return fail(400, 'bad_limit', 'limit 必须是正整数')
      const q = (a.q ?? '').trim().toLowerCase()
      const rows = g.rows.filter((r) => conds.every(([k, v]) => r[k] === v) && (!q || Object.values(r).some((v) => v.toLowerCase().includes(q))))
      return {
        status: 200,
        summary: `${g.object.code}，命中 ${rows.length} 条`,
        body: { grain: g.object.code, table: dimTable(g.object)?.table ?? null, total: rows.length, returned: Math.min(limit, rows.length), rows: rows.slice(0, limit) },
      }
    },
  },
  {
    id: 'get_master_record', group: 'master', title: '读取一条主数据', method: 'GET', path: '/master/{grain}/{key}',
    desc: '按主键读取一条主数据记录的全部属性。',
    params: [
      GRAIN_PARAM,
      { name: 'key', in: 'path', type: 'string', required: true, desc: '主键值，如款号', example: 'XB26W3005' },
    ],
    run(s, a) {
      const g = grainOf(s, a.grain)
      if (g.error) return g.error
      const key = keyProp(g.object)!
      const rec = g.rows.find((r) => r[key.code] === a.key)
      if (!rec) return fail(404, 'record_not_found', `${g.object.code} / ${a.key} 不存在`)
      return { status: 200, summary: `${g.object.code} / ${a.key}`, body: { grain: g.object.code, key: { [key.code]: a.key }, record: rec } }
    },
  },
  {
    id: 'resolve_entity', group: 'master', title: '名称解析为编码', method: 'GET', path: '/master/{grain}/resolve',
    desc: '把用户口头说的名称解析成主数据编码，按匹配程度排序。比如「白色羽绒服」对应哪个款号。',
    params: [
      GRAIN_PARAM,
      { name: 'text', in: 'query', type: 'string', required: true, desc: '自然语言里的叫法', example: '序白 羊毛大衣' },
      { name: 'top', in: 'query', type: 'integer', desc: '返回前几个候选，默认 3', example: '3' },
    ],
    run(s, a) {
      const g = grainOf(s, a.grain)
      if (g.error) return g.error
      const key = keyProp(g.object)!
      const name = g.object.props.find((p) => !p.key)
      // Words are matched whole; a run without spaces is also tried two characters at a time, which suits Chinese.
      const words = a.text.toLowerCase().split(/\s+/).filter(Boolean)
      const grams = words.flatMap((w) => (w.length > 2 ? Array.from({ length: w.length - 1 }, (_, i) => w.slice(i, i + 2)) : [w]))
      const tokens = [...new Set([...words, ...grams])]
      const scored = g.rows.map((r) => {
        const text = Object.values(r).join(' ').toLowerCase()
        return { r, score: tokens.filter((t) => text.includes(t)).length / tokens.length }
      }).filter((x) => x.score > 0).sort((x, y) => y.score - x.score)
      const top = Number(a.top) > 0 ? Math.floor(Number(a.top)) : 3
      const candidates = scored.slice(0, top).map(({ r, score }) => ({ [key.code]: r[key.code], name: name ? r[name.code] : null, score: Math.round(score * 100) / 100 }))
      const best = candidates[0]
      return {
        status: 200,
        summary: best ? `「${a.text}」→ ${best[key.code]}` : `「${a.text}」没有匹配`,
        body: { grain: g.object.code, text: a.text, matched: candidates.length > 0, candidates },
      }
    },
  },
]

export const endpointOf = (id: string | null | undefined) => ENDPOINTS.find((e) => e.id === id)

/** The REST request line for a call: path parameters filled in, the rest as a query string. */
export function requestUrl(e: Endpoint, args: Record<string, string>) {
  let path = e.path
  const query: string[] = []
  for (const p of e.params) {
    const v = (args[p.name] ?? '').trim()
    if (p.in === 'path') path = path.replace(`{${p.name}}`, encodeURIComponent(v) || `{${p.name}}`)
    else if (v) query.push(`${p.name}=${encodeURIComponent(v)}`)
  }
  return REST_BASE + path + (query.length ? '?' + query.join('&') : '')
}

/** Answers a call the way the service would: switched-off interfaces and missing required parameters are refused first. */
export function callEndpoint(s: OntologyState, e: Endpoint, args: Record<string, string>): ApiResult {
  if (s.disabled.includes(e.id)) return fail(403, 'endpoint_disabled', `接口 ${e.id} 已停用`)
  const clean = Object.fromEntries(e.params.map((p) => [p.name, (args[p.name] ?? '').trim()]))
  const missing = e.params.filter((p) => p.required && !clean[p.name])
  if (missing.length) return fail(400, 'missing_parameter', `缺少必填参数：${missing.map((p) => p.name).join('、')}`)
  return e.run(s, clean)
}
