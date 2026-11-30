/* ==========================================================================
   dashboard.js — powers index.html (Dashboard)
   --------------------------------------------------------------------------
   Everything here is calculated from the live Inventory + POS data in the Store (products, sales,
   inventory transactions, warranties); nothing is hard-coded or taken from the demo seed.
   render() redraws the whole page from the Store, so it serves the first load AND the automatic refresh
   (every 30 s and whenever the tab becomes visible again), which is how a sale made at the POS shows up
   here without reloading.

   Layout: six status cards (good = green, low/critical = red, each with a text cue so colour is never the
   only signal) and ONE panel whose chips switch between Recent Sales, Sales Trend, Low Stock, Out of Stock,
   Expiring, Warranties, Stock-In and Top / Slow Sellers. The panel scrolls inside itself, so the page
   itself fits one screen.
   ========================================================================== */
Boot.ready(function () {
  if (!initShell('dashboard')) return;

  const $ = function (id) { return document.getElementById(id); };
  const esc = function (s) { return Utils.escapeHtml(s); };
  const DAY = 86400000;
  const startOfDay = function (d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
  const unitsIn = function (list) { return list.reduce(function (n, s) { return n + s.items.reduce(function (m, i) { return m + i.qty; }, 0); }, 0); };

  let view = 'recent';       // which panel view is showing
  let period = 'today';      // today | week | month  (Products Sold card + Top / Slow Sellers)
  let trendRange = 'week';   // week | month | year   (Sales Trend view)
  const PERIOD_LABEL = { today: 'today', week: 'in the last 7 days', month: 'in the last 30 days' };
  const PERIOD_DAYS = { today: 1, week: 7, month: 30 };

  /* ---------- everything the page shows, derived once per render ---------- */
  function collect() {
    const now = Utils.demoNow();
    const allProducts = Store.get('products', []);
    const products = allProducts.filter(function (p) { return !p.archived; });
    const sales = Store.get('sales', []).filter(Utils.isCountable);
    const prodById = new Map(allProducts.map(function (p) { return [p.id, p]; }));
    const warranties = Store.get('warranties', []).filter(function (w) {
      const prod = prodById.get(w.productId);
      return !(prod && !Utils.hasProductWarranty(prod));
    });
    const months = (Store.get('settings', {}).expiryWarningMonths) || 3;

    const todaySales = Analytics.salesToday(sales, now);
    // "yesterday so far": same clock time yesterday, so a quiet morning is not flagged red against a full day
    const y0 = startOfDay(now).getTime() - DAY, y1 = now.getTime() - DAY;
    const ySoFar = sales.filter(function (s) { const t = new Date(s.date).getTime(); return t >= y0 && t <= y1; });

    const pStart = startOfDay(now).getTime() - (PERIOD_DAYS[period] - 1) * DAY;
    const periodSales = sales.filter(function (s) { return new Date(s.date).getTime() >= pStart; });
    const allTxns = Store.get('inventoryTransactions', []);
    const periodStockIn = allTxns.filter(function (t) {
      return t.type === 'Stock In' && new Date(t.date).getTime() >= pStart;
    });
    const unitsStocked = periodStockIn.reduce(function (sum, t) {
      return sum + Math.max(0, Number(t.quantity) || 0);
    }, 0);

    const withExpiry = products.filter(function (p) { return p.stock > 0 && p.expirationDate; });
    return {
      now: now, allProducts: allProducts, products: products, sales: sales, warranties: warranties, months: months,
      todaySales: todaySales, ySoFar: ySoFar, periodSales: periodSales,
      unitsStocked: unitsStocked,
      low: Analytics.lowStockProducts(products), out: Analytics.outOfStockProducts(products),
      expired: withExpiry.filter(function (p) { return Utils.expiryStatus(p, months) === 'Expired'; }),
      expiring: withExpiry.filter(function (p) { return Utils.expiryStatus(p, months) === 'Expiring Soon'; }),
      warrantySoon: warranties.filter(function (w) { return Utils.getWarrantyStatus(w, now) === 'Expiring Soon'; }),
      customers: Store.get('customers', []),
      categories: Store.get('categories', []),
      units: products.reduce(function (n, p) { return n + p.stock; }, 0)
    };
  }

  /* ---------- the status cards ---------- */
  function renderCards(d) {
    const session = getSession();
    const isStaff = session ? session.role === 'Staff' : false;
    const todayTotal = Analytics.sumTotal(d.todaySales), yTotal = Analytics.sumTotal(d.ySoFar);
    let salesTone = 'neutral', salesSub;
    if (!d.todaySales.length) { salesSub = 'No sales yet today'; }
    else if (!yTotal) { salesTone = 'ok'; salesSub = '\u2713 ' + d.todaySales.length + ' transaction' + (d.todaySales.length === 1 ? '' : 's'); }
    else {
      const pct = Math.round((todayTotal - yTotal) / yTotal * 100);
      salesTone = pct >= 0 ? 'ok' : 'danger';
      salesSub = (pct >= 0 ? '\u25B2 ' : '\u25BC ') + Math.abs(pct) + '% vs this time yesterday';
    }
    const unitsSold = unitsIn(d.periodSales);

    let cards;
    if (isStaff) {
      // Staff Dashboard: excludes Today's Sales and Upcoming Warranties; adds Stocked Products in between Total Products and Low Stock
      cards = [
        { href: 'inventory.html', label: 'Total Products', value: d.products.length, sub: d.categories.length + ' categories \u00B7 ' + d.units.toLocaleString('en-PH') + ' units in stock', icon: 'box', tone: 'neutral' },
        { view: 'stockin', label: 'Stocked Products', value: (d.unitsStocked || 0).toLocaleString('en-PH'), sub: d.unitsStocked ? '\u2713 units added ' + PERIOD_LABEL[period] : 'No stock added ' + PERIOD_LABEL[period], icon: 'stockIn', tone: d.unitsStocked ? 'ok' : 'neutral' },
        { view: 'low', label: 'Low Stock', value: d.low.length, sub: d.low.length ? '! At or below reorder level' : '\u2713 All above reorder level', icon: 'alertTriangle', tone: d.low.length ? 'danger' : 'ok' },
        { view: 'out', label: 'Out of Stock', value: d.out.length, sub: d.out.length ? '! Needs immediate restock' : '\u2713 Nothing sold out', icon: 'xCircle', tone: d.out.length ? 'danger' : 'ok' },
        { view: 'perf', label: 'Products Sold', value: unitsSold.toLocaleString('en-PH'), sub: unitsSold ? '\u2713 units ' + PERIOD_LABEL[period] : 'No units sold ' + PERIOD_LABEL[period], icon: 'cart', tone: unitsSold ? 'ok' : 'neutral' }
      ];
    } else {
      // Admin Dashboard: shows all operational and financial overview cards (including Stocked Products in between Total Products and Low Stock)
      cards = [
        { view: 'recent', label: "Today's Sales", value: Utils.formatCardPHP(todayTotal), title: Utils.formatPHP(todayTotal), sub: salesSub, icon: 'trendUp', tone: salesTone },
        { href: 'inventory.html', label: 'Total Products', value: d.products.length, sub: d.categories.length + ' categories \u00B7 ' + d.units.toLocaleString('en-PH') + ' units in stock', icon: 'box', tone: 'neutral' },
        { view: 'stockin', label: 'Stocked Products', value: (d.unitsStocked || 0).toLocaleString('en-PH'), sub: d.unitsStocked ? '\u2713 units added ' + PERIOD_LABEL[period] : 'No stock added ' + PERIOD_LABEL[period], icon: 'stockIn', tone: d.unitsStocked ? 'ok' : 'neutral' },
        { view: 'low', label: 'Low Stock', value: d.low.length, sub: d.low.length ? '! At or below reorder level' : '\u2713 All above reorder level', icon: 'alertTriangle', tone: d.low.length ? 'danger' : 'ok' },
        { view: 'out', label: 'Out of Stock', value: d.out.length, sub: d.out.length ? '! Needs immediate restock' : '\u2713 Nothing sold out', icon: 'xCircle', tone: d.out.length ? 'danger' : 'ok' },
        { view: 'perf', label: 'Products Sold', value: unitsSold.toLocaleString('en-PH'), sub: unitsSold ? '\u2713 units ' + PERIOD_LABEL[period] : 'No units sold ' + PERIOD_LABEL[period], icon: 'cart', tone: unitsSold ? 'ok' : 'neutral' },
        { view: 'warranty', label: 'Upcoming Warranties', value: d.warrantySoon.length, sub: d.warrantySoon.length ? '! Expiring soon' : '\u2713 None expiring soon', icon: 'shield', tone: d.warrantySoon.length ? 'danger' : 'ok' }
      ];
    }

    const grid = $('statGrid');
    if (grid) {
      grid.classList.toggle('has-5-cards', cards.length === 5);
      grid.classList.toggle('has-7-cards', cards.length === 7);
    }
    grid.innerHTML = cards.map(function (c) {
      const inner = '<div class="stat-icon tone-' + c.tone + '">' + icon(c.icon) + '</div>' +
        '<div class="stat-label">' + c.label + '</div><div class="stat-value">' + c.value + '</div><div class="stat-sub">' + c.sub + '</div>';
      const aria = ' aria-label="' + esc(c.label + ': ' + String(c.value).replace(/<[^>]*>/g, '') + '. ' + c.sub.replace(/^[\u2713!\u25B2\u25BC]\s*/, '')) + '"';
      const titleAttr = c.title ? ' title="' + esc(c.title) + '"' : '';
      return c.href
        ? '<a class="stat-card tone-' + c.tone + '" href="' + c.href + '"' + aria + titleAttr + '>' + inner + '</a>'
        : '<button type="button" class="stat-card tone-' + c.tone + '" data-view="' + c.view + '"' + aria + titleAttr + '>' + inner + '</button>';
    }).join('');
  }

  /* ---------- chips that choose the panel view ---------- */
  function renderChips(d) {
    const chips = [
      { v: 'recent', label: 'Recent Sales' },
      { v: 'trend', label: 'Sales Trend' },
      { v: 'low', label: 'Low Stock', n: d.low.length, tone: 'warn' },
      { v: 'out', label: 'Out of Stock', n: d.out.length, tone: 'danger' },
      { v: 'expiring', label: 'Expiring', n: d.expired.length + d.expiring.length, tone: d.expired.length > 0 ? 'danger' : (d.expiring.length > 0 ? 'warn' : '') },
      { v: 'warranty', label: 'Warranties', n: d.warrantySoon.length, tone: d.warrantySoon.length > 0 ? 'warn' : '' },
      { v: 'stockin', label: 'Recent Stock-In' },
      { v: 'perf', label: 'Top / Slow Sellers' }
    ];
    $('dashViews').innerHTML = chips.map(function (c) {
      const toneClass = c.tone ? ' is-' + c.tone : (c.bad ? ' is-bad' : '');
      return '<button type="button" role="tab" class="chip' + (view === c.v ? ' active' : '') + '" data-view="' + c.v + '" aria-selected="' + (view === c.v) + '">' + c.label +
        (c.n ? '<span class="chip-count' + toneClass + '">' + c.n + '</span>' : '') + '</button>';
    }).join('');
  }

  /* ---------- panel views ---------- */
  const empty = function (ico, text) { return '<div class="empty-state">' + icon(ico) + '<h3>' + text + '</h3></div>'; };
  const heading = function (title, note, link) {
    return '<div class="dash-sub"><div><h3>' + title + '</h3>' + (note ? '<p>' + note + '</p>' : '') + '</div>' + (link || '') + '</div>';
  };
  const invLink = '<a href="inventory.html" class="btn btn-ghost btn-sm">Open Inventory</a>';

  function viewRecent(d) {
    const rows = Analytics.recentSales(d.sales, 10);
    return heading('Recent Sales', 'Latest completed POS transactions', '<a href="sales.html" class="btn btn-ghost btn-sm">View all sales</a>') +
      (rows.length ? '<div class="table-wrap"><table><thead><tr><th>Transaction</th><th>Items</th><th class="text-right">Amount</th><th>Payment</th><th>Time</th></tr></thead><tbody>' +
        rows.map(function (s) {
          const items = s.items.map(function (i) { return i.qty + '\u00D7 ' + esc(i.name); }).join(', ');
          return '<tr><td class="mono-num" style="font-weight:600;color:var(--ink);">' + esc(s.id) + '</td><td style="max-width:22rem;">' + items + '</td>' +
            '<td class="text-right mono-num" style="font-weight:700;">' + Utils.formatMoneyHtml(s.total) + '</td><td><span class="pay-chip">' + esc(s.paymentMethod) + '</span></td>' +
            '<td class="text-muted">' + Utils.formatDateTime(s.date) + '</td></tr>';
        }).join('') + '</tbody></table></div>'
        : empty('sales', 'No sales yet'));
  }

  function viewTrend(d) {
    const now = d.now;
    let buckets, dense = false, yearly = false;
    if (trendRange === 'year') { buckets = Analytics.monthlyTotals(d.sales, now, 12); yearly = true; }
    else if (trendRange === 'month') { buckets = Analytics.dailyTotals(d.sales, now, 30); dense = true; }
    else { buckets = Analytics.dailyTotals(d.sales, now, 7); }
    const max = Math.max(1, Math.max.apply(null, buckets.map(function (b) { return b.total; })));
    const titles = { week: 'Last 7 days', month: 'Last 30 days', year: 'Last 12 months' };
    const chips = ['week', 'month', 'year'].map(function (r) {
      return '<button type="button" class="chip' + (trendRange === r ? ' active' : '') + '" data-trend="' + r + '">' + { week: '1 Week', month: '1 Month', year: '1 Year' }[r] + '</button>';
    }).join('');
    return heading('Sales Trend \u2014 ' + titles[trendRange], 'Total completed sales per ' + (yearly ? 'month' : 'day'), '<div class="chip-row">' + chips + '</div>') +
      '<div class="bar-chart dash-trend' + (dense ? ' is-dense' : '') + (yearly ? ' is-yearly' : '') + '">' + buckets.map(function (b, idx) {
        const pct = Math.round(b.total / max * 100), peak = b.total === max && b.total > 0;
        const hPct = Math.max(pct, b.total > 0 ? 6 : 2);
        let label = b.label;
        if (dense) label = b.shortLabel + '<small>' + b.monthLabel + '</small>';
        else if (yearly && (idx === 0 || b.month === 0)) label = b.label + '<small>' + b.year + '</small>';
        else if (!yearly) label = b.label + ' ' + b.shortLabel + '<small>' + b.monthLabel + '</small>';
        return '<div class="bar-col" title="' + b.title + ': ' + Utils.formatPHP(b.total) + '">' +
          '<div class="bar-track"><div class="bar' + (peak ? ' is-peak' : '') + '" style="height:' + hPct + '%; --bar-w:' + hPct + '%;">' +
          '<span class="bar-value' + (b.total === 0 ? ' is-zero' : '') + '">' + Utils.formatPHP(b.total) + '</span></div></div>' +
          '<span class="bar-val-mobile' + (b.total === 0 ? ' is-zero' : '') + '">' + Utils.formatPHP(b.total) + '</span>' +
          '<div class="bar-label">' + label + '</div></div>';
      }).join('') + '</div>';
  }

  function stockTable(list) {
    const suppliers = Store.get('suppliers', []);
    return '<div class="table-wrap"><table><thead><tr><th>Product</th><th>Category</th><th>Supplier</th><th class="text-right">In stock</th><th class="text-right">Reorder at</th><th>Status</th></tr></thead><tbody>' +
      list.map(function (p) {
        const st = Utils.getStockStatus(p.stock, p.reorderLevel), cat = Store.get('categories', []).find(function (c) { return c.id === p.category; }), sup = suppliers.find(function (s) { return s.id === p.supplier; });
        return '<tr><td><div class="cell-product"><div class="cell-thumb thumb-' + p.category + '" data-prod-thumb-id="' + esc(p.id) + '" role="button" tabindex="0" aria-label="Preview ' + esc(p.name) + '">' +
          '<svg viewBox="0 0 24 24" style="width:18px;height:18px;stroke-width:1.8;fill:none;">' + Utils.categoryIcon(p.category) + '</svg></div>' +
          '<div><div class="name">' + esc(p.name) + '</div><div class="sub">' + esc(p.id) + '</div></div></div></td>' +
          '<td>' + esc(cat ? cat.name : '\u2014') + '</td><td>' + esc(sup ? sup.name : '\u2014') + '</td>' +
          '<td class="text-right mono-num" style="font-weight:700;">' + p.stock + '</td><td class="text-right mono-num">' + p.reorderLevel + '</td>' +
          '<td><span class="badge ' + Utils.statusClass(st) + '">' + st + '</span></td></tr>';
      }).join('') + '</tbody></table></div>';
  }
  const viewLow = function (d) {
    return heading('Low Stock', 'At or below the reorder level, still in stock', invLink) + (d.low.length ? stockTable(d.low.slice().sort(function (a, b) { return a.stock - b.stock; })) : empty('checkCircle', 'No low-stock items'));
  };
  const viewOut = function (d) {
    return heading('Out of Stock', 'Cannot be sold at the POS until restocked', invLink) + (d.out.length ? stockTable(d.out) : empty('checkCircle', 'Nothing is out of stock'));
  };

  function viewExpiring(d) {
    const rows = d.expired.map(function (p) { return { p: p, st: 'Expired' }; }).concat(d.expiring.map(function (p) { return { p: p, st: 'Expiring Soon' }; }));
    return heading('Expiring Products', 'Expired items must be pulled from sale; warning window is ' + d.months + ' months', invLink) +
      (rows.length ? '<div class="table-wrap"><table><thead><tr><th>Product</th><th class="text-right">In stock</th><th>Expires</th><th>Status</th></tr></thead><tbody>' +
        rows.map(function (r) {
          return '<tr><td><div class="cell-product"><div class="cell-thumb thumb-' + r.p.category + '" data-prod-thumb-id="' + esc(r.p.id) + '" role="button" tabindex="0" aria-label="Preview ' + esc(r.p.name) + '">' +
            '<svg viewBox="0 0 24 24" style="width:18px;height:18px;stroke-width:1.8;fill:none;">' + Utils.categoryIcon(r.p.category) + '</svg></div>' +
            '<div><div class="name">' + esc(r.p.name) + '</div><div class="sub">' + esc(r.p.id) + '</div></div></div></td>' +
            '<td class="text-right mono-num">' + r.p.stock + '</td>' +
            '<td>' + Utils.formatDate(r.p.expirationDate + 'T00:00:00') + '</td><td><span class="badge ' + (r.st === 'Expired' ? 'badge-danger' : 'badge-warn') + '">' + r.st + '</span></td></tr>';
        }).join('') + '</tbody></table></div>'
        : empty('checkCircle', 'Nothing expired or expiring soon'));
  }

  function viewWarranty(d) {
    const rows = d.warranties.map(function (w) { return { w: w, st: Utils.getWarrantyStatus(w, d.now) }; })
      .filter(function (r) { return r.st === 'Expiring Soon' || r.st === 'Active'; })
      .sort(function (a, b) { return (a.st === b.st ? 0 : a.st === 'Expiring Soon' ? -1 : 1) || String(a.w.warrantyExpiration || '').localeCompare(String(b.w.warrantyExpiration || '')); });
    const todayStr = Utils.todayStr();
    return heading('Warranties', 'Expiring soon first, then active warranties', '<a href="warranty.html" class="btn btn-ghost btn-sm">Open Warranty</a>') +
      (rows.length ? '<div class="table-wrap"><table><thead><tr><th>Product</th><th>Customer</th><th>Expires</th><th>Status</th></tr></thead><tbody>' +
        rows.map(function (r) {
          const w = r.w, c = d.customers.find(function (x) { return x.id === w.customerId; }), p = d.allProducts.find(function (x) { return x.id === w.productId; });
          const expStr = String(w.warrantyExpiration || '').slice(0, 10);
          const left = expStr ? Math.round((new Date(expStr) - new Date(todayStr)) / DAY) : 0;
          const soonLabel = left <= 0 ? 'Expires today' : left + 'd left';
          const pCat = p ? p.category : 'motorcycles';
          const pId = p ? p.id : (w.productId || '');
          const pName = p ? p.name : (w.productName || 'Motorcycle');
          return '<tr><td><div class="cell-product"><div class="cell-thumb thumb-' + pCat + '"' + (pId ? ' data-prod-thumb-id="' + esc(pId) + '" role="button" tabindex="0" aria-label="Preview ' + esc(pName) + '"' : '') + '>' +
            '<svg viewBox="0 0 24 24" style="width:18px;height:18px;stroke-width:1.8;fill:none;">' + Utils.categoryIcon(pCat) + '</svg></div>' +
            '<div><div class="name">' + esc(pName) + '</div><div class="sub">' + esc(pId || '\u2014') + '</div></div></div></td>' +
            '<td>' + esc(c ? c.name : 'Walk-in Customer') + '</td>' +
            '<td>' + Utils.formatDate(w.warrantyExpiration) + '</td><td><span class="badge ' + (r.st === 'Expiring Soon' ? 'badge-warn' : 'badge-ok') + '">' + (r.st === 'Expiring Soon' ? soonLabel : 'Active') + '</span></td></tr>';
        }).join('') + '</tbody></table></div>'
        : empty('shield', 'No upcoming warranty activity'));
  }

  function viewStockIn(d) {
    const rows = Store.get('inventoryTransactions', [])
      .filter(function (t) { return t.type === 'Stock In' && t.reference !== 'Opening count'; })
      .slice()
      .sort(function (a, b) { return new Date(b.date) - new Date(a.date); })
      .slice(0, 10);
    const suppliers = Store.get('suppliers', []);
    const allProducts = (d && d.allProducts) || Store.get('products', []);
    return heading('Recent Stock-In', 'Latest deliveries received', invLink) +
      (rows.length ? '<div class="table-wrap"><table><thead><tr><th>Product</th><th class="text-right">Qty</th><th>Supplier</th><th>Reference</th><th>When</th></tr></thead><tbody>' +
        rows.map(function (t) {
          const sup = suppliers.find(function (s) { return s.id === t.supplierId; });
          const p = allProducts.find(function (x) { return x.id === t.productId; });
          const pCat = p ? p.category : 'other-parts';
          return '<tr><td><div class="cell-product"><div class="cell-thumb thumb-' + pCat + '" data-prod-thumb-id="' + esc(t.productId) + '" role="button" tabindex="0" aria-label="Preview ' + esc(t.productName) + '">' +
            '<svg viewBox="0 0 24 24" style="width:18px;height:18px;stroke-width:1.8;fill:none;">' + Utils.categoryIcon(pCat) + '</svg></div>' +
            '<div><div class="name">' + esc(t.productName) + '</div><div class="sub">' + esc(t.productId) + '</div></div></div></td>' +
            '<td class="text-right mono-num" style="font-weight:700;color:var(--ok);">+' + t.quantity + '</td>' +
            '<td>' + esc(sup ? sup.name : '\u2014') + '</td><td class="text-muted">' + esc(t.reference || '\u2014') + '</td><td class="text-muted">' + Utils.timeAgo(t.date) + '</td></tr>';
        }).join('') + '</tbody></table></div>'
        : empty('stockIn', 'No recent stock-in'));
  }

  function viewPerf(d) {
    const ranked = Analytics.rankProductsBySales(d.products, d.periodSales);
    const top = ranked.filter(function (r) { return r.unitsSold > 0; }).slice(0, 5);
    const topSet = new Set(top);
    const bottom = ranked.slice().reverse().filter(function (r) { return !topSet.has(r); }).slice(0, 5);
    const rows = top.map(function (r) { return { r: r, fast: true }; }).concat(bottom.map(function (r) { return { r: r, fast: false }; }));
    return heading('Top / Slow Sellers', 'Units sold ' + PERIOD_LABEL[period] + ' vs. what is in stock (change the period above the cards)') +
      (top.length ? '<div class="table-wrap"><table><thead><tr><th>Product</th><th class="text-right">Units sold</th><th class="text-right">In stock</th><th>Movement</th></tr></thead><tbody>' +
        rows.map(function (x) {
          const p = x.r.product;
          return '<tr><td><div class="cell-product"><div class="cell-thumb thumb-' + p.category + '" data-prod-thumb-id="' + esc(p.id) + '" role="button" tabindex="0" aria-label="Preview ' + esc(p.name) + '">' +
            '<svg viewBox="0 0 24 24" style="width:18px;height:18px;stroke-width:1.8;fill:none;">' + Utils.categoryIcon(p.category) + '</svg></div>' +
            '<div><div class="name">' + esc(p.name) + '</div><div class="sub">' + esc(p.id) + '</div></div></div></td>' +
            '<td class="text-right mono-num">' + x.r.unitsSold + '</td><td class="text-right mono-num">' + p.stock + '</td>' +
            '<td><span class="badge ' + (x.fast ? 'badge-ok' : 'badge-neutral') + '">' + (x.fast ? 'Fast Moving' : 'Slow Moving') + '</span></td></tr>';
        }).join('') + '</tbody></table></div>'
        : empty('sales', 'No sales ' + PERIOD_LABEL[period] + ' yet'));
  }

  const VIEWS = { recent: viewRecent, trend: viewTrend, low: viewLow, out: viewOut, expiring: viewExpiring, warranty: viewWarranty, stockin: viewStockIn, perf: viewPerf };

  /* ---------- draw everything (scroll position is kept so an auto-refresh doesn't jump) ---------- */
  function render() {
    Utils.hideThumbPopover();
    const d = collect(), body = $('dashBody'), top = body.scrollTop;
    renderCards(d); renderChips(d);
    body.innerHTML = VIEWS[view](d);
    body.scrollTop = top;
  }
  function setView(v) { view = v; $('dashBody').scrollTop = 0; render(); }

  /* ---------- live refresh ---------- */
  function stamp(ok) {
    const live = $('dashLive');
    live.classList.toggle('is-stale', !ok);
    $('dashUpdated').textContent = ok ? 'Live \u00B7 updated ' + new Date().toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit', second: '2-digit' }) : 'Could not refresh \u2014 showing last data';
  }
  let refreshing = false;
  async function refresh() {
    if (refreshing || document.hidden || document.body.classList.contains('shift-locked')) return;
    refreshing = true;
    try { await Store.refresh(); render(); stamp(true); renderSidebar('dashboard'); if (window.Notifications) Notifications.render(); }
    catch (e) { stamp(false); }
    finally { refreshing = false; }
  }

  Boot.dom(function () {
    render(); stamp(true);
    $('statGrid').addEventListener('click', function (e) { const c = e.target.closest('[data-view]'); if (c) setView(c.dataset.view); });
    $('dashViews').addEventListener('click', function (e) { const c = e.target.closest('[data-view]'); if (c) setView(c.dataset.view); });
    $('dashBody').addEventListener('click', function (e) { const t = e.target.closest('[data-trend]'); if (t) { trendRange = t.dataset.trend; render(); } });
    $('dashBody').addEventListener('scroll', function () {
      Utils.hideThumbPopover();
    }, { passive: true });
    $('periodChips').addEventListener('click', function (e) {
      const c = e.target.closest('[data-period]'); if (!c) return;
      period = c.dataset.period;
      document.querySelectorAll('#periodChips .chip').forEach(function (x) { x.classList.toggle('active', x === c); });
      render();
    });
    setInterval(refresh, 30000);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) refresh(); });
    window.addEventListener('store:refreshed', function () {
      if (document.body.classList.contains('shift-locked')) return;
      if (!refreshing) { render(); stamp(true); }
    });
  });
});
