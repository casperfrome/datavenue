import Editor, { type OnMount } from '@monaco-editor/react'
import {
  AlertCircle,
  CheckCircle2,
  Code2,
  Database,
  GripHorizontal,
  Loader2,
  Play,
  Sparkles,
  Table2,
  Wand2,
  X,
} from 'lucide-react'
import type * as Monaco from 'monaco-editor'
import { useCallback, useEffect, useId, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import {
  api,
  errorText,
  ident,
  type Column,
  type MonitorCustomSqlTestResult,
  type MonitorEngine,
  type MonitorStandardPkSourceDataset,
  type MonitorTable,
} from '../../api'
import { loadNames, registerCompletion } from '../../completion'
import { EngineBadge, formatPct } from './BiCharts'
import SparkWhereEditor from './SparkWhereEditor'

export default function CustomSqlConfigEditor({
  table,
  groupTableId,
  groupFilterSql = '',
  config,
  engineOverride,
  defaultEngine,
  onPatchConfig,
}: {
  table: MonitorTable | null
  groupTableId?: number | null
  groupFilterSql?: string
  config: Record<string, unknown>
  engineOverride: MonitorEngine | ''
  defaultEngine: MonitorEngine
  onPatchConfig: (patch: Record<string, unknown>) => void
}) {
  const customSql = String(config.customSql ?? '')
  const passCondition = String(config.passCondition ?? '')
  const failOnEmpty = Boolean(config.failOnEmpty ?? false)
  const probedColumns = (config.probedColumns as Column[] | undefined) ?? []
  const sourceDatasets = (config.sourceDatasets as MonitorStandardPkSourceDataset[] | undefined) ?? []
  const tableBindings = (config.tableBindings as Record<string, string> | undefined) ?? {}

  const uid = useId()
  const modelPath = `dv-custom-sql-${uid.replace(/[^A-Za-z0-9_-]/g, '')}`
  const [sqlHeight, setSqlHeight] = useState(210)
  const [focused, setFocused] = useState(false)
  const [probing, setProbing] = useState(false)
  const [testing, setTesting] = useState(false)
  const [formatting, setFormatting] = useState(false)
  const [statusMsg, setStatusMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [testResult, setTestResult] = useState<MonitorCustomSqlTestResult | null>(null)
  const [staleTest, setStaleTest] = useState(false)

  const sqlEditorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null)
  const monacoRef = useRef<typeof Monaco | null>(null)
  const passInsertRef = useRef<((snippet: string) => void) | null>(null)
  const resizeCleanupRef = useRef<(() => void) | null>(null)
  const prevTableIdRef = useRef<number | null>(table?.id ?? null)

  useEffect(() => {
    void loadNames().catch(() => {})
  }, [])

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.()
      const m = monacoRef.current
      if (m) m.editor.getModel(m.Uri.parse(modelPath))?.dispose()
    }
  }, [modelPath])

  useEffect(() => {
    sqlEditorRef.current?.layout()
  }, [sqlHeight])

  // Clear stale dry-run output if monitored table switches.
  useEffect(() => {
    const nextId = table?.id ?? null
    if (prevTableIdRef.current !== null && prevTableIdRef.current !== nextId) {
      setTestResult(null)
      setStatusMsg(null)
      setStaleTest(false)
    }
    prevTableIdRef.current = nextId
  }, [table?.id])

  const onSqlMount: OnMount = (editor, monaco) => {
    sqlEditorRef.current = editor
    monacoRef.current = monaco
    registerCompletion(monaco)
    editor.onDidFocusEditorText(() => setFocused(true))
    editor.onDidBlurEditorText(() => setFocused(false))
  }

  const insertIntoSql = (snippet: string) => {
    const editor = sqlEditorRef.current
    const monaco = monacoRef.current
    if (!editor || !monaco) {
      onPatchConfig({ customSql: customSql ? `${customSql}${snippet}` : snippet })
      setStaleTest(true)
      return
    }
    const sel = editor.getSelection()
    if (sel) {
      editor.executeEdits('insert-sql', [{ range: sel, text: snippet, forceMoveMarkers: true }])
    } else {
      const model = editor.getModel()
      if (model) {
        const end = model.getFullModelRange().getEndPosition()
        editor.executeEdits('insert-sql', [{
          range: new monaco.Range(end.lineNumber, end.column, end.lineNumber, end.column),
          text: snippet,
          forceMoveMarkers: true,
        }])
      }
    }
    editor.focus()
    setStaleTest(true)
  }

  const insertIntoPassCondition = useCallback((colName: string) => {
    const snippet = ident(colName)
    if (passInsertRef.current) {
      passInsertRef.current(snippet)
      setStaleTest(true)
      return
    }
    const cur = passCondition.trim()
    onPatchConfig({ passCondition: cur ? `${cur} ${snippet}` : snippet })
    setStaleTest(true)
  }, [onPatchConfig, passCondition])

  const startResize = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault()
    resizeCleanupRef.current?.()
    const startY = e.clientY
    const startH = sqlHeight
    document.body.classList.add('dragging')
    const onMove = (ev: MouseEvent) => {
      setSqlHeight(Math.max(120, Math.min(520, startH + ev.clientY - startY)))
    }
    const cleanup = () => {
      document.body.classList.remove('dragging')
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', cleanup)
      resizeCleanupRef.current = null
    }
    resizeCleanupRef.current = cleanup
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', cleanup)
  }

  const formatSql = async () => {
    if (!customSql.trim()) return
    setFormatting(true)
    setStatusMsg(null)
    try {
      const res = await api.formatSql(customSql)
      if (res.sql) {
        onPatchConfig({ customSql: res.sql })
      }
    } catch (e) {
      setStatusMsg({ ok: false, text: `格式化失败：${errorText(e)}` })
    } finally {
      setFormatting(false)
    }
  }

  const runProbe = async () => {
    if (!table) {
      setStatusMsg({ ok: false, text: '请先选择被监控表' })
      return
    }
    if (!customSql.trim()) {
      setStatusMsg({ ok: false, text: '请先编写自定义 Spark SQL 查询语句' })
      return
    }
    setProbing(true)
    setStatusMsg(null)
    try {
      const res = await api.probeMonitorCustomSql({
        tableId: table.id,
        ...(groupTableId != null ? { groupTableId } : {}),
        customSql,
        passCondition,
        tableBindings,
        engineOverride: engineOverride || null,
      })
      onPatchConfig({
        probedColumns: res.columns,
        sourceDatasets: res.sourceDatasets,
        sourceDatasetIds: res.datasetIds,
        usesTablePlaceholder: res.usesTablePlaceholder,
      })
      if (res.passConditionValid === false && res.passConditionError) {
        setStatusMsg({
          ok: false,
          text: `已探测到 ${res.columns.length} 个输出列，但行级通过条件有误：${res.passConditionError}`,
        })
      } else {
        setStatusMsg({
          ok: true,
          text: `探测成功（${res.engineUsed === 'spark_local' ? 'Spark Local' : '观远 Spark'} · ${res.elapsedMs}ms）：共 ${res.columns.length} 个输出列，点击下方字段芯片可直接插入到通过条件`,
        })
      }
    } catch (e) {
      setStatusMsg({ ok: false, text: errorText(e) })
    } finally {
      setProbing(false)
    }
  }

  const runTest = async () => {
    if (!table) {
      setStatusMsg({ ok: false, text: '请先选择被监控表' })
      return
    }
    if (!customSql.trim()) {
      setStatusMsg({ ok: false, text: '请先编写自定义 Spark SQL 查询语句' })
      return
    }
    if (!passCondition.trim()) {
      setStatusMsg({ ok: false, text: '请先填写行级通过条件后再试跑预览' })
      return
    }
    setTesting(true)
    setStatusMsg(null)
    try {
      const res = await api.testMonitorCustomSql({
        tableId: table.id,
        ...(groupTableId != null ? { groupTableId } : {}),
        customSql,
        passCondition,
        failOnEmpty,
        tableBindings,
        engineOverride: engineOverride || null,
        sampleLimit: 20,
      })
      onPatchConfig({
        probedColumns: res.columns,
        sourceDatasets: res.sourceDatasets,
        usesTablePlaceholder: res.usesTablePlaceholder,
      })
      setTestResult(res)
      setStaleTest(false)
    } catch (e) {
      setTestResult(null)
      setStatusMsg({ ok: false, text: errorText(e) })
    } finally {
      setTesting(false)
    }
  }

  const effectiveEngine = engineOverride || defaultEngine
  const hasAnyFilter = Boolean(table?.filterSql || groupFilterSql)
  const filterLabel = table?.filterSql && groupFilterSql
    ? '公共+组内前置过滤'
    : groupFilterSql
      ? '组内前置过滤'
      : '前置过滤'
  const tableFilterHint = table
    ? (table.ignoreBlankRows || hasAnyFilter
      ? `插入 {{table}} 占位符（展开为当前表已配置的${table.ignoreBlankRows ? '去空行' : ''}${table.ignoreBlankRows && hasAnyFilter ? '+' : ''}${hasAnyFilter ? filterLabel : ''}子查询）`
      : '插入 {{table}} 占位符（自动引用当前被监控表）')
    : '插入 {{table}} 占位符'

  const sqlPlaceholder = table
    ? `例如：\nSELECT\n \`品号\`\n,COUNT(DISTINCT NULLIF(TRIM(\`大IP名称\`), '')) AS \`ip_cnt\`\nFROM ${ident(table.datasetName)}\nGROUP BY \`品号\``
    : '请输入只读 Spark SQL 查询语句（支持 GROUP BY / 窗口函数 / 多表 JOIN）'

  const testPassed = testResult != null && testResult.anomalyRows === 0 && !testResult.emptyFailed

  return (
    <div className="mon-card" style={{ background: 'var(--bg-2)', gap: 12 }}>
      <div className="mon-form-row">
        <div className="mon-csql-label-row">
          <label style={{ margin: 0 }}>自定义只读 Spark SQL（输出待逐行校验的结果集）</label>
          <div className="mon-csql-toolbar-actions">
            {table && (
              <>
                <button
                  type="button"
                  className="btn"
                  style={{ height: 24, fontSize: 11.5, padding: '0 8px' }}
                  onClick={() => insertIntoSql('{{table}}')}
                  title={tableFilterHint}
                >
                  <Sparkles size={11} />插入 {'{{table}}'}
                </button>
                <button
                  type="button"
                  className="btn"
                  style={{ height: 24, fontSize: 11.5, padding: '0 8px' }}
                  onClick={() => insertIntoSql(ident(table.datasetName))}
                  title="插入当前被监控表原始表名（直读原表）"
                >
                  <Table2 size={11} />当前表名
                </button>
              </>
            )}
            <button
              type="button"
              className="btn"
              style={{ height: 24, fontSize: 11.5, padding: '0 8px' }}
              disabled={formatting || !customSql.trim()}
              onClick={() => { void formatSql() }}
              title="按 datavenue 规范格式化 SQL"
            >
              {formatting ? <Loader2 size={11} className="spin" /> : <Wand2 size={11} />}
              格式化
            </button>
          </div>
        </div>

        <div className={'mon-where-box' + (focused ? ' focused' : '')}>
          <div className="mon-where-bar">
            <div className="mon-where-bar-left">
              <span className="mon-where-tag">SQL</span>
              <span className="mon-where-hint">
                写表名直读原表，用 <code>{'{{table}}'}</code> 套用当前表前置过滤；支持多表 JOIN
                {effectiveEngine === 'guan_sql' ? '（观远服务端禁用 WITH，请用子查询）' : ''}
              </span>
            </div>
            <div className="mon-where-bar-right">
              <button
                type="button"
                className="mon-where-check-btn"
                disabled={probing || testing || !table || !customSql.trim()}
                onClick={() => { void runProbe() }}
                title="解析 SQL 并探测输出列，用于下方通过条件字段补全"
              >
                {probing ? <Loader2 size={11} className="spin" /> : <Code2 size={11} />}
                探测字段
              </button>
              <button
                type="button"
                className="mon-where-check-btn primary"
                disabled={testing || probing || !table || !customSql.trim() || !passCondition.trim()}
                onClick={() => { void runTest() }}
                title="真实执行汇总与前 20 条不通过样本预览"
              >
                {testing ? <Loader2 size={11} className="spin" /> : <Play size={11} />}
                试跑预览
              </button>
            </div>
          </div>

          <div className="mon-where-editor-area" style={{ height: sqlHeight }}>
            {!customSql && (
              <div className="mon-where-placeholder" aria-hidden="true">
                {sqlPlaceholder}
              </div>
            )}
            <Editor
              path={modelPath}
              defaultLanguage="sql"
              value={customSql}
              height={sqlHeight}
              onMount={onSqlMount}
              onChange={(next) => {
                const str = next ?? ''
                if (str !== customSql) {
                  onPatchConfig({ customSql: str })
                  setStaleTest(true)
                }
              }}
              options={{
                minimap: { enabled: false },
                lineNumbers: 'on',
                lineNumbersMinChars: 3,
                glyphMargin: false,
                folding: false,
                lineDecorationsWidth: 6,
                scrollBeyondLastLine: false,
                overviewRulerLanes: 0,
                overviewRulerBorder: false,
                renderLineHighlight: 'line',
                wordWrap: 'on',
                fontSize: 12.5,
                lineHeight: 20,
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                tabSize: 2,
                padding: { top: 8, bottom: 8 },
                fixedOverflowWidgets: true,
                automaticLayout: true,
                quickSuggestions: { other: true, comments: false, strings: false },
                suggestOnTriggerCharacters: true,
                scrollbar: {
                  verticalScrollbarSize: 8,
                  horizontalScrollbarSize: 8,
                },
              }}
            />
          </div>

          <div
            className="mon-where-resize"
            role="separator"
            aria-orientation="horizontal"
            aria-label="拖拽调整 SQL 编辑框高度"
            title="上下拖拽调整高度（双击恢复默认）"
            onMouseDown={startResize}
            onDoubleClick={() => setSqlHeight(210)}
          >
            <GripHorizontal size={13} />
          </div>
        </div>

        {sourceDatasets.length > 0 && (
          <div className="mon-csql-sources">
            <Database size={12} style={{ color: 'var(--mon-muted)', flex: 'none' }} />
            <span className="small muted">识别来源表：</span>
            {sourceDatasets.map((s) => (
              <span key={s.datasetId} className="tag" style={{ fontFamily: 'var(--mono)' }}>
                {s.datasetName}
              </span>
            ))}
            {Boolean(config.usesTablePlaceholder) && (
              <span className="tag" style={{ background: '#eff6ff', color: '#1d4ed8' }}>
                已套用 {'{{table}}'} 前置过滤
              </span>
            )}
          </div>
        )}
      </div>

      {probedColumns.length > 0 && (
        <div className="mon-form-row">
          <label>
            SQL 输出字段（点击插入到下方「行级通过条件」，共 {probedColumns.length} 列）
          </label>
          <div className="mon-field-chips">
            {probedColumns.map((c) => (
              <button
                key={c.name}
                type="button"
                className="mon-field-chip"
                onClick={() => insertIntoPassCondition(c.name)}
                title={c.comment ? `${c.type} · ${c.comment}（点击插入到通过条件）` : `${c.type}（点击插入到通过条件）`}
              >
                <span style={{ fontFamily: 'var(--mono)' }}>{c.name}</span>
                <span className="small muted">{c.type}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="mon-form-row">
        <label>行级通过条件（必填 · Spark SQL 布尔表达式）</label>
        <SparkWhereEditor
          value={passCondition}
          onChange={(next) => {
            onPatchConfig({ passCondition: next })
            setStaleTest(true)
          }}
          columns={probedColumns}
          label="行级通过条件"
          tag="PASS WHEN"
          hint="仅求值为 TRUE 的行算通过；FALSE 与 NULL 均计为不通过（省略 WHERE）"
          required
          placeholder="例如：big_ip_cnt <= 1 AND season_cnt <= 1 AND small_cat_cnt <= 1"
          defaultHeight={96}
          minHeight={72}
          maxHeight={260}
          onRegisterInsert={(fn) => { passInsertRef.current = fn }}
        />
      </div>

      <label className="mon-check-line">
        <input
          type="checkbox"
          checked={failOnEmpty}
          onChange={(e) => {
            onPatchConfig({ failOnEmpty: e.target.checked })
            setStaleTest(true)
          }}
        />
        空结果（SQL 返回 0 行）视为异常（默认 0 行视为通过；开启后可防止上游意外空表静默通过）
      </label>

      {statusMsg && (
        <div className={statusMsg.ok ? 'mon-inline-ok' : 'mon-inline-err'} role={statusMsg.ok ? 'status' : 'alert'}>
          {statusMsg.text}
        </div>
      )}

      {testResult && (
        <div className={'mon-spk-check-card ' + (testPassed ? 'ok' : 'bad')}>
          <div className="mon-spk-check-head">
            {testPassed ? <CheckCircle2 size={14} /> : <AlertCircle size={14} />}
            <strong style={{ flex: 1 }}>
              {testResult.emptyFailed
                ? '试跑未通过：SQL 返回 0 行（已触发「空结果视为异常」）'
                : testPassed
                  ? `试跑全部通过：共校验 ${testResult.totalRows.toLocaleString()} 行，全部满足通过条件`
                  : `试跑发现 ${testResult.anomalyRows.toLocaleString()} 行不通过（共 ${testResult.totalRows.toLocaleString()} 行）`}
              {staleTest && <span className="small muted" style={{ marginLeft: 8, fontWeight: 400 }}>（配置已变更，可重新试跑）</span>}
            </strong>
            <EngineBadge engine={testResult.engineUsed} />
            <span className="small muted num">{testResult.elapsedMs}ms</span>
            <button type="button" className="icon-btn" onClick={() => setTestResult(null)} title="收起试跑结果">
              <X size={13} />
            </button>
          </div>

          <div className="mon-spk-check-stats">
            <span>总校验行：<strong className="num">{testResult.totalRows.toLocaleString()}</strong></span>
            <span>通过行：<strong className="num" style={{ color: '#15803d' }}>{testResult.passedRows.toLocaleString()}</strong></span>
            <span>
              不通过行：
              <strong className="num" style={{ color: testResult.anomalyRows > 0 ? '#dc2626' : '#15803d' }}>
                {testResult.anomalyRows.toLocaleString()}
              </strong>
            </span>
            <span>通过率：<strong className="num">{formatPct(testResult.passRate)}</strong></span>
          </div>

          {testResult.sampleRows.length > 0 && testResult.sampleColumns.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div className="small muted">
                不通过样本预览（最多展示前 {testResult.sampleRows.length} 行）：
              </div>
              <div className="mon-table-wrap" style={{ maxHeight: 220, overflowY: 'auto' }}>
                <table className="mon-table">
                  <thead>
                    <tr>
                      {testResult.sampleColumns.map((c) => <th key={c.key}>{c.label}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {testResult.sampleRows.map((row, idx) => (
                      <tr key={idx}>
                        {testResult.sampleColumns.map((c) => {
                          const v = row[c.key]
                          return (
                            <td key={c.key}>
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
      )}
    </div>
  )
}
