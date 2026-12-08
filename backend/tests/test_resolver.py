import pytest

from backend.app.services.resolver import ResolveError, resolve, table_names


def test_table_names_skip_ctes_and_functions():
    sql = "WITH t AS (SELECT * FROM `订单表`) SELECT * FROM t JOIN sku_dim s ON 1=1, range(3)"
    assert sorted(table_names(sql)) == sorted(["订单表", "sku_dim"])


@pytest.mark.parametrize("sql", ["DELETE FROM a", "INSERT INTO a SELECT 1", "DROP TABLE a"])
def test_rejects_writes(sql):
    with pytest.raises(ResolveError) as e:
        table_names(sql)
    assert e.value.code == "READ_ONLY"


def test_rejects_multiple_statements():
    with pytest.raises(ResolveError) as e:
        table_names("SELECT 1; SELECT 2")
    assert e.value.code == "MULTIPLE_STATEMENTS"


def test_resolve_exact_and_case_insensitive(db):
    inputs, resolved = resolve("SELECT * FROM `订单表` a JOIN SKU_DIM b ON a.x = b.x", {}, db)
    assert inputs == ["ds1", "ds2"]
    assert resolved == {"订单表": "ds1", "SKU_DIM": "ds2"}


def test_resolve_ambiguous_then_binding(db):
    with pytest.raises(ResolveError) as e:
        resolve("SELECT * FROM dup", {}, db)
    assert e.value.code == "AMBIGUOUS"
    assert {c["id"] for c in e.value.details["candidates"]} == {"ds3", "ds4"}
    assert resolve("SELECT * FROM dup", {"dup": "ds4"}, db)[0] == ["ds4"]


def test_resolve_unknown(db):
    with pytest.raises(ResolveError) as e:
        resolve("SELECT * FROM nope", {}, db)
    assert e.value.code == "UNKNOWN_TABLE"


def test_no_table_query(db):
    assert resolve("SELECT 1 AS x", {}, db) == ([], {})
