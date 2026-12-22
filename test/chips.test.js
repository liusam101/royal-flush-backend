// Chips must never be created from nothing. Runs a real server against a
// throwaway Postgres database:
//   TEST_DATABASE_URL=postgres://user:pass@localhost/some_empty_db npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { Pool } = require('pg');
const { io } = require('socket.io-client');

const DB_URL = process.env.TEST_DATABASE_URL;
const opts   = { skip: !DB_URL && 'TEST_DATABASE_URL not set' };
const PORT   = 3987, BASE = `http://127.0.0.1:${PORT}`, SECRET = 'test-only-admin-secret';
const run    = Date.now().toString(36);
const wait   = ms => new Promise(r => setTimeout(r, ms));
let server, db, n = 0, log = '';
const socks = [];

before(async () => {
  if (!DB_URL) return;
  db = new Pool({ connectionString: DB_URL });
  server = spawn(process.execPath, [path.join(__dirname, '../src/server.js')], {
    env: { ...process.env, DATABASE_URL: DB_URL, DB_SSL: 'false', PORT, ADMIN_SECRET: SECRET, JWT_SECRET: 'test-only' },
  });
  for (const s of [server.stdout, server.stderr]) s.on('data', d => { log += d; });
  for (let i = 0; i < 50 && !log.includes(`backend :${PORT}`); i++) await wait(200);
  assert.ok(log.includes(`backend :${PORT}`), log);
});
after(async () => { socks.forEach(s => s.close()); server?.kill(); await db?.end(); });

async function connect(token) {
  const s = io(BASE, { auth: token ? { token } : {}, forceNew: true });
  s.seen = {};
  s.onAny((e, d) => { (s.seen[e] ||= []).push(d); });
  socks.push(s);
  await new Promise(r => s.on('connect', r));
  await wait(200); // server attaches handlers after checking the token
  return s;
}
async function player() {
  const name = `p${run}${++n}`;
  const r = await fetch(`${BASE}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-forwarded-for': `10.1.0.${n}` },
    body: JSON.stringify({ username: name, email: `${name}@example.test`, password: 'test-password' }),
  });
  const { token, user } = await r.json();
  return { name, token, id: user.id, sock: await connect(token) };
}
async function bal(p) {
  const { rows: [u] } = await db.query('SELECT chips, gold_chips FROM users WHERE id=$1', [p.id]);
  return { royal: Number(u.chips), gold: Number(u.gold_chips) };
}
const last = (s, e) => s.seen[e]?.at(-1);
async function emit(s, e, d, ms = 400) { s.emit(e, d); await wait(ms); }

test('leaving or acting at a tournament table never pays tournament chips', opts, async () => {
  const ps = [];
  for (let i = 0; i < 6; i++) ps.push(await player());
  for (const p of ps) await emit(p.sock, 'sngJoin', { sngId: 'sng-micro', buyIn: 0.5, max: 6 }, 150);
  await wait(11500);
  const { tableId, tournId } = last(ps[0].sock, 'sngTableReady');
  await emit(ps[0].sock, 'returnToTable', { tableId }); // asks for the current table state
  const state = last(ps[0].sock, 'tableState');
  const actor = ps.find(p => p.name === state.seats.find(s => s.acting).name);
  await emit(actor.sock, 'playerAction', { tableId, action: 'fold' });
  for (const p of ps.slice(0, 4)) await emit(p.sock, 'leaveTable', { tableId });
  await wait(4500);
  for (const p of ps) assert.equal((await bal(p)).royal, 9.5);
  // The seats stay in play, so the tournament can still finish.
  assert.equal(last(ps[5].sock, 'tableState').seats.length, 6);
  await emit(ps[0].sock, 'rejoinTournament', { tournId });
  assert.equal(last(ps[0].sock, 'tournReconnected').tableId, tableId);
});

test('guests cannot enter Sit & Gos, and clients cannot set the price', opts, async () => {
  const guest = await connect(), p = await player();
  await emit(guest, 'sngJoin', { sngId: 'sng-low', buyIn: 2 });
  assert.equal(guest.seen.sngRegistered, undefined);
  for (const buyIn of [-5, 0.01, 'x']) await emit(p.sock, 'sngJoin', { sngId: 'sng-low', buyIn }, 200);
  assert.equal(p.sock.seen.sngRegistered, undefined);
  await emit(p.sock, 'sngJoin', { sngId: 'sng-low', buyIn: 2 });
  assert.equal(last(p.sock, 'sngLobbyUpdate').prizePool, 1.9);
  assert.equal((await bal(p)).royal, 8);
});

test('one balance cannot be spent from several tabs', opts, async () => {
  const p = await player(), tab2 = await connect(p.token), tab3 = await connect(p.token);
  // Same instant: a full-balance cash buy-in and a full-balance tournament entry.
  p.sock.emit('joinTable', { tableId: 'midnight-velvet', buyIn: 10 });
  tab2.emit('sngJoin', { sngId: 'sng-mid', buyIn: 10 });
  tab3.emit('joinTable', { tableId: 'midnight-velvet', buyIn: 10 });
  await wait(900);
  const wins = [p.sock, tab2, tab3].reduce((c, s) => c + (s.seen.joinedTable?.length || 0) + (s.seen.sngRegistered?.length || 0), 0);
  assert.equal(wins, 1);
  for (const s of [p.sock, tab3]) await emit(s, 'leaveTable', { tableId: 'midnight-velvet' });
  assert.equal((await bal(p)).royal, 10);
});

test('cash tables need an account and a real, affordable buy-in', opts, async () => {
  const guest = await connect(), p = await player();
  await emit(guest, 'joinTable', { tableId: 'grand-royal', playerName: 'x', buyIn: 1e6 });
  assert.equal(guest.seen.joinedTable, undefined);
  for (const buyIn of ['abc', null, -10, 11, Infinity]) await emit(p.sock, 'joinTable', { tableId: 'midnight-velvet', buyIn }, 200);
  assert.equal(p.sock.seen.joinedTable, undefined);
});

test('cancelled Gold tournaments refund Gold, not Barrel Chips', opts, async () => {
  const admin = await connect(), p = await player();
  await emit(admin, 'joinAdmin', { secret: SECRET });
  await emit(admin, 'adminCreateTournament', { secret: SECRET, config: { name: 'g', buyIn: 1000, currency: 'gold' } });
  const { id: tournId } = last(admin, 'tournCreated');
  await emit(p.sock, 'tournRegister', { tournId });
  assert.deepEqual(await bal(p), { royal: 10, gold: 249000 });
  await emit(admin, 'adminCancelTournament', { secret: SECRET, tournId });
  assert.deepEqual(await bal(p), { royal: 10, gold: 250000 });
});

test('unregistering refunds once, and only if you had entered', opts, async () => {
  const admin = await connect(), p = await player(), stranger = await player();
  await emit(admin, 'joinAdmin', { secret: SECRET });
  await emit(admin, 'adminCreateTournament', { secret: SECRET, config: { name: 'r', buyIn: 5 } });
  const { id: tournId } = last(admin, 'tournCreated');
  await emit(stranger.sock, 'tournUnregister', { tournId });
  assert.equal((await bal(stranger)).royal, 10);
  await emit(p.sock, 'tournRegister', { tournId });
  assert.equal((await bal(p)).royal, 5);
  for (let i = 0; i < 3; i++) p.sock.emit('tournUnregister', { tournId });
  await wait(600);
  assert.equal((await bal(p)).royal, 10);
});

for (const [tableId, currency, buyIn] of [['midnight-velvet', 'royal', 10], ['midnight-velvet-g', 'gold', 2000]]) {
  test(`${currency} cash play, a kick and leaving conserve chips (minus rake)`, opts, async () => {
    const admin = await connect(), a = await player(), b = await player();
    const start = (await bal(a))[currency] + (await bal(b))[currency];
    await emit(a.sock, 'joinTable', { tableId, buyIn });
    await emit(b.sock, 'joinTable', { tableId, buyIn }, 2200);
    for (let i = 0; i < 20 && !a.sock.seen.handResult; i++) {
      const seat = last(a.sock, 'tableState').seats.find(s => s.acting);
      const me = [a, b].find(p => p.name === seat.name);
      await emit(me.sock, 'playerAction', { tableId, action: seat.toCall > 0 ? 'call' : 'check' }, 120);
    }
    const { rake } = last(a.sock, 'handResult');
    await wait(500);
    await emit(admin, 'adminKickPlayer', { secret: SECRET, socketId: a.sock.id });
    a.sock.close();
    await emit(b.sock, 'leaveTable', { tableId }, 700);
    const end = (await bal(a))[currency] + (await bal(b))[currency];
    // Gold is whole chips, so a split pot may round down by one per player.
    assert.ok(end <= start - rake + 0.001 && end >= start - rake - (currency === 'gold' ? 2 : 0.001), `${start} → ${end}, rake ${rake}`);
  });
}
