/**
 * Zero-dependency Web Audio API Procedural Sound Effects Engine.
 * Synthesizes crisp MMORPG combat, gathering, crafting, market coin, level-up,
 * and siege warhorn SFX unlocked automatically on first user gesture.
 */
export class AudioManager {
  constructor() {
    this.ctx = null;
    this.muted = false;
    this.masterVolume = 0.28;
    try {
      this.muted = window.localStorage?.getItem('oakhaven_audio_muted') === '1';
    } catch {
      this.muted = false;
    }

    const unlock = () => this._unlock();
    window.addEventListener('pointerdown', unlock, { once: true, passive: true });
    window.addEventListener('keydown', unlock, { once: true, passive: true });
  }

  _unlock() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
      return;
    }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    try {
      this.ctx = new Ctx();
    } catch {
      this.ctx = null;
    }
  }

  toggleMute() {
    this.muted = !this.muted;
    try {
      window.localStorage?.setItem('oakhaven_audio_muted', this.muted ? '1' : '0');
    } catch {}
    if (!this.muted) this._unlock();
    return this.muted;
  }

  _ready() {
    if (this.muted) return null;
    if (!this.ctx) this._unlock();
    if (!this.ctx || this.ctx.state !== 'running') return null;
    return this.ctx;
  }

  _tone({
    freq = 440,
    endFreq = null,
    type = 'triangle',
    duration = 0.12,
    gain = 0.3,
    delay = 0,
  }) {
    const ctx = this._ready();
    if (!ctx) return;
    const now = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (endFreq !== null) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), now + duration);
    }
    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(gain * this.masterVolume, now + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(g);
    g.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  playHit({ crit = false } = {}) {
    if (crit) {
      this._tone({ freq: 240, endFreq: 70, type: 'sawtooth', duration: 0.18, gain: 0.55 });
      this._tone({ freq: 720, endFreq: 420, type: 'triangle', duration: 0.14, gain: 0.32, delay: 0.02 });
      return;
    }
    this._tone({ freq: 180, endFreq: 68, type: 'triangle', duration: 0.11, gain: 0.42 });
  }

  playHeal() {
    this._tone({ freq: 523.25, endFreq: 659.25, type: 'sine', duration: 0.16, gain: 0.28 });
    this._tone({ freq: 659.25, endFreq: 783.99, type: 'sine', duration: 0.18, gain: 0.24, delay: 0.07 });
  }

  playCast(skillId = '') {
    if (/fire|magma|flame/i.test(skillId)) {
      this._tone({ freq: 320, endFreq: 140, type: 'sawtooth', duration: 0.16, gain: 0.26 });
    } else if (/ice|frost|blizzard|frozen/i.test(skillId)) {
      this._tone({ freq: 980, endFreq: 620, type: 'sine', duration: 0.15, gain: 0.25 });
    } else if (/vanish|shadow|eviscerate/i.test(skillId)) {
      this._tone({ freq: 440, endFreq: 150, type: 'triangle', duration: 0.14, gain: 0.28 });
    } else {
      this._tone({ freq: 260, endFreq: 150, type: 'triangle', duration: 0.1, gain: 0.24 });
    }
  }

  playGather(skill = 'mining') {
    if (skill === 'mining') {
      this._tone({ freq: 1120, endFreq: 780, type: 'triangle', duration: 0.09, gain: 0.28 });
    } else if (skill === 'fishing') {
      this._tone({ freq: 340, endFreq: 540, type: 'sine', duration: 0.14, gain: 0.24 });
    } else {
      this._tone({ freq: 155, endFreq: 85, type: 'square', duration: 0.08, gain: 0.22 });
    }
  }

  playCoin() {
    this._tone({ freq: 1318.5, type: 'sine', duration: 0.09, gain: 0.26 });
    this._tone({ freq: 1760, type: 'sine', duration: 0.14, gain: 0.24, delay: 0.065 });
  }

  playCraft({ highQuality = false } = {}) {
    this._tone({ freq: 620, endFreq: 480, type: 'triangle', duration: 0.11, gain: 0.3 });
    if (highQuality) {
      this._tone({ freq: 784, type: 'sine', duration: 0.16, gain: 0.28, delay: 0.08 });
      this._tone({ freq: 1046.5, type: 'sine', duration: 0.24, gain: 0.3, delay: 0.16 });
    }
  }

  playLevelUp() {
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((f, idx) => {
      this._tone({ freq: f, type: 'triangle', duration: 0.22, gain: 0.3, delay: idx * 0.085 });
    });
  }

  playWarhorn() {
    this._tone({ freq: 146.83, endFreq: 138.59, type: 'sawtooth', duration: 0.65, gain: 0.32 });
    this._tone({ freq: 220.0, endFreq: 207.65, type: 'triangle', duration: 0.6, gain: 0.22, delay: 0.05 });
  }

  playBlocked() {
    this._tone({ freq: 210, endFreq: 140, type: 'square', duration: 0.08, gain: 0.25 });
  }
}
