import Editor, { type OnMount } from '@monaco-editor/react'
import {
  AlertCircle,
  CheckCircle2,
  Code2,
  Database,
  Edit3,
  HardDriveDownload,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import type * as Monaco from 'monaco-editor'
import { useEffect, useId, useRef, useState } from 'react'
import {
  ApiError,
  api,
  errorText,
  type Column,
  type DatasetHit,
  type MonitorEngine,
  type MonitorStandardPk,
  type MonitorStandardPkSourceDataset,
  type MonitorStandardPkValidation,
} from '../../api'
import { loadNames, registerCompletion } from '../../completion'
import DatasetPicker from '../DatasetPicker'
import ModalBackdrop from '../ModalBackdrop'
import ModalDialog from '../ModalDialog'
import { EngineBadge, formatTime } from './BiCharts'
import SparkWhereEditor from './SparkWhereEditor'

const FEISHU_LIKE = new Set(['FEISHU_SPREADSHEET', 'EXCEL', 'GUAN_FORM', 'CSV'])

function ValidationResultBox({
  validation,
  title,
  onClose,
}: {
  validation: Partial<MonitorStandardPkValidation>
  title?: string
  onClose?: () => void
}) {
  const passed = validation.valid === true || validation.status === 'passed'
  const isSqlMode = validation.sourceMode === 'sql'
  const ignoredNull = Number(validation.ignoredNullRows ?? 0)
  const rawRows = Number(validation.rawRows ?? validation.totalRows ?? 0)
  const dupRows = Number(validation.dupPkRows ?? 0)
  const sampleCols = validation.sampleColumns ?? []
  const sampleRows = validation.sampleRows ?? []
  return (
    <div className={'mon-spk-check-card ' + (passed ? 'ok' : 'bad')}>
      <div className="mon-spk-check-head">
        {passed ? <CheckCircle2 size={14} /> : <AlertCircle size={14} />}
        <strong style={{ flex: 1 }}>
          {title ? `${title} · ` : ''}
          {validation.message || (passed ? '标准编码校验通过' : '标准编码校验未通过')}
        </strong>
        {validation.engineUsed && <EngineBadge engine={validation.engineUsed} />}
        {validation.elapsedMs != null && <span className="small muted num">{validation.elapsedMs}ms</span>}
        {onClose && (
          <button type="button" className="icon-btn" onClick={onClose} title="收起">
            <X size={13} />
          </button>
        )}
      </div>

      <div className="mon-spk-check-stats">
        <span>{isSqlMode ? 'SQL 返回行' : '过滤后总行'}：<strong className="num">{rawRows.toLocaleString()}</strong></span>
        {isSqlMode && ignoredNull > 0 && (
          <span>已忽略空编码：<strong className="num">{ignoredNull.toLocaleString()}</strong></span>
        )}
        <span>唯一标准编码：<strong className="num">{Number(validation.distinctPkCount ?? 0).toLocaleString()}</strong></span>
        <span>
          编码为空：
          <strong className="num" style={{ color: Number(validation.nullPkRows ?? 0) > 0 ? '#dc2626' : '#15803d' }}>
            {Number(validation.nullPkRows ?? 0).toLocaleString()}
          </strong>
        </span>
        <span>
          {isSqlMode && passed && dupRows > 0 ? '清洗合并重复' : '编码重复'}：
          <strong className="num" style={{ color: dupRows > 0 ? (passed ? '#b45309' : '#dc2626') : '#15803d' }}>
            {Number(validation.dupPkGroups ?? 0).toLocaleString()} 组 / {dupRows.toLocaleString()} 行
          </strong>
        </span>
      </div>

      {sampleRows.length > 0 && sampleCols.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          {passed && isSqlMode && dupRows > 0 && (
            <div className="small muted">以下为 TRIM 去重归一化时自动合并的首尾空白碰撞样例（运行时按集合去重匹配）：</div>
          )}
          <div className="mon-table-wrap" style={{ maxHeight: 210, overflowY: 'auto' }}>
            <table className="mon-table">
              <thead>
                <tr>
                  {sampleCols.map((c) => <th key={c.key}>{c.label}</th>)}
                </tr>
              </thead>
              <tbody>
                {sampleRows.map((row, idx) => (
                  <tr key={idx}>
                    {sampleCols.map((c) => {
                      const v = row[c.key]
                      return (
                        <td key={c.key} className={c.key === '__dup_count' ? 'num' : undefined}>
                          {v == null ? <span className="mon-null-badge">NULL</span> : String(v)}
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}

export default function StandardPksView({
  standardPks,
  defaultEngine,
  onChanged,
  onBusyChange,
}: {
  standardPks: MonitorStandardPk[]
  defaultEngine: MonitorEngine
  onChanged: () => Promise<void> | void
  onBusyChange?: (busyCount: number) => void
}) {
  const [editing, setEditing] = useState<MonitorStandardPk | 'new' | null>(null)
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set())
  const busyRef = useRef<Set<string>>(new Set())
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const [inspectValidation, setInspectValidation] = useState<{
    name: string
    validation: Partial<MonitorStandardPkValidation>
  } | null>(null)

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

  const revalidate = async (s: MonitorStandardPk) => {
    await runBusy(`val:${s.id}`, async () => {
      setNotice(null)
      try {
        const res = await api.revalidateMonitorStandardPk(s.id, false)
        await onChanged()
        if (res.validation.valid) {
          setNotice({ ok: true, text: `「${s.name}」重新校验通过（唯一标准编码 ${res.validation.distinctPkCount.toLocaleString()} 个）` })
          setInspectValidation(null)
        } else {
          setNotice({ ok: false, text: `「${s.name}」${res.validation.message}` })
          setInspectValidation({ name: s.name, validation: res.validation })
        }
      } catch (e) {
        setNotice({ ok: false, text: errorText(e) })
      }
    })
  }

  const refreshSchema = async (s: MonitorStandardPk) => {
    await runBusy(`schema:${s.id}`, async () => {
      setNotice(null)
      try {
        await api.refreshMonitorStandardPkSchema(s.id)
        await onChanged()
        setNotice({ ok: true, text: `已刷新「${s.datasetName}」字段结构` })
      } catch (e) {
        setNotice({ ok: false, text: errorText(e) })
      }
    })
  }

  const syncSnap = async (s: MonitorStandardPk) => {
    await runBusy(`snap:${s.id}`, async () => {
      setNotice(null)
      try {
        const res = await api.syncMonitorStandardPkSnapshot(s.id, true)
        await onChanged()
        const act = res.snapshot?.action === 'reused' ? '已复用' : '已更新'
        setNotice({
          ok: true,
          text: `「${s.datasetName}」本地 Spark 快照${act}（${Number(res.snapshot?.rowCount ?? 0).toLocaleString()} 行）`,
        })
      } catch (e) {
        setNotice({ ok: false, text: errorText(e) })
      }
    })
  }

  const remove = async (s: MonitorStandardPk) => {
    if (s.ruleCount > 0) {
      const names = s.referencingRules.map((r) => `「${r.name}」`).join('、')
      setNotice({
        ok: false,
        text: `标准编码「${s.name}」正被 ${s.ruleCount} 条异常编码规则/监控组校验引用（${names}），请先修改或删除相关规则后再移除。`,
      })
      return
    }
    if (!window.confirm(`确定移除标准编码「${s.name}」？`)) return
    await runBusy(`del:${s.id}`, async () => {
      setNotice(null)
      try {
        await api.deleteMonitorStandardPk(s.id)
        setInspectValidation((cur) => (cur?.name === s.name ? null : cur))
        await onChanged()
        setNotice({ ok: true, text: `已移除标准编码「${s.name}」` })
      } catch (e) {
        setNotice({ ok: false, text: errorText(e) })
      }
    })
  }

  return (
    <>
      <div className="mon-head">
        <div className="mon-head-title">
          <h1><ShieldCheck size={18} />标准编码管理</h1>
          <span className="mon-head-sub">
            集中维护用于「异常编码」校验的标准编码来源，支持单表多配与自定义 Spark SQL；落库前系统强制执行数据级校验。
          </span>
        </div>
        <div className="mon-actions">
          <button type="button" className="btn primary" onClick={() => setEditing('new')}>
            <Plus size={14} />添加标准编码
          </button>
        </div>
      </div>

      {notice && (
        <div className={notice.ok ? 'mon-inline-ok' : 'mon-inline-err'} role={notice.ok ? 'status' : 'alert'}>
          {notice.text}
        </div>
      )}

      {inspectValidation && (
        <ValidationResultBox
          title={inspectValidation.name}
          validation={inspectValidation.validation}
          onClose={() => setInspectValidation(null)}
        />
      )}

      {standardPks.length === 0 ? (
        <div className="mon-empty">
          <ShieldCheck size={24} />
          <div>还没有配置标准编码来源</div>
          <div className="small">先在这里添加标准维表、编码字段与过滤口径并通过数据校验，后续「异常编码」规则与监控组字段配置即可直接选用。</div>
          <button type="button" className="btn primary" onClick={() => setEditing('new')}>
            <Plus size={14} />添加第一条标准编码
          </button>
        </div>
      ) : (
        <div className="mon-table-wrap">
          <table className="mon-table">
            <thead>
              <tr>
                <th>标准编码名称 / 来源表</th>
                <th>标准编码字段</th>
                <th>清洗与过滤口径</th>
                <th>校验状态 / 有效编码</th>
                <th style={{ width: 78 }}>引用 / 字段</th>
                <th>本机 Spark 快照</th>
                <th style={{ width: 206 }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {standardPks.map((s) => {
                const distinctCnt = s.lastValidation?.distinctPkCount
                const isFailed = s.lastValidationStatus === 'failed'
                return (
                  <tr key={s.id}>
                    <td style={{ minWidth: 185, maxWidth: 260 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, flexWrap: 'wrap' }}>
                        <ShieldCheck size={13} className="icon-ds" style={{ flex: 'none' }} />
                        <span>{s.name}</span>
                        {s.sourceMode === 'sql' && (
                          <span className="mon-sql-mode-badge"><Code2 size={10} />SQL</span>
                        )}
                      </div>
                      <div className="small muted" style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 4, marginTop: 2 }}>
                        {s.sourceMode === 'sql' ? <Code2 size={11} style={{ flex: 'none' }} /> : <Database size={11} style={{ flex: 'none' }} />}
                        <span style={{ wordBreak: 'break-all' }}>{s.datasetName}</span>
                        {s.sourceMode !== 'sql' && s.displayType && <span style={{ whiteSpace: 'nowrap' }}>· {s.displayType}</span>}
                      </div>
                      {s.description && <div className="small muted" style={{ marginTop: 2 }}>{s.description}</div>}
                    </td>
                    <td>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                        {s.primaryKeys.map((k, idx) => (
                          <span key={k} className="tag" style={{ background: '#eff6ff', color: '#1d4ed8', fontFamily: 'var(--mono)' }}>
                            <KeyRound size={10} style={{ marginRight: 3, verticalAlign: '-1px' }} />
                            {s.primaryKeys.length > 1 ? `${idx + 1}. ` : ''}{k}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 3, maxWidth: 210 }}>
                        {s.sourceMode === 'sql' ? (
                          <>
                            <span className="small">
                              {s.ignoreBlankRows ? '✓ 自动忽略空编码' : '严格校验空编码'}
                              {' · '}
                              {s.strictUnique ? '严格零重复' : '集合去重'}
                            </span>
                            <code
                              className="small mon-filter-snippet"
                              title={s.customSql}
                            >
                              {(s.customSql || '').replace(/\s+/g, ' ')}
                            </code>
                          </>
                        ) : (
                          <>
                            <span className="small">
                              {s.ignoreBlankRows ? '✓ 自动忽略全空行' : '保留原表全部行'}
                            </span>
                            {s.filterSql ? (
                              <code
                                className="small mon-filter-snippet"
                                title={`WHERE ${s.filterSql}`}
                              >
                                WHERE {s.filterSql.replace(/\s+/g, ' ')}
                              </code>
                            ) : (
                              <span className="small muted">无前置过滤（全量）</span>
                            )}
                          </>
                        )}
                      </div>
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                          {s.lastValidationStatus === 'passed' ? (
                            <span className="mon-badge passed">✓ 校验通过</span>
                          ) : isFailed ? (
                            <button
                              type="button"
                              className="mon-badge anomaly"
                              style={{ border: 0, cursor: 'pointer' }}
                              onClick={() => setInspectValidation({ name: s.name, validation: s.lastValidation })}
                              title="点击查看校验异常明细"
                            >
                              ✕ 校验异常（查看）
                            </button>
                          ) : (
                            <span className="mon-badge pending">待校验</span>
                          )}
                          {s.engineOverride && <EngineBadge engine={s.engineOverride} />}
                        </div>
                        {distinctCnt != null && (
                          <span className="small num">
                            {Number(distinctCnt).toLocaleString()} 唯一编码
                          </span>
                        )}
                        {s.lastValidatedAt && (
                          <span className="small muted num">{formatTime(s.lastValidatedAt).slice(5, 16)}</span>
                        )}
                      </div>
                    </td>
                    <td className="num" style={{ whiteSpace: 'nowrap' }}>
                      <div title={s.referencingRules.map((r) => r.name).join('、') || undefined}>
                        {s.ruleCount} 条规则
                      </div>
                      <div className="small muted">{s.columns.length} 字段</div>
                    </td>
                    <td>
                      {s.snapshot ? (
                        <div className="small" style={{ maxWidth: 155 }}>
                          <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={s.snapshot.sparkTable}>
                            <code>{s.snapshot.sparkTable}</code>
                          </div>
                          <div className="muted num" style={{ whiteSpace: 'nowrap' }}>
                            {s.snapshot.rowCount.toLocaleString()} 行 · {formatTime(s.snapshot.syncedAt).slice(5, 16)}
                          </div>
                        </div>
                      ) : (
                        <span className="small muted">尚未同步（校验时自动拉取）</span>
                      )}
                    </td>
                    <td>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                        <button type="button" className="btn" onClick={() => setEditing(s)}>
                          <Edit3 size={12} />编辑
                        </button>
                        <button
                          type="button"
                          className="btn"
                          disabled={busyKeys.has(`val:${s.id}`)}
                          onClick={() => { void revalidate(s) }}
                          title="重新校验该标准编码当前数据的非空与唯一性"
                        >
                          {busyKeys.has(`val:${s.id}`) ? <Loader2 size={12} className="spin" /> : <ShieldCheck size={12} />}
                          重检
                        </button>
                        <button
                          type="button"
                          className="btn"
                          disabled={busyKeys.has(`schema:${s.id}`)}
                          onClick={() => { void refreshSchema(s) }}
                          title="从观远重新拉取最新字段列表"
                        >
                          {busyKeys.has(`schema:${s.id}`) ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
                          字段
                        </button>
                        <button
                          type="button"
                          className="btn"
                          disabled={busyKeys.has(`snap:${s.id}`)}
                          onClick={() => { void syncSnap(s) }}
                          title="强制从观远同步最新数据到本机 monitor_db"
                        >
                          {busyKeys.has(`snap:${s.id}`) ? <Loader2 size={12} className="spin" /> : <HardDriveDownload size={12} />}
                          快照
                        </button>
                        <button
                          type="button"
                          className="btn mon-btn-danger"
                          disabled={busyKeys.has(`del:${s.id}`)}
                          onClick={() => { void remove(s) }}
                          title={s.ruleCount > 0 ? `已被 ${s.ruleCount} 条规则引用，不可直接删除` : '移除标准编码'}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {editing && (
        <StandardPkFormModal
          initial={editing === 'new' ? null : editing}
          defaultEngine={defaultEngine}
          onSaved={async (saved) => {
            setEditing(null)
            setInspectValidation(null)
            await onChanged()
            setNotice({
              ok: true,
              text: `${editing === 'new' ? '已添加' : '已更新'}标准编码「${saved.name}」（唯一标准编码 ${Number(saved.lastValidation?.distinctPkCount ?? 0).toLocaleString()} 个）`,
            })
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  )
}

function StandardPkFormModal({
  initial,
  defaultEngine,
  onSaved,
  onClose,
}: {
  initial: MonitorStandardPk | null
  defaultEngine: MonitorEngine
  onSaved: (saved: MonitorStandardPk) => Promise<void>
  onClose: () => void
}) {
  const [sourceMode, setSourceMode] = useState<'table' | 'sql'>(initial?.sourceMode ?? 'table')
  const [name, setName] = useState(initial?.name ?? '')
  const [datasetId, setDatasetId] = useState(initial?.datasetId ?? '')
  const [datasetName, setDatasetName] = useState(initial?.datasetName ?? '')
  const [displayType, setDisplayType] = useState(initial?.displayType ?? '')
  const [customSql, setCustomSql] = useState(initial?.customSql ?? '')
  const [sourceDatasets, setSourceDatasets] = useState<MonitorStandardPkSourceDataset[]>(initial?.sourceDatasets ?? [])
  const [columns, setColumns] = useState<Column[]>(initial?.columns ?? [])
  const [primaryKeys, setPrimaryKeys] = useState<string[]>(initial?.primaryKeys ?? [])
  const [ignoreBlankRows, setIgnoreBlankRows] = useState<boolean>(
    initial ? initial.ignoreBlankRows : false,
  )
  const [strictUnique, setStrictUnique] = useState<boolean>(initial?.strictUnique ?? false)
  const [filterSql, setFilterSql] = useState(initial?.filterSql ?? '')
  const [engineOverride, setEngineOverride] = useState<MonitorEngine | ''>(initial?.engineOverride ?? '')
  const [description, setDescription] = useState(initial?.description ?? '')
  const [forceRefresh, setForceRefresh] = useState(false)

  const [picking, setPicking] = useState(false)
  const [loadingCols, setLoadingCols] = useState(false)
  const [probingSql, setProbingSql] = useState(false)
  const [validating, setValidating] = useState(false)
  const [validation, setValidation] = useState<Partial<MonitorStandardPkValidation> | null>(
    initial && initial.lastValidatedAt ? initial.lastValidation : null,
  )
  const [validationStale, setValidationStale] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const pickSeqRef = useRef(0)
  const sqlModelUid = useId()
  const sqlModelPath = `dv-standard-pk-sql-${sqlModelUid.replace(/[^A-Za-z0-9_-]/g, '')}`
  const monacoRef = useRef<typeof Monaco | null>(null)

  useEffect(() => {
    if (sourceMode === 'sql') {
      void loadNames().catch(() => {})
    }
  }, [sourceMode])

  useEffect(() => {
    return () => {
      const m = monacoRef.current
      if (m) m.editor.getModel(m.Uri.parse(sqlModelPath))?.dispose()
    }
  }, [sqlModelPath])

  const markDirty = () => {
    setValidationStale(true)
    setError(null)
  }

  const switchSourceMode = (nextMode: 'table' | 'sql') => {
    if (nextMode === sourceMode) return
    setSourceMode(nextMode)
    setValidation(null)
    setValidationStale(true)
    setError(null)
    if (nextMode === 'sql') {
      setIgnoreBlankRows(true)
      setStrictUnique(false)
      if (!initial || initial.sourceMode !== 'sql') {
        setColumns([])
        setPrimaryKeys([])
      }
    } else {
      setIgnoreBlankRows(FEISHU_LIKE.has((displayType || '').toUpperCase()))
      if (!initial || initial.sourceMode !== 'table') {
        setColumns([])
        setPrimaryKeys([])
      }
    }
  }

  const pickDataset = async (hit: DatasetHit) => {
    const seq = ++pickSeqRef.current
    setPicking(false)
    setDatasetId(hit.id)
    setDatasetName(hit.name)
    setDisplayType(hit.displayType ?? '')
    setPrimaryKeys([])
    setIgnoreBlankRows(FEISHU_LIKE.has((hit.displayType ?? '').toUpperCase()))
    setValidation(null)
    setValidationStale(true)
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
    markDirty()
  }

  const probeSql = async () => {
    if (!customSql.trim()) {
      setError('请先填写自定义 Spark SQL 查询语句')
      return
    }
    setProbingSql(true)
    setError(null)
    try {
      const res = await api.probeMonitorStandardPkSql({
        customSql,
        engineOverride: engineOverride || null,
        forceRefresh,
      })
      setColumns(res.columns)
      setSourceDatasets(res.sourceDatasets)
      const validNames = new Set(res.columns.map((c) => c.name))
      setPrimaryKeys((cur) => {
        const kept = cur.filter((k) => validNames.has(k))
        if (kept.length > 0) return kept
        return res.suggestedPrimaryKeys.length > 0 ? res.suggestedPrimaryKeys : (res.columns.length === 1 ? [res.columns[0].name] : [])
      })
      setValidationStale(true)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setProbingSql(false)
    }
  }

  const runCheck = async () => {
    if (sourceMode === 'table') {
      if (!datasetId) {
        setError('请先选择标准编码来源数据集')
        return
      }
      if (primaryKeys.length === 0) {
        setError('请至少选择 1 个标准编码字段')
        return
      }
    } else if (!customSql.trim()) {
      setError('请先填写自定义 Spark SQL 查询语句')
      return
    }
    setValidating(true)
    setError(null)
    try {
      const res = await api.validateMonitorStandardPk(
        sourceMode === 'sql'
          ? {
              sourceMode: 'sql',
              customSql,
              primaryKeys,
              ignoreBlankRows,
              strictUnique,
              engineOverride: engineOverride || null,
              forceRefresh,
            }
          : {
              sourceMode: 'table',
              datasetId,
              primaryKeys,
              ignoreBlankRows,
              filterSql,
              engineOverride: engineOverride || null,
              forceRefresh,
            },
      )
      if (res.strippedLeadingAnd && typeof res.normalizedFilterSql === 'string') {
        setFilterSql(res.normalizedFilterSql)
      }
      if (sourceMode === 'sql') {
        if (res.columns) setColumns(res.columns)
        if (res.sourceDatasets) setSourceDatasets(res.sourceDatasets)
        if (res.primaryKeys && res.primaryKeys.length > 0) setPrimaryKeys(res.primaryKeys)
      }
      setValidation(res)
      setValidationStale(false)
    } catch (e) {
      setValidation(null)
      setError(errorText(e))
    } finally {
      setValidating(false)
    }
  }

  const submit = async () => {
    if (sourceMode === 'table') {
      if (!datasetId) {
        setError('请先选择标准编码来源数据集')
        return
      }
      if (primaryKeys.length === 0) {
        setError('请至少选择 1 个标准编码字段')
        return
      }
    } else if (!customSql.trim()) {
      setError('请先填写自定义 Spark SQL 查询语句')
      return
    }
    setSaving(true)
    setError(null)
    try {
      const saved = initial
        ? await api.updateMonitorStandardPk(
            initial.id,
            sourceMode === 'sql'
              ? {
                  name: name.trim(),
                  sourceMode: 'sql',
                  customSql,
                  primaryKeys,
                  ignoreBlankRows,
                  strictUnique,
                  engineOverride: engineOverride || null,
                  description: description.trim(),
                  forceRefresh,
                }
              : {
                  name: name.trim(),
                  sourceMode: 'table',
                  primaryKeys,
                  ignoreBlankRows,
                  filterSql,
                  engineOverride: engineOverride || null,
                  description: description.trim(),
                  forceRefresh,
                },
          )
        : await api.createMonitorStandardPk(
            sourceMode === 'sql'
              ? {
                  name: name.trim() || undefined,
                  sourceMode: 'sql',
                  customSql,
                  primaryKeys,
                  ignoreBlankRows,
                  strictUnique,
                  engineOverride: engineOverride || null,
                  description: description.trim(),
                  forceRefresh,
                }
              : {
                  name: name.trim() || undefined,
                  sourceMode: 'table',
                  datasetId,
                  primaryKeys,
                  ignoreBlankRows,
                  filterSql,
                  engineOverride: engineOverride || null,
                  description: description.trim(),
                  forceRefresh,
                },
          )
      await onSaved(saved)
    } catch (e) {
      if (e instanceof ApiError && e.data?.validation && typeof e.data.validation === 'object') {
        const v = e.data.validation as MonitorStandardPkValidation
        setValidation(v)
        if (sourceMode === 'sql') {
          if (v.columns) setColumns(v.columns)
          if (v.sourceDatasets) setSourceDatasets(v.sourceDatasets)
          if (v.primaryKeys && v.primaryKeys.length > 0) setPrimaryKeys(v.primaryKeys)
        }
        setValidationStale(false)
      }
      setError(errorText(e))
    } finally {
      setSaving(false)
    }
  }

  const onSqlMount: OnMount = (_editor, monaco) => {
    monacoRef.current = monaco
    registerCompletion(monaco)
  }

  const sqlSourceLabel = sourceDatasets.map((s) => s.datasetName).join('、')
  const autoPlaceholder = sourceMode === 'sql'
    ? (sqlSourceLabel && primaryKeys.length > 0 ? `${sqlSourceLabel} · ${primaryKeys.join(' + ')}` : '留空自动按「来源表 · 编码字段」命名')
    : (datasetName && primaryKeys.length > 0 ? `${datasetName} · ${primaryKeys.join(' + ')}` : '留空自动按「表名 · 编码字段」命名')

  const canCheckOrSave = sourceMode === 'sql'
    ? Boolean(customSql.trim())
    : Boolean(datasetId && primaryKeys.length > 0)

  return (
    <>
      <ModalBackdrop className="mon-modal-bg" onClose={onClose}>
        <ModalDialog
          className="mon-modal wide"
          aria-label={initial ? '编辑标准编码' : '添加标准编码'}
        >
          <div className="mon-modal-head">
            <ShieldCheck size={16} />
            <h3>{initial ? `编辑标准编码 · ${initial.name}` : '添加标准编码'}</h3>
            <button type="button" className="icon-btn" onClick={onClose}><X size={15} /></button>
          </div>
          <div className="mon-modal-body">
            {error && <div className="mon-inline-err">{error}</div>}

            {!initial && (
              <div className="mon-form-row">
                <label>来源配置方式</label>
                <div className="seg" style={{ margin: 0 }}>
                  <button
                    type="button"
                    className={sourceMode === 'table' ? 'on' : ''}
                    onClick={() => switchSourceMode('table')}
                  >
                    <Database size={12} style={{ marginRight: 4, verticalAlign: '-1px' }} />
                    从单表配置
                  </button>
                  <button
                    type="button"
                    className={sourceMode === 'sql' ? 'on' : ''}
                    onClick={() => switchSourceMode('sql')}
                  >
                    <Code2 size={12} style={{ marginRight: 4, verticalAlign: '-1px' }} />
                    自定义 SQL（支持 DISTINCT / 联表 / 加工）
                  </button>
                </div>
              </div>
            )}

            <div className="mon-form-2">
              <div className="mon-form-row">
                <label>标准编码名称（留空自动命名）</label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={autoPlaceholder}
                />
              </div>
              <div className="mon-form-row">
                <label>校验执行引擎</label>
                <select
                  value={engineOverride}
                  onChange={(e) => {
                    setEngineOverride(e.target.value as MonitorEngine | '')
                    markDirty()
                  }}
                >
                  <option value="">跟随全局默认（当前：{defaultEngine === 'spark_local' ? '本机 Spark Local' : '观远服务端 Spark SQL'}）</option>
                  <option value="spark_local">强制使用本机 Spark Local (monitor_db)</option>
                  <option value="guan_sql">强制使用观远服务端 Spark SQL（适合超 10 万行维表）</option>
                </select>
              </div>
            </div>

            {sourceMode === 'table' ? (
              <>
                <div className="mon-form-row">
                  <label>来源表（观远数据集）</label>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <input
                      type="text"
                      readOnly
                      value={datasetName ? `${datasetName} (${datasetId})` : ''}
                      placeholder="点击右侧按钮从观远目录检索标准来源表（如 dwd_product_product_info_df）"
                    />
                    {!initial && (
                      <button type="button" className="btn primary" onClick={() => setPicking(true)}>
                        选择数据集
                      </button>
                    )}
                  </div>
                  {displayType && <span className="small muted">数据源类型：{displayType}（支持同表按不同字段或过滤条件配置多条标准编码）</span>}
                </div>

                <div className="mon-form-row">
                  <label>
                    标准编码字段（点击字段按顺序组合，支持单编码或组合编码）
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
                      onChange={(e) => {
                        setIgnoreBlankRows(e.target.checked)
                        markDirty()
                      }}
                    />
                    忽略全空行（剔除所有字段均为空/空白字符的幽灵行，飞书表格推荐开启）
                  </label>
                </div>

                <div className="mon-form-row">
                  <label>可选：前置过滤条件（Spark SQL WHERE 条件，省略 WHERE，自动兼容开头 AND）</label>
                  <SparkWhereEditor
                    value={filterSql}
                    onChange={(next) => {
                      setFilterSql(next)
                      markDirty()
                    }}
                    columns={columns}
                    label="标准编码前置过滤条件"
                    placeholder={"例如：is_b_product = 0\n  AND big_category IN ('衬衫', '裤装')（留空表示使用来源表全量记录）"}
                  />
                </div>
              </>
            ) : (
              <>
                <div className="mon-form-row">
                  <label>
                    自定义 Spark SQL（只读 SELECT / WITH，直接使用观远表名，支持自动补全）
                    <button
                      type="button"
                      className="btn"
                      style={{ height: 22, marginLeft: 'auto' }}
                      disabled={probingSql || !customSql.trim()}
                      onClick={() => { void probeSql() }}
                    >
                      {probingSql ? <Loader2 size={11} className="spin" /> : <Sparkles size={11} />}
                      解析 SQL 字段
                    </button>
                  </label>
                  <div className="mon-where-box">
                    <div className="mon-where-bar">
                      <div className="mon-where-bar-left">
                        <span className="mon-where-tag">SPARK SQL</span>
                        <span className="mon-where-hint">支持单表去重、条件筛选、多表 JOIN 或 UNION 构建标准编码集</span>
                      </div>
                      {sourceDatasets.length > 0 && (
                        <div className="mon-where-bar-right">
                          <span className="mon-where-col-tip">已识别 {sourceDatasets.length} 张来源表</span>
                        </div>
                      )}
                    </div>
                    <div className="mon-where-editor-area" style={{ height: 150 }}>
                      {!customSql && (
                        <div className="mon-where-placeholder" aria-hidden="true">
                          {'例如：select distinct ly_product_code_list from dwd_product_product_info_df where 1=1;'}
                        </div>
                      )}
                      <Editor
                        path={sqlModelPath}
                        defaultLanguage="sql"
                        value={customSql}
                        height={150}
                        onMount={onSqlMount}
                        onChange={(next) => {
                          setCustomSql(next ?? '')
                          markDirty()
                        }}
                        options={{
                          minimap: { enabled: false },
                          lineNumbers: 'on',
                          lineNumbersMinChars: 3,
                          glyphMargin: false,
                          folding: false,
                          scrollBeyondLastLine: false,
                          wordWrap: 'on',
                          fontSize: 12.5,
                          lineHeight: 20,
                          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                          padding: { top: 8, bottom: 8 },
                          fixedOverflowWidgets: true,
                          automaticLayout: true,
                        }}
                      />
                    </div>
                  </div>
                  {sourceDatasets.length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 2 }}>
                      {sourceDatasets.map((ds) => (
                        <span key={ds.datasetId} className="tag">
                          <Database size={10} style={{ marginRight: 4, verticalAlign: '-1px' }} />
                          {ds.datasetName}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <div className="mon-form-row">
                  <label>
                    标准编码字段（单列 SQL 校验时将自动选中；多列 SQL 请先「解析 SQL 字段」后点选）
                  </label>
                  {columns.length === 0 ? (
                    <div className="small muted">点击上方「解析 SQL 字段」或下方「校验标准编码」自动识别输出列</div>
                  ) : (
                    <div className="mon-field-chips">
                      {columns.map((c) => {
                        const idx = primaryKeys.indexOf(c.name)
                        const active = idx >= 0
                        return (
                          <button
                            key={c.name}
                            type="button"
                            className={'mon-field-chip' + (active ? ' on' : '')}
                            onClick={() => togglePk(c.name)}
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

                <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap' }}>
                  <label className="mon-check-line">
                    <input
                      type="checkbox"
                      checked={ignoreBlankRows}
                      onChange={(e) => {
                        setIgnoreBlankRows(e.target.checked)
                        markDirty()
                      }}
                    />
                    自动忽略空编码记录（剔除 NULL / 空白编码后再校验，推荐开启）
                  </label>
                  <label className="mon-check-line">
                    <input
                      type="checkbox"
                      checked={strictUnique}
                      onChange={(e) => {
                        setStrictUnique(e.target.checked)
                        markDirty()
                      }}
                    />
                    严格零重复（拦截重复或清洗碰撞；不勾选则按编码集合自动去重）
                  </label>
                </div>
              </>
            )}

            <div className="mon-form-row">
              <label>备注说明</label>
              <input
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="可选：说明业务口径、排除原因、适用范围等"
              />
            </div>

            {/* Data-level validation panel */}
            <div className="mon-card" style={{ background: 'var(--bg-2)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn"
                  disabled={validating || saving || loadingCols || probingSql || !canCheckOrSave}
                  onClick={() => { void runCheck() }}
                >
                  {validating ? <Loader2 size={13} className="spin" /> : <ShieldCheck size={13} />}
                  {validating ? '正在校验数据…' : '校验标准编码'}
                </button>
                <label className="mon-check-line">
                  <input
                    type="checkbox"
                    checked={forceRefresh}
                    onChange={(e) => setForceRefresh(e.target.checked)}
                  />
                  强制刷新本地快照后再校验
                </label>
                <span className="small muted" style={{ marginLeft: 'auto' }}>
                  {sourceMode === 'sql'
                    ? (strictUnique ? '保存前校验：非空集、零重复' : '保存前校验：SQL 可执行、集合非空（自动去空与清洗去重）')
                    : '保存时系统将强制校验：过滤后非空集、编码零空值、编码零重复'}
                </span>
              </div>

              {validation && (
                <div>
                  {validationStale && (
                    <div className="small muted" style={{ marginBottom: 6 }}>
                      以下为修改前的校验结果，保存时将按最新口径重新校验：
                    </div>
                  )}
                  <ValidationResultBox validation={validation} />
                </div>
              )}
            </div>
          </div>
          <div className="mon-modal-foot">
            <button type="button" className="btn" onClick={onClose}>取消</button>
            <button
              type="button"
              className="btn primary"
              disabled={saving || validating || loadingCols || probingSql || !canCheckOrSave}
              onClick={() => { void submit() }}
            >
              {saving && <Loader2 size={13} className="spin" />}
              {saving ? '校验并保存中…' : (initial ? '校验并保存' : '校验并添加')}
            </button>
          </div>
        </ModalDialog>
      </ModalBackdrop>

      {picking && (
        <DatasetPicker
          title="选择标准编码来源数据集"
          onPick={(hit) => { void pickDataset(hit) }}
          onClose={() => setPicking(false)}
        />
      )}
    </>
  )
}
