#!/usr/bin/env python3
"""Build compact web data and a manifest from the dated scan snapshots."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
SNAPSHOT_ROOT = ROOT / "data" / "snapshots"
HISTORY_ROOT = ROOT / "data" / "history"
SITE_ROOT = ROOT / "data" / "site"
SITE_HISTORY_ROOT = SITE_ROOT / "history"
MANIFEST_JSON = SITE_ROOT / "manifest.json"
MANIFEST_JS = SITE_ROOT / "manifest.js"
STOCK_CODES = ["IN_STOCK", "LOW_STOCK", "OUT_OF_STOCK", "UNKNOWN"]
STOCK_CODE_INDEX = {name: index for index, name in enumerate(STOCK_CODES)}
MOVER_LIMIT = 20

PRODUCT_FIELDS = [
    "tpnc",
    "name",
    "brand",
    "price",
    "unit_price",
    "unit_of_measure",
    "was_price",
    "valid_from",
    "valid_until",
    "valid_until_uk",
    "stock_status",
    "stock_quantity",
    "is_for_sale",
    "stock_detail_status",
    "category_path",
    "product_link",
]

SUMMARY_FIELDS = [
    "store",
    "scanned_at",
    "scanned_at_uk",
    "finished_at",
    "total_rtc_products",
    "in_stock",
    "low_stock",
    "out_of_stock",
    "stock_unknown",
    "marketplace_rtc_skipped",
    "search_seeds",
    "seeds_complete",
    "seeds_capped",
    "pages_scanned",
    "http_requests",
    "coverage",
    "coverage_note",
    "mode",
    "scan_method",
    "taxonomy_roots_total",
    "taxonomy_roots_walked",
    "excluded_superdepartments",
    "categories_walked",
    "categories_split",
    "categories_capped",
    "categories_errors",
    "category_pages_scanned",
    "category_rows_inspected",
    "category_coverage_complete",
    "search_supplement_pages_scanned",
    "search_supplement_complete",
    "carried_forward_checked",
    "carried_forward_rtc",
    "top_categories",
    "included_tpnc_requested",
    "included_tpnc_rtc",
    "included_tpnc",
]


def iso_z(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def compact_snapshot(payload: dict[str, Any]) -> dict[str, Any]:
    summary = payload.get("summary") or {}
    compact_summary = {key: summary.get(key) for key in SUMMARY_FIELDS if key in summary}
    compact_products = [
        {key: row.get(key) for key in PRODUCT_FIELDS if key in row}
        for row in (payload.get("products") or [])
    ]
    return {
        "store": payload.get("store") or compact_summary.get("store"),
        "scanned_at": payload.get("scanned_at") or compact_summary.get("scanned_at"),
        "scanned_at_uk": payload.get("scanned_at_uk") or compact_summary.get("scanned_at_uk"),
        "summary": compact_summary,
        "products": compact_products,
    }


def number_or_none(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


def annotate_price_changes(entries: list[dict[str, Any]]) -> None:
    """Add the last recorded price change to each product in each snapshot."""
    entries.sort(key=lambda entry: (entry["compact"].get("scanned_at") or "", entry["snapshot_id"]))
    last_price: dict[str, float] = {}
    for entry in entries:
        compact = entry["compact"]
        scanned_at = compact.get("scanned_at") or ""
        for product in compact.get("products") or []:
            tpnc = str(product.get("tpnc") or "")
            price = number_or_none(product.get("price"))
            if not tpnc or price is None:
                continue
            previous = last_price.get(tpnc)
            if previous is not None and abs(price - previous) > 0.004:
                product["last_price_change_from"] = previous
                product["last_price_change_to"] = price
                product["last_price_change_amount"] = round(previous - price, 2)
                product["last_price_change_at"] = scanned_at
            last_price[tpnc] = price


def stock_code(value: Any) -> int:
    return STOCK_CODE_INDEX.get(str(value or "UNKNOWN").upper(), 3)


def expand_ranges(ranges: Any) -> list[int]:
    out: list[int] = []
    if not isinstance(ranges, list):
        return out
    for item in ranges:
        if isinstance(item, int):
            out.append(item)
        elif isinstance(item, list) and len(item) == 2:
            try:
                start, end = int(item[0]), int(item[1])
            except (TypeError, ValueError):
                continue
            out.extend(range(start, end + 1))
    return sorted(set(out))


def compress_ranges(indices: list[int]) -> list[list[int]]:
    ranges: list[list[int]] = []
    for index in sorted(set(indices)):
        if ranges and ranges[-1][1] == index - 1:
            ranges[-1][1] = index
        else:
            ranges.append([index, index])
    return ranges


def meta_list(meta: Any) -> list[str]:
    if isinstance(meta, list):
        values = [str(item or "") for item in meta[:5]]
    elif isinstance(meta, dict):
        values = [str(meta.get(key) or "") for key in ("name", "category_path", "size", "unit_of_measure", "brand")]
    else:
        values = []
    while len(values) < 5:
        values.append("")
    return values


def build_store_history(store_key: str, store_meta: dict[str, str]) -> dict[str, Any]:
    """Merge full-store monthly history with saved RTC snapshots for the site.

    Only saved scans are used. Repo monthly files keep compact catalog + event
    arrays; this function expands them and writes compact monthly site files.
    """
    scans: dict[str, dict[str, Any]] = {}
    points: dict[str, dict[str, dict[str, Any]]] = {}
    meta_by_tpnc: dict[str, tuple[str, list[str]]] = {}
    latest_at: dict[str, str] = {}

    def add_scan(key: str, scan: dict[str, Any]) -> None:
        scans.setdefault(key, scan)

    def add_point(tpnc: str, scan_key: str, at: str, price: Any, unit_price: Any, stock_status: Any, stock_qty: Any, meta: list[str] | None) -> None:
        if not tpnc:
            return
        if meta and any(meta):
            current = meta_by_tpnc.get(tpnc)
            if current is None or at >= current[0]:
                meta_by_tpnc[tpnc] = (at, meta)
        points.setdefault(tpnc, {})[scan_key] = {
            "scan_key": scan_key,
            "at": at,
            "price": number_or_none(price),
            "unit_price": number_or_none(unit_price),
            "stock_status": str(stock_status or "UNKNOWN").upper(),
            "stock_qty": stock_qty if isinstance(stock_qty, (int, float)) else None,
        }

    # 1. Full-store monthly history files.
    history_dir = HISTORY_ROOT / store_key
    if history_dir.exists():
        for month_path in sorted(history_dir.glob("*.json")):
            if month_path.name == "summary.json":
                continue
            try:
                data = json.loads(month_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                print(f"Skip history {month_path}: {exc}")
                continue
            month_scans = data.get("scans") or []
            month_catalog = data.get("catalog") or {}
            catalog_meta = {str(tpnc): meta_list(meta) for tpnc, meta in month_catalog.items()}
            key_by_index: dict[int, str] = {}
            for idx, scan in enumerate(month_scans):
                if not isinstance(scan, dict):
                    continue
                scan_id = str(scan.get("id") or f"{month_path.stem}-{idx + 1}")
                key = f"store:{scan_id}"
                at = str(scan.get("at") or "")
                key_by_index[idx] = key
                add_scan(
                    key,
                    {
                        "key": key,
                        "id": scan_id,
                        "at": at,
                        "at_uk": str(scan.get("at_uk") or ""),
                        "kind": "store_all",
                        "product_count": scan.get("product_count"),
                        "month": month_path.stem,
                    },
                )
            series_map = data.get("series") or {}
            for tpnc, series in series_map.items():
                tpnc = str(tpnc)
                if not isinstance(series, dict):
                    continue
                seen_indices = expand_ranges(series.get("seen"))
                events = sorted(
                    [event for event in (series.get("events") or []) if isinstance(event, list) and event],
                    key=lambda event: int(event[0]),
                )
                event_pos = 0
                state: list[Any] = [None, None, 3, None]
                for idx in seen_indices:
                    if idx not in key_by_index:
                        continue
                    while event_pos < len(events) and int(events[event_pos][0]) <= idx:
                        event = events[event_pos]
                        state = [
                            number_or_none(event[1]) if len(event) > 1 else None,
                            number_or_none(event[2]) if len(event) > 2 else None,
                            int(event[3]) if len(event) > 3 and isinstance(event[3], (int, float)) else 3,
                            event[4] if len(event) > 4 else None,
                        ]
                        event_pos += 1
                    scan = scans[key_by_index[idx]]
                    stock_status = STOCK_CODES[state[2]] if 0 <= int(state[2]) < len(STOCK_CODES) else "UNKNOWN"
                    add_point(tpnc, key_by_index[idx], scan["at"], state[0], state[1], stock_status, state[3], catalog_meta.get(tpnc))

    # 2. Existing RTC snapshots are also saved scans; use them as earlier points.
    snapshot_dir_root = SNAPSHOT_ROOT / store_key
    if snapshot_dir_root.exists():
        for snapshot_dir in sorted(snapshot_dir_root.glob("*")):
            payload_path = snapshot_dir / "products.json"
            if not payload_path.is_file():
                continue
            try:
                payload = json.loads(payload_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            at = str(payload.get("scanned_at") or (payload.get("summary") or {}).get("scanned_at") or "")
            snapshot_id = snapshot_dir.name
            key = f"rtc:{snapshot_id}"
            rows = payload.get("products") or []
            add_scan(
                key,
                {
                    "key": key,
                    "id": snapshot_id,
                    "at": at,
                    "at_uk": str(payload.get("scanned_at_uk") or (payload.get("summary") or {}).get("scanned_at_uk") or ""),
                    "kind": "rtc_snapshot",
                    "product_count": len(rows),
                    "month": at[:7] or snapshot_id[:7],
                },
            )
            for row in rows:
                if not isinstance(row, dict) or row.get("is_marketplace"):
                    continue
                tpnc = str(row.get("tpnc") or "")
                if not tpnc:
                    continue
                unit_name = str(row.get("unit_of_measure") or "")
                meta = [
                    str(row.get("name") or ""),
                    str(row.get("category_path") or ""),
                    unit_name,
                    unit_name,
                    str(row.get("brand") or ""),
                ]
                add_point(tpnc, key, at, row.get("price"), row.get("unit_price"), row.get("stock_status"), row.get("stock_quantity"), meta)

    ordered_scans = sorted(scans.values(), key=lambda scan: (scan.get("at") or "", scan.get("key") or ""))
    scan_order = {scan["key"]: index for index, scan in enumerate(ordered_scans)}

    series_sorted: dict[str, list[dict[str, Any]]] = {}
    for tpnc, by_scan in points.items():
        items = sorted(by_scan.values(), key=lambda point: scan_order.get(point["scan_key"], 0))
        # Drop duplicate points for the same scan (if any).
        deduped: list[dict[str, Any]] = []
        last_key = None
        for point in items:
            if point["scan_key"] == last_key:
                continue
            last_key = point["scan_key"]
            deduped.append(point)
        if deduped:
            series_sorted[tpnc] = deduped

    def mover_record(tpnc: str, previous: dict[str, Any], latest: dict[str, Any]) -> dict[str, Any] | None:
        old_price = number_or_none(previous.get("price"))
        new_price = number_or_none(latest.get("price"))
        if old_price is None or new_price is None or old_price <= 0:
            return None
        delta = round(new_price - old_price, 2)
        if abs(delta) <= 0.004:
            return None
        meta = meta_by_tpnc.get(tpnc, ("", ["", "", "", "", ""]))[1]
        previous_at = scans[previous["scan_key"]]["at"] if previous["scan_key"] in scans else ""
        latest_at_value = scans[latest["scan_key"]]["at"] if latest["scan_key"] in scans else ""
        return {
            "tpnc": tpnc,
            "name": meta[0] or f"TPNC {tpnc}",
            "category_path": meta[1],
            "size": meta[2],
            "unit_of_measure": meta[3] or meta[2],
            "brand": meta[4],
            "from_price": round(old_price, 2),
            "to_price": round(new_price, 2),
            "change": delta,
            "percent": round((delta / old_price) * 100, 1),
            "from_at": previous_at,
            "to_at": latest_at_value,
            "current_price": round(new_price, 2),
            "stock_status": str(latest.get("stock_status") or "UNKNOWN"),
            "scan_count": len(series_sorted[tpnc]),
        }

    drops: list[dict[str, Any]] = []
    rises: list[dict[str, Any]] = []
    for tpnc, items in series_sorted.items():
        if len(items) < 2:
            continue
        record = mover_record(tpnc, items[-2], items[-1])
        if not record:
            continue
        if record["change"] < 0:
            drops.append(record)
        else:
            rises.append(record)
    drops.sort(key=lambda row: (row["change"], row["tpnc"]))
    rises.sort(key=lambda row: (-row["change"], row["tpnc"]))

    months = sorted({scan.get("month") or (scan.get("at") or "")[:7] for scan in ordered_scans if scan.get("month")})
    month_meta: list[dict[str, Any]] = []
    for month in months:
        month_scans = [scan for scan in ordered_scans if (scan.get("month") or "") == month]
        if not month_scans:
            continue
        index_by_key = {scan["key"]: idx for idx, scan in enumerate(month_scans)}
        month_catalog: dict[str, list[str]] = {}
        month_series: dict[str, dict[str, Any]] = {}
        for tpnc, items in series_sorted.items():
            month_points = [
                (index_by_key[point["scan_key"]], point)
                for point in items
                if point["scan_key"] in index_by_key
            ]
            if not month_points:
                continue
            month_points.sort(key=lambda pair: pair[0])
            month_catalog[tpnc] = meta_by_tpnc.get(tpnc, ("", ["", "", "", "", ""]))[1]
            seen_indices = [idx for idx, _ in month_points]
            events: list[list[Any]] = []
            for idx, point in month_points:
                state = [
                    point.get("price"),
                    point.get("unit_price"),
                    stock_code(point.get("stock_status")),
                    point.get("stock_qty"),
                ]
                if events:
                    prev = events[-1]
                    unchanged = True
                    for pos in range(4):
                        old_v = prev[pos + 1] if len(prev) > pos + 1 else None
                        new_v = state[pos]
                        if isinstance(old_v, (int, float)) and isinstance(new_v, (int, float)):
                            if abs(float(old_v) - float(new_v)) > 0.004:
                                unchanged = False
                                break
                        elif old_v != new_v:
                            unchanged = False
                            break
                    if unchanged:
                        continue
                events.append([idx, state[0], state[1], state[2], state[3]])
            month_series[tpnc] = {"seen": compress_ranges(seen_indices), "events": events}
        site_month = {
            "month": month,
            "store": store_meta,
            "scans": [
                {
                    "id": scan["id"],
                    "at": scan["at"],
                    "at_uk": scan.get("at_uk") or "",
                    "kind": scan["kind"],
                    "product_count": scan.get("product_count"),
                }
                for scan in month_scans
            ],
            "catalog": month_catalog,
            "series": month_series,
        }
        out_dir = SITE_HISTORY_ROOT / store_key
        out_dir.mkdir(parents=True, exist_ok=True)
        out_js = out_dir / f"{month}.js"
        compact_json = json.dumps(site_month, ensure_ascii=False, separators=(",", ":"))
        out_js.write_text(
            "window.TESCO_TRACKER_HISTORY = window.TESCO_TRACKER_HISTORY || {};\n"
            f"window.TESCO_TRACKER_HISTORY[{json.dumps(store_key)}] = window.TESCO_TRACKER_HISTORY[{json.dumps(store_key)}] || {{}};\n"
            f"window.TESCO_TRACKER_HISTORY[{json.dumps(store_key)}][{json.dumps(month)}] = {compact_json};\n",
            encoding="utf-8",
        )
        month_meta.append(
            {
                "id": month,
                "script": f"data/site/history/{store_key}/{month}.js",
                "scan_count": len(month_scans),
                "first_recorded_at": month_scans[0].get("at") or "",
                "latest_recorded_at": month_scans[-1].get("at") or "",
                "bytes": out_js.stat().st_size,
            }
        )

    # Small drops file: every price drop between the latest two saved scans per
    # product, so the drops view does not need the full monthly history file.
    drops_out_dir = SITE_HISTORY_ROOT / store_key
    drops_out_dir.mkdir(parents=True, exist_ok=True)
    drops_js = drops_out_dir / "drops.js"
    drops_payload = {
        "latest_recorded_at": ordered_scans[-1].get("at") if ordered_scans else "",
        "drops": drops,
        "drops_count": len(drops),
        "rises_count": len(rises),
    }
    compact_drops = json.dumps(drops_payload, ensure_ascii=False, separators=(",", ":"))
    drops_js.write_text(
        "window.TESCO_TRACKER_DROPS = window.TESCO_TRACKER_DROPS || {};\n"
        f"window.TESCO_TRACKER_DROPS[{json.dumps(store_key)}] = {compact_drops};\n",
        encoding="utf-8",
    )
    drops_script = f"data/site/history/{store_key}/drops.js"

    full_scans = [scan for scan in ordered_scans if scan.get("kind") == "store_all"]
    rtc_scans = [scan for scan in ordered_scans if scan.get("kind") == "rtc_snapshot"]
    latest_full = full_scans[-1] if full_scans else None
    return {
        "months": month_meta,
        "scan_count": len(ordered_scans),
        "full_scan_count": len(full_scans),
        "rtc_scan_count": len(rtc_scans),
        "first_recorded_at": ordered_scans[0].get("at") if ordered_scans else "",
        "latest_recorded_at": ordered_scans[-1].get("at") if ordered_scans else "",
        "product_count": len(series_sorted),
        "latest_full_scan": (
            {
                "id": latest_full.get("id"),
                "at": latest_full.get("at"),
                "product_count": latest_full.get("product_count"),
                "month": latest_full.get("month"),
            }
            if latest_full
            else None
        ),
        "top_drops": drops[:MOVER_LIMIT],
        "top_rises": rises[:MOVER_LIMIT],
        "drops_file": drops_script,
        "drops_count": len(drops),
        "rises_count": len(rises),
    }


def main() -> int:
    store_config: dict[str, Any] = {}
    stores_path = ROOT / "stores.json"
    if stores_path.exists():
        store_config = json.loads(stores_path.read_text(encoding="utf-8"))

    site_snapshots_root = SITE_ROOT / "snapshots"
    site_snapshots_root.mkdir(parents=True, exist_ok=True)

    stores: dict[str, dict[str, Any]] = {}
    seen_keys: set[str] = set()
    entries: list[dict[str, Any]] = []

    snapshot_dirs = sorted(SNAPSHOT_ROOT.glob("*/*")) if SNAPSHOT_ROOT.exists() else []
    for snapshot_dir in snapshot_dirs:
        payload_path = snapshot_dir / "products.json"
        if not payload_path.is_file():
            continue
        try:
            payload = json.loads(payload_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            print(f"Skip {payload_path}: {exc}")
            continue

        compact = compact_snapshot(payload)
        store = compact.get("store") or {}
        store_key = str(store.get("key") or snapshot_dir.parent.name)
        snapshot_id = snapshot_dir.name
        key = f"{store_key}/{snapshot_id}"
        if key in seen_keys:
            continue
        seen_keys.add(key)

        if store_key not in stores:
            config = (store_config.get("stores") or {}).get(store_key) or {}
            stores[store_key] = {
                "key": store_key,
                "name": config.get("name") or store.get("name") or store_key,
                "store_id": str(config.get("store_id") or store.get("store_id") or ""),
                "address": config.get("address") or store.get("address") or "",
                "snapshots": [],
            }

        entries.append(
            {
                "compact": compact,
                "store_key": store_key,
                "snapshot_id": snapshot_id,
                "key": key,
            }
        )

    by_store: dict[str, list[dict[str, Any]]] = {}
    for entry in entries:
        by_store.setdefault(entry["store_key"], []).append(entry)

    ordered_entries: list[dict[str, Any]] = []
    for store_key in stores:
        store_entries = by_store.get(store_key, [])
        annotate_price_changes(store_entries)
        ordered_entries.extend(store_entries)

    for entry in ordered_entries:
        compact = entry["compact"]
        store_key = entry["store_key"]
        snapshot_id = entry["snapshot_id"]
        key = entry["key"]
        out_dir = site_snapshots_root / store_key
        out_dir.mkdir(parents=True, exist_ok=True)
        out_json = out_dir / f"{snapshot_id}.json"
        out_js = out_dir / f"{snapshot_id}.js"

        compact_json = json.dumps(compact, ensure_ascii=False, separators=(",", ":"))
        out_json.write_text(compact_json + "\n", encoding="utf-8")
        out_js.write_text(
            "window.TESCO_TRACKER_SNAPSHOTS = window.TESCO_TRACKER_SNAPSHOTS || {};\n"
            f"window.TESCO_TRACKER_SNAPSHOTS[{json.dumps(key)}] = {compact_json};\n",
            encoding="utf-8",
        )

        summary = compact.get("summary") or {}
        stores[store_key]["snapshots"].append(
            {
                "id": snapshot_id,
                "key": key,
                "scanned_at": compact.get("scanned_at") or summary.get("scanned_at") or "",
                "scanned_at_uk": compact.get("scanned_at_uk") or summary.get("scanned_at_uk") or "",
                "total_rtc_products": summary.get("total_rtc_products", len(compact.get("products") or [])),
                "in_stock": summary.get("in_stock", 0),
                "low_stock": summary.get("low_stock", 0),
                "out_of_stock": summary.get("out_of_stock", 0),
                "stock_unknown": summary.get("stock_unknown", 0),
                "coverage": summary.get("coverage", "partial"),
                "script": f"data/site/snapshots/{store_key}/{snapshot_id}.js",
                "json": f"data/site/snapshots/{store_key}/{snapshot_id}.json",
                "source": f"data/snapshots/{store_key}/{snapshot_id}/products.json",
            }
        )

    for store in stores.values():
        store["snapshots"].sort(key=lambda item: (item.get("scanned_at") or "", item.get("id") or ""))

    if not stores:
        for store_key, config in (store_config.get("stores") or {}).items():
            stores[store_key] = {
                "key": store_key,
                "name": config.get("name") or store_key,
                "store_id": str(config.get("store_id") or ""),
                "address": config.get("address") or "",
                "snapshots": [],
            }

    # Build merged price history for every store that has history or RTC snapshots.
    history_store_keys = set(stores)
    if HISTORY_ROOT.exists():
        history_store_keys.update(path.name for path in HISTORY_ROOT.iterdir() if path.is_dir())
    if SNAPSHOT_ROOT.exists():
        history_store_keys.update(path.name for path in SNAPSHOT_ROOT.iterdir() if path.is_dir())
    for store_key in sorted(history_store_keys):
        store = stores.get(store_key)
        if not store:
            config = (store_config.get("stores") or {}).get(store_key) or {}
            store = {
                "key": store_key,
                "name": config.get("name") or store_key,
                "store_id": str(config.get("store_id") or ""),
                "address": config.get("address") or "",
                "snapshots": [],
            }
            stores[store_key] = store
        store_meta = {
            "key": store_key,
            "name": str(store.get("name") or store_key),
            "store_id": str(store.get("store_id") or ""),
            "address": str(store.get("address") or ""),
        }
        try:
            store["history"] = build_store_history(store_key, store_meta)
        except Exception as exc:  # noqa: BLE001 - keep page build alive if history is bad
            print(f"History build warning for {store_key}: {exc}")
            store["history"] = {
                "months": [], "scan_count": 0, "full_scan_count": 0, "rtc_scan_count": 0,
                "product_count": 0, "first_recorded_at": "", "latest_recorded_at": "",
                "latest_full_scan": None, "top_drops": [], "top_rises": [],
                "drops_file": "", "drops_count": 0, "rises_count": 0,
            }

    default_store = store_config.get("default_store")
    if default_store not in stores:
        default_store = next(iter(stores), "")

    manifest = {
        "generated_at": iso_z(datetime.now(timezone.utc)),
        "default_store": default_store,
        "stores": stores,
    }
    manifest_json = json.dumps(manifest, ensure_ascii=False, indent=2)
    MANIFEST_JSON.write_text(manifest_json + "\n", encoding="utf-8")
    MANIFEST_JS.write_text(
        "window.TESCO_TRACKER_MANIFEST = " + json.dumps(manifest, ensure_ascii=False) + ";\n",
        encoding="utf-8",
    )

    total_snapshots = sum(len(store["snapshots"]) for store in stores.values())
    print(f"Built site data for {len(stores)} store(s), {total_snapshots} snapshot(s).")
    print(f"Manifest: {MANIFEST_JSON.relative_to(ROOT)}")
    for store_key, store in stores.items():
        if store["snapshots"]:
            latest = store["snapshots"][-1]
            print(f"  {store_key}: {len(store['snapshots'])} snapshots; latest {latest['id']} ({latest['total_rtc_products']} items)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
