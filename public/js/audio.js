let activeAudioElement = null;
let activePlayReset = null;

export function formatDuration(ms) {
  const totalSec = Math.max(0, Math.round((ms || 0) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export class VoiceRecorder {
  constructor(onLevel) {
    this.onLevel = onLevel;
    this.stream = null;
    this.recorder = null;
    this.chunks = [];
    this.startTime = 0;
    this.audioCtx = null;
    this.rafId = null;
  }

  async start() {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone recording is not supported in this browser.');
    }
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const preferredTypes = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/ogg;codecs=opus',
      'audio/mp4'
    ];
    const mimeType = preferredTypes.find((t) => window.MediaRecorder?.isTypeSupported(t)) || '';

    this.chunks = [];
    this.recorder = mimeType ? new MediaRecorder(this.stream, { mimeType }) : new MediaRecorder(this.stream);
    this.recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data);
    };

    // Live audio level meter
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.audioCtx = new AudioCtx();
      const source = this.audioCtx.createMediaStreamSource(this.stream);
      const analyser = this.audioCtx.createAnalyser();
      analyser.fftSize = 32;
      source.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        analyser.getByteFrequencyData(data);
        const avg = data.reduce((acc, v) => acc + v, 0) / data.length;
        this.onLevel?.(Math.min(1, avg / 140));
        this.rafId = requestAnimationFrame(tick);
      };
      this.rafId = requestAnimationFrame(tick);
    } catch {
      // Optional meter fallback
    }

    this.startTime = Date.now();
    this.recorder.start(100);
  }

  stop(discard = false) {
    return new Promise((resolve) => {
      const durationMs = Date.now() - this.startTime;
      const cleanup = () => {
        if (this.rafId) cancelAnimationFrame(this.rafId);
        this.rafId = null;
        if (this.audioCtx) {
          this.audioCtx.close().catch(() => {});
          this.audioCtx = null;
        }
        if (this.stream) {
          for (const track of this.stream.getTracks()) track.stop();
          this.stream = null;
        }
      };

      if (!this.recorder || this.recorder.state === 'inactive') {
        cleanup();
        resolve(null);
        return;
      }

      this.recorder.onstop = () => {
        const type = this.recorder?.mimeType || 'audio/webm';
        const blob = discard ? null : new Blob(this.chunks, { type });
        cleanup();
        if (!blob || blob.size === 0) {
          resolve(null);
        } else {
          resolve({ blob, durationMs, mimeType: type });
        }
      };
      this.recorder.stop();
    });
  }
}

function generateBarHeights(seedStr, count = 26) {
  let h = 2166136261;
  for (let i = 0; i < seedStr.length; i += 1) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const bars = [];
  for (let i = 0; i < count; i += 1) {
    h ^= i + 1;
    h = Math.imul(h, 16777619);
    const pct = 28 + (Math.abs(h) % 72);
    bars.push(pct);
  }
  return bars;
}

function playSvg() {
  return '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><polygon points="6,4 20,12 6,20"/></svg>';
}

function pauseSvg() {
  return '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>';
}

export function createVoicePlayerEl(media) {
  const wrap = document.createElement('div');
  wrap.className = 'voice-player';

  const playBtn = document.createElement('button');
  playBtn.type = 'button';
  playBtn.className = 'voice-play-btn';
  playBtn.setAttribute('aria-label', 'Play voice note');
  playBtn.innerHTML = playSvg();

  const wave = document.createElement('div');
  wave.className = 'voice-wave';

  const heights = generateBarHeights(media.id || media.url);
  const barEls = heights.map((pct) => {
    const bar = document.createElement('span');
    bar.className = 'voice-bar';
    bar.style.height = `${pct}%`;
    wave.appendChild(bar);
    return bar;
  });

  const durEl = document.createElement('span');
  durEl.className = 'voice-dur';
  durEl.textContent = media.durationMs ? formatDuration(media.durationMs) : '0:00';

  const audio = document.createElement('audio');
  audio.preload = 'metadata';
  audio.src = media.url;

  const setPlayingUI = (playing) => {
    playBtn.innerHTML = playing ? pauseSvg() : playSvg();
    playBtn.setAttribute('aria-label', playing ? 'Pause voice note' : 'Play voice note');
  };

  const updateProgress = () => {
    const duration = Number.isFinite(audio.duration) && audio.duration > 0
      ? audio.duration
      : (media.durationMs || 0) / 1000;
    const ratio = duration > 0 ? Math.min(1, audio.currentTime / duration) : 0;
    const litCount = Math.round(ratio * barEls.length);
    barEls.forEach((b, idx) => b.classList.toggle('played', idx < litCount));
    if (!audio.paused) {
      durEl.textContent = formatDuration(audio.currentTime * 1000);
    } else if (duration > 0) {
      durEl.textContent = formatDuration(duration * 1000);
    }
  };

  audio.addEventListener('loadedmetadata', () => {
    if (Number.isFinite(audio.duration) && audio.duration > 0 && !media.durationMs) {
      durEl.textContent = formatDuration(audio.duration * 1000);
    }
  });

  audio.addEventListener('timeupdate', updateProgress);
  audio.addEventListener('ended', () => {
    setPlayingUI(false);
    barEls.forEach((b) => b.classList.remove('played'));
    const totalMs = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration * 1000 : media.durationMs;
    durEl.textContent = formatDuration(totalMs);
    if (activeAudioElement === audio) {
      activeAudioElement = null;
      activePlayReset = null;
    }
  });

  playBtn.addEventListener('click', async () => {
    if (audio.paused) {
      if (activeAudioElement && activeAudioElement !== audio) {
        activeAudioElement.pause();
        activePlayReset?.();
      }
      activeAudioElement = audio;
      activePlayReset = () => setPlayingUI(false);
      try {
        await audio.play();
        setPlayingUI(true);
      } catch {
        setPlayingUI(false);
      }
    } else {
      audio.pause();
      setPlayingUI(false);
    }
  });

  wave.addEventListener('click', (e) => {
    const rect = wave.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const duration = Number.isFinite(audio.duration) && audio.duration > 0
      ? audio.duration
      : (media.durationMs || 0) / 1000;
    if (duration > 0) {
      audio.currentTime = frac * duration;
      updateProgress();
    }
  });

  wrap.append(playBtn, wave, durEl);
  return wrap;
}

