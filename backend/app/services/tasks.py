"""Unified read-only view of running and recently finished backend async tasks."""
from __future__ import annotations

from datetime import datetime
from typing import Any

RECENT_WINDOW_SECONDS = 120


def _parse_iso(ts: str | None) -> datetime | None:
    if not ts:
        return None
    try:
        dt = datetime.fromisoformat(ts)
        return dt if dt.tzinfo is not None else dt.astimezone()
    except ValueError:
        return None


def _elapsed_ms(started_at: str | None, finished_at: str | None, now_dt: datetime) -> int:
    start = _parse_iso(started_at)
    if start is None:
        return 0
    end = _parse_iso(finished_at) if finished_at else now_dt
    if end is None:
        end = now_dt
    return max(0, int((end - start).total_seconds() * 1000))


def _within_recent(finished_at: str | None, now_dt: datetime) -> bool:
    fin = _parse_iso(finished_at)
    if fin is None:
        return False
    return 0 <= (now_dt - fin).total_seconds() <= RECENT_WINDOW_SECONDS


def collect_tasks(state: Any) -> dict[str, list[dict[str, Any]]]:
    """Return currently active backend async tasks and those finished within RECENT_WINDOW_SECONDS."""
    now_dt = datetime.now().astimezone()
    active: list[dict[str, Any]] = []
    recent: list[dict[str, Any]] = []

    # 1. Monitor runs (manual & scheduled)
    db = getattr(state, "db", None)
    if db is not None:
        try:
            running_runs = db.all("SELECT * FROM monitor_runs WHERE status = 'running' ORDER BY id DESC")
            for r in running_runs:
                total = int(r["total_rules"] or 0)
                done = int(r["done_rules"] or 0)
                step = (r["current_step"] or "").strip()
                progress = f"{done}/{total} · {step}" if total > 0 and step else (step or (f"{done}/{total}" if total > 0 else None))
                sched_id = r["schedule_id"]
                path = f"/api/monitor/schedules/{sched_id}/run" if sched_id else "/api/monitor/runs"
                scope = (r["scope_label"] or "").strip()
                active.append({
                    "id": f"monitor_run:{r['id']}",
                    "kind": "monitor_run",
                    "label": f"数据监控 · {scope}" if scope else "数据监控",
                    "method": "POST",
                    "path": path,
                    "status": "pending",
                    "startedAt": r["started_at"],
                    "endedAt": None,
                    "elapsedMs": _elapsed_ms(r["started_at"], None, now_dt),
                    "progressText": progress,
                    "done": done,
                    "total": total,
                    "error": None,
                    "page": "monitor",
                })

            finished_runs = db.all(
                "SELECT * FROM monitor_runs WHERE status != 'running' AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 10"
            )
            for r in finished_runs:
                if not _within_recent(r["finished_at"], now_dt):
                    continue
                total = int(r["total_rules"] or 0)
                done = int(r["done_rules"] or 0)
                errs = int(r["error_rules"] or 0)
                anoms = int(r["total_anomalies"] or 0)
                raw_status = r["status"]
                is_err = raw_status in ("failed", "interrupted")
                sched_id = r["schedule_id"]
                path = f"/api/monitor/schedules/{sched_id}/run" if sched_id else "/api/monitor/runs"
                scope = (r["scope_label"] or "").strip()
                summary = f"完成 {done}/{total} 条规则"
                if errs > 0:
                    summary += f"（{errs} 条失败）"
                elif anoms > 0:
                    summary += f"（{anoms} 行异常）"
                recent.append({
                    "id": f"monitor_run:{r['id']}",
                    "kind": "monitor_run",
                    "label": f"数据监控 · {scope}" if scope else "数据监控",
                    "method": "POST",
                    "path": path,
                    "status": "error" if is_err else "ok",
                    "startedAt": r["started_at"],
                    "endedAt": r["finished_at"],
                    "elapsedMs": int(r["elapsed_ms"]) if r["elapsed_ms"] is not None else _elapsed_ms(r["started_at"], r["finished_at"], now_dt),
                    "progressText": summary,
                    "done": done,
                    "total": total,
                    "error": (r["current_step"] or "监控执行失败") if is_err else None,
                    "page": "monitor",
                })

            running_group_runs = db.all(
                "SELECT r.*, g.name AS live_group_name FROM monitor_group_runs r "
                "LEFT JOIN monitor_groups g ON g.id = r.group_id "
                "WHERE r.status = 'running' ORDER BY r.id DESC"
            )
            for r in running_group_runs:
                total = int(r["total_checks"] or 0)
                done = int(r["done_checks"] or 0)
                step = (r["current_step"] or "").strip()
                progress = f"{done}/{total} · {step}" if total > 0 and step else (step or (f"{done}/{total}" if total > 0 else None))
                sched_id = r["schedule_id"]
                path = f"/api/monitor/schedules/{sched_id}/run" if sched_id else f"/api/monitor/groups/{r['group_id']}/runs"
                gname = (r["group_name"] or r["live_group_name"] or "").strip()
                scope = (r["scope_label"] or "").strip()
                if gname and scope and scope != gname:
                    lbl = f"监控组 · {gname}（{scope}）"
                else:
                    lbl = f"监控组 · {gname or scope}" if (gname or scope) else "监控组执行"
                active.append({
                    "id": f"monitor_group_run:{r['id']}",
                    "kind": "monitor_group_run",
                    "label": lbl,
                    "method": "POST",
                    "path": path,
                    "status": "pending",
                    "startedAt": r["started_at"],
                    "endedAt": None,
                    "elapsedMs": _elapsed_ms(r["started_at"], None, now_dt),
                    "progressText": progress,
                    "done": done,
                    "total": total,
                    "error": None,
                    "page": "monitor",
                })

            finished_group_runs = db.all(
                "SELECT r.*, g.name AS live_group_name FROM monitor_group_runs r "
                "LEFT JOIN monitor_groups g ON g.id = r.group_id "
                "WHERE r.status != 'running' AND r.finished_at IS NOT NULL ORDER BY r.id DESC LIMIT 10"
            )
            for r in finished_group_runs:
                if not _within_recent(r["finished_at"], now_dt):
                    continue
                total = int(r["total_checks"] or 0)
                done = int(r["done_checks"] or 0)
                errs = int(r["error_checks"] or 0)
                anoms = int(r["total_anomalies"] or 0)
                raw_status = r["status"]
                is_err = raw_status in ("failed", "interrupted")
                sched_id = r["schedule_id"]
                path = f"/api/monitor/schedules/{sched_id}/run" if sched_id else f"/api/monitor/groups/{r['group_id']}/runs"
                gname = (r["group_name"] or r["live_group_name"] or "").strip()
                scope = (r["scope_label"] or "").strip()
                if gname and scope and scope != gname:
                    lbl = f"监控组 · {gname}（{scope}）"
                else:
                    lbl = f"监控组 · {gname or scope}" if (gname or scope) else "监控组执行"
                summary = f"完成 {done}/{total} 项校验"
                if errs > 0:
                    summary += f"（{errs} 项失败）"
                elif anoms > 0:
                    summary += f"（{anoms} 行异常）"
                recent.append({
                    "id": f"monitor_group_run:{r['id']}",
                    "kind": "monitor_group_run",
                    "label": lbl,
                    "method": "POST",
                    "path": path,
                    "status": "error" if is_err else "ok",
                    "startedAt": r["started_at"],
                    "endedAt": r["finished_at"],
                    "elapsedMs": int(r["elapsed_ms"]) if r["elapsed_ms"] is not None else _elapsed_ms(r["started_at"], r["finished_at"], now_dt),
                    "progressText": summary,
                    "done": done,
                    "total": total,
                    "error": (r["current_step"] or "监控组执行失败") if is_err else None,
                    "page": "monitor",
                })
            # 1b. Common table Spark Local syncs (manual, scheduled, startup catch-up)
            trigger_labels = {
                "manual": "手动同步",
                "schedule": "定时更新",
                "startup_catchup": "启动补更",
                "auto_init": "首次同步",
            }
            running_ct = db.all(
                "SELECT * FROM common_table_sync_logs WHERE status = 'running' ORDER BY id DESC"
            )
            for r in running_ct:
                t_label = trigger_labels.get(r["trigger_type"], "同步")
                active.append({
                    "id": f"common_table_sync:{r['id']}",
                    "kind": "common_table_sync",
                    "label": f"常用表同步 · {r['dataset_name']}",
                    "method": "POST",
                    "path": f"/api/common-tables/{r['common_table_id']}/sync",
                    "status": "pending",
                    "startedAt": r["started_at"],
                    "endedAt": None,
                    "elapsedMs": _elapsed_ms(r["started_at"], None, now_dt),
                    "progressText": f"{t_label}至本机 Spark Local…",
                    "done": None,
                    "total": None,
                    "error": None,
                    "page": "common_tables",
                })

            finished_ct = db.all(
                "SELECT * FROM common_table_sync_logs WHERE status != 'running' AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 12"
            )
            for r in finished_ct:
                if not _within_recent(r["finished_at"], now_dt):
                    continue
                is_err = r["status"] in ("failed", "interrupted")
                t_label = trigger_labels.get(r["trigger_type"], "同步")
                if is_err:
                    summary = None
                elif r["status"] == "reused" or r["action"] == "reused":
                    rc = f"{int(r['row_count']):,} 行" if r["row_count"] is not None else ""
                    summary = f"{t_label} · 观远未变更，复用本地快照" + (f"（{rc}）" if rc else "")
                else:
                    rc = f"{int(r['row_count']):,} 行" if r["row_count"] is not None else ""
                    summary = f"{t_label} · 已更新至本机 Spark" + (f"（{rc}）" if rc else "")
                recent.append({
                    "id": f"common_table_sync:{r['id']}",
                    "kind": "common_table_sync",
                    "label": f"常用表同步 · {r['dataset_name']}",
                    "method": "POST",
                    "path": f"/api/common-tables/{r['common_table_id']}/sync",
                    "status": "error" if is_err else "ok",
                    "startedAt": r["started_at"],
                    "endedAt": r["finished_at"],
                    "elapsedMs": int(r["elapsed_ms"]) if r["elapsed_ms"] is not None else _elapsed_ms(r["started_at"], r["finished_at"], now_dt),
                    "progressText": summary,
                    "done": None,
                    "total": None,
                    "error": (r["error"] or "常用表同步失败") if is_err else None,
                    "page": "common_tables",
                })
        except Exception:
            pass

    # 2. Dataset CSV exports
    exports = getattr(state, "exports", None)
    if exports is not None:
        finished_map: dict[int, str] = getattr(exports, "finished", {})
        for ex in exports.list():
            ex_id = ex["id"]
            if ex["status"] == "running":
                active.append({
                    "id": f"export:{ex_id}",
                    "kind": "export",
                    "label": f"导出数据集 · {ex['name']}",
                    "method": "POST",
                    "path": f"/api/exports/{ex['dsId']}",
                    "status": "pending",
                    "startedAt": ex["createdAt"],
                    "endedAt": None,
                    "elapsedMs": _elapsed_ms(ex["createdAt"], None, now_dt),
                    "progressText": "观远生成并下载 CSV 中…",
                    "done": None,
                    "total": None,
                    "error": None,
                    "page": "home",
                })
            elif ex_id in finished_map and _within_recent(finished_map[ex_id], now_dt):
                is_err = ex["status"] != "done"
                fin_at = finished_map[ex_id]
                recent.append({
                    "id": f"export:{ex_id}",
                    "kind": "export",
                    "label": f"导出数据集 · {ex['name']}",
                    "method": "POST",
                    "path": f"/api/exports/{ex['dsId']}",
                    "status": "error" if is_err else "ok",
                    "startedAt": ex["createdAt"],
                    "endedAt": fin_at,
                    "elapsedMs": _elapsed_ms(ex["createdAt"], fin_at, now_dt),
                    "progressText": None if is_err else "CSV 已导出完成",
                    "done": None,
                    "total": None,
                    "error": ex.get("error") if is_err else None,
                    "page": "home",
                })

    # 4. Field lineage index build
    fi = getattr(state, "field_index", None)
    if fi is not None:
        done = int(fi.progress.get("done") or 0)
        total = int(fi.progress.get("total") or 0)
        fi_id = f"lineage_index:{fi.started_at or 'current'}"
        if fi.running:
            active.append({
                "id": fi_id,
                "kind": "lineage_index",
                "label": "构建下游字段索引",
                "method": "POST",
                "path": "/api/lineage-index",
                "status": "pending",
                "startedAt": fi.started_at,
                "endedAt": None,
                "elapsedMs": _elapsed_ms(fi.started_at, None, now_dt),
                "progressText": f"已处理 {done}/{total}" if total > 0 else "扫描 ETL 与视图…",
                "done": done,
                "total": total,
                "error": None,
                "page": "home",
            })
        elif fi.last_status and _within_recent(fi.finished_at, now_dt):
            is_err = fi.last_status != "ok"
            recent.append({
                "id": fi_id,
                "kind": "lineage_index",
                "label": "构建下游字段索引",
                "method": "POST",
                "path": "/api/lineage-index",
                "status": "error" if is_err else "ok",
                "startedAt": fi.started_at,
                "endedAt": fi.finished_at,
                "elapsedMs": _elapsed_ms(fi.started_at, fi.finished_at, now_dt),
                "progressText": f"已索引 {done}/{total}" if total > 0 else "索引构建完成",
                "done": done,
                "total": total,
                "error": (fi.db.get_meta("field_index_error") or "索引构建失败") if is_err else None,
                "page": "home",
            })

    # 5. ETL -> SQL batch conversion
    es = getattr(state, "etl_sql", None)
    if es is not None:
        done = int(es.progress.get("done") or 0)
        total = int(es.progress.get("total") or 0)
        es_id = f"etl_sql:{es.started_at or 'current'}"
        es_label = f"ETL 转 SQL · {es.prefix}" if es.prefix else "ETL 批量转 SQL"
        if es.running:
            active.append({
                "id": es_id,
                "kind": "etl_sql",
                "label": es_label,
                "method": "POST",
                "path": "/api/etl-sql",
                "status": "pending",
                "startedAt": es.started_at,
                "endedAt": None,
                "elapsedMs": _elapsed_ms(es.started_at, None, now_dt),
                "progressText": f"已转换 {done}/{total}" if total > 0 else "读取 ETL 目录…",
                "done": done,
                "total": total,
                "error": None,
                "page": "home",
            })
        elif es.last_status and _within_recent(es.finished_at, now_dt):
            is_err = es.last_status != "ok"
            recent.append({
                "id": es_id,
                "kind": "etl_sql",
                "label": es_label,
                "method": "POST",
                "path": "/api/etl-sql",
                "status": "error" if is_err else "ok",
                "startedAt": es.started_at,
                "endedAt": es.finished_at,
                "elapsedMs": _elapsed_ms(es.started_at, es.finished_at, now_dt),
                "progressText": f"已转换 {done}/{total}" if total > 0 else "转换完成",
                "done": done,
                "total": total,
                "error": (es.error or "ETL 转 SQL 失败") if is_err else None,
                "page": "home",
            })

    # 5b. Performance ETL pre-sync & runs
    perf = getattr(state, "perf", None)
    if perf is not None:
        ps = getattr(perf, "sync_job", None)
        if ps is not None:
            done = int(ps.progress.get("done") or 0)
            total = int(ps.progress.get("total") or 0)
            synced_n = int(ps.progress.get("synced") or 0)
            skipped_n = int(ps.progress.get("skipped") or 0)
            failed_n = int(ps.progress.get("failed") or 0)
            ps_id = f"perf_etl_sync:{ps.started_at or 'current'}"
            ps_label = f"性能分析 · 预同步 ETL（{ps.prefix}）" if ps.prefix else "性能分析 · 预同步全部 ETL"
            if ps.running:
                active.append({
                    "id": ps_id,
                    "kind": "perf_etl_sync",
                    "label": ps_label,
                    "method": "POST",
                    "path": "/api/perf/sync",
                    "status": "pending",
                    "startedAt": ps.started_at,
                    "endedAt": None,
                    "elapsedMs": _elapsed_ms(ps.started_at, None, now_dt),
                    "progressText": f"已处理 {done}/{total}（新增 {synced_n}，跳过 {skipped_n}）" if total > 0 else "扫描观远 ETL 目录…",
                    "done": done,
                    "total": total,
                    "error": None,
                    "page": "performance",
                })
            elif ps.last_status and _within_recent(ps.finished_at, now_dt):
                is_err = ps.last_status != "ok"
                summary = f"完成 {done}/{total}（同步 {synced_n}，跳过 {skipped_n}" + (f"，失败 {failed_n}）" if failed_n else "）")
                recent.append({
                    "id": ps_id,
                    "kind": "perf_etl_sync",
                    "label": ps_label,
                    "method": "POST",
                    "path": "/api/perf/sync",
                    "status": "error" if is_err else "ok",
                    "startedAt": ps.started_at,
                    "endedAt": ps.finished_at,
                    "elapsedMs": _elapsed_ms(ps.started_at, ps.finished_at, now_dt),
                    "progressText": summary if total > 0 else "预同步完成",
                    "done": done,
                    "total": total,
                    "error": (ps.error or "ETL 预同步失败") if is_err else None,
                    "page": "performance",
                })

        qa = getattr(perf, "quick_audit_job", None)
        if qa is not None:
            done = int(qa.progress.get("done") or 0)
            total = int(qa.progress.get("total") or 0)
            scored = int(qa.progress.get("scored") or 0)
            qa_id = f"perf_quick_audit:{qa.started_at or 'current'}"
            qa_label = f"性能分析 · 目录快评（{qa.prefix}）" if qa.prefix else "性能分析 · 全量静态快评"
            if qa.running:
                active.append({
                    "id": qa_id,
                    "kind": "perf_quick_audit",
                    "label": qa_label,
                    "method": "POST",
                    "path": "/api/perf/quick-audit",
                    "status": "pending",
                    "startedAt": qa.started_at,
                    "endedAt": None,
                    "elapsedMs": _elapsed_ms(qa.started_at, None, now_dt),
                    "progressText": f"已评分 {done}/{total}" if total > 0 else "扫描已同步 ETL…",
                    "done": done,
                    "total": total,
                    "error": None,
                    "page": "performance",
                })
            elif qa.last_status and _within_recent(qa.finished_at, now_dt):
                is_err = qa.last_status != "ok"
                recent.append({
                    "id": qa_id,
                    "kind": "perf_quick_audit",
                    "label": qa_label,
                    "method": "POST",
                    "path": "/api/perf/quick-audit",
                    "status": "error" if is_err else "ok",
                    "startedAt": qa.started_at,
                    "endedAt": qa.finished_at,
                    "elapsedMs": _elapsed_ms(qa.started_at, qa.finished_at, now_dt),
                    "progressText": f"已完成 {scored}/{total} 个 ETL 快评" if total > 0 else "目录快评完成",
                    "done": done,
                    "total": total,
                    "error": (qa.error or "目录快评失败") if is_err else None,
                    "page": "performance",
                })

        be = getattr(perf, "batch_explain_job", None)
        if be is not None:
            done = int(be.progress.get("done") or 0)
            total = int(be.progress.get("total") or 0)
            succ = int(be.progress.get("succeeded") or 0)
            fail = int(be.progress.get("failed") or 0)
            be_id = f"perf_batch_explain:{be.started_at or 'current'}"
            if be.running:
                cur_lbl = f" · {be.current_flow_name}" if be.current_flow_name else ""
                active.append({
                    "id": be_id,
                    "kind": "perf_batch_explain",
                    "label": f"性能分析 · 批量 Spark EXPLAIN（{total} 个）",
                    "method": "POST",
                    "path": "/api/perf/batch-explain",
                    "status": "pending",
                    "startedAt": be.started_at,
                    "endedAt": None,
                    "elapsedMs": _elapsed_ms(be.started_at, None, now_dt),
                    "progressText": f"{done}/{total}{cur_lbl}",
                    "done": done,
                    "total": total,
                    "error": None,
                    "page": "performance",
                })
            elif be.last_status and _within_recent(be.finished_at, now_dt):
                is_err = be.last_status != "ok"
                recent.append({
                    "id": be_id,
                    "kind": "perf_batch_explain",
                    "label": f"性能分析 · 批量 Spark EXPLAIN（{total} 个）",
                    "method": "POST",
                    "path": "/api/perf/batch-explain",
                    "status": "error" if is_err else "ok",
                    "startedAt": be.started_at,
                    "endedAt": be.finished_at,
                    "elapsedMs": _elapsed_ms(be.started_at, be.finished_at, now_dt),
                    "progressText": f"完成 {succ}/{total}" + (f"（失败 {fail}）" if fail else ""),
                    "done": done,
                    "total": total,
                    "error": (be.error or "批量 EXPLAIN 失败") if is_err else None,
                    "page": "performance",
                })

        dbj = getattr(perf, "downstream_batch_job", None)
        if dbj is not None:
            done = int(dbj.progress.get("done") or 0)
            total = int(dbj.progress.get("total") or 0)
            succ = int(dbj.progress.get("succeeded") or 0)
            fail = int(dbj.progress.get("failed") or 0)
            dbj_id = f"perf_downstream_batch:{dbj.started_at or 'current'}"
            if dbj.running:
                cur_txt = f" · {dbj.current_flow_name}" if dbj.current_flow_name else ""
                active.append({
                    "id": dbj_id,
                    "kind": "perf_downstream_batch",
                    "label": f"性能分析 · 下游卡片核验（{total} 个）",
                    "method": "POST",
                    "path": "/api/perf/downstream/batch",
                    "status": "pending",
                    "startedAt": dbj.started_at,
                    "endedAt": None,
                    "elapsedMs": _elapsed_ms(dbj.started_at, None, now_dt),
                    "progressText": f"{done}/{total}{cur_txt}",
                    "done": done,
                    "total": total,
                    "error": None,
                    "page": "performance",
                })
            elif dbj.last_status and _within_recent(dbj.finished_at, now_dt):
                is_err = dbj.last_status != "ok"
                recent.append({
                    "id": dbj_id,
                    "kind": "perf_downstream_batch",
                    "label": f"性能分析 · 下游卡片核验（{total} 个）",
                    "method": "POST",
                    "path": "/api/perf/downstream/batch",
                    "status": "error" if is_err else "ok",
                    "startedAt": dbj.started_at,
                    "endedAt": dbj.finished_at,
                    "elapsedMs": _elapsed_ms(dbj.started_at, dbj.finished_at, now_dt),
                    "progressText": f"完成 {succ}/{total}" + (f"（失败 {fail}）" if fail else ""),
                    "done": done,
                    "total": total,
                    "error": (dbj.error or "下游卡片核验失败") if is_err else None,
                    "page": "performance",
                })

        osj = getattr(perf, "owner_sync_job", None)
        if osj is not None:
            st = osj.status()
            osj_id = f"perf_owner_sync:{osj.started_at or 'current'}"
            if osj.running:
                stage_txt = "拉取观远责任人…" if osj.stage == "guandata" else "解析钉钉部门…"
                active.append({
                    "id": osj_id,
                    "kind": "perf_owner_sync",
                    "label": "性能分析 · 同步责任人与钉钉部门",
                    "method": "POST",
                    "path": "/api/perf/owners/sync",
                    "status": "pending",
                    "startedAt": osj.started_at,
                    "endedAt": None,
                    "elapsedMs": _elapsed_ms(osj.started_at, None, now_dt),
                    "progressText": stage_txt,
                    "done": None,
                    "total": None,
                    "error": None,
                    "page": "performance",
                })
            elif osj.last_status and _within_recent(osj.finished_at, now_dt):
                is_err = osj.last_status != "ok"
                done_txt = (
                    f"{st['etlCount']} 个 ETL · {st['matchedCount'] + st['manualCount']}/{st['ownerCount']} 人已匹配"
                    if not is_err
                    else None
                )
                recent.append({
                    "id": osj_id,
                    "kind": "perf_owner_sync",
                    "label": "性能分析 · 同步责任人与钉钉部门",
                    "method": "POST",
                    "path": "/api/perf/owners/sync",
                    "status": "error" if is_err else "ok",
                    "startedAt": osj.started_at,
                    "endedAt": osj.finished_at,
                    "elapsedMs": _elapsed_ms(osj.started_at, osj.finished_at, now_dt),
                    "progressText": done_txt,
                    "done": st["matchedCount"] + st["manualCount"],
                    "total": st["ownerCount"],
                    "error": (osj.error or "同步责任人失败") if is_err else None,
                    "page": "performance",
                })

    if db is not None:
        try:
            running_perf = db.all("SELECT * FROM perf_runs WHERE status = 'running' ORDER BY id DESC")
            for r in running_perf:
                total = int(r["progress_total"] or 0)
                done = int(r["progress_done"] or 0)
                step = (r["current_step"] or "").strip()
                mode_lbl = "实跑剖析" if r["mode"] == "profile" else "EXPLAIN 体检"
                active.append({
                    "id": f"perf_run:{r['id']}",
                    "kind": "perf_run",
                    "label": f"性能分析（{mode_lbl}）· {r['flow_name']}",
                    "method": "POST",
                    "path": "/api/perf/runs",
                    "status": "pending",
                    "startedAt": r["started_at"],
                    "endedAt": None,
                    "elapsedMs": _elapsed_ms(r["started_at"], None, now_dt),
                    "progressText": step or (f"{done}/{total}" if total > 0 else "分析中…"),
                    "done": done,
                    "total": total,
                    "error": None,
                    "page": "performance",
                })
            finished_perf = db.all(
                "SELECT * FROM perf_runs WHERE status != 'running' AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 10"
            )
            for r in finished_perf:
                if not _within_recent(r["finished_at"], now_dt):
                    continue
                is_err = r["status"] in ("failed", "interrupted")
                mode_lbl = "实跑剖析" if r["mode"] == "profile" else "EXPLAIN 体检"
                recent.append({
                    "id": f"perf_run:{r['id']}",
                    "kind": "perf_run",
                    "label": f"性能分析（{mode_lbl}）· {r['flow_name']}",
                    "method": "POST",
                    "path": "/api/perf/runs",
                    "status": "error" if is_err else "ok",
                    "startedAt": r["started_at"],
                    "endedAt": r["finished_at"],
                    "elapsedMs": int(r["elapsed_ms"]) if r["elapsed_ms"] is not None else _elapsed_ms(r["started_at"], r["finished_at"], now_dt),
                    "progressText": None if is_err else (r["headline"] or "性能分析完成"),
                    "done": r["progress_done"],
                    "total": r["progress_total"],
                    "error": (r["error"] or "性能分析失败") if is_err else None,
                    "page": "performance",
                })
        except Exception:
            pass

    # 6. DingTalk QR login
    auth = getattr(state, "auth", None)
    if auth is not None:
        logging_in = bool(auth.login_task and not auth.login_task.done())
        login_started = getattr(auth, "login_started_at", None)
        login_finished = getattr(auth, "login_finished_at", None)
        login_id = f"auth_login:{login_started or 'current'}"
        if logging_in:
            active.append({
                "id": login_id,
                "kind": "auth_login",
                "label": "观远扫码登录",
                "method": "POST",
                "path": "/api/auth/login",
                "status": "pending",
                "startedAt": login_started,
                "endedAt": None,
                "elapsedMs": _elapsed_ms(login_started, None, now_dt),
                "progressText": "等待扫码确认…",
                "done": None,
                "total": None,
                "error": None,
                "page": "credentials",
            })
        elif login_started and _within_recent(login_finished, now_dt):
            is_err = bool(auth.login_error)
            recent.append({
                "id": login_id,
                "kind": "auth_login",
                "label": "观远扫码登录",
                "method": "POST",
                "path": "/api/auth/login",
                "status": "error" if is_err else "ok",
                "startedAt": login_started,
                "endedAt": login_finished,
                "elapsedMs": _elapsed_ms(login_started, login_finished, now_dt),
                "progressText": None if is_err else "登录成功",
                "done": None,
                "total": None,
                "error": auth.login_error if is_err else None,
                "page": "credentials",
            })

    return {"active": active, "recent": recent}
