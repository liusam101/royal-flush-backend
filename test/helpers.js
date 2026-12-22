// Starts a real server on its own throwaway database.
// TEST_DATABASE_URL must point at a Postgres server where we may create databases.
const { spawn } = require('node:child_process');
const path = require('node:path');
const { Pool } = require('pg');
const { io } = require('socket.io-client');

const ROOT_URL = process.env.TEST_DATABASE_URL;
const SECRET = 'test-only-admin-secret';
const wait = ms => new Promise(r => setTimeout(r, ms));

async function startServer(port, { env = {}, seed } = {}) {
  const name = `rf_test_${port}_${Date.now()}`;
  const root = new Pool({ connectionString: ROOT_URL });
  await root.query(`CREATE DATABASE ${name}`);
  const url = new URL(ROOT_URL); url.pathname = '/' + name;
  const db = new Pool({ connectionString: url.href });
  const socks = [], base = `http://127.0.0.1:${port}`;
  const ctx = { db, base, log: '', SECRET, wait };
  let child, n = 0;

  ctx.boot = async () => {
    ctx.log = '';
    child = spawn(process.execPath, [path.join(__dirname, '../src/server.js')], {
      env: { ...process.env, DATABASE_URL: url.href, DB_SSL: 'false', PORT: port, ADMIN_SECRET: SECRET,
             JWT_SECRET: 'test-only', HAND_GAP_MS: '600', SITOUT_FOLD_MS: '300', ...env },
    });
    ctx.exited = new Promise(r => child.on('exit', r));
    for (const s of [child.stdout, child.stderr]) s.on('data', d => { ctx.log += d; });
    for (let i = 0; i < 75 && !ctx.log.includes(`backend :${port}`); i++) await wait(200);
    if (!ctx.log.includes(`backend :${port}`)) throw new Error('server did not start:\n' + ctx.log);
  };
  ctx.kill = async () => { child.kill('SIGKILL'); await ctx.exited; };
  await ctx.boot();
  if (seed) { await seed(db); await ctx.kill(); await ctx.boot(); }

  ctx.connect = async (token) => {
    const s = io(base, { auth: token ? { token } : {}, forceNew: true, reconnection: false });
    s.seen = {};
    s.onAny((e, d) => { (s.seen[e] ||= []).push(d); });
    socks.push(s);
    await new Promise(r => s.on('connect', r));
    await wait(200);
    return s;
  };
  ctx.api = async (p, body, token, headers = {}) => {
    const r = await fetch(base + p, { method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }), ...headers },
      body: body && JSON.stringify(body) });
    return { status: r.status, ...(await r.json().catch(() => ({}))) };
  };
  ctx.player = async (chips) => {
    const name = `p${Date.now().toString(36)}${++n}`;
    const { token, user } = await ctx.api('/api/auth/register',
      { username: name, email: `${name}@example.test`, password: 'test-password' }, null, { 'x-forwarded-for': `10.1.${n >> 8}.${n & 255}` });
    if (chips != null) await db.query('UPDATE users SET chips=$1 WHERE id=$2', [chips, user.id]);
    return { name, token, id: user.id, email: user.email, sock: await ctx.connect(token) };
  };
  ctx.bal = async (p) => {
    const { rows: [u] } = await db.query('SELECT chips, gold_chips FROM users WHERE id=$1', [p.id]);
    return { royal: Number(u.chips), gold: Number(u.gold_chips) };
  };
  ctx.stop = async () => {
    socks.forEach(s => s.close());
    await ctx.kill().catch(() => {});
    await db.end();
    await root.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await root.end();
  };
  return ctx;
}
const last = (s, e) => s.seen[e]?.at(-1);
const emit = async (s, e, d, ms = 400) => { s.emit(e, d); await wait(ms); };
const opts = { skip: !ROOT_URL && 'TEST_DATABASE_URL not set' };
module.exports = { startServer, last, emit, wait, opts, enabled: !!ROOT_URL };
