import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Coins,
  Columns2,
  Cpu,
  Eye,
  FolderKanban,
  History,
  KeyRound,
  Loader2,
  Maximize2,
  MessageSquare,
  Minimize2,
  PanelRightClose,
  PanelRightOpen,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  Sparkles,
  Square,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  api,
  errorText,
  isAborted,
  streamGenerateAiDashboard,
  type AiDashboardDetail,
  type AiDashboardMessage,
  type AiDashboardModelsMeta,
  type AiReasoningEffort,
  type MonitorGroupDashboardData,
} from '../../api'
import { monitorGroupAiDashboardUrl, navigate, navigateToPath } from '../../route'
import { Elapsed } from '../RequestStatus'
import AiDashboardCodeEditor from './AiDashboardCodeEditor'
import AiDashboardPreview from './AiDashboardPreview'
import ModalBackdrop from '../ModalBackdrop'
import ModalDialog from '../ModalDialog'
import { formatPct, formatShortTime, formatTime } from './BiCharts'
import './monitor.css'

type CanvasMode = 'preview' | 'code' | 'split'
type SideTab = 'chat' | 'versions'

const QUICK_PROMPTS: { title: string; desc: string; prompt: string }[] = [
  {
    title: '全局健康总览看板',
    desc: 'KPI 卡片 + 表×六类校验矩阵 + 分布图 + 趋势图 + 联动明细',
    prompt: '请生成一个现代浅色分析风格的监控组全局健康总览看板：顶部展示核心 KPI 卡片（纳管表数、启用校验数、通过率、总异常行数及环比变化）；中部左侧为「被监控表 × 六类校验」状态矩阵，右侧为各校验类型异常分布柱图与历史批次异常趋势折线图（原生 SVG 绘制并带悬浮提示）；底部支持点击表或校验项联动筛选查看异常明细表（含关键词搜索和分页）。',
  },
  {
    title: '异常明细排查工作台',
    desc: '聚焦问题定位与整改，按表/校验类型/状态多维筛选明细',
    prompt: '请生成一个面向数仓与业务整改的异常明细排查工作台：顶部精简汇总异常概览，主体左侧提供按表、按校验模块、按状态（仅看异常/失败/全部）的筛选清单及异常计数，右侧展示选中校验项的专项聚合 breakdown 图表与完整可检索、可列排序、可分页的异常明细表格，突出高亮异常原因、缺失字段或差异对比值。',
  },
  {
    title: '管理层汇报极简版',
    desc: '高密度单屏汇报，突出通过率、Top 风险表与重点问题摘要',
    prompt: '请生成一个适合周会与管理层汇报的极简商务风数据质量看板：重点突出整体健康评分环形图、各监控表异常 Top 排行条形图、六类问题占比、以及按严重程度排序的「重点异常清单」卡片（自动汇总最需关注的字段与异常率），支持点击任意问题展开抽屉或明细预览。',
  },
  {
    title: '深色数据大屏风格',
    desc: '暗色科技大屏视觉，发光指标卡 + 面积趋势 + 异常排行',
    prompt: '请生成一个深色科技风数据监控大屏看板（深蓝灰背景、精致微边框与清晰对比度）：包含发光数字 KPI 概览、健康率 SVG 环形仪表、各校验类型异常分布条形图、批次趋势面积图、表健康矩阵，以及底部可切换查看的异常明细检索区。',
  },
]

const EFFORT_LABELS: Record<AiReasoningEffort, string> = {
  none: '关闭思考',
  low: '低思考',
  high: '高思考',
  max: '最高思考',
}

function formatCny(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '¥0.0000'
  if (amount >= 0.0001) return `¥${amount.toFixed(4)}`
  return `¥${amount.toFixed(6)}`
}

function shortModelName(model: string | null | undefined): string {
  if (!model) return 'deepseek-flash'
  if (model === 'deepseek-v4-pro') return 'deepseek-pro'
  return model
}

export default function GroupAiDashboardPage({
  groupId,
  routeDashboardId,
}: {
  groupId: number
  routeDashboardId: number | 'new'
}) {
  const [modelsMeta, setModelsMeta] = useState<AiDashboardModelsMeta | null>(null)
  const [monitorData, setMonitorData] = useState<MonitorGroupDashboardData | null>(null)
  const [dashboard, setDashboard] = useState<AiDashboardDetail | null>(null)
  const [deepseekConfigured, setDeepseekConfigured] = useState<boolean>(true)

  // Local working code (synced with Monaco & debounced into preview/backend)
  const [html, setHtml] = useState('')
  const [css, setCss] = useState('')
  const [js, setJs] = useState('')
  const [previewCode, setPreviewCode] = useState({ html: '', css: '', js: '' })
  const [previewReloadKey, setPreviewReloadKey] = useState(0)

  // UI state
  const [canvasMode, setCanvasMode] = useState<CanvasMode>('preview')
  const [sideOpen, setSideOpen] = useState(true)
  const [sideTab, setSideTab] = useState<SideTab>('chat')
  const [fullscreenView, setFullscreenView] = useState(false)
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')

  // Generation controls & live streaming state
  const [model, setModel] = useState<string>('deepseek-flash')
  const [reasoningEffort, setReasoningEffort] = useState<AiReasoningEffort>('high')
  const [promptInput, setPromptInput] = useState('')
  const [generating, setGenerating] = useState(false)
  const [streamStartedAt, setStreamStartedAt] = useState<number | null>(null)
  const [streamStage, setStreamStage] = useState<string>('')
  const [streamSections, setStreamSections] = useState({ html: false, css: false, js: false })
  const [streamReasoning, setStreamReasoning] = useState('')
  const [streamContentChars, setStreamContentChars] = useState(0)
  const [pendingUserPrompt, setPendingUserPrompt] = useState<string | null>(null)
  const [expandedReasoningIds, setExpandedReasoningIds] = useState<Record<number, boolean>>({})
  const [liveReasoningExpanded, setLiveReasoningExpanded] = useState(true)

  // Save version modal
  const [saveModalOpen, setSaveModalOpen] = useState(false)
  const [saveName, setSaveName] = useState('')
  const [saveNote, setSaveNote] = useState('')
  const [savingVersion, setSavingVersion] = useState(false)

  // Page status & feedback
  const [loadingPage, setLoadingPage] = useState(true)
  const [refreshingData, setRefreshingData] = useState(false)
  const [autoSaveState, setAutoSaveState] = useState<'idle' | 'saving' | 'saved'>('idle')
  const [notFoundError, setNotFoundError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const abortRef = useRef<AbortController | null>(null)
  const activeIdRef = useRef<number | null>(typeof routeDashboardId === 'number' ? routeDashboardId : null)
  const skipNextLoadIdRef = useRef<number | null>(null)
  const previewTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const chatScrollRef = useRef<HTMLDivElement | null>(null)

  // Sync document title
  useEffect(() => {
    const groupName = monitorData?.group.name ?? dashboard?.groupName ?? `监控组 #${groupId}`
    const dashName = dashboard?.name ?? '新建 AI 看板'
    document.title = `${dashName} · ${groupName} · AI 监控看板`
  }, [dashboard?.name, dashboard?.groupName, monitorData?.group.name, groupId])

  const applyLoadedDashboard = useCallback((d: AiDashboardDetail) => {
    activeIdRef.current = d.id
    setDashboard(d)
    setHtml(d.draftHtml)
    setCss(d.draftCss)
    setJs(d.draftJs)
    setPreviewCode({ html: d.draftHtml, css: d.draftCss, js: d.draftJs })
    setModel(d.lastModel || 'deepseek-flash')
    setReasoningEffort(d.lastReasoningEffort || 'high')
    setTitleDraft(d.name)
  }, [])

  // Initial load & route change handling
  useEffect(() => {
    if (typeof routeDashboardId === 'number' && skipNextLoadIdRef.current === routeDashboardId) {
      skipNextLoadIdRef.current = null
      return
    }

    let cancelled = false
    setLoadingPage(true)
    setNotFoundError(null)
    setError(null)
    setNotice(null)

    const load = async () => {
      try {
        const [meta, data, cred, dash] = await Promise.all([
          api.aiDashboardModels().catch(() => null),
          api.monitorGroupAiDashboardData(groupId, 500),
          api.credentials().catch(() => null),
          typeof routeDashboardId === 'number'
            ? api.monitorAiDashboard(routeDashboardId)
            : Promise.resolve(null),
        ])
        if (cancelled) return
        if (meta) setModelsMeta(meta)
        setMonitorData(data)
        if (cred) setDeepseekConfigured(cred.deepseek.configured)
        if (dash) {
          if (dash.groupId !== groupId) {
            setNotFoundError(`看板 #${dash.id} 不属于当前监控组 #${groupId}`)
            setDashboard(null)
          } else {
            applyLoadedDashboard(dash)
          }
        } else {
          activeIdRef.current = null
          setDashboard(null)
          setHtml('')
          setCss('')
          setJs('')
          setPreviewCode({ html: '', css: '', js: '' })
          setModel(meta?.defaultModel ?? 'deepseek-flash')
          setReasoningEffort(meta?.defaultReasoningEffort ?? 'high')
          setTitleDraft(`${data.group.name} · AI 看板`)
        }
      } catch (e) {
        if (cancelled) return
        setNotFoundError(errorText(e))
      } finally {
        if (!cancelled) setLoadingPage(false)
      }
    }

    void load()
    return () => {
      cancelled = true
    }
  }, [groupId, routeDashboardId, applyLoadedDashboard])

  // Clean up pending timers & abort controller on unmount
  useEffect(() => {
    return () => {
      clearTimeout(previewTimerRef.current)
      clearTimeout(autoSaveTimerRef.current)
      abortRef.current?.abort()
    }
  }, [])

  // Auto-scroll chat timeline when messages or streaming state updates
  useEffect(() => {
    const el = chatScrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [dashboard?.messages.length, pendingUserPrompt, streamStage, streamReasoning.length])

  const refreshMonitorData = async () => {
    setRefreshingData(true)
    setError(null)
    try {
      const next = await api.monitorGroupAiDashboardData(groupId, 500)
      setMonitorData(next)
      setPreviewReloadKey((k) => k + 1)
      setNotice('已刷新监控组最新监控结果并更新看板数据')
    } catch (e) {
      setError(errorText(e))
    } finally {
      setRefreshingData(false)
    }
  }

  const handleManualCodeChange = (patch: { html?: string; css?: string; js?: string }) => {
    const nextHtml = patch.html !== undefined ? patch.html : html
    const nextCss = patch.css !== undefined ? patch.css : css
    const nextJs = patch.js !== undefined ? patch.js : js
    if (patch.html !== undefined) setHtml(nextHtml)
    if (patch.css !== undefined) setCss(nextCss)
    if (patch.js !== undefined) setJs(nextJs)

    clearTimeout(previewTimerRef.current)
    previewTimerRef.current = setTimeout(() => {
      setPreviewCode({ html: nextHtml, css: nextCss, js: nextJs })
    }, 320)

    const curId = activeIdRef.current
    if (curId != null && !generating) {
      setAutoSaveState('saving')
      clearTimeout(autoSaveTimerRef.current)
      autoSaveTimerRef.current = setTimeout(async () => {
        try {
          const updated = await api.updateMonitorAiDashboard(curId, {
            draftHtml: nextHtml,
            draftCss: nextCss,
            draftJs: nextJs,
          })
          setDashboard(updated)
          setAutoSaveState('saved')
        } catch (e) {
          setAutoSaveState('idle')
          setError(errorText(e))
        }
      }, 850)
    }
  }

  const handleRenameDashboard = async () => {
    const trimmed = titleDraft.trim()
    setEditingTitle(false)
    if (!trimmed) {
      setTitleDraft(dashboard?.name ?? `${monitorData?.group.name ?? '监控组'} · AI 看板`)
      return
    }
    const curId = activeIdRef.current
    if (curId == null) return
    if (trimmed === dashboard?.name) return
    try {
      const updated = await api.updateMonitorAiDashboard(curId, { name: trimmed })
      setDashboard(updated)
      setTitleDraft(updated.name)
    } catch (e) {
      setError(errorText(e))
      if (dashboard) setTitleDraft(dashboard.name)
    }
  }

  const handleGenerate = async (explicitPrompt?: string) => {
    const text = (explicitPrompt ?? promptInput).trim()
    if (!text || generating) return

    clearTimeout(autoSaveTimerRef.current)
    setError(null)
    setNotice(null)
    setGenerating(true)
    setPendingUserPrompt(text)
    if (!explicitPrompt) setPromptInput('')
    setStreamStartedAt(Date.now())
    setStreamStage('正在准备监控组上下文…')
    setStreamSections({ html: false, css: false, js: false })
    setStreamReasoning('')
    setStreamContentChars(0)
    setLiveReasoningExpanded(true)
    setSideOpen(true)
    setSideTab('chat')

    const controller = new AbortController()
    abortRef.current = controller

    try {
      let targetId = activeIdRef.current
      if (targetId == null) {
        const created = await api.createMonitorGroupAiDashboard(groupId, {
          name: titleDraft.trim() || undefined,
          model,
          reasoningEffort,
        })
        targetId = created.id
        activeIdRef.current = created.id
        skipNextLoadIdRef.current = created.id
        setDashboard(created)
        navigateToPath(monitorGroupAiDashboardUrl(groupId, created.id), true)
      }

      await streamGenerateAiDashboard(
        targetId,
        {
          prompt: text,
          model,
          reasoningEffort,
          currentHtml: html,
          currentCss: css,
          currentJs: js,
        },
        {
          signal: controller.signal,
          onEvent: (evt) => {
            if (evt.event === 'status') {
              setStreamStage(evt.data.message)
              setStreamSections(evt.data.sections)
            } else if (evt.event === 'reasoning') {
              setStreamReasoning((prev) => prev + evt.data.delta)
            } else if (evt.event === 'progress') {
              setStreamContentChars(evt.data.contentChars)
              setStreamSections(evt.data.sections)
            } else if (evt.event === 'done') {
              const nextDash = evt.data.dashboard
              applyLoadedDashboard(nextDash)
              setPreviewReloadKey((k) => k + 1)
              setAutoSaveState('saved')
              setNotice(
                `AI 已更新看板（耗时 ${evt.data.result.elapsedSeconds.toFixed(1)}s · ${evt.data.result.usage.totalTokens.toLocaleString()} tokens · ${formatCny(evt.data.result.pricing.costCny)}）`,
              )
            } else if (evt.event === 'error') {
              if (evt.data.dashboard) {
                setDashboard(evt.data.dashboard)
              }
              setError(evt.data.message)
            }
          },
        },
      )
    } catch (e) {
      if (isAborted(e)) {
        setNotice('已停止本次 AI 生成')
        if (activeIdRef.current != null) {
          try {
            const fresh = await api.monitorAiDashboard(activeIdRef.current)
            setDashboard(fresh)
          } catch {
            // ignore
          }
        }
      } else {
        setError(errorText(e))
      }
    } finally {
      abortRef.current = null
      setGenerating(false)
      setPendingUserPrompt(null)
      setStreamStartedAt(null)
    }
  }

  const handleStopGenerate = () => {
    abortRef.current?.abort()
  }

  const openSaveVersionModal = () => {
    setSaveName(dashboard?.name ?? titleDraft ?? `${monitorData?.group.name ?? '监控组'} · AI 看板`)
    setSaveNote('')
    setSaveModalOpen(true)
  }

  const handleConfirmSaveVersion = async () => {
    const curId = activeIdRef.current
    if (curId == null) return
    const cleanedName = saveName.trim()
    if (!cleanedName) {
      setError('请填写看板名称')
      return
    }
    clearTimeout(autoSaveTimerRef.current)
    setSavingVersion(true)
    setError(null)
    try {
      const updated = await api.saveMonitorAiDashboardVersion(curId, {
        name: cleanedName,
        note: saveNote.trim(),
        html,
        css,
        js,
      })
      applyLoadedDashboard(updated)
      setSaveModalOpen(false)
      setAutoSaveState('saved')
      setNotice(`已保存为正式版本 v${updated.latestVersionNo}`)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setSavingVersion(false)
    }
  }

  const handleRestoreVersion = async (versionId: number, versionNo: number) => {
    const curId = activeIdRef.current
    if (curId == null || generating) return
    if (dashboard?.draftDirty && !window.confirm(`当前工作区有未保存修改，确定切换并加载版本 v${versionNo}？`)) {
      return
    }
    clearTimeout(autoSaveTimerRef.current)
    setError(null)
    try {
      const updated = await api.restoreMonitorAiDashboardVersion(curId, versionId)
      applyLoadedDashboard(updated)
      setPreviewReloadKey((k) => k + 1)
      setAutoSaveState('saved')
      setNotice(`已切换到版本 v${versionNo}，可继续预览或通过自然语言迭代修改`)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const handleRestoreMessage = async (msg: AiDashboardMessage) => {
    const curId = activeIdRef.current
    if (curId == null || generating) return
    if (!window.confirm('确定将工作区代码恢复为此轮对话生成的版本？')) return
    clearTimeout(autoSaveTimerRef.current)
    setError(null)
    try {
      const updated = await api.restoreMonitorAiDashboardMessage(curId, msg.id)
      applyLoadedDashboard(updated)
      setPreviewReloadKey((k) => k + 1)
      setNotice('已恢复该轮对话生成的代码到工作区')
    } catch (e) {
      setError(errorText(e))
    }
  }

  const handleDeleteOrDiscard = async () => {
    const curId = activeIdRef.current
    const isDraft = !dashboard || dashboard.status === 'draft'
    const label = isDraft ? '丢弃此临时草稿' : `删除 AI 看板「${dashboard?.name}」及其全部版本`
    if (!window.confirm(`确定${label}？此操作不可撤销。`)) return
    clearTimeout(autoSaveTimerRef.current)
    if (curId != null) {
      try {
        await api.deleteMonitorAiDashboard(curId)
      } catch (e) {
        setError(errorText(e))
        return
      }
    }
    navigateToPath(`/monitor?section=groups&groupId=${groupId}`)
  }

  const hasCode = Boolean(html.trim() || css.trim() || js.trim())
  const selectedModelMeta = useMemo(
    () => modelsMeta?.models.find((m) => m.id === model) ?? modelsMeta?.models[0] ?? null,
    [modelsMeta, model],
  )
  const currentRates = useMemo(() => {
    if (!selectedModelMeta || !modelsMeta) return null
    return modelsMeta.currentTier === 'peak'
      ? selectedModelMeta.pricingPer1M.peak
      : selectedModelMeta.pricingPer1M.offPeak
  }, [selectedModelMeta, modelsMeta])

  const goBackToGroup = () => {
    navigateToPath(`/monitor?section=groups&groupId=${groupId}`)
  }

  const toggleFullscreenView = () => {
    if (!fullscreenView) {
      setFullscreenView(true)
      setSideOpen(false)
      setCanvasMode('preview')
    } else {
      setFullscreenView(false)
      setSideOpen(true)
    }
  }

  if (loadingPage) {
    return (
      <div className="mon-standalone">
        <div className="center muted" style={{ gap: 8 }}>
          <Loader2 size={18} className="spin" />
          <span>正在加载监控组数据与 AI 看板工作台…</span>
        </div>
      </div>
    )
  }

  if (notFoundError || !monitorData) {
    return (
      <div className="mon-standalone">
        <header className="mon-standalone-bar">
          <div className="mon-standalone-left">
            <img className="brand-icon" src="/icons/datavenue-64.png" alt="" width={24} height={24} />
            <button type="button" className="btn" onClick={goBackToGroup}>
              <ArrowLeft size={13} />返回监控组
            </button>
          </div>
        </header>
        <div className="mon-standalone-body">
          <div className="mon-empty" style={{ marginTop: 40 }}>
            <TriangleAlert size={28} />
            <div style={{ fontSize: 15, fontWeight: 600, color: '#0f172a' }}>无法打开 AI 监控看板</div>
            <div className="small muted">{notFoundError || '监控组或看板不存在'}</div>
            <button type="button" className="btn primary" onClick={goBackToGroup}>
              返回数据监控
            </button>
          </div>
        </div>
      </div>
    )
  }

  const groupInfo = monitorData.group
  const kpis = monitorData.kpis
  const effectiveTitle = dashboard?.name ?? titleDraft ?? `${groupInfo.name} · AI 看板`

  return (
    <div className={'mon-standalone mon-ai-wb' + (fullscreenView ? ' is-fullscreen' : '')}>
      {/* Standalone Topbar */}
      <header className="mon-standalone-bar mon-ai-wb-bar">
        <div className="mon-standalone-left">
          <a
            href={`/monitor?section=groups&groupId=${groupId}`}
            className="mon-standalone-brand"
            onClick={(e) => {
              if (e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
                e.preventDefault()
                goBackToGroup()
              }
            }}
            title="返回监控组详情"
          >
            <img className="brand-icon" src="/icons/datavenue-64.png" alt="" width={22} height={22} />
            <span>监控组</span>
          </a>
          <ChevronRight size={13} className="mon-crumb-sep" />
          <button type="button" className="mon-crumb-link" onClick={goBackToGroup} title="返回该监控组">
            <FolderKanban size={13} />
            <span>{groupInfo.name}</span>
          </button>
          <ChevronRight size={13} className="mon-crumb-sep" />

          {editingTitle ? (
            <input
              type="text"
              className="mon-ai-title-input"
              value={titleDraft}
              autoFocus
              maxLength={80}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={() => { void handleRenameDashboard() }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { void handleRenameDashboard() }
                if (e.key === 'Escape') {
                  setEditingTitle(false)
                  setTitleDraft(effectiveTitle)
                }
              }}
            />
          ) : (
            <button
              type="button"
              className="mon-ai-title-btn"
              onClick={() => {
                setTitleDraft(effectiveTitle)
                setEditingTitle(true)
              }}
              title="点击修改看板名称"
            >
              <Sparkles size={13} style={{ color: 'var(--mon-primary)', flex: 'none' }} />
              <span>{effectiveTitle}</span>
            </button>
          )}

          {!dashboard || dashboard.status === 'draft' ? (
            <span className="mon-ai-status-pill draft">临时界面 · 未保存版本</span>
          ) : (
            <>
              <span className="mon-ai-status-pill saved">
                v{dashboard.currentVersionNo ?? dashboard.latestVersionNo}
              </span>
              {dashboard.draftDirty && (
                <span className="mon-ai-status-pill dirty">有未保存修改</span>
              )}
            </>
          )}
          {autoSaveState === 'saving' && <span className="small muted">自动保存草稿中…</span>}
        </div>

        {/* Center Canvas Mode Switch */}
        <div className="mon-ai-mode-switch" role="tablist" aria-label="看板视图模式">
          <button
            type="button"
            role="tab"
            aria-selected={canvasMode === 'preview'}
            className={'mon-ai-mode-btn' + (canvasMode === 'preview' ? ' on' : '')}
            onClick={() => setCanvasMode('preview')}
          >
            <Eye size={13} />看板预览
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={canvasMode === 'code'}
            className={'mon-ai-mode-btn' + (canvasMode === 'code' ? ' on' : '')}
            onClick={() => setCanvasMode('code')}
          >
            <Code2 size={13} />代码（HTML / CSS / JS）
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={canvasMode === 'split'}
            className={'mon-ai-mode-btn' + (canvasMode === 'split' ? ' on' : '')}
            onClick={() => setCanvasMode('split')}
          >
            <Columns2 size={13} />分屏对照
          </button>
        </div>

        {/* Right Actions */}
        <div className="mon-standalone-right">
          {dashboard && dashboard.versions.length > 0 && (
            <label className="mon-history-picker" title="快速切换已保存版本">
              <History size={12} />
              <select
                value={dashboard.currentVersionId ?? ''}
                disabled={generating}
                onChange={(e) => {
                  const vid = Number(e.target.value)
                  const ver = dashboard.versions.find((v) => v.id === vid)
                  if (ver) void handleRestoreVersion(ver.id, ver.versionNo)
                }}
                aria-label="切换看板版本"
              >
                {dashboard.versions.map((v) => (
                  <option key={v.id} value={v.id}>
                    v{v.versionNo}{v.note ? ` · ${v.note.slice(0, 14)}` : ''} ({formatShortTime(v.createdAt)})
                  </option>
                ))}
              </select>
            </label>
          )}

          <button
            type="button"
            className="btn"
            disabled={refreshingData}
            onClick={() => { void refreshMonitorData() }}
            title="拉取监控组最新监控结果并刷新预览"
          >
            <RefreshCw size={12} className={refreshingData ? 'spin' : undefined} />刷新数据
          </button>

          <button
            type="button"
            className="btn primary"
            disabled={!hasCode || generating || dashboard == null}
            onClick={openSaveVersionModal}
            title={hasCode ? '确认当前效果并保存为一个不可变版本' : '请先通过 AI 生成看板'}
          >
            <Save size={12} />
            {dashboard?.status === 'saved' ? `保存为 v${dashboard.latestVersionNo + 1}` : '保存为版本'}
          </button>

          {dashboard != null && (
            <button
              type="button"
              className="btn mon-btn-danger"
              disabled={generating}
              onClick={() => { void handleDeleteOrDiscard() }}
              title={dashboard.status === 'draft' ? '丢弃临时草稿' : '删除此 AI 看板'}
            >
              <Trash2 size={12} />
            </button>
          )}

          <button
            type="button"
            className="btn"
            onClick={toggleFullscreenView}
            title={fullscreenView ? '退出全屏看版' : '全屏纯净看版'}
          >
            {fullscreenView ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
            {fullscreenView ? '退出全屏' : '全屏看版'}
          </button>

          <button
            type="button"
            className={'icon-btn' + (sideOpen ? ' on' : '')}
            onClick={() => {
              setFullscreenView(false)
              setSideOpen((v) => !v)
            }}
            title={sideOpen ? '折叠右侧 AI 对话与版本栏' : '展开右侧 AI 对话与版本栏'}
            aria-label={sideOpen ? '折叠 AI 面板' : '展开 AI 面板'}
          >
            {sideOpen ? <PanelRightClose size={15} /> : <PanelRightOpen size={15} />}
          </button>
        </div>
      </header>

      {/* Alerts / Live Generating Bar */}
      {generating && (
        <div className="mon-progress-bar mon-ai-stream-bar" role="status" aria-live="polite">
          <Loader2 size={14} className="spin" />
          <strong>{shortModelName(model)}</strong>
          <span className="mon-ai-effort-tag">{EFFORT_LABELS[reasoningEffort]}</span>
          <span>{streamStage || 'AI 生成中…'}</span>
          <span className="mon-ai-stage-pills">
            <span className={streamSections.html ? 'done' : ''}>HTML</span>
            <span className={streamSections.css ? 'done' : ''}>CSS</span>
            <span className={streamSections.js ? 'done' : ''}>JS</span>
          </span>
          {streamContentChars > 0 && (
            <span className="num small">已生成 {streamContentChars.toLocaleString()} 字符</span>
          )}
          <span className="num">
            已耗时 <Elapsed startedAt={streamStartedAt} endedAt={null} />
          </span>
          <button
            type="button"
            className="btn"
            style={{ marginLeft: 'auto', height: 24 }}
            onClick={handleStopGenerate}
          >
            <Square size={10} />停止生成
          </button>
        </div>
      )}

      {error && (
        <div className="mon-ai-banner err" role="alert">
          <AlertCircle size={14} />
          <span>{error}</span>
          <button type="button" className="icon-btn" style={{ marginLeft: 'auto' }} onClick={() => setError(null)}>
            <X size={13} />
          </button>
        </div>
      )}

      {notice && !error && (
        <div className="mon-ai-banner ok" role="status">
          <CheckCircle2 size={14} />
          <span>{notice}</span>
          <button type="button" className="icon-btn" style={{ marginLeft: 'auto' }} onClick={() => setNotice(null)}>
            <X size={13} />
          </button>
        </div>
      )}

      {kpis.executedCheckCount === 0 && (
        <div className="mon-ai-banner info" role="status">
          <AlertTriangle size={14} />
          <span>
            当前监控组尚未执行过校验（已纳管 {kpis.tableCount} 张表 / {kpis.enabledCheckCount} 项启用校验）。AI 将按监控组配置与契约生成动态模板，执行监控组后点击右上角「刷新数据」即可呈现真实监控结果。
          </span>
        </div>
      )}

      {/* Main Split Body */}
      <div className="mon-ai-wb-body">
        {/* Left Main Workspace: Preview / Code / Split */}
        <section className={'mon-ai-canvas mode-' + canvasMode}>
          {!hasCode && canvasMode !== 'code' ? (
            <div className="mon-ai-onboarding">
              <div className="mon-ai-onboarding-card">
                <div className="mon-ai-onboarding-head">
                  <div className="mon-ai-onboarding-icon">
                    <Sparkles size={20} />
                  </div>
                  <div>
                    <h2>AI 生成监控组原生看板</h2>
                    <p className="small muted">
                      基于 <strong>{groupInfo.name}</strong> 的实时监控结果（{kpis.tableCount} 张表 · {kpis.enabledCheckCount} 项启用校验 · 通过率 {formatPct(kpis.healthRate)} · 异常 {kpis.totalAnomalies.toLocaleString()} 行），自动生成零依赖的原生 HTML + CSS + JavaScript 看板。
                    </p>
                  </div>
                </div>

                <div className="mon-ai-onboarding-kpis">
                  <div className="mon-ai-mini-kpi">
                    <span>纳管表数</span>
                    <strong>{kpis.tableCount}</strong>
                  </div>
                  <div className="mon-ai-mini-kpi">
                    <span>启用校验项</span>
                    <strong>{kpis.enabledCheckCount}</strong>
                  </div>
                  <div className="mon-ai-mini-kpi">
                    <span>校验通过率</span>
                    <strong style={{ color: kpis.healthRate != null && kpis.healthRate < 0.7 ? 'var(--mon-bad)' : 'var(--mon-ok)' }}>
                      {formatPct(kpis.healthRate)}
                    </strong>
                  </div>
                  <div className="mon-ai-mini-kpi">
                    <span>最新总异常行</span>
                    <strong style={{ color: kpis.totalAnomalies > 0 ? 'var(--mon-bad)' : 'var(--mon-ok)' }}>
                      {kpis.totalAnomalies.toLocaleString()}
                    </strong>
                  </div>
                </div>

                <div className="mon-ai-quick-label">选择一个场景模板快速生成，或在右侧输入你的定制需求：</div>
                <div className="mon-ai-quick-grid">
                  {QUICK_PROMPTS.map((q) => (
                    <button
                      key={q.title}
                      type="button"
                      className="mon-ai-quick-card"
                      disabled={generating}
                      onClick={() => { void handleGenerate(q.prompt) }}
                    >
                      <div className="mon-ai-quick-card-title">
                        <Sparkles size={13} />
                        <span>{q.title}</span>
                      </div>
                      <div className="mon-ai-quick-card-desc">{q.desc}</div>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <>
              {(canvasMode === 'preview' || canvasMode === 'split') && (
                <div className="mon-ai-pane preview-pane">
                  <AiDashboardPreview
                    html={previewCode.html}
                    css={previewCode.css}
                    js={previewCode.js}
                    data={monitorData}
                    reloadKey={previewReloadKey}
                    onFixRuntimeError={(errMsg) => {
                      void handleGenerate(`当前看板脚本在浏览器中报运行时错误，请定位并修复此问题，保持原有布局与功能不变：\n${errMsg}`)
                    }}
                  />
                </div>
              )}
              {(canvasMode === 'code' || canvasMode === 'split') && (
                <div className="mon-ai-pane code-pane">
                  <AiDashboardCodeEditor
                    dashboardKey={String(dashboard?.id ?? `new-${groupId}`)}
                    html={html}
                    css={css}
                    js={js}
                    data={monitorData}
                    readOnly={generating}
                    onChange={handleManualCodeChange}
                  />
                </div>
              )}
            </>
          )}
        </section>

        {/* Right Collapsible Panel: AI Chat & Version History */}
        {sideOpen && (
          <aside className="mon-ai-side" aria-label="AI 看板助手与版本历史">
            <div className="mon-ai-side-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={sideTab === 'chat'}
                className={'mon-ai-side-tab' + (sideTab === 'chat' ? ' on' : '')}
                onClick={() => setSideTab('chat')}
              >
                <MessageSquare size={13} />
                <span>AI 对话修改</span>
                {dashboard && dashboard.messages.length > 0 && (
                  <span className="mon-ai-side-badge">{Math.ceil(dashboard.messages.length / 2)}</span>
                )}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sideTab === 'versions'}
                className={'mon-ai-side-tab' + (sideTab === 'versions' ? ' on' : '')}
                onClick={() => setSideTab('versions')}
              >
                <History size={13} />
                <span>版本历史</span>
                <span className="mon-ai-side-badge">{dashboard?.versions.length ?? 0}</span>
              </button>
            </div>

            {sideTab === 'chat' ? (
              <div className="mon-ai-chat-wrap">
                {!deepseekConfigured && (
                  <div className="mon-ai-key-warn">
                    <KeyRound size={14} />
                    <div>
                      <div>尚未配置 DeepSeek API Key，请先配置后再生成看板。</div>
                      <button type="button" className="link" onClick={() => navigate('credentials')}>
                        前往「凭证管理」配置 →
                      </button>
                    </div>
                  </div>
                )}

                <div className="mon-ai-chat-list" ref={chatScrollRef}>
                  {(!dashboard || dashboard.messages.length === 0) && !pendingUserPrompt ? (
                    <div className="mon-ai-chat-empty">
                      <Sparkles size={20} />
                      <div style={{ fontWeight: 600, color: 'var(--mon-ink)' }}>描述你想要的监控看板</div>
                      <div className="small muted">
                        生成后会作为临时界面展示，你可以继续用自然语言反复调整布局、图表、配色、筛选项或异常明细展示方式；满意后点击顶部「保存为版本」。
                      </div>
                    </div>
                  ) : (
                    <>
                      {(dashboard?.messages ?? []).map((m) => {
                        const isUser = m.role === 'user'
                        const reasoningOpen = Boolean(expandedReasoningIds[m.id])
                        return (
                          <div key={m.id} className={'mon-ai-msg ' + (isUser ? 'user' : 'assistant') + (m.status === 'error' ? ' is-error' : '')}>
                            <div className="mon-ai-msg-meta">
                              <span className="mon-ai-msg-role">{isUser ? '我的需求' : 'AI 助手'}</span>
                              {!isUser && m.model && (
                                <span className="mon-ai-msg-tag">{shortModelName(m.model)}</span>
                              )}
                              {!isUser && m.reasoningEffort && (
                                <span className="mon-ai-msg-tag effort">{EFFORT_LABELS[m.reasoningEffort] ?? m.reasoningEffort}</span>
                              )}
                              <span className="mon-ai-msg-time">{formatShortTime(m.createdAt)}</span>
                            </div>

                            {!isUser && m.reasoningContent && (
                              <div className="mon-ai-reasoning-box">
                                <button
                                  type="button"
                                  className="mon-ai-reasoning-toggle"
                                  onClick={() => setExpandedReasoningIds((cur) => ({ ...cur, [m.id]: !cur[m.id] }))}
                                >
                                  <Brain size={11} />
                                  <span>思考过程（{m.reasoningContent.length.toLocaleString()} 字）</span>
                                  {reasoningOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                                </button>
                                {reasoningOpen && (
                                  <pre className="mon-ai-reasoning-pre">{m.reasoningContent}</pre>
                                )}
                              </div>
                            )}

                            <div className="mon-ai-msg-content">{m.content}</div>

                            {!isUser && m.status === 'ok' && (m.usage || m.pricing || m.hasCodeSnapshot) && (
                              <div className="mon-ai-msg-foot">
                                <div className="mon-ai-msg-telemetry">
                                  {m.elapsedSeconds != null && (
                                    <span title={`耗时 ${m.elapsedMs} ms`}>
                                      <Clock size={11} />{m.elapsedSeconds.toFixed(1)}s
                                    </span>
                                  )}
                                  {m.usage && (
                                    <span
                                      title={`输入 ${m.usage.promptTokens}（缓存命中 ${m.usage.cacheHitTokens} / 未命中 ${m.usage.cacheMissTokens}）· 输出 ${m.usage.completionTokens}${m.usage.reasoningTokens > 0 ? `（含思考 ${m.usage.reasoningTokens}）` : ''}`}
                                    >
                                      <Cpu size={11} />{m.usage.totalTokens.toLocaleString()}
                                    </span>
                                  )}
                                  {m.pricing && (
                                    <span title={`${m.pricing.tierLabel}人民币计费`}>
                                      <Coins size={11} />{formatCny(m.pricing.costCny)}
                                    </span>
                                  )}
                                </div>
                                {m.hasCodeSnapshot && (
                                  <button
                                    type="button"
                                    className="link small"
                                    disabled={generating}
                                    onClick={() => { void handleRestoreMessage(m) }}
                                  >
                                    <RotateCcw size={10} style={{ marginRight: 2, verticalAlign: '-1px' }} />
                                    恢复此轮代码
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        )
                      })}

                      {/* Optimistic live streaming bubble */}
                      {generating && pendingUserPrompt && (
                        <>
                          <div className="mon-ai-msg user">
                            <div className="mon-ai-msg-meta">
                              <span className="mon-ai-msg-role">我的需求</span>
                              <span className="mon-ai-msg-time">刚刚</span>
                            </div>
                            <div className="mon-ai-msg-content">{pendingUserPrompt}</div>
                          </div>

                          <div className="mon-ai-msg assistant is-streaming">
                            <div className="mon-ai-msg-meta">
                              <Loader2 size={12} className="spin" />
                              <span className="mon-ai-msg-role">{streamStage || 'AI 生成中…'}</span>
                              <span className="mon-ai-msg-tag">{shortModelName(model)}</span>
                              <span className="mon-ai-msg-tag effort">{EFFORT_LABELS[reasoningEffort]}</span>
                            </div>

                            {streamReasoning && (
                              <div className="mon-ai-reasoning-box">
                                <button
                                  type="button"
                                  className="mon-ai-reasoning-toggle"
                                  onClick={() => setLiveReasoningExpanded((v) => !v)}
                                >
                                  <Brain size={11} />
                                  <span>实时思考过程（{streamReasoning.length.toLocaleString()} 字）</span>
                                  {liveReasoningExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                                </button>
                                {liveReasoningExpanded && (
                                  <pre className="mon-ai-reasoning-pre">{streamReasoning}</pre>
                                )}
                              </div>
                            )}

                            <div className="mon-ai-stream-status-line">
                              <span className={streamSections.html ? 'ok' : ''}>
                                {streamSections.html ? <Check size={11} /> : '·'} HTML
                              </span>
                              <span className={streamSections.css ? 'ok' : ''}>
                                {streamSections.css ? <Check size={11} /> : '·'} CSS
                              </span>
                              <span className={streamSections.js ? 'ok' : ''}>
                                {streamSections.js ? <Check size={11} /> : '·'} JavaScript
                              </span>
                              {streamContentChars > 0 && (
                                <span className="num muted" style={{ marginLeft: 'auto' }}>
                                  {streamContentChars.toLocaleString()} 字
                                </span>
                              )}
                            </div>
                          </div>
                        </>
                      )}
                    </>
                  )}
                </div>

                {/* Composer */}
                <div className="mon-ai-composer">
                  <div className="mon-ai-composer-controls">
                    <label className="mon-ai-ctrl-field">
                      <span>模型</span>
                      <select
                        value={model}
                        disabled={generating}
                        onChange={(e) => setModel(e.target.value)}
                        aria-label="选择 DeepSeek 模型"
                      >
                        {(modelsMeta?.models ?? [
                          { id: 'deepseek-flash', label: 'deepseek-flash', displayName: 'DeepSeek-V4.1-Flash' },
                          { id: 'deepseek-v4-pro', label: 'deepseek-pro (deepseek-v4-pro)', displayName: 'DeepSeek-V4-Pro' },
                        ]).map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="mon-ai-ctrl-field">
                      <span>思考强度</span>
                      <select
                        value={reasoningEffort}
                        disabled={generating}
                        onChange={(e) => setReasoningEffort(e.target.value as AiReasoningEffort)}
                        aria-label="选择思考强度"
                      >
                        {(modelsMeta?.reasoningEfforts ?? [
                          { value: 'none', label: '关闭思考' },
                          { value: 'low', label: '低' },
                          { value: 'high', label: '高（推荐）' },
                          { value: 'max', label: '最高' },
                        ]).map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  {currentRates && modelsMeta && (
                    <div className="mon-ai-rate-hint">
                      当前{modelsMeta.currentTierLabel}参考单价（元/百万 tokens）：缓存命中 {currentRates.cacheHit} · 未命中 {currentRates.cacheMiss} · 输出 {currentRates.output}
                    </div>
                  )}

                  <textarea
                    rows={3}
                    value={promptInput}
                    disabled={generating}
                    onChange={(e) => setPromptInput(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                        e.preventDefault()
                        void handleGenerate()
                      }
                    }}
                    placeholder={
                      hasCode
                        ? '输入修改需求，如：把顶部卡片改成四列渐变卡片，并给异常明细表加上「仅看未匹配」快捷筛选按钮（⌘/Ctrl + Enter 发送）'
                        : '描述期望生成的监控看板样式、重点指标与交互（⌘/Ctrl + Enter 生成）'
                    }
                  />

                  <div className="mon-ai-composer-foot">
                    <span className="small muted">⌘/Ctrl + Enter 发送 · 自动同步手改代码</span>
                    {generating ? (
                      <button type="button" className="btn mon-btn-danger" onClick={handleStopGenerate}>
                        <Square size={11} />停止
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn primary"
                        disabled={!promptInput.trim()}
                        onClick={() => { void handleGenerate() }}
                      >
                        <Send size={12} />{hasCode ? '发送修改' : '生成看板'}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              /* Versions Tab */
              <div className="mon-ai-versions-wrap">
                {!dashboard || dashboard.versions.length === 0 ? (
                  <div className="mon-ai-chat-empty">
                    <History size={20} />
                    <div style={{ fontWeight: 600, color: 'var(--mon-ink)' }}>尚未保存任何版本</div>
                    <div className="small muted">
                      当前看板处于临时草稿态。调试满意后点击顶部「保存为版本」，即可固化为 v1 并开启后续版本管理。
                    </div>
                    {hasCode && (
                      <button type="button" className="btn primary" onClick={openSaveVersionModal}>
                        <Save size={12} />立即保存为 v1
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="mon-ai-version-list">
                    {dashboard.versions.map((v) => {
                      const isCurrent = dashboard.currentVersionId === v.id
                      return (
                        <div key={v.id} className={'mon-ai-ver-card' + (isCurrent ? ' is-current' : '')}>
                          <div className="mon-ai-ver-head">
                            <span className="mon-ai-ver-no">v{v.versionNo}</span>
                            {isCurrent && (
                              <span className={'mon-ai-ver-tag' + (dashboard.draftDirty ? ' dirty' : '')}>
                                {dashboard.draftDirty ? '当前基准（有未保存修改）' : '当前版本'}
                              </span>
                            )}
                            <span className="small muted" style={{ marginLeft: 'auto' }}>
                              {formatTime(v.createdAt)}
                            </span>
                          </div>
                          {v.note && <div className="mon-ai-ver-note">{v.note}</div>}
                          <div className="mon-ai-ver-meta">
                            <span>{shortModelName(v.model)}</span>
                            {v.reasoningEffort && (
                              <>
                                <span>·</span>
                                <span>{EFFORT_LABELS[v.reasoningEffort] ?? v.reasoningEffort}</span>
                              </>
                            )}
                            <span>·</span>
                            <span>HTML {v.htmlLength} / CSS {v.cssLength} / JS {v.jsLength}</span>
                          </div>
                          <div className="mon-ai-ver-actions">
                            <button
                              type="button"
                              className="btn"
                              disabled={generating || (isCurrent && !dashboard.draftDirty)}
                              onClick={() => { void handleRestoreVersion(v.id, v.versionNo) }}
                            >
                              <RotateCcw size={11} />
                              {isCurrent && dashboard.draftDirty ? '还原至此版本' : isCurrent ? '已加载' : '加载此版本'}
                            </button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )}
          </aside>
        )}
      </div>

      {/* Save Version Modal */}
      {saveModalOpen && (
        <ModalBackdrop
          className="mon-modal-bg"
          closeOnBackdrop={!savingVersion}
          onClose={() => setSaveModalOpen(false)}
        >
          <ModalDialog
            className="mon-modal"
            style={{ maxWidth: 480 }}
            aria-label="保存 AI 看板版本"
          >
            <div className="mon-modal-head">
              <Save size={15} />
              <h3>
                {dashboard?.status === 'saved'
                  ? `保存新版本 · v${dashboard.latestVersionNo + 1}`
                  : '确认并保存为正式版本 v1'}
              </h3>
              <button
                type="button"
                className="icon-btn"
                disabled={savingVersion}
                onClick={() => setSaveModalOpen(false)}
              >
                <X size={15} />
              </button>
            </div>
            <div className="mon-modal-body">
              <div className="mon-form-row">
                <label>看板名称</label>
                <input
                  type="text"
                  value={saveName}
                  maxLength={80}
                  onChange={(e) => setSaveName(e.target.value)}
                  placeholder="例如：主数据质量总览看板"
                />
              </div>
              <div className="mon-form-row">
                <label>版本备注（可选）</label>
                <textarea
                  rows={2}
                  value={saveNote}
                  maxLength={300}
                  onChange={(e) => setSaveNote(e.target.value)}
                  placeholder="记录本版本的主要视图或变更，方便日后追溯对比"
                />
              </div>
              <div className="small muted">
                保存后会固化当前 HTML / CSS / JavaScript 代码为不可变快照；后续仍可随时回到本页面继续用自然语言迭代并保存新版本。
              </div>
            </div>
            <div className="mon-modal-foot">
              <button type="button" className="btn" disabled={savingVersion} onClick={() => setSaveModalOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={savingVersion || !saveName.trim()}
                onClick={() => { void handleConfirmSaveVersion() }}
              >
                {savingVersion ? <Loader2 size={12} className="spin" /> : <Save size={12} />}
                确认保存
              </button>
            </div>
          </ModalDialog>
        </ModalBackdrop>
      )}
    </div>
  )
}
