const router = require('express').Router();
const { Product, InventoryTransaction, Supplier } = require('../models');
const { adminOnly } = require('../middleware/auth');
const { wrap, bad, notFound } = require('../utils/errors');
const { audit } = require('../utils/audit');
const { changeStock, adjustStock, computeActiveBatches, resolveEarliestBatchExpiry } = require('../services/inventory');
const { refreshNotifications, createActivityNotification } = require('../services/notifications');
const { calculateWarrantyExpiry, today, manilaDate } = require('../utils/dates');

const STOCK_OUT_REASONS = ['Damaged', 'Returned', 'Expired', 'Lost', 'Internal Use', 'Other'];

function asString(val, label) {
  if (val === undefined || val === null || val === '') return '';
  if (typeof val !== 'string' && typeof val !== 'number') throw bad('Invalid ' + label + '.');
  return String(val).trim();
}

function isValidYmd(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

router.get('/transactions', wrap(async (req, res) => {
  const filter = {};
  const productId = asString(req.query.productId, 'productId');
  const type = asString(req.query.type, 'type');
  if (productId) filter.productId = productId;
  if (type) filter.type = type;
  const rawLim = parseInt(req.query.limit, 10);
  const limit = Number.isFinite(rawLim) ? Math.max(1, Math.min(rawLim, 5000)) : 3000;
  res.json(await InventoryTransaction.find(filter).sort({ date: -1, id: -1 }).limit(limit).lean());
}));

function parseQty(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 100000) throw bad('Quantity must be a whole number of at least 1.');
  return n;
}
function parseDate(v) {                                   // backdating is allowed for deliveries, never into the future
  if (v === undefined || v === null || v === '') return new Date().toISOString();
  if (typeof v !== 'string') throw bad('Invalid date.');
  const raw = v.trim();
  if (!raw) return new Date().toISOString();
  const now = new Date();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    if (!isValidYmd(raw)) throw bad('Invalid date.');
    const vDate = raw;
    if (vDate > today()) throw bad('Date cannot be in the future.');
    if (vDate === today()) {
      return now.toISOString();
    }
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Manila',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }).formatToParts(now);
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    const hour = map.hour === '24' ? '00' : (map.hour || '12');
    const timeStr = `${hour}:${map.minute || '00'}:${map.second || '00'}`;
    const d = new Date(`${raw}T${timeStr}+08:00`);
    if (isNaN(d.getTime())) throw bad('Invalid date.');
    if (d.getTime() > now.getTime() + 5 * 60000) throw bad('Date cannot be in the future.');
    return d.toISOString();
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?$/.test(raw)) {
    throw bad('Invalid date.');
  }
  if (!isValidYmd(raw.slice(0, 10))) throw bad('Invalid date.');
  const d = new Date(raw);
  if (isNaN(d.getTime())) throw bad('Invalid date.');
  if (d.getTime() > now.getTime() + 5 * 60000) throw bad('Date cannot be in the future.');
  return d.toISOString();
}

router.post('/stock-in', wrap(async (req, res) => {
  const productId = asString(req.body && req.body.productId, 'productId');
  if (!productId) throw bad('Product ID is required.');
  const supplierId = asString(req.body && req.body.supplierId, 'supplierId') || null;
  const qty = parseQty(req.body.quantity);
  const parsedDate = parseDate(req.body.date);
  const [existingProd, supplier] = await Promise.all([
    Product.findOne({ id: productId }).lean(),
    supplierId ? Supplier.findOne({ id: supplierId }).select('id').lean() : Promise.resolve(true)
  ]);
  if (!existingProd) throw notFound('Product ' + productId + ' not found.');
  if (supplierId && !supplier) throw bad('Unknown supplier.');

  const prodUpdates = { lastUpdated: new Date().toISOString() };
  if (req.body.costPrice !== undefined && req.body.costPrice !== null && req.body.costPrice !== '') {
    const cp = Number(req.body.costPrice);
    if (!Number.isFinite(cp) || cp < 0) throw bad('Cost price must be a non-negative number.');
    prodUpdates.costPrice = cp;
  }

  let batchExp = null;
  if (req.body.expirationDate !== undefined && req.body.expirationDate !== null && req.body.expirationDate !== '') {
    if (typeof req.body.expirationDate !== 'string') throw bad('Expiration date must be in YYYY-MM-DD format.');
    const expStr = req.body.expirationDate.trim();
    if (expStr) {
      if (!isValidYmd(expStr)) throw bad('Expiration date must be a valid date in YYYY-MM-DD format.');
      batchExp = expStr;
    } else if (existingProd.shelfLifeDuration > 0) {
      const baseDate = parsedDate ? manilaDate(new Date(parsedDate)) : today();
      batchExp = calculateWarrantyExpiry(baseDate, existingProd.shelfLifeDuration, existingProd.shelfLifeUnit || 'days');
    }
  } else if (existingProd.shelfLifeDuration > 0) {
    const baseDate = parsedDate ? manilaDate(new Date(parsedDate)) : today();
    batchExp = calculateWarrantyExpiry(baseDate, existingProd.shelfLifeDuration, existingProd.shelfLifeUnit || 'days');
  }
  if (batchExp) {
    if (existingProd.stock > 0 && existingProd.expirationDate && existingProd.expirationDate < batchExp) {
      prodUpdates.expirationDate = existingProd.expirationDate;
    } else {
      prodUpdates.expirationDate = batchExp;
    }
  } else if (existingProd.stock <= 0) {
    prodUpdates.expirationDate = null;
  }

  if (req.body.storageLocation !== undefined && req.body.storageLocation !== null && req.body.storageLocation !== '') {
    if (typeof req.body.storageLocation !== 'string') throw bad('Storage location must be text.');
    const loc = req.body.storageLocation.trim();
    if (loc.length > 120) throw bad('Storage location must be 120 characters or fewer.');
    if (loc) prodUpdates.storageLocation = loc;
  }

  const r = await changeStock({
    productId, delta: qty, type: 'Stock In', user: req.user.name,
    supplierId, reference: req.body.reference, notes: req.body.notes, date: parsedDate,
    expirationDate: batchExp,
    extraSet: prodUpdates
  });

  const postOps = [
    audit(req, 'stock.in', 'product', r.product.id, { productId: r.product.id, productName: r.product.name, qty, from: r.txn.previousStock, to: r.txn.newStock, reference: req.body.reference || null, notes: req.body.notes || null, supplierId })
  ];
  if (supplierId) {
    const deliveryDate = parsedDate ? manilaDate(new Date(parsedDate)) : today();
    postOps.push(Supplier.updateOne({ id: supplierId }, { $set: { lastDelivery: deliveryDate } }));
  }
  await Promise.all(postOps);
  const notification = await createActivityNotification({
    key: 'event:stock-in:' + r.txn.id,
    type: 'stock-in',
    productId: r.product.id,
    title: 'Stock In',
    message: r.product.name + ': +' + qty + (qty === 1 ? ' unit' : ' units') + ' stocked in (' + r.txn.previousStock + ' \u2192 ' + r.txn.newStock + ') by ' + (req.user.name || 'Staff') + '.',
    link: 'inventory.html'
  }).catch(() => null);
  await refreshNotifications().catch(() => {});
  res.status(201).json({ product: r.product, transaction: r.txn, notification });
}));

router.post('/stock-out', wrap(async (req, res) => {
  const productId = asString(req.body && req.body.productId, 'productId');
  if (!productId) throw bad('Product ID is required.');
  const qty = parseQty(req.body.quantity);
  if (!STOCK_OUT_REASONS.includes(req.body.reason)) throw bad('Choose a valid reason for Stock Out.');
  const r = await changeStock({
    productId, delta: -qty, type: 'Stock Out', user: req.user.name,
    reason: req.body.reason, notes: req.body.notes, date: parseDate(req.body.date)
  });
  await audit(req, 'stock.out', 'product', r.product.id, { productId: r.product.id, productName: r.product.name, qty, reason: req.body.reason, notes: req.body.notes || null, from: r.txn.previousStock, to: r.txn.newStock });
  const notification = await createActivityNotification({
    key: 'event:stock-out:' + r.txn.id,
    type: 'stock-out',
    productId: r.product.id,
    title: 'Stock Out',
    message: r.product.name + ': -' + qty + (qty === 1 ? ' unit' : ' units') + ' stocked out (' + r.txn.previousStock + ' \u2192 ' + r.txn.newStock + ', ' + req.body.reason + ') by ' + (req.user.name || 'Staff') + '.',
    link: 'inventory.html'
  }).catch(() => null);
  await refreshNotifications().catch(() => {});
  res.status(201).json({ product: r.product, transaction: r.txn, notification });
}));

/* Authorized stock adjustment (Admin only): set the on-hand quantity to a counted value, with a mandatory reason. */
router.post('/adjust', adminOnly, wrap(async (req, res) => {
  const productId = asString(req.body && req.body.productId, 'productId');
  if (!productId) throw bad('Product ID is required.');
  const newQty = Number(req.body.newQuantity);
  if (!Number.isInteger(newQty) || newQty < 0) throw bad('New quantity must be a whole number, 0 or more.');
  const reason = String(req.body.reason || '').trim();
  if (reason.length < 3) throw bad('A reason is required for every stock adjustment.');
  let batchExpirationDate = null;
  if (req.body.batchExpirationDate !== undefined && req.body.batchExpirationDate !== null && req.body.batchExpirationDate !== '') {
    if (typeof req.body.batchExpirationDate !== 'string') throw bad('Batch expiration date must be in YYYY-MM-DD format.');
    const bExp = req.body.batchExpirationDate.trim();
    if (bExp) {
      if (!isValidYmd(bExp)) throw bad('Batch expiration date must be a valid date in YYYY-MM-DD format.');
      batchExpirationDate = bExp;
    }
  }
  const r = await adjustStock({
    productId,
    newQuantity: newQty,
    expectedStock: req.body.expectedStock,
    batchExpirationDate,
    user: req.user.name,
    reference: 'Manual adjustment',
    reason
  });
  await audit(req, 'stock.adjust', 'product', r.product.id, { productId: r.product.id, productName: r.product.name, qty: Math.abs(r.delta), from: r.txn.previousStock, to: r.txn.newStock, delta: r.delta, reason });
  const notification = await createActivityNotification({
    key: 'event:stock-adjust:' + r.txn.id,
    type: 'stock-adjust',
    productId: r.product.id,
    title: 'Stock Adjusted',
    message: r.product.name + ' stock adjusted from ' + r.txn.previousStock + ' to ' + r.txn.newStock + ' (' + (r.delta >= 0 ? '+' + r.delta : r.delta) + ') by ' + (req.user.name || 'Admin') + '. Reason: ' + reason + '.',
    link: 'inventory.html'
  }).catch(() => null);
  await refreshNotifications().catch(() => {});
  res.status(201).json({ product: r.product, transaction: r.txn, notification });
}));

module.exports = router;
