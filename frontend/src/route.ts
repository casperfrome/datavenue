import { useSyncExternalStore } from 'react'

/** Top-level pages. The backend and Vite both answer any path with index.html, so each has a real URL. */
export type Page = 'home' | 'metrics' | 'ontology' | 'docs' | 'credentials' | 'monitor' | 'common_tables' | 'performance'
export const PAGE_PATH: Record<Page, string> = {
  home: '/',
  metrics: '/metrics',
  ontology: '/ontology',
  docs: '/docs',
  credentials: '/credentials',
  monitor: '/monitor',
  common_tables: '/common-tables',
  performance: '/performance',
}

export interface MonitorRuleRoute {
  ruleId: number
  resultId: number | null
}

export interface MonitorGroupAiDashboardRoute {
  groupId: number
  dashboardId: number | 'new'
}

const MONITOR_RULE_RE = /^\/monitor\/rules\/(\d+)\/?$/
const MONITOR_GROUP_AI_DASH_RE = /^\/monitor\/groups\/(\d+)\/ai-dashboards\/(new|\d+)\/?$/

export function parseMonitorRuleRoute(pathname = location.pathname, search = location.search): MonitorRuleRoute | null {
  const m = MONITOR_RULE_RE.exec(pathname)
  if (!m) return null
  const ruleId = Number(m[1])
  if (!Number.isSafeInteger(ruleId) || ruleId <= 0) return null
  const qs = new URLSearchParams(search)
  const rawRes = qs.get('resultId')
  const parsedRes = rawRes ? Number(rawRes) : NaN
  const resultId = Number.isSafeInteger(parsedRes) && parsedRes > 0 ? parsedRes : null
  return { ruleId, resultId }
}

export function parseMonitorGroupAiDashboardRoute(pathname = location.pathname): MonitorGroupAiDashboardRoute | null {
  const m = MONITOR_GROUP_AI_DASH_RE.exec(pathname)
  if (!m) return null
  const groupId = Number(m[1])
  if (!Number.isSafeInteger(groupId) || groupId <= 0) return null
  if (m[2] === 'new') return { groupId, dashboardId: 'new' }
  const dashboardId = Number(m[2])
  if (!Number.isSafeInteger(dashboardId) || dashboardId <= 0) return null
  return { groupId, dashboardId }
}

export function monitorRuleDashboardUrl(ruleId: number, resultId?: number | null): string {
  const base = `/monitor/rules/${ruleId}`
  return resultId != null && resultId > 0 ? `${base}?resultId=${resultId}` : base
}

export function monitorGroupAiDashboardUrl(groupId: number, dashboardId: number | 'new' = 'new'): string {
  return `/monitor/groups/${groupId}/ai-dashboards/${dashboardId}`
}

export function performanceUrl(flowId?: string | null): string {
  return flowId ? `/performance?flowId=${encodeURIComponent(flowId)}` : '/performance'
}

export function parsePerformanceFlowId(pathname = location.pathname, search = location.search): string | null {
  if (!under(pathname, '/performance')) return null
  const raw = new URLSearchParams(search).get('flowId')?.trim()
  return raw || null
}

const under = (path: string, base: string) => path === base || path.startsWith(base + '/')
const normalizeLegacyDocsPath = (path: string): string => (under(path, '/guandocs') ? '/docs' + path.slice('/guandocs'.length) : path)
const pageOf = (path: string): Page => (under(path, '/metrics') ? 'metrics' : under(path, '/ontology') ? 'ontology'
  : under(path, '/docs') || under(path, '/guandocs') ? 'docs' : under(path, '/credentials') ? 'credentials' : under(path, '/common-tables') ? 'common_tables'
  : under(path, '/performance') ? 'performance' : under(path, '/monitor') ? 'monitor' : 'home')

if (under(location.pathname, '/guandocs')) {
  history.replaceState(null, '', normalizeLegacyDocsPath(location.pathname) + location.search + location.hash)
}

let page = pageOf(location.pathname)
let monitorRuleRoute: MonitorRuleRoute | null = parseMonitorRuleRoute(location.pathname, location.search)
let monitorGroupAiDashRoute: MonitorGroupAiDashboardRoute | null = parseMonitorGroupAiDashboardRoute(location.pathname)
let perfFlowId: string | null = parsePerformanceFlowId(location.pathname, location.search)
const listeners = new Set<() => void>()
const notify = () => listeners.forEach((l) => l())

function syncFromLocation() {
  if (under(location.pathname, '/guandocs')) {
    history.replaceState(null, '', normalizeLegacyDocsPath(location.pathname) + location.search + location.hash)
  }
  const nextPage = pageOf(location.pathname)
  const nextRule = parseMonitorRuleRoute(location.pathname, location.search)
  const nextAiDash = parseMonitorGroupAiDashboardRoute(location.pathname)
  const nextPerfFlow = parsePerformanceFlowId(location.pathname, location.search)
  const ruleChanged = (monitorRuleRoute?.ruleId ?? null) !== (nextRule?.ruleId ?? null)
    || (monitorRuleRoute?.resultId ?? null) !== (nextRule?.resultId ?? null)
  const aiDashChanged = (monitorGroupAiDashRoute?.groupId ?? null) !== (nextAiDash?.groupId ?? null)
    || (monitorGroupAiDashRoute?.dashboardId ?? null) !== (nextAiDash?.dashboardId ?? null)
  const perfChanged = perfFlowId !== nextPerfFlow
  if (nextPage === page && !ruleChanged && !aiDashChanged && !perfChanged) return
  page = nextPage
  monitorRuleRoute = nextRule
  monitorGroupAiDashRoute = nextAiDash
  perfFlowId = nextPerfFlow
  notify()
}

window.addEventListener('popstate', syncFromLocation)

export function navigate(to: Page) {
  const target = PAGE_PATH[to]
  if (location.pathname !== target || location.search !== '') history.pushState(null, '', target)
  syncFromLocation()
}

export function navigateToPath(path: string, replace = false) {
  const current = location.pathname + location.search
  if (current !== path) {
    if (replace) history.replaceState(null, '', path)
    else history.pushState(null, '', path)
  }
  syncFromLocation()
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
export const usePage = () => useSyncExternalStore(subscribe, () => page)
export const useMonitorRuleRoute = () => useSyncExternalStore(subscribe, () => monitorRuleRoute)
export const useMonitorGroupAiDashboardRoute = () => useSyncExternalStore(subscribe, () => monitorGroupAiDashRoute)
export const usePerformanceFlowId = () => useSyncExternalStore(subscribe, () => perfFlowId)
