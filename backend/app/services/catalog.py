import asyncio
import json
import time

from ..db import Database, now
from ..guan.client import GuanClient, GuanError
from .atlas import downstream, resource_atlas

PAGE = 500
ATLAS_TTL = 600


def lookup(db: Database, name: str) -> list[dict]:
    """Datasets with this exact name, else a case-insensitive match (users often type names lowercased)."""
    cols = "SELECT ds_id id, name, dir_path dirPath, display_type displayType FROM datasets"
    return db.all(cols + " WHERE name = ?", (name,)) or db.all(cols + " WHERE lower(name) = lower(?)", (name,))


def dir_path(item: dict) -> str:
    # The root directory adds no information to a path.
    names = [d.get("dirName") for d in item.get("dirPath") or [] if d.get("dirName")]
    return " / ".join(names[1:] if names and names[0] == "根目录" else names)


# Node keys shown elsewhere in the ETL view, or canvas/field bookkeeping.
HIDDEN_KEYS = {"id", "type", "name", "sources", "sql", "schema", "position", "relativeFieldAlias", "preview",
               "aliases", "enableInputAlias", "inputDsId", "displayType", "dataSource", "outputDsName"}
FILTER_OPS = {"EQ": "=", "NE": "≠", "GT": ">", "GE": "≥", "LT": "<", "LE": "≤", "IN": "属于", "NI": "不属于",
              "NOT_IN": "不属于", "BT": "介于", "CONTAINS": "包含", "NOT_CONTAINS": "不包含", "STARTSWITH": "开头是",
              "ENDSWITH": "结尾是", "IS_NULL": "为空", "NOT_NULL": "不为空"}
JOIN_TYPES = {"LEFT_OUTER": "LEFT JOIN", "RIGHT_OUTER": "RIGHT JOIN", "INNER": "INNER JOIN", "FULL_OUTER": "FULL JOIN"}


def output_ids(node: dict) -> set:
    ds = node.get("dataSource") if isinstance(node.get("dataSource"), dict) else {}
    return {v for v in (node.get("outputDsId"), node.get("dsId"), ds.get("dsId")) if v}


def topo_order(nodes: dict) -> list[str]:
    """Kahn's order over `sources`, keeping the original action order among ready nodes."""
    pending = {k: [s for s in n.get("sources") or [] if s in nodes] for k, n in nodes.items()}
    done, order = set(), []
    while len(order) < len(nodes):
        ready = [k for k in nodes if k not in done and all(s in done for s in pending[k])]
        if not ready:  # a cycle; append the rest as-is rather than fail the view
            order += [k for k in nodes if k not in done]
            break
        for k in ready:
            done.add(k)
            order.append(k)
    return order


def ancestors(nodes: dict, target: str) -> set:
    seen, todo = set(), [target]
    while todo:
        k = todo.pop()
        if k in nodes and k not in seen:
            seen.add(k)
            todo.extend(nodes[k].get("sources") or [])
    return seen


def node_summary(node: dict, names: dict) -> list[dict]:
    """Readable lines for the common visual (non-SQL) node types."""
    t = node["type"]
    if t == "FILTER_ROWS":
        lines = []
        for c in node.get("conditions") or []:
            vals = [str(v.get("v")) for v in c.get("filterValue") or [] if isinstance(v, dict)]
            op = c.get("filterType")
            rhs = " ~ ".join(vals) if op == "BT" else ", ".join(vals)
            lines.append(f"{c.get('name')} {FILTER_OPS.get(op, op)} {rhs}".rstrip())
        return [{"label": "筛选条件", "items": lines}] if lines else []
    if t == "CALCULATOR":
        return [{"label": "计算列", "items": [f"{f.get('name')} = {(f.get('expr') or '').strip()}"
                                            for f in node.get("formulas") or []]}]
    if t == "GROUP_BY":
        zone = node.get("zoneData") or {}
        dims = [f.get("name") for f in zone.get("row") or []]
        metrics = [f"{f.get('aggrType') or ''}({f.get('name')})" if f.get("aggrType") else f.get("name")
                   for f in zone.get("metric") or []]
        return [s for s in ({"label": "分组维度", "items": dims}, {"label": "聚合指标", "items": metrics}) if s["items"]]
    if t in ("JOIN_DATA", "APPEND_ROWS"):
        fusion = node.get("dataFusion") or {}
        if t == "APPEND_ROWS":
            return [{"label": "合并方式", "items": [f"纵向合并（{fusion.get('unionType') or '-'}）"]}]
        joins = []
        for j in fusion.get("columnFuses") or []:
            on = " AND ".join(f"{p.get('leftColumn')} = {p.get('rightColumn')}" for p in j.get("predicates") or [])
            joins.append(f"{names.get(j.get('leftKey'), j.get('leftKey'))} "
                         f"{JOIN_TYPES.get(j.get('joinType'), j.get('joinType'))} "
                         f"{names.get(j.get('rightKey'), j.get('rightKey'))} ON {on}")
        kept = [c for c in fusion.get("selectedColumns") or [] if not c.get("isIgnored")]
        return [{"label": "关联", "items": joins}, {"label": "保留字段", "items": [f"{len(kept)} 个"]}]
    return []


def etl_view(etl: dict, ds_id: str) -> dict:
    actions = [a for a in etl.get("actions") or [] if isinstance(a, dict) and a.get("id")]
    nodes = {a["id"]: a for a in actions}
    names = {k: n.get("name") or n["type"] for k, n in nodes.items()}
    target = next((a["id"] for a in actions if a.get("type") == "OUTPUT_DATASET" and ds_id in output_ids(a)), None)
    keep = ancestors(nodes, target) if target else set(nodes)

    def view(n: dict) -> dict:
        aliases = n.get("aliases") if n.get("enableInputAlias") and isinstance(n.get("aliases"), dict) else {}
        sources = [{"id": s, "name": names.get(s, s), "alias": aliases.get(s) or f"input{i}"}
                   for i, s in enumerate(n.get("sources") or [], 1)]
        out = output_ids(n)
        return {"id": n["id"], "type": n["type"], "name": n.get("name") or "", "sources": sources,
                "inputDsId": n.get("inputDsId"), "outputDsId": next(iter(out), None),
                "displayType": n.get("displayType"), "sql": n.get("sql"),
                "fieldCount": len(n["schema"]) if isinstance(n.get("schema"), list) else None,
                "summary": node_summary(n, names),
                "config": {k: v for k, v in n.items() if k not in HIDDEN_KEYS}}

    return {
        "etl": {"id": etl.get("dataFlowId"), "name": etl.get("name"), "description": etl.get("description") or "",
                "dirPath": dir_path(etl), "triggerType": etl.get("triggerType"), "cron": etl.get("cron"),
                "status": etl.get("status"), "lastExecution": etl.get("lastExecution"),
                "executionCount": etl.get("executionCount"),
                "executionSuccessCount": etl.get("executionSuccessCount"), "version": etl.get("version"),
                "utime": etl.get("utime"), "draft": etl.get("draft")},
        "scoped": target is not None,
        "nodes": [view(nodes[k]) for k in topo_order(nodes) if k in keep],
        "otherNodeCount": len(nodes) - len(keep),
        "outputs": [{"dsId": o.get("dsId"), "name": o.get("name"), "current": o.get("dsId") == ds_id}
                    for o in etl.get("outputs") or [] if isinstance(o, dict)],
    }


def card_pages(res: dict) -> list[dict]:
    """Readable cards of a dataset grouped by page, from `/api/data-source/{id}/cards`."""
    pages = []
    for g in res.get("readableCards") or []:
        path = [p for p in g.get("pgPath") or [] if isinstance(p, dict)]
        page = next((p for p in reversed(path) if p.get("isPage")), path[-1] if path else {})
        names = [p.get("name") for p in path if p.get("name")]
        # An unpublished edit of a page comes back as its own group with a "_draft" id suffix.
        pg_id, draft = page.get("id") or "", (page.get("id") or "").endswith("_draft")
        pages.append({"pgId": pg_id.removesuffix("_draft") or None, "draft": draft, "path": " / ".join(names[1:] if names[:1] == ["根目录"] else names),
                      "cards": [{"cdId": c.get("cdId"), "name": c.get("name") or "", "cdType": c.get("cdType")}
                                for c in g.get("cards") or [] if isinstance(c, dict)]})
    return pages


async def input_info(client: GuanClient, ds_id: str) -> tuple[list | None, dict | None]:
    """Fields of an ETL input dataset and whether lineage can continue past it; (None, None) if unreadable."""
    try:
        x = await client.json("GET", f"/api/data-source/{ds_id}")
    except GuanError:
        return None, None
    tq = (x.get("config") or {}).get("tableQuery") or {}
    view = bool(tq.get("inputs")) and x.get("displayType") == "SPARK_VIEW"
    meta = {"name": x.get("name"), "displayType": x.get("displayType"),
            "etl": bool((x.get("model") or {}).get("dataFlowId")), "sql": bool(tq.get("query")) and not view, "view": view}
    return [{"fdId": c.get("fdId"), "name": c.get("name")} for c in x.get("columns") or []], meta


class Catalog:
    def __init__(self, client: GuanClient, db: Database):
        self.client, self.db = client, db
        self.atlases: dict[str, tuple[float, dict]] = {}
        self._sync_lock = asyncio.Lock()

    async def search_all(self, kind: str, key: str, label: str) -> dict[str, dict]:
        items, offset = {}, 0
        while True:
            page = await self.client.json("GET", f"/api/directory/{kind}/search",
                                          params={"offset": offset, "limit": PAGE})
            contents = page.get("contents") if isinstance(page, dict) else None
            if not isinstance(contents, list):
                raise GuanError("INVALID_RESPONSE", f"{label}列表格式异常")
            for it in contents:
                if it.get(key):
                    items[it[key]] = it
            offset += len(contents)
            if not contents or offset >= (page.get("count") or 0):
                break
        return items

    async def sync(self) -> dict:
        async with self._sync_lock:
            items = await self.search_all("DATA_SET", "dsId", "数据集")
            # ETL inputs are the only way to find a dataset's downstream ETLs; Guandata has no reverse lookup.
            flows = await self.search_all("ETL", "dataFlowId", "ETL")
            stamp = now()
            rows = [(i["dsId"], i.get("name") or "", dir_path(i), i.get("displayType"), i.get("description"),
                     i.get("rowCount"), i.get("colCount"), i.get("utime"), stamp) for i in items.values()]
            flow_rows = [(f["dataFlowId"], f.get("name") or "", dir_path(f), f.get("status"),
                          json.dumps([{"dsId": o.get("dsId"), "name": o.get("name")} for o in f.get("outputs") or []
                                      if isinstance(o, dict) and o.get("dsId")], ensure_ascii=False), stamp)
                         for f in flows.values()]
            input_rows = list({(i["dsId"], f["dataFlowId"]) for f in flows.values() for i in f.get("inputs") or []
                               if isinstance(i, dict) and i.get("dsId")})
            with self.db.conn() as c:
                c.execute("DELETE FROM datasets")
                c.executemany("INSERT INTO datasets VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", rows)
                c.execute("DELETE FROM etl_flows")
                c.executemany("INSERT INTO etl_flows VALUES (?, ?, ?, ?, ?, ?)", flow_rows)
                c.execute("DELETE FROM etl_inputs")
                c.executemany("INSERT INTO etl_inputs VALUES (?, ?)", input_rows)
            self.db.set_meta("catalog_synced_at", stamp)
            self.db.set_meta("etl_synced_at", stamp)
            return {"count": len(rows), "etlCount": len(flow_rows), "syncedAt": stamp}

    def info(self) -> dict:
        count = self.db.one("SELECT COUNT(*) n FROM datasets")["n"]
        return {"count": count, "syncedAt": self.db.get_meta("catalog_synced_at")}

    def favorite_datasets(self) -> list[dict]:
        return self.db.all(
            "SELECT f.resource_id id, COALESCE(d.name, f.resource_id) name, COALESCE(d.dir_path, '') dirPath, "
            "d.display_type displayType, COALESCE(d.description, '') description, d.ds_id IS NULL unavailable "
            "FROM favorites f LEFT JOIN datasets d ON d.ds_id = f.resource_id "
            "WHERE f.kind = 'dataset' ORDER BY name, id")

    def favorite_tree(self) -> list[dict]:
        root, dirs = [], {}
        for d in self.favorite_datasets():
            children, path = root, []
            for part in d["dirPath"].split(" / ") if d["dirPath"] else []:
                path.append(part)
                key = tuple(path)
                if key not in dirs:
                    node = {"type": "dir", "id": "favdir:" + json.dumps(path, ensure_ascii=False),
                            "name": part, "children": []}
                    dirs[key] = node
                    children.append(node)
                children = dirs[key]["children"]
            children.append({"type": "dataset", "id": d["id"], "name": d["name"],
                             "displayType": d["displayType"], "unavailable": bool(d["unavailable"])})

        def sort(nodes):
            nodes.sort(key=lambda n: (n["type"] != "dir", n["name"], n["id"]))
            for n in nodes:
                if n["type"] == "dir":
                    sort(n["children"])

        sort(root)
        return root

    async def tree(self, dir_id: str | None, favorites_only: bool = False) -> list[dict]:
        if favorites_only:
            return self.favorite_tree()
        page = await self.client.json("GET", "/api/directory/DATA_SET", params={"dirId": dir_id} if dir_id else None)
        nodes = []
        for it in page.get("contents") or []:
            if it.get("dsId"):
                nodes.append({"type": "dataset", "id": it["dsId"], "name": it.get("name"),
                              "displayType": it.get("displayType")})
            elif it.get("dirId"):
                nodes.append({"type": "dir", "id": it["dirId"], "name": it.get("dirName")})
        # Directories first, as in the Guandata UI.
        nodes.sort(key=lambda n: n["type"] != "dir")
        return nodes

    def search(self, q: str, limit: int = 200, favorites_only: bool = False) -> list[dict]:
        q = q.strip()
        if not q:
            return []
        if favorites_only:
            # Filter the complete favorite set, not the ordinary search's first 200 matches.
            text = q.casefold()
            return [{k: v for k, v in d.items() if k != "description"} for d in self.favorite_datasets()
                    if text in d["name"].casefold() or text in d["description"].casefold()]
        like = "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        return self.db.all(
            """SELECT ds_id id, name, dir_path dirPath, display_type displayType FROM datasets
               WHERE name LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\'
               ORDER BY name = ? DESC, name LIKE ? ESCAPE '\\' DESC, length(name), name LIMIT ?""",
            (like, like, q, like[1:], limit))

    def names(self) -> list[dict]:
        return self.db.all("SELECT ds_id id, name FROM datasets ORDER BY name")

    def lookup(self, name: str) -> list[dict]:
        return lookup(self.db, name)

    async def downstream(self, ds_id: str) -> dict:
        etls = [{"id": r["flow_id"], "name": r["name"], "dirPath": r["dir_path"], "status": r["status"],
                 "outputs": json.loads(r["outputs_json"])}
                for r in self.db.all("SELECT f.* FROM etl_inputs i JOIN etl_flows f ON f.flow_id = i.flow_id "
                                     "WHERE i.ds_id = ? ORDER BY f.name", (ds_id,))]
        res = await self.client.json("GET", f"/api/data-source/{ds_id}/cards")
        return {"etls": etls, "cards": {"pages": card_pages(res), "unreadable": res.get("unReadableCnt") or 0},
                "etlSyncedAt": self.db.get_meta("etl_synced_at")}

    async def atlas(self, ds_id: str) -> dict:
        """Everything downstream as Guandata's resource graph records it; it can take half a minute, so it is cached."""
        hit = self.atlases.get(ds_id)
        if hit and time.monotonic() - hit[0] < ATLAS_TTL:
            return hit[1]
        result = {**downstream(await resource_atlas(self.client, ds_id), ds_id), "fetchedAt": now()}
        self.atlases[ds_id] = (time.monotonic(), result)
        return result

    async def detail(self, ds_id: str) -> dict:
        d = await self.client.json("GET", f"/api/data-source/{ds_id}")
        columns = [{"name": c.get("name"), "type": c.get("fdType"), "comment": c.get("annotation") or ""}
                   for c in d.get("columns") or []]
        self.db.execute("INSERT OR REPLACE INTO dataset_columns VALUES (?, ?, ?, ?)",
                        (ds_id, d.get("utime"), json.dumps(columns, ensure_ascii=False), now()))
        query = ((d.get("config") or {}).get("tableQuery") or {}).get("query")
        return {"id": d.get("dsId"), "name": d.get("name"), "displayType": d.get("displayType"),
                "description": d.get("description") or "", "rowCount": d.get("rowCount"),
                "dirPath": dir_path(d), "utime": d.get("utime"), "canExport": d.get("canExport"),
                "sourceSql": query, "dataFlowId": (d.get("model") or {}).get("dataFlowId"), "columns": columns}

    async def etl(self, ds_id: str) -> dict:
        d = await self.client.json("GET", f"/api/data-source/{ds_id}")
        flow_id = (d.get("model") or {}).get("dataFlowId")
        if not flow_id:
            raise GuanError("NOT_ETL", "该数据集不是 ETL 输出", 404)
        return etl_view(await self.client.json("GET", f"/api/etl/{flow_id}/edit"), ds_id)

    async def lineage(self, ds_id: str) -> dict:
        from .lineage import build, input_ids, source_sql, spark_view_etl  # lineage reuses this module's graph helpers

        d = await self.client.json("GET", f"/api/data-source/{ds_id}")
        flow_id = (d.get("model") or {}).get("dataFlowId")
        etl = spark_view_etl({**d, "dsId": ds_id}) if not flow_id and d.get("displayType") == "SPARK_VIEW" else None
        if flow_id:
            etl = await self.client.json("GET", f"/api/etl/{flow_id}/edit")
        elif not etl:
            query = ((d.get("config") or {}).get("tableQuery") or {}).get("query")
            if not query:
                raise GuanError("NOT_ETL", "该数据集不是 ETL 输出，也没有取数 SQL", 404)
            return await asyncio.to_thread(source_sql, d, query)
        sem = asyncio.Semaphore(6)

        async def fields(i: str):
            async with sem:
                # An unreadable input falls back to the field names the ETL node records.
                return i, *await input_info(self.client, i)

        got = await asyncio.gather(*(fields(i) for i in input_ids(etl, ds_id)))
        # Parsing large SQL takes a while; keep the event loop free.
        meta = {i: m for i, _, m in got if m}
        lin = await asyncio.to_thread(build, etl, ds_id, {i: f for i, f, _ in got}, meta)
        if not flow_id:
            # A view's inputs are known only by position; name them after their datasets.
            lin["kind"] = "view"
            for n in lin["nodes"].values():
                if n["type"] == "INPUT_DATASET" and (meta.get(n.get("inputDsId")) or {}).get("name"):
                    n["name"] = f'{meta[n["inputDsId"]]["name"]}（{n["name"]}）'
        return lin

    def cached_columns(self, ds_ids: list[str]) -> dict[str, list]:
        if not ds_ids:
            return {}
        rows = self.db.all(f"SELECT ds_id, columns_json FROM dataset_columns WHERE ds_id IN ({','.join('?' * len(ds_ids))})",
                           ds_ids)
        return {r["ds_id"]: json.loads(r["columns_json"]) for r in rows}
