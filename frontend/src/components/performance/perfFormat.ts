import type { PerfOwnerMatchStatus, PerfStepResult, PerfWritebackTask } from '../../api'

export const CATEGORY_LABELS: Record<string, string> = {
  plan: '计划结构',
  skew: '倾斜/发散',
  shuffle: 'Shuffle/扫描',
  online: '线上实况',
}

export const SEV_RANK: Record<string, number> = { high: 0, medium: 1, info: 2 }

export function fmtBytes(n: number | null | undefined): string {
  if (!n || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let val = n
  let idx = 0
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx++
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`
}

export function fmtMs(ms: number | null | undefined): string {
  if (ms == null) return '—'
  if (ms < 1000) return `${ms} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`
  const sec = Math.floor(ms / 1000)
  return `${Math.floor(sec / 60)}m ${sec % 60}s`
}

export function fmtSec(sec: number | null | undefined): string {
  if (sec == null) return '—'
  if (sec < 60) return `${sec.toFixed(1)}s`
  const m = Math.floor(sec / 60)
  const r = Math.round(sec % 60)
  if (m < 60) return `${m}m ${r}s`
  const h = Math.floor(m / 60)
  return `${h}h ${m % 60}m`
}

export function fmtCpuHours(cpuSec: number | null | undefined): string {
  if (cpuSec == null || cpuSec <= 0) return '—'
  const hrs = cpuSec / 3600
  if (hrs >= 10) return `${hrs.toFixed(1)} 核时`
  if (hrs >= 0.1) return `${hrs.toFixed(2)} 核时`
  return `${Math.round(cpuSec)} 核·秒`
}

export function fmtRowsCn(n: number | null | undefined): string {
  if (n == null || n <= 0) return '—'
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(2)}亿`
  if (n >= 10_000) return `${(n / 10_000).toFixed(1)}万`
  return n.toLocaleString()
}

export function fmtTimeShort(iso: string | null | undefined): string {
  if (!iso) return '—'
  return iso.slice(5, 16).replace('T', ' ')
}

export function fmtTimeFull(iso: string | null | undefined): string {
  if (!iso) return '—'
  return iso.slice(0, 19).replace('T', ' ')
}

export function heatClass(pct: number): 'hot' | 'warm' | 'cool' {
  if (pct >= 35) return 'hot'
  if (pct >= 15) return 'warm'
  return 'cool'
}

export function scoreTone(score: number): 'good' | 'warn' | 'bad' {
  if (score >= 80) return 'good'
  if (score >= 50) return 'warn'
  return 'bad'
}

export function ownerStatusMeta(status: PerfOwnerMatchStatus | undefined): {
  label: string
  cls: 'ok' | 'warn' | 'bad' | 'sample' | 'muted'
} {
  if (status === 'matched' || status === 'normalized_matched') return { label: '已匹配', cls: 'ok' }
  if (status === 'manual') return { label: '已校准', cls: 'sample' }
  if (status === 'ambiguous') return { label: '同名待确认', cls: 'warn' }
  if (status === 'unmatched') return { label: '未匹配/可能已离职', cls: 'bad' }
  if (status === 'dws_unavailable') return { label: '需登录 dws', cls: 'warn' }
  return { label: '待同步', cls: 'muted' }
}

const WRITEBACK_SHORT_LABELS: Record<string, string> = {
  db: 'DB',
  feishu_spreadsheet: '飞书表格',
  feishu_bitable: '飞书多维表',
  feishu: '飞书',
  other: '其他',
}

export function formatWritebackTypeSummary(typeCounts: Record<string, number> | undefined): string {
  if (!typeCounts) return ''
  const order = ['db', 'feishu_spreadsheet', 'feishu_bitable', 'feishu', 'other']
  const parts: string[] = []
  const seen = new Set<string>()
  for (const key of [...order, ...Object.keys(typeCounts)]) {
    if (seen.has(key)) continue
    seen.add(key)
    const cnt = Number(typeCounts[key] || 0)
    if (cnt <= 0) continue
    parts.push(WRITEBACK_SHORT_LABELS[key] || key)
  }
  return parts.join('·')
}

export function formatWritebackTooltip(
  count: number,
  typeCounts: Record<string, number> | undefined,
  tasks: PerfWritebackTask[] | undefined,
): string {
  const lines = [`关联数据回写任务：${count} 个`]
  const summary = formatWritebackTypeSummary(typeCounts)
  if (summary) lines.push(`目标类型：${summary}`)
  for (const t of (tasks || []).slice(0, 8)) {
    const st = t.status ? ` [${t.status}]` : ''
    lines.push(`· ${t.name}（${t.typeLabel}${st}）`)
  }
  if ((tasks?.length || 0) > 8) {
    lines.push(`… 共 ${count} 个回写任务`)
  }
  return lines.join('\n')
}

export interface PlainMetricSentence {
  tone: 'bad' | 'warn' | 'ok' | 'info'
  label: string
  text: string
  helpKey?: string
}

/** Translate raw Spark step metrics into novice-friendly plain Chinese diagnostic sentences. */
export function translateStepMetrics(step: PerfStepResult, mode: 'explain' | 'profile'): PlainMetricSentence[] {
  const out: PlainMetricSentence[] = []

  if (mode === 'profile') {
    if (step.durationMs != null) {
      out.push({
        tone: step.sharePct >= 35 ? 'bad' : step.sharePct >= 15 ? 'warn' : 'ok',
        label: '耗时占比',
        text: `本步本地实跑 ${fmtMs(step.durationMs)}，占整条链路 ${step.sharePct.toFixed(1)}%${step.sharePct >= 35 ? '（头号耗时大户）' : ''}`,
      })
    }

    if (step.inputRows != null && step.outputRows != null) {
      const ratio = step.rowRatio ?? (step.inputRows > 0 ? step.outputRows / step.inputRows : 1)
      if (ratio >= 2.0 && step.outputRows >= 500) {
        out.push({
          tone: ratio >= 5 ? 'bad' : 'warn',
          label: '行数膨胀',
          text: `输入 ${step.inputRows.toLocaleString()} 行 → 暴涨至 ${step.outputRows.toLocaleString()} 行（膨胀 ${ratio.toFixed(1)} 倍）→ 高度疑似 JOIN 关联键不唯一导致多对多发散`,
        })
      } else {
        out.push({
          tone: 'ok',
          label: '数据吞吐',
          text: `输入 ${step.inputRows.toLocaleString()} 行 → 输出 ${step.outputRows.toLocaleString()} 行（变化 ${ratio.toFixed(2)}x）`,
        })
      }
    }

    const shufWrite = step.shuffleWriteBytes || 0
    const shufRead = step.shuffleReadBytes || 0
    const diskSpill = step.diskBytesSpilled || 0
    const memSpill = step.memoryBytesSpilled || 0
    if (diskSpill > 0 || memSpill > 50 * 1024 * 1024) {
      out.push({
        tone: diskSpill > 0 ? 'bad' : 'warn',
        label: '内存溢写 Spill',
        text: `Shuffle 写 ${fmtBytes(shufWrite)}，内存溢写 ${fmtBytes(memSpill)}${diskSpill > 0 ? `、落盘 Spill ${fmtBytes(diskSpill)}` : ''} → 单 Task 内存吃紧，建议减少 JOIN 前数据量或裁剪宽表列`,
        helpKey: 'spill_shuffle',
      })
    } else if (shufWrite > 0 || shufRead > 0) {
      out.push({
        tone: shufWrite >= 100 * 1024 * 1024 ? 'warn' : 'info',
        label: '网络 Shuffle',
        text: `Shuffle 读 ${fmtBytes(shufRead)} / 写 ${fmtBytes(shufWrite)}，未发生磁盘 Spill 溢写`,
        helpKey: 'spill_shuffle',
      })
    }

    const skew = step.maxSkewRatio || 1
    if (skew >= 3.0 && (step.maxTaskDurationMs || 0) >= 300) {
      out.push({
        tone: skew >= 8 ? 'bad' : 'warn',
        label: 'Task 倾斜',
        text: `最慢 Task（${fmtMs(step.maxTaskDurationMs)}）是中位数的 ${skew.toFixed(1)} 倍 → 存在明显数据倾斜，检查 Join/Group/Window 键是否含大量 NULL 或热点值`,
        helpKey: 'skew_ratio',
      })
    } else if (step.sparkUiExecIds && step.sparkUiExecIds.length > 0) {
      out.push({
        tone: 'ok',
        label: 'Task 均衡',
        text: `Task 最慢/中位比 ${skew.toFixed(1)}x，分区负载相对均匀`,
        helpKey: 'skew_ratio',
      })
    }
  } else {
    // EXPLAIN mode plain translation
    const ops = step.plan?.operatorCounts || {}
    const heavyParts: string[] = []
    if (ops.CartesianProduct) heavyParts.push(`笛卡尔积 ×${ops.CartesianProduct}`)
    if (ops.BroadcastNestedLoopJoin) heavyParts.push(`嵌套循环关联 ×${ops.BroadcastNestedLoopJoin}`)
    if (ops.SortMergeJoin) heavyParts.push(`大表排序归并关联 ×${ops.SortMergeJoin}`)
    if (ops.Exchange) heavyParts.push(`全网 Shuffle ×${ops.Exchange}`)
    if (ops.Window) heavyParts.push(`窗口排序 ×${ops.Window}`)
    if (ops.Expand) heavyParts.push(`多重去重膨胀 ×${ops.Expand}`)

    out.push({
      tone: step.sharePct >= 35 ? 'bad' : step.sharePct >= 15 ? 'warn' : 'info',
      label: '预估结构占比',
      text: `本步估算占整条链路代价 ${step.sharePct.toFixed(1)}%${step.scaleLabel ? `（真实规模：${step.scaleLabel}）` : ''}${step.scaleAdjusted ? ' · 已关闭大表误广播还原真实 SortMergeJoin' : ''}`,
    })
    if (heavyParts.length > 0) {
      out.push({
        tone: ops.CartesianProduct || ops.BroadcastNestedLoopJoin ? 'bad' : 'warn',
        label: '重型物理算子',
        text: `执行计划包含：${heavyParts.join('、')}。如需实测真实耗时与行数膨胀，可准备样本后运行「实跑深度剖析」。`,
        helpKey: 'spill_shuffle',
      })
    } else {
      out.push({
        tone: 'ok',
        label: '算子轻量',
        text: '物理计划未出现高危嵌套循环或重度 Shuffle 算子。',
      })
    }
  }

  return out
}
