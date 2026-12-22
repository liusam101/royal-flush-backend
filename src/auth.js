// ══════════════════════════════════════════════════════════════════════════
// Auth System — Royal Flush Poker
// PostgreSQL-backed with JSON file fallback for local dev
// ══════════════════════════════════════════════════════════════════════════
const bcrypt = require('bcryptjs');
const jwt    = require('jsonwebtoken');
const crypto = require('crypto');
const fs     = require('fs');
const path   = require('path');

const { JWT_SECRET, isProd } = require('./config');
const JWT_EXPIRY  = '30d';
const SALT_ROUNDS = 12;

// ── Detect which backend to use ────────────────────────────────────────────
let db = null;
let useDB = false;

async function initAuth() {
  if (process.env.DATABASE_URL) {
    db = require('./db');
    useDB = await db.initDB();
  }
  // Never fall back to throwaway files in production: accounts made there would
  // vanish. Exit so the host restarts us and we try the database again.
  if (!useDB && isProd) {
    console.error('[FATAL] No working database in production. Exiting.');
    process.exit(1);
  }
  if (!useDB) console.log('[Auth] Using JSON file store (no DATABASE_URL)');
  else        console.log('[Auth] Using PostgreSQL');
}

// ── JSON fallback (local dev) ──────────────────────────────────────────────
const DATA_DIR   = process.env.RAILWAY_ENVIRONMENT
  ? path.join('/tmp', 'rfdata')
  : path.join(__dirname, '../../data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch(_) {}

function loadUsers() {
  try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch(_) { return {}; }
}
function saveUsers(u) {
  try { fs.writeFileSync(USERS_FILE, JSON.stringify(u, null, 2)); }
  catch(e) { console.error('[Auth] saveUsers failed:', e.message); }
}

// ── Shared helpers ─────────────────────────────────────────────────────────
function safeUser(u) {
  return {
    id:            u.id,
    username:      u.username,
    email:         u.email,
    chips:         parseFloat(u.chips != null ? u.chips : (u.chips_royal != null ? u.chips_royal : 10)),
    goldChips:     u.gold_chips != null ? parseInt(u.gold_chips) : (u.goldChips != null ? parseInt(u.goldChips) : 250000),
    createdAt:     parseInt(u.created_at || u.createdAt || Date.now()),
    lastLogin:     parseInt(u.last_login || u.lastLogin || Date.now()),
    banned:        !!u.banned,
    emailVerified: !!(u.email_verified || u.emailVerified),
    stats: {
      handsPlayed:   parseInt(u.hands_played   || u.handsPlayed   || 0),
      handsWon:      parseInt(u.hands_won      || u.handsWon      || 0),
      totalWon:      parseFloat(u.total_won    || u.totalWon      || 0),
      totalLost:     parseFloat(u.total_lost   || u.totalLost     || 0),
      vpip:          u.vpip_total > 0 ? parseFloat((u.vpip_count/u.vpip_total*100).toFixed(1)) :
                     u.vpipTotal  > 0 ? parseFloat((u.vpipCount /u.vpipTotal *100).toFixed(1)) : 0,
      pfr:           u.pfr_total  > 0 ? parseFloat((u.pfr_count /u.pfr_total *100).toFixed(1)) :
                     u.pfrTotal   > 0 ? parseFloat((u.pfrCount  /u.pfrTotal  *100).toFixed(1)) : 0,
      showdownWinRate: u.showdown_total > 0 ? parseFloat((u.showdown_wins/u.showdown_total*100).toFixed(1)) :
                       u.showdownTotal  > 0 ? parseFloat((u.showdownWins/u.showdownTotal *100).toFixed(1)) : 0,
      showdownWins:  parseInt(u.showdown_wins  || u.showdownWins  || 0),
      showdownTotal: parseInt(u.showdown_total || u.showdownTotal || 0),
      mttPlayed:      parseInt(u.mtt_played       || 0),
      mttItmCount:    parseInt(u.mtt_itm_count    || 0),
      mttBiggestCash: parseFloat(u.mtt_biggest_cash || 0),
      mttBestFinish:  u.mtt_best_finish != null ? parseInt(u.mtt_best_finish) : null,
      mttTotalWon:    parseFloat(u.mtt_total_won    || 0),
      mttTotalBought: parseFloat(u.mtt_total_bought || 0),
      mttWins:        parseInt(u.mtt_wins || 0),
    }
  };
}

function makeToken(id, username, version = 0) {
  return jwt.sign({ id, username, v: version }, JWT_SECRET, { expiresIn: JWT_EXPIRY });
}

function validate({ username, email, password }) {
  if ([username, email, password].some(v => v != null && typeof v !== 'string'))
    return 'Please fill in every field.';
  if (!username || username.length < 3)
    return 'Username must be at least 3 characters.';
  if (username.length > 20)
    return 'Username must be 20 characters or fewer.';
  if (!/^[a-zA-Z0-9_\-.]+$/.test(username))
    return 'Username may only contain letters, numbers, underscores, hyphens, and periods.';
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    return 'Please enter a valid email address.';
  if (!password || password.length < 8)
    return 'Password must be at least 8 characters.';
  return null;
}

// ══════════════════════════════════════════════════════════════════════════
// REGISTER
// ══════════════════════════════════════════════════════════════════════════
async function register({ username, email, password }) {
  const err = validate({ username, email, password });
  if (err) return { ok: false, error: err };

  const hash = await bcrypt.hash(password, SALT_ROUNDS);
  const id   = crypto.randomBytes(16).toString('hex');
  const now  = Date.now();

  if (useDB) {
    // Check duplicates
    const existing = await db.queryOne(
      'SELECT id FROM users WHERE LOWER(username)=LOWER($1) OR LOWER(email)=LOWER($2)',
      [username, email]
    );
    if (existing) {
      // Find which one
      const byName = await db.queryOne('SELECT id FROM users WHERE LOWER(username)=LOWER($1)', [username]);
      return { ok: false, error: byName ? 'Username already taken.' : 'Email already registered.' };
    }
    const row = await db.queryOne(
      `INSERT INTO users (id,username,email,password_hash,chips,gold_chips,created_at,last_login,banned,
        email_verified,hands_played,hands_won,total_won,total_lost,vpip_count,vpip_total,pfr_count,pfr_total,showdown_wins,showdown_total)
       VALUES ($1,$2,$3,$4,10.00,250000,$5,$5,false,false,0,0,0,0,0,0,0,0,0,0) RETURNING *`,
      [id, username, email.toLowerCase(), hash, now]
    );
    const token = makeToken(row.id, row.username);
    return { ok: true, token, user: safeUser(row) };
  } else {
    const users = loadUsers();
    if (Object.values(users).find(u=>u.username.toLowerCase()===username.toLowerCase()))
      return { ok: false, error: 'Username already taken.' };
    if (Object.values(users).find(u=>u.email===email.toLowerCase()))
      return { ok: false, error: 'Email already registered.' };
    users[id] = { id, username, email: email.toLowerCase(), passwordHash: hash,
                  chips: 10, goldChips: 250000, createdAt: now, lastLogin: now, banned: false,
                  emailVerified: false, handsPlayed: 0, handsWon: 0,
                  totalWon: 0, totalLost: 0, vpipCount: 0, vpipTotal: 0,
                  pfrCount: 0, pfrTotal: 0, showdownWins: 0, showdownTotal: 0 };
    saveUsers(users);
    return { ok: true, token: makeToken(id, username), user: safeUser(users[id]) };
  }
}

// ══════════════════════════════════════════════════════════════════════════
// LOGIN
// ══════════════════════════════════════════════════════════════════════════
async function login({ email, password }) {
  if (!email || !password || typeof email !== 'string' || typeof password !== 'string') return { ok: false, error: 'Please enter your email and password.' };

  let user;
  if (useDB) {
    user = await db.queryOne('SELECT * FROM users WHERE LOWER(email)=LOWER($1)', [email]);
  } else {
    const users = loadUsers();
    user = Object.values(users).find(u => u.email === email.toLowerCase());
  }

  if (!user) return { ok: false, error: 'Invalid email or password.' };
  if (user.banned) return { ok: false, error: 'This account has been suspended.' };

  const hash = user.password_hash || user.passwordHash;
  const match = await bcrypt.compare(password, hash);
  if (!match) return { ok: false, error: 'Invalid email or password.' };

  // Update last login
  if (useDB) {
    await db.query('UPDATE users SET last_login=$1 WHERE id=$2', [Date.now(), user.id]);
  } else {
    const users = loadUsers();
    users[user.id].lastLogin = Date.now();
    saveUsers(users);
  }

  return { ok: true, token: makeToken(user.id, user.username, user.token_version || 0), user: safeUser(user) };
}

// ══════════════════════════════════════════════════════════════════════════
// VERIFY TOKEN
// ══════════════════════════════════════════════════════════════════════════
async function verifyTokenAsync(token) {
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    let user;
    if (useDB) {
      user = await db.queryOne('SELECT * FROM users WHERE id=$1 AND banned=false', [decoded.id]);
    } else {
      const users = loadUsers();
      const u = users[decoded.id];
      user = u && !u.banned ? u : null;
    }
    if (!user || (decoded.v || 0) !== (user.token_version || 0)) return null;
    return safeUser(user);
  } catch(_) { return null; }
}

function verifyToken(token) {
  // Sync version for non-async contexts (uses local store only)
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (useDB) return decoded; // partial — caller should use verifyTokenAsync
    const users = loadUsers();
    const u = users[decoded.id];
    return u && !u.banned ? safeUser(u) : null;
  } catch(_) { return null; }
}

// ══════════════════════════════════════════════════════════════════════════
// CHIP UPDATES
// ══════════════════════════════════════════════════════════════════════════
async function updateChips(userId, deltaRoyal, deltaGold, client = null) {
  deltaGold = Math.trunc(deltaGold || 0); // gold_chips is BIGINT — fractions make the query fail
  if (useDB) {
    const run = client
      ? (sql, params) => client.query(sql, params)
      : (sql, params) => db.query(sql, params);
    if (deltaRoyal) await run(
      'UPDATE users SET chips = GREATEST(0, chips + $1) WHERE id=$2', [deltaRoyal, userId]);
    if (deltaGold) await run(
      'UPDATE users SET gold_chips = GREATEST(0, gold_chips + $1) WHERE id=$2', [deltaGold, userId]);
  } else {
    const users = loadUsers();
    if (!users[userId]) return false;
    if (deltaRoyal) users[userId].chips     = Math.max(0, (users[userId].chips     || 0) + deltaRoyal);
    if (deltaGold)  users[userId].goldChips = Math.max(0, (users[userId].goldChips || 0) + deltaGold);
    saveUsers(users);
  }
  return true;
}

// Take `amount` only if the balance still covers it on top of `reserved`
// (money already sitting on cash tables). Returns false, changing nothing, if not.
async function debitChips(userId, amount, currency, reserved = 0, client = null) {
  if (!(amount > 0)) throw new Error('Debit amount must be positive');
  if (useDB) {
    const col = currency === 'gold' ? 'gold_chips' : 'chips';
    const sql = `UPDATE users SET ${col} = ${col} - $1::numeric
                 WHERE id=$2 AND ${col} >= $1::numeric + $3::numeric RETURNING id`;
    const params = [amount, userId, reserved];
    const rows = client ? (await client.query(sql, params)).rows : await db.query(sql, params);
    return rows.length === 1;
  }
  const users = loadUsers();
  const u = users[userId];
  const field = currency === 'gold' ? 'goldChips' : 'chips';
  if (!u || (u[field] || 0) + 1e-9 < amount + reserved) return false;
  u[field] -= amount;
  saveUsers(users);
  return true;
}

// ══════════════════════════════════════════════════════════════════════════
// ADMIN
// ══════════════════════════════════════════════════════════════════════════
async function getUser(id) {
  if (useDB) {
    const u = await db.queryOne('SELECT * FROM users WHERE id=$1', [id]);
    return u ? safeUser(u) : null;
  }
  const users = loadUsers();
  return users[id] ? safeUser(users[id]) : null;
}

async function unbanUsername(username) {
  if (useDB) await db.query('UPDATE users SET banned=false WHERE LOWER(username)=LOWER($1)', [username]);
}

async function banUser(userId) {
  if (useDB) {
    await db.query('UPDATE users SET banned=true WHERE id=$1', [userId]);
  } else {
    const users = loadUsers();
    if (!users[userId]) return false;
    users[userId].banned = true;
    saveUsers(users);
  }
  return true;
}

async function getAllUsers() {
  if (useDB) {
    const rows = await db.query('SELECT * FROM users ORDER BY created_at DESC LIMIT 1000');
    return rows.map(safeUser);
  }
  return Object.values(loadUsers()).map(safeUser);
}

// ── Email verification ────────────────────────────────────────────────────
async function verifyEmail(userId) {
  if (useDB) {
    await db.query('UPDATE users SET email_verified=true WHERE id=$1', [userId]);
  } else {
    const users = loadUsers();
    if (users[userId]) { users[userId].emailVerified = true; saveUsers(users); }
  }
}

async function setOTP(userId, code) {
  const expires = Date.now() + 10 * 60 * 1000;
  if (useDB) {
    await db.query('UPDATE users SET otp_code=$1, otp_expires=$2 WHERE id=$3', [code, expires, userId]);
  } else {
    const users = loadUsers();
    const u = users[userId];
    if (u) { u.otp_code = code; u.otp_expires = expires; saveUsers(users); }
  }
}

// Timing-safe OTP comparison — prevents timing-based brute-force analysis
function otpMatch(stored, provided) {
  if (!stored || !provided) return false;
  const a = Buffer.from(String(stored));
  const b = Buffer.from(String(provided));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function verifyOTP(userId, code) {
  if (useDB) {
    const row = await db.queryOne('SELECT otp_code, otp_expires, email_verified FROM users WHERE id=$1', [userId]);
    if (!row) return { ok: false, error: 'Account not found.' };
    if (row.email_verified) return { ok: true, alreadyVerified: true };
    if (!otpMatch(row.otp_code, code)) return { ok: false, error: 'Incorrect code.' };
    if (Date.now() > parseInt(row.otp_expires)) return { ok: false, error: 'Code expired. Request a new one.' };
    await db.query('UPDATE users SET email_verified=true, otp_code=NULL, otp_expires=NULL WHERE id=$1', [userId]);
    return { ok: true };
  } else {
    const users = loadUsers();
    const u = users[userId];
    if (!u) return { ok: false, error: 'Account not found.' };
    if (u.emailVerified) return { ok: true, alreadyVerified: true };
    if (!otpMatch(u.otp_code, code)) return { ok: false, error: 'Incorrect code.' };
    if (Date.now() > u.otp_expires) return { ok: false, error: 'Code expired. Request a new one.' };
    u.emailVerified = true; u.otp_code = null; u.otp_expires = null;
    saveUsers(users);
    return { ok: true };
  }
}

// ── Password reset ────────────────────────────────────────────────────────
async function resetPassword(userId, newPassword) {
  if (typeof newPassword !== 'string' || newPassword.length < 8) return { ok: false, error: 'Password must be at least 8 characters.' };
  const hash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  if (useDB) {
    await db.query('UPDATE users SET password_hash=$1, token_version=token_version+1 WHERE id=$2', [hash, userId]);
  } else {
    const users = loadUsers();
    if (users[userId]) { users[userId].passwordHash = hash; saveUsers(users); }
  }
  return { ok: true };
}

// ── Stats update ──────────────────────────────────────────────────────────
async function updateStats(userId, stats) {
  // stats: { handPlayed, won, amountWon, amountLost, vpip, pfr, showdownWin, showdownPlayed }
  if (useDB) {
    await db.query(`UPDATE users SET
      hands_played   = hands_played   + $1,
      hands_won      = hands_won      + $2,
      total_won      = total_won      + $3,
      total_lost     = total_lost     + $4,
      vpip_count     = vpip_count     + $5,
      vpip_total     = vpip_total     + $6,
      pfr_count      = pfr_count      + $7,
      pfr_total      = pfr_total      + $8,
      showdown_wins  = showdown_wins  + $9,
      showdown_total = showdown_total + $10
      WHERE id=$11`,
      [stats.handPlayed||0, stats.won||0, stats.amountWon||0, stats.amountLost||0,
       stats.vpip||0, stats.handPlayed||0, stats.pfr||0, stats.handPlayed||0,
       stats.showdownWin||0, stats.showdownPlayed||0, userId]);
  } else {
    const users = loadUsers();
    const u = users[userId];
    if (u) {
      u.handsPlayed   = (u.handsPlayed  ||0) + (stats.handPlayed||0);
      u.handsWon      = (u.handsWon     ||0) + (stats.won||0);
      u.totalWon      = (u.totalWon     ||0) + (stats.amountWon||0);
      u.totalLost     = (u.totalLost    ||0) + (stats.amountLost||0);
      u.vpipCount     = (u.vpipCount    ||0) + (stats.vpip||0);
      u.vpipTotal     = (u.vpipTotal    ||0) + (stats.handPlayed||0);
      u.pfrCount      = (u.pfrCount     ||0) + (stats.pfr||0);
      u.pfrTotal      = (u.pfrTotal     ||0) + (stats.handPlayed||0);
      u.showdownWins  = (u.showdownWins ||0) + (stats.showdownWin||0);
      u.showdownTotal = (u.showdownTotal||0) + (stats.showdownPlayed||0);
      saveUsers(users);
    }
  }
}

async function authMiddleware(req, res, next) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer '))
    return res.status(401).json({ error: 'No token provided' });
  const user = await verifyTokenAsync(header.slice(7));
  if (!user) return res.status(401).json({ error: 'Invalid or expired token' });
  req.user = user;
  next();
}

module.exports = {
  initAuth, register, login, verifyToken, verifyTokenAsync,
  getUser, updateChips, debitChips, banUser, unbanUsername, getAllUsers, authMiddleware,
  verifyEmail, setOTP, verifyOTP, resetPassword, updateStats, JWT_SECRET
};
