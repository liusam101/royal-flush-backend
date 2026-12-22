const { test } = require('node:test');
const assert = require('node:assert/strict');
const { tableManager: tm, calcPots } = require('../src/tableManager');
const quiet = console.log; console.log = () => {}; process.on('exit', () => { console.log = quiet; });

let id = 0;
function table(stacks, opts = {}) {
  const t = 't' + (++id);
  tm.createTable(t, { name: t, sb: 1, bb: 2, maxSeats: 9, isTournament: true, ...opts });
  stacks.forEach((s, i) => tm.joinTable(t, 'p' + i, 'P' + i, s));
  return t;
}
const seat   = (t, name) => tm.getTableState(t).seats.find(s => s.name === name);
const actor  = t => tm.getTableState(t).seats.find(s => s.acting);
const act    = (t, action, amount) => tm.handleAction(t, actor(t).socketId, action, amount);
const total  = t => { const s = tm.getTableState(t); return Math.round((s.pot + s.seats.reduce((a, x) => a + x.stack, 0)) * 100) / 100; };

test('a sat-out player who is first to act is folded, not waited on forever', async () => {
  const t = table([100, 100]);
  tm.setAutoFoldDelay(t, 30);
  tm.setSitOut(t, 'p0', true);
  tm.startNewHand(t);
  const folded = await new Promise(r => { tm.onAutoFold(t, (_, res) => r(res)); setTimeout(() => r(null), 500); });
  assert.equal(folded?.handResult?.winner, 'P1');
  tm.removeTable(t);
});

test('a connected player who does nothing runs out of time', async () => {
  const t = table([100, 100]);
  tm.setTurnMs(t, 30);
  tm.startNewHand(t);
  const res = await new Promise(r => { tm.onAutoFold(t, (_, x) => r(x)); setTimeout(() => r(null), 500); });
  assert.ok(res?.handOver);
  tm.removeTable(t);
});

test('the time bank adds real time and runs out', () => {
  const t = table([100, 100]);
  tm.startNewHand(t);
  const me = actor(t).socketId, other = me === 'p0' ? 'p1' : 'p0';
  assert.equal(tm.grantTimeBank(t, other), null);
  assert.deepEqual(tm.grantTimeBank(t, me), { added: 30, remaining: 30 });
  assert.deepEqual(tm.grantTimeBank(t, me), { added: 30, remaining: 0 });
  assert.equal(tm.grantTimeBank(t, me), null);
  tm.removeTable(t);
});

test('players with no chips are not dealt in', () => {
  const t = table([100, 100, 0]);
  tm.startNewHand(t);
  assert.equal(seat(t, 'P2').folded, true);
  assert.deepEqual(tm.getPlayerCards(t).map(c => c.cards.length), [2, 2, 0]);
  tm.removeTable(t);
});

test('sat-out cash players are skipped; sat-out tournament players still pay blinds', () => {
  for (const [isTournament, cards] of [[false, 0], [true, 2]]) {
    const t = table([100, 100, 100], { isTournament });
    tm.setSitOut(t, 'p2', true);
    tm.startNewHand(t);
    assert.equal(tm.getPlayerCards(t)[2].cards.length, cards);
    tm.removeTable(t);
  }
});

test('chips from a player who bet the most and left stay in the pot', () => {
  const t = table([200, 50, 40]);
  tm.startNewHand(t);
  act(t, 'raise', 150);
  const { stack } = tm.leaveTable(t, 'p0');
  let r; while (!r?.handOver) r = act(t, 'call');
  assert.equal(total(t) + stack, 290);
  tm.removeTable(t);
});

test('the ante goes to the winner, not back to the big blind', () => {
  let toOthers = 0;
  for (let i = 0; i < 60; i++) {
    const t = table([1000, 1000, 1000], { sb: 50, bb: 100, ante: 100 });
    tm.startNewHand(t);
    let r; while (!r?.handOver) r = act(t, actor(t).toCall ? 'call' : 'check');
    assert.equal(r.handResult.sidePots, undefined);
    if (r.handResult.winners.length === 1 && r.handResult.winner !== 'P2') { assert.equal(seat(t, r.handResult.winner).stack, 1300); toOthers++; }
    tm.removeTable(t);
  }
  assert.ok(toOthers > 0);
});

// Everyone goes all-in, so the pots are known exactly.
function allIn(stacks) {
  const t = table(stacks, { isTournament: false });
  tm.startNewHand(t);
  let r; while (!r?.handOver) { const a = actor(t); r = act(t, a.toCall >= a.stack ? 'call' : 'raise', 1e9); }
  const left = Math.round(tm.getTableState(t).seats.reduce((s, x) => s + x.stack, 0) * 100) / 100;
  tm.removeTable(t);
  return { hr: r.handResult, left };
}

test('rake covers side pots, is capped per hand, and skips uncalled bets', () => {
  // Main pot 120 + side pot 40 = 160 contested; the last 20 of the biggest stack is uncalled.
  for (let i = 0; i < 30; i++) {
    const { hr, left } = allIn([40, 60, 80]);
    assert.equal(hr.rake, 3);                            // 2.5% of 160 is 4, capped at 3
    assert.equal(left, 177);
    assert.equal(hr.sidePots.length, 2);
    assert.deepEqual(hr.sidePots.map(p => p.amount), [117, 40]); // main pot pays first
  }
  // Heads-up with unequal stacks: 80 contested, 60 handed back untouched.
  const { hr, left } = allIn([40, 100]);
  assert.equal(hr.rake, 2);
  assert.equal(left, 138);
  assert.ok(hr.amount <= 78.001);
});

test('tournaments are never raked', () => {
  const t = table([40, 60, 80]);
  tm.startNewHand(t);
  let r; while (!r?.handOver) { const a = actor(t); r = act(t, a.toCall >= a.stack ? 'call' : 'raise', 1e9); }
  assert.equal(r.handResult.rake, 0);
  assert.equal(total(t), 180);
  tm.removeTable(t);
});

test('unknown actions are refused instead of counting as a free check', () => {
  const t = table([100, 100]);
  tm.startNewHand(t);
  assert.equal(act(t, 'banana').ok, false);
  assert.equal(act(t, 'check').ok, false);
  tm.removeTable(t);
});

test('a short all-in does not let earlier players raise again', () => {
  const t = table([100, 100, 13]); // P0 opens to 10, P2 can only add 3 more
  tm.startNewHand(t);
  act(t, 'raise', 10); act(t, 'call');
  assert.equal(actor(t).name, 'P2');
  act(t, 'raise', 13);
  assert.equal(actor(t).name, 'P0');
  assert.equal(act(t, 'raise', 50).ok, false);
  assert.equal(act(t, 'call').ok, true);
  tm.removeTable(t);
});

test('a hand goes to showdown when the blinds put everyone all-in', () => {
  const t = table([1, 100]);
  tm.startNewHand(t);
  assert.equal(tm.needsRunout(t), true);
  assert.equal(tm.runOut(t).reason, 'showdown');
  assert.equal(total(t), 101);
  tm.removeTable(t);
});

test('the hand continues when the last player to act leaves and the rest are all-in', () => {
  const t = table([50, 50, 100]);
  tm.startNewHand(t);
  act(t, 'raise', 50); act(t, 'call');
  assert.equal(tm.leaveTable(t, 'p2').handResult?.reason, 'showdown');
  tm.removeTable(t);
});

test('seat numbers stay put when someone else leaves', () => {
  const t = table([100, 100, 100]);
  const before = tm.seatNumber(t, 'p2');
  tm.leaveTable(t, 'p0');
  assert.equal(tm.seatNumber(t, 'p2'), before);
  assert.equal(tm.joinTable(t, 'p9', 'P9', 100).seat, 0);
  tm.removeTable(t);
});

test('calcPots puts every chip in exactly one pot', () => {
  const s = (totalBet, folded = false) => ({ totalBet, folded, cards: [1, 2] });
  const seats = [s(100, true), s(50), s(40), s(10, true)];
  const pots = calcPots(seats, 7);
  assert.equal(pots.reduce((a, p) => a + p.amount, 0), 207);
  assert.deepEqual(pots.map(p => p.eligible.length), [2, 1]);
});

test('40,000 random hands: no chip created, lost or stuck', () => {
  // Small repeatable random generator, so a failure can be replayed.
  let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = a => a[Math.floor(rnd() * a.length)];
  let hands = 0, showdowns = 0;
  while (hands < 40000) {
    const kind = pick(['tourn', 'royal']);
    const n = 2 + Math.floor(rnd() * 7);
    const cents = kind === 'royal';
    const stacks = Array.from({ length: n }, () => cents ? 40 + Math.floor(rnd() * 20000) / 100 : 1 + Math.floor(rnd() * 400));
    const t = table(stacks, { isTournament: !cents, ante: !cents && rnd() < 0.5 ? 2 : 0 });
    let away = 0, rake = 0;
    const start = Math.round(stacks.reduce((a, b) => a + b, 0) * 100) / 100;
    const check = (where) => assert.ok(Math.abs(total(t) + away + rake - start) < 0.005, `${where}: ${total(t)} + ${away} + ${rake} != ${start}`);
    const ended = (hr) => { if (hr) { rake += hr.rake || 0; if (hr.reason === 'showdown') showdowns++; } };
    for (let h = 0; h < 12; h++) {
      if (!tm.startNewHand(t)) break;
      hands++;
      if (tm.needsRunout(t)) ended(tm.runOut(t));
      let steps = 0;
      while (tm.isHandInProgress(t)) {
        assert.ok(++steps < 400, 'hand never ends');
        const a = actor(t);
        assert.ok(a && a.stack > 0, 'nobody can act but the hand is not over');
        const r = rnd();
        if (r < 0.03) {
          const { stack, handResult } = tm.leaveTable(t, pick(tm.getTableState(t).seats).socketId);
          away += stack; ended(handResult);
        } else if (r < 0.05) {
          tm.markDisconnected(pick(tm.getTableState(t).seats).socketId).handResults.forEach(x => ended(x.handResult));
        } else {
          const action = r < 0.2 ? 'fold' : r < 0.45 ? 'raise' : a.toCall > 0 ? 'call' : 'check';
          const amount = rnd() < 0.2 ? 1e9 : rnd() * 120;
          let res = tm.handleAction(t, a.socketId, action, amount);
          if (!res.ok) res = tm.handleAction(t, a.socketId, a.toCall > 0 ? 'call' : 'check');
          assert.ok(res.ok, res.error);
          ended(res.handResult);
        }
        check('mid-hand');
        for (const s of tm.getTableState(t).seats) assert.ok(s.stack >= 0, 'negative stack');
      }
      check('after hand');
    }
    tm.removeTable(t);
  }
  assert.ok(showdowns > 5000);
});
