import { Database, Edit3, HardDriveDownload, KeyRound, Loader2, Plus, RefreshCw, Table2, Trash2, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api, errorText, type Column, type DatasetHit, type MonitorTable } from '../../api'
import DatasetPicker from '../DatasetPicker'
import ModalBackdrop from '../ModalBackdrop'
import ModalDialog from '../ModalDialog'
import { formatTime } from './BiCharts'
import SparkWhereEditor from './SparkWhereEditor'

const FEISHU_LIKE = new Set(['FEISHU_SPREADSHEET', 'EXCEL', 'GUAN_FORM', 'CSV'])

export default function MonitoredTablesView({
  tables,
  onChanged,
  onBusyChange,
}: {
  tables: MonitorTable[]
  onChanged: () => Promise<void> | void
  onBusyChange?: (busyCount: number) => void
}) {
  const [editing, setEditing] = useState<MonitorTable | 'new' | null>(null)
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set())
  const busyRef = useRef<Set<string>>(new Set())
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  useEffect(() => {
    onBusyChange?.(busyKeys.size)
  }, [busyKeys.size, onBusyChange])

  const runBusy = async (key: string, fn: () => Promise<void>) => {
    if (busyRef.current.has(key)) return
    busyRef.current.add(key)
    setBusyKeys((cur) => {
      const next = new Set(cur)
      next.add(key)
      return next
    })
    try {
      await fn()
    } finally {
      busyRef.current.delete(key)
      setBusyKeys((cur) => {
        if (!cur.has(key)) return cur
        const next = new Set(cur)
        next.delete(key)
        return next
      })
    }
  }

  const refreshSchema = async (t: MonitorTable) => {
    await runBusy(`schema:${t.id}`, async () => {
      setNotice(null)
      try {
        await api.refreshMonitorTableSchema(t.id)
        await onChanged()
        setNotice({ ok: true, text: `已刷新「${t.datasetName}」字段结构` })
      } catch (e) {
        setNotice({ ok: false, text: errorText(e) })
      }
    })
  }

  const syncSnap = async (t: MonitorTable) => {
    await runBusy(`snap:${t.id}`, async () => {
      setNotice(null)
      try {
        const res = await api.syncMonitorTableSnapshot(t.id, true)
        await onChanged()
        const act = res.snapshot?.action === 'reused' ? '已复用' : '已更新'
        setNotice({ ok: true, text: `「${t.datasetName}」本地 Spark 快照${act}（${Number(res.snapshot?.rowCount ?? 0).toLocaleString()} 行）` })
      } catch (e) {
        setNotice({ ok: false, text: errorText(e) })
      }
    })
  }

  const remove = async (t: MonitorTable) => {
    const groupCnt = t.groupCount ?? 0
    const refs: string[] = []
    if (t.ruleCount > 0) refs.push(`${t.ruleCount} 条独立规则`)
    if (groupCnt > 0) refs.push(`${groupCnt} 个监控组`)
    const hasRefs = refs.length > 0
    const msg = hasRefs
      ? `被监控表「${t.datasetName}」已被 ${refs.join('、')} 引用，删除将一并移除关联配置，确定继续？`
      : `确定将「${t.datasetName}」从被监控表中移除？`
    if (!window.confirm(msg)) return
    await runBusy(`del:${t.id}`, async () => {
      setNotice(null)
      try {
        await api.deleteMonitorTable(t.id, hasRefs)
        await onChanged()
        setNotice({ ok: true, text: `已移除「${t.datasetName}」` })
      } catch (e) {
        setNotice({ ok: false, text: errorText(e) })
      }
    })
  }

  return (
    <>
      <div className="mon-head">
        <div className="mon-head-title">
          <h1><Table2 size={18} />被监控表管理</h1>
          <span className="mon-head-sub">
            集中维护全部待监控数据集及其主键（支持单字段或联合主键）、全空行清洗与公共过滤条件，复用于所有六大监控模块。
          </span>
        </div>
        <div className="mon-actions">
          <button type="button" className="btn primary" onClick={() => setEditing('new')}>
            <Plus size={14} />添加被监控表
          </button>
        </div>
      </div>

      {notice && (
        <div className={notice.ok ? 'mon-inline-ok' : 'mon-inline-err'} role={notice.ok ? 'status' : 'alert'}>
          {notice.text}
        </div>
      )}

      {tables.length === 0 ? (
        <div className="mon-empty">
          <Table2 size={24} />
          <div>还没有配置被监控表</div>
          <div className="small">先在这里添加观远数据集并指定主键，后续五个监控模块即可直接复用。</div>
          <button type="button" className="btn primary" onClick={() => setEditing('new')}>
            <Plus size={14} />添加第一张被监控表
          </button>
        </div>
      ) : (
        <div className="mon-table-wrap">
          <table className="mon-table">
            <thead>
              <tr>
                <th>被监控表（观远数据集）</th>
                <th>主键字段</th>
                <th>清洗与过滤</th>
                <th>字段 / 规则数</th>
                <th>本机 Spark 快照 (monitor_db)</th>
                <th style={{ width: 230 }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {tables.map((t) => (
                <tr key={t.id}>
                  <td>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                      <Database size={13} className="icon-ds" />
                      <span>{t.datasetName}</span>
                    </div>
                    <div className="small muted" style={{ marginTop: 2 }}>
                      {t.dirPath || '/'} {t.displayType ? `· ${t.displayType}` : ''}
                    </div>
                    {t.description && <div className="small muted">{t.description}</div>}
                  </td>
                  <td>
                    {t.primaryKeys.length === 0 ? (
                      <span className="tag" style={{ background: '#fef3c7', color: '#92400e' }}>未配置主键</span>
                    ) : (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                        {t.primaryKeys.map((k, idx) => (
                          <span key={k} className="tag" style={{ background: '#eff6ff', color: '#1d4ed8', fontFamily: 'var(--mono)' }}>
                            <KeyRound size={10} style={{ marginRight: 3, verticalAlign: '-1px' }} />
                            {t.primaryKeys.length > 1 ? `${idx + 1}. ` : ''}{k}
                          </span>
                        ))}
                      </div>
                    )}
                  </td>
                  <td>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                      <span className="small">
                        {t.ignoreBlankRows ? '✓ 自动忽略全空行' : '保留原表全部行'}
                      </span>
                      {t.filterSql && (
                        <code className="small" style={{ color: '#475569', background: 'var(--bg-2)', padding: '1px 5px', borderRadius: 3 }}>
                          WHERE {t.filterSql}
                        </code>
                      )}
                    </div>
                  </td>
                  <td className="num">
                    <div>{t.columns.length} 字段</div>
                    <div className="small muted">
                      {t.ruleCount} 规则{(t.groupCount ?? 0) > 0 ? ` · ${t.groupCount} 监控组` : ''}
                    </div>
                  </td>
                  <td>
                    {t.snapshot ? (
                      <div className="small">
                        <div><code>{t.snapshot.sparkTable}</code></div>
                        <div className="muted num">
                          {t.snapshot.rowCount.toLocaleString()} 行 · {formatTime(t.snapshot.syncedAt).slice(5, 16)}
                        </div>
                      </div>
                    ) : (
                      <span className="small muted">尚未同步（首次运行时自动拉取）</span>
                    )}
                  </td>
                  <td>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                      <button type="button" className="btn" onClick={() => setEditing(t)}>
                        <Edit3 size={12} />编辑
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={busyKeys.has(`schema:${t.id}`)}
                        onClick={() => { void refreshSchema(t) }}
                        title="从观远重新拉取最新字段列表"
                      >
                        {busyKeys.has(`schema:${t.id}`) ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
                        字段
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={busyKeys.has(`snap:${t.id}`)}
                        onClick={() => { void syncSnap(t) }}
                        title="强制从观远同步最新数据到本机 monitor_db"
                      >
                        {busyKeys.has(`snap:${t.id}`) ? <Loader2 size={12} className="spin" /> : <HardDriveDownload size={12} />}
                        刷新快照
                      </button>
                      <button
                        type="button"
                        className="btn mon-btn-danger"
                        disabled={busyKeys.has(`del:${t.id}`)}
                        onClick={() => { void remove(t) }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {editing && (
        <TableFormModal
          initial={editing === 'new' ? null : editing}
          onSaved={async () => {
            setEditing(null)
            await onChanged()
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  )
}

function TableFormModal({
  initial,
  onSaved,
  onClose,
}: {
  initial: MonitorTable | null
  onSaved: () => Promise<void>
  onClose: () => void
}) {
  const [datasetId, setDatasetId] = useState(initial?.datasetId ?? '')
  const [datasetName, setDatasetName] = useState(initial?.datasetName ?? '')
  const [displayType, setDisplayType] = useState(initial?.displayType ?? '')
  const [columns, setColumns] = useState<Column[]>(initial?.columns ?? [])
  const [primaryKeys, setPrimaryKeys] = useState<string[]>(initial?.primaryKeys ?? [])
  const [ignoreBlankRows, setIgnoreBlankRows] = useState<boolean>(initial?.ignoreBlankRows ?? true)
  const [filterSql, setFilterSql] = useState(initial?.filterSql ?? '')
  const [description, setDescription] = useState(initial?.description ?? '')
  const [picking, setPicking] = useState(false)
  const [loadingCols, setLoadingCols] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const pickSeqRef = useRef(0)

  const pickDataset = async (hit: DatasetHit) => {
    const seq = ++pickSeqRef.current
    setPicking(false)
    setDatasetId(hit.id)
    setDatasetName(hit.name)
    setDisplayType(hit.displayType ?? '')
    setPrimaryKeys([])
    setIgnoreBlankRows(FEISHU_LIKE.has((hit.displayType ?? '').toUpperCase()))
    setLoadingCols(true)
    setError(null)
    try {
      const detail = await api.dataset(hit.id)
      if (seq !== pickSeqRef.current) return
      setColumns(detail.columns)
      setDisplayType(detail.displayType ?? '')
      setIgnoreBlankRows(FEISHU_LIKE.has((detail.displayType ?? '').toUpperCase()))
    } catch (e) {
      if (seq !== pickSeqRef.current) return
      setError(`读取数据集字段失败：${errorText(e)}`)
      setColumns([])
    } finally {
      if (seq === pickSeqRef.current) setLoadingCols(false)
    }
  }

  const togglePk = (colName: string) => {
    setPrimaryKeys((prev) => (prev.includes(colName) ? prev.filter((k) => k !== colName) : [...prev, colName]))
  }

  const submit = async () => {
    if (!datasetId) {
      setError('请先选择一个观远数据集')
      return
    }
    setSaving(true)
    setError(null)
    try {
      if (initial) {
        await api.updateMonitorTable(initial.id, { primaryKeys, ignoreBlankRows, filterSql, description })
      } else {
        await api.createMonitorTable({ datasetId, primaryKeys, ignoreBlankRows, filterSql, description })
      }
      await onSaved()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <ModalBackdrop className="mon-modal-bg" onClose={onClose}>
        <ModalDialog className="mon-modal" aria-label={initial ? '编辑被监控表' : '添加被监控表'}>
          <div className="mon-modal-head">
            <Table2 size={16} />
            <h3>{initial ? `编辑被监控表 · ${initial.datasetName}` : '添加被监控表'}</h3>
            <button type="button" className="icon-btn" onClick={onClose}><X size={15} /></button>
          </div>
          <div className="mon-modal-body">
            {error && <div className="mon-inline-err">{error}</div>}

            <div className="mon-form-row">
              <label>观远数据集</label>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <input
                  type="text"
                  readOnly
                  value={datasetName ? `${datasetName} (${datasetId})` : ''}
                  placeholder="点击右侧按钮从观远目录检索数据集"
                />
                {!initial && (
                  <button type="button" className="btn primary" onClick={() => setPicking(true)}>
                    选择数据集
                  </button>
                )}
              </div>
              {displayType && <span className="small muted">数据源类型：{displayType}</span>}
            </div>

            <div className="mon-form-row">
              <label>表描述</label>
              <input
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="可选：说明该表的业务含义、粒度、数据来源或更新频次"
              />
            </div>

            <div className="mon-form-row">
              <label>
                主键字段（点击字段按顺序组合，支持单主键或联合主键）
                {loadingCols && <Loader2 size={12} className="spin" />}
              </label>
              {columns.length === 0 ? (
                <div className="small muted">选择观远数据集后自动加载字段列表</div>
              ) : (
                <div className="mon-field-chips">
                  {primaryKeys
                    .filter((k) => !columns.some((c) => c.name === k))
                    .map((k) => (
                      <button
                        key={`stale-${k}`}
                        type="button"
                        className="mon-field-chip invalid"
                        onClick={() => togglePk(k)}
                        title="该字段已从上游数据集删除，点击移除"
                      >
                        <span className="mon-pk-order">{primaryKeys.indexOf(k) + 1}</span>
                        <span>{k}</span>
                        <span className="small">已失效 ×</span>
                      </button>
                    ))}
                  {columns.map((c) => {
                    const idx = primaryKeys.indexOf(c.name)
                    const active = idx >= 0
                    return (
                      <button
                        key={c.name}
                        type="button"
                        className={'mon-field-chip' + (active ? ' on' : '')}
                        onClick={() => togglePk(c.name)}
                        title={c.comment ? `${c.type} · ${c.comment}` : c.type}
                      >
                        {active && <span className="mon-pk-order">{idx + 1}</span>}
                        <span>{c.name}</span>
                        <span className="small muted">{c.type}</span>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>

            <div className="mon-form-row">
              <label className="mon-check-line">
                <input
                  type="checkbox"
                  checked={ignoreBlankRows}
                  onChange={(e) => setIgnoreBlankRows(e.target.checked)}
                />
                忽略全空行（剔除所有字段均为空/空白字符的幽灵行，飞书表格推荐开启）
              </label>
            </div>

            <div className="mon-form-row">
              <label>可选公共前置过滤条件（Spark SQL WHERE 条件，省略 WHERE）</label>
              <SparkWhereEditor
                value={filterSql}
                onChange={setFilterSql}
                columns={columns}
                label="被监控表前置过滤条件"
                placeholder={"例如：is_deleted = 0\n  AND dt >= '2026-01-01'（留空表示不过滤）"}
              />
            </div>
          </div>
          <div className="mon-modal-foot">
            <button type="button" className="btn" onClick={onClose}>取消</button>
            <button type="button" className="btn primary" disabled={saving || loadingCols} onClick={() => { void submit() }}>
              {saving && <Loader2 size={13} className="spin" />}
              {initial ? '保存修改' : '确认添加'}
            </button>
          </div>
        </ModalDialog>
      </ModalBackdrop>

      {picking && (
        <DatasetPicker
          title="选择要监控的观远数据集"
          onPick={(hit) => { void pickDataset(hit) }}
          onClose={() => setPicking(false)}
        />
      )}
    </>
  )
}
