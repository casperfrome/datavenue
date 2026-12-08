import respx

from backend.app import config, deepseek


def test_deepseek_credentials_crud(client, mock):
    mock.get("/api/user/profile").respond(json={"name": "张三"})

    body = client.get("/api/credentials").json()
    assert body["deepseek"]["configured"] is False
    assert body["deepseek"]["apiKey"] is None
    assert body["deepseek"]["updatedAt"] is None
    assert body["deepseek"]["storage"]

    saved = client.put("/api/credentials/deepseek", json={"apiKey": "  sk-deepseek-plain-123  "})
    assert saved.status_code == 200
    saved_body = saved.json()
    assert saved_body["configured"] is True
    assert saved_body["apiKey"] == "sk-deepseek-plain-123"
    assert saved_body["updatedAt"]

    after = client.get("/api/credentials").json()
    assert after["deepseek"]["configured"] is True
    assert after["deepseek"]["apiKey"] == "sk-deepseek-plain-123"

    cleared = client.put("/api/credentials/deepseek", json={"apiKey": "   "})
    assert cleared.status_code == 200
    assert cleared.json()["configured"] is False
    assert cleared.json()["apiKey"] is None
    assert cleared.json()["updatedAt"] is None


def test_deepseek_connection_test(client, mock):
    # Unconfigured returns ok=False without calling upstream.
    res = client.post("/api/credentials/deepseek/test")
    assert res.status_code == 200
    assert res.json()["ok"] is False

    client.put("/api/credentials/deepseek", json={"apiKey": "sk-live-test-key"})

    with respx.mock(assert_all_called=True) as ds_mock:
        route = ds_mock.get(deepseek.MODELS_URL).respond(
            status_code=200,
            json={"data": [{"id": "deepseek-chat"}, {"id": "deepseek-reasoner"}]},
        )
        ok_res = client.post("/api/credentials/deepseek/test")
        assert ok_res.status_code == 200
        assert ok_res.json()["ok"] is True
        assert "2" in ok_res.json()["message"]
        assert route.calls[0].request.headers["authorization"] == "Bearer sk-live-test-key"

    with respx.mock(assert_all_called=True) as ds_mock:
        ds_mock.get(deepseek.MODELS_URL).respond(
            status_code=401,
            json={"error": {"message": "Authentication Fails"}},
        )
        bad_res = client.post("/api/credentials/deepseek/test")
        assert bad_res.status_code == 200
        assert bad_res.json()["ok"] is False
        assert "认证失败" in bad_res.json()["message"]


def test_runtime_config_and_dotenv(client, tmp_path, monkeypatch):
    res = client.get("/api/config")
    assert res.status_code == 200
    assert res.json() == {"appName": "datavenue", "guanOrigin": "https://guan.test"}

    env_file = tmp_path / ".env"
    env_file.write_text("# comment\nDATAVENUE_GUAN_BASE_URL='https://bi.example.org'\n", encoding="utf-8")
    loaded = config._load_dotenv(env_file)
    assert loaded == {"DATAVENUE_GUAN_BASE_URL": "https://bi.example.org"}
    monkeypatch.delenv("DATAVENUE_GUAN_BASE_URL", raising=False)
    assert config._env("DATAVENUE_GUAN_BASE_URL", "https://fallback", loaded) == "https://bi.example.org"
    monkeypatch.setenv("DATAVENUE_GUAN_BASE_URL", "https://override.example.org")
    assert config._env("DATAVENUE_GUAN_BASE_URL", "https://fallback", loaded) == "https://override.example.org"
