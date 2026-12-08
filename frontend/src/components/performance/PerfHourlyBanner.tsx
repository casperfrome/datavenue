import { ChevronDown, ChevronRight, Clock } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { PerfHourlyBucket, PerfPeakSummary } from '../../api'
import EChart, { type MonitorChartOption } from '../monitor/EChart'
import PerfMetricHelp from './PerfMetricHelp'

interface Props {
  hourlyProfile: PerfHourlyBucket[]
  peakSummary: PerfPeakSummary | null
}

export default function PerfHourlyBanner({ hourlyProfile, peakSummary }: Props) {
  const [open, setOpen] = useState(false)

  const chartOpt = useMemo<MonitorChartOption | null>(() => {
    if (!hourlyProfile || hourlyProfile.length === 0) return null
    const peakSet = new Set(peakSummary?.peakHours || [])
    const labels = hourlyProfile.map((b) => b.label)
    const cpuHours = hourlyProfile.map((b) => ({
      value: b.totalCpuHours,
      itemStyle: {
        color: peakSet.has(b.hour) ? '#ef4444' : '#3b82f6',
        borderRadius: [3, 3, 0, 0],
      },
    }))
    const avgQueueMin = hourlyProfile.map((b) => Math.round((b.avgQueueSec / 60) * 10) / 10)
    const taskCounts = hourlyProfile.map((b) => b.taskCount)

    return {
      tooltip: {
        trigger: 'axis',
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : []
          const idx = (list[0] as { dataIndex?: number } | undefined)?.dataIndex ?? 0
          const b = hourlyProfile[idx]
          if (!b) return ''
          const isPeak = peakSet.has(b.hour)
          return [
            `<b>${b.label}–${String((b.hour + 1) % 24).padStart(2, '0')}:00</b>${isPeak ? ' <span style="color:#dc2626">[高峰]</span>' : ''}`,
            `运行次数：${b.taskCount} 次${b.failCount > 0 ? `（失败/取消 ${b.failCount}）` : ''}`,
            `消耗算力：${b.totalCpuHours} CPU 核时`,
            `平均排队：${b.avgQueueSec >= 60 ? `${(b.avgQueueSec / 60).toFixed(1)}m` : `${b.avgQueueSec.toFixed(0)}s`}（占比 ${(b.avgQueueRatio * 100).toFixed(0)}%）`,
          ].join('<br/>')
        },
      },
      legend: {
        data: ['CPU 核时', '平均排队(分)'],
        right: 8,
        top: 0,
        textStyle: { fontSize: 11 },
      },
      grid: { left: 46, right: 44, top: 28, bottom: 24 },
      xAxis: {
        type: 'category',
        data: labels,
        axisLabel: { fontSize: 10.5, interval: 1 },
      },
      yAxis: [
        { type: 'value', name: '核时', nameTextStyle: { fontSize: 10.5 }, axisLabel: { fontSize: 10.5 } },
        { type: 'value', name: '排队(分)', nameTextStyle: { fontSize: 10.5 }, axisLabel: { fontSize: 10.5 }, splitLine: { show: false } },
      ],
      series: [
        {
          name: 'CPU 核时',
          type: 'bar',
          yAxisIndex: 0,
          barMaxWidth: 18,
          data: cpuHours,
        },
        {
          name: '平均排队(分)',
          type: 'line',
          yAxisIndex: 1,
          smooth: true,
          symbolSize: 5,
          lineStyle: { color: '#f59e0b', width: 2 },
          itemStyle: { color: '#f59e0b' },
          data: avgQueueMin,
        },
        {
          name: '任务数',
          type: 'line',
          yAxisIndex: 0,
          showSymbol: false,
          lineStyle: { width: 0 },
          data: taskCounts,
          tooltip: { show: false },
          silent: true,
        },
      ],
    } as MonitorChartOption
  }, [hourlyProfile, peakSummary])

  if (!peakSummary) return null

  return (
    <div className="perf-hourly-banner">
      <div className="perf-hourly-head" onClick={() => setOpen((v) => !v)}>
        <div className="perf-hourly-left">
          {open ? <ChevronDown size={13} className="muted" /> : <ChevronRight size={13} className="muted" />}
          <Clock size={13} color="#d97706" />
          <span className="perf-hourly-text">{peakSummary.summaryText}</span>
          <PerfMetricHelp helpKey="queue_ratio" />
        </div>
        <span className="perf-hourly-toggle">{open ? '收起 24h 分布' : '展开 24h 排队与算力分布'}</span>
      </div>
      {open && chartOpt && (
        <div className="perf-hourly-body">
          <div className="small muted" style={{ marginBottom: 6 }}>
            红色柱代表后端动态识别的高峰时段（{peakSummary.peakLabel}），该结果同步驱动所有 ETL 的「错峰调度」诊断；离线大任务建议尽量安排在 22:00–08:00 低峰窗口。
          </div>
          <EChart option={chartOpt} height={190} />
        </div>
      )}
    </div>
  )
}
