/**
 * 页面入口：组装 AvatarPlayer / SpeechInput / TurnManager，绑定 UI。
 */
import './styles.css';
import { getConfig, fetchSessionToken, synthesizeTts, prepareTts } from './api.js';
import { AvatarPlayer } from './avatar.js';
import { DebugVoiceOutput } from './debugVoice.js';
import { SpeechInput } from './speech.js';
import { TurnManager } from './pipeline.js';
import {
  isEchoOfAny,
  joinSpokenText,
  stripEchoPrefix,
  dedupeRecentUserText,
} from './textguard.js';

const $ = (id) => document.getElementById(id);

const els = {
  app: $('app'),
  roomViewBtn: $('roomViewBtn'),
  benchViewBtn: $('benchViewBtn'),
  roomStatusText: $('roomStatusText'),
  connPill: $('connPill'),
  phasePill: $('phasePill'),
  banner: $('configBanner'),
  bannerText: $('configBannerText'),
  loadingOverlay: $('loadingOverlay'),
  loadingText: $('loadingText'),
  startOverlay: $('startOverlay'),
  startBtn: $('startBtn'),
  subtitle: $('subtitle'),
  micBtn: $('micBtn'),
  sendVoiceBtn: $('sendVoiceBtn'),
  autoSendToggle: $('autoSendToggle'),
  audioTestBtn: $('audioTestBtn'),
  bargeInToggle: $('bargeInToggle'),
  asrLang: $('asrLang'),
  transcript: $('transcript'),
  mAsrWait: $('mAsrWait'),
  mFirstToken: $('mFirstToken'),
  mFirstAudio: $('mFirstAudio'),
  mFirstPlay: $('mFirstPlay'),
  textForm: $('textForm'),
  textInput: $('textInput'),
  jobTitleInput: $('jobTitleInput'),
  jdInput: $('jdInput'),
  styleSelect: $('styleSelect'),
  styleHint: $('styleHint'),
  debugModeToggle: $('debugModeToggle'),
  debugStageHint: $('debugStageHint'),
  toast: $('toast'),
};

const JOB_TITLE_STORAGE_KEY = 'interview.jobTitle';
const JD_STORAGE_KEY = 'interview.jobDescription';
const STYLE_STORAGE_KEY = 'interview.style';
const DEBUG_MODE_STORAGE_KEY = 'interview.debugMode';

const STYLE_HINTS = {
  standard: '客观专业、节奏均衡，按常见面试流程逐步推进。',
  stress: '犀利质疑、专挑漏洞，且自带“你说太久她直接打断你”（普通回答超 22 秒、自我介绍超 45 秒）。你想插她的话直接开口（需勾语音打断）或按空格。',
  friendly: '像 HR 初面一样温和亲切，多问求职动机、稳定性与职业规划。',
  deepdive: '刨根问底抠细节与方法论，连环追问方案取舍和数据依据。',
};

let toastTimer = null;
function showToast(message, duration = 7000) {
  els.toast.textContent = message;
  els.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add('hidden'), duration);
}

function setPill(el, text, kind) {
  el.textContent = text;
  el.className = `pill pill-${kind}`;
}

// 面试间 / 测试台视图切换：只改显示外壳，不中断当前面试与音频链路
const VIEW_MODE_STORAGE_KEY = 'interview.viewMode';

// 面试间里把右侧对话卡片锁定为与左侧视频舞台同高，让多余对话在列表内部滚动
function syncChatCardHeight() {
  const chatCard = document.querySelector('.chat-card');
  const stageCard = document.querySelector('.stage-card');
  if (!chatCard || !stageCard) return;
  if (!els.app.classList.contains('room-mode')) {
    chatCard.style.height = '';
    return;
  }
  const h = stageCard.getBoundingClientRect().height;
  if (h > 0) chatCard.style.height = `${Math.round(h)}px`;
}

function setViewMode(mode, { persist = true } = {}) {
  const isRoom = mode === 'room';
  els.app.classList.toggle('room-mode', isRoom);
  els.roomViewBtn.classList.toggle('active', isRoom);
  els.benchViewBtn.classList.toggle('active', !isRoom);
  els.roomViewBtn.setAttribute('aria-pressed', isRoom ? 'true' : 'false');
  els.benchViewBtn.setAttribute('aria-pressed', !isRoom ? 'true' : 'false');
  if (persist) {
    try {
      localStorage.setItem(VIEW_MODE_STORAGE_KEY, isRoom ? 'room' : 'bench');
    } catch {
      /* ignore */
    }
  }
  syncChatCardHeight();
  // 布局宽高变化后通知 SDK/浏览器重算画布尺寸，避免画面拉伸
  requestAnimationFrame(() => {
    syncChatCardHeight();
    window.dispatchEvent(new Event('resize'));
  });
}

function restoreViewMode() {
  let saved = 'room';
  try {
    saved = localStorage.getItem(VIEW_MODE_STORAGE_KEY) || 'room';
  } catch {
    /* ignore */
  }
  setViewMode(saved === 'bench' ? 'bench' : 'room', { persist: false });
}

function formatMs(ms) {
  if (ms == null || Number.isNaN(ms)) return '–';
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}

/* ---------------- 对话气泡 ---------------- */

let bubbleSeq = 0;
const bubbleMap = new Map();
// 记录最近几句面试官完整文本（含开场白），用于拦截打断后/跨轮到达的回声
const assistantTextsById = new Map();
let conversationStarted = false;

// 最近一次面试官文本，用于识别“外放被麦克风回收”的延迟回声
let lastAssistantText = '';
let lastAssistantEndAt = 0;

// ASR 分句聚合：Web Speech 会在停顿/句号处频繁给出 final，
// 先缓存一小段静默窗口内的结果，再整体发送，避免长回答被切成多轮。
let pendingFinalText = '';
let pendingInterimText = '';
let lastInterimValue = '';
let lastInterimChangeAt = 0;
let voiceFlushTimer = null;
// 最后一次收到 ASR 文本事件的时刻，用于统计“我们自己的断句聚合等待”。
let lastVoiceEventAt = 0;
// final 是识别器分段结果但不等于人说完：人想词时常有 0.5–0.8s 停顿，350ms 会抢话把半句发出去。
// 普通 final 等满 850ms 无任何新字再发，避免“本科就读于华南师范大学”后还没说出专业就被截断。
const FINAL_FLUSH_DELAY = 850;
// final 已带明确句末标点时，用户意图结束的信号较强，等待窗口可短一些。
const PUNCT_FINAL_FLUSH_DELAY = 450;
// interim 首轮等待 final 的兜底窗口
const INTERIM_FALLBACK_DELAY = 1200;
let interimDeferCount = 0;
// 面试官说完后外放音箱尾音可能迟到，留出短尾音窗（配合回声前缀剥离，无需长时间禁麦）
const ECHO_COOLDOWN_MS = 500;
let lastEchoToastAt = 0;
// 用户主动打断的时刻：手动打断后音箱已立即静音，不再受冷却窗限制，可马上开口
let manualInterruptAt = 0;
// 最近 25 秒内已发送的用户长文本，用于识别器自动重启重听缓存音频时去重
const recentUserTexts = [];

function clearSystemHint() {
  if (!conversationStarted) {
    conversationStarted = true;
    els.transcript.innerHTML = '';
  }
}

function addUserBubble(text) {
  clearSystemHint();
  const div = document.createElement('div');
  div.className = 'msg msg-user';
  div.innerHTML = '<span class="who">You</span>';
  div.append(document.createTextNode(text));
  els.transcript.appendChild(div);
  scrollTranscript();
}

function addAssistantBubble() {
  clearSystemHint();
  const id = `assistant-${++bubbleSeq}`;
  const div = document.createElement('div');
  div.className = 'msg msg-emma';
  div.innerHTML = '<span class="who">面试官</span><span class="bubble-text"></span>';
  els.transcript.appendChild(div);
  bubbleMap.set(id, div.querySelector('.bubble-text'));
  scrollTranscript();
  return id;
}

function updateAssistantBubble(id, text) {
  const node = bubbleMap.get(id);
  if (node) {
    node.textContent = text;
    scrollTranscript();
  }
  if (text) {
    lastAssistantText = text;
    assistantTextsById.set(id, text);
    while (assistantTextsById.size > 8) {
      assistantTextsById.delete(assistantTextsById.keys().next().value);
    }
  }
}

function removeAssistantBubble(id) {
  bubbleMap.get(id)?.remove();
  bubbleMap.delete(id);
  assistantTextsById.delete(id);
}

function isEchoText(text) {
  const refs = [lastAssistantText, ...assistantTextsById.values()].filter(Boolean);
  return isEchoOfAny(text, refs);
}

function scrollTranscript() {
  requestAnimationFrame(() => {
    els.transcript.scrollTop = els.transcript.scrollHeight;
  });
}

let voicePreviewActive = false;
let editingPreview = false;

// 面试官字幕或系统提示（非用户语音预览）
function setSubtitle(text, interim = false) {
  voicePreviewActive = false;
  els.subtitle.classList.remove('voice-preview');
  if (!text) {
    if (editingPreview) return; // 正在改字时不把编辑框抹掉
    els.subtitle.classList.add('hidden');
    els.subtitle.textContent = '';
    return;
  }
  if (editingPreview) return;
  els.subtitle.classList.remove('hidden');
  els.subtitle.classList.toggle('interim', interim);
  els.subtitle.textContent = text;
}

// 用户实时语音预览：蓝框显示，点击文字可改识别错字后再按空格发送
function renderVoicePreview(text) {
  if (editingPreview) return;
  voicePreviewActive = Boolean(text);
  setTimeout(refreshSendPromptUI, 0);
  els.subtitle.classList.toggle('voice-preview', voicePreviewActive);
  if (!text) {
    els.subtitle.classList.add('hidden');
    els.subtitle.textContent = '';
    return;
  }
  els.subtitle.classList.remove('hidden', 'interim');
  els.subtitle.innerHTML = '';
  const line = document.createElement('div');
  line.textContent = text;
  const hint = document.createElement('div');
  hint.className = 'sub-edit-hint';
  hint.textContent = isAutoSend()
    ? '实时识别预览（停顿会自动发送）'
    : '识别有错字？点这段文字直接改 · 改完按回车确认 · 按空格发送';
  els.subtitle.append(line, hint);
}

els.subtitle.addEventListener('click', () => {
  if (!voicePreviewActive || editingPreview) return;
  const current = currentPendingVoice().trim();
  if (!current) return;
  editingPreview = true;
  els.subtitle.classList.add('voice-preview');
  els.subtitle.innerHTML = '';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'sub-edit-input';
  input.value = current;
  input.placeholder = '修改识别错字后按回车确认，再按空格发送';
  const finish = (commit) => {
    if (!editingPreview) return;
    editingPreview = false;
    if (commit) {
      pendingFinalText = input.value.trim();
      pendingInterimText = '';
      lastInterimValue = '';
    }
    input.blur(); // 交还焦点，保证紧接着按空格是发送而不是打字
    renderPendingVoice();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      finish(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finish(false);
    }
    e.stopPropagation();
  });
  input.addEventListener('blur', () => finish(true));
  els.subtitle.appendChild(input);
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
});

/* ---------------- 语音结果聚合与回声过滤 ---------------- */

function clearVoiceFlushTimer() {
  if (voiceFlushTimer) {
    clearTimeout(voiceFlushTimer);
    voiceFlushTimer = null;
  }
}

function currentPendingVoice() {
  return joinSpokenText(pendingFinalText, pendingInterimText);
}

function renderPendingVoice() {
  renderVoicePreview(currentPendingVoice());
}

function isAutoSend() {
  return Boolean(els.autoSendToggle?.checked);
}

function scheduleVoiceFlush(delay = FINAL_FLUSH_DELAY) {
  clearVoiceFlushTimer();
  // 手动模式（默认）不挂自动发送定时器：字幕只实时预览，由用户按空格/点按钮决定何时发送
  if (!isAutoSend()) return;
  voiceFlushTimer = setTimeout(() => flushPendingVoice(false), delay);
}

function clearPendingVoice() {
  clearVoiceFlushTimer();
  pendingFinalText = '';
  pendingInterimText = '';
  lastInterimValue = '';
  interimDeferCount = 0;
}

// 外放（未开语音打断）时：只在面试官“真正播放声音”期间及说完后的 1.2s 尾音窗内屏蔽麦克风。
// “思考中”她没有出声，允许用户继续补充或插话，不再白白丢弃用户语音。
function shouldIgnoreAsr() {
  if (els.bargeInToggle.checked) return false;
  if (manualInterruptAt && performance.now() - manualInterruptAt < 6000) return false;
  const speakingNow = turn?.phase === 'speaking' || Boolean(turn?.avatar?.isSpeaking);
  if (speakingNow) return true;
  return Boolean(lastAssistantEndAt && performance.now() - lastAssistantEndAt < ECHO_COOLDOWN_MS);
}

// 让麦克风按钮如实反映“当前是否收你的声音”，避免绿色开启状态其实被屏蔽造成误解
function updateMicLabel() {
  if (!speech) return;
  let text;
  let muted = false;
  if (!speech.active) {
    text = '开启麦克风';
  } else if (turn && shouldIgnoreAsr()) {
    text = '面试官说话中 · 按空格可插话';
    muted = true;
  } else {
    text = '麦克风开着（点我关闭）';
  }
  // 内容没变就不动 DOM，方便在定时器里高频刷新状态而不闪烁
  if (els.micBtn.textContent !== text) els.micBtn.textContent = text;
  els.micBtn.classList.toggle('mic-muted-hint', muted);
}
// 让“还没发送的预览”和“发送按钮”状态保持同步：
// 1) 冷却结束后麦克风按钮一定变回正常，不再卡在黄色“面试官说话中”；
// 2) 有未发送的话时，「发送语音」按钮一圈蓝光环呼吸闪烁，字幕提示明确写“这段话还没发出去”。
function refreshSendPromptUI() {
  updateMicLabel();
  const hasPending = !isAutoSend() && Boolean(currentPendingVoice().trim());
  els.sendVoiceBtn?.classList.toggle('send-ready', hasPending);

  if (voicePreviewActive && !editingPreview) {
    const hint = els.subtitle.querySelector('.sub-edit-hint');
    if (hint) {
      const text = isAutoSend()
        ? '实时识别预览（停顿会自动发送）'
        : hasPending && !turn?.busy
          ? '⚠ 这段话还没发给面试官！按【空格键】或点蓝色「发送语音」发出（点文字可改错字）'
          : '识别预览 · 她说话时按空格=打断她；她没说话时按空格=发送（点文字可改错字）';
      if (hint.textContent !== text) hint.textContent = text;
    }
  }
}

function flushPendingVoice(force = false) {
  if (shouldIgnoreAsr()) {
    clearPendingVoice();
    setSubtitle('');
    updateMicLabel();
    return;
  }

  // 临时文本仍在变化或停顿未满 850ms 时继续等（人说话中途想词停顿很正常）；
  // 只有确认静止满 850ms 才合并 interim 发送，最多顺延 8 次（约 4s）防极端长句卡死
  const interimFresh =
    pendingInterimText && performance.now() - lastInterimChangeAt < 850;
  if (!force && interimFresh && interimDeferCount < 8) {
    interimDeferCount += 1;
    scheduleVoiceFlush(350);
    return;
  }

  // 手动模式下，面试官思考/说话期间的自动触发一律不发送，交给用户按键确认
  if (!force && (!isAutoSend() || turn.phase === 'thinking')) {
    if (isAutoSend()) scheduleVoiceFlush(500);
    return;
  }

  const rawText = joinSpokenText(pendingFinalText, pendingInterimText).trim();
  clearPendingVoice();
  updateMicLabel();
  if (!rawText || !turn) return;

  const text = cleanUserSpeechText(rawText);
  if (!text) {
    setSubtitle('');
    return;
  }
  submitUserVoiceText(text);
}

// 清洗用户语音文本：剥离句首混入的面试官尾音、整段回声拦截、25 秒内重复听写去重；返回空串表示丢弃
function cleanUserSpeechText(rawText) {
  const refs = [lastAssistantText, ...assistantTextsById.values()].filter(Boolean);
  const strippedText = stripEchoPrefix(rawText, refs);
  if (strippedText !== rawText) {
    console.info('[asr] 剥离句首混入的面试官回声：', rawText, '→', strippedText);
  }
  if (!strippedText) return '';

  if (isEchoText(strippedText)) {
    console.info('[asr] 文本疑似扬声器回声，已丢弃：', strippedText);
    const now = Date.now();
    if (now - lastEchoToastAt > 5000) {
      lastEchoToastAt = now;
      showToast('检测到扬声器回声并已忽略。建议戴耳机，或等面试官说完后再回答。', 5000);
    }
    return '';
  }

  const now = Date.now();
  while (recentUserTexts.length && now - recentUserTexts[0].at > 25000) recentUserTexts.shift();
  const text = dedupeRecentUserText(strippedText, recentUserTexts, now);
  if (!text) {
    console.info('[asr] 丢弃识别器重启产生的重复文本：', strippedText);
    return '';
  }
  return text;
}

// 压力面「面试官主动插话」状态：连续说话超过阈值仍未停嘴时，由面试官当场打断
let userSpeechStartAt = 0;
let lastUserSpeechAt = 0;
let lastStressCutAt = 0;
let stressCutInFlight = false;

let lastTtsPrepareAt = 0;

function trackUserSpeechActivity() {
  const now = performance.now();
  if (!userSpeechStartAt || now - lastUserSpeechAt > 1800) {
    userSpeechStartAt = now;
    // 趁用户开始说话（距上次预热 >15 秒）在后台把 TTS 连接暖热，手动按空格前就备好
    if (now - lastTtsPrepareAt > 15000) {
      lastTtsPrepareAt = now;
      prepareTts();
    }
  }
  lastUserSpeechAt = now;
}

function resetUserSpeechTimer() {
  userSpeechStartAt = 0;
  lastUserSpeechAt = 0;
}

function submitUserVoiceText(text, meta = {}) {
  recentUserTexts.push({ text, at: Date.now() });
  resetUserSpeechTimer();
  setSubtitle('');
  const asrWaitMs = lastVoiceEventAt ? performance.now() - lastVoiceEventAt : null;
  turn.handleUserText(text, { asrWaitMs, interruptUser: Boolean(meta.interruptUser) });
}

setInterval(() => {
  refreshSendPromptUI();
  if (els.app.classList.contains('room-mode') && els.roomStatusText) {
    const phaseText = els.phasePill.textContent || '待开始';
    const friendly =
      phaseText === '待命'
        ? started
          ? '轮到你 · 说完按空格发送'
          : '准备就绪'
        : phaseText;
    if (els.roomStatusText.textContent !== friendly) els.roomStatusText.textContent = friendly;
  }
  if (!started || !turn || els.styleSelect.value !== 'stress' || editingPreview) return;
  if (turn.busy || turn.avatar?.isSpeaking || shouldIgnoreAsr()) return;
  const now = performance.now();
  if (now - lastStressCutAt < 20000) return; // 冷却 20s，防连续打断

  const rawText = currentPendingVoice().trim();
  // 必须正在说话（2.5s 内有新识别字）且已有实质内容，避免把说完后忘按空格的停留误判成啰嗦
  if (!userSpeechStartAt || now - lastUserSpeechAt > 2500 || rawText.length < 12) return;

  // 自我介绍给到 45s，其余普通回答 22s 还没停就直接插话
  const limitMs = lastAssistantText.includes('自我介绍') ? 45000 : 22000;
  if (now - userSpeechStartAt < limitMs) return;

  lastStressCutAt = now;
  const text = cleanUserSpeechText(rawText);
  clearPendingVoice();
  updateMicLabel();
  if (!text) return;
  setPill(els.phasePill, '面试官主动插话…', 'yellow');
  showToast('压力面主动插话：你说太久还没进重点，面试官直接打断你。', 3500);
  stressCutInFlight = true;
  submitUserVoiceText(text, { interruptUser: true });
}, 300);

// 空格快捷插话/发送：
// - 她正在说话且你还没说新词 → 立即掐断她的声音，让你直接开口；
// - 她正在说话且已有你的话 → 掐断她并立即把你的话发出去（优先级最高）；
// - 她没在说话且已有你的话 → 把这段话发给她。
// 空格职责单一化，不再“一按同时打断+发送半截话”：
// - 她正在思考/说话时按空格：只打断她、让她闭嘴，绝不把你刚说到一半的预览发出去；
// - 她没在说话时按空格：把你当前预览的话发送给她（所以她没在说话时才发送，半句说完别按空格）。
function sendCurrentVoice() {
  if (!started || !turn) return;
  clearVoiceFlushTimer();
  const sheIsActive = turn.busy || Boolean(turn.avatar?.isSpeaking);

  if (sheIsActive) {
    turn.interrupt();
    manualInterruptAt = performance.now();
    lastAssistantEndAt = 0;
    resetUserSpeechTimer();
    setPill(els.phasePill, '已打断 · 请直接说', 'yellow');
    renderPendingVoice();
    showToast('已打断面试官（没有发送你的半句话）。你直接说，说完后再按一次空格发给她。', 4500);
    updateMicLabel();
    refreshSendPromptUI();
    return;
  }

  const rawText = joinSpokenText(pendingFinalText, pendingInterimText).trim();
  if (!rawText) {
    showToast('屏幕上还没有识别到你的话。请对着麦克风说话（蓝字预览出现后再按空格），或在下方打字发送。', 4500);
    return;
  }
  clearPendingVoice();
  updateMicLabel();
  const text = cleanUserSpeechText(rawText);
  if (text) submitUserVoiceText(text);
  else setSubtitle('');
}

/* ---------------- 启动 ---------------- */

let config = null;
let avatar = null;
let avatarLoaded = false;
let avatarLoadPromise = null;
let speech = null;
let turn = null;
let started = false;
const debugVoice = new DebugVoiceOutput();

function ensureAvatarLoaded() {
  if (!avatar) return Promise.reject(new Error('Avatar 尚未初始化'));
  if (avatarLoaded) return Promise.resolve();
  if (!avatarLoadPromise) {
    avatarLoadPromise = avatar
      .load({
        appId: config.appId,
        avatarId: config.avatarId,
        region: config.region,
      })
      .then(() => {
        avatarLoaded = true;
      })
      .catch((err) => {
        avatarLoadPromise = null;
        throw err;
      });
  }
  return avatarLoadPromise;
}

function refreshStartButtonLabel() {
  if (started) return;
  els.startBtn.disabled = false;
  els.startBtn.textContent = els.debugModeToggle.checked
    ? '开始对话（不耗数字人额度）'
    : avatarLoaded
      ? '开始对话'
      : '连接并开始数字人对话';
}

async function bootstrap() {
  // 回填上次填写的岗位/JD/风格/调试开关（仅存浏览器本地）
  try {
    els.jobTitleInput.value = localStorage.getItem(JOB_TITLE_STORAGE_KEY) || '';
    els.jdInput.value = localStorage.getItem(JD_STORAGE_KEY) || '';
    const savedStyle = localStorage.getItem(STYLE_STORAGE_KEY);
    if (savedStyle && STYLE_HINTS[savedStyle]) els.styleSelect.value = savedStyle;
    // 每次打开/刷新页面都强制回到手动按空格发送，避免上次误勾自动断句后被记住、下次说话停顿又被抢话
    els.autoSendToggle.checked = false;
    els.debugModeToggle.checked = localStorage.getItem(DEBUG_MODE_STORAGE_KEY) === '1';
    els.bargeInToggle.checked = localStorage.getItem('interview.bargeIn') === '1';
    localStorage.removeItem('interview.stressInterrupt');
  } catch {
    /* localStorage 不可用时忽略 */
  }
  els.styleHint.textContent = STYLE_HINTS[els.styleSelect.value] || STYLE_HINTS.standard;
  restoreViewMode();
  window.addEventListener('resize', syncChatCardHeight);
  if (typeof ResizeObserver !== 'undefined') {
    const sc = document.querySelector('.stage-card');
    if (sc) new ResizeObserver(() => syncChatCardHeight()).observe(sc);
  }

  try {
    config = await getConfig();
  } catch (err) {
    els.loadingText.textContent = `无法连接后端：${err.message}。请确认已运行 npm run dev:server。`;
    return;
  }

  // Spatius 三项是加载数字人的硬依赖；LLM 缺失只影响自由对话，
  // 此时仍可加载 Avatar 并播放固定开场白，便于分步联调。
  const missingSpatius = [];
  if (!config.configured.spatius) {
    missingSpatius.push('Spatius 的 APP_ID / API_KEY / AVATAR_ID');
  }

  if (missingSpatius.length && !els.debugModeToggle.checked) {
    els.banner.classList.remove('hidden');
    els.bannerText.textContent = `尚未配置：${missingSpatius.join('、')}。`;
    els.loadingText.textContent = '缺少 Spatius 配置，数字人无法加载。请按 docs/注册指引.md 配置 .env 后重启。';
    els.startBtn.textContent = '缺少配置';
    return;
  }

  if (!config.configured.llm) {
    els.banner.classList.remove('hidden');
    els.bannerText.textContent =
      '尚未配置 LLM_API_KEY：数字人加载、开场白和语音播放可正常体验，但自由问答会报错。配置后重启服务即可。';
  }

  avatar = new AvatarPlayer($('stage'), {
    onLoadProgress: (pct) => {
      els.loadingText.textContent = `正在下载数字人资源… ${pct}%`;
    },
    onFirstFrame: () => {
      els.loadingOverlay.classList.add('hidden');
      els.startOverlay.classList.remove('hidden');
      refreshStartButtonLabel();
    },
    onConnection: (state) => {
      const map = {
        disconnected: ['数字人未连接', 'gray'],
        connecting: ['数字人连接中…', 'yellow'],
        connected: ['数字人已连接', 'green'],
        failed: ['数字人连接失败', 'red'],
      };
      const [text, kind] = map[state] || [state, 'gray'];
      setPill(els.connPill, text, kind);
    },
    onConversation: (state) => {
      // 刚手动打断后，避免 SDK 延迟到达的 idle 回调把“已打断”提示刷回“待命”
      if (performance.now() - manualInterruptAt < 2500 && state === 'idle') return;
      if (state === 'playing') setPill(els.phasePill, '面试官说话中', 'green');
      else if (state === 'paused') setPill(els.phasePill, '已暂停', 'yellow');
      else if (!turn?.busy) setPill(els.phasePill, '待命', 'gray');
    },
    onError: (err) => showToast(`数字人 SDK 错误：${err.message}`),
  });

  const hooks = {
    addUserBubble,
    addAssistantBubble,
    updateAssistantBubble,
    removeAssistantBubble,
    setSubtitle,
    onPhase: (phase) => {
      if (phase === 'thinking') {
        setPill(els.phasePill, '面试官思考中…', 'yellow');
      } else if (phase === 'speaking') {
        setPill(els.phasePill, '面试官说话中', 'green');
      } else {
        // 记录播放结束时刻，供回声宽限判断使用
        lastAssistantEndAt = performance.now();
        setPill(els.phasePill, '待命', 'gray');
        if (stressCutInFlight) {
          stressCutInFlight = false;
          if (!isAutoSend()) {
            showToast('面试官插话说完了：现在轮到你回应，直接开口说，说完按【空格键】发送。', 6000);
          }
        }
      }
      updateMicLabel();
      refreshSendPromptUI();
    },
    onMetrics: (m) => {
      if (m.reset) {
        for (const key of ['mAsrWait', 'mFirstToken', 'mFirstAudio', 'mFirstPlay']) {
          els[key].textContent = '–';
        }
      }
      if (m.asrWait != null) els.mAsrWait.textContent = formatMs(m.asrWait);
      if (m.firstToken != null) els.mFirstToken.textContent = formatMs(m.firstToken);
      if (m.firstAudio != null) els.mFirstAudio.textContent = formatMs(m.firstAudio);
      if (m.firstPlay != null) els.mFirstPlay.textContent = formatMs(m.firstPlay);
    },
    onError: showToast,
  };

  turn = new TurnManager({ avatar, hooks });

  speech = new SpeechInput({
    lang: els.asrLang.value,
    onFinal: (text) => {
      if (shouldIgnoreAsr()) {
        console.info('[asr] 面试官忙碌或回声冷却期内，忽略结果：', text);
        return;
      }
      // 预览阶段先拦回声：音箱尾音可能在她说完后 0.5s 冷却结束才延迟识别出来，
      // 不能等到发送时才过滤——否则蓝框会把面试官自己的话当成“你没发的话”提示用户。
      const echoRefs = [lastAssistantText, ...assistantTextsById.values()].filter(Boolean);
      const stripped = stripEchoPrefix(text, echoRefs);
      if (isEchoOfAny(stripped || text, echoRefs, { threshold: 0.75 })) {
        console.info('[asr] 预览阶段拦截面试官回声 final：', text);
        pendingInterimText = '';
        lastInterimValue = '';
        renderPendingVoice();
        return;
      }
      const finalText = stripped || text;
      trackUserSpeechActivity();
      pendingInterimText = '';
      lastInterimValue = '';
      interimDeferCount = 0;
      pendingFinalText = joinSpokenText(pendingFinalText, finalText);
      lastVoiceEventAt = performance.now();
      renderPendingVoice();
      const endedWithPunctuation = /[。！？!?…]\s*$/.test(text.trim());
      scheduleVoiceFlush(
        endedWithPunctuation ? PUNCT_FINAL_FLUSH_DELAY : FINAL_FLUSH_DELAY,
      );
    },
    onInterim: (text) => {
      if (!text) return;
      if (shouldIgnoreAsr()) return;
      // 她刚说完 8 秒内出现的临时识别，如果整句就是她刚说的原话，不刷进蓝框预览
      const echoRefs = [lastAssistantText, ...assistantTextsById.values()].filter(Boolean);
      if (
        !turn.busy &&
        lastAssistantEndAt &&
        performance.now() - lastAssistantEndAt < 8000 &&
        isEchoOfAny(text, echoRefs, { threshold: 0.75 })
      ) {
        pendingInterimText = '';
        renderPendingVoice();
        return;
      }
      trackUserSpeechActivity();
      // 临时文本仅用于字幕预览与语音打断判断；自动发送优先等 final
      if (text !== lastInterimValue) {
        lastInterimValue = text;
        lastInterimChangeAt = performance.now();
      }
      pendingInterimText = text;
      lastVoiceEventAt = performance.now();
      renderPendingVoice();
      if (!voiceFlushTimer) scheduleVoiceFlush(INTERIM_FALLBACK_DELAY);
      // 语音打断：开口说满 4 个字且不像她的回声（用更严阈值多拦一层外放错字回声），立刻掐断她
      if (
        els.bargeInToggle.checked &&
        turn.busy &&
        text.replace(/\s/g, '').length >= 4 &&
        !isEchoText(text) &&
        !isEchoOfAny(text, echoRefs, { minLength: 4, threshold: 0.5 })
      ) {
        turn.interrupt();
        clearVoiceFlushTimer();
        // 清掉打断前混入的旧碎片，保留当前这句用户原话，避免打断提示被下一帧覆盖
        pendingFinalText = '';
        manualInterruptAt = performance.now();
        lastAssistantEndAt = 0;
        resetUserSpeechTimer();
        renderPendingVoice();
        setPill(els.phasePill, '已打断 · 正在听你说', 'yellow');
        showToast('已语音打断面试官。你接着说，说完按【空格键】发送。', 3500);
      }
    },
    onError: (message) => showToast(message, 9000),
    onListeningChange: (listening) => {
      els.micBtn.classList.toggle('listening', listening);
      updateMicLabel();
    },
  });

  els.debugModeToggle.addEventListener('change', () => {
    try {
      localStorage.setItem(DEBUG_MODE_STORAGE_KEY, els.debugModeToggle.checked ? '1' : '0');
    } catch {
      /* ignore */
    }
    if (!started) {
      if (els.debugModeToggle.checked) {
        setPill(els.connPill, '调试模式 · 未连数字人（0消耗）', 'yellow');
      } else {
        setPill(els.connPill, '数字人未连接', 'gray');
        // 取消调试模式时后台预加载 3D 数字人资源（只下载模型，不建会话、不耗实时额度）
        ensureAvatarLoaded().catch((err) => showToast(`数字人资源加载失败：${err.message}`, 9000));
      }
      refreshStartButtonLabel();
    }
  });

  if (els.debugModeToggle.checked) {
    // 省额度调试模式：跳过模型下载与连接，直接显示设置面板
    els.loadingOverlay.classList.add('hidden');
    els.startOverlay.classList.remove('hidden');
    setPill(els.connPill, '调试模式 · 未连数字人（0消耗）', 'yellow');
    refreshStartButtonLabel();
  } else {
    try {
      await ensureAvatarLoaded();
    } catch (err) {
      els.loadingText.textContent = `数字人加载失败：${err.message}`;
      showToast(err.message, 10000);
    }
  }
}

els.startBtn.addEventListener('click', async () => {
  if (started || !turn) return;

  const useDebugMode = els.debugModeToggle.checked;
  const jobTitle = els.jobTitleInput.value.trim();
  const jobDescription = els.jdInput.value.trim();
  const interviewStyle = els.styleSelect.value;
  try {
    localStorage.setItem(JOB_TITLE_STORAGE_KEY, jobTitle);
    localStorage.setItem(JD_STORAGE_KEY, jobDescription);
    localStorage.setItem(STYLE_STORAGE_KEY, interviewStyle);
    localStorage.setItem(DEBUG_MODE_STORAGE_KEY, useDebugMode ? '1' : '0');
  } catch {
    /* 隐私模式等场景下忽略持久化失败 */
  }
  turn.setJobContext({ jobTitle, jobDescription, interviewStyle });
  turn.setPlayer(useDebugMode ? debugVoice : avatar);

  started = true;
  els.app.classList.add('interview-started');
  els.startBtn.disabled = true;
  els.startBtn.textContent = useDebugMode ? '正在进入调试模式…' : '正在连接数字人…';

  try {
    if (useDebugMode) {
      // 只解锁本地扬声器播放，绝不申请 Token、绝不连接数字人服务器
      await debugVoice.unlockAudio();
      els.startOverlay.classList.add('hidden');
      els.debugStageHint.classList.remove('hidden');
      setPill(els.connPill, '调试模式 · 未连数字人（0消耗）', 'yellow');
      els.micBtn.disabled = false;
      els.sendVoiceBtn.disabled = false;
      showToast('已进入省额度调试模式：听完开场白后直接说话，说完按空格发送。', 5000);
    } else {
      // 关键：在任何网络请求之前、仍处于点击手势激活窗口时先解锁音频，
      // 避免获取 Token 耗时过长导致浏览器挂起 SDK 的播放 AudioContext。
      await avatar.unlockAudio();
      await ensureAvatarLoaded();
      const token = await fetchSessionToken();
      await avatar.connect(token);
      els.startOverlay.classList.add('hidden');
      els.debugStageHint.classList.add('hidden');
      els.micBtn.disabled = false;
      els.sendVoiceBtn.disabled = false;
    }
    // 等开场白在音箱里完整播完后再开麦克风：从源头避免开场白被收进识别会话
    const greeting = config.styleGreetings?.[interviewStyle] || config.greeting;
    await turn.speakGreeting(greeting);
    lastAssistantEndAt = performance.now();
    speech.start();
    updateMicLabel();
  } catch (err) {
    started = false;
    els.app.classList.remove('interview-started');
    els.startBtn.disabled = false;
    els.startBtn.textContent = '重试开始';
    showToast(`启动失败：${err.message}`, 10000);
  }
});

els.micBtn.addEventListener('click', () => {
  if (!speech) return;
  els.micBtn.blur();
  if (speech.active) {
    speech.stop();
    clearVoiceFlushTimer();
    if (isAutoSend()) {
      voiceFlushTimer = setTimeout(() => flushPendingVoice(true), 450);
    } else {
      showToast('已关闭麦克风。上方预览的字可点「发送语音」或按空格发送；想继续说就点「开启麦克风」。', 4500);
    }
  } else {
    speech.start();
  }
});

els.sendVoiceBtn.addEventListener('click', () => {
  els.sendVoiceBtn.blur();
  sendCurrentVoice();
});

// 空格键快捷发送：焦点不在输入框/下拉框时，按空格立即发送当前识别出的语音文字
document.addEventListener('keydown', (event) => {
  if (event.code !== 'Space' || !started) return;
  const target = event.target;
  const tag = target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
  event.preventDefault();
  if (!event.repeat) sendCurrentVoice();
});

els.autoSendToggle.addEventListener('change', () => {
  try {
    localStorage.setItem('interview.autoSend', isAutoSend() ? '1' : '0');
  } catch {
    /* ignore */
  }
  clearVoiceFlushTimer();
  if (isAutoSend() && currentPendingVoice()) scheduleVoiceFlush(FINAL_FLUSH_DELAY);
  els.autoSendToggle.blur();
  showToast(
    isAutoSend()
      ? '已开启自动断句发送：停顿约 0.85 秒会自动发出（也可随时按空格立即发）。'
      : '已切换为手动发送：说话只在屏幕预览，按空格或点「发送语音」才发出。',
    4000,
  );
});

els.roomViewBtn.addEventListener('click', () => {
  els.roomViewBtn.blur();
  setViewMode('room');
});

els.benchViewBtn.addEventListener('click', () => {
  els.benchViewBtn.blur();
  setViewMode('bench');
});

els.bargeInToggle.addEventListener('change', () => {
  try {
    localStorage.setItem('interview.bargeIn', els.bargeInToggle.checked ? '1' : '0');
  } catch {
    /* ignore */
  }
  els.bargeInToggle.blur(); // 交还焦点，避免按空格变成切换勾选框而不是发送语音
  updateMicLabel();
  refreshSendPromptUI();
});

// 声音自检：绕过 Spatius，直接用浏览器播放 TTS MP3，
// 用来区分“TTS/浏览器/扬声器没声”和“PCM 驱动数字人播放没声”。
let testAudio = null;
els.audioTestBtn.addEventListener('click', async () => {
  const btn = els.audioTestBtn;
  const label = '声音自检';
  btn.disabled = true;
  btn.textContent = '合成中…';
  try {
    const blob = await synthesizeTts(
      '声音自检：如果你能听到这句话，说明语音合成、浏览器和扬声器都正常。',
    );
    const url = URL.createObjectURL(blob);
    testAudio?.pause();
    testAudio = new Audio(url);
    btn.textContent = '播放中…';
    testAudio.onended = () => {
      URL.revokeObjectURL(url);
      btn.textContent = label;
      btn.disabled = false;
    };
    testAudio.onerror = () => {
      URL.revokeObjectURL(url);
      btn.textContent = label;
      btn.disabled = false;
      showToast('浏览器无法播放自检音频，请检查标签页/系统音量与输出设备。', 9000);
    };
    await testAudio.play();
  } catch (err) {
    btn.textContent = label;
    btn.disabled = false;
    showToast(`声音自检失败：${err.message}`, 9000);
  }
});

els.asrLang.addEventListener('change', () => {
  speech?.setLang(els.asrLang.value);
});

els.styleSelect.addEventListener('change', () => {
  els.styleHint.textContent = STYLE_HINTS[els.styleSelect.value] || STYLE_HINTS.standard;
  // 主动插话只在「压力面试」风格下生效，切换风格时清掉旧的说话计时
  resetUserSpeechTimer();
});

els.textForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!turn) return;

  // 若还有正在聚合的语音片段，和打字内容合并为一轮，避免抢发/乱序
  const voice = currentPendingVoice().trim();
  clearPendingVoice();

  const typed = els.textInput.value.trim();
  const text = joinSpokenText(voice, typed);
  if (text) recentUserTexts.push({ text, at: Date.now() });
  els.textInput.value = '';
  if (!text) return;

  setSubtitle('');
  resetUserSpeechTimer();
  turn.handleUserText(text);
});

window.addEventListener('beforeunload', () => {
  clearVoiceFlushTimer();
  avatar?.dispose();
  debugVoice.dispose();
});

bootstrap();
