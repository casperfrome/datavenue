import json

import pytest
import respx
from fastapi.testclient import TestClient

from backend.app import dingtalk
from backend.app.db import Database, now
from backend.app.guan.client import GuanClient
from backend.app.main import create_app

BASE = "https://guan.test"
TOKEN = "header.eyJleHAiOjQxMDI0NDQ4MDB9.sig-secret"


@pytest.fixture
def creds(tmp_path):
    p = tmp_path / "creds.json"
    p.write_text(json.dumps({"guan_token": TOKEN, "guan_token_sig": "oldsig"}))
    p.chmod(0o600)
    return p


@pytest.fixture
def db(tmp_path):
    d = Database(tmp_path / "app.db")
    rows = [("ds1", "订单表", "销售", "SQLSERVER"), ("ds2", "sku_dim", "商品", "DATAFLOW"),
            ("ds3", "dup", "A", "DATAFLOW"), ("ds4", "dup", "B", "DATAFLOW")]
    with d.conn() as c:
        c.executemany("INSERT INTO datasets(ds_id, name, dir_path, display_type, synced_at) VALUES (?, ?, ?, ?, ?)",
                      [(*r, now()) for r in rows])
    return d


@pytest.fixture
def mock():
    with respx.mock(base_url=BASE, assert_all_called=False) as m:
        yield m


@pytest.fixture
def client(creds, db, mock, monkeypatch):
    # Prevent unrelated tests from invoking the host `dws` binary or auto-calling unmocked /api/global-search.
    monkeypatch.setattr(dingtalk, "resolve_dws_bin", lambda: None)
    app = create_app()
    app.state.client = GuanClient(credentials=creds, base_url=BASE)
    app.state.db = db
    with TestClient(app) as c:
        app.state.perf.owner_sync_job.auto_sync_enabled = False
        yield c
