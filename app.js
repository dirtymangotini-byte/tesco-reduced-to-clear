(() => {
  "use strict";

  const STORAGE_KEY = "tesco-rtc-watchlist-v1";
  const SNAPSHOT_GLOBAL = "TESCO_TRACKER_SNAPSHOTS";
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
        <p class="item-title"><a href="${url}" target="_blank" rel="noopener">${name}</a></p>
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

    return `<article class="watch-item">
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

  function bindEvents() {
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

    document.addEventListener("click", (event) => {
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

    document.addEventListener("keydown", (event) => {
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
    if (!store || !Array.isArray(store.snapshots) || !store.snapshots.length) {
      showFatal("No saved snapshots found. Run python3 tesco_clearance.py scan, then python3 scripts/build_site_data.py.");
      return;
    }

    state.store = store;
    state.snapshots = store.snapshots;
    state.watchlist = loadWatchlist();
    populateSnapshotSelect();
    bindEvents();
    loadSnapshot(state.snapshots.length - 1);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
