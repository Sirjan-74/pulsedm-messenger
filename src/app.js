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
  resolvePersistentSessionSecret,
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
  inspectFileBuffer,
  sanitizeFileName,
  pickAvatarColor,
  AVATAR_GRADIENTS
} = require('./security');
const { sendWelcomeFromBot, scheduleBotReply } = require('./bot');
const { resolveSmtpConfig, createMailer, sendVerificationEmail } = require('./mail');

const ALLOWED_REACTIONS = new Set(['❤️', '😂', '😮', '😢', '🙏', '👍', '🔥', '👏']);

// Message request states (DMs only):
//   0 = normal conversation (main inbox)
//   1 = pending — a stranger's DM awaiting the recipient's acceptance
//   2 = declined — hidden from the recipient (a new message re-requests it)
const REQUEST_NONE = 0;
const REQUEST_PENDING = 1;
const REQUEST_DECLINED = 2;

/**
 * True when `userId` is the non-creator of a DM whose request is still pending
 * (or declined) — i.e. the person who must Accept / Delete / Block it.
 */
function isRequestRecipient(conv, userId) {
  if (!conv || conv.is_group) return false;
  if ((conv.request_state || REQUEST_NONE) === REQUEST_NONE) return false;
  return Boolean(conv.created_by) && conv.created_by !== userId;
}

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

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

async function createApp(options = {}) {
  const rootDir = options.rootDir || path.resolve(__dirname, '..');
  const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(rootDir, 'data');
  const dbPath = options.dbPath || process.env.DB_PATH || path.join(dataDir, 'instadm.db');
  const uploadDir = options.uploadDir || process.env.UPLOAD_DIR || (process.env.DATA_DIR ? path.join(dataDir, 'uploads') : path.join(rootDir, 'uploads'));
  const secretFilePath = options.secretFilePath || path.join(dataDir, '.session_secret');
  const publicDir = options.publicDir || path.join(rootDir, 'public');

  const db = await createDatabase({
    dbPath,
    databaseUrl: options.databaseUrl !== undefined ? options.databaseUrl : process.env.DATABASE_URL
  });
  if (!db.isPostgres) {
    fs.mkdirSync(uploadDir, { recursive: true });
  }
  const secret = await resolvePersistentSessionSecret(db, secretFilePath, loadSessionSecret);

  const app = express();
  app.set('trust proxy', 1);
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  // userId -> Set<WebSocket>
  const userSockets = new Map();

  // Users who turned "Show online status" off are excluded from presence.
  const presenceHidden = new Set(
    (await db.all('SELECT id FROM users WHERE show_presence = 0')).map((r) => r.id)
  );

  function getOnlineUserIds() {
    const set = new Set();
    for (const [uid, sockets] of userSockets.entries()) {
      if (sockets.size > 0 && !presenceHidden.has(uid)) set.add(uid);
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

  async function emitToConversation(conversationId, payload, excludeUserId = null) {
    const memberIds = await getConversationMemberIds(db, conversationId);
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

  // --- WEB PUSH (VAPID) ---
  // Pushes are only sent to members with NO live WebSocket — online clients
  // already render in-page chime + desktop notifications.
  const pushLib = options.pushLib || require('web-push');
  let cachedVapid = null;

  async function resolveVapidKeys() {
    if (cachedVapid) return cachedVapid;
    const envPub = process.env.VAPID_PUBLIC_KEY;
    const envPriv = process.env.VAPID_PRIVATE_KEY;
    if (envPub && envPriv && envPub.length >= 60 && envPriv.length >= 40) {
      cachedVapid = {
        publicKey: envPub,
        privateKey: envPriv,
        subject: process.env.VAPID_SUBJECT || 'mailto:support@pulsedm.app'
      };
      return cachedVapid;
    }
    const existing = await db.get('SELECT value FROM app_settings WHERE key = ?', 'vapid_keys');
    if (existing && existing.value) {
      try {
        const parsed = JSON.parse(existing.value);
        if (parsed.publicKey && parsed.privateKey) {
          cachedVapid = parsed;
          return cachedVapid;
        }
      } catch {
        // fall through and regenerate
      }
    }
    const generated = await pushLib.generateVAPIDKeys();
    const record = {
      publicKey: generated.publicKey,
      privateKey: generated.privateKey,
      subject: 'mailto:support@pulsedm.app'
    };
    await db.run(
      `INSERT INTO app_settings (key, value) VALUES ('vapid_keys', ?) ON CONFLICT (key) DO NOTHING`,
      JSON.stringify(record)
    );
    const stored = await db.get('SELECT value FROM app_settings WHERE key = ?', 'vapid_keys');
    cachedVapid = stored ? JSON.parse(stored.value) : record;
    return cachedVapid;
  }

  async function sendPushToUser(userId, payload) {
    if (options.disablePush) return;
    let subs;
    try {
      subs = await db.all('SELECT * FROM push_subscriptions WHERE user_id = ?', userId);
    } catch {
      return;
    }
    if (!subs || subs.length === 0) return;

    let vapid;
    try {
      vapid = await resolveVapidKeys();
    } catch {
      return;
    }

    for (const s of subs) {
      try {
        await pushLib.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify(payload),
          {
            vapidDetails: {
              subject: vapid.subject,
              publicKey: vapid.publicKey,
              privateKey: vapid.privateKey
            },
            TTL: 60 * 60 * 24
          }
        );
      } catch (err) {
        const status = err && err.statusCode;
        if (status === 404 || status === 410) {
          // Subscription expired or was unsubscribed — clean it up.
          await db.run('DELETE FROM push_subscriptions WHERE id = ?', s.id).catch(() => {});
        }
        // Other errors (network, 429, 5xx): keep the subscription.
      }
    }
  }

  function pushPreview(message) {
    if (!message) return 'New message';
    if (message.isDeleted) return 'Message unsent';
    if (message.type === 'image') return message.body ? `📷 ${message.body}` : '📷 Photo';
    if (message.type === 'audio') return '🎤 Voice message';
    if (message.type === 'file') return `📎 ${message.media?.originalName || 'Document'}`;
    return String(message.body || '').slice(0, 140);
  }

  async function pushMessageNotification(conv, message, requestPending) {
    try {
      const sender = message?.sender || null;
      if (!sender) return;
      let targets = [];
      if (conv.is_group) {
        const memberIds = await getConversationMemberIds(db, conv.id);
        targets = memberIds.filter((id) => id !== sender.id);
      } else {
        const peerId = conv.user1_id === sender.id ? conv.user2_id : conv.user1_id;
        if (peerId) targets = [peerId];
      }

      for (const uid of targets) {
        const sockets = userSockets.get(uid);
        if (sockets && sockets.size > 0) continue; // online — page handles it

        const mutedRow = await db.get(
          'SELECT muted FROM conversation_members WHERE conversation_id = ? AND user_id = ?',
          conv.id,
          uid
        );
        if (mutedRow && mutedRow.muted) continue;

        const title = requestPending && !conv.is_group
          ? `📩 Message request from ${sender.displayName}`
          : conv.is_group
            ? `${sender.displayName} · ${conv.title || 'Group'}`
            : sender.displayName;

        await sendPushToUser(uid, {
          type: 'message',
          title,
          body: pushPreview(message),
          tag: `msg-${conv.id}`,
          url: `/?conv=${conv.id}`
        });
      }
    } catch {
      // never let push failures affect message delivery
    }
  }

  async function broadcastPresence(userId, isOnline) {
    if (presenceHidden.has(userId)) return; // opted out of presence
    const peers = await db.all(
      `SELECT DISTINCT cm2.user_id
       FROM conversation_members cm1
       JOIN conversation_members cm2 ON cm1.conversation_id = cm2.conversation_id
       WHERE cm1.user_id = ? AND cm2.user_id != ?`,
      userId,
      userId
    );

    for (const p of peers) {
      emitToUser(p.user_id, {
        type: 'presence',
        userId,
        isOnline,
        lastSeenAt: Date.now()
      });
    }
  }

  async function buildConversationSummary(conv, currentUserId, onlineIds) {
    const memberIds = await getConversationMemberIds(db, conv.id);
    const members = [];
    for (const id of memberIds) {
      const u = await db.get('SELECT * FROM users WHERE id = ?', id);
      if (u) members.push(toPublicUser(u, onlineIds));
    }

    const otherMembers = members.filter((m) => m.id !== currentUserId);
    const otherUser = conv.is_group ? null : (otherMembers[0] || members[0] || null);

    const lastRow = await db.get(
      `SELECT * FROM messages
       WHERE conversation_id = ? AND is_deleted = 0
       ORDER BY created_at DESC
       LIMIT 1`,
      conv.id
    );

    const unread = await db.get(
      `SELECT COUNT(*) AS count FROM messages
       WHERE conversation_id = ? AND sender_id != ? AND read_at IS NULL AND is_deleted = 0`,
      conv.id,
      currentUserId
    );

    const blockState = !conv.is_group && otherUser
      ? await getBlockState(db, currentUserId, otherUser.id)
      : { blockedByMe: false, blockedMe: false, anyBlocked: false };

    const myMember = await db.get(
      'SELECT muted, pinned, archived, folder FROM conversation_members WHERE conversation_id = ? AND user_id = ?',
      conv.id,
      currentUserId
    );

    return {
      id: conv.id,
      theme: conv.theme || null,
      pinnedForMe: Boolean(myMember?.pinned),
      archivedForMe: Boolean(myMember?.archived),
      mutedForMe: Boolean(myMember?.muted),
      folderForMe: myMember?.folder || null,
      isGroup: Boolean(conv.is_group),
      title: conv.is_group ? (conv.title || 'Group Chat') : (otherUser?.displayName || 'Chat'),
      vanishMode: Boolean(conv.vanish_mode),
      requestState: conv.is_group ? REQUEST_NONE : (conv.request_state || REQUEST_NONE),
      createdByMe: Boolean(conv.created_by) && conv.created_by === currentUserId,
      blockState,
      avatarColor: conv.is_group ? pickAvatarColor(conv.id) : (otherUser?.avatarColor || pickAvatarColor(conv.id)),
      members,
      otherUser,
      lastMessage: lastRow ? await formatMessageRow(db, lastRow) : null,
      unreadCount: Number(unread?.count || 0),
      updatedAt: conv.updated_at
    };
  }

  async function purgeSeenVanishMessages(conversationId) {
    const vanishRows = await db.all(
      `SELECT id, media_id FROM messages
       WHERE conversation_id = ? AND is_vanish = 1 AND read_at IS NOT NULL`,
      conversationId
    );
    if (vanishRows.length === 0) return [];

    const clearedIds = vanishRows.map((r) => r.id);
    for (const r of vanishRows) {
      if (r.media_id) {
        const media = await db.get('SELECT id, stored_name FROM media_files WHERE id = ?', r.media_id);
        if (media) {
          if (!db.isPostgres) {
            fs.rmSync(path.join(uploadDir, media.stored_name), { force: true });
          }
          await db.run('DELETE FROM media_files WHERE id = ?', media.id);
        }
      }
      await db.run('DELETE FROM messages WHERE id = ?', r.id);
    }

    await emitToConversation(conversationId, {
      type: 'vanish:cleared',
      conversationId,
      messageIds: clearedIds
    });
    return clearedIds;
  }

  async function resolveSessionUser(rawToken) {
    const sessionId = verifySessionToken(rawToken, secret);
    if (!sessionId) return null;
    const now = Date.now();
    const row = await db.get(
      `SELECT s.id AS session_id, s.expires_at, u.*
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.id = ?`,
      sessionId
    );

    if (!row) return null;
    if (row.expires_at < now) {
      await db.run('DELETE FROM sessions WHERE id = ?', sessionId);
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

  async function createSessionForUser(req, res, userId) {
    const sessionId = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    const expiresAt = now + SESSION_TTL_MS;
    const ua = String(req.headers['user-agent'] || '').slice(0, 200);
    await db.run(
      `INSERT INTO sessions (id, user_id, user_agent, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
      sessionId,
      userId,
      ua,
      now,
      expiresAt
    );
    setSessionCookie(req, res, sessionId);
    return sessionId;
  }

  // --- Email OTP verification -------------------------------------------
  // Active only when SMTP is configured (option or SMTP_HOST env). Without
  // it, signup behaves exactly as before: instant account creation.
  const smtpConfig = resolveSmtpConfig(options);
  const emailMailer = smtpConfig ? createMailer(smtpConfig) : null;
  const OTP_TTL_MS = Number(options.otpTtlMs) || 10 * 60 * 1000;
  const OTP_RESEND_COOLDOWN_MS = Number(options.otpCooldownMs) || 60 * 1000;
  const OTP_MAX_ATTEMPTS = 5;
  const OTP_TTL_MINUTES = Math.max(1, Math.round(OTP_TTL_MS / 60000));

  // Creates (or replaces) the pending signup row and emails the code.
  // Returns the pendingId; throws when the email could not be sent.
  async function issueOtpPending({ username, displayName, email, passwordHash, avatarColor }) {
    const now = Date.now();
    // Retry-safe: a signup retry for the same email replaces the old code.
    await db.run('DELETE FROM pending_registrations WHERE email = ?', email);
    await db.run('DELETE FROM pending_registrations WHERE otp_expires_at < ?', now);
    const pendingId = crypto.randomUUID();
    const code = String(crypto.randomInt(100000, 1000000));
    await db.run(
      `INSERT INTO pending_registrations
         (id, username, display_name, email, password_hash, avatar_color, otp_hash, attempts, otp_expires_at, last_sent_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      pendingId, username, displayName, email, passwordHash, avatarColor,
      hashPassword(code), now + OTP_TTL_MS, now, now
    );
    try {
      await sendVerificationEmail({
        mailer: emailMailer,
        from: smtpConfig.from,
        to: email,
        displayName,
        code,
        ttlMinutes: OTP_TTL_MINUTES
      });
    } catch (err) {
      await db.run('DELETE FROM pending_registrations WHERE id = ?', pendingId);
      console.error('OTP email failed:', err.message);
      throw err;
    }
    return pendingId;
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

  // API responses must never be served from the browser's HTTP cache —
  // a stale cached inbox/messages response would resurrect cleared chats.
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      storage: db.isPostgres ? 'postgres' : 'sqlite',
      uptime: Math.round(process.uptime())
    });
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

  const requireAuth = asyncHandler(async (req, res, next) => {
    const resolved = await resolveSessionUser(req.cookies[COOKIE_NAME]);
    if (!resolved) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    req.user = resolved.user;
    req.sessionId = resolved.sessionId;
    return next();
  });

  // --- AUTH ROUTES ---

  app.post('/api/auth/signup', authLimiter, asyncHandler(async (req, res) => {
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

    const existingUser = await db.get(
      'SELECT id FROM users WHERE username = ? OR email = ?',
      username,
      email
    );
    if (existingUser) {
      return res.status(409).json({ error: 'Username or email is already registered.' });
    }

    const passwordHash = hashPassword(req.body.password);
    const avatarColor = pickAvatarColor(username);

    // Email verification enabled (SMTP configured): the account is only
    // created after the emailed OTP is confirmed — no session yet.
    if (emailMailer) {
      const nameTaken = await db.get(
        'SELECT id, email FROM pending_registrations WHERE username = ?',
        username
      );
      if (nameTaken && nameTaken.email !== email) {
        return res.status(409).json({ error: 'Username or email is already registered.' });
      }
      try {
        const pendingId = await issueOtpPending({ username, displayName, email, passwordHash, avatarColor });
        return res.status(201).json({ verificationRequired: true, pendingId, email });
      } catch (err) {
        return res.status(500).json({ error: 'Could not send the verification email. Please try again.' });
      }
    }

    const userId = crypto.randomUUID();
    const now = Date.now();

    await db.run(
      `INSERT INTO users (id, username, display_name, email, password_hash, bio, avatar_color, is_bot, last_seen_at, created_at)
       VALUES (?, ?, ?, ?, ?, '', ?, 0, ?, ?)`,
      userId,
      username,
      displayName,
      email,
      passwordHash,
      avatarColor,
      now,
      now
    );

    await createSessionForUser(req, res, userId);
    await sendWelcomeFromBot({ db, userId, emitToUser });

    const created = await db.get('SELECT * FROM users WHERE id = ?', userId);
    return res.status(201).json({
      user: {
        ...toPublicUser(created, getOnlineUserIds()),
        email: created.email
      }
    });
  }));

  // Confirm the emailed OTP and create the account (verification flow only).
  app.post('/api/auth/verify-otp', authLimiter, asyncHandler(async (req, res) => {
    if (!emailMailer) {
      return res.status(404).json({ error: 'Email verification is not enabled.' });
    }
    const pendingId = typeof req.body?.pendingId === 'string' ? req.body.pendingId : '';
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    if (!pendingId || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: 'Enter the 6-digit verification code.' });
    }

    const pending = await db.get('SELECT * FROM pending_registrations WHERE id = ?', pendingId);
    if (!pending) {
      return res.status(400).json({ error: 'Verification expired. Please sign up again.' });
    }
    const now = Date.now();
    if (pending.otp_expires_at < now) {
      await db.run('DELETE FROM pending_registrations WHERE id = ?', pendingId);
      return res.status(400).json({ error: 'Verification code expired. Please sign up again.' });
    }
    if (pending.attempts >= OTP_MAX_ATTEMPTS) {
      await db.run('DELETE FROM pending_registrations WHERE id = ?', pendingId);
      return res.status(400).json({ error: 'Too many incorrect attempts. Please sign up again.' });
    }
    if (!verifyPassword(code, pending.otp_hash)) {
      await db.run(
        'UPDATE pending_registrations SET attempts = attempts + 1 WHERE id = ?',
        pendingId
      );
      const left = OTP_MAX_ATTEMPTS - (pending.attempts + 1);
      return res.status(400).json({
        error: left > 0
          ? `Incorrect code. ${left} attempt${left === 1 ? '' : 's'} left.`
          : 'Too many incorrect attempts. Please sign up again.'
      });
    }

    // Code is correct -> create the real account (re-check for races).
    const existing = await db.get(
      'SELECT id FROM users WHERE username = ? OR email = ?',
      pending.username,
      pending.email
    );
    if (existing) {
      await db.run('DELETE FROM pending_registrations WHERE id = ?', pendingId);
      return res.status(409).json({ error: 'Username or email is already registered.' });
    }

    const userId = crypto.randomUUID();
    const ts = Date.now();
    await db.run(
      `INSERT INTO users (id, username, display_name, email, password_hash, bio, avatar_color, is_bot, last_seen_at, created_at)
       VALUES (?, ?, ?, ?, ?, '', ?, 0, ?, ?)`,
      userId,
      pending.username,
      pending.display_name,
      pending.email,
      pending.password_hash,
      pending.avatar_color,
      ts,
      ts
    );
    await db.run('DELETE FROM pending_registrations WHERE id = ?', pendingId);
    await createSessionForUser(req, res, userId);
    await sendWelcomeFromBot({ db, userId, emitToUser });

    const created = await db.get('SELECT * FROM users WHERE id = ?', userId);
    return res.status(201).json({
      user: {
        ...toPublicUser(created, getOnlineUserIds()),
        email: created.email
      }
    });
  }));

  // Request a fresh OTP for a pending signup (60s cooldown).
  app.post('/api/auth/resend-otp', authLimiter, asyncHandler(async (req, res) => {
    if (!emailMailer) {
      return res.status(404).json({ error: 'Email verification is not enabled.' });
    }
    const email = validateEmail(req.body?.email);
    if (!email) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    const pending = await db.get('SELECT * FROM pending_registrations WHERE email = ?', email);
    if (!pending) {
      return res.status(404).json({ error: 'No pending verification for this email.' });
    }
    const now = Date.now();
    const waitMs = pending.last_sent_at + OTP_RESEND_COOLDOWN_MS - now;
    if (waitMs > 0) {
      return res.status(429).json({
        error: `Please wait ${Math.ceil(waitMs / 1000)}s before requesting a new code.`,
        retryAfterMs: waitMs
      });
    }

    const code = String(crypto.randomInt(100000, 1000000));
    await db.run(
      'UPDATE pending_registrations SET otp_hash = ?, attempts = 0, otp_expires_at = ?, last_sent_at = ? WHERE id = ?',
      hashPassword(code), now + OTP_TTL_MS, now, pending.id
    );
    try {
      await sendVerificationEmail({
        mailer: emailMailer,
        from: smtpConfig.from,
        to: email,
        displayName: pending.display_name,
        code,
        ttlMinutes: OTP_TTL_MINUTES
      });
    } catch (err) {
      console.error('OTP resend failed:', err.message);
      return res.status(500).json({ error: 'Could not send the verification email. Please try again.' });
    }
    return res.status(200).json({ ok: true });
  }));

  app.post('/api/auth/login', authLimiter, asyncHandler(async (req, res) => {
    let identifier = typeof req.body?.identifier === 'string' ? req.body.identifier.trim().toLowerCase() : '';
    if (identifier.startsWith('@') && !identifier.includes('@', 1)) {
      identifier = identifier.slice(1);
    }
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!identifier || !password) {
      return res.status(400).json({ error: 'Username/email and password are required.' });
    }

    const user = await db.get(
      'SELECT * FROM users WHERE (username = ? OR email = ?) AND is_bot = 0',
      identifier,
      identifier
    );

    if (!user || !verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: 'Invalid credentials.' });
    }

    const now = Date.now();
    await db.run('UPDATE users SET last_seen_at = ? WHERE id = ?', now, user.id);
    await createSessionForUser(req, res, user.id);

    return res.json({
      user: {
        ...toPublicUser(user, getOnlineUserIds()),
        email: user.email
      }
    });
  }));

  app.post('/api/auth/logout', asyncHandler(async (req, res) => {
    const resolved = await resolveSessionUser(req.cookies[COOKIE_NAME]);
    if (resolved) {
      await db.run('DELETE FROM sessions WHERE id = ?', resolved.sessionId);
    }
    res.clearCookie(COOKIE_NAME, { path: '/' });
    return res.json({ ok: true });
  }));

  app.post('/api/auth/logout-all', requireAuth, asyncHandler(async (req, res) => {
    await db.run('DELETE FROM sessions WHERE user_id = ?', req.user.id);
    const sockets = userSockets.get(req.user.id);
    if (sockets) {
      for (const ws of sockets) {
        ws.close(4001, 'Logged out from all sessions');
      }
      userSockets.delete(req.user.id);
    }
    res.clearCookie(COOKIE_NAME, { path: '/' });
    return res.json({ ok: true });
  }));

  app.get('/api/auth/me', requireAuth, (req, res) => {
    return res.json({
      user: {
        ...toPublicUser(req.user, getOnlineUserIds()),
        email: req.user.email,
        isPrivate: Boolean(req.user.is_private),
        readReceipts: Boolean(req.user.read_receipts_enabled),
        showPresence: Boolean(req.user.show_presence)
      }
    });
  });

  // --- PROFILE ROUTES ---

  app.patch('/api/profile', requireAuth, asyncHandler(async (req, res) => {
    const displayName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim() : req.user.display_name;
    const bio = typeof req.body?.bio === 'string' ? req.body.bio.trim() : req.user.bio;

    if (!displayName || displayName.length > 50) {
      return res.status(400).json({ error: 'Display name must be between 1 and 50 characters.' });
    }
    if (bio.length > 160) {
      return res.status(400).json({ error: 'Bio must be 160 characters or fewer.' });
    }

    const sets = ['display_name = ?', 'bio = ?'];
    const params = [displayName, bio];

    const boolFields = [
      ['isPrivate', 'is_private'],
      ['readReceipts', 'read_receipts_enabled'],
      ['showPresence', 'show_presence']
    ];
    for (const [key, column] of boolFields) {
      if (req.body[key] !== undefined) {
        if (typeof req.body[key] !== 'boolean') {
          return res.status(400).json({ error: `${key} must be a boolean.` });
        }
        sets.push(`${column} = ?`);
        params.push(req.body[key] ? 1 : 0);
      }
    }

    // Accent (avatar gradient) color: allowlist only.
    if (req.body.avatarColor !== undefined) {
      if (typeof req.body.avatarColor !== 'string' || !AVATAR_GRADIENTS.includes(req.body.avatarColor)) {
        return res.status(400).json({ error: 'Invalid avatar color.' });
      }
      sets.push('avatar_color = ?');
      params.push(req.body.avatarColor);
    }

    params.push(req.user.id);
    await db.run(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, ...params);
    const updated = await db.get('SELECT * FROM users WHERE id = ?', req.user.id);

    // Presence toggle takes effect immediately for live sessions.
    if (req.body.showPresence !== undefined) {
      const hidden = !req.body.showPresence;
      const online = (userSockets.get(req.user.id)?.size || 0) > 0;
      if (hidden && !presenceHidden.has(req.user.id)) {
        if (online) await broadcastPresence(req.user.id, false);
        presenceHidden.add(req.user.id);
      } else if (!hidden && presenceHidden.has(req.user.id)) {
        presenceHidden.delete(req.user.id);
        if (online) await broadcastPresence(req.user.id, true);
      }
    }

    return res.json({
      user: {
        ...toPublicUser(updated, getOnlineUserIds()),
        email: updated.email,
        isPrivate: Boolean(updated.is_private),
        readReceipts: Boolean(updated.read_receipts_enabled),
        showPresence: Boolean(updated.show_presence)
      }
    });
  }));

  app.post('/api/profile/password', requireAuth, asyncHandler(async (req, res) => {
    const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
    const newPassword = req.body?.newPassword;
    const err = validatePassword(newPassword);
    if (err) return res.status(400).json({ error: err });

    if (!verifyPassword(currentPassword, req.user.password_hash)) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }

    const newHash = hashPassword(newPassword);
    await db.run('UPDATE users SET password_hash = ? WHERE id = ?', newHash, req.user.id);
    await db.run('DELETE FROM sessions WHERE user_id = ? AND id != ?', req.user.id, req.sessionId);
    return res.json({ ok: true });
  }));

  app.post('/api/profile/avatar', requireAuth, uploadMemory.single('avatar'), asyncHandler(async (req, res) => {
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
    if (!db.isPostgres) {
      fs.writeFileSync(path.join(uploadDir, storedName), req.file.buffer);
    }

    const now = Date.now();
    await db.run(
      `INSERT INTO media_files (id, uploader_id, conversation_id, kind, mime_type, stored_name, size_bytes, duration_ms, data, created_at)
       VALUES (?, ?, NULL, 'avatar', ?, ?, ?, 0, ?, ?)`,
      mediaId,
      req.user.id,
      inspected.mime,
      storedName,
      req.file.buffer.length,
      db.isPostgres ? req.file.buffer : null,
      now
    );

    const oldAvatarId = req.user.avatar_media_id;
    await db.run('UPDATE users SET avatar_media_id = ? WHERE id = ?', mediaId, req.user.id);
    if (oldAvatarId) {
      const oldRow = await db.get('SELECT stored_name FROM media_files WHERE id = ?', oldAvatarId);
      if (oldRow) {
        if (!db.isPostgres) {
          fs.rmSync(path.join(uploadDir, oldRow.stored_name), { force: true });
        }
        await db.run('DELETE FROM media_files WHERE id = ?', oldAvatarId);
      }
    }

    const updated = await db.get('SELECT * FROM users WHERE id = ?', req.user.id);
    return res.json({
      user: {
        ...toPublicUser(updated, getOnlineUserIds()),
        email: updated.email
      }
    });
  }));

  // --- ACTIVE SESSIONS / DEVICES ---

  app.get('/api/profile/sessions', requireAuth, asyncHandler(async (req, res) => {
    const rows = await db.all(
      `SELECT id, user_agent, created_at, expires_at FROM sessions
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT 50`,
      req.user.id
    );
    return res.json({
      sessions: rows.map((r) => ({
        id: r.id,
        userAgent: r.user_agent || '',
        createdAt: r.created_at,
        expiresAt: r.expires_at,
        current: r.id === req.sessionId
      }))
    });
  }));

  app.delete('/api/profile/sessions/:id', requireAuth, asyncHandler(async (req, res) => {
    const target = await db.get('SELECT id, user_id FROM sessions WHERE id = ?', req.params.id);
    if (!target || target.user_id !== req.user.id) {
      return res.status(404).json({ error: 'Session not found.' });
    }
    await db.run('DELETE FROM sessions WHERE id = ?', target.id);

    // Close any live WebSocket that authenticated with the revoked session.
    const sockets = userSockets.get(req.user.id);
    if (sockets) {
      for (const ws of sockets) {
        if (ws.sessionId === target.id) ws.close(4001, 'Session revoked');
      }
    }

    const isCurrent = target.id === req.sessionId;
    if (isCurrent) res.clearCookie(COOKIE_NAME, { path: '/' });
    return res.json({ ok: true, current: isCurrent });
  }));

  // --- ACCOUNT DELETION (hard delete, password-confirmed) ---

  app.delete('/api/account', authLimiter, requireAuth, asyncHandler(async (req, res) => {
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!password) {
      return res.status(400).json({ error: 'Password is required to delete your account.' });
    }
    if (!verifyPassword(password, req.user.password_hash)) {
      return res.status(401).json({ error: 'Password is incorrect. Account not deleted.' });
    }

    const userId = req.user.id;

    // 1) Conversations I take part in (needed for events + disk-file scope).
    const myConvs = await db.all(
      `SELECT DISTINCT c.id, c.is_group FROM conversations c
       LEFT JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = ?
       WHERE c.user1_id = ? OR c.user2_id = ? OR cm.user_id IS NOT NULL`,
      userId,
      userId,
      userId
    );

    // 2) Tell the other members BEFORE the wipe:
    //    - DMs vanish for them entirely
    //    - groups stay, but refresh so my messages/membership disappear
    for (const c of myConvs) {
      if (c.is_group) {
        await emitToConversation(c.id, { type: 'conversation:refresh', conversationId: c.id }, userId);
      } else {
        await emitToConversation(c.id, { type: 'conversation:deleted', conversationId: c.id }, userId);
      }
    }

    // 3) Disk files to remove: everything I uploaded, plus every file inside
    //    my DMs (including the peer's copies — those conversations are wiped).
    //    Other people's media in shared groups is intentionally preserved.
    const fileRows = await db.all(
      `SELECT stored_name FROM media_files
       WHERE uploader_id = ?
          OR conversation_id IN (
            SELECT id FROM conversations
            WHERE is_group = 0 AND (user1_id = ? OR user2_id = ?)
          )`,
      userId,
      userId,
      userId
    );

    // 4) Hard delete — FK cascades remove sessions, messages, members, DMs,
    //    notes, blocks and the user row itself (SQLite FKs + Postgres).
    await db.run('DELETE FROM users WHERE id = ?', userId);

    // 5) Remove stored files from disk (SQLite storage mode).
    if (!db.isPostgres) {
      for (const f of fileRows) {
        fs.rmSync(path.join(uploadDir, path.basename(f.stored_name)), { force: true });
      }
    }

    // 6) Close every live WebSocket belonging to the deleted account.
    const sockets = userSockets.get(userId);
    if (sockets) {
      for (const ws of sockets) ws.close(4001, 'Account deleted');
      userSockets.delete(userId);
    }

    res.clearCookie(COOKIE_NAME, { path: '/' });
    return res.json({ ok: true });
  }));

  // --- WEB PUSH SUBSCRIPTIONS ---

  app.get('/api/push/public-key', requireAuth, asyncHandler(async (_req, res) => {
    try {
      const vapid = await resolveVapidKeys();
      return res.json({ publicKey: vapid.publicKey });
    } catch {
      return res.status(503).json({ error: 'Push notifications are unavailable right now.' });
    }
  }));

  app.post('/api/push/subscribe', requireAuth, asyncHandler(async (req, res) => {
    const sub = req.body?.subscription;
    const endpoint = typeof sub?.endpoint === 'string' ? sub.endpoint : '';
    const p256dh = typeof sub?.keys?.p256dh === 'string' ? sub.keys.p256dh : '';
    const auth = typeof sub?.keys?.auth === 'string' ? sub.keys.auth : '';
    if (!endpoint || endpoint.length > 1024 || !p256dh || !auth || p256dh.length > 250 || auth.length > 250) {
      return res.status(400).json({ error: 'Invalid push subscription.' });
    }
    if (!/^https:\/\//.test(endpoint)) {
      return res.status(400).json({ error: 'Push endpoint must be HTTPS.' });
    }
    const ua = String(req.headers['user-agent'] || '').slice(0, 200);
    // Same browser endpoint re-subscribing (e.g. account switch) reassigns it.
    await db.run(
      `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, user_agent, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (endpoint) DO UPDATE SET
         user_id = excluded.user_id,
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         user_agent = excluded.user_agent`,
      crypto.randomUUID(),
      req.user.id,
      endpoint,
      p256dh,
      auth,
      ua,
      Date.now()
    );
    return res.json({ ok: true });
  }));

  app.post('/api/push/unsubscribe', requireAuth, asyncHandler(async (req, res) => {
    const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint : '';
    if (!endpoint) return res.status(400).json({ error: 'endpoint is required.' });
    await db.run(
      'DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?',
      endpoint,
      req.user.id
    );
    return res.json({ ok: true });
  }));

  // --- NOTES (24-Hour Instagram Inbox Statuses) ---

  app.get('/api/notes', requireAuth, asyncHandler(async (req, res) => {
    const now = Date.now();
    await db.run('DELETE FROM notes WHERE expires_at <= ?', now);
    const rows = await db.all(
      `SELECT n.id, n.user_id, n.text, n.created_at, n.expires_at,
              u.username, u.display_name, u.bio, u.avatar_color, u.avatar_media_id, u.is_bot, u.last_seen_at
       FROM notes n
       JOIN users u ON u.id = n.user_id
       WHERE n.expires_at > ?
       ORDER BY CASE WHEN n.user_id = ? THEN 0 ELSE 1 END, n.created_at DESC
       LIMIT 40`,
      now,
      req.user.id
    );

    const onlineIds = getOnlineUserIds();
    return res.json({
      notes: rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        text: r.text,
        createdAt: r.created_at,
        expiresAt: r.expires_at,
        user: toPublicUser({ ...r, id: r.user_id }, onlineIds)
      }))
    });
  }));

  app.post('/api/notes', requireAuth, asyncHandler(async (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text || text.length > 60) {
      return res.status(400).json({ error: 'Note must be between 1 and 60 characters.' });
    }
    const now = Date.now();
    const expiresAt = now + 24 * 60 * 60 * 1000;
    const id = crypto.randomUUID();
    await db.run(
      `INSERT INTO notes (id, user_id, text, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         id = excluded.id,
         text = excluded.text,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at`,
      id,
      req.user.id,
      text,
      now,
      expiresAt
    );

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
  }));

  app.delete('/api/notes', requireAuth, asyncHandler(async (req, res) => {
    await db.run('DELETE FROM notes WHERE user_id = ?', req.user.id);
    emitToAllOnline({ type: 'note:updated' });
    return res.json({ ok: true });
  }));

  // --- BLOCKING ---

  app.get('/api/blocks', requireAuth, asyncHandler(async (req, res) => {
    const rows = await db.all(
      `SELECT u.*
       FROM blocked_users b
       JOIN users u ON u.id = b.blocked_id
       WHERE b.blocker_id = ?
       ORDER BY b.created_at DESC`,
      req.user.id
    );
    const onlineIds = getOnlineUserIds();
    return res.json({ blocked: rows.map((u) => toPublicUser(u, onlineIds)) });
  }));

  app.post('/api/users/:id/block', requireAuth, asyncHandler(async (req, res) => {
    const targetId = req.params.id;
    if (!targetId || targetId === req.user.id) {
      return res.status(400).json({ error: 'Cannot block yourself.' });
    }
    const target = await db.get('SELECT id, is_bot FROM users WHERE id = ?', targetId);
    if (!target) return res.status(404).json({ error: 'User not found.' });
    if (target.is_bot) return res.status(400).json({ error: 'Built-in assistant cannot be blocked.' });

    await db.run(
      `INSERT INTO blocked_users (blocker_id, blocked_id, created_at)
       VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
      req.user.id,
      targetId,
      Date.now()
    );

    // Blocking someone hides any message request pending between the pair.
    const pendingBetween = await db.all(
      `SELECT id FROM conversations
       WHERE is_group = 0 AND request_state = ?
         AND ((user1_id = ? AND user2_id = ?) OR (user1_id = ? AND user2_id = ?))`,
      REQUEST_PENDING,
      req.user.id,
      targetId,
      targetId,
      req.user.id
    );
    for (const c of pendingBetween) {
      await db.run('UPDATE conversations SET request_state = ? WHERE id = ?', REQUEST_DECLINED, c.id);
      await emitToConversation(c.id, {
        type: 'request:state',
        conversationId: c.id,
        requestState: REQUEST_DECLINED
      });
    }

    emitToUser(req.user.id, { type: 'block:updated', userId: targetId });
    emitToUser(targetId, { type: 'block:updated', userId: req.user.id });
    return res.json({ ok: true });
  }));

  app.delete('/api/users/:id/block', requireAuth, asyncHandler(async (req, res) => {
    const targetId = req.params.id;
    await db.run('DELETE FROM blocked_users WHERE blocker_id = ? AND blocked_id = ?', req.user.id, targetId);
    emitToUser(req.user.id, { type: 'block:updated', userId: targetId });
    emitToUser(targetId, { type: 'block:updated', userId: req.user.id });
    return res.json({ ok: true });
  }));

  // --- USERS & CONVERSATIONS ---

  // --- FOLLOW SYSTEM (social layer only — DM/request rules unchanged) ---

  async function getSocialCounts(userId, viewerId) {
    const followers = await db.get(
      "SELECT COUNT(*) AS c FROM follows WHERE followee_id = ? AND status = 'accepted'",
      userId
    );
    const following = await db.get(
      "SELECT COUNT(*) AS c FROM follows WHERE follower_id = ? AND status = 'accepted'",
      userId
    );
    const isFollowing = await db.get(
      "SELECT 1 AS x FROM follows WHERE follower_id = ? AND followee_id = ? AND status = 'accepted'",
      viewerId,
      userId
    );
    const isFollowedBy = await db.get(
      "SELECT 1 AS x FROM follows WHERE follower_id = ? AND followee_id = ? AND status = 'accepted'",
      userId,
      viewerId
    );
    const isRequested = await db.get(
      "SELECT 1 AS x FROM follows WHERE follower_id = ? AND followee_id = ? AND status = 'pending'",
      viewerId,
      userId
    );
    const hasRequestedMe = await db.get(
      "SELECT 1 AS x FROM follows WHERE follower_id = ? AND followee_id = ? AND status = 'pending'",
      userId,
      viewerId
    );
    const counts = {
      followersCount: Number(followers?.c || 0),
      followingCount: Number(following?.c || 0),
      isFollowing: Boolean(isFollowing),
      isFollowedBy: Boolean(isFollowedBy),
      isRequested: Boolean(isRequested),
      hasRequestedMe: Boolean(hasRequestedMe)
    };
    if (userId === viewerId) {
      const incoming = await db.get(
        "SELECT COUNT(*) AS c FROM follows WHERE followee_id = ? AND status = 'pending'",
        userId
      );
      counts.requestsCount = Number(incoming?.c || 0);
    }
    return counts;
  }

  app.get('/api/users/:id/social', requireAuth, asyncHandler(async (req, res) => {
    const target = await db.get('SELECT id FROM users WHERE id = ?', req.params.id);
    if (!target) return res.status(404).json({ error: 'User not found.' });
    return res.json(await getSocialCounts(target.id, req.user.id));
  }));

  app.post('/api/users/:id/follow', requireAuth, asyncHandler(async (req, res) => {
    const targetId = req.params.id;
    if (!targetId || targetId === req.user.id) {
      return res.status(400).json({ error: 'Cannot follow yourself.' });
    }
    const target = await db.get('SELECT * FROM users WHERE id = ?', targetId);
    if (!target) return res.status(404).json({ error: 'User not found.' });

    const existing = await db.get(
      'SELECT status FROM follows WHERE follower_id = ? AND followee_id = ?',
      req.user.id,
      targetId
    );
    if (existing?.status === 'accepted') {
      return res.json({
        ok: true,
        following: true,
        state: 'following',
        ...(await getSocialCounts(targetId, req.user.id))
      });
    }
    if (existing?.status === 'pending') {
      return res.json({
        ok: true,
        following: false,
        state: 'requested',
        ...(await getSocialCounts(targetId, req.user.id))
      });
    }

    // Private accounts: follow becomes a request the target must accept.
    if (target.is_private) {
      await db.run(
        `INSERT INTO follows (follower_id, followee_id, status, created_at)
         VALUES (?, ?, 'pending', ?) ON CONFLICT DO NOTHING`,
        req.user.id,
        targetId,
        Date.now()
      );
      return res.json({
        ok: true,
        following: false,
        state: 'requested',
        ...(await getSocialCounts(targetId, req.user.id))
      });
    }

    const result = await db.run(
      `INSERT INTO follows (follower_id, followee_id, status, created_at)
       VALUES (?, ?, 'accepted', ?) ON CONFLICT DO NOTHING`,
      req.user.id,
      targetId,
      Date.now()
    );
    if (result.changes > 0) {
      const me = await db.get('SELECT * FROM users WHERE id = ?', req.user.id);
      emitToUser(targetId, {
        type: 'follow:new',
        follower: toPublicUser(me, getOnlineUserIds())
      });
    }
    return res.json({
      ok: true,
      following: true,
      state: 'following',
      ...(await getSocialCounts(targetId, req.user.id))
    });
  }));

  app.delete('/api/users/:id/follow', requireAuth, asyncHandler(async (req, res) => {
    const targetId = req.params.id;
    if (!targetId || targetId === req.user.id) {
      return res.status(400).json({ error: 'Cannot unfollow yourself.' });
    }
    const target = await db.get('SELECT id FROM users WHERE id = ?', targetId);
    if (!target) return res.status(404).json({ error: 'User not found.' });
    await db.run('DELETE FROM follows WHERE follower_id = ? AND followee_id = ?', req.user.id, targetId);
    return res.json({
      ok: true,
      following: false,
      state: 'none',
      ...(await getSocialCounts(targetId, req.user.id))
    });
  }));

  async function sendFollowList(req, res, direction) {
    const target = await db.get('SELECT id FROM users WHERE id = ?', req.params.id);
    if (!target) return res.status(404).json({ error: 'User not found.' });
    const rows = direction === 'followers'
      ? await db.all(
          `SELECT u.* FROM follows f JOIN users u ON u.id = f.follower_id
           WHERE f.followee_id = ? AND f.status = 'accepted'
           ORDER BY f.created_at DESC LIMIT 100`,
          target.id
        )
      : await db.all(
          `SELECT u.* FROM follows f JOIN users u ON u.id = f.followee_id
           WHERE f.follower_id = ? AND f.status = 'accepted'
           ORDER BY f.created_at DESC LIMIT 100`,
          target.id
        );
    const onlineIds = getOnlineUserIds();
    const users = [];
    for (const row of rows) {
      const pub = toPublicUser(row, onlineIds);
      const f = await db.get(
        'SELECT 1 AS x FROM follows WHERE follower_id = ? AND followee_id = ?',
        req.user.id,
        row.id
      );
      pub.isFollowing = Boolean(f);
      users.push(pub);
    }
    return res.json({ users, count: users.length });
  }

  app.get('/api/users/:id/followers', requireAuth, asyncHandler((req, res) => sendFollowList(req, res, 'followers')));
  app.get('/api/users/:id/following', requireAuth, asyncHandler((req, res) => sendFollowList(req, res, 'following')));

  // Incoming follow requests (private accounts)
  app.get('/api/follow-requests', requireAuth, asyncHandler(async (req, res) => {
    const rows = await db.all(
      `SELECT u.* FROM follows f JOIN users u ON u.id = f.follower_id
       WHERE f.followee_id = ? AND f.status = 'pending'
       ORDER BY f.created_at DESC LIMIT 100`,
      req.user.id
    );
    const onlineIds = getOnlineUserIds();
    return res.json({ users: rows.map((r) => toPublicUser(r, onlineIds)) });
  }));

  app.post('/api/follow-requests/:id/accept', requireAuth, asyncHandler(async (req, res) => {
    const result = await db.run(
      `UPDATE follows SET status = 'accepted'
       WHERE follower_id = ? AND followee_id = ? AND status = 'pending'`,
      req.params.id,
      req.user.id
    );
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Follow request not found.' });
    }
    const me = await db.get('SELECT * FROM users WHERE id = ?', req.user.id);
    emitToUser(req.params.id, {
      type: 'follow:accepted',
      by: toPublicUser(me, getOnlineUserIds())
    });
    return res.json({ ok: true, ...(await getSocialCounts(req.user.id, req.user.id)) });
  }));

  app.post('/api/follow-requests/:id/decline', requireAuth, asyncHandler(async (req, res) => {
    const result = await db.run(
      `DELETE FROM follows
       WHERE follower_id = ? AND followee_id = ? AND status = 'pending'`,
      req.params.id,
      req.user.id
    );
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Follow request not found.' });
    }
    return res.json({ ok: true });
  }));

  app.get('/api/users', requireAuth, asyncHandler(async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const onlineIds = getOnlineUserIds();
    let rows;
    if (q) {
      const pattern = `%${q}%`;
      rows = await db.all(
        `SELECT * FROM users
         WHERE id != ? AND (LOWER(username) LIKE ? OR LOWER(display_name) LIKE ?)
         ORDER BY is_bot ASC, display_name ASC
         LIMIT 30`,
        req.user.id,
        pattern,
        pattern
      );
    } else {
      rows = await db.all(
        `SELECT * FROM users
         WHERE id != ?
         ORDER BY is_bot DESC, last_seen_at DESC
         LIMIT 30`,
        req.user.id
      );
    }
    return res.json({ users: rows.map((u) => toPublicUser(u, onlineIds)) });
  }));

  app.get('/api/conversations', requireAuth, asyncHandler(async (req, res) => {
    const onlineIds = getOnlineUserIds();
    const wantArchived = req.query.archived === '1';

    // Join is on the member PK → at most one row per conversation, so no
    // DISTINCT needed (which also keeps ORDER BY expressions legal on PG).
    let sql = `SELECT c.* FROM conversations c
       LEFT JOIN conversation_members mine ON mine.conversation_id = c.id AND mine.user_id = ?
       WHERE (c.user1_id = ? OR c.user2_id = ? OR mine.user_id IS NOT NULL)
         AND COALESCE(mine.hidden, 0) = 0
         AND COALESCE(mine.archived, 0) = ?`;
    const params = [req.user.id, req.user.id, req.user.id, wantArchived ? 1 : 0];
    if (!wantArchived) {
      sql += ` AND (c.request_state = ? OR c.created_by = ?)`;
      params.push(REQUEST_NONE, req.user.id);
    }
    sql += ` ORDER BY COALESCE(mine.pinned, 0) DESC, c.updated_at DESC`;

    const convs = await db.all(sql, ...params);

    const items = [];
    for (const conv of convs) {
      items.push(await buildConversationSummary(conv, req.user.id, onlineIds));
    }

    if (wantArchived) {
      return res.json({ conversations: items });
    }

    // Entry point for the Archived view lives on the main inbox response.
    const arc = await db.get(
      `SELECT COUNT(*) AS count,
              COALESCE(SUM((SELECT COUNT(*) FROM messages m
                 WHERE m.conversation_id = cm.conversation_id
                   AND m.sender_id != ? AND m.read_at IS NULL AND m.is_deleted = 0)), 0) AS unread
       FROM conversation_members cm
       JOIN conversations c ON c.id = cm.conversation_id
       WHERE cm.user_id = ? AND COALESCE(cm.archived, 0) = 1`,
      req.user.id,
      req.user.id
    );
    return res.json({
      conversations: items,
      archivedCount: Number(arc?.count || 0),
      archivedUnread: Number(arc?.unread || 0)
    });
  }));

  // --- MESSAGE REQUESTS (stranger DMs land here until accepted) ---

  app.get('/api/requests', requireAuth, asyncHandler(async (req, res) => {
    const rows = await db.all(
      `SELECT DISTINCT c.*
       FROM conversations c
       WHERE c.is_group = 0
         AND c.request_state = ?
         AND COALESCE(c.created_by, '') != ?
         AND (c.user1_id = ? OR c.user2_id = ?)
         AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id)
         AND EXISTS (
           SELECT 1 FROM conversation_members cm
           WHERE cm.conversation_id = c.id AND cm.user_id = ?
             AND COALESCE(cm.hidden, 0) = 0 AND COALESCE(cm.archived, 0) = 0
         )
       ORDER BY c.updated_at DESC`,
      REQUEST_PENDING,
      req.user.id,
      req.user.id,
      req.user.id,
      req.user.id
    );

    const onlineIds = getOnlineUserIds();
    const items = [];
    for (const conv of rows) {
      items.push(await buildConversationSummary(conv, req.user.id, onlineIds));
    }
    return res.json({ requests: items });
  }));

  async function loadDmForRequestAction(req, res, allowedStates) {
    const conv = await db.get('SELECT * FROM conversations WHERE id = ?', req.params.id);
    if (!conv || conv.is_group) {
      res.status(404).json({ error: 'Conversation not found.' });
      return null;
    }
    if (!(await isConversationParticipant(db, conv, req.user.id))) {
      res.status(403).json({ error: 'Access denied.' });
      return null;
    }
    if (conv.created_by === req.user.id || !conv.created_by) {
      res.status(400).json({ error: 'Only the recipient can manage this message request.' });
      return null;
    }
    if (!allowedStates.includes(conv.request_state || REQUEST_NONE)) {
      res.status(409).json({ error: 'This message request is no longer pending.' });
      return null;
    }
    return conv;
  }

  app.post('/api/conversations/:id/accept', requireAuth, asyncHandler(async (req, res) => {
    const conv = await loadDmForRequestAction(req, res, [REQUEST_PENDING]);
    if (!conv) return;

    const now = Date.now();
    await db.run('UPDATE conversations SET request_state = ? WHERE id = ?', REQUEST_NONE, conv.id);
    await db.run('UPDATE conversations SET updated_at = ? WHERE id = ?', now, conv.id);

    await emitToConversation(conv.id, {
      type: 'request:state',
      conversationId: conv.id,
      requestState: REQUEST_NONE
    });

    const onlineIds = getOnlineUserIds();
    return res.json({
      ok: true,
      conversation: await buildConversationSummary(
        { ...conv, request_state: REQUEST_NONE, updated_at: now },
        req.user.id,
        onlineIds
      )
    });
  }));

  app.post('/api/conversations/:id/decline', requireAuth, asyncHandler(async (req, res) => {
    const conv = await loadDmForRequestAction(req, res, [REQUEST_PENDING, REQUEST_DECLINED]);
    if (!conv) return;

    await db.run('UPDATE conversations SET request_state = ? WHERE id = ?', REQUEST_DECLINED, conv.id);

    await emitToConversation(conv.id, {
      type: 'request:state',
      conversationId: conv.id,
      requestState: REQUEST_DECLINED
    });

    return res.json({ ok: true, requestState: REQUEST_DECLINED });
  }));

  app.post('/api/conversations', requireAuth, asyncHandler(async (req, res) => {
    const targetUserId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
    if (!targetUserId || targetUserId === req.user.id) {
      return res.status(400).json({ error: 'Valid target userId is required.' });
    }
    const target = await db.get('SELECT * FROM users WHERE id = ?', targetUserId);
    if (!target) {
      return res.status(404).json({ error: 'User not found.' });
    }
    if ((await getBlockState(db, req.user.id, target.id)).anyBlocked) {
      return res.status(403).json({ error: 'Cannot message a blocked user.' });
    }

    // New DMs from a (non-bot) stranger start as a pending message request.
    // The assistant bot is exempt so its welcome chat lands in the inbox.
    const requestState = target.is_bot ? REQUEST_NONE : REQUEST_PENDING;
    const conv = await getOrCreateConversation(db, req.user.id, target.id, requestState);
    // Actively opening a chat revokes any earlier "delete chat for me" hiding.
    await db.run(
      'UPDATE conversation_members SET hidden = 0 WHERE conversation_id = ? AND user_id = ?',
      conv.id,
      req.user.id
    );
    const onlineIds = getOnlineUserIds();
    return res.status(201).json({
      conversation: await buildConversationSummary(conv, req.user.id, onlineIds)
    });
  }));

  app.post('/api/conversations/group', requireAuth, asyncHandler(async (req, res) => {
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
      const exists = await db.get('SELECT id FROM users WHERE id = ?', uid);
      if (!exists) {
        return res.status(404).json({ error: 'One or more selected users were not found.' });
      }
    }

    const conv = await createGroupConversation(db, req.user.id, title, cleanMemberIds);
    const onlineIds = getOnlineUserIds();

    for (const uid of cleanMemberIds) {
      emitToUser(uid, {
        type: 'conversation:new',
        conversation: await buildConversationSummary(conv, uid, onlineIds)
      });
    }

    return res.status(201).json({
      conversation: await buildConversationSummary(conv, req.user.id, onlineIds)
    });
  }));

  app.get('/api/conversations/:id/messages', requireAuth, asyncHandler(async (req, res) => {
    const conv = await db.get('SELECT * FROM conversations WHERE id = ?', req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!(await isConversationParticipant(db, conv, req.user.id))) {
      return res.status(403).json({ error: 'Access denied.' });
    }

    const now = Date.now();
    const readUpdate = await db.run(
      `UPDATE messages SET read_at = ?
       WHERE conversation_id = ? AND sender_id != ? AND read_at IS NULL`,
      now,
      conv.id,
      req.user.id
    );

    if (readUpdate.changes > 0 && req.user.read_receipts_enabled !== 0) {
      await emitToConversation(conv.id, {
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
      rows = await db.all(
        `SELECT * FROM messages
         WHERE conversation_id = ? AND is_deleted = 0 AND created_at < ?
         ORDER BY created_at DESC
         LIMIT ?`,
        conv.id,
        before,
        limit
      );
    } else {
      rows = await db.all(
        `SELECT * FROM messages
         WHERE conversation_id = ? AND is_deleted = 0
         ORDER BY created_at DESC
         LIMIT ?`,
        conv.id,
        limit
      );
    }

    // Read-receipts privacy: when the other side disabled receipts, their
    // reads of my messages are never revealed back to me (DMs only).
    if (!conv.is_group) {
      const peerId = conv.user1_id === req.user.id ? conv.user2_id : conv.user1_id;
      if (peerId) {
        const peer = await db.get('SELECT read_receipts_enabled FROM users WHERE id = ?', peerId);
        if (peer && peer.read_receipts_enabled === 0) {
          rows = rows.map((r) => (r.sender_id === req.user.id ? { ...r, read_at: null } : r));
        }
      }
    }

    rows.reverse();
    const formatted = [];
    for (const r of rows) {
      formatted.push(await formatMessageRow(db, r));
    }
    return res.json({ messages: formatted });
  }));

  app.post('/api/conversations/:id/read', requireAuth, asyncHandler(async (req, res) => {
    const conv = await db.get('SELECT * FROM conversations WHERE id = ?', req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!(await isConversationParticipant(db, conv, req.user.id))) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    const now = Date.now();
    const result = await db.run(
      `UPDATE messages SET read_at = ?
       WHERE conversation_id = ? AND sender_id != ? AND read_at IS NULL`,
      now,
      conv.id,
      req.user.id
    );

    if (result.changes > 0 && req.user.read_receipts_enabled !== 0) {
      await emitToConversation(conv.id, {
        type: 'message:read',
        conversationId: conv.id,
        readerId: req.user.id,
        readAt: now
      }, req.user.id);
    }
    return res.json({ ok: true, updated: result.changes });
  }));

  app.post('/api/conversations/:id/vanish', requireAuth, asyncHandler(async (req, res) => {
    const conv = await db.get('SELECT * FROM conversations WHERE id = ?', req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!(await isConversationParticipant(db, conv, req.user.id))) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    const enabled = Boolean(req.body?.enabled);
    await db.run('UPDATE conversations SET vanish_mode = ? WHERE id = ?', enabled ? 1 : 0, conv.id);

    let clearedIds = [];
    if (!enabled) {
      clearedIds = await purgeSeenVanishMessages(conv.id);
    }

    await emitToConversation(conv.id, {
      type: 'conversation:vanish',
      conversationId: conv.id,
      vanishMode: enabled,
      toggledBy: req.user.display_name
    });

    return res.json({ vanishMode: enabled, clearedIds });
  }));

  app.post('/api/conversations/:id/vanish/clear', requireAuth, asyncHandler(async (req, res) => {
    const conv = await db.get('SELECT * FROM conversations WHERE id = ?', req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!(await isConversationParticipant(db, conv, req.user.id))) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    const clearedIds = await purgeSeenVanishMessages(conv.id);
    return res.json({ clearedIds });
  }));

  // --- DELETE CHAT (for me) & CLEAR CHAT (unsend everything) ---

  app.delete('/api/conversations/:id', requireAuth, asyncHandler(async (req, res) => {
    const conv = await db.get('SELECT * FROM conversations WHERE id = ?', req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!(await isConversationParticipant(db, conv, req.user.id))) {
      return res.status(403).json({ error: 'Access denied.' });
    }

    const mine = await db.get(
      'SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id = ?',
      conv.id,
      req.user.id
    );
    if (mine) {
      await db.run(
        'UPDATE conversation_members SET hidden = 1 WHERE conversation_id = ? AND user_id = ?',
        conv.id,
        req.user.id
      );
    } else {
      // Legacy participant without a member row: insert one already hidden.
      await db.run(
        `INSERT INTO conversation_members (conversation_id, user_id, role, hidden, joined_at)
         VALUES (?, ?, 'member', 1, ?) ON CONFLICT DO NOTHING`,
        conv.id,
        req.user.id,
        Date.now()
      );
    }

    // Hidden for me only — the other side keeps their copy. A new incoming
    // message clears the flag so the chat reappears (Instagram behavior).
    return res.json({ ok: true });
  }));

  app.post('/api/conversations/:id/clear', requireAuth, asyncHandler(async (req, res) => {
    const conv = await db.get('SELECT * FROM conversations WHERE id = ?', req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!(await isConversationParticipant(db, conv, req.user.id))) {
      return res.status(403).json({ error: 'Access denied.' });
    }

    const mediaRows = await db.all(
      'SELECT id, stored_name FROM media_files WHERE conversation_id = ?',
      conv.id
    );
    if (!db.isPostgres) {
      for (const m of mediaRows) {
        fs.rmSync(path.join(uploadDir, path.basename(m.stored_name)), { force: true });
      }
    }
    await db.run('DELETE FROM media_files WHERE conversation_id = ?', conv.id);

    const result = await db.run(
      `UPDATE messages
       SET is_deleted = 1, body = '', reactions_json = '{}', media_id = NULL
       WHERE conversation_id = ? AND is_deleted = 0`,
      conv.id
    );
    await db.run('UPDATE conversations SET updated_at = ? WHERE id = ?', Date.now(), conv.id);

    await emitToConversation(conv.id, {
      type: 'chat:cleared',
      conversationId: conv.id
    });

    return res.json({ ok: true, cleared: result.changes });
  }));

  app.post('/api/conversations/:id/mute', requireAuth, asyncHandler(async (req, res) => {
    const conv = await db.get('SELECT * FROM conversations WHERE id = ?', req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!(await isConversationParticipant(db, conv, req.user.id))) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    const muted = Boolean(req.body?.muted);
    const mine = await db.get(
      'SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id = ?',
      conv.id,
      req.user.id
    );
    if (mine) {
      await db.run(
        'UPDATE conversation_members SET muted = ? WHERE conversation_id = ? AND user_id = ?',
        muted ? 1 : 0,
        conv.id,
        req.user.id
      );
    } else {
      await db.run(
        `INSERT INTO conversation_members (conversation_id, user_id, role, muted, joined_at)
         VALUES (?, ?, 'member', ?, ?) ON CONFLICT DO NOTHING`,
        conv.id,
        req.user.id,
        muted ? 1 : 0,
        Date.now()
      );
    }
    emitToUser(req.user.id, { type: 'conversation:muted', conversationId: conv.id, muted });
    return res.json({ ok: true, muted });
  }));

  // Shared helper: set my own per-conversation flag (pinned/archived).
  async function setMemberFlag(convId, userId, column, value) {
    const mine = await db.get(
      'SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id = ?',
      convId,
      userId
    );
    const v = value ? 1 : 0;
    if (mine) {
      await db.run(
        `UPDATE conversation_members SET ${column} = ? WHERE conversation_id = ? AND user_id = ?`,
        v,
        convId,
        userId
      );
    } else {
      await db.run(
        `INSERT INTO conversation_members (conversation_id, user_id, role, ${column}, joined_at)
         VALUES (?, ?, 'member', ?, ?) ON CONFLICT DO NOTHING`,
        convId,
        userId,
        v,
        Date.now()
      );
    }
  }

  app.post('/api/conversations/:id/pin', requireAuth, asyncHandler(async (req, res) => {
    const conv = await db.get('SELECT * FROM conversations WHERE id = ?', req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!(await isConversationParticipant(db, conv, req.user.id))) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    const pinned = Boolean(req.body?.pinned);
    await setMemberFlag(conv.id, req.user.id, 'pinned', pinned);
    emitToUser(req.user.id, { type: 'conversation:pinned', conversationId: conv.id, pinned });
    return res.json({ ok: true, pinned });
  }));

  app.post('/api/conversations/:id/archive', requireAuth, asyncHandler(async (req, res) => {
    const conv = await db.get('SELECT * FROM conversations WHERE id = ?', req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!(await isConversationParticipant(db, conv, req.user.id))) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    const archived = Boolean(req.body?.archived);
    await setMemberFlag(conv.id, req.user.id, 'archived', archived);
    emitToUser(req.user.id, { type: 'conversation:archived', conversationId: conv.id, archived });
    return res.json({ ok: true, archived });
  }));

  const CHAT_THEMES = ['default', 'ocean', 'sunset', 'galaxy', 'forest', 'rose'];
  app.post('/api/conversations/:id/theme', requireAuth, asyncHandler(async (req, res) => {
    const conv = await db.get('SELECT * FROM conversations WHERE id = ?', req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!(await isConversationParticipant(db, conv, req.user.id))) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    const theme = typeof req.body?.theme === 'string' ? req.body.theme : '';
    if (!CHAT_THEMES.includes(theme)) {
      return res.status(400).json({ error: 'Unknown chat theme.' });
    }
    const stored = theme === 'default' ? null : theme;
    await db.run('UPDATE conversations SET theme = ? WHERE id = ?', stored, conv.id);
    await emitToConversation(conv.id, {
      type: 'conversation:theme',
      conversationId: conv.id,
      theme: stored
    });
    return res.json({ ok: true, theme: stored });
  }));

  // ---- Per-user chat folders (All / Friends / Work view filters) ----
  const CHAT_FOLDERS = ['friends', 'work'];
  app.patch('/api/conversations/:id/folder', requireAuth, asyncHandler(async (req, res) => {
    const conv = await db.get('SELECT * FROM conversations WHERE id = ?', req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!(await isConversationParticipant(db, conv, req.user.id))) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    const folder = req.body?.folder ?? null;
    if (folder !== null && !CHAT_FOLDERS.includes(folder)) {
      return res.status(400).json({ error: 'Unknown folder.' });
    }
    // Only MY membership row changes — the peer's folder is untouched.
    const result = await db.run(
      'UPDATE conversation_members SET folder = ? WHERE conversation_id = ? AND user_id = ?',
      folder,
      conv.id,
      req.user.id
    );
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Membership not found.' });
    }
    return res.json({ folder });
  }));

  // ---- Edit message (own messages, 15-minute window) ----
  const EDIT_WINDOW_MS = 15 * 60 * 1000;
  app.patch('/api/messages/:id', requireAuth, asyncHandler(async (req, res) => {
    const msg = await db.get('SELECT * FROM messages WHERE id = ?', req.params.id);
    if (!msg || msg.is_deleted) {
      return res.status(404).json({ error: 'Message not found.' });
    }
    if (msg.sender_id !== req.user.id) {
      return res.status(403).json({ error: 'You can only edit your own messages.' });
    }
    if (Date.now() - msg.created_at > EDIT_WINDOW_MS) {
      return res.status(400).json({ error: 'Messages can only be edited within 15 minutes.' });
    }
    const newBody = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
    if (msg.type === 'text') {
      if (!newBody) {
        return res.status(400).json({ error: 'Message text cannot be empty.' });
      }
      if (newBody.length > 2000) {
        return res.status(400).json({ error: 'Message text must be 2000 characters or fewer.' });
      }
    } else if (msg.type === 'image' || msg.type === 'file') {
      if (newBody.length > 1000) {
        return res.status(400).json({ error: 'Caption must be 1000 characters or fewer.' });
      }
    } else {
      return res.status(400).json({ error: 'This message cannot be edited.' });
    }
    await db.run('UPDATE messages SET body = ?, edited_at = ? WHERE id = ?', newBody, Date.now(), msg.id);
    const updated = await db.get('SELECT * FROM messages WHERE id = ?', msg.id);
    const formatted = await formatMessageRow(db, updated);
    await emitToConversation(msg.conversation_id, {
      type: 'message:edited',
      message: formatted
    });
    return res.json({ message: formatted });
  }));

  // ---- Scheduled messages (text-only; sender sees the pending ghost) ----
  app.post('/api/conversations/:id/schedule', requireAuth, asyncHandler(async (req, res) => {
    const conv = await db.get('SELECT * FROM conversations WHERE id = ?', req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!(await isConversationParticipant(db, conv, req.user.id))) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    if (!conv.is_group) {
      const peerId = conv.user1_id === req.user.id ? conv.user2_id : conv.user1_id;
      if ((await getBlockState(db, req.user.id, peerId)).anyBlocked) {
        return res.status(403).json({ error: 'Messaging is disabled because one of you has blocked the other.' });
      }
      if ((conv.request_state || REQUEST_NONE) !== REQUEST_NONE) {
        return res.status(400).json({ error: 'Cannot schedule messages inside a message request.' });
      }
    }
    const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
    if (!body) {
      return res.status(400).json({ error: 'Message text cannot be empty.' });
    }
    if (body.length > 2000) {
      return res.status(400).json({ error: 'Message text must be 2000 characters or fewer.' });
    }
    const scheduledFor = Number(req.body?.scheduledFor);
    if (!Number.isFinite(scheduledFor)) {
      return res.status(400).json({ error: 'scheduledFor must be a timestamp.' });
    }
    const now = Date.now();
    if (scheduledFor <= now) {
      return res.status(400).json({ error: 'Scheduled time must be in the future.' });
    }
    if (scheduledFor > now + 30 * 24 * 60 * 60 * 1000) {
      return res.status(400).json({ error: 'Scheduled time must be within the next 30 days.' });
    }
    const id = crypto.randomUUID();
    const ts = Math.round(scheduledFor);
    await db.run(
      'INSERT INTO scheduled_messages (id, conversation_id, sender_id, body, scheduled_for, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      id, conv.id, req.user.id, body, ts, now
    );
    return res.status(201).json({
      scheduled: { id, conversationId: conv.id, body, scheduledFor: ts, createdAt: now }
    });
  }));

  app.get('/api/conversations/:id/scheduled', requireAuth, asyncHandler(async (req, res) => {
    const conv = await db.get('SELECT * FROM conversations WHERE id = ?', req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!(await isConversationParticipant(db, conv, req.user.id))) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    const rows = await db.all(
      'SELECT * FROM scheduled_messages WHERE conversation_id = ? AND sender_id = ? ORDER BY scheduled_for ASC',
      conv.id,
      req.user.id
    );
    return res.json({
      items: rows.map((r) => ({
        id: r.id,
        conversationId: r.conversation_id,
        body: r.body,
        scheduledFor: r.scheduled_for,
        createdAt: r.created_at
      }))
    });
  }));

  app.delete('/api/scheduled/:id', requireAuth, asyncHandler(async (req, res) => {
    const row = await db.get('SELECT * FROM scheduled_messages WHERE id = ?', req.params.id);
    if (!row || row.sender_id !== req.user.id) {
      return res.status(404).json({ error: 'Scheduled message not found.' });
    }
    await db.run('DELETE FROM scheduled_messages WHERE id = ?', row.id);
    return res.json({ ok: true });
  }));

  app.get('/api/conversations/:id/media', requireAuth, asyncHandler(async (req, res) => {
    const conv = await db.get('SELECT * FROM conversations WHERE id = ?', req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!(await isConversationParticipant(db, conv, req.user.id))) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    const rows = await db.all(
      `SELECT * FROM messages
       WHERE conversation_id = ? AND is_deleted = 0 AND media_id IS NOT NULL AND type IN ('image', 'audio')
       ORDER BY created_at DESC
       LIMIT 100`,
      conv.id
    );
    const items = [];
    for (const r of rows) {
      items.push(await formatMessageRow(db, r));
    }
    return res.json({ items });
  }));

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

  app.post('/api/conversations/:id/messages', requireAuth, maybeMultipart, asyncHandler(async (req, res) => {
    const conv = await db.get('SELECT * FROM conversations WHERE id = ?', req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    if (!(await isConversationParticipant(db, conv, req.user.id))) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    if (!conv.is_group) {
      const peerId = conv.user1_id === req.user.id ? conv.user2_id : conv.user1_id;
      if ((await getBlockState(db, req.user.id, peerId)).anyBlocked) {
        return res.status(403).json({ error: 'Messaging is disabled because one of you has blocked the other.' });
      }
    }

    const msgType = typeof req.body?.type === 'string' ? req.body.type.trim() : 'text';
    if (!['text', 'image', 'audio', 'file'].includes(msgType)) {
      return res.status(400).json({ error: 'Invalid message type.' });
    }

    const bodyText = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
    const replyToId = typeof req.body?.replyToId === 'string' && req.body.replyToId.trim() ? req.body.replyToId.trim() : null;

    if (replyToId) {
      const parent = await db.get('SELECT id, conversation_id FROM messages WHERE id = ?', replyToId);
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
      const inspected = msgType === 'file'
        ? inspectFileBuffer(req.file.buffer)
        : inspectMediaBuffer(req.file.buffer, msgType);
      if (!inspected) {
        return res.status(400).json({
          error: msgType === 'image'
            ? 'Invalid image binary. Supported: JPG, PNG, GIF, WebP.'
            : msgType === 'file'
              ? 'Unsupported file. Send a PDF, RTF, ZIP (docx/xlsx/pptx), or plain-text document.'
              : 'Invalid audio binary. Supported: WebM, OGG, WAV, MP3, M4A.'
        });
      }

      const rawDur = parseInt(req.body?.durationMs || '0', 10);
      const durationMs = Number.isFinite(rawDur) ? Math.min(Math.max(rawDur, 0), 600000) : 0;

      mediaId = crypto.randomUUID();
      const storedName = `${mediaId}${inspected.ext}`;
      const originalName = msgType === 'file' ? sanitizeFileName(req.file.originalname) : '';
      if (!db.isPostgres) {
        fs.writeFileSync(path.join(uploadDir, storedName), req.file.buffer);
      }

      await db.run(
        `INSERT INTO media_files (id, uploader_id, conversation_id, kind, mime_type, stored_name, original_name, size_bytes, duration_ms, data, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        mediaId,
        req.user.id,
        conv.id,
        msgType,
        inspected.mime,
        storedName,
        originalName,
        req.file.buffer.length,
        durationMs,
        db.isPostgres ? req.file.buffer : null,
        Date.now()
      );
    }

    // Message request transitions (only reached when sending is allowed):
    // - the pending recipient replying = implicit Accept
    // - the sender writing again after a decline = re-request
    if (!conv.is_group && (conv.request_state || REQUEST_NONE) !== REQUEST_NONE) {
      if (req.user.id !== conv.created_by) {
        await db.run('UPDATE conversations SET request_state = ? WHERE id = ?', REQUEST_NONE, conv.id);
        conv.request_state = REQUEST_NONE;
        await emitToConversation(conv.id, {
          type: 'request:state',
          conversationId: conv.id,
          requestState: REQUEST_NONE
        });
      } else if ((conv.request_state || REQUEST_NONE) === REQUEST_DECLINED) {
        await db.run('UPDATE conversations SET request_state = ? WHERE id = ?', REQUEST_PENDING, conv.id);
        conv.request_state = REQUEST_PENDING;
        await emitToConversation(conv.id, {
          type: 'request:state',
          conversationId: conv.id,
          requestState: REQUEST_PENDING
        });
      }
    }

    const msgId = crypto.randomUUID();
    const now = Date.now();
    const isVanish = conv.vanish_mode ? 1 : 0;
    await db.run(
      `INSERT INTO messages (id, conversation_id, sender_id, type, body, media_id, reply_to_id, is_vanish, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      msgId,
      conv.id,
      req.user.id,
      msgType,
      bodyText,
      mediaId,
      replyToId,
      isVanish,
      now
    );

    await db.run('UPDATE conversations SET updated_at = ? WHERE id = ?', now, conv.id);

    const insertedRow = await db.get('SELECT * FROM messages WHERE id = ?', msgId);
    const formatted = await formatMessageRow(db, insertedRow);

    const requestPendingForPeer = (conv.request_state || REQUEST_NONE) === REQUEST_PENDING;
    await emitToConversation(conv.id, {
      type: 'message:new',
      message: formatted,
      requestPending: requestPendingForPeer && !conv.is_group
    });

    // A new message revokes other members' "delete chat for me" hiding, so a
    // deleted conversation reappears in their inbox (Instagram behavior).
    await db.run(
      'UPDATE conversation_members SET hidden = 0 WHERE conversation_id = ? AND user_id != ?',
      conv.id,
      req.user.id
    );

    // Web Push for members who are currently offline (no live WebSocket).
    pushMessageNotification(conv, formatted, requestPendingForPeer).catch(() => {});

    if (!conv.is_group) {
      const peerId = conv.user1_id === req.user.id ? conv.user2_id : conv.user1_id;
      // While the DM is still a pending request, ping the recipient so their
      // Requests tab badge refreshes (deduped client-side by refetch).
      if ((conv.request_state || REQUEST_NONE) === REQUEST_PENDING && peerId !== conv.created_by) {
        emitToUser(peerId, {
          type: 'message:request',
          conversationId: conv.id,
          fromUserId: req.user.id
        });
      }
      const peer = await db.get('SELECT id, is_bot FROM users WHERE id = ?', peerId);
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
  }));

  app.post('/api/messages/:id/react', requireAuth, asyncHandler(async (req, res) => {
    const emoji = typeof req.body?.emoji === 'string' ? req.body.emoji.trim() : '';
    if (!emoji || !ALLOWED_REACTIONS.has(emoji)) {
      return res.status(400).json({ error: 'Invalid reaction emoji.' });
    }

    const msg = await db.get('SELECT * FROM messages WHERE id = ?', req.params.id);
    if (!msg) return res.status(404).json({ error: 'Message not found.' });

    const conv = await db.get('SELECT * FROM conversations WHERE id = ?', msg.conversation_id);
    if (!(await isConversationParticipant(db, conv, req.user.id))) {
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

    await db.run('UPDATE messages SET reactions_json = ? WHERE id = ?', JSON.stringify(reactions), msg.id);

    const payload = {
      type: 'message:reaction',
      conversationId: msg.conversation_id,
      messageId: msg.id,
      reactions
    };
    await emitToConversation(conv.id, payload);

    return res.json({ reactions });
  }));

  app.delete('/api/messages/:id', requireAuth, asyncHandler(async (req, res) => {
    const msg = await db.get('SELECT * FROM messages WHERE id = ?', req.params.id);
    if (!msg) return res.status(404).json({ error: 'Message not found.' });
    if (msg.sender_id !== req.user.id) {
      return res.status(403).json({ error: 'You can only unsend your own messages.' });
    }

    const conv = await db.get('SELECT * FROM conversations WHERE id = ?', msg.conversation_id);
    if (msg.media_id) {
      const media = await db.get('SELECT id, stored_name FROM media_files WHERE id = ?', msg.media_id);
      if (media) {
        if (!db.isPostgres) {
          fs.rmSync(path.join(uploadDir, media.stored_name), { force: true });
        }
        await db.run('UPDATE messages SET media_id = NULL WHERE id = ?', msg.id);
        await db.run('DELETE FROM media_files WHERE id = ?', media.id);
      }
    }

    await db.run("UPDATE messages SET is_deleted = 1, body = '', reactions_json = '{}' WHERE id = ?", msg.id);

    if (conv) {
      const payload = {
        type: 'message:deleted',
        conversationId: conv.id,
        messageId: msg.id
      };
      await emitToConversation(conv.id, payload);
    }

    return res.json({ ok: true });
  }));

  // --- FORWARD MESSAGE ---

  app.post('/api/messages/:id/forward', requireAuth, asyncHandler(async (req, res) => {
    const msg = await db.get('SELECT * FROM messages WHERE id = ?', req.params.id);
    if (!msg || msg.is_deleted) {
      return res.status(404).json({ error: 'Message not found.' });
    }
    if (msg.is_vanish) {
      return res.status(400).json({ error: 'Vanish messages cannot be forwarded.' });
    }

    const source = await db.get('SELECT * FROM conversations WHERE id = ?', msg.conversation_id);
    if (!source || !(await isConversationParticipant(db, source, req.user.id))) {
      return res.status(403).json({ error: 'Access denied.' });
    }

    const targetId = typeof req.body?.conversationId === 'string' ? req.body.conversationId : '';
    const target = await db.get('SELECT * FROM conversations WHERE id = ?', targetId);
    if (!target) return res.status(404).json({ error: 'Conversation not found.' });
    if (!(await isConversationParticipant(db, target, req.user.id))) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    if (!target.is_group && target.request_state !== REQUEST_NONE && target.created_by !== req.user.id) {
      return res.status(400).json({ error: 'Cannot forward into a pending message request.' });
    }
    if (!target.is_group) {
      const otherId = target.user1_id === req.user.id ? target.user2_id : target.user1_id;
      if (otherId && (await getBlockState(db, req.user.id, otherId)).anyBlocked) {
        return res.status(403).json({ error: 'Cannot message a blocked user.' });
      }
    }

    // Copy the media row into the target conversation (same stored file).
    let mediaId = null;
    if (msg.media_id) {
      const srcMedia = await db.get('SELECT id FROM media_files WHERE id = ?', msg.media_id);
      if (srcMedia) {
        mediaId = crypto.randomUUID();
        await db.run(
          `INSERT INTO media_files
             (id, uploader_id, conversation_id, kind, mime_type, stored_name,
              original_name, size_bytes, duration_ms, data, created_at)
           SELECT ?, ?, ?, kind, mime_type, stored_name,
              original_name, size_bytes, duration_ms, data, ?
           FROM media_files WHERE id = ?`,
          mediaId,
          req.user.id,
          target.id,
          Date.now(),
          msg.media_id
        );
      }
    }

    const newMsgId = crypto.randomUUID();
    const now = Date.now();
    await db.run(
      `INSERT INTO messages
         (id, conversation_id, sender_id, type, body, media_id, reactions_json,
          is_deleted, is_vanish, created_at)
       VALUES (?, ?, ?, ?, ?, ?, '{}', 0, 0, ?)`,
      newMsgId,
      target.id,
      req.user.id,
      msg.type,
      msg.body,
      mediaId,
      now
    );
    await db.run('UPDATE conversations SET updated_at = ? WHERE id = ?', now, target.id);
    // A new message revokes other members' "delete chat for me" hiding.
    await db.run(
      'UPDATE conversation_members SET hidden = 0 WHERE conversation_id = ? AND user_id != ?',
      target.id,
      req.user.id
    );

    const row = await db.get('SELECT * FROM messages WHERE id = ?', newMsgId);
    const formatted = await formatMessageRow(db, row);
    const requestPending = !target.is_group && target.request_state === REQUEST_PENDING;
    await emitToConversation(target.id, {
      type: 'message:new',
      message: formatted,
      requestPending
    });
    pushMessageNotification(target, formatted, requestPending).catch(() => {});

    return res.status(201).json({ message: formatted });
  }));

  // --- AUTHENTICATED MEDIA STREAMING (with HTTP Range support for audio scrubbing) ---

  app.get('/api/media/:id', requireAuth, asyncHandler(async (req, res) => {
    const media = await db.get('SELECT * FROM media_files WHERE id = ?', req.params.id);
    if (!media) return res.status(404).json({ error: 'Media not found.' });

    if (media.kind !== 'avatar') {
      const conv = await db.get('SELECT * FROM conversations WHERE id = ?', media.conversation_id);
      if (!(await isConversationParticipant(db, conv, req.user.id))) {
        return res.status(403).json({ error: 'Access denied to this conversation media.' });
      }
    }

    res.setHeader('Content-Type', media.mime_type);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Accept-Ranges', 'bytes');
    if (media.kind === 'file') {
      // Documents always download as attachments (never render inline).
      const name = sanitizeFileName(media.original_name) || 'file';
      const fallback = name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
      res.setHeader('Content-Disposition', `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    }

    // Serve directly from PostgreSQL BYTEA buffer when stored in DB
    if (media.data) {
      const buf = Buffer.isBuffer(media.data) ? media.data : Buffer.from(media.data);
      const total = buf.length;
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
        return res.send(buf.subarray(start, end + 1));
      }
      res.setHeader('Content-Length', total);
      return res.send(buf);
    }

    const filePath = path.join(uploadDir, path.basename(media.stored_name));
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Media file missing.' });
    }

    const stat = fs.statSync(filePath);
    const total = stat.size;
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
  }));

  // Static frontend assets
  app.use(express.static(publicDir));

  // Global error handler
  app.use((err, _req, res, _next) => {
    console.error('Unhandled server error:', err);
    if (res.headersSent) return;
    res.status(500).json({ error: 'Internal server error.' });
  });

  // WebSocket upgrade authentication
  server.on('upgrade', async (req, socket, head) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname !== '/ws') {
        socket.destroy();
        return;
      }

      const cookies = parseCookies(req.headers.cookie || '');
      const resolved = await resolveSessionUser(cookies[COOKIE_NAME]);
      if (!resolved) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.userId = resolved.user.id;
        ws.sessionId = resolved.sessionId;
        wss.emit('connection', ws, req);
      });
    } catch {
      socket.destroy();
    }
  });

  wss.on('connection', (ws) => {
    const uid = ws.userId;
    if (!userSockets.has(uid)) userSockets.set(uid, new Set());
    const wasOffline = userSockets.get(uid).size === 0;
    userSockets.get(uid).add(ws);

    if (wasOffline) {
      db.run('UPDATE users SET last_seen_at = ? WHERE id = ?', Date.now(), uid).catch(() => {});
      broadcastPresence(uid, true).catch(() => {});
    }

    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      try {
        if (msg && msg.type === 'typing' && typeof msg.conversationId === 'string') {
          const conv = await db.get('SELECT * FROM conversations WHERE id = ?', msg.conversationId);
          if (!(await isConversationParticipant(db, conv, uid))) return;
          await emitToConversation(conv.id, {
            type: 'typing',
            conversationId: conv.id,
            userId: uid,
            isTyping: Boolean(msg.isTyping)
          }, uid);
          return;
        }

          const CALL_SIGNALS = new Set(['call:invite', 'call:answer', 'call:ice', 'call:reject', 'call:hangup']);
        if (msg && CALL_SIGNALS.has(msg.type) && typeof msg.conversationId === 'string') {
          const conv = await db.get('SELECT * FROM conversations WHERE id = ?', msg.conversationId);
          if (!conv || conv.is_group || !(await isConversationParticipant(db, conv, uid))) return;
          if ((conv.request_state || REQUEST_NONE) !== REQUEST_NONE) {
            emitToUser(uid, {
              type: 'call:unavailable',
              conversationId: conv.id,
              reason: 'Message request must be accepted before calling.'
            });
            return;
          }
          const peerId = conv.user1_id === uid ? conv.user2_id : conv.user1_id;
          if (!peerId || (await getBlockState(db, uid, peerId)).anyBlocked) {
            emitToUser(uid, { type: 'call:unavailable', conversationId: conv.id, reason: 'Call unavailable.' });
            return;
          }
          const peerRow = await db.get('SELECT id, is_bot FROM users WHERE id = ?', peerId);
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
            const callerRow = await db.get('SELECT * FROM users WHERE id = ?', uid);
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
      } catch {
        // ignore malformed or interrupted signaling
      }
    });

    ws.on('close', () => {
      const set = userSockets.get(uid);
      if (set) {
        set.delete(ws);
        if (set.size === 0) {
          userSockets.delete(uid);
          db.run('UPDATE users SET last_seen_at = ? WHERE id = ?', Date.now(), uid).catch(() => {});
          broadcastPresence(uid, false).catch(() => {});
        }
      }
    });
  });

  // ---- Scheduler: deliver due scheduled messages ----
  // Claim-by-delete first so overlapping ticks can never double-send.
  const schedulerIntervalMs = Number(options.schedulerIntervalMs) || 15000;
  const schedulerTimer = setInterval(() => {
    flushScheduledMessages().catch((err) => console.error('scheduler error:', err.message));
  }, schedulerIntervalMs);
  if (typeof schedulerTimer.unref === 'function') schedulerTimer.unref();

  async function flushScheduledMessages() {
    const due = await db.all('SELECT * FROM scheduled_messages WHERE scheduled_for <= ?', Date.now());
    for (const row of due) {
      const claimed = await db.run('DELETE FROM scheduled_messages WHERE id = ?', row.id);
      if (!claimed.changes) continue;
      const conv = await db.get('SELECT * FROM conversations WHERE id = ?', row.conversation_id);
      if (!conv) continue;
      if (!(await isConversationParticipant(db, conv, row.sender_id))) continue;
      if (!conv.is_group) {
        const peerId = conv.user1_id === row.sender_id ? conv.user2_id : conv.user1_id;
        if ((await getBlockState(db, row.sender_id, peerId)).anyBlocked) continue;
      }

      const msgId = crypto.randomUUID();
      const now = Date.now();
      const isVanish = conv.vanish_mode ? 1 : 0;
      await db.run(
        `INSERT INTO messages (id, conversation_id, sender_id, type, body, media_id, reply_to_id, is_vanish, created_at)
         VALUES (?, ?, ?, 'text', ?, NULL, NULL, ?, ?)`,
        msgId, conv.id, row.sender_id, row.body, isVanish, now
      );
      await db.run('UPDATE conversations SET updated_at = ? WHERE id = ?', now, conv.id);
      // A delivered message revokes other members' "delete chat for me" hiding.
      await db.run(
        'UPDATE conversation_members SET hidden = 0 WHERE conversation_id = ? AND user_id != ?',
        conv.id, row.sender_id
      );

      const insertedRow = await db.get('SELECT * FROM messages WHERE id = ?', msgId);
      const formatted = await formatMessageRow(db, insertedRow);
      const requestPendingForPeer = !conv.is_group && (conv.request_state || REQUEST_NONE) === REQUEST_PENDING;
      await emitToConversation(conv.id, {
        type: 'message:new',
        message: formatted,
        requestPending: requestPendingForPeer
      });
      pushMessageNotification(conv, formatted, requestPendingForPeer).catch(() => {});
      emitToUser(row.sender_id, {
        type: 'scheduled:sent',
        scheduledId: row.id,
        conversationId: conv.id
      });

      if (!conv.is_group) {
        const peerId = conv.user1_id === row.sender_id ? conv.user2_id : conv.user1_id;
        const peer = await db.get('SELECT id, is_bot FROM users WHERE id = ?', peerId);
        if (peer && peer.is_bot) {
          scheduleBotReply({
            db,
            uploadDir,
            conversation: conv,
            incomingMessage: formatted,
            recipientUserId: row.sender_id,
            botUserId: peer.id,
            emitToUser
          });
        }
      }
    }
  }

  async function close() {
    clearInterval(schedulerTimer);
    for (const sockets of userSockets.values()) {
      for (const ws of sockets) ws.close();
    }
    userSockets.clear();
    wss.close();
    server.close();
    await db.close();
  }

  return { app, server, db, wss, close };
}

module.exports = { createApp };
