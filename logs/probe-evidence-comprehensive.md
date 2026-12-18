# Probe evidence: complete Reduced to Clear enumeration (18 December 2026)

Store tested: **2934 (New Malden Extra)**. Endpoint: `https://xapi.tesco.com/` (the public JSON gateway used by tesco.com).

## What worked

- **Taxonomy tree.** `taxonomy(storeId: "2934")` returns the full store category tree: **15 superdepartments, 188 departments, 1,485 aisles and 6,527 shelves**. Every node has an `id` (for example `b;Q2xvdGhpbmclMjAmJTIwQWNjZXNzb3JpZXM=` for Clothing & Accessories). `category` root and `categories` root are permission-blocked, so the taxonomy field is the way in.
- **Category listings.** `category(categoryId: ID!, storeId: ID, page: Int, count: Int, sortBy: String, filterCriteria: [filterCriteria])` works. `count: 200` returns 200 products with the full product fields, store availability, promotions and category names.
- **Server-side offers filter.** The working search/category filter is `filterCriteria: [{name: "offers", values: ["true"]}]`. On `search("milk")` this reduced 530 products to 157. The older `appliedFacetArgs: [{id: "offer", values: ["true"]}]` shape had no measurable effect in probes and is not used.
- **Other filter criteria.** `productSource` values (`Ghs`, `MarketplaceOnly`, `GhsAndMarketplace`) also work. Adding `productSource: Ghs` keeps Tesco-sourced products and excludes MarketplaceOnly rows: the Home & Furniture root falls from a capped 10,000 to 430 offers, and the capped poster/wall-art/placemat shelves fall from 10,000 offers to 0. The comprehensive scanner uses `offers:true` plus `productSource:Ghs`. `offers` only recognises the value `"true"`; values such as `"Reduced to Clear"`, `"clearance"` or `"offers"` are ignored. Brand, category, diet and new facet counts are exposed by `facetGroups` (`ProductListFacetsType` -> `facets`).
- **Paging past the displayed 10,000 total.** `info.total` is capped at 10,000, but it is not a hard result limit. On a capped Marketplace poster shelf, pages 51, 100 and 180 still returned new TPNCs; pages 190+ returned 0 results after roughly 36,000 rows. The comprehensive scanner therefore splits any list reporting 10,000 into child categories, and for a leaf shelf with 10,000 it keeps paging until Tesco returns an empty page (safety limit 300 pages).
- **200-item pages.** Both `search` and `category` accept `count: 200`, cutting request count by about 8x versus the website's 24-item pages.

## Sort orders, hidden listings and bulk IDs

- **Sort order changes the returned subset.** The Clothing root with offers+Ghs reported total 1,094. `price-ascending` returned 1,090 unique rows (1,084 RTC), `price-descending` 1,291 rows (1,087 RTC) and `relevance` 1,732 rows (1,087 RTC); the union of the three returned 1,732 rows and 1,720 RTC rows. `sale` with offers reported 1,039 matches per sort and 1,037 RTC per sort, but 1,482 RTC across the three sorts. The scanner walks all three sort orders.
- **Live RTC products can be absent from listings.** 825 TPNCs from the 18:16 local snapshot were missing from a single category pass at 20:31. Direct product queries for examples (349837542, 349806274) returned `AvailableForSale`, `IN_STOCK`, `Reduced to Clear`, same category path; TPNC search returned 0 and their category shelf list omitted them. Different sort orders/search recovered part; bulk rechecks of saved snapshot TPNCs recover the rest of known IDs.
- **Bulk product lookup.** Aliasing `product(tpnc, storeId)` fields works for 10 aliases per operation; 20 aliases returns `Tesco API error: Max alias count exceeded`. The scanner groups 10 TPNCs per operation and batches 5 operations per request. All 10 missing TPNCs in the first test were still Reduced to Clear.

## What did not work

- **No direct Reduced to Clear promotion listing.** `promotions` root returns `Insufficient permissions`; `promotion(id, storeId)` only works for a known promotion ID and returns an empty result for guesses. The RTC label is still read from each product's `promotions[].description = "Reduced to Clear"`.
- **Search has no category filter combination that works as one filter token.** `facet: "offers:true"` works alone (`offers:true`, `brands:Arla`, category IDs), but joining filters with `|`, `||`, `,`, `;` or `&` does not combine them reliably. `appliedFacetArgs` was ignored in probes. `filterCriteria` is the reliable multi-filter mechanism.
- **Web pages and sitemaps were blocked from this environment.** `www.tesco.com/robots.txt`, `/sitemap.xml`, `/groceries/sitemap.xml`, `/shop/sitemap.xml`, `/groceries/en-GB/shop` and `/shop/en-GB/browse` returned HTTP 403 Access Denied. No product feed or store-specific sitemap could be tested from here.
- **GraphQL introspection is disabled**, so field discovery was by trial and error and captured public queries.
- **Hidden/inactive products remain unreachable.** Known RTC products TPNC 349677120 and 330748785 have no search/category presence, so they are checked only through `--include-tpnc` / `stores.json`.
- **Marketplace root is excluded by policy.** The tracker skips Marketplace listings because their stock is not store shelf stock; the comprehensive scan skips the Marketplace superdepartment and reports it in `excluded_superdepartments`.

## Practical outcome

An expanded all-listings scan (every non-Marketplace category in 3 sort orders, sale/clothing searches in 3 sort orders, plus bulk rechecks of previous snapshot TPNCs) is feasible with polite batching (5 operations per request, 1.2 s minimum interval, 12 s back-off on rate limits) inside a 60-minute workflow timeout. It is not a proof of every live clearance product: a product hidden from every listing that was never seen before cannot be discovered, and Marketplace is excluded. The summary therefore uses `coverage: expanded`, not `comprehensive`.
