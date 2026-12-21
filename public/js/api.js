async function request(url, options = {}) {
  const headers = new Headers(options.headers || {});
  const method = (options.method || 'GET').toUpperCase();
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    headers.set('X-Requested-With', 'XMLHttpRequest');
  }
  if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, {
    ...options,
    method,
    headers,
    credentials: 'same-origin'
  });

  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json() : null;
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export const api = {
  me: () => request('/api/auth/me'),
  login: (identifier, password) =>
    request('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier, password })
    }),
  signup: (payload) =>
    request('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  verifyOtp: (pendingId, code) =>
    request('/api/auth/verify-otp', {
      method: 'POST',
      body: JSON.stringify({ pendingId, code })
    }),
  resendOtp: (email) =>
    request('/api/auth/resend-otp', {
      method: 'POST',
      body: JSON.stringify({ email })
    }),
  logout: () => request('/api/auth/logout', { method: 'POST' }),
  logoutAll: () => request('/api/auth/logout-all', { method: 'POST' }),

  updateProfile: (displayName, bio) =>
    request('/api/profile', {
      method: 'PATCH',
      body: JSON.stringify({ displayName, bio })
    }),
  patchProfile: (fields) =>
    request('/api/profile', { method: 'PATCH', body: JSON.stringify(fields) }),
  updatePassword: (currentPassword, newPassword) =>
    request('/api/profile/password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword })
    }),
  uploadAvatar: (file) => {
    const fd = new FormData();
    fd.append('avatar', file);
    return request('/api/profile/avatar', { method: 'POST', body: fd });
  },

  searchUsers: (q = '') => request(`/api/users?q=${encodeURIComponent(q)}`),
  getNotes: () => request('/api/notes'),
  saveNote: (text) =>
    request('/api/notes', {
      method: 'POST',
      body: JSON.stringify({ text })
    }),
  deleteNote: () => request('/api/notes', { method: 'DELETE' }),
  getConversations: () => request('/api/conversations'),
  getArchived: () => request('/api/conversations?archived=1'),
  getRequests: () => request('/api/requests'),
  setPin: (conversationId, pinned) =>
    request(`/api/conversations/${encodeURIComponent(conversationId)}/pin`, {
      method: 'POST',
      body: JSON.stringify({ pinned })
    }),
  setArchive: (conversationId, archived) =>
    request(`/api/conversations/${encodeURIComponent(conversationId)}/archive`, {
      method: 'POST',
      body: JSON.stringify({ archived })
    }),
  setChatTheme: (conversationId, theme) =>
    request(`/api/conversations/${encodeURIComponent(conversationId)}/theme`, {
      method: 'POST',
      body: JSON.stringify({ theme })
    }),
  followUser: (userId) =>
    request(`/api/users/${encodeURIComponent(userId)}/follow`, { method: 'POST' }),
  unfollowUser: (userId) =>
    request(`/api/users/${encodeURIComponent(userId)}/follow`, { method: 'DELETE' }),
  getUserSocial: (userId) => request(`/api/users/${encodeURIComponent(userId)}/social`),
  getFollowers: (userId) => request(`/api/users/${encodeURIComponent(userId)}/followers`),
  getFollowing: (userId) => request(`/api/users/${encodeURIComponent(userId)}/following`),
  getFollowRequests: () => request('/api/follow-requests'),
  acceptFollowRequest: (userId) =>
    request(`/api/follow-requests/${encodeURIComponent(userId)}/accept`, { method: 'POST' }),
  declineFollowRequest: (userId) =>
    request(`/api/follow-requests/${encodeURIComponent(userId)}/decline`, { method: 'POST' }),
  forwardMessage: (messageId, conversationId) =>
    request(`/api/messages/${encodeURIComponent(messageId)}/forward`, {
      method: 'POST',
      body: JSON.stringify({ conversationId })
    }),
  editMessage: (messageId, body) =>
    request(`/api/messages/${encodeURIComponent(messageId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ body })
    }),
  setConversationFolder: (conversationId, folder) =>
    request(`/api/conversations/${encodeURIComponent(conversationId)}/folder`, {
      method: 'PATCH',
      body: JSON.stringify({ folder })
    }),
  scheduleMessage: (conversationId, body, scheduledFor) =>
    request(`/api/conversations/${encodeURIComponent(conversationId)}/schedule`, {
      method: 'POST',
      body: JSON.stringify({ body, scheduledFor })
    }),
  getScheduled: (conversationId) =>
    request(`/api/conversations/${encodeURIComponent(conversationId)}/scheduled`),
  cancelScheduled: (scheduledId) =>
    request(`/api/scheduled/${encodeURIComponent(scheduledId)}`, { method: 'DELETE' }),
  acceptRequest: (conversationId) =>
    request(`/api/conversations/${encodeURIComponent(conversationId)}/accept`, { method: 'POST' }),
  declineRequest: (conversationId) =>
    request(`/api/conversations/${encodeURIComponent(conversationId)}/decline`, { method: 'POST' }),
  getSessions: () => request('/api/profile/sessions'),
  revokeSession: (sessionId) =>
    request(`/api/profile/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }),
  createConversation: (userId) =>
    request('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ userId })
    }),
  createGroup: (title, memberIds) =>
    request('/api/conversations/group', {
      method: 'POST',
      body: JSON.stringify({ title, memberIds })
    }),
  getMessages: (conversationId) =>
    request(`/api/conversations/${encodeURIComponent(conversationId)}/messages`),
  markRead: (conversationId) =>
    request(`/api/conversations/${encodeURIComponent(conversationId)}/read`, { method: 'POST' }),
  toggleVanish: (conversationId, enabled) =>
    request(`/api/conversations/${encodeURIComponent(conversationId)}/vanish`, {
      method: 'POST',
      body: JSON.stringify({ enabled })
    }),
  clearVanish: (conversationId) =>
    request(`/api/conversations/${encodeURIComponent(conversationId)}/vanish/clear`, { method: 'POST' }),
  getSharedMedia: (conversationId) =>
    request(`/api/conversations/${encodeURIComponent(conversationId)}/media`),
  deleteChat: (conversationId) =>
    request(`/api/conversations/${encodeURIComponent(conversationId)}`, { method: 'DELETE' }),
  clearChat: (conversationId) =>
    request(`/api/conversations/${encodeURIComponent(conversationId)}/clear`, { method: 'POST' }),
  deleteAccount: (password) =>
    request('/api/account', {
      method: 'DELETE',
      body: JSON.stringify({ password })
    }),
  toggleMute: (conversationId, muted) =>
    request(`/api/conversations/${encodeURIComponent(conversationId)}/mute`, {
      method: 'POST',
      body: JSON.stringify({ muted })
    }),
  getPushPublicKey: () => request('/api/push/public-key'),
  pushSubscribe: (subscription) =>
    request('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify({ subscription })
    }),
  pushUnsubscribe: (endpoint) =>
    request('/api/push/unsubscribe', {
      method: 'POST',
      body: JSON.stringify({ endpoint })
    }),
  getBlockedUsers: () => request('/api/blocks'),
  blockUser: (userId) => request(`/api/users/${encodeURIComponent(userId)}/block`, { method: 'POST' }),
  unblockUser: (userId) => request(`/api/users/${encodeURIComponent(userId)}/block`, { method: 'DELETE' }),

  sendText: (conversationId, body, replyToId = null) =>
    request(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ type: 'text', body, replyToId })
    }),

  sendMedia: (conversationId, type, file, { body = '', replyToId = null, durationMs = 0 } = {}) => {
    const fd = new FormData();
    fd.append('type', type);
    fd.append('file', file);
    if (body) fd.append('body', body);
    if (replyToId) fd.append('replyToId', replyToId);
    if (durationMs) fd.append('durationMs', String(durationMs));
    return request(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, {
      method: 'POST',
      body: fd
    });
  },

  reactMessage: (messageId, emoji) =>
    request(`/api/messages/${encodeURIComponent(messageId)}/react`, {
      method: 'POST',
      body: JSON.stringify({ emoji })
    }),

  deleteMessage: (messageId) =>
    request(`/api/messages/${encodeURIComponent(messageId)}`, { method: 'DELETE' })
};

