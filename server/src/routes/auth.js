const router = require('express').Router();
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const config = require('../config');
const { User, Shift } = require('../models');
const { signToken, authenticate } = require('../middleware/auth');
const { wrap, bad, HttpError } = require('../utils/errors');
const { audit } = require('../utils/audit');
const { sendPasswordResetOtpEmail } = require('../services/mailer');
const { createActivityNotification } = require('../services/notifications');
const {
  evaluateStaffLockout,
  recordStaffLoginFailureAtomic,
  clearLoginLockout,
  resetCooldownProgress,
  formatCooldownDuration
} = require('../utils/lockout');

const PW_RE = /^(?=.*[A-Za-z])(?=.*\d)(?=.*[^A-Za-z0-9\s]).{8,}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const hashOtp = (otp) => crypto.createHash('sha256').update(String(otp)).digest('hex');

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many login attempts. Try again in 15 minutes.' }
});

/* High-ceiling anti-bot limiter on /login: invisible to human Admin retries and shared counter PCs,
   while stopping automated credential-stuffing / brute-force scripts. */
const loginAbuseLimiter = rateLimit({
  windowMs: 60 * 1000, max: 80, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many rapid login requests from this network. Please pause briefly and try again.' }
});

// Constant-time-ish: always run a bcrypt compare so response time doesn't reveal whether a user exists.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

function accountIdentifiers(user) {
  return [user && user.username, user && user.email]
    .map(v => String(v || '').trim().toLowerCase())
    .filter(Boolean);
}

/* Lightweight check for login.html so switching back to (or reloading on) a Staff account in
   cooldown/lockout immediately disables password entry for that account only. */
router.post('/login-status', wrap(async (req, res) => {
  const ident = String((req.body && req.body.username) || '').trim().toLowerCase();
  if (!ident) return res.json({ locked: false, cooldown: false });

  const user = await User.findOne({ $or: [{ username: ident }, { email: ident }] });
  if (!user || user.role !== 'Staff' || user.status !== 'Active') {
    return res.json({ locked: false, cooldown: false });
  }

  const nowMs = Date.now();
  const status = evaluateStaffLockout(user, nowMs);
  if (status.resetNeeded) {
    resetCooldownProgress(user);
    await user.save();
  }
  if (status.state === 'locked') {
    return res.json({
      locked: true,
      cooldown: false,
      lockedReason: status.lockedReason,
      identifiers: accountIdentifiers(user),
      message: 'This staff account is locked. Please contact an administrator to unlock it.'
    });
  }
  if (status.state === 'cooldown') {
    return res.json({
      locked: false,
      cooldown: true,
      lockUntil: status.lockUntil,
      remainingSeconds: status.remainingSeconds,
      identifiers: accountIdentifiers(user),
      message: 'Too many failed password attempts. Please wait before trying again.'
    });
  }
  return res.json({ locked: false, cooldown: false, identifiers: accountIdentifiers(user) });
}));

router.post('/login', loginAbuseLimiter, wrap(async (req, res) => {
  const ident = String((req.body && req.body.username) || '').trim().toLowerCase();
  const password = String((req.body && req.body.password) || '');
  if (!ident || !password) throw bad('Username and password are required.');

  const user = await User.findOne({ $or: [{ username: ident }, { email: ident }] }).select('+passwordHash +tokenVersion');
  if (!user) {
    await bcrypt.compare(password, DUMMY_HASH);
    await audit(req, 'auth.login_failed', 'user', null, { username: ident });
    throw new HttpError(401, 'Invalid username or password.');
  }
  if (user.status !== 'Active') {
    await audit(req, 'auth.login_blocked', 'user', user.id, { username: user.username, reason: 'inactive' });
    throw new HttpError(403, 'This account is inactive. Please contact an administrator.');
  }

  const nowMs = Date.now();
  if (user.role === 'Staff') {
    const lockState = evaluateStaffLockout(user, nowMs);
    if (lockState.resetNeeded) {
      resetCooldownProgress(user);
    }
    if (lockState.state === 'locked') {
      await audit(req, 'auth.login_blocked', 'user', user.id, { username: user.username, reason: 'locked', lockedReason: lockState.lockedReason });
      return res.status(423).json({
        error: 'This staff account is locked. Please contact an administrator to unlock it.',
        code: 'ACCOUNT_LOCKED',
        lockedReason: lockState.lockedReason,
        identifiers: accountIdentifiers(user)
      });
    }
    if (lockState.state === 'cooldown') {
      await audit(req, 'auth.login_blocked', 'user', user.id, { username: user.username, reason: 'cooldown', remainingSeconds: lockState.remainingSeconds });
      return res.status(429).json({
        error: 'Too many failed password attempts. Please wait ' + formatCooldownDuration(lockState.remainingMs) + ' before trying again.',
        code: 'ACCOUNT_COOLDOWN',
        lockUntil: lockState.lockUntil,
        remainingSeconds: lockState.remainingSeconds,
        identifiers: accountIdentifiers(user)
      });
    }
  }

  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) {
    if (user.role === 'Admin') {
      await audit(req, 'auth.login_failed', 'user', user.id, { username: user.username, role: 'Admin' });
      return res.status(401).json({
        error: 'Incorrect password for this Admin account. Would you like to use the Forgot Password feature?',
        code: 'ADMIN_WRONG_PASSWORD',
        suggestForgotPassword: true,
        role: 'Admin',
        email: user.email || ''
      });
    }

    const failNowMs = Date.now();
    const fail = await recordStaffLoginFailureAtomic(User, user.id, failNowMs);

    if (fail.outcome === 'locked') {
      if (fail.newlyLocked) {
        await Promise.all([
          Shift.updateMany({ username: user.username, clockOut: null }, { $set: { clockOut: new Date(failNowMs).toISOString() } }),
          audit(req, 'auth.account_locked', 'user', user.id, { username: user.username, name: user.name, reason: 'auto' }),
          createActivityNotification({
            key: 'event:account-locked:' + user.id + ':' + failNowMs,
            type: 'account-locked',
            productId: user.id,
            title: 'Staff Account Locked',
            message: user.name + ' (' + user.username + ') was permanently locked out after repeated failed password attempts.',
            link: 'users.html',
            targetRole: 'Admin'
          }).catch(e => { console.error('[notifications] account-locked failed:', e.message); return null; })
        ]);
      } else {
        await audit(req, 'auth.login_blocked', 'user', user.id, { username: user.username, reason: 'locked', lockedReason: fail.lockedReason });
      }
      return res.status(423).json({
        error: 'Too many failed password attempts. This staff account is now permanently locked until an administrator unlocks it.',
        code: 'ACCOUNT_LOCKED',
        lockedReason: fail.lockedReason || 'auto',
        identifiers: accountIdentifiers(user)
      });
    }

    if (fail.outcome === 'cooldown') {
      const waitLabel = formatCooldownDuration(fail.cooldownMs);
      if (fail.newlyTriggered) {
        await Promise.all([
          audit(req, 'auth.login_failed', 'user', user.id, { username: user.username, cooldownSeconds: fail.remainingSeconds, nextStage: fail.nextStage }),
          createActivityNotification({
            key: 'event:account-cooldown:' + user.id + ':' + failNowMs,
            type: 'account-cooldown',
            productId: user.id,
            title: 'Staff Temporary Lockout',
            message: user.name + ' (' + user.username + ') was temporarily locked out for ' + waitLabel + ' after repeated failed password attempts.',
            link: 'users.html',
            targetRole: 'Admin'
          }).catch(e => { console.error('[notifications] account-cooldown failed:', e.message); return null; })
        ]);
      } else {
        await audit(req, 'auth.login_blocked', 'user', user.id, { username: user.username, reason: 'cooldown', remainingSeconds: fail.remainingSeconds });
      }
      const nextChanceMsg = fail.nextStageTries === 1
        ? 'After the cooldown, you will have 1 final attempt before the account is permanently locked.'
        : 'After the cooldown, you will have ' + fail.nextStageTries + ' more attempts.';
      return res.status(429).json({
        error: 'Too many failed password attempts. Please wait ' + waitLabel + ' before trying again. ' + nextChanceMsg,
        code: 'ACCOUNT_COOLDOWN',
        lockUntil: fail.lockUntil,
        remainingSeconds: fail.remainingSeconds,
        nextStageTries: fail.nextStageTries,
        identifiers: accountIdentifiers(user)
      });
    }

    await audit(req, 'auth.login_failed', 'user', user.id, { username: user.username, attemptsRemaining: fail.attemptsRemaining });
    return res.status(401).json({
      error: 'Incorrect password. ' + fail.attemptsRemaining + ' ' + (fail.attemptsRemaining === 1 ? 'attempt' : 'attempts') + ' remaining before temporary cooldown.',
      code: 'STAFF_WRONG_PASSWORD',
      attemptsRemaining: fail.attemptsRemaining,
      identifiers: accountIdentifiers(user)
    });
  }

  const okNow = new Date();
  let signedUser = user;
  if (user.role === 'Staff') {
    const cleared = await User.findOneAndUpdate(
      {
        id: user.id,
        status: 'Active',
        isLocked: { $ne: true },
        $or: [{ lockUntil: null }, { lockUntil: { $lte: okNow } }]
      },
      {
        $set: {
          lastLoginAt: okNow,
          lockUntil: null,
          failedLoginAttempts: 0,
          lockoutStage: 0,
          lastFailedLoginAt: null
        }
      },
      { new: true }
    ).select('+tokenVersion');
    if (!cleared) {
      const latest = await User.findOne({ id: user.id });
      const st = evaluateStaffLockout(latest, okNow.getTime());
      if (st.state === 'locked') {
        return res.status(423).json({
          error: 'This staff account is locked. Please contact an administrator to unlock it.',
          code: 'ACCOUNT_LOCKED',
          lockedReason: st.lockedReason,
          identifiers: accountIdentifiers(latest || user)
        });
      }
      if (st.state === 'cooldown') {
        return res.status(429).json({
          error: 'Too many failed password attempts. Please wait ' + formatCooldownDuration(st.remainingMs) + ' before trying again.',
          code: 'ACCOUNT_COOLDOWN',
          lockUntil: st.lockUntil,
          remainingSeconds: st.remainingSeconds,
          identifiers: accountIdentifiers(latest || user)
        });
      }
      throw new HttpError(403, 'This account is inactive. Please contact an administrator.');
    }
    signedUser = cleared;
  } else {
    user.lastLoginAt = okNow;
    await user.save();
  }
  req.user = { id: signedUser.id, username: signedUser.username, name: signedUser.name, role: signedUser.role };
  await audit(req, 'auth.login', 'user', signedUser.id, { username: signedUser.username });
  res.json({ token: signToken(signedUser), user: signedUser.toJSON() });
}));

async function verifyGoogleToken({ accessToken, idToken }) {
  if (!accessToken && !idToken) {
    throw bad('Google access token or ID token is required.');
  }
  if (!config.googleClientId) {
    throw new HttpError(503, 'Google sign-in is not configured.');
  }
  if (accessToken) {
    if (typeof accessToken !== 'string') throw bad('Invalid Google access token.');
    let tokenRes;
    try {
      tokenRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`);
    } catch (err) {
      throw new HttpError(502, 'Could not reach Google verification servers.');
    }
    if (!tokenRes.ok) throw new HttpError(401, 'Invalid or expired Google authentication token.');
    const tokenInfo = await tokenRes.json();
    if (tokenInfo.aud !== config.googleClientId && tokenInfo.azp !== config.googleClientId) {
      throw new HttpError(401, 'Google token was issued for a different client ID.');
    }

    let res;
    try {
      res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
    } catch (err) {
      throw new HttpError(502, 'Could not reach Google verification servers.');
    }
    if (!res.ok) throw new HttpError(401, 'Invalid or expired Google authentication token.');
    const info = await res.json();
    if (!info.email) throw new HttpError(400, 'Google account did not provide an email address.');
    if (info.email_verified !== true && info.email_verified !== 'true') {
      throw new HttpError(403, 'Google email address is not verified.');
    }
    return {
      email: String(info.email).trim().toLowerCase(),
      name: info.name || '',
      picture: info.picture || '',
      googleId: info.sub
    };
  }
  if (idToken) {
    if (typeof idToken !== 'string') throw bad('Invalid Google ID token.');
    let res;
    try {
      res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
    } catch (err) {
      throw new HttpError(502, 'Could not reach Google verification servers.');
    }
    if (!res.ok) throw new HttpError(401, 'Invalid or expired Google ID token.');
    const info = await res.json();
    if (info.aud !== config.googleClientId) {
      throw new HttpError(401, 'Google token was issued for a different client ID.');
    }
    if (!info.email) throw new HttpError(400, 'Google account did not provide an email address.');
    if (info.email_verified !== true && info.email_verified !== 'true') {
      throw new HttpError(403, 'Google email address is not verified.');
    }
    return {
      email: String(info.email).trim().toLowerCase(),
      name: info.name || '',
      picture: info.picture || '',
      googleId: info.sub
    };
  }
  throw bad('Google access token or ID token is required.');
}

router.get('/google/config', (req, res) => {
  res.json({ clientId: config.googleClientId || '' });
});

router.post('/google', loginLimiter, wrap(async (req, res) => {
  const { accessToken, idToken } = req.body || {};
  if (!accessToken && !idToken) {
    throw bad('Google access token or ID token is required.');
  }

  const googleUser = await verifyGoogleToken({ accessToken, idToken });
  const email = googleUser.email;
  if (!email) throw bad('Google email could not be determined.');

  const user = await User.findOne({
    $or: [
      { email: email },
      { email: new RegExp('^' + email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i') }
    ]
  }).select('+passwordHash');
  if (!user) {
    await audit(req, 'auth.login_failed', 'user', null, { email, provider: 'google', reason: 'not_found' });
    throw new HttpError(404, `No TeamMotor account found for Google email "${email}". Please set this email in your TeamMotor User Profile first.`);
  }
  if (user.status !== 'Active') {
    await audit(req, 'auth.login_blocked', 'user', user.id, { username: user.username, email, reason: 'inactive', provider: 'google' });
    throw new HttpError(403, 'This account is inactive. Please contact an administrator.');
  }
  if (user.role === 'Staff') {
    const lockState = evaluateStaffLockout(user, Date.now());
    if (lockState.state === 'locked') {
      await audit(req, 'auth.login_blocked', 'user', user.id, { username: user.username, email, reason: 'locked', lockedReason: lockState.lockedReason, provider: 'google' });
      return res.status(423).json({
        error: 'This staff account is locked. Please contact an administrator to unlock it.',
        code: 'ACCOUNT_LOCKED',
        lockedReason: lockState.lockedReason,
        identifiers: accountIdentifiers(user)
      });
    }
    if (lockState.state === 'cooldown') {
      await audit(req, 'auth.login_blocked', 'user', user.id, { username: user.username, email, reason: 'cooldown', remainingSeconds: lockState.remainingSeconds, provider: 'google' });
      return res.status(429).json({
        error: 'This staff account is temporarily locked due to failed login attempts. Please wait ' + formatCooldownDuration(lockState.remainingMs) + ' or contact an administrator to unlock it.',
        code: 'ACCOUNT_COOLDOWN',
        lockUntil: lockState.lockUntil,
        remainingSeconds: lockState.remainingSeconds,
        identifiers: accountIdentifiers(user)
      });
    }
  }

  clearLoginLockout(user);
  user.lastLoginAt = new Date();
  await user.save();

  req.user = { id: user.id, username: user.username, name: user.name, role: user.role };
  await audit(req, 'auth.login', 'user', user.id, { username: user.username, email: user.email, provider: 'google' });
  res.json({ token: signToken(user), user: user.toJSON() });
}));

router.get('/me', authenticate, wrap(async (req, res) => {
  res.json({ user: req.userDoc || (await User.findOne({ id: req.user.id })).toJSON() });
}));

router.post('/logout', authenticate, wrap(async (req, res) => {
  await audit(req, 'auth.logout', 'user', req.user.id, { username: req.user.username });
  res.json({ ok: true });     // JWT is stateless; the client discards it. Password change/deactivation invalidates tokens server-side.
}));

/* ---------- Forgot Password (6-digit Email OTP flow) ---------- */
async function findUserByEmail(rawEmail) {
  const email = String(rawEmail || '').trim().toLowerCase();
  if (!email || !EMAIL_RE.test(email)) throw bad('Please enter a valid email address.');
  const user = await User.findOne({
    $or: [
      { email },
      { email: new RegExp('^' + email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i') }
    ]
  }).select('+passwordHash +tokenVersion +resetOtpHash +resetOtpExpiresAt +resetOtpAttempts +resetOtpVerified');
  return { email, user };
}

router.post('/forgot-password', loginLimiter, wrap(async (req, res) => {
  const { email, user } = await findUserByEmail(req.body && req.body.email);
  if (!user) {
    await audit(req, 'auth.login_failed', 'user', null, { email, action: 'forgot_password', reason: 'email_not_found' });
    throw new HttpError(404, 'No TeamMotor account is registered with that email address.');
  }
  if (user.status !== 'Active') {
    await audit(req, 'auth.login_blocked', 'user', user.id, { username: user.username, email, action: 'forgot_password', reason: 'inactive' });
    throw new HttpError(403, 'This account is inactive. Please contact an administrator.');
  }
  if (user.role === 'Staff') {
    const lockState = evaluateStaffLockout(user, Date.now());
    if (lockState.state === 'locked') {
      await audit(req, 'auth.login_blocked', 'user', user.id, { username: user.username, email, action: 'forgot_password', reason: 'locked' });
      throw new HttpError(423, 'This staff account is locked. Please contact an administrator to unlock it.');
    }
    if (lockState.state === 'cooldown') {
      await audit(req, 'auth.login_blocked', 'user', user.id, { username: user.username, email, action: 'forgot_password', reason: 'cooldown', remainingSeconds: lockState.remainingSeconds });
      throw new HttpError(429, 'This staff account is temporarily locked. Please wait ' + formatCooldownDuration(lockState.remainingMs) + ' or contact an administrator to unlock it.');
    }
  }

  const otp = String(crypto.randomInt(100000, 1000000));
  user.resetOtpHash = hashOtp(otp);
  user.resetOtpExpiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes
  user.resetOtpAttempts = 0;
  user.resetOtpVerified = false;
  await user.save();

  await sendPasswordResetOtpEmail({
    to: user.email,
    name: user.name,
    username: user.username,
    otp
  });

  await audit(req, 'auth.forgot_password_otp_sent', 'user', user.id, { username: user.username, email: user.email });
  res.json({ ok: true, message: 'A 6-digit verification code has been sent to your email.' });
}));

router.post('/verify-otp', loginLimiter, wrap(async (req, res) => {
  const { email, user } = await findUserByEmail(req.body && req.body.email);
  const otp = String((req.body && req.body.otp) || '').trim();
  if (!/^\d{6}$/.test(otp)) throw bad('Please enter a valid 6-digit verification code.');

  if (!user || !user.resetOtpHash || !user.resetOtpExpiresAt) {
    throw bad('Your verification code has expired or was not requested. Please request a new code.');
  }
  if (user.status !== 'Active') {
    throw new HttpError(403, 'This account is inactive. Please contact an administrator.');
  }
  if (user.role === 'Staff') {
    const lockState = evaluateStaffLockout(user, Date.now());
    if (lockState.state === 'locked') {
      throw new HttpError(423, 'This staff account is locked. Please contact an administrator to unlock it.');
    }
    if (lockState.state === 'cooldown') {
      throw new HttpError(429, 'This staff account is temporarily locked. Please wait ' + formatCooldownDuration(lockState.remainingMs) + ' or contact an administrator to unlock it.');
    }
  }
  if (Date.now() > new Date(user.resetOtpExpiresAt).getTime()) {
    user.resetOtpHash = null;
    user.resetOtpExpiresAt = null;
    user.resetOtpAttempts = 0;
    user.resetOtpVerified = false;
    await user.save();
    throw bad('Your verification code has expired. Please request a new 6-digit code.');
  }

  if ((user.resetOtpAttempts || 0) >= 5) {
    user.resetOtpHash = null;
    user.resetOtpExpiresAt = null;
    user.resetOtpAttempts = 0;
    user.resetOtpVerified = false;
    await user.save();
    throw new HttpError(429, 'Too many incorrect attempts. Please request a new 6-digit code.');
  }

  const candidateHash = hashOtp(otp);
  const match = candidateHash.length === user.resetOtpHash.length &&
    crypto.timingSafeEqual(Buffer.from(candidateHash, 'utf8'), Buffer.from(user.resetOtpHash, 'utf8'));

  if (!match) {
    user.resetOtpAttempts = (user.resetOtpAttempts || 0) + 1;
    const remaining = 5 - user.resetOtpAttempts;
    if (remaining <= 0) {
      user.resetOtpHash = null;
      user.resetOtpExpiresAt = null;
      user.resetOtpAttempts = 0;
      user.resetOtpVerified = false;
      await user.save();
      throw new HttpError(429, 'Too many incorrect attempts. Please request a new 6-digit code.');
    }
    await user.save();
    throw bad(`Incorrect 6-digit code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`);
  }

  user.resetOtpVerified = true;
  user.resetOtpExpiresAt = new Date(Date.now() + 10 * 60 * 1000); // give 10 minutes to complete new password step
  await user.save();

  res.json({ ok: true, verified: true, username: user.username, name: user.name });
}));

router.post('/reset-password', loginLimiter, wrap(async (req, res) => {
  const { email, user } = await findUserByEmail(req.body && req.body.email);
  const otp = String((req.body && req.body.otp) || '').trim();
  const newPassword = String((req.body && req.body.newPassword) || '');
  const confirmPassword = String((req.body && req.body.confirmPassword) || '');

  if (!/^\d{6}$/.test(otp)) throw bad('Invalid verification session. Please verify your 6-digit code again.');
  if (!newPassword || !confirmPassword) throw bad('Please enter and confirm your new password.');
  if (newPassword !== confirmPassword) throw bad('Passwords do not match. Please re-enter the exact same password in both fields.');
  if (!PW_RE.test(newPassword)) {
    throw bad('Password must be at least 8 characters and include a letter, a number, and a special character.');
  }

  if (!user || !user.resetOtpHash || !user.resetOtpExpiresAt || !user.resetOtpVerified) {
    throw bad('Your password reset session has expired or was not verified. Please request a new code.');
  }
  if (user.status !== 'Active') {
    throw new HttpError(403, 'This account is inactive. Please contact an administrator.');
  }
  if (user.role === 'Staff') {
    const lockState = evaluateStaffLockout(user, Date.now());
    if (lockState.state === 'locked') {
      throw new HttpError(423, 'This staff account is locked. Please contact an administrator to unlock it.');
    }
    if (lockState.state === 'cooldown') {
      throw new HttpError(429, 'This staff account is temporarily locked. Please wait ' + formatCooldownDuration(lockState.remainingMs) + ' or contact an administrator to unlock it.');
    }
  }
  if (Date.now() > new Date(user.resetOtpExpiresAt).getTime()) {
    user.resetOtpHash = null;
    user.resetOtpExpiresAt = null;
    user.resetOtpAttempts = 0;
    user.resetOtpVerified = false;
    await user.save();
    throw bad('Your verification session has expired. Please request a new 6-digit code.');
  }

  const candidateHash = hashOtp(otp);
  const match = candidateHash.length === user.resetOtpHash.length &&
    crypto.timingSafeEqual(Buffer.from(candidateHash, 'utf8'), Buffer.from(user.resetOtpHash, 'utf8'));
  if (!match) {
    throw bad('Verification code mismatch. Please start the password reset process again.');
  }

  user.passwordHash = await bcrypt.hash(newPassword, 10);
  user.tokenVersion = (user.tokenVersion || 0) + 1;
  user.resetOtpHash = null;
  user.resetOtpExpiresAt = null;
  user.resetOtpAttempts = 0;
  user.resetOtpVerified = false;
  await user.save();

  req.user = { id: user.id, username: user.username, name: user.name, role: user.role };
  await audit(req, 'user.password_change', 'user', user.id, {
    targetUserId: user.id,
    targetUsername: user.username,
    changedBy: 'forgot_password_otp'
  });

  res.json({
    ok: true,
    username: user.username,
    message: 'Password reset successful! You can now log in with your new password.'
  });
}));

router.verifyGoogleToken = verifyGoogleToken;
module.exports = router;
