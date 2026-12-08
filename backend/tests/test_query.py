import json

import httpx
import pytest

from backend.app.guan.client import GuanError
from backend.app.services.query import page_sql, unwrap

QUERY_PATH = "/api/data-source/execute-sql-query"


def wrapped(inner: dict) -> dict:
    return {"error_code": "ILLEGAL_JSON_RES", "error_message": "非法的JSON结构: " + json.dumps(inner, ensure_ascii=False)}


def test_unwrap_quirk():
    inner = {"preview": [["1"]], "columns": [{"name": "a", "fdType": "INT"}], "isTruncated": False}
    assert unwrap(wrapped(inner)) == inner


def test_unwrap_error():
    with pytest.raises(GuanError) as e:
        unwrap({"error_code": 1012, "error_message": "bad column"})
    assert e.value.message == "bad column"


def test_page_sql():
    assert page_sql("SELECT 1;", 0) == "SELECT 1"
    assert page_sql("SELECT 1", 1000).endswith("LIMIT 1000 OFFSET 1000")


def test_query_end_to_end(client, mock):
    inner = {"preview": [["1", "2.5", "x", None]],
             "columns": [{"name": "a", "fdType": "INT"}, {"name": "b", "fdType": "DOUBLE"},
                         {"name": "c", "fdType": "STRING"}, {"name": "d", "fdType": "LONG"}],
             "isTruncated": False}
    route = mock.post(QUERY_PATH).respond(200, json=wrapped(inner))
    r = client.post("/api/query", json={"sql": "SELECT a, b, c, d FROM `订单表`;"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["rows"] == [[1, 2.5, "x", None]]
    assert body["truncated"] is False
    sent = json.loads(route.calls.last.request.content)
    assert sent == {"query": "SELECT a, b, c, d FROM `订单表`", "inputs": ["ds1"]}
    hist = client.get("/api/history").json()
    assert hist[0]["status"] == "ok" and hist[0]["rowCount"] == 1


def test_query_spark_error_is_surfaced(client, mock):
    mock.post(QUERY_PATH).respond(500, json={"error_code": 1012, "error_message": "UNRESOLVED_COLUMN nope"})
    r = client.post("/api/query", json={"sql": "SELECT nope FROM sku_dim"})
    assert r.status_code == 400
    assert r.json() == {"code": "QUERY_ERROR", "message": "UNRESOLVED_COLUMN nope"}
    assert client.get("/api/history").json()[0]["status"] == "error"


def test_query_ambiguous_returns_candidates(client):
    r = client.post("/api/query", json={"sql": "SELECT * FROM dup"})
    assert r.status_code == 400 and r.json()["code"] == "AMBIGUOUS"
    assert len(r.json()["candidates"]) == 2


def test_auth_expired(client, mock):
    mock.post(QUERY_PATH).respond(401)
    r = client.post("/api/query", json={"sql": "SELECT 1 AS x"})
    assert r.status_code == 401 and r.json()["code"] == "AUTH_EXPIRED"
