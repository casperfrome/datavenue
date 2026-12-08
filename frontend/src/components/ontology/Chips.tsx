import { Sigma, SquareFunction, Table2 } from 'lucide-react'
import { openInOntology, openMetric } from '../../links'
import type { BoundTable } from '../../metricLinks'
import { KIND_LABEL, statusOf, type Metric } from '../../metrics'
import { layerClass } from '../../models'
import type { ObjectType } from '../../ontology'
import { StatusDot } from '../metrics/Status'

/** An object type; opens it on the knowledge graph. */
export function ObjectChip({ object: o }: { object: ObjectType }) {
  return (
    <button className="link-chip" title={`在知识图谱中查看「${o.name}」\n${o.desc}`} onClick={() => openInOntology({ object: o.id })}>
      <span className={'onto-dot dom-' + o.domain} />{o.name}
    </button>
  )
}

/** A warehouse table; opens its object type on the graph, down to the table's columns. */
export function TableChip({ bound: { object: o, table: t } }: { bound: BoundTable }) {
  return (
    <button className="link-chip" title={`${t.role}，绑定在「${o.name}」上\n在知识图谱中查看它的字段`}
      onClick={() => openInOntology({ object: o.id, dataLayer: true })}>
      <span className={'ltag ' + layerClass(t.layer)}>{t.layer}</span><code>{t.table}</code>
    </button>
  )
}

/** A grain; opens its master data. */
export function GrainChip({ object: o }: { object: ObjectType }) {
  return (
    <button className="link-chip strong" title={`统计粒度是「${o.name}」，查看它的主数据`} onClick={() => openInOntology({ grain: o.id })}>
      <Table2 size={12} />{o.name}
    </button>
  )
}

/** A metric; opens it in metric management. `note` says how it relates to where the chip is shown. */
export function MetricChip({ metric: m, note }: { metric: Metric; note?: string }) {
  const Icon = m.kind === 'atomic' ? Sigma : SquareFunction
  return (
    <button className="link-chip" title={`${KIND_LABEL[m.kind]}「${m.name}」${m.code ? ` ${m.code}` : ''}\n${m.definition}\n在指标管理中打开`}
      onClick={() => openMetric(m.id)}>
      <StatusDot status={statusOf(m)} /><Icon size={12} className={'icon-' + m.kind} />{m.name}{note && <span className="muted">{note}</span>}
    </button>
  )
}
