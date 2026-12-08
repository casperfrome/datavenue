from backend.app.db import now
from backend.app.services.atlas import downstream

from .test_field_index import wait_index


def node(rid, t, name, **extra):
    return {"resourceId": rid, "uniformResourceType": t, "name": name, "content": {"dirPath": "根目录/" + name}, **extra}


def link(s, st, t, tt, sub=()):
    return {"sourceId": s, "sourceType": st, "targetId": t, "targetType": tt, "subLinks": list(sub)}


DS, ETL, VIEW, PAGE = "DATA_SET_ETL", "DATA_PROCESS_ETL", "DATA_SET_SPARK_VIEW", "DATA_ANALYSIS_PAGE"
ATLAS = {"crtNode": {}, "backwardAtlas": {"nodes": [], "links": []}, "forwardAtlas": {
    "nodes": [node("e1", ETL, "加工"), node("d1", DS, "宽表"), node("v1", VIEW, "视图"),
              node("p1_draft", PAGE, "看板", subNodes=[{"resourceId": "c1", "name": "销售额", "cdType": "CHART"},
                                                      {"resourceId": "c2", "name": "无关", "cdType": "CHART"}])],
    "links": [link("root", DS, "e1", ETL), link("e1", ETL, "d1", DS), link("d1", DS, "v1", VIEW),
              link("root", DS, "v1", VIEW),
              link("v1", VIEW, "p1_draft", PAGE, [{"targetId": "c1", "targetType": "DATA_PROCESS_CARD"}])]}}


def test_downstream_counts_dataset_hops_and_page_cards():
    r = downstream(ATLAS, "root")
    assert [(d["id"], d["hop"], d["via"]) for d in r["datasets"]] == [("d1", 1, "加工"), ("v1", 1, None)]
    [p] = r["pages"]
    assert (p["pgId"], p["draft"], p["hop"], p["cards"]) == ("p1", True, 2, [{"cdId": "c1", "name": "销售额", "cdType": "CHART"}])
    assert r["counts"] == {"datasets": 2, "views": 1, "etls": 1, "pages": 1, "cards": 1, "depth": 1}


def test_atlas_route_is_cached(client, mock):
    route = mock.post("/api/resource-atlas/root").respond(200, json=ATLAS)
    assert client.get("/api/datasets/root/atlas").json()["counts"]["datasets"] == 2
    client.get("/api/datasets/root/atlas")
    assert route.call_count == 1 and route.calls[0].request.content == b'{"resourceTypeName":"DATA_SET_ETL"}'


VIEW_SQL = "select a.order_no, sum(b.qty) as total from input1 a join input2 b on a.order_no = b.order_no group by a.order_no"
VIEW_DS = {"dsId": "v1", "name": "订单视图", "displayType": "SPARK_VIEW",
           "config": {"tableQuery": {"query": VIEW_SQL, "inputs": ["ds1", "ds2"]}},
           "columns": [{"fdId": "x1", "name": "order_no"}, {"fdId": "x2", "name": "total"}]}


def mock_view_inputs(mock):
    mock.get("/api/data-source/ds1").respond(200, json={"dsId": "ds1", "name": "订单", "columns": [{"fdId": "a", "name": "order_no"}]})
    return mock.get("/api/data-source/ds2").respond(200, json={"dsId": "ds2", "name": "明细", "columns": [
        {"fdId": "b", "name": "order_no"}, {"fdId": "c", "name": "qty"}]})


def test_spark_view_lineage_reads_its_input_datasets(client, mock):
    mock.get("/api/data-source/v1").respond(200, json=VIEW_DS)
    mock_view_inputs(mock)
    body = client.get("/api/datasets/v1/lineage").json()
    assert body["kind"] == "view" and body["target"] == "out"
    nodes = body["nodes"]
    assert nodes["in1"]["inputDsId"] == "ds1" and nodes["in1"]["name"] == "订单（input1）"
    assert nodes["sql"]["mapping"]["total"]["kind"] == "agg" and nodes["sql"]["mapping"]["total"]["refs"] == [["in2", "qty"]]


def test_index_covers_spark_views(client, mock, db):
    with db.conn() as c:
        c.execute("INSERT INTO datasets(ds_id, name, dir_path, display_type, synced_at) VALUES ('v1', '订单视图', '', 'SPARK_VIEW', ?)",
                  (now(),))
    mock.get("/api/directory/ETL/search").respond(200, json={"contents": [], "count": 0})
    mock.get("/api/data-source/v1").respond(200, json=VIEW_DS)
    ds2 = mock_view_inputs(mock)
    client.post("/api/lineage-index")
    assert wait_index(client)["flows"] == 1
    [child] = client.get("/api/datasets/ds2/impact", params={"column": "qty"}).json()["root"]["children"]
    assert (child["dsId"], child["column"], child["kind"], child["flowId"], child["flowName"]) == (
        "v1", "total", "agg", "view:v1", "订单视图")
    # The view's SQL is unchanged, so the next run does not rebuild it.
    client.post("/api/lineage-index")
    wait_index(client)
    assert ds2.call_count == 1


def test_impact_check_compares_guandata_field_graph(client, mock, db):
    with db.conn() as c:
        c.executemany("INSERT INTO field_lineage VALUES (?, ?, ?, ?, ?, ?)",
                      [("f1", "ds1", "amount", "d1", "Amount", "direct"), ("f2", "ds1", "amount", "d3", None, "where")])
    mock.get("/api/data-source/ds1").respond(200, json={"columns": [{"fdId": "fa", "name": "amount"}]})
    atlas = {"forwardAtlas": {
        "nodes": [{"resourceId": d, "name": n, "fields": [{"fdId": f, "name": c}]}
                  for d, n, f, c in [("d1", "宽表", "t1", "amount"), ("d2", "汇总", "t2", "amt"), ("d3", "筛选表", "t3", "x")]],
        "links": [{"fieldLinks": [{"sourceId": "ds1", "sourceFdId": "fa", "targetId": d, "targetFdId": f}]}
                  for d, f in [("d1", "t1"), ("d2", "t2"), ("d3", "t3")]]}}
    route = mock.post("/api/field-atlas/ds1").respond(200, json=atlas)
    body = client.get("/api/datasets/ds1/impact-check", params={"column": "AMOUNT"}).json()
    assert route.calls[0].request.content == b'{"resourceTypeName":"DATA_SET_ETL","fieldList":[{"resourceId":"ds1","fdId":"fa"}]}'
    assert len(body["native"]) == 3 and body["error"] is None
    assert body["missing"] == [{"dsId": "d2", "name": "汇总", "column": "amt", "cond": False},
                               {"dsId": "d3", "name": "筛选表", "column": "x", "cond": True}]

    route.respond(500, json={"message": "boom"})
    assert client.get("/api/datasets/ds1/impact-check", params={"column": "amount"}).json()["error"]
