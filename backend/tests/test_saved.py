import sqlite3

from backend.app.db import Database, now


def test_migrates_old_saved_queries(tmp_path):
    path = tmp_path / "old.db"
    with sqlite3.connect(path) as c:
        c.execute("CREATE TABLE saved_queries (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, "
                  "sql TEXT NOT NULL, bindings_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL)")
        c.execute("INSERT INTO saved_queries(name, sql, updated_at) VALUES ('old', 'SELECT 1', 'x')")
    db = Database(path)
    assert db.one("SELECT name, folder_id FROM saved_queries") == {"name": "old", "folder_id": None}


def test_files_and_folders(client):
    a = client.post("/api/folders", json={"name": "a"}).json()
    b = client.post("/api/folders", json={"name": "b", "parentId": a["id"]}).json()
    f = client.post("/api/saved", json={"name": "q", "sql": "SELECT 1", "folderId": b["id"]}).json()
    assert f["folderId"] == b["id"]

    # Rename keeps the folder; an explicit null moves to the root.
    assert client.patch(f"/api/saved/{f['id']}", json={"name": "q2"}).json()["folderId"] == b["id"]
    moved = client.patch(f"/api/saved/{f['id']}", json={"folderId": None}).json()
    assert moved == {**moved, "name": "q2", "folderId": None}

    # A folder cannot move into itself or its descendants.
    assert client.patch(f"/api/folders/{a['id']}", json={"parentId": b["id"]}).status_code == 400
    assert client.patch(f"/api/folders/{b['id']}", json={"parentId": None}).json()["parentId"] is None
    client.patch(f"/api/folders/{b['id']}", json={"parentId": a["id"]})

    # Deleting a folder removes nested folders and their files, but not files elsewhere.
    inner = client.post("/api/saved", json={"name": "inner", "sql": "SELECT 2", "folderId": b["id"]}).json()
    assert client.delete(f"/api/folders/{a['id']}").json() == {"deletedFiles": [inner["id"]]}
    assert client.get("/api/folders").json() == []
    assert [s["name"] for s in client.get("/api/saved").json()] == ["q2"]


def test_etl_sql_file_keeps_its_identity(client, db):
    folder = client.post("/api/folders", json={"name": "ETL"}).json()
    file = client.post("/api/saved", json={"name": "订单加工", "sql": "SELECT 1", "bindings": {"订单": "ds1"}}).json()
    # A same-named file must not be mistaken for the ETL's associated file.
    client.post("/api/saved", json={"name": file["name"], "sql": "SELECT 2"})
    db.execute("INSERT INTO etl_sql_files(flow_id, saved_id, status, converted_at) VALUES (?, ?, ?, ?)",
               ("flow1", file["id"], "ok", now()))
    # The lookup is independent of the last conversion job's directory filter.
    client.app.state.etl_sql.prefix = "另一个目录"
    response = client.get("/api/etl-sql/flow1/file")
    assert response.status_code == 200
    assert response.json() == file

    moved = client.patch(f"/api/saved/{file['id']}", json={"name": "已改名", "folderId": folder["id"]}).json()
    assert client.get("/api/etl-sql/flow1/file").json() == moved

    edited = client.put(f"/api/saved/{file['id']}", json={"name": "已改名", "sql": "SELECT 3", "bindings": {}}).json()
    assert client.get("/api/etl-sql/flow1/file").json() == edited

    client.delete(f"/api/folders/{folder['id']}")
    missing = client.get("/api/etl-sql/flow1/file")
    assert missing.status_code == 200
    assert missing.json() is None


def test_etl_sql_file_missing_does_not_create_files(client, db):
    db.execute("INSERT INTO etl_sql_files(flow_id, saved_id, status, converted_at) VALUES (?, NULL, ?, ?)",
               ("failed", "failed", now()))
    for flow_id in ["unknown", "failed"]:
        response = client.get(f"/api/etl-sql/{flow_id}/file")
        assert response.status_code == 200
        assert response.json() is None
    assert client.get("/api/saved").json() == []
