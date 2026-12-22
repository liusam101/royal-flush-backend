// ══════════════════════════════════════════════════════════════════════════
// Database — PostgreSQL connection pool
// Uses DATABASE_URL from Railway environment variables
// Falls back to JSON file if no DB configured (local dev)
// ══════════════════════════════════════════════════════════════════════════
const { Pool } = require('pg');

let pool = null;

function getPool() {
  if (!pool && process.env.DATABASE_URL) {
    const sslMode = process.env.DB_SSL === 'false' ? false : { rejectUnauthorized: false };
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: sslMode,
    });
    pool.on('error', (err) => {
      console.error('[DB] Unexpected pool error:', err.message);
    });
    console.log(`[DB] PostgreSQL pool created (SSL: ${sslMode === false ? 'disabled (private network)' : 'enabled, cert validation off'})`);
  }
  return pool;
}

// Run a query — returns rows
async function query(sql, params = []) {
  const p = getPool();
  if (!p) throw new Error('No database connection');
  const result = await p.query(sql, params);
  return result.rows;
}

// Run a query — returns first row or null
async function queryOne(sql, params = []) {
  const rows = await query(sql, params);
  return rows[0] || null;
}

// Initialize tables on startup
async function initDB() {
  const p = getPool();
  if (!p) {
    console.log('[DB] No DATABASE_URL — using JSON file fallback');
    return false;
  }
  try {
    await p.query(`
      CREATE TABLE IF NOT EXISTS users (
        id             TEXT PRIMARY KEY,
        username       TEXT UNIQUE NOT NULL,
        email          TEXT UNIQUE NOT NULL,
        password_hash  TEXT NOT NULL,
        chips          NUMERIC(12,2) DEFAULT 10.00,
        gold_chips     BIGINT DEFAULT 250000,
        created_at     BIGINT NOT NULL,
        last_login     BIGINT NOT NULL,
        banned         BOOLEAN DEFAULT FALSE,
        email_verified BOOLEAN DEFAULT FALSE,
        hands_played   INT DEFAULT 0,
        hands_won      INT DEFAULT 0,
        total_won      NUMERIC(12,2) DEFAULT 0,
        total_lost     NUMERIC(12,2) DEFAULT 0,
        vpip_count     INT DEFAULT 0,
        vpip_total     INT DEFAULT 0,
        pfr_count      INT DEFAULT 0,
        pfr_total      INT DEFAULT 0,
        showdown_wins  INT DEFAULT 0,
        showdown_total INT DEFAULT 0
      );
      -- Add stats columns to existing tables (safe if already exist)
      ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN DEFAULT FALSE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS hands_played   INT DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS hands_won      INT DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS total_won      NUMERIC(12,2) DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS total_lost     NUMERIC(12,2) DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS vpip_count     INT DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS vpip_total     INT DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS pfr_count      INT DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS pfr_total      INT DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS showdown_wins  INT DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS showdown_total INT DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS otp_code       VARCHAR(6);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS otp_expires    BIGINT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS last_bonus_day TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS last_bonus_at  TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS last_rc_day    TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS last_rc_at     TIMESTAMPTZ;
      -- MTT stats
      ALTER TABLE users ADD COLUMN IF NOT EXISTS mtt_played       INT NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS mtt_itm_count    INT NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS mtt_biggest_cash NUMERIC(12,2) NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS mtt_best_finish  INT;                          -- NULL = never played; lower = better
      ALTER TABLE users ADD COLUMN IF NOT EXISTS mtt_total_won    NUMERIC(12,2) NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS mtt_total_bought NUMERIC(12,2) NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS mtt_wins         INT NOT NULL DEFAULT 0;      -- 1st place finishes

      -- Bumped on password reset so older logins stop working.
      ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INT NOT NULL DEFAULT 0;

      -- Friends, avatars and play sessions, one row per user.
      CREATE TABLE IF NOT EXISTS social_data (
        user_id  TEXT PRIMARY KEY,
        friends  JSONB NOT NULL DEFAULT '[]',
        sessions JSONB NOT NULL DEFAULT '[]',
        avatar   TEXT
      );

      -- Every hand played, with cards. Needed to settle disputes.
      CREATE TABLE IF NOT EXISTS hands (
        hand_id  TEXT PRIMARY KEY,
        table_id TEXT NOT NULL,
        ts       BIGINT NOT NULL,
        players  TEXT[] NOT NULL,
        record   JSONB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_hands_ts      ON hands(ts);
      CREATE INDEX IF NOT EXISTS idx_hands_players ON hands USING GIN (players);

      CREATE TABLE IF NOT EXISTS sessions (
        token      TEXT PRIMARY KEY,
        user_id    TEXT NOT NULL REFERENCES users(id),
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS payments (
        session_id  TEXT PRIMARY KEY,
        user_id     TEXT NOT NULL,
        amount_usd  INT NOT NULL,
        gold_chips  BIGINT NOT NULL,
        royal_chips NUMERIC(12,2) NOT NULL,
        created_at  BIGINT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS users_email_idx    ON users(email);
      CREATE INDEX IF NOT EXISTS users_username_idx ON users(username);

      CREATE TABLE IF NOT EXISTS pushed_assets (
        type          TEXT PRIMARY KEY,
        name          TEXT,
        pushed_at     TEXT NOT NULL,
        data_url      TEXT,
        camera_radius TEXT
      );

      CREATE TABLE IF NOT EXISTS email_tokens (
        token      TEXT PRIMARY KEY,
        type       TEXT NOT NULL,
        user_id    TEXT NOT NULL,
        email      TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        used       BOOLEAN DEFAULT FALSE
      );
      -- Required for ON CONFLICT (user_id, type) UPSERT in email.js
      CREATE UNIQUE INDEX IF NOT EXISTS email_tokens_user_type_idx ON email_tokens (user_id, type);

      CREATE TABLE IF NOT EXISTS rg_limits (
        user_id            TEXT PRIMARY KEY,
        deposit_daily      NUMERIC,
        deposit_weekly     NUMERIC,
        deposit_monthly    NUMERIC,
        loss_daily         NUMERIC,
        session_mins       NUMERIC,
        self_excluded      BOOLEAN NOT NULL DEFAULT false,
        self_exclude_until BIGINT,
        cooloff_until      BIGINT,
        reality_check_mins INTEGER NOT NULL DEFAULT 60,
        pending_limits     JSONB NOT NULL DEFAULT 'null',
        deposits           JSONB NOT NULL DEFAULT '[]',
        sessions           JSONB NOT NULL DEFAULT '[]',
        losses             JSONB NOT NULL DEFAULT '[]'
      );

      CREATE TABLE IF NOT EXISTS tournament_entries (
        id         SERIAL PRIMARY KEY,
        tourn_id   TEXT NOT NULL,
        user_id    TEXT NOT NULL,
        username   TEXT,
        buy_in     NUMERIC(12,2) NOT NULL,
        prize      NUMERIC(12,2) NOT NULL DEFAULT 0,
        status     TEXT NOT NULL DEFAULT 'active',
        created_at TIMESTAMPTZ DEFAULT now(),
        updated_at TIMESTAMPTZ DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_tournament_entries_status ON tournament_entries(status);

      CREATE TABLE IF NOT EXISTS user_achievements (
        user_id        TEXT NOT NULL,
        achievement_id TEXT NOT NULL,
        unlocked_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
        metadata       JSONB,
        PRIMARY KEY (user_id, achievement_id)
      );
      CREATE INDEX IF NOT EXISTS idx_user_achievements_user ON user_achievements(user_id);

      CREATE TABLE IF NOT EXISTS tournament_templates (
        id                  TEXT PRIMARY KEY,
        name                TEXT NOT NULL,
        buy_in              NUMERIC(12,2) NOT NULL,
        starting_stack      INT NOT NULL DEFAULT 5000,
        blind_mins          INT NOT NULL DEFAULT 10,
        max_players         INT NOT NULL DEFAULT 100,
        guarantee           NUMERIC(12,2) NOT NULL DEFAULT 0,
        prize_structure     JSONB NOT NULL,
        recurrence_type     TEXT NOT NULL DEFAULT 'once',
        recurrence_interval INT,
        recurrence_time     TEXT,
        late_reg_mins       INT NOT NULL DEFAULT 60,
        enabled             BOOLEAN NOT NULL DEFAULT true,
        created_at          TIMESTAMPTZ DEFAULT now(),
        updated_at          TIMESTAMPTZ DEFAULT now()
      );
      ALTER TABLE tournament_templates ADD COLUMN IF NOT EXISTS late_reg_mins INT NOT NULL DEFAULT 60;
      ALTER TABLE tournament_templates ADD COLUMN IF NOT EXISTS reentries_allowed INT NOT NULL DEFAULT 0;

      CREATE TABLE IF NOT EXISTS tournaments (
        id              TEXT PRIMARY KEY,
        template_id     TEXT REFERENCES tournament_templates(id) ON DELETE SET NULL,
        name            TEXT NOT NULL,
        buy_in          NUMERIC(12,2) NOT NULL,
        starting_stack  INT NOT NULL,
        blind_mins      INT NOT NULL,
        max_players     INT NOT NULL,
        guarantee       NUMERIC(12,2) NOT NULL DEFAULT 0,
        prize_structure JSONB NOT NULL,
        start_time      TIMESTAMPTZ NOT NULL,
        status          TEXT NOT NULL DEFAULT 'scheduled',
        late_reg_mins   INT NOT NULL DEFAULT 60,
        registered      INT NOT NULL DEFAULT 0,
        created_at      TIMESTAMPTZ DEFAULT now(),
        updated_at      TIMESTAMPTZ DEFAULT now()
      );
      ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS late_reg_mins INT NOT NULL DEFAULT 60;
      ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS reentries_allowed INT NOT NULL DEFAULT 0;
      -- Currency: 'royal' (Barrel Chips) or 'gold' (Gold Chips). Drives which
      -- wallet is debited on register and credited on payout.
      ALTER TABLE tournaments           ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'royal';
      ALTER TABLE tournament_templates  ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'royal';
      ALTER TABLE tournament_entries    ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'royal';
      CREATE INDEX IF NOT EXISTS idx_tournaments_status ON tournaments(status);
      CREATE INDEX IF NOT EXISTS idx_tournaments_start_time ON tournaments(start_time);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_tournaments_template_start
        ON tournaments(template_id, start_time) WHERE template_id IS NOT NULL;

      -- Anti-cheat: durable ban list. Replaces the JSON-file store that lived
      -- on Railway's ephemeral /tmp and was wiped on every deploy.
      CREATE TABLE IF NOT EXISTS ac_bans (
        id         SERIAL PRIMARY KEY,
        ban_type   TEXT NOT NULL,          -- 'ip' | 'name' | 'fp'
        value      TEXT NOT NULL,          -- ip / lowercased name / fingerprint
        reason     TEXT,
        created_at TIMESTAMPTZ DEFAULT now(),
        UNIQUE (ban_type, value)
      );

      -- Anti-cheat: durable alert history for the admin review workflow.
      -- user_id matches users.id (TEXT). Alerts are keyed by their existing
      -- generated id string. ts is kept as ms epoch to match runtime code.
      CREATE TABLE IF NOT EXISTS ac_alerts (
        id            TEXT PRIMARY KEY,
        user_id       TEXT,
        player_name   TEXT,
        type          TEXT NOT NULL,
        severity      INT NOT NULL,
        severity_name TEXT,
        detail        TEXT,
        data          JSONB,
        reviewed      BOOLEAN DEFAULT FALSE,
        action        TEXT,
        admin_note    TEXT,
        ts            BIGINT NOT NULL,
        created_at    TIMESTAMPTZ DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_ac_alerts_user     ON ac_alerts(user_id);
      CREATE INDEX IF NOT EXISTS idx_ac_alerts_reviewed ON ac_alerts(reviewed);
      CREATE INDEX IF NOT EXISTS idx_ac_alerts_severity ON ac_alerts(severity);
    `);
    console.log('[DB] Tables ready');
    return true;
  } catch(e) {
    console.error('[DB] Init error:', e.message);
    return false;
  }
}

async function withTransaction(fn) {
  const p = getPool();
  if (!p) throw new Error('No database connection');
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { query, queryOne, initDB, getPool, withTransaction };
