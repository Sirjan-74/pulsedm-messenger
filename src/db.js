const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { hashPassword, pickAvatarColor } = require('./security');

function createDatabase(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');

  db.exec(`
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
      last_seen_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      user_agent TEXT DEFAULT '',
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      user1_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      user2_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      is_group INTEGER DEFAULT 0,
      title TEXT DEFAULT '',
      vanish_mode INTEGER DEFAULT 0,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversation_members (
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT DEFAULT 'member',
      joined_at INTEGER NOT NULL,
      PRIMARY KEY (conversation_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS media_files (
      id TEXT PRIMARY KEY,
      uploader_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      duration_ms INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL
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
      read_at INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      user_id TEXT UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS blocked_users (
      blocker_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (blocker_id, blocked_id)
    );
  `);

  migrateConversationsTable(db);
  migrateVanishColumns(db);

  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_messages_conv_created ON messages(conversation_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_conversations_users ON conversations(user1_id, user2_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_dm_pair ON conversations(user1_id, user2_id) WHERE is_group = 0;
    CREATE INDEX IF NOT EXISTS idx_conv_members_user ON conversation_members(user_id);
    CREATE INDEX IF NOT EXISTS idx_notes_expires ON notes(expires_at);
  `);

  backfillConversationMembers(db);
  seedAssistantBot(db);
  return db;
}

function migrateConversationsTable(db) {
  const cols = db.prepare('PRAGMA table_info(conversations)').all();
  const hasIsGroup = cols.some((c) => c.name === 'is_group');
  if (hasIsGroup) return;

  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec(`
    BEGIN;
    CREATE TABLE conversations_v2 (
      id TEXT PRIMARY KEY,
      user1_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      user2_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      is_group INTEGER DEFAULT 0,
      title TEXT DEFAULT '',
      vanish_mode INTEGER DEFAULT 0,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO conversations_v2 (id, user1_id, user2_id, is_group, title, vanish_mode, created_by, created_at, updated_at)
    SELECT id, user1_id, user2_id, 0, '', 0, user1_id, created_at, updated_at FROM conversations;
    DROP TABLE conversations;
    ALTER TABLE conversations_v2 RENAME TO conversations;
    COMMIT;
  `);
}

function migrateVanishColumns(db) {
  const convCols = db.prepare('PRAGMA table_info(conversations)').all();
  if (!convCols.some((c) => c.name === 'vanish_mode')) {
    db.exec('ALTER TABLE conversations ADD COLUMN vanish_mode INTEGER DEFAULT 0;');
  }
  const msgCols = db.prepare('PRAGMA table_info(messages)').all();
  if (!msgCols.some((c) => c.name === 'is_vanish')) {
    db.exec('ALTER TABLE messages ADD COLUMN is_vanish INTEGER DEFAULT 0;');
  }
}

function backfillConversationMembers(db) {
  const dms = db.prepare('SELECT id, user1_id, user2_id, created_at FROM conversations WHERE is_group = 0').all();
  const insert = db.prepare(`
    INSERT OR IGNORE INTO conversation_members (conversation_id, user_id, role, joined_at)
    VALUES (?, ?, 'member', ?)
  `);
  for (const c of dms) {
    if (c.user1_id) insert.run(c.id, c.user1_id, c.created_at);
    if (c.user2_id) insert.run(c.id, c.user2_id, c.created_at);
  }
}

function seedAssistantBot(db) {
  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get('aura_bot');
  if (existing) return existing.id;

  const now = Date.now();
  const botId = crypto.randomUUID();
  const impossibleHash = hashPassword(crypto.randomBytes(32).toString('hex'));
  db.prepare(`
    INSERT INTO users (id, username, display_name, email, password_hash, bio, avatar_color, is_bot, last_seen_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
  `).run(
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

function toPublicUser(row, onlineSet = null) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    bio: row.bio || '',
    avatarColor: row.avatar_color,
    avatarUrl: row.avatar_media_id ? `/api/media/${row.avatar_media_id}` : null,
    isBot: Boolean(row.is_bot),
    isOnline: Boolean(row.is_bot) || (onlineSet ? onlineSet.has(row.id) : false),
    lastSeenAt: row.last_seen_at
  };
}

function getOrCreateConversation(db, userA, userB) {
  const [user1, user2] = userA < userB ? [userA, userB] : [userB, userA];
  const existing = db
    .prepare('SELECT * FROM conversations WHERE is_group = 0 AND user1_id = ? AND user2_id = ?')
    .get(user1, user2);
  if (existing) return existing;

  const id = crypto.randomUUID();
  const now = Date.now();
  db.prepare(`
    INSERT INTO conversations (id, user1_id, user2_id, is_group, title, created_by, created_at, updated_at)
    VALUES (?, ?, ?, 0, '', ?, ?, ?)
  `).run(id, user1, user2, userA, now, now);

  const insertMember = db.prepare(`
    INSERT OR IGNORE INTO conversation_members (conversation_id, user_id, role, joined_at)
    VALUES (?, ?, 'member', ?)
  `);
  insertMember.run(id, user1, now);
  insertMember.run(id, user2, now);
  return db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
}

function createGroupConversation(db, creatorId, title, memberIds) {
  const uniqueMembers = Array.from(new Set([creatorId, ...memberIds]));
  const id = crypto.randomUUID();
  const now = Date.now();
  db.prepare(`
    INSERT INTO conversations (id, user1_id, user2_id, is_group, title, created_by, created_at, updated_at)
    VALUES (?, NULL, NULL, 1, ?, ?, ?, ?)
  `).run(id, title, creatorId, now, now);

  const insertMember = db.prepare(`
    INSERT INTO conversation_members (conversation_id, user_id, role, joined_at)
    VALUES (?, ?, ?, ?)
  `);
  for (const uid of uniqueMembers) {
    insertMember.run(id, uid, uid === creatorId ? 'admin' : 'member', now);
  }
  return db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
}

function getConversationMemberIds(db, conversationId) {
  const rows = db.prepare('SELECT user_id FROM conversation_members WHERE conversation_id = ?').all(conversationId);
  if (rows.length > 0) return rows.map((r) => r.user_id);
  const conv = db.prepare('SELECT user1_id, user2_id FROM conversations WHERE id = ?').get(conversationId);
  if (!conv) return [];
  return [conv.user1_id, conv.user2_id].filter(Boolean);
}

function isConversationParticipant(db, conv, userId) {
  if (!conv || !userId) return false;
  if (conv.user1_id === userId || conv.user2_id === userId) return true;
  const row = db
    .prepare('SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?')
    .get(conv.id, userId);
  return Boolean(row);
}

function getBlockState(db, userA, userB) {
  if (!userA || !userB || userA === userB) {
    return { blockedByMe: false, blockedMe: false, anyBlocked: false };
  }
  const byMe = db
    .prepare('SELECT 1 FROM blocked_users WHERE blocker_id = ? AND blocked_id = ?')
    .get(userA, userB);
  const byOther = db
    .prepare('SELECT 1 FROM blocked_users WHERE blocker_id = ? AND blocked_id = ?')
    .get(userB, userA);
  return {
    blockedByMe: Boolean(byMe),
    blockedMe: Boolean(byOther),
    anyBlocked: Boolean(byMe || byOther)
  };
}

function formatMessageRow(db, row) {
  if (!row) return null;
  let reactions = {};
  try {
    reactions = JSON.parse(row.reactions_json || '{}');
  } catch {
    reactions = {};
  }

  let replyTo = null;
  if (row.reply_to_id) {
    const parent = db.prepare(`
      SELECT m.id, m.type, m.body, m.is_deleted, u.username AS sender_username, u.display_name AS sender_display_name
      FROM messages m
      JOIN users u ON u.id = m.sender_id
      WHERE m.id = ?
    `).get(row.reply_to_id);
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
    const mediaRow = db.prepare('SELECT id, kind, mime_type, size_bytes, duration_ms FROM media_files WHERE id = ?').get(row.media_id);
    if (mediaRow) {
      media = {
        id: mediaRow.id,
        kind: mediaRow.kind,
        mimeType: mediaRow.mime_type,
        sizeBytes: mediaRow.size_bytes,
        durationMs: mediaRow.duration_ms,
        url: `/api/media/${mediaRow.id}`
      };
    }
  }

  const senderRow = db.prepare('SELECT id, username, display_name, avatar_color, avatar_media_id FROM users WHERE id = ?').get(row.sender_id);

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
    readAt: row.read_at || null,
    createdAt: row.created_at
  };
}

module.exports = {
  createDatabase,
  toPublicUser,
  getOrCreateConversation,
  createGroupConversation,
  getConversationMemberIds,
  isConversationParticipant,
  getBlockState,
  formatMessageRow
};
