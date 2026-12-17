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
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  const notes = [523.25, 659.25, 783.99, 1046.5];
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

async function sendWelcomeFromBot({ db, userId, emitToUser }) {
  const bot = await db.get('SELECT id FROM users WHERE username = ?', 'aura_bot');
  if (!bot || bot.id === userId) return;

  const [u1, u2] = bot.id < userId ? [bot.id, userId] : [userId, bot.id];
  let conv = await db.get('SELECT * FROM conversations WHERE is_group = 0 AND user1_id = ? AND user2_id = ?', u1, u2);
  const now = Date.now();
  if (!conv) {
    const convId = crypto.randomUUID();
    await db.run(
      'INSERT INTO conversations (id, user1_id, user2_id, is_group, title, created_by, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?, ?)',
      convId,
      u1,
      u2,
      '',
      bot.id,
      now,
      now
    );
    await db.run(
      `INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?) ON CONFLICT DO NOTHING`,
      convId,
      u1,
      now
    );
    await db.run(
      `INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?) ON CONFLICT DO NOTHING`,
      convId,
      u2,
      now
    );
    conv = await db.get('SELECT * FROM conversations WHERE id = ?', convId);
  }

  const msgId = crypto.randomUUID();
  await db.run(
    `INSERT INTO messages (id, conversation_id, sender_id, type, body, created_at)
     VALUES (?, ?, ?, 'text', ?, ?)`,
    msgId,
    conv.id,
    bot.id,
    'Welcome to PulseDM! Send me text, drop an image, or hold the mic to send a voice note. Use "Copy Invite Link" to add friends!',
    now
  );

  if (emitToUser) {
    const row = await db.get('SELECT * FROM messages WHERE id = ?', msgId);
    emitToUser(userId, { type: 'message:new', message: await formatMessageRow(db, row) });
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

  setTimeout(async () => {
    try {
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
        replyText = 'Try: 1) Double-tap or hover any bubble to react/reply, 2) Share a 24h Note, 3) Drop an image or record a voice note, 4) Toggle Vanish Mode or start an Audio/Video call!';
      } else {
        replyText = `Echo from Aura: "${incomingMessage.body}" — double-tap or hover any bubble to react or reply!`;
      }

      const msgId = crypto.randomUUID();
      await db.run(
        `INSERT INTO messages (id, conversation_id, sender_id, type, body, created_at)
         VALUES (?, ?, ?, 'text', ?, ?)`,
        msgId,
        conversation.id,
        botUserId,
        replyText,
        now
      );
      await db.run('UPDATE conversations SET updated_at = ? WHERE id = ?', now, conversation.id);

      const row = await db.get('SELECT * FROM messages WHERE id = ?', msgId);
      emitToUser(recipientUserId, { type: 'message:new', message: await formatMessageRow(db, row) });

      if (incomingMessage.type === 'audio' || lower.includes('voice') || lower.includes('audio')) {
        const { buffer, durationMs } = generateChimeWavBuffer();
        const mediaId = crypto.randomUUID();
        const storedName = `${mediaId}.wav`;
        if (!db.isPostgres) {
          fs.mkdirSync(uploadDir, { recursive: true });
          fs.writeFileSync(path.join(uploadDir, storedName), buffer);
        }

        const audioTime = Date.now();
        await db.run(
          `INSERT INTO media_files (id, uploader_id, conversation_id, kind, mime_type, stored_name, size_bytes, duration_ms, data, created_at)
           VALUES (?, ?, ?, 'audio', 'audio/wav', ?, ?, ?, ?, ?)`,
          mediaId,
          botUserId,
          conversation.id,
          storedName,
          buffer.length,
          durationMs,
          db.isPostgres ? buffer : null,
          audioTime
        );

        const audioMsgId = crypto.randomUUID();
        await db.run(
          `INSERT INTO messages (id, conversation_id, sender_id, type, body, media_id, created_at)
           VALUES (?, ?, ?, 'audio', '', ?, ?)`,
          audioMsgId,
          conversation.id,
          botUserId,
          mediaId,
          audioTime
        );
        await db.run('UPDATE conversations SET updated_at = ? WHERE id = ?', audioTime, conversation.id);

        const audioRow = await db.get('SELECT * FROM messages WHERE id = ?', audioMsgId);
        emitToUser(recipientUserId, { type: 'message:new', message: await formatMessageRow(db, audioRow) });
      }
    } catch {
      // ignore if db closed during test teardown
    }
  }, 500);
}

module.exports = {
  sendWelcomeFromBot,
  scheduleBotReply
};
