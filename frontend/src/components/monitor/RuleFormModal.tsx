import { ArrowRight, Code2, Database, ExternalLink, Eye, KeyRound, Loader2, Plus, ShieldCheck, Sparkles, Trash2, Wand2, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  api,
  errorText,
  type Column,
  type DatasetHit,
  type MonitorAnomalyKind,
  type MonitorEngine,
  type MonitorModule,
  type MonitorRule,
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
import MonitoredTableSelect from './MonitoredTableSelect'
import { resolveAnomalyKind } from './ratioSeverity'
import { RatioThresholdInlineEditor } from './RatioThresholdControls'
import ModalBackdrop from '../ModalBackdrop'
import ModalDialog from '../ModalDialog'
import SparkWhereEditor from './SparkWhereEditor'
import StandardPkSelect from './StandardPkSelect'

const KNOWN_KEY_ALIAS_GROUPS: string[][] = [
  ['商品编码', 'product_code', 'prod_code', 'goods_code', 'item_code'],
  ['sku编码', 'sku_code', 'sku'],
  ['品号', 'product_no', 'item_no', 'ly_product_code', 'ly_product_code_list'],
  ['款号', 'style_code', 'style_no'],
  ['销售季', 'sale_season', 'md_sale_season', 'season'],
  ['年份', 'year', 'sale_year'],
  ['年月', 'year_month', 'ym', 'month'],
]

function normMatchToken(s: string | undefined | null): string {
  return String(s ?? '').trim().toLocaleLowerCase()
}

function aliasGroupIndex(token: string): number {
  if (!token) return -1
  return KNOWN_KEY_ALIAS_GROUPS.findIndex((g) => g.includes(token))
}

export function guessCodeFieldMapping(
  tableCols: Column[],
  stdPk: MonitorStandardPk,
  tablePks: string[] = [],
  presetField?: string,
): Record<string, string> {
  const stdPks = stdPk.primaryKeys
  if (!tableCols.length || !stdPks.length) return {}

  const tableColMap = new Map(tableCols.map((c) => [c.name, c]))
  const stdColMap = new Map((stdPk.columns ?? []).map((c) => [c.name, c]))

  const mapping: Record<string, string> = {}
  const usedStd = new Set<string>()
  const usedTbl = new Set<string>()

  const assign = (col: string, sk: string) => {
    mapping[col] = sk
    usedTbl.add(col)
    usedStd.add(sk)
  }

  // Prioritize presetField when invoked from a specific column row in Monitor Group matrix.
  if (presetField && tableColMap.has(presetField)) {
    if (stdPks.length === 1) {
      assign(presetField, stdPks[0])
      return mapping
    }
    const pTok = normMatchToken(presetField)
    const pComment = normMatchToken(tableColMap.get(presetField)?.comment)
    const pGroup = aliasGroupIndex(pTok)
    const pCommentGroup = aliasGroupIndex(pComment)
    const directHit =
      stdPks.find((sk) => normMatchToken(sk) === pTok)
      ?? stdPks.find((sk) => {
        const skTok = normMatchToken(sk)
        const skComment = normMatchToken(stdColMap.get(sk)?.comment)
        return (
          (pComment !== '' && (pComment === skTok || (skComment !== '' && pComment === skComment)))
          || (skComment !== '' && skComment === pTok)
        )
      })
      ?? stdPks.find((sk) => {
        const skGroup = aliasGroupIndex(normMatchToken(sk))
        const skCommentGroup = aliasGroupIndex(normMatchToken(stdColMap.get(sk)?.comment))
        return (
          (pGroup >= 0 && (pGroup === skGroup || pGroup === skCommentGroup))
          || (pCommentGroup >= 0 && (pCommentGroup === skGroup || pCommentGroup === skCommentGroup))
        )
      })
      ?? stdPks[0]
    assign(presetField, directHit)
  }

  // Prefer monitored table primary keys first, then remaining table columns.
  const orderedCols = [
    ...tablePks.filter((pk) => tableColMap.has(pk)),
    ...tableCols.map((c) => c.name).filter((n) => !tablePks.includes(n)),
  ]

  // Pass 1: exact field name match (case-insensitive)
  for (const col of orderedCols) {
    if (usedTbl.has(col)) continue
    const colTok = normMatchToken(col)
    const hit = stdPks.find((sk) => !usedStd.has(sk) && normMatchToken(sk) === colTok)
    if (hit) assign(col, hit)
  }

  // Pass 2: field comment match
  for (const col of orderedCols) {
    if (usedTbl.has(col)) continue
    const colTok = normMatchToken(col)
    const colComment = normMatchToken(tableColMap.get(col)?.comment)
    const hit = stdPks.find((sk) => {
      if (usedStd.has(sk)) return false
      const skTok = normMatchToken(sk)
      const skComment = normMatchToken(stdColMap.get(sk)?.comment)
      return (
        (colComment !== '' && (colComment === skTok || (skComment !== '' && colComment === skComment)))
        || (skComment !== '' && skComment === colTok)
      )
    })
    if (hit) assign(col, hit)
  }

  // Pass 3: known aliases (e.g. 商品编码 <-> product_code, 品号 <-> ly_product_code)
  for (const col of orderedCols) {
    if (usedTbl.has(col)) continue
    const colGroup = aliasGroupIndex(normMatchToken(col))
    const colCommentGroup = aliasGroupIndex(normMatchToken(tableColMap.get(col)?.comment))
    const hit = stdPks.find((sk) => {
      if (usedStd.has(sk)) return false
      const skGroup = aliasGroupIndex(normMatchToken(sk))
      const skCommentGroup = aliasGroupIndex(normMatchToken(stdColMap.get(sk)?.comment))
      return (
        (colGroup >= 0 && (colGroup === skGroup || colGroup === skCommentGroup))
        || (colCommentGroup >= 0 && (colCommentGroup === skGroup || colCommentGroup === skCommentGroup))
      )
    })
    if (hit) assign(col, hit)
  }

  // Single-field fallback: if table has single PK, map it
  if (stdPks.length === 1 && Object.keys(mapping).length === 0 && tablePks.length === 1 && tableColMap.has(tablePks[0])) {
    assign(tablePks[0], stdPks[0])
  }

  return mapping
}

function defaultConfig(module: MonitorModule): Record<string, unknown> {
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
      field: '',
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
    return { fieldScope: 'all', excludedFields: [], selectedFields: [], charCodes: [] }
  }
  if (module === 'multi_source_diff') {
    return {
      targetDatasetId: '',
      targetDatasetName: '',
      targetKeyColumns: [],
      targetFilterSql: '',
      fieldMappings: [],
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
  return { fieldScope: 'all', excludedFields: [], selectedFields: [], cleanWhitespace: true }
}

export default function RuleFormModal({
  module,
  tables,
  standardPks,
  specialChars,
  defaultEngine,
  globalThresholds,
  initial,
  onSaved,
  onClose,
  onGoStandardPks,
}: {
  module: MonitorModule
  tables: MonitorTable[]
  standardPks: MonitorStandardPk[]
  specialChars: MonitorSpecialChar[]
  defaultEngine: MonitorEngine
  globalThresholds?: RatioThresholdsSettings
  initial: MonitorRule | null
  onSaved: (rule: MonitorRule) => Promise<void> | void
  onClose: () => void
  onGoStandardPks?: () => void
}) {
  const [tableId, setTableId] = useState<number>(initial?.tableId ?? tables[0]?.id ?? 0)
  const [name, setName] = useState<string>(initial?.name ?? '')
  const [enabled, setEnabled] = useState<boolean>(initial?.enabled ?? true)
  const [engineOverride, setEngineOverride] = useState<MonitorEngine | ''>(initial?.engineOverride ?? '')
  const [anomalyKind, setAnomalyKind] = useState<MonitorAnomalyKind | ''>(() => {
    if (module === 'primary_key') return 'definite'
    if (initial) return resolveAnomalyKind(module, initial.anomalyKind, initial.config)
    return ''
  })
  const [description, setDescription] = useState<string>(initial?.description ?? '')
  const [config, setConfig] = useState<Record<string, unknown>>(() => {
    const initCfg = initial?.config ?? {}
    const merged: Record<string, unknown> = {
      ...defaultConfig(module),
      ...initCfg,
    }
    if (module === 'primary_key') {
      merged.checkUniqueness = true
      if (!('cleanSpecialChars' in initCfg) && 'trimBeforeCompare' in initCfg) {
        merged.cleanSpecialChars = Boolean(initCfg.trimBeforeCompare)
      }
    }
    return merged
  })

  // Target dataset columns (for multi_source_diff)
  const [extPicker, setExtPicker] = useState(false)
  const [extCols, setExtCols] = useState<Column[]>([])
  const [loadingExtCols, setLoadingExtCols] = useState(false)

  // Enum helper state
  const [enumDraft, setEnumDraft] = useState('')
  const [sampling, setSampling] = useState(false)
  const [sampledVals, setSampledVals] = useState<{ value: string; count: number }[] | null>(null)

  // SQL live preview
  const [preview, setPreview] = useState<MonitorSqlPreview | null>(null)
  const [previewTab, setPreviewTab] = useState<string>('summary')
  const [previewing, setPreviewing] = useState(false)

  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const table = useMemo(() => tables.find((t) => t.id === tableId) ?? null, [tables, tableId])
  const selectedStandardPkId = config.standardPkId != null && config.standardPkId !== '' ? Number(config.standardPkId) : null
  const selectedStandardPk = useMemo(
    () => (selectedStandardPkId != null ? standardPks.find((s) => s.id === selectedStandardPkId) ?? null : null),
    [standardPks, selectedStandardPkId],
  )
  const resolvedMapping = useMemo<Record<string, string>>(() => {
    if (module !== 'invalid_code' || !table || !selectedStandardPk) return {}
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
  }, [module, table, selectedStandardPk, config.fieldMapping])

  const unmappedStdKeys = useMemo(() => {
    if (module !== 'invalid_code' || !selectedStandardPk) return []
    const used = new Set(Object.values(resolvedMapping))
    return selectedStandardPk.primaryKeys.filter((sk) => !used.has(sk))
  }, [module, selectedStandardPk, resolvedMapping])

  const prevTableIdRef = useRef<number | null>(table?.id ?? null)

  const patchCfg = (patch: Record<string, unknown>) => {
    setConfig((c) => ({ ...c, ...patch }))
    setPreview(null)
  }

  // Load existing target dataset columns on edit (multi_source_diff)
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

  // Auto-align & clean table-dependent config fields when monitored table changes.
  useEffect(() => {
    if (!table) return
    const tableSwitched = prevTableIdRef.current !== null && prevTableIdRef.current !== table.id
    prevTableIdRef.current = table.id
    const validColNames = new Set(table.columns.map((c) => c.name))
    if (module === 'invalid_code') {
      if (selectedStandardPk) {
        if (table.columns.length === 0 || selectedStandardPk.primaryKeys.length > table.columns.length) {
          patchCfg({ standardPkId: null, fieldMapping: {} })
        } else if (tableSwitched) {
          patchCfg({
            fieldMapping: guessCodeFieldMapping(table.columns, selectedStandardPk, table.primaryKeys),
          })
        }
      }
    } else if (module === 'multi_source_diff') {
      const curKeys = (config.targetKeyColumns as string[] | undefined) ?? []
      const curMaps = (config.fieldMappings as { sourceField: string; targetField: string }[] | undefined) ?? []
      const cleanedMaps = curMaps.map((m) => (
        m.sourceField && !validColNames.has(m.sourceField) ? { ...m, sourceField: '' } : m
      ))
      const patch: Record<string, unknown> = {}
      if (curKeys.length !== table.primaryKeys.length) {
        patch.targetKeyColumns = table.primaryKeys.map((_, i) => curKeys[i] ?? '')
      }
      if (cleanedMaps.some((m, i) => m.sourceField !== curMaps[i]?.sourceField)) {
        patch.fieldMappings = cleanedMaps
      }
      if (Object.keys(patch).length > 0) patchCfg(patch)
    } else if (module === 'content_logic') {
      const curField = String(config.field ?? '')
      if ((!curField || (validColNames.size > 0 && !validColNames.has(curField))) && table.columns.length > 0) {
        patchCfg({ field: table.columns[0].name })
      }
    } else if (module === 'format_spec' || module === 'missing_value') {
      const curEx = (config.excludedFields as string[] | undefined) ?? []
      const curSel = (config.selectedFields as string[] | undefined) ?? []
      const nextEx = curEx.filter((f) => validColNames.has(f))
      const nextSel = curSel.filter((f) => validColNames.has(f))
      if (nextEx.length !== curEx.length || nextSel.length !== curSel.length) {
        patchCfg({ excludedFields: nextEx, selectedFields: nextSel })
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [table?.id])

  const pickExtDataset = async (hit: DatasetHit) => {
    setExtPicker(false)
    setLoadingExtCols(true)
    const prevTargetId = String(config.targetDatasetId || '')
    try {
      const detail = await api.dataset(hit.id)
      setExtCols(detail.columns)
      const colNames = detail.columns.map((c) => c.name)
      const guessedKeys = (table?.primaryKeys ?? []).map((pk) => {
        if (colNames.includes(pk)) return pk
        if (pk === '商品编码' && colNames.includes('product_code')) return 'product_code'
        return ''
      })
      const patch: Record<string, unknown> = {
        targetDatasetId: hit.id,
        targetDatasetName: detail.name,
        targetKeyColumns: guessedKeys,
      }
      if (prevTargetId && prevTargetId !== hit.id) {
        patch.fieldMappings = []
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
    const parts = enumDraft
      .split(/[\n,，、;；]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (!parts.length) return
    const cur = (config.allowedValues as string[] | undefined) ?? []
    patchCfg({ allowedValues: [...new Set([...cur, ...parts])] })
    setEnumDraft('')
  }

  const sampleValues = async () => {
    const field = String(config.field || '')
    if (!table || !field) return
    setSampling(true)
    setError(null)
    try {
      const list = await api.sampleMonitorValues(table.id, field, 120, engineOverride || null)
      setSampledVals(list)
    } catch (e) {
      setError(`拉取字段枚举样例失败：${errorText(e)}`)
    } finally {
      setSampling(false)
    }
  }

  const runPreview = async () => {
    if (!tableId) {
      setError('请先选择被监控表')
      return
    }
    setPreviewing(true)
    setError(null)
    try {
      const res = await api.previewMonitorSql({
        module,
        tableId,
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
    if (!tableId) {
      setError('请先在「被监控表管理」添加并选择一张表')
      return
    }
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
      const autoName = name.trim() || `${table?.datasetName ?? ''} · ${MODULE_META[module].title}`
      const payload = {
        module,
        name: autoName,
        tableId,
        enabled,
        engineOverride: engineOverride || null,
        anomalyKind: effKind,
        config: module === 'primary_key' ? config : { ...config, anomalyKind: effKind },
        description: description.trim(),
      }
      const saved = initial
        ? await api.updateMonitorRule(initial.id, payload)
        : await api.createMonitorRule(payload)
      await onSaved(saved)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setSaving(false)
    }
  }

  const toggleExcluded = (colName: string) => {
    const cur = new Set((config.excludedFields as string[] | undefined) ?? [])
    if (cur.has(colName)) cur.delete(colName)
    else cur.add(colName)
    patchCfg({ excludedFields: [...cur] })
  }

  const mappings = (config.fieldMappings as { sourceField: string; targetField: string }[] | undefined) ?? []

  return (
    <>
      <ModalBackdrop className="mon-modal-bg" onClose={onClose}>
        <ModalDialog className="mon-modal wide">
          <div className="mon-modal-head">
            <h3>{initial ? `编辑${MODULE_META[module].title}规则` : `新建${MODULE_META[module].title}规则`}</h3>
            <button type="button" className="icon-btn" onClick={onClose}><X size={15} /></button>
          </div>
          <div className="mon-modal-body">
            {error && <div className="mon-inline-err">{error}</div>}

            <div className="mon-form-2">
              <div className="mon-form-row">
                <label>被监控表</label>
                <MonitoredTableSelect
                  tables={tables}
                  value={tableId}
                  onChange={(nextId) => {
                    setTableId(nextId)
                    setSampledVals(null)
                    setPreview(null)
                  }}
                />
              </div>
              <div className="mon-form-row">
                <label>规则名称（留空自动命名）</label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={table ? `${table.datasetName} · ${MODULE_META[module].title}` : '输入规则名称'}
                />
              </div>
            </div>

            <div className="mon-form-2">
              <div className="mon-form-row">
                <label>执行引擎</label>
                <select value={engineOverride} onChange={(e) => { setEngineOverride(e.target.value as MonitorEngine | ''); setPreview(null) }}>
                  <option value="">跟随全局默认（当前：{defaultEngine === 'spark_local' ? '本机 Spark Local' : '观远服务端 Spark SQL'}）</option>
                  <option value="spark_local">强制使用本机 Spark Local (monitor_db)</option>
                  <option value="guan_sql">强制使用观远服务端 Spark SQL（适合超 10 万行大表）</option>
                </select>
              </div>
              <div className="mon-form-row" style={{ justifyContent: 'flex-end' }}>
                <label className="mon-check-line">
                  <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
                  启用该监控规则（纳入总览看板与定时计划）
                </label>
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

            {/* ---- Module 1: primary_key ---- */}
            {module === 'primary_key' && (
              <div className="mon-card" style={{ background: 'var(--bg-2)' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                  <div className="small">
                    当前主键：
                    {table?.primaryKeys.length ? (
                      <strong style={{ fontFamily: 'var(--mono)', marginLeft: 4 }}>{table.primaryKeys.join(' + ')}</strong>
                    ) : (
                      <span style={{ color: '#b91c1c', marginLeft: 4 }}>未配置主键，请先到「被监控表管理」设置主键字段</span>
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
                  仅校验非空主键是否重复；空主键行自动跳过，统一由「异常空值」模块监控。如需校验字段编码是否在标准维表中合法存在，请使用「异常编码」模块。
                </div>
              </div>
            )}

            {/* ---- Module 2: invalid_code ---- */}
            {module === 'invalid_code' && (
              <div className="mon-card" style={{ background: 'var(--bg-2)' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                  <div className="small muted">
                    校验被监控表指定字段的值是否合法存在于标准编码来源（支持任意字段与单/组合编码映射）。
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
                  <label>标准编码来源（提前在「系统基础配置 → 标准编码管理」配置并校验）</label>
                  {standardPks.length === 0 ? (
                    <div className="mon-spk-readonly" style={{ alignItems: 'flex-start' }}>
                      <div className="small muted">
                        暂未配置任何标准编码来源。请先前往「系统基础配置 → 标准编码管理」添加来源表/自定义 SQL、编码字段与过滤条件并通过数据校验。
                      </div>
                      {onGoStandardPks && (
                        <button
                          type="button"
                          className="btn primary"
                          onClick={() => { onClose(); onGoStandardPks() }}
                        >
                          <ShieldCheck size={13} />前往标准编码管理
                        </button>
                      )}
                    </div>
                  ) : (
                    <StandardPkSelect
                      standardPks={standardPks}
                      value={selectedStandardPkId}
                      expectedKeyCount={table?.columns.length ?? 0}
                      onChange={(nextId) => {
                        const sp = standardPks.find((s) => s.id === nextId)
                        const guessed = sp && table
                          ? guessCodeFieldMapping(table.columns, sp, table.primaryKeys)
                          : {}
                        patchCfg({
                          standardPkId: nextId,
                          fieldMapping: guessed,
                        })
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
                      {selectedStandardPk.lastValidationStatus === 'passed' ? (
                        <span className="mon-badge passed">
                          ✓ 已校验 · {Number(selectedStandardPk.lastValidation?.distinctPkCount ?? 0).toLocaleString()} 唯一标准编码
                        </span>
                      ) : selectedStandardPk.lastValidationStatus === 'failed' ? (
                        <span className="mon-badge anomaly">上次重检异常</span>
                      ) : null}
                      {selectedStandardPk.ignoreBlankRows && (
                        <span className="tag">自动忽略全空行</span>
                      )}
                    </div>

                    <div className="mon-form-row">
                      <label style={{ fontSize: 11.5 }}>
                        待校验字段映射（可选择被监控表中的任意字段与标准编码字段配对）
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
                              {curSrc && !(table?.columns ?? []).some((c) => c.name === curSrc) && (
                                <option value={curSrc}>{curSrc}（已保存）</option>
                              )}
                              {(table?.columns ?? []).map((c) => {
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
                      {(() => {
                        const mappedParts = Object.entries(resolvedMapping).map(([src, dst]) => `${src} → ${dst}`)
                        return (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 2 }}>
                            {mappedParts.length > 0 && (
                              <div className="small muted">
                                将校验：<strong style={{ color: 'var(--ink)' }}>{mappedParts.join('、')}</strong>
                              </div>
                            )}
                            {unmappedStdKeys.length > 0 && (
                              <div className="small" style={{ color: '#b91c1c' }}>
                                尚未映射的标准编码字段：{unmappedStdKeys.join('、')}（全部映射后才可保存）
                              </div>
                            )}
                          </div>
                        )
                      })()}
                    </div>

                    <div className="mon-form-row">
                      <label style={{ fontSize: 11.5 }}>
                        <KeyRound size={11} />
                        {selectedStandardPk.sourceMode === 'sql'
                          ? '标准编码自定义 SQL（只读，统一在「标准编码管理」维护）'
                          : '标准编码前置过滤口径（只读，统一在「标准编码管理」维护）'}
                      </label>
                      {selectedStandardPk.sourceMode === 'sql' ? (
                        <pre className="mon-spk-where-preview">{selectedStandardPk.customSql || '—'}</pre>
                      ) : selectedStandardPk.filterSql ? (
                        <pre className="mon-spk-where-preview">WHERE {selectedStandardPk.filterSql}</pre>
                      ) : (
                        <div className="small muted">无前置过滤条件（比对来源表全量记录）</div>
                      )}
                    </div>
                  </div>
                )}

                <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap' }}>
                  <label className="mon-check-line">
                    <input
                      type="checkbox"
                      checked={Boolean(config.ignoreNull ?? true)}
                      onChange={(e) => patchCfg({ ignoreNull: e.target.checked })}
                    />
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

            {/* ---- Module 2: content_logic ---- */}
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
                      {(table?.columns ?? []).map((c) => (
                        <option key={c.name} value={c.name}>{c.name} ({c.type})</option>
                      ))}
                    </select>
                  </div>
                  <div className="mon-form-row">
                    <label>校验方式</label>
                    <div className="seg" style={{ margin: 0 }}>
                      {[
                        ['enum', '合法枚举值'],
                        ['visual_pattern', '图形化格式规则'],
                        ['regex', '自定义正则'],
                      ].map(([k, lbl]) => (
                        <button
                          key={k}
                          type="button"
                          className={(config.mode ?? 'enum') === k ? 'on' : ''}
                          onClick={() => patchCfg({ mode: k })}
                        >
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
                      <button
                        type="button"
                        className="btn"
                        style={{ height: 22, marginLeft: 'auto' }}
                        disabled={sampling || !config.field}
                        onClick={() => { void sampleValues() }}
                      >
                        {sampling ? <Loader2 size={11} className="spin" /> : <Sparkles size={11} />}
                        从表拉取当前值作为候选
                      </button>
                    </label>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        type="text"
                        value={enumDraft}
                        onChange={(e) => setEnumDraft(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addEnumValues() } }}
                        placeholder="输入合法值，支持逗号/顿号/换行批量粘贴，回车添加（如：春, 夏, 秋, 冬）"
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
                            <X
                              size={11}
                              onClick={() => patchCfg({ allowedValues: ((config.allowedValues as string[]) ?? []).filter((x) => x !== v) })}
                            />
                          </span>
                        ))
                      )}
                    </div>
                    {sampledVals && (
                      <div style={{ marginTop: 4 }}>
                        <div className="small muted" style={{ marginBottom: 4 }}>当前表字段去重样例（点击加入/移除合法枚举）：</div>
                        <div className="mon-field-chips" style={{ maxHeight: 110 }}>
                          {sampledVals.map((s) => {
                            const cur = (config.allowedValues as string[] | undefined) ?? []
                            const picked = cur.includes(s.value)
                            return (
                              <button
                                key={s.value}
                                type="button"
                                className={'mon-field-chip' + (picked ? ' on' : '')}
                                onClick={() => patchCfg({
                                  allowedValues: picked ? cur.filter((x) => x !== s.value) : [...cur, s.value],
                                })}
                              >
                                <span>{s.value}</span>
                                <span className="small muted">({s.count})</span>
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {config.mode === 'visual_pattern' && (
                  <div className="mon-form-2">
                    <div className="mon-form-row">
                      <label>规则类型</label>
                      <select
                        value={String(config.patternType ?? 'prefix')}
                        onChange={(e) => patchCfg({ patternType: e.target.value })}
                      >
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
                        <input
                          type="text"
                          value={String(config.patternValue ?? '')}
                          onChange={(e) => patchCfg({ patternValue: e.target.value })}
                          placeholder="输入前缀 / 后缀 / 关键词"
                        />
                      </div>
                    )}
                    {config.patternType === 'length_range' && (
                      <div className="mon-form-2">
                        <div className="mon-form-row">
                          <label>最小长度</label>
                          <input
                            type="number"
                            min={0}
                            step={1}
                            value={config.minLength == null ? '' : Number(config.minLength)}
                            onChange={(e) => {
                              const raw = e.target.value
                              const n = Number(raw)
                              patchCfg({ minLength: raw === '' ? null : (Number.isFinite(n) ? n : config.minLength) })
                            }}
                          />
                        </div>
                        <div className="mon-form-row">
                          <label>最大长度</label>
                          <input
                            type="number"
                            min={0}
                            step={1}
                            value={config.maxLength == null ? '' : Number(config.maxLength)}
                            onChange={(e) => {
                              const raw = e.target.value
                              const n = Number(raw)
                              patchCfg({ maxLength: raw === '' ? null : (Number.isFinite(n) ? n : config.maxLength) })
                            }}
                          />
                        </div>
                      </div>
                    )}
                    {config.patternType === 'number_range' && (
                      <div className="mon-form-2">
                        <div className="mon-form-row">
                          <label>最小值</label>
                          <input
                            type="number"
                            step="any"
                            value={config.minValue == null ? '' : Number(config.minValue)}
                            onChange={(e) => {
                              const raw = e.target.value
                              const n = Number(raw)
                              patchCfg({ minValue: raw === '' ? null : (Number.isFinite(n) ? n : config.minValue) })
                            }}
                          />
                        </div>
                        <div className="mon-form-row">
                          <label>最大值</label>
                          <input
                            type="number"
                            step="any"
                            value={config.maxValue == null ? '' : Number(config.maxValue)}
                            onChange={(e) => {
                              const raw = e.target.value
                              const n = Number(raw)
                              patchCfg({ maxValue: raw === '' ? null : (Number.isFinite(n) ? n : config.maxValue) })
                            }}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {config.mode === 'regex' && (() => {
                  const fieldName = String(config.field ?? '')
                  const colMeta = (table?.columns ?? []).find((c) => c.name === fieldName)
                  return (
                    <div className="mon-form-row" style={{ gap: 8 }}>
                      <AiRegexGenerator
                        tableId={table?.id ?? null}
                        field={fieldName}
                        fieldType={colMeta?.type}
                        fieldComment={colMeta?.comment}
                        negate={Boolean(config.negate)}
                        trimBeforeCheck={Boolean(config.trimBeforeCheck ?? true)}
                        currentRegex={String(config.regex ?? '')}
                        engineOverride={engineOverride || null}
                        onGenerated={(regex) => patchCfg({ regex })}
                      />
                      <label>Spark SQL 正则表达式（RLIKE）</label>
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
                        反向匹配（命中该正则的视为异常）
                      </label>
                    </div>
                  )
                })()}

                <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap' }}>
                  <label className="mon-check-line">
                    <input
                      type="checkbox"
                      checked={Boolean(config.ignoreNull ?? true)}
                      onChange={(e) => patchCfg({ ignoreNull: e.target.checked })}
                    />
                    忽略空值（推荐：空值统一由「异常空值」统计）
                  </label>
                  <label className="mon-check-line">
                    <input
                      type="checkbox"
                      checked={Boolean(config.trimBeforeCheck ?? true)}
                      onChange={(e) => patchCfg({ trimBeforeCheck: e.target.checked })}
                    />
                    校验前去除特殊符号（空格仅去首尾，其他勾选特殊符号全清除）
                  </label>
                </div>
              </div>
            )}

            {/* ---- Module 3: format_spec ---- */}
            {module === 'format_spec' && (
              <div className="mon-card" style={{ background: 'var(--bg-2)' }}>
                <div className="small muted">
                  默认检测被监控表全部字段；点击字段芯片可排除个别允许含特殊字符的字段。当前特殊字符表已启用 {specialChars.filter((c) => c.enabled).length} 项特殊字符。
                </div>
                <div className="mon-form-row">
                  <label>监控字段（绿色为监控中，点击可排除）</label>
                  <div className="mon-field-chips">
                    {(table?.columns ?? []).map((c) => {
                      const excluded = ((config.excludedFields as string[] | undefined) ?? []).includes(c.name)
                      return (
                        <button
                          key={c.name}
                          type="button"
                          className={'mon-field-chip ' + (excluded ? 'excluded' : 'on')}
                          onClick={() => toggleExcluded(c.name)}
                        >
                          {c.name}
                        </button>
                      )
                    })}
                  </div>
                </div>
                <div className="mon-form-row">
                  <label>限定检测字符（留空表示使用特殊字符表中所有已启用字符）</label>
                  <div className="mon-field-chips">
                    {specialChars.filter((c) => c.enabled).map((ch) => {
                      const codes = (config.charCodes as string[] | undefined) ?? []
                      const picked = codes.includes(ch.code)
                      return (
                        <button
                          key={ch.code}
                          type="button"
                          className={'mon-field-chip' + (picked ? ' on' : '')}
                          onClick={() => patchCfg({
                            charCodes: picked ? codes.filter((x) => x !== ch.code) : [...codes, ch.code],
                          })}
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

            {/* ---- Module 4: multi_source_diff ---- */}
            {module === 'multi_source_diff' && (
              <div className="mon-card" style={{ background: 'var(--bg-2)' }}>
                <div className="small">
                  当前被监控表主键：
                  {table?.primaryKeys.length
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
                      placeholder="点击选择要对比的其他数据源表"
                    />
                    <button type="button" className="btn primary" onClick={() => setExtPicker(true)}>
                      选择目标表
                    </button>
                  </div>
                </div>

                {!!config.targetDatasetId && (table?.primaryKeys.length ?? 0) > 0 && (
                  <>
                    <div className="mon-form-row">
                      <label>目标表主键映射 {loadingExtCols && <Loader2 size={12} className="spin" />}</label>
                      {table!.primaryKeys.map((pk, idx) => {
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
                        对比字段映射（可一次对比多个字段）
                        <button
                          type="button"
                          className="btn"
                          style={{ height: 22, marginLeft: 'auto' }}
                          onClick={() => {
                            const tgtSet = new Set(extCols.map((c) => c.name))
                            const auto = (table?.columns ?? [])
                              .filter((c) => !table?.primaryKeys.includes(c.name) && tgtSet.has(c.name))
                              .map((c) => ({ sourceField: c.name, targetField: c.name }))
                            if (auto.length) patchCfg({ fieldMappings: auto })
                          }}
                        >
                          <Wand2 size={11} />按同名自动配对
                        </button>
                        <button
                          type="button"
                          className="btn"
                          style={{ height: 22 }}
                          onClick={() => patchCfg({ fieldMappings: [...mappings, { sourceField: '', targetField: '' }] })}
                        >
                          <Plus size={11} />添加字段对比
                        </button>
                      </label>
                      {mappings.length === 0 && <div className="small muted">点击「添加字段对比」配置要比较差异的字段</div>}
                      {mappings.map((m, idx) => (
                        <div key={idx} className="mon-map-row">
                          <select
                            value={m.sourceField}
                            onChange={(e) => {
                              const next = mappings.map((x, i) => (i === idx ? { ...x, sourceField: e.target.value } : x))
                              patchCfg({ fieldMappings: next })
                            }}
                          >
                            <option value="">被监控表字段…</option>
                            {(table?.columns ?? []).map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
                          </select>
                          <ArrowRight size={14} className="muted" />
                          <select
                            value={m.targetField}
                            onChange={(e) => {
                              const next = mappings.map((x, i) => (i === idx ? { ...x, targetField: e.target.value } : x))
                              patchCfg({ fieldMappings: next })
                            }}
                          >
                            <option value="">目标表字段…</option>
                            {m.targetField && !extCols.some((c) => c.name === m.targetField) && (
                              <option value={m.targetField}>{m.targetField}（已保存）</option>
                            )}
                            {extCols.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
                          </select>
                          <button
                            type="button"
                            className="icon-btn"
                            onClick={() => patchCfg({ fieldMappings: mappings.filter((_, i) => i !== idx) })}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      ))}
                    </div>

                    <div className="mon-form-row">
                      <label>可选：目标表前置过滤条件（Spark SQL WHERE 条件，省略 WHERE）</label>
                      <SparkWhereEditor
                        value={String(config.targetFilterSql ?? '')}
                        onChange={(next) => patchCfg({ targetFilterSql: next })}
                        columns={extCols}
                        label="对比目标表过滤条件"
                        placeholder={"例如：is_b_product = 0\n  AND status <> 'deleted'（留空表示对比目标表全量记录）"}
                      />
                    </div>
                  </>
                )}

                <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap' }}>
                  <label className="mon-check-line">
                    <input
                      type="checkbox"
                      checked={Boolean(config.normalizeCompare ?? true)}
                      onChange={(e) => patchCfg({ normalizeCompare: e.target.checked })}
                    />
                    对比前清洗特殊符号（空格仅去首尾，其他勾选全清除）且 NULL 与空串视为等价（推荐）
                  </label>
                  <label className="mon-check-line">
                    <input
                      type="checkbox"
                      checked={Boolean(config.includeUnmatched ?? false)}
                      onChange={(e) => patchCfg({ includeUnmatched: e.target.checked })}
                    />
                    将目标表未匹配的主键也计入异常（默认仅对比双边重合部分差异）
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

            {/* ---- Module 5: missing_value ---- */}
            {module === 'missing_value' && (
              <div className="mon-card" style={{ background: 'var(--bg-2)' }}>
                <div className="mon-form-row">
                  <label>监控字段（默认全选，点击可排除允许为空的字段）</label>
                  <div className="mon-field-chips">
                    {(table?.columns ?? []).map((c) => {
                      const excluded = ((config.excludedFields as string[] | undefined) ?? []).includes(c.name)
                      return (
                        <button
                          key={c.name}
                          type="button"
                          className={'mon-field-chip ' + (excluded ? 'excluded' : 'on')}
                          onClick={() => toggleExcluded(c.name)}
                        >
                          {c.name}
                        </button>
                      )
                    })}
                  </div>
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

            {/* ---- Module 7: custom_sql ---- */}
            {module === 'custom_sql' && (
              <CustomSqlConfigEditor
                table={table}
                config={config}
                engineOverride={engineOverride}
                defaultEngine={defaultEngine}
                onPatchConfig={patchCfg}
              />
            )}

            <div className="mon-form-row">
              <label>备注</label>
              <input
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="可选：说明业务监控口径或整改负责人"
              />
            </div>

            {/* Live Spark SQL Preview */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <button type="button" className="btn" disabled={previewing} onClick={() => { void runPreview() }}>
                  {previewing ? <Loader2 size={13} className="spin" /> : <Code2 size={13} />}
                  预览生成的 Spark SQL
                </button>
                {preview && (
                  <div className="seg" style={{ margin: 0 }}>
                    <button type="button" className={previewTab === 'summary' ? 'on' : ''} onClick={() => setPreviewTab('summary')} style={{ padding: '0 10px' }}>
                      汇总 SQL
                    </button>
                    <button type="button" className={previewTab === 'detail' ? 'on' : ''} onClick={() => setPreviewTab('detail')} style={{ padding: '0 10px' }}>
                      明细 SQL
                    </button>
                    {Object.keys(preview.extraSqls ?? {}).map((k) => (
                      <button
                        key={k}
                        type="button"
                        className={previewTab === k ? 'on' : ''}
                        onClick={() => setPreviewTab(k)}
                        style={{ padding: '0 10px' }}
                      >
                        {k === 'topInvalid' ? (module === 'invalid_code' ? 'Top 异常编码 SQL' : 'Top 非法值 SQL') : k === 'byField' ? '按字段 SQL' : k === 'byChar' ? '按字符 SQL' : k}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {preview && (
                <pre className="mon-sql-pre" style={{ maxHeight: 200 }}>
                  {previewTab === 'summary'
                    ? preview.summarySql
                    : previewTab === 'detail'
                      ? preview.detailSql
                      : (preview.extraSqls?.[previewTab] ?? preview.summarySql)}
                </pre>
              )}
            </div>
          </div>
          <div className="mon-modal-foot">
            <button type="button" className="btn" onClick={onClose}>取消</button>
            <button type="button" className="btn primary" disabled={saving || tables.length === 0 || unmappedStdKeys.length > 0} onClick={() => { void submit() }}>
              {saving && <Loader2 size={13} className="spin" />}
              {initial ? '保存规则' : '创建规则'}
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
