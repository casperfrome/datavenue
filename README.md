# datavenue

个人本机观远 BI 数据开发、数据监控与 Spark 性能分析工作台。基于 FastAPI + SQLite + 本机 Spark + Vite/React 构建，观远操作权限等同于本机 `~/.guandata-credentials.json` 中的 `uIdToken`。

## 环境与启动

### 运行前置
- **Python ≥ 3.13**：直接使用本机全局 Python 环境，不再使用项目内虚拟环境。
- **Node.js / npm**：用于前端依赖安装、开发与构建。
- **环境配置**：复制 `.env.example` 为 `.env`，将 `DATAVENUE_GUAN_BASE_URL` 设为你的观远 BI 站点地址（默认占位 `https://guandata.example.com`），按需配置 `DATAVENUE_SPARK_UI_URL`（默认 `http://127.0.0.1:4040`）。
- **观远凭证**：`~/.guandata-credentials.json`（过期时可在页面内触发 `guandata-inspect` 钉钉扫码登录）。
- **本机 Spark（可选，用于数据监控本地快照、常用表本地同步与性能分析）**：`~/.local/bin/spark-local`，性能分析采集默认读取本机 Spark UI `http://127.0.0.1:4040`。
- **飞书 / DeepSeek 凭证（可选）**：用于「文档」飞书导入重同步与「数据监控」AI 正则/AI 看板生成，可在「凭证管理」页面查看或配置。
- **本机钉钉 CLI `dws`（可选）**：用于「性能分析」自动解析观远 ETL 责任人所在钉钉部门与岗位（可通过 `.env` 中 `DATAVENUE_DWS_BIN` 指定路径，默认从 `PATH` 或 `~/.local/bin/dws` 发现）；未安装或未登录时自动降级为仅展示观远责任人。

### 安装与启动

```bash
cp .env.example .env                     # 填入你的观远站点地址 DATAVENUE_GUAN_BASE_URL
pip install -r requirements.txt          # 开发与测试用 requirements-dev.txt
cd frontend && npm install && npm run build && cd ..
python3 -m uvicorn backend.app.main:app --host 127.0.0.1 --port 8765
```

浏览器打开 http://127.0.0.1:8765 （OpenAPI 文档位于 `/api/swagger`）。服务仅监听本机，不要对外暴露。

前端开发模式另开终端执行 `cd frontend && npm run dev`（监听 `5173`，自动将 `/api` 代理到 `8765`）。

---

## 核心模块、路由与子模块路径

### 一级页面总览

| 模块 | 路由 | 定位与持久化 | 前端入口 |
| --- | --- | --- | --- |
| 数据开发 | `/` | 真实后端（SQLite + 观远 API + 本机 Spark） | `frontend/src/App.tsx` |
| 指标管理 | `/metrics` | 前端示例数据（服装 MD 场景，SQL 改写存 `localStorage`） | `frontend/src/components/metrics/MetricsPage.tsx` |
| Ontology | `/ontology` | 前端示例数据（知识图谱/主数据/模拟接口，内存态） | `frontend/src/components/ontology/OntologyPage.tsx` |
| 文档 | `/docs` | 真实后端（SQLite + 飞书文档导入重同步） | `frontend/src/components/docs/DocsPage.tsx` |
| 凭证管理 | `/credentials` | 真实后端（观远/飞书/DeepSeek/钉钉 `dws` 状态与连通性测试） | `frontend/src/components/credentials/CredentialsPage.tsx` |
| 数据监控 | `/monitor` | 真实后端（SQLite + 本机 Spark / 观远双通道 + 定时调度 + AI 看板） | `frontend/src/components/monitor/MonitorPage.tsx` |
| 常用表管理 | `/common-tables` | 真实后端（观远数据集本地 Spark 快照与定时/补更同步） | `frontend/src/components/commonTables/CommonTablesPage.tsx` |
| 性能分析 | `/performance` | 真实后端（统一主榜含责任人/钉钉部门筛选 + 24h 高峰 + 报错指纹库 + 防误判治理四象限 + 单页三层漏斗 + 探针与 Spark UI 实跑） | `frontend/src/components/performance/PerformancePage.tsx` |

> 独立详情路由：单条监控规则看板 `/monitor/rules/:ruleId`、监控组 AI 原生 HTML 看板 `/monitor/groups/:groupId/ai-dashboards/:dashboardId`（或 `new`）。

---

### 1. 数据开发（`/`）

- **SQL 工作台与结果处理**：SQL 直接写数据集名作表名（后端按本地目录解析为数据集 ID，同名弹窗选择）；支持 `⌘/Ctrl + Enter` 执行、`⌘/Ctrl + S` 保存 SQL 文件、SQL 格式化（`Shift + Alt/Option + F`）、字段星号展开、结果列筛选、翻页加载与全量导出（`data/exports/`）、观远 ETL 自动转 SQL 文件。
  - 前端：`frontend/src/App.tsx`、`frontend/src/completion.ts`、`frontend/src/sqlStar.ts`、`frontend/src/starExpand.ts`、`frontend/src/resultFilter.ts`、`frontend/src/components/BottomPanel.tsx`、`frontend/src/components/ColumnFilterPopover.tsx`、`frontend/src/components/SqlFiles.tsx`、`frontend/src/components/TabContextMenu.tsx`
  - 后端：`backend/app/services/query.py`、`backend/app/services/resolver.py`、`backend/app/services/sql_format.py`、`backend/app/services/exports.py`、`backend/app/services/etl_sql.py`
- **目录、数据集与血缘分析**：同步观远目录与字段索引，查看数据集详情、ETL 拓扑、上下游引用、表级/字段级血缘与字段影响分析；支持收藏与「只看收藏」筛选。
  - 前端：`frontend/src/components/Sidebar.tsx`、`frontend/src/components/DatasetPanel.tsx`、`frontend/src/components/DatasetPicker.tsx`、`frontend/src/components/EtlView.tsx`、`frontend/src/components/DownstreamView.tsx`、`frontend/src/components/LineageGraph.tsx`、`frontend/src/components/FieldLineage.tsx`、`frontend/src/components/FieldImpact.tsx`、`frontend/src/components/GraphLightbox.tsx`、`frontend/src/etlStatus.ts`、`frontend/src/zoomPan.ts`
  - 后端：`backend/app/services/catalog.py`、`backend/app/services/field_index.py`、`backend/app/services/atlas.py`、`backend/app/services/lineage.py`
- **数据模型管理与 DAG**：按主题域 / 业务模块 / 数仓层级管理表模型、字段与唯一业务主键，主区提供可展开到字段级的模型 DAG；首次启动按 `backend/app/model_seed.json` 预置示例。
  - 前端：`frontend/src/models.ts`、`frontend/src/components/ModelWorkspace.tsx`、`frontend/src/components/ModelList.tsx`、`frontend/src/components/ModelEditor.tsx`、`frontend/src/components/ModelGraph.tsx`、`frontend/src/components/CategoryManager.tsx`
  - 后端：`backend/app/services/models.py`、`backend/app/model_seed.json`

### 2. 指标管理（`/metrics`，前端示例）

- 服装行业 MD 场景示例数据，不依赖后端；业务口径只读，技术实现 SQL 改写存于浏览器 `localStorage`（`dv.metrics.demo.tech.v1`），与 Ontology 页实时联动计算业务对象、数仓表和统计粒度。
- **页面与视图**：`frontend/src/components/metrics/MetricsPage.tsx`、`MetricSidebar.tsx`、`MetricCatalog.tsx`、`MetricPage.tsx`、`SpecSection.tsx`、`TechSection.tsx`、`FormulaView.tsx`、`HistoryList.tsx`、`Status.tsx`、`tables.ts`
- **示例数据与解析联动**：`frontend/src/metricData.ts`、`frontend/src/metrics.ts`、`frontend/src/metricSql.ts`、`frontend/src/metricLinks.ts`

### 3. Ontology（`/ontology`，前端示例）

- 与指标管理共用服装 MD 场景示例数据，支持模式层 / 数据表 / 字段三档知识图谱展开、粒度主数据浏览及模拟 MCP/REST 接口在线调试；刷新或点「恢复初始示例」即还原。
- **图谱、主数据与接口调试**：`frontend/src/components/ontology/OntologyPage.tsx`、`OntologySidebar.tsx`、`GraphView.tsx`、`SchemaGraph.tsx`、`ObjectDetail.tsx`、`ObjectDialog.tsx`、`MasterDataView.tsx`、`RecordPanel.tsx`、`ApiView.tsx`、`ApiConsole.tsx`、`Chips.tsx`
- **示例数据与模拟接口**：`frontend/src/ontologyData.ts`、`frontend/src/ontology.ts`、`frontend/src/ontologyApi.ts`

### 4. 文档（`/docs`）

- 支持按文件夹组织 Markdown 文档的阅读与原地编辑，并支持通过飞书应用凭证导入飞书云文档及一键重同步；首次启动按 `backend/app/doc_seed.md` 初始化示例文档。
- **前端**：`frontend/src/components/docs/DocsPage.tsx`、`frontend/src/components/docs/DocTree.tsx`、`frontend/src/markdown.ts`
- **后端**：`backend/app/services/docs.py`、`backend/app/lark.py`、`backend/app/doc_seed.md`

### 5. 凭证管理（`/credentials`）

- 集中查看与测试观远登录态（触发钉钉扫码登录）、飞书应用凭证（读取本机环境变量 / shell 配置）、DeepSeek API Key（存于本地 SQLite）与本机钉钉通讯录 CLI（`dws` 只读登录态检测与连通性测试）。
- **前端**：`frontend/src/components/credentials/CredentialsPage.tsx`
- **后端**：`backend/app/guan/auth.py`、`backend/app/guan/client.py`、`backend/app/lark.py`、`backend/app/deepseek.py`、`backend/app/dingtalk.py`

### 6. 数据监控（`/monitor`）

- 覆盖 7 大校验模块（主键缺失、主键重复、异常编码、填写规范、内容逻辑、多源差异、自定义 SQL 校验），支持监控组矩阵编排、监控组内按表单独配置追加式 `AND` 前置过滤条件、监控组概览交互式离线 HTML 报告导出、被监控表登记（含表描述并透传至各监控结果视图）、标准主键管理（保存前强制 Spark 唯一性校验）、特殊字符清洗规则、进程内定时调度、本地 `spark-local` 快照与观远双通道执行、异常明细列筛选/复制/CSV 导出、独立规则看板及监控组 AI 原生 HTML 看板。
- **入口、总览与元数据**：`frontend/src/components/monitor/MonitorPage.tsx`、`MonitorDashboard.tsx`、`ModuleWorkspace.tsx`、`monitorMeta.ts`、`ratioSeverity.ts`、`monitor.css`
- **规则表单与 SQL 编辑器**：`frontend/src/components/monitor/RuleFormModal.tsx`、`CustomSqlConfigEditor.tsx`、`SparkWhereEditor.tsx`、`SqlPreviewModal.tsx`、`RatioThresholdControls.tsx`、`AiRegexGenerator.tsx`、`MonitoredTableSelect.tsx`、`StandardPkSelect.tsx`
- **监控组与系统基础配置**：`frontend/src/components/monitor/MonitorGroupsView.tsx`、`GroupCheckModal.tsx`、`GroupResultModal.tsx`、`MonitoredTablesView.tsx`、`StandardPksView.tsx`、`SpecialCharsView.tsx`、`SchedulesView.tsx`
- **结果分析、独立看板与 AI 看板**：`frontend/src/components/monitor/ResultAnalyticsView.tsx`、`DetailGrid.tsx`、`BiCharts.tsx`、`EChart.tsx`、`RuleDashboardPage.tsx`、`GroupAiDashboardPage.tsx`、`AiDashboardCodeEditor.tsx`、`AiDashboardPreview.tsx`
- **后端服务**：`backend/app/services/monitor.py`、`backend/app/services/monitor_sql.py`、`backend/app/services/monitor_spark.py`、`backend/app/services/monitor_html.py`、`backend/app/services/ai.py`、`backend/app/services/ai_dashboard.py`

### 7. 常用表管理（`/common-tables`）

- 管理常用观远数据集的本地 Spark 快照，支持手动同步、定时调度、启动补更、首次自动同步与同步日志查询，供数据开发与监控直接复用本地快照。
- **前端**：`frontend/src/components/commonTables/CommonTablesPage.tsx`、`frontend/src/components/commonTables/commonTables.css`
- **后端**：`backend/app/services/common_tables.py`

### 8. 性能分析（`/performance`）

- 面向观远 ETL 的全链路性能诊断与治理工作台，采用「**统一主榜 → 单页三层漏斗 → 折叠原始抽屉**」信息架构：
  - **统一性能主榜（Level 1）**：单表融合观远线上运行实况（`P50 / P90 / Max`、波动率、周期总 CPU 核时、高频/级联风暴归因与迷你趋势图）、目录纯本地 AST 静态快评、本地 EXPLAIN/实跑结果，以及**任务责任人与钉钉部门**（通过观远 `/api/global-search` 全量采集责任人并调用本机 `dws` 解析多级部门与岗位，SQLite 缓存 24h，首次空库自动后台同步，支持「一级部门 / 具体子部门 / 待确认 / 未匹配」分层筛选、部门联动责任人筛选、同名消歧与离职/特殊账号手工映射校准）；顶部配备折叠式全平台 24h 排队与算力分布条及一行紧凑状态条，左侧 ETL 目录树默认折叠为窄边栏；结合本地 `etl_inputs`、自动缓存的全量观远**数据回写目录**（`/api/directory/DATA_WRITE_BACK`，24h TTL，支持 DB/飞书表格/飞书多维表类型展示）与按需/Top-30 后台 `resource-atlas` 卡片核验划分防误判「治理 ROI 四象限」（仅 `下游 ETL=0、已核验卡片=0 且数据回写=0` 才标无消费僵尸，有回写任务自动免核卡片）；支持行内展开近 10 次运行明细、按 `taskId` 永久缓存观远 Job-Engine 报错指纹库，以及勾选批量执行 Spark `EXPLAIN` 或核验下游卡片消费。
  - **单页三层漏斗（Level 2 & Level 3）**：顶部 ETL 头卡展示责任人、完整部门路径、岗位、快捷校准入口与下游 ETL/回写/卡片消费概况；一句话结论卡片同步展示责任人与异步按需拉取的**观远审计最近保存/修改人**（`POST /api/audit/list`，仅查 `saveEtl / saveEtlDraft / editEtl`，SQLite 缓存 1h 并随 ETL `utime` 自动失效，联动钉钉部门并在非责任人修改时高亮标记，支持展开近 10 条修改记录抽屉），叠加线上报错指纹/调度/Diff 摘要卡（已有报告时输入表准备区默认折叠为顶部胶囊，支持 1–5 并发一键准备缺失表）→ 中部「步骤耗时/代价瀑布条」（高亮覆盖 80% 耗时的热点步骤并叠加单步 Diff 涨跌）→ 底部「选中片段证据面板」（白话指标翻译、AST 行号 SQL 高亮含大表 `collect_set/list` 与多输出/宽表红线、同步骤合并的观远只读轻探针及内联口径释义提示）；整链物理计划与本机 Spark UI（`127.0.0.1:4040`）原始 Stages/Executions 收拢在底部折叠抽屉。
- **前端**：`frontend/src/components/performance/PerformancePage.tsx`、`PerfUnifiedBoard.tsx`、`PerfOwnerEditModal.tsx`、`PerfHourlyBanner.tsx`、`PerfSparkline.tsx`、`PerfMetricHelp.tsx`、`PerfHoverTip.tsx`、`PerfEtlTree.tsx`、`PerfEtlPane.tsx`、`PerfReportView.tsx`、`PerfSummaryHeader.tsx`、`PerfWaterfall.tsx`、`PerfStepEvidence.tsx`、`PerfRawDrawer.tsx`、`PerfPlanTree.tsx`、`PerfSqlSnippet.tsx`、`perfFormat.ts`、`performance.css`
- **后端**：`backend/app/services/perf.py`、`backend/app/services/perf_ast.py`、`backend/app/services/perf_compiler.py`、`backend/app/services/perf_online.py`、`backend/app/services/perf_owners.py`、`backend/app/services/perf_writeback.py`、`backend/app/services/perf_audit.py`、`backend/app/services/perf_batch.py`、`backend/app/services/spark_ui.py`

### 全局共享与基础设施

- **前端路由、导航、存储、全局任务、请求监控与弹窗基础组件**：`frontend/src/main.tsx`、`frontend/src/Root.tsx`、`frontend/src/route.ts`、`frontend/src/storage.ts`、`frontend/src/api.ts`、`frontend/src/requests.ts`、`frontend/src/favorites.ts`、`frontend/src/links.ts`、`frontend/src/text.ts`、`frontend/src/index.css`、`frontend/src/components/TopNav.tsx`、`frontend/src/components/TaskDock.tsx`、`frontend/src/components/RequestMonitor.tsx`、`frontend/src/components/RequestStatus.tsx`、`frontend/src/components/FavoriteButton.tsx`、`frontend/src/components/Tooltip.tsx`、`frontend/src/components/ModalBackdrop.tsx`、`frontend/src/components/ModalDialog.tsx`（全站 22 处悬浮弹窗统一防误关遮罩、视口防溢出滚动、标题栏拖拽移动、八向缩放与双击复位）
- **后端入口、配置、持久化与任务调度**：`backend/app/main.py`、`backend/app/api.py`、`backend/app/config.py`、`backend/app/db.py`、`backend/app/services/tasks.py`

---

## 仓库目录结构

- `backend/app/`：FastAPI 后端应用、观远/飞书/DeepSeek 客户端及业务服务
- `backend/tests/`：后端 pytest 测试套件
- `frontend/`：Vite + React + TypeScript + Monaco + AG Grid + ECharts 前端工程
- `.env.example`：环境变量配置模板（复制为 `.env` 后不入库）
- `data/`：本地运行数据（SQLite `data/datavenue.db`、导出 `data/exports/`、监控/性能 Spark 本地目录，不入库）

## 开发与测试

```bash
# 安装开发依赖并运行后端测试
pip install -r requirements-dev.txt
python3 -m pytest

# 前端静态检查（oxlint）与类型检查/生产构建
cd frontend
npm run lint
npm run build
```
