/**
 * /api/chat 链路自检：不经过浏览器，直接请求本地后端，
 * 验证 LLM Key、system prompt 注入与 SSE 流式解析是否正常。
 *
 * 用法：node scripts/check-chat.mjs
 * 回复正文会同时写入 %TEMP%/llm-check.txt（UTF-8），避免 Windows 终端乱码。
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const base = process.env.CHECK_BASE || 'http://localhost:8787';
const outFile = join(process.env.TEMP || '.', 'llm-check.txt');

// CHECK_CASE=echo 时，模拟真实历史里“面试官开场白 → 外放回声被当成用户消息”，
// 验证面试官不会替候选人作答。
const greeting =
  '你好，欢迎参加今天的模拟面试，不用紧张。我们先从自我介绍开始吧，一分钟左右就可以。';

const cases = {
  greet: [{ role: 'user', content: '你好，我准备开始模拟面试。请用一句简短的中文向我提出第一个问题。' }],
  echo: [
    { role: 'assistant', content: greeting },
    { role: 'user', content: greeting },
  ],
};

const payload = {
  messages: cases[process.env.CHECK_CASE] || cases.greet,
};

let full = '';
let event = '';

try {
  const res = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    writeFileSync(outFile, `HTTP ${res.status}\n${text}`, 'utf8');
    console.log(`HTTP_FAIL ${res.status}; detail written to ${outFile}`);
    process.exit(1);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let newlineIndex;
    while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (!line.startsWith('data:')) continue;

      try {
        const evt = JSON.parse(line.slice(5).trim());
        if (evt.type === 'delta') full += evt.text || '';
        if (evt.type === 'done') event = 'done';
        if (evt.type === 'error') event = `error: ${evt.message}`;
        if (evt.type === 'aborted') event = 'aborted';
      } catch {
        // 忽略非 JSON 心跳行
      }
    }
  }

  writeFileSync(outFile, full || `[empty] terminal=${event}`, 'utf8');

  if (event.startsWith('error')) {
    console.log(`CHAT_ERROR; detail written to ${outFile}`);
    process.exit(2);
  }
  if (!full.trim()) {
    console.log(`EMPTY_REPLY terminal=${event}; detail written to ${outFile}`);
    process.exit(3);
  }
  console.log(`OK chars=${full.length} terminal=${event}; reply written to ${outFile}`);
} catch (err) {
  writeFileSync(outFile, String(err?.stack || err), 'utf8');
  console.log(`FETCH_FAIL: ${err?.message}; detail written to ${outFile}`);
  process.exit(4);
}
