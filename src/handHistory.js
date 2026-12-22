// ══════════════════════════════════════════════════════════════════════════
// Hand History — persistent storage & replay system
// Stores every hand with full action log, timestamps, hole cards
// ══════════════════════════════════════════════════════════════════════════
const fs   = require('fs');
const path = require('path');
const db   = require('./db');

const _DATA_BASE  = process.env.RAILWAY_ENVIRONMENT
  ? require('path').join('/tmp', 'rfdata')
  : path.join(__dirname, '../../data');
const HISTORY_DIR = path.join(_DATA_BASE, 'hands');
const INDEX_FILE  = path.join(_DATA_BASE, 'hand_index.json');
const MAX_MEM     = 500; // keep last N hands in memory for fast lookup

// Ensure data directory exists
try { fs.mkdirSync(_DATA_BASE, { recursive: true }); } catch(_){}
try { fs.mkdirSync(HISTORY_DIR, { recursive: true }); } catch(_){}

let _handIndex = [];
let _memCache  = []; // recent hands in memory
let _handSeq   = 0;

// Load existing index on startup
try {
  const raw = fs.readFileSync(INDEX_FILE, 'utf8');
  _handIndex = JSON.parse(raw);
  _handSeq   = _handIndex.length;
  console.log(`[HandHistory] Loaded ${_handIndex.length} hand records`);
} catch(_) { _handIndex = []; }

// ── Active hand tracker ────────────────────────────────────────────────────
const activeHands = {}; // tableId → ActiveHand

// `cards` is [{ socketId, cards }]: stored for dispute checks, admin eyes only.
function startHand(tableId, seats, blinds, cards = []) {
  const handId = `H${String(++_handSeq).padStart(8,'0')}-${Date.now()}`;
  activeHands[tableId] = {
    handId,
    tableId,
    startTs:  Date.now(),
    blinds,   // { sb, bb }
    seats:    seats.map(s => ({ name:s.name, socketId:s.socketId, startStack:s.startStack ?? s.stack,
      cards: (cards.find(c => c.socketId === s.socketId)?.cards || []).map(c => c.r + c.s) })),
    actions:  [],  // { ts, player, action, amount, pot, phase }
    board:    [],
    phase:    'preflop',
    finalPot: 0,
  };
  return handId;
}

function recordAction(tableId, player, action, amount, state) {
  const hand = activeHands[tableId];
  if (!hand) return;
  hand.actions.push({
    ts:     Date.now(),
    player,
    action,
    amount: amount || 0,
    pot:    state?.pot || 0,
    phase:  state?.phase || hand.phase,
  });
  if (state?.phase) hand.phase = state.phase;
  if (state?.board) hand.board = state.board.map(c => c.r + c.s);
}

function endHand(tableId, result) {
  const hand = activeHands[tableId];
  if (!hand) return null;

  const record = {
    ...hand,
    endTs:    Date.now(),
    duration: Date.now() - hand.startTs,
    winner:   result?.winner,
    handName: result?.hand,
    amount:   result?.amount,
    showCards:result?.showCards || [],
    finalBoard: result?.board?.map(c=>c.r+c.s) || hand.board,
    reason:   result?.reason,
    // Per-active-player showdown strength: [{name, handName, rank}, ...].
    // Absent on fold-win / last-player results — that's correct.
    strengths: result?.strengths || null,
  };

  // Write to disk
  _persistHand(record);
  // Add to memory cache
  _memCache.push(record);
  if (_memCache.length > MAX_MEM) _memCache.shift();

  delete activeHands[tableId];
  return record;
}

function _persistHand(record) {
  if (db.getPool()) {
    db.query('INSERT INTO hands (hand_id, table_id, ts, players, record) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
      [record.handId, record.tableId, record.startTs, record.seats.map(s => s.name), JSON.stringify(record)]
    ).catch(e => console.error('[HandHistory] insert failed:', e.message));
    return;
  }
  try {
    const filename = `${record.handId}.json`;
    fs.writeFileSync(path.join(HISTORY_DIR, filename), JSON.stringify(record, null, 2));
    // Update index
    const indexEntry = {
      handId:   record.handId,
      tableId:  record.tableId,
      ts:       record.startTs,
      winner:   record.winner,
      amount:   record.amount,
      players:  record.seats.map(s => s.name),
    };
    _handIndex.push(indexEntry);
    // Persist index (every 10 hands to reduce I/O)
    if (_handIndex.length % 10 === 0) _saveIndex();
  } catch(e) {
    console.error('[HandHistory] Write error:', e.message);
  }
}

function _saveIndex() {
  try { fs.writeFileSync(INDEX_FILE, JSON.stringify(_handIndex)); } catch(e){ console.error('[HandHistory] index save failed:', e.message); }
}

// ── Query API ──────────────────────────────────────────────────────────────
async function getHand(handId) {
  if (!/^H\d{8}-\d+$/.test(handId)) return null;
  const mem = _memCache.find(h => h.handId === handId);
  if (mem) return mem;
  if (db.getPool()) return (await db.queryOne('SELECT record FROM hands WHERE hand_id=$1', [handId]))?.record || null;
  try {
    return JSON.parse(fs.readFileSync(path.join(HISTORY_DIR, `${handId}.json`), 'utf8'));
  } catch(_) { return null; }
}

const _cap = (n, dflt) => Math.min(Math.max(1, parseInt(n) || dflt), 200);

async function getPlayerHands(playerName, limit = 50) {
  if (db.getPool()) {
    return (await db.query('SELECT record FROM hands WHERE players @> ARRAY[$1]::text[] ORDER BY ts DESC LIMIT $2',
      [String(playerName), _cap(limit, 50)])).map(r => r.record);
  }
  const hits = _handIndex.filter(h => h.players.includes(playerName)).slice(-_cap(limit, 50)).reverse();
  return (await Promise.all(hits.map(h => getHand(h.handId)))).filter(Boolean);
}

async function getTableHands(tableId, limit = 20) {
  if (db.getPool()) {
    return (await db.query('SELECT record FROM hands WHERE table_id=$1 ORDER BY ts DESC LIMIT $2',
      [String(tableId), _cap(limit, 20)])).map(r => r.record);
  }
  const hits = _handIndex.filter(h => h.tableId === tableId).slice(-_cap(limit, 20)).reverse();
  return (await Promise.all(hits.map(h => getHand(h.handId)))).filter(Boolean);
}

function getRecentHands(limit=50) {
  return _memCache.slice(-limit).reverse();
}

async function getStats() {
  if (db.getPool()) {
    const [c] = await db.query('SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE ts > $1)::int AS today FROM hands', [Date.now() - 86400000]);
    const top = await db.query(`SELECT record->>'winner' AS name, COUNT(*)::int AS wins FROM hands
                                WHERE record->>'winner' IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 10`);
    return { total: c.total, today: c.today, topWinners: top, cacheSize: _memCache.length };
  }
  const winners = {};
  _handIndex.forEach(h => { if (h.winner) winners[h.winner] = (winners[h.winner] || 0) + 1; });
  return {
    total: _handIndex.length,
    today: _handIndex.filter(h => h.ts > Date.now() - 86400000).length,
    topWinners: Object.entries(winners).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, wins]) => ({ name, wins })),
    cacheSize: _memCache.length,
  };
}

// Replay: get full action-by-action sequence for a hand
async function replayHand(handId) {
  const hand = await getHand(handId);
  if (!hand) return null;
  return {
    meta:    { handId: hand.handId, tableId: hand.tableId, startTs: hand.startTs, duration: hand.duration },
    seats:   hand.seats,
    blinds:  hand.blinds,
    actions: hand.actions,
    board:   hand.finalBoard,
    result:  { winner: hand.winner, hand: hand.handName, amount: hand.amount, showCards: hand.showCards },
  };
}

// Shutdown: flush index
process.on('exit', _saveIndex);
process.on('SIGTERM', () => { _saveIndex(); process.exit(0); });
process.on('SIGINT',  () => { _saveIndex(); process.exit(0); });

module.exports = { startHand, recordAction, endHand, getHand, getPlayerHands, getTableHands, getRecentHands, getStats, replayHand };
