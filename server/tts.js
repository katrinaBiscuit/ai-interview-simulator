/**
 * TTS 封装：Edge 浏览器“大声朗读”背后的免费在线语音接口（msedge-tts）。
 * 输出 24kHz 单声道 MP3；浏览器端解码并重采样为 PCM16 后喂给 Spatius（或调试模式直接播放）。
 *
 * 实测关键结论（2026-12-23 抓包验证）：
 * 1. 单个连接约有 25%–40% 概率连上“坏节点”：服务器返回 turn.start 后不推任何音频字节，
 *    约 3.2s 后以 TCP 1006 异常断线（Stream closed ... no turn.end received）。
 * 2. 坏节点是否连上与“同 IP 并发”无关：4 条各自独立的 WebSocket 并发时通常 3 条在 1.2–2.9s 成功。
 *    因此把失败重试串在一条队里（3s+3s+2s≈9s，后续句子继续排队到 16s）是最慢的做法。
 * 3. 本文件采用“2 条常驻预热连接池 + 多句并行合成 + 并发对冲重试”：
 *    - 常驻连接省去每句 0.8–1.1s 的 WebSocket 握手，复用健康连接时单句约 0.9–1.4s；
 *    - 一条常驻连接 1.6s 未出完整结果（或池子全忙），立即在空闲常驻槽/新连接上并行抢跑；
 *    - 对冲只掐掉失败的“这一条语音流”（audioStream.destroy 后 SDK 会忽略该 requestId 后续包），
 *      尽量保留底层健康 WebSocket 继续复用；网络层异常才关闭重连。
 */
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';

const CACHE_LIMIT = 50;
const MAX_CONCURRENT_SOCKETS = 4;
const WARM_POOL_SIZE = 3;
const WARM_TURNS_BEFORE_RECYCLE = 40;
// 健康常驻连接首包只要 200–600ms；超过 2.2s 还没出第一个字节才说明卡在坏节点，此时再并行抢跑。
// 旧版 1.6s 无脑对冲会把本快合成完的句子掐掉重来、并大量开新 WebSocket 触发 Bing 握手限流（4.5s 超时）。
const HEDGE_DELAY_MS = 2200;
const SECOND_HEDGE_MS = 4200;
const MAX_ATTEMPTS = 4;

const mp3Cache = new Map();

// 全局限流：最多同时存在 MAX_CONCURRENT_SOCKETS 个 TTS WebSocket 连接
let activeSockets = 0;
const socketWaiters = new Set();

function releasePermit() {
  activeSockets = Math.max(0, activeSockets - 1);
  const next = socketWaiters.values().next();
  if (!next.done) next.value();
}

async function withSocketPermit(signal, fn) {
  let acquired = false;
  const acquire = () => {
    if (acquired) return;
    acquired = true;
    activeSockets += 1;
  };

  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (activeSockets < MAX_CONCURRENT_SOCKETS) {
    acquire();
  } else {
    await new Promise((resolve, reject) => {
      const wake = () => {
        socketWaiters.delete(wake);
        signal?.removeEventListener('abort', onAbort);
        acquire();
        resolve();
      };
      const onAbort = () => {
        socketWaiters.delete(wake);
        signal?.removeEventListener('abort', onAbort);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      socketWaiters.add(wake);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  try {
    return await fn();
  } finally {
    if (acquired) {
      acquired = false;
      releasePermit();
    }
  }
}

/**
 * 在指定 client 上跑一次合成。closeClientOnAbort=false 时（常驻池槽位被对冲取消）
 * 只销毁当前音频流而保留底层 WebSocket，方便下一句直接复用。
 */
async function streamMp3(
  client,
  text,
  voice,
  signal,
  { firstByteTimeoutMs = 3000, closeClientOnAbort = false, onFirstByte } = {},
) {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  let audioStream = null;
  let socketBroken = false;
  const onAbort = () => {
    try {
      audioStream?.destroy(new Error('aborted'));
    } catch {
      /* ignore */
    }
    if (closeClientOnAbort) {
      try {
        client.close();
      } catch {
        /* ignore */
      }
    }
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  let firstByteTimer = null;
  try {
    await client.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    const { audioStream: stream } = client.toStream(text);
    audioStream = stream;

    let receivedBytes = 0;
    firstByteTimer = setTimeout(() => {
      if (receivedBytes === 0) {
        socketBroken = true;
        try {
          audioStream.destroy(new Error(`TTS 首包 ${firstByteTimeoutMs}ms 超时`));
        } catch {
          /* ignore */
        }
      }
    }, firstByteTimeoutMs);

    const chunks = [];
    for await (const chunk of audioStream) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (receivedBytes === 0 && chunk.length > 0) {
        clearTimeout(firstByteTimer);
        onFirstByte?.();
      }
      receivedBytes += chunk.length;
      chunks.push(Buffer.from(chunk));
    }

    const mp3 = Buffer.concat(chunks);
    if (mp3.length < 200) {
      throw new Error('TTS 返回音频过小，可能是文本为空或语音服务暂时不可用。');
    }
    return mp3;
  } catch (err) {
    // 非主动对冲取消的错误（如断流、超时、socket 关闭）说明底层连接不可信，关闭之
    if (!(signal?.aborted && !closeClientOnAbort)) socketBroken = true;
    throw err;
  } finally {
    if (firstByteTimer) clearTimeout(firstByteTimer);
    signal?.removeEventListener('abort', onAbort);
    if (socketBroken) {
      try {
        client.close();
      } catch {
        /* ignore */
      }
    }
  }
}

// ---- 常驻预热连接池（2 个槽位） ----
const warmSlots = [];

function createWarmClient(voice) {
  return new MsEdgeTTS({ synthesisTimeoutMs: 10000, connectionTimeoutMs: 6500 });
}

async function connectSlot(slot, voice) {
  if (slot.connecting) return slot.connecting;
  slot.connecting = (async () => {
    const wsState = slot.client?._ws?.readyState;
    if (!slot.client || (wsState !== undefined && wsState !== 1)) {
      try {
        slot.client?.close();
      } catch {
        /* ignore */
      }
      slot.client = createWarmClient(voice);
      slot.voice = voice;
      slot.turns = 0;
    }
    await slot.client.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
  })().finally(() => {
    slot.connecting = null;
  });
  return slot.connecting;
}

function recycleSlot(slot, voice) {
  try {
    slot.client?.close();
  } catch {
    /* ignore */
  }
  slot.client = createWarmClient(voice);
  slot.voice = voice;
  slot.turns = 0;
  slot.lastUsedAt = Date.now();
}

// 新建连接后微软服务端第一回合语音模型还有额外冷启动（实测约 1.5s，第二回合起才降到 ~0.6s）。
// 后台换完连接后趁 slot.busy 独占期先悄悄合成一句极短的“好。”，把会话嗓子暖开再放回池子。
function warmFreshSlotSession(slot, voice) {
  recycleSlot(slot, voice);
  slot.busy = true;
  (async () => {
    try {
      await connectSlot(slot, voice);
      await streamMp3(slot.client, '好。', voice, null, {
        firstByteTimeoutMs: 4000,
        closeClientOnAbort: false,
      });
      slot.lastUsedAt = Date.now();
    } catch {
      /* 热身失败不影响后续，真实请求会自行重连 */
    } finally {
      slot.busy = false;
    }
  })();
}

const WARM_IDLE_REFRESH_MS = 45000;

export function ensureWarmPool(voice) {
  const now = Date.now();
  if (warmSlots.length === 0) {
    for (let i = 0; i < WARM_POOL_SIZE; i++) {
      warmSlots.push({
        client: createWarmClient(voice),
        voice,
        busy: false,
        turns: 0,
        lastUsedAt: now,
        connecting: null,
      });
    }
  }
  // 轮流刷新闲置超过 45 秒的连接（一次最多刷 1 个，保证永远有另外 2 个热连接可立即用）；
  // 在“用户刚开始说话”和“刚发出 LLM 请求”时后台执行，避开合成关键路径。
  let refreshedThisCall = false;
  for (const slot of warmSlots) {
    if (slot.busy) continue;
    if (!refreshedThisCall && now - (slot.lastUsedAt || 0) > WARM_IDLE_REFRESH_MS) {
      slot.lastUsedAt = now;
      refreshedThisCall = true;
      warmFreshSlotSession(slot, voice);
      continue;
    }
    connectSlot(slot, voice).catch(() => {});
  }
}

// 空闲保活：候选人思考或说话时（经常隔 1–3 分钟才发一轮），WebSocket 容易被 NAT/服务端静默闲置关闭。
// 每 25 秒给打开的常驻连接发一次协议层 ping，保持连接常热，下一句话不用再花 1 秒握手。
const keepAliveTimer = setInterval(() => {
  for (const slot of warmSlots) {
    try {
      if (!slot.busy && slot.client?._ws?.readyState === 1) slot.client._ws.ping?.();
    } catch {
      /* 忽略 ping 异常，下次 connectSlot 会重连 */
    }
  }
}, 25000);
keepAliveTimer.unref?.();

function claimFreeWarmSlot(voice) {
  for (const slot of warmSlots) {
    if (!slot.busy && slot.voice === voice) {
      slot.busy = true;
      return slot;
    }
  }
  return null;
}

function runWarmAttempt(slot, text, voice, signal, onFirstByte) {
  return withSocketPermit(signal, async () => {
    try {
      await connectSlot(slot, voice);
      const mp3 = await streamMp3(slot.client, text, voice, signal, {
        firstByteTimeoutMs: 3000,
        closeClientOnAbort: false,
        onFirstByte,
      });
      slot.turns += 1;
      slot.lastUsedAt = Date.now();
      if (slot.turns >= WARM_TURNS_BEFORE_RECYCLE) {
        recycleSlot(slot, voice);
        connectSlot(slot, voice).catch(() => {});
      }
      return mp3;
    } catch (err) {
      // 仅因对冲胜出被主动取消且底层 socket 仍健康时保留复用；其余异常换一条新连接
      if (slot.client?._ws?.readyState !== 1) {
        recycleSlot(slot, voice);
        connectSlot(slot, voice).catch(() => {});
      }
      throw err;
    } finally {
      slot.busy = false;
    }
  });
}

function runFreshAttempt(text, voice, signal, onFirstByte) {
  return withSocketPermit(signal, async () => {
    const client = createWarmClient(voice);
    try {
      return await streamMp3(client, text, voice, signal, {
        firstByteTimeoutMs: 3600,
        closeClientOnAbort: true,
        onFirstByte,
      });
    } finally {
      try {
        client.close();
      } catch {
        /* ignore */
      }
    }
  });
}

function runAttempt(text, voice, signal, onFirstByte) {
  const slot = claimFreeWarmSlot(voice);
  if (slot) return runWarmAttempt(slot, text, voice, signal, onFirstByte);
  return runFreshAttempt(text, voice, signal, onFirstByte);
}

/** 并发对冲：1.6s 未出结果并行抢跑第 2 路，失败立即补新连接，先成功的那一路胜出并掐掉其余。 */
function synthesizeHedged(text, voice, signal) {
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));

  const hedgeController = new AbortController();
  const onExternalAbort = () => hedgeController.abort();
  signal?.addEventListener('abort', onExternalAbort, { once: true });

  return new Promise((resolve, reject) => {
    let settled = false;
    let launched = 0;
    let failedCount = 0;
    let anyFirstByte = false;
    let lastError = null;
    const timers = [];

    const cleanup = () => {
      timers.forEach(clearTimeout);
      signal?.removeEventListener('abort', onExternalAbort);
    };

    const finishOk = (mp3) => {
      if (settled) return;
      settled = true;
      cleanup();
      hedgeController.abort(); // 立即断开其它正在跑的对冲连接
      resolve(mp3);
    };

    const finishFail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      hedgeController.abort();
      reject(err || lastError || new Error('TTS 合成失败'));
    };

    const launch = () => {
      if (settled || hedgeController.signal.aborted || launched >= MAX_ATTEMPTS) return;
      launched += 1;
      runAttempt(text, voice, hedgeController.signal, () => {
        anyFirstByte = true;
      })
        .then((mp3) => finishOk(mp3))
        .catch((err) => {
          if (settled) return;
          if (hedgeController.signal.aborted) {
            if (signal?.aborted) finishFail(new DOMException('Aborted', 'AbortError'));
            return;
          }
          failedCount += 1;
          lastError = err;
          console.warn(`[tts] 一条连接失败，补发/保留对冲（${text.slice(0, 8)}…）：${err.message.slice(0, 40)}`);
          // 只要还有尝试名额且尚未决出胜负，立刻补发一条新连接
          launch();
          if (failedCount >= launched && launched >= MAX_ATTEMPTS) {
            finishFail(lastError);
          }
        });
    };

    timers.push(
      setTimeout(() => {
        if (!anyFirstByte) launch();
      }, HEDGE_DELAY_MS),
    );
    timers.push(
      setTimeout(() => {
        if (!anyFirstByte) launch();
      }, SECOND_HEDGE_MS),
    );

    launch();
  });
}

/**
 * 合成语音：缓存命中直接返回；未命中走并发对冲；可被 AbortSignal 随时取消。
 * @param {string} rawText
 * @param {string} voice
 * @param {{signal?: AbortSignal}} [opts]
 * @returns {Promise<Buffer>} MP3 音频
 */
export async function synthesizeSpeech(rawText, voice, { signal } = {}) {
  const text = sanitizeForSpeech(rawText);
  if (!text) return Buffer.alloc(0);

  const cacheKey = `${voice}:${text}`;
  const cached = mp3Cache.get(cacheKey);
  if (cached) {
    mp3Cache.delete(cacheKey);
    mp3Cache.set(cacheKey, cached);
    return cached;
  }

  const mp3 = await synthesizeHedged(text, voice, signal);
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  mp3Cache.set(cacheKey, mp3);
  while (mp3Cache.size > CACHE_LIMIT) {
    mp3Cache.delete(mp3Cache.keys().next().value);
  }
  return mp3;
}

/**
 * 服务启动后预热：顺带把 4 种固定开场白提前合成进缓存，
 * 用户点「开始对话」时开场白直接命中内存缓存，0ms 返回。
 */
export async function warmupTts(voice, preloadTexts = []) {
  ensureWarmPool(voice);
  for (const text of preloadTexts) {
    try {
      const t0 = Date.now();
      await synthesizeSpeech(text, voice);
      console.log(`[tts] 开场白预合成完成 ${Date.now() - t0}ms（${text.slice(0, 10)}…）`);
    } catch (err) {
      console.warn('[tts] 开场白预合成失败（不影响后续实时合成）：', err.message);
    }
  }
}

/** 去掉不适合朗读的 Markdown / 链接 / emoji，避免 TTS 念出符号。 */
export function sanitizeForSpeech(text) {
  return String(text)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[*_#`~|>]/g, '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}
