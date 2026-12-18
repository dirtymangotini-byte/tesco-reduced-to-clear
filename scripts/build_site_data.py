#!/usr/bin/env python3
"""Build compact web data and a manifest from the dated scan snapshots."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
SNAPSHOT_ROOT = ROOT / "data" / "snapshots"
SITE_ROOT = ROOT / "data" / "site"
MANIFEST_JSON = SITE_ROOT / "manifest.json"
MANIFEST_JS = SITE_ROOT / "manifest.js"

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
