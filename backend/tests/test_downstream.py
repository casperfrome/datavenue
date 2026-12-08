FLOWS = [
    {"dataFlowId": "f1", "name": "订单加工", "status": "FINISHED", "dirPath": [{"dirName": "根目录"}, {"dirName": "数仓"}],
     "inputs": [{"dsId": "ds1"}, {"dsId": "ds2"}], "outputs": [{"dsId": "out1", "name": "订单宽表"}]},
    {"dataFlowId": "f2", "name": "SKU 汇总", "status": "FAILED", "dirPath": [],
     "inputs": [{"dsId": "ds2"}, {"dsId": "ds2"}], "outputs": [{"dsId": "out2", "name": "sku_agg"}]},
]
CARDS = {
    "readableCards": [{
        "pgPath": [{"id": "r", "name": "根目录"}, {"id": "d1", "name": "销售"}, {"id": "pg1", "name": "日报", "isPage": True}],
        "cards": [{"cdId": "c1", "name": "销售额", "cdType": "CHART"}, {"cdId": "c2", "name": "门店", "cdType": "SELECTOR"}],
    }, {
        "pgPath": [{"id": "r", "name": "根目录"}, {"id": "pg1_draft", "name": "日报", "isPage": True}],
        "cards": [{"cdId": "c3", "name": "销售额", "cdType": "CHART"}],
    }],
    "unReadableCnt": 3,
}


def sync(client, mock):
    mock.get("/api/directory/DATA_SET/search").respond(200, json={"contents": [
        {"dsId": "ds1", "name": "订单表"}, {"dsId": "ds2", "name": "sku_dim"}], "count": 2})
    mock.get("/api/directory/ETL/search").respond(200, json={"contents": FLOWS, "count": 2})
    return client.post("/api/catalog/sync").json()


def test_sync_indexes_etl_inputs(client, mock, db):
    assert sync(client, mock)["etlCount"] == 2
    rows = db.all("SELECT ds_id, flow_id FROM etl_inputs ORDER BY ds_id, flow_id")
    assert [(r["ds_id"], r["flow_id"]) for r in rows] == [("ds1", "f1"), ("ds2", "f1"), ("ds2", "f2")]


def test_downstream_lists_etls_and_cards(client, mock):
    sync(client, mock)
    mock.get("/api/data-source/ds2/cards").respond(200, json=CARDS)
    body = client.get("/api/datasets/ds2/downstream").json()
    assert [e["id"] for e in body["etls"]] == ["f2", "f1"]
    assert body["etls"][1] == {"id": "f1", "name": "订单加工", "dirPath": "数仓", "status": "FINISHED",
                               "outputs": [{"dsId": "out1", "name": "订单宽表"}]}
    page = body["cards"]["pages"][0]
    assert page["pgId"] == "pg1" and page["path"] == "销售 / 日报" and len(page["cards"]) == 2 and not page["draft"]
    assert body["cards"]["pages"][1]["pgId"] == "pg1" and body["cards"]["pages"][1]["draft"]
    assert body["cards"]["unreadable"] == 3 and body["etlSyncedAt"]


def test_lookup_exact_then_case_insensitive(client):
    assert [r["id"] for r in client.get("/api/catalog/lookup", params={"name": "dup"}).json()] == ["ds3", "ds4"]
    assert client.get("/api/catalog/lookup", params={"name": "SKU_DIM"}).json()[0]["id"] == "ds2"
    assert client.get("/api/catalog/lookup", params={"name": "nope"}).json() == []


def test_unknown_api_path_is_404_not_index_html(client):
    # The SPA fallback must not answer API calls, or a stale backend looks like an empty result.
    assert client.get("/api/no-such-endpoint").status_code == 404
