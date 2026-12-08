import { IconButton } from './Tooltip'
import { Check, ChevronDown, ChevronRight, Copy, ExternalLink, Gauge } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, type EtlDetail, type EtlNode } from '../api'
import { monaco } from '../monaco'
import { NODE_TYPES, STATUS } from '../etlStatus'
import { useRequest } from '../requests'
import { navigateToPath, performanceUrl } from '../route'
import RequestStatus from './RequestStatus'

interface Props {
  dsId: string
  dataFlowId: string | null
  sourceSql: string | null
  onOpen: (dsId: string) => void
  onOpenSql: (sql: string, title: string) => void
}

const CRON_TYPES: Record<string, string> = { HOURLY: '每小时', DAILY: '每日', WEEKLY: '每周', MONTHLY: '每月' }

function schedule(e: EtlDetail['etl']) {
  if (e.triggerType === 'AFTER_REFRESH') return '输入数据集更新后触发'
  if (e.triggerType === 'MANUAL') return '手动执行'
  if (e.triggerType !== 'CRON' || !e.cron) return e.triggerType ?? '-'
  let time = ''
  try {
    const v = JSON.parse(e.cron.value ?? '{}')
    if (v.hours != null) time = ` ${String(v.hours).padStart(2, '0')}:${String(v.minute ?? 0).padStart(2, '0')}`
    else if (v.minute != null) time = ` 第 ${v.minute} 分`
  } catch { /* unknown cron format */ }
  return '定时 · ' + (CRON_TYPES[e.cron.cronType ?? ''] ?? e.cron.cronType ?? '') + time
}

const time = (s?: string | null) => s?.slice(0, 16) ?? '-'

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false)
  return (
    <IconButton className="icon-btn" label="复制" onClick={() => {
      navigator.clipboard.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1200) })
    }}>{done ? <Check size={13} /> : <Copy size={13} />}</IconButton>
  )
}

/** Read-only SQL with Monaco's tokenizer colors; long scripts start collapsed. */
function SqlBlock({ sql }: { sql: string }) {
  const [html, setHtml] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const long = sql.split('\n').length > 16
  useEffect(() => {
    let live = true
    monaco.editor.colorize(sql, 'sql', { tabSize: 2 }).then((h) => live && setHtml(h))
    return () => { live = false }
  }, [sql])
  return (
    <div className={'sql-block' + (long && !open ? ' clipped' : '')}>
      {html == null ? <pre>{sql}</pre> : <pre dangerouslySetInnerHTML={{ __html: html }} />}
      {long && <button className="sql-toggle link" onClick={() => setOpen(!open)}>{open ? '收起' : '展开全部'}</button>}
    </div>
  )
}

function Step({ n, i, onOpenSql }: { n: EtlNode; i: number; onOpenSql: Props['onOpenSql'] }) {
  const [raw, setRaw] = useState(false)
  const hasConfig = Object.keys(n.config).length > 0
  return (
    <div className="step">
      <div className="step-head">
        <span className="step-no">{i}</span>
        <span className={'step-type t-' + n.type}>{NODE_TYPES[n.type] ?? n.type}</span>
        <span className="step-name" title={n.name}>{n.name}</span>
        {n.fieldCount != null && <span className="muted small">{n.fieldCount} 列</span>}
        {n.sql && <>
          <CopyButton text={n.sql} />
          <IconButton className="icon-btn" label="在新标签打开" onClick={() => onOpenSql(n.sql!, n.name || 'ETL SQL')}>
            <ExternalLink size={13} />
          </IconButton>
        </>}
      </div>
      {n.sources.length > 0 && (
        <div className="step-inputs">
          {n.sources.map((s) => (
            <span key={s.id} className="tag" title={s.id}><b>{s.alias}</b> = {s.name}</span>
          ))}
        </div>
      )}
      {n.summary.map((s) => (
        <div key={s.label} className="step-summary">
          <span className="step-label">{s.label}</span>
          <ul>{s.items.map((x, k) => <li key={k}><code>{x}</code></li>)}</ul>
        </div>
      ))}
      {n.sql && <SqlBlock sql={n.sql} />}
      {!n.sql && hasConfig && (
        <>
          <button className="link small step-raw" onClick={() => setRaw(!raw)}>
            {raw ? <ChevronDown size={12} /> : <ChevronRight size={12} />}原始配置
          </button>
          {raw && <pre className="raw">{JSON.stringify(n.config, null, 2)}</pre>}
        </>
      )}
    </div>
  )
}

export default function EtlView({ dsId, dataFlowId, sourceSql, onOpen, onOpenSql }: Props) {
  const req = useRequest<EtlDetail>(dataFlowId ? () => api.etl(dsId) : null, [dsId, dataFlowId])
  const data = req.data

  if (!dataFlowId) {
    return (
      <div className="etl">
        <div className="etl-section">
          <div className="etl-title">取数 SQL<span className="grow" />{sourceSql && <CopyButton text={sourceSql} />}</div>
          {sourceSql ? <SqlBlock sql={sourceSql} /> : <div className="muted">该数据集不是 ETL 输出，也没有取数 SQL</div>}
        </div>
      </div>
    )
  }
  if (!data) return <RequestStatus req={req} label="读取 ETL" onRetry={req.retry} />

  const { etl } = data
  const inputs = data.nodes.filter((n) => n.type === 'INPUT_DATASET')
  const steps = data.nodes.filter((n) => n.type !== 'INPUT_DATASET' && n.type !== 'OUTPUT_DATASET')
  const [statusText, statusCls] = STATUS[etl.lastExecution?.status ?? etl.status ?? ''] ?? [etl.status ?? '-', '']
  const rate = etl.executionCount ? `${etl.executionSuccessCount ?? 0} / ${etl.executionCount}` : '-'

  return (
    <div className="etl">
      <div className="etl-section">
        <div className="etl-title" title={etl.id}>
          {etl.name}
          {etl.draft && <span className="tag">草稿</span>}
          <span className="grow" />
          {etl.id && (
            <button
              type="button"
              className="btn"
              title="前往「性能分析」查看 Spark 执行计划与步骤性能占比"
              onClick={() => navigateToPath(performanceUrl(etl.id))}
            >
              <Gauge size={12} />性能分析
            </button>
          )}
        </div>
        <dl className="kv">
          {etl.dirPath && <><dt>目录</dt><dd>{etl.dirPath}</dd></>}
          <dt>调度</dt><dd>{schedule(etl)}</dd>
          <dt>最近执行</dt>
          <dd><span className={'status ' + statusCls}>{statusText}</span>
            {time(etl.lastExecution?.startTime)} → {time(etl.lastExecution?.endTime).slice(11) || '-'}</dd>
          <dt>成功 / 总次数</dt><dd>{rate}</dd>
          <dt>版本</dt><dd>v{etl.version ?? '-'} · 更新于 {time(etl.utime)}</dd>
          {etl.description && <><dt>描述</dt><dd>{etl.description}</dd></>}
        </dl>
      </div>

      <div className="etl-section">
        <div className="etl-title">输入数据集 <span className="muted small">{inputs.length}</span></div>
        {inputs.map((n) => (
          <div key={n.id} className="etl-row clickable" onClick={() => n.inputDsId && onOpen(n.inputDsId)} title={n.inputDsId ?? ''}>
            <span className="etl-row-name">{n.name}</span>
            {n.displayType && <span className="tag">{n.displayType}</span>}
          </div>
        ))}
      </div>

      <div className="etl-section">
        <div className="etl-title">加工步骤 <span className="muted small">{steps.length}</span></div>
        {steps.length === 0 && <div className="muted small">无加工节点，输入直接输出</div>}
        {steps.map((n, i) => <Step key={n.id} n={n} i={i + 1} onOpenSql={onOpenSql} />)}
        {data.otherNodeCount > 0 && (
          <div className="muted small">同一 ETL 中另有 {data.otherNodeCount} 个节点属于其他输出，未显示</div>
        )}
        {!data.scoped && <div className="muted small">未能定位本数据集的输出节点，已显示整个 ETL</div>}
      </div>

      <div className="etl-section">
        <div className="etl-title">输出数据集 <span className="muted small">{data.outputs.length}</span></div>
        {data.outputs.map((o) => (
          <div key={o.dsId} className={'etl-row' + (o.current ? ' current' : ' clickable')}
            onClick={() => !o.current && onOpen(o.dsId)}>
            <span className="etl-row-name">{o.name}</span>
            {o.current && <span className="tag">当前</span>}
          </div>
        ))}
      </div>
    </div>
  )
}
