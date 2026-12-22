(() => {
  "use strict";

  const STORAGE_KEY = "tesco-rtc-watchlist-v1";
  const SNAPSHOT_GLOBAL = "TESCO_TRACKER_SNAPSHOTS";
  const HISTORY_GLOBAL = "TESCO_TRACKER_HISTORY";
  const HISTORY_STOCK_CODES = ["IN_STOCK", "LOW_STOCK", "OUT_OF_STOCK", "UNKNOWN"];
  const STOCK_LABELS = {
    IN_STOCK: "In stock",
    LOW_STOCK: "Low stock",
    OUT_OF_STOCK: "Out of stock",
    UNKNOWN: "Stock unknown",
  };
  const VIEW_TITLES = {
    all: "All clearance items",
    new: "New since previous scan",
    "price-drop": "Price drops since previous scan",
    validity: "Validity changes since previous scan",
    removed: "Removed since previous scan",
  };
  const LAST_VISIT_KEY = "tesco-rtc-last-visit-v1";
  const STORE_MODE_KEY = "tesco-rtc-store-trip-v1";
  const WATCH_BACKUP_PREFIX = "RTCW1.";
  const STALE_AFTER_HOURS = 36;
  const ALL_SORTS = ["name", "price-asc", "price-desc", "unit-asc"];
  const ALL_STOCKS = ["all", "IN_STOCK", "LOW_STOCK", "OUT_OF_STOCK", "UNKNOWN"];
  const DROPS_WINDOW_LABELS = {
    latest: "Latest 2 saved scans",
    "7d": "Last 7 days",
    "30d": "Last 30 days",
    first: "Since first saved scan",
    visit: "Since your last visit",
  };

  const $ = (id) => document.getElementById(id);

  const state = {
    store: null,
    snapshots: [],
    snapshotIndex: -1,
    snapshotMeta: null,
    previousMeta: null,
    snapshot: null,
    previous: null,
    prevAvailable: false,
    previousFailed: false,
    currentRows: [],
    currentMap: new Map(),
    previousMap: new Map(),
    changes: emptyChanges(),
    view: "all",
    query: "",
    category: "all",
    stock: "all",
    sort: "newest",
    watchlist: [],
    storageUnavailable: false,
    snapshotCache: new Map(),
    historyPromise: null,
    allProducts: null,
    allProductsPromise: null,
    lookupSeq: 0,
    savedSearchIndex: null,
    historyQueryTimer: null,
    mode: "rtc",
    all: { query: "", category: "all", stock: "all", sort: "name", limit: 100 },
    group: "none",
    priceChecks: null,
    priceChecksPromise: null,
    priceChecksScheduled: false,
    lastVisit: null,
    storeMode: false,
    historyTpnc: "",
    drops: {
      window: "latest",
      category: "all",
      inStockOnly: false,
      fileData: undefined,
      filePromise: null,
      loading: false,
      error: "",
      windowCache: new Map(),
    },
  };

  function emptyChanges() {
    return {
      newSet: new Set(),
      priceDropSet: new Set(),
      priceRiseSet: new Set(),
      validitySet: new Set(),
      newList: [],
      priceDropList: [],
      validityList: [],
      removed: [],
    };
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => {
      switch (char) {
        case "&":
          return "&amp;";
        case "<":
          return "&lt;";
        case ">":
          return "&gt;";
        case '"':
          return "&quot;";
        default:
          return "&#39;";
      }
    });
  }

  function numberOrNull(value) {
    if (value === null || value === undefined || value === "") return null;
    const number = typeof value === "number" ? value : Number(value);
    return Number.isFinite(number) ? number : null;
  }

  function formatMoney(value) {
    const number = numberOrNull(value);
    if (number === null) return "—";
    return new Intl.NumberFormat("en-GB", {
      style: "currency",
      currency: "GBP",
    }).format(number);
  }

  function formatNumber(value) {
    const number = numberOrNull(value);
    if (number === null) return "—";
    return new Intl.NumberFormat("en-GB").format(number);
  }

  function formatTimestamp(value) {
    if (!value) return "Unknown time";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  }

  function formatShortDate(value) {
    if (!value) return "—";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      day: "numeric",
      month: "short",
      year: "2-digit",
    }).format(date);
  }

  function ukDate(value) {
    const text = String(value || "");
    const match = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!match) return text || "—";
    return `${match[3]}/${match[2]}/${match[1]}`;
  }

  function isValidTpnc(value) {
    return /^\d{6,12}$/.test(String(value || ""));
  }

  function productUrl(tpnc) {
    return isValidTpnc(tpnc)
      ? `https://www.tesco.com/shop/en-GB/products/${tpnc}`
      : "https://www.tesco.com/groceries/";
  }

  function topCategory(product) {
    const path = String(product.category_path || "").trim();
    if (!path) return "No category";
    return path.split(">")[0].trim() || "No category";
  }

  function normalizeStock(status) {
    const value = String(status || "UNKNOWN").toUpperCase();
    return STOCK_LABELS[value] ? value : "UNKNOWN";
  }

  function stockLabel(status) {
    return STOCK_LABELS[normalizeStock(status)];
  }

  function stockChip(status, quantity) {
    const value = normalizeStock(status);
    const qty = numberOrNull(quantity);
    const titleParts = ["Online stock from Tesco's hourly snapshot; it can be wrong."];
    if (qty !== null) titleParts.push(`Tesco reports quantity ${qty}.`);
    const title = ` title="${escapeHtml(titleParts.join(" "))}"`;
    return `<span class="stock stock--${value}"${title}><span class="stock__dot"></span>${escapeHtml(STOCK_LABELS[value])}</span>`;
  }

  function hasWasPrice(product) {
    const was = numberOrNull(product.was_price);
    return was !== null && was > 0;
  }

  function discountInfo(product) {
    const price = numberOrNull(product.price);
    const was = numberOrNull(product.was_price);
    if (price === null || was === null || was <= 0 || price >= was - 0.004) return null;
    const amount = was - price;
    return { amount, percent: (amount / was) * 100 };
  }

  function lastPriceDrop(product) {
    const from = numberOrNull(product.last_price_change_from);
    const to = numberOrNull(product.last_price_change_to);
    const amount = numberOrNull(product.last_price_change_amount);
    if (from === null || to === null || amount === null) return null;
    if (from <= to + 0.004 || amount <= 0.004) return null;
    return { from, to, amount, at: product.last_price_change_at || "" };
  }

  function formatDiscountPercent(percent) {
    if (!Number.isFinite(percent)) return "—";
    const rounded = Math.round(percent);
    if (Math.abs(percent - rounded) < 0.05) return `${rounded}%`;
    return `${percent.toFixed(1)}%`;
  }

  function showError(message) {
    const box = $("page-error");
    if (!box) return;
    box.textContent = message;
    box.hidden = false;
  }

  function clearError() {
    const box = $("page-error");
    if (!box) return;
    box.textContent = "";
    box.hidden = true;
  }

  function showFatal(message) {
    showError(message);
    $("snapshot-time").textContent = "Data unavailable";
    $("compare-label").textContent = "No comparison available.";
    $("product-body").innerHTML = "";
    $("empty-state").hidden = false;
    $("empty-state").textContent = "The page could not load its snapshot data.";
    $("product-table").hidden = true;
    $("snapshot-select").disabled = true;
  }

  function loadWatchlist() {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const seen = new Set();
      const items = [];
      for (const entry of parsed) {
        const tpnc = String(entry && entry.tpnc ? entry.tpnc : "");
        if (!isValidTpnc(tpnc) || seen.has(tpnc)) continue;
        seen.add(tpnc);
        let inStoreCount = null;
        const rawCount = entry.inStoreCount;
        if (typeof rawCount === "number" && Number.isInteger(rawCount) && rawCount >= 0) {
          inStoreCount = rawCount;
        } else if (typeof rawCount === "string" && /^\d+$/.test(rawCount.trim())) {
          inStoreCount = Number(rawCount.trim());
        }
        items.push({
          tpnc,
          addedAt: entry.addedAt || "",
          inStoreCount,
          inStoreUpdatedAt: entry.inStoreUpdatedAt || "",
          found: Boolean(entry.found),
        });
      }
      return items;
    } catch (error) {
      state.storageUnavailable = true;
      return [];
    }
  }

  function saveWatchlist() {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state.watchlist));
    } catch (error) {
      state.storageUnavailable = true;
    }
  }

  function readStorageJson(key) {
    try {
      const raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (error) {
      return null;
    }
  }

  function writeStorage(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch (error) {
      state.storageUnavailable = true;
    }
  }

  function loadLastVisit() {
    const data = readStorageJson(LAST_VISIT_KEY);
    if (data && typeof data.at === "string" && Number.isFinite(Date.parse(data.at))) return { at: data.at };
    return null;
  }

  function saveLastVisit(at) {
    writeStorage(LAST_VISIT_KEY, JSON.stringify({ at }));
  }

  function isWatched(tpnc) {
    return state.watchlist.some((entry) => entry.tpnc === TpncString(tpnc));
  }

  function TpncString(tpnc) {
    return String(tpnc || "");
  }

  function loadSnapshotData(meta) {
    const existing = window[SNAPSHOT_GLOBAL] && window[SNAPSHOT_GLOBAL][meta.key];
    if (existing) return Promise.resolve(existing);
    if (state.snapshotCache.has(meta.key)) return state.snapshotCache.get(meta.key);

    const promise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = meta.script;
      script.async = true;
      script.onload = () => {
        const data = window[SNAPSHOT_GLOBAL] && window[SNAPSHOT_GLOBAL][meta.key];
        if (data && Array.isArray(data.products)) resolve(data);
        else reject(new Error("The snapshot file loaded without its data."));
      };
      script.onerror = () => reject(new Error(`Could not load ${meta.script}.`));
      document.head.appendChild(script);
    });

    state.snapshotCache.set(meta.key, promise);
    return promise;
  }

  function populateSnapshotSelect() {
    const select = $("snapshot-select");
    select.replaceChildren();
    for (let index = state.snapshots.length - 1; index >= 0; index -= 1) {
      const snapshot = state.snapshots[index];
      const suffix = index === state.snapshots.length - 1 ? " · latest" : "";
      const option = new Option(
        `${formatTimestamp(snapshot.scanned_at)} · ${formatNumber(snapshot.total_rtc_products)} items${suffix}`,
        String(index)
      );
      select.add(option);
    }
    select.value = String(state.snapshots.length - 1);
  }

  function computeChanges(products, previousMap, prevAvailable) {
    const changes = emptyChanges();
    if (!prevAvailable) return changes;
    const currentMap = new Map(products.map((product) => [TpncString(product.tpnc), product]));
    for (const product of products) {
      const tpnc = TpncString(product.tpnc);
      const old = previousMap.get(tpnc);
      if (!old) {
        changes.newSet.add(tpnc);
        changes.newList.push(product);
        continue;
      }
      const price = numberOrNull(product.price);
      const oldPrice = numberOrNull(old.price);
      if (price !== null && oldPrice !== null && Math.abs(price - oldPrice) > 0.004) {
        if (price < oldPrice) {
          changes.priceDropSet.add(tpnc);
          changes.priceDropList.push(product);
        } else {
          changes.priceRiseSet.add(tpnc);
        }
      }
      if (
        String(product.valid_from || "") !== String(old.valid_from || "") ||
        String(product.valid_until || "") !== String(old.valid_until || "")
      ) {
        changes.validitySet.add(tpnc);
        changes.validityList.push(product);
      }
    }
    for (const old of previousMap.values()) {
      if (!currentMap.has(TpncString(old.tpnc))) changes.removed.push(old);
    }
    changes.removed.sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
    return changes;
  }

  function renderHeader() {
    const snapshot = state.snapshot;
    const summary = snapshot.summary || {};
    const products = state.currentRows;
    const total = numberOrNull(summary.total_rtc_products);
    $("total-count").textContent = formatNumber(total !== null ? total : products.length);
    $("store-name").textContent = state.store.name;

    const snapshotTime = formatTimestamp(snapshot.scanned_at || (state.snapshotMeta && state.snapshotMeta.scanned_at));
    const coverage = String(summary.coverage || (state.snapshotMeta && state.snapshotMeta.coverage) || "");
    const expanded = coverage === "expanded";
    const comprehensive = coverage === "comprehensive";
    const ticketLabel = $("ticket-label");
    if (ticketLabel) {
      ticketLabel.textContent = comprehensive
        ? "Reduced to Clear · comprehensive online count"
        : expanded
        ? "Reduced to Clear · all-listings scan count"
        : "Reduced to Clear · best-effort count";
    }
    $("snapshot-time").textContent = `${snapshotTime} · ${comprehensive ? "comprehensive scan" : expanded ? "all-listings scan" : coverage === "complete" ? "complete seed scan" : "best-effort scan"}`;
    $("snapshot-time").title = snapshot.scanned_at_uk || snapshot.scanned_at || "";
    const limitNote = $("limit-note");
    if (limitNote) {
      limitNote.textContent = comprehensive
        ? "Comprehensive online scan of all non-Marketplace store categories. Marketplace, hidden or in-store-only items are out of reach. Online stock is Tesco's hourly snapshot and can be wrong."
        : expanded
        ? "All-listings scan: every non-Marketplace store category was read in all 3 sort orders, sale/clothing searches were walked in all 3 sort orders, and previously known product codes were rechecked. Products hidden from every listing that were never seen before, Marketplace items and in-store-only reductions remain out of reach. Online stock is Tesco's hourly snapshot and can be wrong."
        : "Best-effort count, not a full catalogue. Online stock is Tesco's hourly snapshot and can be wrong. Hidden or in-store-only items may not appear.";
    }

    const counts = { IN_STOCK: 0, LOW_STOCK: 0, OUT_OF_STOCK: 0, UNKNOWN: 0 };
    for (const product of products) counts[normalizeStock(product.stock_status)] += 1;
    const valueOrCount = (key, status) => {
      const value = numberOrNull(summary[key]);
      return formatNumber(value !== null ? value : counts[status]);
    };
    $("stat-in-stock").textContent = valueOrCount("in_stock", "IN_STOCK");
    $("stat-low-stock").textContent = valueOrCount("low_stock", "LOW_STOCK");
    $("stat-out-of-stock").textContent = valueOrCount("out_of_stock", "OUT_OF_STOCK");
    $("stat-unknown").textContent = valueOrCount("stock_unknown", "UNKNOWN");

    const compareLabel = $("compare-label");
    if (!state.previousMeta) {
      compareLabel.textContent = "First snapshot in the saved data. No earlier scan to compare.";
    } else if (state.previousFailed || !state.prevAvailable) {
      compareLabel.textContent = `Compared with ${formatTimestamp(state.previousMeta.scanned_at)}, but that snapshot did not load.`;
    } else {
      const previousCount = numberOrNull(state.previous.summary && state.previous.summary.total_rtc_products);
      const previousTotal = previousCount !== null ? previousCount : state.previousMap.size;
      compareLabel.textContent = `Compared with ${formatTimestamp(state.previous.scanned_at)} · ${formatNumber(previousTotal)} items.`;
    }

    $("footer-generated").textContent =
      `Snapshot data loads from data/site/ · page data built ${formatTimestamp(window.TESCO_TRACKER_MANIFEST.generated_at)}.`;
  }

  function renderChangeBoard() {
    if (!state.prevAvailable && state.view !== "all") {
      state.view = "all";
    }
    const changes = state.changes;
    const values = {
      new: changes.newSet.size,
      "price-drop": changes.priceDropSet.size,
      validity: changes.validitySet.size,
      removed: changes.removed.length,
    };
    $("count-new").textContent = formatNumber(values.new);
    $("count-price-drop").textContent = formatNumber(values["price-drop"]);
    $("count-validity").textContent = formatNumber(values.validity);
    $("count-removed").textContent = formatNumber(values.removed);

    document.querySelectorAll(".change-card").forEach((button) => {
      const view = button.dataset.view;
      button.disabled = !state.prevAvailable;
      button.setAttribute("aria-pressed", String(state.view === view));
    });
  }

  function renderCategoryOptions() {
    const select = $("category-select");
    const counts = new Map();
    const source = state.view === "removed" && state.prevAvailable ? state.changes.removed : state.currentRows;
    for (const product of source) {
      const name = topCategory(product);
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    const names = Array.from(counts.keys()).sort((a, b) => a.localeCompare(b));
    select.replaceChildren();
    select.add(new Option(`All categories (${formatNumber(source.length)})`, "all"));
    for (const name of names) {
      select.add(new Option(`${name} (${formatNumber(counts.get(name))})`, name));
    }
    if (Array.from(select.options).some((option) => option.value === state.category)) {
      select.value = state.category;
    } else {
      state.category = "all";
      select.value = "all";
    }
  }

  function priceCheckFor(tpnc) {
    return state.priceChecks ? state.priceChecks.get(TpncString(tpnc)) || null : null;
  }

  function priceCheckTitle(check) {
    if (check.atLow) {
      return `Lowest saved price: ${formatMoney(check.last)} in ${formatNumber(check.points)} saved scan(s). Earlier saved high was ${formatMoney(check.high)}.`;
    }
    return `Saved prices: ${formatMoney(check.low)} to ${formatMoney(check.high)} across ${formatNumber(check.points)} saved scan(s).`;
  }

  function rowBadges(product, isRemoved) {
    const tpnc = TpncString(product.tpnc);
    const badges = [];
    if (isRemoved) {
      badges.push('<span class="badge badge--removed">Removed since previous scan</span>');
    } else {
      if (state.changes.newSet.has(tpnc)) {
        badges.push('<span class="badge badge--new">New since previous scan</span>');
      }
      const old = state.prevAvailable ? state.previousMap.get(tpnc) : null;
      if (old) {
        const price = numberOrNull(product.price);
        const oldPrice = numberOrNull(old.price);
        if (price !== null && oldPrice !== null && price < oldPrice - 0.004) {
          badges.push(`<span class="badge badge--drop">Price down from ${formatMoney(oldPrice)}</span>`);
        } else if (price !== null && oldPrice !== null && price > oldPrice + 0.004) {
          badges.push(`<span class="badge badge--up">Price up from ${formatMoney(oldPrice)}</span>`);
        }
        const untilChanged = String(product.valid_until || "") !== String(old.valid_until || "");
        const fromChanged = String(product.valid_from || "") !== String(old.valid_from || "");
        if (untilChanged || fromChanged) {
          let text;
          if (untilChanged) {
            text = `Valid until changed from ${old.valid_until_uk || ukDate(old.valid_until)}`;
          } else {
            text = `Valid from changed from ${ukDate(old.valid_from)}`;
          }
          badges.push(`<span class="badge badge--validity">${escapeHtml(text)}</span>`);
        }
      }
    }

    const discount = discountInfo(product);
    if (discount) {
      badges.push(`<span class="badge badge--discount">${escapeHtml(formatDiscountPercent(discount.percent))} off</span>`);
      badges.push(`<span class="badge badge--amount">${escapeHtml(formatMoney(discount.amount))} off</span>`);
    } else if (state.sort === "discount-pct" || state.sort === "discount-amount") {
      badges.push(
        hasWasPrice(product)
          ? `<span class="badge badge--none">${state.sort === "discount-amount" ? "£0 off" : "0% off"}</span>`
          : '<span class="badge badge--none">No was-price</span>'
      );
    }

    const drop = lastPriceDrop(product);
    if (drop) {
      const when = drop.at ? ` since ${formatTimestamp(drop.at)}` : "";
      badges.push(`<span class="badge badge--pricechange">↓ ${formatMoney(drop.amount)} off${escapeHtml(when)}</span>`);
    } else if (state.sort === "discount-change") {
      badges.push('<span class="badge badge--none">No recorded price drop</span>');
    }

    const check = priceCheckFor(tpnc);
    if (check) {
      if (check.atLow) {
        badges.push(`<span class="badge badge--low" title="${escapeHtml(priceCheckTitle(check))}">Lowest saved price</span>`);
      } else if (check.belowHigh > 0.004) {
        badges.push(`<span class="badge badge--belowhigh" title="${escapeHtml(priceCheckTitle(check))}">↓ ${escapeHtml(formatMoney(check.belowHigh))} from saved high ${escapeHtml(formatMoney(check.high))}</span>`);
      }
    }

    return badges.join("");
  }

  function rowHtml(product, isRemoved) {
    const tpnc = TpncString(product.tpnc);
    const watched = isWatched(tpnc);
    const url = productUrl(tpnc);
    const name = escapeHtml(product.name || `TPNC ${tpnc}`);
    const stock = normalizeStock(product.stock_status);
    const price = formatMoney(product.price);
    const wasPrice =
      product.was_price !== null && product.was_price !== undefined
        ? `<span class="was">was ${formatMoney(product.was_price)}</span>`
        : "";
    const unitPrice =
      product.unit_price !== null && product.unit_price !== undefined
        ? `${formatMoney(product.unit_price)} <span class="unit-of">/ ${escapeHtml(product.unit_of_measure || "each")}</span>`
        : "—";
    const validUntil = product.valid_until_uk || ukDate(product.valid_until);
    const validTitle = product.valid_from ? ` title="Valid from ${escapeHtml(ukDate(product.valid_from))}"` : "";
    const category = escapeHtml(product.category_path || "Hidden product · no category");
    const brand = product.brand ? ` · ${escapeHtml(product.brand)}` : "";
    const badges = rowBadges(product, isRemoved);
    const rowClass = isRemoved ? "is-removed" : state.changes.newSet.has(tpnc) ? "is-new" : "";

    return `<tr class="${rowClass}">
      <td class="cell-watch" data-label="">
        <button type="button" class="star-btn ${watched ? "is-watched" : ""}" data-watch-tpnc="${escapeHtml(tpnc)}" data-watch-name="${name}" aria-pressed="${watched}" aria-label="${watched ? `Remove ${name} from watchlist` : `Add ${name} to watchlist`}" title="${watched ? "Remove from watchlist" : "Add to watchlist"}">${watched ? "★" : "☆"}</button>
      </td>
      <td class="cell-item" data-label="Item">
        <p class="item-title"><button type="button" class="history-link" data-history-tpnc="${escapeHtml(tpnc)}" title="Open saved price history">${name}</button></p>
        ${badges ? `<div class="badges">${badges}</div>` : ""}
        <span class="item-category">${category}</span>
        <span class="item-code">TPNC ${escapeHtml(tpnc)}${brand}</span>
      </td>
      <td data-label="Price"><span class="price-now">${price}</span>${wasPrice}</td>
      <td data-label="Unit price"><span class="unit-price">${unitPrice}</span></td>
      <td data-label="Valid until"><span class="valid-until"${validTitle}>${escapeHtml(validUntil)}</span></td>
      <td data-label="Online stock">${stockChip(stock, product.stock_quantity)}</td>
      <td data-label="Link"><a class="product-link" href="${url}" target="_blank" rel="noopener" aria-label="Open ${name} on Tesco">Tesco ↗</a></td>
    </tr>`;
  }

  function filterItems(items) {
    const tokens = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return items.filter((product) => {
      if (state.category !== "all" && topCategory(product) !== state.category) return false;
      if (state.stock !== "all" && normalizeStock(product.stock_status) !== state.stock) return false;
      if (tokens.length) {
        const haystack = [
          product.name,
          product.tpnc,
          product.brand,
          product.category_path,
          stockLabel(product.stock_status),
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (!tokens.every((token) => haystack.includes(token))) return false;
      }
      return true;
    });
  }

  function sortItems(items, isRemoved) {
    const byName = (a, b) => String(a.name || "").localeCompare(String(b.name || ""));
    const copy = items.slice();
    copy.sort((a, b) => {
      if (state.sort === "discount-pct" || state.sort === "discount-amount") {
        const rank = (product) => (discountInfo(product) ? 0 : hasWasPrice(product) ? 1 : 2);
        const rankA = rank(a);
        const rankB = rank(b);
        if (rankA !== rankB) return rankA - rankB;
        if (rankA === 0) {
          const discountA = discountInfo(a);
          const discountB = discountInfo(b);
          if (state.sort === "discount-amount") {
            if (Math.abs(discountB.amount - discountA.amount) > 0.004) return discountB.amount - discountA.amount;
            if (Math.abs(discountB.percent - discountA.percent) > 0.0001) return discountB.percent - discountA.percent;
          } else {
            if (Math.abs(discountB.percent - discountA.percent) > 0.0001) return discountB.percent - discountA.percent;
            if (Math.abs(discountB.amount - discountA.amount) > 0.004) return discountB.amount - discountA.amount;
          }
        }
        return byName(a, b);
      }
      if (state.sort === "discount-change") {
        const dropA = lastPriceDrop(a);
        const dropB = lastPriceDrop(b);
        if (dropA && !dropB) return -1;
        if (!dropA && dropB) return 1;
        if (dropA && dropB) {
          if (Math.abs(dropB.amount - dropA.amount) > 0.004) return dropB.amount - dropA.amount;
          if (dropA.at !== dropB.at) return String(dropB.at).localeCompare(String(dropA.at));
        }
        return byName(a, b);
      }
      if (state.sort === "price-asc" || state.sort === "price-desc") {
        const priceA = numberOrNull(a.price);
        const priceB = numberOrNull(b.price);
        if (priceA === null && priceB === null) return byName(a, b);
        if (priceA === null) return 1;
        if (priceB === null) return -1;
        const difference = state.sort === "price-asc" ? priceA - priceB : priceB - priceA;
        return Math.abs(difference) > 0.0001 ? difference : byName(a, b);
      }
      if (state.sort === "newest") {
        if (!isRemoved) {
          const aNew = state.changes.newSet.has(TpncString(a.tpnc));
          const bNew = state.changes.newSet.has(TpncString(b.tpnc));
          if (aNew !== bNew) return aNew ? -1 : 1;
        }
        return byName(a, b);
      }
      return byName(a, b);
    });
    return copy;
  }

  function emptyMessage() {
    const filtered = Boolean(state.query.trim()) || state.category !== "all" || state.stock !== "all";
    if (filtered) return "No items match these filters. Change the search, category or stock filter.";
    switch (state.view) {
      case "new":
        return "No new items appeared in this snapshot.";
      case "price-drop":
        return "No items dropped in price since the previous snapshot.";
      case "validity":
        return "No items changed validity since the previous snapshot.";
      case "removed":
        return "No items were removed since the previous snapshot.";
      default:
        return "No items in this snapshot.";
    }
  }

  function renderProducts() {
    if (!state.snapshot) return;
    if (state.view !== "all" && !state.prevAvailable) state.view = "all";

    const view = state.view;
    const isRemovedView = view === "removed";
    const totalBase = isRemovedView ? state.changes.removed.length : state.currentRows.length;
    let items = isRemovedView ? state.changes.removed.slice() : state.currentRows.slice();

    if (view === "new") items = items.filter((product) => state.changes.newSet.has(TpncString(product.tpnc)));
    if (view === "price-drop") items = items.filter((product) => state.changes.priceDropSet.has(TpncString(product.tpnc)));
    if (view === "validity") items = items.filter((product) => state.changes.validitySet.has(TpncString(product.tpnc)));

    items = filterItems(items);
    items = sortItems(items, isRemovedView);

    let groupInfo = null;
    if (state.group !== "none") {
      const keyFor = (product) => (state.group === "aisle" ? topCategory(product) : String(product.category_path || "").trim() || "No category");
      const groups = new Map();
      items.forEach((product) => {
        const key = keyFor(product);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(product);
      });
      groupInfo = { groups, keys: Array.from(groups.keys()).sort((a, b) => a.localeCompare(b)) };
    }

    $("list-heading").textContent = VIEW_TITLES[view] || VIEW_TITLES.all;
    $("reset-view").hidden = view === "all";

    const viewNote = $("view-note");
    if (state.previousMeta && state.prevAvailable && view !== "all") {
      const previousLabel = formatTimestamp(state.previous.scanned_at);
      if (view === "removed") {
        viewNote.textContent = `In the snapshot from ${previousLabel}, but absent from the selected snapshot.`;
      } else if (view === "new") {
        viewNote.textContent = `Appeared after the snapshot from ${previousLabel}.`;
      } else if (view === "price-drop") {
        viewNote.textContent = `Current price is lower than in the snapshot from ${previousLabel}.`;
      } else {
        viewNote.textContent = `Validity dates differ from the snapshot from ${previousLabel}.`;
      }
      viewNote.hidden = false;
    } else {
      viewNote.textContent = "";
      viewNote.hidden = true;
    }

    const resultCount = $("result-count");
    if (items.length === totalBase) {
      resultCount.textContent = `${formatNumber(items.length)} ${isRemovedView ? "removed " : ""}items`;
    } else {
      resultCount.textContent = `Showing ${formatNumber(items.length)} of ${formatNumber(totalBase)} ${isRemovedView ? "removed " : ""}items`;
    }
    if (groupInfo) {
      resultCount.textContent += ` · grouped into ${formatNumber(groupInfo.keys.length)} group(s) by ${state.group === "aisle" ? "aisle" : "shelf"}`;
    }

    const sortNote = $("sort-note");
    if (sortNote) {
      let sortText = "";
      if (state.sort === "discount-pct" || state.sort === "discount-amount") {
        const noWas = items.filter((product) => !hasWasPrice(product)).length;
        const noSaving = items.filter((product) => hasWasPrice(product) && !discountInfo(product)).length;
        if (state.sort === "discount-amount") {
          sortText = `Sorted by biggest cash amount off the was-price. ${formatNumber(noWas)} item(s) have no was-price and go last.`;
          if (noSaving) sortText += ` ${formatNumber(noSaving)} item(s) save £0.`;
        } else {
          sortText = `Sorted by biggest % discount against the was-price. ${formatNumber(noWas)} item(s) have no was-price and go last.`;
          if (noSaving) sortText += ` ${formatNumber(noSaving)} item(s) show 0% off.`;
        }
      } else if (state.sort === "discount-change") {
        const withDrop = items.filter((product) => lastPriceDrop(product)).length;
        const noDrop = items.length - withDrop;
        if (withDrop) {
          sortText = `Sorted by biggest price drop since the last recorded price change. ${formatNumber(noDrop)} item(s) have no recorded price drop and go last.`;
        } else {
          sortText = `No recorded price drops in the saved snapshots yet. All ${formatNumber(items.length)} item(s) go last.`;
        }
      }
      sortNote.textContent = sortText;
      sortNote.hidden = !sortText;
    }

    const table = $("product-table");
    const emptyState = $("empty-state");
    if (!items.length) {
      table.hidden = true;
      emptyState.hidden = false;
      emptyState.textContent = emptyMessage();
      $("product-body").innerHTML = "";
      return;
    }

    table.hidden = false;
    emptyState.hidden = true;
    emptyState.textContent = "";
    if (groupInfo) {
      $("product-body").innerHTML = groupInfo.keys
        .map((key) => {
          const rows = groupInfo.groups.get(key);
          const heading = `<tr class="group-row"><th colspan="7" scope="colgroup">${escapeHtml(key)} <span class="group-row__count">${formatNumber(rows.length)} item(s)</span></th></tr>`;
          return heading + rows.map((product) => rowHtml(product, isRemovedView)).join("");
        })
        .join("");
      return;
    }
    $("product-body").innerHTML = items.map((product) => rowHtml(product, isRemovedView)).join("");
  }

  function previousLabelForWatchlist() {
    if (!state.previousMeta) return "the previous snapshot";
    return formatTimestamp(state.previousMeta.scanned_at);
  }

  function watchChanges(current, old) {
    const changes = [];
    if (!state.previousMeta) {
      return [{ className: "", text: "First snapshot in the saved data; no earlier scan to compare." }];
    }
    if (state.previousFailed || !state.prevAvailable) {
      return [{ className: "", text: "The earlier snapshot did not load; changes are not available." }];
    }
    const previousLabel = previousLabelForWatchlist();
    if (current && !old) {
      return [{ className: "change-new", text: `New since ${previousLabel}.` }];
    }
    if (!current && old) {
      return [{ className: "change-removed", text: `Removed since ${previousLabel}. Last seen at ${formatMoney(old.price)}.` }];
    }
    if (!current && !old) {
      return [{ className: "", text: "Not in saved scans. Add this product code to the scan include list, then refresh." }];
    }

    const price = numberOrNull(current.price);
    const oldPrice = numberOrNull(old.price);
    if (price !== null && oldPrice !== null) {
      if (price < oldPrice - 0.004) {
        changes.push({
          className: "change-down",
          text: `Price down ${formatMoney(oldPrice - price)} to ${formatMoney(price)} (was ${formatMoney(oldPrice)}).`,
        });
      } else if (price > oldPrice + 0.004) {
        changes.push({
          className: "change-up",
          text: `Price up ${formatMoney(price - oldPrice)} to ${formatMoney(price)}.`,
        });
      }
    }

    const currentStock = normalizeStock(current.stock_status);
    const oldStock = normalizeStock(old.stock_status);
    const currentQty = numberOrNull(current.stock_quantity);
    const oldQty = numberOrNull(old.stock_quantity);
    if (currentStock !== oldStock) {
      changes.push({ className: "", text: `Stock: ${stockLabel(oldStock)} → ${stockLabel(currentStock)}.` });
    } else if (currentQty !== null && oldQty !== null && currentQty !== oldQty) {
      changes.push({ className: "", text: `Stock quantity: ${oldQty} → ${currentQty}.` });
    }

    const untilChanged = String(current.valid_until || "") !== String(old.valid_until || "");
    const fromChanged = String(current.valid_from || "") !== String(old.valid_from || "");
    if (untilChanged) {
      changes.push({
        className: "",
        text: `Valid until: ${old.valid_until_uk || ukDate(old.valid_until)} → ${current.valid_until_uk || ukDate(current.valid_until)}.`,
      });
    } else if (fromChanged) {
      changes.push({
        className: "",
        text: `Valid from: ${ukDate(old.valid_from)} → ${ukDate(current.valid_from)}.`,
      });
    }

    if (!changes.length) changes.push({ className: "", text: "No change since the previous snapshot." });
    return changes;
  }

  function inStoreEditorHtml(entry, displayName) {
    const tpnc = entry.tpnc;
    const count = entry.inStoreCount;
    const value = Number.isInteger(count) && count >= 0 ? String(count) : "";
    return `<div class="in-store">
      <label for="instore-${escapeHtml(tpnc)}">In-store count</label>
      <div class="in-store__row">
        <input id="instore-${escapeHtml(tpnc)}" type="number" min="0" step="1" inputmode="numeric" placeholder="e.g. 3" value="${escapeHtml(value)}" data-instore-input="${escapeHtml(tpnc)}" aria-label="In-store count for ${escapeHtml(displayName)}">
        <button type="button" class="in-store__save" data-instore-save="${escapeHtml(tpnc)}">Save</button>
      </div>
      <p class="in-store__error" data-instore-error="${escapeHtml(tpnc)}" role="alert" hidden></p>
    </div>`;
  }

  function watchItemHtml(entry) {
    const tpnc = entry.tpnc;
    const current = state.currentMap.get(tpnc);
    const old = state.previousMap.get(tpnc);
    const displayName = (current && current.name) || (old && old.name) || `TPNC ${tpnc}`;
    const escapedName = escapeHtml(displayName);
    const url = productUrl(tpnc);
    const inStoreCount = Number.isInteger(entry.inStoreCount) && entry.inStoreCount >= 0 ? entry.inStoreCount : null;
    let priceHtml;
    let onlineHtml;
    let conflictHtml = "";

    if (current) {
      const wasPrice =
        current.was_price !== null && current.was_price !== undefined
          ? `<span class="was">was ${formatMoney(current.was_price)}</span>`
          : "";
      priceHtml = `<p class="watch-item__data">${formatMoney(current.price)}${wasPrice}</p>`;
      onlineHtml = stockChip(current.stock_status, current.stock_quantity);
      if (normalizeStock(current.stock_status) === "OUT_OF_STOCK") {
        conflictHtml =
          inStoreCount !== null && inStoreCount > 0
            ? `<p class="stock-conflict">Online says out of stock. You recorded ${escapeHtml(inStoreCount)} in store.</p>`
            : '<p class="stock-conflict">Online says out of stock. This is not final; record what you see in store.</p>';
      }
    } else if (old) {
      priceHtml = `<p class="watch-item__data">Last seen: ${formatMoney(old.price)}</p>`;
      onlineHtml = stockChip(old.stock_status, old.stock_quantity);
      if (normalizeStock(old.stock_status) === "OUT_OF_STOCK") {
        conflictHtml = '<p class="stock-conflict">Last online status was out of stock. This is not final.</p>';
      }
    } else {
      priceHtml = '<p class="watch-item__data">No price or online stock in saved snapshots.</p>';
      onlineHtml = '<span class="stock stock--UNKNOWN"><span class="stock__dot"></span>Not in scan</span>';
    }

    const inStoreValue = inStoreCount !== null ? escapeHtml(inStoreCount) : "—";
    const stockCompare = `<div class="stock-compare">
      <div class="stock-compare__cell">
        <span class="stock-compare__label">Online stock</span>
        ${onlineHtml}
      </div>
      <div class="stock-compare__cell">
        <span class="stock-compare__label">In store</span>
        <strong class="instore-value${inStoreCount === null ? " is-empty" : ""}">${inStoreValue}</strong>
      </div>
    </div>`;

    const changes = watchChanges(current, old);
    const changesHtml = changes.length
      ? `<ul class="watch-changes">${changes
          .map((change) => `<li class="${escapeHtml(change.className)}">${escapeHtml(change.text)}</li>`)
          .join("")}</ul>`
      : "";

    const tickHtml = state.storeMode
      ? `<label class="store-tick"><input type="checkbox" data-found-tpnc="${escapeHtml(tpnc)}" ${entry.found ? "checked" : ""}><span>${entry.found ? "Found in store" : "Tick when found in store"}</span></label>`
      : "";

    return `<article class="watch-item${entry.found ? " is-found" : ""}">
      ${tickHtml}
      <div class="watch-item__top">
        <div>
          <p class="watch-item__name"><a href="${url}" target="_blank" rel="noopener">${escapedName}</a></p>
          <p class="watch-item__code">TPNC ${escapeHtml(tpnc)}</p>
        </div>
        <button type="button" class="star-btn is-watched" data-watch-tpnc="${escapeHtml(tpnc)}" data-watch-name="${escapedName}" aria-pressed="true" aria-label="Remove ${escapedName} from watchlist" title="Remove from watchlist">★</button>
      </div>
      ${priceHtml}
      ${stockCompare}
      ${conflictHtml}
      ${inStoreEditorHtml(entry, displayName)}
      ${changesHtml}
    </article>`;
  }

  function renderWatchSuggest() {
    const box = $("watch-suggest");
    if (!box) return;
    const id = "349677120";
    const current = state.currentMap.get(id);
    const old = state.previousMap.get(id);
    const name = (current && current.name) || (old && old.name) || "Ottoman stool";
    if (isWatched(id)) {
      box.innerHTML = `<span class="watch-suggest__label">Hidden item</span><span class="watch-suggest__done">★ ${escapeHtml(name)} is on your watchlist</span>`;
    } else {
      box.innerHTML = `<span class="watch-suggest__label">Hidden item</span><button type="button" class="quick-add" data-quick-add="${id}">☆ Add ${escapeHtml(name)} (${id})</button>`;
    }
  }

  function renderWatchlist() {
    const list = $("watch-list");
    const sub = $("watch-sub");
    $("watch-count").textContent = formatNumber(state.watchlist.length);
    renderWatchSuggest();
    const exportBox = $("watch-export");
    if (exportBox) exportBox.value = state.watchlist.length ? encodeWatchBackup(state.watchlist) : "";
    renderStoreTrip();

    if (state.storageUnavailable) {
      sub.textContent = "Storage unavailable; watchlist resets on reload";
    } else if (state.previousMeta) {
      sub.textContent = `Saved in this browser · changes since ${formatTimestamp(state.previousMeta.scanned_at)}`;
    } else {
      sub.textContent = "Saved in this browser only";
    }

    if (!state.watchlist.length) {
      list.innerHTML = '<p class="watch-empty">No stars yet. Tap ☆ on any item, or add a product code or Tesco link above.</p>';
      return;
    }

    const ordered = state.watchlist.slice().reverse();
    list.innerHTML = ordered.map((entry) => watchItemHtml(entry)).join("");
  }

  function updateStarButtons(tpnc) {
    const watched = isWatched(tpnc);
    document.querySelectorAll(`[data-watch-tpnc="${tpnc}"]`).forEach((button) => {
      const name = button.dataset.watchName || `TPNC ${tpnc}`;
      button.classList.toggle("is-watched", watched);
      button.setAttribute("aria-pressed", String(watched));
      button.setAttribute("aria-label", watched ? `Remove ${name} from watchlist` : `Add ${name} to watchlist`);
      button.title = watched ? "Remove from watchlist" : "Add to watchlist";
      button.textContent = watched ? "★" : "☆";
    });
  }

  function announceWatch(message) {
    const status = $("watch-status");
    if (!status) return;
    status.textContent = "";
    window.setTimeout(() => {
      status.textContent = message;
    }, 20);
  }

  function toggleWatch(tpnc) {
    const id = TpncString(tpnc);
    if (!isValidTpnc(id)) return;
    const index = state.watchlist.findIndex((entry) => entry.tpnc === id);
    const adding = index < 0;
    if (adding) {
      state.watchlist.push({ tpnc: id, addedAt: new Date().toISOString(), inStoreCount: null, inStoreUpdatedAt: "" });
    } else {
      state.watchlist.splice(index, 1);
    }
    saveWatchlist();
    updateStarButtons(id);
    renderWatchlist();
    announceWatch(adding ? `Added product ${id} to watchlist.` : `Removed product ${id} from watchlist.`);
  }

  function showInStoreError(tpnc, message) {
    const errorBox = document.querySelector(`[data-instore-error="${tpnc}"]`);
    if (errorBox) {
      errorBox.textContent = message;
      errorBox.hidden = false;
    }
    const input = document.querySelector(`[data-instore-input="${tpnc}"]`);
    if (input) {
      input.setAttribute("aria-invalid", "true");
      input.focus();
    }
  }

  function saveInStoreCount(tpnc, rawValue) {
    const entry = state.watchlist.find((item) => item.tpnc === tpnc);
    if (!entry) return;
    const text = String(rawValue ?? "").trim();
    let count = null;
    if (text !== "") {
      if (!/^\d+$/.test(text)) {
        showInStoreError(tpnc, "Enter a whole number, 0 or more.");
        return;
      }
      count = Number(text);
      if (!Number.isSafeInteger(count) || count > 99999) {
        showInStoreError(tpnc, "Enter a whole number from 0 to 99,999.");
        return;
      }
    }
    entry.inStoreCount = count;
    entry.inStoreUpdatedAt = new Date().toISOString();
    saveWatchlist();
    renderWatchlist();
    announceWatch(count === null ? `Cleared in-store count for product ${tpnc}.` : `Saved in-store count ${count} for product ${tpnc}.`);
  }

  function parseTpncInput(value) {
    const text = String(value || "").trim();
    if (!text) return null;
    const linkMatch = text.match(/products\/(\d{6,12})(?:[/?#]|$)/i);
    if (linkMatch) return linkMatch[1];
    const codeMatch = text.match(/^(\d{6,12})$/);
    return codeMatch ? codeMatch[1] : null;
  }

  function buildPriceChecks() {
    if (state.priceChecks) return state.priceChecks;
    const checks = new Map();
    historyMonths().forEach((month) => {
      const data = historyMonthData(month.id);
      if (!data || !data.series) return;
      const scans = Array.isArray(data.scans) ? data.scans : [];
      Object.keys(data.series).forEach((tpnc) => {
        const series = data.series[tpnc];
        if (!series) return;
        const seen = expandRanges(series.seen).sort((a, b) => a - b);
        const events = (series.events || []).slice().sort((a, b) => Number(a[0]) - Number(b[0]));
        let eventPos = 0;
        let current = null;
        let check = checks.get(tpnc) || null;
        seen.forEach((scanIndex) => {
          while (eventPos < events.length && Number(events[eventPos][0]) <= scanIndex) {
            current = events[eventPos];
            eventPos += 1;
          }
          const scan = scans[scanIndex];
          const price = current ? numberOrNull(current[1]) : null;
          if (!scan || price === null) return;
          const at = scan.at || "";
          if (!check) {
            check = { tpnc, first: price, low: price, high: price, last: price, firstAt: at, lowAt: at, highAt: at, lastAt: at, points: 1 };
          } else {
            check.points += 1;
            check.last = price;
            check.lastAt = at;
            if (price < check.low - 0.004) {
              check.low = price;
              check.lowAt = at;
            }
            if (price > check.high + 0.004) {
              check.high = price;
              check.highAt = at;
            }
          }
        });
        if (check) checks.set(tpnc, check);
      });
    });
    checks.forEach((check) => {
      check.atLow = check.high > check.last + 0.004 && check.last <= check.low + 0.004;
      check.belowHigh = check.high > check.last + 0.004 ? check.high - check.last : 0;
    });
    state.priceChecks = checks;
    return checks;
  }

  function ensurePriceChecks() {
    if (state.priceChecks) return Promise.resolve(state.priceChecks);
    if (state.priceChecksPromise) return state.priceChecksPromise;
    state.priceChecksPromise = loadHistoryMonths()
      .then(() => buildPriceChecks())
      .catch(() => {
        state.priceChecksPromise = null;
        return null;
      });
    return state.priceChecksPromise;
  }

  function refreshAfterPriceChecks() {
    if (!state.priceChecks) return;
    if (state.mode === "all") renderAllProducts();
    else if (state.mode === "drops") renderDropsView();
    else renderProducts();
    renderWatchlist();
    renderVisitSummary();
  }

  function schedulePriceChecks() {
    if (state.priceChecks) {
      refreshAfterPriceChecks();
      return;
    }
    if (state.priceChecksScheduled) return;
    state.priceChecksScheduled = true;
    const connection = navigator.connection || {};
    const slowConnection = connection.saveData || /(^|-)2g$/.test(String(connection.effectiveType || ""));
    if (slowConnection) {
      // On slow or data-saving connections, price checks wait until the visitor opens a price chart or a time window.
      state.priceChecksScheduled = false;
      return;
    }
    const start = () => {
      state.priceChecksScheduled = false;
      ensurePriceChecks().then((checks) => {
        if (checks) refreshAfterPriceChecks();
      });
    };
    if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(start, { timeout: 3000 });
    else window.setTimeout(start, 300);
  }

  function latestSavedScanAt() {
    const history = manifestHistory();
    const candidates = [];
    if (history && history.latest_recorded_at) candidates.push(history.latest_recorded_at);
    if (state.snapshots.length) candidates.push(state.snapshots[state.snapshots.length - 1].scanned_at || "");
    let best = "";
    candidates.forEach((value) => {
      const ms = Date.parse(value);
      if (Number.isFinite(ms) && (!best || ms > Date.parse(best))) best = value;
    });
    // Only fall back to the page build time when no scan time is recorded.
    if (!best && window.TESCO_TRACKER_MANIFEST && window.TESCO_TRACKER_MANIFEST.generated_at) best = window.TESCO_TRACKER_MANIFEST.generated_at;
    return best;
  }

  function formatAge(hours) {
    if (!Number.isFinite(hours)) return "an unknown time";
    if (hours < 1) return "less than an hour";
    if (hours < 48) return `${Math.round(hours)} hours`;
    return `${Math.round(hours / 24)} days`;
  }

  function renderScanHealth() {
    const el = $("scan-health");
    if (!el) return;
    const latestAt = latestSavedScanAt();
    const ageHours = (Date.now() - Date.parse(latestAt)) / 3600000;
    const stale = !Number.isFinite(ageHours) || ageHours > STALE_AFTER_HOURS;
    const parts = [];
    if (stale) {
      parts.push(`Data may be out of date. Latest saved scan: ${formatTimestamp(latestAt)} (${formatAge(ageHours)} ago). The daily scan may have failed; the next good scan will update this page.`);
    } else {
      parts.push(`Data is current. Latest saved scan: ${formatTimestamp(latestAt)} (${formatAge(ageHours)} ago).`);
    }
    const latestSnapshot = state.snapshots.length ? state.snapshots[state.snapshots.length - 1] : null;
    const viewingOlder = Boolean(state.snapshotMeta && latestSnapshot && state.snapshotMeta.id !== latestSnapshot.id);
    if (viewingOlder) parts.push(`You are viewing an older snapshot from ${formatTimestamp(state.snapshotMeta.scanned_at)}.`);
    el.textContent = parts.join(" ");
    el.classList.toggle("is-stale", stale);
    el.classList.toggle("is-older", viewingOlder);
  }

  function buildShareUrl(base, params) {
    const search = new URLSearchParams();
    Object.keys(params || {}).forEach((key) => {
      const value = params[key];
      if (value === null || value === undefined || value === "" || value === false) return;
      search.set(key, value === true ? "1" : String(value));
    });
    const qs = search.toString();
    return `${window.location.origin}${window.location.pathname}#${base}${qs ? `?${qs}` : ""}`;
  }

  function hideShareBox(id) {
    const box = $(id);
    if (!box) return;
    box.hidden = true;
    box.innerHTML = "";
  }

  function showShareBox(id, url, label) {
    const box = $(id);
    if (!box) return;
    const inputId = `${id}-input`;
    box.innerHTML = `<label class="share-box__label" for="${inputId}">${escapeHtml(label)}</label>
      <div class="share-box__row">
        <input id="${inputId}" type="text" readonly value="${escapeHtml(url)}">
        <button type="button" class="ghost-btn" data-copy-target="${inputId}">Copy</button>
      </div>
      <p class="share-box__status" data-copy-status="${inputId}" role="status"></p>`;
    box.hidden = false;
    const input = $(inputId);
    if (input) {
      try {
        input.focus();
        input.select();
      } catch (error) {
        // Selection is a convenience only.
      }
    }
  }

  function copyInputText(inputId) {
    const input = $(inputId);
    if (!input) return;
    const status = document.querySelector(`[data-copy-status="${inputId}"]`);
    const mark = (message) => {
      if (status) status.textContent = message;
    };
    const text = input.value;
    const fallback = () => {
      try {
        input.focus();
        input.select();
        input.setSelectionRange(0, text.length);
      } catch (error) {
        // The text is already visible and can be copied by hand.
      }
      mark("Copy the selected text (Ctrl+C, or long-press on a phone, then Copy).");
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => mark("Copied."), fallback);
    } else {
      fallback();
    }
  }

  function toBase64Url(text) {
    const percent = encodeURIComponent(text);
    let binary = "";
    for (let index = 0; index < percent.length; index += 1) {
      if (percent[index] === "%") {
        binary += String.fromCharCode(parseInt(percent.slice(index + 1, index + 3), 16));
        index += 2;
      } else {
        binary += percent[index];
      }
    }
    return window.btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function fromBase64Url(code) {
    const padded = code.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (code.length % 4)) % 4);
    const binary = window.atob(padded);
    let percent = "";
    for (let index = 0; index < binary.length; index += 1) {
      const byte = binary.charCodeAt(index);
      if (byte > 127 || binary[index] === "%") percent += `%${byte.toString(16).padStart(2, "0")}`;
      else percent += binary[index];
    }
    return decodeURIComponent(percent);
  }

  function encodeWatchBackup(entries) {
    const rows = (entries || []).map((entry) => [
      entry.tpnc,
      Number.isInteger(entry.inStoreCount) && entry.inStoreCount >= 0 ? entry.inStoreCount : null,
      entry.inStoreUpdatedAt || "",
      entry.addedAt || "",
      entry.found ? 1 : 0,
    ]);
    return WATCH_BACKUP_PREFIX + toBase64Url(JSON.stringify(rows));
  }

  function decodeWatchBackup(text) {
    let value = String(text || "").trim();
    if (!value) return { entries: [], error: "Paste a backup code or a share link first." };
    if (/^https?:\/\//i.test(value)) {
      try {
        const url = new URL(value);
        value = (url.searchParams.get("watch") || "").trim();
        if (!value) {
          const hashQuery = String(url.hash || "").split("?")[1] || "";
          value = (new URLSearchParams(hashQuery).get("watch") || "").trim();
        }
      } catch (error) {
        return { entries: [], error: "That link could not be read." };
      }
    } else if (value.includes("watch=")) {
      const query = value.split("watch=")[1] || "";
      try {
        value = decodeURIComponent(query.split("&")[0] || "").trim();
      } catch (error) {
        return { entries: [], error: "That link could not be read." };
      }
    }
    value = value.replace(/\s+/g, "");
    if (!value) return { entries: [], error: "No watchlist code was found in that text." };
    if (!value.startsWith(WATCH_BACKUP_PREFIX)) return { entries: [], error: "This is not a watchlist backup code. A code starts with RTCW1." };
    let rows;
    try {
      rows = JSON.parse(fromBase64Url(value.slice(WATCH_BACKUP_PREFIX.length)));
    } catch (error) {
      return { entries: [], error: "This backup code is damaged or incomplete." };
    }
    if (!Array.isArray(rows)) return { entries: [], error: "This backup code has no watchlist items." };
    const entries = [];
    const seen = new Set();
    rows.forEach((row) => {
      if (!Array.isArray(row)) return;
      const tpnc = String(row[0] || "");
      if (!isValidTpnc(tpnc) || seen.has(tpnc)) return;
      seen.add(tpnc);
      let count = null;
      if (Number.isInteger(row[1]) && row[1] >= 0 && row[1] <= 99999) count = row[1];
      entries.push({
        tpnc,
        inStoreCount: count,
        inStoreUpdatedAt: typeof row[2] === "string" ? row[2] : "",
        addedAt: typeof row[3] === "string" ? row[3] : "",
        found: Boolean(row[4]),
      });
    });
    if (!entries.length) return { entries: [], error: "No valid product codes were found in this backup code." };
    return { entries, error: "" };
  }

  function mergeWatchEntries(entries) {
    let added = 0;
    let updated = 0;
    entries.forEach((incoming) => {
      const existing = state.watchlist.find((entry) => entry.tpnc === incoming.tpnc);
      if (!existing) {
        state.watchlist.push({
          tpnc: incoming.tpnc,
          addedAt: incoming.addedAt || new Date().toISOString(),
          inStoreCount: incoming.inStoreCount,
          inStoreUpdatedAt: incoming.inStoreUpdatedAt || "",
          found: Boolean(incoming.found),
        });
        added += 1;
        return;
      }
      if (existing.inStoreCount === null && incoming.inStoreCount !== null) {
        existing.inStoreCount = incoming.inStoreCount;
        existing.inStoreUpdatedAt = incoming.inStoreUpdatedAt || "";
        updated += 1;
      }
      if (!existing.found && incoming.found) {
        existing.found = true;
        updated += 1;
      }
    });
    if (added || updated) {
      saveWatchlist();
      state.watchlist.forEach((entry) => updateStarButtons(entry.tpnc));
      renderWatchlist();
    }
    return { added, updated };
  }

  function watchShareUrl() {
    const code = encodeWatchBackup(state.watchlist);
    return `${window.location.origin}${window.location.pathname}?watch=${encodeURIComponent(code)}#rtc`;
  }

  function setWatchToolsStatus(message) {
    const el = $("watch-tools-status");
    if (el) el.textContent = message;
  }

  function importWatchText(text) {
    const parsed = decodeWatchBackup(text);
    if (parsed.error) {
      setWatchToolsStatus(parsed.error);
      return false;
    }
    const result = mergeWatchEntries(parsed.entries);
    setWatchToolsStatus(
      result.added || result.updated
        ? `Imported ${formatNumber(parsed.entries.length)} item(s): ${formatNumber(result.added)} added, ${formatNumber(result.updated)} updated with a missing in-store count or tick.`
        : `All ${formatNumber(parsed.entries.length)} item(s) are already on your watchlist. Nothing changed.`
    );
    return true;
  }

  function maybeOfferWatchLink() {
    const box = $("watch-link-offer");
    if (!box) return;
    let watchParam = "";
    try {
      watchParam = new URLSearchParams(window.location.search).get("watch") || "";
    } catch (error) {
      watchParam = "";
    }
    if (!watchParam) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    const parsed = decodeWatchBackup(watchParam);
    if (parsed.error) {
      box.innerHTML = `<p>${escapeHtml(parsed.error)}</p><div class="watch-tools__row"><button type="button" class="ghost-btn" data-watch-link-ignore="1">Dismiss</button></div>`;
      box.hidden = false;
      return;
    }
    box.dataset.watchCode = watchParam;
    box.innerHTML = `<p><strong>This link has ${formatNumber(parsed.entries.length)} watched item(s).</strong> Add them to your watchlist? Items already on your list keep their own counts and ticks.</p>
      <div class="watch-tools__row"><button type="button" class="ghost-btn" data-watch-link-add="1">Add these items</button><button type="button" class="ghost-btn" data-watch-link-ignore="1">Ignore</button></div>`;
    box.hidden = false;
  }

  function clearWatchParam() {
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has("watch") && window.history && window.history.replaceState) {
        url.searchParams.delete("watch");
        window.history.replaceState(null, "", url.pathname + (url.search || "") + (url.hash || ""));
      }
    } catch (error) {
      // The offer stays dismissed for this view only.
    }
  }

  function storeTripStats() {
    let ticked = 0;
    let noPrice = 0;
    let totalCost = 0;
    const total = state.watchlist.length;
    state.watchlist.forEach((entry) => {
      if (!entry.found) return;
      ticked += 1;
      const current = state.currentMap.get(entry.tpnc);
      const old = state.previousMap.get(entry.tpnc);
      const price = numberOrNull(current ? current.price : old ? old.price : null);
      if (price === null) noPrice += 1;
      else totalCost += price;
    });
    return { ticked, total, noPrice, totalCost: Math.round(totalCost * 100) / 100 };
  }

  function renderStoreTrip() {
    const btn = $("store-mode-btn");
    const summary = $("store-trip-summary");
    if (btn) {
      btn.setAttribute("aria-pressed", String(state.storeMode));
      btn.textContent = state.storeMode ? "End store trip" : "Start store trip";
    }
    const aside = $("watchlist");
    if (aside) aside.classList.toggle("is-store-mode", state.storeMode);
    if (!summary) return;
    if (!state.storeMode) {
      summary.hidden = true;
      summary.innerHTML = "";
      return;
    }
    const stats = storeTripStats();
    summary.hidden = false;
    const costText = `${formatMoney(stats.totalCost)} at the latest saved prices${stats.noPrice ? `, plus ${formatNumber(stats.noPrice)} ticked item(s) with no saved price` : ""}`;
    summary.innerHTML = `<strong>Store trip: ${formatNumber(stats.ticked)} of ${formatNumber(stats.total)} item(s) ticked</strong> · ${escapeHtml(costText)}${stats.ticked ? ' <button type="button" class="ghost-btn store-trip__reset" data-store-reset="1">Clear ticks</button>' : ""}`;
  }

  function toggleFound(tpnc, checked) {
    const entry = state.watchlist.find((item) => item.tpnc === TpncString(tpnc));
    if (!entry) return;
    entry.found = Boolean(checked);
    saveWatchlist();
    renderWatchlist();
    announceWatch(checked ? `Ticked product ${entry.tpnc} as found in store.` : `Removed the found tick for product ${entry.tpnc}.`);
  }

  function watchlistChangesSince(visitMs) {
    const out = [];
    state.watchlist.forEach((entry) => {
      const item = reconstructHistory(entry.tpnc);
      const points = item.points.filter((point) => Number.isFinite(Date.parse(point.at)));
      if (points.length < 2) return;
      let before = null;
      let hasAfter = false;
      points.forEach((point) => {
        const ms = Date.parse(point.at);
        if (ms <= visitMs + 999) before = point;
        else hasAfter = true;
      });
      if (!before || !hasAfter) return;
      const after = points[points.length - 1];
      const bits = [];
      if (before.price !== null && before.price !== undefined && after.price !== null && after.price !== undefined && Math.abs(after.price - before.price) > 0.004) {
        bits.push(after.price < before.price ? `price down ${formatMoney(before.price - after.price)} to ${formatMoney(after.price)}` : `price up ${formatMoney(after.price - before.price)} to ${formatMoney(after.price)}`);
      }
      if (before.stock_status && after.stock_status && before.stock_status !== after.stock_status) {
        bits.push(`stock ${before.stock_status} → ${after.stock_status}`);
      }
      if (bits.length) {
        const name = item.meta && item.meta[0] ? item.meta[0] : `TPNC ${entry.tpnc}`;
        out.push(`${name}: ${bits.join("; ")}`);
      }
    });
    return out;
  }

  function renderVisitSummary() {
    const box = $("visit-summary");
    const text = $("visit-text");
    const dropsBtn = $("visit-drops");
    if (!box || !text) return;
    const lastVisit = state.lastVisit;
    if (!lastVisit || !Number.isFinite(Date.parse(lastVisit.at)) || state.storageUnavailable) {
      box.hidden = true;
      if (dropsBtn) dropsBtn.hidden = true;
      return;
    }
    box.hidden = false;
    const history = manifestHistory();
    if (dropsBtn) dropsBtn.hidden = !(history && history.latest_recorded_at);
    const visitMs = Date.parse(lastVisit.at);
    const visitLabel = formatTimestamp(lastVisit.at);
    const loaded = Boolean(history) && historyMonths().every((month) => historyMonthData(month.id));
    if (!history || !loaded) {
      text.textContent = `Last visit: ${visitLabel}. Loading saved scans to check what changed since then…`;
      if (!state.visitLoading && history && historyMonths().length) {
        state.visitLoading = true;
        ensurePriceChecks().then(() => {
          state.visitLoading = false;
          renderVisitSummary();
        });
      }
      return;
    }
    let newScans = 0;
    historyMonths().forEach((month) => {
      const data = historyMonthData(month.id);
      (Array.isArray(data && data.scans) ? data.scans : []).forEach((scan) => {
        const at = Date.parse(scan.at);
        if (Number.isFinite(at) && at > visitMs + 999) newScans += 1;
      });
    });
    let newDrops = 0;
    const latestMs = Date.parse(history.latest_recorded_at || "");
    if (Number.isFinite(latestMs) && visitMs < latestMs - 999) {
      newDrops = computeWindowDrops("visit").rows.length;
    }
    const watched = state.watchlist.length ? watchlistChangesSince(visitMs) : [];
    const parts = [`Last visit: ${visitLabel}.`];
    parts.push(newScans ? `${formatNumber(newScans)} new saved scan(s) since then.` : "No new saved scans since then.");
    if (newScans) parts.push(newDrops ? `${formatNumber(newDrops)} product(s) dropped in price since then.` : "No product dropped in price since then.");
    if (!state.watchlist.length) parts.push("Your watchlist is empty.");
    else if (watched.length) parts.push(`Watchlist: ${watched.slice(0, 3).join(" | ")}${watched.length > 3 ? ` (+${formatNumber(watched.length - 3)} more)` : ""}.`);
    else parts.push("No watched item changed price or stock since then.");
    text.textContent = parts.join(" ");
  }

  function manifestHistory() {
    return (state.store && state.store.history) || null;
  }

  function historyMonths() {
    const history = manifestHistory();
    return history && Array.isArray(history.months) ? history.months : [];
  }

  function historyMonthData(monthId) {
    const storeKey = state.store && state.store.key;
    const storeHistory = window[HISTORY_GLOBAL] && window[HISTORY_GLOBAL][storeKey];
    return (storeHistory && storeHistory[monthId]) || null;
  }

  function loadHistoryMonth(month) {
    return new Promise((resolve, reject) => {
      if (historyMonthData(month.id)) {
        resolve(month.id);
        return;
      }
      const existing = document.querySelector(`script[data-history-month="${String(month.id).replace(/"/g, "")}"]`);
      if (existing) {
        existing.addEventListener("load", () => resolve(month.id), { once: true });
        existing.addEventListener("error", () => reject(new Error(`Could not load ${month.script}.`)), { once: true });
        return;
      }
      const script = document.createElement("script");
      script.src = month.script;
      script.async = true;
      script.dataset.historyMonth = month.id;
      script.addEventListener(
        "load",
        () => {
          if (historyMonthData(month.id)) resolve(month.id);
          else reject(new Error(`History file ${month.script} loaded without month ${month.id}.`));
        },
        { once: true }
      );
      script.addEventListener("error", () => reject(new Error(`Could not load ${month.script}.`)), { once: true });
      document.head.appendChild(script);
    });
  }

  function loadHistoryMonths() {
    const months = historyMonths();
    if (!months.length) return Promise.resolve(false);
    if (state.historyPromise) return state.historyPromise;
    state.historyPromise = Promise.all(months.map((month) => loadHistoryMonth(month)))
      .then(() => true)
      .catch((error) => {
        state.historyPromise = null;
        throw error;
      });
    return state.historyPromise;
  }

  function expandRanges(ranges) {
    const out = [];
    if (!Array.isArray(ranges)) return out;
    ranges.forEach((item) => {
      if (Array.isArray(item) && item.length === 2) {
        const start = Number(item[0]);
        const end = Number(item[1]);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return;
        for (let index = start; index <= end; index += 1) out.push(index);
      } else if (Number.isFinite(Number(item))) {
        out.push(Number(item));
      }
    });
    return out;
  }

  function historyStockStatus(code) {
    const index = numberOrNull(code);
    return HISTORY_STOCK_CODES[index] || "UNKNOWN";
  }

  function reconstructHistory(tpnc) {
    const months = historyMonths();
    const points = [];
    let meta = null;
    months.forEach((month) => {
      const data = historyMonthData(month.id);
      if (!data || !data.series) return;
      if (data.catalog && data.catalog[tpnc]) meta = data.catalog[tpnc];
      const series = data.series[tpnc];
      if (!series) return;
      const scans = Array.isArray(data.scans) ? data.scans : [];
      const events = Array.isArray(series.events) ? series.events.slice().sort((a, b) => Number(a[0]) - Number(b[0])) : [];
      const seen = expandRanges(series.seen).sort((a, b) => a - b);
      let eventPos = 0;
      let current = null;
      seen.forEach((scanIndex) => {
        while (eventPos < events.length && Number(events[eventPos][0]) <= scanIndex) {
          current = events[eventPos];
          eventPos += 1;
        }
        const scan = scans[scanIndex];
        if (!current || !scan) return;
        const stockStatus = historyStockStatus(current[3]);
        points.push({
          at: scan.at || "",
          at_uk: scan.at_uk || "",
          scan_id: scan.id || "",
          kind: scan.kind || "",
          price: numberOrNull(current[1]),
          unit_price: numberOrNull(current[2]),
          stock_status: STOCK_STATUS_LABEL(stockStatus),
          stock_code: stockStatus,
          stock_qty: numberOrNull(current[4]),
          source: scan.kind === "store_all" ? "Full-store scan" : "Reduced to Clear snapshot",
        });
      });
    });
    points.sort((a, b) => String(a.at).localeCompare(String(b.at)) || String(a.scan_id).localeCompare(String(b.scan_id)));
    const deduped = [];
    points.forEach((point) => {
      const last = deduped[deduped.length - 1];
      if (last && last.at === point.at && last.scan_id === point.scan_id) return;
      deduped.push(point);
    });
    return { tpnc, meta: meta || ["", "", "", "", ""], points: deduped };
  }

  function STOCK_STATUS_LABEL(status) {
    return STOCK_LABELS[status] || STOCK_LABELS.UNKNOWN;
  }

  function latestFullScanRow(tpnc, latestFull) {
    const monthData = historyMonthData(latestFull.month);
    if (!monthData || !monthData.series || !monthData.catalog) return null;
    const scans = Array.isArray(monthData.scans) ? monthData.scans : [];
    let scanIndex = scans.findIndex((scan) => scan.id === latestFull.id && scan.kind === "store_all");
    if (scanIndex < 0) {
      for (let index = scans.length - 1; index >= 0; index -= 1) {
        if (scans[index].kind === "store_all") {
          scanIndex = index;
          break;
        }
      }
    }
    if (scanIndex < 0) return null;
    const series = monthData.series[tpnc];
    if (!series || !expandRanges(series.seen).includes(scanIndex)) return null;
    const events = (series.events || []).slice().sort((a, b) => Number(a[0]) - Number(b[0]));
    let state = null;
    for (let index = 0; index < events.length; index += 1) {
      if (Number(events[index][0]) <= scanIndex) state = events[index];
      else break;
    }
    if (!state) return null;
    const meta = monthData.catalog[tpnc] || ["", "", "", "", ""];
    return {
      tpnc,
      name: meta[0] || `TPNC ${tpnc}`,
      category_path: meta[1] || "",
      size: meta[2] || "",
      unit_of_measure: meta[3] || meta[2] || "",
      brand: meta[4] || "",
      price: numberOrNull(state[1]),
      unit_price: numberOrNull(state[2]),
      stock_status: historyStockStatus(state[3]),
      stock_quantity: numberOrNull(state[4]),
    };
  }

  function ensureAllProducts() {
    if (state.allProducts) return Promise.resolve(state.allProducts);
    if (state.allProductsPromise) return state.allProductsPromise;
    const history = manifestHistory();
    const latestFull = history && history.latest_full_scan;
    if (!latestFull) return Promise.resolve([]);
    const latestMonth = historyMonths().find((month) => month.id === latestFull.month);
    const monthLoad = latestMonth ? loadHistoryMonth(latestMonth) : loadHistoryMonths();
    state.allProductsPromise = monthLoad
      .then(() => {
        const monthData = historyMonthData(latestFull.month);
        const rows = [];
        if (monthData && monthData.series) {
          Object.keys(monthData.series).forEach((tpnc) => {
            const row = latestFullScanRow(tpnc, latestFull);
            if (row) rows.push(row);
          });
        }
        rows.sort((a, b) => String(a.name).localeCompare(String(b.name)) || String(a.tpnc).localeCompare(String(b.tpnc)));
        state.allProducts = rows;
        return rows;
      })
      .catch((error) => {
        state.allProductsPromise = null;
        throw error;
      });
    return state.allProductsPromise;
  }

  function moverHtml(row) {
    const drop = row.change < 0;
    const badge = drop ? `↓ ${formatMoney(Math.abs(row.change))}` : `↑ ${formatMoney(row.change)}`;
    const pct = `${drop ? "−" : "+"}${Math.abs(Number(row.percent) || 0).toFixed(1)}%`;
    const size = row.size ? ` · ${escapeHtml(row.size)}` : "";
    const category = row.category_path ? ` · ${escapeHtml(row.category_path)}` : "";
    const check = priceCheckFor(row.tpnc);
    const flag =
      check && check.atLow
        ? `<span class="mover__flag" title="${escapeHtml(priceCheckTitle(check))}">Lowest saved price</span>`
        : check && check.belowHigh > 0.004
        ? `<span class="mover__flag mover__flag--soft">↓ ${escapeHtml(formatMoney(check.belowHigh))} from saved high</span>`
        : "";
    return `<button type="button" class="mover" data-history-tpnc="${escapeHtml(row.tpnc)}" title="Open saved price history">
      <span class="mover__top"><span class="mover__name">${escapeHtml(row.name || `TPNC ${row.tpnc}`)}</span><span class="mover__badge ${drop ? "is-drop" : "is-rise"}">${badge} · ${pct}</span></span>
      <span class="mover__meta">TPNC ${escapeHtml(row.tpnc)}${size}${category}</span>
      <span class="mover__prices">${formatMoney(row.from_price)} → <strong>${formatMoney(row.to_price)}</strong> <span class="mover__when">${escapeHtml(formatShortDate(row.from_at))} → ${escapeHtml(formatShortDate(row.to_at))}</span>${flag}</span>
    </button>`;
  }

  function renderMoverList(containerId, rows, direction) {
    const container = $(containerId);
    if (!container) return;
    if (!Array.isArray(rows) || !rows.length) {
      container.innerHTML = `<p class="history-empty">${
        direction === "drop"
          ? "No price drops are recorded between the latest saved scan and the saved scan before it yet."
          : "No price rises are recorded between the latest saved scan and the saved scan before it yet."
      }</p>`;
      return;
    }
    container.innerHTML = rows.map(moverHtml).join("");
  }

  function loadDropsFile() {
    if (state.drops.fileData !== undefined) return Promise.resolve(state.drops.fileData);
    if (state.drops.filePromise) return state.drops.filePromise;
    const history = manifestHistory();
    const file = history && history.drops_file;
    if (!file) {
      state.drops.fileData = null;
      return Promise.resolve(null);
    }
    state.drops.filePromise = new Promise((resolve) => {
      const script = document.createElement("script");
      script.src = file;
      script.async = true;
      script.dataset.dropsFile = "1";
      const finish = (data) => {
        state.drops.fileData = data || null;
        resolve(state.drops.fileData);
      };
      script.addEventListener("load", () => {
        const storeData = window.TESCO_TRACKER_DROPS && state.store ? window.TESCO_TRACKER_DROPS[state.store.key] : null;
        finish(storeData && Array.isArray(storeData.drops) ? storeData : null);
      });
      script.addEventListener("error", () => finish(null));
      document.head.appendChild(script);
    });
    return state.drops.filePromise;
  }

  // Price drops for the latest two saved scans per product, or since a cutoff time.
  function computeWindowDrops(win) {
    if (state.drops.windowCache.has(win)) return state.drops.windowCache.get(win);
    const history = manifestHistory();
    const latestAt = history ? history.latest_recorded_at : "";
    const latestMs = Date.parse(latestAt);
    let cutoffAt = "";
    let cutoffMs = NaN;
    if (win === "first") {
      cutoffAt = history.first_recorded_at || "";
      cutoffMs = Date.parse(cutoffAt);
    } else if (win === "visit") {
      cutoffAt = state.lastVisit ? state.lastVisit.at : "";
      cutoffMs = Date.parse(cutoffAt);
    } else if (win === "7d" || win === "30d") {
      const days = win === "7d" ? 7 : 30;
      cutoffAt = Number.isFinite(latestMs) ? new Date(latestMs - days * 86400000).toISOString() : "";
      cutoffMs = Date.parse(cutoffAt);
    }
    const result = { rows: [], cutoffAt, coveredFrom: history ? history.first_recorded_at || "" : "", empty: "" };
    const cache = (value) => {
      state.drops.windowCache.set(win, value);
      return value;
    };
    if (!history || !Number.isFinite(latestMs)) return cache({ ...result, empty: "no-history" });
    if (win === "visit") {
      if (!Number.isFinite(cutoffMs)) return cache({ ...result, empty: "no-visit" });
      if (cutoffMs >= latestMs - 999) return cache({ ...result, empty: "no-new-scan" });
    }

    const pointsByTpnc = new Map();
    const metaByTpnc = new Map();
    historyMonths().forEach((month) => {
      const data = historyMonthData(month.id);
      if (!data || !data.series) return;
      const scans = Array.isArray(data.scans) ? data.scans : [];
      const catalog = data.catalog || {};
      Object.keys(data.series).forEach((tpnc) => {
        const series = data.series[tpnc];
        if (!series) return;
        if (catalog[tpnc]) metaByTpnc.set(tpnc, catalog[tpnc]);
        const scansSeen = expandRanges(series.seen).sort((a, b) => a - b);
        const events = (series.events || []).slice().sort((a, b) => Number(a[0]) - Number(b[0]));
        let eventPos = 0;
        let current = null;
        let points = pointsByTpnc.get(tpnc);
        for (const scanIndex of scansSeen) {
          while (eventPos < events.length && Number(events[eventPos][0]) <= scanIndex) {
            current = events[eventPos];
            eventPos += 1;
          }
          const scan = scans[scanIndex];
          const price = current ? numberOrNull(current[1]) : null;
          if (!scan || price === null) continue;
          if (!points) {
            points = [];
            pointsByTpnc.set(tpnc, points);
          }
          points.push({ at: scan.at || "", price, stock_status: historyStockStatus(current[3]) });
        }
      });
    });

    const rows = [];
    pointsByTpnc.forEach((rawPoints, tpnc) => {
      const points = rawPoints.slice().sort((a, b) => String(a.at).localeCompare(String(b.at)));
      if (points.length < 2) return;
      const last = points[points.length - 1];
      const lastMs = Date.parse(last.at);
      if (!Number.isFinite(lastMs) || lastMs < latestMs - 999) return;
      let ref = null;
      if (win === "latest") {
        ref = points[points.length - 2];
      } else if (win === "first") {
        ref = points[0];
      } else if (win === "visit") {
        for (const point of points) {
          if (point === last) break;
          if (Date.parse(point.at) <= cutoffMs + 999) ref = point;
          else break;
        }
      } else {
        for (const point of points) {
          if (point === last) break;
          if (Date.parse(point.at) <= cutoffMs + 999) ref = point;
          else break;
        }
        if (!ref) ref = points[0];
      }
      if (!ref || ref === last) return;
      const change = Math.round((last.price - ref.price) * 100) / 100;
      if (change >= -0.004 || ref.price <= 0) return;
      const meta = metaByTpnc.get(tpnc) || ["", "", "", "", ""];
      rows.push({
        tpnc,
        name: meta[0] || `TPNC ${tpnc}`,
        category_path: meta[1] || "",
        size: meta[2] || "",
        unit_of_measure: meta[3] || meta[2] || "",
        brand: meta[4] || "",
        from_price: Math.round(ref.price * 100) / 100,
        to_price: Math.round(last.price * 100) / 100,
        change,
        percent: Math.round((change / ref.price) * 1000) / 10,
        from_at: ref.at,
        to_at: last.at,
        current_price: Math.round(last.price * 100) / 100,
        stock_status: last.stock_status,
        scan_count: points.length,
      });
    });
    rows.sort((a, b) => a.change - b.change || String(a.tpnc).localeCompare(String(b.tpnc)));
    return cache({ ...result, rows });
  }

  function syncDropsControls(rows) {
    const winSel = $("drops-window");
    if (winSel) {
      const wantsVisit = Boolean(state.lastVisit && state.lastVisit.at);
      const visitOption = Array.from(winSel.options).find((option) => option.value === "visit");
      if (wantsVisit && !visitOption) winSel.add(new Option("Since your last visit", "visit"));
      if (!wantsVisit && visitOption) visitOption.remove();
      if (!Array.from(winSel.options).some((option) => option.value === state.drops.window)) state.drops.window = "latest";
      winSel.value = state.drops.window;
    }
    const catSel = $("drops-category");
    if (catSel) {
      const counts = new Map();
      rows.forEach((row) => {
        const name = allCategory(row);
        counts.set(name, (counts.get(name) || 0) + 1);
      });
      catSel.replaceChildren();
      catSel.add(new Option(`All categories (${formatNumber(rows.length)})`, "all"));
      Array.from(counts.keys())
        .sort((a, b) => a.localeCompare(b))
        .forEach((name) => catSel.add(new Option(`${name} (${formatNumber(counts.get(name))})`, name)));
      if (!Array.from(catSel.options).some((option) => option.value === state.drops.category)) state.drops.category = "all";
      catSel.value = state.drops.category;
    }
    const stockBox = $("drops-instock");
    if (stockBox) stockBox.checked = Boolean(state.drops.inStockOnly);
  }

  function dropsNoteText(win, shown, total, capped) {
    const history = manifestHistory();
    if (win === "latest") {
      let text = "Products whose price fell between the latest saved scan and the saved scan before it.";
      if (capped) text += " The 20 biggest drops are listed. Use the button to load every drop from the saved price history.";
      else if (total) text += ` ${formatNumber(total)} drop(s) saved.`;
      return text + " Biggest drop first.";
    }
    if (win === "first") {
      return `Products whose price now is lower than the first saved price for that product, from ${formatTimestamp(history.first_recorded_at)}. Biggest drop first.`;
    }
    if (win === "visit") {
      return `Products whose price now is lower than the latest saved price at or before your last visit. Biggest drop first.`;
    }
    const days = win === "7d" ? 7 : 30;
    const cutoffAt = new Date(Date.parse(history.latest_recorded_at) - days * 86400000).toISOString();
    let text = `Products whose price now is lower than the latest saved price at or before ${formatTimestamp(cutoffAt)}. `;
    if (Date.parse(cutoffAt) <= Date.parse(history.first_recorded_at)) {
      text += `Saved scans start ${formatTimestamp(history.first_recorded_at)}, so this window covers all saved scans. `;
    }
    return text + "Biggest drop first.";
  }

  function renderDropsView() {
    const list = $("drops-list");
    if (!list) return;
    const history = manifestHistory();
    const win = state.drops.window;
    const meta = $("drops-meta");
    const note = $("drops-note");
    const count = $("drops-count");
    const loadAllBtn = $("drops-load-all");
    const windowLabel = DROPS_WINDOW_LABELS[win] || DROPS_WINDOW_LABELS.latest;
    if (meta) {
      meta.textContent = history && history.scan_count
        ? `${formatNumber(history.scan_count)} saved scan(s) · latest saved scan ${formatTimestamp(history.latest_recorded_at)} · ${windowLabel}`
        : "No saved scans yet";
    }
    if (!history) {
      syncDropsControls([]);
      if (note) note.textContent = "No saved price history yet.";
      if (count) count.textContent = "";
      if (loadAllBtn) loadAllBtn.hidden = true;
      list.innerHTML = '<p class="history-empty drops-empty"><strong>No price drops have been recorded yet.</strong> A drop needs two saved scans with different prices for the same product. The next saved scans can add the first drop.</p>';
      return;
    }

    state.drops.error = "";
    let allRows = [];
    let capped = false;
    let specialEmpty = "";
    let needsFile = win === "latest" && !state.drops.loadAll;

    if (needsFile && state.drops.fileData === undefined) {
      if (note) note.textContent = "Loading saved price drops… Biggest drop first.";
      if (count) count.textContent = "";
      if (loadAllBtn) loadAllBtn.hidden = true;
      syncDropsControls(Array.isArray(history.top_drops) ? history.top_drops : []);
      list.innerHTML = '<p class="history-empty drops-empty">Loading saved price drops…</p>';
      loadDropsFile().then(() => renderDropsView());
      return;
    }

    if (needsFile && state.drops.fileData) {
      allRows = state.drops.fileData.drops;
    } else if (win === "latest" && !state.drops.loadAll) {
      allRows = Array.isArray(history.top_drops) ? history.top_drops : [];
      capped = allRows.length >= 20;
    } else {
      if (!state.historyPromise && !historyMonths().every((month) => historyMonthData(month.id))) {
        if (!state.drops.loading) {
          state.drops.loading = true;
          if (note) note.textContent = "Loading saved price history for this time window…";
          if (count) count.textContent = "";
          if (loadAllBtn) loadAllBtn.hidden = true;
          syncDropsControls([]);
          list.innerHTML = '<p class="history-empty drops-empty">Loading saved price history…</p>';
          loadHistoryMonths()
            .then(() => {
              state.drops.loading = false;
              ensurePriceChecks();
              renderDropsView();
            })
            .catch((error) => {
              state.drops.loading = false;
              state.drops.error = error.message || "Could not load the saved price history.";
              renderDropsView();
            });
        }
        return;
      }
      const computed = computeWindowDrops(win);
      allRows = computed.rows;
      specialEmpty = computed.empty || "";
      if (!state.priceChecks) {
        ensurePriceChecks().then((checks) => {
          if (checks && state.mode === "drops") renderDropsView();
        });
      }
    }

    syncDropsControls(allRows);
    if (loadAllBtn) loadAllBtn.hidden = !(win === "latest" && capped && !state.drops.loadAll);
    if (note) note.textContent = dropsNoteText(win, 0, allRows.length, capped);

    const shown = allRows.filter((row) => {
      if (state.drops.category !== "all" && allCategory(row) !== state.drops.category) return false;
      if (state.drops.inStockOnly && String(row.stock_status || "").toUpperCase() !== "IN_STOCK") return false;
      return true;
    });
    const filtered = state.drops.category !== "all" || state.drops.inStockOnly;
    if (count) {
      if (!allRows.length) count.textContent = "";
      else if (filtered) count.textContent = `Showing ${formatNumber(shown.length)} of ${formatNumber(allRows.length)} drop(s). Click a product for its saved price history.`;
      else count.textContent = `${formatNumber(shown.length)} drop(s). Click a product for its saved price history.`;
    }

    if (state.drops.error) {
      list.innerHTML = `<p class="history-empty drops-empty"><strong>Could not load the saved price history.</strong> ${escapeHtml(state.drops.error)}</p>`;
      return;
    }
    if (!allRows.length) {
      if (specialEmpty === "no-new-scan") {
        list.innerHTML = '<p class="history-empty drops-empty"><strong>No saved scan is newer than your last visit yet.</strong> The next saved scan can add price drops since then.</p>';
      } else if (specialEmpty === "no-visit") {
        list.innerHTML = '<p class="history-empty drops-empty"><strong>No earlier visit time is saved in this browser.</strong> Open the page once, then come back after a new saved scan.</p>';
      } else {
        list.innerHTML =
          '<p class="history-empty drops-empty"><strong>No price drops have been recorded yet.</strong> A drop needs two saved scans with different prices for the same product. The next saved scans can add the first drop.</p>';
      }
      return;
    }
    if (!shown.length) {
      list.innerHTML = '<p class="history-empty drops-empty">No drops match these filters. Change the category or online stock filter.</p>';
      return;
    }
    list.innerHTML = shown.map(moverHtml).join("");
  }

  function allCategory(row) {
    const path = String(row.category_path || "").trim();
    if (!path) return "No category";
    return path.split(">")[0].trim() || "No category";
  }

  function populateAllCategories() {
    const select = $("all-category");
    if (!select || !state.allProducts) return;
    const counts = new Map();
    state.allProducts.forEach((row) => {
      const name = allCategory(row);
      counts.set(name, (counts.get(name) || 0) + 1);
    });
    const names = Array.from(counts.keys()).sort((a, b) => a.localeCompare(b));
    select.replaceChildren();
    select.add(new Option(`All categories (${formatNumber(state.allProducts.length)})`, "all"));
    names.forEach((name) => select.add(new Option(`${name} (${formatNumber(counts.get(name))})`, name)));
    if (names.includes(state.all.category)) {
      select.value = state.all.category;
    } else {
      state.all.category = "all";
      select.value = "all";
    }
  }

  function priceCheckFlagHtml(tpnc) {
    const check = priceCheckFor(tpnc);
    if (!check) return "";
    if (check.atLow) {
      return `<span class="history-result__flag" title="${escapeHtml(priceCheckTitle(check))}">Lowest saved price</span>`;
    }
    if (check.belowHigh > 0.004) {
      return `<span class="history-result__flag history-result__flag--soft">↓ ${escapeHtml(formatMoney(check.belowHigh))} from saved high</span>`;
    }
    return "";
  }

  function allProductRowHtml(row) {
    const unit =
      row.unit_price !== null && row.unit_price !== undefined
        ? `${formatMoney(row.unit_price)} / ${escapeHtml(row.unit_of_measure || "each")}`
        : "—";
    return `<button type="button" class="history-result" data-history-tpnc="${escapeHtml(row.tpnc)}">
      <span class="history-result__main"><strong>${escapeHtml(row.name)}</strong><span>TPNC ${escapeHtml(row.tpnc)}${row.size ? ` · ${escapeHtml(row.size)}` : ""}${row.brand ? ` · ${escapeHtml(row.brand)}` : ""}</span></span>
      <span class="history-result__meta">${escapeHtml(row.category_path || "No category")}<span>${stockChip(row.stock_status, row.stock_quantity)}</span></span>
      <span class="history-result__price"><strong>${formatMoney(row.price)}</strong><span>${unit}</span>${priceCheckFlagHtml(row.tpnc)}</span>
    </button>`;
  }

  function renderAllProducts() {
    const status = $("all-status");
    const results = $("all-results");
    const more = $("all-more");
    if (!status || !results) return;
    const history = manifestHistory();
    if (!history || !history.latest_full_scan) {
      results.innerHTML = "";
      if (more) more.hidden = true;
      status.textContent = "No full-store scan has been saved yet. The next daily scan will add every product it reaches.";
      return;
    }
    if (!state.allProducts) {
      status.textContent = "Loading the latest full-store scan…";
      results.innerHTML = "";
      if (more) more.hidden = true;
      ensureAllProducts()
        .then(() => {
          populateAllCategories();
          renderAllProducts();
        })
        .catch((error) => {
          status.textContent = `Could not load the full-store catalog. ${error.message || ""}`;
        });
      return;
    }

    const meta = $("all-meta");
    if (meta) {
      const full = history.latest_full_scan;
      meta.textContent = `Latest full-store scan ${formatTimestamp(full.at)} · ${formatNumber(state.allProducts.length)} products saved`;
    }

    const tokens = state.all.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const filtered = state.allProducts.filter((row) => {
      if (state.all.category !== "all" && allCategory(row) !== state.all.category) return false;
      if (state.all.stock !== "all" && normalizeStock(row.stock_status) !== state.all.stock) return false;
      if (tokens.length) {
        const haystack = [row.name, row.tpnc, row.brand, row.category_path, row.size, row.unit_of_measure]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (!tokens.every((token) => haystack.includes(token))) return false;
      }
      return true;
    });

    const byName = (a, b) => String(a.name || "").localeCompare(String(b.name || "")) || String(a.tpnc).localeCompare(String(b.tpnc));
    const rows = filtered.slice();
    rows.sort((a, b) => {
      if (state.all.sort === "price-asc" || state.all.sort === "price-desc") {
        const priceA = numberOrNull(a.price);
        const priceB = numberOrNull(b.price);
        if (priceA === null && priceB === null) return byName(a, b);
        if (priceA === null) return 1;
        if (priceB === null) return -1;
        const difference = state.all.sort === "price-asc" ? priceA - priceB : priceB - priceA;
        return Math.abs(difference) > 0.0001 ? difference : byName(a, b);
      }
      if (state.all.sort === "unit-asc") {
        const unitA = numberOrNull(a.unit_price);
        const unitB = numberOrNull(b.unit_price);
        if (unitA === null && unitB === null) return byName(a, b);
        if (unitA === null) return 1;
        if (unitB === null) return -1;
        const difference = unitA - unitB;
        return Math.abs(difference) > 0.0001 ? difference : byName(a, b);
      }
      return byName(a, b);
    });

    const total = rows.length;
    const shown = rows.slice(0, state.all.limit);
    if (!total) {
      results.innerHTML = '<p class="history-empty">No saved product matches these filters. Change the search, category or stock filter.</p>';
    } else {
      results.innerHTML = shown.map(allProductRowHtml).join("");
    }
    status.textContent = total
      ? `Showing ${formatNumber(shown.length)} of ${formatNumber(total)} product(s). Click a product for its saved price history.`
      : "0 products match these filters.";
    if (more) {
      more.hidden = total <= shown.length;
      more.textContent = `Show more products (${formatNumber(Math.max(total - shown.length, 0))} more)`;
    }
  }

  function setMode(mode, options = {}) {
    const next = mode === "all" || mode === "drops" ? mode : "rtc";
    state.mode = next;
    hideShareBox("all-share-box");
    hideShareBox("drops-share-box");
    hideShareBox("snapshot-share-box");
    document.querySelectorAll("[data-entry]").forEach((button) => {
      button.setAttribute("aria-pressed", String(button.dataset.entry === next));
    });
    document.querySelectorAll("[data-view-group]").forEach((section) => {
      section.hidden = section.dataset.viewGroup !== next;
    });
    const hash = next === "rtc" ? "" : `#${next}`;
    if (!options.fromHash && window.location.hash !== hash) {
      if (hash) {
        window.location.hash = hash;
      } else if (window.history && window.history.replaceState) {
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
      }
    }
    if (next === "all") {
      state.all.limit = 100;
      renderAllProducts();
    } else if (next === "drops") {
      renderDropsView();
    }
    if (!options.skipScroll) {
      const target = next === "all" ? $("all-products-view") : next === "drops" ? $("price-drops-view") : $("products");
      if (target && target.scrollIntoView) {
        const reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        target.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
      }
    }
  }

  function savedHistoryIndex() {
    if (state.savedSearchIndex) return state.savedSearchIndex;
    const metas = new Map();
    const codes = new Set();
    historyMonths().forEach((month) => {
      const data = historyMonthData(month.id);
      if (!data) return;
      const catalog = data.catalog || {};
      Object.keys(catalog).forEach((tpnc) => metas.set(tpnc, catalog[tpnc]));
      Object.keys(data.series || {}).forEach((tpnc) => codes.add(tpnc));
    });
    const entries = Array.from(codes).map((tpnc) => {
      const meta = metas.get(tpnc) || ["", "", "", "", ""];
      const name = meta[0] || "";
      return {
        tpnc,
        nameLower: name.toLowerCase(),
        search: [name, meta[1], meta[2], meta[4], tpnc].filter(Boolean).join(" ").toLowerCase(),
      };
    });
    state.savedSearchIndex = entries;
    return entries;
  }

  function searchSavedHistoryByName(query) {
    const whole = String(query || "").trim().replace(/\s+/g, " ").toLowerCase();
    const tokens = whole.split(" ").filter(Boolean);
    if (!tokens.length) return [];
    const rank = (entry) => {
      if (entry.nameLower === whole) return 0;
      if (entry.nameLower.startsWith(whole)) return 1;
      if (entry.nameLower.includes(whole)) return 2;
      return 3;
    };
    return savedHistoryIndex()
      .filter((entry) => tokens.every((token) => entry.search.includes(token)))
      .sort((a, b) => rank(a) - rank(b) || a.nameLower.localeCompare(b.nameLower) || a.tpnc.localeCompare(b.tpnc));
  }

  function lookupCardHtml(tpnc) {
    const item = reconstructHistory(tpnc);
    const points = item.points;
    if (!points.length) return "";
    const meta = item.meta || [];
    const latest = points[points.length - 1];
    const unitOfMeasure = meta[3] || meta[2] || "each";
    const unit =
      latest.unit_price !== null && latest.unit_price !== undefined
        ? `${formatMoney(latest.unit_price)} / ${escapeHtml(unitOfMeasure)}`
        : "—";
    const inRtcNow = Boolean(state.currentMap && state.currentMap.has(tpnc));
    const tag = inRtcNow
      ? '<span class="lookup-tag">In the current Reduced to Clear list</span>'
      : '<span class="lookup-tag lookup-tag--not-rtc">Not in the current Reduced to Clear list</span>';
    return `<button type="button" class="history-result" data-history-tpnc="${escapeHtml(tpnc)}" title="Open saved price history">
      <span class="history-result__main"><strong>${escapeHtml(meta[0] || `TPNC ${tpnc}`)}</strong><span>TPNC ${escapeHtml(tpnc)}${meta[2] ? ` · ${escapeHtml(meta[2])}` : ""}${meta[4] ? ` · ${escapeHtml(meta[4])}` : ""}</span></span>
      <span class="history-result__meta">${escapeHtml(meta[1] || "No category")}${tag}<span>${stockChip(latest.stock_code, latest.stock_qty)}</span></span>
      <span class="history-result__price"><strong>${formatMoney(latest.price)}</strong><span>${unit}</span>${priceCheckFlagHtml(tpnc)}</span>
    </button>
    <div class="lookup-actions"><button type="button" class="ghost-btn lookup-open" data-history-tpnc="${escapeHtml(tpnc)}">Open price chart</button></div>`;
  }

  async function runSavedLookup(raw) {
    const note = $("all-lookup-note");
    const result = $("all-lookup-result");
    if (!note || !result) return;
    const seq = (state.lookupSeq || 0) + 1;
    state.lookupSeq = seq;
    const text = String(raw || "").trim();
    const tpnc = parseTpncInput(text);
    if (!tpnc) {
      const query = text.replace(/\s+/g, " ").trim();
      result.innerHTML = "";
      if (query.length < 2) {
        note.textContent = query
          ? "Type at least 2 characters of a product name, or enter a product code or Tesco product link."
          : "Enter a product name, a numeric product code (6–12 digits) or a Tesco product link.";
        return;
      }
      note.textContent = `Searching the saved price history for “${query}”…`;
      const history = manifestHistory();
      if (!history || !history.months || !history.months.length) {
        note.textContent = "No saved price history is in the manifest yet.";
        return;
      }
      try {
        await loadHistoryMonths();
      } catch (error) {
        if (seq !== state.lookupSeq) return;
        note.textContent = `Could not load the saved price history. ${error.message || ""}`.trim();
        return;
      }
      if (seq !== state.lookupSeq) return;
      if (!state.priceChecks) buildPriceChecks();
      const matches = searchSavedHistoryByName(query);
      if (!matches.length) {
        note.textContent = `No saved product name matches “${query}” in the saved price history. Saved scans cover ${formatNumber(history.product_count)} product(s). Check the spelling, or try a product code or Tesco link.`;
        return;
      }
      const limit = 20;
      const cards = matches.slice(0, limit).map((entry) => lookupCardHtml(entry.tpnc)).filter(Boolean);
      result.innerHTML = cards.map((html) => `<div class="lookup-result-item">${html}</div>`).join("");
      if (matches.length > limit) {
        result.innerHTML += `<p class="history-empty">Showing the first ${formatNumber(cards.length)} of ${formatNumber(matches.length)} matches. Add another word to narrow the list, or use the product code for one product.</p>`;
      }
      note.textContent = `Found ${formatNumber(matches.length)} saved product(s) matching “${query}”${
        matches.length > limit ? ` (showing the first ${formatNumber(cards.length)})` : ""
      } in the saved price history. Click a result or “Open price chart” to see its saved history. Stock is from the latest saved scan, not live.`;
      return;
    }
    result.innerHTML = "";
    note.textContent = `Looking up product ${tpnc} in the saved price history…`;
    const history = manifestHistory();
    if (!history || !history.months || !history.months.length) {
      note.textContent = "No saved price history is in the manifest yet.";
      return;
    }
    try {
      await loadHistoryMonths();
    } catch (error) {
      if (seq !== state.lookupSeq) return;
      note.textContent = `Could not load the saved price history. ${error.message || ""}`.trim();
      return;
    }
    if (seq !== state.lookupSeq) return;
    const item = reconstructHistory(tpnc);
    const points = item.points;
    if (!points.length) {
      const inRtcNow = Boolean(state.currentMap && state.currentMap.has(tpnc));
      note.textContent = inRtcNow
        ? `Product ${tpnc} is in the current Reduced to Clear snapshot, but no saved price history was found for it.`
        : `Product ${tpnc} is not in the saved price history. Saved scans cover ${formatNumber(history.product_count)} product(s). Check the code, or try again after the next scan.`;
      return;
    }
    if (!state.priceChecks) buildPriceChecks();
    const meta = item.meta || [];
    const first = points[0];
    const latest = points[points.length - 1];
    const fullCount = points.filter((point) => point.kind === "store_all").length;
    const rtcCount = points.length - fullCount;
    const scanBits = [];
    if (fullCount) scanBits.push(`${formatNumber(fullCount)} full-store scan(s)`);
    if (rtcCount) scanBits.push(`${formatNumber(rtcCount)} Reduced to Clear snapshot(s)`);
    const scansText = `${formatNumber(points.length)} saved scan(s)${scanBits.length ? `: ${scanBits.join(", ")}` : ""}`;
    result.innerHTML = `<div class="lookup-result-item">${lookupCardHtml(tpnc)}</div>`;
    note.textContent = `Found TPNC ${tpnc} in the saved price history: ${scansText}. First recorded ${formatTimestamp(first.at)}, latest ${formatTimestamp(latest.at)}${latest.source ? `, from a ${latest.source.toLowerCase()}` : ""}. Stock is from that saved scan, not live. Click the result or the button to open its price chart.`;
  }

  function renderHistoryResults() {
    const note = $("history-search-note");
    const results = $("history-results");
    if (!note || !results) return;
    const query = ($("history-search") && $("history-search").value) || "";
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const history = manifestHistory();
    if (!tokens.length || query.trim().length < 2) {
      results.innerHTML = "";
      note.textContent = history && history.latest_full_scan
        ? "Type at least 2 characters to load the saved full-store catalog."
        : "No full-store scan has been saved yet. The next daily scan will add every product it reaches.";
      return;
    }
    if (!history || !history.latest_full_scan) {
      results.innerHTML = "";
      note.textContent = "No full-store scan has been saved yet. The next daily scan will add every product it reaches.";
      return;
    }
    if (!state.allProducts) {
      note.textContent = "Loading saved full-store scan…";
      results.innerHTML = "";
      return;
    }
    const matches = state.allProducts.filter((row) => {
      const haystack = [row.name, row.tpnc, row.brand, row.category_path, row.size, row.unit_of_measure]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    });
    note.textContent = `${formatNumber(matches.length)} match(es) in the latest full-store scan (${formatNumber(state.allProducts.length)} products saved). Click a product for its saved price history.`;
    const shown = matches.slice(0, 60);
    results.innerHTML = shown
      .map((row) => {
        const unit =
          row.unit_price !== null && row.unit_price !== undefined
            ? `${formatMoney(row.unit_price)} / ${escapeHtml(row.unit_of_measure || "each")}`
            : "—";
        return `<button type="button" class="history-result" data-history-tpnc="${escapeHtml(row.tpnc)}">
          <span class="history-result__main"><strong>${escapeHtml(row.name)}</strong><span>TPNC ${escapeHtml(row.tpnc)}${row.size ? ` · ${escapeHtml(row.size)}` : ""}${row.brand ? ` · ${escapeHtml(row.brand)}` : ""}</span></span>
          <span class="history-result__meta">${escapeHtml(row.category_path || "No category")}<span>${stockChip(row.stock_status, row.stock_quantity)}</span></span>
          <span class="history-result__price"><strong>${formatMoney(row.price)}</strong><span>${unit}</span>${priceCheckFlagHtml(row.tpnc)}</span>
        </button>`;
      })
      .join("");
    if (!matches.length) {
      results.innerHTML = '<p class="history-empty">No saved product in the latest full-store scan matches that search.</p>';
    } else if (matches.length > shown.length) {
      results.innerHTML += `<p class="history-empty">Showing the first ${shown.length} of ${formatNumber(matches.length)} matches. Add a word or product code to narrow the list.</p>`;
    }
  }

  function renderHistorySection() {
    const history = manifestHistory();
    const note = $("history-note");
    const meta = $("history-meta");
    if (note) {
      note.textContent =
        "Price history uses only scans this tracker saved. Each chart states its first recorded date and the number of saved scans. No earlier prices are invented.";
    }
    if (meta) {
      if (history && history.scan_count) {
        const fullText = history.full_scan_count
          ? `${formatNumber(history.full_scan_count)} full-store scan(s)`
          : "no full-store scan yet";
        const rtcText = history.rtc_scan_count ? `, ${formatNumber(history.rtc_scan_count)} RTC snapshot(s)` : "";
        meta.textContent = `${formatNumber(history.scan_count)} saved scan(s) (${fullText}${rtcText}) · ${formatNumber(history.product_count)} product(s) with history · first recorded ${formatTimestamp(history.first_recorded_at)}`;
      } else {
        meta.textContent = "No saved price history yet.";
      }
    }
    if (!history) {
      renderMoverList("top-drops", [], "drop");
      renderMoverList("top-rises", [], "rise");
      return;
    }
    renderMoverList("top-drops", history.top_drops, "drop");
    renderMoverList("top-rises", history.top_rises, "rise");
    renderHistoryResults();
  }

  function priceChartSvg(points, productName) {
    if (!points.length) return '<p class="history-empty">No price was recorded in saved scans for this product.</p>';
    const width = 720;
    const height = 260;
    const pad = { left: 62, right: 22, top: 20, bottom: 42 };
    const prices = points.map((point) => point.price);
    let min = Math.min(...prices);
    let max = Math.max(...prices);
    if (max - min < 0.01) {
      const padValue = Math.max(0.5, Math.abs(max) * 0.1);
      min -= padValue;
      max += padValue;
    } else {
      const extra = (max - min) * 0.12;
      min -= extra;
      max += extra;
    }
    min = Math.max(0, min);
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;
    const x = (index) => (points.length === 1 ? pad.left + plotW / 2 : pad.left + (index / (points.length - 1)) * plotW);
    const y = (price) => pad.top + ((max - price) / (max - min)) * plotH;
    const gridLines = [0, 0.5, 1].map((frac) => {
      const value = min + (max - min) * frac;
      const yPos = y(value);
      return `<line x1="${pad.left}" y1="${yPos.toFixed(1)}" x2="${width - pad.right}" y2="${yPos.toFixed(1)}" class="chart-grid"/>
        <text x="${pad.left - 8}" y="${(yPos + 4).toFixed(1)}" text-anchor="end" class="chart-axis">${escapeHtml(formatMoney(value))}</text>`;
    }).join("");
    const coords = points.map((point, index) => `${x(index).toFixed(1)},${y(point.price).toFixed(1)}`).join(" ");
    const line = points.length > 1 ? `<polyline points="${coords}" class="chart-line"/>` : "";
    const dots = points.map((point, index) => {
      const tooltip = `${formatTimestamp(point.at)}: ${formatMoney(point.price)} (${point.source})`;
      return `<circle cx="${x(index).toFixed(1)}" cy="${y(point.price).toFixed(1)}" r="${points.length > 40 ? 3 : 4.5}" class="chart-dot"><title>${escapeHtml(tooltip)}</title></circle>`;
    }).join("");
    const first = points[0];
    const last = points[points.length - 1];
    const xLabels = `<text x="${x(0).toFixed(1)}" y="${height - 14}" text-anchor="${points.length === 1 ? "middle" : "start"}" class="chart-axis">${escapeHtml(formatShortDate(first.at))}</text>
      ${points.length > 1 ? `<text x="${x(points.length - 1).toFixed(1)}" y="${height - 14}" text-anchor="end" class="chart-axis">${escapeHtml(formatShortDate(last.at))}</text>` : ""}`;
    return `<svg class="price-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="Saved price chart for ${escapeHtml(productName)}">
      ${gridLines}${line}${dots}${xLabels}
    </svg>`;
  }

  function renderProductHistory(item) {
    const title = $("history-title");
    const subtitle = $("history-subtitle");
    const content = $("history-content");
    const meta = item.meta || ["", "", "", "", ""];
    const name = meta[0] || `TPNC ${item.tpnc}`;
    title.textContent = name;
    const metaBits = [`TPNC ${item.tpnc}`];
    if (meta[1]) metaBits.push(meta[1]);
    if (meta[2]) metaBits.push(meta[2]);
    if (meta[4]) metaBits.push(meta[4]);
    subtitle.textContent = metaBits.join(" · ");
    const points = item.points || [];
    if (!points.length) {
      content.innerHTML = `<p class="history-empty">No saved scans include this product. It may not have appeared in a scan yet.</p>`;
      return;
    }
    const pricePoints = points.filter((point) => point.price !== null && point.price !== undefined);
    const latest = points[points.length - 1];
    const latestPricePoint = pricePoints[pricePoints.length - 1] || latest;
    let lowPoint = pricePoints[0] || null;
    let highPoint = pricePoints[0] || null;
    pricePoints.forEach((point) => {
      if (point.price < lowPoint.price) lowPoint = point;
      if (point.price > highPoint.price) highPoint = point;
    });
    const latestPrice = numberOrNull(latest.price) !== null ? latest.price : latestPricePoint.price;
    const latestStock = latest.stock_status || "Stock unknown";
    const firstAt = points[0].at;
    const fullScans = points.filter((point) => point.kind === "store_all").length;
    const rtcScans = points.filter((point) => point.kind === "rtc_snapshot").length;
    const sourceText = [fullScans ? `${fullScans} full-store scan(s)` : "", rtcScans ? `${rtcScans} Reduced to Clear snapshot(s)` : ""]
      .filter(Boolean)
      .join(" + ");
    const changes = [];
    for (let index = 1; index < points.length; index += 1) {
      const before = points[index - 1];
      const after = points[index];
      if (before.price === null || after.price === null) continue;
      const delta = Math.round((after.price - before.price) * 100) / 100;
      if (Math.abs(delta) <= 0.004) continue;
      const pct = before.price > 0 ? (delta / before.price) * 100 : 0;
      changes.push({ before, after, delta, pct });
    }
    const changeHtml = changes.length
      ? `<ul class="history-change-list">${changes
          .slice()
          .reverse()
          .map((change) => {
            const up = change.delta > 0;
            return `<li class="${up ? "is-rise" : "is-drop"}"><span class="history-change__when">${escapeHtml(formatTimestamp(change.after.at))}</span><span class="history-change__what">${formatMoney(change.before.price)} → <strong>${formatMoney(change.after.price)}</strong></span><span class="history-change__delta">${up ? "↑" : "↓"} ${formatMoney(Math.abs(change.delta))} (${up ? "+" : "−"}${Math.abs(change.pct).toFixed(1)}%)</span></li>`;
          })
          .join("")}</ul>`
      : '<p class="history-empty">No price change was recorded between the saved scans for this product.</p>';
    const scanList = points
      .slice()
      .reverse()
      .slice(0, 30)
      .map((point) => `<li><span>${escapeHtml(formatTimestamp(point.at))}</span><span>${escapeHtml(point.source)}</span><span>${formatMoney(point.price)}${point.unit_price !== null && point.unit_price !== undefined ? ` · ${formatMoney(point.unit_price)} / ${escapeHtml(meta[3] || meta[2] || "each")}` : ""}</span><span>${escapeHtml(point.stock_status || "Stock unknown")}${point.stock_qty !== null && point.stock_qty !== undefined ? ` (${escapeHtml(point.stock_qty)} online)` : ""}</span></li>`)
      .join("");
    content.innerHTML = `
      <div class="history-summary">
        <div><span>Current price</span><strong>${formatMoney(latestPrice)}</strong><em>${escapeHtml(latestStock)}</em></div>
        <div><span>Lowest recorded</span><strong>${lowPoint ? formatMoney(lowPoint.price) : "—"}</strong><em>${lowPoint ? escapeHtml(formatTimestamp(lowPoint.at)) : "No price recorded"}</em></div>
        <div><span>Highest recorded</span><strong>${highPoint ? formatMoney(highPoint.price) : "—"}</strong><em>${highPoint ? escapeHtml(formatTimestamp(highPoint.at)) : "No price recorded"}</em></div>
        <div><span>First recorded</span><strong>${escapeHtml(formatTimestamp(firstAt))}</strong><em>${formatNumber(points.length)} saved scan(s) on chart</em></div>
      </div>
      <p class="history-honesty">Based on <strong>${formatNumber(points.length)} saved scan(s)</strong> (${escapeHtml(sourceText || "saved scans")}), first recorded <strong>${escapeHtml(formatTimestamp(firstAt))}</strong> and latest <strong>${escapeHtml(formatTimestamp(latest.at))}</strong>. Scans before the first recorded date were not saved, so no earlier prices are shown or invented.</p>
      ${priceChartSvg(pricePoints, name)}
      ${pricePoints.length === 1 ? '<p class="history-empty">Only one saved scan with a price so far. More saved scans will extend this chart.</p>' : ""}
      <div class="history-modal__grid">
        <div class="history-changes">
          <h3>Price changes (${formatNumber(changes.length)})</h3>
          ${changeHtml}
        </div>
        <div class="history-scan-list">
          <h3>Saved scans (${formatNumber(points.length)})</h3>
          <ul>${scanList}</ul>
          ${points.length > 30 ? '<p class="history-empty">Showing the latest 30 saved scans. Older scans are still used for the chart and totals.</p>' : ""}
        </div>
      </div>`;
  }

  async function openProductHistory(tpnc) {
    const modal = $("history-modal");
    if (!modal) return;
    const title = $("history-title");
    const subtitle = $("history-subtitle");
    const content = $("history-content");
    modal.hidden = false;
    document.body.classList.add("modal-open");
    state.historyTpnc = TpncString(tpnc);
    hideShareBox("history-share-box");
    const panel = modal.querySelector(".history-modal__panel");
    if (panel) panel.focus();
    title.textContent = "Loading price history…";
    subtitle.textContent = `TPNC ${tpnc}`;
    content.innerHTML = '<p class="history-empty">Loading saved scans…</p>';
    try {
      const loaded = await loadHistoryMonths();
      if (!loaded) throw new Error("No saved price history is in the manifest yet.");
      if (!state.priceChecks) {
        buildPriceChecks();
        refreshAfterPriceChecks();
      }
      renderProductHistory(reconstructHistory(tpnc));
    } catch (error) {
      title.textContent = `TPNC ${tpnc}`;
      subtitle.textContent = "Saved price history unavailable";
      content.innerHTML = `<p class="history-empty">Could not load saved price history. ${escapeHtml(error.message || "Check the monthly history files.")}</p>`;
    }
  }

  function closeHistoryModal() {
    const modal = $("history-modal");
    if (!modal) return;
    modal.hidden = true;
    document.body.classList.remove("modal-open");
  }

  async function loadSnapshot(index) {
    const meta = state.snapshots[index];
    if (!meta) return;
    const previousMeta = index > 0 ? state.snapshots[index - 1] : null;
    state.snapshotIndex = index;
    state.previousFailed = false;
    clearError();
    const select = $("snapshot-select");
    select.disabled = true;
    $("snapshot-time").textContent = "Loading snapshot…";

    try {
      const currentPromise = loadSnapshotData(meta);
      const previousPromise = previousMeta
        ? loadSnapshotData(previousMeta).catch((error) => {
            console.warn("Previous snapshot did not load:", error);
            state.previousFailed = true;
            return null;
          })
        : Promise.resolve(null);
      const [current, previous] = await Promise.all([currentPromise, previousPromise]);
      if (!current || !Array.isArray(current.products)) {
        throw new Error("The snapshot has no product list.");
      }

      state.snapshotMeta = meta;
      state.previousMeta = previousMeta;
      state.snapshot = current;
      state.previous = previous;
      state.prevAvailable = Boolean(previous && Array.isArray(previous.products));
      state.currentRows = current.products;
      state.currentMap = new Map(current.products.map((product) => [TpncString(product.tpnc), product]));
      state.previousMap = new Map(
        (state.prevAvailable ? previous.products : []).map((product) => [TpncString(product.tpnc), product])
      );
      state.changes = computeChanges(current.products, state.previousMap, state.prevAvailable);

      renderHeader();
      renderChangeBoard();
      renderCategoryOptions();
      renderProducts();
      renderWatchlist();
      renderScanHealth();
      renderVisitSummary();
      schedulePriceChecks();
    } catch (error) {
      console.error("Snapshot load failed:", error);
      showError(`Could not load this snapshot. ${error.message || "Check that data/site/manifest.js and the snapshot files exist."}`);
      $("snapshot-time").textContent = "Snapshot unavailable";
      $("product-body").innerHTML = "";
      $("product-table").hidden = true;
      $("empty-state").hidden = false;
      $("empty-state").textContent = "This snapshot did not load. Refresh the page or run scripts/build_site_data.py.";
    } finally {
      select.disabled = false;
      select.value = String(index);
    }
  }

  function readHash() {
    const raw = String(window.location.hash || "").replace(/^#/, "");
    if (!raw) return { base: "rtc", params: new URLSearchParams() };
    const queryIndex = raw.indexOf("?");
    const base = queryIndex >= 0 ? raw.slice(0, queryIndex) : raw;
    const params = new URLSearchParams(queryIndex >= 0 ? raw.slice(queryIndex + 1) : "");
    return { base, params };
  }

  function applyAllParams(params) {
    state.all.query = params.get("q") || "";
    state.all.category = params.get("cat") || "all";
    const stock = params.get("stock") || "all";
    state.all.stock = ALL_STOCKS.includes(stock) ? stock : "all";
    const sort = params.get("sort") || "name";
    state.all.sort = ALL_SORTS.includes(sort) ? sort : "name";
    state.all.limit = 100;
    const search = $("all-search");
    if (search) search.value = state.all.query;
    const cat = $("all-category");
    if (cat && Array.from(cat.options).some((option) => option.value === state.all.category)) cat.value = state.all.category;
    const stockSel = $("all-stock");
    if (stockSel) stockSel.value = state.all.stock;
    const sortSel = $("all-sort");
    if (sortSel) sortSel.value = state.all.sort;
  }

  function applyDropsParams(params) {
    const win = params.get("window") || "latest";
    state.drops.window = Object.prototype.hasOwnProperty.call(DROPS_WINDOW_LABELS, win) ? win : "latest";
    state.drops.category = params.get("cat") || "all";
    state.drops.inStockOnly = params.get("stock") === "in" || params.get("stock") === "1";
    state.drops.loadAll = false;
  }

  function bindEvents() {
    document.querySelectorAll("[data-entry]").forEach((button) => {
      button.addEventListener("click", () => setMode(button.dataset.entry));
    });

    window.addEventListener("hashchange", () => {
      const { base, params } = readHash();
      if (!["", "rtc", "all", "drops", "product"].includes(base)) return;
      if (base === "product") {
        const tpnc = params.get("tpnc") || "";
        if (isValidTpnc(tpnc)) openProductHistory(tpnc);
        return;
      }
      const hasParams = Array.from(params.keys()).length > 0;
      if (base === "all") {
        // A plain #all hash written by setMode must not reset the current filters.
        if (state.mode === "all" && !hasParams) return;
        applyAllParams(params);
        setMode("all", { fromHash: true });
        return;
      }
      if (base === "drops") {
        if (state.mode === "drops" && !hasParams) return;
        applyDropsParams(params);
        setMode("drops", { fromHash: true });
        return;
      }
      if (state.mode === "rtc" && !hasParams) return;
      if (base === "rtc") {
        const snapId = params.get("snap");
        if (snapId) {
          const index = state.snapshots.findIndex((snapshot) => snapshot.id === snapId);
          if (index >= 0) loadSnapshot(index);
        }
      }
      if (state.mode !== "rtc" || base === "rtc") setMode("rtc", { fromHash: true });
    });

    $("drops-window").addEventListener("change", (event) => {
      state.drops.window = event.target.value;
      renderDropsView();
    });

    $("drops-category").addEventListener("change", (event) => {
      state.drops.category = event.target.value;
      renderDropsView();
    });

    $("drops-instock").addEventListener("change", (event) => {
      state.drops.inStockOnly = event.target.checked;
      renderDropsView();
    });

    $("drops-load-all").addEventListener("click", () => {
      state.drops.loadAll = true;
      renderDropsView();
    });

    $("drops-share").addEventListener("click", () => {
      const url = buildShareUrl("drops", {
        window: state.drops.window !== "latest" ? state.drops.window : "",
        cat: state.drops.category !== "all" ? state.drops.category : "",
        stock: state.drops.inStockOnly ? "in" : "",
      });
      showShareBox("drops-share-box", url, "Link to these drops");
    });

    $("all-share").addEventListener("click", () => {
      const url = buildShareUrl("all", {
        q: state.all.query.trim(),
        cat: state.all.category !== "all" ? state.all.category : "",
        stock: state.all.stock !== "all" ? state.all.stock : "",
        sort: state.all.sort !== "name" ? state.all.sort : "",
      });
      showShareBox("all-share-box", url, "Link to this product list");
    });

    $("snapshot-share").addEventListener("click", () => {
      const snap = state.snapshotMeta || state.snapshots[state.snapshots.length - 1];
      const url = buildShareUrl("rtc", { snap: snap ? snap.id : "" });
      showShareBox("snapshot-share-box", url, "Link to this saved scan");
    });

    $("history-share").addEventListener("click", () => {
      if (!state.historyTpnc) return;
      const url = buildShareUrl("product", { tpnc: state.historyTpnc });
      showShareBox("history-share-box", url, "Link to this product's saved price history");
    });

    $("group-select").addEventListener("change", (event) => {
      state.group = ["none", "aisle", "shelf"].includes(event.target.value) ? event.target.value : "none";
      renderProducts();
    });

    $("visit-drops").addEventListener("click", () => {
      state.drops.window = "visit";
      state.drops.category = "all";
      state.drops.inStockOnly = false;
      state.drops.loadAll = false;
      setMode("drops");
    });

    $("store-mode-btn").addEventListener("click", () => {
      state.storeMode = !state.storeMode;
      writeStorage(STORE_MODE_KEY, JSON.stringify(state.storeMode));
      renderWatchlist();
      announceWatch(state.storeMode ? "Store trip started. Tick items as you find them." : "Store trip ended. Ticks are kept for next time.");
    });

    $("watch-copy-code").addEventListener("click", () => {
      const box = $("watch-export");
      const text = box ? box.value : "";
      if (!text) {
        setWatchToolsStatus("Star an item first, then copy the backup code.");
        return;
      }
      const done = (message) => setWatchToolsStatus(message);
      const fallback = () => {
        if (box) {
          box.focus();
          box.select();
        }
        done("Copy the selected code (Ctrl+C, or long-press on a phone, then Copy).");
      };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(() => done("Backup code copied."), fallback);
      else fallback();
    });

    $("watch-share-link").addEventListener("click", () => {
      if (!state.watchlist.length) {
        setWatchToolsStatus("Star an item first, then make a share link.");
        return;
      }
      const url = watchShareUrl();
      const input = $("watch-share-url");
      const label = $("watch-share-url-label");
      if (input) {
        input.value = url;
        input.hidden = false;
        input.focus();
        input.select();
      }
      if (label) label.hidden = false;
      setWatchToolsStatus("Share link ready. Copy the link below and send it. The other person chooses whether to add the items.");
    });

    $("watch-import-btn").addEventListener("click", () => {
      const area = $("watch-import");
      if (importWatchText(area ? area.value : "") && area) area.value = "";
    });

    const lookupForm = $("all-lookup-form");
    if (lookupForm) {
      lookupForm.addEventListener("submit", (event) => {
        event.preventDefault();
        const lookupInput = $("all-lookup");
        runSavedLookup(lookupInput ? lookupInput.value : "");
      });
    }

    let allSearchTimer = null;
    $("all-search").addEventListener("input", (event) => {
      state.all.query = event.target.value;
      window.clearTimeout(allSearchTimer);
      allSearchTimer = window.setTimeout(() => {
        state.all.limit = 100;
        renderAllProducts();
      }, 100);
    });

    $("all-category").addEventListener("change", (event) => {
      state.all.category = event.target.value;
      state.all.limit = 100;
      renderAllProducts();
    });

    $("all-stock").addEventListener("change", (event) => {
      state.all.stock = event.target.value;
      state.all.limit = 100;
      renderAllProducts();
    });

    $("all-sort").addEventListener("change", (event) => {
      state.all.sort = event.target.value;
      state.all.limit = 100;
      renderAllProducts();
    });

    $("all-more").addEventListener("click", () => {
      state.all.limit += 100;
      renderAllProducts();
    });

    $("snapshot-select").addEventListener("change", (event) => {
      const index = Number(event.target.value);
      if (Number.isInteger(index) && index >= 0 && index < state.snapshots.length) {
        loadSnapshot(index);
      }
    });

    document.querySelectorAll(".change-card").forEach((button) => {
      button.addEventListener("click", () => {
        if (button.disabled) return;
        const view = button.dataset.view;
        state.view = state.view === view ? "all" : view;
        renderCategoryOptions();
        renderChangeBoard();
        renderProducts();
        const reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        $("products").scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
      });
    });

    $("reset-view").addEventListener("click", () => {
      state.view = "all";
      renderCategoryOptions();
      renderChangeBoard();
      renderProducts();
    });

    let searchTimer = null;
    $("search-input").addEventListener("input", (event) => {
      state.query = event.target.value;
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(renderProducts, 80);
    });

    $("category-select").addEventListener("change", (event) => {
      state.category = event.target.value;
      renderProducts();
    });

    $("stock-select").addEventListener("change", (event) => {
      state.stock = event.target.value;
      renderProducts();
    });

    $("sort-select").addEventListener("change", (event) => {
      state.sort = event.target.value;
      renderProducts();
    });

    $("watch-form").addEventListener("submit", (event) => {
      event.preventDefault();
      const input = $("watch-input");
      const errorBox = $("watch-error");
      const tpnc = parseTpncInput(input.value);
      if (!tpnc) {
        errorBox.textContent = "Enter a numeric product code (6–12 digits) or a Tesco product link.";
        errorBox.hidden = false;
        input.focus();
        return;
      }
      if (isWatched(tpnc)) {
        errorBox.textContent = `Product ${tpnc} is already on the watchlist.`;
        errorBox.hidden = false;
        input.focus();
        return;
      }
      errorBox.hidden = true;
      state.watchlist.push({ tpnc, addedAt: new Date().toISOString(), inStoreCount: null, inStoreUpdatedAt: "" });
      saveWatchlist();
      input.value = "";
      updateStarButtons(tpnc);
      renderWatchlist();
      announceWatch(`Added product ${tpnc} to watchlist.`);
    });

    $("watch-input").addEventListener("input", () => {
      $("watch-error").hidden = true;
    });

    $("history-search").addEventListener("input", () => {
      window.clearTimeout(state.historyQueryTimer);
      state.historyQueryTimer = window.setTimeout(() => {
        renderHistoryResults();
        const query = $("history-search").value.trim();
        if (query.length >= 2 && manifestHistory() && manifestHistory().latest_full_scan && !state.allProducts) {
          ensureAllProducts()
            .then(() => renderHistoryResults())
            .catch((error) => {
              const note = $("history-search-note");
              if (note) note.textContent = `Could not load the full-store catalog. ${error.message || ""}`;
            });
        }
      }, 120);
    });

    document.addEventListener("click", (event) => {
      if (event.target.closest("[data-history-close]")) {
        closeHistoryModal();
        return;
      }
      const copyButton = event.target.closest("[data-copy-target]");
      if (copyButton) {
        copyInputText(copyButton.dataset.copyTarget);
        return;
      }
      const linkAdd = event.target.closest("[data-watch-link-add]");
      if (linkAdd) {
        const box = $("watch-link-offer");
        const code = box ? box.dataset.watchCode || "" : "";
        if (code) importWatchText(code);
        if (box) {
          box.hidden = true;
          box.innerHTML = "";
        }
        clearWatchParam();
        return;
      }
      const linkIgnore = event.target.closest("[data-watch-link-ignore]");
      if (linkIgnore) {
        const box = $("watch-link-offer");
        if (box) {
          box.hidden = true;
          box.innerHTML = "";
        }
        clearWatchParam();
        return;
      }
      const resetTicks = event.target.closest("[data-store-reset]");
      if (resetTicks) {
        state.watchlist.forEach((entry) => {
          entry.found = false;
        });
        saveWatchlist();
        renderWatchlist();
        announceWatch("Cleared all store trip ticks.");
        return;
      }
      const historyButton = event.target.closest("[data-history-tpnc]");
      if (historyButton) {
        openProductHistory(historyButton.dataset.historyTpnc);
        return;
      }
      const quickAdd = event.target.closest("[data-quick-add]");
      if (quickAdd) {
        const id = quickAdd.dataset.quickAdd;
        if (!isWatched(id)) toggleWatch(id);
        return;
      }
      const saveButton = event.target.closest("[data-instore-save]");
      if (saveButton) {
        const id = saveButton.dataset.instoreSave;
        const input = document.querySelector(`[data-instore-input="${id}"]`);
        saveInStoreCount(id, input ? input.value : "");
        return;
      }
      const button = event.target.closest("[data-watch-tpnc]");
      if (button) toggleWatch(button.dataset.watchTpnc);
    });

    document.addEventListener("change", (event) => {
      const tick = event.target.closest("[data-found-tpnc]");
      if (!tick) return;
      toggleFound(tick.dataset.foundTpnc, tick.checked);
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        const modal = $("history-modal");
        if (modal && !modal.hidden) {
          event.preventDefault();
          closeHistoryModal();
        }
        return;
      }
      if (event.key !== "Enter") return;
      const input = event.target.closest("[data-instore-input]");
      if (!input) return;
      event.preventDefault();
      saveInStoreCount(input.dataset.instoreInput, input.value);
    });

    document.addEventListener("input", (event) => {
      const input = event.target.closest("[data-instore-input]");
      if (!input) return;
      const errorBox = document.querySelector(`[data-instore-error="${input.dataset.instoreInput}"]`);
      if (errorBox) errorBox.hidden = true;
      input.removeAttribute("aria-invalid");
    });
  }

  function init() {
    const manifest = window.TESCO_TRACKER_MANIFEST;
    if (!manifest || !manifest.stores) {
      showFatal("Data manifest not found. Run python3 scripts/build_site_data.py, then open this page again.");
      return;
    }
    const storeKey = manifest.default_store || Object.keys(manifest.stores)[0];
    const store = manifest.stores[storeKey];
    const hasSnapshots = Boolean(store && Array.isArray(store.snapshots) && store.snapshots.length);
    const hasHistory = Boolean(store && store.history && store.history.scan_count);
    if (!store || (!hasSnapshots && !hasHistory)) {
      showFatal("No saved scans found. Run python3 tesco_clearance.py scan, then python3 scripts/build_site_data.py.");
      return;
    }

    state.store = store;
    state.snapshots = Array.isArray(store.snapshots) ? store.snapshots : [];
    state.watchlist = loadWatchlist();
    state.storeMode = readStorageJson(STORE_MODE_KEY) === true;
    state.lastVisit = loadLastVisit();
    saveLastVisit(new Date().toISOString());
    populateSnapshotSelect();
    bindEvents();
    renderHistorySection();

    const hashInfo = readHash();
    let initialIndex = state.snapshots.length - 1;
    const snapId = hashInfo.params.get("snap");
    if (snapId) {
      const foundIndex = state.snapshots.findIndex((snapshot) => snapshot.id === snapId);
      if (foundIndex >= 0) initialIndex = foundIndex;
    }
    if (hashInfo.base === "all") applyAllParams(hashInfo.params);
    else if (hashInfo.base === "drops") applyDropsParams(hashInfo.params);
    if (hashInfo.base === "all" || hashInfo.base === "drops") {
      setMode(hashInfo.base, { fromHash: true, skipScroll: true });
    }
    maybeOfferWatchLink();
    const pendingProduct = hashInfo.base === "product" ? hashInfo.params.get("tpnc") || "" : "";

    if (state.snapshots.length) {
      loadSnapshot(initialIndex).then(() => {
        if (pendingProduct && isValidTpnc(pendingProduct)) openProductHistory(pendingProduct);
      });
    } else {
      $("snapshot-time").textContent = "No Reduced to Clear snapshot yet";
      $("product-table").hidden = true;
      $("empty-state").hidden = false;
      $("empty-state").textContent = "No Reduced to Clear snapshot has been saved yet. Store price history is still available above.";
      renderScanHealth();
      renderVisitSummary();
      schedulePriceChecks();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
