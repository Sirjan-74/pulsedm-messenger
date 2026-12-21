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

// Recording web-push stub: tracks attempts vs successful deliveries and
// simulates an expired (410) endpoint for cleanup tests.
const pushAttempts = [];
const pushDeliveries = [];
const pushLibStub = {
  generateVAPIDKeys: async () => ({ publicKey: 'TEST_PUBLIC_KEY', privateKey: 'TEST_PRIVATE_KEY' }),
  sendNotification: async (subscription, payload) => {
    pushAttempts.push(subscription.endpoint);
    if (subscription.endpoint.includes('expired')) {
      const err = new Error('Gone');
      err.statusCode = 410;
      throw err;
    }
    pushDeliveries.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload) });
    return { statusCode: 204 };
  }
};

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
    disableRateLimit: true,
    pushLib: pushLibStub,
    schedulerIntervalMs: 150 // fast scheduled-message delivery for suite 27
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

  // The DM is still a pending message request — Bob must accept it first
  // (calls are blocked until the recipient accepts).
  const acceptReq = await apiReq(`/api/conversations/${convId}/accept`, {
    method: 'POST',
    cookie: bobCookie
  });
  assert.equal(acceptReq.res.status, 200);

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

test('message requests: stranger DMs land in Requests until accepted', async () => {
  const danaSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'dana', displayName: 'Dana', email: 'dana@example.com', password: 'Password123!' }
  });
  assert.equal(danaSignup.res.status, 201);
  const danaCookie = danaSignup.cookie;

  const erinSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'erin', displayName: 'Erin', email: 'erin@example.com', password: 'Password123!' }
  });
  assert.equal(erinSignup.res.status, 201);
  const erinCookie = erinSignup.cookie;
  const erinId = erinSignup.data.user.id;

  // A new DM starts as a pending message request
  const convRes = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: danaCookie,
    body: { userId: erinId }
  });
  assert.equal(convRes.res.status, 201);
  const convId = convRes.data.conversation.id;
  assert.equal(convRes.data.conversation.requestState, 1);
  assert.equal(convRes.data.conversation.createdByMe, true);

  const sendRes = await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: danaCookie,
    body: { type: 'text', body: 'Hi Erin, first message.' }
  });
  assert.equal(sendRes.res.status, 201);

  // Sender sees it in the main inbox; recipient does not
  const danaInbox = await apiReq('/api/conversations', { cookie: danaCookie });
  assert.ok(danaInbox.data.conversations.some((c) => c.id === convId));
  const erinInbox = await apiReq('/api/conversations', { cookie: erinCookie });
  assert.ok(!erinInbox.data.conversations.some((c) => c.id === convId));

  // ...but it shows up under Requests with a preview
  const erinRequests = await apiReq('/api/requests', { cookie: erinCookie });
  assert.equal(erinRequests.res.status, 200);
  const pending = erinRequests.data.requests.find((c) => c.id === convId);
  assert.ok(pending);
  assert.equal(pending.requestState, 1);
  assert.equal(pending.createdByMe, false);
  assert.equal(pending.lastMessage.body, 'Hi Erin, first message.');

  // Recipient can preview the conversation
  const preview = await apiReq(`/api/conversations/${convId}/messages`, { cookie: erinCookie });
  assert.equal(preview.res.status, 200);
  assert.equal(preview.data.messages.length, 1);

  // The sender cannot accept their own request
  const badAccept = await apiReq(`/api/conversations/${convId}/accept`, {
    method: 'POST',
    cookie: danaCookie
  });
  assert.equal(badAccept.res.status, 400);

  // Replying = implicit accept
  const reply = await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: erinCookie,
    body: { type: 'text', body: 'Hi Dana!' }
  });
  assert.equal(reply.res.status, 201);

  const erinRequests2 = await apiReq('/api/requests', { cookie: erinCookie });
  assert.ok(!erinRequests2.data.requests.some((c) => c.id === convId));
  const erinInbox2 = await apiReq('/api/conversations', { cookie: erinCookie });
  const accepted = erinInbox2.data.conversations.find((c) => c.id === convId);
  assert.ok(accepted);
  assert.equal(accepted.requestState, 0);

  const danaInbox2 = await apiReq('/api/conversations', { cookie: danaCookie });
  assert.equal(danaInbox2.data.conversations.find((c) => c.id === convId).requestState, 0);
});

test('message requests: decline hides it until a new message re-requests', async () => {
  const ginaSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'gina', displayName: 'Gina', email: 'gina@example.com', password: 'Password123!' }
  });
  const ginaCookie = ginaSignup.cookie;

  const hankSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'hank', displayName: 'Hank', email: 'hank@example.com', password: 'Password123!' }
  });
  const hankCookie = hankSignup.cookie;
  const hankId = hankSignup.data.user.id;

  const convRes = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: ginaCookie,
    body: { userId: hankId }
  });
  const convId = convRes.data.conversation.id;
  await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: ginaCookie,
    body: { type: 'text', body: 'Are you there?' }
  });

  const beforeDecline = await apiReq('/api/requests', { cookie: hankCookie });
  assert.ok(beforeDecline.data.requests.some((c) => c.id === convId));

  // Recipient deletes the request
  const decline = await apiReq(`/api/conversations/${convId}/decline`, {
    method: 'POST',
    cookie: hankCookie
  });
  assert.equal(decline.res.status, 200);
  assert.equal(decline.data.requestState, 2);

  const hankRequests = await apiReq('/api/requests', { cookie: hankCookie });
  assert.ok(!hankRequests.data.requests.some((c) => c.id === convId));
  const hankInbox = await apiReq('/api/conversations', { cookie: hankCookie });
  assert.ok(!hankInbox.data.conversations.some((c) => c.id === convId));

  // Sender keeps the conversation, marked declined
  const ginaInbox = await apiReq('/api/conversations', { cookie: ginaCookie });
  assert.equal(ginaInbox.data.conversations.find((c) => c.id === convId).requestState, 2);

  // Cannot accept a request that was declined
  const lateAccept = await apiReq(`/api/conversations/${convId}/accept`, {
    method: 'POST',
    cookie: hankCookie
  });
  assert.equal(lateAccept.res.status, 409);

  // Sender writing again re-requests it
  const bump = await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: ginaCookie,
    body: { type: 'text', body: 'bump' }
  });
  assert.equal(bump.res.status, 201);
  const hankRequests2 = await apiReq('/api/requests', { cookie: hankCookie });
  assert.ok(hankRequests2.data.requests.some((c) => c.id === convId));

  // Explicit accept works now
  const accept = await apiReq(`/api/conversations/${convId}/accept`, {
    method: 'POST',
    cookie: hankCookie
  });
  assert.equal(accept.res.status, 200);
  assert.equal(accept.data.conversation.requestState, 0);
  const hankInbox2 = await apiReq('/api/conversations', { cookie: hankCookie });
  assert.ok(hankInbox2.data.conversations.some((c) => c.id === convId && c.requestState === 0));
});

test('message requests: blocking hides a pending request and stops replies', async () => {
  const ireneSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'irene', displayName: 'Irene', email: 'irene@example.com', password: 'Password123!' }
  });
  const ireneCookie = ireneSignup.cookie;
  const ireneId = ireneSignup.data.user.id;

  const judySignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'judy', displayName: 'Judy', email: 'judy@example.com', password: 'Password123!' }
  });
  const judyCookie = judySignup.cookie;
  const judyId = judySignup.data.user.id;

  const convRes = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: ireneCookie,
    body: { userId: judyId }
  });
  const convId = convRes.data.conversation.id;
  await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: ireneCookie,
    body: { type: 'text', body: 'Hey Judy' }
  });

  const judyRequests = await apiReq('/api/requests', { cookie: judyCookie });
  assert.ok(judyRequests.data.requests.some((c) => c.id === convId));

  // Blocking from the request hides it immediately
  const blockRes = await apiReq(`/api/users/${ireneId}/block`, { method: 'POST', cookie: judyCookie });
  assert.equal(blockRes.res.status, 200);

  const judyRequests2 = await apiReq('/api/requests', { cookie: judyCookie });
  assert.ok(!judyRequests2.data.requests.some((c) => c.id === convId));
  const judyInbox = await apiReq('/api/conversations', { cookie: judyCookie });
  assert.ok(!judyInbox.data.conversations.some((c) => c.id === convId));

  const blocks = await apiReq('/api/blocks', { cookie: judyCookie });
  assert.ok(blocks.data.blocked.some((u) => u.id === ireneId));

  // Blocked sender cannot continue the conversation
  const blockedSend = await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: ireneCookie,
    body: { type: 'text', body: 'let me in' }
  });
  assert.equal(blockedSend.res.status, 403);

  // The hidden request cannot be accepted either
  const accept = await apiReq(`/api/conversations/${convId}/accept`, {
    method: 'POST',
    cookie: judyCookie
  });
  assert.equal(accept.res.status, 409);
});

test('active sessions: list devices, revoke one, and sign out current device', async () => {
  const soloSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'solo', displayName: 'Solo', email: 'solo@example.com', password: 'Password123!' }
  });
  assert.equal(soloSignup.res.status, 201);
  const deviceA = soloSignup.cookie;

  const deviceBLogin = await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: 'solo', password: 'Password123!' }
  });
  const deviceB = deviceBLogin.cookie;

  const list = await apiReq('/api/profile/sessions', { cookie: deviceB });
  assert.equal(list.res.status, 200);
  assert.equal(list.data.sessions.length, 2);
  assert.equal(list.data.sessions.filter((s) => s.current).length, 1);
  const otherSession = list.data.sessions.find((s) => !s.current);
  assert.ok(otherSession);
  assert.ok(otherSession.createdAt > 0);
  assert.ok(otherSession.expiresAt > otherSession.createdAt);

  // Cannot revoke a session that does not exist
  const notFound = await apiReq('/api/profile/sessions/11111111-1111-4111-8111-111111111111', {
    method: 'DELETE',
    cookie: deviceB
  });
  assert.equal(notFound.res.status, 404);

  // Revoke device A from device B
  const revokeA = await apiReq(`/api/profile/sessions/${otherSession.id}`, {
    method: 'DELETE',
    cookie: deviceB
  });
  assert.equal(revokeA.res.status, 200);
  assert.equal(revokeA.data.current, false);

  const meA = await apiReq('/api/auth/me', { cookie: deviceA });
  assert.equal(meA.res.status, 401);
  const meB = await apiReq('/api/auth/me', { cookie: deviceB });
  assert.equal(meB.res.status, 200);

  // Revoke the current session: cookie is cleared and access ends
  const listB = await apiReq('/api/profile/sessions', { cookie: deviceB });
  assert.equal(listB.data.sessions.length, 1);
  const revokeCurrent = await apiReq(`/api/profile/sessions/${listB.data.sessions[0].id}`, {
    method: 'DELETE',
    cookie: deviceB
  });
  assert.equal(revokeCurrent.res.status, 200);
  assert.equal(revokeCurrent.data.current, true);
  const meAfter = await apiReq('/api/auth/me', { cookie: deviceB });
  assert.equal(meAfter.res.status, 401);
});

test('document attachments: magic-byte validation, original name, forced download', async () => {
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

  const charlieLogin = await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: 'charlie', password: 'Password123!' }
  });
  const charlieCookie = charlieLogin.cookie;

  const convRes = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: aliceCookie,
    body: { userId: bobId }
  });
  assert.equal(convRes.res.status, 201);
  const convId = convRes.data.conversation.id;

  // Valid PDF upload with an original filename
  const pdfForm = new FormData();
  pdfForm.append('type', 'file');
  pdfForm.append('body', 'Quarterly report attached');
  pdfForm.append(
    'file',
    new Blob([Buffer.from('%PDF-1.4\n%stub\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF')], { type: 'application/pdf' }),
    'Q3 report.pdf'
  );
  const pdfRes = await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: aliceCookie,
    body: pdfForm
  });
  assert.equal(pdfRes.res.status, 201);
  assert.equal(pdfRes.data.message.type, 'file');
  assert.equal(pdfRes.data.message.media.kind, 'file');
  assert.equal(pdfRes.data.message.media.originalName, 'Q3 report.pdf');
  assert.ok(pdfRes.data.message.media.sizeBytes > 0);
  const fileUrl = pdfRes.data.message.media.url;

  // Bob downloads it as a forced attachment
  const dl = await apiReq(fileUrl, { cookie: bobCookie });
  assert.equal(dl.res.status, 200);
  const cd = dl.res.headers.get('content-disposition') || '';
  assert.ok(cd.startsWith('attachment;'));
  assert.ok(cd.includes('Q3 report.pdf'));

  // Charlie (non-participant) cannot fetch it
  const charlieDl = await apiReq(fileUrl, { cookie: charlieCookie });
  assert.equal(charlieDl.res.status, 403);

  // Binary bytes disguised as a .pdf are rejected by magic-byte inspection
  const spoofForm = new FormData();
  spoofForm.append('type', 'file');
  spoofForm.append('file', new Blob([makeMinimalPngBuffer()], { type: 'application/pdf' }), 'evil.pdf');
  const spoofRes = await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: aliceCookie,
    body: spoofForm
  });
  assert.equal(spoofRes.res.status, 400);

  // HTML claimed as application/pdf is re-sniffed to text/plain (never stored
  // or served as HTML) and delivered as a forced attachment.
  const htmlForm = new FormData();
  htmlForm.append('type', 'file');
  htmlForm.append('file', new Blob(['<script>alert(1)</script>'], { type: 'application/pdf' }), 'page.pdf');
  const htmlRes = await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: aliceCookie,
    body: htmlForm
  });
  assert.equal(htmlRes.res.status, 201);
  assert.equal(htmlRes.data.message.media.mimeType, 'text/plain');
  const htmlDl = await apiReq(htmlRes.data.message.media.url, { cookie: bobCookie });
  assert.ok((htmlDl.res.headers.get('content-disposition') || '').startsWith('attachment;'));

  // Plain-text document accepted
  const txtForm = new FormData();
  txtForm.append('type', 'file');
  txtForm.append('file', new Blob(['line one\nline two\n'], { type: 'text/plain' }), 'notes.txt');
  const txtRes = await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: aliceCookie,
    body: txtForm
  });
  assert.equal(txtRes.res.status, 201);
  assert.equal(txtRes.data.message.media.originalName, 'notes.txt');
});

test('delete chat hides it for me until a new message; clear chat unsends everything', async () => {
  const lauraSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'laura', displayName: 'Laura', email: 'laura@example.com', password: 'Password123!' }
  });
  const lauraCookie = lauraSignup.cookie;

  const kevinSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'kevin', displayName: 'Kevin', email: 'kevin@example.com', password: 'Password123!' }
  });
  const kevinCookie = kevinSignup.cookie;
  const kevinId = kevinSignup.data.user.id;

  const miaSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'mia', displayName: 'Mia', email: 'mia@example.com', password: 'Password123!' }
  });
  const miaCookie = miaSignup.cookie;

  // Laura starts the DM and Kevin accepts it (normal two-sided inbox)
  const convRes = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: lauraCookie,
    body: { userId: kevinId }
  });
  const convId = convRes.data.conversation.id;
  await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: lauraCookie,
    body: { type: 'text', body: 'hello kevin' }
  });
  const accept = await apiReq(`/api/conversations/${convId}/accept`, {
    method: 'POST',
    cookie: kevinCookie
  });
  assert.equal(accept.res.status, 200);

  // Laura deletes the chat for herself
  const del = await apiReq(`/api/conversations/${convId}`, { method: 'DELETE', cookie: lauraCookie });
  assert.equal(del.res.status, 200);

  const lauraInbox = await apiReq('/api/conversations', { cookie: lauraCookie });
  assert.ok(!lauraInbox.data.conversations.some((c) => c.id === convId));
  const kevinInbox = await apiReq('/api/conversations', { cookie: kevinCookie });
  assert.ok(kevinInbox.data.conversations.some((c) => c.id === convId), 'peer keeps their copy');

  // Laura can still fetch messages by id (only hidden from her list)
  const lauraMsgs = await apiReq(`/api/conversations/${convId}/messages`, { cookie: lauraCookie });
  assert.equal(lauraMsgs.res.status, 200);
  assert.equal(lauraMsgs.data.messages.length, 1);

  // A new message from Kevin brings the chat back into Laura's inbox
  await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: kevinCookie,
    body: { type: 'text', body: 'u there?' }
  });
  const lauraInbox2 = await apiReq('/api/conversations', { cookie: lauraCookie });
  assert.ok(lauraInbox2.data.conversations.some((c) => c.id === convId), 'reappears on new message');

  // Clear chat is participant-only
  const outsiderClear = await apiReq(`/api/conversations/${convId}/clear`, {
    method: 'POST',
    cookie: miaCookie
  });
  assert.equal(outsiderClear.res.status, 403);

  // Kevin clears the chat -> every message unsent for BOTH sides
  const clear = await apiReq(`/api/conversations/${convId}/clear`, {
    method: 'POST',
    cookie: kevinCookie
  });
  assert.equal(clear.res.status, 200);
  assert.ok(clear.data.cleared >= 2);

  // Cleared messages are truly gone from the API on both sides
  const lauraAfter = await apiReq(`/api/conversations/${convId}/messages`, { cookie: lauraCookie });
  assert.equal(lauraAfter.data.messages.length, 0, 'cleared messages no longer served');
  const kevinAfter = await apiReq(`/api/conversations/${convId}/messages`, { cookie: kevinCookie });
  assert.equal(kevinAfter.data.messages.length, 0, 'peer sees an empty chat too');

  // Inbox preview drops the unsent last message as well
  const lauraInbox3 = await apiReq('/api/conversations', { cookie: lauraCookie });
  const summary = lauraInbox3.data.conversations.find((c) => c.id === convId);
  assert.ok(summary);
  assert.equal(summary.lastMessage, null, 'inbox preview cleared');

  // And a fresh refetch (simulating reopen/refresh) stays empty
  const reopen = await apiReq(`/api/conversations/${convId}/messages`, { cookie: lauraCookie });
  assert.equal(reopen.data.messages.length, 0, 'stays cleared after refetch');
});

test('hard account deletion wipes data, frees the username, and notifies peers', async () => {
  const frankSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'frank', displayName: 'Frank', email: 'frank@example.com', password: 'Password123!' }
  });
  const frankCookie = frankSignup.cookie;

  const frankEvents = [];
  const frankWs = new WebSocket(wsUrl, { headers: { Cookie: frankCookie } });
  await new Promise((r) => frankWs.on('open', r));
  frankWs.on('message', (raw) => frankEvents.push(JSON.parse(raw.toString('utf8'))));

  const doomedSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'doomed', displayName: 'Doomed', email: 'doomed@example.com', password: 'Password123!' }
  });
  assert.equal(doomedSignup.res.status, 201);
  const doomedCookie = doomedSignup.cookie;
  const doomedId = doomedSignup.data.user.id;

  // Some data to wipe: a note + a DM with Frank
  await apiReq('/api/notes', {
    method: 'POST',
    cookie: doomedCookie,
    body: { text: 'goodbye' }
  });
  const convRes = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: doomedCookie,
    body: { userId: frankSignup.data.user.id }
  });
  const convId = convRes.data.conversation.id;
  await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: doomedCookie,
    body: { type: 'text', body: 'before I go' }
  });

  // Wrong password -> rejected, account untouched
  const badDelete = await apiReq('/api/account', {
    method: 'DELETE',
    cookie: doomedCookie,
    body: { password: 'wrongpassword' }
  });
  assert.equal(badDelete.res.status, 401);
  const stillAlive = await apiReq('/api/auth/me', { cookie: doomedCookie });
  assert.equal(stillAlive.res.status, 200);

  // Correct password -> hard delete
  const delRes = await apiReq('/api/account', {
    method: 'DELETE',
    cookie: doomedCookie,
    body: { password: 'Password123!' }
  });
  assert.equal(delRes.res.status, 200);
  assert.equal(delRes.data.ok, true);

  // Session dead, login impossible
  const meAfter = await apiReq('/api/auth/me', { cookie: doomedCookie });
  assert.equal(meAfter.res.status, 401);
  const loginAfter = await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: 'doomed', password: 'Password123!' }
  });
  assert.equal(loginAfter.res.status, 401);

  // Username + email are free again
  const reuse = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'doomed', displayName: 'Doomed Again', email: 'doomed@example.com', password: 'Password123!' }
  });
  assert.equal(reuse.res.status, 201);

  // Frank: the DM (still a pending request for him) is gone
  const frankInbox = await apiReq('/api/conversations', { cookie: frankCookie });
  assert.ok(!frankInbox.data.conversations.some((c) => c.id === convId));
  const frankRequests = await apiReq('/api/requests', { cookie: frankCookie });
  assert.ok(!frankRequests.data.requests.some((c) => c.id === convId));

  // Frank was notified live over WebSocket
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(
    frankEvents.some((e) => e.type === 'conversation:deleted' && e.conversationId === convId),
    'peer received conversation:deleted'
  );

  frankWs.close();
});

test('web push: subscribe/unsubscribe, deliver offline, skip online, clean expired', async () => {
  const peteSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'pete', displayName: 'Pete', email: 'pete@example.com', password: 'Password123!' }
  });
  const peteCookie = peteSignup.cookie;
  const peteId = peteSignup.data.user.id;

  const quinnSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'quinn', displayName: 'Quinn', email: 'quinn@example.com', password: 'Password123!' }
  });
  const quinnCookie = quinnSignup.cookie;
  const quinnId = quinnSignup.data.user.id;

  // Public key endpoint: auth required, returns the VAPID key
  const noAuth = await apiReq('/api/push/public-key');
  assert.equal(noAuth.res.status, 401);
  const pubKey = await apiReq('/api/push/public-key', { cookie: quinnCookie });
  assert.equal(pubKey.res.status, 200);
  assert.equal(pubKey.data.publicKey, 'TEST_PUBLIC_KEY');

  // Validation: missing keys and non-HTTPS endpoints are rejected
  const badSub = await apiReq('/api/push/subscribe', {
    method: 'POST',
    cookie: quinnCookie,
    body: { subscription: { endpoint: 'https://push.example.com/x' } }
  });
  assert.equal(badSub.res.status, 400);
  const httpSub = await apiReq('/api/push/subscribe', {
    method: 'POST',
    cookie: quinnCookie,
    body: { subscription: { endpoint: 'http://push.example.com/x', keys: { p256dh: 'k', auth: 'a' } } }
  });
  assert.equal(httpSub.res.status, 400);

  // Valid subscriptions
  const GOOD = 'https://push.example.com/quinn-main';
  const EXPIRED = 'https://push.example.com/quinn-expired-410';
  const sub1 = await apiReq('/api/push/subscribe', {
    method: 'POST',
    cookie: quinnCookie,
    body: { subscription: { endpoint: GOOD, keys: { p256dh: 'fake-p256dh', auth: 'fake-auth' } } }
  });
  assert.equal(sub1.res.status, 200);
  await apiReq('/api/push/subscribe', {
    method: 'POST',
    cookie: quinnCookie,
    body: { subscription: { endpoint: EXPIRED, keys: { p256dh: 'k2', auth: 'a2' } } }
  });

  // Pete starts a DM with Quinn (stays a pending request — Quinn is offline)
  const convRes = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: peteCookie,
    body: { userId: quinnId }
  });
  const convId = convRes.data.conversation.id;

  const countAttempts = (ep) => pushAttempts.filter((x) => x === ep).length;

  // Quinn is offline -> both endpoints attempted; expired one gets a 410 and
  // is deleted, the good one receives a "Message request" push.
  await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: peteCookie,
    body: { type: 'text', body: 'hi quinn' }
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(countAttempts(GOOD), 1);
  assert.equal(countAttempts(EXPIRED), 1);
  const goodPush = pushDeliveries.find((d) => d.endpoint === GOOD);
  assert.ok(goodPush);
  assert.match(goodPush.payload.title, /Message request from Pete/);
  assert.equal(goodPush.payload.body, 'hi quinn');
  assert.match(goodPush.payload.url, new RegExp(`conv=${convId}`));

  // Second message: expired endpoint was cleaned up -> no more attempts
  await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: peteCookie,
    body: { type: 'text', body: 'again' }
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(countAttempts(EXPIRED), 1, 'expired subscription removed after 410');
  assert.equal(countAttempts(GOOD), 2);

  // Quinn comes online (WS) -> pushes are skipped for live clients
  const quinnEvents = [];
  const quinnWs = new WebSocket(wsUrl, { headers: { Cookie: quinnCookie } });
  await new Promise((r) => quinnWs.on('open', r));
  quinnWs.on('message', (raw) => quinnEvents.push(JSON.parse(raw.toString('utf8'))));
  await new Promise((r) => setTimeout(r, 50));

  await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: peteCookie,
    body: { type: 'text', body: 'online now' }
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(countAttempts(GOOD), 2, 'no push while recipient has a live WebSocket');
  // The WS message:new carries the requestPending flag for styled in-page alerts
  const lastNew = quinnEvents.filter((e) => e.type === 'message:new').pop();
  assert.ok(lastNew);
  assert.equal(lastNew.requestPending, true);

  // Quinn disconnects -> pushes resume
  quinnWs.close();
  await new Promise((r) => setTimeout(r, 120));
  await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: peteCookie,
    body: { type: 'text', body: 'after close' }
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(countAttempts(GOOD), 3);

  // Unsubscribe -> no more attempts for that endpoint
  const unsub = await apiReq('/api/push/unsubscribe', {
    method: 'POST',
    cookie: quinnCookie,
    body: { endpoint: GOOD }
  });
  assert.equal(unsub.res.status, 200);
  await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: peteCookie,
    body: { type: 'text', body: 'after unsub' }
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(countAttempts(GOOD), 3, 'unsubscribed endpoint no longer targeted');
});

test('per-chat mute: persists in summaries and silences pushes', async () => {
  const rinaSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'rina', displayName: 'Rina', email: 'rina@example.com', password: 'Password123!' }
  });
  const rinaCookie = rinaSignup.cookie;
  const rinaId = rinaSignup.data.user.id;

  const samSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'sam', displayName: 'Sam', email: 'sam@example.com', password: 'Password123!' }
  });
  const samCookie = samSignup.cookie;
  const samId = samSignup.data.user.id;

  const tessSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'tess', displayName: 'Tess', email: 'tess@example.com', password: 'Password123!' }
  });
  const tessCookie = tessSignup.cookie;

  const convRes = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: rinaCookie,
    body: { userId: samId }
  });
  const convId = convRes.data.conversation.id;
  await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: rinaCookie,
    body: { type: 'text', body: 'hello sam' }
  });
  const accept = await apiReq(`/api/conversations/${convId}/accept`, {
    method: 'POST',
    cookie: samCookie
  });
  assert.equal(accept.res.status, 200);

  // Sam (offline) subscribes to push
  const EP = 'https://push.example.com/sam-mute';
  await apiReq('/api/push/subscribe', {
    method: 'POST',
    cookie: samCookie,
    body: { subscription: { endpoint: EP, keys: { p256dh: 'k', auth: 'a' } } }
  });
  const countAttempts = (ep) => pushAttempts.filter((x) => x === ep).length;

  // Unmuted + offline -> push delivered
  await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: rinaCookie,
    body: { type: 'text', body: 'ping' }
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(countAttempts(EP), 1);

  // Sam mutes the chat
  const mute = await apiReq(`/api/conversations/${convId}/mute`, {
    method: 'POST',
    cookie: samCookie,
    body: { muted: true }
  });
  assert.equal(mute.res.status, 200);
  assert.equal(mute.data.muted, true);

  // Summary reflects the mute for Sam (and not for Rina)
  const samInbox = await apiReq('/api/conversations', { cookie: samCookie });
  const samConv = samInbox.data.conversations.find((c) => c.id === convId);
  assert.ok(samConv);
  assert.equal(samConv.mutedForMe, true);
  const rinaInbox = await apiReq('/api/conversations', { cookie: rinaCookie });
  assert.equal(rinaInbox.data.conversations.find((c) => c.id === convId).mutedForMe, false);

  // Muted -> no push
  await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: rinaCookie,
    body: { type: 'text', body: 'while muted' }
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(countAttempts(EP), 1, 'muted chat sends no push');

  // Non-participants cannot mute
  const outsider = await apiReq(`/api/conversations/${convId}/mute`, {
    method: 'POST',
    cookie: tessCookie,
    body: { muted: true }
  });
  assert.equal(outsider.res.status, 403);

  // Unmute -> pushes resume
  const unmute = await apiReq(`/api/conversations/${convId}/mute`, {
    method: 'POST',
    cookie: samCookie,
    body: { muted: false }
  });
  assert.equal(unmute.res.status, 200);
  const samInbox2 = await apiReq('/api/conversations', { cookie: samCookie });
  assert.equal(samInbox2.data.conversations.find((c) => c.id === convId).mutedForMe, false);
  await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: rinaCookie,
    body: { type: 'text', body: 'after unmute' }
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(countAttempts(EP), 2, 'push resumes after unmute');
});

test('pin chats to the top and archive them out of the inbox', async () => {
  const umaSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'uma', displayName: 'Uma', email: 'uma@example.com', password: 'Password123!' }
  });
  const umaCookie = umaSignup.cookie;

  const victorSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'victor', displayName: 'Victor', email: 'victor@example.com', password: 'Password123!' }
  });
  const victorCookie = victorSignup.cookie;
  const victorId = victorSignup.data.user.id;

  const wendySignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'wendy', displayName: 'Wendy', email: 'wendy@example.com', password: 'Password123!' }
  });
  const wendyCookie = wendySignup.cookie;
  const wendyId = wendySignup.data.user.id;

  // Two DMs: conv1 (older) with Victor, conv2 (newer) with Wendy
  const c1 = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: umaCookie,
    body: { userId: victorId }
  });
  const conv1 = c1.data.conversation.id;
  await apiReq(`/api/conversations/${conv1}/messages`, {
    method: 'POST',
    cookie: umaCookie,
    body: { type: 'text', body: 'hi victor' }
  });
  await apiReq(`/api/conversations/${conv1}/accept`, { method: 'POST', cookie: victorCookie });

  const c2 = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: umaCookie,
    body: { userId: wendyId }
  });
  const conv2 = c2.data.conversation.id;
  await apiReq(`/api/conversations/${conv2}/messages`, {
    method: 'POST',
    cookie: umaCookie,
    body: { type: 'text', body: 'hi wendy' }
  });
  await apiReq(`/api/conversations/${conv2}/accept`, { method: 'POST', cookie: wendyCookie });

  // Default order: newest activity first (conv2 before conv1)
  const before = await apiReq('/api/conversations', { cookie: umaCookie });
  const idsBefore = before.data.conversations.map((c) => c.id);
  assert.ok(idsBefore.indexOf(conv2) < idsBefore.indexOf(conv1), 'newest first by default');
  assert.equal(before.data.archivedCount, 0);

  // Uma listens on WS to receive her own pin event
  const umaEvents = [];
  const umaWs = new WebSocket(wsUrl, { headers: { Cookie: umaCookie } });
  await new Promise((r) => umaWs.on('open', r));
  umaWs.on('message', (raw) => umaEvents.push(JSON.parse(raw.toString('utf8'))));
  await new Promise((r) => setTimeout(r, 50));

  // Pin the OLDER chat -> jumps to the top for Uma only
  const pin = await apiReq(`/api/conversations/${conv1}/pin`, {
    method: 'POST',
    cookie: umaCookie,
    body: { pinned: true }
  });
  assert.equal(pin.res.status, 200);
  assert.equal(pin.data.pinned, true);
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(
    umaEvents.some((e) => e.type === 'conversation:pinned' && e.conversationId === conv1 && e.pinned === true),
    'pin event delivered to self'
  );

  const afterPin = await apiReq('/api/conversations', { cookie: umaCookie });
  const idsPinned = afterPin.data.conversations.map((c) => c.id);
  assert.ok(idsPinned.indexOf(conv1) < idsPinned.indexOf(conv2), 'pinned chat sorts first');
  assert.equal(afterPin.data.conversations.find((c) => c.id === conv1).pinnedForMe, true);
  // Victor's copy is untouched — pin is per-user
  const victorInbox = await apiReq('/api/conversations', { cookie: victorCookie });
  assert.equal(victorInbox.data.conversations.find((c) => c.id === conv1).pinnedForMe, false);

  // Archive conv1 -> gone from Uma's main inbox, visible under ?archived=1
  const arc = await apiReq(`/api/conversations/${conv1}/archive`, {
    method: 'POST',
    cookie: umaCookie,
    body: { archived: true }
  });
  assert.equal(arc.res.status, 200);

  const afterArc = await apiReq('/api/conversations', { cookie: umaCookie });
  assert.ok(!afterArc.data.conversations.some((c) => c.id === conv1), 'archived chat leaves main inbox');
  assert.equal(afterArc.data.archivedCount, 1);

  const archivedList = await apiReq('/api/conversations?archived=1', { cookie: umaCookie });
  const archivedConv = archivedList.data.conversations.find((c) => c.id === conv1);
  assert.ok(archivedConv, 'archived chat listed under archived view');
  assert.equal(archivedConv.archivedForMe, true);

  // Victor still has his copy in the main inbox
  const victorInbox2 = await apiReq('/api/conversations', { cookie: victorCookie });
  assert.ok(victorInbox2.data.conversations.some((c) => c.id === conv1), 'peer keeps chat');

  // A new message while archived: stays archived, but counts as archived unread
  await apiReq(`/api/conversations/${conv1}/messages`, {
    method: 'POST',
    cookie: victorCookie,
    body: { type: 'text', body: 'you there?' }
  });
  const afterMsg = await apiReq('/api/conversations', { cookie: umaCookie });
  assert.ok(!afterMsg.data.conversations.some((c) => c.id === conv1), 'stays archived on new message');
  assert.equal(afterMsg.data.archivedUnread, 1, 'archived unread badge counts the message');

  // Non-participants cannot pin or archive someone else's chat
  const outsiderPin = await apiReq(`/api/conversations/${conv1}/pin`, {
    method: 'POST',
    cookie: wendyCookie,
    body: { pinned: true }
  });
  assert.equal(outsiderPin.res.status, 403);
  const outsiderArc = await apiReq(`/api/conversations/${conv1}/archive`, {
    method: 'POST',
    cookie: wendyCookie,
    body: { archived: true }
  });
  assert.equal(outsiderArc.res.status, 403);

  // Unarchive -> back in the main inbox, still pinned to the top
  const unarc = await apiReq(`/api/conversations/${conv1}/archive`, {
    method: 'POST',
    cookie: umaCookie,
    body: { archived: false }
  });
  assert.equal(unarc.data.archived, false);
  const restored = await apiReq('/api/conversations', { cookie: umaCookie });
  const restoredIds = restored.data.conversations.map((c) => c.id);
  assert.ok(restoredIds.includes(conv1), 'unarchived chat returns');
  assert.ok(restoredIds.indexOf(conv1) < restoredIds.indexOf(conv2), 'still pinned first');
  assert.equal(restored.data.archivedCount, 0);

  umaWs.close();
});

test('shared chat themes: set, validate, sync to both sides, broadcast', async () => {
  const xenaSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'xena', displayName: 'Xena', email: 'xena@example.com', password: 'Password123!' }
  });
  const xenaCookie = xenaSignup.cookie;

  const yukiSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'yuki', displayName: 'Yuki', email: 'yuki@example.com', password: 'Password123!' }
  });
  const yukiCookie = yukiSignup.cookie;
  const yukiId = yukiSignup.data.user.id;

  const zackSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'zack', displayName: 'Zack', email: 'zack@example.com', password: 'Password123!' }
  });
  const zackCookie = zackSignup.cookie;

  const convRes = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: xenaCookie,
    body: { userId: yukiId }
  });
  const convId = convRes.data.conversation.id;
  await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: xenaCookie,
    body: { type: 'text', body: 'hi yuki' }
  });
  await apiReq(`/api/conversations/${convId}/accept`, { method: 'POST', cookie: yukiCookie });

  // Yuki listens for the theme broadcast
  const yukiEvents = [];
  const yukiWs = new WebSocket(wsUrl, { headers: { Cookie: yukiCookie } });
  await new Promise((r) => yukiWs.on('open', r));
  yukiWs.on('message', (raw) => yukiEvents.push(JSON.parse(raw.toString('utf8'))));
  await new Promise((r) => setTimeout(r, 50));

  // Unknown themes are rejected
  const bad = await apiReq(`/api/conversations/${convId}/theme`, {
    method: 'POST',
    cookie: xenaCookie,
    body: { theme: 'chrome' }
  });
  assert.equal(bad.res.status, 400);

  // Set ocean -> both sides' summaries carry it, peer gets the WS event
  const setOcean = await apiReq(`/api/conversations/${convId}/theme`, {
    method: 'POST',
    cookie: xenaCookie,
    body: { theme: 'ocean' }
  });
  assert.equal(setOcean.res.status, 200);
  assert.equal(setOcean.data.theme, 'ocean');
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(
    yukiEvents.some((e) => e.type === 'conversation:theme' && e.conversationId === convId && e.theme === 'ocean'),
    'peer receives conversation:theme'
  );

  const xenaInbox = await apiReq('/api/conversations', { cookie: xenaCookie });
  assert.equal(xenaInbox.data.conversations.find((c) => c.id === convId).theme, 'ocean');
  const yukiInbox = await apiReq('/api/conversations', { cookie: yukiCookie });
  assert.equal(yukiInbox.data.conversations.find((c) => c.id === convId).theme, 'ocean', 'theme is shared');

  // 'default' clears back to null
  const reset = await apiReq(`/api/conversations/${convId}/theme`, {
    method: 'POST',
    cookie: xenaCookie,
    body: { theme: 'default' }
  });
  assert.equal(reset.data.theme, null);
  const afterReset = await apiReq('/api/conversations', { cookie: xenaCookie });
  assert.equal(afterReset.data.conversations.find((c) => c.id === convId).theme, null);

  // Non-participants cannot restyle your chat
  const outsider = await apiReq(`/api/conversations/${convId}/theme`, {
    method: 'POST',
    cookie: zackCookie,
    body: { theme: 'rose' }
  });
  assert.equal(outsider.res.status, 403);

  yukiWs.close();
});

test('follow/unfollow lifecycle with live counts and notifications', async () => {
  const oliviaSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'olivia', displayName: 'Olivia', email: 'olivia@example.com', password: 'Password123!' }
  });
  const oliviaCookie = oliviaSignup.cookie;
  const oliviaId = oliviaSignup.data.user.id;

  const priyaSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'priya', displayName: 'Priya', email: 'priya@example.com', password: 'Password123!' }
  });
  const priyaCookie = priyaSignup.cookie;
  const priyaId = priyaSignup.data.user.id;

  // Priya listens for the live follow notification
  const priyaEvents = [];
  const priyaWs = new WebSocket(wsUrl, { headers: { Cookie: priyaCookie } });
  await new Promise((r) => priyaWs.on('open', r));
  priyaWs.on('message', (raw) => priyaEvents.push(JSON.parse(raw.toString('utf8'))));
  await new Promise((r) => setTimeout(r, 50));

  // Guards: self-follow and unknown users
  const selfFollow = await apiReq(`/api/users/${oliviaId}/follow`, { method: 'POST', cookie: oliviaCookie });
  assert.equal(selfFollow.res.status, 400);
  const ghost = await apiReq('/api/users/00000000-0000-0000-0000-000000000000/follow', {
    method: 'POST',
    cookie: oliviaCookie
  });
  assert.equal(ghost.res.status, 404);

  // Olivia follows Priya — counts come back on the response itself
  const follow = await apiReq(`/api/users/${priyaId}/follow`, { method: 'POST', cookie: oliviaCookie });
  assert.equal(follow.res.status, 200);
  assert.equal(follow.data.following, true);
  assert.equal(follow.data.followersCount, 1);

  // Idempotent re-follow does not double-count or re-notify
  const again = await apiReq(`/api/users/${priyaId}/follow`, { method: 'POST', cookie: oliviaCookie });
  assert.equal(again.res.status, 200);
  assert.equal(again.data.followersCount, 1, 'duplicate follow stays single');
  await new Promise((r) => setTimeout(r, 80));
  const followEvents = priyaEvents.filter((e) => e.type === 'follow:new');
  assert.equal(followEvents.length, 1, 'exactly one follow:new notification');
  assert.equal(followEvents[0].follower.id, oliviaId);

  // Social view from both sides
  const oliviaView = await apiReq(`/api/users/${priyaId}/social`, { cookie: oliviaCookie });
  assert.equal(oliviaView.data.isFollowing, true);
  assert.equal(oliviaView.data.isFollowedBy, false);
  const priyaView = await apiReq(`/api/users/${oliviaId}/social`, { cookie: priyaCookie });
  assert.equal(priyaView.data.isFollowing, false);
  assert.equal(priyaView.data.isFollowedBy, true);
  assert.equal(priyaView.data.followingCount, 1);

  // Unfollow — including an idempotent second unfollow
  const unfollow = await apiReq(`/api/users/${priyaId}/follow`, { method: 'DELETE', cookie: oliviaCookie });
  assert.equal(unfollow.res.status, 200);
  assert.equal(unfollow.data.following, false);
  assert.equal(unfollow.data.followersCount, 0);
  const unfollow2 = await apiReq(`/api/users/${priyaId}/follow`, { method: 'DELETE', cookie: oliviaCookie });
  assert.equal(unfollow2.res.status, 200);
  assert.equal(unfollow2.data.followersCount, 0);

  priyaWs.close();
});

test('follower/following lists are accurate and viewer-aware', async () => {
  const rachelSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'rachel', displayName: 'Rachel', email: 'rachel@example.com', password: 'Password123!' }
  });
  const rachelCookie = rachelSignup.cookie;
  const rachelId = rachelSignup.data.user.id;

  const sammySignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'sammy', displayName: 'Sammy', email: 'sammy@example.com', password: 'Password123!' }
  });
  const sammyId = sammySignup.data.user.id;

  const tinaSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'tina', displayName: 'Tina', email: 'tina@example.com', password: 'Password123!' }
  });
  const tinaId = tinaSignup.data.user.id;

  // Rachel → Sammy, Rachel → Tina, Tina → Rachel (mutual with Tina)
  await apiReq(`/api/users/${sammyId}/follow`, { method: 'POST', cookie: rachelCookie });
  await apiReq(`/api/users/${tinaId}/follow`, { method: 'POST', cookie: rachelCookie });
  const tinaCookie = (await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: 'tina', password: 'Password123!' }
  })).cookie;
  const tinaFollowsRachel = await apiReq(`/api/users/${rachelId}/follow`, {
    method: 'POST',
    cookie: tinaCookie
  });
  assert.equal(tinaFollowsRachel.data.following, true);

  // Rachel's following list has both, newest first
  const rachelFollowing = await apiReq(`/api/users/${rachelId}/following`, { cookie: rachelCookie });
  assert.equal(rachelFollowing.data.count, 2);
  const followingNames = rachelFollowing.data.users.map((u) => u.username);
  assert.deepEqual(followingNames.sort(), ['sammy', 'tina']);
  assert.ok(rachelFollowing.data.users.every((u) => u.isFollowing === true), 'Rachel follows everyone in her own list');

  // Sammy's follower list: just Rachel — flags are viewer-aware
  const sammyFollowers = await apiReq(`/api/users/${sammyId}/followers`, { cookie: rachelCookie });
  assert.equal(sammyFollowers.data.count, 1);
  assert.equal(sammyFollowers.data.users[0].username, 'rachel');
  // You never follow yourself, so your own entry reads false for you
  assert.equal(sammyFollowers.data.users[0].isFollowing, false, 'self entry is never following');

  // Same row seen by Tina (who follows Rachel) reads true
  const sammyFollowersAsTina = await apiReq(`/api/users/${sammyId}/followers`, { cookie: tinaCookie });
  assert.equal(sammyFollowersAsTina.data.users[0].isFollowing, true, 'Tina follows Rachel');

  const sammyCookie2 = (await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: 'sammy', password: 'Password123!' }
  })).cookie;
  const sammyFollowersAsSammy = await apiReq(`/api/users/${sammyId}/followers`, { cookie: sammyCookie2 });
  assert.equal(sammyFollowersAsSammy.data.users[0].isFollowing, false, 'Sammy does not follow Rachel');

  // Sammy follows nobody
  const sammyFollowing = await apiReq(`/api/users/${sammyId}/following`, { cookie: rachelCookie });
  assert.equal(sammyFollowing.data.count, 0);

  // Rachel's followers: just Tina
  const rachelFollowers = await apiReq(`/api/users/${rachelId}/followers`, { cookie: rachelCookie });
  assert.equal(rachelFollowers.data.count, 1);
  assert.equal(rachelFollowers.data.users[0].username, 'tina');

  // Unknown user lists 404
  const ghostList = await apiReq('/api/users/00000000-0000-0000-0000-000000000000/followers', {
    cookie: rachelCookie
  });
  assert.equal(ghostList.res.status, 404);
});

test('private accounts: follow requests must be accepted or declined', async () => {
  const veraSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'vera', displayName: 'Vera', email: 'vera@example.com', password: 'Password123!' }
  });
  const veraCookie = veraSignup.cookie;
  const veraId = veraSignup.data.user.id;

  const waltSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'walt', displayName: 'Walt', email: 'walt@example.com', password: 'Password123!' }
  });
  const waltCookie = waltSignup.cookie;
  const waltId = waltSignup.data.user.id;

  const yuriSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'yuri', displayName: 'Yuri', email: 'yuri@example.com', password: 'Password123!' }
  });
  const yuriCookie = yuriSignup.cookie;
  const yuriId = yuriSignup.data.user.id;

  // Vera flips her account to private (partial PATCH must not clobber name/bio)
  const priv = await apiReq('/api/profile', {
    method: 'PATCH',
    cookie: veraCookie,
    body: { isPrivate: true }
  });
  assert.equal(priv.res.status, 200);
  assert.equal(priv.data.user.isPrivate, true);
  assert.equal(priv.data.user.displayName, 'Vera', 'other profile fields untouched');

  // Walt listens for the accept notification
  const waltEvents = [];
  const waltWs = new WebSocket(wsUrl, { headers: { Cookie: waltCookie } });
  await new Promise((r) => waltWs.on('open', r));
  waltWs.on('message', (raw) => waltEvents.push(JSON.parse(raw.toString('utf8'))));
  await new Promise((r) => setTimeout(r, 50));

  // Following a private account creates a REQUEST, not a follow
  const req1 = await apiReq(`/api/users/${veraId}/follow`, { method: 'POST', cookie: waltCookie });
  assert.equal(req1.res.status, 200);
  assert.equal(req1.data.state, 'requested');
  assert.equal(req1.data.following, false);
  assert.equal(req1.data.followersCount, 0, 'pending requests do not count as followers');

  // Idempotent: no duplicate rows
  const req2 = await apiReq(`/api/users/${veraId}/follow`, { method: 'POST', cookie: waltCookie });
  assert.equal(req2.data.state, 'requested');
  const waltSocial = await apiReq(`/api/users/${veraId}/social`, { cookie: waltCookie });
  assert.equal(waltSocial.data.isRequested, true);
  assert.equal(waltSocial.data.isFollowing, false);

  // Vera sees the incoming request; others do not
  const veraRequests = await apiReq('/api/follow-requests', { cookie: veraCookie });
  assert.equal(veraRequests.data.users.length, 1);
  assert.equal(veraRequests.data.users[0].username, 'walt');
  const yuriRequests = await apiReq('/api/follow-requests', { cookie: yuriCookie });
  assert.equal(yuriRequests.data.users.length, 0, 'requests are private to the owner');
  const veraOwnSocial = await apiReq(`/api/users/${veraId}/social`, { cookie: veraCookie });
  assert.equal(veraOwnSocial.data.requestsCount, 1);

  // A stranger cannot accept someone else's request
  const badAccept = await apiReq(`/api/follow-requests/${waltId}/accept`, {
    method: 'POST',
    cookie: yuriCookie
  });
  assert.equal(badAccept.res.status, 404);

  // Vera accepts -> counts flip, Walt gets the live confirmation
  const accept = await apiReq(`/api/follow-requests/${waltId}/accept`, {
    method: 'POST',
    cookie: veraCookie
  });
  assert.equal(accept.res.status, 200);
  assert.equal(accept.data.followersCount, 1);
  assert.equal(accept.data.requestsCount, 0);
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(
    waltEvents.some((e) => e.type === 'follow:accepted' && e.by?.id === veraId),
    'requester receives follow:accepted'
  );
  const waltAfter = await apiReq(`/api/users/${veraId}/social`, { cookie: waltCookie });
  assert.equal(waltAfter.data.isFollowing, true, 'accepted follow counts');
  const veraRequests2 = await apiReq('/api/follow-requests', { cookie: veraCookie });
  assert.equal(veraRequests2.data.users.length, 0);

  // Decline: Yuri requests, Vera declines — nothing counts, re-request allowed
  await apiReq(`/api/users/${veraId}/follow`, { method: 'POST', cookie: yuriCookie });
  const decline = await apiReq(`/api/follow-requests/${yuriId}/decline`, {
    method: 'POST',
    cookie: veraCookie
  });
  assert.equal(decline.res.status, 200);
  const yuriSocial = await apiReq(`/api/users/${veraId}/social`, { cookie: yuriCookie });
  assert.equal(yuriSocial.data.isRequested, false, 'declined request cleared');
  assert.equal(yuriSocial.data.isFollowing, false, 'Yuri is not a follower');
  const veraAfterDecline = await apiReq(`/api/users/${veraId}/social`, { cookie: veraCookie });
  assert.equal(veraAfterDecline.data.followersCount, 1, 'only Walt remains');

  // Declined user can request again, then cancel
  const reReq = await apiReq(`/api/users/${veraId}/follow`, { method: 'POST', cookie: yuriCookie });
  assert.equal(reReq.data.state, 'requested');
  const cancel = await apiReq(`/api/users/${veraId}/follow`, { method: 'DELETE', cookie: yuriCookie });
  assert.equal(cancel.data.state, 'none');

  // Public accounts still follow instantly (Vera follows Walt — Walt is public)
  const instant = await apiReq(`/api/users/${waltId}/follow`, { method: 'POST', cookie: veraCookie });
  assert.equal(instant.data.state, 'following');
  assert.equal(instant.data.following, true);

  waltWs.close();
});

test('privacy toggles: read receipts suppression and hidden presence', async () => {
  const ritaSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'rita', displayName: 'Rita', email: 'rita@example.com', password: 'Password123!' }
  });
  const ritaCookie = ritaSignup.cookie;

  const noahSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'noah', displayName: 'Noah', email: 'noah@example.com', password: 'Password123!' }
  });
  const noahCookie = noahSignup.cookie;
  const noahId = noahSignup.data.user.id;

  const piaSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'pia', displayName: 'Pia', email: 'pia@example.com', password: 'Password123!' }
  });
  const piaCookie = piaSignup.cookie;
  const piaId = piaSignup.data.user.id;

  // Rita <-> Noah DM
  const dm = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: ritaCookie,
    body: { userId: noahId }
  });
  const convId = dm.data.conversation.id;
  await apiReq(`/api/conversations/${convId}/accept`, { method: 'POST', cookie: noahCookie });

  // Noah watches for read receipts
  const noahEvents = [];
  const noahWs = new WebSocket(wsUrl, { headers: { Cookie: noahCookie } });
  await new Promise((r) => noahWs.on('open', r));
  noahWs.on('message', (raw) => noahEvents.push(JSON.parse(raw.toString('utf8'))));
  await new Promise((r) => setTimeout(r, 50));

  // Control: receipts ON -> read event fires and readAt is visible to Noah
  await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: noahCookie,
    body: { type: 'text', body: 'msg one' }
  });
  await apiReq(`/api/conversations/${convId}/read`, { method: 'POST', cookie: ritaCookie });
  await new Promise((r) => setTimeout(r, 80));
  const readsBefore = noahEvents.filter((e) => e.type === 'message:read').length;
  assert.equal(readsBefore, 1, 'receipts-on read is broadcast');
  const noahView1 = await apiReq(`/api/conversations/${convId}/messages`, { cookie: noahCookie });
  const m1 = noahView1.data.messages.find((m) => m.body === 'msg one');
  assert.ok(m1.readAt, 'readAt visible while receipts are on');

  // Rita turns receipts off
  const off = await apiReq('/api/profile', {
    method: 'PATCH',
    cookie: ritaCookie,
    body: { readReceipts: false }
  });
  assert.equal(off.data.user.readReceipts, false);

  // Receipts OFF -> read is stored (unread badge works) but never broadcast,
  // and Noah's fetch never reveals readAt — not even for the earlier message.
  await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: noahCookie,
    body: { type: 'text', body: 'msg two' }
  });
  await apiReq(`/api/conversations/${convId}/read`, { method: 'POST', cookie: ritaCookie });
  await new Promise((r) => setTimeout(r, 80));
  const readsAfter = noahEvents.filter((e) => e.type === 'message:read').length;
  assert.equal(readsAfter, 1, 'no new read event once receipts are off');
  const noahView2 = await apiReq(`/api/conversations/${convId}/messages`, { cookie: noahCookie });
  assert.ok(noahView2.data.messages.every((m) => !m.readAt), 'readAt hidden from sender');

  // Presence: Pia is online and visible...
  const piaWs = new WebSocket(wsUrl, { headers: { Cookie: piaCookie } });
  await new Promise((r) => piaWs.on('open', r));
  await new Promise((r) => setTimeout(r, 50));
  const searchOn = await apiReq('/api/users?q=pia', { cookie: noahCookie });
  const piaBefore = searchOn.data.users.find((u) => u.id === piaId);
  assert.equal(piaBefore.isOnline, true);

  // ...then hides her presence: offline to everyone, lastSeenAt stripped
  const hide = await apiReq('/api/profile', {
    method: 'PATCH',
    cookie: piaCookie,
    body: { showPresence: false }
  });
  assert.equal(hide.data.user.showPresence, false);
  const searchOff = await apiReq('/api/users?q=pia', { cookie: noahCookie });
  const piaAfter = searchOff.data.users.find((u) => u.id === piaId);
  assert.equal(piaAfter.isOnline, false, 'hidden user never reads online');
  assert.equal(piaAfter.lastSeenAt, null, 'last seen stripped from payloads');
  assert.equal(piaAfter.showPresence, false);

  // A normal online user still reads as online (control)
  const searchNoah = await apiReq('/api/users?q=noah', { cookie: ritaCookie });
  const noahRow = searchNoah.data.users.find((u) => u.id === noahId);
  assert.equal(noahRow.isOnline, true, 'other users unaffected');

  piaWs.close();
  noahWs.close();
});

test('forward messages to another chat with media copy and guards', async () => {
  const fionaSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'fiona', displayName: 'Fiona', email: 'fiona@example.com', password: 'Password123!' }
  });
  const fionaCookie = fionaSignup.cookie;

  const garySignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'gary', displayName: 'Gary', email: 'gary@example.com', password: 'Password123!' }
  });
  const garyCookie = garySignup.cookie;
  const garyId = garySignup.data.user.id;

  const hanaSignup = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'hana', displayName: 'Hana', email: 'hana@example.com', password: 'Password123!' }
  });
  const hanaCookie = hanaSignup.cookie;
  const hanaId = hanaSignup.data.user.id;

  // Source: Fiona <-> Gary. Target: Fiona <-> Hana.
  const src = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: fionaCookie,
    body: { userId: garyId }
  });
  const srcId = src.data.conversation.id;
  await apiReq(`/api/conversations/${srcId}/messages`, {
    method: 'POST',
    cookie: fionaCookie,
    body: { type: 'text', body: 'forward this text' }
  });
  await apiReq(`/api/conversations/${srcId}/accept`, { method: 'POST', cookie: garyCookie });

  const dst = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: fionaCookie,
    body: { userId: hanaId }
  });
  const dstId = dst.data.conversation.id;
  await apiReq(`/api/conversations/${dstId}/messages`, {
    method: 'POST',
    cookie: fionaCookie,
    body: { type: 'text', body: 'seed' }
  });
  await apiReq(`/api/conversations/${dstId}/accept`, { method: 'POST', cookie: hanaCookie });

  // Hana listens in the target chat
  const hanaEvents = [];
  const hanaWs = new WebSocket(wsUrl, { headers: { Cookie: hanaCookie } });
  await new Promise((r) => hanaWs.on('open', r));
  hanaWs.on('message', (raw) => hanaEvents.push(JSON.parse(raw.toString('utf8'))));
  await new Promise((r) => setTimeout(r, 50));

  const srcMsgs = await apiReq(`/api/conversations/${srcId}/messages`, { cookie: fionaCookie });
  const original = srcMsgs.data.messages.find((m) => m.body === 'forward this text');

  // A non-participant of the source cannot forward it
  const hanaViewSrc = await apiReq(`/api/conversations/${srcId}/messages`, { cookie: hanaCookie });
  assert.equal(hanaViewSrc.res.status, 403, 'source is participant-gated');

  // Forward text into Fiona <-> Hana
  const fwd = await apiReq(`/api/messages/${original.id}/forward`, {
    method: 'POST',
    cookie: fionaCookie,
    body: { conversationId: dstId }
  });
  assert.equal(fwd.res.status, 201);
  assert.equal(fwd.data.message.body, 'forward this text');
  assert.equal(fwd.data.message.senderId, fionaSignup.data.user.id);
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(
    hanaEvents.some((e) => e.type === 'message:new' && e.message?.body === 'forward this text'),
    'target chat members receive the forwarded message'
  );
  const dstMsgs = await apiReq(`/api/conversations/${dstId}/messages`, { cookie: hanaCookie });
  assert.ok(dstMsgs.data.messages.some((m) => m.body === 'forward this text'));

  // Media forward copies the media row into the target conversation
  const imgForm = new FormData();
  imgForm.append('type', 'image');
  imgForm.append('file', new Blob([makeMinimalPngBuffer()], { type: 'image/png' }), 'shot.png');
  const imgRes = await apiReq(`/api/conversations/${srcId}/messages`, {
    method: 'POST',
    cookie: fionaCookie,
    body: imgForm
  });
  assert.equal(imgRes.res.status, 201);
  const srcImgId = imgRes.data.message.id;
  const fwdImg = await apiReq(`/api/messages/${srcImgId}/forward`, {
    method: 'POST',
    cookie: fionaCookie,
    body: { conversationId: dstId }
  });
  assert.equal(fwdImg.res.status, 201);
  assert.ok(fwdImg.data.message.media, 'forwarded media attached');
  const mediaGet = await apiReq(fwdImg.data.message.media.url, { cookie: hanaCookie });
  assert.equal(mediaGet.res.status, 200, 'target member can fetch the copied media');

  // Vanish messages refuse to forward
  await apiReq(`/api/conversations/${srcId}/vanish`, {
    method: 'POST',
    cookie: fionaCookie,
    body: { enabled: true }
  });
  const vanishMsg = await apiReq(`/api/conversations/${srcId}/messages`, {
    method: 'POST',
    cookie: fionaCookie,
    body: { type: 'text', body: 'poof' }
  });
  const vanishFwd = await apiReq(`/api/messages/${vanishMsg.data.message.id}/forward`, {
    method: 'POST',
    cookie: fionaCookie,
    body: { conversationId: dstId }
  });
  assert.equal(vanishFwd.res.status, 400);
  await apiReq(`/api/conversations/${srcId}/vanish`, {
    method: 'POST',
    cookie: fionaCookie,
    body: { enabled: false }
  });

  // Forwarding into a pending request you received is refused.
  // (Fresh pair — Hana <-> Gary has no conversation yet.)
  const pending = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: hanaCookie,
    body: { userId: garyId }
  });
  const pendingId = pending.data.conversation.id;
  assert.notEqual(pendingId, dstId, 'must be a brand-new pending conversation');
  await apiReq(`/api/conversations/${pendingId}/messages`, {
    method: 'POST',
    cookie: hanaCookie,
    body: { type: 'text', body: 'hi gary' }
  });
  // Gary is the recipient of this pending request -> cannot push forwards in
  const intoPending = await apiReq(`/api/messages/${original.id}/forward`, {
    method: 'POST',
    cookie: garyCookie,
    body: { conversationId: pendingId }
  });
  assert.equal(intoPending.res.status, 400);

  // Unsent messages cannot be forwarded
  await apiReq(`/api/messages/${original.id}`, { method: 'DELETE', cookie: fionaCookie });
  const fwdDeleted = await apiReq(`/api/messages/${original.id}/forward`, {
    method: 'POST',
    cookie: fionaCookie,
    body: { conversationId: dstId }
  });
  assert.equal(fwdDeleted.res.status, 404);

  hanaWs.close();
});

test('email OTP verification: account only created after the emailed code', async () => {
  const net = require('node:net');

  // ---- Minimal SMTP server that records every delivered message ----
  const mails = [];
  const smtpServer = net.createServer((socket) => {
    let buffer = '';
    let dataMode = false;
    let dataBuf = '';
    socket.write('220 test.local ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        if (dataMode) {
          const endIdx = buffer.indexOf('\r\n.\r\n');
          if (endIdx === -1) {
            dataBuf += buffer;
            buffer = '';
            break;
          }
          dataBuf += buffer.slice(0, endIdx);
          buffer = buffer.slice(endIdx + 5);
          dataMode = false;
          mails.push(dataBuf);
          dataBuf = '';
          socket.write('250 OK\r\n');
          continue;
        }
        const lineEnd = buffer.indexOf('\r\n');
        if (lineEnd === -1) break;
        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO')) {
          socket.write('250-test.local\r\n250-8BITMIME\r\n250 OK\r\n');
        } else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO')) {
          socket.write('250 OK\r\n');
        } else if (upper === 'DATA') {
          dataMode = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 Bye\r\n');
          socket.end();
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });
    socket.on('error', () => {});
  });
  await new Promise((resolve) => smtpServer.listen(0, '127.0.0.1', resolve));
  const smtpPort = smtpServer.address().port;

  const otpTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'instadm-otp-'));
  const otpApp = await createApp({
    dbPath: path.join(otpTmp, 'otp.db'),
    uploadDir: path.join(otpTmp, 'uploads'),
    secretFilePath: path.join(otpTmp, '.secret'),
    databaseUrl: '',
    disableRateLimit: true,
    pushLib: pushLibStub,
    smtp: { host: '127.0.0.1', port: smtpPort, secure: false, from: 'PulsedM <no-reply@test.local>' },
    otpCooldownMs: 1200 // short cooldown so resend is testable quickly
  });
  await new Promise((resolve) => otpApp.server.listen(0, '127.0.0.1', resolve));
  const otpBase = `http://127.0.0.1:${otpApp.server.address().port}`;

  async function otpReq(urlPath, { method = 'GET', cookie = '', body = null } = {}) {
    const hdrs = {};
    if (cookie) hdrs.Cookie = cookie;
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) hdrs['X-Requested-With'] = 'XMLHttpRequest';
    let payload = body;
    if (body && typeof body === 'object') {
      hdrs['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${otpBase}${urlPath}`, { method, headers: hdrs, body: payload });
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('application/json') ? await res.json() : await res.arrayBuffer();
    return { res, data, cookie: extractCookie(res) };
  }

  const latestCode = () => {
    const m = String(mails[mails.length - 1] || '').match(/verification code is: (\d{6})/);
    assert.ok(m, 'OTP email captured');
    return m[1];
  };
  const wrongFor = (code) => (code === '000000' ? '111111' : '000000');

  try {
    // 1. Signup holds the account back until the code is confirmed.
    const signup = await otpReq('/api/auth/signup', {
      method: 'POST',
      body: { username: 'otptest', displayName: 'OTP Tester', email: 'otp@example.com', password: 'Password123!' }
    });
    assert.equal(signup.res.status, 201);
    assert.equal(signup.data.verificationRequired, true);
    assert.ok(signup.data.pendingId, 'pendingId returned');
    assert.equal(signup.cookie, null, 'no session before verification');
    assert.equal(mails.length, 1, 'verification email sent');

    // The account does not exist yet -> login must fail.
    const earlyLogin = await otpReq('/api/auth/login', {
      method: 'POST',
      body: { identifier: 'otptest', password: 'Password123!' }
    });
    assert.equal(earlyLogin.res.status, 401);

    // 2. Wrong codes are rejected with an attempts-left hint.
    const firstCode = latestCode();
    const wrong1 = await otpReq('/api/auth/verify-otp', {
      method: 'POST',
      body: { pendingId: signup.data.pendingId, code: wrongFor(firstCode) }
    });
    assert.equal(wrong1.res.status, 400);
    assert.match(wrong1.data.error, /4 attempts left/);

    // 3. Resend respects the cooldown, then issues a fresh code.
    const earlyResend = await otpReq('/api/auth/resend-otp', {
      method: 'POST',
      body: { email: 'otp@example.com' }
    });
    assert.equal(earlyResend.res.status, 429);
    await new Promise((r) => setTimeout(r, 1300));
    const resend = await otpReq('/api/auth/resend-otp', {
      method: 'POST',
      body: { email: 'otp@example.com' }
    });
    assert.equal(resend.res.status, 200);
    assert.equal(mails.length, 2, 'second email sent');
    const newCode = latestCode();

    // 4. Five wrong attempts lock the pending signup.
    for (let i = 0; i < 5; i++) {
      const wrong = await otpReq('/api/auth/verify-otp', {
        method: 'POST',
        body: { pendingId: signup.data.pendingId, code: wrongFor(newCode) }
      });
      assert.equal(wrong.res.status, 400);
    }
    const locked = await otpReq('/api/auth/verify-otp', {
      method: 'POST',
      body: { pendingId: signup.data.pendingId, code: newCode }
    });
    assert.equal(locked.res.status, 400);
    assert.match(locked.data.error, /sign up again/);

    // 5. Signing up again replaces the dead pending signup.
    const retry = await otpReq('/api/auth/signup', {
      method: 'POST',
      body: { username: 'otptest', displayName: 'OTP Tester', email: 'otp@example.com', password: 'Password123!' }
    });
    assert.equal(retry.res.status, 201);
    assert.equal(retry.data.verificationRequired, true);
    assert.notEqual(retry.data.pendingId, signup.data.pendingId, 'fresh pendingId on retry');
    assert.equal(mails.length, 3, 'third email sent');

    // 6. Correct code creates the account and logs the user in.
    const finalCode = latestCode();
    const ok = await otpReq('/api/auth/verify-otp', {
      method: 'POST',
      body: { pendingId: retry.data.pendingId, code: finalCode }
    });
    assert.equal(ok.res.status, 201);
    assert.equal(ok.data.user.username, 'otptest');
    assert.ok(ok.cookie, 'session issued on verification');
    const me = await otpReq('/api/auth/me', { cookie: ok.cookie });
    assert.equal(me.data.user.username, 'otptest');

    // Password login works now that the account exists.
    const login = await otpReq('/api/auth/login', {
      method: 'POST',
      body: { identifier: 'otptest', password: 'Password123!' }
    });
    assert.equal(login.res.status, 200);

    // Same email cannot register twice.
    const dup = await otpReq('/api/auth/signup', {
      method: 'POST',
      body: { username: 'othername', displayName: 'Other', email: 'otp@example.com', password: 'Password123!' }
    });
    assert.equal(dup.res.status, 409);

    // 7. Expired codes are rejected (separate short-TTL app instance).
    const expTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'instadm-otp-exp-'));
    const expApp = await createApp({
      dbPath: path.join(expTmp, 'otp.db'),
      uploadDir: path.join(expTmp, 'uploads'),
      secretFilePath: path.join(expTmp, '.secret'),
      databaseUrl: '',
      disableRateLimit: true,
      pushLib: pushLibStub,
      smtp: { host: '127.0.0.1', port: smtpPort, secure: false, from: 'PulsedM <no-reply@test.local>' },
      otpTtlMs: 150
    });
    await new Promise((resolve) => expApp.server.listen(0, '127.0.0.1', resolve));
    const expBase = `http://127.0.0.1:${expApp.server.address().port}`;
    try {
      const expSignupRes = await fetch(`${expBase}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({ username: 'expuser', displayName: 'Exp User', email: 'exp@example.com', password: 'Password123!' })
      });
      const expSignup = await expSignupRes.json();
      assert.equal(expSignupRes.status, 201);
      const expCode = latestCode();
      await new Promise((r) => setTimeout(r, 250));
      const expVerifyRes = await fetch(`${expBase}/api/auth/verify-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({ pendingId: expSignup.pendingId, code: expCode })
      });
      const expVerify = await expVerifyRes.json();
      assert.equal(expVerifyRes.status, 400);
      assert.match(expVerify.error, /expired/i);
    } finally {
      await expApp.close();
      fs.rmSync(expTmp, { recursive: true, force: true });
    }

    // 8. Main server (no SMTP) keeps instant signup — verification stays opt-in.
    const control = await apiReq('/api/auth/signup', {
      method: 'POST',
      body: { username: 'noSmtpUser', displayName: 'No SMTP', email: 'nosmtp@example.com', password: 'Password123!' }
    });
    assert.equal(control.res.status, 201);
    assert.ok(!control.data.verificationRequired, 'no OTP when SMTP is not configured');
    assert.ok(control.cookie, 'instant session without SMTP');
  } finally {
    await otpApp.close();
    smtpServer.close();
    fs.rmSync(otpTmp, { recursive: true, force: true });
  }
});

test('privacy flags ride along every user payload; accent color is allowlisted', async () => {
  // Fresh account.
  const s = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'privuser', displayName: 'Priv User', email: 'priv@example.com', password: 'Password123!' }
  });
  assert.equal(s.res.status, 201);

  // Login payload carries the privacy flags with their defaults.
  const l1 = await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: 'priv@example.com', password: 'Password123!' }
  });
  assert.equal(l1.res.status, 200);
  assert.equal(l1.data.user.isPrivate, false, 'login payload has isPrivate');
  assert.equal(l1.data.user.readReceipts, true, 'login payload has readReceipts');
  assert.equal(l1.data.user.showPresence, true, 'login payload has showPresence');

  // Flip the flags via PATCH.
  const p = await apiReq('/api/profile', {
    method: 'PATCH',
    cookie: l1.cookie,
    body: { isPrivate: true, readReceipts: false }
  });
  assert.equal(p.res.status, 200);
  assert.equal(p.data.user.isPrivate, true);
  assert.equal(p.data.user.readReceipts, false);

  // Regression (the disappearing-tick bug): a fresh LOGIN must still see them.
  const l2 = await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: 'priv@example.com', password: 'Password123!' }
  });
  assert.equal(l2.data.user.isPrivate, true, 'login keeps isPrivate after PATCH');
  assert.equal(l2.data.user.readReceipts, false, 'login keeps readReceipts after PATCH');

  // Avatar upload responses must carry them too (other wipe path).
  const avForm = new FormData();
  avForm.append('avatar', new Blob([makeMinimalPngBuffer()], { type: 'image/png' }), 'me.png');
  const av = await apiReq('/api/profile/avatar', {
    method: 'POST',
    cookie: l2.cookie,
    body: avForm
  });
  assert.equal(av.res.status, 200);
  assert.equal(av.data.user.isPrivate, true, 'avatar payload keeps isPrivate');
  assert.equal(av.data.user.readReceipts, false, 'avatar payload keeps readReceipts');

  // /me keeps them as well.
  const me = await apiReq('/api/auth/me', { cookie: l2.cookie });
  assert.equal(me.data.user.isPrivate, true);
  assert.equal(me.data.user.readReceipts, false);

  // Accent color: anything outside the gradient allowlist is rejected.
  const badColor = await apiReq('/api/profile', {
    method: 'PATCH',
    cookie: l2.cookie,
    body: { avatarColor: 'rainbow-clown' }
  });
  assert.equal(badColor.res.status, 400);

  const validColor = 'linear-gradient(135deg, #00c6ff, #0072ff)';
  const goodColor = await apiReq('/api/profile', {
    method: 'PATCH',
    cookie: l2.cookie,
    body: { avatarColor: validColor }
  });
  assert.equal(goodColor.res.status, 200);
  assert.equal(goodColor.data.user.avatarColor, validColor);

  // Accent persists across sessions too.
  const l3 = await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: 'priv@example.com', password: 'Password123!' }
  });
  assert.equal(l3.data.user.avatarColor, validColor, 'accent persists through login');
});

test('linkify: URLs become safe clickable parts; non-http schemes never match', async () => {
  // The splitter is a pure ESM module shared by the client renderer.
  const { splitLinks, normalizeHref } = await import(
    new URL('../public/js/linkify.mjs', `file://${__filename}`).href
  );

  // Plain text stays a single text part.
  const plain = splitLinks('hello there');
  assert.deepEqual(plain, [{ type: 'text', value: 'hello there' }]);

  // Mid-sentence https link splits into text / url / text.
  const mid = splitLinks('chalo https://example.com/path dekho');
  assert.deepEqual(mid.map((p) => p.type), ['text', 'url', 'text']);
  assert.equal(mid[1].value, 'https://example.com/path');
  assert.equal(mid[1].href, 'https://example.com/path');

  // Bare www link gets an https href.
  const www = splitLinks('visit www.example.com now');
  assert.equal(www[1].type, 'url');
  assert.equal(www[1].href, 'https://www.example.com');

  // Trailing sentence punctuation is not part of the URL.
  const punct = splitLinks('see https://example.com.');
  assert.equal(punct[0].value, 'see ');
  assert.equal(punct[1].value, 'https://example.com');
  assert.equal(punct[2].value, '.');

  // Dangerous schemes can never become links (no http/www prefix).
  for (const evil of [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'JAVASCRIPT:alert(1)'
  ]) {
    const parts = splitLinks(evil);
    assert.ok(
      parts.every((p) => p.type === 'text'),
      `unsafe scheme stays text: ${evil}`
    );
  }

  // Truncated prefixes stay plain text too.
  assert.deepEqual(splitLinks('https://'), [{ type: 'text', value: 'https://' }]);
  assert.deepEqual(splitLinks('www.'), [{ type: 'text', value: 'www.' }]);

  // normalizeHref only ever produces http(s).
  assert.equal(normalizeHref('www.a.com'), 'https://www.a.com');
  assert.equal(normalizeHref('http://a.com'), 'http://a.com');

  // The module itself is served with a JavaScript content type (browsers
  // refuse to execute modules with the wrong MIME).
  const served = await apiReq('/js/linkify.mjs');
  assert.equal(served.res.status, 200);
  const ct = served.res.headers.get('content-type') || '';
  assert.ok(/javascript|ecmascript/.test(ct), `JS content-type, got: ${ct}`);
});

test('edit message: author-only, 15-minute window, edited flag broadcast', async () => {
  // Two fresh participants.
  const a = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'editor_a', displayName: 'Editor A', email: 'editora@example.com', password: 'Password123!' }
  });
  const b = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'editor_b', displayName: 'Editor B', email: 'editorb@example.com', password: 'Password123!' }
  });
  assert.equal(a.res.status, 201);
  assert.equal(b.res.status, 201);

  const dm = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: a.cookie,
    body: { userId: b.data.user.id }
  });
  const convId = dm.data.conversation.id;

  const sent = await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: a.cookie,
    body: { type: 'text', body: 'original text' }
  });
  assert.equal(sent.res.status, 201);
  const msgId = sent.data.message.id;

  // Bob listens for the edit broadcast.
  const bobEvents = [];
  const bobWs = new WebSocket(wsUrl, { headers: { Cookie: b.cookie } });
  await new Promise((r) => bobWs.on('open', r));
  bobWs.on('message', (raw) => bobEvents.push(JSON.parse(raw.toString('utf8'))));
  await new Promise((r) => setTimeout(r, 50));

  // Author edits successfully.
  const edited = await apiReq(`/api/messages/${msgId}`, {
    method: 'PATCH',
    cookie: a.cookie,
    body: { body: 'original text (fixed typo)' }
  });
  assert.equal(edited.res.status, 200);
  assert.equal(edited.data.message.body, 'original text (fixed typo)');
  assert.ok(edited.data.message.editedAt, 'editedAt set');

  // The peer receives message:edited in real time.
  await new Promise((r) => setTimeout(r, 150));
  const editEvent = bobEvents.find((e) => e.type === 'message:edited');
  assert.ok(editEvent, 'peer got message:edited');
  assert.equal(editEvent.message.body, 'original text (fixed typo)');

  // Persisted for everyone on refetch.
  const after = await apiReq(`/api/conversations/${convId}/messages`, { cookie: b.cookie });
  const shown = after.data.messages.find((m) => m.id === msgId);
  assert.equal(shown.body, 'original text (fixed typo)');
  assert.ok(shown.editedAt, 'editedAt visible to peer');

  // The other participant cannot edit someone else's message.
  const notMine = await apiReq(`/api/messages/${msgId}`, {
    method: 'PATCH',
    cookie: b.cookie,
    body: { body: 'hijacked' }
  });
  assert.equal(notMine.res.status, 403);

  // Empty and oversized bodies are rejected.
  const empty = await apiReq(`/api/messages/${msgId}`, {
    method: 'PATCH',
    cookie: a.cookie,
    body: { body: '   ' }
  });
  assert.equal(empty.res.status, 400);
  const huge = await apiReq(`/api/messages/${msgId}`, {
    method: 'PATCH',
    cookie: a.cookie,
    body: { body: 'x'.repeat(2001) }
  });
  assert.equal(huge.res.status, 400);

  // Messages older than 15 minutes can no longer be edited.
  await appCtx.db.run(
    'UPDATE messages SET created_at = ? WHERE id = ?',
    Date.now() - 16 * 60 * 1000,
    msgId
  );
  const tooOld = await apiReq(`/api/messages/${msgId}`, {
    method: 'PATCH',
    cookie: a.cookie,
    body: { body: 'late edit' }
  });
  assert.equal(tooOld.res.status, 400);

  // Unsent messages cannot be edited.
  await appCtx.db.run(
    'UPDATE messages SET created_at = ?, is_deleted = 0 WHERE id = ?',
    Date.now(),
    msgId
  );
  const unsent = await apiReq(`/api/messages/${msgId}`, { method: 'DELETE', cookie: a.cookie });
  assert.equal(unsent.res.status, 200);
  const editGone = await apiReq(`/api/messages/${msgId}`, {
    method: 'PATCH',
    cookie: a.cookie,
    body: { body: 'necro' }
  });
  assert.equal(editGone.res.status, 404);

  // Media captions are editable too (within the window).
  const imgForm = new FormData();
  imgForm.append('type', 'image');
  imgForm.append('body', 'old caption');
  imgForm.append('file', new Blob([makeMinimalPngBuffer()], { type: 'image/png' }), 'cap.png');
  const img = await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: a.cookie,
    body: imgForm
  });
  assert.equal(img.res.status, 201);
  const capEdit = await apiReq(`/api/messages/${img.data.message.id}`, {
    method: 'PATCH',
    cookie: a.cookie,
    body: { body: 'new caption' }
  });
  assert.equal(capEdit.res.status, 200);
  assert.equal(capEdit.data.message.body, 'new caption');

  bobWs.close();
});

test('chat folders and scheduled messages (list, cancel, fire, guards)', async () => {
  // ---------- Folders ----------
  const a = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'folder_a', displayName: 'Folder A', email: 'foldera@example.com', password: 'Password123!' }
  });
  const b = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'folder_b', displayName: 'Folder B', email: 'folderb@example.com', password: 'Password123!' }
  });
  const c = await apiReq('/api/auth/signup', {
    method: 'POST',
    body: { username: 'folder_c', displayName: 'Folder C', email: 'folderc@example.com', password: 'Password123!' }
  });

  const dm = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: a.cookie,
    body: { userId: b.data.user.id }
  });
  const convId = dm.data.conversation.id;

  // Stranger DMs start as pending requests; B replies to auto-accept so the
  // conversation appears in BOTH inboxes (needed for the assertions below).
  const accept = await apiReq(`/api/conversations/${convId}/messages`, {
    method: 'POST',
    cookie: b.cookie,
    body: { type: 'text', body: 'hey there' }
  });
  assert.equal(accept.res.status, 201);

  const setFriends = await apiReq(`/api/conversations/${convId}/folder`, {
    method: 'PATCH',
    cookie: a.cookie,
    body: { folder: 'friends' }
  });
  assert.equal(setFriends.res.status, 200);
  assert.equal(setFriends.data.folder, 'friends');

  // Summary exposes folderForMe — only for the owner of that membership row.
  const aList = await apiReq('/api/conversations', { cookie: a.cookie });
  const aConv = aList.data.conversations.find((x) => x.id === convId);
  assert.equal(aConv.folderForMe, 'friends');
  const bList = await apiReq('/api/conversations', { cookie: b.cookie });
  const bConv = bList.data.conversations.find((x) => x.id === convId);
  assert.equal(bConv.folderForMe, null, "peer's folder untouched");

  // Clearing back to null works; unknown folders and strangers are rejected.
  const cleared = await apiReq(`/api/conversations/${convId}/folder`, {
    method: 'PATCH',
    cookie: a.cookie,
    body: { folder: null }
  });
  assert.equal(cleared.data.folder, null);
  const badFolder = await apiReq(`/api/conversations/${convId}/folder`, {
    method: 'PATCH',
    cookie: a.cookie,
    body: { folder: 'hack' }
  });
  assert.equal(badFolder.res.status, 400);
  const stranger = await apiReq(`/api/conversations/${convId}/folder`, {
    method: 'PATCH',
    cookie: c.cookie,
    body: { folder: 'work' }
  });
  assert.equal(stranger.res.status, 403);

  // ---------- Scheduled messages ----------
  const inOneHour = Date.now() + 60 * 60 * 1000;
  const sched = await apiReq(`/api/conversations/${convId}/schedule`, {
    method: 'POST',
    cookie: a.cookie,
    body: { body: 'breakfast at8', scheduledFor: inOneHour }
  });
  assert.equal(sched.res.status, 201);
  assert.ok(sched.data.scheduled.id);

  // Pending schedule is listed for the sender only.
  const aSched = await apiReq(`/api/conversations/${convId}/scheduled`, { cookie: a.cookie });
  assert.equal(aSched.data.items.length, 1);
  const bSched = await apiReq(`/api/conversations/${convId}/scheduled`, { cookie: b.cookie });
  assert.equal(bSched.data.items.length, 0, 'peer cannot see pending schedules');

  // Guards: past time rejected; only the owner can cancel.
  const past = await apiReq(`/api/conversations/${convId}/schedule`, {
    method: 'POST',
    cookie: a.cookie,
    body: { body: 'yesterday', scheduledFor: Date.now() - 1000 }
  });
  assert.equal(past.res.status, 400);
  const cancelByOther = await apiReq(`/api/scheduled/${sched.data.scheduled.id}`, {
    method: 'DELETE',
    cookie: b.cookie
  });
  assert.equal(cancelByOther.res.status, 404);
  const cancel = await apiReq(`/api/scheduled/${sched.data.scheduled.id}`, {
    method: 'DELETE',
    cookie: a.cookie
  });
  assert.equal(cancel.res.status, 200);
  const afterCancel = await apiReq(`/api/conversations/${convId}/scheduled`, { cookie: a.cookie });
  assert.equal(afterCancel.data.items.length, 0);

  // Scheduling into a pending message request is refused.
  const pendingDm = await apiReq('/api/conversations', {
    method: 'POST',
    cookie: c.cookie,
    body: { userId: a.data.user.id }
  });
  const pendingId = pendingDm.data.conversation.id;
  assert.equal(pendingDm.data.conversation.requestState, 1);
  const intoPending = await apiReq(`/api/conversations/${pendingId}/schedule`, {
    method: 'POST',
    cookie: c.cookie,
    body: { body: 'sneaky', scheduledFor: Date.now() + 60000 }
  });
  assert.equal(intoPending.res.status, 400);

  // ---------- Delivery: a due schedule fires into a real message ----------
  const bobEvents = [];
  const bobWs = new WebSocket(wsUrl, { headers: { Cookie: b.cookie } });
  await new Promise((r) => bobWs.on('open', r));
  bobWs.on('message', (raw) => bobEvents.push(JSON.parse(raw.toString('utf8'))));
  const aliceEvents = [];
  const aliceWs = new WebSocket(wsUrl, { headers: { Cookie: a.cookie } });
  await new Promise((r) => aliceWs.on('open', r));
  aliceWs.on('message', (raw) => aliceEvents.push(JSON.parse(raw.toString('utf8'))));
  await new Promise((r) => setTimeout(r, 50));

  const fire = await apiReq(`/api/conversations/${convId}/schedule`, {
    method: 'POST',
    cookie: a.cookie,
    body: { body: 'coming in hot', scheduledFor: Date.now() + 250 }
  });
  assert.equal(fire.res.status, 201);

  // Scheduler (150ms interval) should deliver it shortly.
  let delivered = null;
  for (let i = 0; i < 40 && !delivered; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    const msgs = await apiReq(`/api/conversations/${convId}/messages`, { cookie: b.cookie });
    delivered = msgs.data.messages.find((m) => m.body === 'coming in hot');
  }
  assert.ok(delivered, 'scheduled message delivered');
  assert.equal(delivered.senderId, a.data.user.id);

  await new Promise((r) => setTimeout(r, 200));
  const gotNew = bobEvents.find((e) => e.type === 'message:new' && e.message?.body === 'coming in hot');
  assert.ok(gotNew, 'peer received message:new for the scheduled message');
  const gotSent = aliceEvents.find((e) => e.type === 'scheduled:sent');
  assert.ok(gotSent, 'sender received scheduled:sent cleanup');

  const schedAfter = await apiReq(`/api/conversations/${convId}/scheduled`, { cookie: a.cookie });
  assert.equal(schedAfter.data.items.length, 0, 'fired schedule removed from the queue');

  bobWs.close();
  aliceWs.close();
});
