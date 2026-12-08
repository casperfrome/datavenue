"""Directory-level pure-Python AST+volume quick audit job and selected batch Spark EXPLAIN queue."""
from __future__ import annotations

import asyncio
import json
from typing import Any, Callable, Awaitable

from ..db import Database, now
from .etl_sql import under
from .perf_ast import analyze_sql_ast, propagate_dag_volumes
from .perf_compiler import diagnose_etl_v2, estimate_step_cost, summarize_etl

MAX_BATCH_EXPLAIN_FLOWS = 20


def quick_audit_single_etl(
    etl: dict[str, Any],
    *,
    flow_id: str,
    flow_name: str,
    dir_path: str,
    ds_names: dict[str, str],
    ds_meta: dict[str, dict[str, Any]],
    online_stats: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Run zero-Spark pure-Python AST + real-scale DAG volume scoring for one pre-synced ETL."""
    summary = summarize_etl(etl, ds_names)
    volumes = propagate_dag_volumes(summary, ds_meta)
    input_ids = summary.get("inputIds") or []
    input_sources = [
        {
            "datasetId": ds_id,
            "datasetName": (ds_meta.get(ds_id) or {}).get("datasetName") or ds_names.get(ds_id) or ds_id,
            "guanRowCount": (ds_meta.get(ds_id) or {}).get("guanRowCount"),
            "colCount": (ds_meta.get(ds_id) or {}).get("colCount"),
            "sourceType": "missing",
        }
        for ds_id in input_ids
    ]

    ast_by_step: dict[str, dict[str, Any]] = {}
    steps: list[dict[str, Any]] = []
    weights: dict[str, float] = {}

    for node in summary.get("nodes") or []:
        nid = node["id"]
        ntype = node["type"]
        v = volumes.get(nid) or {}
        if ntype == "INPUT_DATASET":
            steps.append(
                {
                    "id": nid,
                    "seq": node["seq"],
                    "type": ntype,
                    "typeLabel": node["typeLabel"],
                    "name": node["name"],
                    "inputDsId": node.get("inputDsId"),
                    "sources": [],
                    "consumerIds": node.get("consumerIds") or [],
                    "isBranch": False,
                    "columnCount": v.get("columnCount") or 0,
                    "sharePct": 0.0,
                    "costWeight": 0.0,
                    "plan": None,
                    "extendedPlan": None,
                }
            )
            continue

        sql_text = node.get("sql") or ""
        col_cnt = int(v.get("columnCount") or node.get("fieldCount") or 0)
        ast_res = (
            analyze_sql_ast(
                sql_text,
                node_type=ntype,
                is_output_node=(ntype == "OUTPUT_DATASET"),
                column_count=col_cnt,
                volume_info=v,
            )
            if ntype == "SQL_SCRIPT" and sql_text
            else {"parsed": False, "findings": [], "cteSummary": [], "hasSelfLargeJoin": bool(v.get("hasLargeJoin"))}
        )
        ast_by_step[nid] = ast_res
        w, heavy_ops = estimate_step_cost({}, ntype, volume_info=v)
        # Weight bump for AST-detected high-cost patterns in pure-Python quick audit
        for af in ast_res.get("findings") or []:
            if af.get("severity") == "high":
                w = round(w * 1.45, 2)
        weights[nid] = w
        steps.append(
            {
                "id": nid,
                "seq": node["seq"],
                "type": ntype,
                "typeLabel": node["typeLabel"],
                "name": node["name"],
                "inputDsId": None,
                "outputDsId": node.get("outputDsId"),
                "sources": node.get("sources") or [],
                "consumerIds": node.get("consumerIds") or [],
                "isBranch": bool(node.get("isBranch")),
                "columnCount": col_cnt,
                "sql": sql_text,
                "stepSql": sql_text,
                "sharePct": 0.0,
                "costWeight": w,
                "heavyOps": heavy_ops,
                "estimatedRows": v.get("estimatedRows"),
                "upstreamMaxRows": v.get("upstreamMaxRows"),
                "scaleTier": v.get("scaleTier"),
                "scaleLabel": v.get("scaleLabel"),
                "plan": None,
                "extendedPlan": None,
            }
        )

    total_w = sum(weights.values()) or 1.0
    for st in steps:
        if st["id"] in weights:
            st["sharePct"] = round((weights[st["id"]] / total_w) * 100.0, 1)

    diag_res = diagnose_etl_v2(
        mode="quick",
        steps=steps,
        chain_plan={},
        etl_summary=summary,
        input_sources=input_sources,
        volumes=volumes,
        ast_by_step=ast_by_step,
        online_stats=online_stats,
    )

    compute_steps = [s for s in steps if s["type"] != "INPUT_DATASET"]
    top_step = max(compute_steps, key=lambda x: float(x.get("sharePct") or 0.0), default=None)
    top_diag = (diag_res["diagnostics"] or [None])[0]
    max_input_rows = max((int((ds_meta.get(i) or {}).get("guanRowCount") or 0) for i in input_ids), default=0)

    return {
        "flowId": flow_id,
        "flowName": flow_name,
        "dirPath": dir_path,
        "etlVersion": etl.get("version"),
        "riskScore": diag_res["riskScore"],
        "subScores": diag_res["subScores"],
        "riskCounts": diag_res["riskCounts"],
        "headline": diag_res["headline"],
        "topIssue": f"{top_diag['stepName']}：{top_diag['title']}" if top_diag else "未发现明显静态风险",
        "topStepName": f"第 {top_step['seq']} 步 · {top_step['name']}" if top_step else "",
        "maxInputRows": max_input_rows,
        "diagnostics": diag_res["diagnostics"][:12],
        "evaluatedAt": now(),
    }


class PerfQuickAuditJob:
    """Fast pure-Python AST + real-scale batch scorer across pre-synced ETLs in a directory."""

    def __init__(self, db: Database):
        self.db = db
        self.task: asyncio.Task | None = None
        self.prefix: str = ""
        self.progress: dict[str, int] = {"done": 0, "total": 0, "scored": 0, "failed": 0, "unsynced": 0}
        self.error: str | None = None
        self.started_at: str | None = None
        self.finished_at: str | None = None
        self.last_status: str | None = None

    @property
    def running(self) -> bool:
        return self.task is not None and not self.task.done()

    def status(self) -> dict[str, Any]:
        total_scored = int((self.db.one("SELECT COUNT(*) n FROM perf_quick_scores") or {}).get("n") or 0)
        return {
            "running": self.running,
            "dirPrefix": self.prefix,
            "error": self.error,
            "startedAt": self.started_at,
            "finishedAt": self.finished_at,
            "lastStatus": self.last_status,
            "totalScoredCount": total_scored,
            **self.progress,
        }

    def start(self, dir_prefix: str = "") -> dict[str, Any]:
        if not self.running:
            self.prefix = (dir_prefix or "").strip()
            self.error = None
            self.progress = {"done": 0, "total": 0, "scored": 0, "failed": 0, "unsynced": 0}
            self.started_at = now()
            self.finished_at = None
            self.last_status = None
            self.task = asyncio.create_task(self.run(self.prefix))
        return self.status()

    async def stop(self):
        if self.task and not self.task.done():
            self.task.cancel()
            try:
                await self.task
            except asyncio.CancelledError:
                pass

    async def run(self, prefix: str):
        try:
            all_flows = [
                r for r in self.db.all("SELECT flow_id, dir_path FROM etl_flows")
                if under(r["dir_path"] or "", prefix)
            ]
            synced_rows = [
                r for r in self.db.all(
                    "SELECT flow_id, name, dir_path, etl_json FROM perf_etl_catalog WHERE sync_status = 'ok'"
                )
                if under(r["dir_path"] or "", prefix)
            ]
            synced_ids = {r["flow_id"] for r in synced_rows}
            self.progress["unsynced"] = sum(1 for r in all_flows if r["flow_id"] not in synced_ids)
            self.progress["total"] = len(synced_rows)

            ds_rows = self.db.all("SELECT ds_id, name, row_count, col_count FROM datasets")
            ds_names = {r["ds_id"]: r["name"] for r in ds_rows}
            ds_meta = {
                r["ds_id"]: {
                    "datasetName": r["name"],
                    "guanRowCount": r["row_count"],
                    "colCount": r["col_count"],
                }
                for r in ds_rows
            }
            # Attach any locally cached online stats per flow (zero network call)
            online_cache: dict[str, dict[str, Any]] = {}
            for cr in self.db.all("SELECT scope_key, payload_json FROM perf_online_cache WHERE scope_key LIKE 'flow:%'"):
                parts = str(cr["scope_key"]).split(":")
                if len(parts) >= 2 and parts[1] not in online_cache:
                    try:
                        online_cache[parts[1]] = json.loads(cr["payload_json"] or "{}")
                    except ValueError:
                        pass

            def _score_chunk(rows_chunk: list[dict[str, Any]]) -> list[tuple[dict[str, Any] | None, str | None]]:
                out = []
                for r in rows_chunk:
                    try:
                        etl = json.loads(r["etl_json"] or "{}")
                        res = quick_audit_single_etl(
                            etl,
                            flow_id=r["flow_id"],
                            flow_name=r["name"] or r["flow_id"],
                            dir_path=r["dir_path"] or "",
                            ds_names=ds_names,
                            ds_meta=ds_meta,
                            online_stats=online_cache.get(r["flow_id"]),
                        )
                        out.append((res, None))
                    except Exception as exc:
                        out.append((None, str(exc)[:200]))
                return out

            chunk_size = 12
            for idx in range(0, len(synced_rows), chunk_size):
                chunk = synced_rows[idx : idx + chunk_size]
                results = await asyncio.to_thread(_score_chunk, chunk)
                with self.db.conn() as c:
                    for res, err in results:
                        self.progress["done"] += 1
                        if err or not res:
                            self.progress["failed"] += 1
                            continue
                        c.execute(
                            """
                            INSERT OR REPLACE INTO perf_quick_scores(
                                flow_id, flow_name, dir_path, etl_version, risk_score,
                                sub_scores_json, risk_counts_json, headline, top_issue,
                                top_step_name, max_input_rows, diagnostics_json, evaluated_at
                            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                            """,
                            (
                                res["flowId"],
                                res["flowName"],
                                res["dirPath"],
                                res["etlVersion"],
                                res["riskScore"],
                                json.dumps(res["subScores"], ensure_ascii=False),
                                json.dumps(res["riskCounts"], ensure_ascii=False),
                                res["headline"],
                                res["topIssue"],
                                res["topStepName"],
                                res["maxInputRows"],
                                json.dumps(res["diagnostics"], ensure_ascii=False),
                                res["evaluatedAt"],
                            ),
                        )
                        self.progress["scored"] += 1
            self.last_status = "ok"
        except asyncio.CancelledError:
            self.error = "目录快评已取消"
            self.last_status = "error"
            raise
        except Exception as e:
            self.error = str(e)[:300]
            self.last_status = "error"
        finally:
            self.finished_at = now()


class PerfBatchExplainJob:
    """Background sequential queue running full real-scale Spark EXPLAIN for up to 20 user-selected ETLs."""

    def __init__(
        self,
        db: Database,
        run_explain_fn: Callable[[str], Awaitable[dict[str, Any]]],
        wait_run_fn: Callable[[int], Awaitable[dict[str, Any]]],
    ):
        self.db = db
        self._run_explain = run_explain_fn
        self._wait_run = wait_run_fn
        self.task: asyncio.Task | None = None
        self.flow_ids: list[str] = []
        self.progress: dict[str, int] = {"done": 0, "total": 0, "succeeded": 0, "failed": 0}
        self.current_flow_name: str = ""
        self.run_ids: list[int] = []
        self.error: str | None = None
        self.started_at: str | None = None
        self.finished_at: str | None = None
        self.last_status: str | None = None

    @property
    def running(self) -> bool:
        return self.task is not None and not self.task.done()

    def status(self) -> dict[str, Any]:
        return {
            "running": self.running,
            "currentFlowName": self.current_flow_name,
            "runIds": list(self.run_ids),
            "error": self.error,
            "startedAt": self.started_at,
            "finishedAt": self.finished_at,
            "lastStatus": self.last_status,
            **self.progress,
        }

    def start(self, flow_ids: list[str]) -> dict[str, Any]:
        clean = list(dict.fromkeys(str(f).strip() for f in flow_ids if str(f).strip()))[:MAX_BATCH_EXPLAIN_FLOWS]
        if not clean:
            return self.status()
        if not self.running:
            self.flow_ids = clean
            self.progress = {"done": 0, "total": len(clean), "succeeded": 0, "failed": 0}
            self.current_flow_name = ""
            self.run_ids = []
            self.error = None
            self.started_at = now()
            self.finished_at = None
            self.last_status = None
            self.task = asyncio.create_task(self.run(clean))
        return self.status()

    async def stop(self):
        if self.task and not self.task.done():
            self.task.cancel()
            try:
                await self.task
            except asyncio.CancelledError:
                pass

    async def run(self, flow_ids: list[str]):
        try:
            for fid in flow_ids:
                row = self.db.one(
                    "SELECT COALESCE(p.name, f.name) AS name FROM etl_flows f "
                    "LEFT JOIN perf_etl_catalog p ON p.flow_id = f.flow_id WHERE f.flow_id = ?",
                    (fid,),
                )
                self.current_flow_name = (row or {}).get("name") or fid
                try:
                    started = await self._run_explain(fid)
                    rid = int(started["id"])
                    self.run_ids.append(rid)
                    finished = await self._wait_run(rid)
                    if finished.get("status") == "done":
                        self.progress["succeeded"] += 1
                    else:
                        self.progress["failed"] += 1
                except Exception:
                    self.progress["failed"] += 1
                finally:
                    self.progress["done"] += 1
            self.current_flow_name = ""
            self.last_status = "ok"
        except asyncio.CancelledError:
            self.error = "批量 EXPLAIN 已取消"
            self.last_status = "error"
            raise
        except Exception as e:
            self.error = str(e)[:300]
            self.last_status = "error"
        finally:
            self.finished_at = now()
