#!/usr/bin/env python3
"""Walk the Tesco category tree to enumerate Reduced to Clear products.

Tesco's listing results vary between sort orders, so each category list is
walked in all three supported orders.  Every non-Marketplace superdepartment is
covered.  Lists whose reported total reaches Tesco's 10,000 display cap are
split into child categories when possible; capped leaf shelves are paged until
Tesco returns an empty page for each sort order.
"""

from __future__ import annotations

import sys
from typing import Any, Callable

# The taxonomy has five levels; extra depth is harmless.
TAXONOMY_QUERY = """
query Taxonomy($storeId: ID) {
  taxonomy(storeId: $storeId) {
    id name label source pageType
    children {
      id name label source pageType
      children {
        id name label source pageType
        children {
          id name label source pageType
          children {
            id name label source pageType
            children {
              id name label source pageType
              children { id name label source pageType children { id name label source pageType } }
            }
          }
        }
      }
    }
  }
}
""".strip()

CATEGORY_FIELDS = """
  info { total page count pageSize }
  results {
    node {
      __typename
      ... on ProductInterface { __FIELDS__ }
    }
  }
""".strip()

CATEGORY_QUERY = """
query Category($categoryId: ID!, $storeId: ID, $page: Int = 1, $count: Int,
               $sortBy: String, $filterCriteria: [filterCriteria]) {
  category(categoryId: $categoryId, storeId: $storeId, page: $page, count: $count,
           sortBy: $sortBy, filterCriteria: $filterCriteria) {
    __FIELDS__
  }
}
""".strip()

PAGE_SIZE = 200
SORT_ORDERS = ("price-ascending", "price-descending", "relevance")
# Combined with the category id, this returns only Tesco-sourced products with
# an offer.  productSource=Ghs filters out MarketplaceOnly rows; the tracker
# skips Marketplace rows by policy and this avoids paging through them.
OFFERS_FILTER = [
    {"name": "offers", "values": ["true"]},
    {"name": "productSource", "values": ["Ghs"]},
]
# Full-store price history uses the same store/source scope without the offers filter.
ALL_PRODUCTS_FILTER = [{"name": "productSource", "values": ["Ghs"]}]
# Tesco's Marketplace rows are skipped by the tracker (as in the legacy scan).
EXCLUDED_SUPERDEPARTMENTS = {"Marketplace"}
# Safety guard for capped leaf shelves that keep returning pages past 10,000.
MAX_CAPPED_LEAF_PAGES = 300
CAPPED_CHUNK_PAGES = 5
PAGE_CHUNK_SIZE = 100


def taxonomy_op(store_id: str) -> dict[str, Any]:
    return {
        "operationName": "Taxonomy",
        "variables": {"storeId": store_id},
        "extensions": {"mfeName": "mfe-plp"},
        "query": TAXONOMY_QUERY,
    }


def _category_query(product_fields: str) -> str:
    fields = CATEGORY_FIELDS.replace("__FIELDS__", product_fields)
    return CATEGORY_QUERY.replace("__FIELDS__", fields)


def category_op(
    category_id: str,
    page: int,
    store_id: str,
    product_fields: str,
    count: int = PAGE_SIZE,
    sort_by: str = "price-ascending",
    filter_criteria: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    return {
        "operationName": "Category",
        "variables": {
            "categoryId": category_id,
            "storeId": store_id,
            "page": page,
            "count": count,
            "sortBy": sort_by,
            "filterCriteria": OFFERS_FILTER if filter_criteria is None else filter_criteria,
        },
        "extensions": {"mfeName": "mfe-plp"},
        "query": _category_query(product_fields),
    }


def category_info(data: Any) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    if not isinstance(data, dict):
        return {}, []
    category = data.get("category") or {}
    info = category.get("info") or {}
    nodes: list[dict[str, Any]] = []
    for result in category.get("results") or []:
        node = result.get("node") if isinstance(result, dict) else None
        if isinstance(node, dict):
            nodes.append(node)
    return info, nodes


def _execute_labeled(
    client: Any,
    ops: list[dict[str, Any]],
    labels: list[str],
    errors: list[str],
) -> list[Any]:
    """Run ops, falling back to one-at-a-time so one bad node cannot stop a scan."""
    try:
        return client.execute(ops)
    except Exception as exc:  # noqa: BLE001 - report gateway failures per category
        if len(ops) == 1:
            errors.append(f"{labels[0]}: {str(exc)[:240]}")
            return [None]
        results: list[Any] = []
        for op, label in zip(ops, labels):
            try:
                results.append(client.execute([op])[0])
            except Exception as single_exc:  # noqa: BLE001
                errors.append(f"{label}: {str(single_exc)[:240]}")
                results.append(None)
        return results


def run_category_scan(
    client: Any,
    store_id: str,
    product_fields: str,
    absorb: Callable[[list[dict[str, Any]]], None],
    filter_criteria: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Walk every non-Marketplace superdepartment for one store.

    filter_criteria defaults to Reduced to Clear offers; pass ALL_PRODUCTS_FILTER
    for the full-store price-history scan.
    """
    taxonomy_result = client.execute([taxonomy_op(store_id)])[0]
    roots = taxonomy_result.get("taxonomy") if isinstance(taxonomy_result, dict) else None
    if not isinstance(roots, list) or not roots:
        raise RuntimeError("Tesco taxonomy returned no superdepartments.")

    excluded: list[str] = []
    frontier: list[tuple[dict[str, Any], str]] = []
    for root in roots:
        if not isinstance(root, dict):
            continue
        name = str(root.get("name") or "")
        if name in EXCLUDED_SUPERDEPARTMENTS:
            excluded.append(name)
            continue
        if not root.get("id"):
            continue
        frontier.append((root, name))

    entries: list[dict[str, Any]] = []
    errors: list[str] = []
    pending_pages: list[tuple[dict[str, Any], str, str, int, dict[str, Any]]] = []
    capped_leaves: list[dict[str, Any]] = []
    pages_scanned = 0
    rows_inspected = 0

    def make_op(node: dict[str, Any], page: int, sort_by: str) -> dict[str, Any]:
        return category_op(
            str(node["id"]),
            page,
            store_id,
            product_fields,
            sort_by=sort_by,
            filter_criteria=filter_criteria,
        )

    # Breadth-first page 1 (price ascending) for deciding whether to split/walk.
    while frontier:
        ops = [make_op(node, 1, SORT_ORDERS[0]) for node, _ in frontier]
        print(f"  Category page 1 for {len(frontier)} node(s)...", file=sys.stderr)
        results = _execute_labeled(client, ops, [f"{path} page 1" for _, path in frontier], errors)
        next_frontier: list[tuple[dict[str, Any], str]] = []
        for (node, path), data in zip(frontier, results):
            info, nodes = category_info(data)
            total_raw = info.get("total")
            total = int(total_raw) if isinstance(total_raw, (int, float)) else None
            absorb(nodes)
            pages_scanned += 1
            rows_inspected += len(nodes)
            entry: dict[str, Any] = {
                "id": str(node.get("id") or ""),
                "name": str(node.get("name") or ""),
                "label": str(node.get("label") or ""),
                "path": path,
                "total_reported": total,
                "sorts": list(SORT_ORDERS),
                "pages_read": 1,
                "outcome": "",
                "complete": False,
                "error": "",
            }
            entries.append(entry)
            if data is None:
                entry["outcome"] = "error"
                entry["error"] = "Category page 1 request failed"
                continue
            if total is None:
                entry["error"] = "No total returned"
                errors.append(f"{path}: no total returned")
                continue
            children = [child for child in (node.get("children") or []) if isinstance(child, dict) and child.get("id")]
            if total >= 10000 and children:
                entry["outcome"] = "split"
                entry["complete"] = True
                for child in children:
                    next_frontier.append((child, f"{path} > {child.get('name') or ''}"))
                continue
            if total >= 10000:
                entry["outcome"] = "capped_leaf"
                entry["pages_available"] = None
                capped_leaves.append(
                    {
                        "node": node,
                        "path": path,
                        "entry": entry,
                        "sort_next_page": {
                            sort: (2 if sort == SORT_ORDERS[0] else 1) for sort in SORT_ORDERS
                        },
                        "done_sorts": set(),
                    }
                )
                continue
            pages_needed = max(1, (total + PAGE_SIZE - 1) // PAGE_SIZE) if total > 0 else 1
            entry["outcome"] = "walked"
            entry["pages_available"] = pages_needed * len(SORT_ORDERS)
            if pages_needed <= 1:
                # Other sorts still need page 1.
                for sort_by in SORT_ORDERS[1:]:
                    pending_pages.append((node, path, sort_by, 1, entry))
            else:
                for sort_by in SORT_ORDERS:
                    start_page = 2 if sort_by == SORT_ORDERS[0] else 1
                    for page in range(start_page, pages_needed + 1):
                        pending_pages.append((node, path, sort_by, page, entry))
        frontier = next_frontier
        if frontier:
            print(f"  Split into {len(frontier)} child categor(y/ies).", file=sys.stderr)

    # Remaining pages for ordinary categories, batched in memory-safe chunks.
    if pending_pages:
        print(f"  Reading {len(pending_pages)} remaining category page(s)...", file=sys.stderr)
        for start in range(0, len(pending_pages), PAGE_CHUNK_SIZE):
            chunk = pending_pages[start : start + PAGE_CHUNK_SIZE]
            ops = [make_op(node, page, sort_by) for node, _path, sort_by, page, _entry in chunk]
            labels = [f"{path} {sort_by} page {page}" for _node, path, sort_by, page, _entry in chunk]
            results = _execute_labeled(client, ops, labels, errors)
            for (_node, _path, sort_by, page, entry), data in zip(chunk, results):
                if data is None:
                    entry["error"] = entry["error"] or f"Page {page} ({sort_by}) request failed"
                    continue
                _info, nodes = category_info(data)
                absorb(nodes)
                pages_scanned += 1
                rows_inspected += len(nodes)
                entry["pages_read"] += 1
            if (start // PAGE_CHUNK_SIZE) % 3 == 0:
                print(
                    f"    {min(start + PAGE_CHUNK_SIZE, len(pending_pages))}/{len(pending_pages)} pages done",
                    file=sys.stderr,
                )
        for _node, _path, _sort, _page, entry in pending_pages:
            if entry["outcome"] == "walked" and entry["pages_read"] >= entry["pages_available"] and not entry["error"]:
                entry["complete"] = True

    # Capped leaf shelves: keep paging each sort until Tesco returns an empty page.
    active = list(capped_leaves)
    while active:
        batch_ops: list[dict[str, Any]] = []
        batch_meta: list[tuple[dict[str, Any], str, list[int]]] = []
        for item in active:
            for sort_by in SORT_ORDERS:
                if sort_by in item["done_sorts"]:
                    continue
                pages: list[int] = []
                start_page = item["sort_next_page"].get(sort_by, 1)
                for offset in range(CAPPED_CHUNK_PAGES):
                    page = start_page + offset
                    if page > MAX_CAPPED_LEAF_PAGES:
                        break
                    batch_ops.append(make_op(item["node"], page, sort_by))
                    pages.append(page)
                if pages:
                    batch_meta.append((item, sort_by, pages))
        if not batch_ops:
            break
        print(
            f"  Capped shelves: fetching {len(batch_ops)} page(s) across {len(active)} leaf shelf(ies)...",
            file=sys.stderr,
        )
        labels: list[str] = []
        for item, sort_by, pages in batch_meta:
            labels.extend(f"{item['path']} {sort_by} page {page}" for page in pages)
        results = _execute_labeled(client, batch_ops, labels, errors)
        cursor = 0
        for item, sort_by, pages in batch_meta:
            entry = item["entry"]
            finished = False
            failed = False
            for page in pages:
                data = results[cursor]
                cursor += 1
                if finished or failed:
                    continue
                if data is None:
                    failed = True
                    entry["complete"] = False
                    entry["outcome"] = "error"
                    entry["error"] = f"Page {page} ({sort_by}) request failed"
                    continue
                _info, nodes = category_info(data)
                absorb(nodes)
                pages_scanned += 1
                rows_inspected += len(nodes)
                entry["pages_read"] += 1
                if not nodes:
                    finished = True
                    item["done_sorts"].add(sort_by)
            if failed:
                continue
            if finished:
                item["sort_next_page"][sort_by] = 1  # marker; done_sorts controls it
            else:
                item["sort_next_page"][sort_by] = (pages[-1] if pages else item["sort_next_page"].get(sort_by, 1)) + 1
                if item["sort_next_page"][sort_by] > MAX_CAPPED_LEAF_PAGES:
                    entry["complete"] = False
                    entry["outcome"] = "capped"
                    entry["error"] = f"{sort_by}: still returning results at {MAX_CAPPED_LEAF_PAGES} pages"
                    errors.append(f"{item['path']} ({sort_by}): capped at {MAX_CAPPED_LEAF_PAGES} pages")
                    item["done_sorts"].add(sort_by)
            if entry["outcome"] == "error" or entry["outcome"] == "capped":
                item["done_sorts"].update(SORT_ORDERS)
        still_active: list[dict[str, Any]] = []
        for item in active:
            entry = item["entry"]
            if entry["outcome"] in ("error", "capped"):
                continue
            if all(sort_by in item["done_sorts"] for sort_by in SORT_ORDERS):
                entry["complete"] = True
                entry["outcome"] = "walked"
                continue
            still_active.append(item)
        active = still_active

    for error in errors:
        print(f"  Category warning: {error}", file=sys.stderr)
    categories_walked = sum(1 for entry in entries if entry["outcome"] == "walked" and entry["complete"])
    categories_split = sum(1 for entry in entries if entry["outcome"] == "split")
    categories_capped = sum(1 for entry in entries if entry["outcome"] == "capped")
    complete = not errors and categories_capped == 0 and all(entry["complete"] for entry in entries)

    return {
        "complete": complete,
        "taxonomy_roots_total": len(roots),
        "taxonomy_roots_walked": len(roots) - len(excluded),
        "excluded_superdepartments": excluded,
        "categories_walked": categories_walked,
        "categories_split": categories_split,
        "categories_capped": categories_capped,
        "categories_errors": len(errors),
        "category_pages_scanned": pages_scanned,
        "category_rows_inspected": rows_inspected,
        "errors": errors,
        "category_coverage": entries,
    }
