/* ==========================================================================
   inventory.js — powers inventory.html
   ========================================================================== */
Boot.ready(function () {
  if (!initShell('inventory')) return;
  const isAdmin = getSession().role === 'Admin';   // Staff don't see admin buttons; the server enforces it regardless
  const expiryMonths = function () { return (Store.get('settings', {}).expiryWarningMonths) || 3; };
  function afterChange(scope) {
    populateStaticSelects();
    populateCompatBrandSelect();
    renderProductsTable();
    renderHistoryTable();
    const filterModal = document.getElementById('categoryModalOverlay');
    if (scope === 'filters' || (filterModal && filterModal.classList.contains('open'))) {
      renderCategoryList();
      renderBrandList();
      renderSupplierList();
      renderMotoBrandList();
    }
    const addBtn = document.getElementById('addProductBtn');
    if (addBtn) { addBtn.style.display = ''; addBtn.disabled = false; }
    if (window.Notifications) Notifications.render();
    renderSidebar('inventory');
    if (Store.syncInBackground) Store.syncInBackground();
  }
  let editingProductId = null;
  let compatSelections = [];
  let stockModalType = 'in';
  let showArchived = false;
  let pendingImage = '';   // resized data URL of the photo chosen in the Add/Edit form (saved on Save Product)
  let pendingThumbnail = ''; // compact thumbnail data URL (~10 KB – 30 KB)
  let compressedSizeKb = null;
  let imageRemoved = false; // set when user clicks 'x' to clear the current photo

  function openModal(id) { document.getElementById(id).classList.add('open'); }
  function closeModal(id) { document.getElementById(id).classList.remove('open'); }

  function showConfirm(title, message, onConfirm) {
    document.getElementById('confirmTitle').textContent = title;
    document.getElementById('confirmMessage').textContent = message;
    const btn = document.getElementById('confirmActionBtn');
    const freshBtn = btn.cloneNode(true);
    btn.parentNode.replaceChild(freshBtn, btn);
    freshBtn.addEventListener('click', function () {
      closeModal('confirmOverlay');
      onConfirm();
    });
    openModal('confirmOverlay');
  }

  /* ---------- Static dropdown population ---------- */
  function getMotoBrandsMap() {
    const list = Store.get('motoBrands', null);
    if (Array.isArray(list)) {
      const map = {};
      list.forEach(mb => { if (mb && mb.name) map[mb.name] = Array.isArray(mb.models) ? mb.models : []; });
      return map;
    }
    return MOTO_BRANDS;
  }

  function getManagedBrandNames() {
    const list = Store.get('brands', null);
    if (Array.isArray(list)) return list.map(b => b.name).filter(Boolean).slice().sort((a, b) => a.localeCompare(b));
    const products = Store.get('products', []);
    return Array.from(new Set(products.map(p => p.brand).filter(Boolean))).sort();
  }

  function populateStaticSelects() {
    if (!document.getElementById('filterCategory')) return;
    const categories = Store.get('categories', []);
    const suppliers = Store.get('suppliers', []);

    const allCatOptions = categories.map(c => '<option value="' + Utils.escapeHtml(c.id) + '">' + Utils.escapeHtml(c.name) + '</option>').join('');
    const activeCatOptions = categories.filter(c => c.status !== 'Inactive').map(c => '<option value="' + Utils.escapeHtml(c.id) + '">' + Utils.escapeHtml(c.name) + '</option>').join('');
    const prevCat = document.getElementById('filterCategory').value;
    document.getElementById('filterCategory').innerHTML = '<option value="">All Categories</option>' + allCatOptions;
    document.getElementById('filterCategory').value = prevCat;
    const pCatEl = document.getElementById('pCategory');
    if (pCatEl) pCatEl.innerHTML = activeCatOptions;

    const allSupOptions = suppliers.map(s => '<option value="' + Utils.escapeHtml(s.id) + '">' + Utils.escapeHtml(s.name) + '</option>').join('');
    const activeSupOptions = suppliers.filter(s => s.status !== 'Inactive').map(s => '<option value="' + Utils.escapeHtml(s.id) + '">' + Utils.escapeHtml(s.name) + '</option>').join('');
    const prevSup = document.getElementById('filterSupplier').value;
    const pSupEl = document.getElementById('pSupplier');
    const sSupEl = document.getElementById('sSupplier');
    if (pSupEl) pSupEl.innerHTML = activeSupOptions;
    if (sSupEl) sSupEl.innerHTML = activeSupOptions;
    document.getElementById('filterSupplier').innerHTML = '<option value="">All Suppliers</option>' + allSupOptions;
    document.getElementById('filterSupplier').value = prevSup;

    const brands = getManagedBrandNames();
    const brandOptHtml = brands.map(b => '<option value="' + Utils.escapeHtml(b) + '">' + Utils.escapeHtml(b) + '</option>').join('');
    const prevProdBrand = document.getElementById('filterProductBrand').value;
    document.getElementById('filterProductBrand').innerHTML = '<option value="">All Brands</option>' + brandOptHtml;
    document.getElementById('filterProductBrand').value = brands.includes(prevProdBrand) ? prevProdBrand : '';

    const pBrandEl = document.getElementById('pBrand');
    if (pBrandEl) {
      const prevPBrand = pBrandEl.value;
      pBrandEl.innerHTML = brands.length
        ? brandOptHtml
        : '<option value="">No brands — add one in Manage Filters</option>';
      if (prevPBrand && brands.includes(prevPBrand)) pBrandEl.value = prevPBrand;
    }

    const motoMap = getMotoBrandsMap();
    const brandOptions = Object.keys(motoMap).map(b => '<option value="' + Utils.escapeHtml(b) + '">' + Utils.escapeHtml(b) + '</option>').join('');
    const prevBrand = document.getElementById('filterBrand').value;
    document.getElementById('filterBrand').innerHTML = '<option value="">Any Brand</option>' + brandOptions;
    document.getElementById('filterBrand').value = Object.prototype.hasOwnProperty.call(motoMap, prevBrand) ? prevBrand : '';
    const curFilterBrand = document.getElementById('filterBrand').value;
    const prevModel = document.getElementById('filterModel').value;
    const filterModels = curFilterBrand ? (motoMap[curFilterBrand] || []) : [];
    document.getElementById('filterModel').innerHTML = '<option value="">Any Model</option>' + filterModels.map(m => '<option value="' + Utils.escapeHtml(m) + '">' + Utils.escapeHtml(m) + '</option>').join('');
    document.getElementById('filterModel').value = filterModels.includes(prevModel) ? prevModel : '';

    const expOpt = document.querySelector('#filterStatus option[value="Expiring Soon"]');
    if (expOpt) expOpt.textContent = 'Expiring Soon (' + expiryMonths() + ' mo)';
  }

  function populateCompatBrandSelect() {
    const motoMap = getMotoBrandsMap();
    const brandSel = document.getElementById('pCompatBrand');
    const prev = brandSel.value;
    const keys = Object.keys(motoMap);
    brandSel.innerHTML = keys.length
      ? keys.map(b => '<option value="' + Utils.escapeHtml(b) + '">' + Utils.escapeHtml(b) + '</option>').join('')
      : '<option value="">No motorcycle brands</option>';
    if (prev && Object.prototype.hasOwnProperty.call(motoMap, prev)) brandSel.value = prev;
    updateCompatModelOptions();
  }
  function updateCompatModelOptions() {
    const motoMap = getMotoBrandsMap();
    const brand = document.getElementById('pCompatBrand').value;
    const models = motoMap[brand] || [];
    document.getElementById('pCompatModel').innerHTML = models.length
      ? models.map(m => '<option value="' + Utils.escapeHtml(m) + '">' + Utils.escapeHtml(m) + '</option>').join('')
      : '<option value="">No models available</option>';
  }

  /* ---------- Products table ---------- */
  function compatSummary(compat) {
    if (compat.includes(UNIVERSAL_FIT)) return 'Universal';
    if (compat.length <= 2) return compat.join(', ');
    return compat[0] + ' +' + (compat.length - 1) + ' more';
  }
  function matchesBrandModel(product, brand, model) {
    if (!brand) return true;
    if (product.compatibility.includes(UNIVERSAL_FIT)) return true;
    if (model) return product.compatibility.includes(brand + ' ' + model);
    return product.compatibility.some(c => c.indexOf(brand + ' ') === 0);
  }
  function getFilteredProducts() {
    const products = Store.get('products', []);
    const q = document.getElementById('invSearch').value.trim().toLowerCase();
    const cat = document.getElementById('filterCategory').value;
    const status = document.getElementById('filterStatus').value;
    const brand = document.getElementById('filterBrand').value;
    const model = document.getElementById('filterModel').value;
    const prodBrand = document.getElementById('filterProductBrand').value;
    const supplier = document.getElementById('filterSupplier').value;
    const sortBy = document.getElementById('sortBy').value;

    let rows = products.filter(p => {
      if (!!p.archived !== showArchived) return false;
      if (q && p.name.toLowerCase().indexOf(q) === -1 && p.id.toLowerCase().indexOf(q) === -1 && (p.brand || '').toLowerCase().indexOf(q) === -1 && (p.sku || '').toLowerCase().indexOf(q) === -1) return false;
      if (cat && p.category !== cat) return false;
      if (status === 'Expiring Soon' || status === 'Expired') { if (p.stock <= 0 || Utils.expiryStatus(p, expiryMonths()) !== status) return false; }
      else if (status && Utils.getStockStatus(p.stock, p.reorderLevel) !== status) return false;
      if (prodBrand && p.brand !== prodBrand) return false;
      if (supplier && p.supplier !== supplier) return false;
      if (!matchesBrandModel(p, brand, model)) return false;
      return true;
    });

    const sorters = {
      'name-asc': (a, b) => a.name.localeCompare(b.name),
      'name-desc': (a, b) => b.name.localeCompare(a.name),
      'price-asc': (a, b) => a.sellingPrice - b.sellingPrice,
      'price-desc': (a, b) => b.sellingPrice - a.sellingPrice,
      'stock-asc': (a, b) => a.stock - b.stock,
      'stock-desc': (a, b) => b.stock - a.stock,
      'updated-desc': (a, b) => new Date(b.lastUpdated) - new Date(a.lastUpdated)
    };
    rows.sort(sorters[sortBy] || sorters['name-asc']);
    return rows;
  }
  const pgProducts = createPager(document.getElementById('invPager'), function () { renderProductsTable(); }, { size: 5, sizes: [5, 10, 25, 50] });
  const pgHistory = createPager(document.getElementById('histPager'), function () { renderHistoryTable(); }, { size: 5, sizes: [5, 10, 25, 50] });
  const filterSig = function (ids) { return ids.map(function (id) { return document.getElementById(id).value; }).join('|'); };

  function visibleColSpan(tbody, fallback) {
    const table = tbody && tbody.closest('table');
    const ths = table ? Array.from(table.querySelectorAll('thead th')) : [];
    if (!ths.length) return fallback;
    const vis = ths.filter(function (th) { return window.getComputedStyle(th).display !== 'none'; }).length;
    return vis || fallback;
  }

  /* ---------- Hover Thumbnail Popover (Delegated to shared Utils helper) ---------- */
  function showThumbPopover(targetEl) { Utils.showThumbPopover(targetEl); }
  function hideThumbPopover() { Utils.hideThumbPopover(); }

  function renderProductsTable() {
    hideThumbPopover();
    const tbody = document.getElementById('productsTbody');
    if (!tbody) return;
    const categories = Store.get('categories', []);
    const suppliers = Store.get('suppliers', []);
    const all = getFilteredProducts();
    const rows = pgProducts.slice(all, filterSig(['invSearch', 'filterCategory', 'filterStatus', 'filterBrand', 'filterModel', 'filterProductBrand', 'filterSupplier', 'sortBy']) + '|' + showArchived);
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="' + visibleColSpan(tbody, 10) + '"><div class="empty-state">' + icon('search') + '<h3>' + (showArchived ? 'No archived products' : 'No products match your filters') + '</h3><p>' + (showArchived ? 'Nothing has been archived yet.' : 'Try a different search or clear filters.') + '</p></div></td></tr>';
      return;
    }
    tbody.innerHTML = rows.map(p => {
      const cat = categories.find(c => c.id === p.category);
      const sup = suppliers.find(s => s.id === p.supplier);
      const status = Utils.getStockStatus(p.stock, p.reorderLevel);
      const archivedRow = p.archived ? ' style="opacity:.6;"' : '';
      const escId = Utils.escapeHtml(p.id);
      const escCat = Utils.escapeHtml(p.category);
      return '<tr' + archivedRow + '>' +
        '<td class="mobile-cell-primary" data-label="Product"><div class="cell-product">' +
          '<div class="cell-thumb thumb-' + escCat + '" data-prod-thumb-id="' + escId + '" role="button" tabindex="0" aria-label="Preview ' + Utils.escapeHtml(p.name) + '">' +
            '<svg viewBox="0 0 24 24" style="width:18px;height:18px;stroke-width:1.8;fill:none;">' + Utils.categoryIcon(p.category) + '</svg></div>' +
          '<div><div class="name" title="' + Utils.escapeHtml(p.name) + '">' + Utils.escapeHtml(p.name) + (p.archived ? ' <span class="badge badge-neutral">Archived</span>' : '') + '</div><div class="sub">' + escId + '</div></div></div></td>' +
        '<td data-label="Brand"><span class="cell-trunc" title="' + Utils.escapeHtml(p.brand || '') + '">' + Utils.escapeHtml(p.brand || '\u2014') + '</span></td>' +
        '<td data-label="Category"><span class="cell-trunc" title="' + Utils.escapeHtml(cat ? cat.name : p.category) + '">' + Utils.escapeHtml(cat ? cat.name : p.category) + '</span></td>' +
        '<td class="mobile-cell-wide" data-label="Compatibility"><span class="cell-clamp" title="' + Utils.escapeHtml((p.compatibility || []).join(', ')) + '">' + Utils.escapeHtml(compatSummary(p.compatibility || [])) + '</span></td>' +
        '<td class="mobile-cell-wide" data-label="Supplier"><span class="cell-clamp" title="' + Utils.escapeHtml(sup ? sup.name : '') + '">' + (sup ? Utils.escapeHtml(sup.name) : '\u2014') + '</span></td>' +
        '<td class="text-right mono-num" data-label="Price">' + Utils.formatMoneyHtml(p.sellingPrice) + '</td>' +
        '<td class="text-right mono-num" data-label="Stock">' + p.stock + '</td>' +
        '<td class="col-status" data-label="Status"><span class="badge ' + Utils.statusClass(status) + '">' + status + '</span> ' + (p.stock > 0 ? Utils.expiryBadge(p, expiryMonths()) : '') + '</td>' +
        '<td class="col-actions mobile-cell-actions text-left" data-label="Actions"><div class="flex actions-flex">' +
          '<button class="icon-btn" title="View" data-mobile-label="View" data-view="' + escId + '">' + icon('eye') + '</button>' +
          (isAdmin ? '<button class="icon-btn" title="Edit" data-mobile-label="Edit" data-edit="' + escId + '">' + icon('edit') + '</button>' : '') +
          (p.archived
            ? (isAdmin ? '<button class="icon-btn" title="Unarchive" data-mobile-label="Unarchive" data-unarchive="' + escId + '">' + icon('refresh') + '</button>' : '')
            : '<button class="icon-btn" title="Stock In" data-mobile-label="Stock In" data-stockin="' + escId + '">' + icon('stockIn') + '</button>' +
              '<button class="icon-btn" title="Stock Out" data-mobile-label="Stock Out" data-stockout="' + escId + '">' + icon('stockOut') + '</button>' +
              (isAdmin ? '<button class="icon-btn" title="Adjust stock (set counted quantity)" data-mobile-label="Adjust" data-adjust="' + escId + '">' + icon('checkCircle') + '</button>' +
              '<button class="icon-btn" title="Archive" data-mobile-label="Archive" data-archive="' + escId + '">' + icon('archive') + '</button>' : '')) +
          (isAdmin ? '<button class="icon-btn" title="Delete product" data-mobile-label="Delete" data-delete-prod="' + escId + '" style="color:var(--danger);">' + icon('trash') + '</button>' : '') +
        '</div></td>' +
      '</tr>';
    }).join('');
  }

  /* ---------- History table ----------
     Every stock movement is shown with a plain reason: Sold (POS sale), Returned (voided / refunded sale put back on the shelf,
     or a Stock Out marked Returned), Damaged, Lost, Expired, Internal Use, Other (all chosen at Stock Out), Received (stock in)
     and Adjusted (manual count correction, with the typed reason in Reference / Notes). */
  function movementReason(t) {
    if (t.type === 'Sale') return { label: 'Sold', tone: 'badge-neutral' };
    if (t.type === 'Void Restock') return { label: 'Returned', tone: 'badge-neutral' };
    if (t.type === 'Stock In') return { label: 'Received', tone: 'badge-ok' };
    if (t.type === 'Adjustment') return { label: 'Adjusted', tone: 'badge-neutral' };
    const r = t.reason || 'Other';
    return { label: r, tone: r === 'Returned' ? 'badge-neutral' : (r === 'Damaged' || r === 'Lost' || r === 'Expired') ? 'badge-danger' : 'badge-warn' };
  }

  function extractRefNotesList(t) {
    const ref = String(t.reference || '').trim();
    const notes = String(t.notes || '').trim();
    const rawParts = [];

    if (ref && notes) {
      const refLower = ref.toLowerCase();
      const notesLower = notes.toLowerCase();
      if (notesLower.includes(refLower)) {
        rawParts.push(notes);
      } else if (refLower.includes(notesLower)) {
        rawParts.push(ref);
      } else {
        rawParts.push(ref);
        rawParts.push(notes);
      }
    } else if (ref) {
      rawParts.push(ref);
    } else if (notes) {
      rawParts.push(notes);
    }

    const items = [];
    const seen = new Set();
    function formatNoteText(str) {
      return String(str || '')
        .replace(/\b(Void(?:ed)?|Refund(?:ed)?|Cancel(?:led)?)\s+sale\s+(?!\()([A-Za-z0-9\-]+)\b/gi, '$1 sale ($2)')
        .replace(/\bSold via POS\s+(?!\()([A-Za-z0-9\-]+)\b/gi, 'Sold via POS ($1)');
    }

    rawParts.forEach(function (part) {
      const adjMatch = part.match(/^(Adjusted\s+\d+\s*(?:→|->)\s*\d+(?:\s*\([^)]*\))?)\.\s*(.+)$/i);
      if (adjMatch) {
        [adjMatch[1], adjMatch[2]].forEach(function (sub) {
          let s = formatNoteText(sub.trim().replace(/^[•\-\*]\s*/, '').trim());
          if (!s || s === '—' || s === '-') return;
          const key = s.toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            items.push(s);
          }
        });
        return;
      }

      const colonIdx = part.indexOf(':');
      if (colonIdx > 0) {
        let prefix = part.slice(0, colonIdx).trim();
        let suffix = part.slice(colonIdx + 1).trim();
        if (prefix && suffix && (
          (ref && prefix.toLowerCase().includes(ref.toLowerCase())) ||
          /^(void(?:ed)? sale|refund(?:ed)? sale|cancel(?:led)? sale|manual adjustment|initial stock)/i.test(prefix)
        )) {
          prefix = formatNoteText(prefix);
          [prefix, suffix].forEach(function (sub) {
            let s = formatNoteText(sub.trim().replace(/^[•\-\*]\s*/, '').trim());
            if (!s || s === '—' || s === '-') return;
            const key = s.toLowerCase();
            if (!seen.has(key)) {
              seen.add(key);
              items.push(s);
            }
          });
          return;
        }
      }

      part.split(/\r?\n|\s+\u00B7\s+/).forEach(function (sub) {
        let s = formatNoteText(sub.trim().replace(/^[•\-\*]\s*/, '').trim());
        if (!s || s === '—' || s === '-') return;
        const key = s.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          items.push(s);
        }
      });
    });

    return items;
  }

  function renderHistoryTable() {
    const tbody = document.getElementById('historyTbody');
    if (!tbody) return;
    const q = document.getElementById('histSearch').value.trim().toLowerCase();
    const type = document.getElementById('filterHistType').value;
    const reasonFilter = document.getElementById('filterHistReason').value;
    const transactions = Store.get('inventoryTransactions', []).slice().sort((a, b) => new Date(b.date) - new Date(a.date));
    const filtered = transactions.filter(t => {
      if (t.type === 'Product Edit') return false;
      if (q && [t.productName, t.productId, t.reference, t.notes, t.user].join(' ').toLowerCase().indexOf(q) === -1) return false;
      if (type && t.type !== type) return false;
      if (reasonFilter && movementReason(t).label !== reasonFilter) return false;
      return true;
    });
    const rows = pgHistory.slice(filtered, filterSig(['histSearch', 'filterHistType', 'filterHistReason']));
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="' + visibleColSpan(tbody, 9) + '"><div class="empty-state">' + icon('history') + '<h3>No history yet</h3></div></td></tr>';
      return;
    }
    tbody.innerHTML = rows.map(t => {
      const qtyDisplay = (t.quantity > 0 ? '+' : '') + t.quantity;
      const typeTone = t.type === 'Stock In' ? 'badge-ok' : t.type === 'Sale' ? 'badge-neutral' : 'badge-danger';
      const why = movementReason(t);
      const noteItems = extractRefNotesList(t);
      const refNotesHtml = noteItems.length
        ? '<ul class="ref-notes-list">' + noteItems.map(function (it) { return '<li>' + Utils.escapeHtml(it) + '</li>'; }).join('') + '</ul>'
        : '<span class="text-muted">\u2014</span>';
      return '<tr>' +
        '<td class="text-muted" data-label="Date">' + Utils.formatDateTime(t.date) + '</td>' +
        '<td class="mobile-cell-primary" data-label="Product" style="font-weight:600;color:var(--ink);"><span class="cell-clamp" title="' + Utils.escapeHtml(t.productName) + '">' + Utils.escapeHtml(t.productName) + '</span></td>' +
        '<td class="col-type" data-label="Type"><span class="badge ' + typeTone + '">' + Utils.escapeHtml(t.type) + '</span></td>' +
        '<td class="text-right mono-num" data-label="Qty" style="font-weight:700;color:' + (t.quantity < 0 ? 'var(--danger)' : 'var(--ok)') + ';">' + qtyDisplay + '</td>' +
        '<td class="text-right mono-num text-muted" data-label="Previous">' + t.previousStock + '</td>' +
        '<td class="text-right mono-num" data-label="New" style="font-weight:700;">' + t.newStock + '</td>' +
        '<td class="col-reason" data-label="Reason"><span class="badge ' + why.tone + '">' + Utils.escapeHtml(why.label) + '</span></td>' +
        '<td class="mobile-cell-wide" data-label="Reference / Notes">' + refNotesHtml + '</td>' +
        '<td class="col-staff" data-label="Staff"><span class="cell-trunc" title="' + Utils.escapeHtml(t.user) + '">' + Utils.escapeHtml(t.user || '\u2014') + '</span></td>' +
      '</tr>';
    }).join('');
  }

  /* ---------- Compatibility chip builder ---------- */
  function renderCompatChips() {
    const wrap = document.getElementById('compatChips');
    wrap.innerHTML = compatSelections.length
      ? compatSelections.map((c, i) => '<span class="chip active" data-remove-compat="' + i + '" style="cursor:pointer;">' + Utils.escapeHtml(c) + ' &times;</span>').join('')
      : '<span class="hint" style="margin:0;">No specific models added yet.</span>';
  }

  /* ---------- Image preview ---------- */
  function updateImagePreviewFallback() {
    const existingProd = editingProductId ? Store.get('products', []).find(p => p.id === editingProductId) : null;
    const saved = (!imageRemoved && existingProd) ? (Utils.productThumbnail(existingProd) || Utils.productImage(existingProd)) : '';
    const clearBtn = document.getElementById('clearImageBtn');
    const labelEl = document.getElementById('imageDropLabel');
    const subtextEl = document.getElementById('imageDropSubtext');
    if (pendingThumbnail || pendingImage || saved) {
      const previewSrc = pendingThumbnail || pendingImage || saved;
      document.getElementById('imagePreview').innerHTML = '<img src="' + Utils.escapeHtml(previewSrc) + '" alt="">';
      if (pendingImage || pendingThumbnail) {
        const fileName = (document.getElementById('pImageFile').files && document.getElementById('pImageFile').files[0])
          ? document.getElementById('pImageFile').files[0].name
          : 'Image selected';
        if (labelEl) labelEl.textContent = fileName;
        if (subtextEl) {
          const sizeStr = compressedSizeKb ? ' (~' + compressedSizeKb + ' KB)' : '';
          subtextEl.innerHTML = '<span style="color:var(--ok);font-weight:600;">✓ Optimized thumbnail' + sizeStr + '</span> — storage efficient & instant loading in POS & Inventory.';
        }
      } else {
        if (labelEl) labelEl.textContent = 'Click to change image';
        if (subtextEl) subtextEl.textContent = 'Optional — shown in Product Details and in POS. Without a photo, the category icon is used.';
      }
      if (clearBtn) clearBtn.style.display = 'flex';
      return;
    }
    const cat = document.getElementById('pCategory').value;
    document.getElementById('imagePreview').innerHTML = '<svg viewBox="0 0 24 24" style="width:26px;height:26px;stroke:var(--steel);stroke-width:1.7;fill:none;">' + Utils.categoryIcon(cat) + '</svg>';
    if (labelEl) labelEl.textContent = 'Click to choose an image';
    if (subtextEl) subtextEl.textContent = 'Optional — shown in Product Details and in POS. Without a photo, the category icon is used.';
    if (clearBtn) clearBtn.style.display = 'none';
  }

  /* Shrinks the chosen photo down to a lightweight thumbnail (~10 KB – 30 KB)
     so thousands of product photos never bloat the database or browser storage. */
  function resizeImage(file, done) {
    const reader = new FileReader();
    reader.onload = function (ev) {
      const img = new Image();
      img.onload = function () {
        // Standard display image (max 320px, JPEG 0.72) -> ~15-25 KB
        const maxDisplay = 320;
        const scaleDisplay = Math.min(1, maxDisplay / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * scaleDisplay));
        canvas.height = Math.max(1, Math.round(img.height * scaleDisplay));
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';   // JPEG has no transparency
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const displayDataUrl = canvas.toDataURL('image/jpeg', 0.72);

        // Compact thumbnail (max 160px, JPEG 0.75) -> ~8-15 KB
        const maxThumb = 160;
        const scaleThumb = Math.min(1, maxThumb / Math.max(img.width, img.height));
        const thumbCanvas = document.createElement('canvas');
        thumbCanvas.width = Math.max(1, Math.round(img.width * scaleThumb));
        thumbCanvas.height = Math.max(1, Math.round(img.height * scaleThumb));
        const tctx = thumbCanvas.getContext('2d');
        tctx.fillStyle = '#fff';
        tctx.fillRect(0, 0, thumbCanvas.width, thumbCanvas.height);
        tctx.drawImage(img, 0, 0, thumbCanvas.width, thumbCanvas.height);
        const thumbDataUrl = thumbCanvas.toDataURL('image/jpeg', 0.75);

        const thumbBytes = Math.round(thumbDataUrl.length * 0.75);
        const sizeKb = Math.round((thumbBytes / 1024) * 10) / 10;

        done(displayDataUrl, thumbDataUrl, { sizeKb });
      };
      img.onerror = function () { showToast('That file could not be read as an image.', 'danger'); };
      img.src = ev.target.result;
    };
    reader.readAsDataURL(file);
  }

  /* ---------- Add / Edit product modal ---------- */
  function updateIdPreview() {
    const categories = Store.get('categories', []);
    const cat = categories.find(c => c.id === document.getElementById('pCategory').value);
    const products = Store.get('products', []);
    const nextAuto = cat ? Utils.nextId(cat.prefix, products.map(p => p.id), 3) : '\u2014';
    const previewEl = document.getElementById('idPreviewValue');
    if (previewEl) previewEl.textContent = nextAuto;
    const pIdEl = document.getElementById('pId');
    if (pIdEl && !editingProductId) {
      pIdEl.placeholder = cat ? 'Scan QR code or leave blank (Auto: ' + nextAuto + ')' : 'Scan QR code or leave blank to auto-generate';
    }
  }

  /* Warranty (optional): the checkbox reveals the period + coverage fields. They stay disabled
     (and the period stays non-required) while the box is unticked, so validateForm ignores them. */
  function syncWarrantyFields() {
    const on = document.getElementById('pHasWarranty').checked;
    document.getElementById('warrantyFields').style.display = on ? '' : 'none';
    ['pWarrantyDuration', 'pWarrantyUnit', 'pWarrantyCoverage'].forEach(function (id) {
      document.getElementById(id).disabled = !on;
    });
    document.getElementById('pWarrantyDuration').required = on;
  }

  function syncShelfLifeExpiry() {
    if (editingProductId) return;
    const durEl = document.getElementById('pShelfLifeDuration');
    const unitEl = document.getElementById('pShelfLifeUnit');
    const expEl = document.getElementById('pExpiry');
    if (!durEl || !unitEl || !expEl) return;
    const dur = parseInt(durEl.value, 10);
    if (dur > 0) {
      expEl.value = Utils.calculateWarrantyExpiry(Utils.todayStr(), dur, unitEl.value || 'days');
    }
  }

  function warrantyLabel(p) {
    const n = p.warrantyDuration || p.warrantyDays;   // warrantyDays: older records only stored days
    if (!n) return 'No warranty';
    const unit = p.warrantyDuration ? (p.warrantyUnit || 'months') : 'days';
    return n + ' ' + (n === 1 ? unit.replace(/s$/, '') : unit) + (p.warrantyType ? ' \u2014 ' + p.warrantyType : '');
  }

  function openProductModal(mode, productId) {
    editingProductId = mode === 'edit' ? productId : null;
    const products = Store.get('products', []);
    const product = productId ? products.find(p => p.id === productId) : null;

    populateStaticSelects();
    populateCompatBrandSelect();
    document.getElementById('productModalTitle').textContent = mode === 'edit' ? 'Edit Product' : 'Add Product';
    document.getElementById('productForm').reset();
    document.querySelectorAll('#productForm .field.has-error').forEach(f => { f.classList.remove('has-error'); const m = f.querySelector('.field-error-msg'); if (m) m.remove(); });
    compatSelections = [];
    document.getElementById('pImageFile').value = '';
    pendingImage = '';
    pendingThumbnail = '';
    compressedSizeKb = null;
    imageRemoved = false;

    const stockInput = document.getElementById('pStock');
    const stockHint = document.getElementById('stockEditHint');
    const stockField = document.getElementById('pStockField');
    const expiryField = document.getElementById('pExpiryField');
    const shelfLifeField = document.getElementById('pShelfLifeField');
    const shelfLifeLabel = document.getElementById('pShelfLifeLabel');
    const shelfLifeHint = document.getElementById('pShelfLifeHint');

    if (mode === 'edit' && product) {
      if (stockField) stockField.style.display = 'none';
      if (stockInput) {
        stockInput.value = product.stock;
        stockInput.disabled = true;
        stockInput.removeAttribute('required');
      }
      if (stockHint) stockHint.style.display = 'none';

      if (expiryField) expiryField.style.display = 'none';
      const expiryInput = document.getElementById('pExpiry');
      if (expiryInput) {
        expiryInput.value = product.expirationDate ? String(product.expirationDate).slice(0, 10) : '';
        expiryInput.disabled = true;
      }

      if (shelfLifeField) shelfLifeField.classList.add('span-2');
      if (shelfLifeLabel) shelfLifeLabel.textContent = 'Product Shelf Life (Default for new Stock-Ins)';
      if (shelfLifeHint) shelfLifeHint.textContent = 'Sets the default duration used to auto-calculate expiration dates on future deliveries. Does not rewrite past batches.';

      document.getElementById('pName').value = product.name;
      const pBrandEl = document.getElementById('pBrand');
      if (product.brand && !Array.from(pBrandEl.options).some(o => o.value === product.brand)) {
        pBrandEl.insertAdjacentHTML('beforeend', '<option value="' + Utils.escapeHtml(product.brand) + '">' + Utils.escapeHtml(product.brand) + '</option>');
      }
      pBrandEl.value = product.brand || '';
      if (document.getElementById('pSku')) document.getElementById('pSku').value = product.sku || ('TM-' + product.id);
      const pCatEl = document.getElementById('pCategory');
      if (product.category && !Array.from(pCatEl.options).some(o => o.value === product.category)) {
        const curCat = Store.get('categories', []).find(c => c.id === product.category);
        pCatEl.insertAdjacentHTML('beforeend', '<option value="' + Utils.escapeHtml(product.category) + '">' + Utils.escapeHtml(curCat ? curCat.name + ' (Inactive)' : product.category) + '</option>');
      }
      pCatEl.value = product.category;
      const pSupEl = document.getElementById('pSupplier');
      if (product.supplier && !Array.from(pSupEl.options).some(o => o.value === product.supplier)) {
        const curSup = Store.get('suppliers', []).find(s => s.id === product.supplier);
        pSupEl.insertAdjacentHTML('beforeend', '<option value="' + Utils.escapeHtml(product.supplier) + '">' + Utils.escapeHtml(curSup ? curSup.name + ' (Inactive)' : product.supplier) + '</option>');
      }
      pSupEl.value = product.supplier;
      document.getElementById('pSupplierRef').value = product.supplierRef || '';
      document.getElementById('pCompatYears').value = product.compatYears || '';
      document.getElementById('pCost').value = product.costPrice;
      document.getElementById('pPrice').value = product.sellingPrice;
      document.getElementById('pReorder').value = product.reorderLevel;
      document.getElementById('pDescription').value = product.description || '';
      if (document.getElementById('pShelfLifeDuration')) document.getElementById('pShelfLifeDuration').value = product.shelfLifeDuration || '';
      if (document.getElementById('pShelfLifeUnit')) document.getElementById('pShelfLifeUnit').value = product.shelfLifeUnit || 'days';
      document.getElementById('pStorageLocation').value = product.storageLocation || '';
      const warrantyN = product.warrantyDuration || product.warrantyDays;
      if (warrantyN) {
        document.getElementById('pHasWarranty').checked = true;
        document.getElementById('pWarrantyDuration').value = warrantyN;
        document.getElementById('pWarrantyUnit').value = product.warrantyDuration ? (product.warrantyUnit || 'months') : 'days';
        document.getElementById('pWarrantyCoverage').value = product.warrantyType || '';
      }
      const pIdEl = document.getElementById('pId');
      const pIdHint = document.getElementById('pIdHint');
      if (pIdEl) {
        pIdEl.value = product.id;
        pIdEl.disabled = true;
        pIdEl.readOnly = true;
      }
      if (pIdHint) {
        pIdHint.innerHTML = 'Product ID is read-only after creation (<strong class="mono-num" id="idPreviewValue">' + Utils.escapeHtml(product.id) + '</strong>).';
      } else if (document.getElementById('idPreviewValue')) {
        document.getElementById('idPreviewValue').textContent = product.id;
      }
      if (product.compatibility.includes(UNIVERSAL_FIT)) {
        document.getElementById('pUniversal').checked = true;
      } else {
        compatSelections = product.compatibility.slice();
        document.getElementById('pUniversal').checked = false;
      }
    } else {
      if (stockField) stockField.style.display = '';
      if (stockInput) {
        stockInput.disabled = false;
        stockInput.setAttribute('required', '');
        stockInput.value = 0;
      }
      if (stockHint) stockHint.style.display = 'none';

      if (expiryField) expiryField.style.display = '';
      const expiryInput = document.getElementById('pExpiry');
      if (expiryInput) {
        expiryInput.value = '';
        expiryInput.disabled = false;
      }

      if (shelfLifeField) shelfLifeField.classList.remove('span-2');
      if (shelfLifeLabel) shelfLifeLabel.textContent = 'Product Shelf Life (optional)';
      if (shelfLifeHint) shelfLifeHint.textContent = 'Shelf-life duration per batch — counts down relative to when each stock batch is added.';

      if (document.getElementById('pShelfLifeDuration')) document.getElementById('pShelfLifeDuration').value = '';
      if (document.getElementById('pShelfLifeUnit')) document.getElementById('pShelfLifeUnit').value = 'days';
      document.getElementById('pStorageLocation').value = '';
      const pIdEl = document.getElementById('pId');
      const pIdHint = document.getElementById('pIdHint');
      if (pIdEl) {
        pIdEl.value = '';
        pIdEl.disabled = false;
        pIdEl.readOnly = false;
      }
      if (pIdHint) {
        pIdHint.innerHTML = 'Auto-generated ID if left blank: <strong class="mono-num" id="idPreviewValue">\u2014</strong>';
      }
      if (document.getElementById('pSku')) document.getElementById('pSku').value = '';
      document.getElementById('pUniversal').checked = true;   // most parts are universal; untick to pick specific models
      document.getElementById('pCompatYears').value = 'All Years';
      updateIdPreview();
    }
    document.getElementById('pUniversal').dispatchEvent(new Event('change'));
    syncWarrantyFields();
    renderCompatChips();
    updateImagePreviewFallback();
    const deleteWrap = document.getElementById('productDeleteWrap');
    if (deleteWrap) deleteWrap.style.display = (mode === 'edit' && isAdmin) ? 'block' : 'none';
    openModal('productModalOverlay');
  }

  function setProductIdError(text) {
    const pIdEl = document.getElementById('pId');
    const field = pIdEl && pIdEl.closest('.field');
    if (!field) return;
    field.classList.add('has-error');
    let msg = field.querySelector('.field-error-msg');
    if (!msg) { msg = document.createElement('div'); msg.className = 'field-error-msg'; field.appendChild(msg); }
    msg.innerHTML = icon('alertTriangle') + '<span>' + Utils.escapeHtml(text) + '</span>';
  }

  function checkProductIdField(showToastOnDup) {
    const pIdEl = document.getElementById('pId');
    if (editingProductId || !pIdEl || pIdEl.disabled) return true;
    const customId = pIdEl.value.trim().toUpperCase();
    const field = pIdEl.closest('.field');
    const clearErr = function () {
      if (field) {
        field.classList.remove('has-error');
        const msg = field.querySelector('.field-error-msg');
        if (msg) msg.remove();
      }
    };
    if (!customId) {
      clearErr();
      return true;
    }
    if (!/^[A-Za-z0-9\-_]+$/.test(customId)) {
      setProductIdError('Product ID may only contain letters, numbers, dashes (-), and underscores (_). No spaces or special characters.');
      return false;
    }
    const existingProd = Store.get('products', []).find(function (p) { return String(p.id).toUpperCase() === customId; });
    if (existingProd) {
      const dupMsg = "Product ID '" + customId + "' is already in use. Please use a unique ID or update existing stock.";
      setProductIdError(dupMsg);
      if (showToastOnDup) showToast(dupMsg, 'danger');
      return false;
    }
    clearErr();
    return true;
  }

  async function saveProduct() {
    const form = document.getElementById('productForm');
    const pIdEl = document.getElementById('pId');
    let customId = '';
    if (!editingProductId && pIdEl) {
      customId = pIdEl.value.trim().toUpperCase();
      pIdEl.value = customId;
    }
    const formOk = validateForm(form);
    const idOk = checkProductIdField(true);
    if (!idOk) {
      if (pIdEl) pIdEl.focus();
      return;
    }
    if (!formOk) return;
    const isUniversal = document.getElementById('pUniversal').checked;
    let compatibility;
    if (isUniversal) {
      compatibility = [UNIVERSAL_FIT];
    } else {
      if (!compatSelections.length) {
        const curB = document.getElementById('pCompatBrand').value;
        const curM = document.getElementById('pCompatModel').value;
        if (curB && curM) compatSelections.push(curB + ' ' + curM);
      }
      compatibility = compatSelections.length ? compatSelections.slice() : [UNIVERSAL_FIT];
    }
    const categoryId = document.getElementById('pCategory').value;
    const hasWarranty = document.getElementById('pHasWarranty').checked;
    const warrantyDuration = hasWarranty ? (parseInt(document.getElementById('pWarrantyDuration').value, 10) || null) : null;
    const warrantyUnit = hasWarranty ? document.getElementById('pWarrantyUnit').value : null;
    const shelfDurEl = document.getElementById('pShelfLifeDuration');
    const shelfUnitEl = document.getElementById('pShelfLifeUnit');
    const shelfDurRaw = shelfDurEl ? parseInt(shelfDurEl.value, 10) : 0;
    const shelfLifeDuration = (shelfDurRaw && shelfDurRaw > 0) ? shelfDurRaw : null;
    const shelfLifeUnit = shelfLifeDuration ? ((shelfUnitEl && shelfUnitEl.value) || 'days') : null;
    const expInputVal = document.getElementById('pExpiry').value || null;
    const payload = {
      name: document.getElementById('pName').value.trim(),
      brand: document.getElementById('pBrand').value.trim(),
      sku: document.getElementById('pSku') ? document.getElementById('pSku').value.trim() : '',
      category: categoryId,
      supplier: document.getElementById('pSupplier').value,
      supplierRef: document.getElementById('pSupplierRef').value.trim(),
      description: document.getElementById('pDescription').value.trim(),
      costPrice: parseFloat(document.getElementById('pCost').value) || 0,
      sellingPrice: parseFloat(document.getElementById('pPrice').value) || 0,
      reorderLevel: parseInt(document.getElementById('pReorder').value, 10) || 0,
      shelfLifeDuration: shelfLifeDuration,
      shelfLifeUnit: shelfLifeUnit,
      storageLocation: document.getElementById('pStorageLocation').value.trim() || '',
      warrantyDuration: warrantyDuration,
      warrantyUnit: warrantyDuration ? warrantyUnit : null,
      warrantyType: warrantyDuration ? (document.getElementById('pWarrantyCoverage').value.trim() || null) : null,
      /* warrantyDays is the older day-count field; keep it in step (months = 30 days, years = 365) */
      warrantyDays: warrantyDuration ? warrantyDuration * ({ days: 1, months: 30, years: 365 }[warrantyUnit] || 1) : null,
      rubber: false,
      compatibility: compatibility,
      compatYears: document.getElementById('pCompatYears').value.trim() || 'All Years',
      image: imageRemoved ? '' : (pendingImage || (editingProductId ? Utils.productImage(Store.get('products', []).find(p => p.id === editingProductId)) : '') || ''),
      thumbnail: imageRemoved ? '' : (pendingThumbnail || (editingProductId ? Utils.productThumbnail(Store.get('products', []).find(p => p.id === editingProductId)) : '') || '')
    };
    if (editingProductId) {
      const existing = Store.get('products', []).find(p => p.id === editingProductId);
      if (existing && existing.expirationDate) {
        payload.expirationDate = existing.expirationDate;
      }
    } else {
      payload.expirationDate = expInputVal || (shelfLifeDuration ? Utils.calculateWarrantyExpiry(Utils.todayStr(), shelfLifeDuration, shelfLifeUnit) : null);
    }
    if (!editingProductId && customId) payload.id = customId;
    await Utils.withBusy(document.getElementById('saveProductBtn'), async function () {
      try {
        if (editingProductId) {
          const updated = await Api.put('/products/' + encodeURIComponent(editingProductId), payload);
          Store.upsertItem('products', updated);
          showToast('Updated ' + payload.name + '.', 'ok');
        } else {
          payload.stock = parseInt(document.getElementById('pStock').value, 10) || 0;   // opening stock (recorded as a Stock In transaction)
          const created = await Api.post('/products', payload);
          Store.upsertItem('products', created);
          if (payload.stock > 0) {
            try {
              const txns = await Api.get('/inventory/transactions?productId=' + encodeURIComponent(created.id));
              if (Array.isArray(txns)) txns.slice().reverse().forEach(t => Store.upsertItem('inventoryTransactions', t, { prepend: true }));
            } catch (e) { /* background sync will pick it up */ }
          }
          showToast('Added ' + created.name + ' (' + created.id + ').', 'ok');
        }
        closeModal('productModalOverlay');
        afterChange('products');
      } catch (err) {
        if (!editingProductId && err && err.status === 409) {
          setProductIdError(err.message);
          if (pIdEl) pIdEl.focus();
        }
        showToast(err.message, 'danger');
      }
    });
  }

  /* ---------- View modal ---------- */
  function viewField(label, value) {
    return '<div><div class="hint" style="margin:0 0 3px;text-transform:uppercase;letter-spacing:.04em;font-weight:700;">' + label + '</div><div style="font-weight:600;color:var(--ink);font-size:.9rem;">' + value + '</div></div>';
  }
  /* ---------- Product View: Sales + Activity tabs (10 rows per page, independent page state; both reset to page 1 each time a product is opened) ---------- */
  let viewingProductId = null;
  let viewSalesRows = [], viewActRows = [];
  const pgVSales = createPager(document.getElementById('vSalesPager'), function () { renderViewSales(); }, { size: 5, sizes: [5, 10, 25, 50] });
  const pgVAct = createPager(document.getElementById('vActPager'), function () { renderViewActivity(); }, { size: 5, sizes: [5, 10, 25, 50] });
  function renderViewSales() {
    const rows = pgVSales.slice(viewSalesRows);
    document.getElementById('vSalesList').innerHTML = rows.length
      ? '<div class="table-wrap vt-scroll"><table class="vt-table"><thead><tr><th>Date</th><th class="text-right">Qty</th><th class="text-right">Amount</th></tr></thead><tbody>' +
        rows.map(function (r) {
          return '<tr><td class="text-muted">' + Utils.formatDate(r.date) + '</td><td class="text-right mono-num">' + r.qty + '</td><td class="text-right mono-num">' + Utils.formatMoneyHtml(r.subtotal) + '</td></tr>';
        }).join('') + '</tbody></table></div>'
      : '<div class="empty-state">' + icon('sales') + '<h3>No sales yet</h3></div>';
  }
  function renderViewActivity() {
    const rows = pgVAct.slice(viewActRows);
    const vp = Store.get('products', []).find(function (x) { return x.id === viewingProductId; }) || null;
    document.getElementById('vActList').innerHTML = rows.length
      ? '<div class="table-wrap vt-scroll"><table class="vt-table vt-activity"><thead><tr><th>Date</th><th>Type</th><th class="text-right">Qty</th><th>Expiration Date</th><th>Notes</th><th>Staff</th></tr></thead><tbody>' +
        rows.map(function (t) {
          const typeTone = t.type === 'Stock In' ? 'badge-ok' : t.type === 'Sale' ? 'badge-neutral' : 'badge-danger';
          const expStr = Utils.txnBatchExpiry(t, vp);
          const expCell = expStr ? Utils.batchExpiryHtml(expStr, expiryMonths()) : '<span class="text-muted">\u2014</span>';
          const ref = String(t.reference || '').trim();
          const reason = String(t.reason || '').trim();
          const notes = String(t.notes || '').trim();
          const notesLower = notes.toLowerCase();
          const refLower = ref.toLowerCase();
          const reasonLower = reason.toLowerCase();
          const typeLower = String(t.type || '').trim().toLowerCase();

          const parts = [];
          if (ref && (!notes || !notesLower.includes(refLower))) {
            parts.push(ref);
          }
          if (reason) {
            const isRedundantWithType = (typeLower === 'sale' && reasonLower === 'sold') || (reasonLower === typeLower);
            const inNotes = notes && notesLower.includes(reasonLower);
            const inRef = ref && refLower.includes(reasonLower);
            const inParts = parts.some(function (p) { return p.toLowerCase().includes(reasonLower); });
            if (!isRedundantWithType && !inNotes && !inRef && !inParts) {
              parts.push(reason);
            }
          }
          if (notes) {
            const adjMatch = notes.match(/^(Adjusted\s+\d+\s*(?:→|->)\s*\d+(?:\s*\([^)]*\))?)\.\s*(.+)$/i);
            const colonIdx = notes.indexOf(':');
            if (adjMatch) {
              const p1 = adjMatch[1].trim();
              const p2 = adjMatch[2].trim();
              if (p1 && !parts.some(function (p) { return p.toLowerCase().includes(p1.toLowerCase()); })) parts.push(p1);
              if (p2 && !parts.some(function (p) { return p.toLowerCase().includes(p2.toLowerCase()); })) parts.push(p2);
            } else if (colonIdx > 0 && (
              (ref && notes.slice(0, colonIdx).toLowerCase().includes(refLower)) ||
              /^(void(?:ed)? sale|refund(?:ed)? sale|cancel(?:led)? sale|manual adjustment|initial stock)/i.test(notes.slice(0, colonIdx))
            )) {
              let p1 = notes.slice(0, colonIdx).trim().replace(/\b(Void(?:ed)?|Refund(?:ed)?|Cancel(?:led)?)\s+sale\s+(?!\()([A-Za-z0-9\-]+)\b/gi, '$1 sale ($2)');
              let p2 = notes.slice(colonIdx + 1).trim();
              if (p1 && !parts.some(function (p) { return p.toLowerCase().includes(p1.toLowerCase()); })) parts.push(p1);
              if (p2 && !parts.some(function (p) { return p.toLowerCase().includes(p2.toLowerCase()); })) parts.push(p2);
            } else {
              const inParts = parts.some(function (p) { return p.toLowerCase().includes(notesLower); });
              if (!inParts) {
                parts.push(notes.replace(/\b(Void(?:ed)?|Refund(?:ed)?|Cancel(?:led)?)\s+sale\s+(?!\()([A-Za-z0-9\-]+)\b/gi, '$1 sale ($2)'));
              }
            }
          }
          const noteHtml = parts.length > 1
            ? '<ul class="ref-notes-list">' + parts.map(function (it) { return '<li>' + Utils.escapeHtml(it) + '</li>'; }).join('') + '</ul>'
            : (parts[0] ? Utils.escapeHtml(parts[0]) : '\u2014');
          return '<tr>' +
            '<td class="text-muted cell-nowrap">' + Utils.formatDateTime(t.date) + '</td>' +
            '<td class="cell-nowrap"><span class="badge ' + typeTone + '">' + Utils.escapeHtml(t.type) + '</span></td>' +
            '<td class="text-right mono-num cell-nowrap" style="font-weight:700;color:' + (t.quantity < 0 ? 'var(--danger)' : 'var(--ok)') + ';">' + (t.quantity > 0 ? '+' : '') + t.quantity + '</td>' +
            '<td class="cell-nowrap">' + expCell + '</td>' +
            '<td class="text-muted cell-notes">' + noteHtml + '</td>' +
            '<td class="cell-nowrap" style="font-weight:500;">' + Utils.escapeHtml(t.user || '\u2014') + '</td>' +
          '</tr>';
        }).join('') + '</tbody></table></div>'
      : '<div class="empty-state">' + icon('history') + '<h3>No activity yet</h3></div>';
  }

  function openViewModal(productId) {
    const products = Store.get('products', []);
    const categories = Store.get('categories', []);
    const suppliers = Store.get('suppliers', []);
    const sales = Store.get('sales', []).filter(Utils.isCountable);
    const transactions = Store.get('inventoryTransactions', []);
    const p = products.find(x => x.id === productId);
    if (!p) return;
    viewingProductId = p.id;
    const cat = categories.find(c => c.id === p.category);
    const sup = suppliers.find(s => s.id === p.supplier);
    const status = Utils.getStockStatus(p.stock, p.reorderLevel);
    const compat = p.compatibility.includes(UNIVERSAL_FIT) ? 'Universal (All Models)' : p.compatibility.join(', ');
    const expBadge = p.stock > 0 ? Utils.expiryBadge(p, expiryMonths()) : '';
    const imgSrc = Utils.productImage(p);

    document.getElementById('viewModalHead').innerHTML =
      '<div class="vp-head">' +
        '<div class="vp-media">' +
          (imgSrc
            ? '<img src="' + Utils.escapeHtml(imgSrc) + '" alt="' + Utils.escapeHtml(p.name) + '">'
            : '<div class="cell-thumb thumb-' + Utils.escapeHtml(p.category) + '">' +
              '<svg viewBox="0 0 24 24">' + Utils.categoryIcon(p.category) + '</svg></div>') +
        '</div>' +
        '<div class="vp-head-info"><h2>' + Utils.escapeHtml(p.name) + '</h2>' +
        '<div class="flex gap-8" style="flex-wrap:wrap;"><span class="badge ' + Utils.statusClass(status) + '">' + status + '</span>' +
        (expBadge ? ' ' + expBadge : '') +
        (p.archived ? '<span class="badge badge-neutral">Archived</span>' : '') + '</div></div>' +
      '</div>';

    const skuDisplay = p.sku || ('TM-' + p.id);
    document.getElementById('vtab-overview').innerHTML =
      '<p style="color:var(--steel);font-size:.88rem;">' + Utils.escapeHtml(p.description || 'No description yet.') + '</p>' +
      '<div class="form-grid" style="margin-top:6px;">' +
        viewField('Selling Price', Utils.formatMoneyHtml(p.sellingPrice)) +
        viewField('Cost Price', Utils.formatMoneyHtml(p.costPrice)) +
        viewField('Product ID', Utils.escapeHtml(p.id)) +
        viewField('SKU', Utils.escapeHtml(skuDisplay)) +
        viewField('Brand', Utils.escapeHtml(p.brand || '\u2014')) +
        viewField('Category', Utils.escapeHtml(cat ? cat.name : p.category || '\u2014')) +
        viewField('Compatibility', Utils.escapeHtml(compat)) +
        viewField('Model Year', Utils.escapeHtml(p.compatYears || 'All Years')) +
        viewField('Warranty', Utils.escapeHtml(warrantyLabel(p))) +
        (p.category === 'motorcycles' ? viewField('Engine Type', Utils.escapeHtml(p.engineType || '\u2014')) : '') +
        (p.category === 'motorcycles' ? viewField('Displacement / Color', Utils.escapeHtml((p.displacement || '') + (p.color ? ' \u2014 ' + p.color : ''))) : '') +
      '</div>';

    document.getElementById('vtab-inventory').innerHTML =
      '<div class="form-grid">' +
        viewField('Current Stock', p.stock + ' units') +
        viewField('Low Stock Indicator', p.reorderLevel + ' units') +
        viewField('Storage Location', Utils.escapeHtml(p.storageLocation || 'Not assigned')) +
        viewField('Status', status) +
        viewField('Last Updated', Utils.formatDateTime(p.lastUpdated)) +
      '</div>';

    viewSalesRows = [];
    sales.forEach(function (s) {
      s.items.forEach(function (i) { if (i.productId === p.id) viewSalesRows.push({ date: s.date, qty: i.qty, subtotal: i.subtotal }); });
    });
    viewSalesRows.sort(function (a, b) { return new Date(b.date) - new Date(a.date); });
    const unitsSold = viewSalesRows.reduce(function (s, r) { return s + r.qty; }, 0);
    const revenue = viewSalesRows.reduce(function (s, r) { return s + r.subtotal; }, 0);
    document.getElementById('vSalesSummary').innerHTML =
      '<div class="form-grid" style="margin-bottom:14px;">' +
        viewField('Total Units Sold', String(unitsSold)) +
        viewField('Total Revenue', Utils.formatMoneyHtml(revenue)) +
      '</div>';
    pgVSales.reset(); renderViewSales();

    document.getElementById('vtab-supplier').innerHTML = sup
      ? '<div class="form-grid">' +
          viewField('Supplier', Utils.escapeHtml(sup.name)) +
          viewField('Contact', Utils.escapeHtml(sup.contactPerson) + ' \u2014 ' + Utils.escapeHtml(sup.contactNumber)) +
          viewField('Supplier Reference', Utils.escapeHtml(p.supplierRef || '\u2014')) +
          viewField('Last Delivery', sup.lastDelivery ? Utils.formatDate(sup.lastDelivery) : '\u2014') +
        '</div>'
      : '<div class="empty-state">' + icon('suppliers') + '<h3>No supplier on file</h3></div>';

    viewActRows = transactions.filter(function (t) { return t.productId === p.id && t.type !== 'Product Edit'; }).sort(function (a, b) { return new Date(b.date) - new Date(a.date); });
    pgVAct.reset(); renderViewActivity();

    document.querySelectorAll('#viewTabs .tab-btn').forEach(function (b) { b.classList.remove('active'); });
    document.querySelector('#viewTabs .tab-btn[data-tab="overview"]').classList.add('active');
    const vt = document.getElementById('viewTabs');
    if (vt) {
      vt.scrollLeft = 0;
      setTimeout(updateViewTabArrows, 50);
    }
    document.querySelectorAll('#viewModalOverlay .tab-panel').forEach(function (tp) { tp.classList.remove('active'); });
    document.getElementById('vtab-overview').classList.add('active');

    const viewToEditBtn = document.getElementById('viewToEditBtn');
    const viewFooter = document.getElementById('viewModalFooter');
    if (viewToEditBtn) {
      viewToEditBtn.dataset.productId = p.id;
      viewToEditBtn.style.display = isAdmin ? '' : 'none';
    }
    if (viewFooter) {
      viewFooter.style.display = isAdmin ? '' : 'none';
    }
    openModal('viewModalOverlay');
  }

  /* ---------- Stock In / Out modal ---------- */
  function updateStockHint() {
    const products = Store.get('products', []);
    const p = products.find(x => x.id === document.getElementById('sProduct').value);
    document.getElementById('currentStockHint').textContent = p ? ('Current stock: ' + p.stock + ' units') : '';
    if (stockModalType === 'in' && p) {
      document.getElementById('sCostPrice').value = (p.costPrice !== undefined && p.costPrice !== null) ? p.costPrice : '';
      const sDateEl = document.getElementById('sDate');
      const sDateVal = (sDateEl && sDateEl.value) ? sDateEl.value : Utils.todayStr();
      let defaultExp = '';
      if (Number(p.shelfLifeDuration) > 0) {
        defaultExp = Utils.calculateWarrantyExpiry(sDateVal, p.shelfLifeDuration, p.shelfLifeUnit || 'days');
      } else if (p.expirationDate) {
        defaultExp = String(p.expirationDate).slice(0, 10);
      }
      document.getElementById('sExpirationDate').value = defaultExp;
      document.getElementById('sStorageLocation').value = p.storageLocation || '';
    }
  }
  function openStockModal(type, productId) {
    stockModalType = type;
    document.getElementById('stockForm').reset();
    document.querySelectorAll('#stockForm .field.has-error').forEach(f => { f.classList.remove('has-error'); const m = f.querySelector('.field-error-msg'); if (m) m.remove(); });
    document.getElementById('stockModalTitle').textContent = type === 'in' ? 'Stock In' : 'Stock Out';
    document.getElementById('sSupplierField').style.display = type === 'in' ? 'block' : 'none';
    document.getElementById('sReferenceField').style.display = type === 'in' ? 'block' : 'none';
    const extraFields = document.getElementById('stockInExtraFields');
    if (extraFields) extraFields.style.display = type === 'in' ? 'block' : 'none';
    document.getElementById('sReasonField').style.display = type === 'out' ? 'block' : 'none';
    const saveBtn = document.getElementById('saveStockBtn');
    saveBtn.className = 'btn ' + (type === 'in' ? 'btn-primary' : 'btn-danger');
    saveBtn.textContent = type === 'in' ? 'Confirm Stock In' : 'Confirm Stock Out';
    // The product is the inventory row the user clicked; it cannot be switched inside the modal.
    const sp = Store.get('products', []).find(x => x.id === productId);
    document.getElementById('sProduct').value = sp ? sp.id : '';
    document.getElementById('sProductLabel').textContent = sp ? sp.name + ' (' + sp.id + ')' : '\u2014';
    document.getElementById('sDate').value = Analytics.dateKey(Utils.demoNow().toISOString());
    const sSupEl = document.getElementById('sSupplier');
    if (type === 'in' && sp && sp.supplier && sSupEl && Array.from(sSupEl.options).some(function (o) { return o.value === sp.supplier; })) {
      sSupEl.value = sp.supplier;
    }
    updateStockHint();
    openModal('stockModalOverlay');
  }
  async function saveStock() {
    const form = document.getElementById('stockForm');
    if (!validateForm(form)) return;
    const productId = document.getElementById('sProduct').value;
    if (!productId || !Store.get('products', []).some(x => x.id === productId)) { showToast('This product could not be found. Close the window and pick the product from the list again.', 'danger'); return; }
    const qty = parseInt(document.getElementById('sQty').value, 10);
    if (isNaN(qty) || qty < 1) { showToast('Quantity must be a positive whole number (at least 1).', 'danger'); return; }
    if (stockModalType === 'out' && !document.getElementById('sReason').value) { showToast('Please specify a reason for Stock Out.', 'danger'); return; }
    const sDateVal = document.getElementById('sDate').value;
    const isToday = !sDateVal || sDateVal === Utils.todayStr() || (typeof Analytics !== 'undefined' && sDateVal === Analytics.dateKey(new Date().toISOString()));
    const body = { productId: productId, quantity: qty, notes: document.getElementById('sNotes').value.trim() };
    if (!isToday && sDateVal) body.date = sDateVal;
    if (stockModalType === 'in') {
      body.supplierId = document.getElementById('sSupplier').value || undefined;
      body.reference = document.getElementById('sReference').value.trim() || undefined;
      const cp = document.getElementById('sCostPrice').value;
      if (cp !== '') body.costPrice = Number(cp);
      const exp = document.getElementById('sExpirationDate').value;
      if (exp) body.expirationDate = exp;
      const loc = document.getElementById('sStorageLocation').value.trim();
      if (loc) body.storageLocation = loc;
    }
    else body.reason = document.getElementById('sReason').value;
    await Utils.withBusy(document.getElementById('saveStockBtn'), async function () {
      try {
        const r = await Api.post(stockModalType === 'in' ? '/inventory/stock-in' : '/inventory/stock-out', body);
        if (r && r.product) Store.upsertItem('products', r.product);
        if (r && r.transaction) Store.upsertItem('inventoryTransactions', r.transaction, { prepend: true });
        if (r && r.notification) Store.upsertItem('notifications', r.notification, { prepend: true });
        if (stockModalType === 'in' && body.supplierId) {
          Store.upsertItem('suppliers', { id: body.supplierId, lastDelivery: String(body.date || Utils.todayStr()).slice(0, 10) });
        }
        closeModal('stockModalOverlay');
        afterChange('products');
        if (window.Notifications && Notifications.poll) Notifications.poll();
        showToast((stockModalType === 'in' ? 'Stocked in ' : 'Stocked out ') + qty + ' units of ' + r.product.name + '. (' + r.transaction.previousStock + ' \u2192 ' + r.transaction.newStock + ')', 'ok');
      } catch (err) { showToast(err.message, 'danger'); }    // e.g. someone sold the stock a moment ago
    });
  }

  /* ---------- Authorized stock adjustment (Admin) ---------- */
  function openAdjustModal(productId) {
    const p = Store.get('products', []).find(x => x.id === productId);
    if (!p) return;
    document.getElementById('adjProductId').value = p.id;
    document.getElementById('adjProductName').textContent = p.name + ' (' + p.id + ') \u2014 system stock: ' + p.stock;
    const batchField = document.getElementById('adjBatchField');
    const batchSelect = document.getElementById('adjBatch');
    if (batchField && batchSelect) {
      const batches = Utils.computeProductBatches(p, Store.get('inventoryTransactions', []))
        .filter(function (b) { return b.expirationDate && b.remainingQty > 0; })
        .sort(function (a, b) { return String(a.expirationDate).localeCompare(String(b.expirationDate)); });
      if (batches.length > 0) {
        batchSelect.innerHTML = '<option value="">Auto FEFO (Earliest Expiring Batch)</option>' +
          batches.map(function (b) {
            return '<option value="' + Utils.escapeHtml(b.expirationDate) + '">Expires ' + Utils.formatDate(b.expirationDate + 'T00:00:00') + ' (' + b.remainingQty + ' unit' + (b.remainingQty === 1 ? '' : 's') + ')</option>';
          }).join('');
        batchSelect.value = '';
        batchField.style.display = 'block';
      } else {
        batchSelect.innerHTML = '<option value="">Auto FEFO (Earliest Expiring Batch)</option>';
        batchSelect.value = '';
        batchField.style.display = 'none';
      }
    }
    document.getElementById('adjQty').value = p.stock;
    document.getElementById('adjQty').dataset.expectedStock = String(p.stock);
    document.getElementById('adjReason').value = '';
    document.getElementById('adjError').textContent = '';
    openModal('adjustModalOverlay');
  }
  async function saveAdjustment() {
    const reason = document.getElementById('adjReason').value.trim();
    const newQuantity = parseInt(document.getElementById('adjQty').value, 10);
    if (isNaN(newQuantity) || newQuantity < 0) { document.getElementById('adjError').textContent = 'Enter the counted quantity (0 or more).'; return; }
    if (reason.length < 3) { document.getElementById('adjError').textContent = 'A reason is required.'; return; }
    await Utils.withBusy(document.getElementById('adjSaveBtn'), async function () {
      try {
        const expectedStockVal = parseInt(document.getElementById('adjQty').dataset.expectedStock, 10);
        const batchExp = document.getElementById('adjBatch') ? document.getElementById('adjBatch').value : '';
        const payload = { productId: document.getElementById('adjProductId').value, newQuantity: newQuantity, reason: reason };
        if (!isNaN(expectedStockVal) && expectedStockVal >= 0) payload.expectedStock = expectedStockVal;
        if (batchExp) payload.batchExpirationDate = batchExp;
        const r = await Api.post('/inventory/adjust', payload);
        if (r && r.product) Store.upsertItem('products', r.product);
        if (r && r.transaction) Store.upsertItem('inventoryTransactions', r.transaction, { prepend: true });
        if (r && r.notification) Store.upsertItem('notifications', r.notification, { prepend: true });
        closeModal('adjustModalOverlay');
        afterChange('products');
        if (window.Notifications && Notifications.poll) Notifications.poll();
        showToast('Stock adjusted: ' + r.transaction.previousStock + ' \u2192 ' + r.transaction.newStock + '. Logged in history and audit trail.', 'ok');
      } catch (err) { document.getElementById('adjError').textContent = err.message; }
    });
  }

  /* ---------- CSV Export (MIG-03) ---------- */
  function exportInventoryCSV() {
    const products = getFilteredProducts();
    const categories = Store.get('categories', []);
    const suppliers = Store.get('suppliers', []);
    const headers = ['Product ID', 'Name', 'Brand', 'Category', 'Compatibility', 'Supplier', 'Cost Price', 'Selling Price', 'Current Stock', 'Reorder Level', 'Status', 'Archived', 'Expiration Date', 'Last Updated'];
    const rows = products.map(p => {
      const cat = categories.find(c => c.id === p.category);
      const sup = suppliers.find(s => s.id === p.supplier);
      const status = Utils.getStockStatus(p.stock, p.reorderLevel);
      return [
        p.id,
        p.name,
        p.brand || '',
        cat ? cat.name : p.category,
        (p.compatibility || []).join('; '),
        sup ? sup.name : '',
        p.costPrice,
        p.sellingPrice,
        p.stock,
        p.reorderLevel,
        status,
        p.archived ? 'Yes' : 'No',
        p.expirationDate || '',
        p.lastUpdated || ''
      ];
    });
    Utils.exportToCSV('teammotor-inventory.csv', headers, rows);
    showToast('Inventory list exported to CSV.', 'ok');
  }

  /* ---------- Delete / Archive / Unarchive ---------- */
  function deleteProduct(productId) {
    const product = Store.get('products', []).find(p => p.id === productId);
    if (!product) return;
    showConfirm('Delete "' + product.name + '"?', 'Are you sure you want to permanently delete this product from the inventory? This cannot be undone.', async function () {
      try {
        const r = await Api.del('/products/' + encodeURIComponent(productId));
        Store.removeItem('products', productId);
        if (r && r.notification) Store.upsertItem('notifications', r.notification, { prepend: true });
        closeModal('productModalOverlay');
        afterChange('products');
        if (window.Notifications && Notifications.poll) Notifications.poll();
        showToast('Deleted ' + product.name + '.', 'ok');
      } catch (err) {
        showToast(err.message, 'danger');
      }
    });
  }
  function archiveProduct(productId) {
    const product = Store.get('products', []).find(p => p.id === productId);
    if (!product) return;
    showConfirm('Archive ' + product.name + '?', 'Archived products are hidden from POS, the storefront, and default reports, but their history is kept. You can unarchive anytime.', async function () {
      try {
        const p = await Api.post('/products/' + encodeURIComponent(productId) + '/archive', { archived: true });
        const notif = p && p._notification;
        const cleanProd = p ? Object.assign({}, p) : p;
        if (cleanProd) delete cleanProd._notification;
        Store.upsertItem('products', cleanProd);
        if (notif) Store.upsertItem('notifications', notif, { prepend: true });
        afterChange('products');
        if (window.Notifications && Notifications.poll) Notifications.poll();
        showToast(product.name + ' archived.', 'ok');
      }
      catch (err) { showToast(err.message, 'danger'); }
    });
  }
  async function unarchiveProduct(productId) {
    const product = Store.get('products', []).find(p => p.id === productId);
    if (!product) return;
    try {
      const p = await Api.post('/products/' + encodeURIComponent(productId) + '/archive', { archived: false });
      const notif = p && p._notification;
      const cleanProd = p ? Object.assign({}, p) : p;
      if (cleanProd) delete cleanProd._notification;
      Store.upsertItem('products', cleanProd);
      if (notif) Store.upsertItem('notifications', notif, { prepend: true });
      afterChange('products');
      if (window.Notifications && Notifications.poll) Notifications.poll();
      showToast(product.name + ' unarchived.', 'ok');
    }
    catch (err) { showToast(err.message, 'danger'); }
  }

  /* ---------- Category management ---------- */
  const PROTECTED_CATEGORY_ID = 'other-parts';

  function renderCategoryList() {
    const categories = Store.get('categories', []);
    const products = Store.get('products', []);
    document.getElementById('categoryList').innerHTML = categories.map(c => {
      const count = products.filter(p => p.category === c.id && !p.archived).length;
      const inUse = products.some(p => p.category === c.id);
      const isInactive = c.status === 'Inactive';
      const isProtected = c.id === PROTECTED_CATEGORY_ID;
      const lockAttrs = isProtected ? ' disabled style="opacity:.4;cursor:not-allowed;" title="Protected default category"' : '';
      const escCatId = Utils.escapeHtml(c.id);
      return '<div class="manage-filter-row">' +
        '<div class="manage-filter-info"><div style="font-weight:600;color:var(--ink);font-size:.88rem;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
          Utils.escapeHtml(c.name) +
          '<span class="badge ' + (isInactive ? 'badge-danger' : 'badge-ok') + '" style="font-size:0.7rem;padding:2px 6px;">' + (isInactive ? 'Inactive' : 'Active') + '</span>' +
          (isProtected ? '<span class="badge badge-neutral" style="font-size:0.7rem;padding:2px 6px;">Protected</span>' : '') +
        '</div>' +
        '<div class="hint" style="margin:2px 0 0;">Prefix: ' + Utils.escapeHtml(c.prefix) + ' &bull; ' + count + ' product' + (count === 1 ? '' : 's') + '</div></div>' +
        '<div class="manage-filter-actions">' +
          '<button type="button" class="btn btn-secondary btn-sm" data-toggle-category="' + escCatId + '"' +
            (isProtected ? lockAttrs : ' title="' + (isInactive ? 'Activate' : 'Deactivate') + ' category"') + '>' +
            (isInactive ? 'Activate' : 'Deactivate') + '</button>' +
          '<button type="button" class="btn btn-secondary btn-sm" data-edit-category="' + escCatId + '"' +
            (isProtected ? lockAttrs : ' title="Edit category name"') + '>Rename</button>' +
          '<button type="button" class="icon-btn" data-delete-category="' + escCatId + '" aria-label="Delete category ' + Utils.escapeHtml(c.name) + '"' +
            (isProtected ? lockAttrs : (inUse ? ' title="In use \u2014 move its products to another category first" style="opacity:.45;"' : ' title="Delete category"')) + '>' +
            '<svg viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg></button>' +
        '</div>' +
      '</div>';
    }).join('');
  }

  async function editCategory(categoryId) {
    const cat = Store.get('categories', []).find(c => c.id === categoryId);
    if (!cat) return;
    if (cat.id === PROTECTED_CATEGORY_ID) { showToast('The "Others" category is a protected default and cannot be renamed.', 'danger'); return; }
    const newName = prompt('Enter new category name:', cat.name);
    if (newName === null) return;
    const trimmed = newName.trim();
    if (!trimmed) { showToast('Category name cannot be empty.', 'danger'); return; }
    try {
      const updated = await Api.put('/categories/' + encodeURIComponent(categoryId), { name: trimmed });
      Store.upsertItem('categories', updated);
      afterChange('filters');
      showToast('Renamed category to "' + trimmed + '".', 'ok');
    } catch (err) { showToast(err.message, 'danger'); }
  }

  async function toggleCategoryStatus(categoryId) {
    const cat = Store.get('categories', []).find(c => c.id === categoryId);
    if (!cat) return;
    if (cat.id === PROTECTED_CATEGORY_ID) { showToast('The "Others" category is a protected default and cannot be deactivated.', 'danger'); return; }
    const newStatus = cat.status === 'Inactive' ? 'Active' : 'Inactive';
    try {
      const updated = await Api.put('/categories/' + encodeURIComponent(categoryId), { status: newStatus });
      Store.upsertItem('categories', updated);
      afterChange('filters');
      showToast((newStatus === 'Active' ? 'Activated' : 'Deactivated') + ' category "' + cat.name + '".', 'ok');
    } catch (err) { showToast(err.message, 'danger'); }
  }

  /* Delete a category. Only allowed while no product (archived ones included) still uses it, so a product is
     never left pointing at a category that no longer exists. */
  function deleteCategory(categoryId) {
    const cat = Store.get('categories', []).find(c => c.id === categoryId);
    if (!cat) return;
    if (cat.id === PROTECTED_CATEGORY_ID) {
      showToast('The "Others" category is a protected default and cannot be deleted.', 'danger');
      return;
    }
    const used = Store.get('products', []).filter(p => p.category === categoryId).length;
    if (used) {
      showToast('"' + cat.name + '" still has ' + used + ' product' + (used === 1 ? '' : 's') + ' (archived ones count too). Move them to another category first (Edit product \u2192 Category).', 'danger');
      return;
    }
    showConfirm('Delete the "' + cat.name + '" category?', 'It has no products. This removes it from Inventory and POS. You can add it again later.', async function () {
      try {
        await Api.del('/categories/' + encodeURIComponent(categoryId));
        Store.removeItem('categories', categoryId);
        afterChange('filters');
        showToast('Deleted category "' + cat.name + '".', 'ok');
      } catch (err) { showToast(err.message, 'danger'); }
    });
  }
  function derivePrefix(name, existingPrefixes) {
    const taken = existingPrefixes || [];
    let prefix = String(name || '').replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase().padEnd(3, 'X');
    for (let i = 0; taken.indexOf(prefix) !== -1 && i < 26; i++) {
      prefix = prefix.slice(0, 2) + String.fromCharCode(65 + i);
    }
    return taken.indexOf(prefix) !== -1 ? '\u2014' : prefix;
  }

  /* ---------- Brand management (Manage Filters → Manage Brands) ---------- */
  function renderBrandList() {
    const brandListEl = document.getElementById('brandList');
    if (!brandListEl) return;
    const brands = Store.get('brands', []);
    const products = Store.get('products', []);
    if (!brands.length) {
      brandListEl.innerHTML = '<div class="empty-state" style="padding:1.25rem 0;"><h3>No brands added yet</h3><p>Add a brand below so it can be selected when adding products.</p></div>';
      return;
    }
    brandListEl.innerHTML = brands.map(b => {
      const count = products.filter(p => p.brand === b.name && !p.archived).length;
      const inUse = products.some(p => p.brand === b.name);
      const escBrandId = Utils.escapeHtml(b.id);
      return '<div class="manage-filter-row">' +
        '<div class="manage-filter-info"><div style="font-weight:600;color:var(--ink);font-size:.88rem;display:flex;align-items:center;gap:6px;word-break:break-word;">' +
          Utils.escapeHtml(b.name) +
        '</div>' +
        '<div class="hint" style="margin:2px 0 0;">' + count + ' product' + (count === 1 ? '' : 's') + '</div></div>' +
        '<div class="manage-filter-actions">' +
          '<button type="button" class="btn btn-secondary btn-sm" data-edit-brand="' + escBrandId + '" title="Rename brand">Rename</button>' +
          '<button type="button" class="icon-btn" data-delete-brand="' + escBrandId + '" aria-label="Delete brand ' + Utils.escapeHtml(b.name) + '"' +
            (inUse ? ' title="In use \u2014 change the brand on its products first" style="opacity:.45;"' : ' title="Delete brand"') + '>' +
            '<svg viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg></button>' +
        '</div>' +
      '</div>';
    }).join('');
  }

  async function editBrand(brandId) {
    const brand = Store.get('brands', []).find(b => b.id === brandId);
    if (!brand) return;
    const newName = prompt('Enter new brand name:', brand.name);
    if (newName === null) return;
    const trimmed = newName.trim();
    if (!trimmed) { showToast('Brand name cannot be empty.', 'danger'); return; }
    try {
      const updated = await Api.put('/brands/' + encodeURIComponent(brandId), { name: trimmed });
      const finalName = (updated && updated.name) || trimmed;
      Store.upsertItem('brands', updated);
      Store.set('products', Store.get('products', []).map(function (p) {
        return p.brand === brand.name ? Object.assign({}, p, { brand: finalName }) : p;
      }));
      afterChange('filters');
      showToast('Renamed brand to "' + finalName + '".', 'ok');
    } catch (err) { showToast(err.message, 'danger'); }
  }

  function deleteBrand(brandId) {
    const brand = Store.get('brands', []).find(b => b.id === brandId);
    if (!brand) return;
    const used = Store.get('products', []).filter(p => p.brand === brand.name).length;
    if (used) {
      showToast('"' + brand.name + '" is still used by ' + used + ' product' + (used === 1 ? '' : 's') + ' (archived ones count too). Change their brand first (Edit product \u2192 Brand).', 'danger');
      return;
    }
    showConfirm('Delete the "' + brand.name + '" brand?', 'It has no products. This removes it from the Brand dropdown and filters. You can add it again later.', async function () {
      try {
        await Api.del('/brands/' + encodeURIComponent(brandId));
        Store.removeItem('brands', brandId);
        afterChange('filters');
        showToast('Deleted brand "' + brand.name + '".', 'ok');
      } catch (err) { showToast(err.message, 'danger'); }
    });
  }

  /* ---------- Motorcycle Compatibility management (Manage Filters → Manage Motorcycle Compatibility) ---------- */
  function renderMotoBrandList() {
    const wrap = document.getElementById('motoBrandList');
    if (!wrap) return;
    const motoBrands = Store.get('motoBrands', []);
    const products = Store.get('products', []);
    if (!motoBrands.length) {
      wrap.innerHTML = '<div class="empty-state" style="padding:1.25rem 0;"><h3>No motorcycle brands configured</h3><p>Add a motorcycle brand and its models below.</p></div>';
      return;
    }
    wrap.innerHTML = motoBrands.map(mb => {
      const models = Array.isArray(mb.models) ? mb.models : [];
      const brandEntries = models.map(m => mb.name + ' ' + m);
      const brandUsedCount = products.filter(p => (p.compatibility || []).some(c => brandEntries.includes(c))).length;
      const escMbId = Utils.escapeHtml(mb.id);
      const modelChips = models.length
        ? models.map(m => {
            const combo = mb.name + ' ' + m;
            const mUsed = products.some(p => (p.compatibility || []).includes(combo));
            return '<span class="chip" style="display:inline-flex;align-items:center;gap:6px;padding:3px 10px;font-size:.8rem;">' +
              Utils.escapeHtml(m) +
              '<button type="button" data-delete-moto-model="' + Utils.escapeHtml(m) + '" data-moto-id="' + escMbId + '" ' +
                'style="background:none;border:none;cursor:pointer;padding:0;line-height:1;font-size:.95rem;color:var(--steel);' + (mUsed ? 'opacity:.4;' : '') + '" ' +
                'title="' + (mUsed ? 'In use by a product \u2014 remove from product first' : 'Remove model ' + Utils.escapeHtml(m)) + '">&times;</button>' +
            '</span>';
          }).join('')
        : '<span class="hint" style="margin:0;">No models yet \u2014 add one below.</span>';
      return '<div style="padding:12px 0;border-bottom:1px solid var(--border);">' +
        '<div class="flex items-center justify-between" style="margin-bottom:8px;gap:8px;">' +
          '<div style="min-width:0;flex:1;">' +
            '<div style="font-weight:600;color:var(--ink);font-size:.9rem;word-break:break-word;">' + Utils.escapeHtml(mb.name) + '</div>' +
            '<div class="hint" style="margin:2px 0 0;">' + models.length + ' model' + (models.length === 1 ? '' : 's') + ' &bull; ' + brandUsedCount + ' product' + (brandUsedCount === 1 ? '' : 's') + ' linked</div>' +
          '</div>' +
          '<button type="button" class="icon-btn" data-delete-moto-brand="' + escMbId + '" aria-label="Delete motorcycle brand ' + Utils.escapeHtml(mb.name) + '"' +
            (brandUsedCount ? ' title="In use \u2014 remove its models from products first" style="opacity:.45;"' : ' title="Delete motorcycle brand"') + '>' +
            '<svg viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg></button>' +
        '</div>' +
        '<div class="chip-row" style="margin-bottom:8px;flex-wrap:wrap;">' + modelChips + '</div>' +
        '<div class="flex gap-8" style="flex-wrap:wrap;">' +
          '<input type="text" data-new-model-input="' + escMbId + '" maxlength="30" placeholder="Add model for ' + Utils.escapeHtml(mb.name) + ' (e.g. NMAX, Click 160)..." style="flex:1 1 10rem;min-width:0;padding:6px 10px;font-size:.82rem;">' +
          '<button type="button" class="btn btn-secondary btn-sm" data-add-moto-model="' + escMbId + '" style="white-space:nowrap;">+ Add Model</button>' +
        '</div>' +
      '</div>';
    }).join('');
  }

  function deleteMotoBrand(motoId) {
    const mb = Store.get('motoBrands', []).find(x => x.id === motoId);
    if (!mb) return;
    const entries = (mb.models || []).map(m => mb.name + ' ' + m);
    const used = Store.get('products', []).filter(p => (p.compatibility || []).some(c => entries.includes(c))).length;
    if (used) {
      showToast('"' + mb.name + '" models are still used by ' + used + ' product' + (used === 1 ? '' : 's') + ' (archived ones count too). Remove them from those products first.', 'danger');
      return;
    }
    showConfirm('Delete "' + mb.name + '" from Motorcycle Compatibility?', 'This removes ' + mb.name + ' and its models from the compatibility selectors. You can add it again later.', async function () {
      try {
        await Api.del('/moto-brands/' + encodeURIComponent(motoId));
        Store.removeItem('motoBrands', motoId);
        afterChange('filters');
        showToast('Deleted motorcycle brand "' + mb.name + '".', 'ok');
      } catch (err) { showToast(err.message, 'danger'); }
    });
  }

  async function addMotoModel(motoId) {
    const mb = Store.get('motoBrands', []).find(x => x.id === motoId);
    if (!mb) return;
    const input = document.querySelector('[data-new-model-input="' + motoId + '"]');
    const model = input ? input.value.trim() : '';
    if (!model) { showToast('Enter a model name first.', 'danger'); return; }
    try {
      const updated = await Api.post('/moto-brands/' + encodeURIComponent(motoId) + '/models', { model: model });
      if (input) input.value = '';
      Store.upsertItem('motoBrands', updated);
      afterChange('filters');
      showToast('Added model "' + model + '" to ' + mb.name + '.', 'ok');
    } catch (err) { showToast(err.message, 'danger'); }
  }

  function deleteMotoModel(motoId, model) {
    const mb = Store.get('motoBrands', []).find(x => x.id === motoId);
    if (!mb) return;
    const combo = mb.name + ' ' + model;
    const used = Store.get('products', []).filter(p => (p.compatibility || []).includes(combo)).length;
    if (used) {
      showToast('"' + combo + '" is still used by ' + used + ' product' + (used === 1 ? '' : 's') + ' (archived ones count too). Remove it from those products first.', 'danger');
      return;
    }
    showConfirm('Remove model "' + combo + '"?', 'It is not used by any products. You can add it back anytime.', async function () {
      try {
        const updated = await Api.del('/moto-brands/' + encodeURIComponent(motoId) + '/models/' + encodeURIComponent(model));
        Store.upsertItem('motoBrands', updated);
        afterChange('filters');
        showToast('Removed model "' + combo + '".', 'ok');
      } catch (err) { showToast(err.message, 'danger'); }
    });
  }

  /* ---------- Wiring ---------- */
  /* ---------- Suppliers (merged in from the old Suppliers page; Admin only) ---------- */
  let editingSupplierId = null;
  function productsSuppliedBy(supplierId) { return Store.get('products', []).filter(p => p.supplier === supplierId); }
  const pgSup = createPager(document.getElementById('supPager'), function () { renderSupplierList(); }, { size: 5, sizes: [5, 10, 25, 50] });
  function renderSupplierList() {
    const badge = document.getElementById('supplierCountBadge');
    const all = Store.get('suppliers', []);
    if (badge) badge.textContent = all.length;
    const tbody = document.getElementById('suppliersTbody');
    if (!tbody) return;
    const q = document.getElementById('supSearch').value.trim().toLowerCase();
    const suppliers = all.filter(s => !q || [s.name, s.contactPerson, s.contactNumber, s.email].some(f => f && String(f).toLowerCase().indexOf(q) !== -1));
    const pageRows = pgSup.slice(suppliers, q);
    if (!suppliers.length) {
      tbody.innerHTML = '<tr><td colspan="6"><div class="empty-state">' + icon('suppliers') + '<h3>No suppliers found</h3></div></td></tr>';
      return;
    }
    tbody.innerHTML = pageRows.map(s => {
      const count = productsSuppliedBy(s.id).length;
      const contact = [s.contactPerson, s.contactNumber].filter(Boolean).join(' \u00B7 ');
      const escSupId = Utils.escapeHtml(s.id);
      return '<tr>' +
        '<td><div class="cell-trunc" style="font-weight:600;color:var(--ink);" title="' + Utils.escapeHtml(s.name) + '">' + Utils.escapeHtml(s.name) + '</div>' +
          '<div class="cell-trunc text-muted" style="font-size:.78rem;" title="' + Utils.escapeHtml(contact) + '">' + Utils.escapeHtml(contact) + '</div></td>' +
        '<td><span class="cell-trunc" title="' + Utils.escapeHtml(s.email || '') + '">' + Utils.escapeHtml(s.email || '\u2014') + '</span></td>' +
        '<td>' + count + ' product' + (count === 1 ? '' : 's') + '</td>' +
        '<td class="text-muted">' + (s.lastDelivery ? Utils.formatDate(s.lastDelivery) : '\u2014') + '</td>' +
        '<td><span class="badge ' + (s.status === 'Active' ? 'badge-ok' : 'badge-neutral') + '">' + Utils.escapeHtml(s.status) + '</span></td>' +
        '<td><div class="flex gap-8">' +
          '<button class="icon-btn" title="View" data-sup-view="' + escSupId + '">' + icon('eye') + '</button>' +
          (isAdmin ? '<button class="icon-btn" title="Edit" data-sup-edit="' + escSupId + '">' + icon('edit') + '</button>' : '') +
          (isAdmin ? '<button type="button" class="icon-btn" data-sup-delete="' + escSupId + '" aria-label="Delete supplier ' + Utils.escapeHtml(s.name) + '"' +
            (count ? ' title="In use \u2014 change the supplier on its products first" style="opacity:.45;"' : ' title="Delete supplier"') + '>' +
            '<svg viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg></button>' : '') +
        '</div></td></tr>';
    }).join('');
  }
  function deleteSupplier(supplierId) {
    const s = Store.get('suppliers', []).find(x => x.id === supplierId);
    if (!s) return;
    const used = productsSuppliedBy(s.id).length;
    if (used) {
      showToast('"' + s.name + '" is still linked to ' + used + ' product' + (used === 1 ? '' : 's') + ' (archived ones count too). Change their supplier first (Edit product \u2192 Supplier).', 'danger');
      return;
    }
    showConfirm('Delete supplier "' + s.name + '"?', 'It has no products linked. This removes it from the Supplier list and filters. You can add it again later.', async function () {
      try {
        await Api.del('/suppliers/' + encodeURIComponent(supplierId));
        Store.removeItem('suppliers', supplierId);
        afterChange('filters');
        showToast('Deleted supplier "' + s.name + '".', 'ok');
      } catch (err) { showToast(err.message, 'danger'); }
    });
  }
  function openSupplierModal(mode, supplierId) {
    editingSupplierId = mode === 'edit' ? supplierId : null;
    document.getElementById('supplierForm').reset();
    document.querySelectorAll('#supplierForm .field.has-error').forEach(function (f) {
      f.classList.remove('has-error');
      const m = f.querySelector('.field-error-msg');
      if (m) m.remove();
    });
    document.getElementById('supplierModalTitle').textContent = mode === 'edit' ? 'Edit Supplier' : 'Add Supplier';
    if (mode === 'edit') {
      const s = Store.get('suppliers', []).find(x => x.id === supplierId);
      if (!s) return;
      document.getElementById('supName').value = s.name;
      document.getElementById('supContact').value = s.contactPerson;
      document.getElementById('supPhone').value = s.contactNumber;
      document.getElementById('supEmail').value = s.email;
      document.getElementById('supLastDelivery').value = s.lastDelivery || '';
      document.getElementById('supStatus').value = s.status;
    }
    openModal('supplierModalOverlay');
  }
  async function saveSupplier() {
    const form = document.getElementById('supplierForm');
    if (!validateForm(form)) return;
    const payload = {
      name: document.getElementById('supName').value.trim(),
      contactPerson: document.getElementById('supContact').value.trim(),
      contactNumber: document.getElementById('supPhone').value.trim(),
      email: document.getElementById('supEmail').value.trim(),
      lastDelivery: document.getElementById('supLastDelivery').value,
      status: document.getElementById('supStatus').value
    };
    await Utils.withBusy(document.getElementById('saveSupplierBtn'), async function () {
      try {
        let saved;
        if (editingSupplierId) { saved = await Api.put('/suppliers/' + encodeURIComponent(editingSupplierId), payload); showToast('Updated ' + payload.name + '.', 'ok'); }
        else { saved = await Api.post('/suppliers', payload); showToast('Added supplier ' + payload.name + '.', 'ok'); }
        Store.upsertItem('suppliers', saved);
        closeModal('supplierModalOverlay');
        afterChange('filters');                 // refreshes the supplier list AND every supplier dropdown / column on this page
      } catch (err) { showToast(err.message, 'danger'); }
    });
  }
  function openSupplierView(supplierId) {
    const s = Store.get('suppliers', []).find(x => x.id === supplierId);
    if (!s) return;
    const products = productsSuppliedBy(s.id);
    const purchaseHistory = Store.get('inventoryTransactions', [])
      .filter(t => t.type === 'Stock In' && t.supplierId === s.id)
      .sort((a, b) => new Date(b.date) - new Date(a.date));
    document.getElementById('supplierViewBody').innerHTML =
      '<h2 style="margin-bottom:2px;">' + Utils.escapeHtml(s.name) + '</h2>' +
      '<span class="badge ' + (s.status === 'Active' ? 'badge-ok' : 'badge-neutral') + '">' + Utils.escapeHtml(s.status) + '</span>' +
      '<div class="form-grid" style="margin-top:16px;">' +
        viewField('Contact Person', Utils.escapeHtml(s.contactPerson)) +
        viewField('Contact Number', Utils.escapeHtml(s.contactNumber)) +
        viewField('Email', Utils.escapeHtml(s.email)) +
        viewField('Last Delivery', s.lastDelivery ? Utils.formatDate(s.lastDelivery) : '\u2014') +
      '</div>' +
      '<h3 style="margin-top:22px;font-size:.92rem;">Products Supplied (' + products.length + ')</h3>' +
      (products.length
        ? '<ul style="margin-top:8px;">' + products.map(p => '<li style="padding:7px 0;border-bottom:1px solid var(--border);font-size:.85rem;">' + Utils.escapeHtml(p.name) + ' <span class="text-muted">(' + Utils.escapeHtml(p.id) + ')</span></li>').join('') + '</ul>'
        : '<p class="text-muted" style="font-size:.85rem;">No products linked yet.</p>') +
      '<h3 style="margin-top:22px;font-size:.92rem;">Purchase History (' + purchaseHistory.length + ')</h3>' +
      (purchaseHistory.length
        ? '<ul style="margin-top:8px;">' + purchaseHistory.slice(0, 8).map(t =>
            '<li style="display:flex;justify-content:space-between;gap:10px;padding:7px 0;border-bottom:1px solid var(--border);font-size:.85rem;">' +
              '<span>' + Utils.escapeHtml(t.productName) + (t.reference ? ' <span class="text-muted">(' + Utils.escapeHtml(t.reference) + ')</span>' : '') + '</span>' +
              '<span class="mono-num" style="white-space:nowrap;"><strong style="color:var(--ok);">+' + t.quantity + '</strong> &middot; ' + Utils.formatShortDate(t.date) + '</span></li>').join('') + '</ul>'
        : '<p class="text-muted" style="font-size:.85rem;">No stock-in recorded from this supplier yet.</p>');
    const supplierViewToEdit = document.getElementById('supplierViewToEdit');
    supplierViewToEdit.dataset.supplierId = s.id;
    supplierViewToEdit.style.display = isAdmin ? '' : 'none';   // editing suppliers is Admin-only (PUT /api/suppliers/:id)
    openModal('supplierViewOverlay');
  }

  Boot.dom(function () {
    populateStaticSelects();
    populateCompatBrandSelect();
    renderProductsTable();
    renderHistoryTable();
   
    renderSupplierList();
    renderCategoryList();
    renderBrandList();
    renderMotoBrandList();
    if (!isAdmin) { ['manageFiltersBtn', 'manageCategoriesBtn', 'manageSuppliersBtn'].forEach(function (id) { const el = document.getElementById(id); if (el) el.style.display = 'none'; }); }
    document.getElementById('adjSaveBtn').addEventListener('click', saveAdjustment);

    document.getElementById('pCompatBrand').addEventListener('change', function () {
      updateCompatModelOptions();
    });
    document.getElementById('pCategory').addEventListener('change', function () {
      if (!editingProductId) updateIdPreview();
      updateImagePreviewFallback();
    });
    document.getElementById('productForm').addEventListener('submit', function (e) {
      e.preventDefault();
    });
    const pIdInput = document.getElementById('pId');
    if (pIdInput) {
      pIdInput.addEventListener('input', function () {
        const pos = this.selectionStart;
        const up = this.value.toUpperCase();
        if (this.value !== up) {
          this.value = up;
          try { if (typeof pos === 'number') this.setSelectionRange(pos, pos); } catch (e) { /* ignore */ }
        }
        checkProductIdField(false);
      });
      pIdInput.addEventListener('blur', function () {
        this.value = this.value.trim().toUpperCase();
        checkProductIdField(false);
      });
      pIdInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          this.value = this.value.trim().toUpperCase();
          if (checkProductIdField(true)) {
            const nameEl = document.getElementById('pName');
            if (nameEl && !nameEl.value) nameEl.focus();
          }
        }
      });
    }
    const pSkuEl = document.getElementById('pSku');
    if (pSkuEl) {
      pSkuEl.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') e.preventDefault();
      });
    }
    document.getElementById('addCompatBtn').addEventListener('click', function () {
      const brand = document.getElementById('pCompatBrand').value;
      const model = document.getElementById('pCompatModel').value;
      if (!brand || !model) { showToast('Select a motorcycle brand and model first (or add one in Manage Filters).', 'danger'); return; }
      const combo = brand + ' ' + model;
      if (compatSelections.indexOf(combo) !== -1) {
        showToast(combo + ' is already added.', 'warning');
        return;
      }
      compatSelections.push(combo);
      renderCompatChips();
    });
    document.getElementById('compatChips').addEventListener('click', function (e) {
      const target = e.target.closest('[data-remove-compat]');
      if (target) { compatSelections.splice(parseInt(target.dataset.removeCompat, 10), 1); renderCompatChips(); }
    });
    document.getElementById('pHasWarranty').addEventListener('change', syncWarrantyFields);

    const shelfDurInput = document.getElementById('pShelfLifeDuration');
    const shelfUnitSelect = document.getElementById('pShelfLifeUnit');
    const pExpiryInput = document.getElementById('pExpiry');
    if (shelfDurInput) {
      shelfDurInput.addEventListener('input', syncShelfLifeExpiry);
      shelfDurInput.addEventListener('change', syncShelfLifeExpiry);
    }
    if (shelfUnitSelect) shelfUnitSelect.addEventListener('change', syncShelfLifeExpiry);
    if (pExpiryInput) {
      pExpiryInput.addEventListener('change', function () {
        if (this.value && shelfDurInput && !shelfDurInput.value) {
          const diffDays = Math.round((new Date(this.value + 'T00:00:00') - new Date(Utils.todayStr() + 'T00:00:00')) / 86400000);
          if (diffDays > 0) {
            shelfDurInput.value = diffDays;
            if (shelfUnitSelect) shelfUnitSelect.value = 'days';
          }
        }
      });
    }

    const sDateInput = document.getElementById('sDate');
    if (sDateInput) {
      sDateInput.addEventListener('change', function () {
        if (stockModalType !== 'in') return;
        const p = Store.get('products', []).find(x => x.id === document.getElementById('sProduct').value);
        if (p && Number(p.shelfLifeDuration) > 0) {
          document.getElementById('sExpirationDate').value = Utils.calculateWarrantyExpiry(this.value || Utils.todayStr(), p.shelfLifeDuration, p.shelfLifeUnit || 'days');
        }
      });
    }

    document.getElementById('pUniversal').addEventListener('change', function (e) {
      const disabled = e.target.checked;
      document.getElementById('pCompatBrand').disabled = disabled;
      document.getElementById('pCompatModel').disabled = disabled;
      document.getElementById('addCompatBtn').disabled = disabled;
      document.getElementById('compatChips').style.opacity = disabled ? '.4' : '1';
    });

    document.getElementById('imageDropZone').addEventListener('click', function () { document.getElementById('pImageFile').click(); });
    const clearImgBtn = document.getElementById('clearImageBtn');
    if (clearImgBtn) {
      clearImgBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        pendingImage = '';
        pendingThumbnail = '';
        compressedSizeKb = null;
        imageRemoved = true;
        document.getElementById('pImageFile').value = '';
        updateImagePreviewFallback();
      });
    }
    document.getElementById('pImageFile').addEventListener('change', function (e) {
      const file = e.target.files[0];
      if (!file) return;
      resizeImage(file, function (dataUrl, thumbUrl, meta) {
        pendingImage = dataUrl;
        pendingThumbnail = thumbUrl || dataUrl;
        imageRemoved = false;
        compressedSizeKb = meta ? meta.sizeKb : null;
        updateImagePreviewFallback();
      });
    });

    const exportBtn = document.getElementById('exportInventoryBtn');
    if (exportBtn) exportBtn.addEventListener('click', exportInventoryCSV);
    document.getElementById('addProductBtn').addEventListener('click', function () { openProductModal('add'); });
    document.getElementById('saveProductBtn').addEventListener('click', saveProduct);
    const deleteProductModalBtn = document.getElementById('deleteProductModalBtn');
    if (deleteProductModalBtn) {
      deleteProductModalBtn.addEventListener('click', function () {
        if (editingProductId) deleteProduct(editingProductId);
      });
    }
    document.getElementById('saveStockBtn').addEventListener('click', saveStock);
    document.getElementById('viewToEditBtn').addEventListener('click', function () {
      const id = document.getElementById('viewToEditBtn').dataset.productId;
      closeModal('viewModalOverlay');
      openProductModal('edit', id);
    });

    const openManageFilters = function () {
      renderCategoryList();
      renderBrandList();
      document.getElementById('supSearch').value = '';
      pgSup.reset();
      renderSupplierList();
      renderMotoBrandList();
      openModal('categoryModalOverlay');
      const activeTab = document.querySelector('#filterTabs .tab-btn.active');
      if (activeTab && typeof activeTab.scrollIntoView === 'function') {
        setTimeout(function () {
          activeTab.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
        }, 50);
      }
    };
    ['manageFiltersBtn', 'manageCategoriesBtn'].forEach(function (id) {
      const el = document.getElementById(id);
      if (el) el.addEventListener('click', openManageFilters);
    });
    document.querySelectorAll('#filterTabs .tab-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        document.querySelectorAll('#filterTabs .tab-btn').forEach(function (b) { b.classList.remove('active'); });
        document.querySelectorAll('#categoryModalOverlay .tab-panel').forEach(function (tp) { tp.classList.remove('active'); });
        btn.classList.add('active');
        const panel = document.getElementById('ftab-' + btn.dataset.filterTab);
        if (panel) panel.classList.add('active');
        if (typeof btn.scrollIntoView === 'function') {
          btn.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
        }
      });
    });
    document.getElementById('supSearch').addEventListener('input', renderSupplierList);
    document.getElementById('addSupplierBtn').addEventListener('click', function () { openSupplierModal('add'); });
    document.getElementById('saveSupplierBtn').addEventListener('click', saveSupplier);
    document.getElementById('suppliersTbody').addEventListener('click', function (e) {
      const v = e.target.closest('[data-sup-view]'), ed = e.target.closest('[data-sup-edit]'), del = e.target.closest('[data-sup-delete]');
      if (v) openSupplierView(v.dataset.supView);
      else if (ed) openSupplierModal('edit', ed.dataset.supEdit);
      else if (del) deleteSupplier(del.dataset.supDelete);
    });
    document.getElementById('supplierViewToEdit').addEventListener('click', function () {
      const id = this.dataset.supplierId; closeModal('supplierViewOverlay'); openSupplierModal('edit', id);
    });
    document.getElementById('newCategoryName').addEventListener('input', function (e) {
      const categories = Store.get('categories', []);
      document.getElementById('newCategoryPrefix').textContent = e.target.value.trim() ? derivePrefix(e.target.value, categories.map(c => c.prefix)) : '\u2014';
    });
    document.getElementById('addCategoryBtn').addEventListener('click', async function () {
      const nameInput = document.getElementById('newCategoryName');
      const name = nameInput.value.trim();
      if (!name) { showToast('Enter a category name first.', 'danger'); return; }
      await Utils.withBusy(this, async function () {
        try {
          const created = await Api.post('/categories', { name: name });
          nameInput.value = '';
          document.getElementById('newCategoryPrefix').textContent = '\u2014';
          Store.upsertItem('categories', created);
          afterChange('filters');
          showToast('Added category "' + name + '".', 'ok');
        } catch (err) { showToast(err.message, 'danger'); }
      });
    });
    document.getElementById('categoryList').addEventListener('click', function (e) {
      const delBtn = e.target.closest('[data-delete-category]');
      if (delBtn) { deleteCategory(delBtn.dataset.deleteCategory); return; }
      const editBtn = e.target.closest('[data-edit-category]');
      if (editBtn) { editCategory(editBtn.dataset.editCategory); return; }
      const toggleBtn = e.target.closest('[data-toggle-category]');
      if (toggleBtn) { toggleCategoryStatus(toggleBtn.dataset.toggleCategory); return; }
    });

    /* Manage Brands wiring */
    const addBrandHandler = async function () {
      const nameInput = document.getElementById('newBrandName');
      const name = nameInput ? nameInput.value.trim() : '';
      if (!name) { showToast('Enter a brand name first.', 'danger'); return; }
      await Utils.withBusy(document.getElementById('addBrandBtn'), async function () {
        try {
          const created = await Api.post('/brands', { name: name });
          nameInput.value = '';
          Store.upsertItem('brands', created);
          afterChange('filters');
          showToast('Added brand "' + name + '".', 'ok');
        } catch (err) { showToast(err.message, 'danger'); }
      });
    };
    const addBrandBtn = document.getElementById('addBrandBtn');
    if (addBrandBtn) addBrandBtn.addEventListener('click', addBrandHandler);
    const newBrandInput = document.getElementById('newBrandName');
    if (newBrandInput) newBrandInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); addBrandHandler(); } });
    const brandListEl = document.getElementById('brandList');
    if (brandListEl) {
      brandListEl.addEventListener('click', function (e) {
        const delBtn = e.target.closest('[data-delete-brand]');
        if (delBtn) { deleteBrand(delBtn.dataset.deleteBrand); return; }
        const editBtn = e.target.closest('[data-edit-brand]');
        if (editBtn) { editBrand(editBtn.dataset.editBrand); return; }
      });
    }

    /* Manage Motorcycle Compatibility wiring */
    const addMotoBrandHandler = async function () {
      const nameInput = document.getElementById('newMotoBrandName');
      const modelsInput = document.getElementById('newMotoBrandModels');
      const name = nameInput ? nameInput.value.trim() : '';
      const rawModels = modelsInput ? modelsInput.value.trim() : '';
      const models = rawModels ? rawModels.split(',').map(m => m.trim()).filter(Boolean) : [];
      if (!name || !models.length) {
        showToast('Please fill in both Motorcycle Brand and Initial Models.', 'danger');
        if (!name && nameInput) nameInput.focus();
        else if (modelsInput) modelsInput.focus();
        return;
      }
      await Utils.withBusy(document.getElementById('addMotoBrandBtn'), async function () {
        try {
          const created = await Api.post('/moto-brands', { name: name, models: models });
          if (nameInput) nameInput.value = '';
          if (modelsInput) modelsInput.value = '';
          Store.upsertItem('motoBrands', created);
          afterChange('filters');
          showToast('Added motorcycle brand "' + name + '" with ' + models.length + ' model' + (models.length === 1 ? '' : 's') + '.', 'ok');
        } catch (err) { showToast(err.message, 'danger'); }
      });
    };
    const addMotoBrandBtn = document.getElementById('addMotoBrandBtn');
    if (addMotoBrandBtn) addMotoBrandBtn.addEventListener('click', addMotoBrandHandler);
    const newMotoBrandNameInput = document.getElementById('newMotoBrandName');
    if (newMotoBrandNameInput) newMotoBrandNameInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); addMotoBrandHandler(); } });
    const newMotoBrandModelsInput = document.getElementById('newMotoBrandModels');
    if (newMotoBrandModelsInput) newMotoBrandModelsInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); addMotoBrandHandler(); } });
    const motoBrandListEl = document.getElementById('motoBrandList');
    if (motoBrandListEl) {
      motoBrandListEl.addEventListener('click', function (e) {
        const delBrandBtn = e.target.closest('[data-delete-moto-brand]');
        if (delBrandBtn) { deleteMotoBrand(delBrandBtn.dataset.deleteMotoBrand); return; }
        const addModelBtn = e.target.closest('[data-add-moto-model]');
        if (addModelBtn) { addMotoModel(addModelBtn.dataset.addMotoModel); return; }
        const delModelBtn = e.target.closest('[data-delete-moto-model]');
        if (delModelBtn) { deleteMotoModel(delModelBtn.dataset.motoId, delModelBtn.dataset.deleteMotoModel); return; }
      });
      motoBrandListEl.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && e.target.matches('[data-new-model-input]')) {
          e.preventDefault();
          addMotoModel(e.target.dataset.newModelInput);
        }
      });
    }

    const prodTbody = document.getElementById('productsTbody');
    if (prodTbody) {
      prodTbody.addEventListener('click', function (e) {
        const viewBtn = e.target.closest('[data-view]');
        const editBtn = e.target.closest('[data-edit]');
        const inBtn = e.target.closest('[data-stockin]');
        const outBtn = e.target.closest('[data-stockout]');
        const adjustBtn = e.target.closest('[data-adjust]');
        const archiveBtn = e.target.closest('[data-archive]');
        const unarchiveBtn = e.target.closest('[data-unarchive]');
        const delProdBtn = e.target.closest('[data-delete-prod]');
        const thumbBtn = e.target.closest('.cell-thumb[data-prod-thumb-id]');
        if (thumbBtn && !viewBtn && !editBtn) openViewModal(thumbBtn.dataset.prodThumbId);
        else if (viewBtn) openViewModal(viewBtn.dataset.view);
        else if (editBtn) openProductModal('edit', editBtn.dataset.edit);
        else if (inBtn) openStockModal('in', inBtn.dataset.stockin);
        else if (outBtn) openStockModal('out', outBtn.dataset.stockout);
        else if (adjustBtn) openAdjustModal(adjustBtn.dataset.adjust);
        else if (archiveBtn) archiveProduct(archiveBtn.dataset.archive);
        else if (unarchiveBtn) unarchiveProduct(unarchiveBtn.dataset.unarchive);
        else if (delProdBtn) deleteProduct(delProdBtn.dataset.deleteProd);
      });

      prodTbody.addEventListener('mouseover', function (e) {
        const thumb = e.target.closest('.cell-thumb[data-prod-thumb-id]');
        if (thumb && prodTbody.contains(thumb)) {
          showThumbPopover(thumb);
        }
      });
      prodTbody.addEventListener('mouseout', function (e) {
        const thumb = e.target.closest('.cell-thumb[data-prod-thumb-id]');
        if (thumb) {
          const related = e.relatedTarget;
          if (!thumb.contains(related)) {
            hideThumbPopover();
          }
        }
      });
    }

    window.addEventListener('scroll', hideThumbPopover, { passive: true });
    window.addEventListener('resize', hideThumbPopover, { passive: true });
    const invTableWrap = document.querySelector('.page-inventory .table-wrap');
    if (invTableWrap) invTableWrap.addEventListener('scroll', hideThumbPopover, { passive: true });

    document.getElementById('toggleArchivedChip').addEventListener('click', function () {
      showArchived = !showArchived;
      this.classList.toggle('active', showArchived);
      this.textContent = showArchived ? 'Showing Archived' : 'Show Archived';
      renderProductsTable();
    });

    document.getElementById('filterHistReason').addEventListener('change', renderHistoryTable);

    document.querySelectorAll('[data-close]').forEach(function (btn) { btn.addEventListener('click', function () { closeModal(btn.dataset.close); }); });
    document.querySelectorAll('.modal-overlay').forEach(function (overlay) {
      overlay.addEventListener('click', function (e) { if (e.target === overlay) closeModal(overlay.id); });
    });

    ['invSearch'].forEach(function (id) { document.getElementById(id).addEventListener('input', renderProductsTable); });
    ['filterCategory', 'filterStatus', 'filterModel', 'filterProductBrand', 'filterSupplier', 'sortBy'].forEach(function (id) {
      document.getElementById(id).addEventListener('change', renderProductsTable);
    });
    document.getElementById('filterBrand').addEventListener('change', function () {
      const brand = document.getElementById('filterBrand').value;
      const motoMap = getMotoBrandsMap();
      document.getElementById('filterModel').innerHTML = '<option value="">Any Model</option>' + (motoMap[brand] || []).map(function (m) { return '<option value="' + Utils.escapeHtml(m) + '">' + Utils.escapeHtml(m) + '</option>'; }).join('');
      renderProductsTable();
    });
    document.getElementById('histSearch').addEventListener('input', renderHistoryTable);
    document.getElementById('filterHistType').addEventListener('change', renderHistoryTable);

    document.querySelectorAll('.page-header .tab-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        document.querySelectorAll('.page-header .tab-btn').forEach(function (b) { b.classList.remove('active'); });
        document.querySelectorAll('#tab-products, #tab-history').forEach(function (p) { p.classList.remove('active'); });
        btn.classList.add('active');
        document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
      });
    });
    document.querySelectorAll('#viewTabs .tab-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        document.querySelectorAll('#viewTabs .tab-btn').forEach(function (b) { b.classList.remove('active'); });
        document.querySelectorAll('#viewModalOverlay .tab-panel').forEach(function (tp) { tp.classList.remove('active'); });
        btn.classList.add('active');
        document.getElementById('vtab-' + btn.dataset.tab).classList.add('active');
        if (typeof btn.scrollIntoView === 'function') {
          btn.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
        }
      });
    });

    const vtPrev = document.getElementById('viewTabsPrev');
    if (vtPrev) {
      vtPrev.addEventListener('click', function () {
        const vt = document.getElementById('viewTabs');
        if (vt) {
          vt.scrollBy({ left: -140, behavior: 'smooth' });
          setTimeout(updateViewTabArrows, 200);
        }
      });
    }
    const vtNext = document.getElementById('viewTabsNext');
    if (vtNext) {
      vtNext.addEventListener('click', function () {
        const vt = document.getElementById('viewTabs');
        if (vt) {
          vt.scrollBy({ left: 140, behavior: 'smooth' });
          setTimeout(updateViewTabArrows, 200);
        }
      });
    }
    const vtElem = document.getElementById('viewTabs');
    if (vtElem) {
      vtElem.addEventListener('scroll', updateViewTabArrows, { passive: true });
    }
  });

  function updateViewTabArrows() {
    const vt = document.getElementById('viewTabs');
    const prev = document.getElementById('viewTabsPrev');
    const next = document.getElementById('viewTabsNext');
    if (!vt || !prev || !next) return;
    const maxScroll = vt.scrollWidth - vt.clientWidth;
    if (maxScroll <= 4) {
      prev.classList.add('is-disabled');
      next.classList.add('is-disabled');
    } else {
      if (vt.scrollLeft <= 4) prev.classList.add('is-disabled');
      else prev.classList.remove('is-disabled');
      if (vt.scrollLeft >= maxScroll - 4) next.classList.add('is-disabled');
      else next.classList.remove('is-disabled');
    }
  }

  window.addEventListener('store:refreshed', function () {
    if (document.body.classList.contains('shift-locked')) return;
    const modal = document.getElementById('productModalOverlay');
    if ((!modal || !modal.classList.contains('open')) && document.getElementById('filterCategory')) {
      populateStaticSelects();
      if (document.getElementById('pCompatBrand')) populateCompatBrandSelect();
    }
    if (document.getElementById('productsTbody')) renderProductsTable();
    if (document.getElementById('historyTbody')) renderHistoryTable();
  });
});
