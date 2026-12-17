const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { hashPassword, pickAvatarColor } = require('./security');

function createDatabase(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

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
      user1_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      user2_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(user1_id, user2_id)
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
      read_at INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_messages_conv_created ON messages(conversation_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_conversations_users ON conversations(user1_id, user2_id);
  `);

  seedAssistantBot(db);
  return db;
}

function seedAssistantBot(db) {
  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get('aura_bot');
  if (existing) return existing.id;

  const now = Date.now();
  const botId = crypto.randomUUID();
  // Unusable random password so bot cannot be logged into via password auth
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
    .prepare('SELECT * FROM conversations WHERE user1_id = ? AND user2_id = ?')
    .get(user1, user2);
  if (existing) return existing;

  const id = crypto.randomUUID();
  const now = Date.now();
  db.prepare(`
    INSERT INTO conversations (id, user1_id, user2_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, user1, user2, now, now);
  return db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
}

function isConversationParticipant(conv, userId) {
  return Boolean(conv && (conv.user1_id === userId || conv.user2_id === userId));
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

  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    type: row.type,
    body: row.is_deleted ? '' : (row.body || ''),
    media,
    replyTo,
    reactions,
    isDeleted: Boolean(row.is_deleted),
    readAt: row.read_at || null,
    createdAt: row.created_at
  };
}

module.exports = {
  createDatabase,
  toPublicUser,
  getOrCreateConversation,
  isConversationParticipant,
  formatMessageRow
};

