from fastapi.testclient import TestClient

from backend.app.db import now
from backend.app.main import create_app

SALES_DS = "ds_demo_sales_dwm"


def cat(state, kind, name):
    return next(c for c in state["categories"] if c["kind"] == kind and c["name"] == name)


def new_model(state, **over):
    """A 新建 DWD model under 商品主题 / 销售 reading the seeded 销售模型."""
    sales = state["models"][0]
    up = {"kind": "model", "id": sales["id"]}
    return {
        "name": "订单明细", "table": "dwd_order_detail", "origin": "new",
        "domainId": cat(state, "domain", "商品主题")["id"], "moduleId": cat(state, "module", "销售")["id"],
        "layerId": cat(state, "layer", "DWD")["id"],
        "upstreams": [up, up, {"kind": "dataset", "id": "ds1", "name": "订单表"}],
        "fields": [
            {"name": " order_code ", "type": "STRING", "sources": [{"ref": up, "column": "order_code"}]},
            {"name": "qty", "type": "LONG", "expr": "sum(quantity)",
             "sources": [{"ref": up, "column": "quantity"}, {"ref": {"kind": "dataset", "id": "gone"}, "column": "x"}]},
        ],
        "businessKey": ["order_code", "order_code", "nope"],
        **over,
    }


def test_seed(client):
    s = client.get("/api/models").json()
    domain = cat(s, "domain", "商品主题")
    modules = sorted((c for c in s["categories"] if c["kind"] == "module"), key=lambda c: c["sort"])
    assert [c["name"] for c in modules] == ["商品主数据", "销售", "计划", "调度", "成本"]
    assert {c["parentId"] for c in modules} == {domain["id"]}
    assert [c["name"] for c in s["categories"] if c["kind"] == "layer"] == ["DIM", "DWD", "DWM"]

    [m] = s["models"]
    assert m == {**m, "name": "销售模型", "table": "dwm_trade_order_details_info_df", "origin": "dataset",
                 "datasetId": SALES_DS, "moduleId": cat(s, "module", "销售")["id"], "layerId": cat(s, "layer", "DWM")["id"],
                 "businessKey": ["order_code", "product_code", "color_id", "size_id"]}
    assert len(m["fields"]) == 104
    # Upstreams are the inputs of the ETL that outputs the dataset, and field sources its field lineage.
    ups = {u["name"] for u in m["upstreams"]}
    assert len(ups) == 7 and "dwd_trade_order_details_info_df" in ups
    order_dwd = next(u for u in m["upstreams"] if u["name"] == "dwd_trade_order_details_info_df")
    assert m["fields"][0] == {"name": "order_code", "type": "STRING", "comment": "订单编号", "expr": "",
                              "sources": [{"ref": order_dwd, "column": "order_code"}]}
    assert sum(bool(f["sources"]) for f in m["fields"]) == 94


def test_seed_runs_once(client, db):
    s = client.get("/api/models").json()
    client.delete(f"/api/models/{s['models'][0]['id']}")
    for c in sorted(s["categories"], key=lambda c: c["kind"] != "module"):
        assert client.delete(f"/api/model-categories/{c['id']}").status_code == 200
    app = create_app()
    app.state.client, app.state.db = client.app.state.client, db
    with TestClient(app) as c:
        assert c.get("/api/models").json() == {"categories": [], "models": []}


def test_save_model(client):
    s = client.get("/api/models").json()
    m = client.post("/api/models", json=new_model(s)).json()
    sales = {"kind": "model", "id": s["models"][0]["id"]}
    assert m["upstreams"] == [sales, {"kind": "dataset", "id": "ds1", "name": "订单表"}]
    assert m["fields"][0] == {"name": "order_code", "type": "STRING", "comment": "", "expr": "",
                              "sources": [{"ref": sales, "column": "order_code"}]}
    # A source whose upstream is not among the model's upstreams is dropped.
    assert m["fields"][1]["sources"] == [{"ref": sales, "column": "quantity"}]
    assert m["businessKey"] == ["order_code"]

    edited = client.put(f"/api/models/{m['id']}", json=new_model(s, name="订单明细2")).json()
    assert (edited["id"], edited["name"]) == (m["id"], "订单明细2")
    assert len(client.get("/api/models").json()["models"]) == 2
    assert client.put("/api/models/nope", json=new_model(s)).status_code == 404


def test_dataset_model_upstreams(client):
    s = client.get("/api/models").json()
    sales = s["models"][0]
    up = {"kind": "dataset", "id": "ds1", "name": "订单表"}
    fields = [{**sales["fields"][0], "sources": [{"ref": up, "column": "code"}, {"ref": sales["upstreams"][0], "column": "x"}]}]
    m = client.put(f"/api/models/{sales['id']}", json={**sales, "fields": fields, "upstreams": [up, up]}).json()
    assert m["upstreams"] == [up]
    assert m["fields"][0]["sources"] == [{"ref": up, "column": "code"}]
    r = client.put(f"/api/models/{sales['id']}", json={**sales, "upstreams": [{"kind": "dataset", "id": SALES_DS}]})
    assert r.json()["code"] == "CYCLE"


def test_lineage(client, db):
    def lineage(ds_id):
        return client.get("/api/models/lineage", params={"datasetId": ds_id}).json()

    assert lineage("out") == {"upstreams": [], "sources": {}, "indexed": False}
    with db.conn() as c:
        c.execute("INSERT INTO etl_flows(flow_id, name, outputs_json, synced_at) VALUES (?, ?, ?, ?)",
                  ("f1", "etl", '[{"dsId": "out", "name": "out"}]', now()))
        c.executemany("INSERT INTO etl_inputs VALUES (?, ?)",
                      [("ds1", "f1"), ("ds2", "f1"), ("out", "f1"), ("ds9", "f1")])
        c.execute("INSERT INTO field_index_names VALUES ('ds9', 'etl里记的名字')")
        c.executemany("INSERT INTO field_lineage VALUES ('f1', ?, ?, 'out', ?, ?)", [
            ("ds1", "code", "Code", "direct"), ("ds2", "c1", "code", "expr"), ("ds1", "dt", None, "where"),
            ("other", "x", "code", "direct")])
        c.execute("INSERT INTO field_index_flows VALUES ('f1', 1, 'OK', NULL, ?)", (now(),))
    s = client.get("/api/models").json()
    sku = client.post("/api/models", json={
        "name": "SKU", "table": "sku_dim", "origin": "dataset", "datasetId": "ds2", "fields": [{"name": "c1"}],
        "domainId": cat(s, "domain", "商品主题")["id"], "moduleId": cat(s, "module", "销售")["id"],
        "layerId": cat(s, "layer", "DIM")["id"]}).json()
    ds1 = {"kind": "dataset", "id": "ds1", "name": "订单表"}
    sku_ref = {"kind": "model", "id": sku["id"]}
    assert lineage("out") == {
        "upstreams": [{"kind": "dataset", "id": "ds9", "name": "etl里记的名字"}, sku_ref, ds1],
        "sources": {"code": [{"ref": ds1, "column": "code"}, {"ref": sku_ref, "column": "c1"}]},
        "indexed": True}


def test_model_rules(client):
    s = client.get("/api/models").json()
    sales = s["models"][0]
    m = client.post("/api/models", json=new_model(s)).json()

    def code(r):
        assert r.status_code == 400, r.text
        return r.json()["code"]

    assert code(client.post("/api/models", json=new_model(s, table="DWD_Order_Detail"))) == "DUPLICATE_TABLE"
    assert code(client.post("/api/models", json=new_model(s, table="t2", origin="dataset", datasetId=SALES_DS))) \
        == "DUPLICATE_DATASET"
    assert code(client.post("/api/models", json=new_model(s, table="t2", layerId=""))) == "BAD_CATEGORY"
    assert code(client.post("/api/models", json=new_model(
        s, table="t2", moduleId=client.post("/api/model-categories", json={
            "kind": "module", "name": "别处", "parentId": client.post("/api/model-categories", json={
                "kind": "domain", "name": "供应链主题"}).json()["id"]}).json()["id"]))) == "BAD_CATEGORY"
    assert code(client.post("/api/models", json=new_model(s, table="t2", name=" "))) == "REQUIRED"
    assert code(client.post("/api/models", json=new_model(s, table="t2", fields=[]))) == "REQUIRED"
    dup = [{"name": "a"}, {"name": "A"}]
    assert code(client.post("/api/models", json=new_model(s, table="t2", fields=dup))) == "BAD_FIELD"
    assert code(client.post("/api/models", json=new_model(
        s, table="t2", upstreams=[{"kind": "model", "id": "gone"}]))) == "BAD_UPSTREAM"

    # 销售模型 cannot read its own downstream, either as a model or through its bound dataset.
    as_new = {**new_model(s), "name": sales["name"], "table": sales["table"]}
    for ref in ({"kind": "model", "id": m["id"]}, {"kind": "model", "id": sales["id"]}):
        assert code(client.put(f"/api/models/{sales['id']}", json={**as_new, "upstreams": [ref]})) == "CYCLE"
    via_ds = {**new_model(s, table="t3", upstreams=[{"kind": "dataset", "id": SALES_DS, "name": "x"}])}
    m3 = client.post("/api/models", json=via_ds).json()
    assert code(client.put(f"/api/models/{sales['id']}", json={
        **as_new, "upstreams": [{"kind": "model", "id": m3["id"]}]})) == "CYCLE"

    # A model read by others cannot be deleted until they are.
    r = client.delete(f"/api/models/{sales['id']}")
    assert code(r) == "IN_USE" and "订单明细" in r.json()["message"]
    client.delete(f"/api/models/{m['id']}")
    client.delete(f"/api/models/{m3['id']}")
    assert client.delete(f"/api/models/{sales['id']}").json() == {"ok": True}


def test_categories(client):
    s = client.get("/api/models").json()
    domain, sale, dwm = cat(s, "domain", "商品主题"), cat(s, "module", "销售"), cat(s, "layer", "DWM")

    def code(r):
        assert r.status_code == 400, r.text
        return r.json()["code"]

    # In use by 销售模型, or holding modules.
    for c in (domain, sale, dwm):
        assert code(client.delete(f"/api/model-categories/{c['id']}")) == "IN_USE"
    assert code(client.post("/api/model-categories", json={"kind": "layer", "name": "dwm"})) == "DUPLICATE"
    assert code(client.post("/api/model-categories", json={"kind": "layer", "name": " "})) == "REQUIRED"
    assert code(client.post("/api/model-categories", json={"kind": "module", "name": "x"})) == "BAD_CATEGORY"

    ads = client.post("/api/model-categories", json={"kind": "layer", "name": " ADS "}).json()
    assert ads == {**ads, "name": "ADS", "parentId": None, "sort": 3}
    assert client.put(f"/api/model-categories/{ads['id']}", json={"kind": "layer", "name": "ADS层"}).json()["sort"] == 3
    client.post(f"/api/model-categories/{ads['id']}/move?delta=-1")
    layers = sorted((c for c in client.get("/api/models").json()["categories"] if c["kind"] == "layer"),
                    key=lambda c: c["sort"])
    assert [c["name"] for c in layers] == ["DIM", "DWD", "ADS层", "DWM"]
    assert client.post(f"/api/model-categories/{ads['id']}/move?delta=2").status_code == 422
    assert client.delete(f"/api/model-categories/{ads['id']}").json() == {"ok": True}

    # A module in use stays in its domain; an unused one can move.
    other = client.post("/api/model-categories", json={"kind": "domain", "name": "供应链主题"}).json()
    assert code(client.put(f"/api/model-categories/{sale['id']}",
                           json={"kind": "module", "name": "销售", "parentId": other["id"]})) == "IN_USE"
    plan = cat(s, "module", "计划")
    moved = client.put(f"/api/model-categories/{plan['id']}",
                       json={"kind": "module", "name": "计划", "parentId": other["id"]}).json()
    assert moved == {**moved, "parentId": other["id"], "sort": 0}
    assert client.delete("/api/model-categories/nope").status_code == 404
