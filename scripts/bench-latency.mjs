/**
 * 开口延迟基准（不连接 Spatius、不消耗数字人额度）。
 *
 * 测量口径：从“文本/识别结果提交到后端”开始，到
 *   LLM 响应头 -> 首个 token -> 首个完整句 -> 首句 TTS 整段 MP3 完成。
 * 浏览器内的 MP3 解码/重采样、AvatarKit 缓冲与声卡出声无法在 Node 中测量，
 * 语音模式下“用户停嘴 -> ASR final”的尾点也依赖浏览器，均不计入本脚本。
 *
 * 用法：node scripts/bench-latency.mjs [轮数，默认 4]
 * 前置：后端已在 BASE_URL（默认 http://localhost:8787）启动。
 */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { splitReadySentences } from '../src/sentences.js';

const BASE = process.env.BASE_URL || 'http://localhost:8787';
const ROUNDS = Math.max(1, Number(process.argv[2]) || 4);

const INPUTS = [
  '你好，我准备好了，我们开始吧。',
  '我有一段活动运营的实习经历。',
  '我最有成就感的是一次线上增长活动。',
  '我平时会用 AI 工具辅助做方案和复盘。',
];

const median = (xs) => {
  const a = [...xs].filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return NaN;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
};
const f0 = (x) => (Number.isFinite(x) ? `${Math.round(x)}ms` : '–');

async function measureTts(text) {
  const t0 = performance.now();
  const res = await fetch(`${BASE}/api/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`TTS ${res.status}: ${detail.slice(0, 160)}`);
  }
  // 当前 /api/tts 是整句合成完才响应，因此响应头时间≈整句合成耗时；
  // 未来若改为流式转发，这里的“首字节”才会明显小于总时长。
  const headersAt = performance.now() - t0;
  const buf = Buffer.from(await res.arrayBuffer());
  const total = performance.now() - t0;
  const isMp3 =
    buf.length >= 200 &&
    (buf.subarray(0, 3).toString('latin1') === 'ID3' || buf[0] === 0xff);
  if (!isMp3) throw new Error('TTS 返回不是有效 MP3');

  return { headersAt, total, bytes: buf.length };
}

async function measureChat(userText) {
  const t0 = performance.now();
  const res = await fetch(`${BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // 每轮独立单条消息，避免历史变长让输出越来越长、污染延迟对比。
    body: JSON.stringify({ messages: [{ role: 'user', content: userText }] }),
  });
  if (!res.ok || !res.body) {
    throw new Error(`chat ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
  }

  const ttfb = performance.now() - t0;
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let lineBuffer = '';
  let textBuffer = '';
  let firstTokenAt = NaN;
  let firstSentenceAt = NaN;
  let firstSentence = '';
  let ttsPromise = null;
  let llmTotal = NaN;
  let streamError = '';

  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (!payload) return;
    let evt;
    try {
      evt = JSON.parse(payload);
    } catch {
      return;
    }
    if (evt.type === 'delta' && evt.text) {
      if (!Number.isFinite(firstTokenAt)) firstTokenAt = performance.now() - t0;
      textBuffer += evt.text;
      if (!ttsPromise) {
        const { ready } = splitReadySentences(textBuffer);
        if (ready.length > 0) {
          firstSentenceAt = performance.now() - t0;
          firstSentence = ready[0];
          // 与前端一致：第一句一切出就立刻合成 TTS，不等 LLM 整段结束。
          ttsPromise = measureTts(firstSentence);
        }
      }
    } else if (evt.type === 'error') {
      streamError = evt.message || 'SSE error';
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    lineBuffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = lineBuffer.indexOf('\n')) >= 0) {
      handleLine(lineBuffer.slice(0, idx));
      lineBuffer = lineBuffer.slice(idx + 1);
    }
  }
  if (lineBuffer.trim()) handleLine(lineBuffer);
  llmTotal = performance.now() - t0;

  if (streamError) throw new Error(streamError);
  if (!ttsPromise) {
    // 模型始终没产出可断句内容时，用整段兜底（正常不会发生）。
    const tail = textBuffer.trim();
    if (!tail) throw new Error('模型没有返回正文');
    firstSentenceAt = llmTotal;
    firstSentence = tail;
    ttsPromise = measureTts(tail);
  }

  const tts = await ttsPromise;
  return {
    input: userText,
    firstTokenAt,
    firstSentenceAt,
    firstSentence,
    sentenceChars: firstSentence.length,
    tts,
    // 提交 -> 首句 MP3 完整可解码（TTS 从首句切出后才开始）
    audioReadyAt: firstSentenceAt + tts.total,
    llmTotal,
  };
}

const lines = [];
const log = (s = '') => {
  console.log(s);
  lines.push(s);
};

log(`开口延迟基准  ${new Date().toISOString()}`);
log(`BASE=${BASE}  rounds=${ROUNDS}（不调用 Spatius，不消耗数字人额度）`);

try {
  const config = await fetch(`${BASE}/api/config`).then((r) => r.json());
  log(`LLM=${config.llmModel}  TTS=${config.ttsVoice}`);
} catch {
  console.error(`无法连接 ${BASE}，请先启动后端：node server/index.js`);
  process.exit(1);
}

// 第一次 TTS 包含 Edge WebSocket/鉴权冷启动，单独测，不计入热延迟中位数。
log('\n== TTS 冷启动（首次连接）==');
try {
  const cold = await measureTts('你好，我们开始吧。');
  log(`冷启动整句合成：${f0(cold.total)}（${cold.bytes}B）`);
} catch (err) {
  log(`冷启动 TTS 失败：${err.message}`);
}

const results = [];
log('\n== 对话轮次（LLM 流式 + 首句 TTS）==');
for (let i = 0; i < ROUNDS; i += 1) {
  const input = INPUTS[i % INPUTS.length];
  process.stdout.write(`第 ${i + 1}/${ROUNDS} 轮…`);
  try {
    const r = await measureChat(input);
    results.push(r);
    console.log(' done');
    log(
      [
        `#${i + 1}`,
        `首字 ${f0(r.firstTokenAt)}`,
        `首句 ${f0(r.firstSentenceAt)}（${r.sentenceChars}字）`,
        `TTS ${f0(r.tts.total)}`,
        `首句音频就绪 ${f0(r.audioReadyAt)}`,
        `LLM整轮 ${f0(r.llmTotal)}`,
      ].join(' | '),
    );
    log(`     首句：${r.firstSentence}`);
  } catch (err) {
    console.log(' FAIL');
    log(`#${i + 1} 失败：${err.message}`);
  }
}

if (results.length) {
  log('\n== 中位数 ==');
  log(`LLM 首 token        : ${f0(median(results.map((r) => r.firstTokenAt)))}`);
  log(`首句切出            : ${f0(median(results.map((r) => r.firstSentenceAt)))}`);
  log(`首句 TTS 整段合成   : ${f0(median(results.map((r) => r.tts.total)))}`);
  log(`首句音频就绪(提交起): ${f0(median(results.map((r) => r.audioReadyAt)))}`);
  log(`LLM 整轮流式结束    : ${f0(median(results.map((r) => r.llmTotal)))}`);
  log('\n说明：以上为后端/网络/模型/TTS 耗时；未含浏览器 ASR 尾点、MP3 解码重采样、');
  log('AvatarKit 抖动缓冲与声卡播放。语音模式页面“识别断句等待”卡可看到我们自己的聚合窗口。');
}

const reportPath = join(tmpdir(), 'digital-human-latency.txt');
await writeFile(reportPath, lines.join('\n'), 'utf-8');
console.log(`\nREPORT=${reportPath}`);

if (results.length === 0) process.exit(1);
