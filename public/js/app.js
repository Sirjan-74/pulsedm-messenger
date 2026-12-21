import { api } from './api.js';
import { splitLinks } from './linkify.mjs';
import { VoiceRecorder, createVoicePlayerEl, formatDuration } from './audio.js';
import { CallManager } from './call.js';

const REACTIONS = ['❤️', '😂', '😮', '😢', '🙏', '👍', '🔥', '👏'];
const QUICK_EMOJIS = ['❤️', '😂', '🔥', '😍', '🙌', '😭', '😎', '👍', '🎉', '✨', '💯', '🙏', '🥳', '🤯', '🤩', '🫶', '🎵', '📸'];

const state = {
  user: null,
  notes: [],
  conversations: [],
  archived: [],
  archivedCount: 0,
  archivedUnread: 0,
  inboxView: 'main', // 'main' | 'archived'
  followListTab: 'followers', // 'followers' | 'following' | 'requests'
  followDrawerUserId: null,
  followDrawerState: null,
  forwardMsg: null,
  requests: [],
  inboxTab: 'chats', // 'chats' | 'requests'
  folderTab: 'all', // 'all' | 'friends' | 'work' | 'muted'
  editingMsg: null,
  scheduledByConv: new Map(),
  activeConvId: null,
  messagesByConv: new Map(),
  replyTo: null,
  stagedMedia: null, // { type: 'image'|'audio'|'file', file, previewUrl }
  newChatMode: 'dm', // 'dm' | 'group'
  selectedGroupMembers: new Set(),
  ws: null,
  wsReconnectDelay: 1000,
  typingTimer: null,
  peerTyping: new Map(), // convId -> boolean
  recorder: null,
  recInterval: null,
  recBars: [],
  infoDrawerOpen: false,
  // Split notification toggles (migrates the old single 'instadm_notif' key)
  soundEnabled: localStorage.getItem('instadm_sound') !== null
    ? localStorage.getItem('instadm_sound') === 'on'
    : localStorage.getItem('instadm_notif') !== 'off',
  desktopEnabled: localStorage.getItem('instadm_desktop') !== 'off',
  theme: localStorage.getItem('instadm_theme') || 'dark'
};

const el = (id) => document.getElementById(id);

// --- HELPERS ---

function showToast(msg) {
  const toast = el('toast');
  toast.textContent = msg;
  toast.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toast.classList.add('hidden'), 3200);
}

function initialsOf(name) {
  const parts = (name || '?').trim().split(/\s+/);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return (name || '?').slice(0, 2).toUpperCase();
}

function renderAvatar(container, user, showOnlineDot = false) {
  container.innerHTML = '';
  container.style.background = user.avatarColor || 'linear-gradient(135deg, #6366f1, #d946ef)';
  if (user.avatarUrl) {
    const img = document.createElement('img');
    img.src = user.avatarUrl;
    img.alt = user.displayName;
    container.appendChild(img);
  } else {
    container.textContent = initialsOf(user.displayName || user.username);
  }
  if (showOnlineDot && user.isOnline) {
    const dot = document.createElement('span');
    dot.className = 'online-dot';
    container.appendChild(dot);
  }
}

function relativeTime(ts) {
  if (!ts) return '';
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function formatClock(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatDateDivider(ts) {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86400000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

// Append message text with any URLs turned into safe, clickable <a> nodes.
// Parts are built purely with createElement/createTextNode (never innerHTML),
// so message content can never inject markup.
function appendLinkified(container, text) {
  for (const part of splitLinks(text)) {
    if (part.type === 'url') {
      const a = document.createElement('a');
      a.className = 'msg-link';
      a.href = part.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = part.value;
      // Double-clicking a link should open it, not toggle a reaction.
      a.addEventListener('dblclick', (e) => e.stopPropagation());
      container.appendChild(a);
    } else if (part.value) {
      container.appendChild(document.createTextNode(part.value));
    }
  }
}

// ---- Edit message mode ----
function startEditMessage(msg) {
  state.editingMsg = msg;
  el('edit-banner').classList.remove('hidden');
  el('message-input').value = msg.body;
  el('message-input').focus();
  el('message-input').dispatchEvent(new Event('input'));
}

function cancelEditMessage() {
  if (!state.editingMsg) return;
  state.editingMsg = null;
  el('edit-banner').classList.add('hidden');
  el('message-input').value = '';
  el('message-input').dispatchEvent(new Event('input'));
}

// ---- Reply-jump: scroll to the quoted original message ----
function jumpToMessage(messageId) {
  const target = document.querySelector(`[data-msg-id="${messageId}"]`);
  if (!target) {
    showToast('Original message is not loaded in this view.');
    return;
  }
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  target.classList.remove('msg-flash');
  void target.offsetWidth; // restart the animation
  target.classList.add('msg-flash');
  setTimeout(() => target.classList.remove('msg-flash'), 1800);
}

// ---- Scheduled messages (sender-side ghosts) ----
async function fetchScheduled(convId) {
  if (!convId) {
    state.scheduledByConv.set(null, []);
    return;
  }
  try {
    const data = await api.getScheduled(convId);
    state.scheduledByConv.set(convId, data.items || []);
  } catch {
    state.scheduledByConv.set(convId, []);
  }
}

function previewText(msg) {
  if (!msg) return 'Start a conversation';
  if (msg.isDeleted) return 'Message unsent';
  if (msg.type === 'image') return msg.body ? `📷 ${msg.body}` : '📷 Photo';
  if (msg.type === 'audio') return '🎤 Voice message';
  if (msg.type === 'file') return `📎 ${msg.media?.originalName || msg.body || 'Document'}`;
  return msg.body;
}

function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${i === 0 || v >= 10 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

function applyTheme(theme) {
  state.theme = theme;
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('instadm_theme', theme);
}

// --- AUTH UI ---

function showAuthError(msg) {
  const box = el('auth-error');
  if (!msg) {
    box.classList.add('hidden');
    box.textContent = '';
    return;
  }
  box.textContent = msg;
  box.classList.remove('hidden');
}

function switchAuthTab(mode) {
  const isLogin = mode === 'login';
  el('tab-login').classList.toggle('active', isLogin);
  el('tab-signup').classList.toggle('active', !isLogin);
  el('tab-login').setAttribute('aria-selected', String(isLogin));
  el('tab-signup').setAttribute('aria-selected', String(!isLogin));
  el('login-form').classList.toggle('hidden', !isLogin);
  el('signup-form').classList.toggle('hidden', isLogin);
  // Leaving the signup flow abandons any pending email verification.
  el('otp-section').classList.add('hidden');
  state.pendingSignup = null;
  showAuthError('');
}

function updatePasswordStrength(val) {
  const fill = el('password-strength-fill');
  let score = 0;
  if (val.length >= 8) score += 1;
  if (/[A-Z]/.test(val) && /[a-z]/.test(val)) score += 1;
  if (/[0-9]/.test(val)) score += 1;
  if (/[^A-Za-z0-9]/.test(val) || val.length >= 12) score += 1;
  const pct = (score / 4) * 100;
  const colors = ['#ed4956', '#f97316', '#eab308', '#22c55e'];
  fill.style.width = `${val.length ? Math.max(18, pct) : 0}%`;
  fill.style.background = colors[Math.max(0, score - 1)] || '#ed4956';
}

function enterApp(user) {
  state.user = user;
  el('auth-view').classList.add('hidden');
  el('chat-view').classList.remove('hidden');

  renderAvatar(el('me-avatar'), user, false);
  el('me-username').textContent = user.username;
  el('me-display').textContent = user.displayName;

  connectWebSocket();
  loadNotes();
  loadConversations();
  loadRequests();
  if (state.desktopEnabled) syncPushSubscription();
}

function exitToAuth() {
  // Stop receiving pushes for this browser after logout.
  unsubscribePush().catch(() => {});
  state.user = null;
  state.notes = [];
  state.conversations = [];
  state.archived = [];
  state.archivedCount = 0;
  state.archivedUnread = 0;
  state.inboxView = 'main';
  state.requests = [];
  state.activeConvId = null;
  state.messagesByConv.clear();
  if (state.ws) {
    state.ws.onclose = null;
    state.ws.close();
    state.ws = null;
  }
  el('chat-view').classList.add('hidden');
  el('auth-view').classList.remove('hidden');
  el('login-form').reset();
  el('signup-form').reset();
  el('otp-section').classList.add('hidden');
  el('otp-code').value = '';
  state.pendingSignup = null;
  showAuthError('');
}

// --- WEBSOCKET ---

function connectWebSocket() {
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  state.ws = ws;

  ws.onopen = () => {
    state.wsReconnectDelay = 1000;
  };

  ws.onmessage = (event) => {
    let data;
    try {
      data = JSON.parse(event.data);
    } catch {
      return;
    }
    handleWsEvent(data);
  };

  ws.onclose = (ev) => {
    if (!state.user || ev.code === 4001) return;
    setTimeout(() => {
      if (state.user) connectWebSocket();
    }, state.wsReconnectDelay);
    state.wsReconnectDelay = Math.min(state.wsReconnectDelay * 1.8, 12000);
  };
}

function sendTyping(isTyping) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN || !state.activeConvId) return;
  state.ws.send(JSON.stringify({ type: 'typing', conversationId: state.activeConvId, isTyping }));
}

async function handleWsEvent(ev) {
  if (ev.type === 'message:new' && ev.message) {
    const msg = ev.message;
    const list = state.messagesByConv.get(msg.conversationId) || [];
    if (!list.some((m) => m.id === msg.id)) {
      list.push(msg);
      state.messagesByConv.set(msg.conversationId, list);
    }

    if (state.activeConvId === msg.conversationId) {
      renderMessages();
      if (state.infoDrawerOpen && (msg.type === 'image' || msg.type === 'audio')) {
        loadSharedMedia(msg.conversationId);
      }
      if (msg.senderId !== state.user.id) {
        api.markRead(msg.conversationId).catch(() => {});
      }
    }
    if (msg.senderId !== state.user.id && (document.hidden || state.activeConvId !== msg.conversationId)) {
      notifyIncomingMessage(msg, Boolean(ev.requestPending));
    }
    refreshLists();
  } else if (ev.type === 'message:reaction') {
    const list = state.messagesByConv.get(ev.conversationId);
    if (list) {
      const target = list.find((m) => m.id === ev.messageId);
      if (target) {
        target.reactions = ev.reactions;
        if (state.activeConvId === ev.conversationId) renderMessages();
      }
    }
  } else if (ev.type === 'message:edited') {
    const list = state.messagesByConv.get(ev.message?.conversationId);
    if (list && ev.message) {
      const i = list.findIndex((m) => m.id === ev.message.id);
      if (i !== -1) {
        list[i] = ev.message;
        if (state.activeConvId === ev.message.conversationId) renderMessages();
      }
    }
  } else if (ev.type === 'scheduled:sent') {
    state.scheduledByConv.delete(ev.scheduledId);
    if (state.activeConvId === ev.conversationId) renderMessages();
  } else if (ev.type === 'message:deleted') {
    const list = state.messagesByConv.get(ev.conversationId);
    if (list) {
      const target = list.find((m) => m.id === ev.messageId);
      if (target) {
        target.isDeleted = true;
        target.body = '';
        target.media = null;
        target.reactions = {};
        if (state.activeConvId === ev.conversationId) renderMessages();
      }
    }
    loadConversations();
  } else if (ev.type === 'message:read') {
    const list = state.messagesByConv.get(ev.conversationId);
    if (list) {
      for (const m of list) {
        if (m.senderId === state.user.id && !m.readAt) m.readAt = ev.readAt;
      }
      if (state.activeConvId === ev.conversationId) renderMessages();
    }
  } else if (ev.type === 'typing') {
    state.peerTyping.set(ev.conversationId, Boolean(ev.isTyping));
    if (state.activeConvId === ev.conversationId) {
      el('typing-indicator').classList.toggle('hidden', !ev.isTyping);
      if (ev.isTyping) scrollMessagesToBottom();
    }
  } else if (ev.type === 'note:updated') {
    loadNotes();
  } else if (ev.type === 'conversation:new') {
    loadConversations();
  } else if (ev.type === 'message:request') {
    loadRequests();
    if (state.inboxTab === 'requests') renderRequests();
  } else if (ev.type === 'request:state') {
    await loadConversations();
    await loadRequests();
    if (state.activeConvId === ev.conversationId) {
      const conv = findConv(ev.conversationId);
      if (conv) {
        conv.requestState = ev.requestState;
        syncRequestUI(conv);
        updateActiveHeader(conv);
      } else if (ev.requestState === 2) {
        // Our pending request was blocked/declined elsewhere — leave the view.
        closeActiveToEmpty();
        showToast('This message request was removed.');
      }
    }
  } else if (ev.type === 'chat:cleared') {
    state.messagesByConv.set(ev.conversationId, []);
    if (state.activeConvId === ev.conversationId) {
      renderMessages();
      if (state.infoDrawerOpen) loadSharedMedia(ev.conversationId);
    }
    refreshLists();
  } else if (ev.type === 'conversation:deleted') {
    // The other side of this DM deleted their account — chat is gone entirely.
    state.conversations = state.conversations.filter((c) => c.id !== ev.conversationId);
    state.requests = state.requests.filter((c) => c.id !== ev.conversationId);
    state.messagesByConv.delete(ev.conversationId);
    if (state.activeConvId === ev.conversationId) closeActiveToEmpty();
    renderConversationList();
    renderRequests();
    updateRequestsBadge();
    showToast('This conversation is no longer available.');
  } else if (ev.type === 'conversation:refresh') {
    // A group member deleted their account — refresh lists and open messages.
    await loadConversations();
    if (state.activeConvId === ev.conversationId) {
      try {
        const data = await api.getMessages(ev.conversationId);
        state.messagesByConv.set(ev.conversationId, data.messages || []);
        renderMessages();
        if (state.infoDrawerOpen) loadSharedMedia(ev.conversationId);
      } catch {
        closeActiveToEmpty();
      }
    }
  } else if (ev.type === 'block:updated') {
    loadConversations();
    if (state.infoDrawerOpen && state.activeConvId) {
      setTimeout(() => {
        const active = state.conversations.find((c) => c.id === state.activeConvId);
        if (active) populateInfoDrawer(active);
      }, 150);
    }
  } else if (ev.type === 'conversation:vanish') {
    const conv = state.conversations.find((c) => c.id === ev.conversationId);
    if (conv) conv.vanishMode = Boolean(ev.vanishMode);
    if (state.activeConvId === ev.conversationId) {
      syncVanishUI(Boolean(ev.vanishMode));
      showToast(ev.vanishMode ? `${ev.toggledBy} turned on Vanish Mode` : `${ev.toggledBy} turned off Vanish Mode`);
    }
  } else if (ev.type === 'vanish:cleared') {
    const list = state.messagesByConv.get(ev.conversationId);
    if (list && Array.isArray(ev.messageIds)) {
      const dead = new Set(ev.messageIds);
      state.messagesByConv.set(ev.conversationId, list.filter((m) => !dead.has(m.id)));
      if (state.activeConvId === ev.conversationId) {
        renderMessages();
        if (state.infoDrawerOpen) loadSharedMedia(ev.conversationId);
      }
    }
    loadConversations();
  } else if (ev.type === 'call:invite') {
    // Ring sound + desktop notification for incoming calls (even when the
    // tab is in the background — the WebRTC overlay handles the visible case).
    if (state.soundEnabled) playNotificationChime();
    if (
      state.desktopEnabled &&
      document.hidden &&
      'Notification' in window &&
      Notification.permission === 'granted'
    ) {
      new Notification(`📞 Incoming ${ev.callType === 'video' ? 'video' : 'audio'} call`, {
        body: `${ev.fromUser?.displayName || 'Someone'} is calling you`,
        tag: `call-${ev.conversationId}`
      });
    }
    callManager.handleSignal(ev);
  } else if (ev.type && ev.type.startsWith('call:')) {
    callManager.handleSignal(ev);
  } else if (ev.type === 'conversation:muted') {
    const conv = findConv(ev.conversationId);
    if (conv) conv.mutedForMe = Boolean(ev.muted);
    if (state.infoDrawerOpen && state.activeConvId === ev.conversationId) updateMuteButton(conv);
    renderConversationList();
  } else if (ev.type === 'conversation:pinned') {
    const conv = findConv(ev.conversationId);
    if (conv) conv.pinnedForMe = Boolean(ev.pinned);
    loadConversations();
  } else if (ev.type === 'conversation:archived') {
    const conv = findConv(ev.conversationId);
    if (conv) conv.archivedForMe = Boolean(ev.archived);
    refreshLists();
  } else if (ev.type === 'conversation:theme') {
    const conv = findConv(ev.conversationId);
    if (conv) conv.theme = ev.theme || null;
    if (state.activeConvId === ev.conversationId) applyChatTheme(ev.theme);
    if (state.infoDrawerOpen && state.activeConvId === ev.conversationId) updateThemePicker(conv);
  } else if (ev.type === 'follow:new') {
    showToast(`🔔 ${ev.follower?.displayName || 'Someone'} started following you`);
    if (state.infoDrawerOpen && ev.follower?.id === state.followDrawerUserId) {
      api.getUserSocial(state.followDrawerUserId)
        .then((s) => {
          state.followDrawerState = s;
          renderFollowDrawerState(s);
        })
        .catch(() => {});
    }
  } else if (ev.type === 'follow:accepted') {
    showToast(`✅ ${ev.by?.displayName || 'Someone'} accepted your follow request`);
    loadProfileSocial();
  } else if (ev.type === 'presence') {
    for (const c of state.conversations) {
      if (c.otherUser && c.otherUser.id === ev.userId) {
        c.otherUser.isOnline = ev.isOnline;
        c.otherUser.lastSeenAt = ev.lastSeenAt;
      }
      if (Array.isArray(c.members)) {
        for (const m of c.members) {
          if (m.id === ev.userId) {
            m.isOnline = ev.isOnline;
            m.lastSeenAt = ev.lastSeenAt;
          }
        }
      }
    }
    renderConversationList();
    if (state.activeConvId) {
      const active = state.conversations.find((c) => c.id === state.activeConvId);
      if (active) {
        updateActiveHeader(active);
        syncBlockedUI(active);
      }
    }
  }
}

// --- NOTES ---

async function loadNotes() {
  try {
    const data = await api.getNotes();
    state.notes = data.notes || [];
    renderNotesStrip();
  } catch {
    // ignore
  }
}

function renderNotesStrip() {
  const strip = el('notes-strip');
  if (!strip || !state.user) return;
  strip.innerHTML = '';

  const myNote = state.notes.find((n) => n.userId === state.user.id);
  const myBtn = document.createElement('button');
  myBtn.type = 'button';
  myBtn.className = 'note-item';

  const myBubble = document.createElement('div');
  myBubble.className = `note-bubble${myNote ? '' : ' empty'}`;
  myBubble.textContent = myNote ? myNote.text : 'Note...';

  const myAvWrap = document.createElement('div');
  myAvWrap.className = 'note-avatar-wrap';
  const myAv = document.createElement('div');
  myAv.className = 'avatar';
  renderAvatar(myAv, state.user, false);
  myAvWrap.appendChild(myAv);

  const myName = document.createElement('span');
  myName.className = 'note-name';
  myName.textContent = 'Your note';

  myBtn.append(myBubble, myAvWrap, myName);
  myBtn.addEventListener('click', () => openNoteModal(myNote));
  strip.appendChild(myBtn);

  for (const note of state.notes) {
    if (note.userId === state.user.id) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'note-item';

    const bubble = document.createElement('div');
    bubble.className = 'note-bubble';
    bubble.textContent = note.text;

    const avWrap = document.createElement('div');
    avWrap.className = 'note-avatar-wrap';
    const av = document.createElement('div');
    av.className = 'avatar';
    renderAvatar(av, note.user, true);
    avWrap.appendChild(av);

    const name = document.createElement('span');
    name.className = 'note-name';
    name.textContent = note.user.displayName;

    btn.append(bubble, avWrap, name);
    btn.addEventListener('click', () => startChatWithUser(note.user.id));
    strip.appendChild(btn);
  }
}

function openNoteModal(existingNote) {
  el('note-input').value = existingNote ? existingNote.text : '';
  el('delete-note-btn').classList.toggle('hidden', !existingNote);
  el('save-note-btn').textContent = existingNote ? 'Update Note' : 'Share Note';
  el('note-modal').classList.remove('hidden');
  el('note-input').focus();
}

// --- CONVERSATIONS & USERS ---

async function loadConversations() {
  try {
    const data = await api.getConversations();
    state.conversations = data.conversations || [];
    state.archivedCount = data.archivedCount || 0;
    state.archivedUnread = data.archivedUnread || 0;
    renderConversationList();
    if (state.activeConvId) {
      const active = state.conversations.find((c) => c.id === state.activeConvId);
      if (active) {
        updateActiveHeader(active);
        syncBlockedUI(active);
      }
    }
  } catch (err) {
    if (err.status === 401) exitToAuth();
  }
}

function findConv(convId) {
  return (
    state.conversations.find((c) => c.id === convId) ||
    state.archived.find((c) => c.id === convId) ||
    state.requests.find((c) => c.id === convId) ||
    null
  );
}

// Viewing a stranger DM that is still waiting for my Accept / Delete / Block.
function isPendingRequestView(conv) {
  return Boolean(conv && !conv.isGroup && conv.requestState !== 0 && !conv.createdByMe);
}

async function loadRequests() {
  try {
    const data = await api.getRequests();
    state.requests = data.requests || [];
    renderRequests();
    updateRequestsBadge();
  } catch {
    // ignore
  }
}

function updateRequestsBadge() {
  const badge = el('requests-badge');
  if (!badge) return;
  const count = state.requests.length;
  badge.classList.toggle('hidden', count === 0);
  badge.textContent = String(count);
}

function switchInboxTab(tab) {
  state.inboxTab = tab;
  const isChats = tab === 'chats';
  el('inbox-tab-chats').classList.toggle('active', isChats);
  el('inbox-tab-requests').classList.toggle('active', !isChats);
  el('inbox-tab-chats').setAttribute('aria-selected', String(isChats));
  el('inbox-tab-requests').setAttribute('aria-selected', String(!isChats));
  el('conversation-list').classList.toggle('hidden', !isChats);
  el('requests-list').classList.toggle('hidden', isChats);
  el('folder-tabs').classList.toggle('hidden', !isChats);
  if (!isChats) loadRequests();
}

function closeActiveToEmpty() {
  state.activeConvId = null;
  state.replyTo = null;
  cancelEditMessage();
  el('chat-active').classList.add('hidden');
  el('chat-empty').classList.remove('hidden');
  el('chat-view').classList.remove('mobile-chat-open');
  el('request-banner').classList.add('hidden');
  renderConversationList();
}

function syncRequestUI(conv) {
  const pendingForMe = isPendingRequestView(conv);
  el('request-banner').classList.toggle('hidden', !pendingForMe);
  if (pendingForMe) {
    const peer = conv.otherUser;
    el('request-banner-text').textContent = peer
      ? `${peer.displayName} (@${peer.username}) sent you a message request.`
      : 'This person isn\'t in your chats yet.';
  }
}

function renderRequests() {
  const listEl = el('requests-list');
  if (!listEl) return;
  const query = el('sidebar-search').value.trim().toLowerCase();
  listEl.innerHTML = '';

  const filtered = state.requests.filter((c) => {
    if (!query) return true;
    const disp = getConvDisplay(c);
    return `${disp.title} ${disp.subtitle}`.toLowerCase().includes(query);
  });

  if (filtered.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'muted-hint';
    empty.style.padding = '12px';
    empty.textContent = query
      ? 'No matching requests.'
      : 'No message requests. Strangers can\'t DM your main inbox.';
    listEl.appendChild(empty);
    return;
  }

  for (const conv of filtered) {
    const disp = getConvDisplay(conv);
    const item = document.createElement('div');
    item.className = 'request-item';
    if (conv.id === state.activeConvId) item.classList.add('active');

    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'conv-row';
    if (conv.unreadCount > 0) main.classList.add('unread');

    const av = document.createElement('div');
    av.className = 'avatar';
    renderAvatar(av, disp.avatarUser, true);

    const body = document.createElement('div');
    body.className = 'conv-body';
    const top = document.createElement('div');
    top.className = 'conv-top';
    const name = document.createElement('span');
    name.className = 'conv-name';
    name.textContent = disp.title;
    const time = document.createElement('span');
    time.className = 'conv-time';
    time.textContent = relativeTime(conv.lastMessage?.createdAt || conv.updatedAt);
    top.append(name, time);

    const bottom = document.createElement('div');
    bottom.className = 'conv-bottom';
    const preview = document.createElement('span');
    preview.className = 'conv-preview';
    let prefix = '';
    if (conv.lastMessage && conv.lastMessage.senderId !== state.user.id && conv.lastMessage.sender) {
      prefix = `${conv.lastMessage.sender.displayName.split(' ')[0]}: `;
    } else if (conv.lastMessage?.senderId === state.user.id) {
      prefix = 'You: ';
    }
    preview.textContent = conv.lastMessage
      ? `${prefix}${previewText(conv.lastMessage)}`
      : `@${disp.avatarUser?.username || 'user'} sent you a message`;
    bottom.appendChild(preview);

    if (conv.unreadCount > 0) {
      const badge = document.createElement('span');
      badge.className = 'unread-badge';
      badge.textContent = String(conv.unreadCount);
      bottom.appendChild(badge);
    }

    body.append(top, bottom);
    main.append(av, body);
    main.addEventListener('click', () => openConversation(conv.id));

    const actions = document.createElement('div');
    actions.className = 'request-actions';

    const acceptBtn = document.createElement('button');
    acceptBtn.type = 'button';
    acceptBtn.className = 'btn-primary btn-sm';
    acceptBtn.textContent = 'Accept';
    acceptBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      acceptRequest(conv.id);
    });

    const declineBtn = document.createElement('button');
    declineBtn.type = 'button';
    declineBtn.className = 'btn-secondary';
    declineBtn.textContent = 'Delete';
    declineBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      declineRequest(conv.id);
    });

    const blockBtn = document.createElement('button');
    blockBtn.type = 'button';
    blockBtn.className = 'btn-danger';
    blockBtn.textContent = 'Block';
    blockBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      blockRequestSender(conv);
    });

    actions.append(acceptBtn, declineBtn, blockBtn);
    item.append(main, actions);
    listEl.appendChild(item);
  }
}

async function acceptRequest(convId) {
  try {
    await api.acceptRequest(convId);
    await Promise.all([loadConversations(), loadRequests()]);
    showToast('Request accepted — they can now message you.');
    if (state.activeConvId === convId) await openConversation(convId);
  } catch (err) {
    showToast(err.message);
  }
}

async function declineRequest(convId) {
  try {
    await api.declineRequest(convId);
    await loadRequests();
    if (state.activeConvId === convId) closeActiveToEmpty();
    else renderConversationList();
    showToast('Request deleted.');
  } catch (err) {
    showToast(err.message);
  }
}

async function blockRequestSender(conv) {
  if (!conv?.otherUser) return;
  try {
    // The server also hides the pending request when a block is created.
    await api.blockUser(conv.otherUser.id);
    await Promise.all([loadRequests(), loadConversations()]);
    if (state.activeConvId === conv.id) closeActiveToEmpty();
    showToast(`Blocked @${conv.otherUser.username}`);
  } catch (err) {
    showToast(err.message);
  }
}

function getConvDisplay(conv) {
  if (conv.isGroup) {
    return {
      title: conv.title || 'Group Chat',
      subtitle: `${conv.members?.length || 0} members`,
      avatarUser: {
        displayName: conv.title || 'Group',
        avatarColor: conv.avatarColor,
        avatarUrl: null,
        isOnline: conv.members?.some((m) => m.id !== state.user.id && m.isOnline)
      }
    };
  }
  const peer = conv.otherUser || { displayName: 'Chat', username: 'user', isOnline: false };
  return {
    title: peer.displayName,
    subtitle: `@${peer.username}`,
    avatarUser: peer
  };
}

function renderConversationList() {
  const listEl = el('conversation-list');
  const query = el('sidebar-search').value.trim().toLowerCase();
  listEl.innerHTML = '';

  if (state.inboxView === 'archived') {
    renderArchivedList();
    return;
  }

  const filtered = state.conversations.filter((c) => {
    if (!query) return true;
    const disp = getConvDisplay(c);
    const searchable = `${disp.title} ${disp.subtitle}`.toLowerCase();
    return searchable.includes(query);
  });

  // Folder tabs: All / Friends / Work (assigned) / Muted (derived filter).
  const folderFiltered = filtered.filter((c) => {
    if (state.folderTab === 'all') return true;
    if (state.folderTab === 'muted') return Boolean(c.mutedForMe);
    return (c.folderForMe || null) === state.folderTab;
  });

  // Entry point into the Archived view (hidden while searching).
  if (state.archivedCount > 0 && !query) {
    const entry = document.createElement('button');
    entry.type = 'button';
    entry.className = 'conv-row archived-entry';
    const icon = document.createElement('span');
    icon.className = 'archived-icon';
    icon.textContent = '🗃️';
    const label = document.createElement('span');
    label.className = 'archived-label';
    label.textContent = 'Archived';
    entry.append(icon, label);
    if (state.archivedUnread > 0) {
      const badge = document.createElement('span');
      badge.className = 'unread-badge archived-unread';
      badge.textContent = String(state.archivedUnread);
      entry.appendChild(badge);
    }
    entry.addEventListener('click', async () => {
      state.inboxView = 'archived';
      await loadArchived();
    });
    listEl.appendChild(entry);
  }

  if (folderFiltered.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'muted-hint';
    empty.style.padding = '12px';
    empty.textContent = query
      ? 'No matching chats. Select a user above to start one.'
      : state.folderTab !== 'all'
        ? 'No chats in this folder.'
        : 'No conversations yet. Click the compose icon to start chatting!';
    listEl.appendChild(empty);
    return;
  }

  for (const conv of folderFiltered) {
    const disp = getConvDisplay(conv);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'conv-row';
    if (conv.id === state.activeConvId) btn.classList.add('active');
    if (conv.unreadCount > 0) btn.classList.add('unread');

    const av = document.createElement('div');
    av.className = 'avatar';
    renderAvatar(av, disp.avatarUser, true);

    const body = document.createElement('div');
    body.className = 'conv-body';

    const top = document.createElement('div');
    top.className = 'conv-top';
    const name = document.createElement('span');
    name.className = 'conv-name';
    name.textContent = conv.isGroup ? `👥 ${disp.title}` : disp.title;
    const time = document.createElement('span');
    time.className = 'conv-time';
    time.textContent = relativeTime(conv.lastMessage?.createdAt || conv.updatedAt);
    top.append(name, time);

    const bottom = document.createElement('div');
    bottom.className = 'conv-bottom';
    const preview = document.createElement('span');
    preview.className = 'conv-preview';
    let prefix = '';
    if (conv.lastMessage) {
      if (conv.lastMessage.senderId === state.user.id) prefix = 'You: ';
      else if (conv.isGroup && conv.lastMessage.sender) prefix = `${conv.lastMessage.sender.displayName.split(' ')[0]}: `;
    }
    preview.textContent = conv.lastMessage ? `${prefix}${previewText(conv.lastMessage)}` : disp.subtitle;
    bottom.appendChild(preview);

    // I sent this DM but the stranger hasn't accepted it yet.
    if (!conv.isGroup && conv.requestState === 1 && conv.createdByMe) {
      const tag = document.createElement('span');
      tag.className = 'req-tag';
      tag.title = 'Waiting for them to accept your message request';
      tag.textContent = 'Pending';
      bottom.appendChild(tag);
    }

    // Per-chat mute indicator
    if (conv.mutedForMe) {
      const muteTag = document.createElement('span');
      muteTag.className = 'mute-tag';
      muteTag.title = 'Notifications muted for this chat';
      muteTag.textContent = '🔕';
      bottom.appendChild(muteTag);
    }

    // Pinned indicator
    if (conv.pinnedForMe) {
      const pinTag = document.createElement('span');
      pinTag.className = 'pin-tag';
      pinTag.title = 'Pinned to top';
      pinTag.textContent = '📌';
      bottom.appendChild(pinTag);
    }

    if (conv.unreadCount > 0) {
      const badge = document.createElement('span');
      badge.className = 'unread-badge';
      badge.textContent = String(conv.unreadCount);
      bottom.appendChild(badge);
    }

    body.append(top, bottom);
    btn.append(av, body);
    btn.addEventListener('click', () => openConversation(conv.id));
    listEl.appendChild(btn);
  }
}

async function loadArchived() {
  try {
    const data = await api.getArchived();
    state.archived = data.conversations || [];
    renderConversationList();
  } catch (err) {
    if (err.status === 401) exitToAuth();
  }
}

// Refresh whichever inbox lists are currently on screen.
function refreshLists() {
  loadConversations();
  if (state.inboxView === 'archived') loadArchived();
}

function renderArchivedList() {
  const listEl = el('conversation-list');
  listEl.innerHTML = '';

  const back = document.createElement('button');
  back.type = 'button';
  back.className = 'conv-row archived-back';
  const backIcon = document.createElement('span');
  backIcon.className = 'archived-icon';
  backIcon.textContent = '←';
  const backLabel = document.createElement('span');
  backLabel.className = 'archived-label';
  backLabel.textContent = 'Back to chats';
  back.append(backIcon, backLabel);
  back.addEventListener('click', () => {
    state.inboxView = 'main';
    renderConversationList();
  });
  listEl.appendChild(back);

  if (state.archived.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'muted-hint';
    empty.style.padding = '12px';
    empty.textContent = 'No archived chats.';
    listEl.appendChild(empty);
    return;
  }

  for (const conv of state.archived) {
    const disp = getConvDisplay(conv);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'conv-row';
    if (conv.id === state.activeConvId) btn.classList.add('active');
    if (conv.unreadCount > 0) btn.classList.add('unread');

    const av = document.createElement('div');
    av.className = 'avatar';
    renderAvatar(av, disp.avatarUser, true);

    const body = document.createElement('div');
    body.className = 'conv-body';

    const top = document.createElement('div');
    top.className = 'conv-top';
    const name = document.createElement('span');
    name.className = 'conv-name';
    name.textContent = conv.isGroup ? `👥 ${disp.title}` : disp.title;
    const time = document.createElement('span');
    time.className = 'conv-time';
    time.textContent = relativeTime(conv.lastMessage?.createdAt || conv.updatedAt);
    top.append(name, time);

    const bottom = document.createElement('div');
    bottom.className = 'conv-bottom';
    const preview = document.createElement('span');
    preview.className = 'conv-preview';
    let prefix = '';
    if (conv.lastMessage) {
      if (conv.lastMessage.senderId === state.user.id) prefix = 'You: ';
      else if (conv.isGroup && conv.lastMessage.sender) prefix = `${conv.lastMessage.sender.displayName.split(' ')[0]}: `;
    }
    preview.textContent = conv.lastMessage ? `${prefix}${previewText(conv.lastMessage)}` : disp.subtitle;
    bottom.appendChild(preview);

    if (conv.unreadCount > 0) {
      const badge = document.createElement('span');
      badge.className = 'unread-badge';
      badge.textContent = String(conv.unreadCount);
      bottom.appendChild(badge);
    }

    body.append(top, bottom);
    btn.append(av, body);
    btn.addEventListener('click', () => openConversation(conv.id));
    listEl.appendChild(btn);
  }
}

async function openConversation(convId) {
  const previousConvId = state.activeConvId;
  if (previousConvId && previousConvId !== convId) {
    const prev = state.conversations.find((c) => c.id === previousConvId);
    if (prev?.vanishMode) {
      api.clearVanish(previousConvId).catch(() => {});
    }
  }

  state.activeConvId = convId;
  clearReply();
  clearStagedMedia();
  el('chat-empty').classList.add('hidden');
  el('chat-active').classList.remove('hidden');
  el('chat-view').classList.add('mobile-chat-open');

  let conv = findConv(convId);
  if (!conv) {
    // Might live in the other inbox (e.g. just moved between Chats/Requests).
    await Promise.all([loadConversations(), loadRequests()]);
    conv = findConv(convId);
  }
  if (!conv) {
    state.activeConvId = null;
    el('chat-active').classList.add('hidden');
    el('chat-empty').classList.remove('hidden');
    el('chat-view').classList.remove('mobile-chat-open');
    showToast('Conversation unavailable.');
    return;
  }
  // Opening an archived chat brings it back to the inbox.
  if (conv.archivedForMe) {
    conv.archivedForMe = false;
    api.setArchive(convId, false).catch(() => {});
    state.archived = state.archived.filter((c) => c.id !== convId);
    if (!state.conversations.some((c) => c.id === convId)) {
      state.conversations.unshift(conv);
    }
    loadConversations().catch(() => {});
  }
  applyChatTheme(conv.theme);
  conv.unreadCount = 0;
  updateActiveHeader(conv);
  syncVanishUI(Boolean(conv.vanishMode));
  syncBlockedUI(conv);
  syncRequestUI(conv);
  renderConversationList();

  el('typing-indicator').classList.toggle('hidden', !state.peerTyping.get(convId));

  try {
    if (state.editingMsg && state.editingMsg.conversationId !== convId) {
      cancelEditMessage();
    }
    const data = await api.getMessages(convId);
    state.messagesByConv.set(convId, data.messages || []);
    await fetchScheduled(convId);
    renderMessages();
    scrollMessagesToBottom();
    if (state.infoDrawerOpen) {
      populateInfoDrawer(conv);
    }
  } catch (err) {
    showToast(err.message);
  }
}

function syncVanishUI(enabled) {
  el('vanish-toggle-btn').classList.toggle('active', enabled);
  el('vanish-btn-label').textContent = enabled ? 'Vanish On' : 'Vanish';
  el('vanish-banner').classList.toggle('hidden', !enabled);
  el('chat-active').classList.toggle('vanish-active', enabled);
  el('message-input').placeholder = enabled ? 'Vanish message (disappears after seen)...' : 'Message...';
}

function syncBlockedUI(conv) {
  const b = conv?.blockState;
  const anyBlocked = Boolean(b?.anyBlocked);
  el('blocked-banner').classList.toggle('hidden', !anyBlocked);
  el('composer-form').classList.toggle('hidden', anyBlocked);
  if (anyBlocked) {
    el('blocked-banner-text').textContent = b.blockedByMe
      ? 'You blocked this user. Unblock to send messages.'
      : 'You cannot message this user right now.';
    el('unblock-inline-btn').classList.toggle('hidden', !b.blockedByMe);
  }
}

function updateActiveHeader(conv) {
  if (!conv) return;
  if (conv.isGroup) {
    const groupAv = {
      displayName: conv.title || 'Group',
      avatarColor: conv.avatarColor,
      avatarUrl: null,
      isOnline: conv.members?.some((m) => m.id !== state.user.id && m.isOnline)
    };
    renderAvatar(el('peer-avatar'), groupAv, true);
    el('peer-display-name').textContent = conv.title || 'Group Chat';
    el('peer-bot-badge').classList.add('hidden');
    el('audio-call-btn').classList.add('hidden');
    el('video-call-btn').classList.add('hidden');
    const names = (conv.members || []).map((m) => m.displayName.split(' ')[0]).join(', ');
    el('peer-status').textContent = `${conv.members?.length || 0} members · ${names}`;
    return;
  }

  const peer = conv.otherUser;
  if (!peer) return;
  const pendingForThem = conv.requestState === 1 && conv.createdByMe;
  const canCall = !peer.isBot && !conv.blockState?.anyBlocked && !pendingForThem;
  el('audio-call-btn').classList.toggle('hidden', !canCall);
  el('video-call-btn').classList.toggle('hidden', !canCall);
  renderAvatar(el('peer-avatar'), peer, true);
  el('peer-display-name').textContent = peer.displayName;
  el('peer-bot-badge').classList.toggle('hidden', !peer.isBot);
  if (peer.isBot) {
    el('peer-status').textContent = `@${peer.username} · Always active`;
  } else if (isPendingRequestView(conv)) {
    el('peer-status').textContent = `@${peer.username} · Message request`;
  } else if (pendingForThem) {
    el('peer-status').textContent = `@${peer.username} · ⏳ Request sent, awaiting approval`;
  } else if (peer.isOnline) {
    el('peer-status').textContent = `@${peer.username} · Active now`;
  } else if (peer.showPresence === false) {
    // Hidden presence: handle only — no online/last-seen info.
    el('peer-status').textContent = `@${peer.username}`;
  } else {
    el('peer-status').textContent = `@${peer.username} · Last seen ${relativeTime(peer.lastSeenAt)}`;
  }
}

async function startChatWithUser(userId) {
  try {
    const data = await api.createConversation(userId);
    await loadConversations();
    await openConversation(data.conversation.id);
    closeNewChatModal();
    el('sidebar-search').value = '';
    el('user-search-results').classList.add('hidden');
  } catch (err) {
    showToast(err.message);
  }
}

// --- MESSAGES RENDERING ---

function scrollMessagesToBottom() {
  const box = el('messages-scroll');
  requestAnimationFrame(() => {
    box.scrollTop = box.scrollHeight;
  });
}

function renderMessages() {
  const listEl = el('messages-list');
  listEl.innerHTML = '';
  const messages = state.messagesByConv.get(state.activeConvId) || [];

  let lastDateLabel = '';
  let lastSenderId = null;

  // Find last outgoing message for "Seen" indicator
  let lastOutIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].senderId === state.user.id && !messages[i].isDeleted) {
      lastOutIdx = i;
      break;
    }
  }

  const activeConv = state.conversations.find((c) => c.id === state.activeConvId);
  const isGroup = Boolean(activeConv?.isGroup);

  messages.forEach((msg, index) => {
    const dateLabel = formatDateDivider(msg.createdAt);
    if (dateLabel !== lastDateLabel) {
      const div = document.createElement('div');
      div.className = 'date-divider';
      div.textContent = dateLabel;
      listEl.appendChild(div);
      lastDateLabel = dateLabel;
      lastSenderId = null;
    }

    const isOut = msg.senderId === state.user.id;
    const row = document.createElement('div');
    row.className = `msg-row ${isOut ? 'out' : 'in'}`;
    const isNewSender = lastSenderId !== msg.senderId;
    if (lastSenderId && isNewSender) {
      row.classList.add('group-gap');
    }
    lastSenderId = msg.senderId;

    if (isGroup && !isOut && isNewSender && msg.sender && !msg.isDeleted) {
      const senderLabel = document.createElement('div');
      senderLabel.className = 'group-sender-label';
      senderLabel.textContent = msg.sender.displayName;
      row.appendChild(senderLabel);
    }

    // Reply quote
    if (msg.replyTo && !msg.isDeleted) {
      const quote = document.createElement('div');
      quote.className = 'msg-reply-quote';
      const qBody = msg.replyTo.type === 'image'
        ? '📷 Photo'
        : msg.replyTo.type === 'audio'
          ? '🎤 Voice message'
          : msg.replyTo.type === 'file'
            ? '📎 File'
            : msg.replyTo.body;
      quote.textContent = `Replying to ${msg.replyTo.senderDisplayName}: ${qBody}`;
      quote.classList.add('msg-reply-jump');
      quote.title = 'Jump to the original message';
      quote.addEventListener('click', (e) => {
        e.stopPropagation();
        jumpToMessage(msg.replyTo.id);
      });
      quote.addEventListener('dblclick', (e) => e.stopPropagation());
      row.appendChild(quote);
    }

    const line = document.createElement('div');
    line.className = 'msg-line';
    line.dataset.msgId = msg.id;

    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble';
    if (msg.isVanish && !msg.isDeleted) bubble.classList.add('vanish-msg');
    bubble.title = msg.isVanish ? `${formatClock(msg.createdAt)} · Vanish Mode` : formatClock(msg.createdAt);

    if (msg.isDeleted) {
      bubble.classList.add('deleted');
      bubble.textContent = 'Message unsent';
    } else if (msg.type === 'image' && msg.media) {
      bubble.classList.add('media-bubble');
      const img = document.createElement('img');
      img.className = 'msg-image';
      img.src = msg.media.url;
      img.alt = msg.body || 'Shared photo';
      img.loading = 'lazy';
      img.addEventListener('click', () => openLightbox(msg.media.url, msg.body));
      bubble.appendChild(img);
      if (msg.body) {
        const cap = document.createElement('div');
        cap.className = 'msg-caption';
        appendLinkified(cap, msg.body);
        bubble.appendChild(cap);
      }
    } else if (msg.type === 'audio' && msg.media) {
      bubble.appendChild(createVoicePlayerEl(msg.media));
    } else if (msg.type === 'file' && msg.media) {
      bubble.classList.add('file-bubble');
      const card = document.createElement('a');
      card.className = 'file-card';
      card.href = msg.media.url;
      card.setAttribute('download', msg.media.originalName || 'file');
      card.rel = 'noopener';

      const icon = document.createElement('span');
      icon.className = 'file-card-icon';
      icon.textContent = '📄';

      const meta = document.createElement('span');
      meta.className = 'file-card-meta';
      const fname = document.createElement('strong');
      fname.textContent = msg.media.originalName || 'Document';
      const fsize = document.createElement('small');
      const ext = (msg.media.mimeType || '').split('/').pop() || '';
      fsize.textContent = `${formatFileSize(msg.media.sizeBytes)}${ext ? ` · ${ext.toUpperCase()}` : ''} · Download`;
      meta.append(fname, fsize);

      card.append(icon, meta);
      bubble.appendChild(card);
      if (msg.body) {
        const cap = document.createElement('div');
        cap.className = 'msg-caption';
        appendLinkified(cap, msg.body);
        bubble.appendChild(cap);
      }
    } else {
      appendLinkified(bubble, msg.body);
    }

    if (msg.editedAt && !msg.isDeleted) {
      const editedTag = document.createElement('span');
      editedTag.className = 'msg-edited';
      editedTag.textContent = '(edited)';
      bubble.appendChild(editedTag);
    }

    if (!msg.isDeleted) {
      bubble.addEventListener('dblclick', () => toggleReaction(msg.id, '❤️'));
    }

    line.appendChild(bubble);

    // Hover action buttons
    if (!msg.isDeleted) {
      const actions = document.createElement('div');
      actions.className = 'msg-actions';

      const reactBtn = document.createElement('button');
      reactBtn.type = 'button';
      reactBtn.className = 'msg-act-btn';
      reactBtn.title = 'React';
      reactBtn.textContent = '😊';
      reactBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleInlinePicker(actions, msg.id);
      });

      const replyBtn = document.createElement('button');
      replyBtn.type = 'button';
      replyBtn.className = 'msg-act-btn';
      replyBtn.title = 'Reply';
      replyBtn.textContent = '↩';
      replyBtn.addEventListener('click', () => setReplyTo(msg));

      const fwdBtn = document.createElement('button');
      fwdBtn.type = 'button';
      fwdBtn.className = 'msg-act-btn';
      fwdBtn.title = 'Forward';
      fwdBtn.textContent = '↗';
      fwdBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openForwardPicker(msg);
      });

      actions.append(reactBtn, replyBtn, fwdBtn);

      // Edit: own non-audio messages within the 15-minute window.
      const canEdit = isOut && msg.type !== 'audio' &&
        Date.now() - (msg.createdAt || 0) <= 15 * 60 * 1000;
      if (canEdit) {
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'msg-act-btn';
        editBtn.title = 'Edit';
        editBtn.textContent = '✏️';
        editBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          startEditMessage(msg);
        });
        actions.appendChild(editBtn);
      }

      if (isOut) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'msg-act-btn';
        delBtn.title = 'Unsend';
        delBtn.textContent = '🗑';
        delBtn.addEventListener('click', () => unsendMessage(msg.id));
        actions.appendChild(delBtn);
      }

      line.appendChild(actions);
    }

    row.appendChild(line);

    // Reaction chips
    const reactionEntries = Object.entries(msg.reactions || {});
    if (reactionEntries.length > 0 && !msg.isDeleted) {
      const recWrap = document.createElement('div');
      recWrap.className = 'msg-reactions';
      for (const [emoji, userIds] of reactionEntries) {
        if (!Array.isArray(userIds) || userIds.length === 0) continue;
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'reaction-chip';
        if (userIds.includes(state.user.id)) chip.classList.add('mine');
        chip.textContent = userIds.length > 1 ? `${emoji} ${userIds.length}` : emoji;
        chip.addEventListener('click', () => toggleReaction(msg.id, emoji));
        recWrap.appendChild(chip);
      }
      row.appendChild(recWrap);
    }

    // Timestamp / Seen status on last outgoing
    if (index === lastOutIdx) {
      const meta = document.createElement('div');
      meta.className = 'msg-meta';
      meta.textContent = msg.readAt ? `Seen · ${formatClock(msg.readAt)}` : `Sent · ${formatClock(msg.createdAt)}`;
      row.appendChild(meta);
    }

    listEl.appendChild(row);
  });

  // Scheduled-message ghosts (visible to the sender only).
  const scheduled = state.scheduledByConv.get(state.activeConvId) || [];
  for (const sched of scheduled) {
    const gRow = document.createElement('div');
    gRow.className = 'msg-row out scheduled-ghost';

    const gWrap = document.createElement('div');
    gWrap.className = 'msg-line';

    const gBubble = document.createElement('div');
    gBubble.className = 'msg-bubble ghost-bubble';

    const gBody = document.createElement('div');
    gBody.className = 'ghost-body';
    gBody.textContent = `🕐 ${sched.body}`;

    const gMeta = document.createElement('div');
    gMeta.className = 'ghost-meta';
    const when = new Date(sched.scheduledFor);
    gMeta.textContent = `Scheduled · ${when.toLocaleString([], {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
    })}`;

    const gCancel = document.createElement('button');
    gCancel.type = 'button';
    gCancel.className = 'btn-secondary btn-sm ghost-cancel';
    gCancel.textContent = 'Cancel';
    gCancel.addEventListener('click', async () => {
      try {
        await api.cancelScheduled(sched.id);
        const list = state.scheduledByConv.get(sched.conversationId) || [];
        state.scheduledByConv.set(
          sched.conversationId,
          list.filter((x) => x.id !== sched.id)
        );
        renderMessages();
        showToast('Scheduled message cancelled.');
      } catch (err) {
        showToast(err.message);
      }
    });

    gBubble.append(gBody, gMeta, gCancel);
    gWrap.appendChild(gBubble);
    gRow.appendChild(gWrap);
    listEl.appendChild(gRow);
  }
}

function toggleInlinePicker(container, messageId) {
  document.querySelectorAll('.react-picker').forEach((p) => p.remove());
  const picker = document.createElement('div');
  picker.className = 'react-picker';
  for (const emoji of REACTIONS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = emoji;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      picker.remove();
      toggleReaction(messageId, emoji);
    });
    picker.appendChild(btn);
  }
  container.appendChild(picker);
}

async function toggleReaction(messageId, emoji) {
  try {
    await api.reactMessage(messageId, emoji);
  } catch (err) {
    showToast(err.message);
  }
}

async function unsendMessage(messageId) {
  try {
    await api.deleteMessage(messageId);
  } catch (err) {
    showToast(err.message);
  }
}

// --- REPLY & STAGED MEDIA ---

function setReplyTo(msg) {
  state.replyTo = msg;
  const active = state.conversations.find((c) => c.id === state.activeConvId);
  const label = msg.senderId === state.user.id
    ? 'yourself'
    : (msg.sender?.displayName || active?.otherUser?.displayName || 'user');
  el('reply-banner-label').textContent = `Replying to ${label}`;
  el('reply-banner-snippet').textContent = previewText(msg);
  el('reply-banner').classList.remove('hidden');
  el('message-input').focus();
}

function clearReply() {
  state.replyTo = null;
  el('reply-banner').classList.add('hidden');
}

function stageMedia(type, file) {
  if (type === 'file' && file.size > 15 * 1024 * 1024) {
    showToast('Files must be 15 MB or smaller.');
    return;
  }
  clearStagedMedia();
  const previewUrl = URL.createObjectURL(file);
  state.stagedMedia = { type, file, previewUrl };
  const container = el('staged-preview-content');
  container.innerHTML = '';

  if (type === 'image') {
    const img = document.createElement('img');
    img.src = previewUrl;
    img.alt = 'Preview';
    const info = document.createElement('span');
    info.textContent = `Photo ready (${Math.round(file.size / 1024)} KB) — add an optional caption`;
    container.append(img, info);
  } else if (type === 'file') {
    const info = document.createElement('span');
    info.textContent = `📎 File ready: ${file.name} (${formatFileSize(file.size)}) — add an optional caption`;
    container.appendChild(info);
  } else {
    const info = document.createElement('span');
    info.textContent = `🎵 Audio ready: ${file.name} (${Math.round(file.size / 1024)} KB)`;
    container.appendChild(info);
  }

  el('staged-media-banner').classList.remove('hidden');
  updateComposerButtons();
  el('message-input').focus();
}

function clearStagedMedia() {
  if (state.stagedMedia?.previewUrl) {
    URL.revokeObjectURL(state.stagedMedia.previewUrl);
  }
  state.stagedMedia = null;
  el('staged-media-banner').classList.add('hidden');
  el('staged-preview-content').innerHTML = '';
  el('image-file-input').value = '';
  el('audio-file-input').value = '';
  el('file-file-input').value = '';
  updateComposerButtons();
}

function updateComposerButtons() {
  const hasText = el('message-input').value.trim().length > 0;
  const hasMedia = Boolean(state.stagedMedia);
  el('send-btn').classList.toggle('hidden', !(hasText || hasMedia));
  el('heart-quick-btn').classList.toggle('hidden', hasText || hasMedia);
}

async function handleSendSubmit(e) {
  e.preventDefault();
  if (!state.activeConvId) return;

  const text = el('message-input').value.trim();
  const replyToId = state.replyTo?.id || null;

  // Edit mode: the composer edits the original message instead of sending.
  if (state.editingMsg) {
    if (!text) return;
    try {
      el('send-btn').disabled = true;
      await api.editMessage(state.editingMsg.id, text);
      cancelEditMessage();
    } catch (err) {
      showToast(err.message);
    } finally {
      el('send-btn').disabled = false;
      updateComposerButtons();
    }
    return;
  }

  try {
    if (state.stagedMedia) {
      const { type, file } = state.stagedMedia;
      el('send-btn').disabled = true;
      await api.sendMedia(state.activeConvId, type, file, { body: text, replyToId });
      clearStagedMedia();
      el('message-input').value = '';
      clearReply();
    } else if (text) {
      el('message-input').value = '';
      clearReply();
      updateComposerButtons();
      sendTyping(false);
      await api.sendText(state.activeConvId, text, replyToId);
    }
  } catch (err) {
    showToast(err.message);
  } finally {
    el('send-btn').disabled = false;
    updateComposerButtons();
  }
}

// --- VOICE RECORDING ---

async function startVoiceRecording() {
  if (!state.activeConvId || state.recorder) return;

  const barsEl = el('rec-bars');
  barsEl.innerHTML = '';
  state.recBars = Array.from({ length: 24 }, () => {
    const s = document.createElement('span');
    barsEl.appendChild(s);
    return s;
  });

  const recorder = new VoiceRecorder((level) => {
    const h = Math.round(5 + level * 19);
    const bar = state.recBars.shift();
    if (bar) {
      bar.style.height = `${h}px`;
      state.recBars.push(bar);
      barsEl.appendChild(bar);
    }
  });

  try {
    await recorder.start();
    state.recorder = recorder;
    el('composer-form').classList.add('hidden');
    el('recording-bar').classList.remove('hidden');
    el('rec-timer').textContent = '0:00';
    const started = Date.now();
    state.recInterval = setInterval(() => {
      el('rec-timer').textContent = formatDuration(Date.now() - started);
    }, 250);
  } catch (err) {
    showToast(err.message || 'Microphone access denied. You can also use the music icon to send an audio file.');
  }
}

async function finishVoiceRecording(discard) {
  if (!state.recorder) return;
  clearInterval(state.recInterval);
  const recorder = state.recorder;
  state.recorder = null;

  el('recording-bar').classList.add('hidden');
  el('composer-form').classList.remove('hidden');

  const result = await recorder.stop(discard);
  if (!discard && result && state.activeConvId) {
    const ext = result.mimeType.includes('ogg') ? 'ogg' : result.mimeType.includes('mp4') ? 'm4a' : 'webm';
    const file = new File([result.blob], `voice-note.${ext}`, { type: result.mimeType });
    try {
      await api.sendMedia(state.activeConvId, 'audio', file, {
        durationMs: result.durationMs,
        replyToId: state.replyTo?.id || null
      });
      clearReply();
    } catch (err) {
      showToast(err.message);
    }
  }
}

// --- MODALS & LIGHTBOX ---

async function openNewChatModal() {
  state.newChatMode = 'dm';
  state.selectedGroupMembers.clear();
  setNewChatMode('dm');
  el('group-title-input').value = '';
  el('new-chat-modal').classList.remove('hidden');
  el('modal-user-search').value = '';
  el('modal-user-search').focus();
  await populateModalUsers('');
}

function setNewChatMode(mode) {
  state.newChatMode = mode;
  const isGroup = mode === 'group';
  el('mode-dm-btn').classList.toggle('active', !isGroup);
  el('mode-group-btn').classList.toggle('active', isGroup);
  el('group-title-wrap').classList.toggle('hidden', !isGroup);
  el('group-create-footer').classList.toggle('hidden', !isGroup);
  updateGroupCreateState();
  populateModalUsers(el('modal-user-search').value.trim());
}

function updateGroupCreateState() {
  const count = state.selectedGroupMembers.size;
  el('group-count-badge').textContent = `${count} selected`;
  const hasTitle = el('group-title-input').value.trim().length >= 2;
  el('create-group-submit').disabled = !(count >= 2 && hasTitle);
}

function closeNewChatModal() {
  el('new-chat-modal').classList.add('hidden');
}

async function populateModalUsers(query) {
  const list = el('modal-user-list');
  list.innerHTML = '';
  try {
    const data = await api.searchUsers(query);
    if (!data.users.length) {
      const p = document.createElement('p');
      p.className = 'muted-hint';
      p.style.padding = '12px';
      p.textContent = 'No users found.';
      list.appendChild(p);
      return;
    }
    for (const u of data.users) {
      if (state.newChatMode === 'group') {
        if (!u.isBot) list.appendChild(buildGroupUserRow(u));
      } else {
        list.appendChild(buildUserRow(u));
      }
    }
  } catch (err) {
    showToast(err.message);
  }
}

function buildGroupUserRow(u) {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'conv-row';
  const av = document.createElement('div');
  av.className = 'avatar';
  renderAvatar(av, u, true);
  const body = document.createElement('div');
  body.className = 'conv-body';
  const name = document.createElement('div');
  name.className = 'conv-name';
  name.textContent = u.displayName;
  const sub = document.createElement('div');
  sub.className = 'conv-preview';
  sub.textContent = `@${u.username}`;
  body.append(name, sub);

  const check = document.createElement('span');
  check.className = 'group-check';
  const syncCheck = () => {
    const selected = state.selectedGroupMembers.has(u.id);
    check.classList.toggle('selected', selected);
    check.textContent = selected ? '✓' : '';
  };
  syncCheck();

  row.append(av, body, check);
  row.addEventListener('click', () => {
    if (state.selectedGroupMembers.has(u.id)) state.selectedGroupMembers.delete(u.id);
    else state.selectedGroupMembers.add(u.id);
    syncCheck();
    updateGroupCreateState();
  });
  return row;
}

function buildUserRow(u) {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'conv-row';
  const av = document.createElement('div');
  av.className = 'avatar';
  renderAvatar(av, u, true);
  const body = document.createElement('div');
  body.className = 'conv-body';
  const name = document.createElement('div');
  name.className = 'conv-name';
  name.textContent = u.displayName;
  const sub = document.createElement('div');
  sub.className = 'conv-preview';
  sub.textContent = `@${u.username}${u.bio ? ` · ${u.bio}` : ''}`;
  body.append(name, sub);
  row.append(av, body);
  row.addEventListener('click', () => startChatWithUser(u.id));
  return row;
}

// ---- Forward message: pick a chat, copy the message there ----
function openForwardPicker(msg) {
  state.forwardMsg = msg;
  const listEl = el('forward-list');
  listEl.innerHTML = '';
  const targets = state.conversations.filter((c) => c.id !== msg.conversationId);
  if (!targets.length) {
    listEl.innerHTML = '<p class="muted-hint" style="padding:12px">No other chats to forward to.</p>';
  }
  for (const conv of targets) {
    const row = document.createElement('div');
    row.className = 'follow-row';

    const av = document.createElement('div');
    av.className = 'avatar';
    renderAvatar(av, conv.otherUser || { displayName: getConvDisplay(conv).title }, true);

    const info = document.createElement('div');
    info.className = 'follow-row-info';
    const name = document.createElement('span');
    name.className = 'follow-row-name';
    name.textContent = getConvDisplay(conv).title;
    info.append(name);

    row.append(av, info);
    row.addEventListener('click', () => forwardToConversation(conv));
    listEl.appendChild(row);
  }
  el('forward-modal').classList.remove('hidden');
}

async function forwardToConversation(conv) {
  const msg = state.forwardMsg;
  if (!msg) return;
  try {
    await api.forwardMessage(msg.id, conv.id);
    el('forward-modal').classList.add('hidden');
    state.forwardMsg = null;
    showToast(`Forwarded to ${getConvDisplay(conv).title}`);
  } catch (err) {
    showToast(err.message);
  }
}

// Accent (avatar gradient) swatches — keep in sync with AVATAR_GRADIENTS in
// src/security.js (PATCH /api/profile validates against that allowlist).
const AVATAR_SWATCHES = [
  'linear-gradient(135deg, #f09433, #e6683c, #dc2743, #cc2366, #bc1888)',
  'linear-gradient(135deg, #833ab4, #fd1d1d, #fcb045)',
  'linear-gradient(135deg, #405de6, #5851db, #833ab4, #c13584)',
  'linear-gradient(135deg, #00c6ff, #0072ff)',
  'linear-gradient(135deg, #11998e, #38ef7d)',
  'linear-gradient(135deg, #fc466b, #3f5efb)',
  'linear-gradient(135deg, #ff6a00, #ee0979)'
];

// Live "How others see you" card — reads the form fields so typing updates
// the preview instantly (follower view of the current profile).
function renderProfilePreview() {
  if (!state.user) return;
  renderAvatar(el('preview-avatar'), state.user, false);
  el('preview-name').textContent = el('profile-display-name').value || state.user.displayName || '';
  el('preview-handle').textContent = `@${state.user.username}`;
  const bio = (el('profile-bio').value || '').trim();
  el('preview-bio').textContent = bio || 'No bio yet.';
  el('preview-private-badge').classList.toggle('hidden', !state.user.isPrivate);
}

function renderSwatchActive() {
  const active = state.user?.avatarColor;
  [...el('avatar-color-swatches').children].forEach((swatch, i) => {
    swatch.classList.toggle('active', AVATAR_SWATCHES[i] === active);
  });
}

function openProfileModal() {
  if (!state.user) return;
  renderAvatar(el('profile-modal-avatar'), state.user, false);
  el('profile-display-name').value = state.user.displayName;
  el('profile-bio').value = state.user.bio || '';
  el('privacy-private-cb').checked = Boolean(state.user.isPrivate);
  el('privacy-receipts-cb').checked = state.user.readReceipts !== false;
  el('privacy-presence-cb').checked = state.user.showPresence !== false;
  renderProfilePreview();
  renderSwatchActive();
  el('password-form').reset();
  el('profile-modal').classList.remove('hidden');
  loadBlockedUsersList();
  loadSessions();
  loadProfileSocial();
}

async function loadProfileSocial() {
  if (!state.user) return;
  try {
    const s = await api.getUserSocial(state.user.id);
    el('profile-followers-count').textContent = String(s.followersCount);
    el('profile-following-count').textContent = String(s.followingCount);
    el('preview-followers').textContent = String(s.followersCount);
    el('preview-following').textContent = String(s.followingCount);
    const rc = s.requestsCount || 0;
    el('profile-requests-count').textContent = String(rc);
    el('profile-requests-btn').classList.toggle('hidden', rc === 0);
  } catch {
    // profile counts are non-critical
  }
}

// --- FOLLOW LISTS (friend list modal) ---

function openFollowList(tab) {
  state.followListTab = ['followers', 'following', 'requests'].includes(tab) ? tab : 'followers';
  el('follow-list-modal').classList.remove('hidden');
  renderFollowTabs();
  loadFollowList();
}

function renderFollowTabs() {
  const tab = state.followListTab;
  el('follow-tab-followers').classList.toggle('active', tab === 'followers');
  el('follow-tab-following').classList.toggle('active', tab === 'following');
  el('follow-tab-requests').classList.toggle('active', tab === 'requests');
  el('follow-list-title').textContent =
    tab === 'followers' ? 'Followers' : tab === 'following' ? 'Following' : 'Follow requests';
}

async function loadFollowList() {
  if (!state.user) return;
  const listEl = el('follow-list');
  listEl.innerHTML = '<p class="muted-hint" style="padding:12px">Loading…</p>';
  try {
    const isRequests = state.followListTab === 'requests';
    const data = isRequests
      ? await api.getFollowRequests()
      : state.followListTab === 'followers'
        ? await api.getFollowers(state.user.id)
        : await api.getFollowing(state.user.id);
    listEl.innerHTML = '';
    if (!data.users.length) {
      const hint = isRequests
        ? 'No pending follow requests.'
        : state.followListTab === 'followers'
          ? 'No followers yet.'
          : 'You are not following anyone yet.';
      listEl.innerHTML = `<p class="muted-hint" style="padding:12px">${hint}</p>`;
      return;
    }
    for (const u of data.users) {
      const row = document.createElement('div');
      row.className = 'follow-row';

      const av = document.createElement('div');
      av.className = 'avatar';
      renderAvatar(av, u, true);

      const info = document.createElement('div');
      info.className = 'follow-row-info';
      const name = document.createElement('span');
      name.className = 'follow-row-name';
      name.textContent = u.displayName;
      const handle = document.createElement('span');
      handle.className = 'follow-row-handle';
      handle.textContent = `@${u.username}`;
      info.append(name, handle);

      const action = document.createElement('button');
      action.type = 'button';
      if (isRequests) {
        // Pending follow request: Accept / Decline instead of a follow toggle.
        const wrap = document.createElement('div');
        wrap.className = 'follow-request-actions';
        const acceptBtn = document.createElement('button');
        acceptBtn.type = 'button';
        acceptBtn.className = 'btn-primary btn-sm';
        acceptBtn.textContent = '✓ Accept';
        const declineBtn = document.createElement('button');
        declineBtn.type = 'button';
        declineBtn.className = 'btn-secondary btn-sm';
        declineBtn.textContent = 'Decline';
        acceptBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          try {
            await api.acceptFollowRequest(u.id);
            showToast('Follow request accepted.');
            loadFollowList();
            loadProfileSocial();
          } catch (err) {
            showToast(err.message);
          }
        });
        declineBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          try {
            await api.declineFollowRequest(u.id);
            showToast('Request declined.');
            loadFollowList();
            loadProfileSocial();
          } catch (err) {
            showToast(err.message);
          }
        });
        wrap.append(acceptBtn, declineBtn);
        row.append(av, info, wrap);
        row.addEventListener('click', () => {
          el('follow-list-modal').classList.add('hidden');
          startChatWithUser(u.id);
        });
        listEl.appendChild(row);
        continue;
      }
      action.className = u.isFollowing ? 'btn-secondary btn-sm' : 'btn-primary btn-sm';
      action.textContent = u.isFollowing ? 'Following' : 'Follow';
      action.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          const res = u.isFollowing ? await api.unfollowUser(u.id) : await api.followUser(u.id);
          u.isFollowing = res.following;
          action.textContent = res.following ? 'Following' : 'Follow';
          action.classList.toggle('btn-primary', !res.following);
          action.classList.toggle('btn-secondary', res.following);
          loadProfileSocial();
        } catch (err) {
          showToast(err.message);
        }
      });

      row.append(av, info, action);
      row.addEventListener('click', () => {
        el('follow-list-modal').classList.add('hidden');
        startChatWithUser(u.id);
      });
      listEl.appendChild(row);
    }
  } catch (err) {
    listEl.innerHTML = `<p class="muted-hint" style="padding:12px">${err.message}</p>`;
  }
}

// Follow state for the person in the open info drawer.
async function updateFollowSection(conv) {
  const sec = el('info-follow-section');
  if (!sec) return;
  const other = !conv.isGroup && conv.otherUser && !conv.otherUser.isBot ? conv.otherUser : null;
  if (!other) {
    sec.classList.add('hidden');
    state.followDrawerUserId = null;
    state.followDrawerState = null;
    return;
  }
  state.followDrawerUserId = other.id;
  sec.classList.remove('hidden');
  try {
    const s = await api.getUserSocial(other.id);
    if (state.followDrawerUserId !== other.id) return; // drawer moved on
    state.followDrawerState = s;
    el('follow-badge').classList.toggle('hidden', !s.isFollowedBy);
    el('follow-counts').textContent = `${s.followersCount} followers · ${s.followingCount} following`;
    const btn = el('follow-toggle-btn');
    btn.textContent = s.isFollowing ? 'Following ✓' : 'Follow';
    btn.classList.toggle('btn-primary', !s.isFollowing);
    btn.classList.toggle('btn-secondary', s.isFollowing);
  } catch {
    // non-critical
  }
}

function renderFollowDrawerState(s) {
  el('follow-badge').classList.toggle('hidden', !s.isFollowedBy);
  el('follow-counts').textContent = `${s.followersCount} followers · ${s.followingCount} following`;
  const btn = el('follow-toggle-btn');
  const actions = el('follow-request-actions');
  // Incoming follow request (private account) -> show Accept / Decline instead.
  const incoming = Boolean(s.hasRequestedMe);
  actions.classList.toggle('hidden', !incoming);
  btn.classList.toggle('hidden', incoming);
  if (incoming) return;
  btn.textContent = s.isFollowing
    ? 'Following ✓'
    : s.isRequested
      ? 'Requested — tap to cancel'
      : 'Follow';
  btn.classList.toggle('btn-primary', !s.isFollowing);
  btn.classList.toggle('btn-secondary', s.isFollowing);
}

function describeUserAgent(ua) {
  if (!ua) return 'Unknown device';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\//.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : /node|undici|axios|python|curl/i.test(ua)
              ? 'API client'
              : 'Browser';
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /Android/.test(ua)
      ? 'Android'
      : /iPhone|iPad|iPod/.test(ua)
        ? 'iOS'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'macOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  return os ? `${browser} on ${os}` : browser;
}

async function loadSessions() {
  const box = el('sessions-list');
  box.innerHTML = '<p class="muted-hint">Loading sessions…</p>';
  try {
    const data = await api.getSessions();
    const list = data.sessions || [];
    box.innerHTML = '';
    if (list.length === 0) {
      box.innerHTML = '<p class="muted-hint">No active sessions.</p>';
      return;
    }
    for (const s of list) {
      const row = document.createElement('div');
      row.className = 'blocked-row session-row';

      const info = document.createElement('div');
      info.className = 'session-info';
      const title = document.createElement('strong');
      title.textContent = describeUserAgent(s.userAgent);
      const sub = document.createElement('small');
      sub.textContent = `${s.current ? 'This device · ' : ''}Started ${relativeTime(s.createdAt)} · expires ${relativeTime(s.expiresAt)}`;
      info.append(title, sub);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-secondary';
      btn.textContent = s.current ? 'Sign out' : 'Revoke';
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          const res = await api.revokeSession(s.id);
          if (res.current) {
            el('profile-modal').classList.add('hidden');
            exitToAuth();
            showToast('Signed out of this device.');
          } else {
            await loadSessions();
            showToast('Session revoked.');
          }
        } catch (err) {
          btn.disabled = false;
          showToast(err.message);
        }
      });

      row.append(info, btn);
      box.appendChild(row);
    }
  } catch {
    box.innerHTML = '<p class="muted-hint">Unable to load sessions.</p>';
  }
}

async function loadBlockedUsersList() {
  const box = el('blocked-users-list');
  box.innerHTML = '';
  try {
    const data = await api.getBlockedUsers();
    const list = data.blocked || [];
    if (list.length === 0) {
      box.innerHTML = '<p class="muted-hint">No blocked users.</p>';
      return;
    }
    for (const u of list) {
      const row = document.createElement('div');
      row.className = 'blocked-row';
      const info = document.createElement('span');
      info.textContent = `${u.displayName} (@${u.username})`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-secondary';
      btn.textContent = 'Unblock';
      btn.addEventListener('click', async () => {
        await api.unblockUser(u.id);
        await loadBlockedUsersList();
        await loadConversations();
        showToast(`Unblocked @${u.username}`);
      });
      row.append(info, btn);
      box.appendChild(row);
    }
  } catch {
    box.innerHTML = '<p class="muted-hint">Unable to load blocked users.</p>';
  }
}

function openLightbox(url, caption) {
  el('lightbox-img').src = url;
  el('lightbox-caption').textContent = caption || '';
  el('lightbox').classList.remove('hidden');
}

function playNotificationChime() {
  if (!state.soundEnabled) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(784, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(1046.5, ctx.currentTime + 0.09);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.22);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.24);
    setTimeout(() => ctx.close().catch(() => {}), 350);
  } catch {
    // ignore autoplay restriction
  }
}

function notifyIncomingMessage(msg, requestPending = false) {
  const conv = findConv(msg.conversationId);
  if (conv?.mutedForMe) return; // per-chat mute silences sound + desktop alerts
  if (state.soundEnabled) playNotificationChime();
  if (!state.desktopEnabled || !document.hidden) return;
  if ('Notification' in window && Notification.permission === 'granted') {
    const title = requestPending
      ? `📩 Message request from ${msg.sender?.displayName || 'someone'}`
      : (msg.sender?.displayName || 'New message');
    new Notification(title, { body: previewText(msg), tag: `dm-${msg.conversationId}` });
  }
}

function updateNotifButtonUI() {
  const btn = el('notif-toggle-btn');
  if (!btn) return;
  const anyOn = state.soundEnabled || state.desktopEnabled;
  btn.classList.toggle('notif-on', anyOn);
  const perm = 'Notification' in window ? Notification.permission : 'unsupported';
  const denied = state.desktopEnabled && perm === 'denied';
  const needsPermission = state.desktopEnabled && perm === 'default';
  el('notif-denied-dot').classList.toggle('hidden', !denied);
  el('notif-perm-hint').classList.toggle('hidden', !denied);
  el('notif-perm-btn').classList.toggle('hidden', !needsPermission);
  el('notif-sound-cb').checked = state.soundEnabled;
  el('notif-desktop-cb').checked = state.desktopEnabled;
  btn.title = anyOn
    ? 'Notification settings'
    : 'Notifications are off — click to configure';
}

function updateMuteButton(conv) {
  const btn = el('mute-chat-btn');
  if (!btn) return;
  const muted = Boolean(conv?.mutedForMe);
  btn.textContent = muted ? '🔔 Unmute notifications' : '🔕 Mute notifications';
}

function updatePinArchiveButtons(conv) {
  const pinBtn = el('pin-chat-btn');
  const arcBtn = el('archive-chat-btn');
  if (pinBtn) pinBtn.textContent = conv?.pinnedForMe ? '📍 Unpin chat' : '📌 Pin chat';
  if (arcBtn) arcBtn.textContent = conv?.archivedForMe ? '📤 Unarchive chat' : '🗃️ Archive chat';
}

function updateThemePicker(conv) {
  const current = conv?.theme || 'default';
  document.querySelectorAll('#theme-picker .theme-swatch').forEach((b) => {
    b.classList.toggle('active', b.dataset.theme === current);
  });
}

// Per-conversation background theme (shared by everyone in the chat).
function applyChatTheme(theme) {
  const view = el('chat-view');
  if (!view) return;
  view.setAttribute('data-chat-theme', theme || 'default');
}

// --- WEB PUSH SUBSCRIPTIONS ---

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) output[i] = raw.charCodeAt(i);
  return output;
}

async function syncPushSubscription() {
  if (!state.desktopEnabled || !state.user) return null;
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null;
  if (!('Notification' in window) || Notification.permission !== 'granted') return null;
  try {
    const reg = await navigator.serviceWorker.ready;
    const existing = await reg.pushManager.getSubscription();
    if (existing) {
      // Re-assigns the endpoint to the signed-in user (handles account switches).
      await api.pushSubscribe(existing.toJSON()).catch(() => {});
      return existing;
    }
    const { publicKey } = await api.getPushPublicKey();
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey)
    });
    await api.pushSubscribe(sub.toJSON());
    return sub;
  } catch {
    return null;
  }
}

async function unsubscribePush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    if (sub) {
      await api.pushUnsubscribe(sub.endpoint).catch(() => {});
      await sub.unsubscribe().catch(() => {});
    }
  } catch {
    // ignore
  }
}

function toggleInfoDrawer(forceState = null) {
  const next = forceState !== null ? forceState : !state.infoDrawerOpen;
  state.infoDrawerOpen = next;
  el('chat-info-drawer').classList.toggle('hidden', !next);
  if (next && state.activeConvId) {
    const conv = state.conversations.find((c) => c.id === state.activeConvId);
    populateInfoDrawer(conv);
  }
}

function populateInfoDrawer(conv) {
  if (!conv) return;
  const disp = getConvDisplay(conv);
  renderAvatar(el('info-avatar'), disp.avatarUser, false);
  el('info-title').textContent = disp.title;
  el('info-subtitle').textContent = conv.isGroup ? disp.subtitle : (conv.otherUser?.bio || disp.subtitle);

  el('chat-search-input').value = '';
  el('chat-search-results').innerHTML = '';
  el('chat-folder-select').value = conv.folderForMe || '';

  const membersSec = el('info-members-section');
  const membersList = el('info-members-list');
  if (conv.isGroup && Array.isArray(conv.members)) {
    membersSec.classList.remove('hidden');
    membersList.innerHTML = '';
    for (const m of conv.members) {
      const row = document.createElement('div');
      row.className = 'member-mini';
      const av = document.createElement('div');
      av.className = 'avatar';
      renderAvatar(av, m, true);
      const label = document.createElement('span');
      label.textContent = `${m.displayName} (@${m.username})`;
      row.append(av, label);
      membersList.appendChild(row);
    }
  } else {
    membersSec.classList.add('hidden');
  }

  updateMuteButton(conv);
  updatePinArchiveButtons(conv);
  updateThemePicker(conv);
  updateFollowSection(conv);

  const blockSec = el('info-block-section');
  const blockBtn = el('block-toggle-btn');
  if (!conv.isGroup && conv.otherUser && !conv.otherUser.isBot) {
    blockSec.classList.remove('hidden');
    const isBlockedByMe = Boolean(conv.blockState?.blockedByMe);
    blockBtn.textContent = isBlockedByMe ? `Unblock @${conv.otherUser.username}` : `Block @${conv.otherUser.username}`;
    blockBtn.className = isBlockedByMe ? 'btn-secondary' : 'btn-danger';
  } else {
    blockSec.classList.add('hidden');
  }

  loadSharedMedia(conv.id);
}

async function loadSharedMedia(convId) {
  const grid = el('shared-photos-grid');
  const audioList = el('shared-audio-list');
  grid.innerHTML = '';
  audioList.innerHTML = '';
  try {
    const data = await api.getSharedMedia(convId);
    const items = data.items || [];
    const photos = items.filter((m) => m.type === 'image' && m.media);
    const audios = items.filter((m) => m.type === 'audio' && m.media);

    if (photos.length === 0) {
      grid.innerHTML = '<p class="muted-hint" style="grid-column:1/-1">No shared photos yet.</p>';
    } else {
      for (const p of photos) {
        const img = document.createElement('img');
        img.src = p.media.url;
        img.alt = p.body || 'Shared photo';
        img.loading = 'lazy';
        img.addEventListener('click', () => openLightbox(p.media.url, p.body));
        grid.appendChild(img);
      }
    }

    if (audios.length === 0) {
      audioList.innerHTML = '<p class="muted-hint">No voice or audio messages yet.</p>';
    } else {
      for (const a of audios) {
        const card = document.createElement('div');
        card.className = 'shared-audio-card';
        card.appendChild(createVoicePlayerEl(a.media));
        audioList.appendChild(card);
      }
    }
  } catch {
    // ignore
  }
}

function runInChatSearch(query) {
  const box = el('chat-search-results');
  box.innerHTML = '';
  const q = query.trim().toLowerCase();
  if (!q || !state.activeConvId) return;

  const msgs = (state.messagesByConv.get(state.activeConvId) || [])
    .filter((m) => !m.isDeleted && m.body && m.body.toLowerCase().includes(q));

  if (msgs.length === 0) {
    box.innerHTML = '<p class="muted-hint">No matching messages.</p>';
    return;
  }

  for (const m of msgs.slice(-20).reverse()) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'search-hit';
    const who = m.senderId === state.user.id ? 'You' : (m.sender?.displayName || 'Peer');
    btn.textContent = `${who} (${formatClock(m.createdAt)}): ${m.body}`;
    btn.addEventListener('click', () => {
      toggleInfoDrawer(false);
      showToast(`Found: "${m.body.slice(0, 60)}"`);
    });
    box.appendChild(btn);
  }
}

const callManager = new CallManager({
  sendSignal: (payload) => {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(payload));
    }
  },
  onToast: (msg) => showToast(msg),
  onStateChange: (info) => {
    const overlay = el('call-overlay');
    if (info.status === 'idle') {
      overlay.classList.add('hidden');
      el('call-remote-video').srcObject = null;
      el('call-local-video').srcObject = null;
      return;
    }
    overlay.classList.remove('hidden');
    if (info.peerUser) {
      renderAvatar(el('call-peer-avatar'), info.peerUser, false);
      el('call-peer-name').textContent = info.peerUser.displayName;
    }
    if (info.durationText !== undefined) {
      el('call-status-text').textContent = info.durationText;
    }
    const isRinging = info.status === 'ringing';
    el('call-ringing-controls').classList.toggle('hidden', !isRinging);
    el('call-active-controls').classList.toggle('hidden', isRinging);
    el('call-cam-btn').classList.toggle('hidden', info.callType !== 'video');
    el('call-mute-btn').classList.toggle('off', info.micMuted);
    el('call-cam-btn').classList.toggle('off', info.camOff);

    const isVideoConnected = info.callType === 'video' && info.status === 'connected';
    el('call-remote-video').classList.toggle('hidden', !isVideoConnected);
    el('call-local-video').classList.toggle('hidden', info.callType !== 'video' || !info.localStream);
    el('call-avatar-card').classList.toggle('hidden', isVideoConnected);

    if (info.remoteStream && el('call-remote-video').srcObject !== info.remoteStream) {
      el('call-remote-video').srcObject = info.remoteStream;
    }
    if (info.localStream && el('call-local-video').srcObject !== info.localStream) {
      el('call-local-video').srcObject = info.localStream;
    }
  }
});

// --- EVENT WIRING ---

function init() {
  applyTheme(state.theme);
  updateNotifButtonUI();

  // WebRTC call buttons
  el('audio-call-btn').addEventListener('click', () => {
    const conv = state.conversations.find((c) => c.id === state.activeConvId);
    if (conv && !conv.isGroup && conv.otherUser) callManager.startCall(conv.id, conv.otherUser, 'audio');
  });
  el('video-call-btn').addEventListener('click', () => {
    const conv = state.conversations.find((c) => c.id === state.activeConvId);
    if (conv && !conv.isGroup && conv.otherUser) callManager.startCall(conv.id, conv.otherUser, 'video');
  });
  el('call-accept-btn').addEventListener('click', () => callManager.acceptIncoming());
  el('call-decline-btn').addEventListener('click', () => callManager.declineIncoming());
  el('call-hangup-btn').addEventListener('click', () => callManager.hangUp());
  el('call-mute-btn').addEventListener('click', () => callManager.toggleMute());
  el('call-cam-btn').addEventListener('click', () => callManager.toggleCamera());

  // PWA Service Worker & Install prompt
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
    // A notification click in the SW tells an already-open window which chat
    // to open.
    navigator.serviceWorker.addEventListener('message', (event) => {
      const data = event.data || {};
      if (data.type === 'open-conversation' && data.url && state.user) {
        try {
          const u = new URL(data.url, location.origin);
          const convId = u.searchParams.get('conv');
          if (convId) openConversation(convId);
        } catch {
          // ignore malformed urls
        }
      }
    });
  }
  let deferredInstallPrompt = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    el('install-app-btn').classList.remove('hidden');
  });
  el('install-app-btn').addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice.catch(() => {});
    deferredInstallPrompt = null;
    el('install-app-btn').classList.add('hidden');
  });

  // Block / Unblock controls
  const togglePeerBlock = async () => {
    const conv = state.conversations.find((c) => c.id === state.activeConvId);
    if (!conv || conv.isGroup || !conv.otherUser) return;
    try {
      if (conv.blockState?.blockedByMe) {
        await api.unblockUser(conv.otherUser.id);
        showToast(`Unblocked @${conv.otherUser.username}`);
      } else {
        await api.blockUser(conv.otherUser.id);
        showToast(`Blocked @${conv.otherUser.username}`);
      }
      await loadConversations();
      const updated = state.conversations.find((c) => c.id === state.activeConvId);
      if (updated) {
        syncBlockedUI(updated);
        if (state.infoDrawerOpen) populateInfoDrawer(updated);
      }
    } catch (err) {
      showToast(err.message);
    }
  };
  el('block-toggle-btn').addEventListener('click', togglePeerBlock);
  el('unblock-inline-btn').addEventListener('click', togglePeerBlock);

  // Copy invite link
  const copyInviteLink = async () => {
    const url = window.location.origin;
    try {
      await navigator.clipboard.writeText(url);
      showToast('App link copied! Send it to friends so they can Sign Up.');
    } catch {
      showToast(`Share this link: ${url}`);
    }
  };
  el('empty-invite-btn').addEventListener('click', copyInviteLink);
  el('modal-invite-btn').addEventListener('click', copyInviteLink);

  // Auth tabs & password toggles
  el('tab-login').addEventListener('click', () => switchAuthTab('login'));
  el('tab-signup').addEventListener('click', () => switchAuthTab('signup'));
  document.querySelectorAll('.toggle-pass').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = el(btn.dataset.target);
      const isPass = target.type === 'password';
      target.type = isPass ? 'text' : 'password';
      btn.textContent = isPass ? 'Hide' : 'Show';
    });
  });
  el('signup-password').addEventListener('input', (e) => updatePasswordStrength(e.target.value));

  el('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    showAuthError('');
    try {
      const data = await api.login(el('login-identifier').value, el('login-password').value);
      enterApp(data.user);
    } catch (err) {
      showAuthError(err.message);
    }
  });

  el('signup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    showAuthError('');
    try {
      const data = await api.signup({
        displayName: el('signup-display').value,
        username: el('signup-username').value,
        email: el('signup-email').value,
        password: el('signup-password').value
      });
      if (data.verificationRequired) {
        // Email verification enabled: show the OTP step (no account yet).
        state.pendingSignup = { pendingId: data.pendingId, email: data.email };
        el('otp-email-label').textContent = data.email;
        el('signup-form').classList.add('hidden');
        el('otp-section').classList.remove('hidden');
        el('otp-code').value = '';
        startOtpResendCooldown(60);
        showAuthError('');
        el('otp-code').focus();
        return;
      }
      enterApp(data.user);
    } catch (err) {
      showAuthError(err.message);
    }
  });

  // ---- Email OTP verification step ----
  function startOtpResendCooldown(seconds) {
    const btn = el('otp-resend-btn');
    let left = seconds;
    btn.disabled = true;
    btn.textContent = `Resend in ${left}s`;
    const timer = setInterval(() => {
      left -= 1;
      if (left <= 0 || !state.pendingSignup) {
        clearInterval(timer);
        btn.disabled = false;
        btn.textContent = 'Resend code';
        return;
      }
      btn.textContent = `Resend in ${left}s`;
    }, 1000);
  }

  async function submitOtpVerification() {
    if (!state.pendingSignup) return;
    const code = el('otp-code').value.trim();
    if (!/^\d{6}$/.test(code)) {
      showAuthError('Enter the 6-digit verification code.');
      return;
    }
    showAuthError('');
    const btn = el('otp-verify-btn');
    btn.disabled = true;
    try {
      const data = await api.verifyOtp(state.pendingSignup.pendingId, code);
      state.pendingSignup = null;
      enterApp(data.user);
    } catch (err) {
      showAuthError(err.message);
      btn.disabled = false;
    }
  }

  el('otp-verify-btn').addEventListener('click', submitOtpVerification);
  el('otp-code').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitOtpVerification();
    }
  });
  el('otp-resend-btn').addEventListener('click', async () => {
    if (!state.pendingSignup) return;
    showAuthError('');
    try {
      await api.resendOtp(state.pendingSignup.email);
      startOtpResendCooldown(60);
      showToast('Verification code resent.');
    } catch (err) {
      showAuthError(err.message);
    }
  });
  el('otp-back-btn').addEventListener('click', () => {
    state.pendingSignup = null;
    el('otp-section').classList.add('hidden');
    el('otp-code').value = '';
    el('signup-form').classList.remove('hidden');
    showAuthError('');
    el('signup-email').focus();
  });

  // Top sidebar actions
  // Notification settings popover (sound vs desktop, permission handling)
  const notifPopover = el('notif-popover');
  el('notif-toggle-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    updateNotifButtonUI();
    notifPopover.classList.toggle('hidden');
  });
  el('notif-sound-cb').addEventListener('change', (e) => {
    state.soundEnabled = e.target.checked;
    localStorage.setItem('instadm_sound', state.soundEnabled ? 'on' : 'off');
    updateNotifButtonUI();
    if (state.soundEnabled) playNotificationChime();
  });
  el('notif-desktop-cb').addEventListener('change', async (e) => {
    state.desktopEnabled = e.target.checked;
    localStorage.setItem('instadm_desktop', state.desktopEnabled ? 'on' : 'off');
    if (state.desktopEnabled) {
      if ('Notification' in window && Notification.permission === 'default') {
        await Notification.requestPermission().catch(() => {});
      }
      await syncPushSubscription();
    } else {
      await unsubscribePush();
    }
    updateNotifButtonUI();
    showToast(state.desktopEnabled ? 'Desktop alerts enabled.' : 'Desktop alerts disabled.');
  });
  el('notif-perm-btn').addEventListener('click', async () => {
    if (!('Notification' in window)) return;
    await Notification.requestPermission().catch(() => {});
    if (Notification.permission === 'granted') await syncPushSubscription();
    updateNotifButtonUI();
  });
  el('theme-toggle-btn').addEventListener('click', () => {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  });
  el('logout-btn').addEventListener('click', async () => {
    await api.logout().catch(() => {});
    exitToAuth();
  });
  el('new-chat-btn').addEventListener('click', openNewChatModal);
  el('empty-new-chat-btn').addEventListener('click', openNewChatModal);

  // Inbox tabs (Chats / Message Requests)
  el('inbox-tab-chats').addEventListener('click', () => switchInboxTab('chats'));
  el('inbox-tab-requests').addEventListener('click', () => switchInboxTab('requests'));

  // Folder chips (All / Friends / Work / Muted)
  for (const chip of el('folder-tabs').querySelectorAll('.folder-chip')) {
    chip.addEventListener('click', () => {
      state.folderTab = chip.dataset.folder;
      for (const c of el('folder-tabs').querySelectorAll('.folder-chip')) {
        const active = c === chip;
        c.classList.toggle('active', active);
        c.setAttribute('aria-selected', String(active));
      }
      renderConversationList();
    });
  }

  // Move the active chat into a folder (info drawer)
  el('chat-folder-select').addEventListener('change', async (e) => {
    const conv = findConv(state.activeConvId);
    if (!conv) return;
    const folder = e.target.value || null;
    try {
      const res = await api.setConversationFolder(conv.id, folder);
      conv.folderForMe = res.folder;
      renderConversationList();
      showToast(res.folder
        ? `Moved to ${res.folder === 'friends' ? 'Friends' : 'Work'}.`
        : 'Removed from folder.');
    } catch (err) {
      showToast(err.message);
      e.target.value = conv.folderForMe || '';
    }
  });

  // Edit mode: cancel button
  el('edit-cancel-btn').addEventListener('click', cancelEditMessage);

  // Schedule message (text-only, pick a future time)
  const toLocalInputValue = (d) => {
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  el('schedule-btn').addEventListener('click', () => {
    if (!state.activeConvId) return;
    const body = el('message-input').value.trim();
    if (!body) {
      showToast('Type a message first, then schedule it.');
      return;
    }
    if (!el('staged-media-banner').classList.contains('hidden')) {
      showToast('Scheduled sending supports text messages only.');
      return;
    }
    const d = new Date(Date.now() + 60 * 60 * 1000);
    d.setSeconds(0, 0);
    el('schedule-time').value = toLocalInputValue(d);
    el('schedule-time').min = toLocalInputValue(new Date());
    el('schedule-popover').classList.remove('hidden');
    el('schedule-time').focus();
  });
  el('schedule-dismiss').addEventListener('click', () => {
    el('schedule-popover').classList.add('hidden');
  });
  el('schedule-confirm').addEventListener('click', async () => {
    if (!state.activeConvId) return;
    const body = el('message-input').value.trim();
    const ts = new Date(el('schedule-time').value).getTime();
    if (!body) {
      showToast('Type a message first, then schedule it.');
      return;
    }
    if (!Number.isFinite(ts) || ts <= Date.now()) {
      showToast('Pick a future time.');
      return;
    }
    try {
      const convId = state.activeConvId;
      await api.scheduleMessage(convId, body, ts);
      el('schedule-popover').classList.add('hidden');
      el('message-input').value = '';
      el('message-input').dispatchEvent(new Event('input'));
      showToast(`Scheduled for ${new Date(ts).toLocaleString([], {
        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
      })}`);
      await fetchScheduled(convId);
      renderMessages();
    } catch (err) {
      showToast(err.message);
    }
  });

  // Pin chat to top
  el('pin-chat-btn').addEventListener('click', async () => {
    const conv = findConv(state.activeConvId);
    if (!conv) return;
    const next = !conv.pinnedForMe;
    try {
      await api.setPin(conv.id, next);
      conv.pinnedForMe = next;
      updatePinArchiveButtons(conv);
      await loadConversations();
      showToast(next ? 'Chat pinned to top.' : 'Chat unpinned.');
    } catch (err) {
      showToast(err.message);
    }
  });

  // Archive chat (moves it out of the inbox; opening it brings it back)
  el('archive-chat-btn').addEventListener('click', async () => {
    const conv = findConv(state.activeConvId);
    if (!conv) return;
    const next = !conv.archivedForMe;
    try {
      await api.setArchive(conv.id, next);
      conv.archivedForMe = next;
      if (next) {
        state.conversations = state.conversations.filter((c) => c.id !== conv.id);
        state.archived = state.archived.filter((c) => c.id !== conv.id);
        closeActiveToEmpty();
        showToast('Chat archived — find it under “Archived”.');
      } else {
        state.archived = state.archived.filter((c) => c.id !== conv.id);
        showToast('Chat unarchived.');
      }
      await loadConversations();
      if (state.inboxView === 'archived') await loadArchived();
      updatePinArchiveButtons(next ? null : conv);
    } catch (err) {
      showToast(err.message);
    }
  });

  // Chat theme swatches (shared background for the conversation)
  el('theme-picker').addEventListener('click', async (e) => {
    const btn = e.target.closest('.theme-swatch');
    if (!btn) return;
    const conv = findConv(state.activeConvId);
    if (!conv) return;
    const theme = btn.dataset.theme;
    try {
      const res = await api.setChatTheme(conv.id, theme);
      conv.theme = res.theme ?? null;
      applyChatTheme(conv.theme);
      updateThemePicker(conv);
    } catch (err) {
      showToast(err.message);
    }
  });

  // Follow lists (friend list modal)
  el('profile-followers-btn').addEventListener('click', () => openFollowList('followers'));
  el('profile-following-btn').addEventListener('click', () => openFollowList('following'));
  el('profile-requests-btn').addEventListener('click', () => openFollowList('requests'));
  el('close-follow-list-modal').addEventListener('click', () => el('follow-list-modal').classList.add('hidden'));
  el('close-forward-modal').addEventListener('click', () => {
    el('forward-modal').classList.add('hidden');
    state.forwardMsg = null;
  });
  el('follow-tab-followers').addEventListener('click', () => {
    state.followListTab = 'followers';
    renderFollowTabs();
    loadFollowList();
  });
  el('follow-tab-following').addEventListener('click', () => {
    state.followListTab = 'following';
    renderFollowTabs();
    loadFollowList();
  });
  el('follow-tab-requests').addEventListener('click', () => {
    state.followListTab = 'requests';
    renderFollowTabs();
    loadFollowList();
  });

  // Follow/unfollow the person in the info drawer
  el('follow-toggle-btn').addEventListener('click', async () => {
    const targetId = state.followDrawerUserId;
    if (!targetId) return;
    const btn = el('follow-toggle-btn');
    btn.disabled = true;
    try {
      const s = state.followDrawerState;
      // Following, or waiting on a request -> unfollow cancels both.
      const res = s?.isFollowing || s?.isRequested
        ? await api.unfollowUser(targetId)
        : await api.followUser(targetId);
      state.followDrawerState = res;
      renderFollowDrawerState(res);
      loadProfileSocial();
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  // Accept / decline an incoming follow request (private accounts)
  async function respondToFollowRequest(accepted) {
    const targetId = state.followDrawerUserId;
    if (!targetId) return;
    try {
      if (accepted) await api.acceptFollowRequest(targetId);
      else await api.declineFollowRequest(targetId);
      showToast(accepted ? 'Follow request accepted.' : 'Request declined.');
      const s = await api.getUserSocial(targetId);
      state.followDrawerState = s;
      renderFollowDrawerState(s);
      loadProfileSocial();
      if (state.followListTab === 'requests' && !el('follow-list-modal').classList.contains('hidden')) {
        loadFollowList();
      }
    } catch (err) {
      showToast(err.message);
    }
  }
  el('follow-accept-btn').addEventListener('click', () => respondToFollowRequest(true));
  el('follow-decline-btn').addEventListener('click', () => respondToFollowRequest(false));

  // Per-chat mute toggle
  el('mute-chat-btn').addEventListener('click', async () => {
    const conv = findConv(state.activeConvId);
    if (!conv) return;
    const next = !conv.mutedForMe;
    try {
      await api.toggleMute(conv.id, next);
      conv.mutedForMe = next;
      updateMuteButton(conv);
      renderConversationList();
      showToast(next ? 'Chat muted — no sounds or desktop alerts.' : 'Chat unmuted.');
    } catch (err) {
      showToast(err.message);
    }
  });

  // Chat actions: clear all messages / delete chat for me
  el('clear-chat-btn').addEventListener('click', async () => {
    const convId = state.activeConvId;
    if (!convId) return;
    const ok = confirm(
      'Clear all messages in this chat for everyone?\n\nEvery message will be unsent — this cannot be undone.'
    );
    if (!ok) return;
    try {
      await api.clearChat(convId);
      state.messagesByConv.set(convId, []);
      if (state.activeConvId === convId) renderMessages();
      await loadConversations();
      if (state.infoDrawerOpen && state.activeConvId === convId) loadSharedMedia(convId);
      showToast('Chat cleared — all messages unsent.');
    } catch (err) {
      showToast(err.message);
    }
  });

  el('delete-chat-btn').addEventListener('click', async () => {
    const convId = state.activeConvId;
    if (!convId) return;
    const ok = confirm(
      'Delete this chat from your inbox?\n\nThe other person keeps their copy — it will reappear if they send you a new message.'
    );
    if (!ok) return;
    try {
      await api.deleteChat(convId);
      state.conversations = state.conversations.filter((c) => c.id !== convId);
      state.requests = state.requests.filter((c) => c.id !== convId);
      state.messagesByConv.delete(convId);
      closeActiveToEmpty();
      renderRequests();
      updateRequestsBadge();
      showToast('Chat deleted from your inbox.');
    } catch (err) {
      showToast(err.message);
    }
  });

  // Message request banner actions
  el('request-accept-btn').addEventListener('click', () => {
    if (state.activeConvId) acceptRequest(state.activeConvId);
  });
  el('request-decline-btn').addEventListener('click', () => {
    if (state.activeConvId) declineRequest(state.activeConvId);
  });
  el('request-block-btn').addEventListener('click', () => {
    const conv = state.activeConvId ? findConv(state.activeConvId) : null;
    if (conv) blockRequestSender(conv);
  });
  el('close-new-chat').addEventListener('click', closeNewChatModal);
  el('mode-dm-btn').addEventListener('click', () => setNewChatMode('dm'));
  el('mode-group-btn').addEventListener('click', () => setNewChatMode('group'));
  el('group-title-input').addEventListener('input', updateGroupCreateState);
  el('create-group-submit').addEventListener('click', async () => {
    const title = el('group-title-input').value.trim();
    const memberIds = Array.from(state.selectedGroupMembers);
    try {
      const data = await api.createGroup(title, memberIds);
      await loadConversations();
      await openConversation(data.conversation.id);
      closeNewChatModal();
    } catch (err) {
      showToast(err.message);
    }
  });

  // Note modal
  el('close-note-modal').addEventListener('click', () => el('note-modal').classList.add('hidden'));
  el('note-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api.saveNote(el('note-input').value);
      el('note-modal').classList.add('hidden');
      await loadNotes();
      showToast('Note shared for 24 hours.');
    } catch (err) {
      showToast(err.message);
    }
  });
  el('delete-note-btn').addEventListener('click', async () => {
    try {
      await api.deleteNote();
      el('note-modal').classList.add('hidden');
      await loadNotes();
      showToast('Note deleted.');
    } catch (err) {
      showToast(err.message);
    }
  });

  el('mobile-back-btn').addEventListener('click', () => {
    el('chat-view').classList.remove('mobile-chat-open');
    const active = state.conversations.find((c) => c.id === state.activeConvId);
    if (active?.vanishMode) api.clearVanish(active.id).catch(() => {});
  });

  // Vanish mode & Details drawer
  const handleVanishToggle = async (forceVal = null) => {
    if (!state.activeConvId) return;
    const conv = state.conversations.find((c) => c.id === state.activeConvId);
    const nextVal = forceVal !== null ? forceVal : !Boolean(conv?.vanishMode);
    try {
      await api.toggleVanish(state.activeConvId, nextVal);
    } catch (err) {
      showToast(err.message);
    }
  };
  el('vanish-toggle-btn').addEventListener('click', () => handleVanishToggle());
  el('vanish-off-inline').addEventListener('click', () => handleVanishToggle(false));
  el('info-drawer-btn').addEventListener('click', () => toggleInfoDrawer());
  el('close-info-drawer').addEventListener('click', () => toggleInfoDrawer(false));
  el('chat-search-input').addEventListener('input', (e) => runInChatSearch(e.target.value));
  el('media-tab-photos').addEventListener('click', () => {
    el('media-tab-photos').classList.add('active');
    el('media-tab-audio').classList.remove('active');
    el('shared-photos-grid').classList.remove('hidden');
    el('shared-audio-list').classList.add('hidden');
  });
  el('media-tab-audio').addEventListener('click', () => {
    el('media-tab-audio').classList.add('active');
    el('media-tab-photos').classList.remove('active');
    el('shared-audio-list').classList.remove('hidden');
    el('shared-photos-grid').classList.add('hidden');
  });

  // Sidebar live search (filters convs + finds users)
  let searchTimeout = null;
  el('sidebar-search').addEventListener('input', () => {
    renderConversationList();
    renderRequests();
    const q = el('sidebar-search').value.trim();
    clearTimeout(searchTimeout);
    if (!q) {
      el('user-search-results').classList.add('hidden');
      return;
    }
    searchTimeout = setTimeout(async () => {
      try {
        const data = await api.searchUsers(q);
        const box = el('user-search-results');
        box.innerHTML = '';
        if (data.users.length) {
          for (const u of data.users) box.appendChild(buildUserRow(u));
          box.classList.remove('hidden');
        } else {
          box.classList.add('hidden');
        }
      } catch {
        // ignore
      }
    }, 180);
  });

  el('modal-user-search').addEventListener('input', (e) => {
    populateModalUsers(e.target.value.trim());
  });

  // Profile & security modal
  el('open-profile-btn').addEventListener('click', openProfileModal);
  el('close-profile-modal').addEventListener('click', () => el('profile-modal').classList.add('hidden'));
  el('change-avatar-btn').addEventListener('click', () => el('avatar-file-input').click());
  el('avatar-file-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const data = await api.uploadAvatar(file);
      state.user = data.user;
      renderAvatar(el('me-avatar'), state.user, false);
      renderAvatar(el('profile-modal-avatar'), state.user, false);
      renderProfilePreview();
      showToast('Profile photo updated.');
    } catch (err) {
      showToast(err.message);
    }
  });
  el('profile-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const data = await api.updateProfile(el('profile-display-name').value, el('profile-bio').value);
      state.user = data.user;
      el('me-display').textContent = state.user.displayName;
      showToast('Profile saved.');
    } catch (err) {
      showToast(err.message);
    }
  });

  // Privacy toggles (private account, read receipts, presence)
  async function applyPrivacyFlag(field, value, cb) {
    cb.disabled = true;
    try {
      const data = await api.patchProfile({ [field]: value });
      state.user = data.user;
      renderProfilePreview(); // live badge in the preview card
      showToast('Privacy setting saved.');
    } catch (err) {
      showToast(err.message);
      cb.checked = !value; // revert on failure
    } finally {
      cb.disabled = false;
    }
  }
  el('privacy-private-cb').addEventListener('change', (e) => applyPrivacyFlag('isPrivate', e.target.checked, e.target));
  el('privacy-receipts-cb').addEventListener('change', (e) => applyPrivacyFlag('readReceipts', e.target.checked, e.target));
  el('privacy-presence-cb').addEventListener('change', (e) => applyPrivacyFlag('showPresence', e.target.checked, e.target));

  // Live preview: typing name/bio updates the card instantly
  el('profile-display-name').addEventListener('input', renderProfilePreview);
  el('profile-bio').addEventListener('input', renderProfilePreview);

  // Accent color swatches
  const swatchWrap = el('avatar-color-swatches');
  AVATAR_SWATCHES.forEach((gradient) => {
    const swatch = document.createElement('button');
    swatch.type = 'button';
    swatch.className = 'color-swatch';
    swatch.style.background = gradient;
    swatch.title = 'Use this accent color';
    swatch.addEventListener('click', async () => {
      if (!state.user || state.user.avatarColor === gradient) return;
      try {
        const data = await api.patchProfile({ avatarColor: gradient });
        state.user = data.user;
        renderAvatar(el('me-avatar'), state.user, false);
        renderAvatar(el('profile-modal-avatar'), state.user, false);
        renderProfilePreview();
        renderSwatchActive();
        showToast('Accent color updated.');
      } catch (err) {
        showToast(err.message);
      }
    });
    swatchWrap.appendChild(swatch);
  });
  el('password-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api.updatePassword(el('current-password').value, el('new-password').value);
      el('password-form').reset();
      showToast('Password updated. Other sessions signed out.');
    } catch (err) {
      showToast(err.message);
    }
  });
  el('logout-all-btn').addEventListener('click', async () => {
    await api.logoutAll().catch(() => {});
    el('profile-modal').classList.add('hidden');
    exitToAuth();
  });

  // Hard account deletion (password-confirmed)
  el('delete-account-btn').addEventListener('click', async () => {
    const pw = el('delete-account-password').value;
    if (!pw) {
      showToast('Enter your password to confirm deletion.');
      el('delete-account-password').focus();
      return;
    }
    const ok = confirm(
      'Delete your account FOREVER?\n\nAll your messages, media, notes, blocks and sessions will be permanently deleted. This cannot be undone.'
    );
    if (!ok) return;
    const btn = el('delete-account-btn');
    btn.disabled = true;
    try {
      await api.deleteAccount(pw);
      el('profile-modal').classList.add('hidden');
      exitToAuth();
      showToast('Your account has been permanently deleted.');
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      el('delete-account-password').value = '';
    }
  });

  // Composer & media
  el('composer-form').addEventListener('submit', handleSendSubmit);
  el('message-input').addEventListener('input', () => {
    updateComposerButtons();
    sendTyping(true);
    clearTimeout(state.typingTimer);
    state.typingTimer = setTimeout(() => sendTyping(false), 1800);
  });

  el('heart-quick-btn').addEventListener('click', async () => {
    if (!state.activeConvId) return;
    try {
      await api.sendText(state.activeConvId, '❤️', state.replyTo?.id || null);
      clearReply();
    } catch (err) {
      showToast(err.message);
    }
  });

  el('cancel-reply-btn').addEventListener('click', clearReply);
  el('cancel-media-btn').addEventListener('click', clearStagedMedia);

  el('image-upload-btn').addEventListener('click', () => el('image-file-input').click());
  el('image-file-input').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) stageMedia('image', file);
  });

  el('audio-upload-btn').addEventListener('click', () => el('audio-file-input').click());
  el('audio-file-input').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) stageMedia('audio', file);
  });

  el('file-upload-btn').addEventListener('click', () => el('file-file-input').click());
  el('file-file-input').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) stageMedia('file', file);
    e.target.value = '';
  });

  // Clipboard image paste
  el('message-input').addEventListener('paste', (e) => {
    const items = e.clipboardData?.items || [];
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          stageMedia('image', file);
          break;
        }
      }
    }
  });

  // Drag & drop image onto chat pane
  const chatPane = el('chat-pane');
  chatPane.addEventListener('dragover', (e) => {
    if (!state.activeConvId) return;
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      el('drop-overlay').classList.remove('hidden');
    }
  });
  chatPane.addEventListener('dragleave', (e) => {
    if (e.target === chatPane || !chatPane.contains(e.relatedTarget)) {
      el('drop-overlay').classList.add('hidden');
    }
  });
  chatPane.addEventListener('drop', (e) => {
    e.preventDefault();
    el('drop-overlay').classList.add('hidden');
    if (!state.activeConvId) return;
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    if (file.type.startsWith('image/')) stageMedia('image', file);
    else if (file.type.startsWith('audio/')) stageMedia('audio', file);
    else stageMedia('file', file);
  });

  // Emoji popover
  const emojiPopover = el('emoji-popover');
  for (const emoji of QUICK_EMOJIS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = emoji;
    btn.addEventListener('click', () => {
      const inp = el('message-input');
      inp.value += emoji;
      inp.focus();
      updateComposerButtons();
    });
    emojiPopover.appendChild(btn);
  }
  el('emoji-toggle-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    emojiPopover.classList.toggle('hidden');
  });

  // Voice recorder controls
  el('mic-btn').addEventListener('click', startVoiceRecording);
  el('rec-cancel-btn').addEventListener('click', () => finishVoiceRecording(true));
  el('rec-send-btn').addEventListener('click', () => finishVoiceRecording(false));

  // Lightbox
  el('lightbox-close').addEventListener('click', () => el('lightbox').classList.add('hidden'));
  el('lightbox').addEventListener('click', (e) => {
    if (e.target === el('lightbox')) el('lightbox').classList.add('hidden');
  });

  // Global click dismisses popovers
  document.addEventListener('click', () => {
    emojiPopover.classList.add('hidden');
    el('notif-popover').classList.add('hidden');
    document.querySelectorAll('.react-picker').forEach((p) => p.remove());
  });

  // Check existing session
  api.me()
    .then(async (data) => {
      enterApp(data.user);
      await handleDeepLink();
    })
    .catch(() => {
      el('auth-view').classList.remove('hidden');
    });
}

// Open a conversation pushed from a Web Push notification (?conv=ID or a
// notificationclick postMessage).
async function handleDeepLink() {
  try {
    const params = new URLSearchParams(location.search);
    const convId = params.get('conv');
    if (params.get('requests') === '1') switchInboxTab('requests');
    if (convId) {
      await new Promise((r) => setTimeout(r, 250));
      await openConversation(convId);
    }
    if (convId || params.get('requests')) {
      history.replaceState(null, '', location.pathname);
    }
  } catch {
    // ignore bad links
  }
}

init();

