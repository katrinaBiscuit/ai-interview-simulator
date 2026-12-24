/**
 * 从流式文本中切出已经完整的句子；过长的从句在逗号处提前断开。
 * 纯函数、不依赖浏览器 API，便于在 Node 自检脚本中复用同一份逻辑。
 * @param {string} buffer
 * @returns {{ready: string[], rest: string}}
 */
export function splitReadySentences(buffer) {
  const ready = [];
  let current = '';

  for (const ch of buffer) {
    current += ch;
    const trimmed = current.trim();
    const isSentenceEnd = '.!?。！？\n'.includes(ch);
    // 压力面/口语常见的短促开头（“停，”“打住，”“打断一下，”）一出来就立刻单独送 TTS，
    // 不用等后半句生成完；这类 1 秒内的短语音合成极快，能让面试官几乎“秒接话”。
    const isShortOpenerBreak =
      (ch === ',' || ch === '，') &&
      /^(停|打住|好|好的|嗯|行|等等|别急|不是|打断一下|等一下)[，,]$/.test(trimmed);
    // 其它逗号/分号处 >=6 字提前切开送 TTS，让第一句不用等完整问句生成完就能先开口。
    const isLongClauseBreak =
      (ch === ',' || ch === '，' || ch === ';' || ch === '；') && trimmed.length >= 6;

    if (isSentenceEnd || isShortOpenerBreak || isLongClauseBreak) {
      const sentence = current.trim();
      if (sentence) ready.push(sentence);
      current = '';
    }
  }
  return { ready, rest: current };
}
