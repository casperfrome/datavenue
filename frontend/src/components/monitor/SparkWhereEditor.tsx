import Editor, { type OnMount } from '@monaco-editor/react'
import { AlertCircle, CheckCircle2, GripHorizontal, Loader2, ShieldCheck } from 'lucide-react'
import type * as Monaco from 'monaco-editor'
import { useCallback, useEffect, useId, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { api, errorText, type Column } from '../../api'
import { MONITOR_WHERE_MODEL, registerCompletion, registerMonitorWhereColumns } from '../../completion'

type ValidationState =
  | null
  | { status: 'checking' }
  | { status: 'ok'; message: string }
  | { status: 'error'; message: string }

export default function SparkWhereEditor({
  value,
  onChange,
  columns = [],
  label = '前置过滤条件',
  tag = 'WHERE',
  hint = '仅支持 Spark SQL 条件表达式，省略 WHERE（自动兼容开头 AND）',
  required = false,
  emptyHint = '留空表示不过滤（全量记录参与比对）',
  placeholder = "例如：is_b_product = 0\n  AND status <> 'deleted'（留空表示不过滤）",
  defaultHeight = 128,
  minHeight = 84,
  maxHeight = 420,
  onRegisterInsert,
}: {
  value: string
  onChange: (next: string) => void
  columns?: Column[]
  label?: string
  tag?: string
  hint?: string
  required?: boolean
  emptyHint?: string
  placeholder?: string
  defaultHeight?: number
  minHeight?: number
  maxHeight?: number
  onRegisterInsert?: (fn: ((snippet: string) => void) | null) => void
}) {
  const uid = useId()
  const modelPath = `${MONITOR_WHERE_MODEL}${uid.replace(/[^A-Za-z0-9_-]/g, '')}`
  const [height, setHeight] = useState(defaultHeight)
  const [focused, setFocused] = useState(false)
  const [validation, setValidation] = useState<ValidationState>(null)

  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null)
  const monacoRef = useRef<typeof Monaco | null>(null)
  const validateSeqRef = useRef(0)
  const labelRef = useRef(label)
  const requiredRef = useRef(required)
  const emptyHintRef = useRef(emptyHint)
  const onRegisterInsertRef = useRef(onRegisterInsert)
  const resizeCleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    labelRef.current = label
  }, [label])

  useEffect(() => {
    requiredRef.current = required
  }, [required])

  useEffect(() => {
    emptyHintRef.current = emptyHint
  }, [emptyHint])

  useEffect(() => {
    onRegisterInsertRef.current = onRegisterInsert
  }, [onRegisterInsert])

  // Keep per-editor column suggestions synced with the target/source table schema.
  useEffect(() => registerMonitorWhereColumns(modelPath, columns), [modelPath, columns])

  // Dispose detached Monaco model and active resize listeners when modal unmounts.
  useEffect(() => {
    return () => {
      onRegisterInsertRef.current?.(null)
      resizeCleanupRef.current?.()
      const m = monacoRef.current
      if (!m) return
      m.editor.getModel(m.Uri.parse(modelPath))?.dispose()
    }
  }, [modelPath])

  // Relayout Monaco whenever container height changes via drag handle.
  useEffect(() => {
    editorRef.current?.layout()
  }, [height])

  const runValidate = useCallback(async (sqlText: string, explicit: boolean) => {
    const trimmed = sqlText.trim()
    const seq = ++validateSeqRef.current
    if (!trimmed) {
      if (requiredRef.current) {
        setValidation(explicit ? { status: 'error', message: `请填写${labelRef.current}（Spark SQL 布尔表达式）` } : null)
      } else {
        setValidation(explicit ? { status: 'ok', message: emptyHintRef.current } : null)
      }
      return
    }
    setValidation({ status: 'checking' })
    try {
      const res = await api.validateMonitorFilter(sqlText, labelRef.current)
      if (seq !== validateSeqRef.current) return
      if (res.valid) {
        setValidation({
          status: 'ok',
          message: res.strippedLeadingAnd
            ? `Spark SQL ${labelRef.current}校验通过（保存时将自动忽略开头 AND）`
            : `Spark SQL ${labelRef.current}校验通过`,
        })
      } else {
        setValidation({ status: 'error', message: res.error || `Spark SQL ${labelRef.current}语法无效` })
      }
    } catch (e) {
      if (seq !== validateSeqRef.current) return
      setValidation({ status: 'error', message: errorText(e) })
    }
  }, [])

  const onMount: OnMount = (editor, monaco) => {
    editorRef.current = editor
    monacoRef.current = monaco
    registerCompletion(monaco)
    onRegisterInsertRef.current?.((snippet: string) => {
      const sel = editor.getSelection()
      if (sel) {
        editor.executeEdits('insert-col', [{ range: sel, text: snippet, forceMoveMarkers: true }])
      } else {
        const model = editor.getModel()
        if (model) {
          const end = model.getFullModelRange().getEndPosition()
          editor.executeEdits('insert-col', [{
            range: new monaco.Range(end.lineNumber, end.column, end.lineNumber, end.column),
            text: snippet,
            forceMoveMarkers: true,
          }])
        }
      }
      editor.focus()
    })
    editor.onDidFocusEditorText(() => setFocused(true))
    editor.onDidBlurEditorText(() => {
      setFocused(false)
      void runValidate(editor.getValue(), false)
    })
  }

  const startResize = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault()
    resizeCleanupRef.current?.()
    const startY = e.clientY
    const startH = height
    document.body.classList.add('dragging')
    const onMove = (ev: MouseEvent) => {
      const next = Math.max(minHeight, Math.min(maxHeight, startH + ev.clientY - startY))
      setHeight(next)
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

  const statusClass =
    validation?.status === 'error'
      ? ' has-error'
      : validation?.status === 'ok'
        ? ' has-ok'
        : ''

  return (
    <div className="mon-where-wrap">
      <div className={'mon-where-box' + (focused ? ' focused' : '') + statusClass}>
        <div className="mon-where-bar">
          <div className="mon-where-bar-left">
            <span className="mon-where-tag">{tag}</span>
            <span className="mon-where-hint">{hint}</span>
          </div>
          <div className="mon-where-bar-right">
            {columns.length > 0 && (
              <span className="mon-where-col-tip" title="输入字段名或按 Ctrl+Space 触发当前表字段自动补全">
                {columns.length} 字段可补全
              </span>
            )}
            <button
              type="button"
              className="mon-where-check-btn"
              disabled={validation?.status === 'checking'}
              onClick={() => { void runValidate(value, true) }}
            >
              {validation?.status === 'checking'
                ? <Loader2 size={11} className="spin" />
                : <ShieldCheck size={11} />}
              校验语法
            </button>
          </div>
        </div>

        <div className="mon-where-editor-area" style={{ height }}>
          {!value && (
            <div className="mon-where-placeholder" aria-hidden="true">
              {placeholder}
            </div>
          )}
          <Editor
            path={modelPath}
            defaultLanguage="sql"
            value={value}
            height={height}
            onMount={onMount}
            onChange={(next) => {
              const str = next ?? ''
              if (str !== value) {
                validateSeqRef.current += 1
                setValidation(null)
                onChange(str)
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
          aria-label="拖拽调整过滤条件框高度"
          title="上下拖拽调整高度（双击恢复默认）"
          onMouseDown={startResize}
          onDoubleClick={() => setHeight(defaultHeight)}
        >
          <GripHorizontal size={13} />
        </div>
      </div>

      {validation && validation.status !== 'checking' && (
        <div
          className={'mon-where-status ' + validation.status}
          role={validation.status === 'error' ? 'alert' : 'status'}
        >
          {validation.status === 'error' ? <AlertCircle size={13} /> : <CheckCircle2 size={13} />}
          <span>{validation.message}</span>
        </div>
      )}
    </div>
  )
}
