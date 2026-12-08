import { Loader2, RotateCcw, SlidersHorizontal, X } from 'lucide-react'
import { useState } from 'react'
import {
  api,
  errorText,
  type RatioThresholdConfig,
  type RatioThresholdsSettings,
} from '../../api'
import ModalBackdrop from '../ModalBackdrop'
import ModalDialog from '../ModalDialog'
import {
  DEFAULT_RATIO_THRESHOLDS,
  formatThresholdPct,
  normalizeGlobalRatioThresholds,
  type RatioModule,
} from './ratioSeverity'

const MODULE_LABELS: Record<RatioModule, { title: string; ratioWord: string }> = {
  missing_value: { title: '异常空值', ratioWord: '空值比例' },
  multi_source_diff: { title: '多源差异', ratioWord: '不一致比例' },
}

function toPctStr(rate: number): string {
  const v = Math.round(rate * 1000) / 10
  return Number.isInteger(v) ? String(v) : v.toFixed(1)
}

function parsePctDraft(raw: string): number | null {
  const s = raw.trim()
  if (s === '') return null
  const n = Number(s)
  if (!Number.isFinite(n) || n < 0 || n > 100) return null
  return Math.round((n / 100) * 1_000_000) / 1_000_000
}

/** Compact 4-tier color legend bar showing the exact threshold bands. */
export function RatioThresholdPreviewBar({
  thresholds,
  compact = false,
}: {
  thresholds: RatioThresholdConfig
  compact?: boolean
}) {
  const wText = formatThresholdPct(thresholds.warnRate)
  const cText = formatThresholdPct(thresholds.criticalRate)
  const hasLow = thresholds.warnRate > 0
  const hasWarn = thresholds.criticalRate > thresholds.warnRate
  return (
    <div className={'mon-sev-legend' + (compact ? ' compact' : '')}>
      <span className="mon-sev-chip ok">
        <i className="mon-sev-dot ok" />0% 正常（通过）
      </span>
      {hasLow && (
        <span className="mon-sev-chip low">
          <i className="mon-sev-dot low" />&lt;{wText} 轻微（通过）
        </span>
      )}
      {hasWarn && (
        <span className="mon-sev-chip warn">
          <i className="mon-sev-dot warn" />{hasLow ? `${wText}~${cText}` : `>0%~${cText}`} 警告（异常）
        </span>
      )}
      <span className="mon-sev-chip critical">
        <i className="mon-sev-dot critical" />
        {thresholds.criticalRate === 0 ? '>0%' : `≥${cText}`} 严重（异常）
      </span>
    </div>
  )
}

/** Inline threshold override editor for RuleFormModal & GroupCheckModal. */
export function RatioThresholdInlineEditor({
  module,
  value,
  globalThresholds,
  onChange,
}: {
  module: RatioModule
  value: RatioThresholdConfig | null | undefined
  globalThresholds?: Partial<RatioThresholdsSettings> | null
  onChange: (next: RatioThresholdConfig | undefined) => void
}) {
  const globalNorm = normalizeGlobalRatioThresholds(globalThresholds)
  const globalPair = globalNorm[module]
  const isCustom = Boolean(value && Number.isFinite(value.warnRate) && Number.isFinite(value.criticalRate))
  const activePair = isCustom && value ? value : globalPair

  const [warnDraft, setWarnDraft] = useState(() => toPctStr(activePair.warnRate))
  const [critDraft, setCritDraft] = useState(() => toPctStr(activePair.criticalRate))

  const parsedW = parsePctDraft(warnDraft)
  const parsedC = parsePctDraft(critDraft)
  const invalidMsg = isCustom
    ? parsedW == null || parsedC == null
      ? '请输入 0 ~ 100 之间的有效百分比'
      : parsedW > parsedC
        ? '警告阈值不能大于严重阈值'
        : null
    : null

  const applyCustomDraft = (nextW: string, nextC: string) => {
    setWarnDraft(nextW)
    setCritDraft(nextC)
    const w = parsePctDraft(nextW)
    const c = parsePctDraft(nextC)
    if (w != null && c != null && w <= c) {
      onChange({ warnRate: w, criticalRate: c })
    }
  }

  return (
    <div className="mon-threshold-box">
      <div className="mon-threshold-head">
        <span className="mon-threshold-title">
          <SlidersHorizontal size={12} />
          严重程度比例阈值（{MODULE_LABELS[module].ratioWord}）
        </span>
        <div className="seg" style={{ margin: 0 }}>
          <button
            type="button"
            className={!isCustom ? 'on' : ''}
            style={{ padding: '0 9px', fontSize: 11.5 }}
            onClick={() => {
              setWarnDraft(toPctStr(globalPair.warnRate))
              setCritDraft(toPctStr(globalPair.criticalRate))
              onChange(undefined)
            }}
          >
            跟随全局默认（{formatThresholdPct(globalPair.warnRate)} / {formatThresholdPct(globalPair.criticalRate)}）
          </button>
          <button
            type="button"
            className={isCustom ? 'on' : ''}
            style={{ padding: '0 9px', fontSize: 11.5 }}
            onClick={() => {
              setWarnDraft(toPctStr(globalPair.warnRate))
              setCritDraft(toPctStr(globalPair.criticalRate))
              onChange({ ...globalPair })
            }}
          >
            自定义本项阈值
          </button>
        </div>
      </div>

      {isCustom && (
        <div className="mon-threshold-inputs">
          <label className="mon-threshold-field">
            <span>警告阈值（异常起点）</span>
            <div className="mon-pct-input">
              <input
                type="number"
                min={0}
                max={100}
                step={1}
                value={warnDraft}
                onChange={(e) => applyCustomDraft(e.target.value, critDraft)}
              />
              <span>%</span>
            </div>
          </label>
          <label className="mon-threshold-field">
            <span>严重阈值（红色起点）</span>
            <div className="mon-pct-input">
              <input
                type="number"
                min={0}
                max={100}
                step={1}
                value={critDraft}
                onChange={(e) => applyCustomDraft(warnDraft, e.target.value)}
              />
              <span>%</span>
            </div>
          </label>
          <button
            type="button"
            className="btn"
            style={{ alignSelf: 'flex-end', height: 28 }}
            onClick={() => applyCustomDraft(toPctStr(DEFAULT_RATIO_THRESHOLDS[module].warnRate), toPctStr(DEFAULT_RATIO_THRESHOLDS[module].criticalRate))}
            title="填回系统内置默认（25% / 50%）"
          >
            <RotateCcw size={11} />重置 25/50
          </button>
        </div>
      )}

      {invalidMsg && <div className="small" style={{ color: 'var(--mon-bad)' }}>{invalidMsg}</div>}

      <RatioThresholdPreviewBar
        thresholds={
          isCustom && parsedW != null && parsedC != null && parsedW <= parsedC
            ? { warnRate: parsedW, criticalRate: parsedC }
            : activePair
        }
        compact
      />
      <div className="small muted">
        低于警告阈值计为「通过」（非零以蓝色提示「轻微」且保留异常明细）；设为 0% 可实现零容忍。
      </div>
    </div>
  )
}

/** Quick modal to adjust global default thresholds for missing_value & multi_source_diff. */
export function GlobalRatioThresholdsModal({
  thresholds,
  focusModule,
  onSaved,
  onClose,
}: {
  thresholds?: Partial<RatioThresholdsSettings> | null
  focusModule?: RatioModule
  onSaved: () => Promise<void>
  onClose: () => void
}) {
  const norm = normalizeGlobalRatioThresholds(thresholds)
  const [mvWarn, setMvWarn] = useState(() => toPctStr(norm.missing_value.warnRate))
  const [mvCrit, setMvCrit] = useState(() => toPctStr(norm.missing_value.criticalRate))
  const [msWarn, setMsWarn] = useState(() => toPctStr(norm.multi_source_diff.warnRate))
  const [msCrit, setMsCrit] = useState(() => toPctStr(norm.multi_source_diff.criticalRate))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const mvW = parsePctDraft(mvWarn)
  const mvC = parsePctDraft(mvCrit)
  const msW = parsePctDraft(msWarn)
  const msC = parsePctDraft(msCrit)

  const submit = async () => {
    if (mvW == null || mvC == null || msW == null || msC == null) {
      setError('所有阈值必须为 0 ~ 100 之间的有效数字')
      return
    }
    if (mvW > mvC) {
      setError('「异常空值」的警告阈值不能大于严重阈值')
      return
    }
    if (msW > msC) {
      setError('「多源差异」的警告阈值不能大于严重阈值')
      return
    }
    setSaving(true)
    setError(null)
    try {
      await api.updateMonitorSettings({
        ratioThresholds: {
          missing_value: { warnRate: mvW, criticalRate: mvC },
          multi_source_diff: { warnRate: msW, criticalRate: msC },
        },
      })
      await onSaved()
      onClose()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setSaving(false)
    }
  }

  const resetAll = () => {
    setMvWarn(toPctStr(DEFAULT_RATIO_THRESHOLDS.missing_value.warnRate))
    setMvCrit(toPctStr(DEFAULT_RATIO_THRESHOLDS.missing_value.criticalRate))
    setMsWarn(toPctStr(DEFAULT_RATIO_THRESHOLDS.multi_source_diff.warnRate))
    setMsCrit(toPctStr(DEFAULT_RATIO_THRESHOLDS.multi_source_diff.criticalRate))
  }

  return (
    <ModalBackdrop className="mon-modal-bg" onClose={onClose}>
      <ModalDialog className="mon-modal" style={{ maxWidth: 600 }}>
        <div className="mon-modal-head">
          <SlidersHorizontal size={16} style={{ color: 'var(--mon-primary)' }} />
          <h3>严重程度比例阈值设置（全局默认）</h3>
          <button type="button" className="icon-btn" onClick={onClose}><X size={15} /></button>
        </div>
        <div className="mon-modal-body">
          {error && <div className="mon-inline-err">{error}</div>}
          <div className="small muted">
            修改后<strong>立即实时生效</strong>，无需重跑 Spark；单条规则或监控组校验项仍可单独覆盖全局默认。低于警告阈值计为「通过」（非零蓝标「轻微」且保留明细），达到警告/严重阈值计为「有异常」。
          </div>

          <div className={'mon-threshold-card' + (focusModule === 'missing_value' ? ' is-focus' : '')}>
            <div className="mon-threshold-head">
              <strong>异常空值 · 全局默认阈值</strong>
              <span className="small muted">内置默认：25% / 50%</span>
            </div>
            <div className="mon-threshold-inputs">
              <label className="mon-threshold-field">
                <span>警告阈值（橙黄 · 异常起点）</span>
                <div className="mon-pct-input">
                  <input type="number" min={0} max={100} step={1} value={mvWarn} onChange={(e) => setMvWarn(e.target.value)} />
                  <span>%</span>
                </div>
              </label>
              <label className="mon-threshold-field">
                <span>严重阈值（红色起点）</span>
                <div className="mon-pct-input">
                  <input type="number" min={0} max={100} step={1} value={mvCrit} onChange={(e) => setMvCrit(e.target.value)} />
                  <span>%</span>
                </div>
              </label>
            </div>
            {mvW != null && mvC != null && mvW <= mvC && (
              <RatioThresholdPreviewBar thresholds={{ warnRate: mvW, criticalRate: mvC }} compact />
            )}
          </div>

          <div className={'mon-threshold-card' + (focusModule === 'multi_source_diff' ? ' is-focus' : '')}>
            <div className="mon-threshold-head">
              <strong>多源差异 · 全局默认阈值</strong>
              <span className="small muted">内置默认：25% / 50%</span>
            </div>
            <div className="mon-threshold-inputs">
              <label className="mon-threshold-field">
                <span>警告阈值（橙黄 · 异常起点）</span>
                <div className="mon-pct-input">
                  <input type="number" min={0} max={100} step={1} value={msWarn} onChange={(e) => setMsWarn(e.target.value)} />
                  <span>%</span>
                </div>
              </label>
              <label className="mon-threshold-field">
                <span>严重阈值（红色起点）</span>
                <div className="mon-pct-input">
                  <input type="number" min={0} max={100} step={1} value={msCrit} onChange={(e) => setMsCrit(e.target.value)} />
                  <span>%</span>
                </div>
              </label>
            </div>
            {msW != null && msC != null && msW <= msC && (
              <RatioThresholdPreviewBar thresholds={{ warnRate: msW, criticalRate: msC }} compact />
            )}
          </div>
        </div>
        <div className="mon-modal-foot">
          <button type="button" className="btn" onClick={resetAll} disabled={saving}>
            <RotateCcw size={12} />恢复内置默认 (25% / 50%)
          </button>
          <span className="grow" />
          <button type="button" className="btn" onClick={onClose} disabled={saving}>取消</button>
          <button type="button" className="btn primary" disabled={saving} onClick={() => { void submit() }}>
            {saving && <Loader2 size={13} className="spin" />}
            保存并立即生效
          </button>
        </div>
      </ModalDialog>
    </ModalBackdrop>
  )
}
