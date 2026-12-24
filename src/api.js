/**
 * 与本地后端通信的封装。浏览器端不持有任何 API Key。
 */

async function readError(res) {
  try {
    const data = await res.json();
    return data.error || `请求失败（${res.status}）`;
  } catch {
    return `请求失败（${res.status}）`;
  }
}

export async function getConfig() {
  const res = await fetch('/api/config');
  if (!res.ok) throw new Error(await readError(res));
  return res.json();
}

export async function fetchSessionToken() {
  const res = await fetch('/api/session-token', { method: 'POST' });
  if (!res.ok) throw new Error(await readError(res));
  const data = await res.json();
  return data.sessionToken;
}

/** 后台预热 TTS 常驻连接（不等结果，失败静默忽略）。 */
export function prepareTts() {
  fetch('/api/tts/prepare', { method: 'POST' }).catch(() => {});
}

/** 请求 TTS，返回 MP3 Blob。 */
export async function synthesizeTts(text, signal) {
  const res = await fetch('/api/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
    signal,
  });
  if (!res.ok) throw new Error(await readError(res));
  return res.blob();
}

/**
 * 流式对话：POST /api/chat（SSE）。
 * @param {Array} messages 不含 system 的对话历史（system 由后端注入）
 * @param {object} opts
 * @param {AbortSignal} opts.signal
 * @param {(delta: string) => void} opts.onDelta
 * @param {string} [opts.jobTitle]
 * @param {string} [opts.jobDescription]
 * @param {string} [opts.interviewStyle]
 * @returns {Promise<string>} 完整回复
 */
export async function streamChat(
  messages,
  {
    signal,
    onDelta,
    jobTitle = '',
    jobDescription = '',
    interviewStyle = 'standard',
    interruptUser = false,
  } = {},
) {
  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages, jobTitle, jobDescription, interviewStyle, interruptUser }),
    signal,
  });

  if (!res.ok || !res.body) {
    throw new Error(await readError(res));
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let full = '';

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
      full += evt.text;
      onDelta?.(evt.text, full);
    } else if (evt.type === 'error') {
      throw new Error(evt.message || '对话流出错');
    }
    // done / aborted 由流结束自然处理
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

  return full;
}
