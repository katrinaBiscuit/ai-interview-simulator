/**
 * 对话编排：把 ASR 文本、LLM 流式输出、TTS 合成和数字人播放串成一条管线。
 *
 * 低延迟策略：
 *  1. LLM 边输出边按句切分，第一句不必等整段回复生成完；
 *  2. 句子级 TTS 请求提前发出，合成与播放形成流水线；
 *  3. 每句 MP3 解码为 PCM16 后切成 100ms 小块持续 send；
 *  4. 用户打断时通过 generation 令牌 + AbortController 废弃所有在途任务。
 */
import { streamChat, synthesizeTts } from './api.js';
import { mp3ToPcm16, chunkPcm, TARGET_SAMPLE_RATE } from './audio.js';
import { splitReadySentences } from './sentences.js';

/** 极简异步队列：生产者放入 Promise，消费者按顺序取，end 后取到 null。 */
function createQueue() {
  let items = [];
  let ended = false;
  let waiters = [];

  const wake = () => {
    const pending = waiters;
    waiters = [];
    pending.forEach((resolve) => resolve());
  };

  return {
    push(item) {
      items.push(item);
      wake();
    },
    end() {
      ended = true;
      wake();
    },
    async shift() {
      while (items.length === 0 && !ended) {
        await new Promise((resolve) => waiters.push(resolve));
      }
      if (items.length > 0) return items.shift();
      return null;
    },
  };
}

export class TurnManager {
  /**
   * @param {object} deps
   * @param {import('./avatar.js').AvatarPlayer} deps.avatar
   * @param {object} deps.hooks UI 回调
   */
  constructor({ avatar, hooks }) {
    this.avatar = avatar;
    this.hooks = hooks;
    /** @type {Array<{role:string, content:string}>} */
    this.history = [];
    /** @type {{jobTitle:string, jobDescription:string, interviewStyle:string}} 本次面试的岗位与风格上下文 */
    this.jobContext = { jobTitle: '', jobDescription: '', interviewStyle: 'standard' };
    this.generation = 0;
    this.llmAbort = null;
    this.ttsAbort = null;
    // 唤醒可能正在等待新句子的播放协程，让它因 generation 失效而退出
    try {
      this.activeQueue?.end();
    } catch {
      /* ignore */
    }
    this.activeQueue = null;
    this.phase = 'idle';
    this.subtitleTimer = null;
  }

  get busy() {
    return this.phase === 'thinking' || this.phase === 'speaking';
  }

  setPhase(phase) {
    this.phase = phase;
    this.hooks.onPhase?.(phase);
  }

  /** 切换音频输出去向：正式 AvatarPlayer（驱动数字人）或 DebugVoiceOutput（纯扬声器省额度）。 */
  setPlayer(player) {
    this.avatar = player;
  }

  _stopSubtitleTimer() {
    if (this.subtitleTimer) {
      clearInterval(this.subtitleTimer);
      this.subtitleTimer = null;
    }
  }

  /**
   * 舞台大字幕严格跟着“实际播放出的声音”走，而不是跟着 TTS 合成完成时间走。
   * 用 SDK 的 getAudioTime()（当前轮已播出的音频秒数）对照每句 PCM 的累计起止秒数。
   */
  _startSubtitleTimer(gen, segments) {
    this._stopSubtitleTimer();
    let shownText = '';
    this.subtitleTimer = setInterval(() => {
      if (gen !== this.generation || segments.length === 0) {
        this._stopSubtitleTimer();
        return;
      }
      const t = this.avatar.getAudioTime();
      // 尚未真正开始出声（状态进入 playing 且播放时钟已走动）时不抢跑文字，保持隐藏
      if (this.avatar.conversationState !== 'playing' || t <= 0) return;

      // 选最后一个 startSec 已到点的句子（句间短暂停顿或缓冲抖动时保持当前句，不提前跳到下一句）
      let current = null;
      for (const seg of segments) {
        if (seg.startSec <= t + 0.06) current = seg;
        else break;
      }
      if (current && current.text !== shownText) {
        shownText = current.text;
        this.hooks.setSubtitle?.(shownText);
      }
    }, 80);
  }

  /** 开始面试前设置岗位名称/JD/面试官风格，之后每轮对话都会带给后端注入 Prompt。 */
  setJobContext({ jobTitle = '', jobDescription = '', interviewStyle = 'standard' } = {}) {
    this.jobContext = {
      jobTitle: String(jobTitle || ''),
      jobDescription: String(jobDescription || ''),
      interviewStyle: String(interviewStyle || 'standard'),
    };
  }

  /** 开场白：固定文本，不走 LLM，保证点击后立刻有反应。 */
  async speakGreeting(text) {
    this.history.push({ role: 'assistant', content: text });
    const bubbleId = this.hooks.addAssistantBubble?.();
    this.hooks.updateAssistantBubble?.(bubbleId, text);
    await this._speakText(text, bubbleId, { recordHistory: false });
  }

  /**
   * 处理一轮用户输入（来自 ASR final 或文本框）。
   * @param {string} userText
   * @param {{asrWaitMs?: number|null}} [meta] 语音模式下，最后一次 ASR 事件到发送的聚合等待
   */
  async handleUserText(userText, meta = {}) {
    const text = userText.trim();
    if (!text) return;

    // 新一轮输入会取代任何正在进行的回复：取消网络请求的同时立刻停止旧音频播放，避免新旧声音叠放
    this._cancelInFlight();
    this.avatar.interrupt?.();

    this.hooks.addUserBubble?.(text);
    this.history.push({ role: 'user', content: text });

    const bubbleId = this.hooks.addAssistantBubble?.();
    const startedAt = performance.now();
    // 先清空上一轮指标，并单独上报 ASR 断句聚合等待（文本输入时为 null）。
    this.hooks.onMetrics?.({ reset: true, asrWait: meta.asrWaitMs ?? null });
    let firstTokenAt = 0;
    let firstAudioAt = 0;
    let firstPlayAt = 0;

    const gen = this.generation;
    const llmController = new AbortController();
    const ttsController = new AbortController();
    this.llmAbort = llmController;
    this.ttsAbort = ttsController;

    const queue = createQueue();
    this.activeQueue = queue;
    let assistantText = '';
    let sentenceBuffer = '';

    const enqueueSentence = (sentence) => {
      const clean = sentence.trim();
      if (!clean) return;
      // 每个句子立即发起 TTS；返回的是 PCM Promise，由播放协程按序 await
      const pcmPromise = synthesizeTts(clean, ttsController.signal)
        .then((mp3) => mp3ToPcm16(mp3, TARGET_SAMPLE_RATE))
        .catch((err) => {
          if (gen !== this.generation || ttsController.signal.aborted) return null;
          this.hooks.onError?.(`某一句语音合成失败，已跳过：${err.message}`);
          return null;
        });
      queue.push({ text: clean, pcmPromise });
    };

    // 播放协程：按句取 PCM -> 100ms 分块 send；字幕由 _startSubtitleTimer 按真实出声时间切换
    const segments = [];
    let totalSentSec = 0;
    const player = (async () => {
      let sentAnyAudio = false;
      while (true) {
        const item = await queue.shift();
        if (item === null) break; // 队列结束
        if (gen !== this.generation) return;

        const pcm = await item.pcmPromise;
        if (!pcm || gen !== this.generation) continue;

        if (!firstAudioAt) {
          firstAudioAt = performance.now();
          this.hooks.onMetrics?.({ firstAudio: firstAudioAt - startedAt });
        }

        const durationSec = pcm.byteLength / (2 * TARGET_SAMPLE_RATE);
        segments.push({ text: item.text, startSec: totalSentSec, endSec: totalSentSec + durationSec });
        totalSentSec += durationSec;
        this._startSubtitleTimer(gen, segments);

        const chunks = chunkPcm(pcm, TARGET_SAMPLE_RATE, 100);
        for (const chunk of chunks) {
          if (gen !== this.generation) return;
          this.avatar.send(chunk, false);
          sentAnyAudio = true;
          if (!firstPlayAt) {
            firstPlayAt = performance.now();
            this.setPhase('speaking');
            this.hooks.onMetrics?.({ firstPlay: firstPlayAt - startedAt });
          }
        }
      }

      if (gen !== this.generation) return;

      if (sentAnyAudio) {
        // 官方示例验证的收尾方式：真实音频块都以 end=false 发送，
        // 最后发一个空 buffer + end=true 关闭本轮，数字人播完后回到 idle。
        // 注意：整轮没有发出任何音频时不能发 end，否则等于开关一个空流，
        // Motion Server 会拒绝并可能断开连接。
        this.avatar.send(new ArrayBuffer(0), true);
        // 等实际播放结束，phase 才回到 idle，打断窗口覆盖整个发声过程
        await this.avatar.waitUntilIdle();
        if (gen === this.generation) {
          this._stopSubtitleTimer();
          this.hooks.setSubtitle?.('');
        }
      } else if (assistantText.trim() && gen === this.generation) {
        // 有文字回复但一句音频都没合成出来时明确告知，避免用户误以为麦克风已开、造成回声抢话
        this.hooks.onError?.('这句回复的语音合成超时未能播出，请等两秒后再问她一次（或换个问法）。');
      }
    })();

    this.setPhase('thinking');

    try {
      // 只带最近 16 条对话历史给模型，避免面试拉长后上下文越来越长拖慢首字速度
      await streamChat(this.history.slice(-16), {
        signal: llmController.signal,
        jobTitle: this.jobContext.jobTitle,
        jobDescription: this.jobContext.jobDescription,
        interviewStyle: this.jobContext.interviewStyle,
        interruptUser: Boolean(meta.interruptUser),
        onDelta: (delta, full) => {
          if (gen !== this.generation) return;
          if (!firstTokenAt) {
            firstTokenAt = performance.now();
            this.hooks.onMetrics?.({ firstToken: firstTokenAt - startedAt });
          }
          assistantText = full;
          this.hooks.updateAssistantBubble?.(bubbleId, full);

          sentenceBuffer += delta;
          const { ready, rest } = splitReadySentences(sentenceBuffer);
          sentenceBuffer = rest;
          ready.forEach(enqueueSentence);
        },
      });

      // 冲刷最后没有结束标点的半句
      const tail = sentenceBuffer.trim();
      if (tail) enqueueSentence(tail);
    } catch (err) {
      queue.end();
      if (gen !== this.generation || llmController.signal.aborted) {
        // 被用户打断且还没产出文字时，移除空气泡，避免残留“空面试官”
        if (!assistantText.trim()) this.hooks.removeAssistantBubble?.(bubbleId);
        return;
      }
      if (!assistantText.trim()) {
        this.hooks.updateAssistantBubble?.(bubbleId, `（对话生成失败：${err.message}）`);
      }
      this.hooks.onError?.(err.message);
      this.setPhase('idle');
      return;
    }

    if (!assistantText.trim()) {
      this.hooks.removeAssistantBubble?.(bubbleId);
    }

    queue.end();
    await player;
    if (this.activeQueue === queue) this.activeQueue = null;

    if (gen !== this.generation) return;

    if (assistantText.trim()) {
      this.history.push({ role: 'assistant', content: assistantText.trim() });
    }
    this.setPhase('idle');
  }

  /** 不经过 LLM，直接朗读一段固定文本（用于开场白）。 */
  async _speakText(text, bubbleId) {
    const gen = this.generation;
    const ttsController = new AbortController();
    this.ttsAbort = ttsController;
    this.setPhase('speaking');

    try {
      const mp3 = await synthesizeTts(text, ttsController.signal);
      if (gen !== this.generation) return;
      const pcm = await mp3ToPcm16(mp3, TARGET_SAMPLE_RATE);
      const durationSec = pcm.byteLength / (2 * TARGET_SAMPLE_RATE);
      const segments = [{ text, startSec: 0, endSec: durationSec }];
      this._startSubtitleTimer(gen, segments);
      const chunks = chunkPcm(pcm, TARGET_SAMPLE_RATE, 100);
      console.info(`[greeting] PCM ${pcm.byteLength}B / ${chunks.length} 块，开始送入数字人`);
      let sent = false;
      for (const chunk of chunks) {
        if (gen !== this.generation) return;
        this.avatar.send(chunk, false);
        sent = true;
      }
      if (gen === this.generation && sent) {
        this.avatar.send(new ArrayBuffer(0), true);
        await this.avatar.waitUntilIdle();
        if (gen === this.generation) {
          this._stopSubtitleTimer();
          this.hooks.setSubtitle?.('');
        }
      }
    } catch (err) {
      if (gen === this.generation) this.hooks.onError?.(`开场白合成失败：${err.message}`);
    } finally {
      if (gen === this.generation) this.setPhase('idle');
    }
  }

  /** 用户打断：废弃在途 LLM/TTS，清空播放，通知数字人停止。 */
  interrupt() {
    this._cancelInFlight();
    this.avatar.interrupt();
    this.setPhase('idle');
  }

  _cancelInFlight() {
    this.generation += 1;
    this._stopSubtitleTimer();
    try {
      this.llmAbort?.abort();
    } catch {
      /* ignore */
    }
    try {
      this.ttsAbort?.abort();
    } catch {
      /* ignore */
    }
    this.llmAbort = null;
    this.ttsAbort = null;
  }
}
