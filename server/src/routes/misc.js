/* notifications, audit trail, settings, reports, bootstrap */
const express = require('express');
const { Notification, AuditLog, Sale, Product, Category, Supplier, Brand, MotorcycleBrand, Customer, InventoryTransaction, Warranty, User, Shift } = require('../models');
const { adminOnly, getActiveShift } = require('../middleware/auth');
const { wrap, bad, notFound } = require('../utils/errors');
const { audit } = require('../utils/audit');
const { getSettings, updateSettings } = require('../services/settings');
const { refreshNotifications } = require('../services/notifications');
const { expiryReport } = require('../services/expiry');
const { withItems, withClaims } = require('../services/serialize');
const { warrantyStatus } = require('../utils/warranty');
const { isValidYmd } = require('../utils/dates');

const SAFE_USER_SELECT = '-_id -__v -tokenVersion -passwordHash -resetOtpHash -resetOtpExpiresAt -resetOtpAttempts -resetOtpVerified -failedLoginAttempts -lockoutStage -lastFailedLoginAt';

function isValidWarrantyRecord(w) {
  if (!w) return false;
  const exp = String(w.warrantyExpiration || '').slice(0, 10);
  if (!isValidYmd(exp)) return false;
  const start = String(w.warrantyStart || w.purchaseDate || '').slice(0, 10);
  if (start && isValidYmd(start) && exp < start) return false;
  return true;
}

function notifVisibilityFilter(req) {
  const isAdmin = req.user && req.user.role === 'Admin';
  if (isAdmin) return {};
  return {
    $or: [{ targetRole: null }, { targetRole: { $exists: false } }, { targetRole: '' }, { targetRole: 'Staff' }]
  };
}

async function clearNotifications(req) {
  const vis = notifVisibilityFilter(req);
  await Notification.deleteMany(Object.assign({ key: /^event:/ }, vis));
  await Notification.updateMany(Object.assign({ key: { $not: /^event:/ } }, vis), { $set: { dismissed: true, read: true } });
}

const notifications = express.Router();
notifications.get('/', wrap(async (req, res) => {
  await refreshNotifications({ throttled: true }).catch(e => console.error('[notifications] refresh failed:', e.message));
  const filter = Object.assign({ dismissed: { $ne: true } }, notifVisibilityFilter(req));
  res.json(await Notification.find(filter).sort({ date: -1 }).lean());
}));
notifications.post('/read-all', wrap(async (req, res) => {
  const filter = Object.assign({ dismissed: { $ne: true } }, notifVisibilityFilter(req));
  await Notification.updateMany(filter, { $set: { read: true } });
  res.json({ ok: true });
}));
notifications.post('/:id/read', wrap(async (req, res) => {
  const id = String(req.params.id || '');
  const filter = Object.assign({ id, dismissed: { $ne: true } }, notifVisibilityFilter(req));
  const r = await Notification.updateOne(filter, { $set: { read: true } });
  if (!r.matchedCount) throw notFound('Notification not found.');
  res.json({ ok: true });
}));
notifications.delete('/clear-all', wrap(async (req, res) => {
  await clearNotifications(req);
  res.json({ ok: true });
}));
notifications.delete('/', wrap(async (req, res) => {
  await clearNotifications(req);
  res.json({ ok: true });
}));
notifications.delete('/:id', wrap(async (req, res) => {
  const id = String(req.params.id || '');
  const doc = await Notification.findOne(Object.assign({ id }, notifVisibilityFilter(req))).lean();
  if (!doc) throw notFound('Notification not found.');
  if (String(doc.key || '').startsWith('event:')) {
    await Notification.deleteOne({ id: req.params.id });
  } else {
    await Notification.updateOne({ id: doc.id }, { $set: { dismissed: true, read: true } });
  }
  res.json({ ok: true });
}));

const SENSITIVE_ACTIONS = ['user.password_change', 'auth.login_failed', 'auth.login_blocked', 'sale.void', 'sale.voided', 'sale.cancelled', 'sale.refunded', 'sale.refund',
  'stock.adjust', 'stock.out', 'user.create', 'user.update', 'user.delete', 'product.archive', 'product.delete', 'customer.deactivate', 'settings.update'];

function parseAuditBound(raw, isEnd) {
  if (typeof raw !== 'string') throw bad('Invalid date filter.');
  const s = raw.trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    if (!isValidYmd(s)) throw bad('Invalid date filter: ' + s);
    return new Date(s + (isEnd ? 'T23:59:59.999+08:00' : 'T00:00:00.000+08:00'));
  }
  const d = new Date(s);
  if (isNaN(d.getTime())) throw bad('Invalid date filter: ' + s);
  return d;
}

const auditRouter = express.Router();
auditRouter.get('/', adminOnly, wrap(async (req, res) => {
  const q = req.query || {}, filter = {};
  if (q.action !== undefined && q.action !== '') {
    if (typeof q.action !== 'string') throw bad('Invalid action filter.');
    filter.action = new RegExp('^' + q.action.replace(/[^a-z0-9_.]/gi, ''));
  }
  if (q.sensitive === '1' || q.sensitive === 'true') {
    const sens = { $in: SENSITIVE_ACTIONS };
    if (filter.action) { filter.$and = [{ action: filter.action }, { action: sens }]; delete filter.action; } else filter.action = sens;
  }
  if (q.user !== undefined && q.user !== '') {
    if (typeof q.user !== 'string') throw bad('Invalid user filter.');
    filter.username = q.user.trim().toLowerCase();
  }
  if ((q.from !== undefined && q.from !== '') || (q.to !== undefined && q.to !== '')) {
    filter.at = {};
    if (q.from !== undefined && q.from !== '') filter.at.$gte = parseAuditBound(q.from, false);
    if (q.to !== undefined && q.to !== '') filter.at.$lte = parseAuditBound(q.to, true);
  }
  if (q.search !== undefined && q.search !== '') {
    if (typeof q.search !== 'string') throw bad('Invalid search filter.');
    const re = new RegExp(q.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ entityId: re }, { action: re }, { userName: re }, { username: re }];
  }
  const rawLimit = parseInt(String(q.limit !== undefined ? q.limit : ''), 10);
  const rawPage = parseInt(String(q.page !== undefined ? q.page : ''), 10);
  const limit = Math.min(Math.max(1, Number.isFinite(rawLimit) ? rawLimit : 100), 500);
  const page = Math.max(1, Number.isFinite(rawPage) ? rawPage : 1);
  const [rows, total] = await Promise.all([
    AuditLog.find(filter).sort({ at: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    AuditLog.countDocuments(filter)
  ]);
  res.json({ rows, total, page, pages: Math.ceil(total / limit) });
}));

const settings = express.Router();
settings.get('/', wrap(async (req, res) => res.json(await getSettings())));
settings.put('/', adminOnly, wrap(async (req, res) => {
  const b = req.body || {};
  if (b.shopName !== undefined && (typeof b.shopName !== 'string' || !b.shopName.trim())) throw bad('Shop name cannot be empty.');
  if (b.vatRate !== undefined) {
    const r = Number(b.vatRate);
    if (b.vatRate === null || b.vatRate === '' || typeof b.vatRate === 'boolean' || !Number.isFinite(r) || r < 0 || r > 1) {
      throw bad('VAT rate must be between 0% and 100%.');
    }
    b.vatRate = r;
  }
  if (b.vatMode !== undefined && !['inclusive', 'exclusive'].includes(b.vatMode)) throw bad('VAT mode must be inclusive or exclusive.');
  if (b.addressLines !== undefined && !Array.isArray(b.addressLines)) throw bad('addressLines must be a list.');
  if (b.receiptFooter !== undefined && !Array.isArray(b.receiptFooter)) throw bad('receiptFooter must be a list.');
  if (b.expiryWarningMonths !== undefined) {
    const m = Number(b.expiryWarningMonths);
    if (b.expiryWarningMonths === null || b.expiryWarningMonths === '' || typeof b.expiryWarningMonths === 'boolean' || !Number.isInteger(m) || m < 1 || m > 24) {
      throw bad('Expiry warning months must be a whole number between 1 and 24.');
    }
    b.expiryWarningMonths = m;
  }
  const before = await getSettings();
  const after = await updateSettings(b, req.user);
  const changed = {};
  Object.keys(b).forEach(k => { if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) changed[k] = { from: before[k], to: after[k] }; });
  await audit(req, 'settings.update', 'settings', 'shop', { changed });
  refreshNotifications().catch(() => {});
  res.json(after);
}));

const reports = express.Router();
reports.get('/expiry', wrap(async (req, res) => res.json(await expiryReport(await getSettings()))));

/* One fast parallel call that hydrates the client cache (see public/js/store.js). */
const bootstrap = express.Router();
bootstrap.get('/', wrap(async (req, res) => {
  // Trigger throttled notification reconciliation asynchronously (never block bootstrap response)
  refreshNotifications({ throttled: true }).catch(e => console.error('[notifications] background refresh failed:', e.message));

  const isAdmin = req.user.role === 'Admin';
  const hasShift = isAdmin || Boolean(await getActiveShift(req));
  const [
    settingsDoc,
    categories,
    suppliers,
    products,
    customers,
    salesFull,
    txns,
    warrantiesFull,
    notifs,
    users,
    shifts,
    brands,
    motoBrands,
    stats
  ] = await Promise.all([
    getSettings(),
    Category.find({}).sort({ name: 1 }).lean(),
    hasShift ? Supplier.find({}).sort({ id: 1 }).lean() : Promise.resolve([]),
    Product.find({}).sort({ id: 1 }).lean(),
    hasShift ? Customer.find({}).sort({ id: 1 }).lean() : Promise.resolve([]),
    Sale.find({}).sort({ date: -1 }).limit(300).lean().then(withItems),
    InventoryTransaction.find({ type: { $ne: 'Product Edit' } }).sort({ date: -1 }).limit(300).lean(),
    hasShift ? Warranty.find({}).sort({ warrantyStart: -1, id: -1 }).lean().then(withClaims) : Promise.resolve([]),
    Notification.find(Object.assign({ dismissed: { $ne: true } }, notifVisibilityFilter(req))).sort({ date: -1 }).lean(),
    isAdmin
      ? User.find({}).select(SAFE_USER_SELECT).sort({ id: 1 }).lean()
      : (req.userDoc ? Promise.resolve([req.userDoc]) : User.find({ id: req.user.id }).select(SAFE_USER_SELECT).lean()),
    isAdmin ? Shift.find({}).sort({ clockIn: -1 }).limit(300).lean() : Shift.find({ username: req.user.username }).sort({ clockIn: -1 }).limit(100).lean(),
    hasShift ? Brand.find({}).sort({ name: 1 }).lean() : Promise.resolve([]),
    hasShift ? MotorcycleBrand.find({}).sort({ name: 1 }).lean() : Promise.resolve([]),
    hasShift
      ? Sale.aggregate([
          { $match: { status: 'Completed', customerId: { $ne: null } } },
          { $group: { _id: '$customerId', n: { $sum: 1 }, spent: { $sum: '$total' }, last: { $max: '$date' } } }
        ])
      : Promise.resolve([])
  ]);

  const expiry = hasShift
    ? await expiryReport(settingsDoc, products)
    : { expired: [], expiring: [], warningMonths: settingsDoc.expiryWarningMonths || 3 };

  const validWarranties = warrantiesFull.filter(isValidWarrantyRecord);
  InventoryTransaction.deleteMany({ type: 'Product Edit' }).catch(() => {});
  validWarranties.forEach(w => { w.status = warrantyStatus(w, w.claims); });
  const sm = new Map(stats.map(s => [s._id, s]));
  const customersFull = customers.map(c => {
    const s = sm.get(c.id) || {};
    return Object.assign({}, c.toJSON ? c.toJSON() : c, {
      totalPurchases: s.n || 0,
      totalSpent: Math.round((s.spent || 0) * 100) / 100,
      lastPurchase: s.last || null
    });
  });

  const me = req.userDoc || users.find(u => u.id === req.user.id) || await User.findOne({ id: req.user.id }).select(SAFE_USER_SELECT).lean();

  res.json({
    me,
    settings: settingsDoc,
    categories,
    suppliers,
    brands,
    motoBrands,
    products,
    customers: customersFull,
    sales: salesFull,
    inventoryTransactions: txns,
    warranties: validWarranties,
    notifications: notifs,
    users,
    expiry,
    shifts,
    serverTime: new Date().toISOString()
  });
}));

module.exports = { notifications, auditRouter, settings, reports, bootstrap };
