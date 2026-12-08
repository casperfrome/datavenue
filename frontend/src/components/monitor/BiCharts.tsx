import {
  ArrowDownRight,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Cloud,
  Cpu,
  Eye,
  Minus,
  ShieldAlert,
  TriangleAlert,
  XCircle,
} from 'lucide-react'
import { useMemo, type ReactNode } from 'react'
import type { MonitorAnomalyKind, MonitorEngine, MonitorModule, RatioSeverity } from '../../api'
import EChart, { type MonitorChartOption } from './EChart'
import { formatRatioText, severityVisual } from './ratioSeverity'

export function formatPct(rate: number | null | undefined): string {
  if (rate == null || Number.isNaN(rate)) return '—'
  if (rate === 0) return '0%'
  if (rate === 1) return '100%'
  if (rate > 0 && rate < 0.0005) return '<0.1%'
  if (rate >= 0.9995 && rate < 1) return '>99.9%'
  return `${(rate * 100).toFixed(1)}%`
}

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  return iso.replace('T', ' ').slice(0, 19)
}

export function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  return iso.replace('T', ' ').slice(5, 16)
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export function StatusBadge({
  status,
  severity,
}: {
  status: string | null | undefined
  severity?: RatioSeverity | 'error' | null
}) {
  if (status === 'observed') {
    if (severity === 'ok') {
      return <span className="mon-badge passed" title="疑似异常规则当前 0 异常"><CheckCircle2 size={11} />正常</span>
    }
    return <span className="mon-badge suspected" title="疑似异常仅观察情况，不判对错"><Eye size={11} />疑似异常</span>
  }
  if (status === 'passed') {
    if (severity === 'low') {
      return <span className="mon-badge low" title="低于异常阈值，计为通过（轻微提示）"><CheckCircle2 size={11} />通过 · 轻微</span>
    }
    return <span className="mon-badge passed"><CheckCircle2 size={11} />通过</span>
  }
  if (status === 'anomaly') {
    if (severity === 'warn') {
      return <span className="mon-badge warn"><TriangleAlert size={11} />警告</span>
    }
    if (severity === 'critical') {
      return <span className="mon-badge critical"><TriangleAlert size={11} />严重</span>
    }
    return <span className="mon-badge anomaly"><TriangleAlert size={11} />有异常</span>
  }
  if (status === 'partial') return <span className="mon-badge error"><TriangleAlert size={11} />部分失败</span>
  if (status === 'interrupted') return <span className="mon-badge error"><XCircle size={11} />已中断</span>
  if (status === 'error') return <span className="mon-badge error"><XCircle size={11} />执行失败</span>
  if (status === 'running') return <span className="mon-badge running"><Clock size={11} />运行中</span>
  return <span className="mon-badge pending">未执行</span>
}

export function AnomalyKindBadge({
  kind,
  module,
  compact = false,
}: {
  kind?: MonitorAnomalyKind | null
  module?: MonitorModule | string | null
  compact?: boolean
}) {
  if (module === 'primary_key') return null
  if (kind === 'suspected') {
    return (
      <span
        className={'mon-badge kind-suspected' + (compact ? ' compact' : '')}
        title="疑似异常：只看情况不判对错，0异常绿标，非零异常统一灰标"
      >
        <Eye size={compact ? 9 : 10} />
        {compact ? '疑似' : '疑似异常'}
      </span>
    )
  }
  return (
    <span
      className={'mon-badge kind-definite' + (compact ? ' compact' : '')}
      title="明确异常：区分对错，计入通过率与总异常统计"
    >
      <ShieldAlert size={compact ? 9 : 10} />
      {compact ? '明确' : '明确异常'}
    </span>
  )
}

export function AnomalyKindPicker({
  value,
  onChange,
  locked = false,
  lockHint,
}: {
  value: MonitorAnomalyKind | ''
  onChange: (next: MonitorAnomalyKind) => void
  locked?: boolean
  lockHint?: string
}) {
  return (
    <div className={'mon-kind-picker' + (!value ? ' is-unset' : '')}>
      <div className="mon-kind-picker-head">
        <span>异常判定类型</span>
        {!value ? (
          <span className="mon-kind-req">必选 · 请二选一</span>
        ) : locked && lockHint ? (
          <span className="small muted" style={{ fontWeight: 400 }}>{lockHint}</span>
        ) : (
          <span className="small muted" style={{ fontWeight: 400 }}>修改后保存立即生效，无需重跑 Spark</span>
        )}
      </div>
      <div className="mon-kind-grid">
        <button
          type="button"
          className={'mon-kind-card definite' + (value === 'definite' ? ' on' : '')}
          disabled={locked && value !== 'definite'}
          onClick={() => onChange('definite')}
        >
          <span className="mon-kind-card-title">
            <ShieldAlert size={13} />
            明确异常
          </span>
          <span className="mon-kind-card-desc">
            区分对错，计入健康通过率与总异常统计；按模块正常颜色与阈值标识（绿 / 蓝 / 黄 / 红）。
          </span>
        </button>
        <button
          type="button"
          className={'mon-kind-card suspected' + (value === 'suspected' ? ' on' : '')}
          disabled={locked && value !== 'suspected'}
          onClick={() => onChange('suspected')}
        >
          <span className="mon-kind-card-title">
            <Eye size={13} />
            疑似异常
          </span>
          <span className="mon-kind-card-desc">
            只看情况、不判对错，不计入通过率与总异常；完全无异常显示绿色，任何异常统一灰色展示。
          </span>
        </button>
      </div>
    </div>
  )
}

export function EngineBadge({ engine }: { engine: MonitorEngine }) {
  if (engine === 'spark_local') {
    return <span className="mon-badge engine-local" title="本机 spark-local (monitor_db)"><Cpu size={11} />Spark Local</span>
  }
  return <span className="mon-badge engine-remote" title="观远服务端 Spark SQL"><Cloud size={11} />观远 Spark</span>
}

export function DeltaBadge({ delta, invertGood = false }: { delta: number | null | undefined; invertGood?: boolean }) {
  if (delta == null) return null
  if (delta === 0) return <span className="mon-delta flat"><Minus size={10} />持平</span>
  const up = delta > 0
  const cls = invertGood ? (up ? 'down' : 'up') : (up ? 'up' : 'down')
  return (
    <span className={`mon-delta ${cls}`} title="较上次有效执行变化">
      {up ? <ArrowUpRight size={11} /> : <ArrowDownRight size={11} />}
      {up ? `+${delta.toLocaleString()}` : delta.toLocaleString()}
    </span>
  )
}

export function KpiCard({
  label,
  value,
  sub,
  subTitle,
  tone,
  delta,
  progress,
  icon,
}: {
  label: string
  value: string | number
  sub?: ReactNode
  subTitle?: string
  tone?: 'ok' | 'low' | 'bad' | 'warn' | 'primary' | 'neutral'
  delta?: number | null
  progress?: number | null
  icon?: ReactNode
}) {
  const clamped = progress != null && Number.isFinite(progress)
    ? Math.max(0, Math.min(1, progress))
    : null
  return (
    <div className={`mon-kpi${tone ? ` tone-${tone}` : ''}`}>
      <div className="mon-kpi-head">
        <span className="mon-kpi-label">{label}</span>
        {icon && <span className={`mon-kpi-icon${tone ? ` ${tone}` : ''}`}>{icon}</span>}
      </div>
      <div className="mon-kpi-val-row">
        <span className={`mon-kpi-val${tone ? ` ${tone}` : ''}`}>{value}</span>
        <DeltaBadge delta={delta} />
      </div>
      {clamped != null && (
        <div className="mon-kpi-bar" aria-hidden="true">
          <div
            className={`mon-kpi-bar-fill${tone ? ` ${tone}` : ''}`}
            style={{ width: `${(clamped * 100).toFixed(1)}%` }}
          />
        </div>
      )}
      {sub && <div className="mon-kpi-sub" title={subTitle ?? (typeof sub === 'string' ? sub : undefined)}>{sub}</div>}
    </div>
  )
}

export function HealthDonut({
  passed,
  anomaly,
  error,
  suspected = 0,
  pending = 0,
}: {
  passed: number
  anomaly: number
  error: number
  suspected?: number
  pending?: number
}) {
  const segments = useMemo(
    () => [
      { name: '通过', value: passed, color: '#10b981' },
      { name: '有异常', value: anomaly, color: '#f43f5e' },
      { name: '执行失败', value: error, color: '#f59e0b' },
      ...(suspected > 0 ? [{ name: '疑似观察', value: suspected, color: '#94a3b8' }] : []),
      ...(pending > 0 ? [{ name: '未执行', value: pending, color: '#cbd5e1' }] : []),
    ],
    [passed, anomaly, error, suspected, pending],
  )
  const total = passed + anomaly + error + suspected + pending
  const judged = passed + anomaly + error
  const rateText = judged > 0 ? formatPct(passed / judged) : '—'

  const option = useMemo<MonitorChartOption>(() => {
    const data = total > 0
      ? segments.filter((s) => s.value > 0).map((s) => ({
          name: s.name,
          value: s.value,
          itemStyle: { color: s.color, borderRadius: 6 },
        }))
      : [{ name: '暂无规则', value: 1, itemStyle: { color: '#e2e8f0', borderRadius: 6 } }]

    return {
      tooltip: {
        trigger: 'item',
        confine: true,
        backgroundColor: 'rgba(15, 23, 42, 0.94)',
        borderWidth: 0,
        padding: [8, 12],
        textStyle: { color: '#f8fafc', fontSize: 12 },
        formatter: (params: unknown) => {
          const p = params as { name?: string; value?: number; percent?: number; color?: string }
          if (total === 0) return '暂无启用规则'
          return `<div style="display:flex;align-items:center;gap:6px;font-weight:600">
            <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${p.color ?? '#94a3b8'}"></span>
            ${escapeHtml(String(p.name ?? ''))}
          </div>
          <div style="margin-top:4px;color:#cbd5e1;font-variant-numeric:tabular-nums">
            <strong style="color:#fff">${Number(p.value ?? 0).toLocaleString()}</strong> 条规则（${p.percent ?? 0}%）
          </div>`
        },
      },
      graphic: [
        {
          type: 'text',
          left: 'center',
          top: '39%',
          style: {
            text: rateText,
            textAlign: 'center',
            fill: '#0f172a',
            fontSize: 18,
            fontWeight: 700,
            fontFamily: '-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif',
          },
        },
        {
          type: 'text',
          left: 'center',
          top: '56%',
          style: {
            text: '健康通过率',
            textAlign: 'center',
            fill: '#64748b',
            fontSize: 10.5,
            fontWeight: 500,
            fontFamily: '-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif',
          },
        },
      ],
      series: [
        {
          type: 'pie',
          radius: ['66%', '88%'],
          center: ['50%', '50%'],
          padAngle: total > 0 ? 3 : 0,
          avoidLabelOverlap: false,
          label: { show: false },
          labelLine: { show: false },
          emphasis: {
            scale: true,
            scaleSize: 4,
          },
          data,
        },
      ],
    }
  }, [segments, total, rateText])

  return (
    <div className="mon-donut-wrap">
      <div className="mon-donut-chart">
        <EChart option={option} height={152} />
      </div>
      <div className="mon-donut-legend">
        {segments.map((seg) => {
          const share = total > 0 ? `${Math.round((seg.value / total) * 100)}%` : '0%'
          return (
            <div className="mon-legend-row" key={seg.name}>
              <span className="mon-legend-dot" style={{ background: seg.color }} />
              <span className="mon-legend-name">{seg.name}</span>
              <span className="mon-legend-val">{seg.value.toLocaleString()}</span>
              <span className="mon-legend-pct">{share}</span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export interface BarDatum {
  key: string
  label: string
  value: number
  total?: number
  rate?: number
  color?: string
  rightLabel?: string
}

export function HorizontalBarChart({
  items,
  emptyText = '暂无异常分布数据',
  activeKey,
  onSelect,
  showRate = false,
  defaultColor = '#f43f5e',
  maxHeight = 280,
}: {
  items: BarDatum[]
  emptyText?: string
  activeKey?: string | null
  onSelect?: (key: string) => void
  showRate?: boolean
  defaultColor?: string
  maxHeight?: number
}) {
  const ordered = useMemo(() => [...items], [items])
  const chartHeight = useMemo(
    () => Math.max(176, ordered.length * 36 + 18),
    [ordered.length],
  )

  const option = useMemo<MonitorChartOption>(() => {
    const labels = ordered.map((it) => it.label)
    const rightLabels = ordered.map((it) => {
      if (it.rightLabel) return it.rightLabel
      if (showRate && it.total != null) {
        return formatRatioText(it.value, it.total, it.rate)
      }
      if (showRate && it.rate != null) {
        return `${it.value.toLocaleString()} (${formatPct(it.rate)})`
      }
      return it.value.toLocaleString()
    })
    const maxVal = Math.max(1, ...ordered.map((it) => it.value))
    const seriesData = ordered.map((it) => {
      const baseColor = it.value === 0 ? '#10b981' : (it.color || defaultColor)
      const isSelected = activeKey != null && activeKey === it.key
      const isDimmed = activeKey != null && activeKey !== it.key
      return {
        value: it.value,
        rawKey: it.key,
        rawLabel: it.label,
        rawRate: it.rate,
        itemStyle: {
          color: baseColor,
          opacity: isDimmed ? 0.3 : 1,
          borderRadius: [0, 6, 6, 0],
          borderWidth: isSelected ? 1.5 : 0,
          borderColor: isSelected ? '#0f172a' : 'transparent',
        },
      }
    })

    return {
      animationDuration: 360,
      grid: {
        top: 6,
        bottom: 6,
        left: 6,
        right: 8,
        containLabel: true,
      },
      tooltip: {
        trigger: 'axis',
        axisPointer: {
          type: 'shadow',
          shadowStyle: { color: 'rgba(37, 99, 235, 0.05)' },
        },
        confine: true,
        backgroundColor: 'rgba(15, 23, 42, 0.94)',
        borderWidth: 0,
        padding: [8, 12],
        textStyle: { color: '#f8fafc', fontSize: 12 },
        formatter: (params: unknown) => {
          const arr = Array.isArray(params) ? params : [params]
          const first = arr[0] as { dataIndex?: number; color?: string } | undefined
          const item = first?.dataIndex != null ? ordered[first.dataIndex] : undefined
          if (!item) return ''
          const valueHtml = showRate && item.total != null
            ? `<strong style="color:#fff">${escapeHtml(formatRatioText(item.value, item.total, item.rate))}</strong>`
            : `<strong style="color:#fff">${item.value.toLocaleString()}</strong>${showRate && item.rate != null ? ` <span style="color:#94a3b8">(${formatPct(item.rate)})</span>` : ''}`
          const hint = onSelect
            ? `<div style="margin-top:4px;font-size:11px;color:#93c5fd">${activeKey === item.key ? '点击取消筛选' : '点击按此项筛选'}</div>`
            : ''
          return `<div style="font-weight:600;max-width:260px;word-break:break-all">${escapeHtml(item.label)}</div>
            <div style="margin-top:4px;font-variant-numeric:tabular-nums">
              ${valueHtml}
            </div>${hint}`
        },
      },
      xAxis: {
        type: 'value',
        max: maxVal,
        show: false,
      },
      yAxis: [
        {
          type: 'category',
          inverse: true,
          data: labels,
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: {
            color: '#334155',
            fontSize: 12,
            width: 122,
            overflow: 'truncate',
            ellipsis: '…',
          },
        },
        {
          type: 'category',
          inverse: true,
          position: 'right',
          data: rightLabels,
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: {
            color: '#334155',
            fontSize: 11.5,
            margin: 10,
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          },
        },
      ],
      series: [
        {
          type: 'bar',
          yAxisIndex: 0,
          data: seriesData,
          barMaxWidth: 14,
          showBackground: true,
          backgroundStyle: {
            color: '#f1f5f9',
            borderRadius: [0, 6, 6, 0],
          },
          cursor: onSelect ? 'pointer' : 'default',
          label: { show: false },
          emphasis: {
            itemStyle: { opacity: 1 },
          },
        },
      ],
    }
  }, [ordered, activeKey, showRate, defaultColor, onSelect])

  if (!items.length) {
    return <div className="mon-chart-empty">{emptyText}</div>
  }

  return (
    <div className="mon-chart-scroll" style={{ maxHeight }}>
      <EChart
        option={option}
        height={chartHeight}
        onChartClick={
          onSelect
            ? (e) => {
                if (e.dataIndex != null && ordered[e.dataIndex]) {
                  onSelect(ordered[e.dataIndex].key)
                }
              }
            : undefined
        }
      />
    </div>
  )
}

export interface TrendPoint {
  key: string
  label: string
  value: number
  sub?: string
  rate?: number | null
  totalRows?: number | null
  severity?: RatioSeverity | null
}

export function TrendAreaChart({
  points,
  emptyText = '至少执行 1 次监控后显示历史趋势',
  activeKey,
  onSelect,
  height = 200,
  neutralLine = false,
}: {
  points: TrendPoint[]
  emptyText?: string
  activeKey?: string | null
  onSelect?: (point: TrendPoint) => void
  height?: number
  neutralLine?: boolean
}) {
  const option = useMemo<MonitorChartOption>(() => {
    const labels = points.map((p) => p.label)
    const maxV = Math.max(1, ...points.map((p) => p.value))
    const hasAnyAnomaly = points.some((p) => p.value > 0)
    const strokeColor = !hasAnyAnomaly ? '#10b981' : neutralLine ? '#64748b' : '#2563eb'
    const fillTop = !hasAnyAnomaly
      ? 'rgba(16, 185, 129, 0.22)'
      : neutralLine
        ? 'rgba(100, 116, 139, 0.20)'
        : 'rgba(37, 99, 235, 0.22)'
    const fillBottom = !hasAnyAnomaly
      ? 'rgba(16, 185, 129, 0.01)'
      : neutralLine
        ? 'rgba(100, 116, 139, 0.01)'
        : 'rgba(37, 99, 235, 0.01)'

    const seriesData = points.map((p) => {
      const isActive = activeKey != null && activeKey === p.key
      const dotColor = p.severity
        ? severityVisual(p.severity).chartColor
        : (p.value > 0 ? (neutralLine ? '#94a3b8' : '#f43f5e') : '#10b981')
      return {
        value: p.value,
        symbol: 'circle',
        symbolSize: isActive ? 11 : (points.length <= 12 ? 7 : 5),
        itemStyle: {
          color: dotColor,
          borderColor: isActive ? '#2563eb' : '#ffffff',
          borderWidth: isActive ? 3 : 2,
          shadowBlur: isActive ? 10 : 0,
          shadowColor: isActive ? 'rgba(37, 99, 235, 0.45)' : 'transparent',
        },
      }
    })

    return {
      animationDuration: 420,
      grid: {
        top: 18,
        right: 16,
        bottom: 26,
        left: 12,
        containLabel: true,
      },
      tooltip: {
        trigger: 'axis',
        confine: true,
        backgroundColor: 'rgba(15, 23, 42, 0.94)',
        borderWidth: 0,
        padding: [9, 13],
        textStyle: { color: '#f8fafc', fontSize: 12 },
        axisPointer: {
          type: 'line',
          lineStyle: { color: '#94a3b8', type: 'dashed', width: 1 },
        },
        formatter: (params: unknown) => {
          const arr = Array.isArray(params) ? params : [params]
          const first = arr[0] as { dataIndex?: number } | undefined
          const pt = first?.dataIndex != null ? points[first.dataIndex] : undefined
          if (!pt) return ''
          const valColor = pt.severity === 'ok'
            ? '#6ee7b7'
            : pt.severity === 'suspected'
              ? '#cbd5e1'
              : pt.severity === 'low'
                ? '#93c5fd'
                : pt.severity === 'warn'
                  ? '#fcd34d'
                  : pt.severity === 'critical'
                    ? '#fda4af'
                    : (pt.value > 0 ? (neutralLine ? '#cbd5e1' : '#fda4af') : '#6ee7b7')
          const mainText = pt.severity && pt.totalRows != null
            ? formatRatioText(pt.value, pt.totalRows, pt.rate)
            : `${pt.value.toLocaleString()}${pt.rate != null ? ` · 异常率 ${formatPct(pt.rate)}` : ''}`
          const rowsPart = !pt.severity && pt.totalRows != null
            ? `<div style="color:#94a3b8;font-size:11px;margin-top:2px">有效总行数：${pt.totalRows.toLocaleString()}</div>`
            : ''
          const hint = onSelect
            ? `<div style="margin-top:5px;font-size:11px;color:#93c5fd">${activeKey === pt.key ? '当前正在查看此次快照' : '点击切换查看此次历史快照'}</div>`
            : ''
          return `<div style="font-weight:600">${escapeHtml(pt.label)}${pt.sub ? ` <span style="color:#94a3b8;font-weight:400">· ${escapeHtml(pt.sub)}</span>` : ''}</div>
            <div style="margin-top:4px;font-variant-numeric:tabular-nums">
              ${pt.severity ? '比例' : '异常行数'}：<strong style="color:${valColor}">${escapeHtml(mainText)}</strong>
            </div>${rowsPart}${hint}`
        },
      },
      xAxis: {
        type: 'category',
        boundaryGap: points.length <= 1,
        data: labels,
        axisLine: { lineStyle: { color: '#e2e8f0' } },
        axisTick: { show: false },
        axisLabel: {
          color: '#64748b',
          fontSize: 11,
          margin: 10,
          hideOverlap: true,
        },
      },
      yAxis: {
        type: 'value',
        min: 0,
        minInterval: 1,
        max: maxV <= 4 ? Math.max(4, maxV) : undefined,
        splitNumber: 4,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: '#eef2f7', type: 'dashed' } },
        axisLabel: {
          color: '#94a3b8',
          fontSize: 11,
          formatter: (val: number) => (val >= 10000 ? `${(val / 10000).toFixed(1)}w` : val >= 1000 ? `${(val / 1000).toFixed(1)}k` : String(val)),
        },
      },
      series: [
        {
          type: 'line',
          smooth: 0.3,
          showSymbol: true,
          cursor: onSelect ? 'pointer' : 'default',
          lineStyle: { color: strokeColor, width: 2.5 },
          areaStyle: {
            color: {
              type: 'linear',
              x: 0,
              y: 0,
              x2: 0,
              y2: 1,
              colorStops: [
                { offset: 0, color: fillTop },
                { offset: 1, color: fillBottom },
              ],
            },
          },
          emphasis: {
            scale: true,
          },
          data: seriesData,
        },
      ],
    }
  }, [points, activeKey, onSelect, neutralLine])

  if (!points.length) {
    return <div className="mon-chart-empty">{emptyText}</div>
  }

  return (
    <EChart
      option={option}
      height={height}
      onChartClick={
        onSelect
          ? (e) => {
              if (e.dataIndex != null && points[e.dataIndex]) {
                onSelect(points[e.dataIndex])
              }
            }
          : undefined
      }
    />
  )
}

export const TrendSparkline = TrendAreaChart
