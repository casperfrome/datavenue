import {
  BarChart3,
  Code2,
  Edit3,
  ExternalLink,
  Loader2,
  Play,
  Plus,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import {
  api,
  errorText,
  type MonitorEngine,
  type MonitorModule,
  type MonitorRule,
  type MonitorSpecialChar,
  type MonitorSqlPreview,
  type MonitorStandardPk,
  type MonitorTable,
  type RatioThresholdsSettings,
} from '../../api'
import { monitorRuleDashboardUrl } from '../../route'
import {
  AnomalyKindBadge,
  DeltaBadge,
  EngineBadge,
  StatusBadge,
  formatPct,
  formatTime,
} from './BiCharts'
import { MODULE_META, summarizeRuleConfig } from './monitorMeta'
import {
  classifyRatioSeverity,
  classifySuspectedSeverity,
  formatRatioText,
  formatThresholdPct,
  isRatioModule,
  normalizeGlobalRatioThresholds,
  resolveAnomalyKind,
  resolveThresholds,
  severityVisual,
} from './ratioSeverity'
import { GlobalRatioThresholdsModal } from './RatioThresholdControls'
import RuleFormModal from './RuleFormModal'
import SqlPreviewModal from './SqlPreviewModal'

export default function ModuleWorkspace({
  module,
  tables,
  standardPks,
  rules,
  specialChars,
  defaultEngine,
  ratioThresholds,
  running,
  onTriggerRun,
  onDataChanged,
  onGoTables,
  onGoStandardPks,
}: {
  module: MonitorModule
  tables: MonitorTable[]
  standardPks: MonitorStandardPk[]
  rules: MonitorRule[]
  specialChars: MonitorSpecialChar[]
  defaultEngine: MonitorEngine
  ratioThresholds?: RatioThresholdsSettings
  running: boolean
  onTriggerRun: (req: { ruleIds?: number[]; module?: MonitorModule; tableId?: number; forceRefresh?: boolean }) => Promise<void>
  onDataChanged: () => Promise<void>
  onGoTables: () => void
  onGoStandardPks: () => void
}) {
  const meta = MODULE_META[module]
  const Icon = meta.icon
  const [tableFilter, setTableFilter] = useState<string>('')
  const [editingRule, setEditingRule] = useState<MonitorRule | 'new' | null>(null)
  const [thresholdModalOpen, setThresholdModalOpen] = useState(false)
  const ratioMod = isRatioModule(module)
  const globalNorm = normalizeGlobalRatioThresholds(ratioThresholds)
  const [sqlModal, setSqlModal] = useState<{
    rule: MonitorRule
    preview: MonitorSqlPreview
    loading?: boolean
  } | null>(null)
  const [error, setError] = useState<string | null>(null)

  const moduleRules = useMemo(
    () => rules.filter((r) => r.module === module && (!tableFilter || String(r.tableId) === tableFilter)),
    [rules, module, tableFilter],
  )

  const openRuleSql = async (rule: MonitorRule, engine?: MonitorEngine) => {
    setError(null)
    try {
      const preview = await api.previewMonitorSql({
        module: rule.module,
        tableId: rule.tableId,
        engineOverride: engine ?? rule.effectiveEngine,
        config: rule.config,
      })
      setSqlModal({ rule, preview })
    } catch (e) {
      setError(errorText(e))
    }
  }

  const toggleRule = async (rule: MonitorRule) => {
    try {
      await api.updateMonitorRule(rule.id, { enabled: !rule.enabled })
      await onDataChanged()
    } catch (e) {
      setError(errorText(e))
    }
  }

  const removeRule = async (rule: MonitorRule) => {
    if (!window.confirm(`确定删除监控规则「${rule.name}」？`)) return
    try {
      await api.deleteMonitorRule(rule.id)
      await onDataChanged()
    } catch (e) {
      setError(errorText(e))
    }
  }

  const enabledCount = moduleRules.filter((r) => r.enabled).length
  const anomalyCount = moduleRules.filter((r) => r.enabled && r.latestResult?.status === 'anomaly').length
  const suspectedCount = moduleRules.filter(
    (r) => r.enabled && r.latestResult?.status === 'observed' && ((r.latestResult?.anomalyRows ?? 0) > 0 || Boolean(r.latestResult?.emptyFailed)),
  ).length
  const errorCount = moduleRules.filter((r) => r.enabled && r.latestResult?.status === 'error').length

  return (
    <>
      <div className="mon-head">
        <div className="mon-head-title">
          <h1><Icon size={18} />{meta.title}</h1>
          <span className="mon-head-sub">
            {meta.subtitle}
            {moduleRules.length > 0 && (
              <>
                {' '}· 共 {moduleRules.length} 条规则（启用 {enabledCount}
                {anomalyCount > 0 ? ` · 明确异常 ${anomalyCount}` : ''}
                {suspectedCount > 0 ? ` · 疑似异常 ${suspectedCount}` : ''}
                {errorCount > 0 ? ` · 失败 ${errorCount}` : ''}），点击规则右侧「查看看板」可在独立标签页打开详细分析看板。
              </>
            )}
          </span>
        </div>
        <div className="mon-actions">
          {ratioMod && (
            <button
              type="button"
              className="btn"
              onClick={() => setThresholdModalOpen(true)}
              title="自定义异常空值 / 多源差异的严重程度比例阈值（全局默认）"
            >
              <SlidersHorizontal size={12} />
              阈值设置（{formatThresholdPct(globalNorm[module].warnRate)} / {formatThresholdPct(globalNorm[module].criticalRate)}）
            </button>
          )}
          <select
            className="mon-select-compact"
            value={tableFilter}
            onChange={(e) => setTableFilter(e.target.value)}
            aria-label="按被监控表筛选"
          >
            <option value="">全部被监控表</option>
            {tables.map((t) => <option key={t.id} value={t.id}>{t.datasetName}</option>)}
          </select>
          <button
            type="button"
            className="btn"
            disabled={running || enabledCount === 0}
            onClick={() => {
              void onTriggerRun(tableFilter ? { module, tableId: Number(tableFilter) } : { module })
            }}
          >
            {running ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
            {tableFilter ? '执行当前表' : '执行本模块'}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={tables.length === 0}
            onClick={() => setEditingRule('new')}
          >
            <Plus size={14} />新建规则
          </button>
        </div>
      </div>

      {error && <div className="mon-inline-err">{error}</div>}

      {tables.length === 0 ? (
        <div className="mon-empty">
          <div>还没有配置被监控表</div>
          <div className="small">请先到「被监控表管理」添加观远数据集及主键，再为「{meta.title}」创建规则。</div>
          <button type="button" className="btn primary" onClick={onGoTables}>前往被监控表管理</button>
        </div>
      ) : moduleRules.length === 0 ? (
        <div className="mon-empty">
          <Icon size={24} />
          <div>「{meta.title}」下暂无监控规则</div>
          <button type="button" className="btn primary" onClick={() => setEditingRule('new')}>
            <Plus size={14} />新建第一条{meta.title}规则
          </button>
        </div>
      ) : (
        <div className="mon-rule-list">
          {moduleRules.map((rule) => {
            const lr = rule.latestResult
            const kind = resolveAnomalyKind(rule.module, rule.anomalyKind ?? lr?.anomalyKind, rule.config)
            const isSuspected = kind === 'suspected'
            const effTh = resolveThresholds(rule.module, rule.config, ratioThresholds, rule.effectiveThresholds ?? lr?.effectiveThresholds, kind)
            const activeSev = lr && lr.status !== 'error'
              ? (isSuspected
                ? classifySuspectedSeverity(lr.anomalyRows)
                : ratioMod
                  ? (lr.severity && lr.severity !== 'error'
                    ? lr.severity
                    : classifyRatioSeverity(lr.anomalyRate, effTh, lr.anomalyRows))
                  : null)
              : null
            const sevVis = activeSev ? severityVisual(activeSev) : null
            const statusCls = sevVis
              ? sevVis.pillCls
              : (lr?.status ? `status-${lr.status}` : 'status-pending')
            const dashUrl = monitorRuleDashboardUrl(rule.id)
            const ratioWord = rule.module === 'missing_value' ? '空值' : '不一致'
            return (
              <div
                key={rule.id}
                className={`mon-rule-card ${statusCls}` + (!rule.enabled ? ' disabled' : '')}
              >
                <div className="mon-rule-top">
                  <div className="mon-rule-top-main">
                    <a
                      href={dashUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mon-rule-name-link"
                      title={rule.name}
                    >
                      {rule.name}
                    </a>
                    <AnomalyKindBadge kind={kind} module={rule.module} compact />
                    <StatusBadge status={lr?.status} severity={activeSev} />
                    <EngineBadge engine={rule.effectiveEngine} />
                    {!rule.enabled && <span className="tag">已停用</span>}
                    {lr && lr.status !== 'error' && (
                      ratioMod && sevVis ? (
                        <span
                          className={`mon-ratio-pill ${sevVis.miniCls}`}
                          title={isSuspected
                            ? '疑似异常：仅观察情况，0% 绿色正常，非零比例统一灰色展示'
                            : effTh
                              ? `生效阈值：警告 ≥ ${formatThresholdPct(effTh.warnRate)}，严重 ≥ ${formatThresholdPct(effTh.criticalRate)}${effTh.isCustom ? '（自定义）' : '（全局默认）'}`
                              : undefined}
                        >
                          {formatRatioText(lr.anomalyRows, lr.totalRows, lr.anomalyRate)} {ratioWord}
                        </span>
                      ) : lr.emptyFailed ? (
                        <span className={'mon-rule-stat num ' + (isSuspected ? 'suspected' : 'bad')}>
                          {isSuspected ? '疑似空结果（0 行）' : '空结果异常（0 行）'}
                        </span>
                      ) : (
                        <span
                          className={'mon-rule-stat num ' + (lr.anomalyRows > 0 ? (isSuspected ? 'suspected' : 'bad') : 'ok')}
                        >
                          {lr.anomalyRows.toLocaleString()} / {lr.totalRows.toLocaleString()} {isSuspected ? '疑似命中' : '异常'}（{formatPct(lr.anomalyRate)}）
                        </span>
                      )
                    )}
                    <DeltaBadge delta={lr?.deltaAnomalies} />
                  </div>
                  <div className="mon-rule-actions">
                    <a
                      href={dashUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn mon-btn-dashboard"
                      title="在新标签页打开此规则的独立监控看板"
                    >
                      <BarChart3 size={12} />
                      查看看板
                      <ExternalLink size={11} />
                    </a>
                    <button
                      type="button"
                      className="btn primary"
                      disabled={running}
                      onClick={() => { void onTriggerRun({ ruleIds: [rule.id] }) }}
                      title="手动执行此规则"
                    >
                      <Play size={12} />执行
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => { void openRuleSql(rule) }}
                      title="查看底层生成的 Spark SQL"
                    >
                      <Code2 size={12} />SQL
                    </button>
                    <button type="button" className="btn" onClick={() => setEditingRule(rule)}>
                      <Edit3 size={12} />编辑
                    </button>
                    <button type="button" className="btn" onClick={() => { void toggleRule(rule) }}>
                      {rule.enabled ? '停用' : '启用'}
                    </button>
                    <button
                      type="button"
                      className="btn mon-btn-danger"
                      onClick={() => { void removeRule(rule) }}
                      title="删除规则"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
                <div className="mon-rule-meta">
                  <span>
                    表：<code>{rule.datasetName}</code>
                    {rule.tableDescription && (
                      <span className="mon-table-desc-inline" title={rule.tableDescription}>
                        {rule.tableDescription}
                      </span>
                    )}
                  </span>
                  {rule.primaryKeys.length > 0 && <span>主键：<code>{rule.primaryKeys.join(' + ')}</code></span>}
                  <span>{summarizeRuleConfig(rule)}</span>
                  {lr && <span style={{ marginLeft: 'auto' }}>最近执行：{formatTime(lr.executedAt)}（{lr.elapsedMs}ms）</span>}
                </div>
                {lr?.status === 'error' && lr.error && (
                  <div className="mon-rule-err-snippet" title={lr.error}>
                    最近执行失败：{lr.error}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {editingRule && (
        <RuleFormModal
          module={module}
          tables={tables}
          standardPks={standardPks}
          specialChars={specialChars}
          defaultEngine={defaultEngine}
          globalThresholds={ratioThresholds}
          initial={editingRule === 'new' ? null : editingRule}
          onSaved={async () => {
            setEditingRule(null)
            await onDataChanged()
          }}
          onClose={() => setEditingRule(null)}
          onGoStandardPks={onGoStandardPks}
        />
      )}

      {thresholdModalOpen && ratioMod && (
        <GlobalRatioThresholdsModal
          thresholds={ratioThresholds}
          focusModule={module}
          onSaved={onDataChanged}
          onClose={() => setThresholdModalOpen(false)}
        />
      )}

      {sqlModal && (
        <SqlPreviewModal
          title={`${sqlModal.rule.name} · 底层 Spark SQL`}
          engine={sqlModal.preview.engine}
          summarySql={sqlModal.preview.summarySql}
          detailSql={sqlModal.preview.detailSql}
          extraSqls={sqlModal.preview.extraSqls}
          switchingEngine={sqlModal.loading}
          onSwitchEngine={async (nextEngine) => {
            setSqlModal((m) => (m ? { ...m, loading: true } : null))
            try {
              const next = await api.previewMonitorSql({
                module: sqlModal.rule.module,
                tableId: sqlModal.rule.tableId,
                engineOverride: nextEngine,
                config: sqlModal.rule.config,
              })
              setSqlModal({ rule: sqlModal.rule, preview: next, loading: false })
              return next
            } catch (e) {
              setError(errorText(e))
              setSqlModal((m) => (m ? { ...m, loading: false } : null))
              return null
            }
          }}
          onClose={() => setSqlModal(null)}
        />
      )}
    </>
  )
}
