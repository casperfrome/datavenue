import { RotateCcw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useOntologyTarget } from '../../links'
import { grainsOf, objectOf, ontology, useOntology, type Selection } from '../../ontology'
import { ENDPOINTS } from '../../ontologyApi'
import RequestMonitor from '../RequestMonitor'
import TopNav from '../TopNav'
import { IconButton } from '../Tooltip'
import ApiView, { type ApiTab } from './ApiView'
import GraphView from './GraphView'
import MasterDataView from './MasterDataView'
import OntologySidebar, { type Mode } from './OntologySidebar'

const UI_STORE = 'dv.ontology.ui.v1'

/** What the page shows, remembered per browser. The ontology itself is sample data and is not stored. */
interface Ui {
  mode: Mode
  selection: Selection | null
  grain: string | null
  endpoint: string
  apiTab: ApiTab
}

function loadUi(): Ui {
  const fallback: Ui = { mode: 'graph', selection: null, grain: 'spu', endpoint: ENDPOINTS[0].id, apiTab: 'endpoints' }
  try {
    const u = JSON.parse(localStorage.getItem(UI_STORE) ?? '')
    if (['graph', 'master', 'api'].includes(u?.mode)) return { ...fallback, ...u }
  } catch { /* first visit or blocked storage */ }
  return fallback
}

/** Ontology: the business knowledge graph, the master data kept per grain, and the interfaces that open both to AI. */
export default function OntologyPage() {
  const s = useOntology()
  const [ui, setUi] = useState(loadUi)
  // A part is built the first time it is shown and then kept, so its filters, zoom and open record survive a switch.
  const [seen, setSeen] = useState<Mode[]>([ui.mode])
  if (!seen.includes(ui.mode)) setSeen([...seen, ui.mode])
  const set = (patch: Partial<Ui>) => setUi((u) => ({ ...u, ...patch }))

  // Follow a jump from the metric page: show that object on the graph, or that grain's master data.
  const target = useOntologyTarget()
  const [followed, setFollowed] = useState(0)
  if (target && target.seq !== followed) {
    setFollowed(target.seq)
    set('grain' in target ? { mode: 'master', grain: target.grain } : { mode: 'graph', selection: { type: 'object', id: target.object } })
  }
  const reveal = target && 'object' in target && target.dataLayer ? { object: target.object, seq: target.seq } : null

  useEffect(() => {
    try { localStorage.setItem(UI_STORE, JSON.stringify(ui)) } catch { /* storage unavailable */ }
  }, [ui])

  // What is remembered may no longer exist: the sample was reset, or the object was deleted.
  const sel = ui.selection
  const selection = sel && (sel.type === 'object' ? objectOf(s, sel.id) : s.relations.some((r) => r.id === sel.id)) ? sel : null
  const grains = grainsOf(s)
  const grain = grains.find((o) => o.id === ui.grain) ?? grains[0]

  const openObject = (id: string) => set({ mode: 'graph', selection: { type: 'object', id } })
  const reset = () => {
    if (!window.confirm('把知识图谱、主数据和接口设置恢复成初始示例？当前的修改会丢失。')) return
    ontology.reset()
    set({ selection: null })
  }

  return (
    <div className="app">
      <header className="topbar">
        <TopNav page="ontology" />
        <span className="grow" />
        <span className="tag onto-demo" title="本页是前端示例：内容是服装行业 MD 场景的示例数据，修改只在当前页面生效，刷新后恢复。">示例数据 · 服装 MD</span>
        <RequestMonitor />
        <IconButton label="恢复初始示例" onClick={reset}><RotateCcw size={14} /></IconButton>
      </header>
      <div className="main">
        <OntologySidebar mode={ui.mode} onMode={(mode) => set({ mode })} selection={selection} onSelect={(selection) => set({ selection })}
          grain={grain?.id ?? null} onGrain={(id) => set({ grain: id })}
          endpoint={ui.apiTab === 'endpoints' ? ui.endpoint : null} onEndpoint={(endpoint) => set({ endpoint, apiTab: 'endpoints' })} />
        {seen.includes('graph') && (
          <div className="work" hidden={ui.mode !== 'graph'}>
            <GraphView selection={selection} onSelect={(selection) => set({ selection })} onOpenMaster={(id) => set({ mode: 'master', grain: id })}
              reveal={reveal} />
          </div>
        )}
        {seen.includes('master') && (
          <div className="work" hidden={ui.mode !== 'master'}>
            {grain ? <MasterDataView key={grain.id} object={grain} onOpenObject={openObject} />
              : <div className="center muted">知识图谱里还没有标为粒度的对象类型</div>}
          </div>
        )}
        {seen.includes('api') && (
          <div className="work" hidden={ui.mode !== 'api'}>
            <ApiView tab={ui.apiTab} onTab={(apiTab) => set({ apiTab })} endpointId={ui.endpoint}
              onEndpoint={(endpoint) => set({ endpoint, apiTab: 'endpoints' })} />
          </div>
        )}
      </div>
    </div>
  )
}
