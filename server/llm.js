/**
 * 大模型对话封装（OpenAI 兼容 /chat/completions，SSE 流式）。
 * 默认使用智谱免费模型 GLM-4-Flash（通过 .env 配置）；换成硅基流动等兼容服务只需改环境变量。
 */

/**
 * 流式生成回复文本。
 * @param {object} opts
 * @param {string} opts.baseUrl   例如 https://open.bigmodel.cn/api/paas/v4
 * @param {string} opts.apiKey
 * @param {string} opts.model     例如 glm-4-flash
 * @param {Array}  opts.messages  OpenAI 消息数组
 * @param {boolean} [opts.disableThinking] 关闭 GLM-4.7 思考模式以降低延迟
 * @param {AbortSignal} [opts.signal]
 * @returns {AsyncGenerator<string>} 逐段 yield 正文增量（忽略 reasoning_content）
 */
export async function* streamChat({ baseUrl, apiKey, model, messages, disableThinking = true, signal }) {
  if (!apiKey || apiKey.startsWith('your_')) {
    throw new Error('未配置 LLM_API_KEY，请复制 .env.example 为 .env 并填入大模型 Key。');
  }

  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;

  const sleep = (ms) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        },
        { once: true },
      );
    });

  // 免费模型高峰期常返回 429（智谱 code 1305「访问量过大」）或网关 5xx。
  // 这些都发生在响应头阶段、尚未向浏览器输出任何文字，可以安全地指数退避重试。
  const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
  const MAX_ATTEMPTS = 4;

  let res = null;
  let errorText = '';
  let lastMessage = 'LLM 请求失败';
  // GLM-4-Flash 等非思考模型不接受 thinking 字段；被 400 拒绝一次后移除再试。
  let thinkingRejected = false;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    const payload = {
      model,
      messages,
      stream: true,
      temperature: 0.7,
      // 给可能的思考过程预留额度：部分模型 reasoning 也计入 max_tokens，过小会导致正文为空
      max_tokens: 1024,
    };
    if (disableThinking && !thinkingRejected) {
      payload.thinking = { type: 'disabled' };
    }

    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      lastMessage = `网络错误，无法连接 LLM：${err.message}`;
      if (attempt === MAX_ATTEMPTS - 1) throw new Error(lastMessage);
      const wait = Math.min(1000 * 2 ** attempt, 4000) + Math.floor(Math.random() * 300);
      console.warn(`[llm] 网络异常，${wait}ms 后重试（${attempt + 1}/${MAX_ATTEMPTS}）：${err.message}`);
      await sleep(wait);
      continue;
    }

    if (res.ok && res.body) break;

    errorText = await res.text().catch(() => '');
    lastMessage = `LLM 接口返回 ${res.status}：${errorText.slice(0, 500)}`;

    // thinking 参数不被当前模型接受：移除后立即重试，不占用退避等待
    if (
      res.status === 400 &&
      disableThinking &&
      !thinkingRejected &&
      /thinking/i.test(errorText)
    ) {
      thinkingRejected = true;
      console.warn('[llm] 当前模型不接受 thinking 参数，已移除后重试。');
      continue;
    }

    if (RETRY_STATUS.has(res.status) && attempt < MAX_ATTEMPTS - 1) {
      let wait = Math.min(1000 * 2 ** attempt, 4000) + Math.floor(Math.random() * 300);
      const retryAfter = Number(res.headers.get('retry-after'));
      if (Number.isFinite(retryAfter) && retryAfter > 0) {
        wait = Math.min(retryAfter * 1000, 5000);
      }
      console.warn(`[llm] ${res.status}，${wait}ms 后重试（${attempt + 1}/${MAX_ATTEMPTS}）`);
      await sleep(wait);
      continue;
    }

    throw new Error(lastMessage);
  }

  if (!res?.ok || !res.body) {
    throw new Error(lastMessage || `LLM 接口返回异常：${errorText.slice(0, 300)}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // SSE 以换行分隔事件
      let newlineIndex;
      while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);

        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;

        try {
          const json = JSON.parse(payload);
          // 思考模型的 reasoning_content 不朗读，只取正文 content
          const delta = json.choices?.[0]?.delta?.content;
          if (delta) yield delta;
        } catch {
          // 个别厂商会在流中插入非 JSON 注释行，忽略即可
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}
