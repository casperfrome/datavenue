import json


from backend.app.services.docs import SEED_FOLDER, SEED_TITLE, DocService


def test_seed_once(client, db):
    folders = client.get("/api/doc-folders").json()
    docs = client.get("/api/docs").json()
    assert [f["name"] for f in folders] == [SEED_FOLDER]
    assert [(d["title"], d["folderId"]) for d in docs] == [(SEED_TITLE, folders[0]["id"])]
    assert "content" not in docs[0]
    assert client.get(f"/api/docs/{docs[0]['id']}").json()["content"].startswith("> ")

    # Deleting the sample does not bring it back on the next start.
    client.delete(f"/api/doc-folders/{folders[0]['id']}")
    DocService(db).seed()
    assert client.get("/api/docs").json() == []


def test_doc_crud_and_move(client):
    folder = client.post("/api/doc-folders", json={"name": "f"}).json()
    d = client.post("/api/docs", json={"title": " 新文档 ", "content": "# hi", "folderId": folder["id"]}).json()
    assert d == {**d, "title": "新文档", "content": "# hi", "folderId": folder["id"]}

    edited = client.patch(f"/api/docs/{d['id']}", json={"content": "改了"}).json()
    assert edited == {**edited, "title": "新文档", "content": "改了", "folderId": folder["id"]}
    # An explicit null moves to the root; leaving it out keeps the folder.
    assert client.patch(f"/api/docs/{d['id']}", json={"title": "改名"}).json()["folderId"] == folder["id"]
    assert client.patch(f"/api/docs/{d['id']}", json={"folderId": None}).json()["folderId"] is None

    assert client.patch(f"/api/docs/{d['id']}", json={"folderId": 9999}).status_code == 404
    assert client.post("/api/docs", json={"title": ""}).status_code == 422
    client.delete(f"/api/docs/{d['id']}")
    assert client.get(f"/api/docs/{d['id']}").status_code == 404


def test_folders_at_most_three_levels(client):
    mk = lambda name, parent=None: client.post("/api/doc-folders", json={"name": name, "parentId": parent})
    a = mk("a").json()
    b = mk("b", a["id"]).json()
    c = mk("c", b["id"]).json()
    too_deep = mk("d", c["id"])
    assert too_deep.status_code == 400 and too_deep.json()["code"] == "TOO_DEEP"

    # x/y is two levels; under b (level 2) it would reach level 4, under a it fits.
    x = mk("x").json()
    mk("y", x["id"])
    assert client.patch(f"/api/doc-folders/{x['id']}", json={"parentId": b["id"]}).status_code == 400
    assert client.patch(f"/api/doc-folders/{x['id']}", json={"parentId": a["id"]}).json()["parentId"] == a["id"]
    # A folder cannot move into itself or below itself.
    assert client.patch(f"/api/doc-folders/{a['id']}", json={"parentId": c["id"]}).json()["code"] == "CYCLE"
    assert client.patch(f"/api/doc-folders/{a['id']}", json={"parentId": a["id"]}).json()["code"] == "CYCLE"
    assert client.patch(f"/api/doc-folders/{b['id']}", json={"name": "b2"}).json() == {**b, "name": "b2"}


def test_delete_folder_removes_its_contents(client):
    a = client.post("/api/doc-folders", json={"name": "a"}).json()
    b = client.post("/api/doc-folders", json={"name": "b", "parentId": a["id"]}).json()
    inner = client.post("/api/docs", json={"title": "inner", "folderId": b["id"]}).json()
    outside = client.post("/api/docs", json={"title": "outside"}).json()
    assert client.delete(f"/api/doc-folders/{a['id']}").json() == {"deletedDocs": [inner["id"]]}
    ids = {f["id"] for f in client.get("/api/doc-folders").json()}
    assert not ids & {a["id"], b["id"]}
    assert outside["id"] in {d["id"] for d in client.get("/api/docs").json()}


def test_feishu_import_sync_read_only(client, monkeypatch):
    from backend.app import lark
    pages = {"title": "飞书口径", "markdown": "正文 v1\n"}

    async def fake_fetch(url):
        if "bad" in url:
            raise lark.LarkError("无权限")
        return dict(pages)
    monkeypatch.setattr(lark, "fetch_doc", fake_fetch)

    url = "https://x.feishu.cn/docx/AbCdEfGhIjKl"
    d = client.post("/api/docs/import-feishu", json={"url": f" {url} ", "folderId": None}).json()
    assert d == {**d, "title": "飞书口径", "content": "正文 v1\n", "source": "feishu", "sourceUrl": url}
    assert d["syncedAt"]
    assert client.post("/api/docs/import-feishu", json={"url": url}).json()["code"] == "DUPLICATE"
    bad = client.post("/api/docs/import-feishu", json={"url": "https://x.feishu.cn/docx/bad"})
    assert (bad.status_code, bad.json()["message"]) == (502, "无权限")

    # Read-only here: no text or title edits, but it can still be moved.
    assert client.patch(f"/api/docs/{d['id']}", json={"content": "x"}).status_code == 403
    assert client.patch(f"/api/docs/{d['id']}", json={"title": "x"}).status_code == 403
    folder = client.post("/api/doc-folders", json={"name": "f"}).json()
    assert client.patch(f"/api/docs/{d['id']}", json={"folderId": folder["id"]}).json()["folderId"] == folder["id"]

    pages.update(title="飞书口径 v2", markdown="正文 v2\n")
    synced = client.post(f"/api/docs/{d['id']}/sync").json()
    assert (synced["title"], synced["content"]) == ("飞书口径 v2", "正文 v2\n")

    local = client.post("/api/docs", json={"title": "本地"}).json()
    assert local["source"] is None
    assert client.post(f"/api/docs/{local['id']}/sync").status_code == 400


def test_feishu_credentials_from_rc(tmp_path, monkeypatch):
    from backend.app import lark
    for k in lark.ID_KEYS + lark.SECRET_KEYS:
        monkeypatch.delenv(k, raising=False)
    rc = tmp_path / ".zshrc"
    rc.write_text("export FEISHU_APP_ID=old\nexport FEISHU_APP_ID='cli_new'  # app\nexport FEISHU_APP_SECRET=\"s3cr3t-value\"\n")
    assert lark.credentials(rc) == {"appId": "cli_new", "secret": "s3cr3t-value", "source": "~/.zshrc"}
    assert lark.mask("s3cr3t-value") == "s3cr••••••••alue"
    assert lark.credentials(tmp_path / "missing")["source"] is None
    monkeypatch.setenv("FEISHU_APP_ID", "env_id")
    monkeypatch.setenv("FEISHU_APP_SECRET", "env_secret")
    assert lark.credentials(rc)["source"] == "env"


def test_credentials_endpoint_hides_secret(client, mock, monkeypatch):
    from backend.app import lark
    monkeypatch.setattr(lark, "credentials", lambda rc=None: {"appId": "cli_x", "secret": "abcdefghijklmn", "source": "env"})
    mock.get("/api/user/profile").respond(json={"name": "张三"})
    body = client.get("/api/credentials").json()
    assert body["guan"]["valid"] and body["guan"]["name"] == "张三"
    assert body["feishu"] == {**body["feishu"], "configured": True, "appId": "cli_x", "secretMasked": "abcd••••••••klmn"}
    assert "abcdefghijklmn" not in json.dumps(body, ensure_ascii=False)


def test_credentials_endpoint_keeps_feishu_on_guan_error(client, mock, monkeypatch):
    from backend.app import lark
    monkeypatch.setattr(lark, "credentials", lambda rc=None: {"appId": "cli_x", "secret": "abcdefghijklmn", "source": "env"})
    mock.get("/api/user/profile").respond(status_code=502, text="bad gateway")
    res = client.get("/api/credentials")
    assert res.status_code == 200
    body = res.json()
    assert body["guan"]["valid"] is False
    assert body["guan"]["statusError"]
    assert body["feishu"]["configured"] is True
    assert body["feishu"]["appId"] == "cli_x"
