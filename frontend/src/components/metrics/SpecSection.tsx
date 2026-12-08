import { NO_LINKS, linkIndex } from '../../metricLinks'
import { useMetricStore, type Metric } from '../../metrics'
import { useOntology } from '../../ontology'
import { GrainChip, ObjectChip, TableChip } from '../ontology/Chips'

/** One labelled card of the definition. */
function Card({ label, wide, children }: { label: string; wide?: boolean; children: string }) {
  return (
    <div className={'spec-card' + (wide ? ' wide' : '')}>
      <div className="spec-card-label">{label}</div>
      <div className={'spec-card-value' + (children ? '' : ' muted')}>{children || '未填写'}</div>
    </div>
  )
}

/**
 * 业务口径, the top of the metric card: what it is, how it is computed, its unit, and where it sits in the knowledge
 * graph. The graph links follow the metric's saved SQL, so they fill in as the warehouse side is written.
 */
export default function SpecSection({ metric }: { metric: Metric }) {
  const links = linkIndex(useMetricStore(), useOntology()).byMetric.get(metric.id) ?? NO_LINKS
  const none = <span className="muted">—</span>
  return (
    <section className="msection mcard-zone spec-zone">
      <div className="sec-head">
        <h2>业务口径</h2>
        <span className="muted small">示例口径，这里只读</span>
      </div>
      <div className="spec-cards">
        <Card label="指标定义" wide>{metric.definition}</Card>
        <Card label="计算公式">{metric.formula}</Card>
        <Card label="单位">{metric.unit}</Card>
        {metric.remark && <Card label="备注" wide>{metric.remark}</Card>}
        <div className="spec-card wide">
          <div className="spec-card-label">知识图谱</div>
          <dl className="parts spec-links">
            <dt title="口径声明的业务对象，加上 SQL 读到的数仓表所属的对象">业务对象</dt>
            <dd>{links.objects.length ? links.objects.map((o) => <ObjectChip key={o.id} object={o} />) : none}</dd>
            <dt title={metric.kind === 'atomic' ? 'SQL 的 FROM 读的表' : '它用到的原子指标读的表'}>数仓表</dt>
            <dd>{links.tables.length ? links.tables.map((t) => <TableChip key={t.table.table} bound={t} />)
              : <span className="muted">{metric.sql.trim() ? 'SQL 读的表不在知识图谱里' : '写好 SQL 后自动关联'}</span>}</dd>
            {metric.kind === 'derived' && (
              <>
                <dt title="GROUP BY 里出现的粒度主键">统计粒度</dt>
                <dd>{links.grains.length ? links.grains.map((g) => <GrainChip key={g.id} object={g} />) : <span className="muted">不分组，或没有按主数据粒度分组</span>}</dd>
              </>
            )}
          </dl>
        </div>
      </div>
    </section>
  )
}
