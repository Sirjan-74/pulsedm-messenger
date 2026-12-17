const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const COOKIE_NAME = 'instadm_sid';

/**
 * Load or generate a persistent 32-byte HMAC secret for signing session cookies.
 */
function loadSessionSecret(secretFilePath) {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 32) {
    return process.env.SESSION_SECRET;
  }
  fs.mkdirSync(path.dirname(secretFilePath), { recursive: true });
  if (fs.existsSync(secretFilePath)) {
    const existing = fs.readFileSync(secretFilePath, 'utf8').trim();
    if (existing.length >= 32) return existing;
  }
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(secretFilePath, secret, { encoding: 'utf8', mode: 0o600 });
  return secret;
}

/**
 * Hash a plaintext password with a random 16-byte salt using scrypt.
 */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

/**
 * Constant-time verification of a plaintext password against a stored scrypt hash.
 */
function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const expected = Buffer.from(expectedHex, 'hex');
  const actual = crypto.scryptSync(password, salt, 64);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

/**
 * Sign a session ID using HMAC-SHA256.
 */
function signSessionId(sessionId, secret) {
  const sig = crypto.createHmac('sha256', secret).update(sessionId).digest('hex');
  return `${sessionId}.${sig}`;
}

/**
 * Verify a signed session cookie value and return the raw session ID or null.
 */
function verifySessionToken(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return null;
  const sessionId = token.slice(0, dotIdx);
  const sigHex = token.slice(dotIdx + 1);
  if (!/^[a-f0-9]{64}$/i.test(sessionId) || !/^[a-f0-9]{64}$/i.test(sigHex)) {
    return null;
  }
  const expectedHex = crypto.createHmac('sha256', secret).update(sessionId).digest('hex');
  const a = Buffer.from(sigHex, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  if (a.length !== b.length) return null;
  return crypto.timingSafeEqual(a, b) ? sessionId : null;
}

function validateUsername(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  if (!/^[a-z0-9._]{3,24}$/.test(clean)) return null;
  if (clean.startsWith('.') || clean.endsWith('.') || clean.includes('..')) return null;
  return clean;
}

function validateEmail(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  if (clean.length > 120) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean)) return null;
  return clean;
}

function validatePassword(raw) {
  if (typeof raw !== 'string') return 'Password is required.';
  if (raw.length < 8) return 'Password must be at least 8 characters.';
  if (raw.length > 128) return 'Password must be 128 characters or fewer.';
  return null;
}

const IMAGE_SIGNATURES = [
  { mime: 'image/jpeg', ext: '.jpg', check: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/png', ext: '.png', check: (b) => b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: 'image/gif', ext: '.gif', check: (b) => b.length >= 6 && (b.subarray(0, 6).toString('ascii') === 'GIF87a' || b.subarray(0, 6).toString('ascii') === 'GIF89a') },
  { mime: 'image/webp', ext: '.webp', check: (b) => b.length >= 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP' }
];

const AUDIO_SIGNATURES = [
  { mime: 'audio/webm', ext: '.webm', check: (b) => b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3 },
  { mime: 'audio/ogg', ext: '.ogg', check: (b) => b.length >= 4 && b.subarray(0, 4).toString('ascii') === 'OggS' },
  { mime: 'audio/wav', ext: '.wav', check: (b) => b.length >= 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WAVE' },
  { mime: 'audio/mpeg', ext: '.mp3', check: (b) => b.length >= 3 && (b.subarray(0, 3).toString('ascii') === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) },
  { mime: 'audio/mp4', ext: '.m4a', check: (b) => b.length >= 12 && b.subarray(4, 8).toString('ascii') === 'ftyp' }
];

/**
 * Validate uploaded binary buffer against known image or audio magic bytes.
 * Never trusts client-provided filename or Content-Type alone.
 */
function inspectMediaBuffer(buffer, expectedKind) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
  const list = expectedKind === 'audio' ? AUDIO_SIGNATURES : IMAGE_SIGNATURES;
  for (const sig of list) {
    if (sig.check(buffer)) {
      return { mime: sig.mime, ext: sig.ext };
    }
  }
  return null;
}

const AVATAR_GRADIENTS = [
  'linear-gradient(135deg, #f09433, #e6683c, #dc2743, #cc2366, #bc1888)',
  'linear-gradient(135deg, #833ab4, #fd1d1d, #fcb045)',
  'linear-gradient(135deg, #405de6, #5851db, #833ab4, #c13584)',
  'linear-gradient(135deg, #00c6ff, #0072ff)',
  'linear-gradient(135deg, #11998e, #38ef7d)',
  'linear-gradient(135deg, #fc466b, #3f5efb)',
  'linear-gradient(135deg, #ff6a00, #ee0979)'
];

function pickAvatarColor(seed) {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return AVATAR_GRADIENTS[hash % AVATAR_GRADIENTS.length];
}

module.exports = {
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
};

