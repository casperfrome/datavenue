import { useSyncExternalStore } from 'react'
import type { Category, CategoryInput, DataModel, ModelInput, ModelLineage, ModelState } from './models'
import { currentOwner, isAsyncTriggerPath, notifyAsyncTaskTriggered, track, type BackendTask } from './requests'

export interface ActiveTasksResponse {
  active: BackendTask[]
  recent: BackendTask[]
}

export interface AuthStatus {
  valid: boolean
  name: string | null
  expiresAt: string | null
  loggingIn: boolean
  loginError: string | null
}

export interface TreeNode {
  type: 'dir' | 'dataset'
  id: string
  name: string
  displayType?: string
  children?: TreeNode[]
  unavailable?: boolean
}

export interface DatasetHit {
  id: string
  name: string
  dirPath: string
  displayType: string | null
  unavailable?: boolean
}

export type FavoriteKind = 'dataset' | 'sql' | 'model'
export interface FavoriteRef { kind: FavoriteKind; id: string }

export interface Column {
  name: string
  type: string
  comment?: string
}

export interface DatasetDetail {
  id: string
  name: string
  displayType: string
  description: string
  rowCount: number | null
  dirPath: string
  utime: string
  canExport: boolean
  sourceSql: string | null
  dataFlowId: string | null
  columns: Column[]
}

export interface EtlNode {
  id: string
  type: string
  name: string
  sources: { id: string; name: string; alias: string }[]
  inputDsId: string | null
  outputDsId: string | null
  displayType: string | null
  sql: string | null
  fieldCount: number | null
  summary: { label: string; items: string[] }[]
  config: Record<string, unknown>
}

export interface EtlDetail {
  etl: {
    id: string
    name: string
    description: string
    dirPath: string
    triggerType: string | null
    cron: { cronType?: string; value?: string } | null
    status: string | null
    lastExecution: { status?: string; startTime?: string; endTime?: string } | null
    executionCount: number | null
    executionSuccessCount: number | null
    version: number | null
    utime: string | null
    draft: boolean | null
  }
  scoped: boolean
  nodes: EtlNode[]
  otherNodeCount: number
  outputs: { dsId: string; name: string; current: boolean }[]
}

/** A column of an upstream node: [node id, column name]. */
export type ColumnRef = [string, string]

export interface LineageColumn {
  kind: 'source' | 'direct' | 'rename' | 'expr' | 'agg' | 'const' | 'unresolved' | 'unknown'
  refs: ColumnRef[]
  expr: string | null
  /** Indexes into the node's conditions that shape this column; absent means all of them. */
  conds?: number[]
  partial?: boolean
  error?: string
  /** Input columns only: the dataset's current name when the ETL still uses an older one. */
  column?: string | null
}

export interface LineageNode {
  id: string
  type: string
  name: string
  status: 'ok' | 'partial' | 'failed' | 'unsupported'
  error: string | null
  inputDsId?: string | null
  /** Input nodes: whether the dataset itself can be traced further (an ETL output, a 取数 SQL or a Spark view). */
  upstream?: { name: string; displayType: string | null; etl: boolean; sql: boolean; view?: boolean } | null
  sql?: string | null
  columns: string[]
  mapping: Record<string, LineageColumn>
  conditions: { kind: string; text: string; refs: ColumnRef[] }[]
}

export interface Lineage {
  /** `sql`: a direct-connection dataset, whose 取数 SQL node reads database tables; `view`: a Spark view. */
  kind: 'etl' | 'sql' | 'view'
  etl: { id: string | null; name: string; version: number | null; utime: string | null }
  target: string | null
  nodes: Record<string, LineageNode>
}

export interface IndexStatus {
  running: boolean
  done: number
  total: number
  flows: number
  failed: number
  builtAt: string | null
  error: string | null
}

/** A field derived from its parent through one ETL; the root is the field asked about. */
export interface ImpactNode {
  flowId?: string
  flowName?: string
  dsId: string
  column: string
  kind?: string
  repeat?: boolean
  children: ImpactNode[]
  /** ETLs that read this field in a filter, join, grouping or dedupe, and the dataset each produces. */
  conds?: { flowId: string; flowName: string; dsId: string; kinds: string[] }[]
}

export interface Impact {
  root: ImpactNode
  fields: number
  truncated: boolean
  names: Record<string, string>
  index: IndexStatus
}

export interface FieldCards {
  pages: { pgId: string | null; draft: boolean; path: string; cards: { cdId: string; name: string; cdType: string | null; uses: string[] }[] }[]
  checked: number
  failed: number
  unreadable: number
}

/** A field Guandata's own field graph derives from the one asked about, one hop down. */
export interface NativeField { dsId: string; name: string; column: string }

export interface ImpactCheck {
  native: NativeField[]
  /** Native fields the index has no value edge to; `cond` when the index records that dataset as a condition use. */
  missing: (NativeField & { cond: boolean })[]
  error: string | null
}

/** Everything downstream as Guandata's resource graph records it; `hop` counts datasets on the way. */
export interface Atlas {
  datasets: { id: string; name: string; type: string; hop: number; via: string | null; dirPath: string }[]
  pages: { pgId: string; draft: boolean; kind: 'page' | 'report'; name: string; dirPath: string; hop: number
    cards: { cdId: string; name: string; cdType: string | null }[] }[]
  counts: { datasets: number; views: number; etls: number; pages: number; cards: number; depth: number }
  fetchedAt: string
}

export interface Downstream {
  etls: { id: string; name: string; dirPath: string; status: string | null; outputs: { dsId: string; name: string }[] }[]
  cards: {
    pages: { pgId: string | null; draft: boolean; path: string; cards: { cdId: string; name: string; cdType: string | null }[] }[]
    unreadable: number
  }
  etlSyncedAt: string | null
}

export type QueryEngineOption = 'auto' | 'guan_sql'

export interface QueryResult {
  columns: Column[]
  rows: unknown[][]
  offset: number
  truncated: boolean
  elapsedMs: number
  datasets: Record<string, string>
  engineUsed?: 'spark_local' | 'guan_sql'
  fallbackReason?: string | null
  localTables?: { datasetId: string; datasetName: string; sparkTable: string; syncedAt: string }[]
}

export interface HistoryItem {
  id: number
  sql: string
  status: 'ok' | 'error'
  rowCount: number | null
  truncated: number | null
  elapsedMs: number
  error: string | null
  engineUsed?: 'spark_local' | 'guan_sql' | null
  createdAt: string
}

export interface CommonTableSnapshot {
  sparkTable: string
  rowCount: number
  sourceUtime: string | null
  syncedAt: string
}

export interface CommonTableItem {
  id: number
  datasetId: string
  datasetName: string
  dirPath: string
  displayType: string | null
  catalogRowCount: number | null
  catalogUtime: string | null
  enabled: boolean
  triggerType: 'daily_times' | 'interval'
  dailyTimes: string[]
  intervalMinutes: number | null
  syncing: boolean
  localReady: boolean
  dueForSync: boolean
  latestDueAt: string | null
  lastSyncStatus: 'pending' | 'running' | 'succeeded' | 'reused' | 'failed'
  lastSyncAction: 'refreshed' | 'reused' | 'failed' | null
  lastSyncError: string | null
  lastSyncAt: string | null
  lastSyncDurationMs: number | null
  nextRunAt: string | null
  snapshot: CommonTableSnapshot | null
  sparkTable: string
  createdAt: string
  updatedAt: string
}

export interface CommonTableSettings {
  maxLocalRows: number
  autoStartSpark: boolean
  defaultTriggerType: 'daily_times' | 'interval'
  defaultDailyTimes: string[]
  defaultIntervalMinutes: number
}

export interface CommonTableSyncLog {
  id: number
  commonTableId: number
  datasetId: string
  datasetName: string
  triggerType: 'manual' | 'schedule' | 'startup_catchup' | 'auto_init'
  forceRefresh: boolean
  status: 'running' | 'succeeded' | 'reused' | 'failed' | 'interrupted'
  action: string | null
  rowCount: number | null
  sourceUtime: string | null
  error: string | null
  startedAt: string
  finishedAt: string | null
  elapsedMs: number | null
}

export interface CommonTablesOverview {
  tables: CommonTableItem[]
  settings: CommonTableSettings
  sparkStatus: {
    listening: boolean
    command: string
    database: string
    snapshotCount: number
  }
  startupCheck: {
    checkedAt: string | null
    triggeredIds: number[]
  }
  recentLogs: CommonTableSyncLog[]
}

export interface PerfSparkUiStatus {
  available: boolean
  uiUrl: string
  appId: string | null
  appName?: string | null
  sparkVersion: string | null
}

export interface PerfSyncStatus {
  running: boolean
  dirPrefix: string | null
  force: boolean
  error: string | null
  startedAt: string | null
  finishedAt: string | null
  lastStatus: string | null
  lastSyncedAt: string | null
  catalogTotalFlows: number
  syncedOkCount: number
  syncedErrorCount: number
  done: number
  total: number
  synced: number
  skipped: number
  failed: number
}

export interface PerfRiskCounts {
  high?: number
  medium?: number
  info?: number
}

export interface PerfSubScores {
  planStructure?: number
  skewRisk?: number
  shuffleScan?: number
  onlineHealth?: number | null
  scoreVersion?: number
}

export interface PerfOnlineTriage {
  kind: 'timeout_or_unstable' | 'skew_or_serial' | 'queue_bound' | 'compute_scan_heavy' | 'healthy'
  label: string
  tone: 'bad' | 'warn' | 'info' | 'ok'
  detail: string
}

export interface PerfSqlFragment {
  kind: string
  label: string
  startLine: number
  endLine: number
  highlightLines: number[]
  contextStartLine: number
  snippet: string
}

export interface PerfProbeCandidate {
  id: string
  probeKind: 'join_key_health' | 'window_skew' | 'filter_selectivity'
  datasetId: string
  datasetName: string
  guanRowCount: number
  stepId: string
  stepSeq: number
  stepName: string
  columns: string[]
  filterSql: string
  sql: string
  reason: string
  priority: number
  defaultSelected: boolean
  tooLargeForAuto: boolean
}

export interface PerfProbeResult {
  id: string
  probeKind: 'join_key_health' | 'window_skew' | 'filter_selectivity'
  datasetId: string
  datasetName: string
  guanRowCount?: number | null
  stepId?: string | null
  stepSeq?: number | null
  stepName?: string
  columns: string[]
  filterSql?: string
  sql: string
  status: 'ok' | 'error'
  cached: boolean
  elapsedMs: number
  probedAt: string
  metrics: {
    totalRows?: number
    distinctKeys?: number
    avgDup?: number
    maxDup?: number
    nullRows?: number
    nullRatio?: number
    emptyRows?: number
    emptyRatio?: number
    top1Key?: string
    top1Ratio?: number
    topKeys?: { key: string; count: number; ratio: number }[]
    matchedRows?: number
    selectivity?: number
  }
  error: string | null
}

export interface PerfErrorFingerprint {
  code: string
  category: string
  label: string
  tone: 'bad' | 'warn' | 'info' | 'ok'
  probeAction?: boolean
  cause: string
  suggestion: string
  taskId?: string | null
  submitTime?: string | null
  rawMessage?: string
}

export interface PerfTaskErrorDetail {
  taskId: string
  flowId: string
  taskStatus: string
  rawMessage: string
  fingerprint: PerfErrorFingerprint
  cached: boolean
  fetchedAt: string | null
  error: string | null
}

export interface PerfHourlyBucket {
  hour: number
  label: string
  taskCount: number
  failCount: number
  avgQueueSec: number
  avgQueueRatio: number
  avgExecSec: number
  totalExecSec: number
  totalCpuSec: number
  totalCpuHours: number
}

export interface PerfPeakSummary {
  days: number
  totalTasks: number
  totalPlatformCpuHours: number
  peakHours: number[]
  peakLabel: string
  peakAvgQueueSec: number
  peakCpuSharePct: number
  peakTaskSharePct: number
  summaryText: string
}

export interface PerfWritebackTask {
  drbId: string
  name: string
  dsId: string
  writebackType: 'db' | 'feishu_spreadsheet' | 'feishu_bitable' | 'feishu' | 'other' | string
  typeLabel: string
  status: string
  dirPath: string
  utime: string | null
}

export interface PerfWritebackSyncStatus {
  lastSyncedAt: string | null
  taskCount: number
  dirCount: number
  typeCounts: Record<string, number>
  stale: boolean
  cached?: boolean
  error: string | null
}

export interface PerfAuditRecord {
  eventTime: string
  action: string
  actionLabel: string
  userId: string
  userName: string
  clientSource: string
  displayName: string
  primaryDeptPath: string
  primaryLeafDept: string
  title: string
  matchStatus: PerfOwnerMatchStatus
  ownerKey: string
}

export interface PerfAuditHistory {
  available: boolean
  flowId: string
  retentionDays: number
  totalCount: number
  latest: PerfAuditRecord | null
  records: PerfAuditRecord[]
  cached: boolean
  fetchedAt: string | null
  error: string | null
  warning?: string | null
}

export interface PerfDownstreamInfo {
  flowId: string
  outputCount: number
  outputDsIds: string[]
  downstreamEtlCount: number
  downstreamDatasets: number
  downstreamPages: number
  downstreamCards: number
  downstreamWritebacks?: number
  writebackTypes?: Record<string, number>
  writebackTasks?: PerfWritebackTask[]
  cardVerified: boolean
  cached?: boolean
  fetchedAt: string | null
  error?: string | null
}

export interface PerfGovernanceTag {
  quadrant: 'core_slow' | 'zombie_confirmed' | 'high_freq_schedule' | 'low_priority'
  label: string
  tone: 'bad' | 'warn' | 'info' | 'ok'
  cardCheckPending: boolean
  reason: string
}

export interface PerfDownstreamBatchStatus {
  running: boolean
  currentFlowName: string
  error: string | null
  startedAt: string | null
  finishedAt: string | null
  lastStatus: string | null
  done: number
  total: number
  succeeded: number
  failed: number
  skippedAllCached?: boolean
}

export interface PerfStepDelta {
  stepId: string
  seq: number
  stepName: string
  prevDurationMs: number | null
  curDurationMs: number | null
  durationDeltaMs: number | null
  durationDeltaPct: number | null
  prevSharePct: number
  curSharePct: number
  shareDeltaPct: number
}

export interface PerfRunDiff {
  prevRunId: number
  prevMode: string
  prevFinishedAt: string | null
  prevScore: number
  scoreDelta: number
  subScoreDeltas: Record<string, number | null>
  riskCountDeltas: { high: number; medium: number; info: number }
  resolvedIssues: { code: string; severity: string; stepName: string; title: string }[]
  newIssues: { code: string; severity: string; stepName: string; title: string }[]
  resolvedCount: number
  newCount: number
  operatorDeltas: Record<string, { before: number; after: number; delta: number }>
  onlineExecDeltaSec: number | null
  stepDeltas?: PerfStepDelta[]
  versionUpgraded: boolean
}

export interface PerfQuickAuditStatus {
  running: boolean
  dirPrefix: string
  error: string | null
  startedAt: string | null
  finishedAt: string | null
  lastStatus: string | null
  totalScoredCount: number
  done: number
  total: number
  scored: number
  failed: number
  unsynced: number
}

export interface PerfBatchExplainStatus {
  running: boolean
  currentFlowName: string
  runIds: number[]
  error: string | null
  startedAt: string | null
  finishedAt: string | null
  lastStatus: string | null
  done: number
  total: number
  succeeded: number
  failed: number
}

export interface PerfLeaderboardItem {
  objectId: string
  objectName: string
  flowId: string | null
  inLocalCatalog: boolean
  dirPath: string
  nodeCount: number
  syncStatus: string
  runCount: number
  successCount: number
  failedCount: number
  canceledCount: number
  unstableRate: number
  latestStatus: string | null
  latestSubmitTime: string | null
  latestExecSec: number | null
  avgExecSec: number
  maxExecSec: number
  avgDurationSec: number
  avgQueueSec: number
  avgQueueRatio: number
  avgCpuTimeSec: number | null
  avgParallelism: number | null
  triage: PerfOnlineTriage
  localScore: number | null
  localScoreKind: 'explain' | 'profile' | 'quick' | 'none'
  latestRunId: number | null
  riskCounts: PerfRiskCounts
  topIssue: string
}

export interface PerfLeaderboardResponse {
  available: boolean
  error: string | null
  warning?: string
  days: number
  totalTasks: number
  etlCount: number
  fetchedAt: string | null
  cached: boolean
  stale: boolean
  triageCounts: Record<string, number>
  items: PerfLeaderboardItem[]
}

export interface PerfQuickScoreItem {
  flowId: string
  flowName: string
  dirPath: string
  etlVersion: number | null
  riskScore: number
  subScores: PerfSubScores
  riskCounts: PerfRiskCounts
  headline: string
  topIssue: string
  topStepName: string
  maxInputRows: number
  evaluatedAt: string
  latestRunId: number | null
  latestRunScore: number | null
  latestRunMode: string | null
}

export interface PerfQuickAuditResponse {
  items: PerfQuickScoreItem[]
  counts: { total: number; highRisk: number; poor: number; syncedInDir: number; totalInDir: number }
  status: PerfQuickAuditStatus
  batchExplain: PerfBatchExplainStatus
}

export interface PerfRunSummary {
  id: number
  flowId: string
  flowName: string
  dirPath: string
  etlVersion: number | null
  mode: 'explain' | 'profile'
  status: 'running' | 'done' | 'failed' | 'interrupted'
  currentStep: string
  progressDone: number
  progressTotal: number
  headline: string
  riskScore: number
  riskCounts: PerfRiskCounts
  subScores?: PerfSubScores
  scoreDelta?: number | null
  totalLocalMs: number
  onlineDurationSec: number | null
  onlineExecSec?: number | null
  onlineTriage?: PerfOnlineTriage | null
  error: string | null
  startedAt: string
  finishedAt: string | null
  elapsedMs: number | null
}

export interface PerfTopHotspot {
  stepId: string | null
  seq: number
  name: string
  typeLabel: string
  sharePct: number
  shareKind: 'estimated' | 'measured'
  durationMs: number | null
  rowRatio: number | null
  maxSkewRatio: number | null
  shuffleWriteBytes: number
  diskBytesSpilled: number
}

export interface PerfOwnerDept {
  deptId: number | null
  deptName: string
  deptPathName: string
  topDept: string
  leafDept: string
}

export interface PerfOwnerCandidate {
  dingUserId: string
  dingName: string
  title: string
  supervisorName?: string
  depts: PerfOwnerDept[]
}

export type PerfOwnerMatchStatus =
  | 'matched'
  | 'normalized_matched'
  | 'ambiguous'
  | 'unmatched'
  | 'manual'
  | 'dws_unavailable'
  | 'pending'

export interface PerfOwnerInfo {
  ownerKey: string
  guanUid: string
  guanName: string
  displayName: string
  normalizedName: string
  matchStatus: PerfOwnerMatchStatus
  dingUserId: string | null
  title: string
  supervisorName: string
  depts: PerfOwnerDept[]
  primaryDeptPath: string
  primaryTopDept: string
  primaryLeafDept: string
  manualOverride: boolean
  manualNote: string
  candidates?: PerfOwnerCandidate[]
}

export interface PerfOwnerSyncStatus {
  running: boolean
  stage: 'idle' | 'guandata' | 'dingtalk' | 'done' | string
  error: string | null
  dwsAvailable: boolean | null
  dwsError: string | null
  startedAt: string | null
  finishedAt: string | null
  lastStatus: string | null
  lastSyncedAt: string | null
  stale: boolean
  etlCount: number
  ownerCount: number
  matchedCount: number
  manualCount: number
  ambiguousCount: number
  unmatchedCount: number
  pendingCount: number
}

export interface PerfOwnerDirectoryItem extends PerfOwnerInfo {
  etlCount: number
  syncedAt: string | null
  updatedAt: string | null
}

export interface PerfOwnerDirectoryResponse {
  items: PerfOwnerDirectoryItem[]
  counts: {
    total: number
    matched: number
    manual: number
    ambiguous: number
    unmatched: number
    pending: number
  }
  deptSuggestions: string[]
  sync: PerfOwnerSyncStatus
}

export interface PerfUnifiedItem {
  objectId: string
  objectName: string
  name: string
  flowId: string | null
  inLocalCatalog: boolean
  dirPath: string
  nodeCount: number
  syncStatus: string
  triggerType: string | null
  owner?: PerfOwnerInfo | null
  hasOnline: boolean
  runCount: number
  runsPerDay: number
  successCount: number
  failedCount: number
  canceledCount: number
  unstableRate: number
  latestStatus: string | null
  latestSubmitTime: string | null
  latestExecSec: number | null
  avgExecSec: number
  p50ExecSec: number
  p90ExecSec: number
  maxExecSec: number
  volatilityRatio: number | null
  avgDurationSec: number
  avgQueueSec: number
  p90QueueSec: number
  avgQueueRatio: number
  avgCpuTimeSec: number | null
  p90CpuTimeSec: number | null
  totalExecSec: number
  totalCpuTimeSec: number
  avgParallelism: number | null
  daytimePeakRatio: number
  peakHourHitRatio: number
  execTrend: number[]
  recentRuns: PerfOnlineRunRow[]
  latestErrorFingerprint: PerfErrorFingerprint | null
  triage: PerfOnlineTriage | null
  localScore: number | null
  localScoreKind: 'explain' | 'profile' | 'quick' | 'none'
  latestRunId: number | null
  latestRunMode: string | null
  latestRunFinishedAt: string | null
  localProfileMs: number | null
  scoreDelta: number | null
  riskCounts: PerfRiskCounts
  topHotspot: PerfTopHotspot | null
  topIssue: string
  maxInputRows: number
  outputCount: number
  downstreamEtlCount: number
  downstreamCards: number | null
  downstreamPages: number | null
  downstreamWritebacks?: number
  writebackTypes?: Record<string, number>
  writebackTasks?: PerfWritebackTask[]
  cardVerified: boolean
  downstreamFetchedAt: string | null
  governance: PerfGovernanceTag
}

export interface PerfUnifiedRankingsResponse {
  available: boolean
  onlineAvailable: boolean
  error: string | null
  warning?: string
  days: number
  totalTasks: number
  etlCount: number
  fetchedAt: string | null
  cached: boolean
  stale: boolean
  triageCounts: Record<string, number>
  hourlyProfile: PerfHourlyBucket[]
  peakSummary: PerfPeakSummary | null
  counts: {
    total: number
    onlineActive: number
    core_slow: number
    zombie_confirmed: number
    high_freq_schedule: number
    low_priority: number
    cardCheckPending: number
    highRisk: number
    analyzed: number
    profiled: number
    failedOrUnstable: number
    ownerAmbiguous?: number
    ownerUnmatched?: number
    withWriteback?: number
  }
  downstreamBatch?: PerfDownstreamBatchStatus
  ownerSync?: PerfOwnerSyncStatus
  writebackSync?: PerfWritebackSyncStatus
  items: PerfUnifiedItem[]
}

export interface PerfOverview {
  spark: {
    listening: boolean
    snapshotCount: number
    sampleCount: number
  }
  sparkUi: PerfSparkUiStatus
  sync: PerfSyncStatus
  quickAudit?: PerfQuickAuditStatus
  batchExplain?: PerfBatchExplainStatus
  downstreamBatch?: PerfDownstreamBatchStatus
  ownerSync?: PerfOwnerSyncStatus
  writebackSync?: PerfWritebackSyncStatus
  leaderboardCachedAt?: string | null
  analyzedFlowCount: number
  recentRuns: PerfRunSummary[]
}

export interface PerfEtlItem {
  flowId: string
  name: string
  dirPath: string
  etlStatus: string | null
  version: number | null
  utime: string | null
  triggerType: string | null
  nodeCount: number
  sqlNodeCount: number
  joinNodeCount: number
  aggNodeCount: number
  branchNodeCount: number
  inputCount: number
  outputs: { nodeId?: string; dsId?: string | null; name: string }[]
  syncStatus: 'ok' | 'error' | 'pending'
  syncError: string | null
  syncedAt: string | null
  savedSqlId: number | null
  ownerName?: string | null
  deptLabel?: string | null
  latestRun: {
    id: number
    mode: 'explain' | 'profile'
    status: string
    headline: string
    riskScore: number
    riskCounts: PerfRiskCounts
    totalLocalMs: number
    startedAt: string
    finishedAt: string | null
  } | null
  quickScore?: {
    riskScore: number
    riskCounts: PerfRiskCounts
    subScores?: PerfSubScores
    topIssue: string
    maxInputRows: number
    evaluatedAt: string
  } | null
}

export interface PerfEtlListResponse {
  items: PerfEtlItem[]
  counts: { total: number; synced: number; analyzed: number; highRisk: number }
  sync: PerfSyncStatus
}

export interface PerfInputReadiness {
  datasetId: string
  datasetName: string
  dirPath: string
  displayType: string | null
  guanRowCount: number | null
  colCount: number | null
  schemaCached: boolean
  sourceType: 'monitor_full' | 'sample' | 'missing'
  sparkTable: string | null
  localRowCount: number | null
  syncedAt: string | null
  sampleLimit: number | null
  sampleFilterSql: string
  exceedsFullLimit: boolean
  maxLocalRows: number
}

export interface PerfPrepareInputResult {
  datasetId: string
  datasetName: string
  mode: 'full' | 'sample'
  sourceType: 'monitor_full' | 'sample'
  sparkTable: string
  rowCount: number
  action: string
  syncedAt: string
}

export interface PerfEtlSummaryNode {
  id: string
  seq: number
  type: string
  typeLabel: string
  name: string
  sources: { id: string; name: string; alias: string }[]
  consumerIds: string[]
  isBranch: boolean
  inputDsId: string | null
  outputDsId: string | null
  sql: string | null
  fieldCount: number | null
  summary: { label: string; items: string[] }[]
}

export interface PerfEtlDetail {
  flowId: string
  name: string
  dirPath: string
  version: number | null
  utime: string | null
  status: string | null
  triggerType: string | null
  cron: { cronType?: string; value?: string } | null
  lastExecution: { status?: string; startTime?: string; endTime?: string } | null
  syncStatus: string
  syncError: string | null
  syncedAt: string | null
  savedSqlId: number | null
  summary: {
    nodeCount: number
    sqlNodeCount: number
    joinNodeCount: number
    aggNodeCount: number
    branchNodeCount: number
    inputIds: string[]
    repeatedInputIds: string[]
    outputs: { nodeId?: string; dsId?: string | null; name: string }[]
    nodes: PerfEtlSummaryNode[]
  }
  inputs: PerfInputReadiness[]
  allInputsReady: boolean
  downstream?: PerfDownstreamInfo
  owner?: PerfOwnerInfo | null
  runs: PerfRunSummary[]
}

export interface PerfOnlineRunRow {
  taskId: string | null
  objectId?: string | null
  objectName?: string | null
  status: string | null
  userName: string | null
  submitTime: string | null
  runningTime?: string | null
  finishedTime: string | null
  durationSec: number | null
  execSec?: number | null
  queueSec: number | null
  queueRatio?: number | null
  cpuTimeSec: number | null
  parallelism?: number | null
  errorMessage?: string | null
  errorFingerprint?: PerfErrorFingerprint | null
}

export interface PerfOnlineHistory {
  available: boolean
  error: string | null
  days: number
  matchMode: 'object_id' | 'name' | 'none'
  latest: PerfOnlineRunRow | null
  avgDurationSec: number | null
  maxDurationSec: number | null
  avgExecSec?: number | null
  p50ExecSec?: number | null
  p90ExecSec?: number | null
  maxExecSec?: number | null
  volatilityRatio?: number | null
  avgQueueSec?: number | null
  p90QueueSec?: number | null
  avgQueueRatio?: number | null
  avgCpuTimeSec?: number | null
  p90CpuTimeSec?: number | null
  totalExecSec?: number | null
  totalCpuTimeSec?: number | null
  avgParallelism?: number | null
  runCount?: number
  runsPerDay?: number
  successCount?: number
  failedCount?: number
  canceledCount?: number
  unstableRate?: number
  daytimePeakRatio?: number
  peakHourHitRatio?: number
  peakHoursLabel?: string | null
  execTrend?: number[]
  latestErrorFingerprint?: PerfErrorFingerprint | null
  triage?: PerfOnlineTriage | null
  cached?: boolean
  fetchedAt?: string | null
  runs: PerfOnlineRunRow[]
}

export interface PerfPlanNode {
  index: number
  planId: number | null
  depth: number
  op: string
  label: string
  severity: 'high' | 'medium' | 'info' | null
  riskTag: string | null
  details: string[]
}

export interface PerfPlanFormatted {
  raw: string
  nodes: PerfPlanNode[]
  operatorCounts: Record<string, number>
  pushedFilters: { table: string; pushedFilters: string }[]
  windowWithoutPartition: boolean
  planError?: string | null
}

export interface PerfPlanExtended {
  parsed: string
  analyzed: string
  optimized: string
  physical: string
}

export interface PerfStepResult {
  id: string
  seq: number
  type: string
  typeLabel: string
  name: string
  inputDsId: string | null
  outputDsId: string | null
  sources: { id: string; name: string; alias: string }[]
  consumerIds: string[]
  isBranch: boolean
  columnCount: number
  summary: { label: string; items: string[] }[]
  sql: string | null
  stepSql?: string | null
  shareKind: 'estimated' | 'measured'
  sharePct: number
  costWeight: number
  durationMs: number | null
  inputRows: number | null
  baseInputRows?: number | null
  outputRows: number | null
  estimatedRows?: number | null
  upstreamMaxRows?: number | null
  scaleTier?: string | null
  scaleLabel?: string | null
  scaleAdjusted?: boolean
  rowRatio: number | null
  heavyOps: string[]
  shuffleReadBytes: number
  shuffleWriteBytes: number
  memoryBytesSpilled: number
  diskBytesSpilled: number
  maxSkewRatio: number
  maxTaskDurationMs: number
  sparkUiExecIds: number[]
  plan: PerfPlanFormatted | null
  extendedPlan: PerfPlanExtended | null
  error: string | null
}

export interface PerfDiagnostic {
  severity: 'high' | 'medium' | 'info'
  code: string
  category?: 'plan' | 'skew' | 'shuffle' | 'online'
  title: string
  stepId: string | null
  stepName: string
  plainExplanation: string
  suggestion: string
  evidence: string
  fragment?: PerfSqlFragment | null
  impactScore?: number
  dataScale?: string
}

export interface PerfSparkStage {
  stageId: number
  attemptId: number
  status: string
  name: string
  scope?: 'chain' | 'step'
  stepSeq?: number
  stepName?: string
  numTasks: number
  numCompleteTasks: number
  numFailedTasks: number
  durationMs: number
  executorRunTimeMs: number
  jvmGcTimeMs: number
  peakExecutionMemory: number
  inputBytes: number
  inputRecords: number
  outputBytes: number
  outputRecords: number
  shuffleReadBytes: number
  shuffleReadRecords: number
  shuffleWriteBytes: number
  shuffleWriteRecords: number
  memoryBytesSpilled: number
  diskBytesSpilled: number
  skewRatio: number
  maxTaskDurationMs: number
  taskSummary: {
    durationMs: { min: number; p25: number; median: number; p75: number; max: number }
    shuffleReadMaxBytes: number
    shuffleWriteMaxBytes: number
  } | null
  uiUrl: string
}

export interface PerfSparkExecution {
  id: number
  status: string
  description: string
  durationMs: number
  submissionTime: string | null
  scope?: 'chain' | 'step'
  stepSeq?: number
  stepName?: string
  jobIds: number[]
  stageIds: number[]
  planDescription: string
  nodes: {
    nodeId: number
    nodeName: string
    wholeStageCodegenId?: number | null
    desc: string
    metrics: { name: string; value: string }[]
  }[]
  edges: { fromId: number; toId: number }[]
  uiUrl: string
}

export interface PerfSparkUiSummary {
  executionCount: number
  stageCount: number
  totalDurationMs: number
  totalExecutorRunTimeMs?: number
  totalInputBytes?: number
  totalInputRecords?: number
  totalOutputBytes?: number
  totalOutputRecords?: number
  totalShuffleReadBytes: number
  totalShuffleWriteBytes: number
  totalMemorySpilledBytes: number
  totalDiskSpilledBytes: number
  maxSkewRatio: number
  maxTaskDurationMs: number
}

export interface PerfSparkUiData {
  available: boolean
  uiUrl: string
  appId: string | null
  sparkVersion?: string | null
  executions: PerfSparkExecution[]
  stages: PerfSparkStage[]
  summary: PerfSparkUiSummary
  chainSummary?: PerfSparkUiSummary
  stepSummary?: PerfSparkUiSummary
}

export interface PerfRunDetail extends Omit<PerfRunSummary, 'onlineDurationSec'> {
  owner?: PerfOwnerInfo | null
  onlineStats: PerfOnlineHistory
  inputSources: PerfInputReadiness[]
  steps: PerfStepResult[]
  chainPlan: {
    outputName: string | null
    sql: string
    formatted: PerfPlanFormatted
    extended: PerfPlanExtended
    runtimePlan?: PerfPlanFormatted
    outputs?: { name: string; outputDsId?: string | null; operatorCounts: Record<string, number>; planError?: string | null }[]
    scaleAdjusted?: boolean
    chainDurationMs?: number | null
    chainOutputRows?: number | null
    notes: string[]
    error: string | null
  }
  diagnostics: PerfDiagnostic[]
  subScores?: PerfSubScores
  probePlan?: PerfProbeCandidate[]
  probeResults?: PerfProbeResult[]
  diff?: PerfRunDiff | null
  sparkUi: PerfSparkUiData
}

export interface SavedQuery {
  id: number
  name: string
  sql: string
  bindings: Record<string, string>
  folderId: number | null
  updatedAt: string
}

export interface SqlFolder {
  id: number
  parentId: number | null
  name: string
}

export interface EtlSqlStatus {
  running: boolean
  done: number
  total: number
  dirPrefix: string | null
  error: string | null
  counts: Record<string, number>
  flows: { flowId: string; name: string; dirPath: string; savedId: number | null; status: string; notes: string[] }[]
}

export interface ExportJob {
  id: number
  dsId: string
  name: string
  status: 'running' | 'done' | 'failed'
  error: string | null
  createdAt: string
  hasFile: number
}

/** Runtime app config provided by the backend (so no environment-specific origin is hardcoded in the bundle). */
export interface RuntimeConfig {
  appName: string
  guanOrigin: string
}

let guanOriginValue = ''
const guanOriginListeners = new Set<() => void>()
const subscribeGuanOrigin = (l: () => void) => {
  guanOriginListeners.add(l)
  return () => { guanOriginListeners.delete(l) }
}
export function getGuanOrigin(): string {
  return guanOriginValue
}
export function useGuanOrigin(): string {
  return useSyncExternalStore(subscribeGuanOrigin, getGuanOrigin)
}
let runtimeConfigPromise: Promise<void> | null = null
export function initRuntimeConfig(): Promise<void> {
  if (!runtimeConfigPromise) {
    runtimeConfigPromise = call<RuntimeConfig>('GET', '/config')
      .then((cfg) => {
        const next = (cfg.guanOrigin || '').replace(/\/+$/, '')
        if (next !== guanOriginValue) {
          guanOriginValue = next
          guanOriginListeners.forEach((l) => l())
        }
      })
      .catch(() => {
        // Keep empty origin if backend config cannot be fetched yet.
      })
  }
  return runtimeConfigPromise
}

/** 文档: a Markdown doc as listed (without its text), and with its text. */
export interface DocMeta {
  id: number
  title: string
  folderId: number | null
  updatedAt: string
  /** 'feishu' for a doc imported from a Feishu link: read-only here, refreshed with 重新同步. */
  source: 'feishu' | null
  sourceUrl: string | null
  syncedAt: string | null
}
export interface Doc extends DocMeta { content: string }
/** 凭证管理: the Guandata login, the Feishu app (secret masked), and the DeepSeek API key (plain text). */
export interface DeepseekCredentials {
  configured: boolean
  apiKey: string | null
  updatedAt: string | null
  storage: string
}
export interface DingtalkCredentials {
  installed: boolean
  path: string | null
  authenticated: boolean
  tokenValid: boolean
  userName: string | null
  corpName: string | null
  expiresAt: string | null
  cliVersion: string | null
  error: string | null
}
export interface Credentials {
  guan: AuthStatus & { path: string; statusError?: string | null }
  feishu: { configured: boolean; appId: string | null; secretMasked: string | null; source: string | null; skillPath: string }
  deepseek: DeepseekCredentials
  dingtalk?: DingtalkCredentials
}

export interface DocFolder { id: number; parentId: number | null; name: string }

/** 数据监控 (Data Monitoring) */
export type MonitorModule = 'primary_key' | 'invalid_code' | 'format_spec' | 'content_logic' | 'multi_source_diff' | 'missing_value' | 'custom_sql'
export type MonitorEngine = 'spark_local' | 'guan_sql'
export type MonitorAnomalyKind = 'definite' | 'suspected'

export type RatioSeverity = 'ok' | 'low' | 'warn' | 'critical' | 'suspected'

export interface RatioThresholdConfig {
  warnRate: number
  criticalRate: number
}

export interface EffectiveRatioThresholds extends RatioThresholdConfig {
  isCustom: boolean
}

export interface RatioThresholdsSettings {
  missing_value: RatioThresholdConfig
  multi_source_diff: RatioThresholdConfig
}

export interface MonitorSettings {
  defaultEngine: MonitorEngine
  detailLimit: number
  autoStartSpark: boolean
  ratioThresholds?: RatioThresholdsSettings
}

export interface MonitorSnapshot {
  datasetId: string
  datasetName: string
  sparkTable: string
  sourceUtime: string | null
  sourceVersion?: string | null
  rowCount: number
  syncedAt: string
}

export interface MonitorSparkStatus {
  listening: boolean
  command: string
  database: string
  snapshotCount: number
  snapshots: MonitorSnapshot[]
}

export interface MonitorTable {
  id: number
  datasetId: string
  datasetName: string
  dirPath: string
  displayType: string | null
  primaryKeys: string[]
  ignoreBlankRows: boolean
  filterSql: string
  description: string
  columns: Column[]
  ruleCount: number
  groupCount?: number
  snapshot: MonitorSnapshot | null
  createdAt: string
  updatedAt: string
}

export interface MonitorStandardPkSourceDataset {
  datasetId: string
  datasetName: string
}

export interface MonitorStandardPkProbeResult {
  engineUsed: MonitorEngine
  normalizedSql: string
  sparkLocalSql: string
  sourceDatasets: MonitorStandardPkSourceDataset[]
  columns: Column[]
  suggestedPrimaryKeys: string[]
}

export interface MonitorStandardPkValidation {
  valid: boolean
  status: 'passed' | 'failed'
  sourceMode?: 'table' | 'sql'
  engineUsed: MonitorEngine
  rawRows?: number
  ignoredNullRows?: number
  strictUnique?: boolean
  totalRows: number
  distinctPkCount: number
  nullPkRows: number
  dupPkGroups: number
  dupPkRows: number
  normalizedFilterSql?: string
  strippedLeadingAnd?: boolean
  normalizedSql?: string
  sourceDatasets?: MonitorStandardPkSourceDataset[]
  columns?: Column[]
  primaryKeys?: string[]
  message: string
  sampleColumns?: { key: string; label: string }[]
  sampleRows?: Record<string, unknown>[]
  summarySql?: string
  snapshot?: Record<string, unknown> | null
  snapshots?: Record<string, unknown>[]
  elapsedMs: number
  validatedAt: string
}

export interface MonitorStandardPk {
  id: number
  name: string
  sourceMode: 'table' | 'sql'
  customSql: string
  sourceDatasets: MonitorStandardPkSourceDataset[]
  sourceDatasetIds: string[]
  strictUnique: boolean
  datasetId: string
  datasetName: string
  dirPath: string
  displayType: string | null
  primaryKeys: string[]
  ignoreBlankRows: boolean
  filterSql: string
  engineOverride: MonitorEngine | null
  effectiveEngine: MonitorEngine
  description: string
  columns: Column[]
  ruleCount: number
  standaloneRuleCount?: number
  groupCheckCount?: number
  referencingRules: { id: number; name: string; kind?: 'rule' | 'group_check'; groupId?: number; groupName?: string }[]
  snapshot: MonitorSnapshot | null
  snapshots?: MonitorSnapshot[]
  lastValidationStatus: 'pending' | 'passed' | 'failed'
  lastValidation: Partial<MonitorStandardPkValidation>
  lastValidatedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface MonitorRuleStandardPkSummary {
  id: number
  name: string
  sourceMode?: 'table' | 'sql'
  customSql?: string
  sourceDatasets?: MonitorStandardPkSourceDataset[]
  datasetId: string
  datasetName: string
  primaryKeys: string[]
  filterSql: string
  lastValidationStatus: 'pending' | 'passed' | 'failed'
  distinctPkCount?: number
  fieldMapping?: Record<string, string> | null
  standardKeyMapping?: Record<string, string> | null
}

export interface MonitorSpecialChar {
  id: number
  code: string
  name: string
  category: string
  charValue: string
  isRegex: boolean
  displayToken: string
  matchMode: 'any' | 'edge' | 'smart'
  usedForNullClean: boolean
  enabled: boolean
  isBuiltin: boolean
  description: string
  sortOrder: number
  updatedAt: string
}

export interface MonitorRuleLatest {
  resultId: number
  runId: number
  engineUsed: MonitorEngine
  status: 'passed' | 'anomaly' | 'observed' | 'error'
  severity?: RatioSeverity | 'error'
  anomalyKind?: MonitorAnomalyKind
  effectiveThresholds?: EffectiveRatioThresholds | null
  totalRows: number
  anomalyRows: number
  anomalyRate: number
  emptyFailed?: boolean
  summary: Record<string, unknown>
  detailTruncated: boolean
  error: string | null
  elapsedMs: number
  executedAt: string
  deltaAnomalies: number | null
}

export interface MonitorRule {
  id: number
  module: MonitorModule
  moduleLabel: string
  name: string
  tableId: number
  datasetId: string | null
  datasetName: string
  tableDescription?: string
  primaryKeys: string[]
  enabled: boolean
  engineOverride: MonitorEngine | null
  effectiveEngine: MonitorEngine
  anomalyKind: MonitorAnomalyKind
  effectiveThresholds?: EffectiveRatioThresholds | null
  config: Record<string, unknown>
  standardPk?: MonitorRuleStandardPkSummary | null
  description: string
  latestResult: MonitorRuleLatest | null
  createdAt: string
  updatedAt: string
}

export interface MonitorSqlPreview {
  engine: MonitorEngine
  datasetIds: string[]
  summarySql: string
  detailSql: string
  extraSqls: Record<string, string>
  meta: Record<string, unknown>
}

export interface MonitorCustomSqlProbeResult {
  engineUsed: MonitorEngine
  columns: Column[]
  sourceDatasets: MonitorStandardPkSourceDataset[]
  datasetIds: string[]
  usesTablePlaceholder: boolean
  normalizedSql: string
  passConditionValid: boolean | null
  passConditionError: string | null
  normalizedPassCondition: string
  elapsedMs: number
}

export interface MonitorCustomSqlTestResult {
  engineUsed: MonitorEngine
  totalRows: number
  passedRows: number
  anomalyRows: number
  passRate: number
  emptyFailed: boolean
  columns: Column[]
  sourceDatasets: MonitorStandardPkSourceDataset[]
  usesTablePlaceholder: boolean
  normalizedSql: string
  passCondition: string
  sampleColumns: { key: string; label: string }[]
  sampleRows: Record<string, unknown>[]
  summarySql: string
  detailSql: string
  elapsedMs: number
}

export interface AiTokenUsage {
  promptTokens: number
  cacheHitTokens: number
  cacheMissTokens: number
  completionTokens: number
  reasoningTokens: number
  totalTokens: number
}

export interface AiPricingInfo {
  tier: 'peak' | 'off_peak'
  tierLabel: string
  currency: 'CNY'
  costCny: number
  ratesPer1M?: {
    cacheHit: number
    cacheMiss: number
    output: number
  }
}

export interface AiRegexGenerateRequest {
  prompt: string
  tableId?: number | null
  groupTableId?: number | null
  field?: string
  fieldType?: string
  fieldComment?: string
  negate?: boolean
  trimBeforeCheck?: boolean
  currentRegex?: string
  includeSamples?: boolean
  engineOverride?: MonitorEngine | null
  thinking?: boolean
}

export interface AiRegexGenerateResponse {
  regex: string
  model: string
  modelDisplayName: string
  thinking: boolean
  elapsedMs: number
  elapsedSeconds: number
  usage: AiTokenUsage
  pricing: AiPricingInfo
  sampleCount: number
  logId: number
}

export interface MonitorSchedule {
  id: number
  name: string
  enabled: boolean
  triggerType: 'daily_times' | 'interval'
  dailyTimes: string[]
  intervalMinutes: number | null
  scopeType: 'all' | 'modules' | 'tables' | 'rules' | 'groups'
  scopeIds: (string | number)[]
  forceRefresh: boolean
  lastRunAt: string | null
  nextRunAt: string | null
  createdAt: string
  updatedAt: string
}

export interface MonitorRunResultSummary {
  id: number
  runId: number
  ruleId: number
  ruleName: string
  module: MonitorModule
  moduleLabel: string
  tableId: number
  datasetId: string
  datasetName: string
  tableDescription?: string
  engineUsed: MonitorEngine
  status: 'passed' | 'anomaly' | 'observed' | 'error'
  severity?: RatioSeverity | 'error'
  anomalyKind?: MonitorAnomalyKind
  effectiveThresholds?: EffectiveRatioThresholds | null
  totalRows: number
  anomalyRows: number
  anomalyRate: number
  emptyFailed?: boolean
  summary: Record<string, unknown>
  detailTruncated: boolean
  error: string | null
  elapsedMs: number
  executedAt: string
}

export interface MonitorRun {
  id: number
  triggerType: 'manual' | 'schedule'
  scheduleId: number | null
  scopeLabel: string
  status: 'running' | 'succeeded' | 'partial' | 'failed' | 'interrupted'
  totalRules: number
  doneRules: number
  passedRules: number
  failedRules: number
  errorRules: number
  observedRules?: number
  totalAnomalies: number
  currentStep: string
  startedAt: string
  finishedAt: string | null
  elapsedMs: number | null
  results?: MonitorRunResultSummary[]
}

export interface MonitorResultDetail extends MonitorRunResultSummary {
  detailColumns: { key: string; label: string }[]
  detailRows: Record<string, unknown>[]
  summarySql: string
  detailSql: string
  snapshotInfo: Record<string, { action?: string; rowCount?: number; sourceUtime?: string; sparkTable?: string; datasetName?: string }>
}

export interface MonitorRuleHistoryItem {
  id: number
  runId: number
  engineUsed: MonitorEngine
  status: 'passed' | 'anomaly' | 'observed' | 'error'
  severity?: RatioSeverity | 'error'
  anomalyKind?: MonitorAnomalyKind
  effectiveThresholds?: EffectiveRatioThresholds | null
  totalRows: number
  anomalyRows: number
  anomalyRate: number
  emptyFailed?: boolean
  elapsedMs: number
  error: string | null
  executedAt: string
}

export interface MonitorDashboardData {
  settings: MonitorSettings
  spark: { listening: boolean }
  activeRuns: MonitorRun[]
  kpis: {
    tableCount: number
    enabledRuleCount: number
    executedRuleCount: number
    passedRules: number
    anomalyRules: number
    errorRules: number
    observedRules?: number
    suspectedRules?: number
    healthRate: number | null
    totalAnomalies: number
    suspectedAnomalies?: number
    deltaAnomalies: number | null
    lastRunAt: string | null
  }
  byModule: {
    module: MonitorModule
    label: string
    ruleCount: number
    executedCount: number
    passedCount: number
    anomalyCount: number
    errorCount: number
    observedCount?: number
    suspectedCount?: number
    totalAnomalies: number
    suspectedAnomalies?: number
  }[]
  byTable: {
    tableId: number
    datasetId: string
    datasetName: string
    description?: string
    primaryKeys: string[]
    ruleCount: number
    totalAnomalies: number
    suspectedAnomalies?: number
    modules: Record<MonitorModule, {
      status: 'none' | 'pending' | 'passed' | 'anomaly' | 'observed' | 'error'
      ruleCount: number
      executedCount?: number
      errorCount?: number
      anomalyRows: number
      definiteCount?: number
      suspectedCount?: number
      suspectedExecutedCount?: number
      suspectedHitCount?: number
      suspectedAnomalyRows?: number
      suspectedDisplayAnomalyRows?: number
      suspectedDisplayTotalRows?: number
      suspectedDisplayRate?: number
      severity?: RatioSeverity
      displayAnomalyRows?: number
      displayTotalRows?: number
      displayRate?: number
      lowCount?: number
    }>
  }[]
  trend: {
    runId: number
    startedAt: string
    scopeLabel: string
    totalRules: number
    passedRules: number
    failedRules: number
    errorRules: number
    totalAnomalies: number
  }[]
  rules: MonitorRule[]
}

export interface MonitorGroupCheck {
  id: number
  groupId: number
  groupTableId: number
  tableId: number
  datasetId: string | null
  datasetName: string
  tableDescription?: string
  primaryKeys: string[]
  module: MonitorModule
  moduleLabel: string
  fieldName: string
  name: string
  enabled: boolean
  engineOverride: MonitorEngine | null
  effectiveEngine: MonitorEngine
  anomalyKind: MonitorAnomalyKind
  effectiveThresholds?: EffectiveRatioThresholds | null
  config: Record<string, unknown>
  standardPk?: MonitorRuleStandardPkSummary | null
  description: string
  latestResult: MonitorRuleLatest | null
  createdAt: string
  updatedAt: string
}

export interface MonitorGroupFieldStat {
  formatSpecHits?: number
  formatSpecKind?: MonitorAnomalyKind
  formatSpecCheckId?: number
  formatSpecResultId?: number
  missingCount?: number
  missingTotalRows?: number
  missingRate?: number
  missingKind?: MonitorAnomalyKind
  missingSeverity?: RatioSeverity
  missingCheckId?: number
  missingResultId?: number
}

export interface MonitorGroupTable {
  id: number
  groupId: number
  tableId: number
  sortOrder: number
  enabled: boolean
  engineOverride: MonitorEngine | null
  filterSql: string
  effectiveFilterSql?: string
  table: MonitorTable | null
  checks: MonitorGroupCheck[]
  modules: Record<MonitorModule, {
    status: 'none' | 'pending' | 'passed' | 'anomaly' | 'observed' | 'error'
    checkCount: number
    executedCount: number
    errorCount: number
    anomalyRows: number
    definiteCount?: number
    suspectedCount?: number
    suspectedExecutedCount?: number
    suspectedHitCount?: number
    suspectedAnomalyRows?: number
    suspectedDisplayAnomalyRows?: number
    suspectedDisplayTotalRows?: number
    suspectedDisplayRate?: number
    checkIds: number[]
    severity?: RatioSeverity
    displayAnomalyRows?: number
    displayTotalRows?: number
    displayRate?: number
    lowCount?: number
  }>
  totalAnomalies: number
  suspectedAnomalies?: number
  fieldStats: Record<string, MonitorGroupFieldStat>
  createdAt: string
  updatedAt: string
}

export interface MonitorGroupRunResultSummary {
  id: number
  runId: number
  groupId: number
  groupTableId: number
  checkId: number
  checkName: string
  module: MonitorModule
  moduleLabel: string
  fieldName: string
  tableId: number
  datasetId: string
  datasetName: string
  tableDescription?: string
  engineUsed: MonitorEngine
  status: 'passed' | 'anomaly' | 'observed' | 'error'
  severity?: RatioSeverity | 'error'
  anomalyKind?: MonitorAnomalyKind
  effectiveThresholds?: EffectiveRatioThresholds | null
  totalRows: number
  anomalyRows: number
  anomalyRate: number
  emptyFailed?: boolean
  summary: Record<string, unknown>
  detailTruncated: boolean
  error: string | null
  elapsedMs: number
  executedAt: string
}

export interface MonitorGroupRun {
  id: number
  runKind?: 'group'
  groupId: number
  groupName: string
  triggerType: 'manual' | 'schedule'
  scheduleId: number | null
  scopeLabel: string
  status: 'running' | 'succeeded' | 'partial' | 'failed' | 'interrupted'
  totalChecks: number
  doneChecks: number
  passedChecks: number
  failedChecks: number
  errorChecks: number
  observedChecks?: number
  totalAnomalies: number
  currentStep: string
  startedAt: string
  finishedAt: string | null
  elapsedMs: number | null
  results?: MonitorGroupRunResultSummary[]
}

export interface MonitorGroupResultDetail extends MonitorResultDetail {
  groupId: number
  groupTableId: number
  checkId: number
  checkName: string
  fieldName: string
}

export interface MonitorGroupSummary {
  id: number
  name: string
  description: string
  enabled: boolean
  engineOverride: MonitorEngine | null
  effectiveEngine: MonitorEngine
  tableCount: number
  checkCount: number
  enabledCheckCount: number
  executedCheckCount: number
  passedChecks: number
  anomalyChecks: number
  errorChecks: number
  observedChecks?: number
  suspectedChecks?: number
  healthRate: number | null
  totalAnomalies: number
  suspectedAnomalies?: number
  lastRunAt: string | null
  runningRun: MonitorGroupRun | null
  createdAt: string
  updatedAt: string
}

export interface MonitorGroupDetail {
  id: number
  name: string
  description: string
  enabled: boolean
  engineOverride: MonitorEngine | null
  effectiveEngine: MonitorEngine
  activeRuns: MonitorGroupRun[]
  kpis: {
    tableCount: number
    checkCount: number
    enabledCheckCount: number
    executedCheckCount: number
    passedChecks: number
    anomalyChecks: number
    errorChecks: number
    observedChecks?: number
    suspectedChecks?: number
    healthRate: number | null
    totalAnomalies: number
    suspectedAnomalies?: number
    deltaAnomalies: number | null
    lastRunAt: string | null
  }
  byModule: {
    module: MonitorModule
    label: string
    checkCount: number
    executedCount: number
    passedCount: number
    anomalyCount: number
    errorCount: number
    observedCount?: number
    suspectedCount?: number
    totalAnomalies: number
    suspectedAnomalies?: number
  }[]
  tables: MonitorGroupTable[]
  trend: {
    runId: number
    startedAt: string
    scopeLabel: string
    totalChecks: number
    passedChecks: number
    failedChecks: number
    errorChecks: number
    totalAnomalies: number
  }[]
  runs: MonitorGroupRun[]
  createdAt: string
  updatedAt: string
}

export type AiReasoningEffort = 'none' | 'low' | 'high' | 'max'

export interface AiModelRatesPer1M {
  cacheHit: number
  cacheMiss: number
  output: number
}

export interface AiModelOption {
  id: string
  label: string
  displayName: string
  description: string
  pricingPer1M: {
    peak: AiModelRatesPer1M
    offPeak: AiModelRatesPer1M
  }
}

export interface AiDashboardModelsMeta {
  currentTier: 'peak' | 'off_peak'
  currentTierLabel: string
  defaultModel: string
  defaultReasoningEffort: AiReasoningEffort
  models: AiModelOption[]
  reasoningEfforts: {
    value: AiReasoningEffort
    label: string
    description: string
  }[]
}

export interface MonitorGroupDashboardCheckData {
  checkId: number
  name: string
  module: MonitorModule
  moduleLabel: string
  fieldName: string
  enabled: boolean
  status: 'pending' | 'passed' | 'anomaly' | 'error'
  totalRows: number
  anomalyRows: number
  anomalyRate: number
  deltaAnomalies: number | null
  executedAt: string | null
  error: string | null
  summary: Record<string, unknown>
  detailColumns: { key: string; label: string }[]
  detailRows: Record<string, unknown>[]
  detailTotalReturned: number
  detailTotalStored: number
  detailTruncated: boolean
}

export interface MonitorGroupDashboardTableData {
  groupTableId: number
  tableId: number
  datasetId: string
  datasetName: string
  description?: string
  dirPath: string
  primaryKeys: string[]
  tableFilterSql?: string
  groupFilterSql?: string
  effectiveFilterSql?: string
  enabled: boolean
  totalAnomalies: number
  modules: MonitorGroupTable['modules']
  fieldStats: Record<string, MonitorGroupFieldStat>
  checks: MonitorGroupDashboardCheckData[]
}

export interface MonitorGroupDashboardData {
  generatedAt: string
  detailLimit: number
  group: {
    id: number
    name: string
    description: string
    enabled: boolean
    effectiveEngine: MonitorEngine
  }
  kpis: MonitorGroupDetail['kpis']
  byModule: MonitorGroupDetail['byModule']
  trend: MonitorGroupDetail['trend']
  tables: MonitorGroupDashboardTableData[]
}

export interface AiDashboardSummary {
  id: number
  groupId: number
  name: string
  description: string
  status: 'draft' | 'saved'
  draftDirty: boolean
  currentVersionId: number | null
  latestVersionNo: number
  versionCount: number
  lastModel: string
  lastModelDisplayName: string
  lastReasoningEffort: AiReasoningEffort
  hasCode: boolean
  createdAt: string
  updatedAt: string
}

export interface AiDashboardVersion {
  id: number
  dashboardId: number
  versionNo: number
  note: string
  sourceMessageId: number | null
  model: string | null
  modelDisplayName: string | null
  reasoningEffort: AiReasoningEffort | null
  htmlLength: number
  cssLength: number
  jsLength: number
  createdAt: string
  html?: string
  css?: string
  js?: string
}

export interface AiDashboardMessage {
  id: number
  dashboardId: number
  role: 'user' | 'assistant'
  content: string
  reasoningContent: string | null
  model: string | null
  modelDisplayName: string | null
  reasoningEffort: AiReasoningEffort | null
  hasCodeSnapshot: boolean
  elapsedMs: number | null
  elapsedSeconds: number | null
  usage: AiTokenUsage | null
  pricing: AiPricingInfo | null
  aiLogId: number | null
  status: 'ok' | 'error'
  error: string | null
  createdAt: string
}

export interface AiDashboardDetail extends AiDashboardSummary {
  groupName: string
  currentVersionNo: number | null
  draftHtml: string
  draftCss: string
  draftJs: string
  versions: AiDashboardVersion[]
  messages: AiDashboardMessage[]
}

export interface AiDashboardGenerateResultMeta {
  model: string
  modelDisplayName: string
  reasoningEffort: AiReasoningEffort
  elapsedMs: number
  elapsedSeconds: number
  usage: AiTokenUsage
  pricing: AiPricingInfo
  logId: number
}

export type AiDashboardStreamEvent =
  | {
      event: 'status'
      data: {
        stage: 'preparing' | 'thinking' | 'generating' | 'parsing' | 'saving'
        message: string
        sections: { html: boolean; css: boolean; js: boolean }
      }
    }
  | { event: 'reasoning'; data: { delta: string } }
  | {
      event: 'progress'
      data: {
        contentChars: number
        reasoningChars: number
        sections: { html: boolean; css: boolean; js: boolean }
      }
    }
  | {
      event: 'done'
      data: {
        dashboard: AiDashboardDetail
        message: AiDashboardMessage | null
        result: AiDashboardGenerateResultMeta
      }
    }
  | {
      event: 'error'
      data: {
        code: string
        message: string
        dashboard?: AiDashboardDetail
      }
    }

export class ApiError extends Error {
  code: string
  status: number
  data: Record<string, unknown>
  constructor(status: number, data: Record<string, unknown>) {
    super(String(data.message ?? data.detail ?? `HTTP ${status}`))
    this.status = status
    this.code = String(data.code ?? 'HTTP_ERROR')
    this.data = data
  }
}

/** A call the user or the view cancelled. */
export const isAborted = (e: unknown) => e instanceof ApiError && e.code === 'ABORTED'

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** `HTTP 502`, or what went wrong before any HTTP answer. */
export function httpText(e: unknown) {
  if (!(e instanceof ApiError)) return '前端错误'
  if (e.code === 'NETWORK') return '无法连接后端'
  return e.status ? `HTTP ${e.status}` : e.code
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  // Read before the first await: the owner is only set while the caller starts the call.
  const owner = currentOwner()
  const settle = track(method, path, owner)
  try {
    let res: Response
    try {
      res = await fetch('/api' + path, {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: owner?.signal,
      })
    } catch (e) {
      if (owner?.signal?.aborted || (e instanceof DOMException && e.name === 'AbortError'))
        throw new ApiError(0, { code: 'ABORTED', message: '已取消' })
      throw new ApiError(0, { code: 'NETWORK', message: '无法连接后端服务，请确认后端已启动' })
    }
    let data
    try {
      data = await res.json()
    } catch (e) {
      if (owner?.signal?.aborted) throw e
      if (!res.ok) throw new ApiError(res.status, {})
      // A backend older than the frontend can answer unknown API paths with index.html.
      throw new ApiError(res.status, { code: 'BAD_RESPONSE', message: '后端接口不可用，请重启后端服务' })
    }
    if (!res.ok) throw new ApiError(res.status, data ?? {})
    settle?.('ok', res.status, null)
    if (isAsyncTriggerPath(method, path)) notifyAsyncTaskTriggered()
    return data as T
  } catch (e) {
    const err = e instanceof ApiError ? e
      : owner?.signal?.aborted ? new ApiError(0, { code: 'ABORTED', message: '已取消' })
      : new ApiError(0, { code: 'CLIENT', message: e instanceof Error ? e.message : String(e) })
    settle?.(err.code === 'ABORTED' ? 'aborted' : 'error', err.status || null, err.message)
    throw err
  }
}

const q = (params: Record<string, string>) => '?' + new URLSearchParams(params)

export const api = {
  config: () => call<RuntimeConfig>('GET', '/config'),
  activeTasks: () => call<ActiveTasksResponse>('GET', '/tasks/active'),
  formatSql: (sql: string) => call<{ sql: string }>('POST', '/sql/format', { sql }),
  authStatus: () => call<AuthStatus>('GET', '/auth/status'),
  login: () => call('POST', '/auth/login'),
  catalogInfo: () => call<{ count: number; syncedAt: string | null }>('GET', '/catalog'),
  sync: () => call<{ count: number; etlCount: number; syncedAt: string }>('POST', '/catalog/sync'),
  favorites: () => call<FavoriteRef[]>('GET', '/favorites'),
  setFavorite: (ref: FavoriteRef, value: boolean) => call(value ? 'PUT' : 'DELETE', `/favorites/${ref.kind}/${encodeURIComponent(ref.id)}`),
  tree: (dirId?: string, favoritesOnly = false) => call<TreeNode[]>('GET', '/catalog/tree' +
    q({ ...(dirId ? { dirId } : {}), ...(favoritesOnly ? { favoritesOnly: 'true' } : {}) })),
  search: (text: string, favoritesOnly = false) => call<DatasetHit[]>('GET', '/catalog/search' +
    q({ q: text, ...(favoritesOnly ? { favoritesOnly: 'true' } : {}) })),
  names: () => call<{ id: string; name: string }[]>('GET', '/catalog/names'),
  lookup: (name: string) => call<DatasetHit[]>('GET', '/catalog/lookup' + q({ name })),
  dataset: (id: string) => call<DatasetDetail>('GET', '/datasets/' + encodeURIComponent(id)),
  etl: (id: string) => call<EtlDetail>('GET', '/datasets/' + encodeURIComponent(id) + '/etl'),
  lineage: (id: string) => call<Lineage>('GET', '/datasets/' + encodeURIComponent(id) + '/lineage'),
  impact: (id: string, column: string) =>
    call<Impact>('GET', '/datasets/' + encodeURIComponent(id) + '/impact' + q({ column })),
  impactCheck: (id: string, column: string) =>
    call<ImpactCheck>('GET', '/datasets/' + encodeURIComponent(id) + '/impact-check' + q({ column })),
  atlas: (id: string) => call<Atlas>('GET', '/datasets/' + encodeURIComponent(id) + '/atlas'),
  fieldCards: (id: string, column: string) =>
    call<FieldCards>('GET', '/datasets/' + encodeURIComponent(id) + '/field-cards' + q({ column })),
  indexStatus: () => call<IndexStatus>('GET', '/lineage-index'),
  buildIndex: (full: boolean) => call<IndexStatus>('POST', '/lineage-index' + (full ? q({ full: 'true' }) : '')),
  downstream: (id: string) => call<Downstream>('GET', '/datasets/' + encodeURIComponent(id) + '/downstream'),
  columns: (ids: string[]) => call<Record<string, Column[]>>('POST', '/datasets/columns', { ids }),
  query: (sql: string, bindings: Record<string, string>, offset = 0, engine: QueryEngineOption = 'auto') =>
    call<QueryResult>('POST', '/query', { sql, bindings, offset, engine }),
  history: () => call<HistoryItem[]>('GET', '/history'),
  clearHistory: () => call('DELETE', '/history'),
  saved: () => call<SavedQuery[]>('GET', '/saved'),
  createSaved: (s: Omit<SavedQuery, 'id' | 'updatedAt'>) => call<SavedQuery>('POST', '/saved', s),
  updateSaved: (id: number, s: Omit<SavedQuery, 'id' | 'updatedAt'>) => call<SavedQuery>('PUT', `/saved/${id}`, s),
  patchSaved: (id: number, p: { name?: string; folderId?: number | null }) => call<SavedQuery>('PATCH', `/saved/${id}`, p),
  deleteSaved: (id: number) => call('DELETE', `/saved/${id}`),
  folders: () => call<SqlFolder[]>('GET', '/folders'),
  etlSql: () => call<EtlSqlStatus>('GET', '/etl-sql'),
  etlSqlFile: (flowId: string) => call<SavedQuery | null>('GET', `/etl-sql/${encodeURIComponent(flowId)}/file`),
  startEtlSql: (dirPrefix: string, force = false) => call<EtlSqlStatus>('POST', '/etl-sql', { dirPrefix, force }),
  createFolder: (name: string, parentId: number | null) => call<SqlFolder>('POST', '/folders', { name, parentId }),
  patchFolder: (id: number, p: { name?: string; parentId?: number | null }) => call<SqlFolder>('PATCH', `/folders/${id}`, p),
  deleteFolder: (id: number) => call<{ deletedFiles: number[] }>('DELETE', `/folders/${id}`),
  docs: () => call<DocMeta[]>('GET', '/docs'),
  doc: (id: number) => call<Doc>('GET', `/docs/${id}`),
  createDoc: (d: { title: string; content?: string; folderId: number | null }) => call<Doc>('POST', '/docs', d),
  patchDoc: (id: number, p: { title?: string; content?: string; folderId?: number | null }) => call<Doc>('PATCH', `/docs/${id}`, p),
  deleteDoc: (id: number) => call('DELETE', `/docs/${id}`),
  importFeishu: (url: string, folderId: number | null) => call<Doc>('POST', '/docs/import-feishu', { url, folderId }),
  syncDoc: (id: number) => call<Doc>('POST', `/docs/${id}/sync`),
  credentials: () => call<Credentials>('GET', '/credentials'),
  testFeishu: () => call<{ ok: boolean; message: string }>('POST', '/credentials/feishu/test'),
  saveDeepseek: (apiKey: string) => call<DeepseekCredentials>('PUT', '/credentials/deepseek', { apiKey }),
  testDeepseek: () => call<{ ok: boolean; message: string }>('POST', '/credentials/deepseek/test'),
  testDingtalk: () => call<{ ok: boolean; message: string }>('POST', '/credentials/dingtalk/test'),
  docFolders: () => call<DocFolder[]>('GET', '/doc-folders'),
  createDocFolder: (name: string, parentId: number | null) => call<DocFolder>('POST', '/doc-folders', { name, parentId }),
  patchDocFolder: (id: number, p: { name?: string; parentId?: number | null }) => call<DocFolder>('PATCH', `/doc-folders/${id}`, p),
  deleteDocFolder: (id: number) => call<{ deletedDocs: number[] }>('DELETE', `/doc-folders/${id}`),
  startExport: (dsId: string, name: string) => call<{ id: number }>('POST', '/exports/' + encodeURIComponent(dsId), { name }),
  exports: () => call<ExportJob[]>('GET', '/exports'),
  models: () => call<ModelState>('GET', '/models'),
  modelLineage: (datasetId: string) => call<ModelLineage>('GET', '/models/lineage?datasetId=' + encodeURIComponent(datasetId)),
  createModel: (m: ModelInput) => call<DataModel>('POST', '/models', m),
  updateModel: (id: string, m: ModelInput) => call<DataModel>('PUT', '/models/' + encodeURIComponent(id), m),
  deleteModel: (id: string) => call('DELETE', '/models/' + encodeURIComponent(id)),
  createCategory: (c: CategoryInput) => call<Category>('POST', '/model-categories', c),
  updateCategory: (id: string, c: CategoryInput) => call<Category>('PUT', '/model-categories/' + encodeURIComponent(id), c),
  deleteCategory: (id: string) => call('DELETE', '/model-categories/' + encodeURIComponent(id)),
  moveCategory: (id: string, delta: -1 | 1) =>
    call('POST', '/model-categories/' + encodeURIComponent(id) + '/move' + q({ delta: String(delta) })),
  // ---- data monitor ----
  monitorSettings: () => call<MonitorSettings>('GET', '/monitor/settings'),
  updateMonitorSettings: (p: Partial<MonitorSettings>) => call<MonitorSettings>('PUT', '/monitor/settings', p),
  monitorSparkStatus: () => call<MonitorSparkStatus>('GET', '/monitor/spark/status'),
  monitorDashboard: (params?: { tableId?: number | null; module?: MonitorModule | null }) => {
    const qs: Record<string, string> = {}
    if (params?.tableId) qs.tableId = String(params.tableId)
    if (params?.module) qs.module = params.module
    return call<MonitorDashboardData>('GET', '/monitor/dashboard' + (Object.keys(qs).length ? q(qs) : ''))
  },
  monitorTables: () => call<MonitorTable[]>('GET', '/monitor/tables'),
  createMonitorTable: (b: { datasetId: string; primaryKeys: string[]; ignoreBlankRows?: boolean; filterSql?: string; description?: string }) =>
    call<MonitorTable>('POST', '/monitor/tables', b),
  updateMonitorTable: (id: number, b: { primaryKeys?: string[]; ignoreBlankRows?: boolean; filterSql?: string; description?: string }) =>
    call<MonitorTable>('PUT', `/monitor/tables/${id}`, b),
  deleteMonitorTable: (id: number, force = false) =>
    call<{ ok: boolean }>('DELETE', `/monitor/tables/${id}` + (force ? '?force=true' : '')),
  refreshMonitorTableSchema: (id: number) => call<MonitorTable>('POST', `/monitor/tables/${id}/refresh-schema`),
  syncMonitorTableSnapshot: (id: number, force = true) =>
    call<{ table: MonitorTable; snapshot: Record<string, unknown> }>('POST', `/monitor/tables/${id}/sync-snapshot?force=${force}`),
  sampleMonitorValues: (
    tableId: number,
    field: string,
    limit = 200,
    engine?: MonitorEngine | null,
    groupTableId?: number | null,
  ) =>
    call<{ value: string; count: number }[]>(
      'GET',
      `/monitor/tables/${tableId}/sample-values`
        + q({
          field,
          limit: String(limit),
          ...(engine ? { engine } : {}),
          ...(groupTableId != null ? { groupTableId: String(groupTableId) } : {}),
        }),
    ),
  monitorStandardPks: () => call<MonitorStandardPk[]>('GET', '/monitor/standard-pks'),
  probeMonitorStandardPkSql: (b: {
    customSql: string
    engineOverride?: MonitorEngine | null
    forceRefresh?: boolean
  }) => call<MonitorStandardPkProbeResult>('POST', '/monitor/standard-pks/probe-sql', b),
  validateMonitorStandardPk: (b: {
    sourceMode?: 'table' | 'sql'
    datasetId?: string
    customSql?: string
    primaryKeys: string[]
    ignoreBlankRows?: boolean
    strictUnique?: boolean
    filterSql?: string
    engineOverride?: MonitorEngine | null
    forceRefresh?: boolean
  }) => call<MonitorStandardPkValidation>('POST', '/monitor/standard-pks/validate', b),
  createMonitorStandardPk: (b: {
    name?: string
    sourceMode?: 'table' | 'sql'
    datasetId?: string
    customSql?: string
    primaryKeys: string[]
    ignoreBlankRows?: boolean
    strictUnique?: boolean
    filterSql?: string
    engineOverride?: MonitorEngine | null
    description?: string
    forceRefresh?: boolean
  }) => call<MonitorStandardPk>('POST', '/monitor/standard-pks', b),
  updateMonitorStandardPk: (
    id: number,
    b: {
      name?: string
      sourceMode?: 'table' | 'sql'
      customSql?: string
      primaryKeys?: string[]
      ignoreBlankRows?: boolean
      strictUnique?: boolean
      filterSql?: string
      engineOverride?: MonitorEngine | null
      description?: string
      forceRefresh?: boolean
    },
  ) => call<MonitorStandardPk>('PUT', `/monitor/standard-pks/${id}`, b),
  deleteMonitorStandardPk: (id: number) => call<{ ok: boolean }>('DELETE', `/monitor/standard-pks/${id}`),
  revalidateMonitorStandardPk: (id: number, forceRefresh = false) =>
    call<{ standardPk: MonitorStandardPk; validation: MonitorStandardPkValidation }>(
      'POST',
      `/monitor/standard-pks/${id}/validate?forceRefresh=${forceRefresh}`,
    ),
  refreshMonitorStandardPkSchema: (id: number) =>
    call<MonitorStandardPk>('POST', `/monitor/standard-pks/${id}/refresh-schema`),
  syncMonitorStandardPkSnapshot: (id: number, force = true) =>
    call<{ standardPk: MonitorStandardPk; snapshot: Record<string, unknown> }>(
      'POST',
      `/monitor/standard-pks/${id}/sync-snapshot?force=${force}`,
    ),
  monitorSpecialChars: () => call<MonitorSpecialChar[]>('GET', '/monitor/special-chars'),
  createMonitorSpecialChar: (b: Partial<MonitorSpecialChar> & { name: string; charValue: string }) =>
    call<MonitorSpecialChar>('POST', '/monitor/special-chars', b),
  updateMonitorSpecialChar: (id: number, b: Partial<MonitorSpecialChar>) =>
    call<MonitorSpecialChar>('PUT', `/monitor/special-chars/${id}`, b),
  deleteMonitorSpecialChar: (id: number) => call<{ ok: boolean }>('DELETE', `/monitor/special-chars/${id}`),
  resetMonitorSpecialChars: () => call<MonitorSpecialChar[]>('POST', '/monitor/special-chars/reset-defaults'),
  monitorRules: (params?: { module?: MonitorModule; tableId?: number }) => {
    const qs: Record<string, string> = {}
    if (params?.module) qs.module = params.module
    if (params?.tableId) qs.tableId = String(params.tableId)
    return call<MonitorRule[]>('GET', '/monitor/rules' + (Object.keys(qs).length ? q(qs) : ''))
  },
  createMonitorRule: (b: { module: MonitorModule; name?: string; tableId: number; enabled?: boolean; engineOverride?: MonitorEngine | null; anomalyKind?: MonitorAnomalyKind; config: Record<string, unknown>; description?: string }) =>
    call<MonitorRule>('POST', '/monitor/rules', b),
  updateMonitorRule: (id: number, b: Partial<{ module: MonitorModule; name: string; tableId: number; enabled: boolean; engineOverride: MonitorEngine | null; anomalyKind: MonitorAnomalyKind; config: Record<string, unknown>; description: string }>) =>
    call<MonitorRule>('PUT', `/monitor/rules/${id}`, b),
  deleteMonitorRule: (id: number) => call<{ ok: boolean }>('DELETE', `/monitor/rules/${id}`),
  previewMonitorSql: (b: { module: MonitorModule; tableId: number; engineOverride?: MonitorEngine | null; config: Record<string, unknown> }) =>
    call<MonitorSqlPreview>('POST', '/monitor/rules/preview-sql', b),
  probeMonitorCustomSql: (b: {
    tableId: number
    groupTableId?: number | null
    customSql: string
    passCondition?: string
    tableBindings?: Record<string, string>
    engineOverride?: MonitorEngine | null
    forceRefresh?: boolean
  }) => call<MonitorCustomSqlProbeResult>('POST', '/monitor/custom-sql/probe', b),
  testMonitorCustomSql: (b: {
    tableId: number
    groupTableId?: number | null
    customSql: string
    passCondition: string
    failOnEmpty?: boolean
    tableBindings?: Record<string, string>
    engineOverride?: MonitorEngine | null
    forceRefresh?: boolean
    sampleLimit?: number
  }) => call<MonitorCustomSqlTestResult>('POST', '/monitor/custom-sql/test', b),
  validateMonitorFilter: (filterSql: string, label?: string) =>
    call<{ valid: boolean; normalized?: string; strippedLeadingAnd?: boolean; error?: string }>('POST', '/monitor/validate-filter', { filterSql, label }),
  generateMonitorRegex: (b: AiRegexGenerateRequest) =>
    call<AiRegexGenerateResponse>('POST', '/monitor/content-logic/generate-regex', b),
  monitorRuleHistory: (ruleId: number, limit = 30) =>
    call<MonitorRuleHistoryItem[]>('GET', `/monitor/rules/${ruleId}/history` + q({ limit: String(limit) })),
  monitorSchedules: () => call<MonitorSchedule[]>('GET', '/monitor/schedules'),
  createMonitorSchedule: (b: Omit<MonitorSchedule, 'id' | 'lastRunAt' | 'nextRunAt' | 'createdAt' | 'updatedAt'>) =>
    call<MonitorSchedule>('POST', '/monitor/schedules', b),
  updateMonitorSchedule: (id: number, b: Partial<Omit<MonitorSchedule, 'id' | 'lastRunAt' | 'nextRunAt' | 'createdAt' | 'updatedAt'>>) =>
    call<MonitorSchedule>('PUT', `/monitor/schedules/${id}`, b),
  deleteMonitorSchedule: (id: number) => call<{ ok: boolean }>('DELETE', `/monitor/schedules/${id}`),
  runMonitorSchedule: (id: number) =>
    call<(MonitorRun | MonitorGroupRun) & { runKind?: 'rule' | 'group'; groupRuns?: MonitorGroupRun[] }>('POST', `/monitor/schedules/${id}/run`),
  startMonitorRun: (b: { ruleIds?: number[]; module?: MonitorModule; tableId?: number; forceRefresh?: boolean }) =>
    call<MonitorRun>('POST', '/monitor/runs', b),
  monitorRuns: (limit = 50) => call<MonitorRun[]>('GET', '/monitor/runs' + q({ limit: String(limit) })),
  monitorRun: (id: number) => call<MonitorRun>('GET', `/monitor/runs/${id}`),
  monitorResult: (id: number) => call<MonitorResultDetail>('GET', `/monitor/results/${id}`),
  // ---- monitor groups (监控组) ----
  monitorGroups: () => call<MonitorGroupSummary[]>('GET', '/monitor/groups'),
  monitorGroup: (id: number) => call<MonitorGroupDetail>('GET', `/monitor/groups/${id}`),
  createMonitorGroup: (b: { name: string; description?: string; enabled?: boolean; engineOverride?: MonitorEngine | null }) =>
    call<MonitorGroupDetail>('POST', '/monitor/groups', b),
  updateMonitorGroup: (id: number, b: Partial<{ name: string; description: string; enabled: boolean; engineOverride: MonitorEngine | null }>) =>
    call<MonitorGroupDetail>('PUT', `/monitor/groups/${id}`, b),
  deleteMonitorGroup: (id: number) => call<{ ok: boolean }>('DELETE', `/monitor/groups/${id}`),
  addMonitorGroupTable: (
    groupId: number,
    b: {
      tableId?: number
      datasetId?: string
      primaryKeys?: string[]
      ignoreBlankRows?: boolean
      filterSql?: string
      groupFilterSql?: string
      description?: string
      enabled?: boolean
      engineOverride?: MonitorEngine | null
    },
  ) => call<MonitorGroupDetail>('POST', `/monitor/groups/${groupId}/tables`, b),
  updateMonitorGroupTable: (
    groupId: number,
    groupTableId: number,
    b: Partial<{ enabled: boolean; engineOverride: MonitorEngine | null; sortOrder: number; filterSql: string }>,
  ) => call<MonitorGroupDetail>('PUT', `/monitor/groups/${groupId}/tables/${groupTableId}`, b),
  removeMonitorGroupTable: (groupId: number, groupTableId: number) =>
    call<MonitorGroupDetail>('DELETE', `/monitor/groups/${groupId}/tables/${groupTableId}`),
  saveMonitorGroupBatchFields: (
    groupId: number,
    groupTableId: number,
    b: {
      formatSpec?: { selectedFields?: string[]; definiteFields?: string[]; suspectedFields?: string[]; charCodes?: string[]; engineOverride?: MonitorEngine | null }
      missingValue?: { selectedFields?: string[]; definiteFields?: string[]; suspectedFields?: string[]; cleanWhitespace?: boolean; engineOverride?: MonitorEngine | null }
    },
  ) => call<MonitorGroupDetail>('PUT', `/monitor/groups/${groupId}/tables/${groupTableId}/batch-fields`, b),
  saveMonitorGroupTableMatrix: (
    groupId: number,
    groupTableId: number,
    b: {
      primaryKeyCheck?: Record<string, unknown> | null
      invalidCodeChecks?: Record<string, unknown>[]
      formatSpec?: Record<string, unknown> | null
      missingValue?: Record<string, unknown> | null
      contentLogicChecks?: Record<string, unknown>[]
      multiSourceDiffChecks?: Record<string, unknown>[]
      customSqlChecks?: Record<string, unknown>[]
    },
  ) => call<MonitorGroupDetail>('PUT', `/monitor/groups/${groupId}/tables/${groupTableId}/matrix`, b),
  createMonitorGroupCheck: (
    groupId: number,
    groupTableId: number,
    b: {
      module: MonitorModule
      name?: string
      fieldName?: string
      enabled?: boolean
      engineOverride?: MonitorEngine | null
      anomalyKind?: MonitorAnomalyKind
      config: Record<string, unknown>
      description?: string
    },
  ) => call<MonitorGroupDetail>('POST', `/monitor/groups/${groupId}/tables/${groupTableId}/checks`, b),
  updateMonitorGroupCheck: (
    checkId: number,
    b: Partial<{
      name: string
      fieldName: string
      enabled: boolean
      engineOverride: MonitorEngine | null
      anomalyKind: MonitorAnomalyKind
      config: Record<string, unknown>
      description: string
    }>,
  ) => call<MonitorGroupDetail>('PUT', `/monitor/group-checks/${checkId}`, b),
  deleteMonitorGroupCheck: (checkId: number) => call<MonitorGroupDetail>('DELETE', `/monitor/group-checks/${checkId}`),
  previewMonitorGroupSql: (b: {
    groupId: number
    groupTableId: number
    module: MonitorModule
    engineOverride?: MonitorEngine | null
    config: Record<string, unknown>
  }) => call<MonitorSqlPreview>('POST', '/monitor/groups/preview-sql', b),
  startMonitorGroupRun: (
    groupId: number,
    b: { checkIds?: number[]; groupTableId?: number; forceRefresh?: boolean } = {},
  ) => call<MonitorGroupRun>('POST', `/monitor/groups/${groupId}/runs`, b),
  monitorGroupRuns: (params?: { groupId?: number; limit?: number }) => {
    const qs: Record<string, string> = {}
    if (params?.groupId) qs.groupId = String(params.groupId)
    if (params?.limit) qs.limit = String(params.limit)
    return call<MonitorGroupRun[]>('GET', '/monitor/group-runs' + (Object.keys(qs).length ? q(qs) : ''))
  },
  monitorGroupRun: (runId: number) => call<MonitorGroupRun>('GET', `/monitor/group-runs/${runId}`),
  monitorGroupCheckHistory: (checkId: number, limit = 30) =>
    call<MonitorRuleHistoryItem[]>('GET', `/monitor/group-checks/${checkId}/history` + q({ limit: String(limit) })),
  monitorGroupResult: (resultId: number) => call<MonitorGroupResultDetail>('GET', `/monitor/group-results/${resultId}`),
  exportMonitorGroupOverviewHtml: async (
    groupId: number,
    detailLimit = 500,
    includeHistory = true,
  ): Promise<{ blob: Blob; filename: string }> => {
    const res = await fetch(
      `/api/monitor/groups/${groupId}/export-html` +
        q({ detailLimit: String(detailLimit), includeHistory: includeHistory ? 'true' : 'false' }),
    )
    if (!res.ok) {
      let msg = `导出 HTML 失败（HTTP ${res.status}）`
      try {
        const body = await res.json()
        const detail = body?.detail
        if (typeof detail === 'string') msg = detail
        else if (detail?.message) msg = String(detail.message)
      } catch {
        // ignore JSON parse failure
      }
      throw new Error(msg)
    }
    const cd = res.headers.get('Content-Disposition') || ''
    let filename = `monitor_group_${groupId}_overview.html`
    const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(cd)
    if (utf8Match?.[1]) {
      try {
        filename = decodeURIComponent(utf8Match[1].trim())
      } catch {
        filename = utf8Match[1].trim()
      }
    } else {
      const asciiMatch = /filename="([^"]+)"/i.exec(cd)
      if (asciiMatch?.[1]) filename = asciiMatch[1]
    }
    const blob = await res.blob()
    return { blob, filename }
  },
  // ---- monitor group AI dashboards ----
  aiDashboardModels: () => call<AiDashboardModelsMeta>('GET', '/monitor/ai-dashboard/models'),
  monitorGroupAiDashboardData: (groupId: number, detailLimit = 500) =>
    call<MonitorGroupDashboardData>('GET', `/monitor/groups/${groupId}/ai-dashboard-data` + q({ detailLimit: String(detailLimit) })),
  monitorGroupAiDashboards: (groupId: number) =>
    call<AiDashboardSummary[]>('GET', `/monitor/groups/${groupId}/ai-dashboards`),
  createMonitorGroupAiDashboard: (
    groupId: number,
    b: { name?: string; description?: string; model?: string; reasoningEffort?: AiReasoningEffort } = {},
  ) => call<AiDashboardDetail>('POST', `/monitor/groups/${groupId}/ai-dashboards`, b),
  monitorAiDashboard: (dashboardId: number) =>
    call<AiDashboardDetail>('GET', `/monitor/ai-dashboards/${dashboardId}`),
  updateMonitorAiDashboard: (
    dashboardId: number,
    b: Partial<{
      name: string
      description: string
      draftHtml: string
      draftCss: string
      draftJs: string
      lastModel: string
      lastReasoningEffort: AiReasoningEffort
    }>,
  ) => call<AiDashboardDetail>('PATCH', `/monitor/ai-dashboards/${dashboardId}`, b),
  deleteMonitorAiDashboard: (dashboardId: number) =>
    call<{ ok: boolean }>('DELETE', `/monitor/ai-dashboards/${dashboardId}`),
  saveMonitorAiDashboardVersion: (
    dashboardId: number,
    b: { name?: string; note?: string; html?: string; css?: string; js?: string },
  ) => call<AiDashboardDetail>('POST', `/monitor/ai-dashboards/${dashboardId}/versions`, b),
  monitorAiDashboardVersion: (dashboardId: number, versionId: number) =>
    call<AiDashboardVersion>('GET', `/monitor/ai-dashboards/${dashboardId}/versions/${versionId}`),
  restoreMonitorAiDashboardVersion: (dashboardId: number, versionId: number) =>
    call<AiDashboardDetail>('POST', `/monitor/ai-dashboards/${dashboardId}/versions/${versionId}/restore`),
  restoreMonitorAiDashboardMessage: (dashboardId: number, messageId: number) =>
    call<AiDashboardDetail>('POST', `/monitor/ai-dashboards/${dashboardId}/messages/${messageId}/restore`),
  // ---- common tables (常用表管理) ----
  commonTables: () => call<CommonTablesOverview>('GET', '/common-tables'),
  createCommonTables: (b: {
    datasetId?: string
    datasetIds?: string[]
    enabled?: boolean
    triggerType?: 'daily_times' | 'interval'
    dailyTimes?: string[]
    intervalMinutes?: number | null
    syncNow?: boolean
  }) =>
    call<{ created: CommonTableItem[]; skipped: { datasetId: string; datasetName: string; reason: string }[] }>(
      'POST',
      '/common-tables',
      b,
    ),
  updateCommonTable: (
    tableId: number,
    b: Partial<{
      enabled: boolean
      triggerType: 'daily_times' | 'interval'
      dailyTimes: string[]
      intervalMinutes: number | null
    }>,
  ) => call<CommonTableItem>('PUT', `/common-tables/${tableId}`, b),
  deleteCommonTable: (tableId: number, dropSnapshot = false) =>
    call<{ ok: boolean }>('DELETE', `/common-tables/${tableId}` + (dropSnapshot ? '?dropSnapshot=true' : '')),
  syncCommonTable: (tableId: number, forceRefresh = false) =>
    call<{ started: boolean; alreadyRunning: boolean; table: CommonTableItem }>(
      'POST',
      `/common-tables/${tableId}/sync`,
      { forceRefresh },
    ),
  syncAllCommonTables: (b: { forceRefresh?: boolean; onlyDue?: boolean } = {}) =>
    call<{ startedIds: number[]; alreadyRunningIds: number[]; total: number }>('POST', '/common-tables/sync-all', b),
  updateCommonTableSettings: (b: Partial<CommonTableSettings>) =>
    call<CommonTableSettings>('PUT', '/common-tables/settings', b),
  commonTableLogs: (limit = 80, tableId?: number) =>
    call<CommonTableSyncLog[]>(
      'GET',
      '/common-tables/logs' + q({ limit: String(limit), ...(tableId != null ? { tableId: String(tableId) } : {}) }),
    ),
  // ---- performance analysis (性能分析) ----
  perfOverview: () => call<PerfOverview>('GET', '/perf/overview'),
  perfRankings: (days = 7, refresh = false) =>
    call<PerfUnifiedRankingsResponse>('GET', `/perf/rankings?days=${days}${refresh ? '&refresh=true' : ''}`),
  perfOwnerSyncStatus: () => call<PerfOwnerSyncStatus>('GET', '/perf/owners/status'),
  perfOwnerSyncStart: (b: { forceDingtalk?: boolean } = {}) =>
    call<PerfOwnerSyncStatus>('POST', '/perf/owners/sync', b),
  perfOwnersList: () => call<PerfOwnerDirectoryResponse>('GET', '/perf/owners'),
  perfOwnersDingtalkSearch: (query: string) =>
    call<{ items: PerfOwnerCandidate[]; error: string | null }>(
      'GET',
      '/perf/owners/dingtalk-search' + q({ q: query }),
    ),
  perfOwnerUpdate: (
    ownerKey: string,
    b: {
      mode: 'dingtalk' | 'custom' | 'reset'
      dingUserId?: string | null
      displayName?: string | null
      deptPath?: string | null
      title?: string | null
      manualNote?: string
    },
  ) => call<PerfOwnerInfo>('PUT', `/perf/owners/${encodeURIComponent(ownerKey)}`, b),
  perfTaskError: (taskId: string, params: { flowId?: string; status?: string; refresh?: boolean } = {}) =>
    call<PerfTaskErrorDetail>(
      'GET',
      `/perf/tasks/${encodeURIComponent(taskId)}/error` +
        q({
          ...(params.flowId ? { flowId: params.flowId } : {}),
          ...(params.status ? { status: params.status } : {}),
          ...(params.refresh ? { refresh: 'true' } : {}),
        }),
    ),
  perfEtlDownstream: (flowId: string, refresh = false) =>
    call<PerfDownstreamInfo>(
      'GET',
      `/perf/etls/${encodeURIComponent(flowId)}/downstream${refresh ? '?refresh=true' : ''}`,
    ),
  perfWritebackSync: () => call<PerfWritebackSyncStatus>('POST', '/perf/writeback/sync'),
  perfEtlAuditHistory: (flowId: string, refresh = false) =>
    call<PerfAuditHistory>(
      'GET',
      `/perf/etls/${encodeURIComponent(flowId)}/audit-history${refresh ? '?refresh=true' : ''}`,
    ),
  perfDownstreamBatchStatus: () => call<PerfDownstreamBatchStatus>('GET', '/perf/downstream/batch'),
  perfDownstreamBatchStart: (b: { flowIds?: string[]; days?: number; limit?: number; forceRefresh?: boolean } = {}) =>
    call<PerfDownstreamBatchStatus>('POST', '/perf/downstream/batch', b),
  perfLeaderboard: (days = 7, refresh = false) =>
    call<PerfLeaderboardResponse>('GET', `/perf/leaderboard?days=${days}${refresh ? '&refresh=true' : ''}`),
  perfQuickAuditList: (params: { dirPrefix?: string; filter?: 'all' | 'high_risk' | 'poor'; q?: string } = {}) =>
    call<PerfQuickAuditResponse>(
      'GET',
      '/perf/quick-audit' +
        q({
          ...(params.dirPrefix ? { dirPrefix: params.dirPrefix } : {}),
          ...(params.filter && params.filter !== 'all' ? { filter: params.filter } : {}),
          ...(params.q ? { q: params.q } : {}),
        }),
    ),
  perfQuickAuditStart: (b: { dirPrefix?: string } = {}) =>
    call<PerfQuickAuditStatus>('POST', '/perf/quick-audit', b),
  perfBatchExplainStatus: () => call<PerfBatchExplainStatus>('GET', '/perf/batch-explain'),
  perfBatchExplainStart: (flowIds: string[]) =>
    call<PerfBatchExplainStatus>('POST', '/perf/batch-explain', { flowIds }),
  perfSyncStatus: () => call<PerfSyncStatus>('GET', '/perf/sync'),
  perfStartSync: (b: { dirPrefix?: string; force?: boolean } = {}) =>
    call<PerfSyncStatus>('POST', '/perf/sync', b),
  perfEtls: (params: { q?: string; filter?: 'all' | 'synced' | 'analyzed' | 'high_risk' } = {}) =>
    call<PerfEtlListResponse>(
      'GET',
      '/perf/etls' + q({ ...(params.q ? { q: params.q } : {}), ...(params.filter ? { filter: params.filter } : {}) }),
    ),
  perfEtlDetail: (flowId: string, refresh = false) =>
    call<PerfEtlDetail>('GET', `/perf/etls/${encodeURIComponent(flowId)}` + (refresh ? '?refresh=true' : '')),
  perfOnlineHistory: (flowId: string, days = 14, refresh = false) =>
    call<PerfOnlineHistory>(
      'GET',
      `/perf/etls/${encodeURIComponent(flowId)}/online-history?days=${days}${refresh ? '&refresh=true' : ''}`,
    ),
  perfPrepareInput: (
    dsId: string,
    b: { mode: 'full' | 'sample'; sampleLimit?: number; filterSql?: string; forceRefresh?: boolean },
  ) => call<PerfPrepareInputResult>('POST', `/perf/inputs/${encodeURIComponent(dsId)}/prepare`, b),
  perfRuns: (flowId?: string, limit = 30) =>
    call<PerfRunSummary[]>(
      'GET',
      '/perf/runs' + q({ limit: String(limit), ...(flowId ? { flowId } : {}) }),
    ),
  perfStartRun: (b: {
    flowId: string
    mode: 'explain' | 'profile'
    includeOnlineHistory?: boolean
    outputId?: string | null
  }) => call<PerfRunDetail>('POST', '/perf/runs', b),
  perfRunDetail: (runId: number) => call<PerfRunDetail>('GET', `/perf/runs/${runId}`),
  perfRunProbes: (runId: number, b: { probeIds?: string[]; forceRefresh?: boolean } = {}) =>
    call<PerfRunDetail>('POST', `/perf/runs/${runId}/probes`, b),
  perfDeleteRun: (runId: number) => call<{ ok: boolean }>('DELETE', `/perf/runs/${runId}`),
}

/** Stream SSE generation / modification events for an AI monitor group dashboard. */
export async function streamGenerateAiDashboard(
  dashboardId: number,
  body: {
    prompt: string
    model: string
    reasoningEffort: AiReasoningEffort
    currentHtml?: string
    currentCss?: string
    currentJs?: string
  },
  opts: {
    signal?: AbortSignal
    onEvent: (evt: AiDashboardStreamEvent) => void
  },
): Promise<void> {
  const owner = currentOwner()
  const settle = track('POST', `/monitor/ai-dashboards/${dashboardId}/generate`, owner)
  const signal = opts.signal ?? owner?.signal
  try {
    let res: Response
    try {
      res = await fetch(`/api/monitor/ai-dashboards/${dashboardId}/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify(body),
        signal,
      })
    } catch (e) {
      if (signal?.aborted || (e instanceof DOMException && e.name === 'AbortError')) {
        throw new ApiError(0, { code: 'ABORTED', message: '已取消生成' })
      }
      throw new ApiError(0, { code: 'NETWORK', message: '无法连接后端服务，请确认后端已启动' })
    }

    if (!res.ok) {
      let data: Record<string, unknown> = {}
      try {
        data = await res.json()
      } catch {
        // fallback empty
      }
      throw new ApiError(res.status, data)
    }

    const reader = res.body?.getReader()
    if (!reader) {
      throw new ApiError(502, { code: 'BAD_STREAM', message: '浏览器不支持流式响应读取' })
    }

    const decoder = new TextDecoder('utf-8')
    let buffer = ''
    let streamErrored = false

    const dispatchBlock = (rawBlock: string) => {
      const lines = rawBlock.split(/\r?\n/)
      let eventName = 'message'
      const dataLines: string[] = []
      for (const line of lines) {
        if (!line || line.startsWith(':')) continue
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim()
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart())
        }
      }
      if (dataLines.length === 0) return
      const rawData = dataLines.join('\n')
      let parsed: unknown
      try {
        parsed = JSON.parse(rawData)
      } catch {
        return
      }
      if (eventName === 'error') streamErrored = true
      opts.onEvent({ event: eventName, data: parsed } as AiDashboardStreamEvent)
    }

    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const blocks = buffer.split(/\r?\n\r?\n/)
      buffer = blocks.pop() ?? ''
      for (const blk of blocks) {
        if (blk.trim()) dispatchBlock(blk)
      }
    }
    buffer += decoder.decode()
    if (buffer.trim()) dispatchBlock(buffer)

    settle?.(streamErrored ? 'error' : 'ok', res.status, streamErrored ? 'AI 生成失败' : null)
  } catch (e) {
    const err = e instanceof ApiError
      ? e
      : signal?.aborted || (e instanceof DOMException && e.name === 'AbortError')
        ? new ApiError(0, { code: 'ABORTED', message: '已取消生成' })
        : new ApiError(0, { code: 'CLIENT', message: e instanceof Error ? e.message : String(e) })
    settle?.(err.code === 'ABORTED' ? 'aborted' : 'error', err.status || null, err.message)
    throw err
  }
}

const quoteIdent = (name: string) => '`' + name.replace(/`/g, '``') + '`'

/** Quote a dataset or column name for Spark SQL when it is not a plain identifier. */
export function ident(name: string) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : quoteIdent(name)
}

/** A SELECT that lists every column explicitly. */
export function selectSql(d: { name: string; columns: Column[] }, limit?: number) {
  const cols = d.columns.map((c, i) => (i === 0 ? ' ' : ',') + ident(c.name)).join('\n') || ' *'
  return `SELECT\n${cols}\nFROM ${ident(d.name)}` + (limit ? `\nLIMIT ${limit}` : '') + '\n;'
}

export function uniqueProbeSql(dataset: string, fields: string[]) {
  const names = new Set(fields.map(name => name.toLowerCase()))
  let alias = 'c'
  for (let i = 1; names.has(alias); i++) alias = `c_${i}`
  const group = fields.map(quoteIdent).join('\n,')
  return `SELECT\n ${group}\n,COUNT(1) AS ${alias}\nFROM ${quoteIdent(dataset)}\nGROUP BY\n ${group}\nORDER BY ${alias} DESC\n,${group}\n;`
}
