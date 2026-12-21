const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { hashPassword, pickAvatarColor } = require('./security');

function toPgPlaceholders(sql) {
  let out = '';
  let idx = 1;
  let inSingle = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'") {
      if (inSingle && sql[i + 1] === "'") {
        out += "''";
        i += 1;
        continue;
      }
      inSingle = !inSingle;
      out += ch;
    } else if (ch === '?' && !inSingle) {
      out += `$${idx}`;
      idx += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

function createSqliteAdapter(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const raw = new DatabaseSync(dbPath);
  raw.exec('PRAGMA journal_mode = WAL;');

  return {
    isPostgres: false,
    raw,
    async exec(sql) {
      raw.exec(sql);
    },
    async get(sql, ...params) {
      return raw.prepare(sql).get(...params) || null;
    },
    async all(sql, ...params) {
      return raw.prepare(sql).all(...params);
    },
    async run(sql, ...params) {
      const info = raw.prepare(sql).run(...params);
      return { changes: info.changes || 0 };
    },
    async close() {
      raw.close();
    }
  };
}

function createPostgresAdapter(connectionString) {
  const pg = require('pg');
  // Parse BIGINT (OID 20) as JS Number so timestamps and counts match SQLite
  pg.types.setTypeParser(20, (val) => (val === null ? null : Number(val)));

  const isLocal = /localhost|127\.0\.0\.1|sslmode=disable/i.test(connectionString);
  const pool = new pg.Pool({
    connectionString,
    ssl: isLocal ? false : { rejectUnauthorized: false },
    max: 10
  });

  return {
    isPostgres: true,
    pool,
    async exec(sql) {
      await pool.query(sql);
    },
    async get(sql, ...params) {
      const res = await pool.query(toPgPlaceholders(sql), params);
      return res.rows[0] || null;
    },
    async all(sql, ...params) {
      const res = await pool.query(toPgPlaceholders(sql), params);
      return res.rows;
    },
    async run(sql, ...params) {
      const res = await pool.query(toPgPlaceholders(sql), params);
      return { changes: res.rowCount || 0 };
    },
    async close() {
      await pool.end();
    }
  };
}

async function createDatabase({ dbPath, databaseUrl } = {}) {
  const connStr = databaseUrl !== undefined ? databaseUrl : process.env.DATABASE_URL;
  const usePg = Boolean(connStr && connStr.trim());
  const db = usePg ? createPostgresAdapter(connStr.trim()) : createSqliteAdapter(dbPath);

  const blobType = usePg ? 'BYTEA' : 'BLOB';

  await db.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      display_name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      bio TEXT DEFAULT '',
      avatar_color TEXT NOT NULL,
      avatar_media_id TEXT,
      is_bot INTEGER DEFAULT 0,
      is_private INTEGER DEFAULT 0,
      read_receipts_enabled INTEGER DEFAULT 1,
      show_presence INTEGER DEFAULT 1,
      last_seen_at BIGINT NOT NULL,
      created_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      user_agent TEXT DEFAULT '',
      created_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      user1_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      user2_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      is_group INTEGER DEFAULT 0,
      title TEXT DEFAULT '',
      vanish_mode INTEGER DEFAULT 0,
      request_state INTEGER DEFAULT 0,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      theme TEXT
    );

    CREATE TABLE IF NOT EXISTS conversation_members (
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT DEFAULT 'member',
      hidden INTEGER DEFAULT 0,
      muted INTEGER DEFAULT 0,
      pinned INTEGER DEFAULT 0,
      archived INTEGER DEFAULT 0,
      folder TEXT,
      joined_at BIGINT NOT NULL,
      PRIMARY KEY (conversation_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint TEXT UNIQUE NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_agent TEXT DEFAULT '',
      created_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS follows (
      follower_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      followee_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT DEFAULT 'accepted',
      created_at BIGINT NOT NULL,
      PRIMARY KEY (follower_id, followee_id)
    );

    CREATE TABLE IF NOT EXISTS media_files (
      id TEXT PRIMARY KEY,
      uploader_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      original_name TEXT DEFAULT '',
      size_bytes INTEGER NOT NULL,
      duration_ms INTEGER DEFAULT 0,
      data ${blobType},
      created_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      body TEXT DEFAULT '',
      media_id TEXT REFERENCES media_files(id) ON DELETE SET NULL,
      reply_to_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
      reactions_json TEXT DEFAULT '{}',
      is_deleted INTEGER DEFAULT 0,
      is_vanish INTEGER DEFAULT 0,
      edited_at BIGINT,
      read_at BIGINT,
      created_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS scheduled_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      scheduled_for BIGINT NOT NULL,
      created_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      user_id TEXT UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS blocked_users (
      blocker_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at BIGINT NOT NULL,
      PRIMARY KEY (blocker_id, blocked_id)
    );

    CREATE TABLE IF NOT EXISTS pending_registrations (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE NOT NULL,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      avatar_color TEXT NOT NULL,
      otp_hash TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      otp_expires_at BIGINT NOT NULL,
      last_sent_at BIGINT NOT NULL,
      created_at BIGINT NOT NULL
    );
  `);

  if (!usePg) {
    await migrateSqliteConversationsTable(db);
    await migrateSqliteColumns(db);
    await db.exec('PRAGMA foreign_keys = ON;');
  } else {
    await db.exec(`
      ALTER TABLE conversations ADD COLUMN IF NOT EXISTS vanish_mode INTEGER DEFAULT 0;
      ALTER TABLE conversations ADD COLUMN IF NOT EXISTS request_state INTEGER DEFAULT 0;
      ALTER TABLE messages ADD COLUMN IF NOT EXISTS is_vanish INTEGER DEFAULT 0;
      ALTER TABLE messages ADD COLUMN IF NOT EXISTS edited_at BIGINT;
      ALTER TABLE conversation_members ADD COLUMN IF NOT EXISTS folder TEXT;
      ALTER TABLE media_files ADD COLUMN IF NOT EXISTS data BYTEA;
      ALTER TABLE media_files ADD COLUMN IF NOT EXISTS original_name TEXT DEFAULT '';
      ALTER TABLE conversation_members ADD COLUMN IF NOT EXISTS hidden INTEGER DEFAULT 0;
      ALTER TABLE conversation_members ADD COLUMN IF NOT EXISTS muted INTEGER DEFAULT 0;
      ALTER TABLE conversation_members ADD COLUMN IF NOT EXISTS pinned INTEGER DEFAULT 0;
      ALTER TABLE conversation_members ADD COLUMN IF NOT EXISTS archived INTEGER DEFAULT 0;
      ALTER TABLE conversations ADD COLUMN IF NOT EXISTS theme TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS is_private INTEGER DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS read_receipts_enabled INTEGER DEFAULT 1;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS show_presence INTEGER DEFAULT 1;
      ALTER TABLE follows ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'accepted';
    `);
  }

  await db.exec(`
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_messages_conv_created ON messages(conversation_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_conversations_users ON conversations(user1_id, user2_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_dm_pair ON conversations(user1_id, user2_id) WHERE is_group = 0;
    CREATE INDEX IF NOT EXISTS idx_conv_members_user ON conversation_members(user_id);
    CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subscriptions(user_id);
    CREATE INDEX IF NOT EXISTS idx_follows_followee ON follows(followee_id);
    CREATE INDEX IF NOT EXISTS idx_notes_expires ON notes(expires_at);
    CREATE INDEX IF NOT EXISTS idx_conversations_request ON conversations(request_state) WHERE request_state != 0;
  `);

  await backfillConversationMembers(db);
  await seedAssistantBot(db);
  return db;
}

async function migrateSqliteConversationsTable(db) {
  const cols = await db.all('PRAGMA table_info(conversations)');
  if (cols.some((c) => c.name === 'is_group')) return;

  await db.exec('PRAGMA foreign_keys = OFF;');
  await db.exec(`
    BEGIN;
    CREATE TABLE conversations_v2 (
      id TEXT PRIMARY KEY,
      user1_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      user2_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      is_group INTEGER DEFAULT 0,
      title TEXT DEFAULT '',
      vanish_mode INTEGER DEFAULT 0,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL
    );
    INSERT INTO conversations_v2 (id, user1_id, user2_id, is_group, title, vanish_mode, created_by, created_at, updated_at)
    SELECT id, user1_id, user2_id, 0, '', 0, user1_id, created_at, updated_at FROM conversations;
    DROP TABLE conversations;
    ALTER TABLE conversations_v2 RENAME TO conversations;
    COMMIT;
  `);
}

async function migrateSqliteColumns(db) {
  const convCols = await db.all('PRAGMA table_info(conversations)');
  if (!convCols.some((c) => c.name === 'vanish_mode')) {
    await db.exec('ALTER TABLE conversations ADD COLUMN vanish_mode INTEGER DEFAULT 0;');
  }
  if (!convCols.some((c) => c.name === 'request_state')) {
    await db.exec('ALTER TABLE conversations ADD COLUMN request_state INTEGER DEFAULT 0;');
  }
  const msgCols = await db.all('PRAGMA table_info(messages)');
  if (!msgCols.some((c) => c.name === 'is_vanish')) {
    await db.exec('ALTER TABLE messages ADD COLUMN is_vanish INTEGER DEFAULT 0;');
  }
  if (!msgCols.some((c) => c.name === 'edited_at')) {
    await db.exec('ALTER TABLE messages ADD COLUMN edited_at BIGINT;');
  }
  const memberFolderCols = await db.all('PRAGMA table_info(conversation_members)');
  if (!memberFolderCols.some((c) => c.name === 'folder')) {
    await db.exec('ALTER TABLE conversation_members ADD COLUMN folder TEXT;');
  }
  const mediaCols = await db.all('PRAGMA table_info(media_files)');
  if (!mediaCols.some((c) => c.name === 'data')) {
    await db.exec('ALTER TABLE media_files ADD COLUMN data BLOB;');
  }
  if (!mediaCols.some((c) => c.name === 'original_name')) {
    await db.exec('ALTER TABLE media_files ADD COLUMN original_name TEXT DEFAULT \'\';');
  }
  const memberCols = await db.all('PRAGMA table_info(conversation_members)');
  if (!memberCols.some((c) => c.name === 'hidden')) {
    await db.exec('ALTER TABLE conversation_members ADD COLUMN hidden INTEGER DEFAULT 0;');
  }
  if (!memberCols.some((c) => c.name === 'muted')) {
    await db.exec('ALTER TABLE conversation_members ADD COLUMN muted INTEGER DEFAULT 0;');
  }
  if (!memberCols.some((c) => c.name === 'pinned')) {
    await db.exec('ALTER TABLE conversation_members ADD COLUMN pinned INTEGER DEFAULT 0;');
  }
  if (!memberCols.some((c) => c.name === 'archived')) {
    await db.exec('ALTER TABLE conversation_members ADD COLUMN archived INTEGER DEFAULT 0;');
  }
  if (!convCols.some((c) => c.name === 'theme')) {
    await db.exec('ALTER TABLE conversations ADD COLUMN theme TEXT;');
  }
  const userCols = await db.all('PRAGMA table_info(users)');
  if (!userCols.some((c) => c.name === 'is_private')) {
    await db.exec('ALTER TABLE users ADD COLUMN is_private INTEGER DEFAULT 0;');
  }
  if (!userCols.some((c) => c.name === 'read_receipts_enabled')) {
    await db.exec('ALTER TABLE users ADD COLUMN read_receipts_enabled INTEGER DEFAULT 1;');
  }
  if (!userCols.some((c) => c.name === 'show_presence')) {
    await db.exec('ALTER TABLE users ADD COLUMN show_presence INTEGER DEFAULT 1;');
  }
  const followCols = await db.all('PRAGMA table_info(follows)');
  if (!followCols.some((c) => c.name === 'status')) {
    await db.exec("ALTER TABLE follows ADD COLUMN status TEXT DEFAULT 'accepted';");
  }
}

async function backfillConversationMembers(db) {
  const dms = await db.all('SELECT id, user1_id, user2_id, created_at FROM conversations WHERE is_group = 0');
  for (const c of dms) {
    if (c.user1_id) {
      await db.run(
        `INSERT INTO conversation_members (conversation_id, user_id, role, joined_at)
         VALUES (?, ?, 'member', ?) ON CONFLICT DO NOTHING`,
        c.id,
        c.user1_id,
        c.created_at
      );
    }
    if (c.user2_id) {
      await db.run(
        `INSERT INTO conversation_members (conversation_id, user_id, role, joined_at)
         VALUES (?, ?, 'member', ?) ON CONFLICT DO NOTHING`,
        c.id,
        c.user2_id,
        c.created_at
      );
    }
  }
}

async function seedAssistantBot(db) {
  const existing = await db.get('SELECT id FROM users WHERE username = ?', 'aura_bot');
  if (existing) return existing.id;

  const now = Date.now();
  const botId = crypto.randomUUID();
  const impossibleHash = hashPassword(crypto.randomBytes(32).toString('hex'));
  await db.run(
    `INSERT INTO users (id, username, display_name, email, password_hash, bio, avatar_color, is_bot, last_seen_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    botId,
    'aura_bot',
    'Aura Assistant',
    'aura_bot@system.local',
    impossibleHash,
    'Built-in messenger assistant. Send me text, photos, or voice notes anytime!',
    pickAvatarColor('aura_bot'),
    now,
    now
  );
  return botId;
}

async function resolvePersistentSessionSecret(db, secretFilePath, fallbackLoader) {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 32) {
    return process.env.SESSION_SECRET;
  }
  if (!db.isPostgres) {
    return fallbackLoader(secretFilePath);
  }
  const existing = await db.get('SELECT value FROM app_settings WHERE key = ?', 'session_secret');
  if (existing && existing.value.length >= 32) return existing.value;

  const generated = crypto.randomBytes(32).toString('hex');
  await db.run(
    `INSERT INTO app_settings (key, value) VALUES ('session_secret', ?)
     ON CONFLICT (key) DO NOTHING`,
    generated
  );
  const stored = await db.get('SELECT value FROM app_settings WHERE key = ?', 'session_secret');
  return stored ? stored.value : generated;
}

function toPublicUser(row, onlineSet = null) {
  if (!row) return null;
  const presenceHidden = row.show_presence === 0;
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    bio: row.bio || '',
    avatarColor: row.avatar_color,
    avatarUrl: row.avatar_media_id ? `/api/media/${row.avatar_media_id}` : null,
    isBot: Boolean(row.is_bot),
    isOnline: Boolean(row.is_bot) || (onlineSet ? onlineSet.has(row.id) : false),
    lastSeenAt: presenceHidden ? null : row.last_seen_at,
    // Privacy flags ride along EVERY user payload (login, avatar, /me, ...)
    // so the client's state.user never loses them on a refresh.
    isPrivate: Boolean(row.is_private),
    readReceipts: row.read_receipts_enabled !== 0,
    showPresence: !presenceHidden
  };
}

async function getOrCreateConversation(db, userA, userB, requestState = 0) {
  const [user1, user2] = userA < userB ? [userA, userB] : [userB, userA];
  const existing = await db.get(
    'SELECT * FROM conversations WHERE is_group = 0 AND user1_id = ? AND user2_id = ?',
    user1,
    user2
  );
  if (existing) return existing;

  const id = crypto.randomUUID();
  const now = Date.now();
  await db.run(
    `INSERT INTO conversations (id, user1_id, user2_id, is_group, title, request_state, created_by, created_at, updated_at)
     VALUES (?, ?, ?, 0, '', ?, ?, ?, ?)`,
    id,
    user1,
    user2,
    requestState,
    userA,
    now,
    now
  );

  await db.run(
    `INSERT INTO conversation_members (conversation_id, user_id, role, joined_at)
     VALUES (?, ?, 'member', ?) ON CONFLICT DO NOTHING`,
    id,
    user1,
    now
  );
  await db.run(
    `INSERT INTO conversation_members (conversation_id, user_id, role, joined_at)
     VALUES (?, ?, 'member', ?) ON CONFLICT DO NOTHING`,
    id,
    user2,
    now
  );
  return db.get('SELECT * FROM conversations WHERE id = ?', id);
}

async function createGroupConversation(db, creatorId, title, memberIds) {
  const uniqueMembers = Array.from(new Set([creatorId, ...memberIds]));
  const id = crypto.randomUUID();
  const now = Date.now();
  await db.run(
    `INSERT INTO conversations (id, user1_id, user2_id, is_group, title, created_by, created_at, updated_at)
     VALUES (?, NULL, NULL, 1, ?, ?, ?, ?)`,
    id,
    title,
    creatorId,
    now,
    now
  );

  for (const uid of uniqueMembers) {
    await db.run(
      `INSERT INTO conversation_members (conversation_id, user_id, role, joined_at)
       VALUES (?, ?, ?, ?)`,
      id,
      uid,
      uid === creatorId ? 'admin' : 'member',
      now
    );
  }
  return db.get('SELECT * FROM conversations WHERE id = ?', id);
}

async function getConversationMemberIds(db, conversationId) {
  const rows = await db.all('SELECT user_id FROM conversation_members WHERE conversation_id = ?', conversationId);
  if (rows.length > 0) return rows.map((r) => r.user_id);
  const conv = await db.get('SELECT user1_id, user2_id FROM conversations WHERE id = ?', conversationId);
  if (!conv) return [];
  return [conv.user1_id, conv.user2_id].filter(Boolean);
}

async function isConversationParticipant(db, conv, userId) {
  if (!conv || !userId) return false;
  if (conv.user1_id === userId || conv.user2_id === userId) return true;
  const row = await db.get(
    'SELECT 1 AS ok FROM conversation_members WHERE conversation_id = ? AND user_id = ?',
    conv.id,
    userId
  );
  return Boolean(row);
}

async function getBlockState(db, userA, userB) {
  if (!userA || !userB || userA === userB) {
    return { blockedByMe: false, blockedMe: false, anyBlocked: false };
  }
  const byMe = await db.get(
    'SELECT 1 AS ok FROM blocked_users WHERE blocker_id = ? AND blocked_id = ?',
    userA,
    userB
  );
  const byOther = await db.get(
    'SELECT 1 AS ok FROM blocked_users WHERE blocker_id = ? AND blocked_id = ?',
    userB,
    userA
  );
  return {
    blockedByMe: Boolean(byMe),
    blockedMe: Boolean(byOther),
    anyBlocked: Boolean(byMe || byOther)
  };
}

async function formatMessageRow(db, row) {
  if (!row) return null;
  let reactions = {};
  try {
    reactions = JSON.parse(row.reactions_json || '{}');
  } catch {
    reactions = {};
  }

  let replyTo = null;
  if (row.reply_to_id) {
    const parent = await db.get(
      `SELECT m.id, m.type, m.body, m.is_deleted, u.username AS sender_username, u.display_name AS sender_display_name
       FROM messages m
       JOIN users u ON u.id = m.sender_id
       WHERE m.id = ?`,
      row.reply_to_id
    );
    if (parent) {
      replyTo = {
        id: parent.id,
        type: parent.type,
        body: parent.is_deleted ? 'Message unsent' : parent.body,
        senderUsername: parent.sender_username,
        senderDisplayName: parent.sender_display_name
      };
    }
  }

  let media = null;
  if (!row.is_deleted && row.media_id) {
    const mediaRow = await db.get(
      'SELECT id, kind, mime_type, stored_name, original_name, size_bytes, duration_ms FROM media_files WHERE id = ?',
      row.media_id
    );
    if (mediaRow) {
      media = {
        id: mediaRow.id,
        kind: mediaRow.kind,
        mimeType: mediaRow.mime_type,
        originalName: mediaRow.original_name || null,
        sizeBytes: mediaRow.size_bytes,
        durationMs: mediaRow.duration_ms,
        url: `/api/media/${mediaRow.id}`
      };
    }
  }

  const senderRow = await db.get(
    'SELECT id, username, display_name, avatar_color, avatar_media_id FROM users WHERE id = ?',
    row.sender_id
  );

  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    sender: senderRow
      ? {
          id: senderRow.id,
          username: senderRow.username,
          displayName: senderRow.display_name,
          avatarColor: senderRow.avatar_color,
          avatarUrl: senderRow.avatar_media_id ? `/api/media/${senderRow.avatar_media_id}` : null
        }
      : null,
    type: row.type,
    body: row.is_deleted ? '' : (row.body || ''),
    media,
    replyTo,
    reactions,
    isDeleted: Boolean(row.is_deleted),
    isVanish: Boolean(row.is_vanish),
    editedAt: row.edited_at || null,
    readAt: row.read_at || null,
    createdAt: row.created_at
  };
}

module.exports = {
  createDatabase,
  resolvePersistentSessionSecret,
  toPublicUser,
  getOrCreateConversation,
  createGroupConversation,
  getConversationMemberIds,
  isConversationParticipant,
  getBlockState,
  formatMessageRow
};
