const { test } = require('node:test');
const assert = require('node:assert/strict');
const { tournamentEngine: te } = require('../src/tournamentEngine');
const { tableManager: tm } = require('../src/tableManager');
const { bestFive, compareScore } = require('../src/gameEngine');
console.log = () => {};
process.on('exit', () => {}); setTimeout(() => process.exit(), 4000).unref();

const make = (n, over = {}) => {
  const t = te.createTournament({ name: 't', buyIn: 5, ...over });
  Object.assign(t, over);
  for (let i = 0; i < n; i++) te.register(t.id, 's' + i, 'P' + i, 'u' + i);
  return t;
};
const paid = t => Math.round(t.prizes.reduce((a, p) => a + p.amount, 0) * 100) / 100;

test('every prize pool is paid out in full, whatever the field size', () => {
  for (const pcts of [[25, 15, 10, 8, 6, 5, 4, 3, 2], [50, 30, 20], [65, 35], null])
    for (let n = 2; n <= 27; n++) {
      const t = make(n, { prizePcts: pcts });
      assert.equal(paid(t), t.prizePool, `${pcts} with ${n} players`);
      assert.ok(t.prizes.length < n);
    }
});

test('re-entries add to the prize pool', () => {
  const t = make(4, { reentriesAllowed: 1 });
  t.status = 'running'; t.registeredPlayers[0].eliminated = true;
  assert.equal(te.reenterPlayer(t.id, 's0', 'P0', 'u0').ok, true);
  assert.equal(t.prizePool, 23.75);
  t.registeredPlayers[0].eliminated = true;
  assert.equal(te.reenterPlayer(t.id, 's0', 'P0', 'u0').ok, false);
});

test('merging tables never loses a player, even very short stacks', () => {
  const t = make(12);
  te.start(t.id, null); clearInterval(t.blindTimer);
  for (const [tid, tbl] of Object.entries(t.tables)) {
    tm.createTable(tid, { name: tid, sb: 5000, bb: 10000, maxSeats: 9, isTournament: true });
    tbl.seats.forEach(p => tm.joinTable(tid, p.socketId, p.name, 10));
  }
  const gone = t.registeredPlayers.slice(0, 3);
  gone.forEach(p => { tm.leaveTable(p.tableId, p.socketId); te.eliminatePlayer(t.id, p.socketId); });
  te.applyTableMoves(t.id, te.planTableMoves(t.id, tm), tm);
  const tids = Object.keys(t.tables);
  assert.equal(tids.length, 1);
  assert.equal(tm.getTableState(tids[0]).seats.length, 9);
});

test('hands rank in the right order', () => {
  const c = s => s.split(' ').map(x => ({ r: x[0], s: x[1] }));
  const order = ['As Ks Qs Js Ts 2c 3d', '9s 8s 7s 6s 5s 2c 3d', '5s 4s 3s 2s As Kc Kd', '9s 9c 9d 9h 5s 2c 3d', '9s 9c 9d 5h 5s 2c 3d',
    'As Js 9s 6s 2s Kc Kd', '9s 8c 7s 6s 5d 2c 2d', 'As 2c 3s 4d 5s Kc 9d', '9s 9c 9d Kh 5s 2c 3d', 'Ks Kc 9d 9h 5s 5c 3d', 'Ks Kc 9d 7h 5s 4c 2d', 'Ks Qc 9d 7h 5s 4c 2d'];
  for (let i = 1; i < order.length; i++)
    assert.ok(compareScore(bestFive(c(order[i - 1])).score, bestFive(c(order[i])).score) > 0, order[i - 1] + ' > ' + order[i]);
});

test('a break pauses play and then deals again by itself', async () => {
  const t = make(3);
  te.start(t.id, null); clearInterval(t.blindTimer);
  const previous = te.onBreakEnd;
  const ended = new Promise(r => { te.onBreakEnd = r; });
  te.startBreak(t.id, 50, null);
  assert.equal(te.isOnBreak(t.id), true);
  assert.equal(await ended, t.id);
  assert.equal(te.isOnBreak(t.id), false);
  te.onBreakEnd = previous;
});
