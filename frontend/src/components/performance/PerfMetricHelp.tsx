import { HelpCircle, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

export interface MetricHelpEntry {
  title: string
  definition: string
  troubleshooting: string
}

const METRIC_HELP_GLOSSARY: Record<string, MetricHelpEntry> = {
  total_cpu: {
    title: '7 天总 CPU 核时（算力总账）',
    definition: '周期内所有运行次数的 CPU 核时总和（单次执行时长 × 占用核数 × 频次），直接反映该 ETL 对集群真实算力的总体消耗。',
    troubleshooting: '单次 3 分钟但每天级联触发 24 次的 ETL（72m/天），往往比每天凌晨跑 1 次的 20 分钟 ETL 更吃集群。总核时高但单次不慢时，优先降频/解耦级联。',
  },
  p90_volatility: {
    title: 'P90 耗时与波动率（P90 / P50）',
    definition: 'P90 表示 90% 的运行都在此耗时以内，抗偶发补数毛刺；波动率 = P90 / P50，>=2.2x 代表存在周期性数据暴涨或偶发排队抖动。',
    troubleshooting: 'P90 稳定偏高 → 看代码结构与数据倾斜；P90 远高于 P50 → 排查周一/月初数据突增、全量重算或高峰并发抢占。',
  },
  parallelism: {
    title: '线上平均并行度（核数）',
    definition: '平均并行度 = 观远任务 CPU 总时长 / 纯执行墙钟时长，衡量任务同时吃满了多少个 CPU 核心。',
    troubleshooting: '执行超过 5 分钟但并行度 <= 4 核 → 强指向单核长尾（数据倾斜、LEFT JOIN 右表 NULL 键开窗、全局无 PARTITION BY 窗口或嵌套循环）。',
  },
  queue_ratio: {
    title: '排队等待占比与 24h 高峰',
    definition: '排队占比 = (开始运行时间 - 提交时间) / 总耗时。反映任务花在等待集群槽位而非真正计算上的时间比例。',
    troubleshooting: '排队占比 >= 30% 且均排队 >= 2 分钟 → 改 SQL 无法消除排队，应结合 24h 高峰热力图将重型离线任务错峰到夜间低峰（22:00–08:00）。',
  },
  high_freq_cascade: {
    title: '高频调度 / 级联风暴',
    definition: '日均运行 > 4 次（对应观远云巡检 31 天 > 120 次红线），且周期累计执行或 CPU 核时显著偏高。',
    troubleshooting: '常见原因是 ETL 配置了 AFTER_REFRESH（上游任意表更新即级联触发），多上游分批完成导致同日反复空跑。建议合并为定时 CRON 或降频。',
  },
  governance_roi: {
    title: '治理 ROI 四象限（先停僵尸，再降频，最后改 SQL）',
    definition: '结合「算力/耗时」与「真实下游消费（本地下游 ETL 数 + resource-atlas 卡片数 + 数据回写任务数）」划分优先级。仅当下游 ETL=0、已核验卡片=0 且数据回写=0 时才判定为无消费僵尸，避免误伤直接供看板或回写 DB/飞书的业务表。',
    troubleshooting: '1) 无消费僵尸 → 灰度下线（先改手动观察）；2) 高频/高峰调度 → 降频错峰；3) 核心慢链路 → 进漏斗做 AST + 探针 + Spark 实跑深调；4) 低优平稳 → 延后。',
  },
  spill_shuffle: {
    title: 'Shuffle 与内存溢写（Spill）',
    definition: 'Shuffle 是跨节点重分区传输；当单 Task 内存装不下排序/哈希表时会先溢写内存再落盘（Disk Spill），性能断崖式下降。观远单任务 Shuffle 写上限默认 200GB。',
    troubleshooting: '排查是否存在宽表 SELECT * 透传、大表 JOIN 未前置过滤或关联键多对多膨胀；尽早裁剪列并先过滤/预聚合再 JOIN。',
  },
  skew_ratio: {
    title: '数据倾斜比（Task Max / Median）',
    definition: '同一 Spark Stage 中最慢单个 Task 与中位数 Task 的耗时比值。>= 3x 为明显倾斜，>= 8x 为严重单核卡死。',
    troubleshooting: '点击步骤内的「线上数据探针」查关联键/窗口键的 NULL 占比、空串占比与 Top-5 热点键；过滤空值或对热点键打散加盐。',
  },
  error_fingerprint: {
    title: '观远 Job-Engine 报错指纹库',
    definition: '按 taskId 拉取并永久缓存失败任务日志，自动区分 50 亿行发散熔断、200GB Shuffle 上限、collect_set 爆表、脏数据表达式错与集群 OOM/磁盘满。',
    troubleshooting: '脏数据报错先修数据不盲改性能；集群内存/磁盘满优先错峰并减宽表；50 亿行上限直接跑「线上探针」定位重复键。',
  },
}

interface Props {
  helpKey: keyof typeof METRIC_HELP_GLOSSARY | string
  label?: string
  compact?: boolean
}

export default function PerfMetricHelp({ helpKey, label, compact = true }: Props) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLSpanElement | null>(null)
  const entry = METRIC_HELP_GLOSSARY[helpKey]

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  if (!entry) return null

  return (
    <span className="perf-help-wrap" ref={wrapRef}>
      <button
        type="button"
        className={'perf-help-trigger' + (compact ? ' compact' : '') + (open ? ' on' : '')}
        onClick={(e) => {
          e.stopPropagation()
          setOpen((v) => !v)
        }}
        title={`${entry.title}：点击查看口径释义与排查思路`}
        aria-label={`查看 ${entry.title} 口径释义`}
      >
        <HelpCircle size={compact ? 12 : 13} />
        {label && <span>{label}</span>}
      </button>
      {open && (
        <div className="perf-help-popover" onClick={(e) => e.stopPropagation()}>
          <div className="perf-help-pop-head">
            <span>{entry.title}</span>
            <button type="button" className="icon-btn" style={{ width: 18, height: 18 }} onClick={() => setOpen(false)}>
              <X size={12} />
            </button>
          </div>
          <div className="perf-help-pop-row">
            <span className="perf-help-tag">口径释义</span>
            <span>{entry.definition}</span>
          </div>
          <div className="perf-help-pop-row">
            <span className="perf-help-tag tip">排查思路</span>
            <span>{entry.troubleshooting}</span>
          </div>
        </div>
      )}
    </span>
  )
}
