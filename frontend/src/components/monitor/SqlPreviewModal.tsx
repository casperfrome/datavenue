import { Check, Code2, Copy, ExternalLink, Loader2, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { MonitorEngine, MonitorSqlPreview } from '../../api'
import { openSqlInDev } from '../../links'
import ModalBackdrop from '../ModalBackdrop'
import ModalDialog from '../ModalDialog'
import { EngineBadge } from './BiCharts'

export default function SqlPreviewModal({
  title,
  engine,
  summarySql,
  detailSql,
  extraSqls,
  onSwitchEngine,
  switchingEngine,
  onClose,
}: {
  title: string
  engine: MonitorEngine
  summarySql: string
  detailSql: string
  extraSqls?: Record<string, string>
  onSwitchEngine?: (next: MonitorEngine) => Promise<MonitorSqlPreview | null | void> | void
  switchingEngine?: boolean
  onClose: () => void
}) {
  const tabs: { key: string; label: string; sql: string }[] = [
    { key: 'summary', label: '汇总统计 SQL', sql: summarySql },
    { key: 'detail', label: '异常明细 SQL', sql: detailSql },
    ...Object.entries(extraSqls ?? {}).map(([k, sql]) => ({
      key: k,
      label: k === 'topInvalid' ? 'Top 异常值/编码分布 SQL' : k === 'byField' ? '按字段汇总 SQL' : k === 'byChar' ? '按字符类型汇总 SQL' : k,
      sql,
    })),
  ]
  const [tab, setTab] = useState('summary')
  const [copied, setCopied] = useState(false)
  const [openingDev, setOpeningDev] = useState(false)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const active = tabs.find((t) => t.key === tab) ?? tabs[0]

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(active.sql)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch { /* clipboard unavailable */ }
  }

  const openInDev = async () => {
    if (engine === 'spark_local' && onSwitchEngine) {
      setOpeningDev(true)
      try {
        const remote = await onSwitchEngine('guan_sql')
        if (!remote) return
        const sql = active.key === 'summary'
          ? remote.summarySql
          : active.key === 'detail'
            ? remote.detailSql
            : (remote.extraSqls?.[active.key] ?? remote.summarySql)
        openSqlInDev(sql, `${title} · ${active.label}`)
        onClose()
      } finally {
        setOpeningDev(false)
      }
      return
    }
    openSqlInDev(active.sql, `${title} · ${active.label}`)
    onClose()
  }

  return (
    <ModalBackdrop className="mon-modal-bg" onClose={onClose}>
      <ModalDialog className="mon-modal wide" aria-label={title}>
        <div className="mon-modal-head">
          <Code2 size={16} />
          <h3>{title}</h3>
          <EngineBadge engine={engine} />
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭"><X size={15} /></button>
        </div>
        <div className="mon-modal-body">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="seg" style={{ margin: 0 }}>
              {tabs.map((t) => (
                <button key={t.key} type="button" className={tab === t.key ? 'on' : ''} onClick={() => setTab(t.key)} style={{ padding: '0 10px' }}>
                  {t.label}
                </button>
              ))}
            </div>
            {onSwitchEngine && (
              <div className="seg" style={{ margin: 0, marginLeft: 'auto' }}>
                <button
                  type="button"
                  disabled={switchingEngine}
                  className={engine === 'spark_local' ? 'on' : ''}
                  onClick={() => onSwitchEngine('spark_local')}
                  style={{ padding: '0 10px', whiteSpace: 'nowrap', flex: 'none' }}
                >
                  Spark Local 方言
                </button>
                <button
                  type="button"
                  disabled={switchingEngine}
                  className={engine === 'guan_sql' ? 'on' : ''}
                  onClick={() => onSwitchEngine('guan_sql')}
                  style={{ padding: '0 10px', whiteSpace: 'nowrap', flex: 'none' }}
                >
                  观远服务端方言
                </button>
              </div>
            )}
          </div>
          {engine === 'spark_local' && (
            <div className="small muted">
              提示：Spark Local SQL 引用本机 <code>monitor_db.ds_*</code> 快照表；如需在「数据开发」页直接执行，可切换查看「观远服务端方言」后一键打开。
            </div>
          )}
          <pre className="mon-sql-pre stretch">{active.sql || '-- 暂无 SQL'}</pre>
        </div>
        <div className="mon-modal-foot">
          <button type="button" className="btn" onClick={() => { void copy() }}>
            {copied ? <Check size={13} /> : <Copy size={13} />}
            {copied ? '已复制' : '复制 SQL'}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={openingDev || switchingEngine}
            onClick={() => { void openInDev() }}
          >
            {openingDev ? <Loader2 size={13} className="spin" /> : <ExternalLink size={13} />}
            {engine === 'spark_local' && onSwitchEngine ? '以观远方言在数据开发打开' : '在数据开发打开'}
          </button>
          <button type="button" className="btn" onClick={onClose}>关闭</button>
        </div>
      </ModalDialog>
    </ModalBackdrop>
  )
}
