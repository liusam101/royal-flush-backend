const { GameEngine } = require('./gameEngine');
const { roundMoney } = require('./money');

const tables = Object.create(null); // no prototype: ids come from clients

const TURN_MS         = 25000; // the site's own clock is 20s; this is the backstop
const SITOUT_FOLD_MS  = Number(process.env.SITOUT_FOLD_MS) || 20000; // shortened by the tests
const TIME_BANK_SECS  = 60;    // per seat
const TIME_BANK_CHUNK = 30;    // added per use

const DEFAULT_TABLES = [
  { id: 'midnight-velvet',   name: 'Midnight Velvet', sb: 0.25, bb: 0.5,  maxSeats: 6, currency: 'royal' },
  { id: 'cursed-domain',     name: 'Cursed Domain',   sb: 0.5,  bb: 1.0,  maxSeats: 6, currency: 'royal' },
  { id: 'grand-royal',       name: 'Grand Royal',     sb: 2.5,  bb: 5.0,  maxSeats: 9, currency: 'royal' },
  // Gold Chip mirrors (free play) — 200x the Royal blinds to line up with a
  // 250k GC starting balance. Behaviour is identical; only the settlement
  // wallet differs (users.gold_chips column).
  { id: 'midnight-velvet-g', name: 'Midnight Velvet', sb: 50,   bb: 100,  maxSeats: 6, currency: 'gold' },
  { id: 'cursed-domain-g',   name: 'Cursed Domain',   sb: 100,  bb: 200,  maxSeats: 6, currency: 'gold' },
  { id: 'grand-royal-g',     name: 'Grand Royal',     sb: 500,  bb: 1000, maxSeats: 9, currency: 'gold' },
];

DEFAULT_TABLES.forEach(t => {
  tables[t.id] = {
    id: t.id, name: t.name, sb: t.sb, bb: t.bb, maxSeats: t.maxSeats,
    currency: t.currency || 'royal',
    seats: [], engine: new GameEngine(t.sb, t.bb),
    phase: 'waiting', pot: 0, sidePots: [], board: [],
    actIdx: 0, dealerIdx: 0,
    lastRaiseSize: 0, bbIdx: 0,
  };
});

// ── Pots ─────────────────────────────────────────────────────────────────────
// Splits everything wagered into layers. Returns [{ amount, eligible: [seat] }].
// Every chip lands in exactly one pot: money from folded players that exceeds
// the biggest live bet goes to the last pot, and antes (dead money) to the first.
function calcPots(seats, deadMoney = 0) {
  const live   = seats.filter(s => !s.folded && s.cards?.length && s.totalBet > 0);
  const levels = [...new Set(live.map(s => s.totalBet))].sort((a, b) => a - b);
  const pots = [];
  let prev = 0;
  for (const level of levels) {
    const amount = seats.reduce((sum, s) =>
      sum + Math.min(s.totalBet || 0, level) - Math.min(s.totalBet || 0, prev), 0);
    const eligible = live.filter(s => s.totalBet >= level);
    // The part of a lone bettor's chips that nobody matched isn't really in play.
    const own = level - prev;
    const matched = Math.max(0, ...seats.filter(s => s !== eligible[0]).map(s => Math.min(s.totalBet || 0, level) - prev));
    pots.push({ amount, own, eligible, uncalled: eligible.length === 1 ? own - matched : 0 });
    prev = level;
  }
  if (pots.length) {
    pots[0].amount += deadMoney;
    pots[pots.length - 1].amount += seats.reduce((sum, s) => sum + Math.max(0, (s.totalBet || 0) - prev), 0);
  }
  return pots;
}

const inProgress = t => t.phase !== 'waiting' && t.phase !== 'starting';
// Dealt into the next hand? Sat-out cash players are skipped; sat-out tournament
// players are still dealt in (and blinded away).
const canPlay = (t, s) => s.stack > 0 && !s.left && (t.isTournament || !s.sitOut);
const canAct  = s => !s.folded && s.stack > 0 && s.cards?.length > 0;
// Smallest chip: cents for Barrel Chips, whole chips for Gold and tournaments.
const unitOf  = t => (t.isTournament || t.currency === 'gold' ? 1 : 0.01);
const floorTo = (x, unit) => roundMoney(Math.floor(x / unit + 1e-6) * unit);
const maxBetOf = t => Math.max(0, ...t.seats.map(s => s.bet || 0));
function rakeFor(t, pot) {
  if (t.isTournament || pot < 1) return 0;
  const rake = Math.min(roundMoney(pot * 0.025), 3.00);
  return t.currency === 'gold' ? Math.floor(rake) : rake;
}
// Chips won or lost by each player in the hand that is ending, by name.
function netByName(t) {
  const net = {};
  for (const s of t.seats) if (s.dealtIn && !s.left) net[s.name] = roundMoney(s.stack - s.startStack);
  return net;
}

const tableManager = {

  // Register auto-fold callback
  onAutoFold(tableId, cb) {
    if (tables[tableId]) tables[tableId]._onAutoFold = cb;
  },

  // 'royal' (Barrel Chips / USD-denominated) or 'gold' (free-play). Cash tables
  // are seeded with a currency; tournament tables inherit from createTable.
  getTableCurrency(tableId) {
    return tables[tableId]?.currency || 'royal';
  },

  isTournamentTable(tableId) {
    return !!tables[tableId]?.isTournament;
  },

  // Every table where this connection has a seat.
  tablesForSocket(socketId) {
    return Object.keys(tables).filter(tid => tables[tid].seats.some(s => s.socketId === socketId));
  },

  // Create a new dynamic table (for SNGs/tournaments)
  createTable(tableId, { name, sb, bb, ante=0, maxSeats, isTournament=false }) {
    if (tables[tableId]) return; // already exists
    tables[tableId] = {
      id: tableId, name, sb, bb, ante, maxSeats,
      seats: [], engine: new GameEngine(sb, bb),
      phase: 'waiting', pot: 0, sidePots: [], board: [],
      actIdx: 0, dealerIdx: 0, isTournament,
      lastRaiseSize: 0, bbIdx: 0,
    };
  },

  // Update blinds (and optional ante) for tournament blind levels.
  updateBlinds(tableId, sb, bb, ante = 0) {
    const t = tables[tableId];
    if (!t) return;
    const inProgress = t.phase !== 'waiting' && t.phase !== 'starting';
    if (inProgress) {
      t.pendingBlinds = { sb, bb, ante };
    } else {
      t.sb = sb; t.bb = bb; t.ante = ante;
      t.pendingBlinds = null;
    }
  },

  // Remove a table
  removeTable(tableId) {
    if (tables[tableId]) clearTimeout(tables[tableId]._turnTimer);
    delete tables[tableId];
  },

  isHandInProgress(tableId) {
    return !!tables[tableId] && inProgress(tables[tableId]);
  },

  // The number the site uses to find "my" seat. Stays the same while seated.
  seatNumber(tableId, socketId) {
    return tables[tableId]?.seats.find(s => s.socketId === socketId)?.seat ?? 0;
  },

  getTableList() {
    return Object.values(tables)
      .filter(t => !t.isTournament)
      .map(t => ({
        id: t.id, name: t.name, sb: t.sb, bb: t.bb,
        players: t.seats.length, maxSeats: t.maxSeats,
        rakeCollected: t._rakeCollected || 0,
      }));
  },



  getTotalRake() {
    return Object.values(tables).reduce((sum, t) => sum + (t._rakeCollected || 0), 0);
  },

  getTableState(tableId) {
    const t = tables[tableId];
    if (!t) return null;
    const maxBet = t.seats.length ? Math.max(0, ...t.seats.map(s => s.bet||0)) : 0;
    const playing = inProgress(t);
    return {
      id: t.id, name: t.name, phase: t.phase, pot: t.pot,
      sb: t.sb, bb: t.bb, ante: t.ante || 0, maxSeats: t.maxSeats,
      board: t.board, sidePots: t.sidePots || [],
      seats: t.seats.map((s, i) => ({
        seat:     s.seat,
        socketId: s.socketId,
        name:     s.name,
        stack:    s.stack,
        bet:      s.bet || 0,
        folded:   !!s.folded,
        allIn:    s.stack === 0 && !s.folded,
        acting:   playing && i === t.actIdx && !s.folded,
        isDealer: i === t.dealerIdx,
        sitOut:   !!s.sitOut,
        pendingActive: !!s.pendingActive,
        disconnected: !!s.disconnected,
        startStack: s.startStack || 0, // chips at the start of the hand
        // toCall capped at player stack
        toCall: (playing && i === t.actIdx)
          ? Math.min(s.stack, Math.max(0, maxBet - (s.bet||0)))
          : 0,
      })),
    };
  },

  // `away` seats a tournament player who isn't connected: they are blinded out
  // until they come back.
  joinTable(tableId, socketId, playerName, buyIn, { away = false } = {}) {
    const t = tables[tableId];
    if (!t) return { ok: false, error: 'Table not found' };
    const existing = t.seats.find(s => s.socketId === socketId);
    if (existing) return { ok: true, seat: existing.seat, cards: existing.cards, alreadyJoined: true, willStartHand: false };
    if (t.seats.length >= t.maxSeats) {
      return { ok: false, error: 'Table is full', tableFull: true };
    }
    // Tournament stacks are whatever they are — short stacks must still get a seat.
    if (!t.isTournament && !(buyIn >= t.bb * 20)) return { ok: false, error: `Min buy-in is $${t.bb * 20}` };

    let seat = 0;
    while (t.seats.some(s => s.seat === seat)) seat++;
    const midHand = inProgress(t);
    t.seats.push({
      socketId, name: playerName, stack: buyIn, seat, bet: 0, totalBet: 0, cards: [],
      folded: midHand, // not part of the hand being played
      sitOut: midHand || away, pendingActive: midHand && !away, disconnected: away,
      timeBank: TIME_BANK_SECS, timeouts: 0,
    });
    const willStartHand = t.phase === 'waiting' && t.seats.filter(s => canPlay(t, s)).length >= 2;
    return { ok: true, seat, cards: [], willStartHand };
  },

  leaveTable(tableId, socketId) {
    const t = tables[tableId];
    if (!t) return;
    const leaving = t.seats.find(s => s.socketId === socketId);
    if (!leaving) return { stack: 0, handResult: null };
    const returnedStack = leaving.stack || 0;

    if (inProgress(t)) {
      // Keep the seat (and what it already bet) in the pot math until the hand
      // ends. The rest of the stack leaves with the player now.
      const wasActing = t.seats[t.actIdx] === leaving;
      const wasLive   = !leaving.folded;
      leaving.folded = true;
      leaving.left = true;
      leaving.stack = 0;
      leaving.sitOut = true;
      if (!wasLive) return { stack: returnedStack, handResult: null };
      if (wasActing) this._nextActor(tableId);
      return { stack: returnedStack, handResult: this._progress(tableId, 'opponent left') };
    }

    // Not in a hand — remove the seat immediately.
    const idx = t.seats.indexOf(leaving);
    t.seats.splice(idx, 1);
    if (idx < t.dealerIdx) t.dealerIdx--;
    if (t.dealerIdx >= t.seats.length) t.dealerIdx = 0;
    if (t.seats.length < 2) t.phase = 'waiting';
    return { stack: returnedStack, handResult: null };
  },

  removePlayer(socketId) {
    const affected = [];
    let totalStack = 0;
    Object.keys(tables).forEach(tid => {
      if (tables[tid].seats.find(s => s.socketId === socketId)) {
        const result = this.leaveTable(tid, socketId);
        totalStack += result?.stack || 0;
        affected.push(tid);
      }
    });
    return { affected, stack: totalStack };
  },

  setSitOut(tableId, socketId, sitOut) {
    const t = tables[tableId];
    if (!t) return;
    const seat = t.seats.find(s => s.socketId === socketId);
    if (!seat) return;
    seat.sitOut = sitOut;
    seat.pendingActive = false;
    if (!sitOut) seat.timeouts = 0;
    if (inProgress(t) && t.seats[t.actIdx] === seat) this._armTurnTimer(tableId);
  },

  // Mark as sitting out + disconnected without removing from the table.
  // If it's their turn right now, fold immediately so the hand continues.
  // Returns { affected: [tableId,...], handResults: [{ tableId, handResult },…] }
  // so the caller can emit handResult events for any hands that just ended.
  markDisconnected(socketId) {
    const affected    = [];
    const handResults = [];
    Object.keys(tables).forEach(tid => {
      const t = tables[tid];
      const seatIdx = t.seats.findIndex(s => s.socketId === socketId);
      if (seatIdx === -1) return;
      const seat = t.seats[seatIdx];
      seat.sitOut      = true;
      seat.disconnected = true;
      if (!seat.folded && seatIdx === t.actIdx &&
          t.phase !== 'waiting' && t.phase !== 'starting') {
        const result = this.handleAction(tid, socketId, 'fold', 0);
        if (result?.handOver && result?.handResult) {
          handResults.push({ tableId: tid, handResult: result.handResult });
        }
      }
      affected.push(tid);
    });
    return { affected, handResults };
  },

  // Re-attach a reconnecting player's new socket to their existing seat.
  // `takeover` moves the seat even if the old connection is still open (the player
  // opened a second tab): the newest one gets it.
  reconnectPlayer(tableId, oldSocketId, newSocketId, { takeover = false } = {}) {
    const t = tables[tableId];
    if (!t) return null;
    const seat = t.seats.find(s => s.socketId === oldSocketId && (takeover || s.disconnected));
    if (!seat) return null;
    seat.socketId = newSocketId;
    seat.sitOut = false;
    seat.disconnected = false;
    if (inProgress(t) && t.seats[t.actIdx] === seat) this._armTurnTimer(tableId); // back to a full clock
    return { seat: seat.seat, cards: seat.cards || [] };
  },

  handleAction(tableId, socketId, action, amount) {
    const t = tables[tableId];
    if (!t) return { ok: false, error: 'Table not found' };
    if (!inProgress(t)) return { ok: false, error: 'No hand in progress' };

    const actor = t.seats[t.actIdx];
    if (!actor || actor.socketId !== socketId) return { ok: false, error: 'Not your turn' };

    const maxBet = maxBetOf(t);
    const toCall = Math.min(actor.stack, Math.max(0, maxBet - actor.bet));
    const put = (chips) => {
      actor.stack = roundMoney(actor.stack - chips);
      actor.bet = roundMoney(actor.bet + chips);
      actor.totalBet = roundMoney(actor.totalBet + chips);
      t.pot = roundMoney(t.pot + chips);
    };

    if (action === 'fold') {
      actor.folded = true;
    } else if (action === 'check') {
      if (toCall > 0) return { ok: false, error: `Must call $${toCall.toFixed(2)} or fold` };
    } else if (action === 'call') {
      put(toCall);
    } else if (action === 'raise') {
      const allIn = roundMoney(actor.stack + actor.bet);
      // Facing only a short all-in after already acting: call or fold, no re-raise.
      if (actor.acted && allIn > maxBet)
        return { ok: false, error: 'That all-in was too small to reopen the betting — call or fold.' };
      const minRaise = Math.max(t.bb, t.lastRaiseSize || t.bb);
      const minTotal = maxBet + minRaise;
      const wanted   = floorTo(Number(amount) || 0, unitOf(t));
      const total    = Math.min(Math.max(minTotal, wanted), allIn);
      const raisedBy = roundMoney(total - maxBet);
      put(roundMoney(total - actor.bet));
      if (raisedBy >= minRaise) {
        // A full raise reopens the action: everyone else must respond again.
        t.lastRaiseSize = raisedBy;
        t.seats.forEach(s => { if (s !== actor) s.acted = false; });
      }
    } else {
      return { ok: false, error: 'Unknown action' };
    }

    actor.acted = true;
    this._nextActor(tableId);
    const handResult = this._progress(tableId, 'others folded');
    return handResult ? { ok: true, handOver: true, handResult } : { ok: true, handOver: false };
  },

  // Move the hand along after any action or departure. Returns the result if
  // that ended the hand, otherwise null.
  _progress(tableId, foldReason) {
    const t = tables[tableId];
    const live = t.seats.filter(s => !s.folded);
    if (live.length === 1) return this._awardUncontested(tableId, live[0], foldReason);
    if (!this._bettingDone(tableId)) return null;
    if (t.seats.filter(canAct).length <= 1) return this._runItOut(tableId);
    return this._advancePhase(tableId);
  },

  _awardUncontested(tableId, winner, reason) {
    const t = tables[tableId];
    const rake = rakeFor(t, t.pot);
    t._rakeCollected = (t._rakeCollected || 0) + rake;
    const amount = roundMoney(t.pot - rake);
    winner.stack = roundMoney(winner.stack + amount);
    // Rabbit hunt: the cards that would have come, for the client's optional reveal.
    const rabbitBoard = [];
    for (let i = t.board.length; i < 5; i++) rabbitBoard.push(t.engine.dealOne());
    const handResult = { winner: winner.name, winners: [winner.name], amount, rake, reason, rabbitBoard, net: netByName(t) };
    this._resetHand(tableId);
    return handResult;
  },

  getPlayerCards(tableId) {
    const t = tables[tableId];
    if (!t) return [];
    return t.seats.map(s => ({ socketId: s.socketId, cards: s.cards || [] }));
  },

  // Deal a hand if at least two players can play. Returns whether one started.
  startNewHand(tableId) {
    const t = tables[tableId];
    if (!t || inProgress(t)) return false;
    return this._startHand(tableId);
  },

  // True when the blinds alone put everyone all-in, so nobody has a decision.
  // The caller shows the cards, then calls runOut.
  needsRunout(tableId) {
    return !!tables[tableId]?.pendingRunout;
  },
  runOut(tableId) {
    return this.needsRunout(tableId) ? this._runItOut(tableId) : null;
  },

  _runItOut(tableId) {
    const t = tables[tableId];
    t.seats.forEach(s => s.bet = 0);
    while (t.board.length < 5) t.board.push(t.engine.dealOne());
    console.log(`    [${tableId}] All-in runout | board: ${t.board.map(c=>c.r+c.s).join(' ')}`);
    return this._doShowdown(tableId);
  },

  _doShowdown(tableId) {
    const t = tables[tableId];
    const live = t.seats.filter(s => !s.folded && s.cards?.length >= 2);
    const pots = calcPots(t.seats, t.deadMoney);
    const unit = unitOf(t);

    // Rake: 2.5% of everything contested, side pots included, capped at $3 for the
    // whole hand. Taken from the main pot first, then each side pot in turn.
    // Uncalled bets are handed back unraked.
    const rake = rakeFor(t, pots.reduce((sum, p) => sum + p.amount - p.uncalled, 0));
    t._rakeCollected = (t._rakeCollected || 0) + rake;
    let owed = rake;
    for (const pot of pots) {
      pot.rake = Math.min(owed, roundMoney(pot.amount - pot.uncalled));
      owed = roundMoney(owed - pot.rake);
    }

    const won = new Map(); // seat → chips won (not counting its own uncalled bet)
    const sidePots = [];
    pots.forEach((pot) => {
      if (pot.eligible.length === 1) {
        // Nobody left to contest it: hand it back. It only counts as a win if
        // it holds chips from players who folded.
        const [s] = pot.eligible;
        s.stack = roundMoney(s.stack + pot.amount - pot.rake);
        if (pot.amount > pot.own) won.set(s, (won.get(s) || 0) + pot.amount - pot.uncalled - pot.rake);
        return;
      }
      const result  = t.engine.showdown(pot.eligible, t.board);
      const winners = pot.eligible.filter(s => result.winners.includes(s.name));
      const net     = roundMoney(pot.amount - pot.rake);
      const share   = floorTo(net / winners.length, unit);
      winners.forEach((w, k) => {
        // Odd chips go to the first winner.
        const chips = k === 0 ? roundMoney(net - share * (winners.length - 1)) : share;
        w.stack = roundMoney(w.stack + chips);
        won.set(w, (won.get(w) || 0) + chips);
      });
      sidePots.push({ winner: result.winner, winners: result.winners, hand: result.hand, amount: net });
    });

    const { strengths } = t.engine.showdown(live, t.board);
    const ranked = [...won.entries()].sort((a, b) => b[1] - a[1]);
    const top = ranked[0][0];
    const handResult = {
      winner: top.name,
      winners: ranked.map(([s]) => s.name),
      hand: strengths.find(x => x.name === top.name)?.handName,
      amount: roundMoney(ranked.reduce((sum, [, chips]) => sum + chips, 0)),
      rake, reason: 'showdown', board: t.board,
      showCards: live.map(s => ({ name: s.name, cards: s.cards })),
      strengths, net: netByName(t),
    };
    if (sidePots.length > 1) handResult.sidePots = sidePots;
    this._resetHand(tableId);
    return handResult;
  },

  _startHand(tableId) {
    const t = tables[tableId];
    if (t.pendingBlinds) {
      t.sb = t.pendingBlinds.sb;
      t.bb = t.pendingBlinds.bb;
      if (t.pendingBlinds.ante != null) t.ante = t.pendingBlinds.ante;
      t.pendingBlinds = null;
    }
    const n = t.seats.length;
    const playing = t.seats.filter(s => canPlay(t, s));
    if (playing.length < 2) { t.phase = 'waiting'; return false; }
    const next = (i) => { do { i = (i + 1) % n; } while (!canPlay(t, t.seats[i])); return i; };
    if (!canPlay(t, t.seats[t.dealerIdx])) t.dealerIdx = next(t.dealerIdx);

    t.engine.newDeck();
    t.board = []; t.pot = 0; t.deadMoney = 0; t.phase = 'preflop'; t.pendingRunout = false;
    t.lastRaiseSize = t.bb;
    t.seats.forEach(s => {
      s.dealtIn = canPlay(t, s);
      s.folded = !s.dealtIn;
      s.cards = s.dealtIn ? t.engine.dealTwo() : [];
      s.startStack = s.stack;
      s.bet = 0; s.totalBet = 0; s.acted = false;
    });

    const post = (i, blind) => {
      const s = t.seats[i], chips = Math.min(blind, s.stack);
      s.stack = roundMoney(s.stack - chips); s.bet = chips; s.totalBet = chips;
      t.pot = roundMoney(t.pot + chips);
    };
    // Heads-up, the dealer posts the small blind and acts first.
    const sbIdx = playing.length === 2 ? t.dealerIdx : next(t.dealerIdx);
    const bbIdx = next(sbIdx);
    t.bbIdx = bbIdx;
    post(sbIdx, t.sb);
    post(bbIdx, t.bb);
    // Big-blind ante: dead money in the main pot, not part of the player's bet.
    if (t.ante > 0) {
      const s = t.seats[bbIdx], chips = Math.min(t.ante, s.stack);
      s.stack -= chips; t.pot += chips; t.deadMoney = chips;
    }
    console.log(`    [${tableId}] Hand — ${playing.map(s=>s.name).join(' vs ')} | pot=$${t.pot}${t.ante?' (ante '+t.ante+')':''}`);

    t.actIdx = bbIdx;
    if (this._bettingDone(tableId)) { t.actIdx = -1; t.pendingRunout = true; }
    else this._nextActor(tableId);
    return true;
  },

  _nextActor(tableId) {
    const t = tables[tableId];
    const n = t.seats.length;
    let next = (t.actIdx + 1) % n;
    for (let i = 0; i < n && !canAct(t.seats[next]); i++) next = (next + 1) % n;
    t.actIdx = next;
    this._armTurnTimer(tableId);
  },

  // Nobody can hold up a table: whoever's turn it is gets folded (or checked)
  // when their time runs out. Must run every time the turn moves.
  _armTurnTimer(tableId, ms = null) {
    const t = tables[tableId];
    clearTimeout(t._turnTimer);
    const actor = t.seats[t.actIdx];
    if (!actor || !canAct(actor) || String(actor.socketId).startsWith('bot_')) return;
    const delay = ms ?? (actor.sitOut ? (t._fastAutoFoldMs || SITOUT_FOLD_MS) : (t._turnMs || TURN_MS));
    t._turnEndsAt = Date.now() + delay;
    t._turnTimer = setTimeout(() => {
      if (tables[tableId] !== t || !inProgress(t) || t.seats[t.actIdx] !== actor) return;
      const free = maxBetOf(t) <= actor.bet;
      // Two missed turns in a row at a cash table: sit them out.
      if (!actor.sitOut && ++actor.timeouts >= 2 && !t.isTournament) actor.sitOut = true;
      const result = this.handleAction(tableId, actor.socketId, free && !actor.sitOut ? 'check' : 'fold', 0);
      if (t._onAutoFold) t._onAutoFold(tableId, result);
    }, delay);
  },

  // Extra thinking time. Returns null if it isn't their turn or the bank is empty.
  grantTimeBank(tableId, socketId) {
    const t = tables[tableId];
    const actor = t && inProgress(t) ? t.seats[t.actIdx] : null;
    if (!actor || actor.socketId !== socketId || !(actor.timeBank > 0)) return null;
    const added = Math.min(TIME_BANK_CHUNK, actor.timeBank);
    actor.timeBank -= added;
    this._armTurnTimer(tableId, Math.max(0, t._turnEndsAt - Date.now()) + added * 1000);
    return { added, remaining: actor.timeBank };
  },

  // The player did something themselves, so they are not away.
  noteActive(tableId, socketId) {
    const seat = tables[tableId]?.seats.find(s => s.socketId === socketId);
    if (seat) seat.timeouts = 0;
  },
  setTurnMs(tableId, ms) { if (tables[tableId]) tables[tableId]._turnMs = ms; },

  // Server layer calls this to switch a tournament table's auto-fold delay (e.g. bubble mode).
  setAutoFoldDelay(tableId, ms) {
    const t = tables[tableId];
    if (!t) return;
    t._fastAutoFoldMs = ms;
  },

  _bettingDone(tableId) {
    const t = tables[tableId];
    const able = t.seats.filter(canAct);
    const maxBet = maxBetOf(t);
    if (able.some(s => s.bet !== maxBet)) return false;
    // One player with chips left and nothing to call has nobody to bet against.
    return able.length <= 1 || able.every(s => s.acted);
  },

  _advancePhase(tableId) {
    const t = tables[tableId];
    t.seats.forEach(s => { s.bet = 0; s.acted = false; });
    t.lastRaiseSize = t.bb;

    if      (t.phase === 'preflop') { t.board = t.engine.dealFlop();    t.phase = 'flop'; }
    else if (t.phase === 'flop')    { t.board.push(t.engine.dealOne()); t.phase = 'turn'; }
    else if (t.phase === 'turn')    { t.board.push(t.engine.dealOne()); t.phase = 'river'; }
    else if (t.phase === 'river')   {
      while (t.board.length < 5) t.board.push(t.engine.dealOne());
      return this._doShowdown(tableId);
    }

    t.actIdx = t.dealerIdx; // first to act is the next live seat after the dealer
    this._nextActor(tableId);
    console.log(`    [${tableId}] → ${t.phase} | board: ${t.board.map(c=>c.r+c.s).join(' ')} | actor: ${t.seats[t.actIdx]?.name}`);
    return null;
  },

  _resetHand(tableId) {
    const t = tables[tableId];
    clearTimeout(t._turnTimer);
    // Pass the button to the next seat that is still here, then drop leavers.
    const n = t.seats.length;
    let dealer = null;
    for (let i = 1; i <= n && !dealer; i++) {
      const s = t.seats[(t.dealerIdx + i) % n];
      if (!s.left) dealer = s;
    }
    t.seats = t.seats.filter(s => !s.left);
    t.dealerIdx = Math.max(0, t.seats.indexOf(dealer));
    t.pot = 0; t.deadMoney = 0; t.board = []; t.sidePots = []; t.actIdx = 0;
    t.lastRaiseSize = 0; t.pendingRunout = false;
    t.seats.forEach(s => {
      s.bet = 0; s.totalBet = 0; s.folded = false; s.cards = []; s.acted = false; s.dealtIn = false;
      if (s.pendingActive) { s.sitOut = false; s.pendingActive = false; }
    });
    t.phase = t.seats.length < 2 ? 'waiting' : 'starting';
  },
};

module.exports = { tableManager, calcPots };
