import { IconButton } from './Tooltip'
import { Database, Loader2, RefreshCw, Search, Table2, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api, errorText, type DatasetHit } from '../api'
import { categoryName, layerClass, useModelStore, type DataModel } from '../models'
import ModalBackdrop from './ModalBackdrop'
import ModalDialog from './ModalDialog'

function formatCatalogTime(iso: string | null | undefined): string {
  if (!iso) return ''
  return iso.slice(0, 16).replace('T', ' ')
}

export function CatalogSyncBar({
  onSynced,
  compact,
}: {
  onSynced?: (res: { count: number; etlCount: number; syncedAt: string }) => void
  compact?: boolean
}) {
  const [info, setInfo] = useState<{ count: number; syncedAt: string | null } | null>(null)
  const [loading, setLoading] = useState(true)
  const [syncing, setSyncing] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    api.catalogInfo()
      .then((res) => {
        if (mountedRef.current) setInfo(res)
      })
      .catch(() => {
        // Non-blocking: user can still search or click sync directly.
      })
      .finally(() => {
        if (mountedRef.current) setLoading(false)
      })
    return () => {
      mountedRef.current = false
    }
  }, [])

  const handleSync = async () => {
    if (syncing) return
    setSyncing(true)
    setErr(null)
    try {
      const res = await api.sync()
      if (!mountedRef.current) return
      setInfo({ count: res.count, syncedAt: res.syncedAt })
      onSynced?.(res)
    } catch (e) {
      if (mountedRef.current) setErr(errorText(e))
    } finally {
      if (mountedRef.current) setSyncing(false)
    }
  }

  return (
    <div className={'catalog-sync-bar' + (compact ? ' compact' : '')}>
      <div className="catalog-sync-main">
        <span className="catalog-sync-info">
          {loading
            ? '读取本地目录缓存状态…'
            : info?.syncedAt
              ? `目录缓存：${info.count.toLocaleString()} 张 · 同步于 ${formatCatalogTime(info.syncedAt)}`
              : '本地目录尚未同步，请先同步观远目录'}
        </span>
        <button
          type="button"
          className="btn catalog-sync-btn"
          disabled={syncing}
          title="从观远重新拉取最新数据集与目录路径到本地缓存"
          onClick={() => void handleSync()}
        >
          {syncing ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
          {syncing ? '同步中…' : '同步目录'}
        </button>
      </div>
      {err && (
        <div className="catalog-sync-err" role="alert">
          同步目录失败：{err}
        </div>
      )}
    </div>
  )
}

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <ModalBackdrop className="modal-bg" onClose={onClose}>
      <ModalDialog className="modal picker" minWidth={400} minHeight={280} aria-label={title}>
        <div className="panel-head"><span className="panel-title">{title}</span>
          <IconButton className="icon-btn" label="关闭" onClick={onClose}><X size={15} /></IconButton></div>
        {children}
      </ModalDialog>
    </ModalBackdrop>
  )
}

function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <div className="search">
      <Search size={14} className="muted" />
      <input autoFocus value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} spellCheck={false} />
      {value && <IconButton label="清空搜索" className="icon-btn search-clear" onClick={() => onChange('')}><X size={14} /></IconButton>}
    </div>
  )
}

/** Search the Guandata catalog. `blockTaken` refuses datasets that already back a model (one model, one table). */
export default function DatasetPicker({ title, onPick, onClose, blockTaken, exceptModel }: {
  title: string
  onPick: (hit: DatasetHit) => void
  onClose: () => void
  blockTaken?: boolean
  /** The model being edited, whose own dataset is not taken. */
  exceptModel?: string
}) {
  const s = useModelStore()
  const [text, setText] = useState('')
  const [hits, setHits] = useState<DatasetHit[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [retrySeq, setRetrySeq] = useState(0)

  useEffect(() => {
    const q = text.trim()
    if (!q) {
      setHits(null)
      setLoading(false)
      setError(null)
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    const t = setTimeout(() => {
      api.search(q)
        .then((res) => { if (alive) setHits(res) })
        .catch((e) => { if (alive) { setError(errorText(e)); setHits(null) } })
        .finally(() => { if (alive) setLoading(false) })
    }, 150)
    return () => { alive = false; clearTimeout(t) }
  }, [text, retrySeq])

  const takenBy = (id: string) => s.models.find((m) => m.datasetId === id && m.id !== exceptModel)
  return (
    <Modal title={title} onClose={onClose}>
      <CatalogSyncBar onSynced={() => setRetrySeq((n) => n + 1)} />
      <SearchBox value={text} onChange={setText} placeholder="搜索观远数据集" />
      <div className="picker-list">
        {error && (
          <div className="error-box" role="alert">
            搜索失败：{error} <button type="button" className="link" onClick={() => setRetrySeq((n) => n + 1)}>重试</button>
          </div>
        )}
        {!error && !hits && !loading && <div className="tree-empty">输入名称搜索观远数据集</div>}
        {!error && loading && <div className="tree-empty"><Loader2 size={14} className="spin" /></div>}
        {!error && !loading && hits?.length === 0 && <div className="tree-empty">无结果</div>}
        {!error && hits?.map((h) => {
          const m = takenBy(h.id)
          const blocked = !!(m && blockTaken)
          return (
            <div key={h.id} className={'list-row' + (blocked ? ' disabled' : '')} onClick={() => !blocked && onPick(h)}
              title={m ? `已对应模型「${m.name}」` : h.id}>
              <Database size={13} className="icon-ds" />
              <span className="list-name">{h.name}</span>
              <span className="picker-path">{h.dirPath || '/'}</span>
              {m ? <span className="tag">模型：{m.name}</span> : h.displayType && <span className="tag">{h.displayType}</span>}
            </div>
          )
        })}
      </div>
    </Modal>
  )
}

/** Pick one of the configured models; `allow` filters out the ones that would form a cycle or are already added. */
export function ModelPicker({ onPick, onClose, allow }: {
  onPick: (m: DataModel) => void
  onClose: () => void
  allow: (m: DataModel) => boolean
}) {
  const s = useModelStore()
  const [text, setText] = useState('')
  const q = text.trim().toLowerCase()
  const list = s.models.filter((m) => allow(m) && (!q || m.name.toLowerCase().includes(q) || m.table.toLowerCase().includes(q)))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh'))
  return (
    <Modal title="添加上游模型" onClose={onClose}>
      <SearchBox value={text} onChange={setText} placeholder="搜索模型名或表名" />
      <div className="picker-list">
        {list.length === 0 && <div className="tree-empty">{s.models.length ? '没有可选的模型' : '还没有其他模型'}</div>}
        {list.map((m) => {
          const layer = categoryName(s, m.layerId)
          return (
            <div key={m.id} className="list-row" onClick={() => onPick(m)}>
              <Table2 size={13} className="icon-ds" />
              <span className="list-name">{m.name}</span>
              <code className="picker-path">{m.table}</code>
              {layer && <span className={'ltag ' + layerClass(layer)}>{layer}</span>}
            </div>
          )
        })}
      </div>
    </Modal>
  )
}

export { Modal }
