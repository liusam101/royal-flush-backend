// ══════════════════════════════════════════════════════════════════════════
// Social Features — Friends, Sessions, Avatars
// ══════════════════════════════════════════════════════════════════════════
const fs   = require('fs');
const path = require('path');

// Use /tmp on Railway (ephemeral but writable), local data dir otherwise
const DATA_DIR = process.env.RAILWAY_ENVIRONMENT
  ? path.join('/tmp', 'rfdata')
  : path.join(__dirname, '../../data');
const SOCIAL_FILE = path.join(DATA_DIR, 'social.json');
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch(_) {}

// One record per user: { friends: [id], sessions: [...], avatar }.
// Stored in Postgres; the JSON file is for local development only.
const db = require('./db');
const _empty = () => ({ friends: [], sessions: [], avatar: null });
function _readFile() { try { return JSON.parse(fs.readFileSync(SOCIAL_FILE, 'utf8')); } catch(_) { return {}; } }

async function _load(userId) {
  if (!db.getPool()) return { ..._empty(), ...(_readFile()[userId] || {}) };
  return (await db.queryOne('SELECT friends, sessions, avatar FROM social_data WHERE user_id=$1', [userId])) || _empty();
}
// Change one or two users' records without losing simultaneous changes.
async function _update(userIds, fn) {
  if (!db.getPool()) {
    const all = _readFile();
    const recs = userIds.map(id => (all[id] = { ..._empty(), ...(all[id] || {}) }));
    const result = fn(...recs);
    fs.writeFileSync(SOCIAL_FILE, JSON.stringify(all, null, 2));
    return result;
  }
  return db.withTransaction(async (client) => {
    const recs = {};
    for (const id of [...userIds].sort()) { // fixed order, so two updates can't deadlock
      await client.query('INSERT INTO social_data (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
      recs[id] = (await client.query('SELECT friends, sessions, avatar FROM social_data WHERE user_id=$1 FOR UPDATE', [id])).rows[0];
    }
    const result = fn(...userIds.map(id => recs[id]));
    for (const id of userIds)
      await client.query('UPDATE social_data SET friends=$2, sessions=$3, avatar=$4 WHERE user_id=$1',
        [id, JSON.stringify(recs[id].friends), JSON.stringify(recs[id].sessions), recs[id].avatar]);
    return result;
  });
}

// ── SESSIONS ─────────────────────────────────────────────────────────────
async function startUserSession(userId, sessionData = {}) {
  // sessionData: { table, stake, buyIn }
  const session = {
    id: 's' + Date.now(),
    table: String(sessionData.table || 'Unknown').slice(0, 60),
    stake: String(sessionData.stake || '').slice(0, 60),
    buyIn: Number(sessionData.buyIn) || 0,
    startTime: Date.now(),
    endTime: null,
    handsPlayed: 0,
    netResult: 0,
    status: 'active',
  };
  await _update([userId], me => { me.sessions = [session, ...me.sessions].slice(0, 100); });
  return session.id;
}

async function endUserSession(userId, sessionId, result = {}) {
  // result: { handsPlayed, netResult, cashOut }
  await _update([userId], me => {
    const session = me.sessions.find(s => s.id === sessionId);
    if (!session) return;
    session.endTime     = Date.now();
    session.durationMs  = session.endTime - session.startTime;
    session.handsPlayed = Number(result.handsPlayed) || 0;
    session.netResult   = Number(result.netResult)   || 0;
    session.cashOut     = Number(result.cashOut)     || 0;
    session.status      = 'completed';
  });
}

async function getUserSessions(userId, limit = 20) {
  return (await _load(userId)).sessions.slice(0, limit);
}

// ── FRIENDS ────────────────────────────────────────────────────────────────
async function addFriend(userId, friendId) {
  if (userId === friendId) return { ok: false, error: "Can't add yourself" };
  return _update([userId, friendId], (me, them) => {
    if (me.friends.includes(friendId)) return { ok: false, error: 'Already friends' };
    me.friends.push(friendId);
    if (!them.friends.includes(userId)) them.friends.push(userId); // mutual
    return { ok: true };
  });
}

async function removeFriend(userId, friendId) {
  if (typeof friendId !== 'string' || friendId === userId) return { ok: false };
  return _update([userId, friendId], (me, them) => {
    me.friends   = me.friends.filter(id => id !== friendId);
    them.friends = them.friends.filter(id => id !== userId);
    return { ok: true };
  });
}

async function getFriends(userId) {
  return (await _load(userId)).friends;
}

// ── AVATARS ────────────────────────────────────────────────────────────────
// Stored as base64 data URLs.
const MAX_AVATAR_SIZE = 60000; // ~60KB base64

async function saveAvatar(userId, dataUrl) {
  // Strict format: this string ends up inside other players' pages.
  if (typeof dataUrl !== 'string' || !/^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/]+=*$/i.test(dataUrl))
    return { ok: false, error: 'Please upload a PNG, JPG, WebP or GIF image.' };
  if (dataUrl.length > MAX_AVATAR_SIZE) return { ok: false, error: 'Image too large (max ~40KB)' };
  await _update([userId], me => { me.avatar = dataUrl; });
  return { ok: true };
}

async function getAvatar(userId) {
  return (await _load(userId)).avatar || null;
}

async function getAvatars(userIds) {
  const out = {};
  if (db.getPool()) {
    const rows = await db.query('SELECT user_id, avatar FROM social_data WHERE user_id = ANY($1) AND avatar IS NOT NULL', [userIds.map(String)]);
    rows.forEach(r => { out[r.user_id] = r.avatar; });
  } else {
    const all = _readFile();
    userIds.forEach(id => { if (all[id]?.avatar) out[id] = all[id].avatar; });
  }
  return out;
}

module.exports = {
  startUserSession, endUserSession, getUserSessions,
  addFriend, removeFriend, getFriends,
  saveAvatar, getAvatar, getAvatars,
};
