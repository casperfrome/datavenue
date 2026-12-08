ETL = {
    "dataFlowId": "f1", "name": "订单加工", "triggerType": "CRON", "status": "FINISHED",
    "dirPath": [{"dirName": "根目录"}, {"dirName": "数仓"}],
    "outputs": [{"dsId": "out1", "name": "订单宽表"}, {"dsId": "out2", "name": "旁支"}],
    "actions": [
        {"id": "o1", "type": "OUTPUT_DATASET", "name": "订单宽表", "sources": ["s1"],
         "dataSource": {"dsId": "out1"}, "position": {"x": 1}},
        {"id": "s1", "type": "SQL_SCRIPT", "name": "SQL", "sources": ["i1", "f1"], "sql": "select 1",
         "enableInputAlias": True, "aliases": {"i1": "o"}, "schema": [{"name": "a"}, {"name": "b"}]},
        {"id": "i1", "type": "INPUT_DATASET", "name": "订单", "inputDsId": "ds1", "displayType": "SQLSERVER"},
        {"id": "f1", "type": "FILTER_ROWS", "name": "筛选", "sources": ["i2"], "conditions": [
            {"name": "dt", "filterType": "BT", "filterValue": [{"v": "2026-01-01"}, {"v": "2026-01-31"}]}]},
        {"id": "i2", "type": "INPUT_DATASET", "name": "门店", "inputDsId": "ds2"},
        {"id": "o2", "type": "OUTPUT_DATASET", "name": "旁支", "sources": ["i3"], "outputDsId": "out2"},
        {"id": "i3", "type": "INPUT_DATASET", "name": "其他", "inputDsId": "ds3"},
    ],
}


def test_etl_scoped_to_output_ancestors_in_dependency_order(client, mock):
    mock.get("/api/data-source/out1").respond(200, json={"dsId": "out1", "model": {"dataFlowId": "f1"}})
    mock.get("/api/etl/f1/edit").respond(200, json=ETL)
    body = client.get("/api/datasets/out1/etl").json()
    ids = [n["id"] for n in body["nodes"]]
    assert set(ids) == {"o1", "s1", "i1", "f1", "i2"} and body["otherNodeCount"] == 2 and body["scoped"]
    assert ids.index("i2") < ids.index("f1") < ids.index("s1") < ids.index("o1")
    sql = body["nodes"][ids.index("s1")]
    assert [s["alias"] for s in sql["sources"]] == ["o", "input2"] and sql["fieldCount"] == 2
    assert body["nodes"][ids.index("f1")]["summary"] == [{"label": "筛选条件", "items": ["dt 介于 2026-01-01 ~ 2026-01-31"]}]
    assert "position" not in body["nodes"][ids.index("o1")]["config"]
    assert body["etl"]["dirPath"] == "数仓"
    assert [o["current"] for o in body["outputs"]] == [True, False]


def test_etl_for_non_etl_dataset(client, mock):
    mock.get("/api/data-source/ds1").respond(200, json={"dsId": "ds1", "config": {}})
    r = client.get("/api/datasets/ds1/etl")
    assert r.status_code == 404 and r.json()["code"] == "NOT_ETL"
