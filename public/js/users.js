/* ==========================================================================
   users.js — powers users.html (Admin only)
   ========================================================================== */
Boot.ready(function () {
  if (!initShell('users')) return;
  if (!requireRole('Admin')) return;

  let editingUserId = null;
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  /* Profile photo saved on the Profile page (user.photo, a resized data URL — the same field the sidebar avatar reads).
     Initials stay underneath, so a missing or broken image falls back to the initials avatar. */
  const PHOTO_OK = /^data:image\/[a-z+.-]+;base64,[A-Za-z0-9+/=]+$/;
  function userAvatar(u) {
    const img = PHOTO_OK.test(u.photo || '') ? '<img class="user-avatar-img" src="' + u.photo + '" alt="" loading="lazy" onerror="this.remove()">' : '';
    return '<div class="avatar user-avatar" title="' + Utils.escapeHtml(u.name) + '">' + Utils.escapeHtml(initials(u.name)) + img + '</div>';
  }

  function openModal(id) { document.getElementById(id).classList.add('open'); }
  function closeModal(id) {
    document.getElementById(id).classList.remove('open');
    if (id === 'shiftModalOverlay') stopShiftRefresh();
    if (id === 'adminVerifyModalOverlay') {
      pendingAdminVerify = null;
      const pw = document.getElementById('adminVerifyPassword');
      const err = document.getElementById('adminVerifyError');
      if (pw) { pw.value = ''; pw.type = 'password'; }
      if (err) err.textContent = '';
      const eye = document.getElementById('adminVerifyEye');
      if (eye) { eye.innerHTML = icon('eye'); eye.setAttribute('aria-label', 'Show password'); }
    }
  }

  /* ---------- Admin Password Verification Gate ----------
     Every sensitive user-management action (Add, Edit, Lock/Unlock, Delete) requires
     the signed-in Admin to enter their own account password before executing. */
  let pendingAdminVerify = null;
  function isAdminPasswordError(err) {
    if (!err) return false;
    return err.status === 403 && /account password/i.test(err.message || '') ||
      (err.status === 400 && /account password/i.test(err.message || ''));
  }
  function requireAdminPassword(opts) {
    pendingAdminVerify = opts;
    const titleEl = document.getElementById('adminVerifyTitle');
    const msgEl = document.getElementById('adminVerifyMsg');
    const pwEl = document.getElementById('adminVerifyPassword');
    const errEl = document.getElementById('adminVerifyError');
    const btnEl = document.getElementById('adminVerifyConfirmBtn');
    const eyeEl = document.getElementById('adminVerifyEye');
    if (titleEl) titleEl.textContent = opts.title || 'Confirm Action';
    if (msgEl) msgEl.textContent = opts.message || 'Enter your account password to continue.';
    if (pwEl) { pwEl.value = ''; pwEl.type = 'password'; }
    if (errEl) errEl.textContent = '';
    if (eyeEl) { eyeEl.innerHTML = icon('eye'); eyeEl.setAttribute('aria-label', 'Show password'); }
    if (btnEl) {
      btnEl.textContent = opts.confirmLabel || 'Confirm';
      btnEl.className = 'btn ' + (opts.danger ? 'btn-danger' : 'btn-primary');
    }
    openModal('adminVerifyModalOverlay');
    if (pwEl) setTimeout(function () { pwEl.focus(); }, 60);
  }

  let cooldownRefreshTimer = null;
  function isUserInCooldown(u) {
    if (!u || u.role !== 'Staff' || !u.lockUntil) return false;
    const ts = new Date(u.lockUntil).getTime();
    return Number.isFinite(ts) && ts > Date.now();
  }
  function isUserLockedOrCooling(u) {
    return !!u && u.role === 'Staff' && (!!u.isLocked || isUserInCooldown(u));
  }
  function scheduleCooldownRefresh(users) {
    if (cooldownRefreshTimer) { clearTimeout(cooldownRefreshTimer); cooldownRefreshTimer = null; }
    let soonestMs = Infinity;
    const now = Date.now();
    (users || []).forEach(function (u) {
      if (u && u.role === 'Staff' && !u.isLocked && u.lockUntil) {
        const ts = new Date(u.lockUntil).getTime();
        if (Number.isFinite(ts) && ts > now) soonestMs = Math.min(soonestMs, ts - now);
      }
    });
    if (Number.isFinite(soonestMs) && soonestMs < 24 * 60 * 60 * 1000) {
      cooldownRefreshTimer = setTimeout(function () {
        cooldownRefreshTimer = null;
        renderTable();
      }, soonestMs + 300);
    }
  }

  function renderTable() {
    const q = document.getElementById('userSearch').value.trim().toLowerCase();
    const allUsers = Store.get('users', []);
    scheduleCooldownRefresh(allUsers);
    const users = allUsers.filter(u => !q || u.name.toLowerCase().indexOf(q) !== -1 || u.username.toLowerCase().indexOf(q) !== -1);
    const tbody = document.getElementById('usersTbody');
    if (!users.length) {
      tbody.innerHTML = '<tr><td colspan="7"><div class="empty-state">' + icon('users') + '<h3>No users found</h3></div></td></tr>';
      return;
    }
    const me = getSession();
    const isSelfUser = function (u) {
      if (!u || !me) return false;
      if (u.id && me.id) return u.id === me.id;
      return u.username === me.username;
    };
    tbody.innerHTML = users.map(u => {
      const self = isSelfUser(u);
      const isStaff = u.role === 'Staff';
      const permLocked = isStaff && !!u.isLocked;
      const tempLocked = isStaff && !permLocked && isUserInCooldown(u);
      const locked = permLocked || tempLocked;
      const lockDetail = permLocked
        ? (u.lockedReason === 'auto' ? 'Auto-locked after repeated failed password attempts' : 'Manually locked by Admin')
        : (tempLocked ? 'Temporarily locked (login cooldown until ' + Utils.formatDateTime(u.lockUntil) + ')' : '');
      const lockTitle = locked
        ? lockDetail + ' — click to unlock and reset to Stage 0'
        : 'Lock staff account';
      const statusHtml = locked
        ? '<span class="badge badge-danger" title="' + Utils.escapeHtml(lockDetail) + '">Locked</span>' +
          (u.status !== 'Active' ? ' <span class="badge badge-neutral">' + Utils.escapeHtml(u.status) + '</span>' : '')
        : '<span class="badge ' + (u.status === 'Active' ? 'badge-ok' : 'badge-neutral') + '">' + Utils.escapeHtml(u.status) + '</span>';
      return '<tr>' +
        '<td><div class="cell-product">' + userAvatar(u) +
        '<span style="font-weight:600;color:var(--ink);">' + Utils.escapeHtml(u.name) + (self ? ' <span class="hint" style="display:inline;">(you)</span>' : '') + '</span></div></td>' +
        '<td class="text-muted">' + Utils.escapeHtml(u.username) + '</td>' +
        '<td class="text-muted">' + Utils.escapeHtml(u.email) + '</td>' +
        '<td><span class="badge badge-neutral">' + u.role + '</span></td>' +
        '<td class="text-muted">' + Utils.formatDate(u.dateAdded) + '</td>' +
        '<td>' + statusHtml + '</td>' +
        '<td><div class="row-actions">' +
          '<button class="icon-btn" title="Edit" data-mobile-label="Edit" data-edit="' + u.id + '">' + icon('edit') + '</button>' +
          (isStaff ? '<button class="icon-btn" title="' + Utils.escapeHtml(lockTitle) + '" aria-label="' + Utils.escapeHtml((locked ? 'Unlock ' : 'Lock ') + u.name) + '" data-mobile-label="' + (locked ? 'Unlock' : 'Lock') + '" data-toggle-lock="' + u.id + '"' + (locked ? ' style="color:var(--danger);"' : '') + '>' + icon(locked ? 'lock' : 'unlock') + '</button>' : '') +
          (isStaff ? '<button class="icon-btn" title="Shift history" aria-label="Shift history for ' + Utils.escapeHtml(u.name) + '" data-mobile-label="Shifts" data-shifts="' + u.id + '">' + icon('clock') + '</button>' : '') +
          (!self ? '<button class="icon-btn" title="Delete account" aria-label="Delete ' + Utils.escapeHtml(u.name) + '" data-mobile-label="Delete" data-delete="' + u.id + '" style="color:var(--danger);"><svg viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg></button>' : '') +
        '</div></td>' +
      '</tr>';
    }).join('');
  }

  function openUserModal(mode, userId) {
    editingUserId = mode === 'edit' ? userId : null;
    document.getElementById('userForm').reset();
    document.querySelectorAll('#userForm .field.has-error').forEach(function (f) {
      f.classList.remove('has-error');
      const m = f.querySelector('.field-error-msg');
      if (m) m.remove();
    });
    document.getElementById('userModalTitle').textContent = mode === 'edit' ? 'Edit User' : 'Add User';
    const passwordInput = document.getElementById('uPassword');
    const confirmInput = document.getElementById('uConfirmPassword');
    const passwordHint = document.getElementById('userPasswordHint');
    if (mode === 'edit') {
      const u = Store.get('users', []).find(x => x.id === userId);
      if (!u) return;
      document.getElementById('uName').value = u.name;
      document.getElementById('uUsername').value = u.username;
      document.getElementById('uEmail').value = u.email;
      document.getElementById('uRole').value = u.role;
      document.getElementById('uStatus').value = u.status;
      passwordInput.required = false;
      confirmInput.required = false;
      passwordInput.placeholder = 'Leave blank to keep current password';
      confirmInput.placeholder = 'Leave blank to keep current password';
      if (passwordHint) passwordHint.textContent = 'Leave password fields blank to keep the current password. New passwords need at least 8 characters with a letter, a number, and a special character.';
    } else {
      document.getElementById('uRole').value = 'Staff';
      document.getElementById('uStatus').value = 'Active';
      passwordInput.required = true;
      confirmInput.required = true;
      passwordInput.placeholder = 'Enter password';
      confirmInput.placeholder = 'Re-enter password';
      if (passwordHint) passwordHint.textContent = 'Password must be at least 8 characters and include a letter, a number, and a special character.';
    }
    openModal('userModalOverlay');
  }

  /* Password helpers — structured for a future database backend.
     When a real API exists, replace these with hashed password columns
     (e.g. password_hash, password_updated_at) instead of plain storage. */
  function readPasswordFields() {
    const password = (document.getElementById('uPassword').value || '').trim();
    const confirmPassword = (document.getElementById('uConfirmPassword').value || '').trim();
    return { password: password, confirmPassword: confirmPassword };
  }

  function validatePasswordFields(isNewUser) {
    const fields = readPasswordFields();
    const password = fields.password;
    const confirmPassword = fields.confirmPassword;
    const passwordField = document.getElementById('uPassword').closest('.field');
    const confirmField = document.getElementById('uConfirmPassword').closest('.field');

    function setFieldError(fieldEl, message) {
      if (!fieldEl) return;
      fieldEl.classList.add('has-error');
      let msg = fieldEl.querySelector('.field-error-msg');
      if (!msg) {
        msg = document.createElement('div');
        msg.className = 'field-error-msg';
        fieldEl.appendChild(msg);
      }
      msg.textContent = message;
    }
    function clearFieldError(fieldEl) {
      if (!fieldEl) return;
      fieldEl.classList.remove('has-error');
      const msg = fieldEl.querySelector('.field-error-msg');
      if (msg) msg.remove();
    }

    clearFieldError(passwordField);
    clearFieldError(confirmField);

    if (isNewUser) {
      if (!password) {
        setFieldError(passwordField, 'Password is required.');
        return null;
      }
      if (!confirmPassword) {
        setFieldError(confirmField, 'Confirm password is required.');
        return null;
      }
    } else if (!password && !confirmPassword) {
      // Editing and both blank — keep existing password
      return { skipPassword: true };
    } else if (!password || !confirmPassword) {
      if (!password) setFieldError(passwordField, 'Enter a new password or leave both blank.');
      if (!confirmPassword) setFieldError(confirmField, 'Confirm the new password or leave both blank.');
      return null;
    }

    if (password !== confirmPassword) {
      setFieldError(confirmField, 'Passwords do not match.');
      return null;
    }
    if (!/^(?=.*[A-Za-z])(?=.*\d)(?=.*[^A-Za-z0-9\s]).{8,}$/.test(password)) {
      setFieldError(passwordField, 'Password must be at least 8 characters and include a letter, a number, and a special character.');
      return null;
    }

    // sent to the server over the API, which hashes it with bcrypt — the browser never stores or hashes passwords
    return { skipPassword: false, password: password };
  }

  async function saveUser() {
    const form = document.getElementById('userForm');
    if (!validateForm(form)) return;

    const isNewUser = !editingUserId;
    const passwordResult = validatePasswordFields(isNewUser);
    if (!passwordResult) return;

    const payload = {
      name: document.getElementById('uName').value.trim(),
      username: document.getElementById('uUsername').value.trim(),
      email: document.getElementById('uEmail').value.trim(),
      role: document.getElementById('uRole').value,
      status: document.getElementById('uStatus').value
    };
    if (!passwordResult.skipPassword) payload.password = passwordResult.password;

    const me = getSession();
    const origUser = editingUserId ? Store.get('users', []).find(function (x) { return x.id === editingUserId; }) : null;
    const isSelf = !!(editingUserId && me && (
      (me.id && editingUserId === me.id) ||
      (origUser && origUser.username === me.username)
    ));

    const actionTitle = isNewUser ? 'Confirm Add User' : 'Confirm Edit User';
    const actionMsg = isNewUser
      ? 'Enter your account password to add ' + payload.name + ' (' + payload.role + ').'
      : 'Enter your account password to save changes to ' + (origUser ? origUser.name : payload.name) + '.';

    requireAdminPassword({
      title: actionTitle,
      message: actionMsg,
      confirmLabel: isNewUser ? 'Add User' : 'Save Changes',
      danger: false,
      onConfirm: async function (adminPassword) {
        const reqBody = Object.assign({}, payload, { adminPassword: adminPassword });
        let saved;
        if (editingUserId) { saved = await Api.put('/users/' + encodeURIComponent(editingUserId), reqBody); }
        else { saved = await Api.post('/users', reqBody); }
        Store.upsertItem('users', saved);
        if (isSelf && !passwordResult.skipPassword) {
          closeModal('userModalOverlay');
          showToast('Password changed \u2014 please sign in again', 'ok');
          if (typeof clearSession === 'function') clearSession();
          else Api.clear();
          setTimeout(function () { window.location.href = 'login.html?reason=password-changed'; }, 900);
          return;
        }
        if (isSelf) {
          const merged = Object.assign({}, getSession() || {}, saved);
          Api.setUser(merged);
          if (Store.set) Store.set('me', merged);
          if (typeof renderSidebar === 'function') renderSidebar('users');
          if (typeof renderTopbarActions === 'function') {
            renderTopbarActions();
            if (window.Notifications) Notifications.render();
          }
        }
        showToast(editingUserId ? ('Updated ' + (saved.name || payload.name) + '.') : ('Added ' + (saved.name || payload.name) + ' as ' + payload.role + '.'), 'ok');
        closeModal('userModalOverlay');
        renderTable();
        if (Store.syncInBackground) Store.syncInBackground();
      }
    });
  }

  /* ---------- Shift History (Admin reviews a Staff member's attendance) ---------- */
  let shiftUserId = null;     // whose history the modal is showing
  let shiftRefresh = null;    // timer that keeps an ONGOING shift's hours current while the modal is open

  function stopShiftRefresh() {
    if (shiftRefresh) { clearInterval(shiftRefresh); shiftRefresh = null; }
    shiftUserId = null;
  }

  function renderShiftHistory() {
    const u = Store.get('users', []).find(function (x) { return x.id === shiftUserId; });
    if (!u) return;
    const shifts = Shifts.forUser(u.username);            // newest first
    const totalMs = shifts.reduce(function (sum, sh) { return sum + Shifts.durationMs(sh); }, 0);
    const ongoing = shifts.some(function (sh) { return !sh.clockOut; });

    document.getElementById('shiftModalTitle').textContent = 'Shift History \u2013 ' + u.name;
    document.getElementById('shiftSummary').innerHTML = shifts.length
      ? '<span><strong>' + shifts.length + '</strong> shift' + (shifts.length === 1 ? '' : 's') + '</span>' +
        '<span>Total: <strong>' + Shifts.formatDuration(totalMs) + '</strong></span>' +
        (ongoing ? '<span class="badge badge-ok">Currently on duty</span>' : '')
      : '';

    document.getElementById('shiftHistoryTbody').innerHTML = shifts.length
      ? shifts.map(function (sh) {
          const done = !!sh.clockOut;
          return '<tr>' +
            '<td style="font-weight:600;color:var(--ink);">' + Shifts.formatDate(sh.clockIn) + '</td>' +
            '<td>' + Shifts.formatTime(sh.clockIn) + '</td>' +
            '<td>' + (done ? Shifts.formatTime(sh.clockOut) : '<span class="text-muted">\u2014</span>') + '</td>' +
            '<td>' + Shifts.formatDuration(Shifts.durationMs(sh)) + '</td>' +
            '<td><span class="badge ' + (done ? 'badge-ok' : 'badge-warn') + '">' + (done ? 'Completed' : 'Ongoing') + '</span></td>' +
          '</tr>';
        }).join('')
      : '<tr><td colspan="5"><div class="empty-state">' + icon('clock') + '<h3>No shifts recorded yet</h3>' +
        '<p>Shifts show up here once ' + Utils.escapeHtml(u.name) + ' clocks in from their Profile page.</p></div></td></tr>';

    // only keep a timer running while there is an ongoing shift to keep fresh
    if (ongoing && !shiftRefresh) shiftRefresh = setInterval(renderShiftHistory, 15000);
    if (!ongoing && shiftRefresh) { clearInterval(shiftRefresh); shiftRefresh = null; }
  }

  function openShiftHistory(userId) {
    shiftUserId = userId;
    renderShiftHistory();
    openModal('shiftModalOverlay');
  }

  function toggleLockUser(userId) {
    const u = Store.get('users', []).find(function (x) { return x.id === userId; });
    if (!u || u.role !== 'Staff') return;
    const unlocking = isUserLockedOrCooling(u);
    const title = (unlocking ? 'Unlock ' : 'Lock ') + u.name + '?';
    const message = unlocking
      ? 'This unlocks ' + u.name + ' (' + u.username + '). Enter your account password to continue.'
      : 'This locks ' + u.name + ' (' + u.username + ') immediately, ends any active shift, signs them out, and prevents login until an Admin unlocks the account. Enter your account password to continue.';
    requireAdminPassword({
      title: title,
      message: message,
      confirmLabel: unlocking ? 'Unlock Account' : 'Lock Account',
      danger: !unlocking,
      onConfirm: async function (adminPassword) {
        const updated = await Api.post('/users/' + encodeURIComponent(userId) + (unlocking ? '/unlock' : '/lock'), { adminPassword: adminPassword });
        if (updated && updated._notification) {
          Store.upsertItem('notifications', updated._notification, { prepend: true });
          delete updated._notification;
          if (window.Notifications) Notifications.render();
        }
        Store.upsertItem('users', updated);
        renderTable();
        if (Store.syncInBackground) Store.syncInBackground();
        showToast((unlocking ? 'Unlocked' : 'Locked') + ' staff account "' + u.name + '".', 'ok');
      }
    });
  }

  function deleteUser(userId) {
    const u = Store.get('users', []).find(function (x) { return x.id === userId; });
    if (!u) return;
    requireAdminPassword({
      title: 'Delete ' + u.name + '?',
      message: 'This permanently removes ' + u.name + ' (' + u.role + ') from the system so they can no longer sign in. Past sales and shift history are preserved. Enter your account password to continue.',
      confirmLabel: 'Delete Account',
      danger: true,
      onConfirm: async function (adminPassword) {
        await Api.del('/users/' + encodeURIComponent(userId), { adminPassword: adminPassword });
        Store.removeItem('users', userId);
        renderTable();
        if (Store.syncInBackground) Store.syncInBackground();
        showToast('Deleted user account "' + u.name + '".', 'ok');
      }
    });
  }

  Boot.dom(function () {
    renderTable();
    document.getElementById('userSearch').addEventListener('input', renderTable);
    document.getElementById('addUserBtn').addEventListener('click', function () { openUserModal('add'); });
    document.getElementById('saveUserBtn').addEventListener('click', saveUser);
    const adminVerifyEye = document.getElementById('adminVerifyEye');
    if (adminVerifyEye) {
      adminVerifyEye.innerHTML = icon('eye');
      adminVerifyEye.addEventListener('click', function () {
        const pw = document.getElementById('adminVerifyPassword');
        if (!pw) return;
        const show = pw.type === 'password';
        pw.type = show ? 'text' : 'password';
        adminVerifyEye.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
        adminVerifyEye.innerHTML = icon(show ? 'eyeOff' : 'eye');
      });
    }
    const adminVerifyForm = document.getElementById('adminVerifyForm');
    if (adminVerifyForm) {
      adminVerifyForm.addEventListener('submit', function (e) {
        e.preventDefault();
        if (!pendingAdminVerify) return;
        const pwEl = document.getElementById('adminVerifyPassword');
        const errEl = document.getElementById('adminVerifyError');
        const btnEl = document.getElementById('adminVerifyConfirmBtn');
        const adminPw = pwEl ? pwEl.value : '';
        if (!adminPw.trim()) {
          if (errEl) errEl.textContent = 'Please enter your account password to continue.';
          if (pwEl) pwEl.focus();
          return;
        }
        if (errEl) errEl.textContent = '';
        const action = pendingAdminVerify;
        Utils.withBusy(btnEl, async function () {
          try {
            await action.onConfirm(adminPw);
            closeModal('adminVerifyModalOverlay');
          } catch (err) {
            if (isAdminPasswordError(err)) {
              if (errEl) errEl.textContent = err.message || 'Incorrect account password. Please try again.';
              if (pwEl) { pwEl.focus(); pwEl.select(); }
            } else {
              closeModal('adminVerifyModalOverlay');
              showToast((err && err.message) || 'Action failed.', 'danger');
            }
          }
        });
      });
    }
    document.getElementById('usersTbody').addEventListener('click', function (e) {
      const editBtn = e.target.closest('[data-edit]');
      if (editBtn) openUserModal('edit', editBtn.dataset.edit);
      const lockBtn = e.target.closest('[data-toggle-lock]');
      if (lockBtn) toggleLockUser(lockBtn.dataset.toggleLock);
      const shiftBtn = e.target.closest('[data-shifts]');
      if (shiftBtn) openShiftHistory(shiftBtn.dataset.shifts);
      const delBtn = e.target.closest('[data-delete]');
      if (delBtn) deleteUser(delBtn.dataset.delete);
    });
    document.querySelectorAll('[data-close]').forEach(function (btn) { btn.addEventListener('click', function () { closeModal(btn.dataset.close); }); });
    document.querySelectorAll('.modal-overlay').forEach(function (overlay) {
      overlay.addEventListener('click', function (e) { if (e.target === overlay) closeModal(overlay.id); });
    });
    window.addEventListener('store:refreshed', function () {
      if (document.body.classList.contains('shift-locked')) return;
      renderTable();
    });
  });
});
