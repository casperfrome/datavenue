import Editor from '@monaco-editor/react'
import { Check, Code2, Copy, Database, Download, FileCode2, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { MonitorGroupDashboardData } from '../../api'
import ModalBackdrop from '../ModalBackdrop'
import ModalDialog from '../ModalDialog'

type CodeTab = 'html' | 'css' | 'js'

const TABS: { key: CodeTab; label: string; filename: string; language: 'html' | 'css' | 'javascript' }[] = [
  { key: 'html', label: 'HTML', filename: 'index.html', language: 'html' },
  { key: 'css', label: 'CSS', filename: 'styles.css', language: 'css' },
  { key: 'js', label: 'JavaScript', filename: 'script.js', language: 'javascript' },
]

function countLines(text: string): number {
  if (!text) return 0
  return text.split(/\r?\n/).length
}

function triggerTextDownload(filename: string, content: string, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export default function AiDashboardCodeEditor({
  dashboardKey,
  html,
  css,
  js,
  data,
  readOnly = false,
  onChange,
}: {
  dashboardKey: string
  html: string
  css: string
  js: string
  data: MonitorGroupDashboardData | null
  readOnly?: boolean
  onChange: (patch: { html?: string; css?: string; js?: string }) => void
}) {
  const [activeTab, setActiveTab] = useState<CodeTab>('html')
  const [copiedTab, setCopiedTab] = useState<CodeTab | null>(null)
  const [showDataModal, setShowDataModal] = useState(false)

  const currentTabMeta = TABS.find((t) => t.key === activeTab) ?? TABS[0]
  const currentValue = activeTab === 'html' ? html : activeTab === 'css' ? css : js

  const lineCounts = useMemo(
    () => ({
      html: countLines(html),
      css: countLines(css),
      js: countLines(js),
    }),
    [html, css, js],
  )

  const sampleDataJson = useMemo(() => {
    if (!data) return '{}'
    const slim = {
      ...data,
      tables: data.tables.map((t) => ({
        ...t,
        checks: t.checks.map((c) => ({
          ...c,
          detailRows: c.detailRows.slice(0, 3),
          _note: c.detailRows.length > 3 ? `运行时共注入 ${c.detailRows.length} 行，此处预览前 3 行` : undefined,
        })),
      })),
    }
    return JSON.stringify(slim, null, 2)
  }, [data])

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(currentValue)
      setCopiedTab(activeTab)
      setTimeout(() => setCopiedTab((cur) => (cur === activeTab ? null : cur)), 1600)
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  }

  return (
    <div className="mon-ai-code-wrap">
      <div className="mon-ai-code-bar">
        <div className="mon-ai-code-tabs" role="tablist" aria-label="看板代码文件切换">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={activeTab === t.key}
              className={'mon-ai-code-tab' + (activeTab === t.key ? ' on' : '')}
              onClick={() => setActiveTab(t.key)}
            >
              <FileCode2 size={12} />
              <span>{t.label}</span>
              <span className="mon-ai-code-file">{t.filename}</span>
              <span className="mon-ai-code-lines">{lineCounts[t.key]} 行</span>
            </button>
          ))}
        </div>

        <div className="mon-ai-code-actions">
          <button
            type="button"
            className="btn"
            style={{ height: 26 }}
            onClick={() => setShowDataModal(true)}
            title="查看运行时注入的 window.GD_MONITOR_DATA 数据结构与样例"
          >
            <Database size={12} />数据结构
          </button>
          <button
            type="button"
            className="btn"
            style={{ height: 26 }}
            onClick={() => { void handleCopy() }}
            disabled={!currentValue}
          >
            {copiedTab === activeTab ? <Check size={12} /> : <Copy size={12} />}
            {copiedTab === activeTab ? '已复制' : `复制 ${currentTabMeta.label}`}
          </button>
          <button
            type="button"
            className="btn"
            style={{ height: 26 }}
            onClick={() => triggerTextDownload(currentTabMeta.filename, currentValue)}
            disabled={!currentValue}
            title={`下载 ${currentTabMeta.filename}`}
          >
            <Download size={12} />下载
          </button>
        </div>
      </div>

      <div className="mon-ai-code-hint">
        <Code2 size={12} />
        <span>
          HTML / CSS / JavaScript 分离存储；直接修改代码会即时刷新预览，且下次自然语言让 AI 修改时会自动基于当前最新代码继续迭代。
        </span>
      </div>

      <div className="mon-ai-code-editor">
        <Editor
          path={`dv-ai-dashboard/${dashboardKey}/${currentTabMeta.filename}`}
          language={currentTabMeta.language}
          value={currentValue}
          onChange={(val) => {
            const next = val ?? ''
            if (activeTab === 'html') onChange({ html: next })
            else if (activeTab === 'css') onChange({ css: next })
            else onChange({ js: next })
          }}
          theme="vs"
          options={{
            readOnly,
            minimap: { enabled: false },
            fontSize: 12.5,
            lineHeight: 20,
            tabSize: 2,
            wordWrap: 'on',
            scrollBeyondLastLine: false,
            automaticLayout: true,
            padding: { top: 10, bottom: 14 },
          }}
        />
      </div>

      {showDataModal && (
        <ModalBackdrop className="mon-modal-bg" onClose={() => setShowDataModal(false)}>
          <ModalDialog
            className="mon-modal"
            style={{ maxWidth: 820, height: 'min(84vh, calc(100vh - 48px))' }}
            aria-label="运行时注入数据结构"
          >
            <div className="mon-modal-head">
              <Database size={16} />
              <h3>运行时数据入口：window.GDMonitor.onData(fn) / window.GD_MONITOR_DATA</h3>
              <button type="button" className="icon-btn" onClick={() => setShowDataModal(false)}>
                <X size={15} />
              </button>
            </div>
            <div className="mon-modal-body" style={{ gap: 10 }}>
              <div className="small muted">
                预览页会在执行 <code>script.js</code> 前注入当前监控组的实时汇总、表×模块健康矩阵、历史趋势和各校验异常明细（默认每项最多 {data?.detailLimit ?? 500} 行）。
              </div>
              <pre className="mon-ai-data-json">{sampleDataJson}</pre>
            </div>
            <div className="mon-modal-foot">
              <button
                type="button"
                className="btn"
                onClick={() => { void navigator.clipboard?.writeText(sampleDataJson) }}
              >
                <Copy size={12} />复制 JSON 样例
              </button>
              <button type="button" className="btn primary" onClick={() => setShowDataModal(false)}>
                关闭
              </button>
            </div>
          </ModalDialog>
        </ModalBackdrop>
      )}
    </div>
  )
}
