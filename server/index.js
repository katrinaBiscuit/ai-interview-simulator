/**
 * 本地后端入口。
 * 职责：
 *  1. /api/config          向前端暴露非敏感配置（App ID / Avatar ID / 区域等）
 *  2. /api/session-token   用 API Key 向 Spatius 换取短期 Session Token
 *  3. /api/chat            流式调用 LLM（SSE），隐藏 LLM Key
 *  4. /api/tts             文本转语音，返回 MP3（Edge TTS，免费无 Key）
 *  5. 生产环境托管 vite build 出的 dist/
 *
 * 只监听本机，不要把带 Key 的后端公开部署。
 */
import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSessionToken } from './spatius.js';
import { streamChat } from './llm.js';
import { synthesizeSpeech, warmupTts, ensureWarmPool } from './tts.js';
import { buildSystemPrompt, GREETING_TEXT, INTERVIEW_STYLES } from './prompt.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const env = process.env;
const PORT = Number(env.PORT || 8787);

const SPATIUS = {
  appId: env.SPATIUS_APP_ID || '',
  apiKey: env.SPATIUS_API_KEY || '',
  avatarId: env.SPATIUS_AVATAR_ID || '',
  // auto：前端 SDK 自动选最近区域；Token 签发回退 us-west（见 spatius.js）
  region: env.SPATIUS_REGION || 'auto',
  consoleEndpoint: env.SPATIUS_CONSOLE_ENDPOINT || '',
};

const LLM = {
  baseUrl: env.LLM_BASE_URL || 'https://open.bigmodel.cn/api/paas/v4',
  apiKey: env.LLM_API_KEY || '',
  model: env.LLM_MODEL || 'glm-4-flash',
  disableThinking: env.LLM_THINKING_DISABLED !== 'false',
};

// 面试场景以中文为主，默认晓伊（实测晓晓在部分时段坏节点比例高，晓伊更稳）；
// 需要更沉稳的男声可在 .env 改成 zh-CN-YunyangNeural
const TTS_VOICE = env.TTS_VOICE || 'zh-CN-XiaoyiNeural';

const isPlaceholder = (v) => !v || v.startsWith('your_');

const app = express();
app.use(express.json({ limit: '1mb' }));

// 简单的请求日志，方便联调时在终端看到每一步
app.use('/api', (req, _res, next) => {
  console.log(`[${new Date().toLocaleTimeString()}] ${req.method} ${req.path}`);
  next();
});

app.get('/api/config', (_req, res) => {
  res.json({
    appId: SPATIUS.appId,
    avatarId: SPATIUS.avatarId,
    region: SPATIUS.region,
    ttsVoice: TTS_VOICE,
    llmModel: LLM.model,
    greeting: GREETING_TEXT,
    styleGreetings: Object.fromEntries(
      Object.entries(INTERVIEW_STYLES).map(([key, val]) => [key, val.greeting]),
    ),
    configured: {
      spatius: !isPlaceholder(SPATIUS.appId) && !isPlaceholder(SPATIUS.apiKey) && !isPlaceholder(SPATIUS.avatarId),
      llm: !isPlaceholder(LLM.apiKey),
    },
  });
});

app.post('/api/session-token', async (_req, res) => {
  try {
    if (isPlaceholder(SPATIUS.apiKey)) {
      return res.status(400).json({ error: '后端未配置 SPATIUS_API_KEY，请填写 .env 后重启服务。' });
    }
    const token = await createSessionToken({
      apiKey: SPATIUS.apiKey,
      region: SPATIUS.region,
      endpoint: SPATIUS.consoleEndpoint,
    });
    res.json({ sessionToken: token });
  } catch (err) {
    console.error('[session-token]', err.message);
    res.status(502).json({ error: err.message });
  }
});

app.post('/api/chat', async (req, res) => {
  const messages = Array.isArray(req.body?.messages) ? req.body.messages : null;
  if (!messages || messages.length === 0) {
    return res.status(400).json({ error: 'messages 不能为空' });
  }

  // JD 由前端在开始前粘贴、仅随请求上传；长度截断防止异常超长输入。
  const jobTitle = String(req.body?.jobTitle || '').slice(0, 100);
  const jobDescription = String(req.body?.jobDescription || '').slice(0, 10000);
  const interviewStyle = String(req.body?.interviewStyle || '');
  const interruptUser = Boolean(req.body?.interruptUser);
  // 收到对话请求的第一刻就在后台检查并重连 TTS 常驻连接（不阻塞 LLM 流式输出），
  // 等 LLM 切出第一句时语音连接已是热连接，省去 1 秒左右的临时握手。
  ensureWarmPool(TTS_VOICE);
  const systemPrompt = buildSystemPrompt({ jobTitle, jobDescription, interviewStyle });
  console.log(
    `[chat] messages=${messages.length} jobTitleSet=${Boolean(jobTitle.trim())} jdChars=${jobDescription.length} style=${interviewStyle || 'standard'}${interruptUser ? ' interruptUser=true' : ''}`,
  );

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const send = (event) => {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  // 浏览器中途断开/打断时中止上游 LLM 请求。
  // 注意：要监听 res 的 close 并判断响应是否已正常结束——
  // POST body 被消费完时 req 也可能触发 close，会误判成“客户端断开”。
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    // 若用户被识别器中途分成两轮，相邻 user 消息合并后再给模型，避免把补充内容当成新话题
    const mergedHistory = [];
    for (const m of messages) {
      const last = mergedHistory[mergedHistory.length - 1];
      if (last && last.role === 'user' && m.role === 'user') {
        last.content = `${last.content}，${m.content}`;
      } else {
        mergedHistory.push({ role: m.role, content: String(m.content || '') });
      }
    }

    // 压力面主动插话：候选人连续说太久被现场打断，明确指示模型先喊停再抓一个核心点，篇幅极短
    const lastMerged = mergedHistory[mergedHistory.length - 1];
    // 硬拦截纯语气词/寒暄碎片（如“嗯面试官”）：免费模型遇到这种空输入容易从 JD 里抓词编经历，
    // 不送 LLM，直接固定回一句“没听清请直接开始”，保证零脑补。
    const normalizedLastUser = String(lastMerged?.role === 'user' ? lastMerged.content : '')
      .replace(/[\s，。！？、,.!?~～…·]/g, '');
    const isFillerOnly =
      normalizedLastUser.length > 0 &&
      normalizedLastUser.length <= 12 &&
      /^(?:嗯|啊|哦|呃|额|唉|喂|唔|那个|就是|你好|您好|面试官|老师|大家好|在吗|能听到吗|听得到吗)+$/.test(
        normalizedLastUser,
      );
    if (!interruptUser && isFillerOnly) {
      console.log(`[chat] filler-only user input "${normalizedLastUser}" -> 固定追问，不走 LLM`);
      send({
        type: 'delta',
        text: '没听清，你刚才只说了个开头。请直接开始自我介绍：姓名、学校，再加一个最有代表性的项目。',
      });
      send({ type: 'done' });
      res.end();
      return;
    }

    if (interruptUser && lastMerged?.role === 'user') {
      lastMerged.content +=
        '\n\n【现场情况：候选人这段话说了很久还没讲到重点，你现在当场打断他。请先用一句极短口语直接喊停（如“停，别铺垫了，说重点。”或“打断一下。”），紧接着只追问他刚才提到的最核心一个数据或动作，整段不超过 30 个字，不要复述他前面说的话。】';
    }

    // 岗位化 System Prompt 由后端构建并注入，前端只传对话历史与 JD 文本
    const messagesWithPrompt = [
      { role: 'system', content: systemPrompt },
      ...mergedHistory,
    ];

    // 免费模型有时不遵守“不要叫名字开头”，在输出给前端前硬剥掉开头的“候选人姓名+逗号”
    const allUserText = mergedHistory
      .filter((m) => m.role === 'user')
      .map((m) => m.content)
      .join(' ');
    const nameMatch = allUserText.match(/我叫\s*([\u4e00-\u9fa5]{2,3})/);
    const candidateName = nameMatch ? nameMatch[1] : '';
    let prefixChecked = !candidateName;
    let pendingHead = '';
    let emitted = false;

    const emitDelta = (text) => {
      if (!text) return;
      emitted = true;
      send({ type: 'delta', text });
    };

    for await (const delta of streamChat({
      ...LLM,
      messages: messagesWithPrompt,
      signal: controller.signal,
    })) {
      if (prefixChecked) {
        emitDelta(delta);
        continue;
      }
      pendingHead += delta;
      const head = pendingHead.trimStart();
      if (head.startsWith(candidateName)) {
        if (head.length < candidateName.length + 2) continue; // 等名字后的标点
        const after = head.slice(candidateName.length);
        const punctMatch = after.match(/^[\s，,、：:]+/);
        if (punctMatch) {
          prefixChecked = true;
          emitDelta(after.slice(punctMatch[0].length));
          pendingHead = '';
          continue;
        }
      }
      if (head.length >= candidateName.length + 4 || /[，,。！？!?]/.test(head)) {
        prefixChecked = true;
        emitDelta(pendingHead);
        pendingHead = '';
      }
    }
    if (!prefixChecked && pendingHead) emitDelta(pendingHead);
    if (!emitted) {
      send({ type: 'error', message: '模型没有返回正文（可能只返回了思考内容），请更换模型或检查 LLM_THINKING_DISABLED 配置。' });
    } else {
      send({ type: 'done' });
    }
  } catch (err) {
    if (controller.signal.aborted) {
      // 用户主动打断，不算错误
      send({ type: 'aborted' });
    } else {
      console.error('[chat]', err.message);
      let message = err.message;
      if (/429|1305|访问量过大|rate limit|too many requests/i.test(message)) {
        message =
          '大模型当前访问繁忙（免费模型限流），后端已自动重试仍未成功。请等待约 10 秒后再发送一次；若持续出现，可在 .env 更换 LLM_MODEL 或改用其他 OpenAI 兼容服务。';
      }
      send({ type: 'error', message });
    }
  } finally {
    res.end();
  }
});

// 说话预热：前端检测到用户开始说话（距上次预热超过 15 秒）时调用，趁用户说话期间把语音连接预热好
app.post('/api/tts/prepare', (_req, res) => {
  ensureWarmPool(TTS_VOICE);
  res.json({ ok: true });
});

app.post('/api/tts', async (req, res) => {
  const controller = new AbortController();
  try {
    const text = String(req.body?.text || '').slice(0, 1000);
    if (!text.trim()) {
      return res.status(400).json({ error: 'text 不能为空' });
    }
    const startedAt = Date.now();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    const mp3 = await synthesizeSpeech(text, TTS_VOICE, { signal: controller.signal });
    if (controller.signal.aborted) return;
    if (mp3.length === 0) {
      return res.status(400).json({ error: '清洗后没有可朗读文本' });
    }
    console.log(`[tts] ${text.length}字 合成 ${Date.now() - startedAt}ms`);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.send(mp3);
  } catch (err) {
    if (controller?.signal.aborted || err?.name === 'AbortError') return;
    console.error('[tts]', err.message);
    res.status(502).json({ error: `TTS 合成失败：${err.message}` });
  }
});

// 生产模式：托管前端构建产物
const distDir = path.join(ROOT, 'dist');
app.use(express.static(distDir));
app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(distDir, 'index.html'), (err) => {
    if (err) {
      res.status(200).send(
        '<h1>后端已启动，但还没有构建前端。</h1><p>开发模式请运行 <code>npm run dev</code> 后访问 Vite 地址（默认 http://localhost:5180）；生产模式请先 <code>npm run build</code>。</p>',
      );
    }
  });
});

app.listen(PORT, () => {
  console.log(`\n  API 服务已启动: http://localhost:${PORT}`);
  console.log(`  Spatius: ${SPATIUS.region} | App ID ${mask(SPATIUS.appId)} | Avatar ${mask(SPATIUS.avatarId)}`);
  console.log(`  LLM: ${LLM.model} @ ${LLM.baseUrl}`);
  console.log(`  TTS voice: ${TTS_VOICE}\n`);
  // 开场白 + 压力面高频极短开头一并预合成进缓存：命中缓存的短句 TTS 0ms 返回
  warmupTts(TTS_VOICE, [
    ...Object.values(INTERVIEW_STYLES).map((s) => s.greeting),
    '停，',
    '打断一下，',
    '说重点。',
  ]);
});

function mask(v) {
  if (!v || isPlaceholder(v)) return '未配置';
  return v.length > 8 ? `${v.slice(0, 4)}…${v.slice(-4)}` : '已配置';
}
