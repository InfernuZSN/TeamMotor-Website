const router = require('express').Router();
const bcrypt = require('bcryptjs');
const { User, Shift } = require('../models');
const { adminOnly } = require('../middleware/auth');
const { wrap, bad, notFound, forbidden, conflict } = require('../utils/errors');
const { nextId } = require('../utils/counters');
const { audit, diff } = require('../utils/audit');
const { today } = require('../utils/dates');
const { createActivityNotification } = require('../services/notifications');
const { clearLoginLockout } = require('../utils/lockout');

const PW_RE = /^(?=.*[A-Za-z])(?=.*\d)(?=.*[^A-Za-z0-9\s]).{8,}$/;
const checkPw = (pw) => { if (!PW_RE.test(String(pw || ''))) throw bad('Password must be at least 8 characters and include a letter, a number, and a special character.'); };
const PHOTO_RE = /^data:image\/[a-z+.-]+;base64,[A-Za-z0-9+/=]+$/;
const SAFE_USER_SELECT = '-_id -__v -tokenVersion -passwordHash -resetOtpHash -resetOtpExpiresAt -resetOtpAttempts -resetOtpVerified -failedLoginAttempts -lockoutStage -lastFailedLoginAt';

function cleanStr(val, label) {
  if (val === undefined || val === null) return '';
  if (typeof val !== 'string') throw bad(label + ' must be a string.');
  return val.trim();
}

async function assertEmailFree(email, exceptId) {
  const em = cleanStr(email, 'Email').toLowerCase();
  if (!em) return;
  const filter = { email: em };
  if (exceptId) filter.id = { $ne: String(exceptId) };
  if (await User.findOne(filter)) throw conflict('Duplicate value: email already exists.');
}

/* Re-authenticate the acting Admin's own password before sensitive user-management actions
   (add, edit, lock, unlock, delete). Returns 400 if missing and 403 (never 401) if incorrect
   so the Admin stays signed in and can retry cleanly. */
async function verifyAdminPassword(req) {
  const b = req.body || {};
  const raw = b.adminPassword !== undefined ? b.adminPassword : req.get('x-admin-password');
  const pw = typeof raw === 'string' ? raw : '';
  if (!pw.trim()) throw bad('Please enter your account password to confirm this action.');
  const admin = await User.findOne({ id: req.user.id }).select('+passwordHash').lean();
  if (!admin || !admin.passwordHash) throw forbidden('Unable to verify your account password.');
  const ok = await bcrypt.compare(pw, admin.passwordHash);
  if (!ok) throw forbidden('Incorrect account password. Please try again.');
}

/* Admin: list / create / update / deactivate users. */
router.get('/', adminOnly, wrap(async (req, res) => { res.json(await User.find({}).select(SAFE_USER_SELECT).sort({ id: 1 }).lean()); }));

router.post('/', adminOnly, wrap(async (req, res) => {
  const b = req.body || {};
  const name = cleanStr(b.name, 'Name');
  const username = cleanStr(b.username, 'Username').toLowerCase();
  if (!name || !username) throw bad('Name and username are required.');
  if (!['Admin', 'Staff'].includes(b.role)) throw bad('Role must be Admin or Staff.');
  let status = 'Active';
  if (b.status !== undefined && b.status !== null && String(b.status).trim() !== '') {
    if (typeof b.status !== 'string' || !['Active', 'Inactive'].includes(b.status.trim())) throw bad('Invalid status.');
    status = b.status.trim();
  }
  const email = cleanStr(b.email, 'Email').toLowerCase();
  const contactNumber = cleanStr(b.contactNumber, 'Contact number');
  const birthDate = cleanStr(b.birthDate, 'Birth date');
  checkPw(b.password);
  await verifyAdminPassword(req);
  const [, id, passwordHash] = await Promise.all([
    assertEmailFree(email),
    nextId('USR', 3),
    bcrypt.hash(String(b.password), 10)
  ]);
  const user = await User.create({
    id, name, username,
    email, role: b.role, status, contactNumber, birthDate,
    dateAdded: today(), passwordHash
  });
  await audit(req, 'user.create', 'user', user.id, { username: user.username, name: user.name, role: user.role });
  res.status(201).json(user);
}));

router.put('/:id', adminOnly, wrap(async (req, res) => {
  const userId = String(req.params.id || '');
  const user = await User.findOne({ id: userId }).select('+tokenVersion');
  if (!user) throw notFound('User not found.');
  const b = req.body || {}, FIELDS = ['name', 'username', 'email', 'contactNumber', 'birthDate', 'role', 'status'];
  const beforeDoc = {}; FIELDS.forEach(k => { beforeDoc[k] = user[k]; });
  if (user.id === req.user.id && ((b.role && b.role !== user.role) || (b.status && b.status !== 'Active'))) {
    throw forbidden('You cannot change your own role or deactivate yourself.');
  }
  await verifyAdminPassword(req);
  if (b.email !== undefined) await assertEmailFree(b.email, user.id);
  ['name', 'email', 'contactNumber', 'birthDate'].forEach(k => {
    if (b[k] !== undefined) {
      const val = cleanStr(b[k], k);
      if (k === 'name' && !val) throw bad('Name cannot be empty.');
      user[k] = k === 'email' ? val.toLowerCase() : val;
    }
  });
  if (b.username !== undefined && b.username !== null && b.username !== '') {
    const uname = cleanStr(b.username, 'Username').toLowerCase();
    if (uname) user.username = uname;
  }
  if (b.role) {
    if (!['Admin', 'Staff'].includes(b.role)) throw bad('Invalid role.');
    user.role = b.role;
    if (user.role === 'Admin') clearLoginLockout(user);
  }
  if (b.status) { if (!['Active', 'Inactive'].includes(b.status)) throw bad('Invalid status.'); user.status = b.status; }
  if (b.password) { checkPw(b.password); user.passwordHash = await bcrypt.hash(String(b.password), 10); user.tokenVersion = (user.tokenVersion || 0) + 1; }
  if (user.role !== beforeDoc.role || user.status !== beforeDoc.status) user.tokenVersion = (user.tokenVersion || 0) + 1;
  const ch = diff(beforeDoc, user, FIELDS), bf = {}, af = {};
  Object.keys(ch).forEach(k => { bf[k] = ch[k].from; af[k] = ch[k].to; });
  await user.save();
  const postOps = [
    audit(req, 'user.update', 'user', user.id, { targetUsername: user.username, targetName: user.name, before: bf, after: af, passwordReset: !!b.password })
  ];
  if (b.password) postOps.push(audit(req, 'user.password_change', 'user', user.id, { targetUserId: user.id, targetUsername: user.username, changedBy: 'admin' }));
  if (user.username !== beforeDoc.username) {
    await Shift.updateMany({ username: beforeDoc.username }, { $set: { username: user.username } });
  }
  if (user.status === 'Inactive' && beforeDoc.status !== 'Inactive') {
    postOps.push(Shift.updateMany({ username: user.username, clockOut: null }, { $set: { clockOut: new Date().toISOString() } }));
  }
  await Promise.all(postOps);
  res.json(user);
}));

router.post('/:id/lock', adminOnly, wrap(async (req, res) => {
  const userId = String(req.params.id || '');
  const user = await User.findOne({ id: userId }).select('+tokenVersion');
  if (!user) throw notFound('User not found.');
  if (user.role !== 'Staff') throw bad('Only Staff accounts can be locked or unlocked.');
  await verifyAdminPassword(req);
  user.isLocked = true;
  user.lockedReason = 'manual';
  user.lockedAt = new Date();
  user.lockUntil = null;
  user.tokenVersion = (user.tokenVersion || 0) + 1;
  await user.save();
  const [, , notification] = await Promise.all([
    Shift.updateMany({ username: user.username, clockOut: null }, { $set: { clockOut: new Date().toISOString() } }),
    audit(req, 'user.lock', 'user', user.id, { username: user.username, name: user.name, reason: 'manual' }),
    createActivityNotification({
      key: 'event:account-locked:' + user.id + ':' + Date.now(),
      type: 'account-locked',
      productId: user.id,
      title: 'Staff Account Locked',
      message: user.name + ' (' + user.username + ') was locked by ' + (req.user.name || 'Admin') + '.',
      link: 'users.html',
      targetRole: 'Admin'
    }).catch(() => null)
  ]);
  res.json(Object.assign({}, user.toJSON(), { _notification: notification }));
}));

router.post('/:id/unlock', adminOnly, wrap(async (req, res) => {
  const userId = String(req.params.id || '');
  const user = await User.findOne({ id: userId });
  if (!user) throw notFound('User not found.');
  if (user.role !== 'Staff') throw bad('Only Staff accounts can be locked or unlocked.');
  await verifyAdminPassword(req);
  clearLoginLockout(user);
  await user.save();
  await audit(req, 'user.unlock', 'user', user.id, { username: user.username, name: user.name });
  res.json(user.toJSON());
}));

router.delete('/:id', adminOnly, wrap(async (req, res) => {
  const userId = String(req.params.id || '');
  const user = await User.findOne({ id: userId });
  if (!user) throw notFound('User not found.');
  if (user.id === req.user.id) throw forbidden('You cannot delete your own account.');
  await verifyAdminPassword(req);
  await Promise.all([
    User.deleteOne({ id: user.id }),
    Shift.updateMany({ username: user.username, clockOut: null }, { $set: { clockOut: new Date().toISOString() } }),
    audit(req, 'user.delete', 'user', user.id, { username: user.username, name: user.name, role: user.role })
  ]);
  res.json({ ok: true });
}));

/* Self-service profile (any authenticated user, own record only). */
router.put('/me/profile', wrap(async (req, res) => {
  const user = await User.findOne({ id: req.user.id });
  const b = req.body || {}, PF = ['name', 'email', 'contactNumber', 'birthDate'], pBefore = {}; PF.forEach(k => { pBefore[k] = user[k]; });
  const photoBefore = user.photo || '';
  if (b.email !== undefined) await assertEmailFree(b.email, user.id);
  ['name', 'email', 'contactNumber', 'birthDate'].forEach(k => {
    if (b[k] !== undefined) {
      const val = cleanStr(b[k], k);
      if (k === 'name' && !val) throw bad('Name cannot be empty.');
      user[k] = k === 'email' ? val.toLowerCase() : val;
    }
  });
  if (b.photo !== undefined) {
    if (b.photo && (typeof b.photo !== 'string' || !PHOTO_RE.test(b.photo))) throw bad('Photo must be an image data URL.');
    user.photo = b.photo || '';
  }
  const pc = diff(pBefore, user, PF), pb = {}, pa = {};
  Object.keys(pc).forEach(k => { pb[k] = pc[k].from; pa[k] = pc[k].to; });
  const pd = { targetUsername: user.username, before: pb, after: pa };
  if ((user.photo || '') !== photoBefore) pd.photoChanged = true;
  await Promise.all([
    user.save(),
    audit(req, 'user.profile_update', 'user', user.id, pd)
  ]);
  res.json(user);
}));

router.put('/me/password', wrap(async (req, res) => {
  const user = await User.findOne({ id: req.user.id }).select('+passwordHash +tokenVersion');
  if (!(await bcrypt.compare(String(req.body.currentPassword || ''), user.passwordHash))) throw bad('Current password is incorrect.');
  checkPw(req.body.newPassword);
  user.passwordHash = await bcrypt.hash(String(req.body.newPassword), 10);
  user.tokenVersion = (user.tokenVersion || 0) + 1;
  await user.save();
  await audit(req, 'user.password_change', 'user', user.id, { targetUserId: user.id, targetUsername: user.username, changedBy: 'self' });
  const { signToken } = require('../middleware/auth');
  res.json({ ok: true, token: signToken(user) });
}));

/* ---- Shifts (clock in/out) ---- */
router.get('/shifts/all', adminOnly, wrap(async (req, res) => { res.json(await Shift.find({}).sort({ clockIn: -1 }).limit(1000).lean()); }));
router.get('/shifts/mine', wrap(async (req, res) => { res.json(await Shift.find({ username: req.user.username }).sort({ clockIn: -1 }).limit(200).lean()); }));
router.post('/shifts/clock-in', wrap(async (req, res) => {
  const now = new Date().toISOString();
  const shiftId = await nextId('SHF', 4);
  let result;
  try {
    result = await Shift.findOneAndUpdate(
      { username: req.user.username, clockOut: null },
      { $setOnInsert: { id: shiftId, username: req.user.username, name: req.user.name, clockIn: now, clockOut: null } },
      { upsert: true, new: true, includeResultMetadata: true, setDefaultsOnInsert: true }
    );
  } catch (err) {
    if (err && err.code === 11000) {
      const existing = await Shift.findOne({ username: req.user.username, clockOut: null });
      if (existing) return res.json(Object.assign(existing.toJSON ? existing.toJSON() : existing, { alreadyClockedIn: true }));
    }
    throw err;
  }
  const shift = result && result.value ? result.value : result;
  const existed = Boolean(result && result.lastErrorObject && result.lastErrorObject.updatedExisting);
  if (existed) {
    return res.json(Object.assign(shift.toJSON ? shift.toJSON() : shift, { alreadyClockedIn: true }));
  }
  await audit(req, 'shift.clock_in', 'shift', shift.id, { staffName: req.user.name });
  if (req.user.role === 'Staff') {
    const timeStr = new Date(shift.clockIn).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Manila' });
    await createActivityNotification({
      type: 'staff-clock-in',
      title: 'Staff Clocked In',
      message: `${req.user.name || req.user.username} clocked in at ${timeStr}.`,
      link: 'users.html',
      targetRole: 'Admin'
    });
  }
  res.status(201).json(shift);
}));
router.post('/shifts/clock-out', wrap(async (req, res) => {
  const openShifts = await Shift.find({ username: req.user.username, clockOut: null }).sort({ clockIn: -1 });
  if (!openShifts.length) throw bad('You are not clocked in.');
  const clockOutTime = new Date().toISOString();
  await Shift.updateMany({ username: req.user.username, clockOut: null }, { $set: { clockOut: clockOutTime } });
  const shift = Object.assign(openShifts[0].toJSON ? openShifts[0].toJSON() : openShifts[0], { clockOut: clockOutTime });
  await audit(req, 'shift.clock_out', 'shift', shift.id, { staffName: req.user.name, closedCount: openShifts.length });
  if (req.user.role === 'Staff') {
    const timeStr = new Date(shift.clockOut).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Manila' });
    await createActivityNotification({
      type: 'staff-clock-out',
      title: 'Staff Clocked Out',
      message: `${req.user.name || req.user.username} clocked out at ${timeStr}.`,
      link: 'users.html',
      targetRole: 'Admin'
    });
  }
  res.json(shift);
}));

module.exports = router;
