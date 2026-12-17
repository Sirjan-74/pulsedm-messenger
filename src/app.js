const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const { WebSocketServer } = require('ws');

const {
  createDatabase,
  toPublicUser,
  getOrCreateConversation,
  createGroupConversation,
  getConversationMemberIds,
  isConversationParticipant,
  getBlockState,
  formatMessageRow
} = require('./db');
const {
  COOKIE_NAME,
  SESSION_TTL_MS,
  loadSessionSecret,
  hashPassword,
  verifyPassword,
  signSessionId,
  verifySessionToken,
  validateUsername,
  validateEmail,
  validatePassword,
  inspectMediaBuffer,
  pickAvatarColor
} = require('./security');
const { sendWelcomeFromBot, scheduleBotReply } = require('./bot');

const ALLOWED_REACTIONS = new Set(['❤️', '😂', '😮', '😢', '🙏', '👍', '🔥', '👏']);

function parseCookies(cookieHeader) {
  const result = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    result[key] = val;
  }
  return result;
}

function createApp(options = {}) {
  const rootDir = options.rootDir || path.resolve(__dirname, '..');
  const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(rootDir, 'data');
  const dbPath = options.dbPath || process.env.DB_PATH || path.join(dataDir, 'instadm.db');
  const uploadDir = options.uploadDir || process.env.UPLOAD_DIR || (process.env.DATA_DIR ? path.join(dataDir, 'uploads') : path.join(rootDir, 'uploads'));
  const secretFilePath = options.secretFilePath || path.join(dataDir, '.session_secret');
  const publicDir = options.publicDir || path.join(rootDir, 'public');

  fs.mkdirSync(uploadDir, { recursive: true });
  const secret = loadSessionSecret(secretFilePath);
  const db = createDatabase(dbPath);

  const app = express();
  app.set('trust proxy', 1);
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  // userId -> Set<WebSocket>
  const userSockets = new Map();

  function getOnlineUserIds() {
    const set = new Set();
    for (const [uid, sockets] of userSockets.entries()) {
      if (sockets.size > 0) set.add(uid);
    }
    return set;
  }

  function emitToUser(userId, payload) {
    const sockets = userSockets.get(userId);
    if (!sockets || sockets.size === 0) return;
    const encoded = JSON.stringify(payload);
    for (const ws of sockets) {
      if (ws.readyState === ws.OPEN) {
        ws.send(encoded);
      }
    }
  }

  function emitToConversation(conversationId, payload, excludeUserId = null) {
    const memberIds = getConversationMemberIds(db, conversationId);
    for (const uid of memberIds) {
      if (uid !== excludeUserId) {
        emitToUser(uid, payload);
      }
    }
  }

  function emitToAllOnline(payload) {
    const encoded = JSON.stringify(payload);
    for (const sockets of userSockets.values()) {
      for (const ws of sockets) {
        if (ws.readyState === ws.OPEN) ws.send(encoded);
      }
    }
  }

  function broadcastPresence(userId, isOnline) {
    const peers = db.prepare(`
      SELECT DISTINCT cm2.user_id
      FROM conversation_members cm1
      JOIN conversation_members cm2 ON cm1.conversation_id = cm2.conversation_id
      WHERE cm1.user_id = ? AND cm2.user_id != ?
    `).all(userId, userId);

    for (const p of peers) {
      emitToUser(p.user_id, {
        type: 'presence',
        userId,
        isOnline,
        lastSeenAt: Date.now()
      });
    }
  }

  function buildConversationSummary(conv, currentUserId, onlineIds) {
    const memberIds = getConversationMemberIds(db, conv.id);
    const members = memberIds
      .map((id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id))
      .filter(Boolean)
      .map((u) => toPublicUser(u, onlineIds));

    const otherMembers = members.filter((m) => m.id !== currentUserId);
    const otherUser = conv.is_group ? null : (otherMembers[0] || members[0] || null);

    const lastRow = db.prepare(`
      SELECT * FROM messages
      WHERE conversation_id = ?
      ORDER BY created_at DESC
      LIMIT 1
    `).get(conv.id);

    const unread = db.prepare(`
      SELECT COUNT(*) AS count FROM messages
      WHERE conversation_id = ? AND sender_id != ? AND read_at IS NULL AND is_deleted = 0
    `).get(conv.id, currentUserId);

    const blockState = !conv.is_group && otherUser
      ? getBlockState(db, currentUserId, otherUser.id)
      : { blockedByMe: false, blockedMe: false, anyBlocked: false };

    return {
      id: conv.id,
      isGroup: Boolean(conv.is_group),
      title: conv.is_group ? (conv.title || 'Group Chat') : (otherUser?.displayName || 'Chat'),
      vanishMode: Boolean(conv.vanish_mode),
      blockState,
      avatarColor: conv.is_group ? pickAvatarColor(conv.id) : (otherUser?.avatarColor || pickAvatarColor(conv.id)),
      members,
      otherUser,
      lastMessage: lastRow ? formatMessageRow(db, lastRow) : null,
      unreadCount: unread ? unread.count : 0,
      updatedAt: conv.updated_at
    };
  }

  function purgeSeenVanishMessages(conversationId) {
    const vanishRows = db.prepare(`
      SELECT id, media_id FROM messages
      WHERE conversation_id = ? AND is_vanish = 1 AND read_at IS NOT NULL
    `).all(conversationId);
    if (vanishRows.length === 0) return [];

    const clearedIds = vanishRows.map((r) => r.id);
    for (const r of vanishRows) {
      if (r.media_id) {
        const media = db.prepare('SELECT id, stored_name FROM media_files WHERE id = ?').get(r.media_id);
        if (media) {
          fs.rmSync(path.join(uploadDir, media.stored_name), { force: true });
          db.prepare('DELETE FROM media_files WHERE id = ?').run(media.id);
        }
      }
      db.prepare('DELETE FROM messages WHERE id = ?').run(r.id);
    }

    emitToConversation(conversationId, {
      type: 'vanish:cleared',
      conversationId,
      messageIds: clearedIds
    });
    return clearedIds;
  }

  function resolveSessionUser(rawToken) {
    const sessionId = verifySessionToken(rawToken, secret);
    if (!sessionId) return null;
    const now = Date.now();
    const row = db.prepare(`
      SELECT s.id AS session_id, s.expires_at, u.*
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.id = ?
    `).get(sessionId);

    if (!row) return null;
    if (row.expires_at < now) {
      db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
      return null;
    }
    return {
      sessionId: row.session_id,
      user: row
    };
  }

  function setSessionCookie(req, res, sessionId) {
    const signed = signSessionId(sessionId, secret);
    res.cookie(COOKIE_NAME, signed, {
      httpOnly: true,
      sameSite: 'lax',
      secure: Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https'),
      maxAge: SESSION_TTL_MS,
      path: '/'
    });
  }

  function createSessionForUser(req, res, userId) {
    const sessionId = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    const expiresAt = now + SESSION_TTL_MS;
    const ua = String(req.headers['user-agent'] || '').slice(0, 200);
    db.prepare(`
      INSERT INTO sessions (id, user_id, user_agent, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(sessionId, userId, ua, now, expiresAt);
    setSessionCookie(req, res, sessionId);
    return sessionId;
  }

  // Security headers
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'blob:', 'data:'],
          mediaSrc: ["'self'", 'blob:'],
          connectSrc: ["'self'", 'ws:', 'wss:'],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"]
        }
      }
    })
  );

  app.use(cookieParser());
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, uptime: Math.round(process.uptime()) });
  });

  // CSRF protection: enforce X-Requested-With header on state-changing /api requests
  app.use('/api', (req, res, next) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      if (req.headers['x-requested-with'] !== 'XMLHttpRequest') {
        return res.status(403).json({ error: 'Missing CSRF protection header.' });
      }
    }
    return next();
  });

  const authLimiter = options.disableRateLimit
    ? (_req, _res, next) => next()
    : rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 40,
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: 'Too many authentication attempts. Please wait a few minutes.' }
      });

  const uploadMemory = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 15 * 1024 * 1024 }
  });

  function requireAuth(req, res, next) {
    const resolved = resolveSessionUser(req.cookies[COOKIE_NAME]);
    if (!resolved) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    req.user = resolved.user;
    req.sessionId = resolved.sessionId;
    return next();
  }

  // --- AUTH ROUTES ---

  app.post('/api/auth/signup', authLimiter, (req, res) => {
    const username = validateUsername(req.body?.username);
    const email = validateEmail(req.body?.email);
    const displayName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim() : '';
    const passwordErr = validatePassword(req.body?.password);

    if (!username) {
      return res.status(400).json({
        error: 'Username must be 3-24 characters (letters, numbers, underscores, or single dots).'
      });
    }
    if (!displayName || displayName.length > 50) {
      return res.status(400).json({ error: 'Display name must be between 1 and 50 characters.' });
    }
    if (!email) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (passwordErr) {
      return res.status(400).json({ error: passwordErr });
    }

    const existingUser = db
      .prepare('SELECT id FROM users WHERE username = ? OR email = ?')
      .get(username, email);
    if (existingUser) {
      return res.status(409).json({ error: 'Username or email is already registered.' });
    }

    const userId = crypto.randomUUID();
    const now = Date.now();
    const passwordHash = hashPassword(req.body.password);
    const avatarColor = pickAvatarColor(username);

    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, bio, avatar_color, is_bot, last_seen_at, created_at)
      VALUES (?, ?, ?, ?, ?, '', ?, 0, ?, ?)
    `).run(userId, username, displayName, email, passwordHash, avatarColor, now, now);

    createSessionForUser(req, res, userId);
    sendWelcomeFromBot({ db, userId, emitToUser });

    const created = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    return res.status(201).json({
      user: {
        ...toPublicUser(created, getOnlineUserIds()),
        email: created.email
      }
    });
  });

  app.post('/api/auth/login', authLimiter, (req, res) => {
    let identifier = typeof req.body?.identifier === 'string' ? req.body.identifier.trim().toLowerCase() : '';
    if (identifier.startsWith('@') && !identifier.includes('@', 1)) {
      identifier = identifier.slice(1);
    }
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!identifier || !password) {
      return res.status(400).json({ error: 'Username/email and password are required.' });
    }

    const user = db
      .prepare('SELECT * FROM users WHERE (username = ? OR email = ?) AND is_bot = 0')
      .get(identifier, identifier);

    if (!user || !verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: 'Invalid credentials.' });
    }

    const now = Date.now();
    db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(now, user.id);
    createSessionForUser(req, res, user.id);

    return res.json({
      user: {
        ...toPublicUser(user, getOnlineUserIds()),
        email: user.email
      }
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    const resolved = resolveSessionUser(req.cookies[COOKIE_NAME]);
    if (resolved) {
      db.prepare('DELETE FROM sessions WHERE id = ?').run(resolved.sessionId);
    }
    res.clearCookie(COOKIE_NAME, { path: '/' });
    return res.json({ ok: true });
  });

  app.post('/api/auth/logout-all', requireAuth, (req, res) => {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(req.user.id);
    const sockets = userSockets.get(req.user.id);
    if (sockets) {
      for (const ws of sockets) {
        ws.close(4001, 'Logged out from all sessions');
      }
      userSockets.delete(req.user.id);
    }
    res.clearCookie(COOKIE_NAME, { path: '/' });
    return res.json({ ok: true });
  });

  app.get('/api/auth/me', requireAuth, (req, res) => {
    return res.json({
      user: {
        ...toPublicUser(req.user, getOnlineUserIds()),
        email: req.user.email
      }
    });
  });

  // --- PROFILE ROUTES ---

  app.patch('/api/profile', requireAuth, (req, res) => {
    const displayName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim() : req.user.display_name;
    const bio = typeof req.body?.bio === 'string' ? req.body.bio.trim() : req.user.bio;

    if (!displayName || displayName.length > 50) {
      return res.status(400).json({ error: 'Display name must be between 1 and 50 characters.' });
    }
    if (bio.length > 160) {
      return res.status(400).json({ error: 'Bio must be 160 characters or fewer.' });
    }

    db.prepare('UPDATE users SET display_name = ?, bio = ? WHERE id = ?').run(displayName, bio, req.user.id);
    const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    return res.json({
      user: {
        ...toPublicUser(updated, getOnlineUserIds()),
        email: updated.email
      }
    });
  });

  app.post('/api/profile/password', requireAuth, (req, res) => {
    const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
    const newPassword = req.body?.newPassword;
    const err = validatePassword(newPassword);
    if (err) return res.status(400).json({ error: err });

    if (!verifyPassword(currentPassword, req.user.password_hash)) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }

    const newHash = hashPassword(newPassword);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(newHash, req.user.id);
    // Keep only current session active after password change
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(req.user.id, req.sessionId);
    return res.json({ ok: true });
  });

  app.post('/api/profile/avatar', requireAuth, uploadMemory.single('avatar'), (req, res) => {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ error: 'No image file provided.' });
    }
    if (req.file.size > 5 * 1024 * 1024) {
      return res.status(400).json({ error: 'Avatar image must be 5 MB or smaller.' });
    }
    const inspected = inspectMediaBuffer(req.file.buffer, 'image');
    if (!inspected) {
      return res.status(400).json({ error: 'Unsupported or invalid image format. Use JPG, PNG, GIF, or WebP.' });
    }

    const mediaId = crypto.randomUUID();
    const storedName = `${mediaId}${inspected.ext}`;
    fs.writeFileSync(path.join(uploadDir, storedName), req.file.buffer);

    const now = Date.now();
    db.prepare(`
      INSERT INTO media_files (id, uploader_id, conversation_id, kind, mime_type, stored_name, size_bytes, duration_ms, created_at)
      VALUES (?, ?, NULL, 'avatar', ?, ?, ?, 0, ?)
    `).run(mediaId, req.user.id, inspected.mime, storedName, req.file.buffer.length, now);

    const oldAvatarId = req.user.avatar_media_id;
    db.prepare('UPDATE users SET avatar_media_id = ? WHERE id = ?').run(mediaId, req.user.id);
    if (oldAvatarId) {
      const oldRow = db.prepare('SELECT stored_name FROM media_files WHERE id = ?').get(oldAvatarId);
      if (oldRow) {
        fs.rmSync(path.join(uploadDir, oldRow.stored_name), { force: true });
        db.prepare('DELETE FROM media_files WHERE id = ?').run(oldAvatarId);
      }
    }

    const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    return res.json({
      user: {
        ...toPublicUser(updated, getOnlineUserIds()),
        email: updated.email
      }
    });
  });

  // --- NOTES (24-Hour Instagram Inbox Statuses) ---

  app.get('/api/notes', requireAuth, (req, res) => {
    const now = Date.now();
    db.prepare('DELETE FROM notes WHERE expires_at <= ?').run(now);
    const rows = db.prepare(`
      SELECT n.id, n.user_id, n.text, n.created_at, n.expires_at, u.*
      FROM notes n
      JOIN users u ON u.id = n.user_id
      WHERE n.expires_at > ?
      ORDER BY CASE WHEN n.user_id = ? THEN 0 ELSE 1 END, n.created_at DESC
      LIMIT 40
    `).all(now, req.user.id);

    const onlineIds = getOnlineUserIds();
    return res.json({
      notes: rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        text: r.text,
        createdAt: r.created_at,
        expiresAt: r.expires_at,
        user: toPublicUser(r, onlineIds)
      }))
    });
  });

  app.post('/api/notes', requireAuth, (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text || text.length > 60) {
      return res.status(400).json({ error: 'Note must be between 1 and 60 characters.' });
    }
    const now = Date.now();
    const expiresAt = now + 24 * 60 * 60 * 1000;
    const id = crypto.randomUUID();
    db.prepare(`
      INSERT INTO notes (id, user_id, text, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        id = excluded.id,
        text = excluded.text,
        created_at = excluded.created_at,
        expires_at = excluded.expires_at
    `).run(id, req.user.id, text, now, expiresAt);

    const note = {
      id,
      userId: req.user.id,
      text,
      createdAt: now,
      expiresAt,
      user: toPublicUser(req.user, getOnlineUserIds())
    };
    emitToAllOnline({ type: 'note:updated' });
    return res.status(201).json({ note });
  });

  app.delete('/api/notes', requireAuth, (req, res) => {
    db.prepare('DELETE FROM notes WHERE user_id = ?').run(req.user.id);
    emitToAllOnline({ type: 'note:updated' });
    return res.json({ ok: true });
  });

  // --- BLOCKING ---

  app.get('/api/blocks', requireAuth, (req, res) => {
    const rows = db.prepare(`
      SELECT u.*
      FROM blocked_users b
      JOIN users u ON u.id = b.blocked_id
      WHERE b.blocker_id = ?
      ORDER BY b.created_at DESC
    `).all(req.user.id);
    const onlineIds = getOnlineUserIds();
    return res.json({ blocked: rows.map((u) => toPublicUser(u, onlineIds)) });
  });

  app.post('/api/users/:id/block', requireAuth, (req, res) => {
    const targetId = req.params.id;
    if (!targetId || targetId === req.user.id) {
      return res.status(400).json({ error: 'Cannot block yourself.' });
    }
    const target = db.prepare('SELECT id, is_bot FROM users WHERE id = ?').get(targetId);
    if (!target) return res.status(404).json({ error: 'User not found.' });
    if (target.is_bot) return res.status(400).json({ error: 'Built-in assistant cannot be blocked.' });

    db.prepare(`
      INSERT OR IGNORE INTO blocked_users (blocker_id, blocked_id, created_at)
      VALUES (?, ?, ?)
    `).run(req.user.id, targetId, Date.now());

    emitToUser(req.user.id, { type: 'block:updated', userId: targetId });
    emitToUser(targetId, { type: 'block:updated', userId: req.user.id });
    return res.json({ ok: true });
  });

  app.delete('/api/users/:id/block', requireAuth, (req, res) => {
    const targetId = req.params.id;
    db.prepare('DELETE FROM blocked_users WHERE blocker_id = ? AND blocked_id = ?').run(req.user.id, targetId);
    emitToUser(req.user.id, { type: 'block:updated', userId: targetId });
    emitToUser(targetId, { type: 'block:updated', userId: req.user.id });
    return res.json({ ok: true });
  });

  // --- USERS & CONVERSATIONS ---

  app.get('/api/users', requireAuth, (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const onlineIds = getOnlineUserIds();
    let rows;
    if (q) {
      const pattern = `%${q}%`;
      rows = db.prepare(`
        SELECT * FROM users
        WHERE id != ? AND (LOWER(username) LIKE ? OR LOWER(display_name) LIKE ?)
        ORDER BY is_bot ASC, display_name ASC
        LIMIT 30
      `).all(req.user.id, pattern, pattern);
    } else {
      rows = db.prepare(`
        SELECT * FROM users
        WHERE id != ?
        ORDER BY is_bot DESC, last_seen_at DESC
        LIMIT 30
      `).all(req.user.id);
    }
    return res.json({ users: rows.map((u) => toPublicUser(u, onlineIds)) });
  });

  app.get('/api/conversations', requireAuth, (req, res) => {
    const onlineIds = getOnlineUserIds();
    const convs = db.prepare(`
      SELECT DISTINCT c.*
      FROM conversations c
      LEFT JOIN conversation_members cm ON cm.conversation_id = c.id
      WHERE cm.user_id = ? OR c.user1_id = ? OR c.user2_id = ?
      ORDER BY c.updated_at DESC
    `).all(req.user.id, req.user.id, req.user.id);

    const items = convs.map((conv) => buildConversationSummary(conv, req.user.id, onlineIds));
    return res.json({ conversations: items });
  });

  app.post('/api/conversations', requireAuth, (req, res) => {
    const targetUserId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
    if (!targetUserId || targetUserId === req.user.id) {
      return res.status(400).json({ error: 'Valid target userId is required.' });
    }
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(targetUserId);
    if (!target) {
      return res.status(404).json({ error: 'User not found.' });
    }
    if (getBlockState(db, req.user.id, target.id).anyBlocked) {
      return res.status(403).json({ error: 'Cannot message a blocked user.' });
    }

    const conv = getOrCreateConversation(db, req.user.id, target.id);
    const onlineIds = getOnlineUserIds();
    return res.status(201).json({
      conversation: buildConversationSummary(conv, req.user.id, onlineIds)
    });
  });

  app.post('/api/conversations/group', requireAuth, (req, res) => {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const rawMembers = Array.isArray(req.body?.memberIds) ? req.body.memberIds : [];
    const cleanMemberIds = Array.from(
      new Set(rawMembers.filter((id) => typeof id === 'string' && id.trim() && id !== req.user.id))
    );

    if (title.length < 2 || title.length > 48) {
      return res.status(400).json({ error: 'Group name must be between 2 and 48 characters.' });
    }
    if (cleanMemberIds.length < 2) {
      return res.status(400).json({ error: 'Select at least 2 other people to create a group chat.' });
    }
    if (cleanMemberIds.length > 25) {
      return res.status(400).json({ error: 'Group chats are limited to 26 members.' });
    }

    for (const uid of cleanMemberIds) {
      const exists = db.prepare('SELECT id FROM users WHERE id = ?').get(uid);
      if (!exists) {
        return res.status(404).json({ error: 'One or more selected users were not found.' });
      }
    }

    const conv = createGroupConversation(db, req.user.id, title, cleanMemberIds);
    const onlineIds = getOnlineUserIds();

    for (const uid of cleanMemberIds) {
      emitToUser(uid, {
        type: 'conversation:new',
        conversation: buildConversationSummary(conv, uid, onlineIds)
      });
    }

    return res.status(201).json({
      conversation: buildConversationSummary(conv, req.user.id, onlineIds)
    });
  });

  app.get('/api/conversations/:id/messages', requireAuth, (req, res) => {
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!isConversationParticipant(db, conv, req.user.id)) {
      return res.status(403).json({ error: 'Access denied.' });
    }

    const now = Date.now();
    const readUpdate = db.prepare(`
      UPDATE messages SET read_at = ?
      WHERE conversation_id = ? AND sender_id != ? AND read_at IS NULL
    `).run(now, conv.id, req.user.id);

    if (readUpdate.changes > 0) {
      emitToConversation(conv.id, {
        type: 'message:read',
        conversationId: conv.id,
        readerId: req.user.id,
        readAt: now
      }, req.user.id);
    }

    const limit = Math.min(Math.max(parseInt(req.query.limit || '80', 10) || 80, 1), 150);
    const before = req.query.before ? parseInt(req.query.before, 10) : null;

    let rows;
    if (before && Number.isFinite(before)) {
      rows = db.prepare(`
        SELECT * FROM messages
        WHERE conversation_id = ? AND created_at < ?
        ORDER BY created_at DESC
        LIMIT ?
      `).all(conv.id, before, limit);
    } else {
      rows = db.prepare(`
        SELECT * FROM messages
        WHERE conversation_id = ?
        ORDER BY created_at DESC
        LIMIT ?
      `).all(conv.id, limit);
    }

    rows.reverse();
    return res.json({
      messages: rows.map((r) => formatMessageRow(db, r))
    });
  });

  app.post('/api/conversations/:id/read', requireAuth, (req, res) => {
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!isConversationParticipant(db, conv, req.user.id)) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    const now = Date.now();
    const result = db.prepare(`
      UPDATE messages SET read_at = ?
      WHERE conversation_id = ? AND sender_id != ? AND read_at IS NULL
    `).run(now, conv.id, req.user.id);

    if (result.changes > 0) {
      emitToConversation(conv.id, {
        type: 'message:read',
        conversationId: conv.id,
        readerId: req.user.id,
        readAt: now
      }, req.user.id);
    }
    return res.json({ ok: true, updated: result.changes });
  });

  app.post('/api/conversations/:id/vanish', requireAuth, (req, res) => {
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!isConversationParticipant(db, conv, req.user.id)) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    const enabled = Boolean(req.body?.enabled);
    db.prepare('UPDATE conversations SET vanish_mode = ? WHERE id = ?').run(enabled ? 1 : 0, conv.id);

    let clearedIds = [];
    if (!enabled) {
      clearedIds = purgeSeenVanishMessages(conv.id);
    }

    emitToConversation(conv.id, {
      type: 'conversation:vanish',
      conversationId: conv.id,
      vanishMode: enabled,
      toggledBy: req.user.display_name
    });

    return res.json({ vanishMode: enabled, clearedIds });
  });

  app.post('/api/conversations/:id/vanish/clear', requireAuth, (req, res) => {
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!isConversationParticipant(db, conv, req.user.id)) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    const clearedIds = purgeSeenVanishMessages(conv.id);
    return res.json({ clearedIds });
  });

  app.get('/api/conversations/:id/media', requireAuth, (req, res) => {
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!isConversationParticipant(db, conv, req.user.id)) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    const rows = db.prepare(`
      SELECT * FROM messages
      WHERE conversation_id = ? AND is_deleted = 0 AND media_id IS NOT NULL AND type IN ('image', 'audio')
      ORDER BY created_at DESC
      LIMIT 100
    `).all(conv.id);
    return res.json({ items: rows.map((r) => formatMessageRow(db, r)) });
  });

  // Conditionally apply multer only when multipart/form-data is sent
  function maybeMultipart(req, res, next) {
    const ct = req.headers['content-type'] || '';
    if (ct.includes('multipart/form-data')) {
      return uploadMemory.single('file')(req, res, (err) => {
        if (err) {
          return res.status(400).json({ error: err.message || 'File upload failed.' });
        }
        return next();
      });
    }
    return next();
  }

  app.post('/api/conversations/:id/messages', requireAuth, maybeMultipart, (req, res) => {
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!isConversationParticipant(db, conv, req.user.id)) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    if (!conv.is_group) {
      const peerId = conv.user1_id === req.user.id ? conv.user2_id : conv.user1_id;
      if (getBlockState(db, req.user.id, peerId).anyBlocked) {
        return res.status(403).json({ error: 'Messaging is disabled because one of you has blocked the other.' });
      }
    }

    const msgType = typeof req.body?.type === 'string' ? req.body.type.trim() : 'text';
    if (!['text', 'image', 'audio'].includes(msgType)) {
      return res.status(400).json({ error: 'Invalid message type.' });
    }

    const bodyText = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
    const replyToId = typeof req.body?.replyToId === 'string' && req.body.replyToId.trim() ? req.body.replyToId.trim() : null;

    if (replyToId) {
      const parent = db.prepare('SELECT id, conversation_id FROM messages WHERE id = ?').get(replyToId);
      if (!parent || parent.conversation_id !== conv.id) {
        return res.status(400).json({ error: 'Invalid reply target message.' });
      }
    }

    let mediaId = null;
    if (msgType === 'text') {
      if (!bodyText) {
        return res.status(400).json({ error: 'Message text cannot be empty.' });
      }
      if (bodyText.length > 2000) {
        return res.status(400).json({ error: 'Message text must be 2000 characters or fewer.' });
      }
    } else {
      if (bodyText.length > 1000) {
        return res.status(400).json({ error: 'Caption must be 1000 characters or fewer.' });
      }
      if (!req.file || !req.file.buffer) {
        return res.status(400).json({ error: `A ${msgType} file is required.` });
      }
      const maxSize = msgType === 'image' ? 10 * 1024 * 1024 : 15 * 1024 * 1024;
      if (req.file.size > maxSize) {
        return res.status(400).json({ error: `File exceeds maximum allowed size (${maxSize / (1024 * 1024)} MB).` });
      }
      const inspected = inspectMediaBuffer(req.file.buffer, msgType);
      if (!inspected) {
        return res.status(400).json({
          error: msgType === 'image'
            ? 'Invalid image binary. Supported: JPG, PNG, GIF, WebP.'
            : 'Invalid audio binary. Supported: WebM, OGG, WAV, MP3, M4A.'
        });
      }

      const rawDur = parseInt(req.body?.durationMs || '0', 10);
      const durationMs = Number.isFinite(rawDur) ? Math.min(Math.max(rawDur, 0), 600000) : 0;

      mediaId = crypto.randomUUID();
      const storedName = `${mediaId}${inspected.ext}`;
      fs.writeFileSync(path.join(uploadDir, storedName), req.file.buffer);

      db.prepare(`
        INSERT INTO media_files (id, uploader_id, conversation_id, kind, mime_type, stored_name, size_bytes, duration_ms, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(mediaId, req.user.id, conv.id, msgType, inspected.mime, storedName, req.file.buffer.length, durationMs, Date.now());
    }

    const msgId = crypto.randomUUID();
    const now = Date.now();
    const isVanish = conv.vanish_mode ? 1 : 0;
    db.prepare(`
      INSERT INTO messages (id, conversation_id, sender_id, type, body, media_id, reply_to_id, is_vanish, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(msgId, conv.id, req.user.id, msgType, bodyText, mediaId, replyToId, isVanish, now);

    db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conv.id);

    const insertedRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(msgId);
    const formatted = formatMessageRow(db, insertedRow);

    emitToConversation(conv.id, { type: 'message:new', message: formatted });

    if (!conv.is_group) {
      const peerId = conv.user1_id === req.user.id ? conv.user2_id : conv.user1_id;
      const peer = db.prepare('SELECT id, is_bot FROM users WHERE id = ?').get(peerId);
      if (peer && peer.is_bot) {
        scheduleBotReply({
          db,
          uploadDir,
          conversation: conv,
          incomingMessage: formatted,
          recipientUserId: req.user.id,
          botUserId: peer.id,
          emitToUser
        });
      }
    }

    return res.status(201).json({ message: formatted });
  });

  app.post('/api/messages/:id/react', requireAuth, (req, res) => {
    const emoji = typeof req.body?.emoji === 'string' ? req.body.emoji.trim() : '';
    if (!emoji || !ALLOWED_REACTIONS.has(emoji)) {
      return res.status(400).json({ error: 'Invalid reaction emoji.' });
    }

    const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(req.params.id);
    if (!msg) return res.status(404).json({ error: 'Message not found.' });

    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(msg.conversation_id);
    if (!isConversationParticipant(db, conv, req.user.id)) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    if (msg.is_deleted) {
      return res.status(400).json({ error: 'Cannot react to an unsent message.' });
    }

    let reactions = {};
    try {
      reactions = JSON.parse(msg.reactions_json || '{}');
    } catch {
      reactions = {};
    }

    const existingList = Array.isArray(reactions[emoji]) ? reactions[emoji] : [];
    if (existingList.includes(req.user.id)) {
      const nextList = existingList.filter((id) => id !== req.user.id);
      if (nextList.length === 0) delete reactions[emoji];
      else reactions[emoji] = nextList;
    } else {
      reactions[emoji] = [...existingList, req.user.id];
    }

    db.prepare('UPDATE messages SET reactions_json = ? WHERE id = ?').run(JSON.stringify(reactions), msg.id);

    const payload = {
      type: 'message:reaction',
      conversationId: msg.conversation_id,
      messageId: msg.id,
      reactions
    };
    emitToConversation(conv.id, payload);

    return res.json({ reactions });
  });

  app.delete('/api/messages/:id', requireAuth, (req, res) => {
    const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(req.params.id);
    if (!msg) return res.status(404).json({ error: 'Message not found.' });
    if (msg.sender_id !== req.user.id) {
      return res.status(403).json({ error: 'You can only unsend your own messages.' });
    }

    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(msg.conversation_id);
    if (msg.media_id) {
      const media = db.prepare('SELECT id, stored_name FROM media_files WHERE id = ?').get(msg.media_id);
      if (media) {
        fs.rmSync(path.join(uploadDir, media.stored_name), { force: true });
        db.prepare('UPDATE messages SET media_id = NULL WHERE id = ?').run(msg.id);
        db.prepare('DELETE FROM media_files WHERE id = ?').run(media.id);
      }
    }

    db.prepare("UPDATE messages SET is_deleted = 1, body = '', reactions_json = '{}' WHERE id = ?").run(msg.id);

    if (conv) {
      const payload = {
        type: 'message:deleted',
        conversationId: conv.id,
        messageId: msg.id
      };
      emitToConversation(conv.id, payload);
    }

    return res.json({ ok: true });
  });

  // --- AUTHENTICATED MEDIA STREAMING (with HTTP Range support for audio scrubbing) ---

  app.get('/api/media/:id', requireAuth, (req, res) => {
    const media = db.prepare('SELECT * FROM media_files WHERE id = ?').get(req.params.id);
    if (!media) return res.status(404).json({ error: 'Media not found.' });

    if (media.kind !== 'avatar') {
      const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(media.conversation_id);
      if (!isConversationParticipant(db, conv, req.user.id)) {
        return res.status(403).json({ error: 'Access denied to this conversation media.' });
      }
    }

    const filePath = path.join(uploadDir, path.basename(media.stored_name));
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Media file missing.' });
    }

    const stat = fs.statSync(filePath);
    const total = stat.size;
    res.setHeader('Content-Type', media.mime_type);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Accept-Ranges', 'bytes');

    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match) {
        return res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
      }
      const start = match[1] ? parseInt(match[1], 10) : 0;
      const end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
      if (start > end || start >= total) {
        return res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.setHeader('Content-Length', end - start + 1);
      return fs.createReadStream(filePath, { start, end }).pipe(res);
    }

    res.setHeader('Content-Length', total);
    return fs.createReadStream(filePath).pipe(res);
  });

  // Static frontend assets
  app.use(express.static(publicDir));

  // WebSocket upgrade authentication
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }

    const cookies = parseCookies(req.headers.cookie || '');
    const resolved = resolveSessionUser(cookies[COOKIE_NAME]);
    if (!resolved) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.userId = resolved.user.id;
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    const uid = ws.userId;
    if (!userSockets.has(uid)) userSockets.set(uid, new Set());
    const wasOffline = userSockets.get(uid).size === 0;
    userSockets.get(uid).add(ws);

    if (wasOffline) {
      db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(Date.now(), uid);
      broadcastPresence(uid, true);
    }

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (msg && msg.type === 'typing' && typeof msg.conversationId === 'string') {
        const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(msg.conversationId);
        if (!isConversationParticipant(db, conv, uid)) return;
        emitToConversation(conv.id, {
          type: 'typing',
          conversationId: conv.id,
          userId: uid,
          isTyping: Boolean(msg.isTyping)
        }, uid);
        return;
      }

      const CALL_SIGNALS = new Set(['call:invite', 'call:answer', 'call:ice', 'call:reject', 'call:hangup']);
      if (msg && CALL_SIGNALS.has(msg.type) && typeof msg.conversationId === 'string') {
        const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(msg.conversationId);
        if (!conv || conv.is_group || !isConversationParticipant(db, conv, uid)) return;
        const peerId = conv.user1_id === uid ? conv.user2_id : conv.user1_id;
        if (!peerId || getBlockState(db, uid, peerId).anyBlocked) {
          emitToUser(uid, { type: 'call:unavailable', conversationId: conv.id, reason: 'Call unavailable.' });
          return;
        }
        const peerRow = db.prepare('SELECT id, is_bot FROM users WHERE id = ?').get(peerId);
        if (!peerRow || peerRow.is_bot) {
          emitToUser(uid, { type: 'call:unavailable', conversationId: conv.id, reason: 'Cannot call assistant bot.' });
          return;
        }
        if (msg.type === 'call:invite') {
          const peerSockets = userSockets.get(peerId);
          if (!peerSockets || peerSockets.size === 0) {
            emitToUser(uid, { type: 'call:unavailable', conversationId: conv.id, reason: 'User is offline.' });
            return;
          }
          const callerRow = db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
          emitToUser(peerId, {
            type: 'call:invite',
            conversationId: conv.id,
            callType: msg.callType === 'video' ? 'video' : 'audio',
            offer: msg.offer,
            fromUser: toPublicUser(callerRow, getOnlineUserIds())
          });
        } else {
          emitToUser(peerId, {
            type: msg.type,
            conversationId: conv.id,
            fromUserId: uid,
            answer: msg.answer,
            candidate: msg.candidate,
            reason: msg.reason
          });
        }
      }
    });

    ws.on('close', () => {
      const set = userSockets.get(uid);
      if (set) {
        set.delete(ws);
        if (set.size === 0) {
          userSockets.delete(uid);
          db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(Date.now(), uid);
          broadcastPresence(uid, false);
        }
      }
    });
  });

  function close() {
    for (const sockets of userSockets.values()) {
      for (const ws of sockets) ws.close();
    }
    userSockets.clear();
    wss.close();
    server.close();
    db.close();
  }

  return { app, server, db, wss, close };
}

module.exports = { createApp };

