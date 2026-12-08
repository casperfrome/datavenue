import json

import pytest

from backend.app.guan.client import GuanClient
from .conftest import BASE, TOKEN


@pytest.mark.asyncio
async def test_renewal_written_back_and_not_leaked(creds, mock):
    mock.get("/api/user/profile").respond(
        200, json={"name": "u"},
        headers=[("set-cookie", "uIdToken=newtok; Path=/"), ("set-cookie", "uIdToken.sig=newsig; Path=/")])
    c = GuanClient(credentials=creds, base_url=BASE)
    assert await c.json("GET", "/api/user/profile") == {"name": "u"}
    saved = json.loads(creds.read_text())
    assert saved == {"guan_token": "newtok", "guan_token_sig": "newsig"}
    assert creds.stat().st_mode & 0o777 == 0o600
    sent = mock.calls.last.request.headers["cookie"]
    assert sent == f"uIdToken={TOKEN}; uIdToken.sig=oldsig"
    await c.close()


def test_status_hides_token(client, mock):
    mock.get("/api/user/profile").respond(200, json={"name": "吴", "mobile": "123", "email": "e@x"})
    body = client.get("/api/auth/status").json()
    assert body["valid"] and body["name"] == "吴"
    assert TOKEN not in json.dumps(body) and "123" not in json.dumps(body)


def test_catalog_sync_pages(client, mock):
    def page(request):
        offset = int(request.url.params["offset"])
        items = [{"dsId": f"id{i}", "name": f"n{i}", "dirPath": [{"dirName": "根目录"}, {"dirName": "X"}]}
                 for i in range(offset, min(offset + 500, 700))]
        return __import__("httpx").Response(200, json={"contents": items, "count": 700})
    mock.get("/api/directory/DATA_SET/search").mock(side_effect=page)
    mock.get("/api/directory/ETL/search").respond(200, json={"contents": [], "count": 0})
    assert client.post("/api/catalog/sync").json()["count"] == 700
    hits = client.get("/api/catalog/search", params={"q": "n69"}).json()
    assert hits[0]["name"] == "n69" and hits[0]["dirPath"] == "X"
