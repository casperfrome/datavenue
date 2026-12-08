"""模型管理: categories and data models, with the rules that keep one model per table and the model graph acyclic."""
import json
from pathlib import Path
from uuid import uuid4

from ..db import Database, now

KINDS = {"domain": "主题域", "module": "业务模块", "layer": "数仓层级"}
SEED = Path(__file__).resolve().parents[1] / "model_seed.json"


class ModelError(Exception):
    def __init__(self, code: str, message: str, status: int = 400):
        super().__init__(message)
        self.code, self.message, self.status = code, message, status


def fail(code: str, message: str):
    raise ModelError(code, message)


def lower(s: str) -> str:
    return s.strip().lower()


def same_ref(a: dict, b: dict) -> bool:
    return a["kind"] == b["kind"] and a["id"] == b["id"]


def category_row(r: dict) -> dict:
    return {"id": r["id"], "kind": r["kind"], "name": r["name"], "parentId": r["parent_id"], "sort": r["sort"]}


def model_row(r: dict) -> dict:
    return {
        "id": r["id"], "name": r["name"], "table": r["table_name"], "origin": r["origin"], "datasetId": r["dataset_id"],
        "domainId": r["domain_id"], "moduleId": r["module_id"], "layerId": r["layer_id"],
        "fields": json.loads(r["fields_json"]), "businessKey": json.loads(r["business_key_json"]),
        "upstreams": json.loads(r["upstreams_json"]), "description": r["description"], "updatedAt": r["updated_at"],
    }


def model_of(models: list[dict], ref: dict) -> dict | None:
    """The model behind an upstream: a model ref, or a dataset that some model is bound to."""
    key = "id" if ref["kind"] == "model" else "datasetId"
    return next((m for m in models if m[key] == ref["id"]), None)


def direct_downstream(models: list[dict], model_id: str) -> list[dict]:
    return [m for m in models if any((model_of(models, u) or {}).get("id") == model_id for u in m["upstreams"])]


def downstream_closure(models: list[dict], model_id: str) -> set[str]:
    seen, queue = set(), [model_id]
    while queue:
        for m in direct_downstream(models, queue.pop()):
            if m["id"] not in seen:
                seen.add(m["id"])
                queue.append(m["id"])
    return seen


def ref_name(models: list[dict], ref: dict) -> str:
    if ref["kind"] == "dataset":
        return ref.get("name") or ref["id"]
    return next((m["name"] for m in models if m["id"] == ref["id"]), "（已删除的模型）")


def clean(data: dict) -> dict:
    new = data["origin"] == "new"
    upstreams: list[dict] = []
    for u in data.get("upstreams", []):
        if not any(same_ref(x, u) for x in upstreams):
            upstreams.append(u)
    fields = [{
        "name": f["name"].strip(), "type": f.get("type", "").strip(), "comment": f.get("comment", "").strip(),
        "sources": [s for s in f.get("sources", []) if any(same_ref(u, s["ref"]) for u in upstreams)],
        "expr": f.get("expr", "").strip(),
    } for f in data.get("fields", [])]
    names = {f["name"] for f in fields}
    key = list(dict.fromkeys(k for k in data.get("businessKey", []) if k in names))
    return {
        "name": data["name"].strip(), "table": data["table"].strip(), "origin": data["origin"],
        "datasetId": None if new else data.get("datasetId"),
        "domainId": data.get("domainId", ""), "moduleId": data.get("moduleId", ""), "layerId": data.get("layerId", ""),
        "fields": fields, "businessKey": key, "upstreams": upstreams, "description": data.get("description", "").strip(),
    }


class ModelService:
    def __init__(self, db: Database):
        self.db = db

    def categories(self) -> list[dict]:
        return [category_row(r) for r in self.db.all("SELECT * FROM model_categories ORDER BY kind, parent_id, sort")]

    def models(self) -> list[dict]:
        return [model_row(r) for r in self.db.all("SELECT * FROM data_models ORDER BY name")]

    def state(self) -> dict:
        return {"categories": self.categories(), "models": self.models()}

    def model(self, model_id: str) -> dict:
        row = self.db.one("SELECT * FROM data_models WHERE id = ?", (model_id,))
        if not row:
            raise ModelError("NOT_FOUND", "模型不存在", 404)
        return model_row(row)

    def category(self, category_id: str) -> dict:
        row = self.db.one("SELECT * FROM model_categories WHERE id = ?", (category_id,))
        if not row:
            raise ModelError("NOT_FOUND", "分类不存在", 404)
        return category_row(row)

    def _check_category(self, categories: list[dict], cid: str, kind: str) -> dict:
        c = next((x for x in categories if x["id"] == cid and x["kind"] == kind), None)
        if not c:
            fail("BAD_CATEGORY", f"请选择{KINDS[kind]}")
        return c

    def save_model(self, data: dict, model_id: str | None = None) -> dict:
        if model_id:
            self.model(model_id)
        m = clean(data)
        models, categories = self.models(), self.categories()
        others = [x for x in models if x["id"] != model_id]
        if not m["name"]:
            fail("REQUIRED", "请填写模型名")
        if not m["table"]:
            fail("REQUIRED", "请填写表名")
        self._check_category(categories, m["domainId"], "domain")
        if self._check_category(categories, m["moduleId"], "module")["parentId"] != m["domainId"]:
            fail("BAD_CATEGORY", "业务模块不属于所选主题域")
        self._check_category(categories, m["layerId"], "layer")
        same_table = next((x for x in others if lower(x["table"]) == lower(m["table"])), None)
        if same_table:
            fail("DUPLICATE_TABLE", f"表名「{m['table']}」已对应模型「{same_table['name']}」")
        if m["origin"] == "dataset":
            if not m["datasetId"]:
                fail("REQUIRED", "请选择观远数据集")
            bound = next((x for x in others if x["datasetId"] == m["datasetId"]), None)
            if bound:
                fail("DUPLICATE_DATASET", f"该数据集已对应模型「{bound['name']}」")
        if not m["fields"]:
            fail("REQUIRED", "至少需要一个字段")
        seen = set()
        for i, f in enumerate(m["fields"]):
            if not f["name"]:
                fail("BAD_FIELD", f"第 {i + 1} 个字段没有字段名")
            if lower(f["name"]) in seen:
                fail("BAD_FIELD", f"字段名「{f['name']}」重复")
            seen.add(lower(f["name"]))
        downs = downstream_closure(models, model_id) if model_id else set()
        for u in m["upstreams"]:
            if u["kind"] == "model" and not any(x["id"] == u["id"] for x in models):
                fail("BAD_UPSTREAM", "上游模型已被删除")
            um = model_of(models, u)
            if u["kind"] == "dataset" and u["id"] == m["datasetId"]:
                fail("CYCLE", "不能把模型自己的数据集设为上游")
            if um and (um["id"] == model_id or um["id"] in downs):
                fail("CYCLE", f"上游「{ref_name(models, u)}」依赖当前模型，会形成环")

        row = (m["name"], m["table"], m["origin"], m["datasetId"], m["domainId"], m["moduleId"], m["layerId"],
               json.dumps(m["fields"], ensure_ascii=False), json.dumps(m["businessKey"], ensure_ascii=False),
               json.dumps(m["upstreams"], ensure_ascii=False), m["description"], now())
        if model_id:
            self.db.execute(
                "UPDATE data_models SET name = ?, table_name = ?, origin = ?, dataset_id = ?, domain_id = ?, module_id = ?, "
                "layer_id = ?, fields_json = ?, business_key_json = ?, upstreams_json = ?, description = ?, updated_at = ? "
                "WHERE id = ?", (*row, model_id))
        else:
            model_id = uuid4().hex
            self.db.execute(
                "INSERT INTO data_models(name, table_name, origin, dataset_id, domain_id, module_id, layer_id, fields_json, "
                "business_key_json, upstreams_json, description, updated_at, id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (*row, model_id))
        return self.model(model_id)

    def lineage(self, dataset_id: str) -> dict:
        """Upstreams and field sources of a dataset, from the ETLs that output it and the local field lineage index."""
        models = self.models()
        flows = [r["flow_id"] for r in self.db.all("SELECT flow_id, outputs_json FROM etl_flows")
                 if any(o.get("dsId") == dataset_id for o in json.loads(r["outputs_json"]))]
        marks = ",".join("?" * len(flows))
        inputs = self.db.all(
            "SELECT DISTINCT i.ds_id, COALESCE(d.name, n.name) name FROM etl_inputs i "
            "LEFT JOIN datasets d ON d.ds_id = i.ds_id LEFT JOIN field_index_names n ON n.ds_id = i.ds_id "
            f"WHERE i.flow_id IN ({marks}) AND i.ds_id != ? ORDER BY name", (*flows, dataset_id)) if flows else []
        refs: dict[str, dict] = {}
        for r in inputs:
            bound = model_of(models, {"kind": "dataset", "id": r["ds_id"]})
            refs[r["ds_id"]] = {"kind": "model", "id": bound["id"]} if bound \
                else {"kind": "dataset", "id": r["ds_id"], "name": r["name"] or r["ds_id"]}
        sources: dict[str, list[dict]] = {}
        for r in self.db.all("SELECT DISTINCT in_ds, in_col, out_col FROM field_lineage "
                             "WHERE out_ds = ? AND out_col IS NOT NULL ORDER BY out_col, in_ds, in_col", (dataset_id,)):
            ref = refs.get(r["in_ds"])
            if ref:
                sources.setdefault(lower(r["out_col"]), []).append({"ref": ref, "column": r["in_col"]})
        return {"upstreams": list(refs.values()), "sources": sources,
                "indexed": self.db.one("SELECT 1 FROM field_index_flows") is not None}

    def delete_model(self, model_id: str):
        users = direct_downstream(self.models(), model_id)
        if users:
            fail("IN_USE", f"被下游模型引用：{'、'.join(u['name'] for u in users)}。请先移除这些引用")
        self.db.execute("DELETE FROM data_models WHERE id = ?", (model_id,))

    def save_category(self, data: dict, category_id: str | None = None) -> dict:
        old = self.category(category_id) if category_id else None
        kind = old["kind"] if old else data["kind"]
        label, name = KINDS[kind], data["name"].strip()
        if not name:
            fail("REQUIRED", f"请填写{label}名称")
        categories = self.categories()
        parent_id = data.get("parentId") if kind == "module" else None
        if kind == "module":
            self._check_category(categories, parent_id or "", "domain")
        siblings = [c for c in categories if c["kind"] == kind and c["parentId"] == parent_id and c["id"] != category_id]
        if any(lower(c["name"]) == lower(name) for c in siblings):
            fail("DUPLICATE", f"{label}「{name}」已存在")
        moved = old is not None and old["parentId"] != parent_id
        if moved and self.db.one("SELECT 1 FROM data_models WHERE module_id = ?", (category_id,)):
            fail("IN_USE", "已有模型使用该业务模块，不能改到其他主题域")
        if old and not moved:
            sort = old["sort"]
        else:
            sort = max((c["sort"] for c in siblings), default=-1) + 1
        if old:
            self.db.execute("UPDATE model_categories SET name = ?, parent_id = ?, sort = ? WHERE id = ?",
                            (name, parent_id, sort, category_id))
        else:
            category_id = uuid4().hex
            self.db.execute("INSERT INTO model_categories(id, kind, name, parent_id, sort) VALUES (?, ?, ?, ?, ?)",
                            (category_id, kind, name, parent_id, sort))
        return self.category(category_id)

    def delete_category(self, category_id: str):
        c = self.category(category_id)
        used = self.db.one("SELECT COUNT(*) n FROM data_models WHERE ? IN (domain_id, module_id, layer_id)",
                           (category_id,))["n"]
        if used:
            fail("IN_USE", f"有 {used} 个模型使用「{c['name']}」，不能删除")
        children = self.db.one("SELECT COUNT(*) n FROM model_categories WHERE parent_id = ?", (category_id,))["n"]
        if children:
            fail("IN_USE", f"「{c['name']}」下还有 {children} 个业务模块，请先删除或移走")
        self.db.execute("DELETE FROM model_categories WHERE id = ?", (category_id,))

    def move_category(self, category_id: str, delta: int):
        """Swap with the previous (-1) or next (1) sibling, renumbering the siblings from 0."""
        c = self.category(category_id)
        siblings = [x for x in self.categories() if x["kind"] == c["kind"] and x["parentId"] == c["parentId"]]
        order = [x["id"] for x in sorted(siblings, key=lambda x: x["sort"])]
        i = order.index(category_id)
        j = i + delta
        if not 0 <= j < len(order):
            return
        order[i], order[j] = order[j], order[i]
        with self.db.conn() as conn:
            conn.executemany("UPDATE model_categories SET sort = ? WHERE id = ?", list(enumerate(order)))

    def seed(self):
        """Fill an empty store once from model_seed.json; later deletions are not undone."""
        if self.db.get_meta("models_seeded"):
            return
        if not self.db.one("SELECT 1 FROM model_categories") and not self.db.one("SELECT 1 FROM data_models"):
            seed = json.loads(SEED.read_text())
            ids: dict[tuple[str, str], str] = {}
            for d in seed["domains"]:
                domain = self.save_category({"kind": "domain", "name": d["name"]})
                ids["domain", d["name"]] = domain["id"]
                for name in d["modules"]:
                    ids["module", name] = self.save_category({"kind": "module", "name": name, "parentId": domain["id"]})["id"]
            for name in seed["layers"]:
                ids["layer", name] = self.save_category({"kind": "layer", "name": name})["id"]
            for m in seed["models"]:
                self.save_model({**m, "domainId": ids["domain", m["domain"]], "moduleId": ids["module", m["module"]],
                                 "layerId": ids["layer", m["layer"]]})
        self.db.set_meta("models_seeded", True)
