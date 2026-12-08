"""Guandata's own lineage graphs, from the web UI's internal `resource-atlas` and `field-atlas` endpoints.

They complement the lineage computed here rather than replace it: the resource graph reaches views, pages and
reports many layers down, and the field graph is a cross-check for the reverse field index. Neither gives
transformations or conditions, and as internal endpoints they may change, so callers degrade when they fail.
"""
from collections import deque

from ..guan.client import GuanClient

# The type only has to be a valid name; the server answers the same graph for any dataset type.
DATASET = "DATA_SET_ETL"
ETL = "DATA_PROCESS_ETL"
CARD = "DATA_PROCESS_CARD"
PAGES = {"DATA_ANALYSIS_PAGE": "page", "DATA_ANALYSIS_CUSTOM_REPORT": "report"}
LIST_LIMIT = 2000  # per list; the downstream of an ODS table can be most of the warehouse


async def resource_atlas(client: GuanClient, res_id: str) -> dict:
    return await client.json("POST", f"/api/resource-atlas/{res_id}", {"resourceTypeName": DATASET}, timeout=90)


def is_dataset(t: str | None) -> bool:
    return (t or "").startswith("DATA_SET_")


def downstream(atlas: dict, root: str) -> dict:
    """Datasets, pages and reports downstream of `root`, each with its hop count: datasets in between, plus one."""
    graph = atlas.get("forwardAtlas") or {}
    nodes = {n["resourceId"]: n for n in graph.get("nodes") or [] if isinstance(n, dict) and n.get("resourceId")}
    links = [l for l in graph.get("links") or [] if isinstance(l, dict)]
    out = {}
    for l in links:
        out.setdefault(l.get("sourceId"), []).append(l)
    # 0-1 BFS: entering an ETL costs nothing, so a dataset counts the datasets before it, not the ETLs.
    hop, via, queue = {root: 0}, {}, deque([root])
    while queue:
        k = queue.popleft()
        for l in out.get(k, []):
            t = l.get("targetId")
            w = 0 if l.get("targetType") == ETL else 1
            if t and hop[k] + w < hop.get(t, 1 << 30):
                hop[t] = hop[k] + w
                via[t] = nodes[k].get("name") if nodes.get(k, {}).get("uniformResourceType") == ETL else None
                (queue.appendleft if w == 0 else queue.append)(t)

    datasets, pages = [], {}
    for k, n in nodes.items():
        t, c = n.get("uniformResourceType"), n.get("content") or {}
        if k == root or k not in hop:
            continue
        if is_dataset(t):
            datasets.append({"id": k, "name": n.get("name") or c.get("name") or k, "type": t, "hop": hop[k],
                             "via": via.get(k), "dirPath": c.get("dirPath") or ""})
        elif t in PAGES:
            # Card names come with the page; which of its cards read the lineage comes with the links into it.
            pages[k] = {"pgId": k.removesuffix("_draft"), "draft": k.endswith("_draft"), "kind": PAGES[t],
                        "name": n.get("name") or c.get("name") or "", "dirPath": c.get("dirPath") or "",
                        "hop": hop[k], "cards": {}, "_names": {s.get("resourceId"): s for s in n.get("subNodes") or []
                                                            if isinstance(s, dict)}}
    for l in links:
        p = pages.get(l.get("targetId"))
        for s in l.get("subLinks") or [] if p else []:
            if s.get("targetType") == CARD and s.get("targetId"):
                sub = p["_names"].get(s["targetId"]) or {}
                p["cards"][s["targetId"]] = {"cdId": s["targetId"], "name": sub.get("name") or "", "cdType": sub.get("cdType")}
    page_list = []
    for p in pages.values():
        del p["_names"]
        page_list.append({**p, "cards": sorted(p["cards"].values(), key=lambda c: c["name"])})
    datasets.sort(key=lambda d: (d["hop"], d["name"]))
    page_list.sort(key=lambda p: (p["hop"], p["name"], p["draft"]))
    return {"datasets": datasets[:LIST_LIMIT], "pages": page_list[:LIST_LIMIT],
            "counts": {"datasets": len(datasets), "views": sum(d["type"] == "DATA_SET_SPARK_VIEW" for d in datasets),
                       "etls": sum(n.get("uniformResourceType") == ETL for n in nodes.values()),
                       "pages": len(page_list), "cards": sum(len(p["cards"]) for p in page_list),
                       "depth": max((d["hop"] for d in datasets), default=0)}}


async def field_atlas(client: GuanClient, ds_id: str, fd_ids: list[str]) -> dict:
    return await client.json("POST", f"/api/field-atlas/{ds_id}", {
        "resourceTypeName": DATASET, "fieldList": [{"resourceId": ds_id, "fdId": f} for f in fd_ids]}, timeout=90)


def field_targets(atlas: dict, ds_id: str, fd_id: str) -> list[dict]:
    """Fields Guandata records as derived directly from one field: one hop, no transformation."""
    graph = atlas.get("forwardAtlas") or {}
    names, ds_names = {}, {}
    for n in graph.get("nodes") or []:
        ds_names[n.get("resourceId")] = n.get("name")
        for f in n.get("fields") or []:
            names[(n.get("resourceId"), f.get("fdId"))] = f.get("name")
    out = {}
    for l in graph.get("links") or []:
        for e in l.get("fieldLinks") or []:
            if e.get("sourceId") == ds_id and e.get("sourceFdId") == fd_id:
                key = (e.get("targetId"), e.get("targetFdId"))
                if key[0] and key not in out:
                    out[key] = {"dsId": key[0], "name": ds_names.get(key[0]) or key[0], "column": names.get(key) or ""}
    return sorted(out.values(), key=lambda t: (t["name"], t["column"]))
