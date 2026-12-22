// ══════════════════════════════════════════════════════════════════════════
// Responsible Gambling — Royal Flush Poker
// Legally required features for real-money gaming:
//   - Deposit limits (daily, weekly, monthly)
//   - Session time limits
//   - Loss limits
//   - Self-exclusion (temporary or permanent)
//   - Reality checks (periodic reminders)
//   - Cooling-off periods
//
// Storage: PostgreSQL primary (persists across Railway restarts), JSON file
// fallback for local dev (no DATABASE_URL).
// ══════════════════════════════════════════════════════════════════════════
const fs   = require('fs');
const path = require('path');
const db   = require('./db');

const DATA_DIR = process.env.RAILWAY_ENVIRONMENT
  ? path.join('/tmp', 'rfdata')
  : path.join(__dirname, '../../data');
const RG_FILE  = path.join(DATA_DIR, 'rg_limits.json');
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch(_) {}

// ── File fallback helpers ──────────────────────────────────────────────────
function _loadFile() {
  try { return JSON.parse(fs.readFileSync(RG_FILE, 'utf8')); } catch(_) { return {}; }
}
function _saveFile(data) {
  try { fs.writeFileSync(RG_FILE, JSON.stringify(data, null, 2)); }
  catch(e) { console.error('[RG] file save failed:', e.message); }
}

// ── Default limits ─────────────────────────────────────────────────────────
const DEFAULT_LIMITS = {
  depositDaily:   null,
  depositWeekly:  null,
  depositMonthly: null,
  lossDaily:      null,
  sessionMins:    null,
  selfExcluded:   false,
  selfExcludeUntil: null,
  cooloffUntil:   null,
  realityCheckMins: 60,
};

function _defaultRG(userId) {
  return { ...DEFAULT_LIMITS, userId, deposits: [], sessions: [], losses: [] };
}

// ── DB row → RG object ─────────────────────────────────────────────────────
function _rowToRG(row, userId) {
  return {
    userId,
    depositDaily:     row.deposit_daily   != null ? parseFloat(row.deposit_daily)   : null,
    depositWeekly:    row.deposit_weekly  != null ? parseFloat(row.deposit_weekly)  : null,
    depositMonthly:   row.deposit_monthly != null ? parseFloat(row.deposit_monthly) : null,
    lossDaily:        row.loss_daily      != null ? parseFloat(row.loss_daily)      : null,
    sessionMins:      row.session_mins    != null ? parseFloat(row.session_mins)    : null,
    selfExcluded:     !!row.self_excluded,
    selfExcludeUntil: row.self_exclude_until ? parseInt(row.self_exclude_until) : null,
    cooloffUntil:     row.cooloff_until   ? parseInt(row.cooloff_until)         : null,
    realityCheckMins: row.reality_check_mins || 60,
    pendingLimits:    row.pending_limits  || null,
    deposits:         row.deposits        || [],
    sessions:         row.sessions        || [],
    losses:           row.losses          || [],
  };
}

// ── Storage ────────────────────────────────────────────────────────────────
async function getUserRG(userId) {
  if (db.getPool()) {
    try {
      const row = await db.queryOne('SELECT * FROM rg_limits WHERE user_id=$1', [userId]);
      if (row) return _rowToRG(row, userId);
      return _defaultRG(userId);
    } catch(e) {
      console.warn('[RG] DB read failed, using file fallback:', e.message);
    }
  }
  const data = _loadFile();
  if (!data[userId]) data[userId] = _defaultRG(userId);
  return data[userId];
}

async function saveUserRG(userId, rg) {
  if (db.getPool()) {
    try {
      await db.query(`
        INSERT INTO rg_limits
          (user_id, deposit_daily, deposit_weekly, deposit_monthly,
           loss_daily, session_mins, self_excluded, self_exclude_until,
           cooloff_until, reality_check_mins, pending_limits,
           deposits, sessions, losses)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        ON CONFLICT (user_id) DO UPDATE SET
          deposit_daily      = EXCLUDED.deposit_daily,
          deposit_weekly     = EXCLUDED.deposit_weekly,
          deposit_monthly    = EXCLUDED.deposit_monthly,
          loss_daily         = EXCLUDED.loss_daily,
          session_mins       = EXCLUDED.session_mins,
          self_excluded      = EXCLUDED.self_excluded,
          self_exclude_until = EXCLUDED.self_exclude_until,
          cooloff_until      = EXCLUDED.cooloff_until,
          reality_check_mins = EXCLUDED.reality_check_mins,
          pending_limits     = EXCLUDED.pending_limits,
          deposits           = EXCLUDED.deposits,
          sessions           = EXCLUDED.sessions,
          losses             = EXCLUDED.losses
      `, [
        userId,
        rg.depositDaily, rg.depositWeekly, rg.depositMonthly,
        rg.lossDaily, rg.sessionMins,
        !!rg.selfExcluded,
        rg.selfExcludeUntil || null,
        rg.cooloffUntil     || null,
        rg.realityCheckMins || 60,
        JSON.stringify(rg.pendingLimits || null),
        JSON.stringify(rg.deposits  || []),
        JSON.stringify(rg.sessions  || []),
        JSON.stringify(rg.losses    || []),
      ]);
      return;
    } catch(e) {
      console.warn('[RG] DB write failed, using file fallback:', e.message);
    }
  }
  const data = _loadFile();
  data[userId] = rg;
  _saveFile(data);
}

// Limits are read, changed and written back, so run those one at a time per user.
// Otherwise a loss being recorded could overwrite a self-exclusion.
const _tails = new Map();
function _serial(fn) {
  return (userId, ...args) => {
    const run  = (_tails.get(userId) || Promise.resolve()).then(() => fn(userId, ...args));
    const tail = run.catch(() => {});
    _tails.set(userId, tail);
    tail.then(() => { if (_tails.get(userId) === tail) _tails.delete(userId); });
    return run;
  };
}

const DAY = 86400000, WEEK = 7 * DAY, MONTH = 30 * DAY;
const _sumSince = (list, ms) => list.filter(x => Date.now() - x.ts < ms).reduce((a, x) => a + x.amount, 0);

// ── Is this player excluded or cooling off? ────────────────────────────────
async function checkExcluded(userId) {
  const rg  = await getUserRG(userId);
  const now = Date.now();
  if (rg.selfExcluded && !(rg.selfExcludeUntil && now > rg.selfExcludeUntil)) {
    const until = rg.selfExcludeUntil
      ? `until ${new Date(rg.selfExcludeUntil).toLocaleDateString()}`
      : 'permanently';
    return { ok: false, error: `Your account is self-excluded ${until}. Contact support to appeal.` };
  }
  if (rg.cooloffUntil && now < rg.cooloffUntil) {
    const hrs = Math.ceil((rg.cooloffUntil - now) / 3600000);
    return { ok: false, error: `Cooling-off period active — ${hrs} hour(s) remaining.` };
  }
  return { ok: true };
}

// ── May this player put real money in play? (tables and tournaments) ───────
async function checkCanPlay(userId) {
  const excluded = await checkExcluded(userId);
  if (!excluded.ok) return excluded;
  const rg = await applyPendingLimits(userId);
  if (rg.lossDaily !== null && _sumSince(rg.losses, DAY) >= rg.lossDaily)
    return { ok: false, error: `Daily loss limit of $${rg.lossDaily} reached. Come back tomorrow.` };
  return { ok: true };
}

// ── May this player buy chips? ─────────────────────────────────────────────
async function checkDeposit(userId, amount) {
  const excluded = await checkExcluded(userId);
  if (!excluded.ok) return excluded;
  const rg = await applyPendingLimits(userId);
  for (const [limit, ms, name] of [[rg.depositDaily, DAY, 'Daily'], [rg.depositWeekly, WEEK, 'Weekly'], [rg.depositMonthly, MONTH, 'Monthly']]) {
    if (limit !== null && _sumSince(rg.deposits, ms) + amount > limit)
      return { ok: false, error: `This purchase would go over your ${name.toLowerCase()} deposit limit of $${limit}.` };
  }
  return { ok: true };
}

const recordDeposit = _serial(async (userId, amount) => {
  const rg = await getUserRG(userId);
  rg.deposits = [...rg.deposits, { ts: Date.now(), amount }].slice(-1000);
  await saveUserRG(userId, rg);
});

// ── Record a loss ─────────────────────────────────────────────────────────
const recordLoss = _serial(async (userId, amount) => {
  if (!(amount > 0)) return;
  const rg = await getUserRG(userId);
  rg.losses = [...rg.losses, { ts: Date.now(), amount }].slice(-1000);
  await saveUserRG(userId, rg);
});

// ── Session tracking ───────────────────────────────────────────────────────
const activeSessions = {}; // userId → { startTs, tableId }

function startSession(userId, tableId) {
  if (!userId || activeSessions[userId]) return; // a second table doesn't restart the clock
  activeSessions[userId] = { startTs: Date.now(), tableId };
}

const endSession = _serial(async (userId) => {
  const sess = activeSessions[userId];
  if (!sess) return;
  delete activeSessions[userId];
  const dur  = Math.floor((Date.now() - sess.startTs) / 60000);
  const rg   = await getUserRG(userId);
  rg.sessions = [...rg.sessions, { ts: sess.startTs, durationMins: dur }].slice(-500);
  await saveUserRG(userId, rg);
});

async function checkSessionLimitAsync(userId) {
  if (!userId || !activeSessions[userId]) return { ok: true };
  const rg = await getUserRG(userId);
  if (!activeSessions[userId]) return { ok: true };
  const elapsed = Math.floor((Date.now() - activeSessions[userId].startTs) / 60000);
  if (rg.sessionMins && elapsed >= rg.sessionMins) {
    return { ok: false, error: `Session limit reached (${rg.sessionMins} minutes). Take a break!`, elapsed };
  }
  return { ok: true, elapsed, limit: rg.sessionMins };
}

// ── Set limits ─────────────────────────────────────────────────────────────
// Tightening a limit is immediate. Raising or removing one takes 24 hours.
const setLimits = _serial(async (userId, newLimits) => {
  const rg  = await getUserRG(userId);
  const now = Date.now();
  const changes = [];

  const limitFields = ['depositDaily','depositWeekly','depositMonthly','lossDaily','sessionMins'];
  for (const field of limitFields) {
    if (newLimits[field] === undefined) continue;
    const newVal = newLimits[field] === null ? null : Number(newLimits[field]);
    if (newVal !== null && !(Number.isFinite(newVal) && newVal > 0))
      return { ok: false, error: 'Limits must be a number above zero.' };
    const oldVal = rg[field];
    if (oldVal === null || (newVal !== null && newVal <= oldVal)) {
      rg[field] = newVal;
      if (rg.pendingLimits) delete rg.pendingLimits[field]; // a tighter limit cancels a queued increase
      changes.push({ field, value: newVal, effective: 'immediately' });
    } else {
      if (!rg.pendingLimits) rg.pendingLimits = {};
      rg.pendingLimits[field] = { value: newVal, applyAt: now + DAY };
      changes.push({ field, value: newVal, effective: '24 hours' });
    }
  }

  if (newLimits.realityCheckMins !== undefined) {
    rg.realityCheckMins = Math.max(15, parseInt(newLimits.realityCheckMins) || 60);
    changes.push({ field: 'realityCheckMins', value: rg.realityCheckMins, effective: 'immediately' });
  }

  await saveUserRG(userId, rg);
  return { ok: true, changes };
});

// ── Apply pending limit increases ─────────────────────────────────────────
const applyPendingLimits = _serial(async (userId) => {
  const rg  = await getUserRG(userId);
  if (!rg.pendingLimits) return rg;
  const now = Date.now();
  let changed = false;
  for (const [field, pending] of Object.entries(rg.pendingLimits)) {
    if (now >= pending.applyAt) {
      rg[field] = pending.value;
      delete rg.pendingLimits[field];
      changed = true;
    }
  }
  if (Object.keys(rg.pendingLimits).length === 0) delete rg.pendingLimits;
  if (changed) await saveUserRG(userId, rg);
  return rg;
});

// ── Self-exclusion ────────────────────────────────────────────────────────
// Neither of these can be used to shorten one that is already running.
const selfExclude = _serial(async (userId, days) => {
  const safeDays = (Number.isFinite(days) && days > 0) ? Math.floor(days) : null;
  const rg  = await getUserRG(userId);
  const now = Date.now();
  const active    = rg.selfExcluded && !(rg.selfExcludeUntil && now > rg.selfExcludeUntil);
  const permanent = !safeDays || (active && !rg.selfExcludeUntil);
  rg.selfExcluded = true;
  rg.selfExcludeUntil = permanent ? null : Math.max(now + safeDays * DAY, active ? rg.selfExcludeUntil : 0);
  await saveUserRG(userId, rg);
  return { ok: true, permanent, until: rg.selfExcludeUntil };
});

// ── Cooling-off period ────────────────────────────────────────────────────
const setCooloff = _serial(async (userId, hours) => {
  const safeHours = (Number.isFinite(hours) && hours > 0) ? Math.min(hours, 168) : 24;
  const rg = await getUserRG(userId);
  rg.cooloffUntil = Math.max(rg.cooloffUntil || 0, Date.now() + safeHours * 3600000);
  await saveUserRG(userId, rg);
  return { ok: true, until: rg.cooloffUntil };
});

// ── Get user's RG status ──────────────────────────────────────────────────
async function getRGStatus(userId) {
  const rg   = await applyPendingLimits(userId);
  const now  = Date.now();
  const day  = 86400000, week = 604800000, month = 2592000000;
  return {
    limits: {
      depositDaily:     rg.depositDaily,
      depositWeekly:    rg.depositWeekly,
      depositMonthly:   rg.depositMonthly,
      lossDaily:        rg.lossDaily,
      sessionMins:      rg.sessionMins,
      realityCheckMins: rg.realityCheckMins || 60,
    },
    usage: {
      depositedToday:   rg.deposits.filter(d=>now-d.ts<day  ).reduce((a,d)=>a+d.amount,0),
      depositedWeek:    rg.deposits.filter(d=>now-d.ts<week ).reduce((a,d)=>a+d.amount,0),
      depositedMonth:   rg.deposits.filter(d=>now-d.ts<month).reduce((a,d)=>a+d.amount,0),
      lostToday:        rg.losses.filter(l=>now-l.ts<day).reduce((a,l)=>a+l.amount,0),
      sessionMinsToday: rg.sessions.filter(s=>now-s.ts<day).reduce((a,s)=>a+s.durationMins,0),
    },
    status: {
      selfExcluded:     rg.selfExcluded,
      selfExcludeUntil: rg.selfExcludeUntil,
      cooloffUntil:     rg.cooloffUntil,
      pendingLimits:    rg.pendingLimits || null,
    },
  };
}

module.exports = {
  checkExcluded, checkCanPlay, checkDeposit, recordDeposit, recordLoss,
  startSession, endSession, checkSessionLimitAsync, setLimits, selfExclude, setCooloff,
  getRGStatus, getUserRG,
};
