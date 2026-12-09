import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  Loader2,
  RotateCcw,
  Save,
  Search,
  UserCheck,
  UserCog,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import {
  api,
  errorText,
  type PerfOwnerCandidate,
  type PerfOwnerDirectoryItem,
  type PerfOwnerInfo,
} from '../../api'
import ModalBackdrop from '../ModalBackdrop'
import ModalDialog from '../ModalDialog'
import { ownerStatusMeta } from './perfFormat'

interface Props {
  /** Pass a specific ownerKey to open directly on that owner; omit/null for full directory calibration view. */
  initialOwnerKey?: string | null
  /** Optional inline owner seed when opening from a row/header before directory list finishes loading. */
  seedOwner?: PerfOwnerInfo | null
  onClose: () => void
  onSaved: (updated?: PerfOwnerInfo) => void
}

type DirectoryTab = 'attention' | 'all' | 'manual'
type EditTab = 'dingtalk' | 'custom'

function formatCandidateDepts(c: PerfOwnerCandidate): string {
  if (!c.depts || c.depts.length === 0) return '未返回部门'
  return c.depts.map((d) => d.deptPathName || d.deptName).filter(Boolean).join('；')
}

export default function PerfOwnerEditModal({ initialOwnerKey, seedOwner, onClose, onSaved }: Props) {
  const singleMode = Boolean(initialOwnerKey)

  const [dirItems, setDirItems] = useState<PerfOwnerDirectoryItem[]>([])
  const [deptSuggestions, setDeptSuggestions] = useState<string[]>([])
  const [dirLoading, setDirLoading] = useState(true)
  const [dirError, setDirError] = useState<string | null>(null)
  const [dirTab, setDirTab] = useState<DirectoryTab>('attention')
  const [dirQuery, setDirQuery] = useState('')
  const [activeKey, setActiveKey] = useState<string | null>(initialOwnerKey ?? null)

  const [editTab, setEditTab] = useState<EditTab>('dingtalk')
  const [dingQuery, setDingQuery] = useState('')
  const [dingSearching, setDingSearching] = useState(false)
  const [dingResults, setDingResults] = useState<PerfOwnerCandidate[]>([])
  const [dingSearchError, setDingSearchError] = useState<string | null>(null)
  const [pickedDingId, setPickedDingId] = useState<string>('')

  const [customName, setCustomName] = useState('')
  const [customDeptPath, setCustomDeptPath] = useState('')
  const [customTitle, setCustomTitle] = useState('')
  const [manualNote, setManualNote] = useState('')

  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [syncedOwnerSig, setSyncedOwnerSig] = useState<string>('')

  useEffect(() => {
    let cancelled = false
    api
      .perfOwnersList()
      .then((res) => {
        if (cancelled) return
        setDirItems(res.items || [])
        setDeptSuggestions(res.deptSuggestions || [])
        if (!singleMode && !initialOwnerKey && res.items.length > 0) {
          const firstAttention = res.items.find(
            (x) =>
              x.matchStatus === 'ambiguous' ||
              x.matchStatus === 'unmatched' ||
              x.matchStatus === 'dws_unavailable',
          )
          setActiveKey((prev) => prev ?? (firstAttention ?? res.items[0]).ownerKey)
        }
      })
      .catch((e) => {
        if (!cancelled) setDirError(`加载责任人目录失败：${errorText(e)}`)
      })
      .finally(() => {
        if (!cancelled) setDirLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [singleMode, initialOwnerKey])

  const activeOwner: PerfOwnerInfo | null = useMemo(() => {
    if (activeKey) {
      const found = dirItems.find((x) => x.ownerKey === activeKey)
      if (found) return found
    }
    if (seedOwner && (!activeKey || seedOwner.ownerKey === activeKey)) {
      return seedOwner
    }
    return null
  }, [activeKey, dirItems, seedOwner])

  const activeEtlCount = useMemo(() => {
    if (!activeOwner) return null
    const found = dirItems.find((x) => x.ownerKey === activeOwner.ownerKey)
    return found ? found.etlCount : null
  }, [activeOwner, dirItems])

  // Sync form inputs on owner switch using React's derived-state-during-render pattern (avoids cascading effects)
  const ownerSig = activeOwner
    ? `${activeOwner.ownerKey}:${activeOwner.matchStatus}:${activeOwner.dingUserId || ''}:${activeOwner.primaryDeptPath}:${activeOwner.displayName}:${activeOwner.manualNote}`
    : ''
  if (activeOwner && ownerSig !== syncedOwnerSig) {
    setSyncedOwnerSig(ownerSig)
    setFeedback(null)
    setDingSearchError(null)
    setDingResults([])
    setDingQuery(activeOwner.normalizedName || activeOwner.displayName || '')
    setPickedDingId(activeOwner.dingUserId || '')
    setCustomName(activeOwner.displayName || activeOwner.guanName || '')
    setCustomDeptPath(
      activeOwner.depts.length > 0
        ? activeOwner.depts.map((d) => d.deptPathName || d.deptName).filter(Boolean).join('；')
        : '',
    )
    setCustomTitle(activeOwner.title || '')
    setManualNote(activeOwner.manualNote || '')
    setEditTab(activeOwner.matchStatus === 'unmatched' && !activeOwner.dingUserId ? 'custom' : 'dingtalk')
  }

  const filteredDir = useMemo(() => {
    const q = dirQuery.trim().toLowerCase()
    return dirItems.filter((it) => {
      if (
        dirTab === 'attention' &&
        it.matchStatus !== 'ambiguous' &&
        it.matchStatus !== 'unmatched' &&
        it.matchStatus !== 'dws_unavailable' &&
        it.matchStatus !== 'pending'
      ) {
        return false
      }
      if (dirTab === 'manual' && !it.manualOverride) return false
      if (q) {
        const hay = `${it.displayName} ${it.guanName} ${it.primaryDeptPath} ${it.title}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [dirItems, dirTab, dirQuery])

  const handleSearchDingtalk = async () => {
    const q = dingQuery.trim()
    if (!q) return
    setDingSearching(true)
    setDingSearchError(null)
    try {
      const res = await api.perfOwnersDingtalkSearch(q)
      if (res.error) {
        setDingSearchError(res.error)
        setDingResults([])
      } else {
        setDingResults(res.items || [])
        if ((res.items || []).length === 0) {
          setDingSearchError(`钉钉通讯录未找到匹配「${q}」的在职员工`)
        }
      }
    } catch (e) {
      setDingSearchError(`检索钉钉员工失败：${errorText(e)}`)
    } finally {
      setDingSearching(false)
    }
  }

  const handleBindDingtalk = async (dingUserId: string) => {
    if (!activeOwner || !dingUserId) return
    setSaving(true)
    setFeedback(null)
    try {
      const updated = await api.perfOwnerUpdate(activeOwner.ownerKey, {
        mode: 'dingtalk',
        dingUserId,
        manualNote,
      })
      setDirItems((prev) => prev.map((it) => (it.ownerKey === updated.ownerKey ? { ...it, ...updated } : it)))
      setFeedback({ kind: 'ok', text: `已绑定为「${updated.displayName}」（${updated.primaryDeptPath || '无部门'}）` })
      onSaved(updated)
      if (singleMode) {
        window.setTimeout(() => onClose(), 320)
      }
    } catch (e) {
      setFeedback({ kind: 'err', text: `保存绑定失败：${errorText(e)}` })
    } finally {
      setSaving(false)
    }
  }

  const handleSaveCustom = async () => {
    if (!activeOwner) return
    setSaving(true)
    setFeedback(null)
    try {
      const updated = await api.perfOwnerUpdate(activeOwner.ownerKey, {
        mode: 'custom',
        displayName: customName.trim() || activeOwner.guanName,
        deptPath: customDeptPath.trim(),
        title: customTitle.trim(),
        manualNote,
      })
      setDirItems((prev) => prev.map((it) => (it.ownerKey === updated.ownerKey ? { ...it, ...updated } : it)))
      setFeedback({ kind: 'ok', text: `已保存人工校准：${updated.displayName} · ${updated.primaryDeptPath || '未填部门'}` })
      onSaved(updated)
      if (singleMode) {
        window.setTimeout(() => onClose(), 320)
      }
    } catch (e) {
      setFeedback({ kind: 'err', text: `保存人工校准失败：${errorText(e)}` })
    } finally {
      setSaving(false)
    }
  }

  const handleReset = async () => {
    if (!activeOwner) return
    setSaving(true)
    setFeedback(null)
    try {
      const updated = await api.perfOwnerUpdate(activeOwner.ownerKey, { mode: 'reset' })
      setDirItems((prev) => prev.map((it) => (it.ownerKey === updated.ownerKey ? { ...it, ...updated } : it)))
      setFeedback({ kind: 'ok', text: `已恢复自动匹配（当前状态：${ownerStatusMeta(updated.matchStatus).label}）` })
      onSaved(updated)
    } catch (e) {
      setFeedback({ kind: 'err', text: `恢复自动匹配失败：${errorText(e)}` })
    } finally {
      setSaving(false)
    }
  }

  const candidateList: PerfOwnerCandidate[] = useMemo(() => {
    if (dingResults.length > 0) return dingResults
    return activeOwner?.candidates || []
  }, [dingResults, activeOwner])

  const attentionCount = useMemo(
    () =>
      dirItems.filter(
        (x) =>
          x.matchStatus === 'ambiguous' ||
          x.matchStatus === 'unmatched' ||
          x.matchStatus === 'dws_unavailable' ||
          x.matchStatus === 'pending',
      ).length,
    [dirItems],
  )
  const manualCount = useMemo(() => dirItems.filter((x) => x.manualOverride).length, [dirItems])

  return (
    <ModalBackdrop className="perf-modal-mask" onClose={onClose}>
      <ModalDialog
        className={'perf-modal ' + (singleMode ? 'perf-owner-modal-sm' : 'perf-owner-modal-lg')}
        aria-label="责任人与钉钉部门映射校准"
      >
        <div className="perf-modal-head">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <UserCog size={14} />
            {singleMode ? `校准责任人：${activeOwner?.guanName || initialOwnerKey}` : '责任人与钉钉部门映射校准'}
          </span>
          <button type="button" className="icon-btn" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        <div className={'perf-owner-modal-body' + (singleMode ? ' single' : '')}>
          {!singleMode && (
            <div className="perf-owner-dir-pane">
              <div className="perf-filter-chips" style={{ marginBottom: 6 }}>
                <button
                  type="button"
                  className={'perf-chip' + (dirTab === 'attention' ? ' on' : '')}
                  onClick={() => setDirTab('attention')}
                >
                  待处理 <span>{attentionCount}</span>
                </button>
                <button
                  type="button"
                  className={'perf-chip' + (dirTab === 'all' ? ' on' : '')}
                  onClick={() => setDirTab('all')}
                >
                  全部 <span>{dirItems.length}</span>
                </button>
                <button
                  type="button"
                  className={'perf-chip' + (dirTab === 'manual' ? ' on' : '')}
                  onClick={() => setDirTab('manual')}
                >
                  已校准 <span>{manualCount}</span>
                </button>
              </div>
              <div className="perf-search" style={{ marginBottom: 6 }}>
                <Search size={12} className="muted" />
                <input
                  value={dirQuery}
                  onChange={(e) => setDirQuery(e.target.value)}
                  placeholder="搜索姓名 / 部门…"
                />
                {dirQuery && (
                  <button type="button" className="icon-btn" style={{ width: 16, height: 16 }} onClick={() => setDirQuery('')}>
                    ×
                  </button>
                )}
              </div>
              {dirLoading ? (
                <div className="perf-empty-state" style={{ padding: 24 }}>
                  <Loader2 size={16} className="spin" />
                </div>
              ) : dirError ? (
                <div className="perf-notice err">{dirError}</div>
              ) : filteredDir.length === 0 ? (
                <div className="small muted" style={{ padding: 14, textAlign: 'center' }}>
                  当前分类下暂无责任人
                </div>
              ) : (
                <div className="perf-owner-dir-list">
                  {filteredDir.map((it) => {
                    const sm = ownerStatusMeta(it.matchStatus)
                    const isOn = it.ownerKey === activeOwner?.ownerKey
                    return (
                      <button
                        key={it.ownerKey}
                        type="button"
                        className={'perf-owner-dir-row' + (isOn ? ' on' : '')}
                        onClick={() => setActiveKey(it.ownerKey)}
                      >
                        <div className="perf-owner-dir-row-top">
                          <span style={{ fontWeight: 600 }}>{it.displayName}</span>
                          {it.guanName && it.guanName !== it.displayName && (
                            <span className="small muted">({it.guanName})</span>
                          )}
                          <span className={'perf-pill ' + sm.cls} style={{ marginLeft: 'auto' }}>
                            {sm.label}
                          </span>
                        </div>
                        <div className="perf-owner-dir-row-sub">
                          <span className="muted">{it.primaryDeptPath || '暂无部门'}</span>
                          <span className="muted">{it.etlCount} 个 ETL</span>
                        </div>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          <div className="perf-owner-edit-pane">
            {!activeOwner ? (
              <div className="perf-empty-state" style={{ padding: 36 }}>
                <div className="small muted">{dirLoading ? '加载中…' : '请从左侧选择一位责任人进行校准'}</div>
              </div>
            ) : (
              <>
                <div className="perf-owner-current-card">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <b style={{ fontSize: 13.5 }}>{activeOwner.displayName}</b>
                    {activeOwner.guanName && (
                      <span className="perf-meta-tag">观远账号：{activeOwner.guanName}</span>
                    )}
                    <span className={'perf-pill ' + ownerStatusMeta(activeOwner.matchStatus).cls}>
                      {ownerStatusMeta(activeOwner.matchStatus).label}
                    </span>
                    {activeEtlCount != null && (
                      <span className="small muted">名下 {activeEtlCount} 个 ETL</span>
                    )}
                    {activeOwner.manualOverride && (
                      <button
                        type="button"
                        className="btn"
                        style={{ marginLeft: 'auto' }}
                        disabled={saving}
                        onClick={() => void handleReset()}
                        title="清除手工校准并重新自动匹配钉钉"
                      >
                        <RotateCcw size={11} />恢复自动匹配
                      </button>
                    )}
                  </div>
                  <div className="small muted" style={{ marginTop: 4 }}>
                    当前部门：{activeOwner.depts.length > 0 ? activeOwner.depts.map((d) => d.deptPathName).join('；') : '未匹配'}
                    {activeOwner.title ? ` · 岗位：${activeOwner.title}` : ''}
                    {activeOwner.supervisorName ? ` · 主管：${activeOwner.supervisorName}` : ''}
                  </div>
                </div>

                {feedback && (
                  <div className={'perf-notice ' + feedback.kind}>
                    <span>{feedback.text}</span>
                  </div>
                )}

                <div className="perf-seg-group" style={{ alignSelf: 'flex-start' }}>
                  <button
                    type="button"
                    className={'perf-seg-btn' + (editTab === 'dingtalk' ? ' on' : '')}
                    onClick={() => setEditTab('dingtalk')}
                  >
                    <UserCheck size={12} style={{ verticalAlign: -2, marginRight: 4 }} />
                    绑定钉钉在职员工
                  </button>
                  <button
                    type="button"
                    className={'perf-seg-btn' + (editTab === 'custom' ? ' on' : '')}
                    onClick={() => setEditTab('custom')}
                  >
                    <Building2 size={12} style={{ verticalAlign: -2, marginRight: 4 }} />
                    手工填写（离职/特殊账号）
                  </button>
                </div>

                {editTab === 'dingtalk' ? (
                  <div className="perf-owner-form-section">
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        className="perf-input"
                        style={{ flex: 1 }}
                        value={dingQuery}
                        onChange={(e) => setDingQuery(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleSearchDingtalk()
                        }}
                        placeholder="输入钉钉在职员工姓名搜索…"
                      />
                      <button
                        type="button"
                        className="btn primary"
                        disabled={dingSearching || !dingQuery.trim()}
                        onClick={() => void handleSearchDingtalk()}
                      >
                        {dingSearching ? <Loader2 size={12} className="spin" /> : <Search size={12} />}
                        搜钉钉
                      </button>
                    </div>

                    {dingSearchError && (
                      <div className="perf-notice err">
                        <AlertTriangle size={13} />
                        <span>{dingSearchError}</span>
                      </div>
                    )}

                    {candidateList.length > 0 ? (
                      <div className="perf-owner-cands">
                        <div className="small muted">
                          {dingResults.length > 0 ? '钉钉检索候选' : '自动识别到的同名候选'}（点击选择后保存）：
                        </div>
                        {candidateList.map((c) => {
                          const picked = pickedDingId === c.dingUserId
                          return (
                            <div
                              key={c.dingUserId}
                              className={'perf-owner-cand-card' + (picked ? ' on' : '')}
                              onClick={() => setPickedDingId(c.dingUserId)}
                            >
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <input
                                  type="radio"
                                  name="dingCand"
                                  checked={picked}
                                  onChange={() => setPickedDingId(c.dingUserId)}
                                />
                                <b>{c.dingName}</b>
                                {c.title && <span className="perf-meta-tag">{c.title}</span>}
                                {c.supervisorName && <span className="small muted">主管：{c.supervisorName}</span>}
                              </div>
                              <div className="small muted" style={{ marginLeft: 20, marginTop: 2 }}>
                                {formatCandidateDepts(c)}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    ) : (
                      <div className="small muted" style={{ lineHeight: 1.5 }}>
                        点击「搜钉钉」实时检索在职通讯录，或切到「手工填写」为离职/外部账号指定归属部门。
                      </div>
                    )}

                    <div className="perf-field">
                      <label>备注（可选）</label>
                      <input
                        className="perf-input"
                        value={manualNote}
                        onChange={(e) => setManualNote(e.target.value)}
                        placeholder="例如：账号已交接 / 同名确认为技术部人员"
                      />
                    </div>

                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                      <button type="button" className="btn" onClick={onClose}>关闭</button>
                      <button
                        type="button"
                        className="btn primary"
                        disabled={saving || !pickedDingId}
                        onClick={() => void handleBindDingtalk(pickedDingId)}
                      >
                        {saving ? <Loader2 size={12} className="spin" /> : <CheckCircle2 size={12} />}
                        保存钉钉绑定
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="perf-owner-form-section">
                    <div className="perf-field">
                      <label>展示姓名</label>
                      <input
                        className="perf-input"
                        value={customName}
                        onChange={(e) => setCustomName(e.target.value)}
                        placeholder="留空则使用观远账号名"
                      />
                    </div>
                    <div className="perf-field">
                      <label>部门路径（格式：一级部门-二级部门，多部门用分号分隔）</label>
                      <input
                        className="perf-input"
                        list="dv-perf-dept-suggestions"
                        value={customDeptPath}
                        onChange={(e) => setCustomDeptPath(e.target.value)}
                        placeholder="例如：研发部-数据组（留空表示暂无部门）"
                      />
                      <datalist id="dv-perf-dept-suggestions">
                        {deptSuggestions.map((dp) => (
                          <option key={dp} value={dp} />
                        ))}
                      </datalist>
                    </div>
                    <div className="perf-field">
                      <label>岗位 / 状态标签（可选）</label>
                      <input
                        className="perf-input"
                        value={customTitle}
                        onChange={(e) => setCustomTitle(e.target.value)}
                        placeholder="例如：已离职 / 数据工程师 / 服务账号"
                      />
                    </div>
                    <div className="perf-field">
                      <label>备注（可选）</label>
                      <input
                        className="perf-input"
                        value={manualNote}
                        onChange={(e) => setManualNote(e.target.value)}
                        placeholder="例如：原负责人已离职，暂归属原部门"
                      />
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                      <button type="button" className="btn" onClick={onClose}>关闭</button>
                      <button
                        type="button"
                        className="btn primary"
                        disabled={saving}
                        onClick={() => void handleSaveCustom()}
                      >
                        {saving ? <Loader2 size={12} className="spin" /> : <Save size={12} />}
                        保存人工校准
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </ModalDialog>
    </ModalBackdrop>
  )
}
