const router = require('express').Router();
const { Warranty, WarrantyClaim } = require('../models');
const { wrap, bad, notFound, conflict } = require('../utils/errors');
const { nextId } = require('../utils/counters');
const { audit } = require('../utils/audit');
const { withClaims } = require('../services/serialize');
const { warrantyStatus } = require('../utils/warranty');
const { refreshNotifications } = require('../services/notifications');
const { today, isValidYmd } = require('../utils/dates');

const ALLOWED_CLAIM_STATUSES = ['Pending', 'Approved', 'Resolved', 'Rejected'];

function isValidWarrantyRecord(w) {
  if (!w) return false;
  const exp = String(w.warrantyExpiration || '').slice(0, 10);
  if (!isValidYmd(exp)) return false;
  const start = String(w.warrantyStart || w.purchaseDate || '').slice(0, 10);
  if (start && isValidYmd(start) && exp < start) return false;
  return true;
}

router.get('/', wrap(async (req, res) => {
  const rawList = await Warranty.find({}).sort({ warrantyStart: -1, id: -1 }).lean().then(withClaims);
  const list = rawList.filter(isValidWarrantyRecord);
  list.forEach(w => { w.status = warrantyStatus(w, w.claims); });
  res.json(list);
}));

router.post('/:id/claims', wrap(async (req, res) => {
  const warrantyId = String(req.params.id || '');
  const w = await Warranty.findOne({ id: warrantyId });
  if (!w) throw notFound('Warranty not found.');
  const existingClaims = await WarrantyClaim.find({ warrantyId: w.id }).lean();
  const currentStatus = warrantyStatus(w, existingClaims);
  if (currentStatus === 'Voided') throw conflict('This warranty belongs to a voided sale.');
  if (currentStatus === 'Expired') throw conflict('This warranty has expired and can no longer be claimed.');
  if (currentStatus === 'Claimed' || existingClaims.some(c => ['Pending', 'Approved'].includes(c.status))) {
    throw conflict('This warranty already has an active or resolved claim.');
  }
  const b = req.body || {};
  if ((b.description !== undefined && b.description !== null && typeof b.description !== 'string') ||
      (b.resolution !== undefined && b.resolution !== null && typeof b.resolution !== 'string')) {
    throw bad('Defect description and action taken must be text.');
  }
  const description = String(b.description || '').trim(), resolution = String(b.resolution || '').trim();
  if (!description || !resolution) throw bad('Defect description and action taken are both required.');
  let status = 'Pending';
  if (b.status !== undefined && b.status !== null && String(b.status).trim() !== '') {
    if (typeof b.status !== 'string') throw bad('Invalid warranty claim status. Allowed values: Pending, Approved, Resolved, Rejected.');
    const rawStatus = b.status.trim();
    if (!ALLOWED_CLAIM_STATUSES.includes(rawStatus)) {
      throw bad('Invalid warranty claim status. Allowed values: Pending, Approved, Resolved, Rejected.');
    }
    status = rawStatus;
  }
  let claimDate = today();
  if (b.date !== undefined && b.date !== null && String(b.date).trim() !== '') {
    if (typeof b.date !== 'string') throw bad('Claim date must be a valid calendar date (YYYY-MM-DD).');
    const rawDate = b.date.trim();
    if (!isValidYmd(rawDate)) throw bad('Claim date must be a valid calendar date (YYYY-MM-DD).');
    if (rawDate > today()) throw bad('Claim date cannot be in the future.');
    claimDate = rawDate;
  }
  const claimId = await nextId('CLM', 3);
  const [claim] = await Promise.all([
    WarrantyClaim.create({
      id: claimId, warrantyId: w.id, date: claimDate,
      description, resolution, status, staff: req.user.name
    }),
    audit(req, 'warranty.claim', 'warranty', w.id, { claimId, status, productName: w.productName || null, saleId: w.saleId || null, description: description.slice(0, 200), resolution: resolution.slice(0, 200) })
  ]);
  refreshNotifications().catch(() => {});
  res.status(201).json(claim);
}));

module.exports = router;
