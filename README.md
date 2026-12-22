# Tesco price history & Reduced to Clear finder

Read-only tool that builds a saved price history for every online product at one Tesco store, plus the **Reduced to Clear** list. It uses the public JSON gateway that tesco.com's own pages call, so it does not scrape HTML or need a login. A static browser page shows the latest clearance snapshot and the saved price history.

**Live page:** <https://dirtymangotini-byte.github.io/tesco-reduced-to-clear/>

## Browser page

Open [index.html](index.html) in a browser. It reads the compact files in [data/site](data/site) and needs no server, build step or login.

- **Two top-level entry points at the top of the page** (above the masthead hero, on phone and desktop):
  - **All products** opens the full store product list from the latest full-store scan, with search, category and stock filters, sorts (name, price low to high, price high to low, unit price low to high) and 100 products per page with a **Show more** button. Click any product for its saved price-history chart. The catalog is lazy-loaded from the monthly history file, so the initial page stays small. A lookup box finds any product by name, code or Tesco link in the saved price history, even when the product is not Reduced to Clear or not in the latest full-store list, and opens its chart. A name search uses every saved scan and shows up to 20 matches, with the closest name matches first.
  - **Price drops** opens a drops-only view: products whose price fell between the latest saved scan and the saved scan before it, biggest drop first, with the drop amount and percent shown. When no drop has been recorded yet, the view says so plainly. Each drop opens its saved price-history chart.
  - The **Reduced to Clear tracker** button returns to the clearance list, watchlist, snapshots and store price history. The chosen view is kept in the URL hash (`#all` or `#drops`).
- Choose any saved snapshot from the date selector.
- See new items, price drops, validity changes and removed items against the previous snapshot.
- Search, filter by category or stock, and sort by price, newest, **biggest % discount** against the was-price, **biggest cash amount off was-price**, or **biggest discount since the last price change** in saved snapshots. Items with no was-price or no recorded price drop go last with a clear note.
- Star items to keep a watchlist in this browser's local storage. Add a hidden product by product code or Tesco link. A hidden product needs its code in the scan (`--include-tpnc` or the store's `include_tpnc` list) before price and online stock can show.
- Use the **Add F&F Home Beige Boucle Ottoman Stool With Tray (349677120)** button in the watchlist to star the hidden ottoman in one click. It is not pre-filled, so local storage stays under Mango's control.
- Record an **in-store count** on any watched item. The count is saved in this browser's local storage and shown beside Tesco's online stock. Online stock is Tesco's hourly snapshot and can be wrong; an online “Out of stock” result is not final. For the ottoman, online says out of stock while Mango saw 3 on the shelf, so the page shows both values and the conflict.
- Each watchlist card shows the item's price, online stock, in-store count and changes since the previous snapshot (new, price change, stock change, validity change, removed).
- **Store price history** section: click any product name, a top price-drop/price-rise card, or a product in the full-store search to open its saved price chart. The chart shows only saved scans and states its first recorded date and scan count. Current price, lowest recorded price, highest recorded price, stock and the list of price changes use the same saved scans; no earlier prices are invented.
- Top price-drop and top price-rise lists compare the latest saved scan with the saved scan before it, using all saved full-store and Reduced to Clear scans.
- Search every product in the latest full-store scan by name, TPNC, category or brand. The full-store catalog is lazy-loaded from monthly history files, so the initial page stays small.
- The live page shows the latest clearance scan, with **2,402** items for New Malden Extra on 18 December 2026, 21:59 GMT, plus the saved price history for **37,203** products (first recorded 18 December 2026, 18:59 GMT). The clearance count is an all-listings scan count, not a guaranteed full catalogue.

### Extra tools on the page

- **Price drops over a time window.** The Price drops view lists every recorded drop from the small `drops.js` file, not only the top 20. It compares the latest saved price with the latest saved price at or before a chosen time: latest two saved scans, last 7 days, last 30 days, since the first saved scan, or since your last visit. You can filter drops by category and online in-stock only. When `drops.js` is missing, the page falls back to the manifest top 20 and offers a button to load every drop from the saved price history.
- **"Is this a good price?" flags.** The page marks a product as **Lowest saved price** when its current price is the lowest price in the saved scans and an earlier saved scan showed a higher price. Other products show how far they are under their saved high. Flags use saved scans only.
- **Scan health banner.** A line under the entry buttons gives the latest saved scan time. It warns when the newest saved scan is more than 36 hours old (the daily scan may have failed), and notes when you are viewing an older snapshot.
- **Since your last visit.** The browser remembers when you last opened the page. On your next visit the page says how many new saved scans were added, how many products dropped in price since then, and what changed for watched items. A button opens the drops view with the "Since your last visit" window.
- **Look up any saved product.** In All products, enter a product name, a product code (TPNC) or a Tesco product link from a product you see in store or on tesco.com. A name search reads the saved price history and lists up to 20 matching products (the closest name matches first), so it works for products that are not Reduced to Clear and for products that were only seen in older saved scans. A code or link looks up that one product. Each result shows the name, category, latest saved price, saved stock, whether the product is in the current Reduced to Clear list, and a button to open its price chart. Only the regular price seen in scans is saved; Clubcard and other member prices are not.
- **Share links.** "Share this snapshot", "Share these drops", "Share this view" (All products) and "Share this product" (price chart) show a read-only link with the chosen view, filters, time window, saved scan or product code in the page address. Opening the link restores that view.
- **Watchlist backup, share and import.** The watchlist has a backup code (starts `RTCW1.`) that holds starred items, in-store counts and store-trip ticks. Copy the code, make a share link (`?watch=...`), or paste a code or link to import. Import asks first, adds new items, and fills a missing in-store count or tick without overwriting your own counts.
- **Store trip mode.** "Start store trip" turns the watchlist into a tick-off list. Tick each item you find, see how many you have ticked and their total at the latest saved prices, and clear all ticks with one button. Ticks stay in this browser.
- **Group by aisle or shelf.** The Reduced to Clear list can group rows by aisle (top category) or by shelf (full category path) for a shorter walk round the store. Filters and sorts still apply inside each group.
- **Smaller first load.** All products loads only the latest full-store month at first. The drops view loads the small `drops.js` file instead of the full monthly history. Price checks for the Reduced to Clear list load in the background after the list appears, and wait on slow or data-saving connections until you open a price chart or a time window.

The page shows its limits next to the data. A new **all-listings** snapshot says **all-listings scan count** and explains that products hidden from every listing (that were never seen before), Marketplace items and in-store-only items are out of reach. Older snapshots keep the **best-effort** label. Online stock is Tesco's hourly snapshot and can be wrong. Price history is only as long as the saved scans: every chart says its first recorded date and saved scan count, and scans before the tracker started cannot be reconstructed.

To rebuild the page data after a manual scan:

```bash
python3 scripts/build_site_data.py
```

To serve it locally over HTTP (optional, but watchlist storage works best over HTTP):

```bash
python3 -m http.server 8000
# open http://localhost:8000/
```

The page is published on GitHub Pages at <https://dirtymangotini-byte.github.io/tesco-reduced-to-clear/>. See [Publish on GitHub Pages](#publish-on-github-pages).

## Latest result: New Malden Extra (RTC scan and full-store price history)

The workflow run on **18 December 2026** scanned **New Malden Extra, store 2934** with both scanners:

- **Reduced to Clear:** **2,402** products with a live `Reduced to Clear` promotion (scan 21:59 GMT). Stock: **1,505 in stock, 593 low stock, 28 out of stock, 276 unknown**. Snapshot: [products.csv](data/snapshots/new-malden-extra/2026-12-18_215907/products.csv) · [summary.txt](data/snapshots/new-malden-extra/2026-12-18_215907/summary.txt). Scope: all 14 non-Marketplace superdepartments in 3 sort orders, the `sale` and `clothing` searches in 3 sort orders, plus a bulk recheck of 2,373 previously known TPNCs (all still Reduced to Clear).
- **Full-store price history:** **36,413** products reached in **682 category pages** with **163 HTTP requests** (14 superdepartments, 22 lists in 3 sort orders, 1 split, 0 errors, 0 capped, coverage `all-products`; scan 22:05 GMT). Stock: **34,364 in stock, 1,058 low stock, 804 out of stock, 187 unknown**; **1,619** were Reduced to Clear at scan time. History file: [data/history/new-malden-extra/2026-12.json](data/history/new-malden-extra/2026-12.json), **8,219,043 bytes (8.2 MB)** for this first full-store scan. Site history file: [data/site/history/new-malden-extra/2026-12.js](data/site/history/new-malden-extra/2026-12.js), 8,395,356 bytes.
- **Saved history so far:** **6 scans** (5 Reduced to Clear snapshots from today plus 1 full-store scan), **37,203 products** with saved history, first recorded **18 December 2026, 18:59 GMT**. The top-drop and top-rise lists are empty today because no product changed price between adjacent saved scans; they fill as soon as a saved scan records a change.
- **Runtime:** the whole workflow run (RTC scan, full-store scan and site build) took about **15 minutes** (21:57–22:12 UTC) with polite pacing and some Tesco rate-limit waits, well inside the 60-minute job timeout. The full-store scan itself took about 8 minutes.
- The live page shows this snapshot, the history section and the searchable full-store catalog. Each daily run adds a new snapshot and history scan, and the page compares clearance snapshots with the previous one.

**This clearance count is an all-listings scan count, not a guarantee of every live clearance product.** Products hidden from every online listing that were never seen before, Marketplace items and in-store-only reductions remain out of reach. See [Limits](#limits).

### Bluey Placemat check

Mango's link `https://www.tesco.com/groceries/en-GB/products/349677120/` points to **F&F Home Beige Boucle Ottoman Stool With Tray**, TPNC **349677120**. At store 2934 it shows:

- `Reduced to Clear`, **£40.00** (was £65.00), valid **03/12/2026 to 04/12/2027** in the JSON data. The Tesco page says the offer runs until 03/12/2027.
- **Out of stock**, not for sale, and no category path.

It is **not** Bluey Placemat. It does not match £1.00, valid until 14/12/27, or In stock.

Mango saw **3 in stock** in the store while Tesco's online stock says out of stock. The page now lets Mango record an in-store count beside the online value. TPNC 349677120 is in the default `include_tpnc` list in [stores.json](stores.json) and in the daily workflow, so each new snapshot keeps its price, label and online stock.

No online **Bluey Placemat** was found for store 2934. A search for `bluey` returns 339 online products; none has both “bluey” and “placemat” in the title. A related item, **Bluey Christmas Advent Calendar** (TPNC 330748785), is `Reduced to Clear` at £13.00 and out of stock, but it is hidden from search; its direct product page works.

**Needed from Mango:** the correct app link or TPNC for the Bluey Placemat. The link sent is for the ottoman stool. If the app shows an in-store-only line, it may never appear on tesco.com.

## Run

Needs Python 3.11+ and no extra packages.

Scan the Reduced to Clear list (unchanged):

```bash
python3 tesco_clearance.py scan
```

Scan every online product for price history:

```bash
python3 tesco_clearance.py scan-all --refresh --batch-size 5 --min-interval 1.2 --store new-malden-extra --include-tpnc 330748785,349677120
```

`scan-all` walks the same non-Marketplace category tree in all 3 sort orders with `filterCriteria: [{"name": "productSource", "values": ["Ghs"]}]` (no `offers` filter). It uses the existing polite batching and pacing and keeps every product it reaches. It writes one compact monthly file per store, with no pruning:

- `data/history/<store>/<YYYY-MM>.json`: `scans` (date, kind, product count), `catalog` (TPNC to name, category, size, unit, brand) and `series` (TPNC to seen scan ranges and compact price/unit-price/stock change events). Every product's price, unit price and stock state for every saved scan can be reconstructed from these events.
- `data/history/<store>/summary.json`: latest scan counts, coverage and file size.

Size: prices and stock are stored as changes, and unchanged products add only to the seen range. The first full-store scan for 36,413 products wrote **8.2 MB** for the month (catalog entries plus initial events); later scans in the same month add only changed events and small seen ranges. A new month starts a new file, so no single file grows without bound. The repository keeps every month; nothing is pruned. The generated site history JS is 8.4 MB for this first month and is loaded lazily only when a history view or full-store search needs it.

`scripts/build_site_data.py` merges the repo monthly history with existing Reduced to Clear snapshots (also saved scans), then writes compact monthly site files `data/site/history/<store>/<YYYY-MM>.js` loaded only when needed, a small `data/site/history/<store>/drops.js` holding every drop and rise between the latest two saved scans per product, plus `history` metadata (including `drops_file`, `drops_count`, `rises_count`) and top drops/rises in the manifest. The Reduced to Clear snapshots stay in `data/snapshots/` and the existing page list is unchanged.

The first full-store scan took about 8 minutes with polite pacing (163 HTTP requests including Tesco rate-limit waits); the daily workflow runs `scan` then `scan-all` under the existing 60-minute job timeout and the first combined run took about 15 minutes. If a full-store scan ever cannot fit the runtime, `scan-all` can be run alone or split by category/day; the history builder merges scans in date order and needs no single run to cover every category.

The default scan walks every non-Marketplace superdepartment through Tesco's category tree with the server-side offers and `productSource: Ghs` filters (Tesco-sourced products, which excludes MarketplaceOnly rows). It reads each list to the end in **all three sort orders** (`price-ascending`, `price-descending`, `relevance`), splits any list that reports Tesco's 10,000 display cap into child categories, and pages capped leaf shelves until Tesco returns an empty page per sort (200 items per page). It also walks the `sale` and `clothing` searches in all three sort orders and bulk-rechecks up to 3,000 previously known product IDs (Tesco allows at most 10 aliases per bulk operation; the client batches 5 operations per request). It keeps products whose promotion text is `Reduced to Clear` and checks the store's `include_tpnc` list. It writes:

- `data/snapshots/new-malden-extra/<UTC timestamp>/products.csv`
- `data/snapshots/new-malden-extra/<UTC timestamp>/products.json`
- `data/snapshots/new-malden-extra/<UTC timestamp>/summary.txt` and `summary.json`
- `data/latest/new-malden-extra_products.csv` and `.json` (copies of the newest scan)
- `data/runs.jsonl` (one line per run, for tracking the count over time)

After a manual scan, rebuild the compact page data:

```bash
python3 scripts/build_site_data.py
```

Useful options:

```bash
python3 tesco_clearance.py scan --quick        # legacy fast seed scan; not comprehensive
python3 tesco_clearance.py scan --refresh      # ignore the disk cache
python3 tesco_clearance.py scan --batch-size 5 --min-interval 1.2
python3 tesco_clearance.py scan --include-tpnc 330748785,349677120
```

The all-listings scan takes roughly 15-25 minutes with polite batching (5 operations per request, at least 1.2 seconds between requests, 12-second back-off on rate limits). The daily workflow allows up to 60 minutes for the job. `--quick` keeps the old search-seed scan for a short local check; it is labelled best-effort.

`--include-tpnc` checks specific product IDs and adds them when they carry the label. Use it for products that have a direct link but do not appear in search. Repeat the flag or separate IDs with commas. New Malden Extra also has `include_tpnc` in [stores.json](stores.json) (`330748785`, `349677120`), so a plain `scan` checks both hidden items without the flag. The scan merges the store list with any CLI `--include-tpnc` values.

Responses are cached in `.cache/tesco/` for one hour by default. A daily run is always fresh. The client stops and backs off when Tesco rate-limits it.

### Check a phrase or one product

```bash
python3 tesco_clearance.py check "bluey placemat"
python3 tesco_clearance.py product 349677120
```

`check` prints the label, price, validity dates and stock for products whose title contains every word in the phrase. `product` checks one TPNC directly at the chosen store.

## Use another store

Edit [stores.json](stores.json) and add an entry:

```json
"leeds-extra": {
  "name": "Leeds Extra",
  "store_id": "1234",
  "address": "Example address"
}
```

Then run:

```bash
python3 tesco_clearance.py scan --store leeds-extra
```

Or pass the numeric Tesco store number (`bID`) directly:

```bash
python3 tesco_clearance.py scan --store 2934 --store-name "New Malden Extra"
```

The store number is Tesco's `bID`, for example `https://www.tesco.com/store-locator/uk/?bID=2934`. An invalid store number makes Tesco return a 404 location error, so a typo is visible. `TESCO_STORE` sets the default for `scripts/run_daily.sh`.

## Daily updates with GitHub Actions

[.github/workflows/daily-scan.yml](.github/workflows/daily-scan.yml) runs once a day at **06:17 UTC** and can be started by hand from the Actions tab (Run workflow). It:

1. Runs `python3 tesco_clearance.py scan --refresh --batch-size 5 --min-interval 1.2 --store new-malden-extra --include-tpnc 330748785,349677120` for the Reduced to Clear list.
2. Runs `python3 tesco_clearance.py scan-all --refresh --batch-size 5 --min-interval 1.2 --store new-malden-extra --include-tpnc 330748785,349677120` for full-store price history.
3. Runs `python3 scripts/build_site_data.py`.
4. Commits the new dated snapshot, monthly history, latest copies, `data/site/` page data and `data/runs.jsonl`.

Setup:

1. Push this folder to a GitHub repository (default branch `main`).
2. In the repository, go to Settings → Actions → General and allow workflow write permissions (Read and write permissions). The workflow also requests `contents: write`.
3. Optional: add a repository secret named `TESCO_API_KEY` if the public website key rotates. Without it, the script uses the built-in public key.
4. In the Actions tab, select **Daily Tesco clearance scan** and click **Run workflow** to test it now.

No local cron job is needed. **Current status:** the repository is at `dirtymangotini-byte/tesco-reduced-to-clear` on branch `main`. Workflow write permissions are enabled. The first manual run succeeded, committed a fresh snapshot and rebuilt the page data, so the daily workflow can now commit new snapshots on its own.

To compare two snapshots from the command line:

```bash
python3 - <<'PY'
import json, pathlib
files = sorted(pathlib.Path("data/snapshots/new-malden-extra").glob("*/products.json"))
older, newer = files[-2], files[-1]
a = {p["tpnc"]: p["name"] for p in json.loads(older.read_text())["products"]}
b = {p["tpnc"]: p["name"] for p in json.loads(newer.read_text())["products"]}
print("new:", [b[k] for k in sorted(b.keys() - a.keys())])
print("gone:", [a[k] for k in sorted(a.keys() - b.keys())])
PY
```

## Publish on GitHub Pages

**Live URL:** <https://dirtymangotini-byte.github.io/tesco-reduced-to-clear/>

The repository is public at <https://github.com/dirtymangotini-byte/tesco-reduced-to-clear>. Pages uses branch `main`, folder `/ (root)`, with HTTPS enforced. The included `.nojekyll` file stops Jekyll from processing the data. Each daily workflow commit updates the published page.

If the repository stays private and Pages is unavailable, Mango can open [index.html](index.html) directly from the folder, or run `python3 -m http.server 8000` in the project folder and open `http://localhost:8000/`. The watchlist is stored per browser and per address; it does not follow Mango between devices or addresses. Browsers may block local storage on `file://` pages.

## Output fields

CSV columns: `name`, `price_gbp`, `unit_price_gbp`, `unit_of_measure`, `was_price_gbp`, `valid_from`, `valid_until`, `valid_until_uk`, `stock_status`, `stock_quantity`, `in_stock`, `is_for_sale`, `stock_detail_status`, `category_path`, `product_link`, `tpnc`, `tpnb`, `brand`, `promotion_id`, `is_marketplace`.

- `stock_status` is Tesco's store answer: `IN_STOCK`, `LOW_STOCK`, `OUT_OF_STOCK` or `UNKNOWN`. `stock_quantity` is filled when Tesco returns a number.
- `UNKNOWN` often means not stocked at this store or temporarily unavailable. Rows with `is_for_sale = no` can still have a clearance label.
- `category_path` can be empty for hidden products that have no category data.
- Dates are UTC dates taken from the promotion. `valid_until_uk` is `DD/MM/YYYY`.
- Marketplace rows are left out of the main list because their stock is not store shelf stock. The JSON file records any that were skipped.

## What Tesco exposes (probe notes, 18 December 2026)

Full probe method and results: [logs/probe-evidence-comprehensive.md](logs/probe-evidence-comprehensive.md).

- **Store selection works on the JSON gateway.** `search(..., storeId: "2934")`, `category(..., storeId: "2934")` and `product(tpnc, storeId: "2934")` return availability for that store. A wrong store ID returns a 404 location error. `2934` is New Malden Extra.
- **The label is a promotion.** Products carry `promotions[].description = "Reduced to Clear"`, with `startDate`, `endDate`, `price.afterDiscount` and `price.beforeDiscount`. This gives the label, the price, the validity dates and the was-price.
- **The store category tree is available.** `taxonomy(storeId: "2934")` returns the full tree: **15 superdepartments, 188 departments, 1,485 aisles and 6,527 shelves**, each with a category ID. The root `categories` and `promotions` fields are permission-blocked; `promotion(id)` only works for a known promotion ID. There is no direct "all Reduced to Clear" promotion listing.
- **Category listings work with server-side filters.** `category(categoryId, storeId, page, count, sortBy, filterCriteria)` returns full products, and `count: 200` works. The working filter is `filterCriteria: [{name: "offers", values: ["true"]}]` (for example, `search("milk")` falls from 530 to 157 products). Adding `{name: "productSource", values: ["Ghs"]}` keeps Tesco-sourced products and drops MarketplaceOnly rows (the Home & Furniture root falls from a capped 10,000 to 430 offers). The older `appliedFacetArgs` shape had no effect in probes; `offers` only recognises the value `"true"`.
- **The 10,000 total is a display cap, not a resolution wall.** `info.total` stops at 10,000, but pages beyond 50 still return new products. A capped Marketplace poster shelf still returned new TPNCs at page 180 and returned empty pages after roughly 36,000 rows. The scanner splits a list reporting 10,000 into children when children exist, and pages a capped leaf shelf until Tesco returns an empty page (safety limit 300 pages).
- **Sort orders return different subsets.** A category or search total is not stable across sort orders. For the Clothing & Accessories root with offers+Ghs (total 1,094), one sort returned 1,084–1,087 RTC rows and the union of the three sorts returned 1,720 RTC rows. The `sale` search (1,039 matches per sort) returned 1,037 RTC rows per sort and 1,482 RTC rows across the three sorts. The scanner therefore walks every list in all three sort orders.
- **Bulk product lookups work up to 10 aliases.** One GraphQL operation with 10 aliased `product(tpnc, storeId)` fields returns all 10 products; 20 aliases fails with `Max alias count exceeded`. Grouping 10 aliases per operation lets a run recheck previously known TPNCs in bulk.
- **Some live RTC products disappear from listings.** 825 items in the 18:16 local snapshot were absent from a single category pass at 20:31, yet direct product checks showed examples still live, in stock and Reduced to Clear with the same category path. Different sort orders and the search supplement recovered some of them; the snapshot carry-forward recheck recovers the rest of the previously known IDs.
- **Structured filtering on `search` is limited.** `facet: "offers:true"`, `facet: "brands:Arla"` and a category ID work alone, but joining filters with `|`, `||`, `,`, `;` or `&` did not combine them reliably. `filterCriteria` is the reliable multi-filter path.
- **Web HTML and sitemaps were blocked from this sandbox.** `www.tesco.com/robots.txt`, `/sitemap.xml`, `/groceries/sitemap.xml`, `/shop/sitemap.xml`, `/groceries/en-GB/shop` and `/shop/en-GB/browse` returned HTTP 403 Access Denied. No product feed or store-specific sitemap was available to test.
- **GraphQL introspection is disabled**, so fields were discovered by trial and captured public queries.
- **Some RTC products are hidden from search and categories.** TPNC 349677120 (ottoman stool) and 330748785 (Bluey Christmas Advent Calendar) have live product pages with the label, but no search or category presence. They have `isForSale = false`, status `TemporaryUnavailable`, and sometimes no category path. They remain reachable only through `--include-tpnc` / `stores.json`.
- **Marketplace is excluded by policy.** Marketplace stock is not store shelf stock, so the tracker skips the Marketplace superdepartment and any Marketplace rows. The all-listings scan records `excluded_superdepartments: ["Marketplace"]` and still counts those rows separately when it sees them.

## Limits

- **Price history starts when a scan was saved.** Each chart states its first recorded date and the number of saved scans. Earlier RTC snapshots count as saved scans for the products in them; the full-store scan adds every product it reaches. No earlier prices are invented.
- **Full-store coverage still has the same online limits.** A product hidden from every listing, Marketplace-only, or in-store-only can be missing from the full-store scan. Tesco has no separate pack-size field on the product API, so `size` is Tesco's `unitOfMeasure` text (for example `500g`, `1l`, `each`).
- **Movers compare only the latest two saved scans** that contain a product. A product seen in only one saved scan has no mover entry, and a product missing from the latest scan is not listed as a mover.
- **Price-check flags and time windows use saved scans only.** A product whose saved scans all show the same price has no "Lowest saved price" flag. A time window that starts before the first saved scan covers all saved scans, and the page says so. Share links and backup codes hold only what is in the link or code; the page does not send watchlist data anywhere.
- Only products Tesco shows **online for that store**. In-store shelf reductions that never reach tesco.com cannot be seen, and the app can show lines that tesco.com does not.
- Online stock is Tesco's hourly snapshot and can be wrong, not a guarantee of what is on the shelf now. An online "Out of stock" result is not final. The scan time is saved with every result. In-store counts are typed by Mango and kept only in this browser's local storage; they are not sent to Tesco or GitHub.
- A current scan is an **expanded all-listings scan**, not a guarantee of every live clearance product. Every non-Marketplace superdepartment is walked in all 3 sort orders (or split into children until every list is read to the end), the sale/clothing searches are walked in all 3 sort orders, and up to 3,000 known TPNCs are rechecked. The summary states `coverage: expanded` only when every category list and supplementary search reaches its end with no errors. `coverage_note`, `category_coverage` and `search_supplement_queries` record what was walked, split, capped or excluded.
- **Marketplace is excluded.** Marketplace listings are not store shelf stock and are left out of the main list; the summary records how many Marketplace RTC rows were seen and skipped.
- **Hidden/unlisted products cannot be fully enumerated.** A product can stay live with a Reduced to Clear promotion while absent from category listings and search: for example TPNC 349837542 and 349806274 were live and in stock but returned 0 by TPNC search and were missing from their category shelf. The bulk recheck recovers those already in saved snapshots, and `--include-tpnc`/`product` checks known IDs, but a hidden product never seen before cannot be discovered from listings.
- **Older snapshots are best-effort.** Snapshots made before the all-listings scanner used search seeds and capped pages. Their `coverage` is `partial` and the page labels them best-effort.
- The live sale list can shift between requests, so a scan is a point-in-time snapshot and the count can change between runs. Products with no offer may move in or out of the offers-filtered lists.
- The `x-apikey` is Tesco's public website key. It can rotate. If Tesco returns `403 Invalid Client`, set `TESCO_API_KEY` to the current key from the site's network requests.
- This is unofficial and read-only. Keep the delay polite, do not run it in a tight loop, and check Tesco's terms before regular use.
