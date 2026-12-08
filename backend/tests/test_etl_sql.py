import re
import time

import sqlglot

from backend.app.db import now
from backend.app.services.etl_sql import convert, formula_sql, statement

FIELDS = {
    "ds_order": [{"fdId": "a", "name": "order_no"}, {"fdId": "b", "name": "amount"}, {"fdId": "c", "name": "shop_id"},
                 {"fdId": "d", "name": "status"}],
    "ds_shop": [{"fdId": "e", "name": "shop_id"}, {"fdId": "f", "name": "shop_name_v2"}],
}
META = {"ds_order": {"name": "dwd_order"}, "ds_shop": {"name": "门店维表"}}

# order → filter → sql(with shop) → out1; the sql node also feeds a group → out2.
ETL = {
    "dataFlowId": "f1", "name": "订单加工", "version": 7,
    "actions": [
        {"id": "i1", "type": "INPUT_DATASET", "inputDsId": "ds_order"},
        {"id": "i2", "type": "INPUT_DATASET", "inputDsId": "ds_shop",
         "relativeFieldAlias": {"e": "shop_id", "f": "shop_name"}},  # the dataset renamed shop_name since
        {"id": "flt", "type": "FILTER_ROWS", "name": "筛选", "sources": ["i1"], "combineType": "AND", "conditions": [
            {"name": "status", "fdType": "STRING", "filterType": "NE", "filterValue": [{"v": "取消", "type": "VALUE"}],
             "withoutNull": False},
            {"name": "amount", "fdType": "DOUBLE", "filterType": "GE", "filterValue": [{"v": "0", "type": "VALUE"}]}]},
        {"id": "sql", "type": "SQL_SCRIPT", "name": "SQL", "sources": ["flt", "i2", "i1"], "enableInputAlias": True,
         "aliases": {"i2": "shop"},
         "sql": "with input3 as (\n    select\n     1 x\n)\nselect\n o.order_no\n,o.amount\n,shop.shop_name -- 门店\n"
                "from input1 o left join shop on o.shop_id = shop.shop_id\nwhere o.amount > 0 -- 过滤;",
         "schema": [{"name": "order_no"}, {"name": "amount"}, {"name": "shop_name"}]},
        {"id": "o1", "type": "OUTPUT_DATASET", "sources": ["sql"], "dataSource": {"dsId": "out1", "name": "dwm_order_df"}},
        {"id": "grp", "type": "GROUP_BY", "name": "分组", "sources": ["sql"],
         "zoneData": {"row": [{"name": "shop_name"}], "metric": [{"name": "amount", "aggrType": "SUM", "alias": "金额"},
                                                                  {"name": "订单数"}]},
         "newMetric": [{"name": "订单数", "formula": "COUNT(DISTINCT [order_no])", "isAggregated": True}]},
        {"id": "o2", "type": "OUTPUT_DATASET", "sources": ["grp"], "dataSource": {"dsId": "out2", "name": "门店汇总"}},
    ],
}


def run(etl=ETL):
    return convert(etl, FIELDS, META, {})


def test_temp_tables_inline_and_naming():
    out = run()
    sql = out["sql"]
    assert out["status"] == "ok", out["notes"]
    # flt and sql feed both outputs (canvas order: out1 first); grp only feeds out2 and is inlined.
    assert "CREATE TABLE tmp_dwm_order_df_001 AS" in sql and "CREATE TABLE tmp_dwm_order_df_002 AS" in sql
    assert "DROP TABLE IF EXISTS tmp_dwm_order_df_001\n;" in sql
    assert "tmp_门店汇总" not in sql and "INSERT OVERWRITE TABLE `门店汇总`\nSELECT\n shop_name" in sql
    assert "INSERT OVERWRITE TABLE dwm_order_df\nSELECT\n order_no\n,amount\n,shop_name\nFROM tmp_dwm_order_df_002\n;" in sql
    assert out["bindings"] == {"dwd_order": "ds_order", "门店维表": "ds_shop", "dwm_order_df": "out1", "门店汇总": "out2"}
    assert all(type(s).__name__ != "Command" for s in sqlglot.parse(sql, read="spark"))


def test_generated_selects_list_columns():
    sql = run()["sql"]
    flt = sql.split("CREATE TABLE tmp_dwm_order_df_001 AS\n")[1].split(";")[0]
    assert flt == ("SELECT\n order_no\n,amount\n,shop_id\n,status\nFROM dwd_order\n"
                   "WHERE (status <> '取消' OR status IS NULL)\nAND amount >= 0\n")
    assert "SUM(amount) AS `金额`" in sql and "COUNT(DISTINCT order_no) AS `订单数`" in sql
    assert "GROUP BY shop_name\n;" in sql
    user_sql = [n["sql"] for n in ETL["actions"] if n["type"] == "SQL_SCRIPT"]
    assert not re.search(r"select\s+\*", sql.replace(user_sql[0], ""), re.I)


def test_sql_node_keeps_text_and_replaces_inputs_in_place():
    sql = run()["sql"]
    body = sql.split("CREATE TABLE tmp_dwm_order_df_002 AS\n")[1].split("\n\n")[0]
    # input1 is the filter (aliased by the user as o), shop is the renamed input (needs a subquery and keeps its name),
    # the CTE named input3 shadows that input, comments survive and the trailing comment does not swallow the semicolon.
    assert body.startswith("with input3 as (\n    select\n     1 x\n)\nselect\n o.order_no\n,o.amount\n,shop.shop_name -- 门店\n")
    assert "from tmp_dwm_order_df_001 o left join (\n    SELECT\n     shop_id\n    ,shop_name_v2 AS shop_name\n    FROM `门店维表`\n) shop on" in body
    assert "where o.amount > 0 -- 过滤;\n;" in body and "dwd_order" not in body


def test_input_straight_to_output_and_unsupported_nodes():
    etl = {"dataFlowId": "f2", "name": "直出", "actions": [
        {"id": "i1", "type": "INPUT_DATASET", "inputDsId": "ds_order"},
        {"id": "x", "type": "MYSTERY", "name": "新节点", "sources": ["i1"]},
        {"id": "o1", "type": "OUTPUT_DATASET", "sources": ["i1"], "dataSource": {"dsId": "o", "name": "copy"}},
        {"id": "o2", "type": "OUTPUT_DATASET", "sources": ["x"], "dataSource": {"dsId": "p", "name": "copy2"}}]}
    out = run(etl)
    assert "INSERT OVERWRITE TABLE copy\nSELECT\n order_no\n,amount\n,shop_id\n,status\nFROM dwd_order\n;" in out["sql"]
    assert out["status"] == "partial" and any("MYSTERY" in n for n in out["notes"])


def test_visual_node_shapes():
    etl = {"dataFlowId": "f3", "name": "可视化", "actions": [
        {"id": "i1", "type": "INPUT_DATASET", "inputDsId": "ds_order"},
        {"id": "i2", "type": "INPUT_DATASET", "inputDsId": "ds_shop"},
        {"id": "calc", "type": "CALCULATOR", "sources": ["i1"], "formulas": [
            {"name": "x2", "expr": "[amount]*2"}, {"name": "x4", "expr": "[x2]*2"},
            {"name": "j", "expr": "get_json_object([status],'$.a[0]')"}]},
        {"id": "join", "type": "JOIN_DATA", "sources": ["calc", "i2"], "dataFusion": {
            "dataSources": [{"key": "calc"}, {"key": "i2"}],
            "columnFuses": [{"leftKey": "calc", "rightKey": "i2", "joinType": "LEFT_OUTER",
                             "predicates": [{"leftColumn": "shop_id", "rightColumn": "shop_id"}]}],
            "selectedColumns": [{"name": "order_no", "dsKey": "calc"}, {"name": "x4", "dsKey": "calc"},
                                {"name": "shop_id", "dsKey": "i2", "isIgnored": True},
                                {"name": "shop_name_v2", "dsKey": "i2", "newName": "门店"}]}},
        {"id": "app", "type": "APPEND_ROWS", "sources": ["join", "i2"], "dataFusion": {"unionType": "INCLUDE_ALL"}},
        {"id": "dd", "type": "REMOVE_DUPLICATES", "sources": ["app"], "columnNames": ["order_no"]},
        {"id": "o1", "type": "OUTPUT_DATASET", "sources": ["dd"], "dataSource": {"dsId": "o", "name": "宽表"}}]}
    sql = run(etl)["sql"]
    assert "(amount*2)*2 AS x4" in sql and "get_json_object(status,'$.a[0]') AS j" in sql
    assert "FROM `tmp_宽表_001` t1\nLEFT JOIN `门店维表` t2 ON t1.shop_id = t2.shop_id" in sql
    assert "t2.shop_name_v2 AS `门店`" in sql and "t2.shop_id" not in sql.split("LEFT JOIN")[0]
    assert "NULL AS order_no" in sql and "UNION ALL" in sql
    assert "ROW_NUMBER() OVER (PARTITION BY order_no ORDER BY order_no) AS _rn" in sql and "WHERE _rn = 1\n;" in sql
    assert not re.search(r"select\s+\*", sql, re.I)
    assert all(type(s).__name__ != "Command" for s in sqlglot.parse(sql, read="spark"))


def test_helpers():
    assert formula_sql('IF([渠道]="抖音",[a b],split([x], ",")[0])') == 'IF(`渠道`="抖音",`a b`,split(x, ",")[0])'
    assert formula_sql("concat(acc, array(if(acc[size(acc)-1] < 0, x, 0)))") == "concat(acc, array(if(acc[size(acc)-1] < 0, x, 0)))"
    assert formula_sql("CASE WHEN [s]=1 THEN 1 ELSE[b] END AS name") == "CASE WHEN s=1 THEN 1 ELSE b END"
    assert statement("select 1 -- c;") == "select 1 -- c;\n;"
    assert statement("select '--' x") == "select '--' x\n;"


def wait(client):
    for _ in range(200):
        status = client.get("/api/etl-sql").json()
        if not status["running"]:
            return status
        time.sleep(0.02)
    raise AssertionError("job did not finish")


def test_job_writes_files_mirroring_directories(client, mock, db):
    with db.conn() as c:
        c.executemany("INSERT INTO etl_flows(flow_id, name, dir_path, outputs_json, synced_at) VALUES (?, ?, ?, '[]', ?)",
                      [("f1", "订单加工", "数仓 / DWM", now()), ("f9", "别处", "测试", now())])
    mock.get("/api/etl/f1/edit").respond(200, json=ETL)
    mock.get("/api/directory/ETL", params={"dirId": "d1"}).respond(200, json={"count": 3, "contents": [
        {"dirId": "d2", "dirName": "DWM", "hasChildDir": False}, {"dirId": "d3", "dirName": "空目录", "hasChildDir": False},
        {"dataFlowId": "f1", "name": "订单加工"}]})
    mock.get("/api/directory/ETL").respond(200, json={"count": 2, "contents": [
        {"dirId": "d1", "dirName": "数仓", "hasChildDir": True}, {"dirId": "d9", "dirName": "测试", "hasChildDir": False}]})
    mock.get("/api/data-source/ds_order").respond(200, json={"name": "dwd_order", "columns": FIELDS["ds_order"]})
    mock.get("/api/data-source/ds_shop").respond(200, json={"name": "门店维表", "columns": FIELDS["ds_shop"]})

    client.post("/api/etl-sql", json={"dirPrefix": "数仓"})
    status = wait(client)
    assert status["counts"] == {"ok": 1} and [f["flowId"] for f in status["flows"]] == ["f1"]
    folders = {f["id"]: f for f in client.get("/api/folders").json()}
    files = client.get("/api/saved").json()
    assert len(files) == 1 and files[0]["name"] == "订单加工" and files[0]["bindings"]["dwd_order"] == "ds_order"
    path, fid = [], files[0]["folderId"]
    while fid:
        path.insert(0, folders[fid]["name"])
        fid = folders[fid]["parentId"]
    assert path == ["观远ETL", "数仓", "DWM"]
    # Folders without ETLs are mirrored too, but only under the prefix; an emptied folder Guandata no longer has goes.
    gone = client.post("/api/folders", json={"name": "旧目录", "parentId": files[0]["folderId"]}).json()["id"]
    client.post("/api/etl-sql", json={"dirPrefix": "数仓"})
    wait(client)
    folders = {f["id"]: f for f in client.get("/api/folders").json()}
    assert gone not in folders
    assert {f["name"] for f in folders.values()} == {"观远ETL", "数仓", "DWM", "空目录"}

    # Regenerating replaces the same file; a hand-edited one is left alone unless forced.
    client.post("/api/etl-sql", json={"dirPrefix": "数仓"})
    wait(client)
    assert len(client.get("/api/saved").json()) == 1 and len(client.get("/api/folders").json()) == 4
    saved = files[0]
    client.put(f"/api/saved/{saved['id']}", json={**saved, "sql": "-- mine"})
    client.post("/api/etl-sql", json={"dirPrefix": "数仓"})
    assert wait(client)["counts"] == {"edited": 1}
    assert client.get("/api/saved").json()[0]["sql"] == "-- mine"
    client.post("/api/etl-sql", json={"dirPrefix": "数仓", "force": True})
    assert wait(client)["counts"] == {"ok": 1}
    assert client.get("/api/saved").json()[0]["sql"].startswith("-- ETL：订单加工")
