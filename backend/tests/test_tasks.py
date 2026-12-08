from datetime import datetime, timedelta

from backend.app.db import now


class _DummyTask:
    def __init__(self, running: bool):
        self._running = running

    def done(self) -> bool:
        return not self._running


def test_tasks_active_empty_when_idle(client):
    r = client.get("/api/tasks/active")
    assert r.status_code == 200
    assert r.json() == {"active": [], "recent": []}


def test_tasks_active_collects_all_running_backend_tasks(client):
    app = client.app
    db = app.state.db
    started = (datetime.now().astimezone() - timedelta(seconds=12)).isoformat(timespec="seconds")

    # 1. Monitor runs (manual + scheduled)
    run_manual_id = db.execute(
        "INSERT INTO monitor_runs(trigger_type, schedule_id, scope_label, status, total_rules, done_rules, "
        "passed_rules, failed_rules, error_rules, total_anomalies, current_step, started_at) "
        "VALUES ('manual', NULL, '全部启用规则', 'running', 5, 2, 1, 1, 0, 3, '正在执行主键校验', ?)",
        (started,),
    )
    run_sched_id = db.execute(
        "INSERT INTO monitor_runs(trigger_type, schedule_id, scope_label, status, total_rules, done_rules, "
        "passed_rules, failed_rules, error_rules, total_anomalies, current_step, started_at) "
        "VALUES ('schedule', 9, '午间巡检', 'running', 3, 1, 1, 0, 0, 0, '同步快照中', ?)",
        (started,),
    )

    # 2. Export
    export_id = db.execute(
        "INSERT INTO exports(ds_id, name, status, created_at) VALUES ('ds1', '订单表', 'running', ?)",
        (started,),
    )

    # 4. Field index
    app.state.field_index.task = _DummyTask(running=True)
    app.state.field_index.started_at = started
    app.state.field_index.progress = {"done": 3, "total": 10}

    # 5. ETL SQL
    app.state.etl_sql.task = _DummyTask(running=True)
    app.state.etl_sql.started_at = started
    app.state.etl_sql.prefix = "数仓 / DWD"
    app.state.etl_sql.progress = {"done": 4, "total": 8}

    # 6. Auth login
    app.state.auth.login_task = _DummyTask(running=True)
    app.state.auth.login_started_at = started

    r = client.get("/api/tasks/active")
    assert r.status_code == 200
    data = r.json()
    by_id = {item["id"]: item for item in data["active"]}

    assert f"monitor_run:{run_manual_id}" in by_id
    m_manual = by_id[f"monitor_run:{run_manual_id}"]
    assert m_manual["method"] == "POST"
    assert m_manual["path"] == "/api/monitor/runs"
    assert m_manual["elapsedMs"] >= 10_000
    assert "2/5" in m_manual["progressText"]
    assert m_manual["page"] == "monitor"

    m_sched = by_id[f"monitor_run:{run_sched_id}"]
    assert m_sched["path"] == "/api/monitor/schedules/9/run"

    exp = by_id[f"export:{export_id}"]
    assert exp["path"] == "/api/exports/ds1"
    assert exp["label"] == "导出数据集 · 订单表"

    fi = by_id[f"lineage_index:{started}"]
    assert fi["path"] == "/api/lineage-index"
    assert fi["done"] == 3 and fi["total"] == 10

    es = by_id[f"etl_sql:{started}"]
    assert es["path"] == "/api/etl-sql"
    assert "数仓 / DWD" in es["label"]

    auth = by_id[f"auth_login:{started}"]
    assert auth["path"] == "/api/auth/login"


def test_tasks_active_reports_recent_finished_and_skips_stale(client):
    app = client.app
    db = app.state.db
    now_dt = datetime.now().astimezone()
    recent_start = (now_dt - timedelta(seconds=20)).isoformat(timespec="seconds")
    recent_end = (now_dt - timedelta(seconds=5)).isoformat(timespec="seconds")
    stale_start = (now_dt - timedelta(minutes=10)).isoformat(timespec="seconds")
    stale_end = (now_dt - timedelta(minutes=8)).isoformat(timespec="seconds")

    ok_id = db.execute(
        "INSERT INTO monitor_runs(trigger_type, schedule_id, scope_label, status, total_rules, done_rules, "
        "passed_rules, failed_rules, error_rules, total_anomalies, current_step, started_at, finished_at, elapsed_ms) "
        "VALUES ('manual', NULL, '主键校验', 'succeeded', 2, 2, 2, 0, 0, 0, '完成', ?, ?, 15000)",
        (recent_start, recent_end),
    )
    err_id = db.execute(
        "INSERT INTO monitor_runs(trigger_type, schedule_id, scope_label, status, total_rules, done_rules, "
        "passed_rules, failed_rules, error_rules, total_anomalies, current_step, started_at, finished_at, elapsed_ms) "
        "VALUES ('manual', NULL, '异常测试', 'failed', 1, 1, 0, 0, 1, 0, 'Spark 连接失败', ?, ?, 3200)",
        (recent_start, recent_end),
    )
    stale_id = db.execute(
        "INSERT INTO monitor_runs(trigger_type, schedule_id, scope_label, status, total_rules, done_rules, "
        "passed_rules, failed_rules, error_rules, total_anomalies, current_step, started_at, finished_at, elapsed_ms) "
        "VALUES ('manual', NULL, '旧任务', 'succeeded', 1, 1, 1, 0, 0, 0, '完成', ?, ?, 1000)",
        (stale_start, stale_end),
    )

    exp_id = db.execute(
        "INSERT INTO exports(ds_id, name, status, created_at) VALUES ('ds1', '订单表', 'done', ?)",
        (recent_start,),
    )
    app.state.exports.finished[exp_id] = recent_end

    app.state.field_index.started_at = recent_start
    app.state.field_index.finished_at = now()
    app.state.field_index.last_status = "ok"

    r = client.get("/api/tasks/active")
    assert r.status_code == 200
    data = r.json()
    assert data["active"] == []
    recent = {item["id"]: item for item in data["recent"]}

    assert recent[f"monitor_run:{ok_id}"]["status"] == "ok"
    assert recent[f"monitor_run:{ok_id}"]["elapsedMs"] == 15000
    assert recent[f"monitor_run:{err_id}"]["status"] == "error"
    assert recent[f"monitor_run:{err_id}"]["error"] == "Spark 连接失败"
    assert f"monitor_run:{stale_id}" not in recent
    assert recent[f"export:{exp_id}"]["status"] == "ok"
    assert recent[f"lineage_index:{recent_start}"]["status"] == "ok"


def test_tasks_active_collects_monitor_group_runs(client):
    app = client.app
    db = app.state.db
    now_dt = datetime.now().astimezone()
    started = (now_dt - timedelta(seconds=15)).isoformat(timespec="seconds")
    finished = (now_dt - timedelta(seconds=3)).isoformat(timespec="seconds")

    gid = db.execute(
        "INSERT INTO monitor_groups(name, description, enabled, created_at, updated_at) "
        "VALUES ('测试监控组', '', 1, ?, ?)",
        (started, started),
    )
    running_id = db.execute(
        "INSERT INTO monitor_group_runs(group_id, trigger_type, schedule_id, scope_label, status, "
        "total_checks, done_checks, passed_checks, failed_checks, error_checks, total_anomalies, current_step, started_at) "
        "VALUES (?, 'manual', NULL, '全部校验项', 'running', 8, 3, 2, 1, 0, 5, '正在执行填写规范', ?)",
        (gid, started),
    )
    done_id = db.execute(
        "INSERT INTO monitor_group_runs(group_id, trigger_type, schedule_id, scope_label, status, "
        "total_checks, done_checks, passed_checks, failed_checks, error_checks, total_anomalies, current_step, started_at, finished_at, elapsed_ms) "
        "VALUES (?, 'schedule', 7, '定时巡检', 'succeeded', 4, 4, 4, 0, 0, 0, '完成', ?, ?, 12000)",
        (gid, started, finished),
    )

    r = client.get("/api/tasks/active")
    assert r.status_code == 200
    data = r.json()
    active_by_id = {item["id"]: item for item in data["active"]}
    recent_by_id = {item["id"]: item for item in data["recent"]}

    assert f"monitor_group_run:{running_id}" in active_by_id
    act = active_by_id[f"monitor_group_run:{running_id}"]
    assert act["path"] == f"/api/monitor/groups/{gid}/runs"
    assert "测试监控组" in act["label"]
    assert "3/8" in act["progressText"]
    assert act["page"] == "monitor"

    assert f"monitor_group_run:{done_id}" in recent_by_id
    rec = recent_by_id[f"monitor_group_run:{done_id}"]
    assert rec["path"] == "/api/monitor/schedules/7/run"
    assert rec["status"] == "ok"
    assert rec["elapsedMs"] == 12000

