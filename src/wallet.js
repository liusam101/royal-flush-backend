// src/wallet.js — the only place that decides what a player can spend.
//
// Cash-table buy-ins are NOT debited from the DB at join time (so a crash can't
// lose them). Instead each seat has a "stake": the part of the DB balance that
// is sitting on that table as of the last settlement. Spendable money is always
//     DB balance − sum of the player's stakes
// Stakes are keyed by user, not by connection, so extra tabs share one balance.
//
// Stakes and locks live in memory: this assumes a single server instance.
const { updateChips, debitChips, getUser } = require('./auth');
const { withTransaction, getPool } = require('./db');
const { roundMoney, moneyNonZero } = require('./money');

const stakes = new Map(); // `${userId}|${tableId}` → { userId, currency, amount }
const tails  = new Map(); // userId → promise for the last queued operation

const keyOf = (userId, tableId) => `${userId}|${tableId}`;
// Gold is a whole-number column; round down so rounding can never add chips.
const toUnits = (x, currency) => (currency === 'gold' ? Math.floor(Number(x) + 1e-6) : roundMoney(x));

// Run fn once every earlier operation for these users has finished.
// Queueing is synchronous, so multi-user locks cannot deadlock. Do not nest.
function withUserLock(userIds, fn) {
  const ids  = [...new Set(userIds)];
  const run  = Promise.all(ids.map(id => tails.get(id))).then(fn);
  const tail = run.catch(() => {});
  ids.forEach(id => tails.set(id, tail));
  tail.then(() => ids.forEach(id => { if (tails.get(id) === tail) tails.delete(id); }));
  return run;
}

function hasStake(userId, currency) {
  for (const s of stakes.values()) if (s.userId === userId && s.currency === currency) return true;
  return false;
}
function reserved(userId, currency) {
  let sum = 0;
  for (const s of stakes.values()) if (s.userId === userId && s.currency === currency) sum += s.amount;
  return roundMoney(sum);
}
const seatedAt = (userId, tableId) => stakes.has(keyOf(userId, tableId));
function reserve(userId, tableId, currency, amount) {
  stakes.set(keyOf(userId, tableId), { userId, currency, amount: toUnits(amount, currency) });
}

async function balance(userId, currency) {
  const u = await getUser(userId);
  return u ? (currency === 'gold' ? u.goldChips : u.chips) : 0;
}
// Call inside withUserLock.
async function available(userId, currency) {
  return roundMoney((await balance(userId, currency)) - reserved(userId, currency));
}
// Take money for a tournament entry. Call inside withUserLock. Throws if short.
async function charge(userId, amount, currency, client = null) {
  const ok = await debitChips(userId, amount, currency, reserved(userId, currency), client);
  if (!ok) throw Object.assign(new Error('Insufficient balance for this buy-in.'), { code: 'INSUFFICIENT' });
}
function credit(userId, amount, currency, client = null) {
  return currency === 'gold' ? updateChips(userId, 0, amount, client) : updateChips(userId, amount, 0, client);
}

// Write stack changes to the DB, all or nothing. `final` gives up the seat.
// Entries without a stake (not a cash seat) are ignored. Returns userId → delta.
function settle(tableId, entries) {
  return withUserLock(entries.map(e => e.userId), async () => {
    const changes = [];
    for (const e of entries) {
      const stake = stakes.get(keyOf(e.userId, tableId));
      if (!stake) continue;
      const amount = toUnits(e.stack, stake.currency);
      changes.push({ ...e, stake, amount, delta: roundMoney(amount - stake.amount) });
    }
    const writes = changes.filter(c => moneyNonZero(c.delta));
    if (writes.length && getPool()) {
      await withTransaction(async (client) => {
        for (const c of writes) await credit(c.userId, c.delta, c.stake.currency, client);
      });
    } else {
      for (const c of writes) await credit(c.userId, c.delta, c.stake.currency);
    }
    for (const c of changes) {
      if (c.final) stakes.delete(keyOf(c.userId, tableId));
      else c.stake.amount = c.amount;
    }
    return new Map(changes.map(c => [c.userId, c.delta]));
  });
}

module.exports = { withUserLock, hasStake, seatedAt, reserved, reserve, balance, available, charge, credit, settle };
