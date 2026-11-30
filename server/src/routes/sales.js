const router = require('express').Router();
const { Sale, SaleItem, Warranty } = require('../models');
const { adminOnly } = require('../middleware/auth');
const { wrap, bad, notFound, conflict } = require('../utils/errors');
const { audit } = require('../utils/audit');
const { createSale, voidSale } = require('../services/sales');
const { withItems, withClaims } = require('../services/serialize');
const { getSettings, shopSnapshot } = require('../services/settings');
const { warrantyStatus } = require('../utils/warranty');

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

function parseSaleBound(raw, isEnd, label) {
  const s = asString(raw, label);
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    if (!isValidYmd(s)) throw bad('Invalid ' + label + ' date.');
    const suffix = isEnd ? 'T23:59:59.999+08:00' : 'T00:00:00.000+08:00';
    return new Date(s + suffix).toISOString();
  }
  const d = new Date(s);
  if (isNaN(d.getTime())) throw bad('Invalid ' + label + ' date.');
  return d.toISOString();
}

async function saleWarranties(saleId) {
  const raw = await Warranty.find({ saleId }).lean();
  if (!raw.length) return [];
  const list = await withClaims(raw);
  list.forEach(w => { w.status = warrantyStatus(w, w.claims); });
  return list;
}

router.get('/', wrap(async (req, res) => {
  const filter = {};
  const status = asString(req.query.status, 'status');
  const customerId = asString(req.query.customerId, 'customerId');
  const fromISO = parseSaleBound(req.query.from, false, 'from');
  const toISO = parseSaleBound(req.query.to, true, 'to');
  if (status) filter.status = status;
  if (customerId) filter.customerId = customerId;
  if (fromISO || toISO) {
    filter.date = {};
    if (fromISO) filter.date.$gte = fromISO;
    if (toISO) filter.date.$lte = toISO;
  }
  const rawLim = parseInt(req.query.limit, 10);
  const limit = Number.isFinite(rawLim) ? Math.max(1, Math.min(rawLim, 10000)) : 5000;
  const sales = await Sale.find(filter).sort({ date: -1 }).limit(limit).lean();
  res.json(await withItems(sales));
}));

router.get('/:id', wrap(async (req, res) => {
  const sale = await Sale.findOne({ id: req.params.id }).lean();
  if (!sale) throw notFound('Sale not found.');
  const full = await withItems(sale);
  full.warranties = await saleWarranties(sale.id);
  res.json(full);
}));

router.post('/', wrap(async (req, res) => {
  const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) ? req.body : {};
  const result = await createSale(Object.assign({}, body, { clientRequestId: body.clientRequestId || req.headers['idempotency-key'] }), req.user);
  if (!result.duplicate) {
    await audit(req, 'sale.create', 'sale', result.sale.id, {
      total: result.sale.total, items: result.sale.items.length, paymentMethod: result.sale.paymentMethod,
      subtotal: result.sale.subtotal, discount: result.sale.discount,
      discountMode: result.sale.discount > 0 ? result.sale.discountMode : null, discountValue: result.sale.discount > 0 ? result.sale.discountValue : null,
      reference: result.sale.reference || null,
      customerId: result.sale.customerId, customerName: result.customerName || null
    });
  }
  res.status(result.duplicate ? 200 : 201).json(result);
}));

/* Void / Cancel / Refund — Admin only, reason required. Restores stock and writes reverse transactions. */
router.post('/:id/void', adminOnly, wrap(async (req, res) => {
  if (String((req.body && req.body.reason) || '').trim().length < 3) throw bad('A reason is required to void, cancel or refund a sale.');
  const result = await voidSale(req.params.id, req.body.type || 'Voided', req.body.reason, req.user);
  await audit(req, 'sale.' + result.sale.status.toLowerCase(), 'sale', result.sale.id, {
    type: result.sale.status, reason: String(req.body.reason || '').trim(), total: result.sale.total, paymentMethod: result.sale.paymentMethod,
    itemCount: (result.sale.items || []).reduce((n, i) => n + (i.qty || 0), 0), originalStaff: result.sale.staff || null,
    restocked: result.restocked, restockSkipped: result.restockSkipped || []
  });
  res.json(result);
}));

/* Reprint: returns the ORIGINAL transaction (items, prices, VAT, tender, shop details as they were at sale time)
   and records the reprint — count, timestamp and an audit-trail entry — before the browser prints. */
router.post('/:id/reprint', wrap(async (req, res) => {
  const reprintedAt = new Date().toISOString();
  const sale = await Sale.findOneAndUpdate({ id: req.params.id }, { $inc: { reprintCount: 1 }, $set: { lastReprintAt: reprintedAt } }, { new: true });
  if (!sale) throw notFound('Sale not found.');
  await audit(req, 'sale.reprint', 'sale', sale.id, { reprintNumber: sale.reprintCount, status: sale.status, context: req.body.context || 'sales-page', saleId: sale.id, saleTotal: sale.total, paymentMethod: sale.paymentMethod });
  const full = await withItems(sale);
  if (!full.shop) full.shop = shopSnapshot(await getSettings());     // very old sales without a snapshot
  full.warranties = await saleWarranties(sale.id);
  res.json({ sale: full, reprintedAt, reprintNumber: sale.reprintCount, reprintedBy: req.user.name });
}));

module.exports = router;
