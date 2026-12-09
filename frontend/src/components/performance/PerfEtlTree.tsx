import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  Loader2,
  PanelLeftClose,
  RefreshCw,
  Search,
  Workflow,
  X,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type { PerfEtlItem, PerfSyncStatus } from '../../api'
import PerfHoverTip from './PerfHoverTip'

export type PerfFilter = 'all' | 'synced' | 'analyzed' | 'high_risk'

interface DirNode {
  path: string
  name: string
  dirs: DirNode[]
  items: PerfEtlItem[]
  totalCount: number
}

function buildDirTree(items: PerfEtlItem[]): { dirs: DirNode[]; rootItems: PerfEtlItem[] } {
  const dirMap = new Map<string, DirNode>()
  const rootDirs: DirNode[] = []
  const rootItems: PerfEtlItem[] = []

  const getOrCreate = (segments: string[]): DirNode => {
    const path = segments.join(' / ')
    const existing = dirMap.get(path)
    if (existing) return existing
    const node: DirNode = { path, name: segments[segments.length - 1], dirs: [], items: [], totalCount: 0 }
    dirMap.set(path, node)
    if (segments.length === 1) {
      rootDirs.push(node)
    } else {
      const parent = getOrCreate(segments.slice(0, -1))
      parent.dirs.push(node)
    }
    return node
  }

  for (const item of items) {
    const parts = (item.dirPath || '')
      .split(' / ')
      .map((s) => s.trim())
      .filter(Boolean)
    if (parts.length === 0) {
      rootItems.push(item)
    } else {
      getOrCreate(parts).items.push(item)
    }
  }

  const finalize = (node: DirNode): number => {
    node.dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
    node.items.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
    let sum = node.items.length
    for (const child of node.dirs) sum += finalize(child)
    node.totalCount = sum
    return sum
  }

  rootDirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
  for (const d of rootDirs) finalize(d)
  rootItems.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
  return { dirs: rootDirs, rootItems }
}

interface Props {
  items: PerfEtlItem[]
  counts: { total: number; synced: number; analyzed: number; highRisk: number }
  sync: PerfSyncStatus | null
  selectedFlowId: string | null
  search: string
  filter: PerfFilter
  loading: boolean
  onSearch: (q: string) => void
  onFilter: (f: PerfFilter) => void
  onSelect: (flowId: string | null) => void
  onOpenSyncModal: () => void
  onCollapse?: () => void
}

export default function PerfEtlTree({
  items,
  counts,
  sync,
  selectedFlowId,
  search,
  filter,
  loading,
  onSearch,
  onFilter,
  onSelect,
  onOpenSyncModal,
  onCollapse,
}: Props) {
  const [openDirs, setOpenDirs] = useState<Set<string>>(() => new Set(['数据仓库ETL']))

  const tree = useMemo(() => buildDirTree(items), [items])
  const expandAll = Boolean(search.trim() || filter === 'analyzed' || filter === 'high_risk')

  const toggleDir = (path: string) => {
    setOpenDirs((prev) => {
      const next = new Set(prev)
      if (!next.delete(path)) next.add(path)
      return next
    })
  }

  const syncPct = sync && sync.total > 0 ? Math.min(100, Math.round((sync.done / sync.total) * 100)) : 0

  const renderEtlRow = (item: PerfEtlItem, depth: number) => {
    const active = item.flowId === selectedFlowId
    const hasDoneRun = item.latestRun?.status === 'done'
    const highCnt = hasDoneRun
      ? (item.latestRun?.riskCounts?.high ?? 0)
      : (item.quickScore?.riskCounts?.high ?? 0)
    const score = hasDoneRun
      ? (item.latestRun?.riskScore ?? null)
      : (item.quickScore?.riskScore ?? null)
    const isQuickOnly = !hasDoneRun && item.quickScore != null
    const scoreClass = score == null ? 'muted' : score < 55 ? 'high' : score < 80 ? 'warn' : isQuickOnly ? 'quick' : 'ok'
    return (
      <div
        key={item.flowId}
        className={'perf-tree-row' + (active ? ' active' : '')}
        style={{ paddingLeft: 12 + depth * 14 }}
        title={`${item.name}\n目录：${item.dirPath || '根目录'}\nflow_id：${item.flowId}${item.syncStatus === 'ok' ? `\n已预同步（${item.nodeCount} 节点）` : '\n尚未预同步，点击可按需拉取'}${isQuickOnly ? `\n快评：${score}分（${item.quickScore?.topIssue || ''}）` : ''}`}
        onClick={() => onSelect(item.flowId)}
      >
        <span className={'perf-sync-dot ' + item.syncStatus} />
        <Workflow size={13} className="muted" />
        <span className="perf-tree-name">{item.name}</span>
        <span className="perf-tree-meta">
          {score != null ? (
            <span className={'perf-mini-badge ' + scoreClass}>
              {isQuickOnly ? '快' : ''}{score}分{highCnt > 0 ? `·高${highCnt}` : ''}
            </span>
          ) : item.syncStatus === 'ok' && item.nodeCount > 0 ? (
            <span className="perf-mini-badge muted">{item.nodeCount}步</span>
          ) : null}
        </span>
      </div>
    )
  }

  const renderDir = (node: DirNode, depth: number) => {
    const isOpen = expandAll || openDirs.has(node.path)
    return (
      <div key={node.path}>
        <div
          className="perf-tree-row"
          style={{ paddingLeft: 6 + depth * 14 }}
          onClick={() => toggleDir(node.path)}
          title={node.path}
        >
          {isOpen ? <ChevronDown size={13} className="muted" /> : <ChevronRight size={13} className="muted" />}
          {isOpen ? <FolderOpen size={14} className="icon-dir" /> : <Folder size={14} className="icon-dir" />}
          <span className="perf-tree-name">{node.name}</span>
          <span className="perf-tree-meta">
            <span className="perf-mini-badge muted">{node.totalCount}</span>
          </span>
        </div>
        {isOpen && (
          <>
            {node.dirs.map((child) => renderDir(child, depth + 1))}
            {node.items.map((item) => renderEtlRow(item, depth + 1))}
          </>
        )}
      </div>
    )
  }

  return (
    <aside className="perf-sidebar">
      <div className="perf-side-head">
        <div className="perf-side-title-row">
          <span
            className="perf-side-title clickable"
            title="回到性能分析总览"
            onClick={() => onSelect(null)}
          >
            <Workflow size={14} />观远 ETL 目录
          </span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <PerfHoverTip
              title="预同步 ETL（拉取节点图与 SQL）"
              what="把观远 ETL 的节点结构、SQL 代码和上游表字段增量拉到本地数据库；只拉配置元数据，不拉真实业务数据。"
              when="首次使用、准备做「静态快评」，或线上新增/改动了 ETL 需要更新本地代码时点击。"
              cost="弹窗选目录后后台执行，默认自动跳过已同步项，仅读观远不影响线上任务。"
              status={
                sync?.running
                  ? `后台预同步进行中：${sync.done}/${sync.total}`
                  : `当前已同步 ${counts.synced}/${counts.total} 个 ETL`
              }
            >
              <button
                type="button"
                className={'btn' + (sync?.running ? '' : ' primary')}
                onClick={onOpenSyncModal}
              >
                {sync?.running ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
                {sync?.running ? `同步中 ${sync.done}/${sync.total}` : '预同步 ETL'}
              </button>
            </PerfHoverTip>
            {onCollapse && (
              <button
                type="button"
                className="icon-btn"
                title="收起左侧 ETL 目录树（腾出更宽报告视野）"
                onClick={onCollapse}
              >
                <PanelLeftClose size={14} />
              </button>
            )}
          </div>
        </div>

        {sync?.running && (
          <div className="perf-sync-bar">
            <div className="perf-sync-bar-row">
              <span>{sync.dirPrefix ? `目录：${sync.dirPrefix}` : '全量预同步中…'}</span>
              <span>{syncPct}%</span>
            </div>
            <div className="perf-progress-track">
              <div className="perf-progress-fill" style={{ width: `${Math.max(4, syncPct)}%` }} />
            </div>
            <div className="perf-sync-bar-row" style={{ fontSize: 11, opacity: 0.9 }}>
              <span>已处理 {sync.done}/{sync.total}</span>
              <span>新增 {sync.synced} · 跳过 {sync.skipped}{sync.failed > 0 ? ` · 失败 ${sync.failed}` : ''}</span>
            </div>
          </div>
        )}

        <div className="perf-search">
          <Search size={13} className="muted" />
          <input
            value={search}
            onChange={(e) => onSearch(e.target.value)}
            placeholder="搜索 ETL 名称 / 目录 / flow_id"
          />
          {search && (
            <button type="button" className="icon-btn" style={{ width: 18, height: 18 }} onClick={() => onSearch('')}>
              <X size={12} />
            </button>
          )}
        </div>

        <div className="perf-filter-chips">
          {(
            [
              ['all', '全部', counts.total],
              ['synced', '已同步', counts.synced],
              ['analyzed', '已分析', counts.analyzed],
              ['high_risk', '有高危', counts.highRisk],
            ] as [PerfFilter, string, number][]
          ).map(([k, label, n]) => (
            <button
              key={k}
              type="button"
              className={'perf-chip' + (filter === k ? ' on' : '')}
              onClick={() => onFilter(k)}
            >
              {label}
              <span>{n}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="perf-tree">
        {loading && items.length === 0 ? (
          <div className="tree-empty" style={{ display: 'flex', alignItems: 'center', gap: 6, padding: 14 }}>
            <Loader2 size={13} className="spin" />加载观远 ETL 目录…
          </div>
        ) : items.length === 0 ? (
          <div className="tree-empty" style={{ padding: 14 }}>
            {counts.total === 0 ? '暂无 ETL 记录，请先点击「预同步 ETL」' : '当前筛选条件下无匹配 ETL'}
          </div>
        ) : (
          <>
            {tree.dirs.map((d) => renderDir(d, 0))}
            {tree.rootItems.map((it) => renderEtlRow(it, 0))}
          </>
        )}
      </div>
    </aside>
  )
}
