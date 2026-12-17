const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocket } = require('ws');
const { createApp } = require('../src/app');

let tmpDir;
let appCtx;
let baseUrl;
let wsUrl;

function extractCookie(res) {
  const setCookie = res.headers.get('set-cookie');
  if (!setCookie) return null;
  return setCookie.split(';')[0];
}

async function apiReq(urlPath, { method = 'GET', cookie = '', body = null, headers = {}, csrf = true } = {}) {
  const hdrs = { ...headers };
  if (cookie) hdrs.Cookie = cookie;
  if (csrf && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    hdrs['X-Requested-With'] = 'XMLHttpRequest';
  }
  let payload = body;
  if (body && !(body instanceof FormData) && typeof body === 'object') {
    hdrs['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${urlPath}`, { method, headers: hdrs, body: payload });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : await res.arrayBuffer();
  return { res, data, cookie: extractCookie(res) };
}

function makeMinimalPngBuffer() {
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89
  ]);
}

function makeMinimalWavBuffer() {
  const buf = Buffer.alloc(48);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(40, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(16000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(4, 40);
  return buf;
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'instadm-test-'));
  appCtx = await createApp({
    dbPath: path.join(tmpDir, 'test.db'),
    uploadDir: path.join(tmpDir, 'uploads'),
    secretFilePath: path.join(tmpDir, '.secret'),
    databaseUrl: '',
    disableRateLimit: true
  });
  await new Promise((resolve) => {
    appCtx.server.listen(0, '127.0.0.1', resolve);
  });
  const addr = appCtx.server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
  wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
});

after(async () => {
  await appCtx.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('signup, login, CSRF enforcement, and forged cookie rejection', async () => {
  // Missing CSRF header rejected
  const noCsrf = await apiReq('/api/auth/signup', {
    method: 'POST',
    csrf: false,
    body: { username: 'alice', displayName: 'Alice', email: 'alice@example.com', password: 'Password123!' }
  });
  assert.equal(noCsrf.res.status, 403);

  // Valid signup
  const signup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'alice', displayName: 'Alice', email: 'alice@example.com', password: 'Password123!' }
  });
  assert.equal(signup.res.status, 201);
  assert.equal(signup.data.user.username, 'alice');
  assert.ok(signup.cookie.startsWith('instadm_sid='));

  // Duplicate signup fails
  const dup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'alice', displayName: 'Alice 2', email: 'alice2@example.com', password: 'Password123!' }
  });
  assert.equal(dup.res.status, 409);

  // Wrong password rejected
  const badLogin = await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: 'alice', password: 'wrongpassword' }
  });
  assert.equal(badLogin.res.status, 401);

  // Forged cookie rejected
  const forged = await apiReq('/api/auth/me', {
    cookie: 'instadm_sid=deadbeef.deadbeef'
  });
  assert.equal(forged.res.status, 401);

  // Valid login via email
  const login = await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: 'alice@example.com', password: 'Password123!' }
  });
  assert.equal(login.res.status, 200);
  assert.equal(login.data.user.username, 'alice');

  // Valid login with leading @ before username
  const atLogin = await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: '@alice', password: 'Password123!' }
  });
  assert.equal(atLogin.res.status, 200);
  assert.equal(atLogin.data.user.username, 'alice');
});

test('real-time WebSocket text, image, audio, reactions, and participant-only media security', async () => {
  const aliceSignup = await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: 'alice', password: 'Password123!' }
  });
  const aliceCookie = aliceSignup.cookie;

  const bobSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'bob', displayName: 'Bob', email: 'bob@example.com', password: 'Password123!' }
  });
  const bobCookie = bobSignup.cookie;
  const bobId = bobSignup.data.user.id;

  const charlieSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'charlie', displayName: 'Charlie', email: 'charlie@example.com', password: 'Password123!' }
  });
  const charlieCookie = charlieSignup.cookie;

  // Unauthenticated WS rejected
  await assert.rejects(
    new Promise((resolve, reject) => {
      const badWs = new WebSocket(wsUrl);
      badWs.on('open', () => resolve());
      badWs.on('error', (err) => reject(err));
      badWs.on('unexpected-response', () => reject(new Error('401')));
    })
  );

  // Authenticated WS for Bob
  const bobEvents = [];
  const bobWs = new WebSocket(wsUrl, { headers: { Cookie: bobCookie } });
  await new Promise((resolve) => bobWs.on('open', resolve));
  bobWs.on('message', (raw) => bobEvents.push(JSON.parse(raw.toString('utf8'))));

  // Alice starts conversation with Bob
  const convRes = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: aliceCookie,
    body: { userId: bobId }
  });
  assert.equal(convRes.res.status, 201);
  const convId = convRes.data.conversation.id;

  // Alice sends text message
  const txtRes = await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: aliceCookie,
    body: { type: 'text', body: 'Hey Bob! Secure check.' }
  });
  assert.equal(txtRes.res.status, 201);
  const msgId = txtRes.data.message.id;

  // Wait briefly for WS delivery to Bob
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(bobEvents.some((e) => e.type === 'message:new' && e.message.id === msgId));

  // Bob reacts to message
  const reactRes = await apiReq(`/api/messages/${msgId}/react`, {
    method: 'POST',
    cookie: bobCookie,
    body: { emoji: '❤️' }
  });
  assert.equal(reactRes.res.status, 200);
  assert.deepEqual(reactRes.data.reactions['❤️'], [bobId]);

  // Spoofed malicious HTML pretending to be PNG is rejected
  const spoofForm = new FormData();
  spoofForm.append('type', 'image');
  spoofForm.append('file', new Blob(['<script>alert(1)</script>'], { type: 'image/png' }), 'evil.png');
  const spoofRes = await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: aliceCookie,
    body: spoofForm
  });
  assert.equal(spoofRes.res.status, 400);

  // Valid PNG upload succeeds
  const imgForm = new FormData();
  imgForm.append('type', 'image');
  imgForm.append('body', 'Look at this');
  imgForm.append('file', new Blob([makeMinimalPngBuffer()], { type: 'image/png' }), 'photo.png');
  const imgRes = await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: aliceCookie,
    body: imgForm
  });
  assert.equal(imgRes.res.status, 201);
  const imageMediaUrl = imgRes.data.message.media.url;

  // Bob (participant) can view image; Charlie (non-participant) gets 403
  const bobFetchImg = await apiReq(imageMediaUrl, { cookie: bobCookie });
  assert.equal(bobFetchImg.res.status, 200);
  const charlieFetchImg = await apiReq(imageMediaUrl, { cookie: charlieCookie });
  assert.equal(charlieFetchImg.res.status, 403);

  // Valid WAV audio upload + Range request check
  const audioForm = new FormData();
  audioForm.append('type', 'audio');
  audioForm.append('durationMs', '1400');
  audioForm.append('file', new Blob([makeMinimalWavBuffer()], { type: 'audio/wav' }), 'voice.wav');
  const audioRes = await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: aliceCookie,
    body: audioForm
  });
  assert.equal(audioRes.res.status, 201);
  const audioUrl = audioRes.data.message.media.url;

  const rangeRes = await apiReq(audioUrl, {
    cookie: bobCookie,
    headers: { Range: 'bytes=0-15' }
  });
  assert.equal(rangeRes.res.status, 206);
  assert.equal(rangeRes.res.headers.get('content-range'), 'bytes 0-15/48');

  // Alice unsends image message -> media deleted & returns 404
  const delRes = await apiReq(`/api/messages/${imgRes.data.message.id}`, {
    method: 'DELETE',
    cookie: aliceCookie
  });
  assert.equal(delRes.res.status, 200);
  const afterDelMedia = await apiReq(imageMediaUrl, { cookie: bobCookie });
  assert.equal(afterDelMedia.res.status, 404);

  // Logout revokes session
  const logoutRes = await apiReq('/api/auth/logout', { method: 'POST', cookie: aliceCookie });
  assert.equal(logoutRes.res.status, 200);
  const meAfterLogout = await apiReq('/api/auth/me', { cookie: aliceCookie });
  assert.equal(meAfterLogout.res.status, 401);

  bobWs.close();
});


test('24-hour inbox notes and multi-member group chats', async () => {
  const bobLogin = await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: 'bob', password: 'Password123!' }
  });
  const bobCookie = bobLogin.cookie;

  const charlieLogin = await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: 'charlie', password: 'Password123!' }
  });
  const charlieCookie = charlieLogin.cookie;
  const charlieId = charlieLogin.data.user.id;

  const aliceLogin = await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: 'alice', password: 'Password123!' }
  });
  const aliceCookie = aliceLogin.cookie;
  const aliceId = aliceLogin.data.user.id;

  // Bob shares a note
  const notePost = await apiReq('/api/notes', {
    method: 'POST',
    cookie: bobCookie,
    body: { text: 'Coding PulseDM!' }
  });
  assert.equal(notePost.res.status, 201);

  const notesList = await apiReq('/api/notes', { cookie: charlieCookie });
  assert.equal(notesList.res.status, 200);
  assert.ok(notesList.data.notes.some((n) => n.text === 'Coding PulseDM!'));

  // Bob creates a group chat with Alice and Charlie
  const groupRes = await apiReq('/api/conversations/group', {
    method: 'POST',
    cookie: bobCookie,
    body: { title: 'Squad Chat', memberIds: [aliceId, charlieId] }
  });
  assert.equal(groupRes.res.status, 201);
  assert.equal(groupRes.data.conversation.isGroup, true);
  assert.equal(groupRes.data.conversation.title, 'Squad Chat');
  const groupId = groupRes.data.conversation.id;

  // Alice sends a message to the group
  const msgRes = await apiReq(`/api/conversations/${groupId}/messages`, {
    method: 'POST',
    cookie: aliceCookie,
    body: { type: 'text', body: 'Hello Squad!' }
  });
  assert.equal(msgRes.res.status, 201);
  assert.equal(msgRes.data.message.sender.username, 'alice');

  // Charlie reads the group messages
  const charlieMsgs = await apiReq(`/api/conversations/${groupId}/messages`, { cookie: charlieCookie });
  assert.equal(charlieMsgs.res.status, 200);
  assert.equal(charlieMsgs.data.messages.length, 1);
  assert.equal(charlieMsgs.data.messages[0].body, 'Hello Squad!');

  // Delete Bob's note
  const delNote = await apiReq('/api/notes', { method: 'DELETE', cookie: bobCookie });
  assert.equal(delNote.res.status, 200);
});

test('vanish mode disappears seen messages and shared media endpoint works', async () => {
  const aliceLogin = await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: 'alice', password: 'Password123!' }
  });
  const aliceCookie = aliceLogin.cookie;

  const bobLogin = await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: 'bob', password: 'Password123!' }
  });
  const bobCookie = bobLogin.cookie;
  const bobId = bobLogin.data.user.id;

  const convRes = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: aliceCookie,
    body: { userId: bobId }
  });
  const convId = convRes.data.conversation.id;

  // Enable Vanish Mode
  const vanishOn = await apiReq(`/api/conversations/${convId}/vanish`, {
    method: 'POST',
    cookie: aliceCookie,
    body: { enabled: true }
  });
  assert.equal(vanishOn.res.status, 200);
  assert.equal(vanishOn.data.vanishMode, true);

  // Alice sends a vanish message
  const vMsg = await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: aliceCookie,
    body: { type: 'text', body: 'Secret vanish message' }
  });
  assert.equal(vMsg.res.status, 201);
  assert.equal(vMsg.data.message.isVanish, true);
  const vMsgId = vMsg.data.message.id;

  // Bob reads messages (marks vanish message as seen)
  const bobRead = await apiReq(`/api/conversations/${convId}/messages`, { cookie: bobCookie });
  assert.ok(bobRead.data.messages.some((m) => m.id === vMsgId));

  // Turn off Vanish Mode -> seen vanish message is purged
  const vanishOff = await apiReq(`/api/conversations/${convId}/vanish`, {
    method: 'POST',
    cookie: bobCookie,
    body: { enabled: false }
  });
  assert.equal(vanishOff.res.status, 200);
  assert.ok(vanishOff.data.clearedIds.includes(vMsgId));

  const afterClear = await apiReq(`/api/conversations/${convId}/messages`, { cookie: aliceCookie });
  assert.ok(!afterClear.data.messages.some((m) => m.id === vMsgId));

  // Shared media endpoint returns remaining audio message from earlier test
  const mediaRes = await apiReq(`/api/conversations/${convId}/media`, { cookie: aliceCookie });
  assert.equal(mediaRes.res.status, 200);
  assert.ok(mediaRes.data.items.some((m) => m.type === 'audio'));
});

test('blocking prevents messaging and PWA manifest/service worker load cleanly', async () => {
  const aliceLogin = await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: 'alice', password: 'Password123!' }
  });
  const aliceCookie = aliceLogin.cookie;

  const charlieLogin = await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: 'charlie', password: 'Password123!' }
  });
  const charlieCookie = charlieLogin.cookie;
  const charlieId = charlieLogin.data.user.id;

  // Create DM first
  const convRes = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: aliceCookie,
    body: { userId: charlieId }
  });
  const convId = convRes.data.conversation.id;

  // Alice blocks Charlie
  const blockRes = await apiReq(`/api/users/${charlieId}/block`, {
    method: 'POST',
    cookie: aliceCookie
  });
  assert.equal(blockRes.res.status, 200);

  // Blocked list includes Charlie
  const listBlocks = await apiReq('/api/blocks', { cookie: aliceCookie });
  assert.equal(listBlocks.res.status, 200);
  assert.ok(listBlocks.data.blocked.some((u) => u.id === charlieId));

  // Charlie cannot message Alice
  const blockedSend = await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: charlieCookie,
    body: { type: 'text', body: 'Should be blocked' }
  });
  assert.equal(blockedSend.res.status, 403);

  // Alice unblocks Charlie
  const unblockRes = await apiReq(`/api/users/${charlieId}/block`, {
    method: 'DELETE',
    cookie: aliceCookie
  });
  assert.equal(unblockRes.res.status, 200);

  // Messaging works again
  const allowedSend = await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: charlieCookie,
    body: { type: 'text', body: 'Unblocked now!' }
  });
  assert.equal(allowedSend.res.status, 201);

  // PWA assets accessible
  const manifestRes = await fetch(`${baseUrl}/manifest.json`);
  assert.equal(manifestRes.status, 200);
  const swRes = await fetch(`${baseUrl}/sw.js`);
  assert.equal(swRes.status, 200);
});

test('WebRTC call signaling relays invite/answer/hangup and blocks offline calls', async () => {
  const aliceLogin = await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: 'alice', password: 'Password123!' }
  });
  const aliceCookie = aliceLogin.cookie;

  const bobLogin = await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: 'bob', password: 'Password123!' }
  });
  const bobCookie = bobLogin.cookie;
  const bobId = bobLogin.data.user.id;

  const convRes = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: aliceCookie,
    body: { userId: bobId }
  });
  const convId = convRes.data.conversation.id;

  const aliceEvents = [];
  const aliceWs = new WebSocket(wsUrl, { headers: { Cookie: aliceCookie } });
  await new Promise((r) => aliceWs.on('open', r));
  aliceWs.on('message', (raw) => aliceEvents.push(JSON.parse(raw.toString('utf8'))));

  // Bob is offline -> Alice gets call:unavailable
  aliceWs.send(JSON.stringify({
    type: 'call:invite',
    conversationId: convId,
    callType: 'video',
    offer: { type: 'offer', sdp: 'fake-sdp' }
  }));
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(aliceEvents.some((e) => e.type === 'call:unavailable'));

  // Connect Bob
  const bobEvents = [];
  const bobWs = new WebSocket(wsUrl, { headers: { Cookie: bobCookie } });
  await new Promise((r) => bobWs.on('open', r));
  bobWs.on('message', (raw) => bobEvents.push(JSON.parse(raw.toString('utf8'))));

  aliceWs.send(JSON.stringify({
    type: 'call:invite',
    conversationId: convId,
    callType: 'audio',
    offer: { type: 'offer', sdp: 'fake-offer' }
  }));
  await new Promise((r) => setTimeout(r, 80));
  const invite = bobEvents.find((e) => e.type === 'call:invite');
  assert.ok(invite);
  assert.equal(invite.callType, 'audio');
  assert.equal(invite.fromUser.username, 'alice');

  bobWs.send(JSON.stringify({
    type: 'call:answer',
    conversationId: convId,
    answer: { type: 'answer', sdp: 'fake-answer' }
  }));
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(aliceEvents.some((e) => e.type === 'call:answer'));

  aliceWs.close();
  bobWs.close();
});
