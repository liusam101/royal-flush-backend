const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startServer, last, emit, wait, opts, enabled } = require('./helpers');

let S;
const WH = 'whsec_test_only';
before(async () => { if (enabled) S = await startServer(3989, { env: { STRIPE_SECRET_KEY: 'sk_test_unused', STRIPE_WEBHOOK_SECRET: WH, SITE_URL: 'https://site.test' } }); });
after(async () => { await S?.stop(); });

test('badly formed messages cannot crash the server', opts, async () => {
  const guest = await S.connect(), p = await S.player();
  const events = ['joinTable', 'playerAction', 'sngTableJoin', 'sitOut', 'returnToTable', 'requestSitOut', 'cancelSitOut', 'leaveTable', 'requestLeave', 'cancelLeave',
    'chatMessage', 'tournRegister', 'tournReenter', 'rejoinTournament', 'tournUnregister', 'sngJoin', 'sngAction', 'requestTimeBank', 'ritResponse', 'muckOrShow',
    'rabbitHunt', 'calcEquity', 'joinAdmin', 'adminCreateTournament', 'adminStartTournament', 'adminFillWithBots', 'adminCancelTournament', 'adminPauseTournament',
    'adminBroadcast', 'adminKickPlayer', 'adminPushAsset'];
  const junk = [undefined, null, 5, 'x', [], { tableId: '__proto__', tournId: '__proto__', sngId: '__proto__' }, { tableId: {}, tournId: [], message: {} },
    { tableId: 'constructor', message: null }, { tableId: 'midnight-velvet', buyIn: {}, action: {}, message: 7, holeCards: 'x', board: 1 }];
  for (const s of [guest, p.sock]) for (const e of events) for (const d of junk) s.emit(e, d);
  await wait(1500);
  assert.equal((await fetch(S.base + '/')).status, 200);
  assert.equal(S.log.includes('[Unhandled]'), false);
  for (const [path, body] of [['/api/auth/login', { email: {}, password: [] }], ['/api/auth/register', { username: 5, email: [], password: {} }], ['/api/auth/forgot-password', { email: {} }], ['/api/auth/reset-password', { token: {}, password: 5 }]])
    assert.ok((await S.api(path, body, null, { 'x-forwarded-for': '10.200.0.1' })).status < 500, path);
});

test('only admins receive admin alerts', opts, async () => {
  const p = await S.player(), admin = await S.connect();
  await emit(admin, 'joinAdmin', { secret: S.SECRET });
  await emit(p.sock, 'returnToTable', { tableId: 'admin' });
  await emit(admin, 'adminCreateTournament', { secret: S.SECRET, config: { name: 'x', buyIn: 1 } });
  assert.ok(admin.seen.tournCreated);
  assert.equal(p.sock.seen.tournCreated, undefined);
});

test('you can only chat at a table where you are sitting', opts, async () => {
  const a = await S.player(), b = await S.player();
  await emit(a.sock, 'joinTable', { tableId: 'midnight-velvet', buyIn: 10 });
  await emit(b.sock, 'returnToTable', { tableId: 'midnight-velvet' });
  await emit(b.sock, 'chatMessage', { tableId: 'midnight-velvet', message: 'hi' });
  assert.equal(a.sock.seen.chatMessage, undefined);
  await emit(a.sock, 'leaveTable', { tableId: 'midnight-velvet' });
});

test('resetting a password signs out old logins, and the link works once', opts, async () => {
  const p = await S.player();
  assert.equal((await S.api('/api/auth/me', null, p.token)).ok, true);
  await S.api('/api/auth/forgot-password', { email: p.email });
  assert.match(S.log, /https:\/\/site\.test\/\?reset=[0-9a-f]{64}/); // a page that exists
  const token = S.log.match(/\?reset=([0-9a-f]{64})/)[1];
  const tries = await Promise.all([1, 2].map(i => S.api('/api/auth/reset-password', { token, password: 'new-password-' + i })));
  assert.equal(tries.filter(t => t.ok).length, 1);
  assert.equal((await S.api('/api/auth/me', null, p.token)).status, 401);
});

test('a second reset email within a minute is not sent', opts, async () => {
  const p = await S.player();
  for (let i = 0; i < 3; i++) await S.api('/api/auth/forgot-password', { email: p.email });
  assert.equal(S.log.split(`To: ${p.email}\nSubject: 🔑`).length - 1, 1);
});

test('self-exclusion blocks tables, tournaments and purchases, and cannot be shortened', opts, async () => {
  const p = await S.player();
  await S.api('/api/auth/rg/self-exclude', { days: 30 }, p.token);
  await S.api('/api/auth/rg/self-exclude', { days: 1 }, p.token);
  const { rg } = await S.api('/api/auth/rg', null, p.token);
  assert.ok(rg.status.selfExcludeUntil > Date.now() + 29 * 86400e3);
  await emit(p.sock, 'joinTable', { tableId: 'midnight-velvet', buyIn: 10 });
  await emit(p.sock, 'sngJoin', { sngId: 'sng-micro', buyIn: 0.5 });
  assert.equal(p.sock.seen.joinedTable, undefined);
  assert.equal(p.sock.seen.sngRegistered, undefined);
  assert.equal((await S.api('/api/payment/checkout', { packageId: 'rc-25' }, p.token)).status, 403);
});

test('limits count purchases, not table buy-ins, and take a day to loosen', opts, async () => {
  const p = await S.player();
  await S.api('/api/auth/rg/limits', { depositDaily: 20 }, p.token);
  for (let i = 0; i < 3; i++) { // three $10 buy-ins would have used up a $20 limit
    await emit(p.sock, 'joinTable', { tableId: 'midnight-velvet', buyIn: 10 }, 300);
    await emit(p.sock, 'leaveTable', { tableId: 'midnight-velvet' }, 300);
  }
  assert.equal(p.sock.seen.joinedTable.length, 3);
  assert.match((await S.api('/api/payment/checkout', { packageId: 'rc-25' }, p.token)).error, /daily deposit limit/);
  await S.api('/api/auth/rg/limits', { depositDaily: null }, p.token);
  assert.equal((await S.api('/api/auth/rg', null, p.token)).rg.limits.depositDaily, 20);
  assert.equal((await S.api('/api/auth/rg/limits', { depositDaily: 'abc' }, p.token)).ok, false);
});

test('a Stripe payment is credited exactly once and counts toward deposit limits', opts, async () => {
  const p = await S.player();
  const body = JSON.stringify({ id: 'evt_1', object: 'event', type: 'checkout.session.completed', data: { object: { id: 'cs_' + p.id, payment_status: 'paid', amount_total: 2500, metadata: { userId: p.id, packageId: 'rc-25' } } } });
  const t = Math.floor(Date.now() / 1000);
  const sig = `t=${t},v1=${crypto.createHmac('sha256', WH).update(`${t}.${body}`).digest('hex')}`;
  const send = (s) => fetch(S.base + '/api/payment/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'stripe-signature': s }, body });
  assert.equal((await send('t=1,v1=bad')).status, 400);
  const rs = await Promise.all([send(sig), send(sig), send(sig)]);
  assert.deepEqual(rs.map(r => r.status), [200, 200, 200], S.log.slice(-600));
  assert.deepEqual(await S.bal(p), { royal: 35, gold: 500000 });
  assert.equal((await S.api('/api/auth/rg', null, p.token)).rg.usage.depositedToday, 25);
});

test('the free Barrel Chip: one per 24 hours, only with $1 or less', opts, async () => {
  const claim = p => S.api('/api/auth/rc-claim', {}, p.token);
  const rich = await S.player(1.01), poor = await S.player(1);
  assert.equal((await claim(rich)).reason, 'balance');
  assert.equal((await S.bal(rich)).royal, 1.01);
  assert.equal((await S.api('/api/auth/rc-claim/status', null, poor.token)).available, true);
  const tries = await Promise.all([1, 2, 3].map(() => claim(poor)));
  assert.equal(tries.filter(t => t.ok).length, 1);
  assert.equal((await S.bal(poor)).royal, 2);
  const setClaim = (hours) => S.db.query(`UPDATE users SET chips=0, last_rc_at = NOW() - $1 * INTERVAL '1 hour' WHERE id=$2`, [hours, poor.id]);
  await setClaim(23);                                   // even if it is a new calendar day
  const early = await claim(poor);
  assert.equal(early.reason, 'cooldown');
  assert.ok(early.nextClaimAt > Date.now());
  await setClaim(24.1);
  assert.equal((await claim(poor)).ok, true);
});

test('chips on a table count toward the free-chip balance limit', opts, async () => {
  const p = await S.player(10);
  await emit(p.sock, 'joinTable', { tableId: 'midnight-velvet', buyIn: 10 });
  assert.ok(p.sock.seen.joinedTable);
  assert.equal((await S.api('/api/auth/rc-claim', {}, p.token)).reason, 'balance');
  await emit(p.sock, 'leaveTable', { tableId: 'midnight-velvet' });
});

test('the daily Gold bonus pays once', opts, async () => {
  const p = await S.player();
  await Promise.all([1, 2, 3].map(() => S.api('/api/auth/daily-bonus/claim', {}, p.token)));
  assert.equal((await S.bal(p)).gold, 251250);
});

test('friends, avatars and hand history survive a restart', opts, async () => {
  const a = await S.player(), b = await S.player();
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  await S.api('/api/auth/friends/add', { username: b.name }, a.token);
  assert.equal((await S.api('/api/auth/avatar', { image: png }, a.token)).ok, true);
  assert.equal((await S.api('/api/auth/avatar', { image: 'data:image/png;base64,x" onerror="alert(1)' }, b.token)).status, 400);
  await emit(a.sock, 'joinTable', { tableId: 'midnight-velvet', buyIn: 10 });
  await emit(b.sock, 'joinTable', { tableId: 'midnight-velvet', buyIn: 10 }, 1600);
  const who = last(a.sock, 'tableState').seats.find(s => s.acting).name === a.name ? a : b;
  await emit(who.sock, 'playerAction', { tableId: 'midnight-velvet', action: 'fold' }, 600);
  await S.kill(); await S.boot();
  assert.equal((await S.api('/api/auth/friends', null, b.token)).friends[0].username, a.name);
  assert.equal((await S.api('/api/auth/avatar/' + a.id)).avatar, png);
  const r = await fetch(`${S.base}/admin/hands?player=${a.name}`, { headers: { 'x-admin-key': S.SECRET } });
  const [hand] = await r.json();
  assert.equal(hand.seats.length, 2);
  assert.equal(hand.seats[0].cards.length, 2);
});

test('banning someone removes them at once and unbanning restores them', opts, async () => {
  const p = await S.player(), key = { 'x-admin-key': S.SECRET };
  await emit(p.sock, 'joinTable', { tableId: 'midnight-velvet', buyIn: 10 });
  assert.equal((await S.api('/admin/anticheat/ban', { type: 'name' }, null, key)).status, 400);
  await S.api('/admin/anticheat/ban', { type: 'name', value: p.name }, null, key);
  await wait(300);
  assert.equal(p.sock.connected, false);
  assert.equal((await S.bal(p)).royal, 10);
  assert.equal((await S.api('/api/auth/me', null, p.token)).status, 401);
  await fetch(S.base + '/admin/anticheat/ban', { method: 'DELETE', headers: { ...key, 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'name', value: p.name }) });
  assert.equal((await S.api('/api/auth/me', null, p.token)).ok, true);
});

test('production refuses to run without a database', opts, async () => {
  const { spawnSync } = require('node:child_process');
  const r = spawnSync(process.execPath, [require('node:path').join(__dirname, '../src/server.js')], { timeout: 15000,
    env: { ...process.env, NODE_ENV: 'production', DATABASE_URL: 'postgres://x@127.0.0.1:1/none', DB_SSL: 'false', ADMIN_SECRET: 'x', JWT_SECRET: 'y', PORT: '3990' } });
  assert.equal(r.status, 1);
});
