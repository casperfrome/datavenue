import time

from backend.app.services.field_index import card_uses
from backend.app.services.lineage import build, field_edges

from .test_lineage import DS1, DS2, ETL


def wait_index(client):
    for _ in range(200):
        status = client.get("/api/lineage-index").json()
        if not status["running"]:
            return status
        time.sleep(0.02)
    raise AssertionError("index build did not finish")


def test_field_edges_cover_values_and_conditions():
    values, conds = field_edges(build(ETL, "out1", {"ds1": DS1, "ds2": DS2}))
    assert ("ds1", "price", "金额", "agg") in values  # the dataset's current name, not the ETL's old_price
    assert ("ds1", "order_no", "订单号", "rename") in values
    assert ("ds2", "shop_name", "门店", "rename") in values
    assert not any(out == "x3" for *_, out, _ in values)  # computed from a constant only
    assert ("ds1", "qty", "where") in conds and ("ds1", "shop_id", "join") in conds


def test_card_uses_reads_roles_and_ignores_dataset_columns():
    content = {"dsInfo": {"columns": [{"fdId": "f1", "name": "amount"}, {"fdId": "f2", "name": "dt"}]},
               "meta": {"chartMain": {"zoneData": {"metric": [{"fdId": "f1", "aggrType": "SUM"}],
                                                   "filters": [{"fdId": "f2"}]}},
                        "calcFields": [{"expr": "SUM([amount]) / 2"}]}}
    assert card_uses(content, "f1", "amount") == ["指标", "计算字段"]
    assert card_uses(content, "f2", "dt") == ["筛选"]
    assert card_uses(content, "f9", "other") == []


def test_index_build_and_impact(client, mock):
    flows = [{"dataFlowId": "f1", "name": "订单加工", "version": 3, "outputs": [], "inputs": []}]
    listing = mock.get("/api/directory/ETL/search").respond(200, json={"contents": flows, "count": 1})
    edit = mock.get("/api/etl/f1/edit").respond(200, json=ETL)
    mock.get("/api/data-source/ds1").respond(200, json={"dsId": "ds1", "columns": DS1})
    mock.get("/api/data-source/ds2").respond(200, json={"dsId": "ds2", "columns": DS2})
    mock.get("/api/data-source/ds3").respond(403, json={"message": "无权限"})
    assert client.post("/api/lineage-index").json()["total"] == 0
    status = wait_index(client)
    assert status["flows"] == 1 and status["failed"] == 0 and status["builtAt"] and edit.call_count == 1

    body = client.get("/api/datasets/ds1/impact", params={"column": "PRICE"}).json()
    child = body["root"]["children"][0]
    assert (child["dsId"], child["column"], child["kind"], child["flowId"]) == ("out1", "金额", "agg", "f1")
    assert body["names"]["out1"] == "订单宽表"  # recorded from the ETL: out1 is not in the catalog
    assert client.get("/api/datasets/ds1/impact", params={"column": "qty"}).json()["root"]["conds"] == [
        {"flowId": "f1", "flowName": "f1", "dsId": "out1", "kinds": ["where"]}]

    # An unchanged version is skipped; an ETL that disappeared loses its rows.
    client.post("/api/lineage-index")
    assert wait_index(client)["flows"] == 1 and edit.call_count == 1
    listing.respond(200, json={"contents": [], "count": 0})
    client.post("/api/lineage-index")
    assert wait_index(client)["flows"] == 0
    assert client.get("/api/datasets/ds1/impact", params={"column": "price"}).json()["root"]["children"] == []


def test_field_cards(client, mock):
    mock.get("/api/data-source/ds1").respond(200, json={"dsId": "ds1", "columns": [{"fdId": "f1", "name": "amount"}]})
    mock.get("/api/data-source/ds1/cards").respond(200, json={"unReadableCnt": 2, "readableCards": [{
        "pgPath": [{"name": "根目录"}, {"id": "p1", "name": "销售", "isPage": True}],
        "cards": [{"cdId": "c1", "name": "销售额", "cdType": "CHART"}, {"cdId": "c2", "name": "日期", "cdType": "SELECTOR"}]}]})
    mock.get("/api/card/c1").respond(200, json={"content": {"meta": {"zoneData": {"metric": [{"fdId": "f1"}]}}}})
    mock.get("/api/card/c2").respond(200, json={"content": {"meta": {"zoneData": {"row": [{"fdId": "f7"}]}}}})
    body = client.get("/api/datasets/ds1/field-cards", params={"column": "amount"}).json()
    assert body["checked"] == 2 and body["unreadable"] == 2
    assert body["pages"] == [{"pgId": "p1", "draft": False, "path": "销售",
                              "cards": [{"cdId": "c1", "name": "销售额", "cdType": "CHART", "uses": ["指标"]}]}]
