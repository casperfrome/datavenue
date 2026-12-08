"""Downstream field impact: which fields and cards read a dataset field.

The reverse index comes from computing the field lineage of every ETL and Spark view: Guandata's own field
graph is one hop at a time and carries no transformations or conditions, so it only serves as a cross-check
(`check`). An ETL is re-indexed when its version changes and a view when its SQL or inputs do; a full rebuild
also catches input datasets whose columns changed underneath. Card usage is read live from each card's config.
"""
import asyncio
import hashlib
import json
import time

from ..db import Database, now
from ..guan.client import GuanClient, GuanError
from .atlas import field_atlas, field_targets
from .catalog import Catalog, card_pages, input_info
from .lineage import STRENGTH, build, field_edges, input_ids, output_ids, spark_view_etl

VIEW = "view:"  # index key prefix of a Spark view, which has no ETL id

CONCURRENCY = 4
MAX_FIELDS = 400  # the downstream walk stops after this many fields
CARD_TTL = 600
# Card config keys that place a field in a chart role; the nearest one above a field reference names its use.
CARD_ZONES = {"metric": "指标", "row": "维度", "column": "维度", "dimension": "维度", "x": "维度", "y": "指标",
              "filters": "筛选", "filter": "筛选", "sort": "排序", "sorts": "排序", "drill": "钻取",
              "tooltip": "提示", "tooltips": "提示", "color": "颜色", "size": "大小", "label": "标签"}


def card_uses(content, fd_id: str | None, name: str) -> list[str]:
    """Roles in which a card's config uses the field: by field id, or by name inside a formula."""
    uses, formula = set(), f"[{name}]"

    def walk(x, zone):
        if isinstance(x, dict):
            if fd_id and x.get("fdId") == fd_id:
                uses.add(zone)
            for k, v in x.items():
                if k != "dsInfo":  # the dataset's full column list, not what the card uses
                    walk(v, CARD_ZONES.get(k, zone))
        elif isinstance(x, list):
            for v in x:
                walk(v, zone)
        elif isinstance(x, str) and formula in x:
            uses.add("计算字段")

    walk(content, "其他")
    return sorted(uses)


class FieldIndex:
    def __init__(self, client: GuanClient, db: Database, catalog: Catalog):
        self.client, self.db, self.catalog = client, db, catalog
        self.task: asyncio.Task | None = None
        self.progress = {"done": 0, "total": 0}
        self.started_at: str | None = None
        self.finished_at: str | None = None
        self.last_status: str | None = None
        self.cards: dict[str, tuple[float, dict]] = {}

    @property
    def running(self) -> bool:
        return self.task is not None and not self.task.done()

    def status(self) -> dict:
        row = self.db.one("SELECT COUNT(*) n, SUM(status = 'failed') failed FROM field_index_flows")
        return {"running": self.running, **self.progress, "flows": row["n"], "failed": row["failed"] or 0,
                "startedAt": self.started_at, "builtAt": self.db.get_meta("field_index_built_at"),
                "error": self.db.get_meta("field_index_error")}

    def start(self, full: bool = False) -> dict:
        if not self.running:
            self.progress = {"done": 0, "total": 0}
            self.started_at = now()
            self.finished_at = None
            self.last_status = None
            self.task = asyncio.create_task(self.run(full))
        return self.status()

    async def run(self, full: bool):
        try:
            flows = await self.catalog.search_all("ETL", "dataFlowId", "ETL")
            views = {VIEW + r["ds_id"] for r in self.db.all("SELECT ds_id FROM datasets WHERE display_type = 'SPARK_VIEW'")}
            known = {r["flow_id"]: r["version"] for r in self.db.all("SELECT flow_id, version FROM field_index_flows")}
            gone = [(k,) for k in known if k not in flows and k not in views]
            with self.db.conn() as c:
                c.executemany("DELETE FROM field_lineage WHERE flow_id = ?", gone)
                c.executemany("DELETE FROM field_index_flows WHERE flow_id = ?", gone)
            todo = [f for k, f in flows.items() if full or known.get(k, -1) != f.get("version")]
            # A view has no version; its config is read every run and compared by hash.
            self.progress = {"done": 0, "total": len(todo) + len(views)}
            # Input datasets are shared by many ETLs; fetch each once per run.
            inputs: dict[str, asyncio.Future] = {}
            fetch = asyncio.Semaphore(6)

            async def limited(i: str):
                async with fetch:
                    return await input_info(self.client, i)

            def info(i: str) -> asyncio.Future:
                if i not in inputs:
                    inputs[i] = asyncio.ensure_future(limited(i))
                return inputs[i]

            sem = asyncio.Semaphore(CONCURRENCY)

            def save(key: str, version, rows: list, names: dict, status: str, error: str | None):
                with self.db.conn() as c:
                    c.execute("DELETE FROM field_lineage WHERE flow_id = ?", (key,))
                    c.executemany("INSERT INTO field_lineage VALUES (?, ?, ?, ?, ?, ?)", rows)
                    c.executemany("INSERT OR REPLACE INTO field_index_names VALUES (?, ?)", names.items())
                    c.execute("INSERT OR REPLACE INTO field_index_flows VALUES (?, ?, ?, ?, ?)",
                              (key, version, status, error, now()))

            async def one(f: dict):
                async with sem:
                    try:
                        etl = await self.client.json("GET", f"/api/etl/{f['dataFlowId']}/edit")
                        (rows, names), status, error = await self.index_etl(f["dataFlowId"], etl, info), "ok", None
                    except Exception as e:  # one broken ETL must not stop the rest
                        rows, names, status, error = [], {}, "failed", str(e).split("\n")[0][:300]
                save(f["dataFlowId"], f.get("version"), rows, names, status, error)
                self.progress["done"] += 1

            async def view(key: str):
                async with sem:
                    try:
                        d = await self.client.json("GET", f"/api/data-source/{key.removeprefix(VIEW)}")
                        tq = (d.get("config") or {}).get("tableQuery") or {}
                        version = "h" + hashlib.sha1(json.dumps([tq.get("query"), tq.get("inputs")]).encode()).hexdigest()[:16]
                        if not full and known.get(key) == version:
                            return
                        etl = spark_view_etl({**d, "dsId": key.removeprefix(VIEW)})
                        if not etl:
                            raise ValueError("视图没有 SQL，或在观远中没有关联输入数据集")
                        (rows, names), status, error = await self.index_etl(key, etl, info), "ok", None
                    except Exception as e:
                        version, rows, names, status, error = None, [], {}, "failed", str(e).split("\n")[0][:300]
                    finally:
                        self.progress["done"] += 1
                save(key, version, rows, names, status, error)

            await asyncio.gather(*(one(f) for f in todo), *(view(k) for k in views))
            self.db.set_meta("field_index_built_at", now())
            self.db.set_meta("field_index_error", None)
            self.last_status = "ok"
        except Exception as e:
            self.db.set_meta("field_index_error", getattr(e, "message", None) or str(e)[:300])
            self.last_status = "error"
        finally:
            self.finished_at = now()

    async def index_etl(self, flow_id: str, etl: dict, info) -> tuple[list[tuple], dict]:
        outs, names = set(), {}
        for a in etl.get("actions") or []:
            if isinstance(a, dict) and a.get("type") == "OUTPUT_DATASET":
                ds = a.get("dataSource") if isinstance(a.get("dataSource"), dict) else {}
                name = ds.get("name") or a.get("outputDsName") or a.get("name")
                outs |= output_ids(a)
                names.update({i: name for i in output_ids(a) if name})
        ids = sorted({i for ds in outs for i in input_ids(etl, ds)})
        got = dict(zip(ids, await asyncio.gather(*(info(i) for i in ids))))
        fields = {i: g[0] for i, g in got.items()}
        meta = {i: g[1] for i, g in got.items() if g[1]}
        rows = []
        for ds in outs:
            lin = await asyncio.to_thread(build, etl, ds, fields, meta)
            values, conds = field_edges(lin)
            rows += [(flow_id, i, c, ds, out, kind) for i, c, out, kind in values]
            rows += [(flow_id, i, c, ds, None, kind) for i, c, kind in conds]
        return rows, names

    def names(self, ds_ids: set) -> dict:
        """Dataset names from the catalog, or as ETLs name their outputs for datasets the catalog cannot see."""
        if not ds_ids:
            return {}
        marks = ",".join("?" * len(ds_ids))
        names = {r["ds_id"]: r["name"] for r in self.db.all(f"SELECT ds_id, name FROM datasets WHERE ds_id IN ({marks})",
                                                             list(ds_ids))}
        missing = [i for i in ds_ids if i not in names]
        if missing:
            names.update({r["ds_id"]: r["name"] for r in self.db.all(
                f"SELECT ds_id, name FROM field_index_names WHERE ds_id IN ({','.join('?' * len(missing))})", missing)})
        return names

    def impact(self, ds_id: str, column: str) -> dict:
        """Fields derived from the column, breadth-first through the index, with condition uses at each one."""
        flows = {r["flow_id"]: r["name"] for r in self.db.all("SELECT flow_id, name FROM etl_flows")}
        flows.update({VIEW + r["ds_id"]: r["name"] for r in self.db.all(
            "SELECT ds_id, name FROM datasets WHERE display_type = 'SPARK_VIEW'")})
        root = {"dsId": ds_id, "column": column, "children": []}
        seen, queue, count, truncated = {(ds_id, column.lower())}, [root], 1, False
        datasets = {ds_id}
        while queue:
            node = queue.pop(0)
            rows = self.db.all("SELECT flow_id, out_ds, out_col, kind FROM field_lineage "
                               "WHERE in_ds = ? AND in_col = ? COLLATE NOCASE", (node["dsId"], node["column"]))
            values, conds = {}, {}
            for r in rows:
                if r["out_col"] is None:
                    conds.setdefault((r["flow_id"], r["out_ds"]), set()).add(r["kind"])
                else:
                    k = (r["flow_id"], r["out_ds"], r["out_col"])
                    if STRENGTH.get(r["kind"], 0) >= STRENGTH.get(values.get(k), -1):
                        values[k] = r["kind"]
            node["conds"] = [{"flowId": f, "flowName": flows.get(f, f), "dsId": d, "kinds": sorted(ks)}
                             for (f, d), ks in sorted(conds.items(), key=lambda x: flows.get(x[0][0], ""))]
            datasets |= {d for _, d in conds}
            for (f, d, c), kind in sorted(values.items(), key=lambda x: (flows.get(x[0][0], ""), x[0][2])):
                child = {"flowId": f, "flowName": flows.get(f, f), "dsId": d, "column": c, "kind": kind, "children": []}
                datasets.add(d)
                if (d, c.lower()) in seen:
                    child["repeat"] = True
                elif count >= MAX_FIELDS:
                    truncated = True
                    continue
                else:
                    seen.add((d, c.lower()))
                    count += 1
                    queue.append(child)
                node["children"].append(child)
        return {"root": root, "fields": count - 1, "truncated": truncated, "names": self.names(datasets),
                "index": self.status()}

    async def check(self, ds_id: str, column: str) -> dict:
        """Compare the index's direct downstream of a field with the fields Guandata's own graph derives from it."""
        try:
            d = await self.client.json("GET", f"/api/data-source/{ds_id}")
            field = next((c for c in d.get("columns") or [] if (c.get("name") or "").lower() == column.lower()), None)
            if not field or not field.get("fdId"):
                return {"native": [], "missing": [], "error": "数据集中找不到该字段"}
            native = field_targets(await field_atlas(self.client, ds_id, [field["fdId"]]), ds_id, field["fdId"])
        except GuanError as e:
            return {"native": [], "missing": [], "error": e.message}
        rows = self.db.all("SELECT out_ds, out_col FROM field_lineage WHERE in_ds = ? AND in_col = ? COLLATE NOCASE",
                           (ds_id, column))
        values = {(r["out_ds"], r["out_col"].lower()) for r in rows if r["out_col"] is not None}
        conds = {r["out_ds"] for r in rows if r["out_col"] is None}
        missing = [{**t, "cond": t["dsId"] in conds} for t in native if (t["dsId"], t["column"].lower()) not in values]
        return {"native": native, "missing": missing, "error": None}

    async def card(self, cd_id: str) -> dict | None:
        hit = self.cards.get(cd_id)
        if hit and time.monotonic() - hit[0] < CARD_TTL:
            return hit[1]
        try:
            content = (await self.client.json("GET", f"/api/card/{cd_id}")).get("content") or {}
        except GuanError:
            return None
        self.cards[cd_id] = (time.monotonic(), content)
        return content

    async def field_cards(self, ds_id: str, column: str) -> dict:
        d = await self.client.json("GET", f"/api/data-source/{ds_id}")
        field = next((c for c in d.get("columns") or [] if (c.get("name") or "").lower() == column.lower()), {})
        res = await self.client.json("GET", f"/api/data-source/{ds_id}/cards")
        pages = card_pages(res)
        sem = asyncio.Semaphore(6)

        async def check(c: dict):
            async with sem:
                content = await self.card(c["cdId"])
            return c, None if content is None else card_uses(content, field.get("fdId"), field.get("name") or column)

        checked = await asyncio.gather(*(check(c) for p in pages for c in p["cards"] if c.get("cdId")))
        uses = {c["cdId"]: u for c, u in checked}
        out = []
        for p in pages:
            cards = [{**c, "uses": uses[c["cdId"]]} for c in p["cards"] if uses.get(c.get("cdId"))]
            if cards:
                out.append({**p, "cards": cards})
        return {"pages": out, "checked": len(checked), "failed": sum(u is None for u in uses.values()),
                "unreadable": res.get("unReadableCnt") or 0}
