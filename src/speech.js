/**
 * ASR 封装：浏览器 Web Speech API（webkitSpeechRecognition）。
 * 免费、无需 Key；国内建议使用 Edge 浏览器（走微软语音服务）。
 *
 * 注意：识别在数字人外放时也可能被触发（回声），因此：
 *  - 语音打断默认只在检测到“最终结果”或足够长的临时文本时触发；
 *  - UI 建议佩戴耳机；同时提供手动打断按钮作为可靠兜底。
 */

export class SpeechInput {
  /**
   * @param {object} opts
   * @param {string} [opts.lang]
   * @param {(text:string)=>void} opts.onFinal      一句识别完成
   * @param {(text:string)=>void} opts.onInterim    临时识别文本
   * @param {()=>void} [opts.onSpeechStart]         检测到用户开始说话（可用于打断）
   * @param {(message:string, fatal?:boolean)=>void} [opts.onError]
   * @param {(listening:boolean)=>void} [opts.onListeningChange]
   */
  constructor(opts) {
    this.lang = opts.lang || 'zh-CN';
    this.onFinal = opts.onFinal;
    this.onInterim = opts.onInterim;
    this.onSpeechStart = opts.onSpeechStart;
    this.onError = opts.onError;
    this.onListeningChange = opts.onListeningChange;

    this.active = false; // 用户期望保持监听（用于断线自动重启）
    this.recognition = null;
    this.restartTimer = null;
    this.networkFailures = 0;
    this.finalResultCount = 0; // 当前识别会话已发出的 final 条数，防止 resultIndex 回退导致重复发送
  }

  static isSupported() {
    return typeof window !== 'undefined' &&
      !!(window.SpeechRecognition || window.webkitSpeechRecognition);
  }

  _create() {
    const Ctor = window.SpeechRecognition || window.webkitSpeechRecognition;
    const recognition = new Ctor();
    recognition.lang = this.lang;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      // 自动重启的新会话下标从 0 重新计数；首次 start 也一样归零
      this.finalResultCount = 0;
      this.onListeningChange?.(true);
    };

    recognition.onspeechstart = () => this.onSpeechStart?.();

    recognition.onresult = (event) => {
      this.networkFailures = 0;
      let interim = '';
      // 不用浏览器给的 resultIndex 直接信到底：部分浏览器回传时会重新带上已 final 的旧结果，
      // 这里从 0 扫描并用 finalResultCount 跳过本会话已经发过的 final，只接收未 final 的新结果
      for (let i = 0; i < event.results.length; i++) {
        const result = event.results[i];
        if (result.isFinal) {
          if (i < this.finalResultCount) continue; // 已发过的 final 跳过
          const trimmed = (result[0]?.transcript || '').trim();
          this.finalResultCount = i + 1;
          if (trimmed) this.onFinal?.(trimmed);
        } else if (i >= this.finalResultCount) {
          interim += result[0]?.transcript || '';
        }
      }
      this.onInterim?.(interim.trim());
    };

    recognition.onerror = (event) => {
      const code = event.error || 'unknown';
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        this.active = false;
        this.onListeningChange?.(false);
        this.onError?.('麦克风权限被拒绝。请在浏览器地址栏允许麦克风后刷新页面。', true);
      } else if (code === 'network') {
        this.networkFailures += 1;
        if (this.networkFailures === 1) {
          this.onError?.(
            '语音识别暂时连不上云端服务：如果你用的是 Chrome，请换 Edge 打开；如果已经是 Edge，请关闭代理/VPN/网络加速器后刷新重试。临时也可以先用下方文本框打字。',
            false,
          );
        }
      } else if (code === 'no-speech' || code === 'aborted') {
        // 正常静默/重启过程中的错误，无需提示
      } else {
        this.onError?.(`语音识别出错：${code}`, false);
      }
    };

    recognition.onend = () => {
      this.onListeningChange?.(false);
      if (!this.active) return;

      // 连续多次 network 失败说明云端服务当前不可达，停止疯狂重连，交给用户手动恢复
      if (this.networkFailures >= 4) {
        this.active = false;
        this.onError?.(
          '语音识别连续多次连接失败，已暂停自动重试。请改用 Edge 并关闭代理/VPN 后，点击「开启麦克风」重试，或先用文本输入。',
          false,
        );
        return;
      }

      // continuous 模式在静默一段时间后仍可能自动结束，自动拉起；网络出错时退避更久
      const delay = this.networkFailures > 0 ? Math.min(1500 * this.networkFailures, 5000) : 250;
      clearTimeout(this.restartTimer);
      this.restartTimer = setTimeout(() => {
        try {
          recognition.start();
        } catch {
          /* start 竞争失败时等下一次 onend */
        }
      }, delay);
    };

    this.recognition = recognition;
  }

  start() {
    if (!SpeechInput.isSupported()) {
      this.onError?.('当前浏览器不支持 Web Speech API，请使用最新版 Edge 或 Chrome。', true);
      return;
    }
    if (!this.recognition) this._create();
    this.networkFailures = 0;
    this.active = true;
    try {
      this.recognition.start();
    } catch {
      /* 已经在启动中 */
    }
  }

  stop() {
    this.active = false;
    clearTimeout(this.restartTimer);
    try {
      this.recognition?.stop();
    } catch {
      /* ignore */
    }
    this.onListeningChange?.(false);
  }

  setLang(lang) {
    if (lang === this.lang) return;
    this.lang = lang;
    if (this.recognition) {
      this.recognition.lang = lang;
      if (this.active) {
        try {
          this.recognition.stop(); // onend 会自动重启并应用新语言
        } catch {
          /* ignore */
        }
      }
    }
  }
}
