import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DEFAULT_SETTINGS = {
  min_members: 10,
  duration_days: 15,
  grace_days: 3,
  renew_window_days: 3,
  warn_before_hours: 24,
  bot_capacity_default: 50,
  max_groups_per_user: 5,
  code_ttl_seconds: 300,
  code_max_attempts: 5,
  code_limit_per_phone_hour: 3,
  code_limit_per_ip_hour: 10,
  session_days: 30,
  donation: { enabled: false, text: '', link: '', show_panel: true, show_warning: true, show_renew: false },
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_login INTEGER,
  banned INTEGER NOT NULL DEFAULT 0,
  ban_reason TEXT
);
CREATE TABLE IF NOT EXISTS codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL,
  purpose TEXT NOT NULL,            -- 'user' | 'admin'
  hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  used INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_codes_phone ON codes(phone, purpose);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,               -- 'user' | 'admin'
  user_id INTEGER,
  admin_phone TEXT,
  csrf TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ip TEXT
);
CREATE TABLE IF NOT EXISTS admins (
  phone TEXT PRIMARY KEY,
  totp_secret TEXT,
  totp_confirmed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bots (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT,
  kind TEXT NOT NULL,               -- 'group' | 'verify'
  secret_enc TEXT NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0,
  capacity INTEGER,
  created_at INTEGER NOT NULL,
  last_seen INTEGER,
  info TEXT                         -- JSON: version, wa_version, uptime, groups, last_error, number
);
CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  jid TEXT,
  link TEXT NOT NULL,
  invite_code TEXT NOT NULL,
  name TEXT,
  size INTEGER,
  bot_id TEXT NOT NULL,
  status TEXT NOT NULL,             -- validating | joining | pending | active | suspended | rejected | failed | removed
  reason TEXT,
  created_at INTEGER NOT NULL,
  activated_at INTEGER,
  expires_at INTEGER,
  warned_for INTEGER,               -- valor de expires_at para o qual o aviso de 1 dia já foi enviado
  suspended_at INTEGER,
  removed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_groups_user ON groups(user_id);
CREATE INDEX IF NOT EXISTS idx_groups_bot ON groups(bot_id, status);
CREATE INDEX IF NOT EXISTS idx_groups_jid ON groups(jid);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id TEXT NOT NULL,
  type TEXT NOT NULL,               -- send_code | invite_info | join | leave | suspend | resume | notice
  payload TEXT NOT NULL,
  group_id INTEGER,
  status TEXT NOT NULL,             -- pending | sent | done | failed
  attempts INTEGER NOT NULL DEFAULT 0,
  result TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  sent_at INTEGER,
  done_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_orders_bot ON orders(bot_id, status);
CREATE TABLE IF NOT EXISTS renewals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  days INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT
);
CREATE TABLE IF NOT EXISTS banned_groups (
  jid TEXT PRIMARY KEY,
  reason TEXT,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  raw.exec(SCHEMA);

  const db = {
    raw,
    get: (sql, ...p) => raw.prepare(sql).get(...p),
    all: (sql, ...p) => raw.prepare(sql).all(...p),
    run: (sql, ...p) => raw.prepare(sql).run(...p),
    tx(fn) {
      raw.exec('BEGIN IMMEDIATE');
      try { const r = fn(); raw.exec('COMMIT'); return r; } catch (e) { raw.exec('ROLLBACK'); throw e; }
    },
    close: () => raw.close(),
  };

  db.getSettings = () => {
    const out = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    for (const r of db.all('SELECT key, value FROM settings')) {
      if (!(r.key in out)) continue;
      try { out[r.key] = JSON.parse(r.value); } catch { /* ignora valor inválido */ }
    }
    return out;
  };
  db.setSetting = (key, value) =>
    db.run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, JSON.stringify(value));
  db.audit = (actor, action, detail = {}) =>
    db.run('INSERT INTO audit(at,actor,action,detail) VALUES(?,?,?,?)', Date.now(), String(actor), action, JSON.stringify(detail));
  return db;
}
