/* ==========================================================================
   warranty.js — powers warranty.html
   ========================================================================== */
Boot.ready(function () {
  if (!initShell('warranty')) return;

  function warrantyBadgeClass(status) {
    if (status === 'Active') return 'badge-ok';
    if (status === 'Expiring Soon') return 'badge-warn';
    if (status === 'Expired') return 'badge-danger';
    return 'badge-neutral';
  }

  function validWarranties() {
    const products = Store.get('products', []);
    const prodById = new Map(products.map(function (p) { return [p.id, p]; }));
    return Store.get('warranties', []).filter(function (w) {
      const prod = prodById.get(w.productId);
      return !(prod && !Utils.hasProductWarranty(prod));
    });
  }

  function warrantyPeriodText(w, p) {
    if (w && Number(w.duration) > 0) {
      const n = Number(w.duration);
      const u = String(w.unit || 'months');
      return n + ' ' + (n === 1 ? u.replace(/s$/, '') : u);
    }
    const start = (w && (w.warrantyStart || w.purchaseDate) || '').slice(0, 10);
    const exp = (w && w.warrantyExpiration || '').slice(0, 10);
    if (start && exp) {
      const days = Math.round((new Date(exp) - new Date(start)) / 86400000);
      if (days > 0) return days + ' ' + (days === 1 ? 'day' : 'days');
    }
    if (p && Number(p.warrantyDuration) > 0) {
      const n = Number(p.warrantyDuration);
      const u = String(p.warrantyUnit || 'months');
      return n + ' ' + (n === 1 ? u.replace(/s$/, '') : u);
    }
    if (p && Number(p.warrantyDays) > 0) {
      const d = Number(p.warrantyDays);
      return d + ' ' + (d === 1 ? 'day' : 'days');
    }
    return '\u2014';
  }

  function renderStats() {
    const warranties = validWarranties();
    const counts = { Active: 0, 'Expiring Soon': 0, Expired: 0, Claimed: 0, Voided: 0 };
    warranties.forEach(function (w) {
      const currentStatus = Utils.getWarrantyStatus(w);
      counts[currentStatus] = (counts[currentStatus] || 0) + 1;
    });
    const activeStatus = (document.getElementById('warFilterStatus') || {}).value || '';
    const stats = [
      { label: 'Active', status: 'Active', value: counts.Active, iconName: 'shield', tone: 'neutral' },
      { label: 'Expiring Soon', status: 'Expiring Soon', value: counts['Expiring Soon'], iconName: 'clock', tone: 'neutral' },
      { label: 'Expired', status: 'Expired', value: counts.Expired, iconName: 'xCircle', tone: 'neutral' },
      { label: 'Claimed', status: 'Claimed', value: counts.Claimed, iconName: 'checkCircle', tone: 'neutral' },
      { label: 'Voided', status: 'Voided', value: counts.Voided, iconName: 'xCircle', tone: 'neutral' }
    ];
    const grid = document.getElementById('warStatGrid');
    grid.className = 'stat-grid stat-grid-5';
    grid.innerHTML = stats.map(function (s) {
      const isSelected = activeStatus === s.status;
      return '<button type="button" class="stat-card tone-' + s.tone + (isSelected ? ' is-active' : '') + '" data-war-status="' + Utils.escapeHtml(s.status) + '" aria-pressed="' + (isSelected ? 'true' : 'false') + '" aria-label="Filter by ' + Utils.escapeHtml(s.label) + ' (' + s.value + ')">' +
        '<div class="stat-icon tone-' + s.tone + '">' + icon(s.iconName) + '</div>' +
        '<div class="stat-label">' + s.label + '</div><div class="stat-value">' + s.value + '</div></button>';
    }).join('');
  }

  const pgW = createPager(document.getElementById('warPager'), function () { renderTable(); }, { size: 5, sizes: [5, 10, 25, 50] });
  function renderTable() {
    const q = document.getElementById('warSearch').value.trim().toLowerCase();
    const statusFilter = document.getElementById('warFilterStatus').value;
    const customers = Store.get('customers', []);
    const products = Store.get('products', []);
    let rows = validWarranties().map(function (w) {
      const status = Utils.getWarrantyStatus(w);
      const cust = customers.find(function (c) { return c.id === w.customerId; });
      const prod = products.find(function (p) { return p.id === w.productId; }) || { name: w.productName || 'Motorcycle' };
      return { w: w, customer: cust, product: prod, currentStatus: status };
    });
    rows = rows.filter(function (r) {
      if (statusFilter && r.currentStatus !== statusFilter) return false;
      const custName = r.customer ? r.customer.name.toLowerCase() : 'walk-in customer';
      const prodName = r.product ? r.product.name.toLowerCase() : '';
      const saleId = String(r.w.saleId || '').toLowerCase();
      if (q && custName.indexOf(q) === -1 && prodName.indexOf(q) === -1 && String(r.w.id || '').toLowerCase().indexOf(q) === -1 && saleId.indexOf(q) === -1) return false;
      return true;
    });
    rows = pgW.slice(rows, q + '|' + statusFilter);
    const tbody = document.getElementById('warrantyTbody');
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="6"><div class="empty-state">' + icon('shield') + '<h3>No warranty records found</h3></div></td></tr>';
      return;
    }
    tbody.innerHTML = rows.map(function (r) {
      const custDisplay = r.customer ? Utils.escapeHtml(r.customer.name) : '<span class="text-muted">Walk-in Customer</span>';
      const canClaim = r.currentStatus === 'Active' || r.currentStatus === 'Expiring Soon';
      return '<tr><td style="font-weight:600;color:var(--ink);">' + custDisplay + '</td>' +
        '<td>' + Utils.escapeHtml(r.product.name) + '</td>' +
        '<td class="text-muted">' + Utils.formatDate(r.w.purchaseDate) + '</td>' +
        '<td class="text-muted">' + Utils.formatDate(r.w.warrantyExpiration) + '</td>' +
        '<td><span class="badge ' + warrantyBadgeClass(r.currentStatus) + '">' + r.currentStatus + '</span></td>' +
        '<td><div class="flex gap-8">' +
          '<button class="icon-btn" title="View details" data-view="' + r.w.id + '">' + icon('eye') + '</button>' +
          (canClaim ? '<button class="icon-btn" title="File claim" data-claim="' + r.w.id + '" style="color:var(--accent);">' + icon('edit') + '</button>' : '') +
        '</div></td></tr>';
    }).join('');
  }

  function openWarrantyView(warrantyId) {
    const w = Store.get('warranties', []).find(function (x) { return x.id === warrantyId; });
    if (!w) return;
    const currentStatus = Utils.getWarrantyStatus(w);
    const c = Store.get('customers', []).find(function (x) { return x.id === w.customerId; });
    const p = Store.get('products', []).find(function (x) { return x.id === w.productId; }) || { name: w.productName || 'Motorcycle' };
    const custName = c ? Utils.escapeHtml(c.name) : 'Walk-in Customer';
    const custContact = c ? Utils.escapeHtml(c.contactNumber) : 'Not recorded';

    document.getElementById('warrantyViewBody').innerHTML =
      '<div class="flex justify-between items-center" style="margin-bottom:14px;"><h2 style="margin:0;">' + Utils.escapeHtml(p.name) + '</h2><span class="badge ' + warrantyBadgeClass(currentStatus) + '">' + currentStatus + '</span></div>' +
      '<div class="form-grid">' +
        '<div><div class="hint" style="font-weight:700;text-transform:uppercase;">Customer</div><div style="font-weight:600;">' + custName + '</div></div>' +
        '<div><div class="hint" style="font-weight:700;text-transform:uppercase;">Contact</div><div style="font-weight:600;">' + custContact + '</div></div>' +
        '<div><div class="hint" style="font-weight:700;text-transform:uppercase;">Purchase Date</div><div style="font-weight:600;">' + Utils.formatDate(w.purchaseDate) + '</div></div>' +
        '<div><div class="hint" style="font-weight:700;text-transform:uppercase;">Warranty Start</div><div style="font-weight:600;">' + Utils.formatDate(w.warrantyStart) + '</div></div>' +
        '<div><div class="hint" style="font-weight:700;text-transform:uppercase;">Warranty Expiration</div><div style="font-weight:600;">' + Utils.formatDate(w.warrantyExpiration) + '</div></div>' +
        '<div><div class="hint" style="font-weight:700;text-transform:uppercase;">Warranty Period</div><div style="font-weight:600;">' + Utils.escapeHtml(warrantyPeriodText(w, p)) + '</div></div>' +
        '<div class="span-2"><div class="hint" style="font-weight:700;text-transform:uppercase;">Coverage</div><div style="font-weight:600;">' + Utils.escapeHtml(w.coverage) + '</div></div>' +
      '</div>' +
      '<h3 style="font-size:.9rem;margin-top:18px;">Claim History</h3>' +
      (w.claims && w.claims.length
        ? w.claims.map(function (cl) {
            return '<div style="padding:10px 0;border-bottom:1px solid var(--border);">' +
              '<div style="font-weight:600;font-size:.85rem;color:var(--ink);">' + Utils.formatDate(cl.date) + ' \u2014 ' + Utils.escapeHtml(cl.description) + ' <span class="badge badge-neutral" style="margin-left:6px;">' + (cl.status || 'Resolved') + '</span></div>' +
              '<div class="text-muted" style="font-size:.82rem;margin-top:2px;">' + Utils.escapeHtml(cl.resolution) + '</div>' +
              (cl.staff ? '<div class="hint" style="margin-top:2px;">Processed by: ' + Utils.escapeHtml(cl.staff) + '</div>' : '') +
            '</div>';
          }).join('')
        : '<p class="hint">No claims filed.</p>');

    const claimBtn = document.getElementById('viewClaimBtn');
    const viewFooter = document.getElementById('warrantyViewFooter');
    if (claimBtn) {
      const canClaim = currentStatus === 'Active' || currentStatus === 'Expiring Soon';
      claimBtn.style.display = canClaim ? 'inline-flex' : 'none';
      if (viewFooter) viewFooter.style.display = canClaim ? 'flex' : 'none';
      claimBtn.dataset.warrantyId = w.id;
    }
  }

  function openClaimModal(warrantyId) {
    const w = Store.get('warranties', []).find(function (x) { return x.id === warrantyId; });
    if (!w) return;
    const c = Store.get('customers', []).find(function (x) { return x.id === w.customerId; });
    const p = Store.get('products', []).find(function (x) { return x.id === w.productId; }) || { name: w.productName || 'Motorcycle' };

    document.getElementById('claimWarrantyId').value = w.id;
    document.getElementById('claimProductDisplay').textContent = p.name + ' (' + w.id + ')';
    document.getElementById('claimCustomerDisplay').textContent = c ? c.name : 'Walk-in Customer';
    document.getElementById('claimDate').value = Analytics.dateKey(Utils.demoNow().toISOString());
    document.getElementById('claimDescription').value = '';
    document.getElementById('claimResolution').value = '';
    document.getElementById('claimStatus').value = 'Pending';

    document.getElementById('warrantyViewOverlay').classList.remove('open');
    document.getElementById('warrantyClaimOverlay').classList.add('open');
  }

  async function handleClaimSubmit(e) {
    e.preventDefault();
    const warId = document.getElementById('claimWarrantyId').value;
    const desc = document.getElementById('claimDescription').value.trim();
    const res = document.getElementById('claimResolution').value.trim();
    if (!desc || !res) {
      showToast('Please fill in both defect description and action taken.', 'danger');
      return;
    }
    await Utils.withBusy(document.getElementById('submitClaimBtn'), async function () {
      try {
        const claim = await Api.post('/warranties/' + encodeURIComponent(warId) + '/claims', {
          date: document.getElementById('claimDate').value, status: document.getElementById('claimStatus').value, description: desc, resolution: res
        });
        const existing = Store.get('warranties', []).find(function (x) { return x.id === warId; });
        if (existing) {
          const claims = (existing.claims || []).concat([claim]);
          const nextW = Object.assign({}, existing, { claims: claims });
          nextW.status = Utils.getWarrantyStatus(nextW);
          Store.upsertItem('warranties', nextW);
        }
        document.getElementById('warrantyClaimOverlay').classList.remove('open');
        renderStats();
        renderTable();
        if (window.Notifications) Notifications.render();
        if (Store.syncInBackground) Store.syncInBackground();
        showToast('Warranty claim successfully recorded (' + claim.id + ').', 'ok');
      } catch (err) {
        showToast((err && err.message) || 'Failed to submit warranty claim.', 'danger');
      }
    });
  }

  Boot.dom(function () {
    renderStats();
    renderTable();
    document.getElementById('warSearch').addEventListener('input', renderTable);
    document.getElementById('warFilterStatus').addEventListener('change', function () {
      renderStats();
      renderTable();
    });
    document.getElementById('warStatGrid').addEventListener('click', function (e) {
      const card = e.target.closest('[data-war-status]');
      if (!card) return;
      const sel = document.getElementById('warFilterStatus');
      const next = card.dataset.warStatus;
      sel.value = (sel.value === next) ? '' : next;
      renderStats();
      renderTable();
    });

    document.getElementById('warrantyTbody').addEventListener('click', function (e) {
      const viewBtn = e.target.closest('[data-view]');
      const claimBtn = e.target.closest('[data-claim]');
      if (viewBtn) {
        openWarrantyView(viewBtn.dataset.view);
        document.getElementById('warrantyViewOverlay').classList.add('open');
      } else if (claimBtn) {
        openClaimModal(claimBtn.dataset.claim);
      }
    });

    const viewClaimBtn = document.getElementById('viewClaimBtn');
    if (viewClaimBtn) {
      viewClaimBtn.addEventListener('click', function () {
        openClaimModal(this.dataset.warrantyId);
      });
    }

    const claimForm = document.getElementById('warrantyClaimForm');
    if (claimForm) {
      claimForm.addEventListener('submit', handleClaimSubmit);
    }

    document.querySelectorAll('[data-close]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        document.getElementById(btn.dataset.close).classList.remove('open');
      });
    });
    document.querySelectorAll('.modal-overlay').forEach(function (overlay) {
      overlay.addEventListener('click', function (e) {
        if (e.target === overlay) overlay.classList.remove('open');
      });
    });
    window.addEventListener('store:refreshed', function () {
      if (document.body.classList.contains('shift-locked')) return;
      renderStats();
      renderTable();
    });
  });
});