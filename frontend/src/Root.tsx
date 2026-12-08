import { Suspense, lazy, useEffect, useState } from 'react'
import { initRuntimeConfig } from './api'
import TaskDock from './components/TaskDock'
import { useMonitorGroupAiDashboardRoute, useMonitorRuleRoute, usePage, type Page } from './route'

const App = lazy(() => import('./App'))
const MetricsPage = lazy(() => import('./components/metrics/MetricsPage'))
const DocsPage = lazy(() => import('./components/docs/DocsPage'))
const OntologyPage = lazy(() => import('./components/ontology/OntologyPage'))
const CredentialsPage = lazy(() => import('./components/credentials/CredentialsPage'))
const CommonTablesPage = lazy(() => import('./components/commonTables/CommonTablesPage'))
const PerformancePage = lazy(() => import('./components/performance/PerformancePage'))
const GroupAiDashboardPage = lazy(() => import('./components/monitor/GroupAiDashboardPage'))
const MonitorPage = lazy(() => import('./components/monitor/MonitorPage'))
const RuleDashboardPage = lazy(() => import('./components/monitor/RuleDashboardPage'))

const PAGE_FALLBACK = <div className="page muted" style={{ padding: 24 }}>加载中…</div>

const TITLE: Record<Page, string> = { home: 'datavenue', metrics: '指标管理 · datavenue', ontology: 'Ontology · datavenue', docs: '文档 · datavenue',
  credentials: '凭证管理 · datavenue', monitor: '数据监控 · datavenue', common_tables: '常用表管理 · datavenue', performance: '性能分析 · datavenue' }

/** Every page stays mounted once opened, so switching back keeps SQL tabs, results and unsaved edits. */
export default function Root() {
  const page = usePage()
  const ruleRoute = useMonitorRuleRoute()
  const aiDashRoute = useMonitorGroupAiDashboardRoute()
  const isStandalone = Boolean(ruleRoute || aiDashRoute)
  const [seen, setSeen] = useState<Page[]>(() => (isStandalone ? [] : [page]))
  if (!isStandalone && !seen.includes(page)) setSeen([...seen, page])
  useEffect(() => {
    void initRuntimeConfig()
  }, [])
  useEffect(() => {
    if (!isStandalone) document.title = TITLE[page]
  }, [page, isStandalone])

  if (aiDashRoute) {
    return (
      <Suspense fallback={PAGE_FALLBACK}>
        <div className="page">
          <GroupAiDashboardPage
            key={aiDashRoute.groupId}
            groupId={aiDashRoute.groupId}
            routeDashboardId={aiDashRoute.dashboardId}
          />
        </div>
      </Suspense>
    )
  }

  if (ruleRoute) {
    return (
      <Suspense fallback={PAGE_FALLBACK}>
        <div className="page">
          <RuleDashboardPage key={ruleRoute.ruleId} ruleId={ruleRoute.ruleId} initialResultId={ruleRoute.resultId} />
        </div>
      </Suspense>
    )
  }

  return (
    <>
      <Suspense fallback={PAGE_FALLBACK}>
        {seen.includes('home') && <div className="page" hidden={page !== 'home'}><App shown={page === 'home'} /></div>}
        {seen.includes('metrics') && <div className="page" hidden={page !== 'metrics'}><MetricsPage active={page === 'metrics'} /></div>}
        {seen.includes('ontology') && <div className="page" hidden={page !== 'ontology'}><OntologyPage /></div>}
        {seen.includes('docs') && <div className="page" hidden={page !== 'docs'}><DocsPage active={page === 'docs'} /></div>}
        {seen.includes('credentials') && <div className="page" hidden={page !== 'credentials'}><CredentialsPage active={page === 'credentials'} /></div>}
        {seen.includes('monitor') && <div className="page" hidden={page !== 'monitor'}><MonitorPage active={page === 'monitor'} /></div>}
        {seen.includes('common_tables') && <div className="page" hidden={page !== 'common_tables'}><CommonTablesPage active={page === 'common_tables'} /></div>}
        {seen.includes('performance') && <div className="page" hidden={page !== 'performance'}><PerformancePage active={page === 'performance'} /></div>}
      </Suspense>
      <TaskDock />
    </>
  )
}
