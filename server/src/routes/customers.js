const router = require('express').Router();
const { Customer, Sale, Warranty } = require('../models');
const { adminOnly } = require('../middleware/auth');
const { wrap, bad, notFound, conflict } = require('../utils/errors');
const { nextId } = require('../utils/counters');
const { audit, diff } = require('../utils/audit');
const { withItems, withClaims } = require('../services/serialize');
const { warrantyStatus } = require('../utils/warranty');
const { today, isValidYmd } = require('../utils/dates');

const PHONE_RE = /^(?=(?:.*\d){7})[0-9+()\-\s]{7,20}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const normPhone = (s) => String(s || '').replace(/[^0-9+]/g, '');

function strField(val, label) {
  if (val === undefined || val === null) return '';
  if (typeof val !== 'string') throw bad(label + ' must be a string.');
  return val.trim();
}

function clean(b, isCreate) {
  const body = b || {};
  const name = strField(body.name, 'Customer name');
  const phone = strField(body.contactNumber, 'Phone number');
  const email = strField(body.email, 'Email');
  const address = strField(body.address, 'Address');
  const notes = strField(body.notes, 'Notes').slice(0, 500);
  if (!name) throw bad('Customer name is required.');
  if (!phone) throw bad('Phone number is required.');
  if (!PHONE_RE.test(phone) || phone.replace(/\D/g, '').length < 7) throw bad('Enter a valid phone number.');
  if (email && !EMAIL_RE.test(email)) throw bad('Enter a valid email address.');
  return { name, contactNumber: phone, email, address, notes };
}
async function assertPhoneFree(phone, exceptId) {
  const norm = normPhone(phone);
  const all = await Customer.find({ status: 'Active', id: { $ne: exceptId ? String(exceptId) : null } }).select('id name contactNumber');
  const dup = all.find(c => normPhone(c.contactNumber) === norm);
  if (dup) throw conflict('That phone number already belongs to ' + dup.name + ' (' + dup.id + ').');
}

function isValidWarrantyRecord(w) {
  if (!w) return false;
  const exp = String(w.warrantyExpiration || '').slice(0, 10);
  if (!isValidYmd(exp)) return false;
  const start = String(w.warrantyStart || w.purchaseDate || '').slice(0, 10);
  if (start && isValidYmd(start) && exp < start) return false;
  return true;
}

/* Per-customer purchase totals from COMPLETED sales only (voided/refunded sales don't count). */
async function statsMap(customerId) {
  const cid = customerId ? String(customerId) : null;
  const match = { status: 'Completed', customerId: cid ? cid : { $ne: null } };
  const rows = await Sale.aggregate([
    { $match: match },
    { $group: { _id: '$customerId', totalPurchases: { $sum: 1 }, totalSpent: { $sum: '$total' }, lastPurchase: { $max: '$date' } } }
  ]);
  return new Map(rows.map(r => [r._id, r]));
}
const decorate = (c, stats) => {
  const s = stats.get(c.id) || {};
  return Object.assign({}, c.toJSON ? c.toJSON() : c, { totalPurchases: s.totalPurchases || 0, totalSpent: Math.round((s.totalSpent || 0) * 100) / 100, lastPurchase: s.lastPurchase || null });
};

router.get('/', wrap(async (req, res) => {
  const filter = {};
  const status = typeof req.query.status === 'string' ? req.query.status : '';
  if (status && ['Active', 'Inactive'].includes(status)) filter.status = status;
  const [list, stats] = await Promise.all([Customer.find(filter).sort({ id: 1 }).lean(), statsMap()]);
  res.json(list.map(c => decorate(c, stats)));
}));

router.get('/:id', wrap(async (req, res) => {
  const id = String(req.params.id || '');
  const c = await Customer.findOne({ id }).lean();
  if (!c) throw notFound('Customer not found.');
  const [stats, sales, rawWarranties] = await Promise.all([
    statsMap(c.id),
    Sale.find({ customerId: c.id }).sort({ date: -1 }).limit(500).lean().then(withItems),
    Warranty.find({ customerId: c.id }).sort({ warrantyStart: -1 }).lean().then(withClaims)
  ]);
  const warranties = rawWarranties.filter(isValidWarrantyRecord);
  warranties.forEach(x => { x.status = warrantyStatus(x, x.claims); });
  res.json({ customer: decorate(c, stats), sales, warranties });
}));

/* Staff may create customers (POS quick-add) and edit them; only Admin can deactivate/reactivate. */
router.post('/', wrap(async (req, res) => {
  const data = clean(req.body, true);
  await assertPhoneFree(data.contactNumber);
  const c = await Customer.create(Object.assign(data, { id: await nextId('CUST', 3), status: 'Active', dateRegistered: today() }));
  const source = typeof (req.body && req.body.source) === 'string' ? req.body.source : 'customers-page';
  await audit(req, 'customer.create', 'customer', c.id, { name: c.name, source });
  res.status(201).json(decorate(c, new Map()));
}));

router.put('/:id', wrap(async (req, res) => {
  const id = String(req.params.id || '');
  const c = await Customer.findOne({ id });
  if (!c) throw notFound('Customer not found.');
  const data = clean(req.body);
  if (normPhone(data.contactNumber) !== normPhone(c.contactNumber)) await assertPhoneFree(data.contactNumber, c.id);
  const cBefore = {}; Object.keys(data).forEach(k => { cBefore[k] = c[k]; });
  Object.assign(c, data);
  const cch = diff(cBefore, c, Object.keys(data)), cb = {}, ca = {};
  Object.keys(cch).forEach(k => { cb[k] = cch[k].from; ca[k] = cch[k].to; });
  const [, , stats] = await Promise.all([
    c.save(),
    audit(req, 'customer.update', 'customer', c.id, { name: c.name, before: cb, after: ca }),
    statsMap(c.id)
  ]);
  res.json(decorate(c, stats));
}));

/* Soft delete: history, sales and warranties stay linked; the customer just stops appearing in POS. */
router.delete('/:id', adminOnly, wrap(async (req, res) => {
  const id = String(req.params.id || '');
  const [c, stats] = await Promise.all([
    Customer.findOneAndUpdate({ id }, { $set: { status: 'Inactive' } }, { new: true }),
    statsMap(id)
  ]);
  if (!c) throw notFound('Customer not found.');
  await audit(req, 'customer.deactivate', 'customer', c.id, { name: c.name });
  res.json(decorate(c, stats));
}));
router.post('/:id/reactivate', adminOnly, wrap(async (req, res) => {
  const id = String(req.params.id || '');
  const c = await Customer.findOne({ id });
  if (!c) throw notFound('Customer not found.');
  await assertPhoneFree(c.contactNumber, c.id);
  c.status = 'Active';
  const [, stats] = await Promise.all([
    c.save(),
    statsMap(c.id),
    audit(req, 'customer.reactivate', 'customer', c.id, { name: c.name })
  ]);
  res.json(decorate(c, stats));
}));

module.exports = router;
