/* ==========================================================================
   lockout.js — Progressive per-account login cooldown & lockout for Staff
   --------------------------------------------------------------------------
   Policy:
     - Applies ONLY to Staff accounts (Admin accounts have unlimited attempts,
       no cooldown, and never auto-lock).
     - Stage 0 (fresh / reset): 4 wrong tries  -> 1-minute cooldown
     - Stage 1 (after 1m):      2 wrong tries  -> 10-minute cooldown
     - Stage 2 (after 10m):     2 wrong tries  -> 1-hour cooldown
     - Stage 3 (after 1h):      1 last try     -> permanently locked until Admin unlocks
     - Inactivity reset: if NOT permanently locked and >= 1 hour elapses after
       the cooldown ends (or after the last failed attempt when no cooldown was
       active), attempts & stage reset back to Stage 0 (4 fresh tries).
     - A successful login or Admin unlock clears all lockout/cooldown fields.
   ========================================================================== */

const STAGE_LIMITS = [4, 2, 2, 1];
const STAGE_COOLDOWNS_MS = [
  1 * 60 * 1000,   // Stage 0 exhausted -> 1 minute
  10 * 60 * 1000,  // Stage 1 exhausted -> 10 minutes
  60 * 60 * 1000,  // Stage 2 exhausted -> 1 hour
  null             // Stage 3 exhausted -> permanent lock until Admin unlocks
];
const RESET_INACTIVITY_MS = 60 * 60 * 1000; // 1 hour

function formatCooldownDuration(ms) {
  const secs = Math.max(1, Math.ceil(ms / 1000));
  if (secs >= 3600) {
    const h = Math.ceil(secs / 3600);
    return h === 1 ? '1 hour' : h + ' hours';
  }
  if (secs >= 60) {
    const m = Math.ceil(secs / 60);
    return m === 1 ? '1 minute' : m + ' minutes';
  }
  return secs === 1 ? '1 second' : secs + ' seconds';
}

function clearLoginLockout(user) {
  if (!user) return;
  user.isLocked = false;
  user.lockedReason = null;
  user.lockedAt = null;
  user.lockUntil = null;
  user.failedLoginAttempts = 0;
  user.lockoutStage = 0;
  user.lastFailedLoginAt = null;
}

function resetCooldownProgress(user) {
  if (!user) return;
  user.lockUntil = null;
  user.failedLoginAttempts = 0;
  user.lockoutStage = 0;
  user.lastFailedLoginAt = null;
}

function evaluateStaffLockout(user, nowMs = Date.now()) {
  if (!user || user.role !== 'Staff') {
    return { state: 'ok', resetNeeded: false, stage: 0, attemptsUsed: 0, attemptsRemaining: Infinity };
  }

  // Permanent lock is NEVER cleared by the 1-hour inactivity reset
  if (user.isLocked) {
    return {
      state: 'locked',
      lockedReason: user.lockedReason || 'manual',
      lockedAt: user.lockedAt ? new Date(user.lockedAt).toISOString() : null,
      resetNeeded: false
    };
  }

  const lockUntilMs = user.lockUntil ? new Date(user.lockUntil).getTime() : 0;
  const lastFailedMs = user.lastFailedLoginAt ? new Date(user.lastFailedLoginAt).getTime() : 0;

  // Currently in an active temporary cooldown
  if (Number.isFinite(lockUntilMs) && lockUntilMs > nowMs) {
    const remainingMs = lockUntilMs - nowMs;
    return {
      state: 'cooldown',
      lockUntil: new Date(lockUntilMs).toISOString(),
      remainingMs,
      remainingSeconds: Math.ceil(remainingMs / 1000),
      stage: Math.min(Math.max(0, Number(user.lockoutStage) || 0), STAGE_LIMITS.length - 1),
      resetNeeded: false
    };
  }

  // 1-hour inactivity reset (measured from the end of any cooldown, or the last failure)
  const refMs = Math.max(Number.isFinite(lastFailedMs) ? lastFailedMs : 0, Number.isFinite(lockUntilMs) ? lockUntilMs : 0);
  const hasProgress = (Number(user.failedLoginAttempts) || 0) > 0 || (Number(user.lockoutStage) || 0) > 0 || Boolean(user.lockUntil);
  if (hasProgress && refMs > 0 && (nowMs - refMs) >= RESET_INACTIVITY_MS) {
    return {
      state: 'ok',
      resetNeeded: true,
      stage: 0,
      attemptsUsed: 0,
      attemptsRemaining: STAGE_LIMITS[0]
    };
  }

  const stage = Math.min(Math.max(0, Number(user.lockoutStage) || 0), STAGE_LIMITS.length - 1);
  const attemptsUsed = Math.max(0, Number(user.failedLoginAttempts) || 0);
  const limit = STAGE_LIMITS[stage];
  return {
    state: 'ok',
    resetNeeded: false,
    stage,
    attemptsUsed,
    attemptsRemaining: Math.max(1, limit - attemptsUsed)
  };
}

function recordStaffLoginFailure(user, nowMs = Date.now()) {
  const status = evaluateStaffLockout(user, nowMs);
  if (status.state === 'locked') {
    return { outcome: 'locked', newlyLocked: false, lockedReason: status.lockedReason };
  }
  if (status.state === 'cooldown') {
    return {
      outcome: 'cooldown',
      newlyTriggered: false,
      cooldownMs: status.remainingMs,
      lockUntil: status.lockUntil,
      remainingSeconds: status.remainingSeconds,
      nextStage: status.stage,
      nextStageTries: STAGE_LIMITS[status.stage]
    };
  }

  if (status.resetNeeded) {
    resetCooldownProgress(user);
  }

  const stage = Math.min(Math.max(0, Number(user.lockoutStage) || 0), STAGE_LIMITS.length - 1);
  const attempts = (Number(user.failedLoginAttempts) || 0) + 1;
  const limit = STAGE_LIMITS[stage];
  user.lastFailedLoginAt = new Date(nowMs);

  if (attempts >= limit) {
    const cooldownMs = STAGE_COOLDOWNS_MS[stage];
    if (cooldownMs === null) {
      user.isLocked = true;
      user.lockedReason = 'auto';
      user.lockedAt = new Date(nowMs);
      user.lockUntil = null;
      user.failedLoginAttempts = attempts;
      user.tokenVersion = (user.tokenVersion || 0) + 1;
      return {
        outcome: 'locked',
        newlyLocked: true,
        lockedReason: 'auto'
      };
    }

    const nextStage = Math.min(stage + 1, STAGE_LIMITS.length - 1);
    user.lockoutStage = nextStage;
    user.failedLoginAttempts = 0;
    user.lockUntil = new Date(nowMs + cooldownMs);
    return {
      outcome: 'cooldown',
      newlyTriggered: true,
      cooldownMs,
      lockUntil: user.lockUntil.toISOString(),
      remainingSeconds: Math.ceil(cooldownMs / 1000),
      nextStage,
      nextStageTries: STAGE_LIMITS[nextStage]
    };
  }

  user.failedLoginAttempts = attempts;
  user.lockUntil = null;
  return {
    outcome: 'failed',
    stage,
    attemptsUsed: attempts,
    attemptsRemaining: limit - attempts
  };
}

/* Atomic conditional 1-hour inactivity reset (only resets unlocked Staff whose last failure & cooldown
   both ended >= 1 hour ago, so a concurrent failed attempt can never be wiped). */
async function maybeResetStaffLockoutAtomic(UserModel, userId, nowMs = Date.now()) {
  const cutoff = new Date(nowMs - RESET_INACTIVITY_MS);
  await UserModel.updateOne(
    {
      id: userId,
      role: 'Staff',
      isLocked: { $ne: true },
      $and: [
        { $or: [{ lockUntil: null }, { lockUntil: { $lte: cutoff } }] },
        { $or: [{ lastFailedLoginAt: null }, { lastFailedLoginAt: { $lte: cutoff } }] },
        { $or: [{ failedLoginAttempts: { $gt: 0 } }, { lockoutStage: { $gt: 0 } }, { lockUntil: { $ne: null } }] }
      ]
    },
    { $set: { failedLoginAttempts: 0, lockoutStage: 0, lockUntil: null, lastFailedLoginAt: null } }
  );
}

/* Atomic per-document failed-login handler: eliminates concurrent burst races on Staff accounts and
   ensures only one winning request triggers each cooldown/lockout transition & notification. */
async function recordStaffLoginFailureAtomic(UserModel, userId, nowMs = Date.now()) {
  await maybeResetStaffLockoutAtomic(UserModel, userId, nowMs);

  const nowDate = new Date(nowMs);
  const incDoc = await UserModel.findOneAndUpdate(
    {
      id: userId,
      role: 'Staff',
      isLocked: { $ne: true },
      $or: [{ lockUntil: null }, { lockUntil: { $lte: nowDate } }]
    },
    {
      $inc: { failedLoginAttempts: 1 },
      $set: { lastFailedLoginAt: nowDate }
    },
    { new: true }
  );

  if (!incDoc) {
    const latest = await UserModel.findOne({ id: userId });
    const st = evaluateStaffLockout(latest, nowMs);
    if (st.state === 'locked') {
      return { outcome: 'locked', newlyLocked: false, lockedReason: st.lockedReason };
    }
    if (st.state === 'cooldown') {
      return {
        outcome: 'cooldown',
        newlyTriggered: false,
        cooldownMs: st.remainingMs,
        lockUntil: st.lockUntil,
        remainingSeconds: st.remainingSeconds,
        nextStage: st.stage,
        nextStageTries: STAGE_LIMITS[st.stage]
      };
    }
    return { outcome: 'failed', stage: 0, attemptsUsed: 1, attemptsRemaining: STAGE_LIMITS[0] - 1 };
  }

  const stage = Math.min(Math.max(0, Number(incDoc.lockoutStage) || 0), STAGE_LIMITS.length - 1);
  const attempts = Math.max(1, Number(incDoc.failedLoginAttempts) || 1);
  const limit = STAGE_LIMITS[stage];

  if (attempts < limit) {
    return {
      outcome: 'failed',
      stage,
      attemptsUsed: attempts,
      attemptsRemaining: limit - attempts
    };
  }

  const cooldownMs = STAGE_COOLDOWNS_MS[stage];
  if (cooldownMs === null) {
    const lockedDoc = await UserModel.findOneAndUpdate(
      {
        id: userId,
        role: 'Staff',
        isLocked: { $ne: true },
        lockoutStage: stage,
        $or: [{ lockUntil: null }, { lockUntil: { $lte: nowDate } }]
      },
      {
        $set: { isLocked: true, lockedReason: 'auto', lockedAt: nowDate, lockUntil: null },
        $inc: { tokenVersion: 1 }
      },
      { new: true }
    );
    if (lockedDoc) {
      return { outcome: 'locked', newlyLocked: true, lockedReason: 'auto' };
    }
    const latest = await UserModel.findOne({ id: userId });
    const st = evaluateStaffLockout(latest, nowMs);
    return { outcome: 'locked', newlyLocked: false, lockedReason: st.lockedReason || 'auto' };
  }

  const nextStage = Math.min(stage + 1, STAGE_LIMITS.length - 1);
  const nextLockUntil = new Date(nowMs + cooldownMs);
  const cooledDoc = await UserModel.findOneAndUpdate(
    {
      id: userId,
      role: 'Staff',
      isLocked: { $ne: true },
      lockoutStage: stage,
      $or: [{ lockUntil: null }, { lockUntil: { $lte: nowDate } }]
    },
    {
      $set: { lockoutStage: nextStage, failedLoginAttempts: 0, lockUntil: nextLockUntil }
    },
    { new: true }
  );

  if (cooledDoc) {
    return {
      outcome: 'cooldown',
      newlyTriggered: true,
      cooldownMs,
      lockUntil: nextLockUntil.toISOString(),
      remainingSeconds: Math.ceil(cooldownMs / 1000),
      nextStage,
      nextStageTries: STAGE_LIMITS[nextStage]
    };
  }

  const latest = await UserModel.findOne({ id: userId });
  const st = evaluateStaffLockout(latest, nowMs);
  if (st.state === 'locked') {
    return { outcome: 'locked', newlyLocked: false, lockedReason: st.lockedReason };
  }
  return {
    outcome: 'cooldown',
    newlyTriggered: false,
    cooldownMs: st.remainingMs || cooldownMs,
    lockUntil: st.lockUntil || nextLockUntil.toISOString(),
    remainingSeconds: st.remainingSeconds || Math.ceil(cooldownMs / 1000),
    nextStage: st.stage != null ? st.stage : nextStage,
    nextStageTries: STAGE_LIMITS[st.stage != null ? st.stage : nextStage]
  };
}

module.exports = {
  STAGE_LIMITS,
  STAGE_COOLDOWNS_MS,
  RESET_INACTIVITY_MS,
  formatCooldownDuration,
  clearLoginLockout,
  resetCooldownProgress,
  evaluateStaffLockout,
  recordStaffLoginFailure,
  maybeResetStaffLockoutAtomic,
  recordStaffLoginFailureAtomic
};
