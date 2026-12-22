// ══════════════════════════════════════════════════════════════════
// Admin Routes — protected API for platform management
// ══════════════════════════════════════════════════════════════════
const express = require('express');
const router  = express.Router();
const { tableManager }       = require('./tableManager');
const { tournamentEngine }   = require('./tournamentEngine');
const { antiCheat }          = require('./antiCheat');
const db                     = require('./db');
const { unbanUsername }      = require('./auth');

const { ADMIN_SECRET } = require('./config');

// ── Auth middleware ──────────────────────────────────────────────
function auth(req, res, next) {
  const key = req.headers['x-admin-key'] || req.query.key;
  if (key !== ADMIN_SECRET) return res.status(401).json({ error:'Unauthorized' });
  next();
}

// ── Dashboard ────────────────────────────────────────────────────
router.get('/dashboard', auth, (req, res) => {
  const tables  = tableManager.getTableList();
  const tourns  = tournamentEngine.getAll().map(t=>tournamentEngine.getState(t.id));
  const totalPlayers = tables.reduce((a,t)=>a+t.players,0);
  const activeTourns = tourns.filter(t=>t.status==='running').length;
  res.json({
    tables,
    totalPlayers,
    tournaments: tourns,
    activeTournaments: activeTourns,
    serverTime: Date.now(),
  });
});

// ── Tables ───────────────────────────────────────────────────────
router.get('/tables', auth, (req, res) => {
  res.json(tableManager.getTableList().map(t=>({
    ...t, state: tableManager.getTableState(t.id)
  })));
});

router.post('/tables/:tableId/kick', auth, async (req, res) => {
  const { socketId } = req.body;
  if (!socketId) return res.status(400).json({ error:'socketId required' });
  await req.ejectSocket(socketId, req.params.tableId); // settles their chips
  req.io?.to(socketId).emit('kicked', { reason:'Removed by admin' });
  res.json({ ok:true });
});

// ── Tournaments ──────────────────────────────────────────────────
router.get('/tournaments', auth, (req, res) => {
  res.json(tournamentEngine.getAll().map(t=>tournamentEngine.getState(t.id)));
});

router.post('/tournaments', auth, (req, res) => {
  const { name, buyIn, startingStack, blindMins, maxPlayers, guarantee } = req.body;
  if (!name || !buyIn) return res.status(400).json({ error:'name and buyIn required' });
  const t = tournamentEngine.createTournament({ name, buyIn:Number(buyIn), startingStack:Number(startingStack)||5000, blindMins:Number(blindMins)||10, maxPlayers:Number(maxPlayers)||100, guarantee:Number(guarantee)||0 });
  res.json({ ok:true, tournament: tournamentEngine.getState(t.id) });
});

router.post('/tournaments/:id/start', auth, async (req, res) => {
  const result = await req.tourn.start(req.params.id); // creates the tables and seats everyone
  res.status(result.ok ? 200 : 400).json(result);
});

router.post('/tournaments/:id/pause', auth, (req, res) => {
  tournamentEngine.pause(req.params.id);
  req.io?.emit('tournPaused', { id:req.params.id });
  res.json({ ok:true });
});

router.post('/tournaments/:id/resume', auth, (req, res) => {
  req.tourn.resume(req.params.id);
  req.io?.emit('tournResumed', { id:req.params.id });
  res.json({ ok:true });
});

// Cancelling refunds everyone still owed something. Deleting cancels first.
router.post('/tournaments/:id/cancel', auth, async (req, res) => {
  const result = await req.tourn.cancel(req.params.id);
  res.status(result.ok ? 200 : 400).json(result);
});

router.delete('/tournaments/:id', auth, async (req, res) => {
  const t = tournamentEngine.get(req.params.id);
  if (t && t.status !== 'finished' && t.status !== 'cancelled') {
    const result = await req.tourn.cancel(req.params.id);
    if (!result.ok) return res.status(500).json(result);
  }
  tournamentEngine.delete(req.params.id);
  res.json({ ok:true });
});

// ── Player management ────────────────────────────────────────────
router.post('/players/kick', auth, async (req, res) => {
  const { socketId, reason } = req.body;
  req.io?.to(socketId).emit('kicked', { reason: reason||'Removed by admin' });
  // Remove from all tables
  const affected = await req.ejectSocket(socketId); // settles their chips
  res.json({ ok:true, tablesAffected:affected });
});

router.post('/players/message', auth, (req, res) => {
  const { socketId, message } = req.body;
  req.io?.to(socketId).emit('adminMessage', { message });
  res.json({ ok:true });
});

router.post('/players/broadcast', auth, (req, res) => {
  const { message } = req.body;
  req.io?.emit('adminBroadcast', { message });
  res.json({ ok:true });
});

// ── Hand History ─────────────────────────────────────────────────────────────
const handHistory = require('./handHistory');

const send = (fn) => async (req, res) => {
  try {
    const data = await fn(req);
    if (data == null) return res.status(404).json({ error: 'Hand not found' });
    res.json(data);
  } catch (e) { console.error('[Admin hands]', e.message); res.status(500).json({ error: 'Server error' }); }
};
router.get('/hands', auth, send((req) => {
  const { player, table, limit } = req.query;
  if (player) return handHistory.getPlayerHands(player, limit);
  if (table)  return handHistory.getTableHands(table, limit);
  return handHistory.getRecentHands(parseInt(limit) || 50);
}));
router.get('/hands/stats', auth, send(() => handHistory.getStats()));
router.get('/hands/:handId', auth, send((req) => handHistory.getHand(req.params.handId)));
router.get('/hands/:handId/replay', auth, send((req) => handHistory.replayHand(req.params.handId)));

// ── Anti-Cheat ──────────────────────────────────────────────────────────────
router.get('/anticheat', auth, (req, res) => {
  res.json(antiCheat.getDashboard());
});

router.get('/anticheat/alerts', auth, (req, res) => {
  const { severity=1, unreviewed, userId } = req.query;
  res.json(antiCheat.getAlerts({
    minSeverity: parseInt(severity),
    unreviewed: unreviewed === 'true',
    userId: userId || null,
  }));
});

router.get('/anticheat/player/:userId', auth, (req, res) => {
  res.json(antiCheat.getPlayerReport(req.params.userId));
});

router.post('/anticheat/alerts/:alertId/review', auth, (req, res) => {
  const { action, note } = req.body;
  const alert = antiCheat.reviewAlert(req.params.alertId, action, note);
  if (!alert) return res.status(404).json({ error: 'Alert not found' });
  res.json({ ok: true, alert });
});

router.post('/anticheat/ban', auth, async (req, res) => {
  const { type, value, reason } = req.body; // type: 'ip'|'name'|'fp'
  if (!['ip', 'name', 'fp'].includes(type) || typeof value !== 'string' || !value.trim())
    return res.status(400).json({ error: 'type (ip, name or fp) and value are required' });
  try {
    if (type === 'ip')   await antiCheat.banIP(value, reason);
    if (type === 'name') await antiCheat.banName(value, reason);
    if (type === 'fp')   await antiCheat.banFP(value, reason);

    // If banning by name and an account row exists, flag it. IP/fp bans are
    // trivially evadable (VPN, new browser); the account flag is not. auth.js
    // (login + verifyTokenAsync) already rejects users with banned=true.
    if (type === 'name' && db.getPool()) {
      try {
        await db.query(`UPDATE users SET banned = true WHERE LOWER(username) = $1`,
                       [String(value).toLowerCase()]);
      } catch (e) { console.error('[AntiCheat] users.banned update failed:', e.message); }
    }

    // Eject any live session currently matching the ban — otherwise the
    // player keeps playing until their next reconnect.
    let ejected = 0;
    try {
      const socks = antiCheat.socketsMatchingBan(type, value);
      for (const sid of socks) {
        req.io?.to(sid).emit('kicked', { reason: 'Account banned' });
        await req.ejectSocket(sid); // settles their chips
        req.io?.sockets?.sockets?.get(sid)?.disconnect(true);
        ejected++;
      }
    } catch (e) { console.error('[AntiCheat] ban ejection failed:', e.message); }

    res.json({ ok: true, banned: { type, value, reason }, ejected });
  } catch (e) {
    res.status(500).json({ error: 'ban persist failed', detail: e.message });
  }
});

router.delete('/anticheat/ban', auth, async (req, res) => {
  const { type, value } = req.body;
  try {
    if (type === 'ip')   await antiCheat.unbanIP(value);
    if (type === 'name') { await antiCheat.unbanName(value); await unbanUsername(value); }
    if (type === 'fp')   await antiCheat.unbanFP(value);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'unban persist failed', detail: e.message });
  }
});

module.exports = router;
