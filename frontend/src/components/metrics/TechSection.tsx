import Editor, { type OnMount } from '@monaco-editor/react'
import { CircleAlert, Loader2, Save, WandSparkles } from 'lucide-react'
import type * as Monaco from 'monaco-editor'
import { useEffect, useRef, useState } from 'react'
import { api, errorText } from '../../api'
import { METRIC_MODEL, registerCompletion } from '../../completion'
import {
  ADDITIVITY, CODE_RULE, atomicInfo, depsOf, derivedInfo, shortTime, statusOf, useMetricStore, type Additivity, type Metric, type Tech,
} from '../../metrics'
import type { Alias } from '../../metricSql'
import { IconButton } from '../Tooltip'
import FormulaView from './FormulaView'
import { StatusBadge } from './Status'
import { useTables } from './tables'

function useDebounced<T>(value: T, ms: number) {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

/** 技术实现: where the SQL stands against the definition, the SQL itself, and what it computes. */
export default function TechSection({ ref, metric, draft, onDraft, dirty, note, onNote, error, saving, onSave, onConfirm, onOpen }: {
  ref?: React.Ref<HTMLElement>
  metric: Metric
  draft: Tech
  onDraft: (patch: Partial<Tech>) => void
  dirty: boolean
  note: string
  onNote: (note: string) => void
  error: string | null
  saving: boolean
  onSave: () => void
  onConfirm: () => void
  onOpen: (id: string) => void
}) {
  const s = useMetricStore()
  const kind = metric.kind
  const [formatting, setFormatting] = useState(false)
  const [formatError, setFormatError] = useState<string | null>(null)
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null)
  const monacoRef = useRef<typeof Monaco | null>(null)

  const sql = useDebounced(draft.sql, 200)
  const info = kind === 'atomic'
    ? atomicInfo({ sql, code: draft.code, timeField: draft.timeField })
    : derivedInfo(s, { sql, code: draft.code, id: metric.id })

  // Underline a parse error in the editor.
  useEffect(() => {
    const ed = editorRef.current, monaco = monacoRef.current
    const model = ed?.getModel()
    if (!model || !monaco) return
    const markers: Monaco.editor.IMarkerData[] = []
    if (info.error && info.sql.trim() && model.getValue() === info.sql) {
      const p = model.getPositionAt(info.error.pos)
      markers.push({ severity: monaco.MarkerSeverity.Error, message: info.error.message, startLineNumber: p.lineNumber,
        startColumn: p.column, endLineNumber: p.lineNumber, endColumn: p.column + 1 })
    }
    monaco.editor.setModelMarkers(model, 'metric', markers)
  }, [info])

  // Date columns of the fact table are the time field's candidates.
  const tables = useTables(kind === 'atomic' && 'facts' in info ? info.facts : [])
  const dateCols = Object.values(tables).flatMap((t) => t?.columns ?? [])
    .filter((c) => /DATE|TIME/i.test(c.type) || /date|time|_dt$|^dt$/i.test(c.name))

  const format = async () => {
    const ed = editorRef.current, model = ed?.getModel()
    if (!ed || !model || !model.getValue().trim()) return
    const version = model.getVersionId()
    setFormatting(true)
    setFormatError(null)
    try {
      const result = await api.formatSql(model.getValue())
      if (model.isDisposed() || model.getVersionId() !== version || result.sql === model.getValue()) return
      ed.pushUndoStop()
      ed.executeEdits('format-sql', [{ range: model.getFullModelRange(), text: result.sql, forceMoveMarkers: true }])
      ed.pushUndoStop()
    } catch (e) {
      setFormatError(`格式化失败：${errorText(e)}`)
    } finally {
      setFormatting(false)
    }
  }
  const formatRef = useRef(format)
  useEffect(() => { formatRef.current = format })

  const onMount: OnMount = (editor, monaco) => {
    editorRef.current = editor
    monacoRef.current = monaco
    registerCompletion(monaco)
    editor.addAction({
      id: 'dv.metricFormat', label: '格式化 SQL', keybindings: [monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF],
      contextMenuGroupId: '1_modification', contextMenuOrder: 1, run: () => formatRef.current(),
    })
  }

  const fixAlias = (alias: Alias) => {
    const ed = editorRef.current, model = ed?.getModel()
    if (!ed || !model || model.getValue() !== info.sql || !CODE_RULE.test(draft.code)) return
    const a = model.getPositionAt(alias.s), b = model.getPositionAt(alias.e)
    ed.pushUndoStop()
    ed.executeEdits('metric-alias', [{ range: { startLineNumber: a.lineNumber, startColumn: a.column, endLineNumber: b.lineNumber,
      endColumn: b.column }, text: draft.code }])
    ed.pushUndoStop()
  }

  const jump = (pos: number) => {
    const ed = editorRef.current, model = ed?.getModel()
    if (!ed || !model) return
    const p = model.getPositionAt(pos)
    ed.setPosition(p)
    ed.revealPositionInCenter(p)
    ed.focus()
  }

  const status = statusOf(metric)
  const lastTech = [...metric.history].reverse().find((h) => h.kind === 'sql' || h.kind === 'confirm')
  const pending = metric.history.filter((h) => h.kind === 'spec' && (!lastTech || h.at > lastTech.at))
  const latest = pending.at(-1)
  const pendingText = pending.map((h) => `${shortTime(h.at)} 改了${h.fields.map((f) => f.label).join('、')}${h.note ? `：${h.note}` : ''}`).join('\n')
  const undone = kind === 'derived' ? depsOf(s, metric).filter((d) => statusOf(d) === 'todo') : []
  const codeBad = draft.code !== '' && !CODE_RULE.test(draft.code)

  return (
    <section ref={ref} className="msection mcard-zone">
      <div className="sec-head tech-head">
        <h2>技术实现</h2>
        <StatusBadge status={status} />
        <span className={'tech-status ' + status} title={pendingText || undefined}>
          {status === 'todo' && '还没有 SQL，按上面的业务口径写好后保存'}
          {status === 'done' && `SQL 与当前口径一致${lastTech ? `（${shortTime(lastTech.at)} ${lastTech.kind === 'confirm' ? '确认' : '保存'}）` : ''}`}
          {status === 'stale' && (latest
            ? `口径在 ${shortTime(latest.at)} 改过（${latest.fields.map((f) => f.label).join('、') || '口径'}）${pending.length > 1 ? `等 ${pending.length} 次` : ''}，SQL 可能要同步`
            : '写完 SQL 后口径改过，SQL 可能要同步')}
        </span>
        <span className="grow" />
        {status === 'stale' && <button className="btn" onClick={onConfirm}>SQL 无需修改，标记为已同步</button>}
      </div>
      {undone.length > 0 && (
        <div className="tech-deps">
          <CircleAlert size={13} />
          <span>
            用到的原子指标{undone.map((d) => <button key={d.id} className="link" onClick={() => onOpen(d.id)}>「{d.name}」</button>)}
            还没有开发。派生指标的 SQL 要引用原子指标的英文编码，建议先开发它们。
          </span>
        </div>
      )}
      {error && <div role="alert" className="error-box">{error}</div>}
      <div className="tech-fields">
        <label className="tech-field">
          <span>英文编码</span>
          <input className={'mono code' + (codeBad ? ' bad' : '')} value={draft.code} spellCheck={false} onChange={(e) => onDraft({ code: e.target.value })}
            placeholder={kind === 'atomic' ? '如：sale_qty' : '如：sell_through_rate'} title="小写字母、数字、下划线，以字母开头；写 SQL 时必填" />
        </label>
        <label className="tech-field">
          <span>开发负责人</span>
          <input className="owner" value={draft.devOwner} onChange={(e) => onDraft({ devOwner: e.target.value })} placeholder="姓名" />
        </label>
        {kind === 'atomic' && (
          <>
            <label className="tech-field" title="派生指标的统计周期筛选这一列">
              <span>时间字段</span>
              <input className="mono" list={`metric-date-cols-${metric.id}`} value={draft.timeField} spellCheck={false}
                onChange={(e) => onDraft({ timeField: e.target.value })} placeholder="如：sale_date" />
              <datalist id={`metric-date-cols-${metric.id}`}>
                {dateCols.map((c) => <option key={c.name} value={c.name}>{c.comment}</option>)}
              </datalist>
            </label>
            <label className="tech-field" title={ADDITIVITY[draft.additivity].hint}>
              <span>跨日期相加</span>
              <select value={draft.additivity} onChange={(e) => onDraft({ additivity: e.target.value as Additivity })}>
                {(Object.keys(ADDITIVITY) as Additivity[]).map((a) => <option key={a} value={a}>{ADDITIVITY[a].label}</option>)}
              </select>
            </label>
          </>
        )}
      </div>
      {codeBad && <div className="hint bad-text">英文编码只能用小写字母、数字、下划线，并以字母开头</div>}
      <div className="mws-split">
        <div className="mws-sql">
          <div className="pane-head">
            SQL
            <span className="muted small">{kind === 'atomic' ? '映射到数仓的事实表' : '用原子指标编码写公式，不需要 FROM'}</span>
            <span className="grow" />
            <IconButton label="格式化 SQL" shortcut="Shift + Alt/Option + F" disabled={formatting} onClick={format}>
              {formatting ? <Loader2 size={14} className="spin" /> : <WandSparkles size={14} />}
            </IconButton>
          </div>
          {formatError && <div role="alert" className="error-box">{formatError}</div>}
          <div className="mws-editor">
            <Editor path={`${METRIC_MODEL}${kind}/${metric.id}.sql`} defaultLanguage="sql" defaultValue={draft.sql}
              onMount={onMount} onChange={(v) => onDraft({ sql: v ?? '' })}
              options={{ minimap: { enabled: false }, fontSize: 13, lineNumbersMinChars: 3, scrollBeyondLastLine: false,
                automaticLayout: true, tabSize: 2, wordWrap: 'on', renderLineHighlight: 'line', padding: { top: 6 },
                quickSuggestions: { other: true, strings: false, comments: false }, fixedOverflowWidgets: true,
                editContext: false }} />
          </div>
        </div>
        {draft.sql.trim()
          ? <FormulaView draft={{ ...draft, kind, name: metric.name, unit: metric.unit }} info={info}
              metrics={s.metrics} onOpen={onOpen} onFixAlias={fixAlias} onJump={jump} />
          : (
            <div className="formula-card">
              <div className="pane-head">SQL 解析</div>
              <div className="formula-empty muted">
                {kind === 'atomic'
                  ? <>原子指标的 SQL 写成「聚合函数(度量字段) AS 编码 FROM 事实表」，例如<br /><code>SELECT SUM(qty) AS sale_qty FROM dwd_sale_order_detail</code></>
                  : <>派生指标直接用原子指标编码写公式，不写 FROM：WHERE 写统计周期和业务限定，GROUP BY 写统计粒度。</>}
              </div>
            </div>
          )}
      </div>
      <div className="sec-foot">
        <input className="foot-note" value={note} onChange={(e) => onNote(e.target.value)} placeholder="修改说明（选填）" />
        <span className="grow" />
        <button className="btn primary" onClick={onSave} disabled={saving || !dirty} title="⌘S">
          {saving ? <Loader2 size={13} className="spin" /> : <Save size={13} />}保存 SQL
        </button>
      </div>
    </section>
  )
}
