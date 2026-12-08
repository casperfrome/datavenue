import sqlite3

from backend.app.db import Database, now


def refs(client):
    return {(r["kind"], r["id"]) for r in client.get("/api/favorites").json()}


def test_favorites_persist_and_are_idempotent(client, db):
    sql = client.post("/api/saved", json={"name": "查询", "sql": "SELECT 1"}).json()
    model = client.get("/api/models").json()["models"][0]
    targets = [("dataset", "ds1"), ("sql", str(sql["id"])), ("model", model["id"])]
    for kind, rid in targets:
        for _ in range(2):
            assert client.put(f"/api/favorites/{kind}/{rid}").json() == {"kind": kind, "id": rid}
    assert refs(client) == set(targets)
    reopened = Database(db.path)
    assert len(reopened.all("SELECT * FROM favorites")) == 3
    for kind, rid in targets:
        for _ in range(2):
            assert client.delete(f"/api/favorites/{kind}/{rid}").json() == {"ok": True}
    assert refs(client) == set()


def test_favorites_validate_targets(client):
    assert client.put("/api/favorites/folder/1").status_code == 422
    assert client.put("/api/favorites/sql/99999").status_code == 404
    assert client.put("/api/favorites/sql/draft-tab").status_code == 404
    assert client.put("/api/favorites/sql/9999999999999999999").status_code == 404
    assert client.put("/api/favorites/model/missing").status_code == 404
    assert refs(client) == set()


def test_new_live_dataset_before_catalog_sync(client, mock):
    mock.get('/api/data-source/new-live').respond(200, json={
        'dsId': 'new-live', 'name': '新数据集', 'displayType': 'SQLSERVER', 'columns': [],
        'dirPath': [{'dirName': '根目录'}, {'dirName': '新目录'}]})
    assert client.put('/api/favorites/dataset/new-live').status_code == 200
    tree = client.get('/api/catalog/tree?favoritesOnly=true').json()
    assert tree[0]['name'] == '新目录'
    assert tree[0]['children'][0]['name'] == '新数据集'
    assert not tree[0]['children'][0]['unavailable']


def test_rename_move_and_delete(client):
    a = client.post("/api/folders", json={"name": "A"}).json()
    b = client.post("/api/folders", json={"name": "B", "parentId": a["id"]}).json()
    sql = client.post("/api/saved", json={"name": "q", "sql": "SELECT 1", "folderId": b["id"]}).json()
    model = client.get("/api/models").json()["models"][0]
    client.put(f"/api/favorites/sql/{sql['id']}")
    client.put(f"/api/favorites/model/{model['id']}")
    client.patch(f"/api/saved/{sql['id']}", json={"name": "renamed", "folderId": a["id"]})
    updated = client.put(f"/api/models/{model['id']}", json={**model, "name": "新模型名"})
    assert updated.status_code == 200
    assert refs(client) == {("sql", str(sql["id"])), ("model", model["id"])}
    client.delete(f"/api/folders/{a['id']}")
    assert refs(client) == {("model", model["id"])}
    client.delete(f"/api/models/{model['id']}")
    assert refs(client) == set()
    sql = client.post("/api/saved", json={"name": "single", "sql": "SELECT 1"}).json()
    client.put(f"/api/favorites/sql/{sql['id']}")
    client.delete(f"/api/saved/{sql['id']}")
    assert refs(client) == set()


def test_dataset_tree_search_and_missing_catalog_rows(client, db):
    # Same names in distinct directories must remain separate resources.
    db.execute("UPDATE datasets SET dir_path = '数仓 / 销售 / 明细' WHERE ds_id = 'ds3'")
    db.execute("UPDATE datasets SET dir_path = '数仓 / 商品' WHERE ds_id = 'ds4'")
    for rid in ("ds3", "ds4"):
        client.put(f"/api/favorites/dataset/{rid}")
    tree = client.get("/api/catalog/tree?favoritesOnly=true").json()
    assert [n["name"] for n in tree] == ["数仓"]
    branches = tree[0]["children"]
    assert {n["name"] for n in branches} == {"销售", "商品"}
    sales = next(n for n in branches if n["name"] == "销售")
    assert sales["children"][0]["children"][0]["id"] == "ds3"
    assert len(client.get("/api/catalog/search?q=dup&favoritesOnly=true").json()) == 2
    assert client.get("/api/catalog/search?q=sku&favoritesOnly=true").json() == []

    db.execute("DELETE FROM datasets WHERE ds_id = 'ds3'")
    missing = client.get("/api/catalog/search?q=ds3&favoritesOnly=true").json()
    assert missing[0]["unavailable"] and missing[0]["name"] == "ds3"
    assert ("dataset", "ds3") in refs(client)
    client.delete("/api/favorites/dataset/ds3")
    assert ("dataset", "ds3") not in refs(client)


def test_favorite_dataset_search_not_cut_off_at_ordinary_limit(client, db):
    with db.conn() as c:
        c.executemany("INSERT INTO datasets(ds_id, name, synced_at) VALUES (?, ?, ?)",
                      [(f"bulk{i}", f"match{i:03}", now()) for i in range(205)])
        c.executemany("INSERT INTO favorites VALUES ('dataset', ?, ?)",
                      [(f"bulk{i}", now()) for i in range(205)])
    assert len(client.get("/api/catalog/search?q=match").json()) == 200
    assert len(client.get("/api/catalog/search?q=match&favoritesOnly=true").json()) == 205


def test_catalog_sync_keeps_favorites(client, mock):
    client.put("/api/favorites/dataset/ds1")
    mock.get("/api/directory/DATA_SET/search").respond(200, json={"count": 1, "contents": [
        {"dsId": "ds1", "name": "订单新名", "dirPath": [{"dirName": "根目录"}, {"dirName": "新位置"}]}]})
    mock.get("/api/directory/ETL/search").respond(200, json={"count": 0, "contents": []})
    assert client.post("/api/catalog/sync").status_code == 200
    assert refs(client) == {("dataset", "ds1")}
    tree = client.get("/api/catalog/tree?favoritesOnly=true").json()
    assert tree[0]["name"] == "新位置"
    assert tree[0]["children"][0]["name"] == "订单新名"


def test_old_database_adds_favorites_without_losing_data(tmp_path):
    path = tmp_path / "old.db"
    with sqlite3.connect(path) as c:
        c.execute("CREATE TABLE saved_queries (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, "
                  "sql TEXT NOT NULL, bindings_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL)")
        c.execute("INSERT INTO saved_queries(name, sql, updated_at) VALUES ('old', 'SELECT 1', 'x')")
    db = Database(path)
    db.execute("INSERT INTO favorites VALUES ('sql', '1', ?)", (now(),))
    assert db.one("SELECT name, folder_id FROM saved_queries") == {"name": "old", "folder_id": None}
    assert Database(path).all("SELECT kind, resource_id FROM favorites") == [{"kind": "sql", "resource_id": "1"}]
