/**
 * 不连接 Spatius 的端到端自检（不消耗数字人实时额度）：
 *   GET /api/config -> 3 轮 /api/chat 流式对话 -> 按句 /api/tts 合成 -> MP3 校验
 * 另含：流式切句、PCM 分块、回声判定的纯函数校验。
 *
 * 用法：node scripts/e2e-no-avatar.mjs
 * 完整中文报告写入 %TEMP%/digital-human-e2e.txt，控制台只输出 ASCII 结论。
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isLikelyEcho } from '../src/textguard.js';
import { splitReadySentences } from '../src/sentences.js';
import { chunkPcm, TARGET_SAMPLE_RATE } from '../src/audio.js';

const BASE = process.env.BASE || 'http://localhost:8787';
const report = [];
const log = (...args) => report.push(args.join(' '));
let failures = 0;
let warnings = 0;

function check(name, ok, detail = '') {
  log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ` | ${detail}` : ''}`);
  if (!ok) failures += 1;
}
function warn(name, detail = '') {
  warnings += 1;
  log(`WARN | ${name}${detail ? ` | ${detail}` : ''}`);
}

function looksLikeMp3(buf) {
  if (!buf || buf.length < 4) return false;
  // ID3 标签，或 MPEG 帧同步（11 位全 1）
  const id3 = buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33;
  const frameSync = buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0;
  return id3 || frameSync;
}

async function readSse(res, onDelta) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let full = '';
  let error = '';
  let terminal = '';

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
    if (evt.type === 'delta') {
      full += evt.text || '';
      onDelta?.(evt.text || '');
    } else if (evt.type === 'error') {
      error = evt.message || 'unknown error';
    } else if (evt.type === 'done') {
      terminal = 'done';
    } else if (evt.type === 'aborted') {
      terminal = 'aborted';
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      handleLine(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
    }
  }
  if (buffer.trim()) handleLine(buffer);
  return { full, error, terminal };
}

async function synthesizeSentence(text) {
  const started = performance.now();
  const res = await fetch(`${BASE}/api/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  const ms = Math.round(performance.now() - started);
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    return { ok: false, ms, bytes: 0, detail: `HTTP ${res.status} ${detail.slice(0, 120)}` };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const mp3 = looksLikeMp3(buf);
  return {
    ok: mp3 && buf.length > 800,
    ms,
    bytes: buf.length,
    contentType: res.headers.get('content-type') || '',
    detail: mp3 ? '' : '返回内容不是有效 MP3 或过小',
  };
}

const JOB = {
  title: '活动运营',
  description:
    '负责线上活动策划与执行、数据驱动的活动增长、社群与内容运营；要求具备活动复盘、跨部门协作和 AI 工具应用能力。',
};

async function runTurn(messages, userText, index) {
  messages.push({ role: 'user', content: userText });
  const started = performance.now();
  let firstTokenMs = 0;
  let sentenceBuffer = '';
  const ttsJobs = [];
  let firstSentenceMs = 0;

  const queueSentence = (sentence) => {
    const text = sentence.trim();
    if (!text) return;
    if (!firstSentenceMs) firstSentenceMs = Math.round(performance.now() - started);
    ttsJobs.push(synthesizeSentence(text).then((r) => ({ text, ...r })));
  };

  const res = await fetch(`${BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messages,
      jobTitle: JOB.title,
      jobDescription: JOB.description,
    }),
  });
  if (!res.ok || !res.body) {
    throw new Error(`/api/chat HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }

  const { full, error, terminal } = await readSse(res, (delta) => {
    if (!firstTokenMs) firstTokenMs = Math.round(performance.now() - started);
    sentenceBuffer += delta;
    const { ready, rest } = splitReadySentences(sentenceBuffer);
    sentenceBuffer = rest;
    ready.forEach(queueSentence);
  });
  if (sentenceBuffer.trim()) queueSentence(sentenceBuffer.trim());

  const ttsResults = await Promise.all(ttsJobs);
  const totalMs = Math.round(performance.now() - started);
  return { index, full, error, terminal, firstTokenMs, firstSentenceMs, totalMs, ttsResults };
}

async function main() {
  log(`数字人无 Avatar 链路自检  ${new Date().toISOString()}`);
  log(`BASE=${BASE}（不调用 /api/session-token，不连接 Spatius）`);
  log(`测试岗位 JD：${JOB.title} / ${JOB.description.length} 字\n`);

  // 0) 纯函数：回声判定
  log('== 文本防护 / 音频分块 ==');
  const greeting = '你好，欢迎参加今天的模拟面试，我们先从自我介绍开始吧。';
  check(
    '回声整句可识别',
    isLikelyEcho(greeting, greeting) === true,
  );
  check(
    '真实回答不误判为回声',
    isLikelyEcho('我在活动中负责数据增长和玩法设计，曝光超过四千万。', greeting) === false,
  );

  // 1 秒 16kHz/16bit/mono PCM = 16000*2 = 32000 字节；100ms 一块 = 3200 字节
  const oneSecondPcm = new ArrayBuffer(TARGET_SAMPLE_RATE * 2);
  const chunks = chunkPcm(oneSecondPcm, TARGET_SAMPLE_RATE, 100);
  check(
    'PCM 100ms 分块大小正确',
    chunks.length === 10 && chunks.every((c) => c.byteLength === 3200),
    `${chunks.length} 块`,
  );

  // 1) 配置
  log('\n== 后端配置 ==');
  const cfgRes = await fetch(`${BASE}/api/config`);
  if (!cfgRes.ok) throw new Error(`无法连接后端 ${BASE}`);
  const cfg = await cfgRes.json();
  check('LLM 已配置', cfg.configured?.llm === true, `model=${cfg.llmModel}`);
  check('TTS 音色为中文', /^zh-CN/.test(cfg.ttsVoice || ''), cfg.ttsVoice);
  log(`Spatius configured=${cfg.configured?.spatius}（本测试不使用）`);

  // 2) 三轮真实对话（使用不含真实公司/精确数据的通用模拟回答）
  const answers = [
    '你好，我是市场营销专业的应届毕业生，做过活动运营和内容创作相关的实习。',
    '我曾负责一场线上节日活动，通过数据调整内容节奏，并设计了定制周边和互动玩法，活动话题曝光达到数千万，讨论量也有明显提升。',
    '我平时会用 AI 工具辅助生成活动方案和汇报材料。想请问这个岗位的新人，前三个月最需要做好哪件事？',
  ];

  const messages = [];
  for (let i = 0; i < answers.length; i += 1) {
    log(`\n== 第 ${i + 1} 轮 ==`);
    let r;
    try {
      r = await runTurn(messages, answers[i], i + 1);
    } catch (err) {
      check(`第${i + 1}轮请求`, false, err.message);
      failures += 1;
      break;
    }

    log(`候选人：${answers[i]}`);
    log(`面试官：${r.full || '（空）'}`);
    log(
      `指标：首字=${r.firstTokenMs}ms 首句就绪=${r.firstSentenceMs}ms 整轮(含TTS)=${r.totalMs}ms ` +
        `句子=${r.ttsResults.length} 结束事件=${r.terminal || '无'}`,
    );

    check(`第${i + 1}轮无 SSE 错误`, !r.error, r.error || '');
    check(`第${i + 1}轮有正文`, r.full.trim().length > 0, `${r.full.length} 字`);
    check(`第${i + 1}轮正常结束`, r.terminal === 'done', r.terminal);
    if (r.full.trim() && !/[?？]/.test(r.full)) {
      warn(`第${i + 1}轮回复未包含问号（可能是陈述/反馈，不一定是错误）`);
    }

    const failedTts = r.ttsResults.filter((s) => !s.ok);
    check(
      `第${i + 1}轮每句 TTS 均为有效 MP3`,
      failedTts.length === 0 && r.ttsResults.length > 0,
      r.ttsResults
        .map((s) => (s.ok ? `${s.bytes}B/${s.ms}ms` : `FAIL:${s.detail}`))
        .join(' ; '),
    );

    if (r.full.trim()) messages.push({ role: 'assistant', content: r.full.trim() });
  }

  log(`\n== 汇总 ==`);
  log(`FAILURES=${failures} WARNINGS=${warnings}`);

  const reportPath = join(process.env.TEMP || '.', 'digital-human-e2e.txt');
  writeFileSync(reportPath, report.join('\n'), 'utf8');
  console.log(`FAILURES=${failures} WARNINGS=${warnings}`);
  console.log(`REPORT=${reportPath}`);
  process.exit(failures > 0 ? 1 : 0);
}

main().catch((err) => {
  log(`\n致命错误：${err?.stack || err}`);
  const reportPath = join(process.env.TEMP || '.', 'digital-human-e2e.txt');
  writeFileSync(reportPath, report.join('\n'), 'utf8');
  console.log(`FATAL: ${err?.message}`);
  console.log(`REPORT=${reportPath}`);
  process.exit(2);
});
