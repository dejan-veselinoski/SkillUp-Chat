const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE  = path.join(DATA_DIR, 'chat.db');

let _db = null;

function ensureReady() {
  if (!_db) throw new Error('DB not initialized');
}

function persist() {
  fs.writeFileSync(DB_FILE, Buffer.from(_db.export()));
}

// Execute one or more statements with no params (schema setup etc.)
function exec(sql) {
  ensureReady();
  _db.exec(sql);
}

// Return all matching rows as an array of plain objects
function all(sql, params = []) {
  ensureReady();
  const stmt = _db.prepare(sql);
  if (params.length) stmt.bind(params);
  const rows = [];
  while (stmt.step()) rows.push(stmt.getAsObject());
  stmt.free();
  return rows;
}

// Return first matching row or null
function get(sql, params = []) {
  return all(sql, params)[0] || null;
}

// Execute a write statement; persists to disk and returns { lastInsertRowid, changes }
function run(sql, params = []) {
  ensureReady();
  _db.run(sql, params);
  const lastInsertRowid = _db.exec('SELECT last_insert_rowid()')[0]?.values?.[0]?.[0] ?? null;
  const changes = _db.getRowsModified();
  persist();
  return { lastInsertRowid, changes };
}

async function initDb() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

  const SQL = await initSqlJs();
  _db = fs.existsSync(DB_FILE)
    ? new SQL.Database(fs.readFileSync(DB_FILE))
    : new SQL.Database();

  _db.exec(`
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL UNIQUE,
      password  TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS messages (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL,
      content    TEXT,
      type       TEXT NOT NULL DEFAULT 'text',
      photo_url  TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS reactions (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL,
      user_id    INTEGER NOT NULL,
      emoji      TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(message_id, user_id, emoji),
      FOREIGN KEY (message_id) REFERENCES messages(id),
      FOREIGN KEY (user_id)    REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS documents (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id       INTEGER NOT NULL,
      original_name TEXT NOT NULL,
      stored_name   TEXT NOT NULL,
      file_url      TEXT NOT NULL,
      file_size     INTEGER,
      mime_type     TEXT,
      description   TEXT,
      created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      type       TEXT NOT NULL DEFAULT 'group',
      name       TEXT,
      avatar_url TEXT,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (created_by) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS conversation_members (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL,
      user_id         INTEGER NOT NULL,
      joined_at       DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(conversation_id, user_id),
      FOREIGN KEY (conversation_id) REFERENCES conversations(id),
      FOREIGN KEY (user_id)         REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS conversation_messages (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL,
      user_id         INTEGER NOT NULL,
      content         TEXT,
      type            TEXT NOT NULL DEFAULT 'text',
      photo_url       TEXT,
      file_name       TEXT,
      created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id),
      FOREIGN KEY (user_id)         REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS conversation_reactions (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL,
      user_id    INTEGER NOT NULL,
      emoji      TEXT NOT NULL,
      UNIQUE(message_id, user_id, emoji),
      FOREIGN KEY (message_id) REFERENCES conversation_messages(id),
      FOREIGN KEY (user_id)    REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS conversation_read_state (
      user_id               INTEGER NOT NULL,
      conversation_id       INTEGER NOT NULL,
      last_read_message_id  INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, conversation_id),
      FOREIGN KEY (user_id)         REFERENCES users(id),
      FOREIGN KEY (conversation_id) REFERENCES conversations(id)
    );
  `);

  persist();
  // Schema migrations
  try { _db.exec('ALTER TABLE messages ADD COLUMN file_name TEXT'); persist(); } catch(e) {}
  try { _db.exec('ALTER TABLE users ADD COLUMN avatar_url TEXT'); persist(); } catch(e) {}
  try { _db.exec('ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0'); persist(); } catch(e) {}
  // Seed admin
  try { _db.exec("UPDATE users SET is_admin = 1 WHERE LOWER(full_name) = 'dejan veselinoski'"); persist(); } catch(e) {}

  // Seed default SkillUp group if it doesn't exist
  const hasDefault = all('SELECT id FROM conversations WHERE is_default = 1');
  if (!hasDefault.length) {
    _db.run("INSERT INTO conversations (type, name, is_default) VALUES ('group', 'SkillUp', 1)");
    persist();
  }
  // Add all existing users to default group
  const defaultGroup = all('SELECT id FROM conversations WHERE is_default = 1')[0];
  if (defaultGroup) {
    const users = all('SELECT id FROM users');
    users.forEach(u => {
      try {
        _db.run(
          'INSERT OR IGNORE INTO conversation_members (conversation_id, user_id) VALUES (?, ?)',
          [defaultGroup.id, u.id]
        );
      } catch(_) {}
    });
    persist();
  }

  console.log('Database ready.');
}

module.exports = { initDb, all, get, run, exec };
