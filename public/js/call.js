const ICE_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ]
};

export class CallManager {
  constructor({ sendSignal, onStateChange, onToast }) {
    this.sendSignal = sendSignal;
    this.onStateChange = onStateChange;
    this.onToast = onToast;

    this.pc = null;
    this.localStream = null;
    this.remoteStream = null;
    this.convId = null;
    this.callType = 'audio';
    this.peerUser = null;
    this.status = 'idle'; // 'idle' | 'calling' | 'ringing' | 'connected'
    this.pendingOffer = null;
    this.pendingCandidates = [];
    this.micMuted = false;
    this.camOff = false;
    this.timerInterval = null;
    this.connectedAt = 0;
  }

  _notify(extra = {}) {
    this.onStateChange?.({
      status: this.status,
      callType: this.callType,
      peerUser: this.peerUser,
      micMuted: this.micMuted,
      camOff: this.camOff,
      localStream: this.localStream,
      remoteStream: this.remoteStream,
      ...extra
    });
  }

  async _createPeerConnection() {
    const pc = new RTCPeerConnection(ICE_CONFIG);
    this.remoteStream = new MediaStream();

    pc.onicecandidate = (e) => {
      if (e.candidate && this.convId) {
        this.sendSignal({
          type: 'call:ice',
          conversationId: this.convId,
          candidate: e.candidate
        });
      }
    };

    pc.ontrack = (e) => {
      for (const track of e.streams[0]?.getTracks() || [e.track]) {
        this.remoteStream.addTrack(track);
      }
      this._notify();
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        this.status = 'connected';
        this.connectedAt = Date.now();
        this._startTimer();
        this._notify();
      } else if (['failed', 'disconnected', 'closed'].includes(pc.connectionState) && this.status !== 'idle') {
        this.cleanup('Call ended.');
      }
    };

    this.pc = pc;
    return pc;
  }

  _startTimer() {
    clearInterval(this.timerInterval);
    this.timerInterval = setInterval(() => {
      const sec = Math.floor((Date.now() - this.connectedAt) / 1000);
      const mins = Math.floor(sec / 60).toString().padStart(2, '0');
      const rem = (sec % 60).toString().padStart(2, '0');
      this._notify({ durationText: `${mins}:${rem}` });
    }, 500);
  }

  async startCall(convId, peerUser, callType = 'audio') {
    if (this.status !== 'idle') {
      this.onToast?.('You are already in a call.');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
      this.onToast?.('Calls require HTTPS and WebRTC browser support.');
      return;
    }

    this.convId = convId;
    this.peerUser = peerUser;
    this.callType = callType;
    this.micMuted = false;
    this.camOff = false;
    this.pendingCandidates = [];

    try {
      this.localStream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: callType === 'video'
      });
      const pc = await this._createPeerConnection();
      for (const track of this.localStream.getTracks()) {
        pc.addTrack(track, this.localStream);
      }
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      this.status = 'calling';
      this._notify({ durationText: 'Calling...' });
      this.sendSignal({
        type: 'call:invite',
        conversationId: convId,
        callType,
        offer
      });
    } catch (err) {
      this.cleanup(err?.message || 'Unable to access microphone/camera.');
    }
  }

  async handleSignal(ev) {
    if (ev.type === 'call:invite') {
      if (this.status !== 'idle') {
        this.sendSignal({ type: 'call:reject', conversationId: ev.conversationId, reason: 'Busy' });
        return;
      }
      this.convId = ev.conversationId;
      this.callType = ev.callType === 'video' ? 'video' : 'audio';
      this.peerUser = ev.fromUser;
      this.pendingOffer = ev.offer;
      this.pendingCandidates = [];
      this.status = 'ringing';
      this._notify({ durationText: `Incoming ${this.callType} call...` });
    } else if (ev.type === 'call:answer' && this.pc && ev.conversationId === this.convId) {
      await this.pc.setRemoteDescription(new RTCSessionDescription(ev.answer));
      for (const c of this.pendingCandidates) {
        await this.pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
      }
      this.pendingCandidates = [];
    } else if (ev.type === 'call:ice' && ev.conversationId === this.convId && ev.candidate) {
      if (this.pc && this.pc.remoteDescription) {
        await this.pc.addIceCandidate(new RTCIceCandidate(ev.candidate)).catch(() => {});
      } else {
        this.pendingCandidates.push(ev.candidate);
      }
    } else if (ev.type === 'call:reject' && ev.conversationId === this.convId) {
      this.cleanup(ev.reason === 'Busy' ? 'User is in another call.' : 'Call declined.');
    } else if (ev.type === 'call:hangup' && ev.conversationId === this.convId) {
      this.cleanup('Call ended.');
    } else if (ev.type === 'call:unavailable' && ev.conversationId === this.convId) {
      this.cleanup(ev.reason || 'User unavailable.');
    }
  }

  async acceptIncoming() {
    if (this.status !== 'ringing' || !this.pendingOffer) return;
    try {
      this.localStream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: this.callType === 'video'
      });
      const pc = await this._createPeerConnection();
      for (const track of this.localStream.getTracks()) {
        pc.addTrack(track, this.localStream);
      }
      await pc.setRemoteDescription(new RTCSessionDescription(this.pendingOffer));
      for (const c of this.pendingCandidates) {
        await pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
      }
      this.pendingCandidates = [];
      this.pendingOffer = null;

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.sendSignal({
        type: 'call:answer',
        conversationId: this.convId,
        answer
      });
      this.status = 'connected';
      this.connectedAt = Date.now();
      this._startTimer();
      this._notify({ durationText: '00:00' });
    } catch (err) {
      this.declineIncoming();
      this.onToast?.(err?.message || 'Could not access microphone/camera.');
    }
  }

  declineIncoming() {
    if (this.convId) {
      this.sendSignal({ type: 'call:reject', conversationId: this.convId, reason: 'Declined' });
    }
    this.cleanup();
  }

  hangUp() {
    if (this.convId) {
      this.sendSignal({ type: 'call:hangup', conversationId: this.convId });
    }
    this.cleanup('Call ended.');
  }

  toggleMute() {
    if (!this.localStream) return;
    this.micMuted = !this.micMuted;
    for (const track of this.localStream.getAudioTracks()) {
      track.enabled = !this.micMuted;
    }
    this._notify();
  }

  toggleCamera() {
    if (!this.localStream || this.callType !== 'video') return;
    this.camOff = !this.camOff;
    for (const track of this.localStream.getVideoTracks()) {
      track.enabled = !this.camOff;
    }
    this._notify();
  }

  cleanup(toastMsg = '') {
    clearInterval(this.timerInterval);
    this.timerInterval = null;
    if (this.pc) {
      this.pc.onconnectionstatechange = null;
      this.pc.close();
      this.pc = null;
    }
    if (this.localStream) {
      for (const track of this.localStream.getTracks()) track.stop();
      this.localStream = null;
    }
    this.remoteStream = null;
    this.convId = null;
    this.peerUser = null;
    this.pendingOffer = null;
    this.pendingCandidates = [];
    this.status = 'idle';
    this._notify({ durationText: '' });
    if (toastMsg) this.onToast?.(toastMsg);
  }
}
