from backend.app.services.lineage import SqlLineage, build

SQL = """
WITH base AS (SELECT * FROM input1 WHERE qty > 0)
SELECT b.order_no, s.shop_name AS 门店, SUM(b.qty * b.old_price), '正常' AS kind
FROM base b
LEFT JOIN shop s ON b.shop_id = s.shop_id
LEFT JOIN shop s2 ON b.shop_id = s2.shop_id
GROUP BY b.order_no, s.shop_name
UNION ALL
SELECT order_no, NULL, -qty * old_price, '退货' FROM input1;
"""

ETL = {
    "dataFlowId": "f1", "name": "订单加工", "version": 3, "utime": "2026-10-01 10:00:00",
    "actions": [
        {"id": "o1", "type": "OUTPUT_DATASET", "name": "订单宽表", "sources": ["sc"], "dataSource": {"dsId": "out1"}},
        {"id": "i1", "type": "INPUT_DATASET", "name": "订单", "inputDsId": "ds1",
         "relativeFieldAlias": {"fa": "order_no", "fb": "qty", "fc": "old_price"}},
        {"id": "i2", "type": "INPUT_DATASET", "name": "门店", "inputDsId": "ds2"},
        {"id": "s1", "type": "SQL_SCRIPT", "name": "合并", "sources": ["i1", "i2"], "sql": SQL,
         "enableInputAlias": True, "aliases": {"i2": "shop"},
         "schema": [{"name": "order_no"}, {"name": "门店"}, {"name": "sum((qty * old_price))"}, {"name": "kind"}]},
        {"id": "c1", "type": "CALCULATOR", "name": "计算", "sources": ["s1"],
         "formulas": [{"name": "x2", "expr": "[kind] + 1"}, {"name": "x3", "expr": "[x2] * 2"}]},
        {"id": "f1", "type": "FILTER_ROWS", "name": "筛选", "sources": ["c1"],
         "conditions": [{"name": "kind", "filterType": "EQ", "filterValue": [{"v": "正常"}]}]},
        {"id": "sc", "type": "SELECT_COLUMNS", "name": "选择列", "sources": ["f1"], "columns": [
            {"name": "order_no", "dsKey": "f1", "newName": "订单号"}, {"name": "门店", "dsKey": "f1"},
            {"name": "sum((qty * old_price))", "dsKey": "f1", "newName": "金额"}, {"name": "x3", "dsKey": "f1"},
            {"name": "kind", "dsKey": "f1", "isIgnored": True}]},
        {"id": "o2", "type": "OUTPUT_DATASET", "name": "旁支", "sources": ["i3"], "outputDsId": "out2"},
        {"id": "i3", "type": "INPUT_DATASET", "name": "其他", "inputDsId": "ds3"},
    ],
}
# ds1 renamed old_price to price after the ETL was built, and gained shop_id; the ETL keeps its own name.
DS1 = [{"fdId": "fa", "name": "order_no"}, {"fdId": "fb", "name": "qty"}, {"fdId": "fc", "name": "price"},
       {"fdId": "fd", "name": "shop_id"}]
DS2 = [{"fdId": "g1", "name": "shop_id"}, {"fdId": "g2", "name": "shop_name"}]


def conds(node, column):
    return [node["conditions"][i]["text"] for i in node["mapping"][column]["conds"]]


def test_lineage_api_traces_sql_and_visual_nodes(client, mock):
    mock.get("/api/data-source/out1").respond(200, json={"dsId": "out1", "model": {"dataFlowId": "f1"}})
    mock.get("/api/etl/f1/edit").respond(200, json=ETL)
    mock.get("/api/data-source/ds1").respond(200, json={"dsId": "ds1", "columns": DS1})
    mock.get("/api/data-source/ds2").respond(200, json={"dsId": "ds2", "columns": DS2})
    body = client.get("/api/datasets/out1/lineage").json()
    nodes = body["nodes"]
    assert body["target"] == "o1" and body["etl"]["version"] == 3 and "i3" not in nodes

    assert nodes["i1"]["columns"] == ["order_no", "qty", "old_price", "shop_id"]
    assert nodes["i1"]["mapping"]["old_price"]["column"] == "price"

    s1 = nodes["s1"]
    assert s1["status"] == "ok" and s1["columns"][2] == "sum((qty * old_price))"
    m = s1["mapping"]
    assert m["order_no"]["kind"] == "direct" and m["order_no"]["refs"] == [["i1", "order_no"]]
    assert m["门店"]["kind"] == "rename" and m["门店"]["refs"] == [["i2", "shop_name"]]
    assert m["sum((qty * old_price))"]["kind"] == "agg"
    assert sorted(map(tuple, m["sum((qty * old_price))"]["refs"])) == [("i1", "old_price"), ("i1", "qty")]
    assert m["kind"]["kind"] == "const" and m["kind"]["refs"] == []
    # The used outer join counts for 门店, the unused one for nothing; the CTE filter shapes the amount.
    assert any("s.shop_id" in t for t in conds(s1, "门店")) and not any("s2" in t for t in conds(s1, "门店"))
    assert any("qty > 0" in t for t in conds(s1, "sum((qty * old_price))"))
    assert not any("JOIN" in t or "shop_id" in t for t in conds(s1, "sum((qty * old_price))"))

    assert nodes["c1"]["mapping"]["x3"] == {**nodes["c1"]["mapping"]["x3"], "kind": "expr", "refs": [["s1", "kind"]]}
    assert nodes["f1"]["conditions"][0]["refs"] == [["c1", "kind"]]
    sc = nodes["sc"]
    assert sc["columns"] == ["订单号", "门店", "金额", "x3"]
    assert sc["mapping"]["订单号"] == {**sc["mapping"]["订单号"], "kind": "rename", "refs": [["f1", "order_no"]]}
    assert nodes["o1"]["columns"] == sc["columns"]


def test_lineage_join_group_and_unreadable_input():
    etl = {"actions": [
        {"id": "o", "type": "OUTPUT_DATASET", "sources": ["g"], "outputDsId": "out"},
        {"id": "a", "type": "INPUT_DATASET", "inputDsId": "da", "relativeFieldAlias": {"x": "城市代码", "y": "销量"}},
        {"id": "b", "type": "INPUT_DATASET", "inputDsId": "db"},
        {"id": "j", "type": "JOIN_DATA", "sources": ["a", "b"], "dataFusion": {
            "columnFuses": [{"leftKey": "a", "rightKey": "b", "joinType": "INNER",
                             "predicates": [{"leftColumn": "城市代码", "rightColumn": "代码"}]}],
            "selectedColumns": [{"name": "销量", "dsKey": "a"}, {"name": "城市", "dsKey": "b", "newName": "城市名"}]}},
        {"id": "g", "type": "GROUP_BY", "sources": ["j"], "zoneData": {
            "row": [{"name": "城市名"}], "metric": [{"name": "销量", "alias": "总销量", "aggrType": "SUM"}]}},
    ]}
    nodes = build(etl, "out", {"da": None, "db": [{"fdId": "z1", "name": "代码"}, {"fdId": "z2", "name": "城市"}]})
    nodes = nodes["nodes"]
    assert nodes["a"]["columns"] == ["城市代码", "销量"]  # unreadable dataset: fall back to the node's names
    assert nodes["j"]["mapping"]["城市名"]["refs"] == [["b", "城市"]]
    assert nodes["j"]["conditions"][0]["refs"] == [["a", "城市代码"], ["b", "代码"]]
    assert nodes["g"]["columns"] == ["城市名", "总销量"]
    assert nodes["g"]["mapping"]["总销量"] == {**nodes["g"]["mapping"]["总销量"], "kind": "agg", "expr": "SUM(销量)"}


def test_lineage_reports_unparseable_sql():
    etl = {"actions": [
        {"id": "o", "type": "OUTPUT_DATASET", "sources": ["s"], "outputDsId": "out"},
        {"id": "a", "type": "INPUT_DATASET", "inputDsId": "da", "relativeFieldAlias": {"x": "id"}},
        {"id": "s", "type": "SQL_SCRIPT", "sources": ["a"], "sql": "SELECT id FROM (input1", "schema": [{"name": "id"}]},
    ]}
    s = build(etl, "out", {})["nodes"]["s"]
    assert s["status"] == "failed" and s["error"] and s["mapping"]["id"]["kind"] == "unresolved"
    assert build(etl, "out", {})["nodes"]["o"]["columns"] == ["id"]


def test_lineage_marks_traceable_inputs(client, mock):
    mock.get("/api/data-source/out1").respond(200, json={"dsId": "out1", "model": {"dataFlowId": "f1"}})
    mock.get("/api/etl/f1/edit").respond(200, json=ETL)
    mock.get("/api/data-source/ds1").respond(200, json={"dsId": "ds1", "name": "订单", "displayType": "DATAFLOW",
                                                         "model": {"dataFlowId": "f0"}, "columns": DS1})
    mock.get("/api/data-source/ds2").respond(200, json={"dsId": "ds2", "name": "门店", "displayType": "MYSQL",
                                                         "config": {"tableQuery": {"query": "select * from shop"}},
                                                         "columns": DS2})
    nodes = client.get("/api/datasets/out1/lineage").json()["nodes"]
    assert nodes["i1"]["upstream"] == {"name": "订单", "displayType": "DATAFLOW", "etl": True, "sql": False,
                                         "view": False}
    assert nodes["i2"]["upstream"]["sql"] and not nodes["i2"]["upstream"]["etl"]


def test_lineage_of_direct_dataset_reads_source_tables(client, mock):
    sql = """select o.OrderNo, d.Qty * d.Price as Amount, s.ShopName
             from dbo.[Orders] o with(nolock) join dbo.OrderDetail d on d.OrderNo = o.OrderNo
             left join ERP.dbo.Shop s on s.Id = o.ShopId where o.Deleted = 0"""
    mock.get("/api/data-source/ds9").respond(200, json={
        "dsId": "ds9", "name": "订单明细", "displayType": "SQLSERVER", "config": {"tableQuery": {"query": sql}},
        "columns": [{"name": "OrderNo"}, {"name": "Amount"}, {"name": "ShopName"}]})
    body = client.get("/api/datasets/ds9/lineage").json()
    assert body["kind"] == "sql" and body["target"] == "sql"
    tables = {n["name"] for n in body["nodes"].values() if n["type"] == "SOURCE_TABLE"}
    assert tables == {"dbo.Orders", "dbo.OrderDetail", "ERP.dbo.Shop"}
    m = body["nodes"]["sql"]["mapping"]
    assert m["Amount"]["kind"] == "expr"
    assert sorted(map(tuple, m["Amount"]["refs"])) == [("table:dbo.orderdetail", "Price"), ("table:dbo.orderdetail", "Qty")]
    conds = body["nodes"]["sql"]["conditions"]
    # The shop join is an outer join used only by ShopName.
    assert [conds[i]["text"] for i in m["OrderNo"]["conds"]] == ["WHERE o.Deleted = 0", "d.OrderNo = o.OrderNo"]
    assert "s.Id = o.ShopId" in [conds[i]["text"] for i in m["ShopName"]["conds"]]


def test_lineage_of_select_star_without_schema(client, mock):
    mock.get("/api/data-source/ds8").respond(200, json={
        "dsId": "ds8", "name": "品牌", "displayType": "MYSQL",
        "config": {"tableQuery": {"query": "SELECT * FROM `crm`.`brand`"}}, "columns": [{"name": "brand_id"}]})
    m = client.get("/api/datasets/ds8/lineage").json()["nodes"]["sql"]["mapping"]
    assert m["brand_id"] == {**m["brand_id"], "kind": "direct", "refs": [["table:crm.brand", "brand_id"]]}


def test_lineage_of_untraceable_dataset(client, mock):
    mock.get("/api/data-source/ds7").respond(200, json={"dsId": "ds7", "displayType": "EXCEL", "config": {}})
    r = client.get("/api/datasets/ds7/lineage")
    assert r.status_code == 404 and r.json()["code"] == "NOT_ETL"


def test_sql_conditions_cover_qualify_and_subquery_selects():
    cols, inputs = {"n1": ["id", "cust", "amt", "dt"], "n2": ["cust", "region"]}, {"a": "n1", "b": "n2"}

    def refs(sql):
        lin = SqlLineage(sql, inputs, cols, [])
        return [(c["kind"], sorted(c["refs"])) for c in lin.conditions]

    assert refs("SELECT id FROM a QUALIFY ROW_NUMBER() OVER (PARTITION BY cust ORDER BY dt) = 1") == [
        ("qualify", [("n1", "cust"), ("n1", "dt")])]
    # The column an IN subquery selects is compared against; what EXISTS selects is not.
    assert ("where", [("n1", "cust"), ("n2", "cust")]) in refs(
        "SELECT id FROM a WHERE cust IN (SELECT cust FROM b WHERE region = 'E')")
    assert ("where", [("n1", "cust")]) in refs(
        "SELECT id FROM a WHERE EXISTS (SELECT region FROM b WHERE b.cust = a.cust)")
    assert refs("SELECT id, (SELECT MAX(region) FROM b) AS r FROM a") == []
