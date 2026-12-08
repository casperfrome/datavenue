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
  if (sec < 60) return `${sec.toFixed(1)} s`
  const m = Math.floor(sec / 60)
  const r = Math.round(sec % 60)
  return `${m}m ${r}s`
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
