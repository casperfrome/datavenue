import { RotateCcw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { METRIC_MODEL, setMetricSource } from '../../completion'
import { setMetricGuard, useMetricTarget } from '../../links'
import { monaco } from '../../monaco'
import {
  ADDITIVITY, atomicInfo, getMetricState, metricApi, referencesOf, useMetricStore, type MetricKind, type Status,
} from '../../metrics'
import RequestMonitor from '../RequestMonitor'
import TopNav from '../TopNav'
import { IconButton } from '../Tooltip'
import MetricCatalog, { type CatalogFilter } from './MetricCatalog'
import MetricPage from './MetricPage'
import MetricSidebar from './MetricSidebar'

// Metric editors suggest atomic metric codes and the columns of the fact tables those metrics read.
setMetricSource({
  atomics: () => getMetricState().metrics.filter((m) => m.kind === 'atomic' && m.code).map((m) => ({
    code: m.code,
    name: m.name,
    detail: [ADDITIVITY[m.additivity].label, m.unit].filter(Boolean).join(' · '),
    doc: (m.definition ? m.definition + '\n\n' : '') + (m.sql ? '```sql\n' + m.sql + '\n```' : '（还没有 SQL）'),
  })),
  tables: (sql) => referencesOf(getMetricState(), sql).flatMap((m) => atomicInfo(m).facts),
})

const UI_STORE = 'dv.metrics.ui.v2'

type View = 'catalog' | 'metric'

/** What the page shows, remembered per browser. */
interface Ui {
  kind: MetricKind
  selected: Record<MetricKind, string | null>
  view: View
  filter: CatalogFilter
}

function loadUi(): Ui {
  const fallback: Ui = { kind: 'derived', selected: { atomic: null, derived: null }, view: 'catalog', filter: { type: 'all', status: 'all', text: '' } }
  try {
    const u = JSON.parse(localStorage.getItem(UI_STORE) ?? '')
    if (u?.kind === 'atomic' || u?.kind === 'derived') return { ...fallback, ...u, view: u.view === 'metric' ? 'metric' : 'catalog' }
  } catch { /* first visit or blocked storage */ }
  return fallback
}

export default function MetricsPage({ active }: { active: boolean }) {
  const s = useMetricStore()
  const [ui, setUi] = useState(loadUi)
  const [view, setView] = useState<View>(ui.view)
  // Bumped when the sample is restored, so the open metric's editor starts over.
  const [epoch, setEpoch] = useState(0)
  const dirty = useRef(false)
  const onDirty = useCallback((d: boolean) => { dirty.current = d }, [])

  useEffect(() => {
    try { localStorage.setItem(UI_STORE, JSON.stringify({ ...ui, view })) } catch { /* storage unavailable */ }
  }, [ui, view])
  useEffect(() => {
    const onUnload = (e: BeforeUnloadEvent) => { if (dirty.current) e.preventDefault() }
    window.addEventListener('beforeunload', onUnload)
    return () => window.removeEventListener('beforeunload', onUnload)
  }, [])

  /** Whether the current edits may be dropped. */
  const leave = () => !dirty.current || window.confirm('当前指标有未保存的 SQL 修改，确定放弃吗？')
  // A jump from the ontology page asks the same question before it leaves the open metric.
  useEffect(() => {
    setMetricGuard(() => !dirty.current || window.confirm('当前指标有未保存的 SQL 修改，确定放弃吗？'))
    return () => setMetricGuard(() => true)
  }, [])

  // Follow a jump from the ontology page: open that metric.
  const target = useMetricTarget()
  const [followed, setFollowed] = useState(0)
  if (target && target.seq !== followed) {
    setFollowed(target.seq)
    const m = s.metrics.find((x) => x.id === target.id)
    if (m) {
      setUi((u) => ({ ...u, kind: m.kind, selected: { ...u.selected, [m.kind]: m.id } }))
      setView('metric')
    }
  }

  const reset = () => {
    if (!window.confirm('把所有指标的技术实现恢复成初始示例？在这个浏览器里保存过的 SQL 修改会丢失。')) return
    // Editors keep their text by model path, so the models go too.
    for (const model of monaco.editor.getModels()) if (model.uri.path.includes(METRIC_MODEL)) model.dispose()
    metricApi.reset()
    setEpoch((e) => e + 1)
  }

  const kind = ui.kind
  const selected = s.metrics.find((m) => m.id === ui.selected[kind] && m.kind === kind) ?? null

  const select = (id: string) => {
    const m = s.metrics.find((x) => x.id === id)
    if (!m || (view === 'metric' && m.id === selected?.id) || !leave()) return
    setUi((u) => ({ ...u, kind: m.kind, selected: { ...u.selected, [m.kind]: m.id } }))
    setView('metric')
  }
  const switchKind = (k: MetricKind) => {
    if (k === kind || (view === 'metric' && !leave())) return
    setUi((u) => ({ ...u, kind: k }))
  }
  const catalog = (status?: Status) => {
    if (view !== 'catalog' && !leave()) return
    if (status) setUi((u) => ({ ...u, filter: { ...u.filter, status } }))
    setView('catalog')
  }

  const main = view === 'metric' && selected
    ? <MetricPage key={`${selected.id}:${epoch}`} metric={selected} active={active} onDirty={onDirty} onOpen={select} onCatalog={() => catalog()} />
    : <MetricCatalog filter={ui.filter} onFilter={(filter) => setUi((u) => ({ ...u, filter }))} onOpen={select} />

  return (
    <div className="app">
      <header className="topbar">
        <TopNav page="metrics" />
        <span className="grow" />
        <span className="tag onto-demo" title="指标是服装行业 MD 场景的示例，和 Ontology 页用的是同一套业务对象和数仓表。业务口径只读；技术实现的修改存在这个浏览器里。">
          示例数据 · 服装 MD
        </span>
        <RequestMonitor />
        <IconButton label="恢复示例指标" onClick={reset}><RotateCcw size={14} /></IconButton>
      </header>
      <div className="main">
        <MetricSidebar kind={kind} onKind={switchKind} selectedId={view === 'metric' ? selected?.id ?? null : null}
          onSelect={select} onCatalog={catalog} catalogOpen={view === 'catalog' || !selected} />
        <div className="work">{main}</div>
      </div>
    </div>
  )
}
