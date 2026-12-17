const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { formatMessageRow } = require('./db');

/**
 * Generate a pleasant 1.4-second 16-bit PCM WAV melody so the built-in assistant
 * can demonstrate incoming voice-note bubbles without external audio dependencies.
 */
function generateChimeWavBuffer() {
  const sampleRate = 22050;
  const durationSec = 1.4;
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataSize = numSamples * 2;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16); // PCM
  buffer.writeUInt16LE(1, 20);  // AudioFormat = 1
  buffer.writeUInt16LE(1, 22);  // Mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  const notes = [523.25, 659.25, 783.99, 1046.5]; // C5 E5 G5 C6
  const noteSamples = Math.floor(numSamples / notes.length);

  for (let i = 0; i < numSamples; i += 1) {
    const noteIdx = Math.min(notes.length - 1, Math.floor(i / noteSamples));
    const localPos = (i % noteSamples) / noteSamples;
    const envelope = Math.sin(Math.PI * localPos);
    const freq = notes[noteIdx];
    const sample = Math.sin(2 * Math.PI * freq * (i / sampleRate)) * 0.35 * envelope;
    buffer.writeInt16LE(Math.round(sample * 32767), 44 + i * 2);
  }

  return { buffer, durationMs: Math.round(durationSec * 1000) };
}

function sendWelcomeFromBot({ db, userId, emitToUser }) {
  const bot = db.prepare('SELECT id FROM users WHERE username = ?').get('aura_bot');
  if (!bot || bot.id === userId) return;

  const [u1, u2] = bot.id < userId ? [bot.id, userId] : [userId, bot.id];
  let conv = db.prepare('SELECT * FROM conversations WHERE user1_id = ? AND user2_id = ?').get(u1, u2);
  const now = Date.now();
  if (!conv) {
    const convId = crypto.randomUUID();
    db.prepare('INSERT INTO conversations (id, user1_id, user2_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(convId, u1, u2, now, now);
    conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(convId);
  }

  const msgId = crypto.randomUUID();
  db.prepare(`
    INSERT INTO messages (id, conversation_id, sender_id, type, body, created_at)
    VALUES (?, ?, ?, 'text', ?, ?)
  `).run(
    msgId,
    conv.id,
    bot.id,
    'Welcome to PulseDM! Send me text, drop an image, or hold the mic to send a voice note. You can also search for other registered users to chat live.',
    now
  );

  if (emitToUser) {
    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(msgId);
    emitToUser(userId, { type: 'message:new', message: formatMessageRow(db, row) });
  }
}

function scheduleBotReply({ db, uploadDir, conversation, incomingMessage, recipientUserId, botUserId, emitToUser }) {
  if (!emitToUser) return;

  setTimeout(() => {
    emitToUser(recipientUserId, {
      type: 'typing',
      conversationId: conversation.id,
      userId: botUserId,
      isTyping: true
    });
  }, 150);

  setTimeout(() => {
    emitToUser(recipientUserId, {
      type: 'typing',
      conversationId: conversation.id,
      userId: botUserId,
      isTyping: false
    });

    const now = Date.now();
    let replyText = '';
    const lower = (incomingMessage.body || '').toLowerCase();

    if (incomingMessage.type === 'image') {
      replyText = incomingMessage.body
        ? `Got your photo ("${incomingMessage.body}")! Click any photo in chat to open the full-screen viewer.`
        : 'Photo received safely! Only participants in this conversation can access this media file.';
    } else if (incomingMessage.type === 'audio') {
      replyText = 'Voice note received! Here is a sample voice chime back so you can test incoming audio playback:';
    } else if (lower.includes('voice') || lower.includes('audio') || lower.includes('sound')) {
      replyText = 'Sending you a demo voice note right now!';
    } else if (lower.includes('help') || lower.includes('feature')) {
      replyText = 'Try: 1) Double-click or click the emoji icon on any message to react, 2) Paste or drag-drop an image, 3) Record a live voice note with the microphone button, 4) Open another browser profile to chat with another user in real time!';
    } else {
      replyText = `Echo from Aura: "${incomingMessage.body}" — double-tap or hover any bubble to react or reply!`;
    }

    const msgId = crypto.randomUUID();
    db.prepare(`
      INSERT INTO messages (id, conversation_id, sender_id, type, body, created_at)
      VALUES (?, ?, ?, 'text', ?, ?)
    `).run(msgId, conversation.id, botUserId, replyText, now);
    db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversation.id);

    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(msgId);
    emitToUser(recipientUserId, { type: 'message:new', message: formatMessageRow(db, row) });

    if (incomingMessage.type === 'audio' || lower.includes('voice') || lower.includes('audio')) {
      const { buffer, durationMs } = generateChimeWavBuffer();
      const mediaId = crypto.randomUUID();
      const storedName = `${mediaId}.wav`;
      fs.mkdirSync(uploadDir, { recursive: true });
      fs.writeFileSync(path.join(uploadDir, storedName), buffer);

      const audioTime = Date.now();
      db.prepare(`
        INSERT INTO media_files (id, uploader_id, conversation_id, kind, mime_type, stored_name, size_bytes, duration_ms, created_at)
        VALUES (?, ?, ?, 'audio', 'audio/wav', ?, ?, ?, ?)
      `).run(mediaId, botUserId, conversation.id, storedName, buffer.length, durationMs, audioTime);

      const audioMsgId = crypto.randomUUID();
      db.prepare(`
        INSERT INTO messages (id, conversation_id, sender_id, type, body, media_id, created_at)
        VALUES (?, ?, ?, 'audio', '', ?, ?)
      `).run(audioMsgId, conversation.id, botUserId, mediaId, audioTime);
      db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(audioTime, conversation.id);

      const audioRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(audioMsgId);
      emitToUser(recipientUserId, { type: 'message:new', message: formatMessageRow(db, audioRow) });
    }
  }, 500);
}

module.exports = {
  sendWelcomeFromBot,
  scheduleBotReply
};

