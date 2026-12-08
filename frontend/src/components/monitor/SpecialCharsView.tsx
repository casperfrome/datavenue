import { Edit3, Loader2, Plus, RotateCcw, Sparkles, Trash2, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api, errorText, type MonitorSpecialChar } from '../../api'
import ModalBackdrop from '../ModalBackdrop'
import ModalDialog from '../ModalDialog'

const CATEGORY_LABEL: Record<string, string> = {
  whitespace: '空白字符',
  newline: '换行字符',
  invisible: '不可见字符',
  control: '控制字符',
  custom: '自定义',
}

function describeUnicode(ch: MonitorSpecialChar): string {
  if (ch.isRegex) return `REGEX: ${ch.charValue}`
  return [...ch.charValue]
    .map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`)
    .join(' ')
}

export default function SpecialCharsView({
  chars,
  onChanged,
  onBusyChange,
}: {
  chars: MonitorSpecialChar[]
  onChanged: () => Promise<void> | void
  onBusyChange?: (busyCount: number) => void
}) {
  const [editing, setEditing] = useState<MonitorSpecialChar | 'new' | null>(null)
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set())
  const busyRef = useRef<Set<string>>(new Set())
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  useEffect(() => {
    onBusyChange?.(busyKeys.size)
  }, [busyKeys.size, onBusyChange])

  const runBusy = async (key: string, fn: () => Promise<void>) => {
    if (busyRef.current.has(key)) return
    busyRef.current.add(key)
    setBusyKeys((cur) => {
      const next = new Set(cur)
      next.add(key)
      return next
    })
    try {
      await fn()
    } finally {
      busyRef.current.delete(key)
      setBusyKeys((cur) => {
        if (!cur.has(key)) return cur
        const next = new Set(cur)
        next.delete(key)
        return next
      })
    }
  }

  const patchChar = async (ch: MonitorSpecialChar, patch: Partial<MonitorSpecialChar>) => {
    await runBusy(`char:${ch.id}`, async () => {
      setNotice(null)
      try {
        await api.updateMonitorSpecialChar(ch.id, patch)
        await onChanged()
      } catch (e) {
        setNotice({ ok: false, text: errorText(e) })
      }
    })
  }

  const remove = async (ch: MonitorSpecialChar) => {
    if (!window.confirm(`确定删除自定义特殊字符「${ch.name}」？`)) return
    await runBusy(`char:${ch.id}`, async () => {
      setNotice(null)
      try {
        await api.deleteMonitorSpecialChar(ch.id)
        await onChanged()
        setNotice({ ok: true, text: `已删除「${ch.name}」` })
      } catch (e) {
        setNotice({ ok: false, text: errorText(e) })
      }
    })
  }

  const resetDefaults = async () => {
    if (!window.confirm('将所有内置预置字符恢复为默认配置？（不会删除你新增的自定义字符）')) return
    await runBusy('reset', async () => {
      setNotice(null)
      try {
        await api.resetMonitorSpecialChars()
        await onChanged()
        setNotice({ ok: true, text: '已恢复内置特殊字符默认配置' })
      } catch (e) {
        setNotice({ ok: false, text: errorText(e) })
      }
    })
  }

  return (
    <>
      <div className="mon-head">
        <div className="mon-head-title">
          <h1><Sparkles size={18} />特殊字符表</h1>
          <span className="mon-head-sub">
            供「填写规范」检测脏字符（各类空格默认仅检首尾），并按「参与校验前清洗」开关供其余五大模块校验前清洗与全空行判空复用（空格仅去首尾，其他勾选字符全清除）。
          </span>
        </div>
        <div className="mon-actions">
          <button type="button" className="btn" disabled={busyKeys.has('reset')} onClick={() => { void resetDefaults() }}>
            {busyKeys.has('reset') ? <Loader2 size={13} className="spin" /> : <RotateCcw size={13} />}
            恢复默认预置
          </button>
          <button type="button" className="btn primary" onClick={() => setEditing('new')}>
            <Plus size={14} />新增特殊字符
          </button>
        </div>
      </div>

      {notice && (
        <div className={notice.ok ? 'mon-inline-ok' : 'mon-inline-err'} role={notice.ok ? 'status' : 'alert'}>
          {notice.text}
        </div>
      )}

      <div className="mon-table-wrap">
        <table className="mon-table">
          <thead>
            <tr>
              <th>字符名称</th>
              <th>高亮标记</th>
              <th>编码 / 表达式</th>
              <th>分类</th>
              <th>检测位置</th>
              <th>参与校验前清洗</th>
              <th>状态</th>
              <th style={{ width: 120 }}>操作</th>
            </tr>
          </thead>
          <tbody>
            {chars.map((ch) => (
              <tr key={ch.id} style={ch.enabled ? undefined : { opacity: 0.55 }}>
                <td>
                  <div style={{ fontWeight: 600 }}>
                    {ch.name} {ch.isBuiltin && <span className="tag" style={{ marginLeft: 4 }}>内置</span>}
                  </div>
                  {ch.description && <div className="small muted">{ch.description}</div>}
                </td>
                <td><span className="mon-sc-tok">{ch.displayToken}</span></td>
                <td><code className="small">{describeUnicode(ch)}</code></td>
                <td><span className="tag">{CATEGORY_LABEL[ch.category] ?? ch.category}</span></td>
                <td>
                  {(() => {
                    const supportsSmart = !ch.isRegex && ch.charValue === ' '
                    return (
                      <div className="seg" style={{ margin: 0, width: supportsSmart ? 204 : 136 }}>
                        <button
                          type="button"
                          disabled={busyKeys.has(`char:${ch.id}`)}
                          className={ch.matchMode === 'any' ? 'on' : ''}
                          onClick={() => { void patchChar(ch, { matchMode: 'any' }) }}
                        >
                          任意位置
                        </button>
                        {supportsSmart && (
                          <button
                            type="button"
                            disabled={busyKeys.has(`char:${ch.id}`)}
                            className={ch.matchMode === 'smart' ? 'on' : ''}
                            title="放行英↔英、中↔英、数↔英之间的单个空格，仍拦截首尾、连续多空格、符号相邻及纯中文/纯数字间空格"
                            onClick={() => { void patchChar(ch, { matchMode: 'smart' }) }}
                          >
                            智能词间
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busyKeys.has(`char:${ch.id}`)}
                          className={ch.matchMode === 'edge' ? 'on' : ''}
                          onClick={() => { void patchChar(ch, { matchMode: 'edge' }) }}
                        >
                          仅首尾
                        </button>
                      </div>
                    )
                  })()}
                </td>
                <td>
                  <label className="mon-check-line">
                    <input
                      type="checkbox"
                      disabled={busyKeys.has(`char:${ch.id}`)}
                      checked={ch.usedForNullClean}
                      onChange={(e) => { void patchChar(ch, { usedForNullClean: e.target.checked }) }}
                    />
                    <span>{ch.usedForNullClean ? '参与清洗' : '否'}</span>
                  </label>
                </td>
                <td>
                  <label className="onto-switch">
                    <input
                      type="checkbox"
                      disabled={busyKeys.has(`char:${ch.id}`)}
                      checked={ch.enabled}
                      onChange={(e) => { void patchChar(ch, { enabled: e.target.checked }) }}
                    />
                    <i />
                    <span>{ch.enabled ? '启用' : '停用'}</span>
                  </label>
                </td>
                <td>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button type="button" className="btn" onClick={() => setEditing(ch)}>
                      <Edit3 size={12} />编辑
                    </button>
                    {!ch.isBuiltin && (
                      <button type="button" className="btn mon-btn-danger" disabled={busyKeys.has(`char:${ch.id}`)} onClick={() => { void remove(ch) }}>
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {editing && (
        <CharFormModal
          initial={editing === 'new' ? null : editing}
          onSaved={async () => {
            setEditing(null)
            await onChanged()
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  )
}

function CharFormModal({
  initial,
  onSaved,
  onClose,
}: {
  initial: MonitorSpecialChar | null
  onSaved: () => Promise<void>
  onClose: () => void
}) {
  const [name, setName] = useState(initial?.name ?? '')
  const [charValue, setCharValue] = useState(initial?.charValue ?? '')
  const [isRegex, setIsRegex] = useState(initial?.isRegex ?? false)
  const [displayToken, setDisplayToken] = useState(initial?.displayToken ?? '')
  const [matchMode, setMatchMode] = useState<'any' | 'edge' | 'smart'>(initial?.matchMode ?? 'any')
  const [usedForNullClean, setUsedForNullClean] = useState(initial?.usedForNullClean ?? false)
  const [enabled, setEnabled] = useState(initial?.enabled ?? true)
  const [description, setDescription] = useState(initial?.description ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const isBuiltin = Boolean(initial?.isBuiltin)
  const supportsSmart = !isRegex && charValue === ' '
  const effectiveMatchMode: 'any' | 'edge' | 'smart' = matchMode === 'smart' && !supportsSmart ? 'any' : matchMode

  const submit = async () => {
    if (!name.trim() || (!isBuiltin && !charValue)) {
      setError('请填写名称和检测字符 / 表达式')
      return
    }
    setSaving(true)
    setError(null)
    try {
      const basePayload = {
        name: name.trim(),
        displayToken: displayToken.trim() || `[${name.trim().slice(0, 4)}]`,
        matchMode: effectiveMatchMode,
        usedForNullClean,
        enabled,
        description: description.trim(),
      }
      if (initial) {
        await api.updateMonitorSpecialChar(
          initial.id,
          isBuiltin ? basePayload : { ...basePayload, charValue, isRegex },
        )
      } else {
        await api.createMonitorSpecialChar({ ...basePayload, charValue, isRegex, category: 'custom' })
      }
      await onSaved()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <ModalBackdrop className="mon-modal-bg" onClose={onClose}>
      <ModalDialog className="mon-modal" style={{ maxWidth: 540 }}>
        <div className="mon-modal-head">
          <Sparkles size={15} />
          <h3>{initial ? `编辑特殊字符 · ${initial.name}` : '新增自定义特殊字符'}</h3>
          <button type="button" className="icon-btn" onClick={onClose}><X size={15} /></button>
        </div>
        <div className="mon-modal-body">
          {error && <div className="mon-inline-err">{error}</div>}
          <div className="mon-form-2">
            <div className="mon-form-row">
              <label>字符名称</label>
              <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="如：中文顿号、Emoji、竖线" />
            </div>
            <div className="mon-form-row">
              <label>明细高亮标记</label>
              <input type="text" className="mono" value={displayToken} onChange={(e) => setDisplayToken(e.target.value)} placeholder="如：[|] 或 ␣" />
            </div>
          </div>
          <div className="mon-form-row">
            <label>{isRegex ? 'Spark 正则表达式（RLIKE）' : '精确匹配的字符或子串'}</label>
            {isBuiltin && initial ? (
              <div className="mon-spk-readonly" style={{ padding: '7px 10px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <code className="small">{describeUnicode(initial)}</code>
                  <span className="small muted">内置字符定义受保护（防止换行/不可见字符被单行输入框破坏），可调整名称、标记、检测位置与启停状态</span>
                </div>
              </div>
            ) : (
              <>
                <input
                  type="text"
                  className="mono"
                  value={charValue}
                  onChange={(e) => setCharValue(e.target.value)}
                  placeholder={isRegex ? '如：[\\u2000-\\u200F] 或 \\p{Cntrl}' : '直接粘贴或输入要拦截的字符'}
                />
                {!isRegex && charValue && (
                  <span className="small muted">
                    Unicode：<code>{[...charValue].map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`).join(' ')}</code>
                  </span>
                )}
                <label className="mon-check-line" style={{ marginTop: 4 }}>
                  <input type="checkbox" checked={isRegex} onChange={(e) => setIsRegex(e.target.checked)} />
                  按正则表达式（Spark RLIKE）匹配
                </label>
              </>
            )}
          </div>
          <div className="mon-form-2">
            <div className="mon-form-row">
              <label>检测位置</label>
              <select value={effectiveMatchMode} onChange={(e) => setMatchMode(e.target.value as 'any' | 'edge' | 'smart')}>
                <option value="any">任意位置出现即告警</option>
                {supportsSmart && <option value="smart">智能词间（放行中英/英英/数英单空格）</option>}
                <option value="edge">仅首尾出现时告警</option>
              </select>
            </div>
            <div className="mon-form-row" style={{ justifyContent: 'flex-end', gap: 8 }}>
              <label className="mon-check-line">
                <input type="checkbox" checked={usedForNullClean} onChange={(e) => setUsedForNullClean(e.target.checked)} />
                参与其他模块校验前清洗与异常空值判空
              </label>
              <label className="mon-check-line">
                <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
                启用该规则
              </label>
            </div>
          </div>
          <div className="mon-form-row">
            <label>说明</label>
            <input type="text" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="可选说明" />
          </div>
        </div>
        <div className="mon-modal-foot">
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button type="button" className="btn primary" disabled={saving} onClick={() => { void submit() }}>
            {saving && <Loader2 size={13} className="spin" />}
            保存
          </button>
        </div>
      </ModalDialog>
    </ModalBackdrop>
  )
}
