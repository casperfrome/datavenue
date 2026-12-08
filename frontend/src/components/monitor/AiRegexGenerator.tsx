import { Brain, Clock, Coins, Cpu, Loader2, Sparkles } from 'lucide-react'
import { useState } from 'react'
import {
  api,
  errorText,
  type AiRegexGenerateResponse,
  type MonitorEngine,
} from '../../api'

function formatCny(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '¥0.0000'
  if (amount >= 0.0001) return `¥${amount.toFixed(4)}`
  return `¥${amount.toFixed(6)}`
}

export default function AiRegexGenerator({
  tableId,
  groupTableId,
  field,
  fieldType,
  fieldComment,
  negate,
  trimBeforeCheck,
  currentRegex,
  engineOverride,
  onGenerated,
}: {
  tableId: number | null
  groupTableId?: number | null
  field: string
  fieldType?: string
  fieldComment?: string
  negate: boolean
  trimBeforeCheck: boolean
  currentRegex: string
  engineOverride?: MonitorEngine | null
  onGenerated: (regex: string) => void
}) {
  const [prompt, setPrompt] = useState('')
  const [includeSamples, setIncludeSamples] = useState(false)
  const [thinking, setThinking] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<AiRegexGenerateResponse | null>(null)

  const canSample = tableId != null && field.trim().length > 0

  const handleGenerate = async () => {
    const trimmed = prompt.trim()
    if (!trimmed || loading) return
    setLoading(true)
    setError(null)
    try {
      const res = await api.generateMonitorRegex({
        prompt: trimmed,
        tableId,
        ...(groupTableId != null ? { groupTableId } : {}),
        field: field.trim(),
        fieldType: fieldType ?? '',
        fieldComment: fieldComment ?? '',
        negate,
        trimBeforeCheck,
        currentRegex,
        includeSamples: canSample && includeSamples,
        engineOverride: engineOverride ?? null,
        thinking,
      })
      setResult(res)
      onGenerated(res.regex)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setLoading(false)
    }
  }

  const ratesTip = result?.pricing.ratesPer1M
    ? `${result.pricing.tierLabel}单价（元/百万 tokens）：缓存命中 ${result.pricing.ratesPer1M.cacheHit} / 未命中 ${result.pricing.ratesPer1M.cacheMiss} / 输出 ${result.pricing.ratesPer1M.output}（按北京时间工作日 9:00-12:00、14:00-18:00 计高峰，法定节假日暂未自动识别）`
    : undefined

  return (
    <div className="mon-ai-regex-box">
      <div className="mon-ai-regex-head">
        <span className="mon-ai-regex-title">
          <Sparkles size={13} />
          AI 生成 Spark SQL 正则（RLIKE）
        </span>
        <span className="mon-ai-model-tag" title="调用 DeepSeek 官方 API：deepseek-flash (DeepSeek-V4.1-Flash)">
          deepseek-flash
        </span>
      </div>

      <textarea
        rows={2}
        value={prompt}
        disabled={loading}
        onChange={(e) => setPrompt(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault()
            void handleGenerate()
          }
        }}
        placeholder="描述期望匹配的规则，如：必须以 DT 开头，后接 2 位数字、短横线、2 位大写字母和 3 位数字（⌘/Ctrl + Enter 生成）"
      />

      <div className="mon-ai-regex-actions">
        <label
          className="mon-check-line"
          title={canSample ? '拉取当前字段前 20 条高频去重样例值作为 AI 参考上下文' : '请先选择被监控表和监控字段'}
        >
          <input
            type="checkbox"
            checked={canSample && includeSamples}
            disabled={!canSample || loading}
            onChange={(e) => setIncludeSamples(e.target.checked)}
          />
          附带字段样例值
        </label>

        <label
          className="mon-check-line"
          title="开启 DeepSeek 思考模式，复杂正则更稳，但耗时与输出 token 更高"
        >
          <input
            type="checkbox"
            checked={thinking}
            disabled={loading}
            onChange={(e) => setThinking(e.target.checked)}
          />
          <Brain size={12} className="muted" />
          开启思考
        </label>

        <button
          type="button"
          className="btn primary"
          style={{ marginLeft: 'auto', height: 28 }}
          disabled={loading || !prompt.trim()}
          onClick={() => { void handleGenerate() }}
        >
          {loading ? <Loader2 size={12} className="spin" /> : <Sparkles size={12} />}
          {loading ? 'AI 生成中…' : 'AI 生成正则'}
        </button>
      </div>

      {error && <div className="mon-inline-err">{error}</div>}

      {result && (
        <div className="mon-ai-metrics">
          <div className="mon-ai-metrics-row">
            <span className="mon-ai-metric-item" title={`端到端耗时 ${result.elapsedMs} ms`}>
              <Clock size={12} />
              耗时 <strong>{result.elapsedSeconds.toFixed(1)} 秒</strong>
            </span>
            <span className="mon-ai-metric-sep">·</span>
            <span
              className="mon-ai-metric-item"
              title={`输入 ${result.usage.promptTokens}（缓存命中 ${result.usage.cacheHitTokens} / 未命中 ${result.usage.cacheMissTokens}），输出 ${result.usage.completionTokens}${result.usage.reasoningTokens > 0 ? `（含思考 ${result.usage.reasoningTokens}）` : ''}`}
            >
              <Cpu size={12} />
              Token 消耗 <strong>{result.usage.totalTokens.toLocaleString()}</strong>
            </span>
            <span className="mon-ai-metric-sep">·</span>
            <span className="mon-ai-metric-item" title={ratesTip}>
              <Coins size={12} />
              金额 <strong>{formatCny(result.pricing.costCny)}</strong>
              <span className={'mon-ai-tier-badge ' + (result.pricing.tier === 'peak' ? 'peak' : 'off-peak')}>
                {result.pricing.tierLabel}
              </span>
            </span>
          </div>
          <div className="mon-ai-metrics-detail">
            输入 {result.usage.promptTokens.toLocaleString()}（缓存命中 {result.usage.cacheHitTokens.toLocaleString()} / 未命中 {result.usage.cacheMissTokens.toLocaleString()}）
            {' · '}输出 {result.usage.completionTokens.toLocaleString()}
            {result.usage.reasoningTokens > 0 && `（含思考 ${result.usage.reasoningTokens.toLocaleString()}）`}
            {result.sampleCount > 0 && ` · 参考 ${result.sampleCount} 个样例值`}
          </div>
        </div>
      )}
    </div>
  )
}
