/**
 * 文本防护：识别“麦克风回收的扬声器声音”（数字人自己的话被 ASR 转写回来）。
 * 不依赖时序——因为回声可能在面试官播放结束、状态回到 idle 后才产生 final。
 */

/** 归一化：转小写并去掉空白、标点和符号，只保留实际文字。 */
export function normalizeText(value = '') {
  return String(value)
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

function bigramSet(text) {
  if (text.length < 2) return new Set(text ? [text] : []);
  const set = new Set();
  for (let i = 0; i < text.length - 1; i += 1) {
    set.add(text.slice(i, i + 2));
  }
  return set;
}

/**
 * 判断 userText 是否高度重叠于面试官最近说过的 referenceText。
 *
 * 用“用户文本的相邻两字组合（bigram）有多少比例出现在参考文本中”：
 * 中文常用单字重合度天然较高，但连续两字组合能反映整句复用，
 * 对带少量识别错字的延迟回声也比较稳。
 *
 * @param {string} userText 待发送的识别文本
 * @param {string} referenceText 面试官最近一句话/一段话
 * @param {object} [opts]
 * @param {number} [opts.minLength=8] 短于该长度不判定（避免误伤“好的”“继续”等短句）
 * @param {number} [opts.threshold=0.62] bigram 命中率阈值
 * @returns {boolean}
 */
/** 求两个字符串的最长连续公共子串长度（中文短句规模足够快）。 */
function longestCommonSubstringLen(a, b) {
  if (!a.length || !b.length) return 0;
  let prev = new Array(b.length + 1).fill(0);
  let best = 0;
  for (let i = 1; i <= a.length; i += 1) {
    const curr = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j += 1) {
      if (a[i - 1] === b[j - 1]) {
        curr[j] = prev[j - 1] + 1;
        if (curr[j] > best) best = curr[j];
      }
    }
    prev = curr;
  }
  return best;
}

export function isLikelyEcho(userText, referenceText, opts = {}) {
  const { minLength = 4, threshold = 0.62 } = opts;
  const user = normalizeText(userText);
  const reference = normalizeText(referenceText);

  if (user.length < 3 || reference.length < 2) return false;

  // 完整短语或半句原样出现（如“我们开始吧”5 字、“重说一遍重点”6 字），判为回声
  if (user.length >= 5 && reference.includes(user)) return true;
  if (user.length >= 8 && reference.length >= 6 && user.includes(reference)) return true;

  // 混合污染：候选人语音尾部/中间混入了面试官刚说过的长片段（≥6字且占比≥30%），
  // 整句发送出去会误导模型，宁可请用户重说也不要发污染文本。
  if (user.length >= 10) {
    const lcs = longestCommonSubstringLen(user, reference);
    if (lcs >= 6 && lcs / user.length >= 0.3) return true;
  }

  if (user.length < minLength) return false;

  const userBigrams = bigramSet(user);
  const referenceBigrams = bigramSet(reference);
  if (userBigrams.size === 0) return false;

  let hits = 0;
  for (const gram of userBigrams) {
    if (referenceBigrams.has(gram)) hits += 1;
  }
  return hits / userBigrams.size >= threshold;
}

/** 判断文本是否像最近几句面试官台词中的任意一句的回声。 */
export function isEchoOfAny(userText, referenceTexts, opts = {}) {
  if (!Array.isArray(referenceTexts) || referenceTexts.length === 0) return false;
  return referenceTexts.some((ref) => ref && isLikelyEcho(userText, ref, opts));
}

function normalizeWithMap(raw) {
  const map = [];
  let norm = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (/[\s\p{P}\p{S}]/u.test(ch)) continue;
    norm += ch.toLowerCase();
    map.push(i);
  }
  return { norm, map };
}

function cleanLeadingFillers(text) {
  return String(text || '')
    .replace(/^[\s，,。、.]+/, '')
    .replace(/^(嗯+|啊+|呃+|然后|就是|那个|这个)([\s，,。、.]+)?/, '')
    .replace(/^[\s，,。、.]+/, '')
    .trim();
}

/**
 * 剥离混在识别文本开头的“扬声器回声前缀”。
 * 外放时麦克风会把面试官刚说完话的最后半句听进来，拼在用户真实回答前面，
 * 例如：“你也是现在开始请用一分钟…重点嗯面试官你好我叫苏晨…”。
 * 与其整句丢弃用户回答，不如剥掉开头回声尾巴，保留后面的真实人声。
 */
export function stripEchoPrefix(userText, referenceTexts) {
  const raw = String(userText || '');
  if (!raw || !Array.isArray(referenceTexts)) return raw;

  const { norm: uNorm, map: uMap } = normalizeWithMap(raw);
  if (uNorm.length < 12) return raw;
  const head = uNorm.slice(0, 38);
  let cutNormIndex = -1;

  for (const ref of referenceTexts) {
    if (!ref) continue;
    const tail = normalizeText(ref).slice(-32);
    if (tail.length < 8) continue;

    let best = 0;
    let bestEndInHead = 0;
    const table = Array.from({ length: head.length + 1 }, () => new Array(tail.length + 1).fill(0));
    for (let i = 1; i <= head.length; i++) {
      for (let j = 1; j <= tail.length; j++) {
        if (head[i - 1] === tail[j - 1]) {
          const len = table[i - 1][j - 1] + 1;
          table[i][j] = len;
          const tailStart = j - len;
          if (len > best && tailStart <= 6 && i - len <= 8) {
            best = len;
            bestEndInHead = i;
          }
        }
      }
    }

    if (best >= 8) {
      cutNormIndex = Math.max(cutNormIndex, bestEndInHead);
    }
  }

  if (cutNormIndex < 0 || !uMap[cutNormIndex - 1]) return raw;
  const rest = cleanLeadingFillers(raw.slice(uMap[cutNormIndex - 1] + 1));
  return rest.length >= 2 ? rest : '';
}

/**
 * 拦截语音识别器自动重启后对同一段话的重复听写。
 * 实测重启会把前 2–5 秒缓存音频重听一遍，产生“前 48 字完全相同、尾部多几个字”的两条输入。
 * 若新文本与 25 秒内已发送过的长输入（≥10字）高度同前缀，只返回真正新增的后缀；纯重复返回 ''。
 */
export function dedupeRecentUserText(incoming, recentEntries, now = Date.now()) {
  const raw = String(incoming || '').trim();
  if (!raw || !Array.isArray(recentEntries)) return raw;
  const { norm: uNorm, map: uMap } = normalizeWithMap(raw);
  if (uNorm.length < 10) return raw;

  for (const entry of recentEntries) {
    const text = typeof entry === 'string' ? entry : entry?.text;
    const at = typeof entry === 'string' ? now : entry?.at ?? now;
    if (!text || now - at > 25000) continue;
    const pNorm = normalizeText(text);
    if (pNorm.length < 10) continue;

    // 新文本完整包含了上一条长文本：截掉重复部分，只发新增后缀
    const containedIdx = uNorm.indexOf(pNorm);
    if (containedIdx >= 0) {
      const endNormIdx = containedIdx + pNorm.length - 1;
      const rest = cleanLeadingFillers(raw.slice(uMap[endNormIdx] + 1));
      return normalizeText(rest).length >= 3 ? rest : '';
    }

    // 前 65% 以上字符完全相同（允许少量识别错字）：只取差异后缀
    let lcp = 0;
    while (lcp < uNorm.length && lcp < pNorm.length && uNorm[lcp] === pNorm[lcp]) lcp += 1;
    if (lcp >= 12 && lcp >= pNorm.length * 0.65) {
      const rest = cleanLeadingFillers(raw.slice(uMap[lcp - 1] + 1));
      return normalizeText(rest).length >= 3 ? rest : '';
    }

    // 模糊变体兜底：识别器重听后首尾字变了（如“个人你好…”代替“嗯面试官你好…”），
    // 用最长公共子串占比判断是不是同一段话，避免变体绕过精确前缀匹配造成二次打断
    const uSub = uNorm.slice(0, 120);
    const pSub = pNorm.slice(0, 120);
    let best = 0;
    let bestEndU = 0;
    const table = Array.from({ length: uSub.length + 1 }, () => new Array(pSub.length + 1).fill(0));
    for (let i = 1; i <= uSub.length; i++) {
      for (let j = 1; j <= pSub.length; j++) {
        if (uSub[i - 1] === pSub[j - 1]) {
          const len = table[i - 1][j - 1] + 1;
          table[i][j] = len;
          if (len > best) {
            best = len;
            bestEndU = i;
          }
        }
      }
    }
    const shorterLen = Math.min(uSub.length, pSub.length);
    if (best >= 10 && best >= shorterLen * 0.6) {
      const rest = cleanLeadingFillers(raw.slice(uMap[bestEndU - 1] + 1));
      const restNorm = normalizeText(rest);
      if (restNorm.length < 6 || pNorm.includes(restNorm)) return '';
      return rest;
    }
  }
  return raw;
}

/** 拼接两段语音文本，必要时在中间补一个逗号，避免分句直接粘连。 */
export function joinSpokenText(a = '', b = '') {
  const left = String(a || '').trim();
  const right = String(b || '').trim();
  if (!left) return right;
  if (!right) return left;
  // 防 ASR interim 与 final 重复拼接（其中一段已包含另一段时取更完整的）
  if (normalizeText(right).includes(normalizeText(left))) return right;
  if (normalizeText(left).includes(normalizeText(right))) return left;
  return /[，。！？、,.!?；;]$/.test(left) ? left + right : `${left}，${right}`;
}
