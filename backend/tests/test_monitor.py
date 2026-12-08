import asyncio
import csv
import json
import time
from datetime import datetime
from pathlib import Path

import httpx
import pytest
import sqlglot

from backend.app.guan.auth import CST
from backend.app.services.monitor import MonitorService, compute_next_run
from backend.app.services.monitor_spark import LocalSparkCLI, csv_to_jsonl, resolve_spark_type
from backend.app.services.monitor_sql import (
    DEFAULT_SPECIAL_CHARS,
    MonitorError,
    compile_rule,
    compile_standard_pk_validation,
    validate_filter_sql,
    validate_filter_sql_with_info,
    validate_spark_regex,
)


SAMPLE_TABLE = {
    "id": 1,
    "datasetId": "s4c679b68385d4d6282ad32a",
    "datasetName": "ss_ods_feishu__md_base_master_data_df",
    "primaryKeys": ["商品编码"],
    "ignoreBlankRows": True,
    "filterSql": "",
    "columns": [
        {"name": "商品编码", "type": "STRING", "comment": ""},
        {"name": "商品名称", "type": "STRING", "comment": ""},
        {"name": "销售季", "type": "STRING", "comment": ""},
        {"name": "大分类", "type": "STRING", "comment": ""},
    ],
}

SAMPLE_STD_PK = {
    "id": 1,
    "name": "ERP 正品服饰商品编码",
    "datasetId": "f4349fa8e8a9d41eba87021e",
    "datasetName": "dwd_product_product_info_df",
    "primaryKeys": ["product_code"],
    "ignoreBlankRows": False,
    "filterSql": "is_b_product = 0",
    "columns": [
        {"name": "product_code", "type": "STRING", "comment": "产品编码"},
        {"name": "product_name", "type": "STRING", "comment": "产品名称"},
        {"name": "big_category", "type": "STRING", "comment": ""},
        {"name": "is_b_product", "type": "INT", "comment": ""},
    ],
}


def assert_valid_spark_sql(sql: str):
    assert "WITH " not in sql.upper()
    stmts = [s for s in sqlglot.parse(sql, read="spark") if s is not None]
    assert len(stmts) == 1


def test_filter_sql_validation():
    assert validate_filter_sql("is_b_product = 0 AND status <> 'deleted'") == "is_b_product = 0 AND status <> 'deleted'"
    assert validate_filter_sql("   ") == ""
    multiline = "is_b_product = 0 -- 排除B端\nAND COALESCE(TRIM(status), '') NOT IN ('deleted', 'a;b')\n/* 块注释 */"
    assert validate_filter_sql(multiline) == multiline
    assert validate_filter_sql("dt BETWEEN '2026-01-01' AND '2026-12-31' AND code RLIKE '^DT[0-9]+'")
    assert validate_filter_sql("is_active") == "is_active"

    # Leading AND (commonly pasted from SQL scripts) is auto-stripped cleanly
    user_pasted = """      and is_b_product=0
      and `big_category` in
          ('衬衫','裤装','毛衫','内搭','内衣','外套','鞋')
      and product_name not like '%B品%'
      and product_name not like '%瑕疵品%'
      and product_name not like '%淘汰%'
      and `product_code` not in ('0101ZLY029','0101ZLY081')"""
    norm, stripped = validate_filter_sql_with_info(user_pasted)
    assert stripped is True
    assert norm.startswith("is_b_product=0")
    assert "'0101ZLY081'" in norm

    norm_comment, stripped_comment = validate_filter_sql_with_info("-- 注释\n  AND is_b_product = 0")
    assert stripped_comment is True
    assert "is_b_product = 0" in norm_comment

    # Leading WHERE (even after AND) must be rejected explicitly
    for with_where in ("WHERE is_b_product = 0", "  where a = 1", "/* note */ WHERE a = 1", "AND WHERE a = 1"):
        with pytest.raises(MonitorError, match="WHERE"):
            validate_filter_sql(with_where)

    # Disallowed syntax: bare AND, double AND, comments-only, semicolons, paren breakout, extra clauses, subqueries, DML, non-predicate literals
    for bad in (
        "AND",
        "and   -- comment",
        "AND AND is_b_product = 0",
        "-- only comment",
        "/* only comment */",
        "1=1; DROP TABLE x",
        "is_b_product = 0;",
        "1=1 UNION SELECT 1",
        "id IN (SELECT id FROM t)",
        "EXISTS (SELECT 1 FROM t)",
        "SELECT * FROM t",
        "1=1) OR (1=1",
        "1=1) ORDER BY 1 --",
        "is_b_product = 0 ORDER BY id",
        "is_b_product = 0 LIMIT 10",
        "is_b_product = 0 GROUP BY id",
        "123",
        "'hello'",
        "a + 1",
        "status = 'unclosed",
    ):
        with pytest.raises(MonitorError):
            validate_filter_sql(bad)


def test_compile_multiline_filter_with_line_comment():
    table_with_comment_filter = {
        **SAMPLE_TABLE,
        "filterSql": "大分类 <> '测试' -- 忽略测试分类",
    }
    std_pk_with_comment = {
        **SAMPLE_STD_PK,
        "filterSql": "AND is_b_product = 0 -- 仅C端商品\nAND product_name NOT LIKE '%B品%' -- 排除B品",
    }
    compiled_pk = compile_rule(
        "primary_key",
        table_with_comment_filter,
        {"cleanSpecialChars": True},
        "spark_local",
        DEFAULT_SPECIAL_CHARS,
    )
    assert_valid_spark_sql(compiled_pk.summary_sql)
    assert_valid_spark_sql(compiled_pk.detail_sql)

    compiled_code = compile_rule(
        "invalid_code",
        table_with_comment_filter,
        {
            "standardPkId": 1,
            "fieldMapping": {"商品编码": "product_code"},
        },
        "spark_local",
        DEFAULT_SPECIAL_CHARS,
        standard_pk=std_pk_with_comment,
    )
    assert_valid_spark_sql(compiled_code.summary_sql)
    assert_valid_spark_sql(compiled_code.detail_sql)
    assert_valid_spark_sql(compiled_code.extra_queries["topInvalid"][0])
    assert compiled_code.meta["standardPkName"] == SAMPLE_STD_PK["name"]

    compiled_check = compile_standard_pk_validation(std_pk_with_comment, "spark_local", DEFAULT_SPECIAL_CHARS)
    assert_valid_spark_sql(compiled_check.summary_sql)
    assert_valid_spark_sql(compiled_check.sample_sql)

    compiled_diff = compile_rule(
        "multi_source_diff",
        table_with_comment_filter,
        {
            "targetDatasetId": "f4349fa8e8a9d41eba87021e",
            "targetDatasetName": "dwd_product_product_info_df",
            "targetKeyColumns": ["product_code"],
            "targetFilterSql": "is_b_product = 0 -- 末尾注释",
            "fieldMappings": [{"sourceField": "商品名称", "targetField": "product_name"}],
        },
        "guan_sql",
        DEFAULT_SPECIAL_CHARS,
    )
    assert_valid_spark_sql(compiled_diff.summary_sql)
    assert_valid_spark_sql(compiled_diff.detail_sql)


def test_api_validate_filter_endpoint(client):
    ok = client.post(
        "/api/monitor/validate-filter",
        json={"filterSql": "is_b_product = 0\nAND status <> 'deleted' -- 有效"},
    )
    assert ok.status_code == 200
    assert ok.json()["valid"] is True
    assert ok.json()["strippedLeadingAnd"] is False

    leading_and = client.post(
        "/api/monitor/validate-filter",
        json={"filterSql": "  and is_b_product = 0\n  and `big_category` in ('衬衫','裤装')"},
    )
    assert leading_and.status_code == 200
    assert leading_and.json()["valid"] is True
    assert leading_and.json()["strippedLeadingAnd"] is True
    assert leading_and.json()["normalized"].startswith("is_b_product = 0")

    empty = client.post("/api/monitor/validate-filter", json={"filterSql": "   "})
    assert empty.status_code == 200
    assert empty.json() == {"valid": True, "normalized": "", "strippedLeadingAnd": False}

    bad_where = client.post(
        "/api/monitor/validate-filter",
        json={"filterSql": "WHERE is_b_product = 0", "label": "标准来源表前置过滤条件"},
    )
    assert bad_where.status_code == 200
    assert bad_where.json()["valid"] is False
    assert "WHERE" in bad_where.json()["error"]

    bad_sub = client.post(
        "/api/monitor/validate-filter",
        json={"filterSql": "product_code IN (SELECT code FROM t)"},
    )
    assert bad_sub.status_code == 200
    assert bad_sub.json()["valid"] is False


@pytest.mark.parametrize("engine", ["spark_local", "guan_sql"])
def test_compile_all_six_modules_valid_spark_sql(engine):
    # 0. standard code validation SQL
    c_std = compile_standard_pk_validation(SAMPLE_STD_PK, engine, DEFAULT_SPECIAL_CHARS)
    assert_valid_spark_sql(c_std.summary_sql)
    assert_valid_spark_sql(c_std.sample_sql)

    # 1. primary_key (non-null PK duplicate check only)
    c_pk = compile_rule(
        "primary_key",
        SAMPLE_TABLE,
        {"cleanSpecialChars": True},
        engine,
        DEFAULT_SPECIAL_CHARS,
    )
    assert_valid_spark_sql(c_pk.summary_sql)
    assert_valid_spark_sql(c_pk.detail_sql)
    expected_ref = "monitor_db.`ds_s4c679b68385d4d6282ad32a`" if engine == "spark_local" else "`ss_ods_feishu__md_base_master_data_df`"
    assert expected_ref in c_pk.summary_sql
    assert c_pk.dataset_ids == [SAMPLE_TABLE["datasetId"]]

    # 2. invalid_code (standard code existence check on arbitrary column)
    c_ic = compile_rule(
        "invalid_code",
        SAMPLE_TABLE,
        {
            "standardPkId": 1,
            "fieldMapping": {"商品编码": "product_code"},
            "ignoreNull": True,
            "cleanSpecialChars": True,
        },
        engine,
        DEFAULT_SPECIAL_CHARS,
        standard_pk=SAMPLE_STD_PK,
    )
    assert_valid_spark_sql(c_ic.summary_sql)
    assert_valid_spark_sql(c_ic.detail_sql)
    assert_valid_spark_sql(c_ic.extra_queries["topInvalid"][0])
    assert expected_ref in c_ic.summary_sql
    assert len(c_ic.dataset_ids) == 2

    # Missing standard_pk for invalid_code must raise
    with pytest.raises(MonitorError, match="标准编码"):
        compile_rule(
            "invalid_code",
            SAMPLE_TABLE,
            {"fieldMapping": {"商品编码": "product_code"}},
            engine,
            DEFAULT_SPECIAL_CHARS,
        )

    # 3. content_logic (enum, visual_pattern, regex)
    for cfg in (
        {"field": "销售季", "mode": "enum", "allowedValues": ["春", "夏", "秋", "冬"], "ignoreNull": True},
        {"field": "商品编码", "mode": "visual_pattern", "patternType": "prefix", "patternValue": "DT", "ignoreNull": False},
        {"field": "商品编码", "mode": "visual_pattern", "patternType": "length_range", "minLength": 5, "maxLength": 20},
        {"field": "销售季", "mode": "visual_pattern", "patternType": "date_ymd"},
        {"field": "商品编码", "mode": "regex", "regex": "^[A-Z0-9]+$", "negate": False},
    ):
        c_cl = compile_rule("content_logic", SAMPLE_TABLE, cfg, engine, DEFAULT_SPECIAL_CHARS)
        assert_valid_spark_sql(c_cl.summary_sql)
        assert_valid_spark_sql(c_cl.detail_sql)
        assert_valid_spark_sql(c_cl.extra_queries["topInvalid"][0])

    # 3. format_spec (with both `any` and `edge` match modes)
    chars_mixed = [
        {**ch, "matchMode": "edge" if ch["code"] == "space" else ch["matchMode"]}
        for ch in DEFAULT_SPECIAL_CHARS
    ]
    c_fs = compile_rule(
        "format_spec",
        SAMPLE_TABLE,
        {"excludedFields": ["商品名称"]},
        engine,
        chars_mixed,
    )
    assert_valid_spark_sql(c_fs.summary_sql)
    assert_valid_spark_sql(c_fs.detail_sql)
    assert_valid_spark_sql(c_fs.extra_queries["byField"][0])
    assert_valid_spark_sql(c_fs.extra_queries["byChar"][0])
    assert "商品名称" not in c_fs.meta["monitoredFields"]

    # 4. multi_source_diff (normalized & strict)
    for norm_cmp in (True, False):
        c_ms = compile_rule(
            "multi_source_diff",
            SAMPLE_TABLE,
            {
                "targetDatasetId": "f4349fa8e8a9d41eba87021e",
                "targetDatasetName": "dwd_product_product_info_df",
                "targetKeyColumns": ["product_code"],
                "fieldMappings": [
                    {"sourceField": "商品名称", "targetField": "product_name"},
                    {"sourceField": "大分类", "targetField": "big_category"},
                ],
                "normalizeCompare": norm_cmp,
                "includeUnmatched": True,
            },
            engine,
            DEFAULT_SPECIAL_CHARS,
        )
        assert_valid_spark_sql(c_ms.summary_sql)
        assert_valid_spark_sql(c_ms.detail_sql)

    # 5. missing_value
    c_mv = compile_rule(
        "missing_value",
        SAMPLE_TABLE,
        {"excludedFields": [], "cleanWhitespace": True},
        engine,
        DEFAULT_SPECIAL_CHARS,
    )
    assert_valid_spark_sql(c_mv.summary_sql)
    assert_valid_spark_sql(c_mv.detail_sql)


def test_compile_composite_primary_key():
    comp_table = {
        **SAMPLE_TABLE,
        "primaryKeys": ["商品编码", "销售季"],
    }
    comp_std = {
        "id": 2,
        "name": "联合标准编码",
        "datasetId": "ref1",
        "datasetName": "ref_tbl",
        "primaryKeys": ["season", "code"],
        "ignoreBlankRows": False,
        "filterSql": "",
        "columns": [
            {"name": "code", "type": "STRING", "comment": ""},
            {"name": "season", "type": "STRING", "comment": ""},
        ],
    }
    compiled_pk = compile_rule(
        "primary_key",
        comp_table,
        {"cleanSpecialChars": True},
        "spark_local",
        DEFAULT_SPECIAL_CHARS,
    )
    assert_valid_spark_sql(compiled_pk.summary_sql)
    assert_valid_spark_sql(compiled_pk.detail_sql)
    assert "__pk_1" in compiled_pk.summary_sql

    compiled_code = compile_rule(
        "invalid_code",
        comp_table,
        {
            "standardPkId": 2,
            "fieldMapping": {"商品编码": "code", "销售季": "season"},
        },
        "spark_local",
        DEFAULT_SPECIAL_CHARS,
        standard_pk=comp_std,
    )
    assert_valid_spark_sql(compiled_code.summary_sql)
    assert_valid_spark_sql(compiled_code.detail_sql)
    assert "__code_1" in compiled_code.summary_sql
    assert "__ref_1" in compiled_code.summary_sql

    compiled_check = compile_standard_pk_validation(comp_std, "guan_sql", DEFAULT_SPECIAL_CHARS)
    assert_valid_spark_sql(compiled_check.summary_sql)
    assert_valid_spark_sql(compiled_check.sample_sql)

    # Disallow columns outside configured standard_pk
    with pytest.raises(MonitorError):
        compile_rule(
            "invalid_code",
            comp_table,
            {
                "standardPkId": 2,
                "fieldMapping": {"商品编码": "code", "销售季": "other_col"},
            },
            "spark_local",
            DEFAULT_SPECIAL_CHARS,
            standard_pk=comp_std,
        )


def test_csv_to_jsonl_preserves_null_empty_and_special_chars(tmp_path: Path):
    csv_path = tmp_path / "in.csv"
    jsonl_path = tmp_path / "out.jsonl"
    # Unquoted empty -> None, quoted "" -> empty string, embedded newline/space preserved.
    csv_path.write_text(
        '商品编码,商品名称\n'
        'A001," 户外\n战术裤 "\n'
        'A002,""\n'
        'A003,\n',
        encoding="utf-8-sig",
    )
    cols = [{"name": "商品编码"}, {"name": "商品名称"}]
    n = csv_to_jsonl(csv_path, jsonl_path, cols, max_rows=10)
    assert n == 3
    rows = [json.loads(line) for line in jsonl_path.read_text(encoding="utf-8").splitlines()]
    assert rows[0] == {"c0": "A001", "c1": " 户外\n战术裤 "}
    assert rows[1] == {"c0": "A002", "c1": ""}
    assert rows[2] == {"c0": "A003", "c1": None}


def test_compute_next_run_daily_and_interval():
    ref = datetime(2026, 11, 27, 13, 0, 0, tzinfo=CST)
    assert compute_next_run(True, "daily_times", ["12:15", "23:15"], None, after=ref) == "2026-11-27T23:15:00+08:00"
    late = datetime(2026, 11, 27, 23, 30, 0, tzinfo=CST)
    assert compute_next_run(True, "daily_times", ["12:15", "23:15"], None, after=late) == "2026-11-28T12:15:00+08:00"
    assert compute_next_run(True, "interval", [], 45, after=ref) == "2026-11-27T13:45:00+08:00"
    assert compute_next_run(False, "daily_times", ["12:15"], None, after=ref) is None


def test_api_f4_special_chars_and_f2_tables_and_run_flow(client, mock):
    # 1. F4 pre-seeded special characters exist on startup
    r = client.get("/api/monitor/special-chars")
    assert r.status_code == 200
    chars = r.json()
    assert len(chars) >= 10
    space_item = next(c for c in chars if c["code"] == "space")
    assert space_item["matchMode"] == "edge"
    assert space_item["usedForNullClean"] is True
    assert next(c for c in chars if c["code"] == "fullwidth_space")["matchMode"] == "edge"
    assert next(c for c in chars if c["code"] == "nbsp")["matchMode"] == "edge"

    # Toggle matchMode -> smart -> any, reject smart on non-space, then create & delete a custom char, then reset builtin
    upd = client.put(f"/api/monitor/special-chars/{space_item['id']}", json={"matchMode": "smart"})
    assert upd.status_code == 200
    assert upd.json()["matchMode"] == "smart"
    upd_any = client.put(f"/api/monitor/special-chars/{space_item['id']}", json={"matchMode": "any"})
    assert upd_any.status_code == 200
    assert upd_any.json()["matchMode"] == "any"
    assert client.delete(f"/api/monitor/special-chars/{space_item['id']}").status_code == 400

    tab_item = next(c for c in chars if c["code"] == "tab")
    bad_smart = client.put(f"/api/monitor/special-chars/{tab_item['id']}", json={"matchMode": "smart"})
    assert bad_smart.status_code == 400

    custom = client.post(
        "/api/monitor/special-chars",
        json={"name": "竖线", "charValue": "|", "displayToken": "[|]", "matchMode": "any"},
    )
    assert custom.status_code == 200
    assert client.delete(f"/api/monitor/special-chars/{custom.json()['id']}").status_code == 200

    reset = client.post("/api/monitor/special-chars/reset-defaults")
    assert reset.status_code == 200
    assert next(c for c in reset.json() if c["code"] == "space")["matchMode"] == "edge"

    # 2. F2 Monitored Table creation (mock Guandata detail API)
    mock.get("/api/data-source/ds1").mock(
        return_value=httpx.Response(
            200,
            json={
                "dsId": "ds1",
                "name": "订单表",
                "displayType": "FEISHU_SPREADSHEET",
                "dirPath": [{"dirName": "根目录"}, {"dirName": "销售"}],
                "columns": [
                    {"name": "商品编码", "fdType": "STRING", "annotation": "编码"},
                    {"name": "销售季", "fdType": "STRING", "annotation": ""},
                ],
                "utime": "2026-11-27 12:00:00",
            },
        )
    )
    t_resp = client.post(
        "/api/monitor/tables",
        json={"datasetId": "ds1", "primaryKeys": ["商品编码"]},
    )
    assert t_resp.status_code == 200
    tbl = t_resp.json()
    assert tbl["ignoreBlankRows"] is True
    assert tbl["primaryKeys"] == ["商品编码"]

    # 2.5 Standard Primary Key management: hard validation, one-table-multi-config, edit rules, 409 delete protection
    mock.get("/api/data-source/ds2").mock(
        return_value=httpx.Response(
            200,
            json={
                "dsId": "ds2",
                "name": "sku_dim",
                "displayType": "DATAFLOW",
                "dirPath": [{"dirName": "根目录"}, {"dirName": "商品"}],
                "columns": [
                    {"name": "product_code", "fdType": "STRING", "annotation": "商品编码"},
                    {"name": "product_name", "fdType": "STRING", "annotation": "商品名称"},
                    {"name": "is_b_product", "fdType": "INT", "annotation": ""},
                ],
                "utime": "2026-11-27 06:00:00",
            },
        )
    )
    mon = client.app.state.monitor
    run_counter = {"n": 0}
    std_check_state = {"mode": "dup", "calls": 0}

    async def fake_sync(ds_id, *, force_refresh=False, auto_start=True):
        return {
            "datasetId": ds_id,
            "datasetName": ds_id,
            "sparkTable": f"monitor_db.ds_{ds_id}",
            "action": "refreshed" if run_counter["n"] == 0 else "reused",
            "rowCount": 100,
            "sourceUtime": "2026-11-27 12:00:00",
            "syncedAt": "2026-11-27T16:00:00+08:00",
        }

    async def fake_exec(sql, columns, engine, dataset_ids, *, auto_start_spark=True):
        # Standard PK validation queries
        if "distinct_pk_count" in columns:
            std_check_state["calls"] += 1
            mode = std_check_state["mode"]
            if mode == "empty":
                return [{"total_rows": 0, "distinct_pk_count": 0, "null_pk_rows": 0, "dup_pk_groups": 0, "dup_pk_rows": 0}]
            if mode == "dup":
                return [{"total_rows": 102, "distinct_pk_count": 100, "null_pk_rows": 0, "dup_pk_groups": 1, "dup_pk_rows": 2}]
            if mode == "null":
                return [{"total_rows": 101, "distinct_pk_count": 100, "null_pk_rows": 1, "dup_pk_groups": 0, "dup_pk_rows": 0}]
            return [{"total_rows": 100, "distinct_pk_count": 100, "null_pk_rows": 0, "dup_pk_groups": 0, "dup_pk_rows": 0}]
        if "__anomaly_type" in columns and "product_code" in columns:
            return [
                {"__anomaly_type": "主键重复", "__pk_value": "DUP001", "__dup_count": 2, "product_code": "DUP001", "product_name": "重复商品", "is_b_product": 0}
            ]
        # Monitor rule queries (invalid_code)
        if "invalid_distinct" in columns:
            anom = 5 if run_counter["n"] == 1 else 2
            return [{
                "total_rows": 100,
                "null_rows": 0,
                "checked_rows": 100,
                "anomaly_rows": anom,
                "invalid_distinct": anom,
            }]
        if columns == ["value", "cnt"]:
            return [{"value": "BAD001", "cnt": 2}]
        return [
            {"__anomaly_type": "标准源不存在", "__pk_value": "BAD001", "__code_value": "BAD001", "商品编码": "BAD001", "销售季": "冬"}
        ]

    mon.spark.sync_dataset = fake_sync
    mon.spark.execute_query = fake_exec

    # Duplicate PKs in standard source must block creation with 400 + structured validation samples
    bad_dup = client.post(
        "/api/monitor/standard-pks",
        json={"name": "标准SKU", "datasetId": "ds2", "primaryKeys": ["product_code"]},
    )
    assert bad_dup.status_code == 400
    assert bad_dup.json()["code"] == "STANDARD_PK_VALIDATION_FAILED"
    assert bad_dup.json()["validation"]["dupPkGroups"] == 1
    assert bad_dup.json()["validation"]["sampleRows"][0]["__pk_value"] == "DUP001"
    assert client.get("/api/monitor/standard-pks").json() == []

    # Empty filtered result must also block creation
    std_check_state["mode"] = "empty"
    bad_empty = client.post(
        "/api/monitor/standard-pks",
        json={"name": "空集测试", "datasetId": "ds2", "primaryKeys": ["product_code"], "filterSql": "1 = 0"},
    )
    assert bad_empty.status_code == 400
    assert "0 行" in bad_empty.json()["message"]

    # Null PKs must also block creation
    std_check_state["mode"] = "null"
    bad_null = client.post(
        "/api/monitor/standard-pks",
        json={"name": "空值测试", "datasetId": "ds2", "primaryKeys": ["product_code"]},
    )
    assert bad_null.status_code == 400
    assert bad_null.json()["validation"]["nullPkRows"] == 1

    # Passing validation persists standard PK and normalizes leading AND
    std_check_state["mode"] = "ok"
    sp_resp = client.post(
        "/api/monitor/standard-pks",
        json={
            "name": "正品商品标准编码",
            "datasetId": "ds2",
            "primaryKeys": ["product_code"],
            "filterSql": "  and is_b_product = 0\n  and product_code not in ('0101ZLY029')",
        },
    )
    assert sp_resp.status_code == 200
    sp = sp_resp.json()
    assert sp["name"] == "正品商品标准编码"
    assert sp["filterSql"].startswith("is_b_product = 0")
    assert sp["lastValidationStatus"] == "passed"
    assert sp["lastValidation"]["distinctPkCount"] == 100

    # Same datasetId allowed again with different name/filter (one-table-multi-config)
    sp2_resp = client.post(
        "/api/monitor/standard-pks",
        json={
            "name": "全量商品标准编码",
            "datasetId": "ds2",
            "primaryKeys": ["product_code"],
        },
    )
    assert sp2_resp.status_code == 200
    assert sp2_resp.json()["id"] != sp["id"]
    # Duplicate name must return 409
    assert client.post(
        "/api/monitor/standard-pks",
        json={"name": "全量商品标准编码", "datasetId": "ds2", "primaryKeys": ["product_code"]},
    ).status_code == 409

    # Updating only description does NOT re-run Spark validation; updating filterSql DOES
    calls_before = std_check_state["calls"]
    upd_desc = client.put(f"/api/monitor/standard-pks/{sp['id']}", json={"description": "仅改备注"})
    assert upd_desc.status_code == 200
    assert std_check_state["calls"] == calls_before

    std_check_state["mode"] = "dup"
    upd_bad_flt = client.put(f"/api/monitor/standard-pks/{sp['id']}", json={"filterSql": ""})
    assert upd_bad_flt.status_code == 400
    assert std_check_state["calls"] == calls_before + 1

    # Revalidate endpoint persists failed status when upstream becomes dirty, then passed again
    reval_bad = client.post(f"/api/monitor/standard-pks/{sp['id']}/validate")
    assert reval_bad.status_code == 200
    assert reval_bad.json()["validation"]["valid"] is False
    assert reval_bad.json()["standardPk"]["lastValidationStatus"] == "failed"

    std_check_state["mode"] = "ok"
    reval_ok = client.post(f"/api/monitor/standard-pks/{sp['id']}/validate")
    assert reval_ok.status_code == 200
    assert reval_ok.json()["standardPk"]["lastValidationStatus"] == "passed"

    # 3. Create invalid_code rule referencing standardPkId & preview SQL
    rule_resp = client.post(
        "/api/monitor/rules",
        json={
            "module": "invalid_code",
            "name": "订单表异常编码监控",
            "tableId": tbl["id"],
            "anomalyKind": "definite",
            "config": {
                "standardPkId": sp["id"],
                "fieldMapping": {"商品编码": "product_code"},
            },
        },
    )
    assert rule_resp.status_code == 200
    rule = rule_resp.json()
    assert rule["standardPk"]["name"] == "正品商品标准编码"
    assert rule["standardPk"]["fieldMapping"] == {"商品编码": "product_code"}

    prev = client.post(
        "/api/monitor/rules/preview-sql",
        json={
            "module": "invalid_code",
            "tableId": tbl["id"],
            "engineOverride": "guan_sql",
            "config": rule["config"],
        },
    )
    assert prev.status_code == 200
    assert "`订单表`" in prev.json()["summarySql"]
    assert "`sku_dim`" in prev.json()["detailSql"]
    assert "0101ZLY029" in prev.json()["detailSql"]

    # Deleting referenced standard code must return 409 with referencing rule info
    del_in_use = client.delete(f"/api/monitor/standard-pks/{sp['id']}")
    assert del_in_use.status_code == 409
    assert del_in_use.json()["code"] == "STANDARD_PK_IN_USE"
    assert del_in_use.json()["referencingRules"][0]["name"] == "订单表异常编码监控"
    # Deleting unreferenced sp2 succeeds
    assert client.delete(f"/api/monitor/standard-pks/{sp2_resp.json()['id']}").status_code == 200

    # Deleting table in use without force must return 409
    assert client.delete(f"/api/monitor/tables/{tbl['id']}").status_code == 409

    # 4. Run twice with mocked Spark engine to verify BI summary, details, CSV export & deltaAnomalies

    for idx in (1, 2):
        run_counter["n"] = idx
        start_resp = client.post("/api/monitor/runs", json={"ruleIds": [rule["id"]]})
        assert start_resp.status_code == 200
        run_id = start_resp.json()["id"]
        for _ in range(40):
            cur = client.get(f"/api/monitor/runs/{run_id}").json()
            if cur["status"] != "running":
                break
            time.sleep(0.05)
        assert cur["status"] == "succeeded"

    dash = client.get("/api/monitor/dashboard").json()
    assert dash["kpis"]["totalAnomalies"] == 2
    assert dash["kpis"]["deltaAnomalies"] == -3  # 2 - 5 = -3
    assert len(dash["byTable"]) == 1
    assert dash["byTable"][0]["modules"]["invalid_code"]["status"] == "anomaly"

    res_id = dash["rules"][0]["latestResult"]["resultId"]
    detail = client.get(f"/api/monitor/results/{res_id}").json()
    assert detail["detailRows"][0]["__pk_value"] == "BAD001"

    csv_resp = client.get(f"/api/monitor/results/{res_id}/csv")
    assert csv_resp.status_code == 200
    assert "BAD001" in csv_resp.text

    # 5. Schedules CRUD + settings switch
    sc_resp = client.post(
        "/api/monitor/schedules",
        json={
            "name": "每日主数据巡检",
            "triggerType": "daily_times",
            "dailyTimes": ["12:15", "23:15"],
            "scopeType": "all",
            "scopeIds": [],
        },
    )
    assert sc_resp.status_code == 200
    assert sc_resp.json()["nextRunAt"] is not None

    st_resp = client.put("/api/monitor/settings", json={"defaultEngine": "guan_sql", "detailLimit": 1500})
    assert st_resp.status_code == 200
    assert st_resp.json()["defaultEngine"] == "guan_sql"
    assert st_resp.json()["detailLimit"] == 1500


def test_filter_regex_and_sql_compiler_bugfixes():
    # Alias & empty IN() must be rejected in WHERE filter
    for bad in ("a = 1 AS x", "a = 1 status", "code IN ()", "status NOT IN ()"):
        with pytest.raises(MonitorError):
            validate_filter_sql(bad)

    # Spark/Java regex validator supports Unicode property classes and rejects Python-only (?P<...>)
    assert validate_spark_regex(r"\p{Cntrl}") == r"\p{Cntrl}"
    assert validate_spark_regex(r"[\u2000-\u200F]") == r"[\u2000-\u200F]"
    assert validate_spark_regex(r"(?<tag>[A-Z]+)-\k<tag>") == r"(?<tag>[A-Z]+)-\k<tag>"
    for bad_re in (r"(?P<name>abc)", r"[unclosed", r"\p{}", r"\u12ZZ"):
        with pytest.raises(MonitorError):
            validate_spark_regex(bad_re)

    # primary_key uses normalized __pk_key for dup groups; invalid_code uses __code_key for invalid_distinct
    c_pk = compile_rule(
        "primary_key",
        SAMPLE_TABLE,
        {"cleanSpecialChars": True},
        "spark_local",
        DEFAULT_SPECIAL_CHARS,
    )
    assert "THEN t1.`__pk_key` END) AS `dup_pk_groups`" in c_pk.summary_sql
    assert_valid_spark_sql(c_pk.summary_sql)

    c_ic = compile_rule(
        "invalid_code",
        SAMPLE_TABLE,
        {"standardPkId": 1, "fieldMapping": {"商品编码": "product_code"}},
        "spark_local",
        DEFAULT_SPECIAL_CHARS,
        standard_pk=SAMPLE_STD_PK,
    )
    assert "THEN t1.`__code_key` END) AS `invalid_distinct`" in c_ic.summary_sql
    assert_valid_spark_sql(c_ic.summary_sql)

    # format_spec explodes __matched_codes (not Chinese '、') and uses \A...\z for regex edge mode
    chars_with_dunhao = [
        *DEFAULT_SPECIAL_CHARS,
        {
            "code": "custom_punct",
            "name": "顿号、引号混合",
            "category": "custom",
            "charValue": "[、\"']",
            "isRegex": True,
            "displayToken": "[标点]",
            "matchMode": "edge",
            "usedForNullClean": False,
            "enabled": True,
            "isBuiltin": False,
            "description": "",
            "sortOrder": 200,
        },
    ]
    c_fs = compile_rule("format_spec", SAMPLE_TABLE, {}, "spark_local", chars_with_dunhao)
    assert_valid_spark_sql(c_fs.extra_queries["byChar"][0])
    assert "SPLIT(h.`__matched_codes`, ',')" in c_fs.extra_queries["byChar"][0]
    assert ",a.*" not in c_fs.summary_sql
    assert c_fs.extra_queries["byChar"][1] == ["char_code", "cnt"]

    # content_logic validates ranges/regex, uses \A...\z anchors, and separates <NULL> from <空串>
    c_dig = compile_rule(
        "content_logic",
        SAMPLE_TABLE,
        {"field": "商品编码", "mode": "visual_pattern", "patternType": "digits_only"},
        "spark_local",
        DEFAULT_SPECIAL_CHARS,
    )
    assert "\\\\A[0-9]+\\\\z" in c_dig.summary_sql or "\\A[0-9]+\\z" in c_dig.summary_sql
    assert "<空串>" in c_dig.extra_queries["topInvalid"][0]
    assert_valid_spark_sql(c_dig.summary_sql)
    assert_valid_spark_sql(c_dig.extra_queries["topInvalid"][0])

    for bad_cfg in (
        {"field": "商品编码", "mode": "regex", "regex": "(?P<bad>abc)"},
        {"field": "商品编码", "mode": "visual_pattern", "patternType": "length_range", "minLength": -1},
        {"field": "商品编码", "mode": "visual_pattern", "patternType": "length_range", "minLength": 10, "maxLength": 5},
        {"field": "商品编码", "mode": "visual_pattern", "patternType": "number_range", "minValue": 100, "maxValue": 10},
        {"field": "商品编码", "mode": "visual_pattern", "patternType": "number_range", "minValue": float("inf")},
    ):
        with pytest.raises(MonitorError):
            compile_rule("content_logic", SAMPLE_TABLE, bad_cfg, "spark_local", DEFAULT_SPECIAL_CHARS)

    # multi_source_diff rejects empty/duplicate target keys, validates target columns, avoids sentinel string
    with pytest.raises(MonitorError):
        compile_rule(
            "multi_source_diff",
            SAMPLE_TABLE,
            {
                "targetDatasetId": "ds2",
                "targetDatasetName": "sku_dim",
                "targetKeyColumns": [""],
                "fieldMappings": [{"sourceField": "商品名称", "targetField": "product_name"}],
            },
            "spark_local",
            DEFAULT_SPECIAL_CHARS,
        )
    c_diff = compile_rule(
        "multi_source_diff",
        SAMPLE_TABLE,
        {
            "targetDatasetId": "ds2",
            "targetDatasetName": "sku_dim",
            "targetKeyColumns": ["product_code"],
            "fieldMappings": [{"sourceField": "商品名称", "targetField": "product_name"}],
            "normalizeCompare": True,
        },
        "spark_local",
        DEFAULT_SPECIAL_CHARS,
        target_columns=[{"name": "product_code"}, {"name": "product_name"}],
    )
    assert "__DV_NULL__" not in c_diff.summary_sql
    assert "<=>" in c_diff.summary_sql
    assert_valid_spark_sql(c_diff.summary_sql)


def test_spark_type_map_and_cli_file_execution(monkeypatch):
    assert resolve_spark_type({"name": "flag", "fdType": "BOOL"}) == "boolean"
    assert resolve_spark_type({"name": "dt", "fdType": "DATETIME"}) == "timestamp"
    assert resolve_spark_type({"name": "txt", "fdType": "VARCHAR"}) == "string"

    calls = []

    def fake_run(self, args, timeout=None, stage="spark"):
        rec = {"args": args}
        if "-f" in args:
            f_idx = args.index("-f")
            rec["file"] = args[f_idx + 1]
            rec["sql"] = Path(args[f_idx + 1]).read_text(encoding="utf-8")
        else:
            e_idx = args.index("-e")
            rec["sql"] = args[e_idx + 1]
        calls.append(rec)
        return ["1"]

    monkeypatch.setattr(LocalSparkCLI, "_run", fake_run)
    cli = LocalSparkCLI(command="spark-local")
    # Short SQL uses -e cleanly
    assert cli.sql_lines("SELECT 1") == ["1"]
    assert "-e" in calls[0]["args"]
    # Huge SQL spills to -f temp file and cleans up afterwards
    huge_sql = "SELECT '" + ("x" * 140_000) + "'"
    assert cli.sql_lines(huge_sql) == ["1"]
    assert "-f" in calls[1]["args"]
    assert not Path(calls[1]["file"]).exists()


def test_strip_sql_line_comments_and_beeline_helpers():
    from backend.app.services.monitor_spark import (
        _clean_beeline_file_output,
        _extract_spark_error,
        strip_sql_line_comments,
    )

    sql = (
        "/* dv_perf:1:step_2 */\n"
        "SELECT '--keep-single' AS a -- drop comment; with semi\n"
        "  ,'it''s -- still string' AS b\n"
        "  ,'esc\\'--still' AS c\n"
        '  ,"--keep-double" AS d\n'
        "  ,`col--name` AS e /* keep -- block */\n"
        "FROM t\n"
        "  -- full line comment\n"
        "WHERE 1=1"
    )
    cleaned = strip_sql_line_comments(sql)
    assert "/* dv_perf:1:step_2 */" in cleaned
    assert "'--keep-single'" in cleaned
    assert "'it''s -- still string'" in cleaned
    assert "'esc\\'--still'" in cleaned
    assert '"--keep-double"' in cleaned
    assert "`col--name`" in cleaned
    assert "/* keep -- block */" in cleaned
    assert "drop comment" not in cleaned
    assert "full line comment" not in cleaned
    # Line count stays aligned for Spark error reporting
    assert len(cleaned.splitlines()) == len(sql.splitlines())

    # Spark 4.x beeline -f glued `null` artifact cleanup (vertical & tsv2)
    f_out = (
        "\n"
        "null                                                   \n"
        "null___DV_MARK_SF___  ___DV_MARK_SF___\n"
        "\n"
        "null                                                   \n"
        "null\n"
        "null                                                   \n"
        "nullplan  == Physical Plan ==\n"
        "null_value_in_data\n"
        "null                                                   \n"
        "null1\n"
    )
    f_cleaned = _clean_beeline_file_output(f_out)
    assert "___DV_MARK_SF___  ___DV_MARK_SF___" in f_cleaned
    assert "plan  == Physical Plan ==" in f_cleaned
    assert "null_value_in_data" in f_cleaned
    assert "\n1" in f_cleaned
    assert "null___DV_MARK" not in f_cleaned

    # Error extraction prefers root cause header over trailing Java stack trace
    stderr = (
        "WARNING: Using incubator modules: jdk.incubator.vector\n"
        "Error: org.apache.hive.service.cli.HiveSQLException: Error running query: "
        "[PARSE_SYNTAX_ERROR] org.apache.spark.sql.catalyst.parser.ParseException:\n"
        "[PARSE_SYNTAX_ERROR] Syntax error at or near end of input. SQLSTATE: 42601 (line 2, pos 14)\n"
        "== SQL ==\n"
        "with tmp1 as (\n"
        "at org.apache.spark.sql.classic.SparkSession.sql(SparkSession.scala:591)\n"
        "at java.base/jdk.internal.vm.ScopedValueContainer.call(ScopedValueContainer.java:147)\n"
        "at org.apache.spark.sql.hive.thriftserver.SparkExecuteStatementOperation.run(Op.scala:232)\n"
        "... 25 more (state=42601,code=0)\n"
    )
    msg = _extract_spark_error(stderr)
    assert "PARSE_SYNTAX_ERROR" in msg
    assert "line 2, pos 14" in msg
    assert "at org.apache.spark.sql.classic.SparkSession.sql" not in msg
    assert "ScopedValueContainer" not in msg


def test_monitor_integrity_disable_broken_rule_and_scheduler_fixes(client, mock):
    mock.get("/api/data-source/ds1").mock(
        return_value=httpx.Response(
            200,
            json={
                "dsId": "ds1",
                "name": "订单表",
                "displayType": "FEISHU_SPREADSHEET",
                "columns": [
                    {"name": "商品编码", "fdType": "STRING", "annotation": ""},
                    {"name": "销售季", "fdType": "STRING", "annotation": ""},
                ],
                "utime": "2026-11-28 08:00:00",
            },
        )
    )
    mock.get("/api/data-source/ds2").mock(
        return_value=httpx.Response(
            200,
            json={
                "dsId": "ds2",
                "name": "sku_dim",
                "displayType": "DATAFLOW",
                "columns": [
                    {"name": "product_code", "fdType": "STRING", "annotation": ""},
                    {"name": "season", "fdType": "STRING", "annotation": ""},
                ],
                "utime": "2026-11-28 08:00:00",
            },
        )
    )
    mon = client.app.state.monitor

    async def fake_sync(ds_id, *, force_refresh=False, auto_start=True):
        return {
            "datasetId": ds_id,
            "datasetName": ds_id,
            "sparkTable": f"monitor_db.ds_{ds_id}",
            "action": "reused",
            "rowCount": 10,
            "sourceUtime": "2026-11-28 08:00:00",
            "syncedAt": "2026-11-28T09:00:00+08:00",
        }

    async def fake_exec(sql, columns, engine, dataset_ids, *, auto_start_spark=True):
        if "distinct_pk_count" in columns:
            return [{"total_rows": 10, "distinct_pk_count": 10, "null_pk_rows": 0, "dup_pk_groups": 0, "dup_pk_rows": 0}]
        if "char_code" in columns:
            return [{"char_code": "space", "cnt": 2}]
        if "total_hits" in columns:
            return [{"total_rows": 10, "anomaly_rows": 1, "total_hits": 2, "affected_fields": 1}]
        if "__raw_value" in columns:
            return [
                {"__pk_value": "A1", "__field_name": "销售季", "__matched_chars": "半角空格", "__raw_value": " 春"},
                {"__pk_value": "A2", "__field_name": "销售季", "__matched_chars": "半角空格", "__raw_value": " 夏"},
            ]
        return []

    mon.spark.sync_dataset = fake_sync
    mon.spark.execute_query = fake_exec

    # Duplicate PKs rejected on monitored table creation
    dup_tbl = client.post("/api/monitor/tables", json={"datasetId": "ds1", "primaryKeys": ["商品编码", "商品编码"]})
    assert dup_tbl.status_code == 400

    tbl = client.post("/api/monitor/tables", json={"datasetId": "ds1", "primaryKeys": ["商品编码"]}).json()

    # Standard code with guan_sql override auto-promotes invalid_code rule when rule uses default engine
    sp = client.post(
        "/api/monitor/standard-pks",
        json={"name": "大表标准编码", "datasetId": "ds2", "primaryKeys": ["product_code"], "engineOverride": "guan_sql"},
    ).json()

    ic_rule = client.post(
        "/api/monitor/rules",
        json={
            "module": "invalid_code",
            "name": "异常编码校验",
            "tableId": tbl["id"],
            "anomalyKind": "definite",
            "config": {"standardPkId": sp["id"], "fieldMapping": {"商品编码": "product_code"}},
        },
    ).json()
    assert ic_rule["effectiveEngine"] == "guan_sql"

    # Deleting standard code while referenced by invalid_code rule returns 409; deleting rule unlocks it
    assert client.delete(f"/api/monitor/standard-pks/{sp['id']}").status_code == 409
    assert client.delete(f"/api/monitor/rules/{ic_rule['id']}").status_code == 200
    assert client.delete(f"/api/monitor/standard-pks/{sp['id']}").status_code == 200

    # With pure primary_key duplicate rule, changing non-empty PK count is allowed, but clearing PKs is still locked
    pk_rule = client.post(
        "/api/monitor/rules",
        json={
            "module": "primary_key",
            "name": "主键重复",
            "tableId": tbl["id"],
            "config": {"cleanSpecialChars": True},
        },
    ).json()
    assert pk_rule["anomalyKind"] == "definite"
    assert client.put(f"/api/monitor/tables/{tbl['id']}", json={"primaryKeys": ["商品编码", "销售季"]}).status_code == 200
    clear_pk = client.put(f"/api/monitor/tables/{tbl['id']}", json={"primaryKeys": []})
    assert clear_pk.status_code == 409
    assert clear_pk.json()["code"] == "TABLE_PK_ARITY_LOCKED"
    assert client.put(f"/api/monitor/tables/{tbl['id']}", json={"primaryKeys": ["商品编码"]}).status_code == 200

    # Even if a rule becomes broken (column dropped from table), user must still be able to disable it
    cl_rule = client.post(
        "/api/monitor/rules",
        json={
            "module": "content_logic",
            "name": "销售季校验",
            "tableId": tbl["id"],
            "anomalyKind": "definite",
            "config": {"field": "销售季", "mode": "enum", "allowedValues": ["春", "夏"]},
        },
    ).json()
    mon.db.execute(
        "UPDATE monitor_tables SET columns_json = ? WHERE id = ?",
        (json.dumps([{"name": "商品编码", "type": "STRING", "comment": ""}], ensure_ascii=False), tbl["id"]),
    )
    disable_resp = client.put(f"/api/monitor/rules/{cl_rule['id']}", json={"enabled": False})
    assert disable_resp.status_code == 200
    assert disable_resp.json()["enabled"] is False
    # Re-enabling a broken rule still validates and rejects cleanly
    assert client.put(f"/api/monitor/rules/{cl_rule['id']}", json={"enabled": True}).status_code == 400

    # Restore columns & verify exact detail_truncated + byChar code->name mapping + module+tableId run
    mon.db.execute(
        "UPDATE monitor_tables SET columns_json = ? WHERE id = ?",
        (
            json.dumps(
                [
                    {"name": "商品编码", "type": "STRING", "comment": ""},
                    {"name": "销售季", "type": "STRING", "comment": ""},
                ],
                ensure_ascii=False,
            ),
            tbl["id"],
        ),
    )
    fs_rule = client.post(
        "/api/monitor/rules",
        json={"module": "format_spec", "name": "规范校验", "tableId": tbl["id"], "anomalyKind": "definite", "config": {}},
    ).json()
    # Empty ruleIds list must return 400, NOT run all rules
    assert client.post("/api/monitor/runs", json={"ruleIds": []}).status_code == 400

    run_resp = client.post("/api/monitor/runs", json={"module": "format_spec", "tableId": tbl["id"]})
    assert run_resp.status_code == 200
    run_id = run_resp.json()["id"]
    for _ in range(40):
        cur = client.get(f"/api/monitor/runs/{run_id}").json()
        if cur["status"] != "running":
            break
        time.sleep(0.05)
    assert cur["status"] == "succeeded"
    assert cur["totalRules"] == 1
    res = client.get(f"/api/monitor/results/{cur['results'][0]['id']}").json()
    assert res["detailTruncated"] is False
    assert res["summary"]["byChar"] == [{"label": "半角空格", "count": 2}]

    # Null patches on settings/special-chars return 400 instead of 500; builtin char_value cannot be corrupted
    assert client.put("/api/monitor/settings", json={"detailLimit": None}).status_code == 400
    lf_char = next(c for c in client.get("/api/monitor/special-chars").json() if c["code"] == "lf")
    upd_lf = client.put(f"/api/monitor/special-chars/{lf_char['id']}", json={"name": "换行符", "charValue": ""})
    assert upd_lf.status_code == 200
    assert upd_lf.json()["charValue"] == "\n"

    # Schedule pruning on rule delete + empty scope_ids safety + interval upper bound
    assert client.post(
        "/api/monitor/schedules",
        json={"name": "过大间隔", "triggerType": "interval", "intervalMinutes": 999999, "scopeType": "all"},
    ).status_code == 400
    sc = client.post(
        "/api/monitor/schedules",
        json={"name": "单规则计划", "triggerType": "interval", "intervalMinutes": 30, "scopeType": "rules", "scopeIds": [fs_rule["id"]]},
    ).json()
    assert client.delete(f"/api/monitor/rules/{fs_rule['id']}").status_code == 200
    sc_after = next(s for s in client.get("/api/monitor/schedules").json() if s["id"] == sc["id"])
    assert sc_after["scopeIds"] == []
    assert sc_after["enabled"] is False
    # _resolve_schedule_rules handles empty scope_ids without SQLite syntax error
    raw_sc = mon.db.one("SELECT * FROM monitor_schedules WHERE id = ?", (sc["id"],))
    assert mon._resolve_schedule_rules(raw_sc) == []


@pytest.mark.parametrize("engine", ["spark_local", "guan_sql"])
def test_compile_and_summarize_primary_key_uniqueness_only(engine):
    compiled = compile_rule(
        "primary_key",
        SAMPLE_TABLE,
        {"cleanSpecialChars": True},
        engine,
        DEFAULT_SPECIAL_CHARS,
    )
    assert_valid_spark_sql(compiled.summary_sql)
    assert_valid_spark_sql(compiled.detail_sql)
    assert compiled.dataset_ids == [SAMPLE_TABLE["datasetId"]]
    assert compiled.meta["cleanSpecialChars"] is True
    assert compiled.summary_columns == [
        "total_rows",
        "null_pk_rows",
        "checked_rows",
        "dup_pk_groups",
        "dup_pk_rows",
        "anomaly_rows",
    ]
    # Primary key duplicate check skips null PKs and never joins standard source
    assert "t1.`__pk_is_null` = 0 AND t1.`__dup_count` > 1" in compiled.detail_sql
    for dead_token in ("__is_invalid", "invalid_pk_rows", "标准源不存在", "主键为空"):
        assert dead_token not in compiled.summary_sql
        assert dead_token not in compiled.detail_sql

    summary, total, anom, should_fetch, expected = MonitorService._build_summary(
        compiled,
        {
            "total_rows": 100,
            "null_pk_rows": 2,
            "checked_rows": 98,
            "dup_pk_groups": 2,
            "dup_pk_rows": 4,
            "anomaly_rows": 4,
        },
        {},
    )
    assert total == 100
    assert anom == 4  # null PKs skipped, only duplicates count
    assert should_fetch is True
    assert expected == 4
    assert summary["nullPkRows"] == 2
    assert summary["checkedRows"] == 98
    assert summary["dupPkGroups"] == 2
    assert summary["dupPkRows"] == 4
    assert summary["passRate"] == round(94 / 98, 6)
    assert summary["breakdown"] == [
        {"label": "主键重复", "count": 4},
    ]


def test_compile_invalid_code_arbitrary_and_composite_mapping():
    comp_table = {
        **SAMPLE_TABLE,
        "primaryKeys": ["年月", "商品编码"],
        "columns": [
            {"name": "年月", "type": "STRING", "comment": ""},
            {"name": "商品编码", "type": "STRING", "comment": ""},
            {"name": "备用编码", "type": "STRING", "comment": ""},
            {"name": "销售季", "type": "STRING", "comment": ""},
        ],
    }
    no_pk_table = {
        **comp_table,
        "primaryKeys": [],
    }
    single_std = {
        "id": 1,
        "name": "ERP 正品服饰商品编码",
        "datasetId": "ref1",
        "datasetName": "dwd_product_product_info_df",
        "primaryKeys": ["product_code"],
        "ignoreBlankRows": False,
        "filterSql": "",
        "columns": [
            {"name": "product_code", "type": "STRING", "comment": "商品编码"},
        ],
    }
    # Works on non-PK column AND on a table with no primaryKeys at all!
    for tbl_case, src_col in ((comp_table, "商品编码"), (comp_table, "备用编码"), (no_pk_table, "备用编码")):
        for engine in ("spark_local", "guan_sql"):
            compiled = compile_rule(
                "invalid_code",
                tbl_case,
                {
                    "standardPkId": 1,
                    "fieldMapping": {src_col: "product_code"},
                    "ignoreNull": True,
                },
                engine,
                DEFAULT_SPECIAL_CHARS,
                standard_pk=single_std,
            )
            assert_valid_spark_sql(compiled.summary_sql)
            assert_valid_spark_sql(compiled.detail_sql)
            assert_valid_spark_sql(compiled.extra_queries["topInvalid"][0])
            assert "a.`__code_0` = ref.`__ref_0`" in compiled.summary_sql
            assert "__ref_1" not in compiled.summary_sql
            assert "THEN t1.`__code_key` END) AS `invalid_distinct`" in compiled.summary_sql
            assert compiled.meta["referenceKeyColumns"] == ["product_code"]
            assert compiled.meta["fieldMapping"] == [{"field": src_col, "standardField": "product_code"}]

    # ignoreNull=False flags null codes as invalid too
    c_strict_null = compile_rule(
        "invalid_code",
        comp_table,
        {"standardPkId": 1, "fieldMapping": {"备用编码": "product_code"}, "ignoreNull": False},
        "spark_local",
        DEFAULT_SPECIAL_CHARS,
        standard_pk=single_std,
    )
    assert_valid_spark_sql(c_strict_null.summary_sql)
    assert_valid_spark_sql(c_strict_null.detail_sql)
    assert "编码为空" in c_strict_null.detail_sql

    # Validation error cases
    bad_configs = [
        {"fieldMapping": {}},
        {"fieldMapping": {"年月": ""}},
        {"fieldMapping": {"不存在列": "product_code"}},
        {"fieldMapping": {"商品编码": "other_col"}},
        {"fieldMapping": {"年月": "product_code", "商品编码": "product_code"}},
        {},
    ]
    for bad in bad_configs:
        with pytest.raises(MonitorError):
            compile_rule(
                "invalid_code",
                comp_table,
                {"standardPkId": 1, **bad},
                "spark_local",
                DEFAULT_SPECIAL_CHARS,
                standard_pk=single_std,
            )

    # 2-field composite standard code mapping on arbitrary columns
    dual_std = {
        "id": 2,
        "name": "商品+销售季",
        "datasetId": "ref2",
        "datasetName": "ref_tbl",
        "primaryKeys": ["product_code", "season"],
        "ignoreBlankRows": False,
        "filterSql": "",
        "columns": [
            {"name": "product_code", "type": "STRING", "comment": ""},
            {"name": "season", "type": "STRING", "comment": ""},
        ],
    }
    compiled_dual = compile_rule(
        "invalid_code",
        comp_table,
        {
            "standardPkId": 2,
            "fieldMapping": {"备用编码": "product_code", "销售季": "season"},
        },
        "spark_local",
        DEFAULT_SPECIAL_CHARS,
        standard_pk=dual_std,
    )
    assert_valid_spark_sql(compiled_dual.summary_sql)
    assert_valid_spark_sql(compiled_dual.detail_sql)
    assert "a.`__code_0` = ref.`__ref_0` AND a.`__code_1` = ref.`__ref_1`" in compiled_dual.summary_sql
    assert compiled_dual.meta["fieldMapping"] == [
        {"field": "备用编码", "standardField": "product_code"},
        {"field": "销售季", "standardField": "season"},
    ]
    # Unmapped second standard field must fail
    with pytest.raises(MonitorError):
        compile_rule(
            "invalid_code",
            comp_table,
            {
                "standardPkId": 2,
                "fieldMapping": {"备用编码": "product_code"},
            },
            "spark_local",
            DEFAULT_SPECIAL_CHARS,
            standard_pk=dual_std,
        )


def test_api_invalid_code_field_mapping_and_rename(client, mock):
    mock.get("/api/data-source/ds_plan").mock(
        return_value=httpx.Response(
            200,
            json={
                "dsId": "ds_plan",
                "name": "货架场销售计划",
                "displayType": "DIRECT",
                "dirPath": [{"dirName": "测试目录"}],
                "columns": [
                    {"name": "年月", "fdType": "STRING", "annotation": ""},
                    {"name": "商品编码", "fdType": "STRING", "annotation": ""},
                    {"name": "计划销量", "fdType": "DOUBLE", "annotation": ""},
                ],
                "utime": "2026-11-30 10:00:00",
            },
        )
    )
    mock.get("/api/data-source/ds_std_prod").mock(
        return_value=httpx.Response(
            200,
            json={
                "dsId": "ds_std_prod",
                "name": "dwd_product_product_info_df",
                "displayType": "DIRECT",
                "dirPath": [{"dirName": "标准主数据"}],
                "columns": [
                    {"name": "product_code", "fdType": "STRING", "annotation": "商品编码"},
                    {"name": "sku_code", "fdType": "STRING", "annotation": "备用编码"},
                ],
                "utime": "2026-11-30 10:00:00",
            },
        )
    )

    mon = client.app.state.monitor

    async def fake_sync(ds_id, *, force_refresh=False, auto_start=True):
        return {
            "datasetId": ds_id,
            "datasetName": ds_id,
            "sparkTable": f"monitor_db.ds_{ds_id}",
            "action": "refreshed",
            "rowCount": 100,
            "sourceUtime": "2026-11-30 10:00:00",
            "syncedAt": "2026-11-30T10:00:00+08:00",
        }

    async def fake_exec(sql, columns, engine, dataset_ids, *, auto_start_spark=True):
        if "distinct_pk_count" in columns:
            return [{"total_rows": 100, "distinct_pk_count": 100, "null_pk_rows": 0, "dup_pk_groups": 0, "dup_pk_rows": 0}]
        return []

    mon.spark.sync_dataset = fake_sync
    mon.spark.execute_query = fake_exec

    tbl = client.post(
        "/api/monitor/tables",
        json={"datasetId": "ds_plan", "primaryKeys": ["年月", "商品编码"]},
    ).json()
    std = client.post(
        "/api/monitor/standard-pks",
        json={"name": "ERP正品编码", "datasetId": "ds_std_prod", "primaryKeys": ["product_code"]},
    ).json()

    # Creating invalid_code rule without fieldMapping fails with 400
    bad = client.post(
        "/api/monitor/rules",
        json={
            "module": "invalid_code",
            "name": "货架场销售计划 · 异常编码",
            "tableId": tbl["id"],
            "anomalyKind": "definite",
            "config": {"standardPkId": std["id"]},
        },
    )
    assert bad.status_code == 400

    # Creating invalid_code rule with fieldMapping succeeds and strips empty entries
    ok = client.post(
        "/api/monitor/rules",
        json={
            "module": "invalid_code",
            "name": "货架场销售计划 · 异常编码",
            "tableId": tbl["id"],
            "anomalyKind": "definite",
            "config": {
                "standardPkId": std["id"],
                "fieldMapping": {"年月": "", "商品编码": "product_code"},
            },
        },
    )
    assert ok.status_code == 200
    rule = ok.json()
    assert rule["config"]["fieldMapping"] == {"商品编码": "product_code"}
    assert rule["standardPk"]["fieldMapping"] == {"商品编码": "product_code"}

    # Preview SQL reflects join and fieldMapping metadata
    prev = client.post(
        "/api/monitor/rules/preview-sql",
        json={
            "module": "invalid_code",
            "tableId": tbl["id"],
            "config": rule["config"],
        },
    )
    assert prev.status_code == 200
    pdata = prev.json()
    assert "a.`__code_0` = ref.`__ref_0`" in pdata["summarySql"]
    assert "__ref_1" not in pdata["summarySql"]
    assert pdata["meta"]["fieldMapping"] == [{"field": "商品编码", "standardField": "product_code"}]

    # Updating standard code's field at same arity auto-remaps referencing rule's fieldMapping
    upd = client.put(
        f"/api/monitor/standard-pks/{std['id']}",
        json={"primaryKeys": ["sku_code"]},
    )
    assert upd.status_code == 200
    refreshed = next(r for r in client.get("/api/monitor/rules").json() if r["id"] == rule["id"])
    assert refreshed["config"]["fieldMapping"] == {"商品编码": "sku_code"}


def test_legacy_db_migration_for_sql_standard_pk_and_group_schedules(tmp_path: Path):
    import sqlite3
    from backend.app.db import Database

    db_path = tmp_path / "legacy_monitor.db"
    conn = sqlite3.connect(db_path)
    conn.executescript(
        """
        CREATE TABLE monitor_standard_pks (
            id                      INTEGER PRIMARY KEY AUTOINCREMENT,
            name                    TEXT NOT NULL UNIQUE,
            dataset_id              TEXT NOT NULL,
            dataset_name            TEXT NOT NULL,
            display_type            TEXT NOT NULL DEFAULT '',
            dir_path                TEXT NOT NULL DEFAULT '',
            columns_json            TEXT NOT NULL DEFAULT '[]',
            primary_keys_json       TEXT NOT NULL DEFAULT '[]',
            ignore_blank_rows       INTEGER NOT NULL DEFAULT 0,
            filter_sql              TEXT NOT NULL DEFAULT '',
            engine_override         TEXT,
            description             TEXT NOT NULL DEFAULT '',
            last_validation_status  TEXT NOT NULL DEFAULT 'unknown',
            last_validation_json    TEXT NOT NULL DEFAULT '{}',
            last_validated_at       TEXT,
            source_utime            TEXT NOT NULL DEFAULT '',
            created_at              TEXT NOT NULL,
            updated_at              TEXT NOT NULL
        );
        INSERT INTO monitor_standard_pks(
            name, dataset_id, dataset_name, primary_keys_json, created_at, updated_at
        ) VALUES ('旧标准主键', 'ds_old', 'old_table', '["id"]', '2026-11-29T10:00:00+08:00', '2026-11-29T10:00:00+08:00');

        CREATE TABLE monitor_schedules (
            id               INTEGER PRIMARY KEY AUTOINCREMENT,
            name             TEXT NOT NULL,
            enabled          INTEGER NOT NULL DEFAULT 1,
            trigger_type     TEXT NOT NULL CHECK (trigger_type IN ('daily_times','interval')),
            daily_times_json TEXT NOT NULL DEFAULT '[]',
            interval_minutes INTEGER,
            scope_type       TEXT NOT NULL DEFAULT 'all'
                             CHECK (scope_type IN ('all','modules','tables','rules')),
            scope_ids_json   TEXT NOT NULL DEFAULT '[]',
            force_refresh    INTEGER NOT NULL DEFAULT 0,
            last_run_at      TEXT,
            next_run_at      TEXT,
            created_at       TEXT NOT NULL,
            updated_at       TEXT NOT NULL
        );
        INSERT INTO monitor_schedules(
            name, trigger_type, daily_times_json, scope_type, scope_ids_json, created_at, updated_at
        ) VALUES ('旧计划', 'daily_times', '["12:15"]', 'all', '[]', '2026-11-29T10:00:00+08:00', '2026-11-29T10:00:00+08:00');
        """
    )
    conn.commit()
    conn.close()

    migrated = Database(db_path)
    spk = migrated.one("SELECT * FROM monitor_standard_pks WHERE name='旧标准主键'")
    assert spk is not None
    assert spk["source_mode"] == "table"
    assert spk["custom_sql"] == ""
    assert spk["strict_unique"] == 0

    old_sc = migrated.one("SELECT * FROM monitor_schedules WHERE name='旧计划'")
    assert old_sc is not None
    assert old_sc["scope_type"] == "all"

    # Now scope_type = 'groups' must be accepted by rebuilt CHECK constraint
    migrated.execute(
        "INSERT INTO monitor_schedules(name, trigger_type, daily_times_json, scope_type, scope_ids_json, created_at, updated_at) "
        "VALUES ('组定时计划', 'daily_times', '[\"12:15\"]', 'groups', '[1]', '2026-11-30T10:00:00+08:00', '2026-11-30T10:00:00+08:00')"
    )
    grp_sc = migrated.one("SELECT * FROM monitor_schedules WHERE name='组定时计划'")
    assert grp_sc is not None and grp_sc["scope_type"] == "groups"
    assert migrated.all("SELECT * FROM monitor_groups") == []


@pytest.mark.parametrize("engine", ["spark_local", "guan_sql"])
def test_parse_and_compile_custom_sql_standard_pk(engine):
    from backend.app.services.monitor_sql import parse_and_resolve_standard_pk_sql

    datasets = {
        "dwd_product_product_info_df": [
            {"id": "f4349fa8e8a9d41eba87021e", "name": "dwd_product_product_info_df"}
        ],
        "dim_brand": [
            {"id": "ds_brand_01", "name": "dim_brand"}
        ],
    }

    def lookup(name: str):
        return datasets.get(name, [])

    # Unaliased table reference with qualified column preserves original name as alias on spark_local rewrite
    parsed = parse_and_resolve_standard_pk_sql(
        "SELECT DISTINCT dwd_product_product_info_df.ly_product_code_list "
        "FROM dwd_product_product_info_df WHERE 1=1;",
        lookup,
    )
    assert len(parsed["sourceDatasets"]) == 1
    assert parsed["sourceDatasets"][0]["datasetId"] == "f4349fa8e8a9d41eba87021e"
    assert "monitor_db.`ds_f4349fa8e8a9d41eba87021e` AS `dwd_product_product_info_df`" in parsed["sparkLocalSql"]
    assert parsed["guanSql"].endswith("WHERE 1=1")

    # Explicit alias & CTE exclusion
    cte_parsed = parse_and_resolve_standard_pk_sql(
        "WITH base AS (SELECT ly_product_code_list, brand_id FROM dwd_product_product_info_df) "
        "SELECT DISTINCT b.ly_product_code_list FROM base b JOIN dim_brand br ON b.brand_id = br.id",
        lookup,
    )
    assert {d["datasetId"] for d in cte_parsed["sourceDatasets"]} == {"f4349fa8e8a9d41eba87021e", "ds_brand_01"}
    assert "AS br" in cte_parsed["sparkLocalSql"] or "AS `br`" in cte_parsed["sparkLocalSql"]

    # Disallowed statements / unknown table
    for bad_sql in (
        "DROP TABLE dwd_product_product_info_df",
        "DELETE FROM dwd_product_product_info_df",
        "SELECT 1; SELECT 2",
        "SELECT col FROM nonexistent_dataset",
    ):
        with pytest.raises(MonitorError):
            parse_and_resolve_standard_pk_sql(bad_sql, lookup)

    # Compile validation & primary_key check in SQL mode (set semantics + strict mode)
    sql_std_pk = {
        "id": 99,
        "name": "ERP 品号清单",
        "sourceMode": "sql",
        "datasetId": "",
        "datasetName": "",
        "customSql": parsed["normalizedSql"],
        "guanSql": parsed["guanSql"],
        "sparkLocalSql": parsed["sparkLocalSql"],
        "sourceDatasets": parsed["sourceDatasets"],
        "primaryKeys": ["ly_product_code_list"],
        "ignoreBlankRows": True,
        "strictUnique": False,
        "filterSql": "",
        "columns": [{"name": "ly_product_code_list", "type": "STRING", "comment": ""}],
    }
    v_comp = compile_standard_pk_validation(sql_std_pk, engine, DEFAULT_SPECIAL_CHARS)
    assert_valid_spark_sql(v_comp.summary_sql)
    assert_valid_spark_sql(v_comp.sample_sql)
    assert "raw_rows" in v_comp.summary_columns
    assert "ignored_null_rows" in v_comp.summary_columns
    assert v_comp.dataset_ids == ["f4349fa8e8a9d41eba87021e"]

    tbl_pinhao = {
        **SAMPLE_TABLE,
        "primaryKeys": ["品号"],
        "columns": [{"name": "品号", "type": "STRING", "comment": ""}],
    }
    code_comp = compile_rule(
        "invalid_code",
        tbl_pinhao,
        {
            "standardPkId": 99,
            "fieldMapping": {"品号": "ly_product_code_list"},
        },
        engine,
        DEFAULT_SPECIAL_CHARS,
        standard_pk=sql_std_pk,
    )
    assert_valid_spark_sql(code_comp.summary_sql)
    assert_valid_spark_sql(code_comp.detail_sql)
    assert_valid_spark_sql(code_comp.extra_queries["topInvalid"][0])
    assert code_comp.meta["standardPkSourceMode"] == "sql"
    assert set(code_comp.dataset_ids) == {"s4c679b68385d4d6282ad32a", "f4349fa8e8a9d41eba87021e"}


def test_api_custom_sql_standard_pk_set_semantics_and_strict_mode(client):
    app = client.app
    db = app.state.db
    mon = app.state.monitor

    # Register dataset in local catalog so SQL resolver finds it
    db.execute(
        "INSERT OR REPLACE INTO datasets(ds_id, name, dir_path, display_type, description, row_count, col_count, utime, synced_at) "
        "VALUES ('ds_prod', 'dwd_product_product_info_df', '数仓', 'DATAFLOW', '', 8132, 2, '2026-11-30 06:00:00', '2026-11-30T08:00:00+08:00')"
    )

    async def fake_probe(sql, engine, dataset_ids, *, auto_start_spark=True):
        return [{"name": "ly_product_code_list", "type": "STRING", "comment": ""}]

    async def fake_sync(ds_id, *, force_refresh=False, auto_start=True):
        return {
            "datasetId": ds_id,
            "datasetName": "dwd_product_product_info_df",
            "sparkTable": f"monitor_db.ds_{ds_id}",
            "action": "reused",
            "rowCount": 8132,
            "sourceUtime": "2026-11-30 06:00:00",
            "syncedAt": "2026-11-30T08:00:00+08:00",
        }

    async def fake_exec(sql, columns, engine, dataset_ids, *, auto_start_spark=True):
        if "distinct_pk_count" in columns:
            return [{
                "raw_rows": 6697,
                "ignored_null_rows": 1,
                "total_rows": 6696,
                "distinct_pk_count": 6695,
                "null_pk_rows": 0,
                "dup_pk_groups": 1,
                "dup_pk_rows": 2,
            }]
        return [
            {"__anomaly_type": "主键重复", "__pk_value": "E01 V2.0", "__dup_count": 2, "ly_product_code_list": "E01 V2.0  "},
        ]

    mon.spark.probe_sql_columns = fake_probe
    mon.spark.sync_dataset = fake_sync
    mon.spark.execute_query = fake_exec

    sql_text = "select distinct ly_product_code_list from dwd_product_product_info_df where 1=1;"

    # 1. Probe SQL columns
    probe_r = client.post("/api/monitor/standard-pks/probe-sql", json={"customSql": sql_text})
    assert probe_r.status_code == 200
    pdata = probe_r.json()
    assert [c["name"] for c in pdata["columns"]] == ["ly_product_code_list"]
    assert pdata["sourceDatasets"][0]["datasetId"] == "ds_prod"

    # 2. Set semantics (ignoreBlankRows=True, strictUnique=False) passes with TRIM collision info
    val_set = client.post(
        "/api/monitor/standard-pks/validate",
        json={
            "sourceMode": "sql",
            "customSql": sql_text,
            "primaryKeys": ["ly_product_code_list"],
            "ignoreBlankRows": True,
            "strictUnique": False,
        },
    )
    assert val_set.status_code == 200
    vset = val_set.json()
    assert vset["valid"] is True
    assert vset["rawRows"] == 6697
    assert vset["ignoredNullRows"] == 1
    assert vset["distinctPkCount"] == 6695
    assert vset["dupPkGroups"] == 1

    # 3. Strict mode (strictUnique=True) rejects the TRIM duplicate
    bad_strict = client.post(
        "/api/monitor/standard-pks",
        json={
            "name": "严格品号清单",
            "sourceMode": "sql",
            "customSql": sql_text,
            "primaryKeys": ["ly_product_code_list"],
            "ignoreBlankRows": True,
            "strictUnique": True,
        },
    )
    assert bad_strict.status_code == 400
    assert bad_strict.json()["code"] == "STANDARD_PK_VALIDATION_FAILED"

    # 4. Creating with set semantics persists properly
    ok_r = client.post(
        "/api/monitor/standard-pks",
        json={
            "name": "ERP 品号清单",
            "sourceMode": "sql",
            "customSql": sql_text,
            "primaryKeys": ["ly_product_code_list"],
            "ignoreBlankRows": True,
            "strictUnique": False,
        },
    )
    assert ok_r.status_code == 200
    spk = ok_r.json()
    assert spk["sourceMode"] == "sql"
    assert spk["strictUnique"] is False
    assert spk["sourceDatasets"][0]["datasetName"] == "dwd_product_product_info_df"
    assert spk["lastValidationStatus"] == "passed"


def test_api_monitor_groups_full_lifecycle_isolation_and_schedules(client, mock):
    app = client.app
    db = app.state.db
    mon = app.state.monitor

    # Mock Guandata dataset details for two monitored tables and a SQL source dataset
    mock.get("/api/data-source/ds_base").mock(
        return_value=httpx.Response(
            200,
            json={
                "dsId": "ds_base",
                "name": "ss_ods_feishu__md_base_master_data_df",
                "displayType": "FEISHU_SPREADSHEET",
                "dirPath": [{"dirName": "根目录"}, {"dirName": "ODS"}],
                "columns": [
                    {"name": "商品编码", "fdType": "STRING", "annotation": ""},
                    {"name": "品号", "fdType": "STRING", "annotation": ""},
                    {"name": "销售季", "fdType": "STRING", "annotation": ""},
                    {"name": "大IP名称", "fdType": "STRING", "annotation": ""},
                ],
                "utime": "2026-11-30 12:00:00",
            },
        )
    )
    mock.get("/api/data-source/ds_time").mock(
        return_value=httpx.Response(
            200,
            json={
                "dsId": "ds_time",
                "name": "ss_ods_feishu__md_time_master_data_df",
                "displayType": "FEISHU_SPREADSHEET",
                "dirPath": [{"dirName": "根目录"}, {"dirName": "ODS"}],
                "columns": [
                    {"name": "销售季", "fdType": "STRING", "annotation": ""},
                    {"name": "品号", "fdType": "STRING", "annotation": ""},
                    {"name": "计划投店时间", "fdType": "STRING", "annotation": ""},
                ],
                "utime": "2026-11-30 12:00:00",
            },
        )
    )
    db.execute(
        "INSERT OR REPLACE INTO datasets(ds_id, name, dir_path, display_type, description, row_count, col_count, utime, synced_at) "
        "VALUES ('ds_prod_sql', 'dwd_product_product_info_df', '数仓', 'DATAFLOW', '', 8132, 2, '2026-11-30 06:00:00', '2026-11-30T08:00:00+08:00')"
    )

    async def fake_probe(sql, engine, dataset_ids, *, auto_start_spark=True):
        return [{"name": "ly_product_code_list", "type": "STRING", "comment": ""}]

    async def fake_sync(ds_id, *, force_refresh=False, auto_start=True):
        return {
            "datasetId": ds_id,
            "datasetName": ds_id,
            "sparkTable": f"monitor_db.ds_{ds_id}",
            "action": "reused",
            "rowCount": 100,
            "sourceUtime": "2026-11-30 12:00:00",
            "syncedAt": "2026-11-30T12:05:00+08:00",
        }

    async def fake_exec(sql, columns, engine, dataset_ids, *, auto_start_spark=True):
        if "distinct_pk_count" in columns:
            return [{
                "raw_rows": 500,
                "ignored_null_rows": 0,
                "total_rows": 500,
                "distinct_pk_count": 500,
                "null_pk_rows": 0,
                "dup_pk_groups": 0,
                "dup_pk_rows": 0,
            }]
        if "null_pk_rows" in columns:
            return [{
                "total_rows": 100,
                "null_pk_rows": 0,
                "checked_rows": 100,
                "dup_pk_groups": 0,
                "dup_pk_rows": 0,
                "anomaly_rows": 0,
            }]
        if "invalid_distinct" in columns:
            return [{
                "total_rows": 100,
                "null_rows": 0,
                "checked_rows": 100,
                "anomaly_rows": 2,
                "invalid_distinct": 2,
            }]
        if "miss_0" in columns:
            return [{"total_rows": 100, "anomaly_rows": 3, "miss_0": 0, "miss_1": 3}]
        if "total_hits" in columns:
            return [{"total_rows": 100, "anomaly_rows": 1, "total_hits": 1, "affected_fields": 1}]
        if columns == ["field", "cnt"]:
            return [{"field": "品号", "cnt": 1}]
        if columns == ["char_code", "cnt"]:
            return [{"char_code": "space", "cnt": 1}]
        if columns == ["value", "cnt"]:
            return [{"value": "未知季", "cnt": 4}]
        if "total_rows" in columns:
            return [{"total_rows": 100, "anomaly_rows": 4}]
        return [{"__pk_value": "P001", "__anomaly_type": "测试异常"}]

    mon.spark.probe_sql_columns = fake_probe
    mon.spark.sync_dataset = fake_sync
    mon.spark.execute_query = fake_exec

    # Pre-existing standalone table & standalone rule (must stay completely isolated!)
    t_base = client.post("/api/monitor/tables", json={"datasetId": "ds_base", "primaryKeys": ["商品编码"]}).json()
    standalone_rule = client.post(
        "/api/monitor/rules",
        json={
            "module": "content_logic",
            "name": "销售季test",
            "tableId": t_base["id"],
            "anomalyKind": "definite",
            "config": {"field": "销售季", "mode": "enum", "allowedValues": ["春", "夏", "秋", "冬"]},
        },
    ).json()

    # Create SQL standard PK for group PK check
    spk_pinhao = client.post(
        "/api/monitor/standard-pks",
        json={
            "name": "ERP 品号清单",
            "sourceMode": "sql",
            "customSql": "SELECT DISTINCT ly_product_code_list FROM dwd_product_product_info_df",
            "primaryKeys": ["ly_product_code_list"],
            "ignoreBlankRows": True,
            "strictUnique": False,
        },
    ).json()

    # 1. Create Monitor Group
    grp = client.post(
        "/api/monitor/groups",
        json={"name": "飞书主数据测试监控组", "description": "测试组"},
    ).json()
    gid = grp["id"]
    assert grp["name"] == "飞书主数据测试监控组"

    # 2. Add existing monitored table + quick-add new table via datasetId
    g1 = client.post(f"/api/monitor/groups/{gid}/tables", json={"tableId": t_base["id"]}).json()
    assert len(g1["tables"]) == 1
    gt_base_id = g1["tables"][0]["id"]

    g2 = client.post(
        f"/api/monitor/groups/{gid}/tables",
        json={"datasetId": "ds_time", "primaryKeys": ["销售季", "品号"], "ignoreBlankRows": True},
    ).json()
    assert len(g2["tables"]) == 2
    gt_time = next(t for t in g2["tables"] if t["table"]["datasetId"] == "ds_time")
    gt_time_id = gt_time["id"]

    # Monitor tables list now includes ds_time and reports groupCount=1 for both
    all_tables = client.get("/api/monitor/tables").json()
    assert len(all_tables) == 2
    assert all(t["groupCount"] == 1 for t in all_tables)

    # 3. Batch-fields save preserves check IDs across edits
    bf1 = client.put(
        f"/api/monitor/groups/{gid}/tables/{gt_time_id}/batch-fields",
        json={
            "formatSpec": {"selectedFields": ["销售季", "品号"]},
            "missingValue": {"selectedFields": ["计划投店时间"], "cleanWhitespace": True},
        },
    ).json()
    time_checks_1 = next(t for t in bf1["tables"] if t["id"] == gt_time_id)["checks"]
    fs_id_1 = next(c["id"] for c in time_checks_1 if c["module"] == "format_spec")
    mv_id_1 = next(c["id"] for c in time_checks_1 if c["module"] == "missing_value")

    bf2 = client.put(
        f"/api/monitor/groups/{gid}/tables/{gt_time_id}/batch-fields",
        json={
            "formatSpec": {"selectedFields": ["品号"]},
            "missingValue": {"selectedFields": ["品号", "计划投店时间"], "cleanWhitespace": True},
        },
    ).json()
    time_checks_2 = next(t for t in bf2["tables"] if t["id"] == gt_time_id)["checks"]
    assert next(c["id"] for c in time_checks_2 if c["module"] == "format_spec") == fs_id_1
    assert next(c["id"] for c in time_checks_2 if c["module"] == "missing_value") == mv_id_1

    # 4. Create primary_key (dup only), invalid_code (mapped to SQL standard code) & content_logic check
    pk_r = client.post(
        f"/api/monitor/groups/{gid}/tables/{gt_time_id}/checks",
        json={
            "module": "primary_key",
            "name": "时间表主键重复",
            "config": {"cleanSpecialChars": True},
        },
    )
    assert pk_r.status_code == 200
    ic_r = client.post(
        f"/api/monitor/groups/{gid}/tables/{gt_time_id}/checks",
        json={
            "module": "invalid_code",
            "name": "时间表品号异常编码",
            "anomalyKind": "definite",
            "config": {
                "standardPkId": spk_pinhao["id"],
                "fieldMapping": {"品号": "ly_product_code_list"},
            },
        },
    )
    assert ic_r.status_code == 200
    cl_r = client.post(
        f"/api/monitor/groups/{gid}/tables/{gt_base_id}/checks",
        json={
            "module": "content_logic",
            "fieldName": "销售季",
            "name": "销售季校验",
            "anomalyKind": "definite",
            "config": {"field": "销售季", "mode": "enum", "allowedValues": ["春", "夏", "秋", "冬"]},
        },
    )
    assert cl_r.status_code == 200

    # Preview SQL inside group for invalid_code
    prev = client.post(
        "/api/monitor/groups/preview-sql",
        json={
            "groupId": gid,
            "groupTableId": gt_time_id,
            "module": "invalid_code",
            "config": {
                "standardPkId": spk_pinhao["id"],
                "fieldMapping": {"品号": "ly_product_code_list"},
            },
        },
    )
    assert prev.status_code == 200
    assert prev.json()["meta"]["standardPkSourceMode"] == "sql"

    # Reference protection: cannot delete SQL standard code or table while referenced by group
    del_spk = client.delete(f"/api/monitor/standard-pks/{spk_pinhao['id']}")
    assert del_spk.status_code == 409
    assert del_spk.json()["code"] == "STANDARD_PK_IN_USE"
    assert len(del_spk.json()["referencingRules"]) == 1
    assert del_spk.json()["referencingRules"][0].get("kind") == "group_check"

    del_tbl = client.delete(f"/api/monitor/tables/{gt_time['tableId']}")
    assert del_tbl.status_code == 409

    # 5. Execute Monitor Group run & verify results + fieldStats + CSV + history
    run_start = client.post(f"/api/monitor/groups/{gid}/runs", json={})
    assert run_start.status_code == 200
    run_id = run_start.json()["id"]
    for _ in range(50):
        run_cur = client.get(f"/api/monitor/group-runs/{run_id}").json()
        if run_cur["status"] != "running":
            break
        time.sleep(0.05)
    assert run_cur["status"] == "succeeded"
    assert run_cur["totalChecks"] == 5
    assert run_cur["errorChecks"] == 0
    assert len(run_cur["results"]) == 5

    g_detail = client.get(f"/api/monitor/groups/{gid}").json()
    assert g_detail["kpis"]["checkCount"] == 5
    # missing_value has 3/100 (3% < 25% default warn threshold) -> passed/low, so pk(0) + invalid_code(2) + fmt(1) + cl(4) count in anomaly totals
    assert g_detail["kpis"]["totalAnomalies"] == 2 + 1 + 4
    time_tbl_detail = next(t for t in g_detail["tables"] if t["id"] == gt_time_id)
    assert time_tbl_detail["modules"]["primary_key"]["status"] == "passed"
    assert time_tbl_detail["modules"]["invalid_code"]["status"] == "anomaly"
    assert time_tbl_detail["modules"]["invalid_code"]["anomalyRows"] == 2
    assert time_tbl_detail["fieldStats"]["品号"]["formatSpecHits"] == 1
    assert time_tbl_detail["fieldStats"]["计划投店时间"]["missingCount"] == 3
    assert time_tbl_detail["fieldStats"]["计划投店时间"]["missingTotalRows"] == 100
    assert time_tbl_detail["fieldStats"]["计划投店时间"]["missingSeverity"] == "low"
    assert time_tbl_detail["modules"]["missing_value"]["status"] == "passed"
    assert time_tbl_detail["modules"]["missing_value"]["severity"] == "low"
    assert time_tbl_detail["modules"]["missing_value"]["displayAnomalyRows"] == 3
    assert time_tbl_detail["modules"]["missing_value"]["displayTotalRows"] == 100

    anom_res = next(r for r in run_cur["results"] if r["anomalyRows"] > 0)
    hist = client.get(f"/api/monitor/group-checks/{anom_res['checkId']}/history").json()
    assert len(hist) == 1
    res_detail = client.get(f"/api/monitor/group-results/{anom_res['id']}").json()
    assert res_detail["groupId"] == gid
    csv_r = client.get(f"/api/monitor/group-results/{anom_res['id']}/csv")
    assert csv_r.status_code == 200
    assert "P001" in csv_r.text

    # 6. STRICT ISOLATION check: standalone monitor_rules / monitor_runs / dashboard are untouched!
    standalone_rules = client.get("/api/monitor/rules").json()
    assert [r["id"] for r in standalone_rules] == [standalone_rule["id"]]
    assert client.get("/api/monitor/runs").json() == []
    dash = client.get("/api/monitor/dashboard").json()
    assert dash["kpis"]["enabledRuleCount"] == 1
    assert dash["kpis"]["executedRuleCount"] == 0

    # 7. Group Schedule creation, manual trigger, and pruning on group delete
    g_sched = client.post(
        "/api/monitor/schedules",
        json={
            "name": "监控组午间巡检",
            "triggerType": "daily_times",
            "dailyTimes": ["12:15"],
            "scopeType": "groups",
            "scopeIds": [gid],
        },
    )
    assert g_sched.status_code == 200
    sid = g_sched.json()["id"]

    trig = client.post(f"/api/monitor/schedules/{sid}/run")
    assert trig.status_code == 200
    assert trig.json()["runKind"] == "group"
    sched_run_id = trig.json()["id"]
    for _ in range(50):
        sr = client.get(f"/api/monitor/group-runs/{sched_run_id}").json()
        if sr["status"] != "running":
            break
        time.sleep(0.05)
    assert sr["status"] == "succeeded"
    assert sr["scheduleId"] == sid

    # Delete group -> schedule scopeIds pruned & table groupCount returns to 0
    assert client.delete(f"/api/monitor/groups/{gid}").status_code == 200
    sched_after = next(s for s in client.get("/api/monitor/schedules").json() if s["id"] == sid)
    assert sched_after["scopeIds"] == []
    assert all(t["groupCount"] == 0 for t in client.get("/api/monitor/tables").json())


def test_smart_space_regex_and_predicate():
    import re
    from backend.app.services.monitor_sql import SMART_SPACE_INVALID_REGEX, special_char_predicate

    # Java/Spark regex uses \z for strict end-of-input; Python re uses \Z.
    pat = re.compile(SMART_SPACE_INVALID_REGEX.replace("\\z", "\\Z"))

    # Allowed natural word spaces (EN-EN, ZH-EN, EN-ZH, NUM-EN, EN-NUM)
    allowed_samples = [
        "Combat AR 战斗",
        "Combat AR 战斗-半开拉链",
        "二代轻羽隐风150 PRO美丽诺羊毛POLO",
        "北极星B4级弹力功能上衣 GENI",
        "三代阿波罗POWER DRY 速干T恤",
        "北极星 x IDPA精准射击战术POLO",
        "GEN 3",
        "无空格值",
    ]
    for sample in allowed_samples:
        assert pat.search(sample) is None, f"Should allow: {sample!r}"

    # Disallowed spaces (leading/trailing, double, punctuation-adjacent, ZH-ZH, NUM-NUM, ZH-NUM)
    disallowed_samples = [
        "abc- 012",
        "DT16 -PA015",
        " abc-012",
        "Combat AR ",
        " ",
        "Combat  AR",
        "Combat AR  战斗",
        "第二代北极星N-3B极地防寒服 修身版",
        "北极星 B4级 超轻量便携风衣",
        "2025 12",
        "北极星 150",
        "Combat AR 战斗 ",
        "战斗 -半开拉链",
    ]
    for sample in disallowed_samples:
        assert pat.search(sample) is not None, f"Should flag: {sample!r}"

    space_ch = next(c for c in DEFAULT_SPECIAL_CHARS if c["code"] == "space")
    assert space_ch["matchMode"] == "edge"
    pred_edge = special_char_predicate("item.v", space_ch)
    assert "INSTR" in pred_edge and "SUBSTRING" in pred_edge
    pred_smart = special_char_predicate("item.v", {**space_ch, "matchMode": "smart"})
    assert "RLIKE" in pred_smart

    compiled = compile_rule("format_spec", SAMPLE_TABLE, {}, "spark_local", DEFAULT_SPECIAL_CHARS)
    assert_valid_spark_sql(compiled.summary_sql)
    assert_valid_spark_sql(compiled.detail_sql)


def test_seed_migrates_builtin_spaces_to_edge_once(client):
    svc = client.app.state.monitor
    # Simulate a pre-upgrade DB where space was 'smart' and fullwidth_space/nbsp were 'any'
    svc.db.execute("UPDATE monitor_special_chars SET match_mode = 'smart' WHERE code = 'space'")
    svc.db.execute("UPDATE monitor_special_chars SET match_mode = 'any' WHERE code IN ('fullwidth_space', 'nbsp')")
    svc.db.execute("DELETE FROM meta WHERE key = 'monitor_spaces_edge_migrated'")

    svc.seed()
    by_code = {c["code"]: c for c in svc.list_special_chars()}
    assert by_code["space"]["matchMode"] == "edge"
    assert by_code["fullwidth_space"]["matchMode"] == "edge"
    assert by_code["nbsp"]["matchMode"] == "edge"

    # If user explicitly switches back to 'smart' or 'any', subsequent seed() must respect it
    svc.update_special_char(by_code["space"]["id"], {"matchMode": "smart"})
    svc.update_special_char(by_code["nbsp"]["id"], {"matchMode": "any"})
    svc.seed()
    by_code_manual = {c["code"]: c for c in svc.list_special_chars()}
    assert by_code_manual["space"]["matchMode"] == "smart"
    assert by_code_manual["nbsp"]["matchMode"] == "any"


def test_ratio_threshold_validation_and_classification():
    from backend.app.services.monitor import (
        DEFAULT_RATIO_THRESHOLDS,
        classify_ratio_severity,
        evaluate_ratio_status,
        normalize_ratio_threshold_pair,
    )

    assert DEFAULT_RATIO_THRESHOLDS["missing_value"] == {"warnRate": 0.25, "criticalRate": 0.50}
    assert DEFAULT_RATIO_THRESHOLDS["multi_source_diff"] == {"warnRate": 0.25, "criticalRate": 0.50}

    assert normalize_ratio_threshold_pair({"warnRate": 0.1, "criticalRate": 0.3}) == {"warnRate": 0.1, "criticalRate": 0.3}
    assert normalize_ratio_threshold_pair({"warnRate": 0, "criticalRate": 0}) == {"warnRate": 0.0, "criticalRate": 0.0}
    assert normalize_ratio_threshold_pair({"warnRate": 0.25, "criticalRate": 0.25}) == {"warnRate": 0.25, "criticalRate": 0.25}

    for bad in [
        {"warnRate": 0.6, "criticalRate": 0.5},
        {"warnRate": -0.1, "criticalRate": 0.5},
        {"warnRate": 0.2, "criticalRate": 1.2},
        {"warnRate": True, "criticalRate": 0.5},
        {"warnRate": 0.2},
        "invalid",
    ]:
        with pytest.raises(MonitorError):
            normalize_ratio_threshold_pair(bad)

    th = {"warnRate": 0.25, "criticalRate": 0.50}
    assert classify_ratio_severity(0.0, th, 0) == "ok"
    assert classify_ratio_severity(0.01, th, 1) == "low"
    assert classify_ratio_severity(0.2499, th, 25) == "low"
    assert classify_ratio_severity(0.25, th, 25) == "warn"
    assert classify_ratio_severity(0.4999, th, 49) == "warn"
    assert classify_ratio_severity(0.50, th, 50) == "critical"
    assert classify_ratio_severity(0.75, th, 75) == "critical"

    # Zero-tolerance threshold: >0% immediately hits warn/critical
    zt = {"warnRate": 0.0, "criticalRate": 0.2}
    assert classify_ratio_severity(0.0, zt, 0) == "ok"
    assert classify_ratio_severity(0.01, zt, 1) == "warn"
    assert classify_ratio_severity(0.20, zt, 20) == "critical"

    assert evaluate_ratio_status("missing_value", "passed", 0, 100, 0.0, th) == ("passed", "ok")
    assert evaluate_ratio_status("missing_value", "passed", 10, 100, 0.10, th) == ("passed", "low")
    assert evaluate_ratio_status("missing_value", "passed", 25, 100, 0.25, th) == ("anomaly", "warn")
    assert evaluate_ratio_status("missing_value", "passed", 75, 100, 0.75, th) == ("anomaly", "critical")
    assert evaluate_ratio_status("multi_source_diff", "error", 0, 0, 0.0, th) == ("error", "error")
    # Empty table is ok/passed
    assert evaluate_ratio_status("missing_value", "passed", 0, 0, 0.0, th) == ("passed", "ok")


def test_api_ratio_thresholds_live_reevaluation_standalone_and_groups(client, mock):
    mon = client.app.state.monitor

    mock.get("/api/data-source/ds_ratio_src").mock(
        return_value=httpx.Response(
            200,
            json={
                "dsId": "ds_ratio_src",
                "name": "ods_ratio_src",
                "displayType": "FEISHU_SPREADSHEET",
                "dirPath": [{"dirName": "ODS"}],
                "columns": [
                    {"name": "品号", "fdType": "STRING", "annotation": ""},
                    {"name": "季节", "fdType": "STRING", "annotation": ""},
                    {"name": "价格", "fdType": "STRING", "annotation": ""},
                ],
                "utime": "2026-12-01 09:00:00",
            },
        )
    )
    mock.get("/api/data-source/ds_ratio_tgt").mock(
        return_value=httpx.Response(
            200,
            json={
                "dsId": "ds_ratio_tgt",
                "name": "ods_ratio_tgt",
                "displayType": "DATAFLOW",
                "dirPath": [{"dirName": "ODS"}],
                "columns": [
                    {"name": "品号", "fdType": "STRING", "annotation": ""},
                    {"name": "季节", "fdType": "STRING", "annotation": ""},
                    {"name": "价格", "fdType": "STRING", "annotation": ""},
                ],
                "utime": "2026-12-01 09:00:00",
            },
        )
    )

    # 1. Default global settings & validation
    s0 = client.get("/api/monitor/settings").json()
    assert s0["ratioThresholds"] == {
        "missing_value": {"warnRate": 0.25, "criticalRate": 0.5},
        "multi_source_diff": {"warnRate": 0.25, "criticalRate": 0.5},
    }
    bad_put = client.put(
        "/api/monitor/settings",
        json={"ratioThresholds": {"missing_value": {"warnRate": 0.6, "criticalRate": 0.4}}},
    )
    assert bad_put.status_code == 400

    # Register monitored table
    tbl = client.post(
        "/api/monitor/tables",
        json={"datasetId": "ds_ratio_src", "primaryKeys": ["品号"]},
    ).json()

    async def fake_sync(ds_id, *, force_refresh=False, auto_start=True):
        return {
            "datasetId": ds_id,
            "datasetName": ds_id,
            "sparkTable": f"monitor_db.ds_{ds_id}",
            "action": "reused",
            "rowCount": 100,
            "sourceUtime": "2026-12-01 09:00:00",
            "syncedAt": "2026-12-01 09:05:00",
        }

    async def fake_exec(sql, columns, engine, dataset_ids, *, auto_start_spark=True):
        if "miss_0" in columns:
            # 10/100 (10%) overall missing; 季节=10/100 (10%), 价格=0/100
            return [{"total_rows": 100, "anomaly_rows": 10, "miss_0": 0, "miss_1": 10, "miss_2": 0}]
        if "matched_rows" in columns:
            if "r.`价格`" in sql:
                # 75/100 (75%) critical mismatch
                return [{"total_rows": 100, "matched_rows": 100, "unmatched_rows": 0, "target_dup_rows": 0, "diff_rows": 75, "diff_0": 75}]
            # 30/100 (30%) warn mismatch (20 diff + 10 unmatched)
            return [{"total_rows": 100, "matched_rows": 90, "unmatched_rows": 10, "target_dup_rows": 0, "diff_rows": 20, "diff_0": 20}]
        if "__missing_count" in columns:
            return [{"__pk_value": "P001", "__missing_count": 1, "__missing_fields": "季节", "品号": "P001", "季节": None, "价格": "99"}]
        if "__diff_type" in columns:
            return [{"__pk_value": "P001", "__diff_type": "字段值差异", "__field_name": "季节 ↔ 季节", "__source_value": "春", "__target_value": "夏"}]
        return []

    mon.spark.sync_dataset = fake_sync
    mon.spark.execute_query = fake_exec

    # 2. Standalone rules: missing_value (10%), multi_source_diff (30% & 75%)
    r_mv = client.post(
        "/api/monitor/rules",
        json={"module": "missing_value", "tableId": tbl["id"], "name": "缺失率校验", "anomalyKind": "definite", "config": {"excludedFields": []}},
    ).json()
    r_ms1 = client.post(
        "/api/monitor/rules",
        json={
            "module": "multi_source_diff",
            "tableId": tbl["id"],
            "name": "季节对比",
            "anomalyKind": "definite",
            "config": {
                "targetDatasetId": "ds_ratio_tgt",
                "targetDatasetName": "ods_ratio_tgt",
                "targetKeyColumns": ["品号"],
                "fieldMappings": [{"sourceField": "季节", "targetField": "季节"}],
                "includeUnmatched": True,
            },
        },
    ).json()
    r_ms2 = client.post(
        "/api/monitor/rules",
        json={
            "module": "multi_source_diff",
            "tableId": tbl["id"],
            "name": "价格对比",
            "anomalyKind": "definite",
            "config": {
                "targetDatasetId": "ds_ratio_tgt",
                "targetDatasetName": "ods_ratio_tgt",
                "targetKeyColumns": ["品号"],
                "fieldMappings": [{"sourceField": "价格", "targetField": "价格"}],
            },
        },
    ).json()

    run_id = client.post("/api/monitor/runs", json={}).json()["id"]
    for _ in range(50):
        cur_run = client.get(f"/api/monitor/runs/{run_id}").json()
        if cur_run["status"] != "running":
            break
        time.sleep(0.05)
    assert cur_run["status"] == "succeeded"

    dash = client.get("/api/monitor/dashboard").json()
    by_id = {r["id"]: r for r in dash["rules"]}
    assert by_id[r_mv["id"]]["latestResult"]["status"] == "passed"
    assert by_id[r_mv["id"]]["latestResult"]["severity"] == "low"
    assert by_id[r_ms1["id"]]["latestResult"]["status"] == "anomaly"
    assert by_id[r_ms1["id"]]["latestResult"]["severity"] == "warn"
    assert by_id[r_ms2["id"]]["latestResult"]["status"] == "anomaly"
    assert by_id[r_ms2["id"]]["latestResult"]["severity"] == "critical"

    # Detail rows are STILL preserved for low/passed missing_value!
    mv_res_detail = client.get(f"/api/monitor/results/{by_id[r_mv['id']]['latestResult']['resultId']}").json()
    assert mv_res_detail["status"] == "passed"
    assert mv_res_detail["severity"] == "low"
    assert len(mv_res_detail["detailRows"]) == 1

    # Table x Module matrix picks worst multi_source_diff (75/100 critical) rather than summing denominators
    tbl_row = dash["byTable"][0]
    assert tbl_row["modules"]["missing_value"]["severity"] == "low"
    assert tbl_row["modules"]["missing_value"]["displayAnomalyRows"] == 10
    assert tbl_row["modules"]["missing_value"]["displayTotalRows"] == 100
    assert tbl_row["modules"]["multi_source_diff"]["severity"] == "critical"
    assert tbl_row["modules"]["multi_source_diff"]["displayAnomalyRows"] == 75
    assert tbl_row["modules"]["multi_source_diff"]["displayTotalRows"] == 100

    # 3. Live re-evaluation when updating global thresholds (no Spark re-run!)
    upd_s = client.put(
        "/api/monitor/settings",
        json={"ratioThresholds": {"missing_value": {"warnRate": 0.05, "criticalRate": 0.20}}},
    )
    assert upd_s.status_code == 200
    dash2 = client.get("/api/monitor/dashboard").json()
    by_id2 = {r["id"]: r for r in dash2["rules"]}
    assert by_id2[r_mv["id"]]["latestResult"]["status"] == "anomaly"
    assert by_id2[r_mv["id"]]["latestResult"]["severity"] == "warn"
    assert dash2["byTable"][0]["modules"]["missing_value"]["status"] == "anomaly"
    assert dash2["byTable"][0]["modules"]["missing_value"]["severity"] == "warn"
    # Result detail & history also reflect live threshold
    assert client.get(f"/api/monitor/results/{mv_res_detail['id']}").json()["status"] == "anomaly"
    assert client.get(f"/api/monitor/rules/{r_mv['id']}/history").json()[0]["severity"] == "warn"

    # 4. Per-rule custom threshold overrides global default immediately
    upd_r = client.put(
        f"/api/monitor/rules/{r_mv['id']}",
        json={"config": {"excludedFields": [], "severityThresholds": {"warnRate": 0.20, "criticalRate": 0.50}}},
    )
    assert upd_r.status_code == 200
    assert upd_r.json()["effectiveThresholds"] == {"warnRate": 0.2, "criticalRate": 0.5, "isCustom": True}
    assert upd_r.json()["latestResult"]["status"] == "passed"
    assert upd_r.json()["latestResult"]["severity"] == "low"

    # 5. Monitor group: custom threshold preserved across batch-fields saves + live fieldStats severity
    grp = client.post("/api/monitor/groups", json={"name": "比例阈值测试组"}).json()
    gid = grp["id"]
    grp = client.post(f"/api/monitor/groups/{gid}/tables", json={"tableId": tbl["id"]}).json()
    gt_id = grp["tables"][0]["id"]

    grp = client.put(
        f"/api/monitor/groups/{gid}/tables/{gt_id}/batch-fields",
        json={"missingValue": {"selectedFields": ["品号", "季节", "价格"], "cleanWhitespace": True}},
    ).json()
    mv_chk = next(c for c in grp["tables"][0]["checks"] if c["module"] == "missing_value")
    # Set custom threshold on group missing_value check
    grp = client.put(
        f"/api/monitor/group-checks/{mv_chk['id']}",
        json={
            "config": {
                **mv_chk["config"],
                "severityThresholds": {"warnRate": 0.08, "criticalRate": 0.30},
            }
        },
    ).json()
    # Now re-save batch-fields without specifying severityThresholds -> must preserve custom threshold!
    grp = client.put(
        f"/api/monitor/groups/{gid}/tables/{gt_id}/batch-fields",
        json={"missingValue": {"selectedFields": ["品号", "季节", "价格"]}},
    ).json()
    mv_chk_after = next(c for c in grp["tables"][0]["checks"] if c["module"] == "missing_value")
    assert mv_chk_after["config"]["severityThresholds"] == {"warnRate": 0.08, "criticalRate": 0.3}

    grun_id = client.post(f"/api/monitor/groups/{gid}/runs", json={}).json()["id"]
    for _ in range(50):
        grun = client.get(f"/api/monitor/group-runs/{grun_id}").json()
        if grun["status"] != "running":
            break
        time.sleep(0.05)
    assert grun["status"] == "succeeded"

    g_detail = client.get(f"/api/monitor/groups/{gid}").json()
    # 10% >= 8% custom warn -> anomaly / warn
    assert g_detail["tables"][0]["modules"]["missing_value"]["status"] == "anomaly"
    assert g_detail["tables"][0]["modules"]["missing_value"]["severity"] == "warn"
    assert g_detail["tables"][0]["fieldStats"]["季节"]["missingCount"] == 10
    assert g_detail["tables"][0]["fieldStats"]["季节"]["missingTotalRows"] == 100
    assert g_detail["tables"][0]["fieldStats"]["季节"]["missingSeverity"] == "warn"
    assert g_detail["tables"][0]["fieldStats"]["价格"]["missingSeverity"] == "ok"

    # Raise custom warn threshold to 15% -> live flip to passed/low in both get_group and list_groups
    client.put(
        f"/api/monitor/group-checks/{mv_chk['id']}",
        json={
            "config": {
                **mv_chk_after["config"],
                "severityThresholds": {"warnRate": 0.15, "criticalRate": 0.40},
            }
        },
    )
    g_detail2 = client.get(f"/api/monitor/groups/{gid}").json()
    assert g_detail2["tables"][0]["modules"]["missing_value"]["status"] == "passed"
    assert g_detail2["tables"][0]["modules"]["missing_value"]["severity"] == "low"
    assert g_detail2["tables"][0]["fieldStats"]["季节"]["missingSeverity"] == "low"
    g_summary = next(g for g in client.get("/api/monitor/groups").json() if g["id"] == gid)
    assert g_summary["passedChecks"] == 1
    assert g_summary["anomalyChecks"] == 0
    assert g_summary["totalAnomalies"] == 0


def test_anomaly_kind_validation_and_legacy_fallback(client, mock):
    mock.get("/api/data-source/ds_ak").respond(
        json={
            "dsId": "ds_ak",
            "name": "ods_ak_test",
            "displayType": "SQLSERVER",
            "columns": [
                {"name": "品号", "fdType": "STRING", "annotation": "品号"},
                {"name": "季节", "fdType": "STRING", "annotation": "季节"},
            ],
            "utime": "2026-12-01 09:00:00",
        }
    )
    mock.get("/api/data-source/ds_ak_tgt").respond(
        json={
            "dsId": "ds_ak_tgt",
            "name": "ods_ak_tgt",
            "displayType": "SQLSERVER",
            "columns": [
                {"name": "品号", "fdType": "STRING", "annotation": "品号"},
                {"name": "季节", "fdType": "STRING", "annotation": "季节"},
            ],
            "utime": "2026-12-01 09:00:00",
        }
    )
    tbl = client.post("/api/monitor/tables", json={"datasetId": "ds_ak", "primaryKeys": ["品号"]}).json()

    # 1. primary_key defaults to definite and rejects suspected
    pk_bad = client.post(
        "/api/monitor/rules",
        json={"module": "primary_key", "tableId": tbl["id"], "name": "主键", "anomalyKind": "suspected", "config": {"checkUniqueness": True}},
    )
    assert pk_bad.status_code == 400
    pk_ok = client.post(
        "/api/monitor/rules",
        json={"module": "primary_key", "tableId": tbl["id"], "name": "主键", "config": {"checkUniqueness": True}},
    )
    assert pk_ok.status_code == 200
    assert pk_ok.json()["anomalyKind"] == "definite"

    # Seed a standard code row directly so invalid_code passes standardPkId lookup and tests anomalyKind check
    db = client.app.state.db
    db.execute(
        "INSERT INTO monitor_standard_pks(name, dataset_id, dataset_name, primary_keys_json, last_validation_status, created_at, updated_at) "
        "VALUES ('测试标准编码', 'ds_ak_tgt', 'ods_ak_tgt', '[\"品号\"]', 'passed', '2026-12-01T09:00:00+08:00', '2026-12-01T09:00:00+08:00')"
    )
    sp_id = db.one("SELECT id FROM monitor_standard_pks WHERE name = '测试标准编码'")["id"]

    # 2. All 5 non-PK modules reject missing or invalid anomalyKind on standalone POST
    non_pk_payloads = [
        {"module": "invalid_code", "tableId": tbl["id"], "name": "ic", "config": {"standardPkId": sp_id, "fieldMapping": {"品号": "品号"}}},
        {"module": "content_logic", "tableId": tbl["id"], "name": "cl", "config": {"field": "季节", "mode": "enum", "allowedValues": ["春"]}},
        {"module": "format_spec", "tableId": tbl["id"], "name": "fs", "config": {}},
        {"module": "missing_value", "tableId": tbl["id"], "name": "mv", "config": {"excludedFields": []}},
        {
            "module": "multi_source_diff",
            "tableId": tbl["id"],
            "name": "ms",
            "config": {
                "targetDatasetId": "ds_ak_tgt",
                "targetDatasetName": "ods_ak_tgt",
                "targetKeyColumns": ["品号"],
                "fieldMappings": [{"sourceField": "季节", "targetField": "季节"}],
            },
        },
    ]
    for payload in non_pk_payloads:
        r_missing = client.post("/api/monitor/rules", json=payload)
        assert r_missing.status_code == 400, f"expected 400 for missing anomalyKind on {payload['module']}"
        r_invalid = client.post("/api/monitor/rules", json={**payload, "anomalyKind": "unknown_kind"})
        assert r_invalid.status_code == 400, f"expected 400 for invalid anomalyKind on {payload['module']}"

    # preview-sql works without anomalyKind
    prev = client.post(
        "/api/monitor/rules/preview-sql",
        json={"module": "missing_value", "tableId": tbl["id"], "config": {"excludedFields": []}},
    )
    assert prev.status_code == 200

    # 3. Monitor group checks enforce the exact same validation
    grp = client.post("/api/monitor/groups", json={"name": "校验组"}).json()
    grp = client.post(f"/api/monitor/groups/{grp['id']}/tables", json={"tableId": tbl["id"]}).json()
    gt_id = grp["tables"][0]["id"]

    assert client.post(
        f"/api/monitor/groups/{grp['id']}/tables/{gt_id}/checks",
        json={"module": "primary_key", "name": "pk", "anomalyKind": "suspected", "config": {"checkUniqueness": True}},
    ).status_code == 400
    for payload in non_pk_payloads:
        chk_payload = {"module": payload["module"], "name": payload["name"], "config": payload["config"]}
        assert client.post(
            f"/api/monitor/groups/{grp['id']}/tables/{gt_id}/checks",
            json=chk_payload,
        ).status_code == 400

    # 4. Legacy DB row without anomalyKind in config_json defaults to definite
    db = client.app.state.db
    r_created = client.post(
        "/api/monitor/rules",
        json={"module": "format_spec", "tableId": tbl["id"], "name": "历史规范", "anomalyKind": "definite", "config": {}},
    ).json()
    raw_cfg = json.loads(db.one("SELECT config_json FROM monitor_rules WHERE id = ?", (r_created["id"],))["config_json"])
    raw_cfg.pop("anomalyKind", None)
    db.execute("UPDATE monitor_rules SET config_json = ? WHERE id = ?", (json.dumps(raw_cfg, ensure_ascii=False), r_created["id"]))
    loaded = next(r for r in client.get("/api/monitor/rules").json() if r["id"] == r_created["id"])
    assert loaded["anomalyKind"] == "definite"


def test_api_suspected_anomaly_live_reeval_kpi_exclusion_and_group_field_split(client, mock):
    mock.get("/api/data-source/ds_sus").respond(
        json={
            "dsId": "ds_sus",
            "name": "ods_sus_src",
            "displayType": "SQLSERVER",
            "columns": [
                {"name": "品号", "fdType": "STRING", "annotation": "品号"},
                {"name": "季节", "fdType": "STRING", "annotation": "季节"},
                {"name": "价格", "fdType": "DOUBLE", "annotation": "价格"},
            ],
            "utime": "2026-12-01 09:00:00",
        }
    )
    mock.get("/api/data-source/ds_sus_tgt").respond(
        json={
            "dsId": "ds_sus_tgt",
            "name": "ods_sus_tgt",
            "displayType": "SQLSERVER",
            "columns": [
                {"name": "品号", "fdType": "STRING", "annotation": "品号"},
                {"name": "季节", "fdType": "STRING", "annotation": "季节"},
            ],
            "utime": "2026-12-01 09:00:00",
        }
    )
    tbl = client.post("/api/monitor/tables", json={"datasetId": "ds_sus", "primaryKeys": ["品号"]}).json()

    mon = client.app.state.monitor

    async def fake_sync(ds_id, *, force_refresh=False, auto_start=True):
        return {
            "datasetId": ds_id,
            "datasetName": ds_id,
            "sparkTable": f"monitor_db.ds_{ds_id}",
            "action": "reused",
            "rowCount": 100,
            "sourceUtime": "2026-12-01 09:00:00",
            "syncedAt": "2026-12-01T09:05:00+08:00",
        }

    async def fake_exec(sql, columns, engine, dataset_ids, *, auto_start_spark=True):
        # Multi-source diff intentionally errors to verify error on suspected rule still counts as error
        if "matched_rows" in columns:
            raise RuntimeError("simulated spark diff failure")
        # Missing value summary
        if "miss_0" in columns:
            res = {"total_rows": 100, "anomaly_rows": 80}
            miss_cols = [c for c in columns if c.startswith("miss_")]
            if "`价格`" in sql and "`季节`" not in sql:
                # Group definite missing_value on 价格: 0 missing
                res["anomaly_rows"] = 0
                for c in miss_cols:
                    res[c] = 0
            elif "`季节`" in sql and "`价格`" not in sql:
                # Group suspected missing_value on 季节: 80 missing
                res["anomaly_rows"] = 80
                for c in miss_cols:
                    res[c] = 80
            else:
                # Standalone missing_value across all 3 columns: 季节 (index 1) has 80 missing
                for i, c in enumerate(miss_cols):
                    res[c] = 80 if i == 1 else 0
            return [res]
        # Format spec summary & breakdown queries
        if "total_hits" in columns:
            if "`价格`" in sql and "`季节`" not in sql:
                return [{"total_rows": 100, "anomaly_rows": 4, "total_hits": 4, "affected_fields": 1}]
            if "`季节`" in sql and "`价格`" not in sql:
                return [{"total_rows": 100, "anomaly_rows": 2, "total_hits": 2, "affected_fields": 1}]
            return [{"total_rows": 100, "anomaly_rows": 0, "total_hits": 0, "affected_fields": 0}]
        if columns == ["field", "cnt"]:
            if "`价格`" in sql and "`季节`" not in sql:
                return [{"field": "价格", "cnt": 4}]
            if "`季节`" in sql and "`价格`" not in sql:
                return [{"field": "季节", "cnt": 2}]
            return []
        if columns == ["char_code", "cnt"]:
            if "`价格`" in sql and "`季节`" not in sql:
                return [{"char_code": "space", "cnt": 4}]
            if "`季节`" in sql and "`价格`" not in sql:
                return [{"char_code": "space", "cnt": 2}]
            return []
        # Content logic value breakdown & summary
        from backend.app.services.monitor_sql import hex_str
        winter_token = hex_str("冬")
        if columns == ["value", "cnt"]:
            if winter_token in sql:
                return [{"value": "春", "cnt": 8}]
            return [{"value": "未知", "cnt": 5}]
        if "total_rows" in columns:
            if winter_token in sql:
                return [{"total_rows": 100, "anomaly_rows": 8}]
            return [{"total_rows": 100, "anomaly_rows": 5}]
        if "__missing_count" in columns:
            return [{"__pk_value": "P001", "__missing_count": 1, "__missing_fields": "季节", "品号": "P001", "季节": None, "价格": "99"}]
        if "__hit_fields" in columns:
            return [{"__pk_value": "P001", "__hit_fields": "季节", "__hit_chars": "半角空格"}]
        return [{"__pk_value": "P001", "__bad_value": "未知"}]

    mon.spark.sync_dataset = fake_sync
    mon.spark.execute_query = fake_exec

    # 1. Create standalone rules: 1 definite + 4 suspected (including 1 zero-hit + 1 error)
    r_cl_def = client.post(
        "/api/monitor/rules",
        json={
            "module": "content_logic",
            "tableId": tbl["id"],
            "name": "明确季节校验",
            "anomalyKind": "definite",
            "config": {"field": "季节", "mode": "enum", "allowedValues": ["春", "夏"]},
        },
    ).json()
    r_cl_sus = client.post(
        "/api/monitor/rules",
        json={
            "module": "content_logic",
            "tableId": tbl["id"],
            "name": "疑似季节校验",
            "anomalyKind": "suspected",
            "config": {"field": "季节", "mode": "enum", "allowedValues": ["冬"]},
        },
    ).json()
    r_mv_sus = client.post(
        "/api/monitor/rules",
        json={
            "module": "missing_value",
            "tableId": tbl["id"],
            "name": "疑似缺失率",
            "anomalyKind": "suspected",
            "config": {"excludedFields": []},
        },
    ).json()
    r_fs_sus_ok = client.post(
        "/api/monitor/rules",
        json={
            "module": "format_spec",
            "tableId": tbl["id"],
            "name": "疑似格式零异常",
            "anomalyKind": "suspected",
            "config": {},
        },
    ).json()
    r_ms_sus_err = client.post(
        "/api/monitor/rules",
        json={
            "module": "multi_source_diff",
            "tableId": tbl["id"],
            "name": "疑似多源报错",
            "anomalyKind": "suspected",
            "config": {
                "targetDatasetId": "ds_sus_tgt",
                "targetDatasetName": "ods_sus_tgt",
                "targetKeyColumns": ["品号"],
                "fieldMappings": [{"sourceField": "季节", "targetField": "季节"}],
            },
        },
    ).json()

    assert r_mv_sus["anomalyKind"] == "suspected"
    assert r_mv_sus["effectiveThresholds"] is None

    # Execute all standalone rules
    run_id = client.post("/api/monitor/runs", json={}).json()["id"]
    for _ in range(50):
        cur_run = client.get(f"/api/monitor/runs/{run_id}").json()
        if cur_run["status"] != "running":
            break
        time.sleep(0.05)
    assert cur_run["status"] == "partial"  # 4 rules finished, 1 intentionally errored
    assert cur_run["failedRules"] == 1
    assert cur_run["errorRules"] == 1
    assert cur_run["observedRules"] == 3
    assert cur_run["totalAnomalies"] == 5

    dash = client.get("/api/monitor/dashboard").json()
    kpis = dash["kpis"]
    assert kpis["enabledRuleCount"] == 5
    assert kpis["executedRuleCount"] == 5
    assert kpis["anomalyRules"] == 1
    assert kpis["errorRules"] == 1
    assert kpis["observedRules"] == 3
    assert kpis["suspectedRules"] == 2  # r_cl_sus (8) + r_mv_sus (80); r_fs_sus_ok has 0 hits
    assert kpis["totalAnomalies"] == 5
    assert kpis["suspectedAnomalies"] == 88
    # healthRate denominator = definite (1 anomaly) + error (1 error) = 2, passed = 0 -> 0.0
    assert kpis["healthRate"] == 0.0

    by_id = {r["id"]: r for r in dash["rules"]}
    assert by_id[r_cl_def["id"]]["latestResult"]["status"] == "anomaly"
    assert by_id[r_cl_def["id"]]["latestResult"]["severity"] == "critical"
    assert by_id[r_cl_sus["id"]]["latestResult"]["status"] == "observed"
    assert by_id[r_cl_sus["id"]]["latestResult"]["severity"] == "suspected"
    assert by_id[r_mv_sus["id"]]["latestResult"]["status"] == "observed"
    assert by_id[r_mv_sus["id"]]["latestResult"]["severity"] == "suspected"
    assert by_id[r_fs_sus_ok["id"]]["latestResult"]["status"] == "observed"
    assert by_id[r_fs_sus_ok["id"]]["latestResult"]["severity"] == "ok"
    assert by_id[r_ms_sus_err["id"]]["latestResult"]["status"] == "error"

    # Detail rows preserved on suspected missing_value despite 80% being observed
    mv_res = client.get(f"/api/monitor/results/{by_id[r_mv_sus['id']]['latestResult']['resultId']}").json()
    assert mv_res["anomalyKind"] == "suspected"
    assert mv_res["status"] == "observed"
    assert mv_res["severity"] == "suspected"
    assert mv_res.get("effectiveThresholds") is None
    assert len(mv_res["detailRows"]) == 1

    # Matrix cells: mixed (content_logic), suspected-hit (missing_value), suspected-ok (format_spec)
    mods = dash["byTable"][0]["modules"]
    assert mods["content_logic"]["status"] == "anomaly"
    assert mods["content_logic"]["anomalyRows"] == 5
    assert mods["content_logic"]["suspectedHitCount"] == 1
    assert mods["content_logic"]["suspectedAnomalyRows"] == 8
    assert mods["missing_value"]["status"] == "observed"
    assert mods["missing_value"]["severity"] == "suspected"
    assert mods["missing_value"]["displayAnomalyRows"] == 80
    assert mods["missing_value"]["displayTotalRows"] == 100
    assert mods["format_spec"]["status"] == "observed"
    assert mods["format_spec"]["severity"] == "ok"
    assert mods["format_spec"]["anomalyRows"] == 0

    # 2. Live re-evaluation when toggling anomalyKind (no Spark re-run!)
    flip_mv = client.put(f"/api/monitor/rules/{r_mv_sus['id']}", json={"anomalyKind": "definite"})
    assert flip_mv.status_code == 200
    assert flip_mv.json()["anomalyKind"] == "definite"
    assert flip_mv.json()["effectiveThresholds"] is not None
    assert flip_mv.json()["latestResult"]["status"] == "anomaly"
    assert flip_mv.json()["latestResult"]["severity"] == "critical"

    dash2 = client.get("/api/monitor/dashboard").json()
    assert dash2["kpis"]["anomalyRules"] == 2
    assert dash2["kpis"]["observedRules"] == 2
    assert dash2["kpis"]["totalAnomalies"] == 85
    assert dash2["kpis"]["suspectedAnomalies"] == 8
    assert client.get(f"/api/monitor/results/{mv_res['id']}").json()["status"] == "anomaly"
    assert client.get(f"/api/monitor/rules/{r_mv_sus['id']}/history").json()[0]["severity"] == "critical"
    run_after_flip = client.get(f"/api/monitor/runs/{run_id}").json()
    assert run_after_flip["failedRules"] == 2
    assert run_after_flip["observedRules"] == 2

    # 3. Monitor group per-field split (format_spec + missing_value)
    grp = client.post("/api/monitor/groups", json={"name": "疑似分离测试组"}).json()
    gid = grp["id"]
    grp = client.post(f"/api/monitor/groups/{gid}/tables", json={"tableId": tbl["id"]}).json()
    gt_id = grp["tables"][0]["id"]

    # Reject overlapping definiteFields and suspectedFields
    overlap = client.put(
        f"/api/monitor/groups/{gid}/tables/{gt_id}/batch-fields",
        json={"formatSpec": {"definiteFields": ["季节"], "suspectedFields": ["季节"]}},
    )
    assert overlap.status_code == 400
    assert overlap.json()["code"] == "DUPLICATE_FIELD_KIND"

    # Save disjoint definite + suspected fields for both format_spec & missing_value
    grp = client.put(
        f"/api/monitor/groups/{gid}/tables/{gt_id}/batch-fields",
        json={
            "formatSpec": {"definiteFields": ["季节"], "suspectedFields": ["价格"]},
            "missingValue": {"definiteFields": ["价格"], "suspectedFields": ["季节"], "cleanWhitespace": True},
        },
    ).json()
    chks = grp["tables"][0]["checks"]
    fs_chks = {c["anomalyKind"]: c for c in chks if c["module"] == "format_spec"}
    mv_chks = {c["anomalyKind"]: c for c in chks if c["module"] == "missing_value"}
    assert set(fs_chks.keys()) == {"definite", "suspected"}
    assert set(mv_chks.keys()) == {"definite", "suspected"}
    assert fs_chks["definite"]["config"]["selectedFields"] == ["季节"]
    assert fs_chks["suspected"]["config"]["selectedFields"] == ["价格"]
    assert mv_chks["definite"]["config"]["selectedFields"] == ["价格"]
    assert mv_chks["suspected"]["config"]["selectedFields"] == ["季节"]

    grun_id = client.post(f"/api/monitor/groups/{gid}/runs", json={}).json()["id"]
    for _ in range(50):
        grun = client.get(f"/api/monitor/group-runs/{grun_id}").json()
        if grun["status"] != "running":
            break
        time.sleep(0.05)
    assert grun["status"] == "succeeded"
    assert grun["totalChecks"] == 4
    assert grun["passedChecks"] == 1  # mv definite (0/100)
    assert grun["failedChecks"] == 1  # fs definite (2 hits)
    assert grun["observedChecks"] == 2  # fs suspected (4 hits) + mv suspected (80/100)
    assert grun["totalAnomalies"] == 2

    gd = client.get(f"/api/monitor/groups/{gid}").json()
    assert gd["kpis"]["passedChecks"] == 1
    assert gd["kpis"]["anomalyChecks"] == 1
    assert gd["kpis"]["observedChecks"] == 2
    assert gd["kpis"]["suspectedChecks"] == 2
    assert gd["kpis"]["totalAnomalies"] == 2
    assert gd["kpis"]["suspectedAnomalies"] == 84  # 4 + 80
    assert gd["kpis"]["healthRate"] == 0.5  # 1 passed / (1 passed + 1 anomaly)

    # Check fieldStats per-field kind & severity
    fstats = gd["tables"][0]["fieldStats"]
    assert fstats["季节"]["formatSpecKind"] == "definite"
    assert fstats["季节"]["formatSpecHits"] == 2
    assert fstats["价格"]["formatSpecKind"] == "suspected"
    assert fstats["价格"]["formatSpecHits"] == 4
    assert fstats["价格"]["missingKind"] == "definite"
    assert fstats["价格"]["missingCount"] == 0
    assert fstats["价格"]["missingSeverity"] == "ok"
    assert fstats["季节"]["missingKind"] == "suspected"
    assert fstats["季节"]["missingCount"] == 80
    assert fstats["季节"]["missingSeverity"] == "suspected"

    # Mixed matrix cells in group table
    gmods = gd["tables"][0]["modules"]
    assert gmods["format_spec"]["status"] == "anomaly"
    assert gmods["format_spec"]["anomalyRows"] == 2
    assert gmods["format_spec"]["suspectedHitCount"] == 1
    assert gmods["format_spec"]["suspectedAnomalyRows"] == 4
    assert set(gmods["format_spec"]["checkIds"]) == {fs_chks["definite"]["id"], fs_chks["suspected"]["id"]}

    assert gmods["missing_value"]["status"] == "passed"
    assert gmods["missing_value"]["severity"] == "ok"
    assert gmods["missing_value"]["suspectedHitCount"] == 1
    assert gmods["missing_value"]["suspectedAnomalyRows"] == 80
    assert gmods["missing_value"]["suspectedDisplayRate"] == 0.8
    assert set(gmods["missing_value"]["checkIds"]) == {mv_chks["definite"]["id"], mv_chks["suspected"]["id"]}

    # list_groups mirrors KPI split
    g_item = next(g for g in client.get("/api/monitor/groups").json() if g["id"] == gid)
    assert g_item["passedChecks"] == 1
    assert g_item["anomalyChecks"] == 1
    assert g_item["observedChecks"] == 2
    assert g_item["suspectedChecks"] == 2
    assert g_item["totalAnomalies"] == 2
    assert g_item["suspectedAnomalies"] == 84

    # Clearing suspectedFields deletes only the suspected check while keeping definite check ID
    grp_cleared = client.put(
        f"/api/monitor/groups/{gid}/tables/{gt_id}/batch-fields",
        json={"formatSpec": {"definiteFields": ["季节"], "suspectedFields": []}},
    ).json()
    fs_after = [c for c in grp_cleared["tables"][0]["checks"] if c["module"] == "format_spec"]
    assert len(fs_after) == 1
    assert fs_after[0]["id"] == fs_chks["definite"]["id"]
    assert fs_after[0]["anomalyKind"] == "definite"







def test_unified_special_char_cleaning_spaces_edge_only_others_anywhere():
    import re
    from backend.app.services.monitor_sql import (
        build_clean_regexes,
        clean_string_expr,
        compile_sample_values_sql,
    )

    any_pat, edge_pat = build_clean_regexes(DEFAULT_SPECIAL_CHARS)
    assert any_pat is not None
    assert edge_pat is not None

    # Spaces (ASCII, fullwidth, NBSP) belong ONLY to edge_pat, NOT any_pat
    for sp in (" ", "\u3000", "\u00a0"):
        assert re.search(any_pat, sp) is None
        assert re.search(edge_pat.replace("\\z", "\\Z"), f"{sp}abc{sp}") is not None

    # Newlines, CR, Tab, ZWSP, ZWJ/ZWNJ, BOM belong to any_pat (stripped anywhere)
    for ch in ("\n", "\r", "\t", "\u200b", "\u200c", "\u200d", "\ufeff"):
        assert re.search(any_pat, ch) is not None

    # ctrl has usedForNullClean=False so must NOT be stripped
    assert re.search(any_pat, "\x07") is None

    # End-to-end simulation of clean_string_expr semantics:
    # interior ASCII/fullwidth spaces preserved; edge spaces & interior newlines/tabs/zwsp removed
    raw = " \u3000\u00a0Combat AR\n\t\u200b战斗\r\ufeff  \u3000"
    step1 = re.sub(any_pat, "", raw)
    step2 = re.sub(edge_pat.replace("\\z", "\\Z"), "", step1)
    assert step2 == "Combat AR战斗"

    # Disabling a special char or unchecking usedForNullClean immediately excludes it
    custom_chars = [
        {**c, "usedForNullClean": False} if c["code"] == "tab" else c
        for c in DEFAULT_SPECIAL_CHARS
    ]
    any_no_tab, _ = build_clean_regexes(custom_chars)
    assert any_no_tab is not None
    assert re.search(any_no_tab, "\t") is None

    # Verify clean_string_expr produces valid Spark SQL and is used across all non-format_spec modules
    expr = clean_string_expr("`商品编码`", any_pat, edge_pat)
    assert "REGEXP_REPLACE" in expr
    assert_valid_spark_sql(f"SELECT {expr} AS v FROM t")

    sample_sql, _ = compile_sample_values_sql(SAMPLE_TABLE, "销售季", "spark_local", DEFAULT_SPECIAL_CHARS)
    assert "REGEXP_REPLACE" in sample_sql
    assert_valid_spark_sql(sample_sql)

    c_pk = compile_rule("primary_key", SAMPLE_TABLE, {"cleanSpecialChars": True}, "spark_local", DEFAULT_SPECIAL_CHARS)
    assert "REGEXP_REPLACE" in c_pk.summary_sql
    c_ic = compile_rule(
        "invalid_code",
        SAMPLE_TABLE,
        {"standardPkId": 1, "fieldMapping": {"商品编码": "product_code"}},
        "spark_local",
        DEFAULT_SPECIAL_CHARS,
        standard_pk=SAMPLE_STD_PK,
    )
    assert "REGEXP_REPLACE" in c_ic.summary_sql
    c_cl = compile_rule(
        "content_logic",
        SAMPLE_TABLE,
        {"field": "销售季", "mode": "enum", "allowedValues": ["春", "夏"]},
        "spark_local",
        DEFAULT_SPECIAL_CHARS,
    )
    assert "REGEXP_REPLACE" in c_cl.summary_sql


def test_multi_source_diff_default_excludes_unmatched():
    compiled = compile_rule(
        "multi_source_diff",
        SAMPLE_TABLE,
        {
            "targetDatasetId": "f4349fa8e8a9d41eba87021e",
            "targetDatasetName": "dwd_product_product_info_df",
            "targetKeyColumns": ["product_code"],
            "fieldMappings": [{"sourceField": "商品名称", "targetField": "product_name"}],
        },
        "spark_local",
        DEFAULT_SPECIAL_CHARS,
    )
    assert_valid_spark_sql(compiled.summary_sql)
    assert_valid_spark_sql(compiled.detail_sql)
    assert compiled.meta["includeUnmatched"] is False
    assert "目标表未匹配" not in compiled.detail_sql

    summary, total, anom, should_fetch, expected = MonitorService._build_summary(
        compiled,
        {
            "total_rows": 100,
            "matched_rows": 80,
            "unmatched_rows": 20,
            "target_dup_rows": 0,
            "diff_rows": 5,
            "diff_0": 5,
        },
        {},
    )
    assert total == 100
    assert anom == 5  # unmatched (20) excluded by default
    assert summary["unmatchedRows"] == 20
    assert summary["diffRows"] == 5
    assert should_fetch is True
    assert expected == 5


def test_legacy_five_module_db_migration_splits_invalid_code_idempotently(tmp_path: Path):
    import sqlite3
    from backend.app.db import Database

    db_path = tmp_path / "legacy_5mod.db"
    conn = sqlite3.connect(db_path)
    ts = "2026-12-01T10:00:00+08:00"
    conn.executescript(
        f"""
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE monitor_tables (
            id                INTEGER PRIMARY KEY AUTOINCREMENT,
            dataset_id        TEXT NOT NULL UNIQUE,
            dataset_name      TEXT NOT NULL,
            display_type      TEXT NOT NULL DEFAULT '',
            dir_path          TEXT NOT NULL DEFAULT '',
            columns_json      TEXT NOT NULL DEFAULT '[]',
            primary_keys_json TEXT NOT NULL DEFAULT '[]',
            ignore_blank_rows INTEGER NOT NULL DEFAULT 1,
            filter_sql        TEXT NOT NULL DEFAULT '',
            description       TEXT NOT NULL DEFAULT '',
            source_utime      TEXT NOT NULL DEFAULT '',
            created_at        TEXT NOT NULL,
            updated_at        TEXT NOT NULL
        );
        CREATE TABLE monitor_standard_pks (
            id                      INTEGER PRIMARY KEY AUTOINCREMENT,
            name                    TEXT NOT NULL UNIQUE,
            source_mode             TEXT NOT NULL DEFAULT 'table',
            dataset_id              TEXT NOT NULL DEFAULT '',
            dataset_name            TEXT NOT NULL DEFAULT '',
            custom_sql              TEXT NOT NULL DEFAULT '',
            source_datasets_json    TEXT NOT NULL DEFAULT '[]',
            strict_unique           INTEGER NOT NULL DEFAULT 0,
            display_type            TEXT NOT NULL DEFAULT '',
            dir_path                TEXT NOT NULL DEFAULT '',
            columns_json            TEXT NOT NULL DEFAULT '[]',
            primary_keys_json       TEXT NOT NULL DEFAULT '[]',
            ignore_blank_rows       INTEGER NOT NULL DEFAULT 0,
            filter_sql              TEXT NOT NULL DEFAULT '',
            engine_override         TEXT,
            description             TEXT NOT NULL DEFAULT '',
            last_validation_status  TEXT NOT NULL DEFAULT 'passed',
            last_validation_json    TEXT NOT NULL DEFAULT '{{}}',
            last_validated_at       TEXT,
            source_utime            TEXT NOT NULL DEFAULT '',
            created_at              TEXT NOT NULL,
            updated_at              TEXT NOT NULL
        );
        CREATE TABLE monitor_special_chars (
            id                  INTEGER PRIMARY KEY AUTOINCREMENT,
            code                TEXT NOT NULL UNIQUE,
            name                TEXT NOT NULL,
            category            TEXT NOT NULL DEFAULT 'custom',
            char_value          TEXT NOT NULL,
            is_regex            INTEGER NOT NULL DEFAULT 0,
            display_token       TEXT NOT NULL,
            match_mode          TEXT NOT NULL DEFAULT 'any' CHECK (match_mode IN ('any','edge','smart')),
            used_for_null_clean INTEGER NOT NULL DEFAULT 0,
            enabled             INTEGER NOT NULL DEFAULT 1,
            is_builtin          INTEGER NOT NULL DEFAULT 0,
            description         TEXT NOT NULL DEFAULT '',
            sort_order          INTEGER NOT NULL DEFAULT 100,
            updated_at          TEXT NOT NULL
        );
        CREATE TABLE monitor_rules (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            module          TEXT NOT NULL CHECK (module IN ('primary_key','content_logic','format_spec','multi_source_diff','missing_value')),
            name            TEXT NOT NULL,
            table_id        INTEGER NOT NULL REFERENCES monitor_tables(id) ON DELETE CASCADE,
            enabled         INTEGER NOT NULL DEFAULT 1,
            engine_override TEXT,
            config_json     TEXT NOT NULL DEFAULT '{{}}',
            description     TEXT NOT NULL DEFAULT '',
            created_at      TEXT NOT NULL,
            updated_at      TEXT NOT NULL
        );
        CREATE TABLE monitor_runs (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            trigger_type    TEXT NOT NULL DEFAULT 'manual',
            schedule_id     INTEGER,
            scope_label     TEXT NOT NULL DEFAULT '',
            status          TEXT NOT NULL DEFAULT 'succeeded',
            total_rules     INTEGER NOT NULL DEFAULT 0,
            done_rules      INTEGER NOT NULL DEFAULT 0,
            passed_rules    INTEGER NOT NULL DEFAULT 0,
            failed_rules    INTEGER NOT NULL DEFAULT 0,
            error_rules     INTEGER NOT NULL DEFAULT 0,
            total_anomalies INTEGER NOT NULL DEFAULT 0,
            current_step    TEXT NOT NULL DEFAULT '',
            started_at      TEXT NOT NULL,
            finished_at     TEXT,
            elapsed_ms      INTEGER
        );
        CREATE TABLE monitor_rule_results (
            id                  INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id              INTEGER NOT NULL REFERENCES monitor_runs(id) ON DELETE CASCADE,
            rule_id             INTEGER NOT NULL REFERENCES monitor_rules(id) ON DELETE CASCADE,
            rule_name           TEXT NOT NULL,
            module              TEXT NOT NULL,
            table_id            INTEGER NOT NULL,
            dataset_id          TEXT NOT NULL,
            dataset_name        TEXT NOT NULL,
            engine_used         TEXT NOT NULL,
            status              TEXT NOT NULL,
            total_rows          INTEGER NOT NULL DEFAULT 0,
            anomaly_rows        INTEGER NOT NULL DEFAULT 0,
            anomaly_rate        REAL NOT NULL DEFAULT 0,
            summary_json        TEXT NOT NULL DEFAULT '{{}}',
            detail_columns_json TEXT NOT NULL DEFAULT '[]',
            detail_rows_json    TEXT NOT NULL DEFAULT '[]',
            detail_truncated    INTEGER NOT NULL DEFAULT 0,
            summary_sql         TEXT NOT NULL DEFAULT '',
            detail_sql          TEXT NOT NULL DEFAULT '',
            snapshot_info_json  TEXT NOT NULL DEFAULT '{{}}',
            error               TEXT,
            elapsed_ms          INTEGER NOT NULL DEFAULT 0,
            executed_at         TEXT NOT NULL
        );
        CREATE TABLE monitor_groups (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            name            TEXT NOT NULL UNIQUE,
            description     TEXT NOT NULL DEFAULT '',
            enabled         INTEGER NOT NULL DEFAULT 1,
            engine_override TEXT,
            created_at      TEXT NOT NULL,
            updated_at      TEXT NOT NULL
        );
        CREATE TABLE monitor_group_tables (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            group_id        INTEGER NOT NULL REFERENCES monitor_groups(id) ON DELETE CASCADE,
            table_id        INTEGER NOT NULL REFERENCES monitor_tables(id) ON DELETE CASCADE,
            sort_order      INTEGER NOT NULL DEFAULT 0,
            enabled         INTEGER NOT NULL DEFAULT 1,
            engine_override TEXT,
            created_at      TEXT NOT NULL,
            updated_at      TEXT NOT NULL,
            UNIQUE(group_id, table_id)
        );
        CREATE TABLE monitor_group_checks (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            group_id        INTEGER NOT NULL REFERENCES monitor_groups(id) ON DELETE CASCADE,
            group_table_id  INTEGER NOT NULL REFERENCES monitor_group_tables(id) ON DELETE CASCADE,
            table_id        INTEGER NOT NULL REFERENCES monitor_tables(id) ON DELETE CASCADE,
            module          TEXT NOT NULL CHECK (module IN ('primary_key','content_logic','format_spec','multi_source_diff','missing_value')),
            field_name      TEXT NOT NULL DEFAULT '',
            name            TEXT NOT NULL,
            enabled         INTEGER NOT NULL DEFAULT 1,
            engine_override TEXT,
            config_json     TEXT NOT NULL DEFAULT '{{}}',
            description     TEXT NOT NULL DEFAULT '',
            created_at      TEXT NOT NULL,
            updated_at      TEXT NOT NULL
        );

        INSERT INTO monitor_tables(id, dataset_id, dataset_name, columns_json, primary_keys_json, created_at, updated_at)
        VALUES (1, 'ds_t1', '计划表', '[{{"name":"年月","type":"STRING"}},{{"name":"商品编码","type":"STRING"}},{{"name":"销售季","type":"STRING"}}]', '["年月","商品编码"]', '{ts}', '{ts}');

        INSERT INTO monitor_standard_pks(id, name, dataset_id, dataset_name, primary_keys_json, created_at, updated_at)
        VALUES (1, 'ERP 正品编码', 'ds_std', 'dwd_prod', '["product_code"]', '{ts}', '{ts}');

        INSERT INTO monitor_special_chars(code, name, category, char_value, is_regex, display_token, match_mode, used_for_null_clean, enabled, is_builtin, sort_order, updated_at)
        VALUES
            ('space', '半角空格', 'whitespace', ' ', 0, '␣', 'smart', 1, 1, 1, 10, '{ts}'),
            ('fullwidth_space', '全角空格', 'whitespace', '　', 0, '□', 'any', 1, 1, 1, 20, '{ts}'),
            ('nbsp', '不换行空格', 'whitespace', char(160), 0, '[NBSP]', 'any', 1, 1, 1, 30, '{ts}');

        -- Rule 1: legacy primary_key WITH checkValidity=true & partial mapping -> must split!
        INSERT INTO monitor_rules(id, module, name, table_id, enabled, config_json, created_at, updated_at)
        VALUES (1, 'primary_key', '计划表 · 主键校验', 1, 1,
                '{{"checkUniqueness":true,"checkValidity":true,"standardPkId":1,"standardKeyMapping":{{"商品编码":"product_code"}},"trimBeforeCompare":true}}',
                '{ts}', '{ts}');
        -- Rule 2: legacy primary_key WITHOUT checkValidity -> rename only, no split
        INSERT INTO monitor_rules(id, module, name, table_id, enabled, config_json, created_at, updated_at)
        VALUES (2, 'primary_key', '计划表纯唯一 · 主键校验', 1, 1,
                '{{"checkUniqueness":true,"checkValidity":false}}', '{ts}', '{ts}');
        -- Rule 3: custom-named content_logic rule -> keep custom name intact
        INSERT INTO monitor_rules(id, module, name, table_id, enabled, config_json, created_at, updated_at)
        VALUES (3, 'content_logic', '销售季test', 1, 1,
                '{{"field":"销售季","mode":"enum","allowedValues":["春"],"anomalyKind":"definite"}}', '{ts}', '{ts}');
        -- Rule 4: legacy missing_value rule -> suffix renamed
        INSERT INTO monitor_rules(id, module, name, table_id, enabled, config_json, created_at, updated_at)
        VALUES (4, 'missing_value', '计划表 · 缺失值监控', 1, 1,
                '{{"excludedFields":[],"anomalyKind":"definite"}}', '{ts}', '{ts}');

        -- Historical result row on Rule 1 must survive untouched
        INSERT INTO monitor_runs(id, scope_label, status, started_at, finished_at) VALUES (1, '历史批次', 'succeeded', '{ts}', '{ts}');
        INSERT INTO monitor_rule_results(run_id, rule_id, rule_name, module, table_id, dataset_id, dataset_name, engine_used, status, total_rows, anomaly_rows, executed_at)
        VALUES (1, 1, '计划表 · 主键校验', 'primary_key', 1, 'ds_t1', '计划表', 'spark_local', 'anomaly', 100, 3, '{ts}');

        -- Group with legacy primary_key(checkValidity=true) + missing_value
        INSERT INTO monitor_groups(id, name, created_at, updated_at) VALUES (1, '测试组', '{ts}', '{ts}');
        INSERT INTO monitor_group_tables(id, group_id, table_id, created_at, updated_at) VALUES (1, 1, 1, '{ts}', '{ts}');
        INSERT INTO monitor_group_checks(id, group_id, group_table_id, table_id, module, field_name, name, config_json, created_at, updated_at)
        VALUES
            (1, 1, 1, 1, 'primary_key', '', '计划表 · 主键校验',
             '{{"checkUniqueness":true,"checkValidity":true,"standardPkId":1,"standardKeyMapping":{{"商品编码":"product_code"}}}}', '{ts}', '{ts}'),
            (2, 1, 1, 1, 'missing_value', '', '计划表 · 缺失值监控（明确）',
             '{{"fieldScope":"selected","selectedFields":["销售季"],"anomalyKind":"definite"}}', '{ts}', '{ts}');
        """
    )
    conn.commit()
    conn.close()

    # Run Database schema migration + MonitorService.seed() TWICE to verify idempotency
    migrated_db = Database(db_path)
    svc = MonitorService(None, migrated_db, None, None)  # type: ignore[arg-type]
    svc.seed()
    svc.seed()

    # 1. Builtin spaces migrated to 'edge'
    chars = {c["code"]: c["matchMode"] for c in svc.list_special_chars()}
    assert chars["space"] == "edge"
    assert chars["fullwidth_space"] == "edge"
    assert chars["nbsp"] == "edge"

    # 2. Standalone rules: 4 -> 5 (only Rule 1 split into primary_key + invalid_code)
    rules = svc.list_rules()
    assert len(rules) == 5
    by_id = {r["id"]: r for r in rules}
    assert by_id[1]["module"] == "primary_key"
    assert by_id[1]["name"] == "计划表 · 主键重复"
    assert "checkValidity" not in by_id[1]["config"]
    assert "standardPkId" not in by_id[1]["config"]
    assert by_id[2]["name"] == "计划表纯唯一 · 主键重复"
    assert by_id[3]["name"] == "销售季test"  # custom name untouched
    assert by_id[4]["name"] == "计划表 · 异常空值"

    ic_rules = [r for r in rules if r["module"] == "invalid_code"]
    assert len(ic_rules) == 1
    assert ic_rules[0]["name"] == "计划表 · 商品编码异常编码"
    assert ic_rules[0]["anomalyKind"] == "definite"
    assert ic_rules[0]["config"]["standardPkId"] == 1
    assert ic_rules[0]["config"]["fieldMapping"] == {"商品编码": "product_code"}
    assert ic_rules[0]["config"]["ignoreNull"] is True

    # 3. Historical result row preserved
    hist = migrated_db.all("SELECT * FROM monitor_rule_results WHERE rule_id = 1")
    assert len(hist) == 1
    assert hist[0]["anomaly_rows"] == 3

    # 4. Group checks: 2 -> 3 (check 1 split into primary_key + invalid_code with field_name='商品编码')
    g_checks = migrated_db.all("SELECT * FROM monitor_group_checks ORDER BY id")
    assert len(g_checks) == 3
    pk_gc = next(c for c in g_checks if c["module"] == "primary_key")
    ic_gc = next(c for c in g_checks if c["module"] == "invalid_code")
    mv_gc = next(c for c in g_checks if c["module"] == "missing_value")
    assert pk_gc["name"] == "计划表 · 主键重复"
    assert "checkValidity" not in json.loads(pk_gc["config_json"])
    assert ic_gc["name"] == "计划表 · 商品编码异常编码"
    assert ic_gc["field_name"] == "商品编码"
    assert json.loads(ic_gc["config_json"])["fieldMapping"] == {"商品编码": "product_code"}
    assert mv_gc["name"] == "计划表 · 异常空值（明确）"


@pytest.mark.parametrize("engine", ["spark_local", "guan_sql"])
def test_compile_custom_sql_modes_and_validations(engine):
    from backend.app.services.monitor_sql import parse_and_resolve_custom_sql, validate_pass_condition_sql

    master_tbl = {
        **SAMPLE_TABLE,
        "filterSql": "大分类 <> '淘汰'",
        "columns": [
            {"name": "商品编码", "type": "STRING", "comment": ""},
            {"name": "品号", "type": "STRING", "comment": ""},
            {"name": "大IP名称", "type": "STRING", "comment": ""},
            {"name": "销售季", "type": "STRING", "comment": ""},
            {"name": "小分类", "type": "STRING", "comment": ""},
            {"name": "大分类", "type": "STRING", "comment": ""},
        ],
    }

    catalog = {
        "sku_dim": [{"id": "ds_sku_dim", "name": "sku_dim"}],
        "dup_tbl": [
            {"id": "ds_dup_1", "name": "dup_tbl"},
            {"id": "ds_dup_2", "name": "dup_tbl"},
        ],
    }

    def fake_lookup(name: str):
        return catalog.get(name, [])

    # 1. Direct table read: multi-IP / season / category per 品号
    sql_direct = (
        "SELECT\n"
        " `品号`\n"
        ",COUNT(1) AS `sku_cnt`\n"
        ",COUNT(DISTINCT NULLIF(TRIM(`大IP名称`), '')) AS `big_ip_cnt`\n"
        ",COUNT(DISTINCT NULLIF(TRIM(`销售季`), '')) AS `season_cnt`\n"
        ",COUNT(DISTINCT NULLIF(TRIM(`小分类`), '')) AS `small_cat_cnt`\n"
        "FROM `ss_ods_feishu__md_base_master_data_df`\n"
        "WHERE `品号` IS NOT NULL AND TRIM(`品号`) <> ''\n"
        "GROUP BY `品号`"
    )
    compiled = compile_rule(
        "custom_sql",
        master_tbl,
        {
            "customSql": sql_direct,
            "passCondition": "AND big_ip_cnt <= 1 AND season_cnt <= 1 AND small_cat_cnt <= 1",
            "failOnEmpty": True,
        },
        engine,
        DEFAULT_SPECIAL_CHARS,
        lookup_fn=fake_lookup,
    )
    assert compiled.module == "custom_sql"
    assert compiled.dataset_ids == [master_tbl["datasetId"]]
    assert compiled.summary_columns == ["total_rows", "passed_rows", "anomaly_rows"]
    assert compiled.detail_columns == []
    assert compiled.meta["failOnEmpty"] is True
    assert compiled.meta["usesTablePlaceholder"] is False
    assert compiled.meta["passCondition"] == "big_ip_cnt <= 1 AND season_cnt <= 1 AND small_cat_cnt <= 1"
    assert "CASE WHEN (big_ip_cnt <= 1 AND season_cnt <= 1 AND small_cat_cnt <= 1) THEN 0 ELSE 1 END" in compiled.summary_sql
    assert "WHERE NOT COALESCE((big_ip_cnt <= 1 AND season_cnt <= 1 AND small_cat_cnt <= 1), FALSE)" in compiled.detail_sql
    if engine == "spark_local":
        assert "monitor_db.`ds_s4c679b68385d4d6282ad32a`" in compiled.summary_sql
    else:
        assert "`ss_ods_feishu__md_base_master_data_df`" in compiled.summary_sql
    assert_valid_spark_sql(compiled.summary_sql)
    assert_valid_spark_sql(compiled.detail_sql)

    # 2. {{table}} placeholder expands to monitored table base subquery (with filterSql + ignoreBlankRows)
    #    while literal '{{table}}' inside string stays untouched, and JOIN resolves extra dataset_ids
    sql_placeholder = (
        "SELECT a.`品号`, '{{table}}' AS `literal_tag`, COUNT(1) AS `cnt`\n"
        "FROM {{table}} a\n"
        "LEFT JOIN sku_dim b ON a.`商品编码` = b.`product_code`\n"
        "GROUP BY a.`品号`"
    )
    c_ph = compile_rule(
        "custom_sql",
        master_tbl,
        {"customSql": sql_placeholder, "passCondition": "cnt >= 1"},
        engine,
        DEFAULT_SPECIAL_CHARS,
        lookup_fn=fake_lookup,
    )
    assert c_ph.meta["usesTablePlaceholder"] is True
    assert c_ph.dataset_ids == [master_tbl["datasetId"], "ds_sku_dim"]
    assert "'{{table}}'" in c_ph.summary_sql
    assert "大分类 <> '淘汰'" in c_ph.summary_sql
    assert "__dv_current_monitored_table__" not in c_ph.summary_sql
    assert_valid_spark_sql(c_ph.summary_sql)
    assert_valid_spark_sql(c_ph.detail_sql)

    # {{table}} without explicit alias also compiles cleanly
    c_no_alias = compile_rule(
        "custom_sql",
        master_tbl,
        {"customSql": "SELECT `品号`, COUNT(1) AS `cnt` FROM {{ table }} GROUP BY `品号`", "passCondition": "cnt = 1"},
        engine,
        DEFAULT_SPECIAL_CHARS,
        lookup_fn=fake_lookup,
    )
    assert "__dv_base" in c_no_alias.summary_sql
    assert_valid_spark_sql(c_no_alias.summary_sql)

    # 3. CTE (WITH): allowed on spark_local, rejected on guan_sql
    sql_cte = (
        "WITH grp AS (SELECT `品号`, COUNT(1) AS `cnt` FROM `ss_ods_feishu__md_base_master_data_df` GROUP BY `品号`)\n"
        "SELECT `品号`, `cnt` FROM grp"
    )
    if engine == "spark_local":
        c_cte = compile_rule(
            "custom_sql",
            master_tbl,
            {"customSql": sql_cte, "passCondition": "cnt >= 1"},
            engine,
            DEFAULT_SPECIAL_CHARS,
            lookup_fn=fake_lookup,
        )
        assert len([s for s in sqlglot.parse(c_cte.summary_sql, read="spark") if s is not None]) == 1
    else:
        with pytest.raises(MonitorError) as exc_info:
            compile_rule(
                "custom_sql",
                master_tbl,
                {"customSql": sql_cte, "passCondition": "cnt >= 1"},
                engine,
                DEFAULT_SPECIAL_CHARS,
                lookup_fn=fake_lookup,
            )
        assert exc_info.value.code == "GUAN_WITH_UNSUPPORTED"

    # 4. Ambiguous table fails without binding, succeeds with tableBindings
    with pytest.raises(MonitorError) as amb_exc:
        parse_and_resolve_custom_sql("SELECT id FROM dup_tbl", master_tbl, lookup_fn=fake_lookup, engine=engine)
    assert amb_exc.value.code == "AMBIGUOUS_TABLE"
    resolved_amb = parse_and_resolve_custom_sql(
        "SELECT id FROM dup_tbl",
        master_tbl,
        lookup_fn=fake_lookup,
        bindings={"dup_tbl": "ds_dup_2"},
        engine=engine,
    )
    assert resolved_amb["datasetIds"] == ["ds_dup_2"]

    # 5. Error guards: empty SQL, DML, unknown placeholder, {{table}}.col, dup cols, unknown table, invalid passCondition
    for bad_sql, expected_code in (
        ("", "INVALID_CUSTOM_SQL"),
        ("DELETE FROM sku_dim", "INVALID_CUSTOM_SQL"),
        ("SELECT 1; SELECT 2", "INVALID_CUSTOM_SQL"),
        ("SELECT * FROM {{other}}", "INVALID_CUSTOM_SQL"),
        ("SELECT {{table}}.`品号` FROM {{table}}", "INVALID_CUSTOM_SQL"),
        ("SELECT `品号` AS `x`, `销售季` AS `x` FROM sku_dim", "DUPLICATE_COLUMN_NAME"),
        ("SELECT * FROM nonexistent_table", "UNKNOWN_TABLE"),
    ):
        with pytest.raises(MonitorError) as e_sql:
            parse_and_resolve_custom_sql(bad_sql, master_tbl, lookup_fn=fake_lookup, engine=engine)
        assert e_sql.value.code == expected_code

    for bad_cond in ("", "   ", "WHERE cnt = 1", "cnt = 1; DROP TABLE x", "cnt IN (SELECT 1)"):
        with pytest.raises(MonitorError) as e_cond:
            validate_pass_condition_sql(bad_cond)
        assert e_cond.value.code == "INVALID_PASS_CONDITION"


def test_six_module_to_seven_module_db_migration(tmp_path: Path):
    import sqlite3
    from backend.app.db import Database

    db_path = tmp_path / "legacy_6mod.db"
    conn = sqlite3.connect(db_path)
    ts = "2026-12-03T10:00:00+08:00"
    conn.executescript(
        f"""
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE monitor_rules (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            module TEXT NOT NULL CHECK(module IN (
                'primary_key', 'invalid_code', 'content_logic', 'format_spec', 'multi_source_diff', 'missing_value'
            )),
            name TEXT NOT NULL,
            table_id INTEGER NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            engine_override TEXT,
            config_json TEXT NOT NULL DEFAULT '{{}}',
            description TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE monitor_group_checks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            group_id INTEGER NOT NULL,
            group_table_id INTEGER NOT NULL,
            table_id INTEGER NOT NULL,
            module TEXT NOT NULL CHECK(module IN (
                'primary_key', 'invalid_code', 'content_logic', 'format_spec', 'multi_source_diff', 'missing_value'
            )),
            field_name TEXT NOT NULL DEFAULT '',
            name TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            engine_override TEXT,
            config_json TEXT NOT NULL DEFAULT '{{}}',
            description TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        INSERT INTO monitor_rules(id, module, name, table_id, config_json, created_at, updated_at)
        VALUES (10, 'primary_key', '既有规则', 1, '{{"cleanSpecialChars":true}}', '{ts}', '{ts}');
        INSERT INTO monitor_group_checks(id, group_id, group_table_id, table_id, module, field_name, name, config_json, created_at, updated_at)
        VALUES (20, 1, 1, 1, 'invalid_code', '商品编码', '既有组校验', '{{}}', '{ts}', '{ts}');
        """
    )
    conn.commit()
    conn.close()

    migrated = Database(db_path)
    # Existing rows preserved
    assert migrated.one("SELECT name FROM monitor_rules WHERE id = 10")["name"] == "既有规则"
    assert migrated.one("SELECT name FROM monitor_group_checks WHERE id = 20")["name"] == "既有组校验"
    # Inserting custom_sql into both tables now succeeds
    migrated.execute(
        "INSERT INTO monitor_rules(module, name, table_id, config_json, created_at, updated_at) "
        "VALUES ('custom_sql', '新自定义规则', 1, '{}', ?, ?)",
        (ts, ts),
    )
    migrated.execute(
        "INSERT INTO monitor_group_checks(group_id, group_table_id, table_id, module, field_name, name, config_json, created_at, updated_at) "
        "VALUES (1, 1, 1, 'custom_sql', '', '新组自定义校验', '{}', ?, ?)",
        (ts, ts),
    )
    assert migrated.one("SELECT COUNT(*) AS cnt FROM monitor_rules WHERE module = 'custom_sql'")["cnt"] == 1
    assert migrated.one("SELECT COUNT(*) AS cnt FROM monitor_group_checks WHERE module = 'custom_sql'")["cnt"] == 1


def test_custom_sql_probe_test_rules_and_monitor_groups_api(client, mock):
    mock.get("/api/data-source/ds_md").mock(
        return_value=httpx.Response(
            200,
            json={
                "dsId": "ds_md",
                "name": "ss_ods_feishu__md_base_master_data_df",
                "displayType": "FEISHU_SPREADSHEET",
                "columns": [
                    {"name": "商品编码", "fdType": "STRING", "annotation": ""},
                    {"name": "品号", "fdType": "STRING", "annotation": ""},
                    {"name": "大IP名称", "fdType": "STRING", "annotation": ""},
                    {"name": "销售季", "fdType": "STRING", "annotation": ""},
                    {"name": "小分类", "fdType": "STRING", "annotation": ""},
                ],
                "utime": "2026-12-04 08:00:00",
            },
        )
    )
    mon = client.app.state.monitor
    # Register a secondary catalog table for JOIN testing
    mon.db.execute(
        "INSERT OR REPLACE INTO datasets(ds_id, name, dir_path, display_type, synced_at) VALUES (?, ?, ?, ?, ?)",
        ("ds_extra", "dim_style_extra", "/主数据", "DATAFLOW", "2026-12-04T08:00:00+08:00"),
    )

    synced_ids: list[str] = []
    mode_state = {"scenario": "anomaly"}

    async def fake_sync(ds_id, *, force_refresh=False, auto_start=True):
        synced_ids.append(ds_id)
        return {
            "datasetId": ds_id,
            "datasetName": ds_id,
            "sparkTable": f"monitor_db.ds_{ds_id}",
            "action": "reused",
            "rowCount": 50,
            "sourceUtime": "2026-12-04 08:00:00",
            "syncedAt": "2026-12-04T09:00:00+08:00",
        }

    async def fake_probe(sql, engine, dataset_ids, *, auto_start_spark=True, reject_duplicates=False):
        if "dup_trigger" in sql:
            cols = [{"name": "c1", "type": "STRING", "comment": ""}, {"name": "c1", "type": "STRING", "comment": ""}]
            if reject_duplicates:
                mon.spark._ensure_unique_column_names([c["name"] for c in cols])
            return cols
        return [
            {"name": "品号", "type": "STRING", "comment": ""},
            {"name": "ip_cnt", "type": "BIGINT", "comment": ""},
            {"name": "season_cnt", "type": "BIGINT", "comment": ""},
            {"name": "ips", "type": "STRING", "comment": ""},
        ]

    async def fake_exec(sql, columns, engine, dataset_ids, *, auto_start_spark=True):
        if "passed_rows" in columns:
            sc = mode_state["scenario"]
            if sc == "passed":
                return [{"total_rows": 20, "passed_rows": 20, "anomaly_rows": 0}]
            if sc == "empty":
                return [{"total_rows": 0, "passed_rows": 0, "anomaly_rows": 0}]
            return [{"total_rows": 20, "passed_rows": 18, "anomaly_rows": 2}]
        return []

    async def fake_dynamic(sql, engine, dataset_ids, *, auto_start_spark=True):
        return (
            ["品号", "ip_cnt", "season_cnt", "ips"],
            [
                {"品号": "P001", "ip_cnt": 2, "season_cnt": 1, "ips": "IP_A、IP_B"},
                {"品号": "P002", "ip_cnt": 1, "season_cnt": 2, "ips": "IP_C"},
            ],
        )

    mon.spark.sync_dataset = fake_sync
    mon.spark.probe_sql_columns = fake_probe
    mon.spark.execute_query = fake_exec
    mon.spark.execute_dynamic_query = fake_dynamic

    tbl = client.post("/api/monitor/tables", json={"datasetId": "ds_md", "primaryKeys": ["商品编码"]}).json()
    sql_join = (
        "SELECT a.`品号`, COUNT(DISTINCT a.`大IP名称`) AS `ip_cnt`, "
        "COUNT(DISTINCT a.`销售季`) AS `season_cnt`, CONCAT_WS('、', COLLECT_SET(a.`大IP名称`)) AS `ips` "
        "FROM {{table}} a LEFT JOIN dim_style_extra b ON a.`品号` = b.`style_no` "
        "GROUP BY a.`品号`"
    )

    # 1. Probe columns API (with invalid passCondition still returns columns + passConditionError)
    probe_resp = client.post(
        "/api/monitor/custom-sql/probe",
        json={"tableId": tbl["id"], "customSql": sql_join, "passCondition": "WHERE ip_cnt <= 1"},
    )
    assert probe_resp.status_code == 200
    probe_data = probe_resp.json()
    assert [c["name"] for c in probe_data["columns"]] == ["品号", "ip_cnt", "season_cnt", "ips"]
    assert probe_data["usesTablePlaceholder"] is True
    assert probe_data["datasetIds"] == ["ds_md", "ds_extra"]
    assert probe_data["passConditionValid"] is False
    assert "WHERE" in (probe_data["passConditionError"] or "")
    assert "ds_md" in synced_ids and "ds_extra" in synced_ids

    # Probe rejects duplicate output column names cleanly
    dup_probe = client.post(
        "/api/monitor/custom-sql/probe",
        json={"tableId": tbl["id"], "customSql": "SELECT * FROM `ss_ods_feishu__md_base_master_data_df` WHERE `品号` <> 'dup_trigger'"},
    )
    assert dup_probe.status_code == 400
    assert dup_probe.json()["code"] == "DUPLICATE_COLUMN_NAME"

    # 2. Test dry-run API (anomaly rows + dynamic sampleColumns/sampleRows)
    test_resp = client.post(
        "/api/monitor/custom-sql/test",
        json={
            "tableId": tbl["id"],
            "customSql": sql_join,
            "passCondition": "ip_cnt <= 1 AND season_cnt <= 1",
            "failOnEmpty": False,
        },
    )
    assert test_resp.status_code == 200
    td = test_resp.json()
    assert td["totalRows"] == 20
    assert td["passedRows"] == 18
    assert td["anomalyRows"] == 2
    assert td["emptyFailed"] is False
    assert [c["key"] for c in td["sampleColumns"]] == ["品号", "ip_cnt", "season_cnt", "ips"]
    assert len(td["sampleRows"]) == 2

    # 3. Standalone rule CRUD, SQL preview, run execution (anomaly + CSV export)
    rule_resp = client.post(
        "/api/monitor/rules",
        json={
            "module": "custom_sql",
            "name": "同品号多IP/销售季检测",
            "tableId": tbl["id"],
            "anomalyKind": "definite",
            "config": {
                "customSql": sql_join,
                "passCondition": "ip_cnt <= 1 AND season_cnt <= 1",
                "failOnEmpty": True,
            },
        },
    )
    assert rule_resp.status_code == 200
    rule = rule_resp.json()
    assert rule["module"] == "custom_sql"
    assert rule["config"]["sourceDatasetIds"] == ["ds_md", "ds_extra"]
    assert rule["config"]["usesTablePlaceholder"] is True

    prev_resp = client.post(
        "/api/monitor/rules/preview-sql",
        json={"module": "custom_sql", "tableId": tbl["id"], "config": rule["config"]},
    )
    assert prev_resp.status_code == 200
    assert "passed_rows" in prev_resp.json()["summarySql"]
    assert "NOT COALESCE" in prev_resp.json()["detailSql"]

    synced_ids.clear()
    run_id = client.post("/api/monitor/runs", json={"ruleIds": [rule["id"]]}).json()["id"]
    for _ in range(40):
        run_cur = client.get(f"/api/monitor/runs/{run_id}").json()
        if run_cur["status"] != "running":
            break
        time.sleep(0.05)
    assert run_cur["status"] == "succeeded"
    assert run_cur["failedRules"] == 1
    assert "ds_md" in synced_ids and "ds_extra" in synced_ids
    res_id = run_cur["results"][0]["id"]
    res = client.get(f"/api/monitor/results/{res_id}").json()
    assert res["status"] == "anomaly"
    assert res["anomalyRows"] == 2
    assert [c["key"] for c in res["detailColumns"]] == ["品号", "ip_cnt", "season_cnt", "ips"]
    assert len(res["detailRows"]) == 2
    csv_resp = client.get(f"/api/monitor/results/{res_id}/csv")
    assert csv_resp.status_code == 200
    assert "P001" in csv_resp.text

    # 4. Empty result with failOnEmpty=True -> anomaly (definite) & emptyFailed persisted in history & dashboard
    mode_state["scenario"] = "empty"
    run_id2 = client.post("/api/monitor/runs", json={"ruleIds": [rule["id"]]}).json()["id"]
    for _ in range(40):
        run_cur2 = client.get(f"/api/monitor/runs/{run_id2}").json()
        if run_cur2["status"] != "running":
            break
        time.sleep(0.05)
    assert run_cur2["failedRules"] == 1
    res2 = client.get(f"/api/monitor/results/{run_cur2['results'][0]['id']}").json()
    assert res2["status"] == "anomaly"
    assert res2["anomalyRows"] == 0
    assert res2["emptyFailed"] is True
    assert res2["summary"]["passRate"] == 0.0
    hist = client.get(f"/api/monitor/rules/{rule['id']}/history").json()
    assert hist[0]["status"] == "anomaly"
    assert hist[0]["emptyFailed"] is True
    dash = client.get("/api/monitor/dashboard").json()
    custom_mod = next(m for m in dash["byModule"] if m["module"] == "custom_sql")
    assert custom_mod["anomalyCount"] == 1
    assert dash["byTable"][0]["modules"]["custom_sql"]["status"] == "anomaly"

    # Empty result with suspected anomalyKind -> status=observed, severity=suspected, suspectedHitCount=1
    client.put(f"/api/monitor/rules/{rule['id']}", json={"anomalyKind": "suspected"})
    dash_sus = client.get("/api/monitor/dashboard").json()
    assert dash_sus["kpis"]["suspectedRules"] == 1
    assert dash_sus["byTable"][0]["modules"]["custom_sql"]["status"] == "observed"
    assert dash_sus["byTable"][0]["modules"]["custom_sql"]["severity"] == "suspected"
    assert dash_sus["byTable"][0]["modules"]["custom_sql"]["suspectedHitCount"] == 1

    # Empty result with failOnEmpty=False -> passed
    client.put(
        f"/api/monitor/rules/{rule['id']}",
        json={"anomalyKind": "definite", "config": {**rule["config"], "failOnEmpty": False}},
    )
    run_id3 = client.post("/api/monitor/runs", json={"ruleIds": [rule["id"]]}).json()["id"]
    for _ in range(40):
        run_cur3 = client.get(f"/api/monitor/runs/{run_id3}").json()
        if run_cur3["status"] != "running":
            break
        time.sleep(0.05)
    assert run_cur3["passedRules"] == 1
    assert run_cur3["results"][0]["status"] == "passed"

    # 5. Monitor group: multiple custom_sql checks on one table, run execution, matrix preservation, AI context
    mode_state["scenario"] = "anomaly"
    grp = client.post("/api/monitor/groups", json={"name": "自定义校验测试组"}).json()
    grp = client.post(f"/api/monitor/groups/{grp['id']}/tables", json={"tableId": tbl["id"]}).json()
    gt_id = grp["tables"][0]["id"]

    grp = client.post(
        f"/api/monitor/groups/{grp['id']}/tables/{gt_id}/checks",
        json={
            "module": "custom_sql",
            "name": "同品号多IP",
            "anomalyKind": "definite",
            "config": {"customSql": sql_join, "passCondition": "ip_cnt <= 1", "failOnEmpty": False},
        },
    ).json()
    grp = client.post(
        f"/api/monitor/groups/{grp['id']}/tables/{gt_id}/checks",
        json={
            "module": "custom_sql",
            "name": "同品号多销售季",
            "anomalyKind": "suspected",
            "config": {"customSql": sql_join, "passCondition": "season_cnt <= 1", "failOnEmpty": False},
        },
    ).json()
    custom_checks = [c for c in grp["tables"][0]["checks"] if c["module"] == "custom_sql"]
    assert len(custom_checks) == 2
    assert all(c["fieldName"] == "" for c in custom_checks)

    # Saving matrix without customSqlChecks preserves existing custom_sql checks
    grp_after_matrix = client.put(
        f"/api/monitor/groups/{grp['id']}/tables/{gt_id}/matrix",
        json={"primaryKeyCheck": {"enabled": True, "config": {"cleanSpecialChars": True}}},
    ).json()
    assert len([c for c in grp_after_matrix["tables"][0]["checks"] if c["module"] == "custom_sql"]) == 2

    synced_ids.clear()
    grun_id = client.post(
        f"/api/monitor/groups/{grp['id']}/runs",
        json={"checkIds": [c["id"] for c in custom_checks]},
    ).json()["id"]
    for _ in range(40):
        grun = client.get(f"/api/monitor/group-runs/{grun_id}").json()
        if grun["status"] != "running":
            break
        time.sleep(0.05)
    assert grun["status"] == "succeeded"
    assert "ds_md" in synced_ids and "ds_extra" in synced_ids

    grp_latest = client.get(f"/api/monitor/groups/{grp['id']}").json()
    assert grp_latest["tables"][0]["modules"]["custom_sql"]["status"] == "anomaly"
    assert grp_latest["tables"][0]["modules"]["custom_sql"]["checkCount"] == 2
    assert grp_latest["tables"][0]["modules"]["custom_sql"]["suspectedCount"] == 1

    ai_data = client.get(f"/api/monitor/groups/{grp['id']}/ai-dashboard-data").json()
    assert any(m["module"] == "custom_sql" for m in ai_data["byModule"])
    ai_custom = [c for c in ai_data["tables"][0]["checks"] if c["module"] == "custom_sql"]
    assert len(ai_custom) == 2
    assert len(ai_custom[0]["detailRows"]) == 2


def test_table_description_propagation_and_group_overview_html_export(client, mock):
    """Table descriptions propagate to all result views and group overview exports self-contained safe HTML."""
    mock.get("/api/data-source/ds_desc").mock(
        return_value=httpx.Response(
            200,
            json={
                "dsId": "ds_desc",
                "name": "商品主档_测试",
                "displayType": "MYSQL",
                "columns": [
                    {"name": "sku_id", "fdType": "STRING", "annotation": "SKU"},
                    {"name": "brand", "fdType": "STRING", "annotation": "品牌"},
                ],
                "utime": "2026-12-04 08:00:00",
            },
        )
    )

    desc_text = "核心商品维表（每日08:00更新）</script><img src=x onerror=alert(1)>"
    tbl_resp = client.post(
        "/api/monitor/tables",
        json={
            "datasetId": "ds_desc",
            "primaryKeys": ["sku_id"],
            "description": desc_text,
        },
    )
    assert tbl_resp.status_code == 200
    tbl = tbl_resp.json()
    assert tbl["description"] == desc_text

    mon = client.app.state.monitor

    async def fake_sync(ds_id: str, *, force_refresh=False, auto_start=True):
        return {
            "datasetId": ds_id,
            "datasetName": "商品主档_测试",
            "sparkTable": f"monitor_db.mon_{ds_id}",
            "action": "reused",
            "rowCount": 10,
            "sourceUtime": "2026-12-04 08:00:00",
            "syncedAt": "2026-12-04T09:00:00+08:00",
        }

    async def fake_exec(sql, columns, engine, dataset_ids, *, auto_start_spark=True):
        if "dup_pk_groups" in columns:
            return [{"total_rows": 10, "dup_pk_groups": 1, "dup_pk_rows": 2, "null_pk_rows": 0}]
        return [
            {"__anomaly_type": "主键重复", "__pk_value": "SKU-001", "__dup_count": 2, "sku_id": "SKU-001"},
            {"__anomaly_type": "主键重复", "__pk_value": "SKU-001", "__dup_count": 2, "sku_id": "SKU-001"},
        ]

    mon.spark.sync_dataset = fake_sync
    mon.spark.execute_query = fake_exec

    # Standalone rule -> tableDescription propagated to rule, dashboard, run, result
    rule = client.post(
        "/api/monitor/rules",
        json={"module": "primary_key", "name": "SKU主键判重", "tableId": tbl["id"], "config": {}},
    ).json()
    assert rule["tableDescription"] == desc_text

    run_id = client.post("/api/monitor/runs", json={"ruleIds": [rule["id"]]}).json()["id"]
    for _ in range(40):
        rcur = client.get(f"/api/monitor/runs/{run_id}").json()
        if rcur["status"] != "running":
            break
        time.sleep(0.05)
    assert rcur["status"] == "succeeded"
    assert rcur["results"][0]["tableDescription"] == desc_text
    res_detail = client.get(f"/api/monitor/results/{rcur['results'][0]['id']}").json()
    assert res_detail["tableDescription"] == desc_text

    dash = client.get("/api/monitor/dashboard").json()
    assert dash["byTable"][0]["description"] == desc_text
    assert dash["rules"][0]["tableDescription"] == desc_text

    # Monitor group -> tableDescription propagated to checks, runs, results, ai-dashboard-data, and exported HTML
    grp = client.post(
        "/api/monitor/groups",
        json={"name": "商品质检组</script>", "description": "商品主档专项监控"},
    ).json()
    grp = client.post(f"/api/monitor/groups/{grp['id']}/tables", json={"tableId": tbl["id"]}).json()
    gt_id = grp["tables"][0]["id"]
    grp = client.post(
        f"/api/monitor/groups/{grp['id']}/tables/{gt_id}/checks",
        json={"module": "primary_key", "name": "组内SKU判重", "config": {}},
    ).json()
    chk_id = grp["tables"][0]["checks"][0]["id"]
    assert grp["tables"][0]["checks"][0]["tableDescription"] == desc_text

    grun_id = client.post(f"/api/monitor/groups/{grp['id']}/runs", json={"checkIds": [chk_id]}).json()["id"]
    for _ in range(40):
        grun = client.get(f"/api/monitor/group-runs/{grun_id}").json()
        if grun["status"] != "running":
            break
        time.sleep(0.05)
    assert grun["status"] == "succeeded"
    assert grun["results"][0]["tableDescription"] == desc_text
    gres_id = grun["results"][0]["id"]
    gres_detail = client.get(f"/api/monitor/group-results/{gres_id}").json()
    assert gres_detail["tableDescription"] == desc_text

    # Group result CSV works properly
    gcsv = client.get(f"/api/monitor/group-results/{gres_id}/csv")
    assert gcsv.status_code == 200
    assert "SKU-001" in gcsv.text

    # AI dashboard data includes table description
    ai_data = client.get(f"/api/monitor/groups/{grp['id']}/ai-dashboard-data").json()
    assert ai_data["tables"][0]["description"] == desc_text

    # Group overview HTML export (default includeHistory=true)
    html_resp = client.get(f"/api/monitor/groups/{grp['id']}/export-html?detailLimit=500")
    assert html_resp.status_code == 200
    assert "text/html" in html_resp.headers["content-type"]
    assert "attachment;" in html_resp.headers["content-disposition"]
    body = html_resp.text
    assert body.startswith("<!DOCTYPE html>")
    # Zero external CDN references
    assert "http://" not in body and "https://" not in body
    # Embedded report data & XSS breakout safety (raw </script> must not appear inside JSON script block)
    marker = '<script id="gd-monitor-report-data" type="application/json">'
    assert marker in body
    json_chunk = body.split(marker, 1)[1].split("</script>", 1)[0]
    assert "<img" not in json_chunk
    parsed = json.loads(json_chunk)
    assert parsed["includeHistory"] is True
    assert parsed["group"]["name"] == "商品质检组</script>"
    assert parsed["tables"][0]["description"] == desc_text
    assert parsed["tables"][0]["checks"][0]["detailRows"][0]["sku_id"] == "SKU-001"
    assert len(parsed["runs"]) >= 1
    assert len(parsed["trend"]) >= 1

    # Group overview HTML export with includeHistory=false omits runs/trend from embedded JSON and supports 2-col layout
    no_hist_resp = client.get(f"/api/monitor/groups/{grp['id']}/export-html?detailLimit=500&includeHistory=false")
    assert no_hist_resp.status_code == 200
    no_hist_body = no_hist_resp.text
    assert "http://" not in no_hist_body and "https://" not in no_hist_body
    assert ".grid-2" in no_hist_body
    no_hist_json = no_hist_body.split(marker, 1)[1].split("</script>", 1)[0]
    no_hist_parsed = json.loads(no_hist_json)
    assert no_hist_parsed["includeHistory"] is False
    assert no_hist_parsed["runs"] == []
    assert no_hist_parsed["trend"] == []
    assert no_hist_parsed["tables"][0]["checks"][0]["detailRows"][0]["sku_id"] == "SKU-001"


def test_group_table_filter_sql_migration_and_combine(tmp_path: Path):
    """Legacy DBs auto-migrate monitor_group_tables.filter_sql, and build_base_subquery AND-merges safely."""
    import sqlite3

    from backend.app.db import Database
    from backend.app.services.monitor_sql import (
        MonitorError,
        build_base_subquery,
        combine_filter_sql,
    )

    db_path = tmp_path / "legacy_gt_filter.db"
    conn = sqlite3.connect(db_path)
    conn.execute(
        """
        CREATE TABLE monitor_group_tables (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            group_id INTEGER NOT NULL,
            table_id INTEGER NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            enabled INTEGER NOT NULL DEFAULT 1,
            engine_override TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(group_id, table_id)
        )
        """
    )
    conn.execute(
        "INSERT INTO monitor_group_tables(group_id, table_id, sort_order, enabled, created_at, updated_at) "
        "VALUES (1, 10, 0, 1, '2026-12-01T00:00:00+08:00', '2026-12-01T00:00:00+08:00')"
    )
    conn.commit()
    conn.close()

    db = Database(db_path)
    row = db.one("SELECT * FROM monitor_group_tables WHERE id = 1")
    assert row is not None
    assert row["filter_sql"] == ""

    assert combine_filter_sql("", "") == ""
    assert combine_filter_sql("a = 1", "") == "a = 1"
    assert combine_filter_sql("", "b = 2") == "b = 2"
    assert combine_filter_sql("a = 1 OR c = 3", "b = 2") == "(a = 1 OR c = 3) AND (b = 2)"

    tbl = {
        "datasetId": "ds_x",
        "datasetName": "test_tbl",
        "ignoreBlankRows": False,
        "columns": [{"name": "a", "type": "INT"}, {"name": "season", "type": "STRING"}],
        "filterSql": "a = 1 OR a = 2",
        "groupFilterSql": "AND season = '2026Q4'",
    }
    subq = build_base_subquery(tbl, "spark_local", r"\s+")
    assert "(a = 1 OR a = 2)" in subq
    assert "(season = '2026Q4')" in subq
    assert "\n    AND (" in subq

    with pytest.raises(MonitorError):
        build_base_subquery({**tbl, "groupFilterSql": "season = '2026Q4'; DROP TABLE t"}, "spark_local", r"\s+")


def test_api_group_table_per_group_filter_isolation_execution_helpers_and_exports(client, mock):
    """Per-group-table pre-filter AND-merges with global table filter across preview, runs, helpers, and exports."""
    mock.get("/api/data-source/ds_flt").mock(
        return_value=httpx.Response(
            200,
            json={
                "dsId": "ds_flt",
                "name": "销售明细_测试",
                "displayType": "MYSQL",
                "columns": [
                    {"name": "sku_id", "fdType": "STRING", "annotation": "SKU"},
                    {"name": "season", "fdType": "STRING", "annotation": "产品季"},
                    {"name": "channel", "fdType": "STRING", "annotation": "渠道"},
                    {"name": "is_deleted", "fdType": "BIGINT", "annotation": "删除标记"},
                ],
                "utime": "2026-12-07 08:00:00",
            },
        )
    )

    tbl = client.post(
        "/api/monitor/tables",
        json={
            "datasetId": "ds_flt",
            "primaryKeys": ["sku_id"],
            "ignoreBlankRows": False,
            "filterSql": "is_deleted = 0 OR channel = '直营'",
            "description": "多组共用销售表",
        },
    ).json()

    grp_a = client.post("/api/monitor/groups", json={"name": "2026Q4专项组"}).json()
    grp_b = client.post("/api/monitor/groups", json={"name": "线上渠道专项组"}).json()

    # Add same table to Group A with leading-AND groupFilterSql (auto-stripped)
    grp_a = client.post(
        f"/api/monitor/groups/{grp_a['id']}/tables",
        json={"tableId": tbl["id"], "groupFilterSql": "AND season = '2026Q4'"},
    ).json()
    gt_a = grp_a["tables"][0]
    assert gt_a["filterSql"] == "season = '2026Q4'"
    assert gt_a["effectiveFilterSql"] == "(is_deleted = 0 OR channel = '直营') AND (season = '2026Q4')"

    # Add same table to Group B without group filter, then update via PUT
    grp_b = client.post(
        f"/api/monitor/groups/{grp_b['id']}/tables",
        json={"tableId": tbl["id"]},
    ).json()
    gt_b = grp_b["tables"][0]
    assert gt_b["filterSql"] == ""
    assert gt_b["effectiveFilterSql"] == "is_deleted = 0 OR channel = '直营'"

    # Invalid filter SQL rejected on update
    bad = client.put(
        f"/api/monitor/groups/{grp_b['id']}/tables/{gt_b['id']}",
        json={"filterSql": "WHERE channel = '线上'"},
    )
    assert bad.status_code == 400

    grp_b = client.put(
        f"/api/monitor/groups/{grp_b['id']}/tables/{gt_b['id']}",
        json={"filterSql": "channel = '线上'"},
    ).json()
    gt_b = grp_b["tables"][0]
    assert gt_b["filterSql"] == "channel = '线上'"
    assert gt_b["effectiveFilterSql"] == "(is_deleted = 0 OR channel = '直营') AND (channel = '线上')"

    # Group A remains unaffected by Group B update
    refreshed_a = client.get(f"/api/monitor/groups/{grp_a['id']}").json()
    assert refreshed_a["tables"][0]["filterSql"] == "season = '2026Q4'"

    # SQL preview reflects per-group merged filter and isolates standalone rules
    prev_a = client.post(
        "/api/monitor/groups/preview-sql",
        json={"groupId": grp_a["id"], "groupTableId": gt_a["id"], "module": "primary_key", "config": {}},
    ).json()
    assert "(is_deleted = 0 OR channel = '直营')" in prev_a["summarySql"]
    assert "(season = '2026Q4')" in prev_a["summarySql"]
    assert "channel = '线上'" not in prev_a["summarySql"]

    prev_b = client.post(
        "/api/monitor/groups/preview-sql",
        json={"groupId": grp_b["id"], "groupTableId": gt_b["id"], "module": "primary_key", "config": {}},
    ).json()
    assert "(is_deleted = 0 OR channel = '直营')" in prev_b["summarySql"]
    assert "(channel = '线上')" in prev_b["summarySql"]
    assert "season = '2026Q4'" not in prev_b["summarySql"]

    prev_standalone = client.post(
        "/api/monitor/rules/preview-sql",
        json={"module": "primary_key", "tableId": tbl["id"], "config": {}},
    ).json()
    assert "(is_deleted = 0 OR channel = '直营')" in prev_standalone["summarySql"]
    assert "season = '2026Q4'" not in prev_standalone["summarySql"]
    assert "channel = '线上'" not in prev_standalone["summarySql"]

    # Mock Spark engine to capture executed SQL for runs, sample-values, and custom_sql probe/test
    mon = client.app.state.monitor
    captured_sqls: list[str] = []

    async def fake_sync(ds_id: str, *, force_refresh=False, auto_start=True):
        return {
            "datasetId": ds_id,
            "datasetName": "销售明细_测试",
            "sparkTable": f"monitor_db.mon_{ds_id}",
            "action": "reused",
            "rowCount": 5,
            "sourceUtime": "2026-12-07 08:00:00",
            "syncedAt": "2026-12-07T09:00:00+08:00",
        }

    async def fake_exec(sql, columns, engine, dataset_ids, *, auto_start_spark=True):
        captured_sqls.append(sql)
        if "dup_pk_groups" in columns:
            return [{"total_rows": 5, "dup_pk_groups": 0, "dup_pk_rows": 0, "null_pk_rows": 0}]
        if "passed_rows" in columns:
            return [{"total_rows": 5, "passed_rows": 5, "anomaly_rows": 0}]
        if columns == ["val", "cnt"]:
            return [{"val": "2026Q4", "cnt": 5}]
        return []

    async def fake_probe(sql, engine, dataset_ids, *, auto_start_spark=True, reject_duplicates=True):
        captured_sqls.append(sql)
        return [{"name": "sku_id", "type": "STRING"}, {"name": "season", "type": "STRING"}]

    mon.spark.sync_dataset = fake_sync
    mon.spark.execute_query = fake_exec
    mon.spark.probe_sql_columns = fake_probe

    # Helper: sample-values with vs without groupTableId
    captured_sqls.clear()
    r_samp_grp = client.get(f"/api/monitor/tables/{tbl['id']}/sample-values?field=season&groupTableId={gt_a['id']}")
    assert r_samp_grp.status_code == 200
    assert "(season = '2026Q4')" in captured_sqls[-1]
    assert "(is_deleted = 0 OR channel = '直营')" in captured_sqls[-1]

    captured_sqls.clear()
    r_samp_raw = client.get(f"/api/monitor/tables/{tbl['id']}/sample-values?field=season")
    assert r_samp_raw.status_code == 200
    assert "season = '2026Q4'" not in captured_sqls[-1]

    # Helper: custom_sql probe & test with groupTableId expands {{table}} with merged filter
    captured_sqls.clear()
    r_probe = client.post(
        "/api/monitor/custom-sql/probe",
        json={
            "tableId": tbl["id"],
            "groupTableId": gt_a["id"],
            "customSql": "SELECT sku_id, season FROM {{table}}",
            "passCondition": "season = '2026Q4'",
        },
    )
    assert r_probe.status_code == 200
    assert "(is_deleted = 0 OR channel = '直营')" in captured_sqls[-1]
    assert "(season = '2026Q4')" in captured_sqls[-1]

    captured_sqls.clear()
    r_test = client.post(
        "/api/monitor/custom-sql/test",
        json={
            "tableId": tbl["id"],
            "groupTableId": gt_a["id"],
            "customSql": "SELECT sku_id, season FROM {{table}}",
            "passCondition": "season = '2026Q4'",
        },
    )
    assert r_test.status_code == 200
    assert "(season = '2026Q4')" in r_test.json()["summarySql"]
    assert "(is_deleted = 0 OR channel = '直营')" in r_test.json()["summarySql"]

    # Group run for both primary_key & custom_sql {{table}} executes with merged filter
    client.post(
        f"/api/monitor/groups/{grp_a['id']}/tables/{gt_a['id']}/checks",
        json={"module": "primary_key", "name": "主键判重", "config": {}},
    )
    client.post(
        f"/api/monitor/groups/{grp_a['id']}/tables/{gt_a['id']}/checks",
        json={
            "module": "custom_sql",
            "name": "自定义口径",
            "anomalyKind": "definite",
            "config": {
                "customSql": "SELECT sku_id, season FROM {{table}}",
                "passCondition": "sku_id IS NOT NULL",
            },
        },
    )
    captured_sqls.clear()
    run_id = client.post(f"/api/monitor/groups/{grp_a['id']}/runs", json={}).json()["id"]
    for _ in range(40):
        cur_run = client.get(f"/api/monitor/group-runs/{run_id}").json()
        if cur_run["status"] != "running":
            break
        time.sleep(0.05)
    assert cur_run["status"] == "succeeded"
    assert len(captured_sqls) >= 2
    for executed_sql in captured_sqls:
        assert "(is_deleted = 0 OR channel = '直营')" in executed_sql
        assert "(season = '2026Q4')" in executed_sql

    # AI dashboard data & offline HTML export both carry filter metadata
    ai_data = client.get(f"/api/monitor/groups/{grp_a['id']}/ai-dashboard-data").json()
    assert ai_data["tables"][0]["tableFilterSql"] == "is_deleted = 0 OR channel = '直营'"
    assert ai_data["tables"][0]["groupFilterSql"] == "season = '2026Q4'"
    assert ai_data["tables"][0]["effectiveFilterSql"] == "(is_deleted = 0 OR channel = '直营') AND (season = '2026Q4')"

    html_resp = client.get(f"/api/monitor/groups/{grp_a['id']}/export-html")
    assert html_resp.status_code == 200
    marker = '<script id="gd-monitor-report-data" type="application/json">'
    exported = json.loads(html_resp.text.split(marker, 1)[1].split("</script>", 1)[0])
    assert exported["tables"][0]["tableFilterSql"] == "is_deleted = 0 OR channel = '直营'"
    assert exported["tables"][0]["groupFilterSql"] == "season = '2026Q4'"
    assert exported["tables"][0]["effectiveFilterSql"] == "(is_deleted = 0 OR channel = '直营') AND (season = '2026Q4')"

    # Clearing group filter restores effectiveFilterSql to global table filter only
    cleared = client.put(
        f"/api/monitor/groups/{grp_a['id']}/tables/{gt_a['id']}",
        json={"filterSql": ""},
    ).json()
    assert cleared["tables"][0]["filterSql"] == ""
    assert cleared["tables"][0]["effectiveFilterSql"] == "is_deleted = 0 OR channel = '直营'"


