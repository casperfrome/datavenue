import {
  ArrowRight,
  Code2,
  Database,
  ExternalLink,
  Eye,
  KeyRound,
  Loader2,
  Plus,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import {
  api,
  errorText,
  type Column,
  type DatasetHit,
  type MonitorAnomalyKind,
  type MonitorEngine,
  type MonitorGroupCheck,
  type MonitorGroupDetail,
  type MonitorModule,
  type MonitorSpecialChar,
  type MonitorSqlPreview,
  type MonitorStandardPk,
  type MonitorTable,
  type RatioThresholdConfig,
  type RatioThresholdsSettings,
} from '../../api'
import DatasetPicker from '../DatasetPicker'
import AiRegexGenerator from './AiRegexGenerator'
import { AnomalyKindPicker } from './BiCharts'
import CustomSqlConfigEditor from './CustomSqlConfigEditor'
import { MODULE_META } from './monitorMeta'
import { resolveAnomalyKind } from './ratioSeverity'
import { RatioThresholdInlineEditor } from './RatioThresholdControls'
import { guessCodeFieldMapping } from './RuleFormModal'
import ModalBackdrop from '../ModalBackdrop'
import ModalDialog from '../ModalDialog'
import SparkWhereEditor from './SparkWhereEditor'
import StandardPkSelect from './StandardPkSelect'

function defaultGroupCheckConfig(module: MonitorModule, presetField?: string): Record<string, unknown> {
  if (module === 'primary_key') {
    return {
      checkUniqueness: true,
      cleanSpecialChars: true,
    }
  }
  if (module === 'invalid_code') {
    return {
      standardPkId: null,
      fieldMapping: {},
      ignoreNull: true,
      cleanSpecialChars: true,
    }
  }
  if (module === 'content_logic') {
    return {
      field: presetField ?? '',
      mode: 'enum',
      allowedValues: [],
      patternType: 'prefix',
      patternValue: '',
      minLength: null,
      maxLength: null,
      minValue: null,
      maxValue: null,
      regex: '',
      negate: false,
      ignoreNull: true,
      trimBeforeCheck: true,
    }
  }
  if (module === 'format_spec') {
    return { fieldScope: 'selected', selectedFields: [], excludedFields: [], charCodes: [] }
  }
  if (module === 'multi_source_diff') {
    return {
      targetDatasetId: '',
      targetDatasetName: '',
      targetKeyColumns: [],
      targetFilterSql: '',
      fieldMappings: presetField ? [{ sourceField: presetField, targetField: '' }] : [],
      normalizeCompare: true,
      includeUnmatched: false,
    }
  }
  if (module === 'custom_sql') {
    return {
      customSql: '',
      passCondition: '',
      failOnEmpty: false,
      tableBindings: {},
      probedColumns: [],
      sourceDatasets: [],
    }
  }
  return { fieldScope: 'selected', selectedFields: [], excludedFields: [], cleanWhitespace: true }
}

export default function GroupCheckModal({
  groupId,
  groupTableId,
  groupFilterSql = '',
  table,
  module,
  presetField,
  initial,
  standardPks,
  specialChars,
  defaultEngine,
  globalThresholds,
  onSaved,
  onClose,
  onGoStandardPks,
}: {
  groupId: number
  groupTableId: number
  groupFilterSql?: string
  table: MonitorTable
  module: MonitorModule
  presetField?: string
  initial: MonitorGroupCheck | null
  standardPks: MonitorStandardPk[]
  specialChars: MonitorSpecialChar[]
  defaultEngine: MonitorEngine
  globalThresholds?: RatioThresholdsSettings
  onSaved: (detail: MonitorGroupDetail) => Promise<void> | void
  onClose: () => void
  onGoStandardPks?: () => void
}) {
  const [name, setName] = useState(initial?.name ?? '')
  const [enabled, setEnabled] = useState(initial?.enabled ?? true)
  const [engineOverride, setEngineOverride] = useState<MonitorEngine | ''>(initial?.engineOverride ?? '')
  const [anomalyKind, setAnomalyKind] = useState<MonitorAnomalyKind | ''>(() => {
    if (module === 'primary_key') return 'definite'
    if (initial) return resolveAnomalyKind(module, initial.anomalyKind, initial.config)
    return ''
  })
  const [description, setDescription] = useState(initial?.description ?? '')
  const [config, setConfig] = useState<Record<string, unknown>>(() => {
    const base = defaultGroupCheckConfig(module, presetField)
    const merged: Record<string, unknown> = { ...base, ...(initial?.config ?? {}) }
    if (module === 'primary_key') {
      merged.checkUniqueness = true
      if (initial && !('cleanSpecialChars' in (initial.config ?? {})) && 'trimBeforeCompare' in (initial.config ?? {})) {
        merged.cleanSpecialChars = Boolean(initial.config.trimBeforeCompare)
      }
    }
    if (module === 'content_logic' && !merged.field && presetField) {
      merged.field = presetField
    }
    return merged
  })

  const [extPicker, setExtPicker] = useState(false)
  const [extCols, setExtCols] = useState<Column[]>([])
  const [loadingExtCols, setLoadingExtCols] = useState(false)

  const [enumDraft, setEnumDraft] = useState('')
  const [sampling, setSampling] = useState(false)
  const [sampledVals, setSampledVals] = useState<{ value: string; count: number }[] | null>(null)

  const [preview, setPreview] = useState<MonitorSqlPreview | null>(null)
  const [previewTab, setPreviewTab] = useState('summary')
  const [previewing, setPreviewing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const patchCfg = (patch: Record<string, unknown>) => {
    setConfig((c) => ({ ...c, ...patch }))
    setPreview(null)
  }

  const selectedStandardPkId = config.standardPkId != null && config.standardPkId !== '' ? Number(config.standardPkId) : null
  const selectedStandardPk = useMemo(
    () => (selectedStandardPkId != null ? standardPks.find((s) => s.id === selectedStandardPkId) ?? null : null),
    [standardPks, selectedStandardPkId],
  )

  const resolvedMapping = useMemo<Record<string, string>>(() => {
    if (module !== 'invalid_code' || !selectedStandardPk) return {}
    const colSet = new Set(table.columns.map((c) => c.name))
    const stdSet = new Set(selectedStandardPk.primaryKeys)
    const rawMap = config.fieldMapping
    if (rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)) {
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(rawMap as Record<string, unknown>)) {
        const ks = String(k ?? '').trim()
        const vs = String(v ?? '').trim()
        if (ks && vs && stdSet.has(vs) && (colSet.size === 0 || colSet.has(ks))) out[ks] = vs
      }
      return out
    }
    return {}
  }, [module, table.columns, selectedStandardPk, config.fieldMapping])

  const unmappedStdKeys = useMemo(() => {
    if (module !== 'invalid_code' || !selectedStandardPk) return []
    const used = new Set(Object.values(resolvedMapping))
    return selectedStandardPk.primaryKeys.filter((sk) => !used.has(sk))
  }, [module, selectedStandardPk, resolvedMapping])

  useEffect(() => {
    const extId = module === 'multi_source_diff' ? String(config.targetDatasetId || '') : ''
    if (!extId) {
      setExtCols([])
      return
    }
    let alive = true
    setLoadingExtCols(true)
    api.dataset(extId)
      .then((d) => { if (alive) setExtCols(d.columns) })
      .catch(() => { if (alive) setExtCols([]) })
      .finally(() => { if (alive) setLoadingExtCols(false) })
    return () => { alive = false }
  }, [module, config.targetDatasetId])

  const pickExtDataset = async (hit: DatasetHit) => {
    setExtPicker(false)
    setLoadingExtCols(true)
    const prevTargetId = String(config.targetDatasetId || '')
    try {
      const detail = await api.dataset(hit.id)
      setExtCols(detail.columns)
      const colNames = detail.columns.map((c) => c.name)
      const guessedKeys = table.primaryKeys.map((pk) => {
        if (colNames.includes(pk)) return pk
        if (pk === '商品编码' && colNames.includes('product_code')) return 'product_code'
        if (pk === '品号' && colNames.includes('ly_product_code')) return 'ly_product_code'
        return ''
      })
      const patch: Record<string, unknown> = {
        targetDatasetId: hit.id,
        targetDatasetName: detail.name,
        targetKeyColumns: guessedKeys,
      }
      if (prevTargetId && prevTargetId !== hit.id) {
        patch.fieldMappings = presetField ? [{ sourceField: presetField, targetField: '' }] : []
        patch.targetFilterSql = ''
      }
      patchCfg(patch)
    } catch (e) {
      setError(`读取目标数据集字段失败：${errorText(e)}`)
    } finally {
      setLoadingExtCols(false)
    }
  }

  const addEnumValues = () => {
    const parts = enumDraft.split(/[\n,，、;；]+/).map((s) => s.trim()).filter(Boolean)
    if (!parts.length) return
    const cur = (config.allowedValues as string[] | undefined) ?? []
    patchCfg({ allowedValues: [...new Set([...cur, ...parts])] })
    setEnumDraft('')
  }

  const sampleValues = async () => {
    const field = String(config.field || '')
    if (!field) return
    setSampling(true)
    setError(null)
    try {
      const list = await api.sampleMonitorValues(table.id, field, 120, engineOverride || null, groupTableId)
      setSampledVals(list)
    } catch (e) {
      setError(`拉取字段枚举样例失败：${errorText(e)}`)
    } finally {
      setSampling(false)
    }
  }

  const runPreview = async () => {
    setPreviewing(true)
    setError(null)
    try {
      const res = await api.previewMonitorGroupSql({
        groupId,
        groupTableId,
        module,
        engineOverride: engineOverride || null,
        config,
      })
      setPreview(res)
    } catch (e) {
      setError(errorText(e))
      setPreview(null)
    } finally {
      setPreviewing(false)
    }
  }

  const submit = async () => {
    if (module !== 'primary_key' && !anomalyKind) {
      setError('请选择异常判定类型（「明确异常」或「疑似异常」）')
      return
    }
    if (module === 'invalid_code' && !selectedStandardPk) {
      setError('请选择标准编码来源')
      return
    }
    if (module === 'custom_sql') {
      if (!String(config.customSql ?? '').trim()) {
        setError('请填写自定义 Spark SQL 查询语句')
        return
      }
      if (!String(config.passCondition ?? '').trim()) {
        setError('请填写行级通过条件（Spark SQL 布尔表达式）')
        return
      }
    }
    setSaving(true)
    setError(null)
    try {
      const effKind: MonitorAnomalyKind = module === 'primary_key' ? 'definite' : (anomalyKind as MonitorAnomalyKind)
      const nextCfg = module === 'primary_key' ? config : { ...config, anomalyKind: effKind }
      const mappedSrcFields = Object.keys(resolvedMapping)
      const fieldName = module === 'content_logic'
        ? String(config.field || presetField || '')
        : module === 'invalid_code'
          ? (mappedSrcFields.length === 1 ? mappedSrcFields[0] : (presetField || ''))
          : module === 'multi_source_diff'
            ? (presetField || ((config.fieldMappings as { sourceField: string }[] | undefined)?.length === 1
              ? (config.fieldMappings as { sourceField: string }[])[0].sourceField
              : ''))
            : ''
      const detail = initial
        ? await api.updateMonitorGroupCheck(initial.id, {
            name: name.trim() || undefined,
            fieldName,
            enabled,
            engineOverride: engineOverride || null,
            anomalyKind: effKind,
            config: nextCfg,
            description: description.trim(),
          })
        : await api.createMonitorGroupCheck(groupId, groupTableId, {
            module,
            name: name.trim() || undefined,
            fieldName,
            enabled,
            engineOverride: engineOverride || null,
            anomalyKind: effKind,
            config: nextCfg,
            description: description.trim(),
          })
      await onSaved(detail)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setSaving(false)
    }
  }

  const mappings = (config.fieldMappings as { sourceField: string; targetField: string }[] | undefined) ?? []
  const modTitle = MODULE_META[module].title

  return (
    <>
      <ModalBackdrop className="mon-modal-bg" onClose={onClose}>
        <ModalDialog className="mon-modal wide">
          <div className="mon-modal-head">
            <h3>
              {initial ? `编辑${modTitle}` : `配置${modTitle}`} · {table.datasetName}
              {presetField ? `.${presetField}` : ''}
            </h3>
            <button type="button" className="icon-btn" onClick={onClose}><X size={15} /></button>
          </div>

          <div className="mon-modal-body">
            {error && <div className="mon-inline-err">{error}</div>}

            <div className="mon-form-2">
              <div className="mon-form-row">
                <label>校验项名称（留空自动命名）</label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={`${table.datasetName}${presetField ? `.${presetField}` : ''} · ${modTitle}`}
                />
              </div>
              <div className="mon-form-row">
                <label>执行引擎覆盖</label>
                <select value={engineOverride} onChange={(e) => { setEngineOverride(e.target.value as MonitorEngine | ''); setPreview(null) }}>
                  <option value="">跟随监控组 / 全局默认（当前：{defaultEngine === 'spark_local' ? 'Spark Local' : '观远 Spark'}）</option>
                  <option value="spark_local">强制本机 Spark Local (monitor_db)</option>
                  <option value="guan_sql">强制观远服务端 Spark SQL</option>
                </select>
              </div>
            </div>

            {module !== 'primary_key' && (
              <AnomalyKindPicker
                value={anomalyKind}
                onChange={(next) => {
                  setAnomalyKind(next)
                  setError(null)
                }}
              />
            )}

            {module === 'primary_key' && (
              <div className="mon-card" style={{ background: 'var(--bg-2)' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                  <div className="small">
                    表主键：
                    {table.primaryKeys.length > 0 ? (
                      <strong style={{ fontFamily: 'var(--mono)', marginLeft: 4 }}>{table.primaryKeys.join(' + ')}</strong>
                    ) : (
                      <span style={{ color: '#b91c1c', marginLeft: 4 }}>尚未设置主键，请先在被监控表管理配置</span>
                    )}
                  </div>
                  <label className="mon-check-line">
                    <input
                      type="checkbox"
                      checked={Boolean((config.cleanSpecialChars ?? config.trimBeforeCompare ?? true) !== false)}
                      onChange={(e) => patchCfg({ cleanSpecialChars: e.target.checked, trimBeforeCompare: e.target.checked })}
                    />
                    校验前去除特殊符号（空格仅去首尾，其他勾选特殊符号全清除）
                  </label>
                </div>
                <div className="small muted" style={{ paddingTop: 6, borderTop: '1px solid var(--line)' }}>
                  仅校验非空主键是否重复；空主键行自动跳过，由「异常空值」监控。标准编码存在性校验请前往下方字段矩阵「异常编码」列配置。
                </div>
              </div>
            )}

            {module === 'invalid_code' && (
              <div className="mon-card" style={{ background: 'var(--bg-2)' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                  <div className="small muted">
                    核对指定字段编码是否存在于标准编码来源{presetField ? `（当前字段：${presetField}）` : ''}。
                  </div>
                  {onGoStandardPks && (
                    <button
                      type="button"
                      className="link"
                      style={{ marginLeft: 'auto', fontSize: 11.5 }}
                      onClick={() => { onClose(); onGoStandardPks() }}
                    >
                      管理标准编码 <ExternalLink size={11} />
                    </button>
                  )}
                </div>

                <div className="mon-form-row">
                  <label>标准编码来源</label>
                  {standardPks.length === 0 ? (
                    <div className="mon-spk-readonly">
                      <div className="small muted">暂未配置标准编码，请先前往「标准编码管理」添加。</div>
                      {onGoStandardPks && (
                        <button type="button" className="btn primary" onClick={() => { onClose(); onGoStandardPks() }}>
                          <ShieldCheck size={13} />前往标准编码管理
                        </button>
                      )}
                    </div>
                  ) : (
                    <StandardPkSelect
                      standardPks={standardPks}
                      value={selectedStandardPkId}
                      expectedKeyCount={table.columns.length}
                      onChange={(nextId) => {
                        const sp = standardPks.find((s) => s.id === nextId)
                        const guessed = sp
                          ? guessCodeFieldMapping(table.columns, sp, table.primaryKeys, presetField)
                          : {}
                        patchCfg({ standardPkId: nextId, fieldMapping: guessed })
                      }}
                    />
                  )}
                </div>

                {selectedStandardPk && (
                  <div className="mon-spk-readonly">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span className="small" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontWeight: 600 }}>
                        {selectedStandardPk.sourceMode === 'sql' ? <Code2 size={12} /> : <Database size={12} className="icon-ds" />}
                        来源：<code>{selectedStandardPk.datasetName}</code>
                      </span>
                      {selectedStandardPk.sourceMode === 'sql' && <span className="mon-sql-mode-badge">SQL</span>}
                      {selectedStandardPk.lastValidationStatus === 'passed' && (
                        <span className="mon-badge passed">
                          ✓ {Number(selectedStandardPk.lastValidation?.distinctPkCount ?? 0).toLocaleString()} 唯一标准编码
                        </span>
                      )}
                    </div>

                    <div className="mon-form-row">
                      <label style={{ fontSize: 11.5 }}>
                        待校验字段映射（可选择被监控表中的任意字段与标准编码配对）
                      </label>
                      {selectedStandardPk.primaryKeys.map((sk) => {
                        const curSrc = Object.keys(resolvedMapping).find((k) => resolvedMapping[k] === sk) ?? ''
                        return (
                          <div key={sk} className="mon-map-row" style={{ gridTemplateColumns: '1fr auto 1fr' }}>
                            <select
                              value={curSrc}
                              onChange={(e) => {
                                const chosenSrc = e.target.value
                                const next: Record<string, string> = { ...resolvedMapping }
                                if (curSrc && curSrc !== chosenSrc) delete next[curSrc]
                                if (chosenSrc) {
                                  const prevSk = next[chosenSrc]
                                  if (prevSk && prevSk !== sk && curSrc) {
                                    next[curSrc] = prevSk
                                  }
                                  next[chosenSrc] = sk
                                }
                                patchCfg({ fieldMapping: next })
                              }}
                            >
                              <option value="">请选择被监控表字段…</option>
                              {curSrc && !table.columns.some((c) => c.name === curSrc) && (
                                <option value={curSrc}>{curSrc}（已保存）</option>
                              )}
                              {table.columns.map((c) => {
                                const ownerSk = resolvedMapping[c.name]
                                return (
                                  <option key={c.name} value={c.name}>
                                    {c.name} ({c.type}){ownerSk && ownerSk !== sk ? `（已映射到 ${ownerSk}）` : ''}
                                  </option>
                                )
                              })}
                            </select>
                            <ArrowRight size={14} className="muted" />
                            <input type="text" readOnly value={`标准编码：${sk}`} />
                          </div>
                        )
                      })}
                      {unmappedStdKeys.length > 0 && (
                        <div className="small" style={{ color: '#b91c1c' }}>
                          尚未映射的标准编码字段：{unmappedStdKeys.join('、')}
                        </div>
                      )}
                    </div>

                    <div className="mon-form-row">
                      <label style={{ fontSize: 11.5 }}>
                        <KeyRound size={11} />
                        {selectedStandardPk.sourceMode === 'sql' ? '标准编码自定义 SQL（只读）' : '标准编码前置过滤（只读）'}
                      </label>
                      {selectedStandardPk.sourceMode === 'sql' ? (
                        <pre className="mon-spk-where-preview">{selectedStandardPk.customSql}</pre>
                      ) : selectedStandardPk.filterSql ? (
                        <pre className="mon-spk-where-preview">WHERE {selectedStandardPk.filterSql}</pre>
                      ) : (
                        <div className="small muted">无前置过滤条件</div>
                      )}
                    </div>
                  </div>
                )}

                <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap' }}>
                  <label className="mon-check-line">
                    <input type="checkbox" checked={Boolean(config.ignoreNull ?? true)} onChange={(e) => patchCfg({ ignoreNull: e.target.checked })} />
                    忽略空值（推荐：空值统一由「异常空值」统计）
                  </label>
                  <label className="mon-check-line">
                    <input
                      type="checkbox"
                      checked={Boolean((config.cleanSpecialChars ?? config.trimBeforeCompare ?? true) !== false)}
                      onChange={(e) => patchCfg({ cleanSpecialChars: e.target.checked, trimBeforeCompare: e.target.checked })}
                    />
                    校验前去除特殊符号（空格仅去首尾，其他勾选特殊符号全清除）
                  </label>
                </div>
              </div>
            )}

            {module === 'content_logic' && (
              <div className="mon-card" style={{ background: 'var(--bg-2)' }}>
                <div className="mon-form-2">
                  <div className="mon-form-row">
                    <label>监控字段</label>
                    <select
                      value={String(config.field ?? '')}
                      onChange={(e) => { patchCfg({ field: e.target.value }); setSampledVals(null) }}
                    >
                      <option value="">请选择字段…</option>
                      {table.columns.map((c) => <option key={c.name} value={c.name}>{c.name} ({c.type})</option>)}
                    </select>
                  </div>
                  <div className="mon-form-row">
                    <label>校验方式</label>
                    <div className="seg" style={{ margin: 0 }}>
                      {[['enum', '合法枚举值'], ['visual_pattern', '图形化格式'], ['regex', '自定义正则']].map(([k, lbl]) => (
                        <button key={k} type="button" className={(config.mode ?? 'enum') === k ? 'on' : ''} onClick={() => patchCfg({ mode: k })}>
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {(config.mode ?? 'enum') === 'enum' && (
                  <div className="mon-form-row">
                    <label>
                      合法枚举值清单
                      <button type="button" className="btn" style={{ height: 22, marginLeft: 'auto' }} disabled={sampling || !config.field} onClick={() => { void sampleValues() }}>
                        {sampling ? <Loader2 size={11} className="spin" /> : <Sparkles size={11} />}
                        从表拉取样例
                      </button>
                    </label>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        type="text"
                        value={enumDraft}
                        onChange={(e) => setEnumDraft(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addEnumValues() } }}
                        placeholder="逗号/顿号/换行批量添加，回车确认（如：春, 夏, 秋, 冬）"
                      />
                      <button type="button" className="btn" onClick={addEnumValues}><Plus size={13} />添加</button>
                    </div>
                    <div className="mon-field-chips">
                      {((config.allowedValues as string[] | undefined) ?? []).length === 0 ? (
                        <span className="small muted">暂未添加合法枚举值</span>
                      ) : (
                        ((config.allowedValues as string[]) ?? []).map((v) => (
                          <span key={v} className="mon-field-chip on">
                            <span>{v}</span>
                            <X size={11} onClick={() => patchCfg({ allowedValues: ((config.allowedValues as string[]) ?? []).filter((x) => x !== v) })} />
                          </span>
                        ))
                      )}
                    </div>
                    {sampledVals && (
                      <div className="mon-field-chips" style={{ maxHeight: 100 }}>
                        {sampledVals.map((s) => {
                          const cur = (config.allowedValues as string[] | undefined) ?? []
                          const picked = cur.includes(s.value)
                          return (
                            <button
                              key={s.value}
                              type="button"
                              className={'mon-field-chip' + (picked ? ' on' : '')}
                              onClick={() => patchCfg({ allowedValues: picked ? cur.filter((x) => x !== s.value) : [...cur, s.value] })}
                            >
                              <span>{s.value}</span>
                              <span className="small muted">({s.count})</span>
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )}

                {config.mode === 'visual_pattern' && (
                  <div className="mon-form-2">
                    <div className="mon-form-row">
                      <label>规则类型</label>
                      <select value={String(config.patternType ?? 'prefix')} onChange={(e) => patchCfg({ patternType: e.target.value })}>
                        <option value="prefix">开头必须为（前缀）</option>
                        <option value="suffix">结尾必须为（后缀）</option>
                        <option value="contains">必须包含关键词</option>
                        <option value="not_contains">禁止包含关键词</option>
                        <option value="digits_only">仅允许纯数字</option>
                        <option value="date_ymd">标准日期格式 (YYYY-MM-DD)</option>
                        <option value="length_range">字符长度区间</option>
                        <option value="number_range">数值区间</option>
                      </select>
                    </div>
                    {['prefix', 'suffix', 'contains', 'not_contains'].includes(String(config.patternType ?? 'prefix')) && (
                      <div className="mon-form-row">
                        <label>匹配内容</label>
                        <input type="text" value={String(config.patternValue ?? '')} onChange={(e) => patchCfg({ patternValue: e.target.value })} />
                      </div>
                    )}
                    {config.patternType === 'length_range' && (
                      <div className="mon-form-2">
                        <div className="mon-form-row">
                          <label>最小长度</label>
                          <input type="number" min={0} value={config.minLength == null ? '' : Number(config.minLength)} onChange={(e) => patchCfg({ minLength: e.target.value === '' ? null : Number(e.target.value) })} />
                        </div>
                        <div className="mon-form-row">
                          <label>最大长度</label>
                          <input type="number" min={0} value={config.maxLength == null ? '' : Number(config.maxLength)} onChange={(e) => patchCfg({ maxLength: e.target.value === '' ? null : Number(e.target.value) })} />
                        </div>
                      </div>
                    )}
                    {config.patternType === 'number_range' && (
                      <div className="mon-form-2">
                        <div className="mon-form-row">
                          <label>最小值</label>
                          <input type="number" step="any" value={config.minValue == null ? '' : Number(config.minValue)} onChange={(e) => patchCfg({ minValue: e.target.value === '' ? null : Number(e.target.value) })} />
                        </div>
                        <div className="mon-form-row">
                          <label>最大值</label>
                          <input type="number" step="any" value={config.maxValue == null ? '' : Number(config.maxValue)} onChange={(e) => patchCfg({ maxValue: e.target.value === '' ? null : Number(e.target.value) })} />
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {config.mode === 'regex' && (() => {
                  const fieldName = String(config.field ?? '')
                  const colMeta = (table.columns ?? []).find((c) => c.name === fieldName)
                  return (
                    <div className="mon-form-row" style={{ gap: 8 }}>
                      <AiRegexGenerator
                        tableId={table.id}
                        groupTableId={groupTableId}
                        field={fieldName}
                        fieldType={colMeta?.type}
                        fieldComment={colMeta?.comment}
                        negate={Boolean(config.negate)}
                        trimBeforeCheck={Boolean(config.trimBeforeCheck ?? true)}
                        currentRegex={String(config.regex ?? '')}
                        engineOverride={engineOverride || null}
                        onGenerated={(regex) => patchCfg({ regex })}
                      />
                      <label>Spark SQL 正则表达式 (RLIKE)</label>
                      <input
                        type="text"
                        className="mono"
                        value={String(config.regex ?? '')}
                        onChange={(e) => patchCfg({ regex: e.target.value })}
                        placeholder="例如：^DT[0-9]{2}-[A-Z]{2}[0-9]{3}.*$"
                      />
                      <label className="mon-check-line" style={{ marginTop: 2 }}>
                        <input
                          type="checkbox"
                          checked={Boolean(config.negate)}
                          onChange={(e) => patchCfg({ negate: e.target.checked })}
                        />
                        反向匹配（命中视为异常）
                      </label>
                    </div>
                  )
                })()}

                <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap' }}>
                  <label className="mon-check-line">
                    <input type="checkbox" checked={Boolean(config.ignoreNull ?? true)} onChange={(e) => patchCfg({ ignoreNull: e.target.checked })} />
                    忽略空值（空值统一由「异常空值」统计）
                  </label>
                  <label className="mon-check-line">
                    <input type="checkbox" checked={Boolean(config.trimBeforeCheck ?? true)} onChange={(e) => patchCfg({ trimBeforeCheck: e.target.checked })} />
                    校验前去除特殊符号（空格仅去首尾，其他勾选特殊符号全清除）
                  </label>
                </div>
              </div>
            )}

            {module === 'multi_source_diff' && (
              <div className="mon-card" style={{ background: 'var(--bg-2)' }}>
                <div className="small">
                  被监控表主键：
                  {table.primaryKeys.length > 0
                    ? <strong style={{ fontFamily: 'var(--mono)', marginLeft: 4 }}>{table.primaryKeys.join(' + ')}</strong>
                    : <span style={{ color: '#b91c1c', marginLeft: 4 }}>请先在「被监控表管理」配置主键</span>}
                </div>
                <div className="mon-form-row">
                  <label>对比目标表（观远数据集）</label>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      type="text"
                      readOnly
                      value={config.targetDatasetName ? `${config.targetDatasetName} (${config.targetDatasetId})` : ''}
                      placeholder="点击选择要对比的目标表"
                    />
                    <button type="button" className="btn primary" onClick={() => setExtPicker(true)}>选择目标表</button>
                  </div>
                </div>

                {!!config.targetDatasetId && table.primaryKeys.length > 0 && (
                  <>
                    <div className="mon-form-row">
                      <label>目标表主键映射 {loadingExtCols && <Loader2 size={12} className="spin" />}</label>
                      {table.primaryKeys.map((pk, idx) => {
                        const tgtKeys = (config.targetKeyColumns as string[] | undefined) ?? []
                        return (
                          <div key={pk} className="mon-map-row" style={{ gridTemplateColumns: '1fr auto 1fr' }}>
                            <input type="text" readOnly value={`被监控表：${pk}`} />
                            <ArrowRight size={14} className="muted" />
                            <select
                              value={tgtKeys[idx] ?? ''}
                              onChange={(e) => {
                                const next = [...tgtKeys]
                                next[idx] = e.target.value
                                patchCfg({ targetKeyColumns: next })
                              }}
                            >
                              <option value="">选择目标表主键字段…</option>
                              {tgtKeys[idx] && !extCols.some((c) => c.name === tgtKeys[idx]) && (
                                <option value={tgtKeys[idx]}>{tgtKeys[idx]}（已保存）</option>
                              )}
                              {extCols.map((c) => <option key={c.name} value={c.name}>{c.name} ({c.type})</option>)}
                            </select>
                          </div>
                        )
                      })}
                    </div>

                    <div className="mon-form-row">
                      <label>
                        对比字段映射
                        <button
                          type="button"
                          className="btn"
                          style={{ height: 22, marginLeft: 'auto' }}
                          onClick={() => {
                            const tgtSet = new Set(extCols.map((c) => c.name))
                            const auto = table.columns
                              .filter((c) => !table.primaryKeys.includes(c.name) && tgtSet.has(c.name))
                              .map((c) => ({ sourceField: c.name, targetField: c.name }))
                            if (auto.length) patchCfg({ fieldMappings: auto })
                          }}
                        >
                          <Wand2 size={11} />按同名配对
                        </button>
                        <button
                          type="button"
                          className="btn"
                          style={{ height: 22 }}
                          onClick={() => patchCfg({ fieldMappings: [...mappings, { sourceField: presetField || '', targetField: '' }] })}
                        >
                          <Plus size={11} />添加字段对比
                        </button>
                      </label>
                      {mappings.map((m, idx) => (
                        <div key={idx} className="mon-map-row">
                          <select
                            value={m.sourceField}
                            onChange={(e) => patchCfg({ fieldMappings: mappings.map((x, i) => (i === idx ? { ...x, sourceField: e.target.value } : x)) })}
                          >
                            <option value="">被监控表字段…</option>
                            {table.columns.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
                          </select>
                          <ArrowRight size={14} className="muted" />
                          <select
                            value={m.targetField}
                            onChange={(e) => patchCfg({ fieldMappings: mappings.map((x, i) => (i === idx ? { ...x, targetField: e.target.value } : x)) })}
                          >
                            <option value="">目标表字段…</option>
                            {m.targetField && !extCols.some((c) => c.name === m.targetField) && (
                              <option value={m.targetField}>{m.targetField}（已保存）</option>
                            )}
                            {extCols.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
                          </select>
                          <button type="button" className="icon-btn" onClick={() => patchCfg({ fieldMappings: mappings.filter((_, i) => i !== idx) })}>
                            <Trash2 size={13} />
                          </button>
                        </div>
                      ))}
                    </div>

                    <div className="mon-form-row">
                      <label>可选：目标表前置过滤条件（省略 WHERE）</label>
                      <SparkWhereEditor
                        value={String(config.targetFilterSql ?? '')}
                        onChange={(next) => patchCfg({ targetFilterSql: next })}
                        columns={extCols}
                        label="对比目标表过滤条件"
                        placeholder="例如：product_code is not null"
                      />
                    </div>
                  </>
                )}

                <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap' }}>
                  <label className="mon-check-line">
                    <input type="checkbox" checked={Boolean(config.normalizeCompare ?? true)} onChange={(e) => patchCfg({ normalizeCompare: e.target.checked })} />
                    对比前清洗特殊符号（空格仅去首尾，其他全清除）且 NULL 与空串等价
                  </label>
                  <label className="mon-check-line">
                    <input type="checkbox" checked={Boolean(config.includeUnmatched ?? false)} onChange={(e) => patchCfg({ includeUnmatched: e.target.checked })} />
                    将目标表未匹配的主键也计入异常（默认仅对比双边重合部分）
                  </label>
                </div>

                {anomalyKind === 'definite' ? (
                  <RatioThresholdInlineEditor
                    module="multi_source_diff"
                    value={config.severityThresholds as RatioThresholdConfig | undefined}
                    globalThresholds={globalThresholds}
                    onChange={(next) => patchCfg({ severityThresholds: next })}
                  />
                ) : anomalyKind === 'suspected' ? (
                  <div className="mon-suspected-note">
                    <Eye size={13} style={{ flex: 'none' }} />
                    <span>已选择「疑似异常」：不启用蓝/黄/红比例阈值判定，完全无差异显绿色「正常」，任何比例差异统一灰色展示（仍保留完整明细）。</span>
                  </div>
                ) : (
                  <div className="small muted">请先在上方选择「明确异常」或「疑似异常」；选「明确异常」后可配置比例阈值。</div>
                )}
              </div>
            )}

            {module === 'format_spec' && (
              <div className="mon-card" style={{ background: 'var(--bg-2)' }}>
                <div className="small muted">
                  当前已选 {((config.selectedFields as string[] | undefined) ?? []).length} 个字段参与填写规范校验；可在下方限定检测字符（留空表示使用全部已启用特殊字符）。
                </div>
                <div className="mon-form-row">
                  <label>限定检测特殊字符（留空 = 全部启用字符）</label>
                  <div className="mon-field-chips">
                    {specialChars.filter((c) => c.enabled).map((ch) => {
                      const codes = (config.charCodes as string[] | undefined) ?? []
                      const picked = codes.includes(ch.code)
                      return (
                        <button
                          key={ch.code}
                          type="button"
                          className={'mon-field-chip' + (picked ? ' on' : '')}
                          onClick={() => patchCfg({ charCodes: picked ? codes.filter((x) => x !== ch.code) : [...codes, ch.code] })}
                        >
                          <span className="mon-sc-tok">{ch.displayToken}</span>
                          <span>{ch.name}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              </div>
            )}

            {module === 'missing_value' && (
              <div className="mon-card" style={{ background: 'var(--bg-2)' }}>
                <div className="small muted">
                  当前已选 {((config.selectedFields as string[] | undefined) ?? []).length} 个字段参与异常空值监控。
                </div>
                <label className="mon-check-line">
                  <input
                    type="checkbox"
                    checked={Boolean(config.cleanWhitespace ?? true)}
                    onChange={(e) => patchCfg({ cleanWhitespace: e.target.checked })}
                  />
                  清洗规则：按特殊字符表「参与校验前清洗」勾选字符清洗后再判定为空（空格仅去首尾，其他全清除）
                </label>

                {anomalyKind === 'definite' ? (
                  <RatioThresholdInlineEditor
                    module="missing_value"
                    value={config.severityThresholds as RatioThresholdConfig | undefined}
                    globalThresholds={globalThresholds}
                    onChange={(next) => patchCfg({ severityThresholds: next })}
                  />
                ) : anomalyKind === 'suspected' ? (
                  <div className="mon-suspected-note">
                    <Eye size={13} style={{ flex: 'none' }} />
                    <span>已选择「疑似异常」：不启用蓝/黄/红比例阈值判定，完全无空值显绿色「正常」，任何比例空值统一灰色展示（仍保留完整明细）。</span>
                  </div>
                ) : (
                  <div className="small muted">请先在上方选择「明确异常」或「疑似异常」；选「明确异常」后可配置比例阈值。</div>
                )}
              </div>
            )}

            {module === 'custom_sql' && (
              <CustomSqlConfigEditor
                table={table}
                groupTableId={groupTableId}
                groupFilterSql={groupFilterSql}
                config={config}
                engineOverride={engineOverride}
                defaultEngine={defaultEngine}
                onPatchConfig={patchCfg}
              />
            )}

            <div className="mon-form-2">
              <div className="mon-form-row">
                <label>备注</label>
                <input type="text" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="可选：口径说明" />
              </div>
              <div className="mon-form-row" style={{ justifyContent: 'flex-end' }}>
                <label className="mon-check-line">
                  <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
                  启用该校验项
                </label>
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <button type="button" className="btn" disabled={previewing} onClick={() => { void runPreview() }}>
                  {previewing ? <Loader2 size={13} className="spin" /> : <Code2 size={13} />}
                  预览生成的 Spark SQL
                </button>
                {preview && (
                  <div className="seg" style={{ margin: 0 }}>
                    <button type="button" className={previewTab === 'summary' ? 'on' : ''} onClick={() => setPreviewTab('summary')} style={{ padding: '0 10px' }}>汇总 SQL</button>
                    <button type="button" className={previewTab === 'detail' ? 'on' : ''} onClick={() => setPreviewTab('detail')} style={{ padding: '0 10px' }}>明细 SQL</button>
                    {Object.keys(preview.extraSqls ?? {}).map((k) => (
                      <button key={k} type="button" className={previewTab === k ? 'on' : ''} onClick={() => setPreviewTab(k)} style={{ padding: '0 10px' }}>
                        {k === 'topInvalid' ? (module === 'invalid_code' ? 'Top 异常编码 SQL' : 'Top 非法值 SQL') : k === 'byField' ? '按字段 SQL' : k === 'byChar' ? '按字符 SQL' : k}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {preview && (
                <pre className="mon-sql-pre" style={{ maxHeight: 190 }}>
                  {previewTab === 'summary' ? preview.summarySql : previewTab === 'detail' ? preview.detailSql : (preview.extraSqls?.[previewTab] ?? preview.summarySql)}
                </pre>
              )}
            </div>
          </div>

          <div className="mon-modal-foot">
            <button type="button" className="btn" onClick={onClose}>取消</button>
            <button type="button" className="btn primary" disabled={saving || unmappedStdKeys.length > 0} onClick={() => { void submit() }}>
              {saving && <Loader2 size={13} className="spin" />}
              保存校验配置
            </button>
          </div>
        </ModalDialog>
      </ModalBackdrop>

      {extPicker && (
        <DatasetPicker
          title="选择多源差异对比目标表"
          onPick={(hit) => { void pickExtDataset(hit) }}
          onClose={() => setExtPicker(false)}
        />
      )}
    </>
  )
}
