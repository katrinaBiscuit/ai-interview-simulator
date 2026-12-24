/**
 * 省额度调试模式下的本地语音输出：不连接 Spatius，直接用浏览器 AudioContext
 * 播放面试官的 PCM 语音。对外接口与 AvatarPlayer 一致（send / getAudioTime /
 * waitUntilIdle / interrupt / conversationState / isSpeaking），
 * 因此字幕同步、回声屏蔽和打断逻辑与正式数字人模式完全共用。
 */
import { TARGET_SAMPLE_RATE } from './audio.js';

export class DebugVoiceOutput {
  constructor() {
    this.ctx = null;
    this.sources = new Set();
    this.timeline = [];
    this.nextStartAt = 0;
    this.lastEndAt = 0;
    this.hasAudio = false;
    this.stopped = false;
    this.idleTimer = null;
    this.idleWaiters = [];
  }

  get conversationState() {
    if (!this.ctx || !this.hasAudio || this.stopped) return 'idle';
    return this.ctx.currentTime < this.lastEndAt - 0.01 ? 'playing' : 'idle';
  }

  get isSpeaking() {
    return this.conversationState === 'playing';
  }

  async unlockAudio() {
    if (!this.ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctx({ sampleRate: TARGET_SAMPLE_RATE });
    }
    if (this.ctx.state === 'suspended') await this.ctx.resume();
  }

  /** 已实际播出声卡扬声器的累计音频秒数（不受句间 TTS 等待空隙影响）。 */
  getAudioTime() {
    if (!this.ctx || !this.hasAudio || this.stopped) return 0;
    const now = this.ctx.currentTime;
    let played = 0;
    for (const c of this.timeline) {
      if (now >= c.end) played += c.dur;
      else if (now > c.start) played += now - c.start;
    }
    return Math.max(0, played);
  }

  send(pcm) {
    if (!this.ctx || pcm.byteLength === 0) return null;
    const samples = new Int16Array(pcm);
    const floats = new Float32Array(samples.length);
    for (let i = 0; i < samples.length; i++) floats[i] = samples[i] / 32768;
    const buffer = this.ctx.createBuffer(1, floats.length, TARGET_SAMPLE_RATE);
    buffer.copyToChannel(floats, 0);
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.ctx.destination);

    const now = this.ctx.currentTime;
    if (!this.hasAudio || this.stopped || this.nextStartAt < now - 0.05) {
      this.nextStartAt = now + 0.02;
    }
    const startAt = this.nextStartAt;
    const endAt = startAt + buffer.duration;
    this.nextStartAt = endAt;
    this.lastEndAt = endAt;
    this.timeline.push({ start: startAt, end: endAt, dur: buffer.duration });
    this.hasAudio = true;
    this.stopped = false;

    src.onended = () => this.sources.delete(src);
    this.sources.add(src);
    src.start(startAt);
    return 'debug-audio';
  }

  waitUntilIdle(timeoutMs = 30000) {
    this._clearIdleTimer();
    if (this.conversationState === 'idle') return Promise.resolve();
    const remainingMs = Math.max(0, (this.lastEndAt - this.ctx.currentTime) * 1000) + 80;
    return new Promise((resolve) => {
      const done = () => {
        this._clearIdleTimer();
        this.idleWaiters = this.idleWaiters.filter((fn) => fn !== done);
        resolve();
      };
      this.idleWaiters.push(done);
      this.idleTimer = setTimeout(done, Math.min(remainingMs, timeoutMs));
    });
  }

  _clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  interrupt() {
    for (const src of this.sources) {
      try {
        src.stop();
      } catch {
        /* ignore */
      }
      try {
        src.disconnect();
      } catch {
        /* ignore */
      }
    }
    this.sources.clear();
    this.timeline = [];
    this.stopped = true;
    this.hasAudio = false;
    this._clearIdleTimer();
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    waiters.forEach((fn) => fn());
  }

  dispose() {
    this.interrupt();
    this.ctx?.close().catch(() => {});
    this.ctx = null;
  }
}
