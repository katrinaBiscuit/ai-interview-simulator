/**
 * Spatius AvatarKit 封装（Direct Mode）。
 * 负责：初始化 SDK、下载并渲染数字人、建立 Motion Server 连接、
 * 把 PCM16 音频块送给数字人驱动口型与动作、打断播放。
 *
 * 文档：https://docs.spatius.ai/direct-mode/client
 *      https://docs.spatius.ai/sdk-reference/web-sdk/reference
 */
import {
  AvatarSDK,
  AvatarManager,
  AvatarView,
  DrivingServiceMode,
  LogLevel,
} from '@spatius/avatarkit';
import { TARGET_SAMPLE_RATE } from './audio.js';

export class AvatarPlayer {
  /**
   * @param {HTMLElement} stageEl 数字人画布容器（必须有明确宽高）
   * @param {object} callbacks
   */
  constructor(stageEl, callbacks = {}) {
    this.stageEl = stageEl;
    this.cb = callbacks;
    this.view = null;
    this.conversationState = 'idle';
    this.idleWaiters = [];
    this.connectionState = 'disconnected';
    this.connectedWaiters = [];
    this.audioReady = false;
  }

  /**
   * 等待数字人这一轮真正播放完、回到 idle。
   * 用于让“正在说话”的状态覆盖实际播放时长，而不是音频刚送入 SDK 就结束。
   * 带超时兜底，避免回调丢失时永久挂起。
   * @param {number} timeoutMs
   */
  waitUntilIdle(timeoutMs = 30000) {
    if (this.conversationState === 'idle') return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.idleWaiters = this.idleWaiters.filter((fn) => fn !== done);
        resolve();
      }, timeoutMs);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.idleWaiters.push(done);
    });
  }

  /**
   * 初始化 SDK 并加载数字人资源（可在页面加载后立即执行，不需要用户手势）。
   * @param {{appId:string, avatarId:string, region:string}} config
   */
  async load({ appId, avatarId, region }) {
    // region 为 auto/空时不传该字段，由 SDK 自动选择最近区域（与官方示例一致）
    const initConfig = {
      drivingServiceMode: DrivingServiceMode.direct,
      logLevel: LogLevel.warning,
    };
    if (region && region !== 'auto') initConfig.region = region;

    await AvatarSDK.initialize(appId, initConfig);

    const avatar = await AvatarManager.shared.load(avatarId, (progress) => {
      if (progress.type === 'downloading' && progress.progress != null) {
        this.cb.onLoadProgress?.(Math.round(progress.progress * 100));
      } else if (progress.type === 'completed') {
        this.cb.onLoadProgress?.(100);
      } else if (progress.type === 'failed') {
        this.cb.onError?.(new Error(`数字人资源下载失败：${progress.error?.message || '未知错误'}`));
      }
    });

    // 16kHz 单声道（也是 SDK 默认值）；Edge 的 24kHz MP3 在解码时重采样到该速率
    this.view = new AvatarView(avatar, this.stageEl, {
      audioFormat: { channelCount: 1, sampleRate: TARGET_SAMPLE_RATE },
    });

    this.view.onFirstRendering = () => this.cb.onFirstFrame?.();

    const controller = this.view.controller;

    controller.onConnectionState = (state) => {
      this.connectionState = state;
      if (state === 'connected' || state === 'failed') {
        const waiters = this.connectedWaiters;
        this.connectedWaiters = [];
        waiters.forEach((fn) => fn(state));
      }
      this.cb.onConnection?.(state);
    };

    controller.onConversationState = (state) => {
      this.conversationState = state;
      if (state === 'idle') {
        const waiters = this.idleWaiters;
        this.idleWaiters = [];
        waiters.forEach((fn) => fn());
      }
      this.cb.onConversation?.(state);
    };

    controller.onError = (error) => {
      this.cb.onError?.(new Error(`[${error.code}] ${error.message}`));
    };
  }

  /**
   * 在用户点击手势内尽早解锁 SDK 音频上下文（幂等）。
   * SDK 要求任何 send() 之前、且在用户手势调用栈中完成 initializeAudioContext，
   * 否则播放器可能停在 suspended，或 send 经 onError 报 audioContextNotInitialized。
   */
  async unlockAudio() {
    if (!this.view || this.audioReady) return;
    await this.view.controller.initializeAudioContext();
    this.audioReady = true;
    try {
      this.view.controller.setVolume(1);
    } catch {
      /* 旧版本无 setVolume 时忽略 */
    }
  }

  /** 等待 Motion Server 连接进入 connected（failed/超时则放行，不永久阻塞）。 */
  waitForConnected(timeoutMs = 15000) {
    if (this.connectionState === 'connected') return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        this.connectedWaiters = this.connectedWaiters.filter((fn) => fn !== onState);
      };
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(ok);
      };
      const onState = (state) => {
        if (state === 'connected') finish(true);
        else if (state === 'failed') finish(false);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.connectedWaiters.push(onState);
    });
  }

  /**
   * 建立 Motion Server 连接。调用前应已在点击手势中 unlockAudio()。
   * @param {string} sessionToken 后端用 API Key 换来的短期 token
   */
  async connect(sessionToken) {
    if (!this.view) throw new Error('数字人尚未加载完成');
    AvatarSDK.setSessionToken(sessionToken);
    await this.unlockAudio();
    await this.view.controller.start();
    // 官方说明：connected 之前 send 的音频会被丢弃。等待连接建立；
    // 超时也继续，因为后续 TTS 合成通常已留出足够连接时间。
    const connected = await this.waitForConnected(15000);
    if (!connected) {
      console.warn('[avatar] 未在等待窗口内进入 connected，仍继续发送音频');
    }
    try {
      this.view.controller.setVolume(1);
    } catch {
      /* ignore */
    }
  }

  /**
   * 发送一块 PCM16 音频。
   * @param {ArrayBuffer} pcm
   * @param {boolean} end 是否为本轮最后一块
   */
  send(pcm, end = false) {
    if (!this.view) return null;
    const conversationId = this.view.controller.send(pcm, end);
    if (conversationId == null && !end) {
      console.warn('[avatar] send 返回 null：音频未被 SDK 接受（检查音频上下文/连接/格式）');
    }
    return conversationId;
  }

  /** 打断当前播放（加分项：支持用户插话）。 */
  interrupt() {
    try {
      this.view?.controller.interrupt();
    } catch {
      /* 尚未开始播放时 interrupt 可能无意义，忽略 */
    }
    this.conversationState = 'idle';
    // 主动释放等待播放结束的协程
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    waiters.forEach((fn) => fn());
  }

  get isSpeaking() {
    return this.conversationState === 'playing';
  }

  /** 当前轮次已实际播放的音频秒数（按声卡播放进度计算，未在播放时返回 0）。 */
  getAudioTime() {
    try {
      return this.view?.controller?.getAudioTime?.() ?? 0;
    } catch {
      return 0;
    }
  }

  dispose() {
    try {
      this.view?.controller.close();
      this.view?.dispose();
    } catch {
      /* ignore */
    }
    this.view = null;
  }
}
