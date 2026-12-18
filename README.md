# Tesco Reduced to Clear finder

Read-only tool that finds Tesco UK products labelled **Reduced to Clear** for one store. It uses the public JSON gateway that tesco.com's own pages call, so it does not scrape HTML or need a login. A static browser page shows the saved snapshots.

## Browser page

Open [index.html](index.html) in a browser. It reads the compact files in [data/site](data/site) and needs no server, build step or login.

- Choose any saved snapshot from the date selector.
- See new items, price drops, validity changes and removed items against the previous snapshot.
- Search, filter by category or stock, and sort by price or newest.
- Star items to keep a watchlist in this browser's local storage. Add a hidden product by product code or Tesco link. A hidden product needs its code in the scan (`--include-tpnc` or the store's `include_tpnc` list) before price and online stock can show.
- Use the **Add F&F Home Beige Boucle Ottoman Stool With Tray (349677120)** button in the watchlist to star the hidden ottoman in one click. It is not pre-filled, so local storage stays under Mango's control.
- Record an **in-store count** on any watched item. The count is saved in this browser's local storage and shown beside Tesco's online stock. Online stock is Tesco's hourly snapshot and can be wrong; an online “Out of stock” result is not final. For the ottoman, online says out of stock while Mango saw 3 on the shelf, so the page shows both values and the conflict.
- Each watchlist card shows the item's price, online stock, in-store count and changes since the previous snapshot (new, price change, stock change, validity change, removed).
- The latest scan has **1,689** items for New Malden Extra. The count is best-effort, not a full catalogue.

The page shows its limits next to the data: the count is best-effort, online stock is Tesco's hourly snapshot and can be wrong, and hidden or in-store-only items may not appear.

To rebuild the page data after a manual scan:

```bash
python3 scripts/build_site_data.py
```

To serve it locally over HTTP (optional, but watchlist storage works best over HTTP):

```bash
python3 -m http.server 8000
# open http://localhost:8000/
```

On GitHub Pages, open `https://<your-user>.github.io/<repo>/`. See [Publish on GitHub Pages](#publish-on-github-pages).

## Latest result: New Malden Extra (best-effort)

Scan of **18 December 2026, 18:16 GMT** for **New Malden Extra, store 2934**:

- **1,689** products with a live `Reduced to Clear` promotion
- Stock at the time of scan: **1,060 in stock, 475 low stock, 25 out of stock, 129 unknown**
- Categories: **1,661 Clothing & Accessories**, **23 Parties & Seasonal**, **4 Home & Furniture**, **1 unknown category**
- Snapshot: [products.csv](data/snapshots/new-malden-extra/2026-12-18_181653/products.csv) · [summary.txt](data/snapshots/new-malden-extra/2026-12-18_181653/summary.txt)
- The earlier **1,635-product** scan is saved at [data/snapshots/new-malden-extra/2026-12-18_181034](data/snapshots/new-malden-extra/2026-12-18_181034).

**This count is best-effort, not a guaranteed full catalogue.** See [Limits](#limits).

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

```bash
python3 tesco_clearance.py scan
```

The default scan takes about 55 seconds, reads 104 pages across 57 seeds (200 items per page) and makes 36 HTTP requests, spaced at least 1.5 seconds apart. It writes:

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
python3 tesco_clearance.py scan --quick        # 28 seeds, 40 pages, under a minute; fewer items found
python3 tesco_clearance.py scan --refresh      # ignore the disk cache
python3 tesco_clearance.py scan --include-tpnc 330748785,349677120
```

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

1. Runs `python3 tesco_clearance.py scan --refresh --store new-malden-extra --include-tpnc 330748785,349677120`.
2. Runs `python3 scripts/build_site_data.py`.
3. Commits the new dated snapshot, latest copies, `data/site/` page data and `data/runs.jsonl`.

Setup:

1. Push this folder to a GitHub repository (default branch `main`).
2. In the repository, go to Settings → Actions → General and allow workflow write permissions (Read and write permissions). The workflow also requests `contents: write`.
3. Optional: add a repository secret named `TESCO_API_KEY` if the public website key rotates. Without it, the script uses the built-in public key.
4. In the Actions tab, select **Daily Tesco clearance scan** and click **Run workflow** to test it now.

No local cron job is needed. **Current status:** this workspace has no Git remote, so the workflow cannot push to GitHub on its own yet and has not run. Mango must create or connect a repository under `dirtymangotini-byte`, push this folder to branch `main`, and allow workflow write permissions. After that, the daily workflow can commit new snapshots and page data by itself.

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

**Current status:** no remote is configured and nothing has been pushed, so there is no published URL yet. Mango needs to do these steps:

1. Create a repository under `dirtymangotini-byte`, add it as `origin`, and push branch `main`.
2. Make the repository public (or use a GitHub plan that allows Pages on private repositories).
3. Go to Settings → Pages → Build and deployment → Source: **Deploy from a branch**.
4. Pick branch `main` and folder `/ (root)`, then Save.
5. Open `https://dirtymangotini-byte.github.io/<repo>/` (replace `<repo>` with the repository name).

The page loads only relative files (`index.html`, `styles.css`, `app.js`, `data/site/`), so it works at the repository root. The included `.nojekyll` file stops Jekyll from processing the data. Each daily workflow commit updates the published page.

If the repository stays private and Pages is unavailable, Mango can open [index.html](index.html) directly from the folder, or run `python3 -m http.server 8000` in the project folder and open `http://localhost:8000/`. The watchlist is stored per browser and per address; it does not follow Mango between devices or addresses. Browsers may block local storage on `file://` pages.

## Output fields

CSV columns: `name`, `price_gbp`, `unit_price_gbp`, `unit_of_measure`, `was_price_gbp`, `valid_from`, `valid_until`, `valid_until_uk`, `stock_status`, `stock_quantity`, `in_stock`, `is_for_sale`, `stock_detail_status`, `category_path`, `product_link`, `tpnc`, `tpnb`, `brand`, `promotion_id`, `is_marketplace`.

- `stock_status` is Tesco's store answer: `IN_STOCK`, `LOW_STOCK`, `OUT_OF_STOCK` or `UNKNOWN`. `stock_quantity` is filled when Tesco returns a number.
- `UNKNOWN` often means not stocked at this store or temporarily unavailable. Rows with `is_for_sale = no` can still have a clearance label.
- `category_path` can be empty for hidden products that have no category data.
- Dates are UTC dates taken from the promotion. `valid_until_uk` is `DD/MM/YYYY`.
- Marketplace rows are left out of the main list because their stock is not store shelf stock. The JSON file records any that were skipped.

## What Tesco exposes (probe notes, 18 December 2026)

- **Store selection works on the JSON gateway.** `search(..., storeId: "2934")` and `product(tpnc, storeId: "2934")` return `availability.status` and sometimes `quantity` for that store. A wrong store ID returns `location endpoint received status: 404`. `2934` is New Malden Extra.
- **The label is a promotion.** Products carry `promotions[].description = "Reduced to Clear"`, with `startDate`, `endDate`, `price.afterDiscount` and `price.beforeDiscount`. This gives the label, the price, the validity dates and the was-price.
- **No global clearance filter was found.** Search groups only offer `offers`, `productSource`, category, brand, diet and new. The `promotions` root field is permission-blocked, and `promotion(id)` works only for a known promotion ID. So the tool searches clearance-heavy phrases, walks the result pages, and keeps products whose promotion text is `Reduced to Clear`.
- **Most clearance lines are clothing.** The `sale` and `clothing` searches are walked to the end in three sort orders (`price-ascending`, `price-descending`, `relevance`). The `sale` search reports 1,077 matches, but each sort order returned a different 1,038-item subset; the union of the three orders is much larger than any one pass. Extra seeds (`bluey`, `snowglobe`, `bauble`, `tree decoration`, `bath mat`, `christmas lights`, `string lights`, `fairy lights`, `outdoor`, `game`) catch scattered non-clothing items.
- **Pages can hold 200 items.** `search(count: 200)` works, so the scan uses 200-item pages to reduce the number of requests.
- **Some RTC products are hidden from search.** TPNC 349677120 (ottoman stool) and 330748785 (Bluey Christmas Advent Calendar) have live product pages with the label, but a search for their TPNC returns 0 and they do not appear in related searches. They have `isForSale = false`, status `TemporaryUnavailable`, and sometimes no category path. Search seeds cannot reach them; `--include-tpnc` checks known IDs.
- **Site HTML was blocked from this environment.** `www.tesco.com/shop`, `/groceries` and `/store-locator` returned 403 “Access Denied” to this sandbox. The JSON gateway `xapi.tesco.com` is reachable.

## Limits

- Only products Tesco shows **online for that store**. In-store shelf reductions that never reach the site cannot be seen, and the app can show lines that tesco.com does not.
- Online stock is Tesco's hourly snapshot and can be wrong, not a guarantee of what is on the shelf now. An online “Out of stock” result is not final. The scan time is saved with every result. In-store counts are typed by Mango and kept only in this browser's local storage; they are not sent to Tesco or GitHub.
- Coverage is **best-effort**. The live sale list shifts between requests and sort orders. The 1,689 scan added extra seeds and two supplied IDs; even so, 51 items from the 1,635 snapshot were absent and 105 were new. Capped seeds also miss items. The summary states `coverage: partial` and lists every seed, sort order, total matches, pages read and RTC rows seen.
- **Hidden products cannot be enumerated.** A product with a direct link but no search presence is only found if you supply its TPNC with `--include-tpnc` or `product`.
- Search totals stop at 10,000 per query on Tesco's side. Uncapped seeds walk up to 50 pages of 200 items; broad seeds stop at lower row caps.
- The `x-apikey` is Tesco's public website key. It can rotate. If Tesco returns `403 Invalid Client`, set `TESCO_API_KEY` to the current key from the site's network requests.
- This is unofficial and read-only. Keep the delay polite, do not run it in a tight loop, and check Tesco's terms before regular use.
