import { Box, ChevronDown, ChevronRight, Folder, FolderOpen, Plug, Search, Table2, Waypoints, X, Zap } from 'lucide-react'
import { useState } from 'react'
import { dimTable, grainsOf, useOntology, type Selection } from '../../ontology'
import { ENDPOINTS, GROUP_LABEL, type Endpoint } from '../../ontologyApi'
import { IconButton } from '../Tooltip'

export type Mode = 'graph' | 'master' | 'api'
const MODES: [Mode, string, typeof Box, string][] = [
  ['graph', '知识图谱', Waypoints, '业务知识图谱：对象类型和关系，可展开到数仓表'],
  ['master', '主数据', Table2, '主数据管理：按粒度维护维表里的数据'],
  ['api', '接口', Plug, '接口管理：让 AI 访问知识图谱和主数据'],
]
const PLACEHOLDER: Record<Mode, string> = { graph: '搜索对象类型、属性', master: '搜索粒度', api: '搜索接口' }

interface Props {
  mode: Mode
  onMode: (m: Mode) => void
  selection: Selection | null
  onSelect: (s: Selection) => void
  grain: string | null
  onGrain: (id: string) => void
  /** The interface shown, or null when the interface page is on another tab. */
  endpoint: string | null
  onEndpoint: (id: string) => void
}

/** The three parts of the page, and under them what the current part holds. */
export default function OntologySidebar({ mode, onMode, selection, onSelect, grain, onGrain, endpoint, onEndpoint }: Props) {
  const s = useOntology()
  const [text, setText] = useState<Record<Mode, string>>({ graph: '', master: '', api: '' })
  const [closed, setClosed] = useState<Set<string>>(new Set())
  const q = text[mode].trim().toLowerCase()
  const has = (...xs: string[]) => !q || xs.some((x) => x.toLowerCase().includes(q))

  /** A collapsible group and its rows; searching opens every group and drops the empty ones. */
  const group = (id: string, name: string, rows: React.ReactNode[]) => {
    if (!rows.length) return null
    const open = !!q || !closed.has(id)
    const Chevron = open ? ChevronDown : ChevronRight
    const FolderIcon = open ? FolderOpen : Folder
    return (
      <div key={id}>
        <div className="tree-row" style={{ paddingLeft: 6 }} onClick={() => setClosed((c) => { const n = new Set(c); if (!n.delete(id)) n.add(id); return n })}>
          <Chevron size={14} className="muted" />
          <FolderIcon size={14} className="icon-dir" />
          <span className="tree-label">{name}</span>
          <span className="tree-sub">{rows.length}</span>
        </div>
        {open && rows}
      </div>
    )
  }

  let tree: React.ReactNode[]
  if (mode === 'graph') {
    const selected = selection?.type === 'object' ? selection.id : null
    tree = s.domains.map((d) => group(d.id, d.name, s.objects
      .filter((o) => o.domain === d.id && has(o.name, o.code, ...o.props.flatMap((p) => [p.name, p.code])))
      .map((o) => {
        const Icon = o.kind === 'event' ? Zap : Box
        return (
          <div key={o.id} className={'tree-row mrow' + (selected === o.id ? ' active' : '')} style={{ paddingLeft: 20 }}
            onClick={() => onSelect({ type: 'object', id: o.id })} title={`${o.name}\n${o.desc}`}>
            <Icon size={13} className={'onto-icon dom-' + o.domain} />
            <span className="tree-label">{o.name}</span>
            {o.grain && <span className="onto-grain">粒度</span>}
            <span className="tree-sub">{o.code}</span>
          </div>
        )
      })))
  } else if (mode === 'master') {
    // Grains that have data come first.
    const loaded = (id: string) => Number(!!s.records[id]?.length)
    tree = grainsOf(s).filter((o) => has(o.name, o.code, dimTable(o)?.table ?? '')).sort((a, b) => loaded(b.id) - loaded(a.id)).map((o) => {
      const n = s.records[o.id]?.length
      return (
        <div key={o.id} className={'tree-row onto-grain-row' + (grain === o.id ? ' active' : '')} onClick={() => onGrain(o.id)}
          title={`${o.name}\n维表 ${dimTable(o)?.table ?? '未绑定'}`}>
          <Table2 size={14} className={'onto-icon dom-' + o.domain} />
          <span className="onto-grain-name">
            <span className="tree-label">{o.name}</span>
            <code>{dimTable(o)?.table ?? '未绑定维表'}</code>
          </span>
          <span className="tree-sub">{n ? `${n} 条` : '未接入'}</span>
        </div>
      )
    })
  } else {
    const row = (e: Endpoint) => (
      <div key={e.id} className={'tree-row mrow' + (endpoint === e.id ? ' active' : '')} style={{ paddingLeft: 20 }}
        onClick={() => onEndpoint(e.id)} title={`${e.title}\n${e.desc}`}>
        <span className={'status-dot ' + (s.disabled.includes(e.id) ? 'todo' : 'done')} />
        <span className="tree-label mono">{e.id}</span>
        <span className="tree-sub">{e.title}</span>
      </div>
    )
    tree = (['graph', 'master'] as const).map((g) => group('api:' + g, GROUP_LABEL[g], ENDPOINTS.filter((e) => e.group === g && has(e.id, e.title, e.desc)).map(row)))
  }
  const empty = tree.every((x) => x == null)

  return (
    <aside className="sidebar">
      <div className="sidebar-nav">
        <div className="seg sidebar-modes">
          {MODES.map(([m, label, Icon, hint]) => (
            <button key={m} className={mode === m ? 'on' : ''} onClick={() => onMode(m)} title={hint}><Icon size={13} />{label}</button>
          ))}
        </div>
      </div>
      <div className="search-bar">
        <div className="search">
          <Search size={14} className="muted" />
          <input value={text[mode]} onChange={(e) => setText({ ...text, [mode]: e.target.value })} placeholder={PLACEHOLDER[mode]} spellCheck={false} />
          {text[mode] && <IconButton label="清空搜索" className="icon-btn search-clear" onClick={() => setText({ ...text, [mode]: '' })}><X size={14} /></IconButton>}
        </div>
      </div>
      <div className="tree">
        {tree}
        {empty && <div className="tree-empty">{q ? '无匹配结果' : mode === 'master' ? '知识图谱里还没有标为粒度的对象类型' : '暂无内容'}</div>}
      </div>
      {mode === 'master' && <div className="onto-side-note muted small">粒度来自知识图谱：把对象类型标为「粒度」，它就会出现在这里。</div>}
    </aside>
  )
}
