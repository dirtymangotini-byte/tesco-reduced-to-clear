#!/usr/bin/env python3
"""Find Tesco UK products labelled "Reduced to Clear" for one store.

The tool uses the same public JSON gateway that tesco.com's own pages call.
It is read-only, rate-limited, and caches responses on disk.
"""

from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
import uuid
from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from tesco_categories import ALL_PRODUCTS_FILTER, OFFERS_FILTER, run_category_scan

ROOT = Path(__file__).resolve().parent
ENDPOINT = "https://xapi.tesco.com/"
# Public website client key. It is sent by tesco.com's own browser code and
# rotates from time to time. Override it with the TESCO_API_KEY env var.
DEFAULT_API_KEY = "TvOSZJHlEk0pjniDGQFAc9Q59WGAR4dA"
USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
PAGE_SIZE = 200
SAFETY_ALL_PAGES = 80
RTC_TEXT = "reduced to clear"

PRODUCT_FIELDS = """
  tpnc tpnb title brandName defaultImageUrl isForSale status
  price { actual unitPrice unitOfMeasure }
  promotions {
    id promotionType description startDate endDate attributes
    price { afterDiscount beforeDiscount }
  }
  superDepartmentName departmentName aisleName shelfName
  availability {
    __typename
    ... on SelectedStoreProductAvailabilityType { status quantity }
  }
""".strip()

SEARCH_QUERY = """
query Search($query: String!, $page: Int = 1, $count: Int, $facet: ID,
             $sortBy: String, $storeId: ID, $filterCriteria: [filterCriteria]) {
  search(query: $query, page: $page, count: $count, facet: $facet,
         sortBy: $sortBy, storeId: $storeId, filterCriteria: $filterCriteria) {
    info { total page count pageSize }
    results {
      node {
        __typename
        ... on ProductInterface { __FIELDS__ }
      }
    }
  }
}
""".strip().replace("__FIELDS__", PRODUCT_FIELDS)

PRODUCT_QUERY = """
query Product($tpnc: String!, $storeId: ID) {
  product(tpnc: $tpnc, storeId: $storeId) {
    __typename
    ... on ProductInterface { __FIELDS__ }
  }
}
""".strip().replace("__FIELDS__", PRODUCT_FIELDS)

# Search seeds. "sale" and "clothing" carry most clearance lines, so walk all
# their pages. The other seeds look for scattered clearance outside clothing.
# max_pages = 0 means "all pages, up to SAFETY_ALL_PAGES".
BASE_SEEDS: list[tuple[str, int, str | None]] = [
    ("sale", 0, None),
    ("clothing", 0, None),
    ("clear", 2, None),
    ("reduced to clear", 4, None),
    ("reduced", 2, None),
    ("clearance", 2, None),
    ("outlet", 2, None),
    ("last chance", 1, None),
    ("discontinued", 1, None),
    ("christmas", 4, None),
    ("halloween", 2, None),
    ("summer", 2, None),
    ("winter", 2, None),
    ("party", 2, None),
    ("gifts", 2, None),
]

CLEAR_DEPTS = [
    "Groceries & Essentials",
    "Christmas",
    "Tesco Finest",
    "Baby & Toddler",
    "Health & Beauty",
    "Pets",
    "Home & Furniture",
    "Electronics & Gaming",
    "Toys & Games",
    "Parties & Seasonal",
    "Sports & Leisure",
    "Hobbies & Stationery",
    "Garden, DIY & Car Care",
]

# Extra query phrases for scattered non-clothing clearance lines. One page each.
EXTRA_SEEDS = [
    "bluey",
    "snowglobe",
    "bauble",
    "tree decoration",
    "bath mat",
    "christmas lights",
    "string lights",
    "fairy lights",
    "outdoor",
    "game",
]

DEEP_SEEDS = [
    "home",
    "kitchen",
    "toys",
    "garden",
    "stationery",
    "sports",
    "electronics",
    "beauty",
    "baby",
    "pets",
    "homeware",
    "furniture",
    "decor",
    "bathroom",
    "bedding",
]

CSV_COLUMNS = [
    "name",
    "price_gbp",
    "unit_price_gbp",
    "unit_of_measure",
    "was_price_gbp",
    "valid_from",
    "valid_until",
    "valid_until_uk",
    "stock_status",
    "stock_quantity",
    "in_stock",
    "is_for_sale",
    "stock_detail_status",
    "category_path",
    "product_link",
    "tpnc",
    "tpnb",
    "brand",
    "promotion_id",
    "is_marketplace",
]

STOCK_RANK = {"IN_STOCK": 0, "LOW_STOCK": 1, "UNKNOWN": 2, "OUT_OF_STOCK": 3}


class XapiError(RuntimeError):
    """Tesco's JSON gateway could not complete a request."""


class ConfigError(RuntimeError):
    """Local configuration or input is invalid."""


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def iso_z(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def uk_time(dt: datetime) -> str:
    return dt.astimezone(ZoneInfo("Europe/London")).strftime("%d/%m/%Y %H:%M %Z")


def uk_date(iso_date: str) -> str:
    """Convert YYYY-MM-DD to DD/MM/YYYY. Return the input when it is not a date."""
    try:
        return datetime.strptime(iso_date[:10], "%Y-%m-%d").strftime("%d/%m/%Y")
    except (ValueError, TypeError):
        return iso_date or ""


def money(value: Any) -> str:
    if value is None:
        return ""
    try:
        return f"{float(value):.2f}"
    except (TypeError, ValueError):
        return str(value)


def short_error(exc: BaseException) -> str:
    text = str(exc).replace("\n", " ").strip()
    return text[:400]


def load_stores(path: Path) -> dict[str, Any]:
    if not path.exists():
        raise ConfigError(f"Store file not found: {path}")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ConfigError(f"Store file is not valid JSON: {exc}") from exc
    if not isinstance(data.get("stores"), dict):
        raise ConfigError("Store file needs a 'stores' object.")
    return data


def resolve_store(stores_data: dict[str, Any], value: str | None, name_override: str | None) -> dict[str, str]:
    stores = stores_data["stores"]
    chosen = value or os.environ.get("TESCO_STORE") or stores_data.get("default_store")
    if not chosen:
        raise ConfigError("No store given. Pass --store or set TESCO_STORE.")

    if chosen in stores:
        entry = stores[chosen]
        store = {
            "key": chosen,
            "name": str(entry.get("name") or chosen),
            "store_id": str(entry.get("store_id") or ""),
            "address": str(entry.get("address") or ""),
            "include_tpnc": [str(tpnc) for tpnc in (entry.get("include_tpnc") or []) if str(tpnc).isdigit()],
        }
    elif str(chosen).isdigit():
        store = {
            "key": f"store-{chosen}",
            "name": name_override or f"Tesco store {chosen}",
            "store_id": str(chosen),
            "address": "",
            "include_tpnc": [],
        }
    else:
        known = ", ".join(sorted(stores))
        raise ConfigError(f"Unknown store '{chosen}'. Add it to stores.json or pass a numeric store ID. Known: {known}")

    if not store["store_id"].isdigit():
        raise ConfigError(f"Store '{store['key']}' has no numeric store_id.")
    if name_override:
        store["name"] = name_override
    return store


def cache_key(op: dict[str, Any]) -> str:
    payload = json.dumps(
        {
            "operationName": op.get("operationName"),
            "variables": op.get("variables"),
            "query": op.get("query"),
        },
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


class XapiClient:
    """Small, polite GraphQL client with batching, caching and backoff."""

    def __init__(
        self,
        api_key: str,
        cache_dir: Path,
        cache_ttl: int = 3600,
        refresh: bool = False,
        min_interval: float = 1.5,
        batch_size: int = 3,
        timeout: float = 45.0,
        max_retries: int = 4,
        backoff_base: float = 12.0,
    ) -> None:
        self.api_key = api_key
        self.cache_dir = cache_dir
        self.cache_ttl = cache_ttl
        self.refresh = refresh
        self.min_interval = max(0.0, min_interval)
        self.batch_size = max(1, batch_size)
        self.timeout = timeout
        self.max_retries = max(1, max_retries)
        self.backoff_base = backoff_base
        self.http_requests = 0
        self.cache_hits = 0
        self._next_allowed = 0.0

    def _cache_file(self, op: dict[str, Any]) -> Path:
        return self.cache_dir / f"{cache_key(op)}.json"

    def _read_cache(self, op: dict[str, Any]) -> Any | None:
        if self.refresh or self.cache_ttl <= 0:
            return None
        path = self._cache_file(op)
        if not path.exists():
            return None
        try:
            record = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        if time.time() - float(record.get("cached_at", 0)) > self.cache_ttl:
            return None
        return record.get("data")

    def _write_cache(self, op: dict[str, Any], data: Any) -> None:
        if self.cache_ttl <= 0 or data is None:
            return
        try:
            self.cache_dir.mkdir(parents=True, exist_ok=True)
            tmp = self._cache_file(op).with_suffix(".tmp")
            tmp.write_text(
                json.dumps({"cached_at": time.time(), "data": data}, ensure_ascii=False),
                encoding="utf-8",
            )
            tmp.replace(self._cache_file(op))
        except OSError:
            # A cache failure must not fail the scan.
            pass

    def _throttle(self) -> None:
        wait = self._next_allowed - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        self._next_allowed = time.monotonic() + self.min_interval

    def _headers(self) -> dict[str, str]:
        return {
            "user-agent": USER_AGENT,
            "accept": "application/json",
            "accept-encoding": "gzip",
            "accept-language": "en-GB",
            "content-type": "application/json",
            "x-apikey": self.api_key,
            "region": "UK",
            "language": "en-GB",
            "origin": "https://tesco.com",
            "referer": "https://tesco.com/groceries/",
            "traceid": f"{uuid.uuid4()}:{uuid.uuid4()}",
            "trkid": str(uuid.uuid4()),
        }

    @staticmethod
    def _decode_body(raw: bytes) -> str:
        if raw[:2] == b"\x1f\x8b":
            raw = gzip.decompress(raw)
        return raw.decode("utf-8", errors="replace")

    def _post(self, ops: list[dict[str, Any]]) -> list[dict[str, Any]]:
        last_error = "Tesco API did not answer."
        for attempt in range(self.max_retries):
            self._throttle()
            request = urllib.request.Request(
                ENDPOINT,
                data=json.dumps(ops).encode("utf-8"),
                headers=self._headers(),
                method="POST",
            )
            retry_after: float | None = None
            try:
                with urllib.request.urlopen(request, timeout=self.timeout) as response:
                    raw = response.read()
                    retry_after_header = response.headers.get("Retry-After")
                    if retry_after_header and retry_after_header.isdigit():
                        retry_after = float(retry_after_header)
                    body = self._decode_body(raw)
            except urllib.error.HTTPError as exc:
                body = self._decode_body(exc.read())
                lowered = body.lower()
                if "invalid client" in lowered:
                    raise XapiError(
                        "Tesco rejected the website API key (403 Invalid Client). "
                        "The public key may have rotated. Set TESCO_API_KEY to the current key."
                    ) from exc
                if exc.code == 429 or "too many requests" in lowered or "rate limit" in lowered:
                    last_error = f"Tesco rate-limited the request (HTTP {exc.code})."
                    wait = max(retry_after or 0.0, self.backoff_base * (2 ** attempt))
                    print(f"  {last_error} Waiting {wait:.0f}s...", file=sys.stderr)
                    time.sleep(wait)
                    continue
                raise XapiError(f"Tesco API returned HTTP {exc.code}: {body[:300]}") from exc
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                last_error = f"Network error: {short_error(exc)}"
                if attempt + 1 < self.max_retries:
                    wait = self.backoff_base * (2 ** attempt)
                    print(f"  {last_error} Waiting {wait:.0f}s...", file=sys.stderr)
                    time.sleep(wait)
                    continue
                raise XapiError(last_error) from exc

            self.http_requests += 1
            try:
                payload = json.loads(body)
            except json.JSONDecodeError as exc:
                raise XapiError(f"Tesco API returned non-JSON: {body[:200]}") from exc
            if not isinstance(payload, list) or len(payload) != len(ops):
                raise XapiError("Tesco API returned an unexpected response shape.")

            messages = [
                str(err.get("message", ""))
                for entry in payload
                if isinstance(entry, dict)
                for err in (entry.get("errors") or [])
                if isinstance(err, dict)
            ]
            if any("too many requests" in msg.lower() or "rate limit" in msg.lower() for msg in messages):
                last_error = "Tesco rate-limited the request."
                wait = max(retry_after or 0.0, self.backoff_base * (2 ** attempt))
                print(f"  {last_error} Waiting {wait:.0f}s...", file=sys.stderr)
                time.sleep(wait)
                continue
            return payload

        raise XapiError(last_error + " Stopped after retries to avoid hammering the site.")

    def execute(self, ops: list[dict[str, Any]]) -> list[Any]:
        """Run operations, reusing fresh cache entries and batching the rest."""
        results: list[Any] = [None] * len(ops)
        pending: list[tuple[int, dict[str, Any]]] = []
        for index, op in enumerate(ops):
            cached = self._read_cache(op)
            if cached is not None:
                results[index] = cached
                self.cache_hits += 1
            else:
                pending.append((index, op))

        for start in range(0, len(pending), self.batch_size):
            chunk = pending[start : start + self.batch_size]
            payload = self._post([op for _, op in chunk])
            first_error: str | None = None
            for (index, op), entry in zip(chunk, payload):
                errors = entry.get("errors") if isinstance(entry, dict) else None
                if errors:
                    messages = [
                        str(err.get("message", "")) if isinstance(err, dict) else str(err)
                        for err in errors
                    ]
                    first_error = first_error or "; ".join(messages)[:600]
                    continue
                data = entry.get("data") if isinstance(entry, dict) else None
                results[index] = data
                self._write_cache(op, data)
            if first_error:
                raise XapiError(f"Tesco API error: {first_error}")
        return results


OFFERS_ONLY_FILTER = [{"name": "offers", "values": ["true"]}]


def search_op(
    query: str,
    page: int,
    store_id: str,
    facet: str | None = None,
    offer_only: bool = True,
    sort_by: str | None = "price-ascending",
    count: int = PAGE_SIZE,
    ghs_only: bool = True,
) -> dict[str, Any]:
    variables: dict[str, Any] = {
        "query": query,
        "page": page,
        "count": count,
        "storeId": store_id,
    }
    if facet:
        variables["facet"] = facet
    if sort_by:
        variables["sortBy"] = sort_by
    if offer_only:
        variables["filterCriteria"] = OFFERS_FILTER if ghs_only else OFFERS_ONLY_FILTER
    return {
        "operationName": "Search",
        "variables": variables,
        "extensions": {"mfeName": "mfe-plp"},
        "query": SEARCH_QUERY,
    }


def product_op(tpnc: str, store_id: str) -> dict[str, Any]:
    return {
        "operationName": "Product",
        "variables": {"tpnc": str(tpnc), "storeId": store_id},
        "extensions": {"mfeName": "mfe-pdp"},
        "query": PRODUCT_QUERY,
    }


def bulk_product_op(tpncs: list[str], store_id: str) -> dict[str, Any]:
    """One GraphQL operation that checks up to 10 TPNCs (Tesco's alias limit)."""
    if not tpncs or len(tpncs) > 10:
        raise ValueError("bulk_product_op needs 1 to 10 product codes.")
    lines = ["query BulkProducts($storeId: ID) {"]
    for index, tpnc in enumerate(tpncs):
        safe = re.sub(r"\D", "", str(tpnc))
        if not safe:
            raise ConfigError(f"Invalid product ID for bulk lookup: {tpnc!r}")
        lines.append(
            f'  p{index}: product(tpnc: "{safe}", storeId: $storeId) {{\n'
            f"    __typename\n    ... on ProductInterface {{ __FIELDS__ }}\n  }}".replace("__FIELDS__", PRODUCT_FIELDS)
        )
    lines.append("}")
    return {
        "operationName": "BulkProducts",
        "variables": {"storeId": store_id},
        "extensions": {"mfeName": "mfe-pdp"},
        "query": "\n".join(lines),
    }


CARRY_FORWARD_LIMIT = 3000


def previous_snapshot_tpncs(store_key: str) -> list[str]:
    """Collect recent known TPNCs so unlisted products can be rechecked."""
    snapshots_root = ROOT / "data" / "snapshots" / store_key
    seen: dict[str, None] = {}
    if snapshots_root.exists():
        for snapshot_dir in sorted(snapshots_root.iterdir(), reverse=True):
            path = snapshot_dir / "products.json"
            if not path.is_file():
                continue
            try:
                payload = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            for row in payload.get("products") or []:
                tpnc = str(row.get("tpnc") or "")
                if tpnc.isdigit() and tpnc not in seen:
                    seen[tpnc] = None
                    if len(seen) >= CARRY_FORWARD_LIMIT:
                        return list(seen)
    return list(seen)


def rtc_promotions(node: dict[str, Any]) -> list[dict[str, Any]]:
    found = []
    for promo in node.get("promotions") or []:
        if not isinstance(promo, dict):
            continue
        if RTC_TEXT in str(promo.get("description") or "").lower():
            found.append(promo)
    return found


def has_rtc(node: dict[str, Any]) -> bool:
    return bool(rtc_promotions(node))


def product_row(node: dict[str, Any], store: dict[str, str]) -> dict[str, Any]:
    """Turn a ProductInterface node with a Reduced to Clear label into a flat row."""
    promos = rtc_promotions(node)
    promo = promos[0]
    price_obj = node.get("price") or {}
    promo_price = promo.get("price") or {}

    price = price_obj.get("actual")
    if price is None:
        price = promo_price.get("afterDiscount")
    unit_price = price_obj.get("unitPrice")
    if unit_price is None:
        unit_price = price
    unit_of_measure = price_obj.get("unitOfMeasure") or ""

    start_raw = str(promo.get("startDate") or "")
    end_raw = str(promo.get("endDate") or "")
    valid_from = start_raw[:10] if len(start_raw) >= 10 else ""
    valid_until = end_raw[:10] if len(end_raw) >= 10 else ""

    availability = node.get("availability") or {}
    stock_status = str(availability.get("status") or "UNKNOWN")
    stock_quantity = availability.get("quantity")
    is_marketplace = node.get("__typename") == "MPProduct" or node.get("superDepartmentName") == "Marketplace"

    category_parts = [
        node.get("superDepartmentName"),
        node.get("departmentName"),
        node.get("aisleName"),
        node.get("shelfName"),
    ]
    category_path = " > ".join(str(part) for part in category_parts if part)
    tpnc = str(node.get("tpnc") or "")

    return {
        "name": str(node.get("title") or "").strip(),
        "price": float(price) if isinstance(price, (int, float)) else None,
        "unit_price": float(unit_price) if isinstance(unit_price, (int, float)) else None,
        "unit_of_measure": unit_of_measure,
        "was_price": (
            float(promo_price["beforeDiscount"])
            if isinstance(promo_price.get("beforeDiscount"), (int, float))
            else None
        ),
        "valid_from": valid_from,
        "valid_until": valid_until,
        "valid_until_uk": uk_date(valid_until),
        "stock_status": stock_status,
        "stock_quantity": int(stock_quantity) if isinstance(stock_quantity, (int, float)) else None,
        "in_stock": stock_status in {"IN_STOCK", "LOW_STOCK"},
        "stock_label": {
            "IN_STOCK": "In stock",
            "LOW_STOCK": "Low stock",
            "OUT_OF_STOCK": "Out of stock",
            "UNKNOWN": "Stock unknown",
        }.get(stock_status, stock_status.replace("_", " ").title()),
        "is_for_sale": bool(node.get("isForSale")),
        "stock_detail_status": str(node.get("status") or ""),
        "category_path": category_path,
        "product_link": f"https://www.tesco.com/shop/en-GB/products/{tpnc}" if tpnc else "",
        "tpnc": tpnc,
        "tpnb": str(node.get("tpnb") or ""),
        "brand": str(node.get("brandName") or ""),
        "promotion_id": str(promo.get("id") or ""),
        "is_marketplace": is_marketplace,
        "image_url": str(node.get("defaultImageUrl") or ""),
        "store_key": store["key"],
        "store_name": store["name"],
        "store_id": store["store_id"],
    }


@dataclass
class ScanTask:
    label: str
    query: str
    facet: str | None
    max_pages: int
    target_pages: int = 0
    pages_done: int = 0
    total: int | None = None
    complete: bool = False
    error: str = ""
    rtc_hits: int = 0
    sort_by: str = "price-ascending"


def build_tasks(deep: bool = False) -> list[ScanTask]:
    tasks: list[ScanTask] = []
    for query, pages, facet in BASE_SEEDS:
        if pages <= 0:
            limit = 0
        else:
            # Caps were tuned for 48-item pages; keep about the same number of rows.
            items = pages * 48 * (4 if deep else 1)
            limit = max(1, (items + PAGE_SIZE - 1) // PAGE_SIZE)
        tasks.append(ScanTask(label=f'"{query}"', query=query, facet=facet, max_pages=limit))

    for dept in CLEAR_DEPTS:
        limit = 1
        tasks.append(
            ScanTask(
                label=f'"clear" [{dept}]',
                query="clear",
                facet=f"superDepartment:{dept}",
                max_pages=limit,
            )
        )

    if deep:
        # The sale result list changes between page requests, and each sort order returns
        # a different subset. Walk it in all three orders to recover items the others miss.
        for query in ("sale", "clothing"):
            for sort_by, sort_label in (("price-descending", "price descending"), ("relevance", "relevance")):
                tasks.append(
                    ScanTask(
                        label=f'"{query}" ({sort_label})',
                        query=query,
                        facet=None,
                        max_pages=0,
                        sort_by=sort_by,
                    )
                )
        for query in DEEP_SEEDS:
            tasks.append(ScanTask(label=f'"{query}"', query=query, facet=None, max_pages=1))
        for query in EXTRA_SEEDS:
            tasks.append(ScanTask(label=f'"{query}"', query=query, facet=None, max_pages=1))
    return tasks


def search_info(data: Any) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    if not isinstance(data, dict):
        return {}, []
    search = data.get("search") or {}
    info = search.get("info") or {}
    nodes = []
    for result in search.get("results") or []:
        node = result.get("node") if isinstance(result, dict) else None
        if isinstance(node, dict):
            nodes.append(node)
    return info, nodes


def run_scan(
    client: XapiClient,
    store: dict[str, str],
    tasks: list[ScanTask],
    deep: bool = False,
    include_tpnc: list[str] | None = None,
) -> dict[str, Any]:
    include_tpnc = include_tpnc or []
    started = utc_now()
    rows: dict[str, dict[str, Any]] = {}
    marketplace_rows: dict[str, dict[str, Any]] = {}
    seen_nodes = 0
    pages_scanned = 0
    rtc_hits = 0

    def absorb(data: Any, task: ScanTask) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        nonlocal seen_nodes, rtc_hits
        info, nodes = search_info(data)
        seen_nodes += len(nodes)
        for node in nodes:
            if not has_rtc(node):
                continue
            rtc_hits += 1
            task.rtc_hits += 1
            row = product_row(node, store)
            if not row["tpnc"]:
                continue
            target = marketplace_rows if row["is_marketplace"] else rows
            target.setdefault(row["tpnc"], row)
        return info, nodes

    # Page 1 of every seed, batched.
    first_ops = [search_op(t.query, 1, store["store_id"], t.facet, sort_by=t.sort_by) for t in tasks]
    print(f"Scanning {len(tasks)} search seeds for {store['name']} (store {store['store_id']})...", file=sys.stderr)
    first_results = client.execute(first_ops)

    remaining: list[tuple[ScanTask, int]] = []
    for task, data in zip(tasks, first_results):
        info, nodes = absorb(data, task)
        task.pages_done = 1
        pages_scanned += 1
        total = info.get("total")
        task.total = int(total) if isinstance(total, (int, float)) else None
        if task.total is None:
            task.error = "No total returned"
            task.complete = False
            continue
        pages_available = (task.total + PAGE_SIZE - 1) // PAGE_SIZE if task.total > 0 else 1
        if len(nodes) < PAGE_SIZE and task.total <= PAGE_SIZE:
            pages_available = 1
        if task.max_pages > 0:
            task.target_pages = min(pages_available, task.max_pages)
            task.complete = pages_available <= task.max_pages
        else:
            task.target_pages = min(pages_available, SAFETY_ALL_PAGES)
            task.complete = pages_available <= SAFETY_ALL_PAGES
        for page in range(2, task.target_pages + 1):
            remaining.append((task, page))

    # Remaining pages, batched. Each HTTP request covers several pages.
    if remaining:
        print(f"  Page 1 done. Fetching {len(remaining)} more result pages...", file=sys.stderr)
        ops = [search_op(task.query, page, store["store_id"], task.facet, sort_by=task.sort_by) for task, page in remaining]
        results = client.execute(ops)
        for (task, page), data in zip(remaining, results):
            absorb(data, task)
            task.pages_done += 1
            pages_scanned += 1

    included_found = 0
    if include_tpnc:
        print(f"  Checking {len(include_tpnc)} supplied product ID(s)...", file=sys.stderr)
        product_results = client.execute([product_op(tpnc, store["store_id"]) for tpnc in include_tpnc])
        for data in product_results:
            seen_nodes += 1
            node = (data or {}).get("product") if isinstance(data, dict) else None
            if not isinstance(node, dict) or not has_rtc(node):
                continue
            included_found += 1
            row = product_row(node, store)
            if not row["tpnc"]:
                continue
            target = marketplace_rows if row["is_marketplace"] else rows
            target.setdefault(row["tpnc"], row)

    final_rows = sorted(
        rows.values(),
        key=lambda row: (
            STOCK_RANK.get(row["stock_status"], 9),
            row["category_path"].lower(),
            row["name"].lower(),
            row["tpnc"],
        ),
    )
    finished = utc_now()

    stock_counts = Counter(row["stock_status"] for row in final_rows)
    top_counts = Counter(
        row["category_path"].split(" > ")[0] if row["category_path"] else "(unknown)" for row in final_rows
    )
    all_complete = all(task.complete for task in tasks)

    summary: dict[str, Any] = {
        "store": {"key": store["key"], "name": store["name"], "store_id": store["store_id"], "address": store["address"]},
        "scanned_at": iso_z(started),
        "scanned_at_uk": uk_time(started),
        "finished_at": iso_z(finished),
        "total_rtc_products": len(final_rows),
        "in_stock": stock_counts.get("IN_STOCK", 0),
        "low_stock": stock_counts.get("LOW_STOCK", 0),
        "out_of_stock": stock_counts.get("OUT_OF_STOCK", 0),
        "stock_unknown": stock_counts.get("UNKNOWN", 0),
        "marketplace_rtc_skipped": len(marketplace_rows),
        "rtc_rows_seen_before_dedupe": rtc_hits,
        "search_seeds": len(tasks),
        "seeds_complete": sum(1 for task in tasks if task.complete),
        "seeds_capped": sum(1 for task in tasks if not task.complete),
        "pages_scanned": pages_scanned,
        "result_nodes_inspected": seen_nodes,
        "included_tpnc_requested": len(include_tpnc),
        "included_tpnc_rtc": included_found,
        "included_tpnc": include_tpnc,
        "http_requests": client.http_requests,
        "cache_hits": client.cache_hits,
        "coverage": "complete" if all_complete else "partial",
        "coverage_note": (
            "All result pages for every seed were read."
            if all_complete
            else "Some seeds stopped at their page cap. See search_coverage in this file."
        ),
        "mode": "deep" if deep else "standard",
        "top_categories": dict(top_counts.most_common()),
        "search_coverage": [
            {
                "seed": task.label,
                "query": task.query,
                "facet": task.facet or "",
                "sort_by": task.sort_by,
                "total_matches": task.total,
                "pages_read": task.pages_done,
                "pages_available": ((task.total + PAGE_SIZE - 1) // PAGE_SIZE if task.total else 0),
                "rtc_rows_seen": task.rtc_hits,
                "page_cap": task.max_pages if task.max_pages > 0 else "all",
                "complete": task.complete,
                "error": task.error,
            }
            for task in tasks
        ],
    }

    return {
        "summary": summary,
        "products": final_rows,
        "marketplace_products": sorted(marketplace_rows.values(), key=lambda row: row["name"].lower()),
    }


def run_category_scan_store(
    client: XapiClient,
    store: dict[str, str],
    include_tpnc: list[str] | None = None,
) -> dict[str, Any]:
    """Walk every non-Marketplace category in all sort orders, plus known IDs."""
    include_tpnc = include_tpnc or []
    started = utc_now()
    rows: dict[str, dict[str, Any]] = {}
    marketplace_rows: dict[str, dict[str, Any]] = {}
    seen_nodes = 0
    rtc_hits = 0

    def absorb(nodes: list[dict[str, Any]]) -> None:
        nonlocal seen_nodes, rtc_hits
        seen_nodes += len(nodes)
        for node in nodes:
            if not has_rtc(node):
                continue
            rtc_hits += 1
            row = product_row(node, store)
            if not row["tpnc"]:
                continue
            target = marketplace_rows if row["is_marketplace"] else rows
            target.setdefault(row["tpnc"], row)

    print(f"Scanning the full category tree for {store['name']} (store {store['store_id']})...", file=sys.stderr)
    coverage = run_category_scan(client, store["store_id"], PRODUCT_FIELDS, absorb)

    # Supplementary search walks catch products that the category listing shards hide.
    search_entries: list[dict[str, Any]] = []
    search_pages = 0
    search_ok = True
    for query in ("sale", "clothing"):
        for sort_by in ("price-ascending", "price-descending", "relevance"):
            label = f'"{query}" ({sort_by})'
            print(f"  Search supplement {label}...", file=sys.stderr)
            entry: dict[str, Any] = {
                "query": query,
                "sort_by": sort_by,
                "total_matches": None,
                "pages_read": 0,
                "pages_available": 0,
                "rtc_rows_seen": 0,
                "complete": False,
                "error": "",
            }
            search_entries.append(entry)
            try:
                first_data = client.execute(
                    [search_op(query, 1, store["store_id"], offer_only=True, sort_by=sort_by, ghs_only=False)]
                )[0]
            except Exception as exc:  # noqa: BLE001
                entry["error"] = short_error(exc)
                search_ok = False
                continue
            info, nodes = search_info(first_data)
            absorb(nodes)
            search_pages += 1
            entry["pages_read"] = 1
            total_raw = info.get("total")
            total = int(total_raw) if isinstance(total_raw, (int, float)) else None
            entry["total_matches"] = total
            if total is None:
                entry["error"] = "No total returned"
                search_ok = False
                continue
            pages_available = max(1, (total + PAGE_SIZE - 1) // PAGE_SIZE) if total > 0 else 1
            target_pages = min(pages_available, SAFETY_ALL_PAGES)
            entry["pages_available"] = pages_available
            if pages_available > target_pages:
                entry["error"] = f"Stopped at safety cap {SAFETY_ALL_PAGES} pages"
            remaining = [
                search_op(query, page, store["store_id"], offer_only=True, sort_by=sort_by, ghs_only=False)
                for page in range(2, target_pages + 1)
            ]
            if remaining:
                try:
                    results = client.execute(remaining)
                except Exception as exc:  # noqa: BLE001
                    entry["error"] = short_error(exc)
                    results = []
                for data in results:
                    _info, page_nodes = search_info(data)
                    absorb(page_nodes)
                    search_pages += 1
                    entry["pages_read"] += 1
            entry["complete"] = pages_available <= target_pages and not entry["error"]
            if not entry["complete"]:
                search_ok = False

    included_found = 0
    if include_tpnc:
        print(f"  Checking {len(include_tpnc)} supplied product ID(s)...", file=sys.stderr)
        product_results = client.execute([product_op(tpnc, store["store_id"]) for tpnc in include_tpnc])
        for data in product_results:
            seen_nodes += 1
            node = (data or {}).get("product") if isinstance(data, dict) else None
            if not isinstance(node, dict) or not has_rtc(node):
                continue
            included_found += 1
            row = product_row(node, store)
            if not row["tpnc"]:
                continue
            target = marketplace_rows if row["is_marketplace"] else rows
            target.setdefault(row["tpnc"], row)

    # Recheck recent snapshot TPNCs: this keeps unlisted products that are still RTC.
    known = previous_snapshot_tpncs(store["key"])
    include_set = set(include_tpnc)
    carry_candidates = [tpnc for tpnc in known if tpnc not in include_set]
    carried_checked = 0
    carried_rtc = 0
    carried_errors: list[str] = []
    if carry_candidates:
        print(
            f"  Rechecking {len(carry_candidates)} previously known product ID(s) in bulk...",
            file=sys.stderr,
        )
        for batch_start in range(0, len(carry_candidates), 200):
            batch_tpncs = carry_candidates[batch_start : batch_start + 200]
            ops = [
                bulk_product_op(batch_tpncs[i : i + 10], store["store_id"])
                for i in range(0, len(batch_tpncs), 10)
            ]
            try:
                payloads = client.execute(ops)
            except Exception as exc:  # noqa: BLE001
                payloads = []
                for op in ops:
                    try:
                        payloads.append(client.execute([op])[0])
                    except Exception as single_exc:  # noqa: BLE001
                        carried_errors.append(short_error(single_exc))
                        payloads.append(None)
            for payload in payloads:
                if not isinstance(payload, dict):
                    continue
                for index in range(10):
                    node = payload.get(f"p{index}")
                    if not isinstance(node, dict):
                        continue
                    carried_checked += 1
                    if has_rtc(node):
                        carried_rtc += 1
                        absorb([node])
            if not carried_errors:
                print(
                    f"    {min(batch_start + 200, len(carry_candidates))}/{len(carry_candidates)} rechecked",
                    file=sys.stderr,
                )

    final_rows = sorted(
        rows.values(),
        key=lambda row: (
            STOCK_RANK.get(row["stock_status"], 9),
            row["category_path"].lower(),
            row["name"].lower(),
            row["tpnc"],
        ),
    )
    finished = utc_now()

    stock_counts = Counter(row["stock_status"] for row in final_rows)
    top_counts = Counter(
        row["category_path"].split(" > ")[0] if row["category_path"] else "(unknown)" for row in final_rows
    )
    category_complete = bool(coverage.get("complete"))
    excluded = coverage.get("excluded_superdepartments") or []
    expanded_complete = category_complete and search_ok
    if expanded_complete:
        coverage_note = (
            f"Walked all {coverage['taxonomy_roots_walked']} non-Marketplace superdepartments by category "
            f"in {len(coverage['category_coverage'][0]['sorts']) if coverage['category_coverage'] else 3} sort orders "
            f"with the offers and productSource Ghs filters; {coverage['categories_walked']} category lists were "
            f"read to the end ({coverage['categories_split']} capped lists split into children, "
            f"{coverage['categories_capped']} capped leaf shelves). "
            f"Also walked the sale and clothing searches in 3 sort orders and rechecked {carried_checked} "
            f"previously known product codes ({carried_rtc} still Reduced to Clear). "
            f"Excluded superdepartments: {', '.join(excluded) or 'none'}. "
            "Products hidden from every online listing that were never seen before, and in-store-only "
            "reductions, cannot be reached."
        )
    else:
        coverage_note = (
            f"Scan incomplete: categories {coverage['categories_walked']} walked, "
            f"{coverage['categories_split']} split, {coverage['categories_capped']} capped leaf shelves, "
            f"{coverage['categories_errors']} errors; supplementary searches complete: {search_ok}. "
            f"Excluded superdepartments: {', '.join(excluded) or 'none'}. "
            "See category_coverage in the snapshot summary."
        )

    summary: dict[str, Any] = {
        "store": {"key": store["key"], "name": store["name"], "store_id": store["store_id"], "address": store["address"]},
        "scanned_at": iso_z(started),
        "scanned_at_uk": uk_time(started),
        "finished_at": iso_z(finished),
        "total_rtc_products": len(final_rows),
        "in_stock": stock_counts.get("IN_STOCK", 0),
        "low_stock": stock_counts.get("LOW_STOCK", 0),
        "out_of_stock": stock_counts.get("OUT_OF_STOCK", 0),
        "stock_unknown": stock_counts.get("UNKNOWN", 0),
        "marketplace_rtc_skipped": len(marketplace_rows),
        "rtc_rows_seen_before_dedupe": rtc_hits,
        "search_seeds": 0,
        "seeds_complete": 0,
        "seeds_capped": 0,
        "pages_scanned": coverage["category_pages_scanned"] + search_pages,
        "result_nodes_inspected": seen_nodes,
        "included_tpnc_requested": len(include_tpnc),
        "included_tpnc_rtc": included_found,
        "included_tpnc": include_tpnc,
        "http_requests": client.http_requests,
        "cache_hits": client.cache_hits,
        "coverage": "expanded" if expanded_complete else "partial",
        "coverage_note": coverage_note,
        "mode": "expanded",
        "scan_method": "category",
        "category_coverage_complete": category_complete,
        "taxonomy_roots_total": coverage["taxonomy_roots_total"],
        "taxonomy_roots_walked": coverage["taxonomy_roots_walked"],
        "excluded_superdepartments": excluded,
        "categories_walked": coverage["categories_walked"],
        "categories_split": coverage["categories_split"],
        "categories_capped": coverage["categories_capped"],
        "categories_errors": coverage["categories_errors"],
        "category_pages_scanned": coverage["category_pages_scanned"],
        "category_rows_inspected": coverage["category_rows_inspected"],
        "category_errors": coverage["errors"],
        "category_coverage": coverage["category_coverage"],
        "search_supplement_pages_scanned": search_pages,
        "search_supplement_complete": search_ok,
        "search_supplement_queries": search_entries,
        "carried_forward_checked": carried_checked,
        "carried_forward_rtc": carried_rtc,
        "carried_forward_errors": carried_errors,
        "top_categories": dict(top_counts.most_common()),
        "search_coverage": [],
    }

    return {
        "summary": summary,
        "products": final_rows,
        "marketplace_products": sorted(marketplace_rows.values(), key=lambda row: row["name"].lower()),
    }


STOCK_CODES = ["IN_STOCK", "LOW_STOCK", "OUT_OF_STOCK", "UNKNOWN"]
STOCK_CODE_INDEX = {name: index for index, name in enumerate(STOCK_CODES)}


def stock_code(status: Any) -> int:
    return STOCK_CODE_INDEX.get(str(status or "UNKNOWN").upper(), 3)


def all_product_row(node: dict[str, Any], store: dict[str, str]) -> dict[str, Any]:
    """Flat row for every online product, not only Reduced to Clear items."""
    price_obj = node.get("price") or {}
    price = price_obj.get("actual")
    unit_price = price_obj.get("unitPrice")
    if price is None:
        for promo in node.get("promotions") or []:
            if isinstance(promo, dict):
                candidate = (promo.get("price") or {}).get("afterDiscount")
                if isinstance(candidate, (int, float)):
                    price = candidate
                    break
    if unit_price is None:
        unit_price = price
    unit_of_measure = str(price_obj.get("unitOfMeasure") or "")
    availability = node.get("availability") or {}
    stock_status = str(availability.get("status") or "UNKNOWN")
    stock_quantity = availability.get("quantity")
    is_marketplace = node.get("__typename") == "MPProduct" or node.get("superDepartmentName") == "Marketplace"
    category_parts = [
        node.get("superDepartmentName"),
        node.get("departmentName"),
        node.get("aisleName"),
        node.get("shelfName"),
    ]
    category_path = " > ".join(str(part) for part in category_parts if part)
    tpnc = str(node.get("tpnc") or "")
    return {
        "tpnc": tpnc,
        "name": str(node.get("title") or "").strip(),
        "brand": str(node.get("brandName") or ""),
        "category_path": category_path,
        # Tesco has no separate size field on ProductInterface; unitOfMeasure is
        # the pack/unit size Tesco shows (for example 500g, 1l, each).
        "size": unit_of_measure,
        "unit_of_measure": unit_of_measure,
        "price": float(price) if isinstance(price, (int, float)) else None,
        "unit_price": float(unit_price) if isinstance(unit_price, (int, float)) else None,
        "stock_status": stock_status,
        "stock_quantity": int(stock_quantity) if isinstance(stock_quantity, (int, float)) else None,
        "is_for_sale": bool(node.get("isForSale")),
        "stock_detail_status": str(node.get("status") or ""),
        "product_link": f"https://www.tesco.com/shop/en-GB/products/{tpnc}" if tpnc else "",
        "is_marketplace": is_marketplace,
        "is_rtc": has_rtc(node),
        "store_key": store["key"],
        "store_name": store["name"],
        "store_id": store["store_id"],
    }


def run_all_products_store(
    client: XapiClient,
    store: dict[str, str],
    include_tpnc: list[str] | None = None,
) -> dict[str, Any]:
    """Walk all non-Marketplace categories in 3 sorts for every product."""
    include_tpnc = include_tpnc or []
    started = utc_now()
    rows: dict[str, dict[str, Any]] = {}
    marketplace_count = 0
    seen_nodes = 0

    def absorb(nodes: list[dict[str, Any]]) -> None:
        nonlocal seen_nodes, marketplace_count
        seen_nodes += len(nodes)
        for node in nodes:
            row = all_product_row(node, store)
            if not row["tpnc"]:
                continue
            if row["is_marketplace"]:
                marketplace_count += 1
                continue
            rows.setdefault(row["tpnc"], row)

    print(f"Scanning every online product for {store['name']} (store {store['store_id']})...", file=sys.stderr)
    coverage = run_category_scan(
        client,
        store["store_id"],
        PRODUCT_FIELDS,
        absorb,
        filter_criteria=ALL_PRODUCTS_FILTER,
    )

    # Include the store's supplied/hidden identifiers in the catalog too.
    supplied_found = 0
    if include_tpnc:
        print(f"  Checking {len(include_tpnc)} supplied product ID(s)...", file=sys.stderr)
        try:
            results = client.execute([product_op(tpnc, store["store_id"]) for tpnc in include_tpnc])
        except Exception as exc:  # noqa: BLE001
            print(f"  Supplied product lookup warning: {short_error(exc)}", file=sys.stderr)
            results = []
        for data in results:
            seen_nodes += 1
            node = (data or {}).get("product") if isinstance(data, dict) else None
            if not isinstance(node, dict):
                continue
            row = all_product_row(node, store)
            if not row["tpnc"] or row["is_marketplace"]:
                continue
            supplied_found += 1
            rows.setdefault(row["tpnc"], row)

    final_rows = sorted(
        rows.values(),
        key=lambda row: (row["category_path"].lower(), row["name"].lower(), row["tpnc"]),
    )
    finished = utc_now()
    stock_counts = Counter(row["stock_status"] for row in final_rows)
    top_counts = Counter(
        row["category_path"].split(" > ")[0] if row["category_path"] else "(unknown)" for row in final_rows
    )
    complete = bool(coverage.get("complete"))
    excluded = coverage.get("excluded_superdepartments") or []
    if complete:
        note = (
            f"Walked all {coverage['taxonomy_roots_walked']} non-Marketplace superdepartments in 3 sort orders "
            f"with productSource Ghs (no offers filter); {coverage['categories_walked']} category lists read to the end, "
            f"{coverage['categories_split']} split, {coverage['categories_capped']} capped, "
            f"{coverage['categories_errors']} errors. Excluded superdepartments: {', '.join(excluded) or 'none'}. "
            "Products hidden from every online listing that were never seen before, Marketplace items and "
            "in-store-only lines cannot be reached."
        )
    else:
        note = (
            f"Full-store scan incomplete: {coverage['categories_walked']} category lists walked, "
            f"{coverage['categories_split']} split, {coverage['categories_capped']} capped, "
            f"{coverage['categories_errors']} errors. Excluded superdepartments: {', '.join(excluded) or 'none'}."
        )
    summary: dict[str, Any] = {
        "store": {"key": store["key"], "name": store["name"], "store_id": store["store_id"], "address": store["address"]},
        "scanned_at": iso_z(started),
        "scanned_at_uk": uk_time(started),
        "finished_at": iso_z(finished),
        "scan_method": "all-products",
        "coverage": "all-products" if complete else "partial",
        "coverage_note": note,
        "total_products": len(final_rows),
        "rtc_products": sum(1 for row in final_rows if row.get("is_rtc")),
        "in_stock": stock_counts.get("IN_STOCK", 0),
        "low_stock": stock_counts.get("LOW_STOCK", 0),
        "out_of_stock": stock_counts.get("OUT_OF_STOCK", 0),
        "stock_unknown": stock_counts.get("UNKNOWN", 0),
        "marketplace_rows_skipped": marketplace_count,
        "category_rows_inspected": coverage["category_rows_inspected"],
        "result_nodes_inspected": seen_nodes,
        "category_pages_scanned": coverage["category_pages_scanned"],
        "categories_walked": coverage["categories_walked"],
        "categories_split": coverage["categories_split"],
        "categories_capped": coverage["categories_capped"],
        "categories_errors": coverage["categories_errors"],
        "category_errors": coverage["errors"],
        "taxonomy_roots_total": coverage["taxonomy_roots_total"],
        "taxonomy_roots_walked": coverage["taxonomy_roots_walked"],
        "excluded_superdepartments": excluded,
        "http_requests": client.http_requests,
        "cache_hits": client.cache_hits,
        "included_tpnc_requested": len(include_tpnc),
        "included_tpnc_found": supplied_found,
        "top_categories": dict(top_counts.most_common()),
    }
    return {"summary": summary, "products": final_rows}


def history_month_path(store_key: str, month: str, root: Path | None = None) -> Path:
    base = root if root is not None else ROOT / "data" / "history"
    return base / store_key / f"{month}.json"


def update_history_month(store: dict[str, str], rows: list[dict[str, Any]], summary: dict[str, Any], started: datetime) -> dict[str, Any]:
    """Append one full-store scan to the compact monthly history file.

    Each month keeps scan dates, a product catalog, and compact presence/change
    events. Every product's price, unit price and stock state for every saved
    scan can be reconstructed from those events.
    """
    month = started.astimezone(timezone.utc).strftime("%Y-%m")
    path = history_month_path(store["key"], month)
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        data = json.loads(path.read_text(encoding="utf-8"))
    else:
        data = {
            "version": 1,
            "store": {"key": store["key"], "name": store["name"], "store_id": store["store_id"], "address": store["address"]},
            "month": month,
            "updated_at": "",
            "scans": [],
            "catalog": {},
            "series": {},
        }
    scans: list[dict[str, Any]] = data.setdefault("scans", [])
    catalog: dict[str, list[Any]] = data.setdefault("catalog", {})
    series_map: dict[str, dict[str, Any]] = data.setdefault("series", {})

    base_id = started.astimezone(timezone.utc).strftime("%Y-%m-%d_%H%M%S")
    scan_id = base_id
    counter = 2
    existing_ids = {str(scan.get("id")) for scan in scans}
    while scan_id in existing_ids:
        scan_id = f"{base_id}-{counter}"
        counter += 1
    scan_idx = len(scans)
    scans.append(
        {
            "id": scan_id,
            "at": summary["scanned_at"],
            "at_uk": summary["scanned_at_uk"],
            "kind": "store_all",
            "product_count": summary["total_products"],
            "rtc_products": summary["rtc_products"],
            "complete": bool(summary.get("coverage") == "all-products"),
            "coverage": summary.get("coverage"),
            "category_pages": summary.get("category_pages_scanned"),
            "http_requests": summary.get("http_requests"),
        }
    )

    for row in rows:
        tpnc = str(row.get("tpnc") or "")
        if not tpnc or row.get("is_marketplace"):
            continue
        meta = [
            row.get("name") or "",
            row.get("category_path") or "",
            row.get("size") or "",
            row.get("unit_of_measure") or "",
            row.get("brand") or "",
        ]
        if catalog.get(tpnc) != meta:
            catalog[tpnc] = meta
        series = series_map.get(tpnc)
        if not isinstance(series, dict):
            series = {"seen": [], "events": []}
            series_map[tpnc] = series
        seen = series.setdefault("seen", [])
        if seen and isinstance(seen[-1], list) and len(seen[-1]) == 2 and seen[-1][1] == scan_idx - 1:
            seen[-1][1] = scan_idx
        else:
            seen.append([scan_idx, scan_idx])
        events: list[list[Any]] = series.setdefault("events", [])
        price = row.get("price")
        unit_price = row.get("unit_price")
        state = [stock_code(row.get("stock_status")), row.get("stock_quantity")]
        changed = not events
        if events:
            prev = events[-1]
            prev_price = prev[1] if len(prev) > 1 else None
            prev_unit = prev[2] if len(prev) > 2 else None
            prev_stock = prev[3] if len(prev) > 3 else None
            prev_qty = prev[4] if len(prev) > 4 else None
            if price is None and prev_price is not None:
                changed = True
            elif price is not None and prev_price is None:
                changed = True
            elif price is not None and prev_price is not None and abs(float(price) - float(prev_price)) > 0.004:
                changed = True
            if unit_price is None and prev_unit is not None:
                changed = True
            elif unit_price is not None and prev_unit is None:
                changed = True
            elif unit_price is not None and prev_unit is not None and abs(float(unit_price) - float(prev_unit)) > 0.004:
                changed = True
            if prev_stock != state[0] or prev_qty != state[1]:
                changed = True
        if changed:
            events.append([scan_idx, price, unit_price, state[0], state[1]])

    data["updated_at"] = summary["scanned_at"]
    compact = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    path.write_text(compact + "\n", encoding="utf-8")

    summary_path = path.parent / "summary.json"
    write_json(
        summary_path,
        {
            **summary,
            "month": month,
            "history_file": str(path.relative_to(ROOT)),
            "history_bytes": path.stat().st_size,
            "month_scans": len(scans),
            "stored_products": len(series_map),
        },
    )
    return {
        "month": month,
        "scan_id": scan_id,
        "path": path,
        "summary_path": summary_path,
        "scan_count_month": len(scans),
        "catalog_products": len(catalog),
        "bytes": path.stat().st_size,
    }


def history_summary_text(summary: dict[str, Any], saved: dict[str, Any]) -> str:
    lines = [
        f"Tesco full-store price history - {summary['store']['name']} (store {summary['store']['store_id']})",
        f"Scanned: {summary['scanned_at_uk']} ({summary['scanned_at']})",
        f"Products found: {summary['total_products']} ({summary['rtc_products']} Reduced to Clear)",
        f"Stock: {summary['in_stock']} in stock, {summary['low_stock']} low stock, "
        f"{summary['out_of_stock']} out of stock, {summary['stock_unknown']} unknown",
        f"Category scan: {summary['category_pages_scanned']} pages; "
        f"{summary['category_rows_inspected']} category rows inspected; "
        f"{summary['http_requests']} HTTP requests, {summary['cache_hits']} cache hits",
        f"Categories: {summary['categories_walked']} lists walked in 3 sort orders; "
        f"{summary['categories_split']} split, {summary['categories_capped']} capped, "
        f"{summary['categories_errors']} errors; excluded: {', '.join(summary.get('excluded_superdepartments') or []) or 'none'}",
        f"Coverage: {'all products reached in walked categories' if summary['coverage'] == 'all-products' else 'partial (see errors)'}",
        f"Coverage note: {summary['coverage_note']}",
        f"History file: {saved['path'].relative_to(ROOT)} ({saved['bytes']} bytes, {saved['scan_count_month']} scan(s) this month)",
    ]
    return "\n".join(lines)


def cmd_scan_all(args: argparse.Namespace, client: XapiClient, store: dict[str, str]) -> int:
    include_tpnc: list[str] = []
    for tpnc in store.get("include_tpnc") or []:
        tpnc = str(tpnc)
        if re.fullmatch(r"\d{6,12}", tpnc) and tpnc not in include_tpnc:
            include_tpnc.append(tpnc)
    for chunk in args.include_tpnc or []:
        for tpnc in re.split(r"[\s,]+", chunk.strip()):
            if not tpnc:
                continue
            if not re.fullmatch(r"\d{6,12}", tpnc):
                raise ConfigError(f"--include-tpnc needs numeric product IDs (TPNC), got: {tpnc}")
            if tpnc not in include_tpnc:
                include_tpnc.append(tpnc)
    result = run_all_products_store(client, store, include_tpnc=include_tpnc)
    started = datetime.strptime(result["summary"]["scanned_at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    saved = update_history_month(store, result["products"], result["summary"], started)
    print(history_summary_text(result["summary"], saved))
    return 0


def csv_row(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "name": row["name"],
        "price_gbp": money(row["price"]),
        "unit_price_gbp": money(row["unit_price"]),
        "unit_of_measure": row["unit_of_measure"],
        "was_price_gbp": money(row["was_price"]),
        "valid_from": row["valid_from"],
        "valid_until": row["valid_until"],
        "valid_until_uk": row["valid_until_uk"],
        "stock_status": row["stock_status"],
        "stock_quantity": "" if row["stock_quantity"] is None else row["stock_quantity"],
        "in_stock": "yes" if row["in_stock"] else "no",
        "is_for_sale": "yes" if row["is_for_sale"] else "no",
        "stock_detail_status": row["stock_detail_status"],
        "category_path": row["category_path"],
        "product_link": row["product_link"],
        "tpnc": row["tpnc"],
        "tpnb": row["tpnb"],
        "brand": row["brand"],
        "promotion_id": row["promotion_id"],
        "is_marketplace": "yes" if row["is_marketplace"] else "no",
    }


def write_csv(path: Path, rows: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=CSV_COLUMNS)
        writer.writeheader()
        for row in rows:
            writer.writerow(csv_row(row))


def write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def summary_text(summary: dict[str, Any], paths: dict[str, str]) -> str:
    store = summary["store"]
    lines = [
        f"Tesco Reduced to Clear - {store['name']} (store {store['store_id']})",
        f"Scanned: {summary['scanned_at_uk']} ({summary['scanned_at']})",
        f"Products found: {summary['total_rtc_products']}",
        "Stock: "
        f"{summary['in_stock']} in stock, {summary['low_stock']} low stock, "
        f"{summary['out_of_stock']} out of stock, {summary['stock_unknown']} unknown",
        f"Marketplace Reduced to Clear rows skipped: {summary['marketplace_rtc_skipped']}",
    ]
    if summary.get("scan_method") == "category":
        excluded = ", ".join(summary.get("excluded_superdepartments") or []) or "none"
        lines.extend(
            [
                f"Category scan: {summary['category_pages_scanned']} pages; "
                f"{summary['category_rows_inspected']} category rows inspected; "
                f"search supplement: {summary.get('search_supplement_pages_scanned', 0)} pages; "
                f"total {summary['http_requests']} HTTP requests, {summary['cache_hits']} cache hits",
                f"Categories: {summary['taxonomy_roots_walked']} of {summary['taxonomy_roots_total']} "
                f"superdepartments walked in 3 sort orders; {summary['categories_walked']} category lists read "
                f"to the end, {summary['categories_split']} capped lists split into children, "
                f"{summary['categories_capped']} capped leaf shelves, {summary['categories_errors']} errors; "
                f"excluded: {excluded}",
                f"Rechecked previous product IDs: {summary.get('carried_forward_checked', 0)} checked, "
                f"{summary.get('carried_forward_rtc', 0)} still Reduced to Clear",
            ]
        )
        if summary["coverage"] == "expanded":
            lines.append(
                "Coverage: expanded all-listings scan (all non-Marketplace categories in 3 sort orders, "
                "sale/clothing searches in 3 sort orders, previous IDs rechecked)."
            )
        else:
            lines.append("Coverage: partial (some lists or searches were not read to the end).")
        if summary.get("coverage_note"):
            lines.append(f"Coverage note: {summary['coverage_note']}")
    else:
        lines.extend(
            [
                f"Search: {summary['pages_scanned']} pages across {summary['search_seeds']} seeds; "
                f"{summary['result_nodes_inspected']} result rows inspected; "
                f"{summary['http_requests']} HTTP requests, {summary['cache_hits']} cache hits",
            ]
        )
        if summary["coverage"] == "complete":
            lines.append(f"Coverage: all {summary['search_seeds']} seeds walked to the end.")
        else:
            lines.append(
                f"Coverage: best-effort ({summary['seeds_complete']} seeds walked to the end, "
                f"{summary['seeds_capped']} stopped at page caps)."
            )
    if summary.get("included_tpnc_requested"):
        lines.append(
            f"Supplied product IDs checked: {summary['included_tpnc_requested']} requested, "
            f"{summary['included_tpnc_rtc']} with Reduced to Clear."
        )
    if summary["top_categories"]:
        lines.append("Top categories:")
        for name, count in summary["top_categories"].items():
            lines.append(f"  {count:4d}  {name}")
    if summary.get("scan_method") != "category" and summary["coverage"] != "complete":
        lines.append("Note: capped seeds mean this is a best-effort list, not a guaranteed full catalogue.")
    lines.append(f"CSV:  {paths['csv']}")
    lines.append(f"JSON: {paths['json']}")
    lines.append(f"Summary JSON: {paths['summary_json']}")
    return "\n".join(lines)


def append_run_log(record: dict[str, Any]) -> None:
    log_path = ROOT / "data" / "runs.jsonl"
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(record, ensure_ascii=False) + "\n")


def save_scan(result: dict[str, Any], store: dict[str, str], started: datetime, snapshot_root: Path) -> dict[str, str]:
    stamp = started.astimezone(timezone.utc).strftime("%Y-%m-%d_%H%M%S")
    snapshot_dir = snapshot_root / store["key"] / stamp
    counter = 2
    while snapshot_dir.exists():
        snapshot_dir = snapshot_root / store["key"] / f"{stamp}-{counter}"
        counter += 1

    snapshot_dir.mkdir(parents=True, exist_ok=True)
    latest_dir = ROOT / "data" / "latest"
    latest_dir.mkdir(parents=True, exist_ok=True)

    plain_rows = [{key: value for key, value in row.items() if key != "image_url"} for row in result["products"]]
    payload = {
        "store": result["summary"]["store"],
        "scanned_at": result["summary"]["scanned_at"],
        "scanned_at_uk": result["summary"]["scanned_at_uk"],
        "summary": result["summary"],
        "products": plain_rows,
        "marketplace_products_skipped": result["marketplace_products"],
    }

    paths = {
        "json": snapshot_dir / "products.json",
        "csv": snapshot_dir / "products.csv",
        "summary_json": snapshot_dir / "summary.json",
        "summary_txt": snapshot_dir / "summary.txt",
    }
    write_json(paths["json"], payload)
    write_csv(paths["csv"], result["products"])
    write_json(paths["summary_json"], result["summary"])

    rel = {key: str(path.relative_to(ROOT)) for key, path in paths.items()}
    text = summary_text(result["summary"], rel)
    paths["summary_txt"].write_text(text + "\n", encoding="utf-8")

    # Stable "latest" copies for scripts and quick reading.
    latest = {
        "json": latest_dir / f"{store['key']}_products.json",
        "csv": latest_dir / f"{store['key']}_products.csv",
        "summary_json": latest_dir / f"{store['key']}_summary.json",
        "summary_txt": latest_dir / f"{store['key']}_summary.txt",
    }
    write_json(latest["json"], payload)
    write_csv(latest["csv"], result["products"])
    write_json(latest["summary_json"], result["summary"])
    latest["summary_txt"].write_text(text + "\n", encoding="utf-8")

    append_run_log(
        {
            "scanned_at": result["summary"]["scanned_at"],
            "store_key": store["key"],
            "store_name": store["name"],
            "store_id": store["store_id"],
            "total_rtc_products": result["summary"]["total_rtc_products"],
            "in_stock": result["summary"]["in_stock"],
            "low_stock": result["summary"]["low_stock"],
            "out_of_stock": result["summary"]["out_of_stock"],
            "stock_unknown": result["summary"]["stock_unknown"],
            "coverage": result["summary"]["coverage"],
            "snapshot_dir": str(snapshot_dir.relative_to(ROOT)),
        }
    )
    rel["latest_csv"] = str(latest["csv"].relative_to(ROOT))
    rel["latest_json"] = str(latest["json"].relative_to(ROOT))
    rel["latest_summary_txt"] = str(latest["summary_txt"].relative_to(ROOT))
    return rel


def cmd_scan(args: argparse.Namespace, client: XapiClient, store: dict[str, str]) -> int:
    deep = not args.quick
    include_tpnc: list[str] = []
    for tpnc in store.get("include_tpnc") or []:
        tpnc = str(tpnc)
        if re.fullmatch(r"\d{6,12}", tpnc) and tpnc not in include_tpnc:
            include_tpnc.append(tpnc)
    for chunk in args.include_tpnc or []:
        for tpnc in re.split(r"[\s,]+", chunk.strip()):
            if not tpnc:
                continue
            if not re.fullmatch(r"\d{6,12}", tpnc):
                raise ConfigError(f"--include-tpnc needs numeric product IDs (TPNC), got: {tpnc}")
            if tpnc not in include_tpnc:
                include_tpnc.append(tpnc)
    if args.quick:
        result = run_scan(client, store, build_tasks(deep=False), deep=False, include_tpnc=include_tpnc)
    else:
        result = run_category_scan_store(client, store, include_tpnc=include_tpnc)
    started = datetime.strptime(result["summary"]["scanned_at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    paths = save_scan(result, store, started, ROOT / "data" / "snapshots")
    print(summary_text(result["summary"], paths))
    print(f"Latest CSV: {paths['latest_csv']}")
    return 0


def describe_node(node: dict[str, Any], store: dict[str, str]) -> str:
    rtc = has_rtc(node)
    stock = (node.get("availability") or {}).get("status") or "UNKNOWN"
    quantity = (node.get("availability") or {}).get("quantity")
    price = (node.get("price") or {}).get("actual")
    unit_price = (node.get("price") or {}).get("unitPrice")
    unit_name = (node.get("price") or {}).get("unitOfMeasure") or ""
    tpnc = str(node.get("tpnc") or "")
    label = "REDUCED TO CLEAR" if rtc else "no Reduced to Clear label"
    qty = f", qty {quantity}" if quantity is not None else ""
    lines = [
        f"- {node.get('title')}",
        f"  TPNC {tpnc} | {label} | GBP {money(price)} | GBP {money(unit_price)}/{unit_name} | {stock}{qty}",
        f"  {node.get('superDepartmentName') or ''} > {node.get('departmentName') or ''} > {node.get('aisleName') or ''} > {node.get('shelfName') or ''}",
        f"  https://www.tesco.com/shop/en-GB/products/{tpnc}",
    ]
    for promo in rtc_promotions(node):
        start = str(promo.get("startDate") or "")[:10]
        end = str(promo.get("endDate") or "")[:10]
        lines.append(f"  Label: {promo.get('description')} | valid {uk_date(start)} to {uk_date(end)} | was GBP {money((promo.get('price') or {}).get('beforeDiscount'))}")
    return "\n".join(lines)


def cmd_check(args: argparse.Namespace, client: XapiClient, store: dict[str, str]) -> int:
    query = args.check.strip()
    if not query:
        raise ConfigError("--check needs a search phrase.")
    words = [w.lower() for w in re.findall(r"[a-z0-9]+", query.lower())]
    nodes: dict[str, dict[str, Any]] = {}
    inspected = 0
    requests_log: list[str] = []

    # Exact phrase, cheapest first. This puts low-priced clearance lines near the top.
    pages = max(1, args.pages)
    first_ops = [search_op(query, page, store["store_id"], offer_only=False) for page in range(1, pages + 1)]
    exact_total: Any = None
    for data in client.execute(first_ops):
        info, page_nodes = search_info(data)
        exact_total = info.get("total")
        inspected += len(page_nodes)
        for node in page_nodes:
            if node.get("tpnc"):
                nodes[str(node["tpnc"])] = node
    requests_log.append(f'"{query}" page(s) 1-{pages}: total {exact_total}')

    # For a multi-word phrase, also walk the first word so a product hidden
    # behind marketplace noise can still be found.
    if len(words) > 1:
        broad = words[0]
        data = client.execute([search_op(broad, 1, store["store_id"], offer_only=False)])[0]
        info, page_nodes = search_info(data)
        total = int(info.get("total") or 0)
        for node in page_nodes:
            if node.get("tpnc"):
                nodes[str(node["tpnc"])] = node
        inspected += len(page_nodes)
        pages_available = min((total + PAGE_SIZE - 1) // PAGE_SIZE, args.max_broad_pages)
        if pages_available > 1:
            more_ops = [search_op(broad, page, store["store_id"], offer_only=False) for page in range(2, pages_available + 1)]
            for result in client.execute(more_ops):
                _, more_nodes = search_info(result)
                inspected += len(more_nodes)
                for node in more_nodes:
                    if node.get("tpnc"):
                        nodes[str(node["tpnc"])] = node
        requests_log.append(f'"{broad}" page(s) 1-{pages_available}: total {total}')

    def title_of(node: dict[str, Any]) -> str:
        return str(node.get("title") or "").lower()

    exact_matches = [node for node in nodes.values() if all(word in title_of(node) for word in words)]
    any_word_matches = [node for node in nodes.values() if any(word in title_of(node) for word in words)]

    print(f"Check for '{query}' at {store['name']} (store {store['store_id']})")
    print(f"Inspected {len(nodes)} unique online products from {inspected} result rows.")
    for line in requests_log:
        print(f"  {line}")
    if exact_matches:
        print(f"\nFound {len(exact_matches)} product(s) with all words in the title:")
        for node in exact_matches[:12]:
            print(describe_node(node, store))
    else:
        print(f"\nNo product title containing all words {words} was found in those online results.")
        if any_word_matches:
            print(f"Nearest titles (contain at least one word): {len(any_word_matches)}. First 5:")
            for node in any_word_matches[:5]:
                print(f"  - {node.get('title')} | {has_rtc(node) and 'REDUCED TO CLEAR' or 'no RTC label'} | {(node.get('availability') or {}).get('status') or 'UNKNOWN'}")
        if args.pages == 3 and len(words) > 1:
            print("Tip: search the exact product ID with --product <TPNC> if the app shows one.")
    return 0


def cmd_product(args: argparse.Namespace, client: XapiClient, store: dict[str, str]) -> int:
    tpnc = str(args.product).strip()
    if not re.fullmatch(r"\d{6,12}", tpnc):
        raise ConfigError("--product needs a numeric Tesco product ID (TPNC).")
    data = client.execute([product_op(tpnc, store["store_id"])])[0]
    node = (data or {}).get("product") if isinstance(data, dict) else None
    if not isinstance(node, dict):
        print(f"Tesco returned no product for TPNC {tpnc} at store {store['store_id']}.")
        return 1
    print(f"Product check at {store['name']} (store {store['store_id']})")
    print(describe_node(node, store))
    others = [p for p in (node.get("promotions") or []) if RTC_TEXT not in str(p.get("description") or "").lower()]
    if others:
        print("Other promotions:")
        for promo in others:
            print(f"  - {promo.get('description')} (until {uk_date(str(promo.get('endDate') or '')[:10])})")
    return 0


def add_common_options(parser: argparse.ArgumentParser, suppress: bool = False) -> None:
    """Add options that work both before and after the subcommand."""
    def add(*args: Any, **kwargs: Any) -> None:
        if suppress:
            kwargs["default"] = argparse.SUPPRESS
        parser.add_argument(*args, **kwargs)

    add("--stores-file", default=str(ROOT / "stores.json"), help="Path to stores.json")
    add("--cache-dir", default=str(ROOT / ".cache" / "tesco"), help="Disk cache directory")
    add("--cache-ttl", type=int, default=3600, help="Cache lifetime in seconds (0 disables reads)")
    add("--refresh", action="store_true", help="Ignore cached responses and fetch fresh data")
    add("--min-interval", type=float, default=1.5, help="Minimum seconds between HTTP requests")
    add("--batch-size", type=int, default=3, help="GraphQL operations per HTTP request (keep small)")
    add("--max-retries", type=int, default=4, help="Retries when Tesco rate-limits")
    add("--timeout", type=float, default=45.0, help="HTTP timeout in seconds")
    add("--verbose", action="store_true", help="Print cache details")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Find Tesco UK products labelled 'Reduced to Clear' for one store.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "Examples:\n"
            "  python3 tesco_clearance.py scan\n"
            "  python3 tesco_clearance.py scan --store 2934 --store-name 'New Malden Extra'\n"
            "  python3 tesco_clearance.py check 'bluey placemat'\n"
            "  python3 tesco_clearance.py product 349847075\n"
        ),
    )
    add_common_options(parser)

    subs = parser.add_subparsers(dest="command", required=True)

    scan = subs.add_parser("scan", help="Scan the store and save CSV, JSON and a summary")
    add_common_options(scan, suppress=True)
    scan.add_argument("--store", help="Store key from stores.json or numeric Tesco store ID (bID)")
    scan.add_argument("--store-name", help="Display name for a numeric store")
    scan.add_argument("--quick", action="store_true", help="Legacy fast seed scan (not comprehensive)")
    scan.add_argument(
        "--include-tpnc",
        action="append",
        metavar="TPNC",
        help="Also check specific product IDs (comma-separated or repeated), e.g. from an app link",
    )
    scan.set_defaults(func=cmd_scan)

    scan_all = subs.add_parser("scan-all", help="Scan every online product and append a monthly price-history file")
    add_common_options(scan_all, suppress=True)
    scan_all.add_argument("--store", help="Store key from stores.json or numeric Tesco store ID (bID)")
    scan_all.add_argument("--store-name", help="Display name for a numeric store")
    scan_all.add_argument(
        "--include-tpnc",
        action="append",
        metavar="TPNC",
        help="Also check specific hidden product IDs (comma-separated or repeated)",
    )
    scan_all.set_defaults(func=cmd_scan_all)

    check = subs.add_parser("check", help="Check a search phrase for the label, price, validity and stock")
    add_common_options(check, suppress=True)
    check.add_argument("check", help="Search phrase, e.g. 'bluey placemat'")
    check.add_argument("--store", help="Store key or numeric store ID")
    check.add_argument("--store-name", help="Display name for a numeric store")
    check.add_argument("--pages", type=int, default=3, help="Exact-phrase pages to read, cheapest first")
    check.add_argument("--max-broad-pages", type=int, default=20, help="Cap when walking the first word")
    check.set_defaults(func=cmd_check)

    product = subs.add_parser("product", help="Check one product ID (TPNC) at the store")
    add_common_options(product, suppress=True)
    product.add_argument("product", help="Tesco product ID (TPNC), e.g. 349847075")
    product.add_argument("--store", help="Store key or numeric store ID")
    product.add_argument("--store-name", help="Display name for a numeric store")
    product.set_defaults(func=cmd_product)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        stores_data = load_stores(Path(args.stores_file))
        store = resolve_store(stores_data, args.store, args.store_name)
        api_key = os.environ.get("TESCO_API_KEY") or DEFAULT_API_KEY
        client = XapiClient(
            api_key=api_key,
            cache_dir=Path(args.cache_dir),
            cache_ttl=args.cache_ttl,
            refresh=args.refresh,
            min_interval=args.min_interval,
            batch_size=args.batch_size,
            timeout=args.timeout,
            max_retries=args.max_retries,
        )
        return int(args.func(args, client, store) or 0)
    except (ConfigError, XapiError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("\nStopped.", file=sys.stderr)
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
