import { Check, ChevronRight, Copy, Sigma, SquareFunction, Waypoints } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { errorText } from '../../api'
import { openInOntology } from '../../links'
import { linkIndex } from '../../metricLinks'
import {
  KIND_LABEL, atomicInfo, derivedInfo, metricApi, pickTech, specText, statusOf, useMetricStore, type Metric, type Tech,
} from '../../metrics'
import { useOntology } from '../../ontology'
import HistoryList from './HistoryList'
import SpecSection from './SpecSection'
import { StatusBadge } from './Status'
import TechSection from './TechSection'

interface Props {
  metric: Metric
  /** Whether the metric page is on screen, which arms ⌘S. */
  active: boolean
  onOpen: (id: string) => void
  onDirty: (dirty: boolean) => void
  onCatalog: () => void
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** One metric as one card: who it is, then 业务口径 (read-only), 技术实现 and 变更记录. */
export default function MetricPage({ metric, active, onOpen, onDirty, onCatalog }: Props) {
  const s = useMetricStore()
  const about = linkIndex(s, useOntology()).byMetric.get(metric.id)?.objects[0]
  const kind = metric.kind
  const [tech, setTech] = useState<Tech>(() => pickTech(metric))
  const [techNote, setTechNote] = useState('')
  const [techError, setTechError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [pageError, setPageError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const techRef = useRef<HTMLElement>(null)
  const historyRef = useRef<HTMLElement>(null)
  const body = useRef<HTMLDivElement>(null)
  // A page-level error shows above everything, so bring it into view once it has rendered.
  useEffect(() => { if (pageError) body.current?.scrollTo({ top: 0, behavior: 'smooth' }) }, [pageError])

  const techDirty = !same(tech, pickTech(metric))
  useEffect(() => { onDirty(techDirty) }, [techDirty, onDirty])
  useEffect(() => () => onDirty(false), [onDirty])

  const saveTech = async () => {
    setTechError(null)
    const info = kind === 'atomic' ? atomicInfo(tech) : derivedInfo(s, { ...tech, id: metric.id })
    if (tech.sql.trim() && info.error) {
      setTechError(`SQL 无法解析：${info.error.message}，修正后再保存`)
      return false
    }
    setSaving(true)
    try {
      await metricApi.saveTech(metric.id, tech, techNote)
      setTechNote('')
      return true
    } catch (e) {
      setTechError(errorText(e))
      return false
    } finally {
      setSaving(false)
    }
  }

  const confirm = async () => {
    try {
      await metricApi.confirmSync(metric.id, techNote)
      setTechNote('')
    } catch (e) {
      setTechError(errorText(e))
    }
  }

  const saveRef = useRef(saveTech)
  useEffect(() => { saveRef.current = saveTech })
  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key !== 's') return
      e.preventDefault()
      e.stopPropagation()
      if (!saving && techDirty) void saveRef.current()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [active, saving, techDirty])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(specText(metric))
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setPageError('浏览器不允许写入剪贴板，复制失败')
    }
  }

  const Icon = kind === 'atomic' ? Sigma : SquareFunction
  const jump = (ref: React.RefObject<HTMLElement | null>) => ref.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })

  return (
    <div className="mws">
      <div className="tabs mtoolbar">
        <nav className="crumbs" aria-label="当前位置">
          <button className="link" onClick={onCatalog}>指标目录</button>
          <ChevronRight size={12} className="muted" />
          <span className="crumb-path" title={metric.group}>{metric.group}</span>
          <ChevronRight size={12} className="muted" />
          <span className="crumb-current" title={metric.name}>{metric.name}</span>
          {techDirty && <span className="tab-dirty" title="有未保存的修改" />}
        </nav>
        <span className="grow" />
        <nav className="sec-nav">
          <button className="link" onClick={() => body.current?.scrollTo({ top: 0, behavior: 'smooth' })}>业务口径</button>
          <button className="link" onClick={() => jump(techRef)}>技术实现</button>
          <button className="link" onClick={() => jump(historyRef)}>变更记录</button>
        </nav>
        <button className="btn" onClick={copy} title="复制成一段文字，方便发到群里确认">
          {copied ? <Check size={13} /> : <Copy size={13} />}{copied ? '已复制' : '复制口径'}
        </button>
      </div>
      <div className="mws-body mpage" ref={body}>
        {pageError && <div role="alert" className="error-box">{pageError}</div>}
        <article className="mcard">
          <header className="mcard-head">
            <div className="mcard-id">
              <div className="mcard-title">
                <Icon size={18} className={'icon-' + kind} />
                <h1>{metric.name}</h1>
                <span className={'kind-tag ' + kind}>{KIND_LABEL[kind]}</span>
                <StatusBadge status={statusOf(metric)} />
              </div>
              <div className="mcard-meta">
                <span>{metric.group}</span>
                {metric.seq !== null && <span>序号 {metric.seq}</span>}
              </div>
            </div>
            <button className="btn" disabled={!about} onClick={() => about && openInOntology({ object: about.id })}
              title={about ? `在知识图谱中查看这个指标说的业务对象「${about.name}」` : '这个指标还没有关联到知识图谱里的业务对象'}>
              <Waypoints size={13} />在知识图谱中查看
            </button>
          </header>
          <SpecSection metric={metric} />
          <TechSection ref={techRef} metric={metric} draft={tech} onDraft={(p) => setTech((x) => ({ ...x, ...p }))} dirty={techDirty}
            note={techNote} onNote={setTechNote} error={techError} saving={saving} onSave={saveTech}
            onConfirm={confirm} onOpen={onOpen} />
          <HistoryList ref={historyRef} />
        </article>
      </div>
    </div>
  )
}
