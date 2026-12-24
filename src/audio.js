/**
 * 音频工具：把 TTS 返回的 MP3 解码、重采样并转换成 Spatius 要求的
 * 16-bit 小端 PCM 单声道（PCM16 mono）。
 *
 * 参考：https://docs.spatius.ai/sdk-reference/web-sdk/reference#audioformat
 */

// 与官方 Direct Mode 示例一致，全链路固定 16kHz 单声道 PCM16。
// Edge TTS 输出 24kHz MP3，由 AudioContext 解码时自动重采样到该速率。
const TARGET_SAMPLE_RATE = 16000;

/**
 * @param {Blob} mp3Blob
 * @param {number} [sampleRate]
 * @returns {Promise<ArrayBuffer>} PCM16 ArrayBuffer
 */
let sharedDecodeCtx = null;

export async function mp3ToPcm16(mp3Blob, sampleRate = TARGET_SAMPLE_RATE) {
  const encoded = await mp3Blob.arrayBuffer();

  // 复用同一个 AudioContext 做解码重采样：每句新建再 close 会反复初始化声卡链路，多花几百毫秒。
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!sharedDecodeCtx || sharedDecodeCtx.sampleRate !== sampleRate || sharedDecodeCtx.state === 'closed') {
    sharedDecodeCtx = new Ctx({ sampleRate });
  }

  // slice(0) 复制一份，因为 decodeAudioData 会 detach 传入的 ArrayBuffer
  const audioBuffer = await sharedDecodeCtx.decodeAudioData(encoded.slice(0));

  // Edge TTS 输出本就是单声道；保险起见仍做一次混音
  const channels = audioBuffer.numberOfChannels;
  const length = audioBuffer.length;
  const mono = new Float32Array(length);

  for (let ch = 0; ch < channels; ch++) {
    const data = audioBuffer.getChannelData(ch);
    if (channels === 1) {
      mono.set(data);
    } else {
      for (let i = 0; i < length; i++) mono[i] += data[i] / channels;
    }
  }

  const pcm = new Int16Array(length);
  for (let i = 0; i < length; i++) {
    const s = Math.max(-1, Math.min(1, mono[i]));
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return pcm.buffer;
}

/**
 * 把整段 PCM 切成约 chunkMs 毫秒的小块，便于流式 send。
 * @param {ArrayBuffer} pcmBuffer
 * @param {number} sampleRate
 * @param {number} [chunkMs]
 * @returns {Array<ArrayBuffer>}
 */
export function chunkPcm(pcmBuffer, sampleRate = TARGET_SAMPLE_RATE, chunkMs = 100) {
  const chunkBytes = Math.floor(((sampleRate * 2) / 1000) * chunkMs);
  const chunks = [];
  for (let offset = 0; offset < pcmBuffer.byteLength; offset += chunkBytes) {
    chunks.push(pcmBuffer.slice(offset, Math.min(offset + chunkBytes, pcmBuffer.byteLength)));
  }
  return chunks;
}

export { TARGET_SAMPLE_RATE };
