// Whole tournaments, played to the end on a real server.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, last, emit, wait, opts, enabled } = require('./helpers');

const soon = (ms) => new Date(Date.now() + ms);
let S;
const inst = (db, id, { currency = 'royal', buyIn = 1, stack = 1000, reentries = 0, start = soon(3600e3), prizes = [50, 30, 20], late = 60 } = {}) => db.query(
  `INSERT INTO tournaments (id,name,buy_in,starting_stack,blind_mins,max_players,prize_structure,start_time,status,currency,reentries_allowed,late_reg_mins)
   VALUES ($1,$1,$2,$3,10,27,$4,$5,'scheduled',$6,$7,$8)`, [id, buyIn, stack, JSON.stringify(prizes), start, currency, reentries, late]);

before(async () => {
  if (!enabled) return;
  S = await startServer(3988, { seed: async (db) => {
    await inst(db, 'two-tables'); await inst(db, 'offline'); await inst(db, 'tabs'); await inst(db, 'both'); await inst(db, 'gold', { currency: 'gold', buyIn: 25 });
    await inst(db, 'late', { reentries: 1, stack: 1000 }); await inst(db, 'cancelled', { currency: 'gold', buyIn: 1000 });
  } });
});
after(async () => { await S?.stop(); });

// Everyone goes all-in or folds at random until someone wins.
function autoplay(p, tournId, aggression = 0.5) {
  p.sock.on('tableState', st => {
    const me = st?.seats.find(s => s.acting && s.name === p.name);
    if (!me) return;
    const go = Math.random() < aggression;
    setTimeout(() => p.sock.emit('sngAction', { sngId: tournId, action: go ? (me.toCall >= me.stack ? 'call' : 'raise') : me.toCall ? 'fold' : 'check', amount: 1e9 }), 20);
  });
}
async function until(fn, ms, what) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(200)) if (await fn()) return;
  assert.fail('timed out waiting for ' + what);
}
const admin = async () => { const a = await S.connect(); await emit(a, 'joinAdmin', { secret: S.SECRET }); return a; };
const sum = async (ps, c = 'royal') => Math.round((await Promise.all(ps.map(p => S.bal(p)))).reduce((a, b) => a + b[c], 0) * 100) / 100;

test('a Sit & Go deals its first hand, plays through the bubble and pays out in full', opts, async () => {
  const ps = []; for (let i = 0; i < 6; i++) ps.push(await S.player());
  let id;
  ps.forEach(p => p.sock.on('sngTableReady', d => { id = d.tournId; autoplay(p, id, 0.35); }));
  for (const p of ps) await emit(p.sock, 'sngJoin', { sngId: 'sng-low', buyIn: 2 }, 100);
  await until(() => ps[0].sock.seen.dealCards, 8000, 'the first cards');
  await until(() => ps.some(p => p.sock.seen.sngResult), 90000, 'a winner');
  await wait(500);
  assert.equal(await sum(ps), 60 - 12 + 11.4);             // 5% rake, everything else paid
  assert.equal(last(ps.find(p => p.sock.seen.sngResult).sock, 'sngResult').results.length, 6);
});

test('a two-table tournament merges tables without losing anyone, and pays the whole pool', opts, async () => {
  const a = await admin(), ps = [];
  for (let i = 0; i < 11; i++) { const p = await S.player(); ps.push(p); autoplay(p, 'two-tables', 0.4); await emit(p.sock, 'tournRegister', { tournId: 'two-tables' }, 60); }
  await emit(a, 'adminStartTournament', { secret: S.SECRET, tournId: 'two-tables' });
  await until(async () => (await S.db.query(`SELECT 1 FROM tournaments WHERE id='two-tables' AND status='finished'`)).rowCount, 150000, 'the tournament to finish');
  await wait(500);
  assert.equal(await sum(ps), 110 - 11 + 10.45);
  assert.equal((await S.db.query(`SELECT COUNT(*)::int c FROM tournament_entries WHERE tourn_id='two-tables' AND status='settled'`)).rows[0].c, 11);
  assert.equal((await S.db.query(`SELECT SUM(mtt_wins)::int w FROM users WHERE id = ANY($1)`, [ps.map(p => p.id)])).rows[0].w, 1);
});

test('players who are offline are blinded out, can come back, and still get paid', opts, async () => {
  const a = await admin(), ps = []; for (let i = 0; i < 4; i++) ps.push(await S.player());
  for (const p of ps) await emit(p.sock, 'tournRegister', { tournId: 'offline' }, 80);
  ps[3].sock.close();                                       // offline before the start
  await wait(200);
  await emit(a, 'adminStartTournament', { secret: S.SECRET, tournId: 'offline' }, 800);
  assert.equal(last(ps[0].sock, 'tableState').seats.length, 4);
  ps[3].sock = await S.connect(ps[3].token);                // comes back mid-game
  assert.equal(last(ps[3].sock, 'tournReconnected')?.tournId, 'offline');
  // Everyone leaves: the tournament must still finish by itself. Shove first to speed it up.
  ps.forEach(p => autoplay(p, 'offline', 0.9));
  await emit(ps[0].sock, 'returnToTable', { tableId: 'offline_table0' });
  await until(async () => {
    const st = last(a, 'tournState'); return st && ps.some(p => p.sock.seen.sngEliminated);
  }, 60000, 'someone to bust');
  const alive = ps.filter(p => !p.sock.seen.sngEliminated);
  alive.slice(1).forEach(p => p.sock.close());
  await until(async () => (await S.db.query(`SELECT 1 FROM tournaments WHERE id='offline' AND status='finished'`)).rowCount, 200000, 'the tournament to finish with absent players');
  await wait(500);
  assert.equal(await sum(ps), 40 - 4 + 3.8);
});

test('Gold tournaments pay whole Gold chips', opts, async () => {
  const a = await admin(), ps = []; for (let i = 0; i < 3; i++) { const p = await S.player(); ps.push(p); autoplay(p, 'gold', 0.8); await emit(p.sock, 'tournRegister', { tournId: 'gold' }, 80); }
  await emit(a, 'adminStartTournament', { secret: S.SECRET, tournId: 'gold' });
  await until(async () => (await S.db.query(`SELECT 1 FROM tournaments WHERE id='gold' AND status='finished'`)).rowCount, 90000, 'the tournament to finish');
  await wait(500);
  assert.equal(await sum(ps, 'gold'), 750000 - 75 + 71);
  assert.equal(await sum(ps), 30);
});

test('late entry and re-entry get a seat, add to the pool, and respect the limit', opts, async () => {
  const a = await admin(), ps = []; for (let i = 0; i < 3; i++) ps.push(await S.player());
  for (const p of ps.slice(0, 2)) await emit(p.sock, 'tournRegister', { tournId: 'late' }, 80);
  await emit(a, 'adminStartTournament', { secret: S.SECRET, tournId: 'late' }, 600);
  await emit(ps[2].sock, 'tournRegister', { tournId: 'late' }, 900);
  assert.equal(last(ps[2].sock, 'joinedTable').tableId, 'late_table0');
  assert.equal(last(ps[2].sock, 'tournState').prizePool, 2.85);
  ps.forEach(p => autoplay(p, 'late', 1));
  await emit(ps[0].sock, 'returnToTable', { tableId: 'late_table0' });
  await until(() => ps.some(p => p.sock.seen.sngEliminated), 30000, 'someone to bust');
  const out = ps.find(p => p.sock.seen.sngEliminated);
  const running = (await S.db.query(`SELECT status FROM tournaments WHERE id='late'`)).rows[0].status === 'running';
  if (running) {
    await emit(out.sock, 'tournRegister', { tournId: 'late' }); // the way round the limit
    assert.match(last(out.sock, 'error').message, /already played/);
    const before = (await S.bal(out)).royal;
    await emit(out.sock, 'tournReenter', { tournId: 'late' });
    if (last(out.sock, 'tournReentered')) assert.equal((await S.bal(out)).royal, before - 1);
  }
});

test('a second tab takes over the seat with its cards, and the player can still bust', opts, async () => {
  const a = await admin(), ps = []; for (let i = 0; i < 2; i++) { ps.push(await S.player()); await emit(ps[i].sock, 'tournRegister', { tournId: 'tabs' }, 80); }
  await emit(a, 'adminStartTournament', { secret: S.SECRET, tournId: 'tabs' }, 500);
  const first = ps[0].sock, dealt = last(first, 'dealCards').cards;
  ps[0].sock = await S.connect(ps[0].token);
  await wait(200);
  assert.deepEqual(last(ps[0].sock, 'dealCards').cards, dealt);
  assert.equal(last(ps[0].sock, 'tournReconnected').name, 'tabs');
  assert.equal(last(first, 'leaveConfirmed').movedTo, 'another window');
  ps.forEach(p => autoplay(p, 'tabs', 1));
  await emit(ps[0].sock, 'returnToTable', { tableId: 'tabs_table0' });
  await until(async () => (await S.db.query(`SELECT 1 FROM tournaments WHERE id='tabs' AND status='finished'`)).rowCount, 60000, 'the tournament to finish');
});

test('leaving one table does not take you away from another', opts, async () => {
  const a = await admin(), ps = []; for (let i = 0; i < 2; i++) { ps.push(await S.player(30)); await emit(ps[i].sock, 'tournRegister', { tournId: 'both' }, 80); }
  const c = await S.player(30);
  for (const p of [ps[0], c]) await emit(p.sock, 'joinTable', { tableId: 'midnight-velvet', buyIn: 10 }, 100);
  await wait(1500);
  await emit(a, 'adminStartTournament', { secret: S.SECRET, tournId: 'both' }, 300);
  await emit(ps[0].sock, 'requestLeave', { tableId: 'midnight-velvet' }, 100);   // mid-hand: waits
  // The tournament hand ends first. That must not use up the request.
  const turn = () => last(ps[1].sock, 'tableState').seats.find(s => s.acting)?.name;
  await emit((turn() === ps[0].name ? ps[0] : ps[1]).sock, 'playerAction', { tableId: 'both_table0', action: 'fold' }, 1200);
  const who = [ps[0], c].find(p => p.name === last(c.sock, 'tableState').seats.find(s => s.acting).name);
  await emit(who.sock, 'playerAction', { tableId: 'midnight-velvet', action: 'fold' }, 1500);
  assert.deepEqual(ps[0].sock.seen.leaveConfirmed.map(l => l.tableId), ['midnight-velvet']);
  assert.equal(last(ps[1].sock, 'tableState').seats.find(s => s.name === ps[0].name).sitOut, false);
});

test('cancelling through the admin API refunds everyone in the right currency', opts, async () => {
  const p = await S.player();
  await emit(p.sock, 'tournRegister', { tournId: 'cancelled' });
  assert.equal((await S.bal(p)).gold, 249000);
  const r = await S.api('/admin/tournaments/cancelled/cancel', {}, null, { 'x-admin-key': S.SECRET });
  assert.equal(r.ok, true);
  assert.deepEqual(await S.bal(p), { royal: 10, gold: 250000 });
});
