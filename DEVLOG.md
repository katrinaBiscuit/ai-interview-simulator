# 开发记录（真实过程留档）

> 这份文件按时间记录搭建过程中实际发生的问题与验证结果，供写 README 和面试复盘使用。
> 只记录真正跑过、验证过的内容；还没验证的部分明确标为「待联调」。

日期：2026-12-22
环境：Windows、Node v22.23.2、npm 10.9.8；Python 3.13（`pip` 不在 PATH）；未安装 git。

## 1. 选型与依据

- Spatius 有三种接入：LiveKit Agents、Agora Convo AI、Direct Mode。
  本作业的 ASR/LLM/TTS 全部自选，音频在本地后端合成，因此选 **Direct Mode**：
  后端用 API Key 换短期 Session Token，浏览器直连 Motion Server，把 TTS 的 PCM 音频喂给 AvatarKit。
- ASR：浏览器 Web Speech API（免费、无 Key；国内建议 Edge）。
- LLM：智谱 `glm-4.7-flash`（2026-01 起替代 GLM-4.5-Flash，当前免费，OpenAI 兼容）。
- TTS：`msedge-tts`（Edge 免费语音，输出 24kHz MP3）。**不能用 `speechSynthesis`**，因为拿不到音频字节，无法喂给 Spatius。

## 2. 已验证通过

- `npm install` 成功：`@spatius/avatarkit@1.3.14`、`express@5`、`msedge-tts@2.1.1`、`vite@8`。
- `npm run build` 成功，AvatarKit 的两个 `.wasm` 被官方 Vite 插件正确复制到 `dist/assets/`。
- Edge TTS 音色列表可访问；`en-US-EmmaMultilingualNeural`（支持中英混合）存在。
- 后端实测：
  - `GET /api/config` 在未配置 Key 时返回 `configured: {spatius:false, llm:false}`；
  - `POST /api/tts` 中英混合文本返回约 22KB 合法 MP3（文件头 `FF F3`）；
  - `POST /api/session-token` 未配置 Key 时返回 400 与中文错误；
  - `POST /api/chat` 未配置 LLM Key 时通过 SSE 返回 `error` 事件。

## 3. 实际踩过的坑与修复

### 坑 1：中文目录名导致 `npm init -y` 失败

- 现象：`npm error Invalid name: "数字人制作"`。
- 原因：npm 包名不允许中文/大写，`npm init` 用目录名当包名。
- 处理：依赖其实已经安装；手动写合法的 `package.json`（`name: spatius-english-coach-demo`）。

### 坑 2：Express 请求 `close` 事件误触发 AbortController（真实 bug，已修）

- 第一版在 `/api/chat` 里写的是：

  ```js
  req.on('close', () => controller.abort());
  ```

- 现象：未配置 LLM Key 时，接口没有返回预期的错误事件，而是返回 `data: {"type":"aborted"}`。
- 原因：`express.json()` 把 POST body 消费完后，请求可读流关闭，`req` 的 `close` 也会触发；
  这并不代表客户端断开，结果上游 LLM 调用被立即 abort，错误分支误判为「用户主动打断」。
- 修复：改为监听响应对象，并判断响应是否已正常结束：

  ```js
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });
  ```

  修复后复测，正确返回「未配置 LLM_API_KEY」的 SSE error。

### 坑 3：打断时播放协程可能永久挂起（代码审查发现并修）

- 播放协程在 `queue.shift()` 上等待下一句 TTS；用户打断时只 abort 了 fetch、递增了 generation，
  但没有关闭队列，协程可能一直等待。
- 修复：`TurnManager` 持有 `activeQueue`，`_cancelInFlight()` 中调用 `queue.end()` 唤醒协程，
  协程醒来后通过 generation 不一致退出。

## 4. 待用真实 Key 联调验证（预期可能出问题的地方）

- [ ] Spatius 区域（`us-west` / `ap-northeast` / `cn-beijing`）与 App/Key 是否匹配。
- [ ] Session Token 换取与 Avatar 加载、`controller.start()` 全链路。
- [ ] 浏览器麦克风 → Web Speech 识别（Edge）→ 3 轮对话。
- [ ] TTS MP3 解码为 24kHz PCM16 后口型是否同步、`end=true` 后轮次是否正常回到 idle。
- [ ] 外放回声导致的语音误打断；耳机 / 手动打断按钮兜底。
- [ ] 首字、首句合成、开口总延迟三个指标的真实数值。

## 5. 对照官方示例仓库做的修正（2026-12-22 晚）

题目给了两个参考资料。文档先读完并据此搭了第一版；GitHub 仓库 `spatius-ai/spatius-integration-demo`
一开始因网页抓取限制没打开，后来在本机用 GitHub API 拉取了 `direct-mode` 的 vanilla 客户端、
Python Token 服务源码逐行对照（官方示例用 Python + LiveKit 跑 ASR/LLM/TTS，我们是浏览器 ASR +
Node 代理 LLM/TTS，但 Direct Mode 客户端契约一致）。对照后修了 4 处：

1. **轮次结束标记（最重要）**
   - 第一版在每轮末尾追加 120ms 静音 PCM 并 `end=true`。
   - 官方 `realtimeClient.ts` 的做法是：真实音频块全部 `end=false`，收到 `turn_end` 后
     调用 `controller.send(new ArrayBuffer(0), true)`；并且注释明确：**只有确实发过音频时才能发这个 end**，
     否则等于打开又关闭一个空流，Motion Server 会拒绝并可能断开整条连接。
   - 已改为该模式；整轮无音频时不发 end。

2. **采样率从 24kHz 改为官方统一的 16kHz**
   - 文档允许 24000，但官方全链路（`SAMPLE_RATE=16000`、AvatarView 默认格式、服务端 TTS）都用 16k。
   - 为降低首次联调变量，改为 16k；Edge 的 24k MP3 由 `AudioContext` 解码时自动重采样。
   - 另外确认了 1.3.14 版本类型定义：`audioFormat` 是 `AvatarView` 构造参数；官方示例写在
     `AvatarSDK.initialize` 里的同名字段实际不在 `Configuration` 类型中（会被忽略，因默认值正好是 16k）。

3. **打断窗口没有覆盖真实播放时长**
   - 第一版音频块一送完就把 phase 置为 idle，但 SDK 还在缓冲播放，此时 `turn.busy=false`，
     语音打断判断会失效。
   - 给 `AvatarPlayer` 增加 `waitUntilIdle()`，等 `onConversationState` 真正回到 `idle`
     （或 30s 超时兜底）后再结束本轮；`interrupt()` 也会主动释放等待。

4. **Token 签发细节对齐**
   - 请求体补 `modelVersion: ""`；token 提取兼容 `sessionToken/sessionKey/token` 及嵌套 `data`；
   - 区域支持 `auto`（前端不传 region 由 SDK 选路，签发回退 us-west——官方注释说明 token 不与签发区域绑定）；
   - 增加 `SPATIUS_CONSOLE_ENDPOINT` 自定义域名，保留 `cn-beijing` 的 `spatialwalk.top` 域名；
   - TTL 从 60 分钟改为官方使用的 55 分钟。

验证：`npm run build` 通过；后端启动后 `/api/config` 正确返回 `region=auto`。
**仍待真实 Key 联调验证**：Token 实际签发、Avatar 加载、PCM 口型同步与打断。

## 6. 默认场景切换为「AI 面试模拟官」（2026-12-22 晚）

最初按推荐默认实现的是英语口语教练 Emma。用户在注册 Spatius 时提出想先定用途、
不想用模板化场景；一起梳理了电商导购、面试模拟、品牌主播等方向后，用户选择
**求职面试模拟官**（本人即目标用户，问答与打断自然，也贴合求职作品集）。

改动（纯文案/配置层，语音链路与 SDK 调用未动）：

- `server/prompt.js` 重写：面试官 system prompt（一次只问一个问题、口语短句、
  STAR 深挖、AI 应用与反问环节、结束条件），开场白改为中文自我介绍引导；
  新增可编辑的 `CANDIDATE_BACKGROUND` 常量。
- 隐私取舍：`CANDIDATE_BACKGROUND` 默认只放不含真实姓名/公司的方向描述，
  并在注释和 README 提醒该文件会进 Git，公开仓库不要写手机号/邮箱。
- ASR 默认语言 `en-US` → `zh-CN`（`index.html` 下拉默认选中、`speech.js` 兜底）。
- TTS 默认音色 `en-US-EmmaMultilingualNeural` → `zh-CN-XiaoxiaoNeural`
  （`.env` / `.env.example` / `server/index.js` 兜底 / README 同步）。
- 前端可见文案改为「面试官」：标题、品牌字、打断按钮、状态 pill、对话占位；
  内部 hook 由 `addEmmaBubble/updateEmmaBubble` 重命名为更中性的
  `addAssistantBubble/updateAssistantBubble`（`main.js` + `pipeline.js`）。
- `docs/演示脚本.md` 重写为自我介绍→项目 STAR→AI/反问→打断的面试对话线；
  `docs/注册指引.md`、README 相关表述同步。

待真实 Key 联调后验证：中文 ASR 准确率、中文 TTS 口型、面试官是否遵守
「单次单问、回复简短」的延迟约束；若回复仍偏长，优先调 prompt 字数上限。

## 7. 还没做 / 可选加分

- 端到端语音模型（Qwen-Omni 等）替代 ASR+TTS：未做。
- 硅基流动 SenseVoice 后端 ASR 兜底：仅在文档中给了方向，未实现。
- 数字人背景图：当前用 CSS 渐变舞台；可在 Spatius Studio 下载官方背景图放入 `public/`。

## 8. 真实联调阶段的问题与修复（2026-12-22 深夜）

按“先不烧 Spatius 额度、能自动化的全部自动化”的原则推进。

1. **点开始后数字人没有声音**
   - 核对本机 `@spatius/avatarkit` 类型与官方示例后确认：喂给 SDK 的必须是
     单声道 16kHz PCM16；`initializeAudioContext()` 必须在点击手势内、播放前调用；
     `connected` 之前推送的音频可能被直接丢弃。
   - 修复：点击「开始对话」时先 `unlockAudio()`，等待 `connected` 再播开场白，
     `setVolume(1)`，并在开场白推送处打印 PCM 字节数；页面加「声音自检」按钮。
   - 用户实测：声音自检与开场白均有声音，TTS→PCM→AvatarKit→扬声器链路闭环。

2. **LLM 429「该模型当前访问量过大」（智谱 code 1305）**
   - 最初默认 `glm-4.7-flash`，真实对话高峰期连续 429；同一 Key 直接探测，
     `glm-4-flash` / `glm-4-flash-250414` 均 200，于是默认模型切到 `glm-4-flash`。
   - `glm-4-flash` 不接受 `thinking` 字段：`LLM_THINKING_DISABLED=false`，
     后端在遇到“不支持该参数”类报错时去掉 `thinking` 自动重试一次。
   - `server/llm.js` 增加 429/5xx/网络错误的指数退避（最多 4 次，遵守 `Retry-After`），
     `server/index.js` 把限流错误转成可读中文提示，而不是让前端一直转圈。

3. **外放回声被当成用户说话，面试官“自己接话 / 替候选人回答”**
   - 现象：蓝色用户气泡里出现的是面试官开场白；弱模型把“自己的开场白又作为 user 消息”
     理解成候选人在自我介绍，生成“我叫李明……”。
   - 第一层修复是半双工：未开启语音打断且面试官忙碌时忽略 ASR 结果。
   - 但仍漏：扬声器播放结束、状态回到 idle 后，浏览器才吐出延迟的 final 识别结果。
   - 新增 `src/textguard.js`：归一化后用中文 bigram 命中率 + 包含关系判断
     “用户文本是否只是面试官上一句的回声”；ASR  interim/final 先聚合，
     静默约 850ms 或手动停止后再 flush，发送前与最近一句面试官文本比对拦截。
   - `server/prompt.js` 同步加硬约束：不得替候选人生成自我介绍/经历，
     遇到重复、碎片、疑似回声时请求复述，而不是自行补全。

4. **不连数字人的自动化回归**
   - `scripts/check-textguard.mjs`：回声/拼接纯函数用例。
   - `scripts/check-prompt.mjs`：JD 动态 Prompt、盲面模式、超长截断。
   - `scripts/check-dom-ids.mjs`：防止 `$('id')` 与 HTML id 漂移。
   - `scripts/e2e-no-avatar.mjs`：不申请 Spatius Token，跑 3 轮真实
     `/api/chat` + 流式切句 + 逐句 `/api/tts`，校验 SSE、MP3 魔数/大小、
     16kHz/100ms PCM 分块与回声判定；最近一次 `FAILURES=0`。

5. **岗位 JD 输入（第一版只做粘贴文本）**
   - 产品取舍：用户明确认为“提前喂候选人简历”不像真实面试官——真实面试官应基于
     现场回答深挖。因此默认盲面、不注入简历；岗位 JD 属于考察标准，可以提供。
   - 开始面板新增可选「岗位名称 + JD 文本域」，`localStorage` 本地回填，
     随 `/api/chat` 发送，后端 `buildSystemPrompt({jobTitle, jobDescription})`
     动态生成 Prompt；JD 不写服务器、不进 Git。文件上传/简历解析本轮不做。

6. **`node --watch` 在联调时疑似异常重启**
   - 一次 `POST /chat` 后日志立即出现 `Restarting 'server/index.js'`，
     客户端表现为 `terminated`；错误日志为空，不像业务崩溃。
   - 为排除 watch 文件监听/进程树竞争，演示与自动化测试改用
     `node server/index.js`（无 watch）+ 独立 `vite` 进程，复测稳定。
     后续若继续用 `npm run dev`，改后端代码需留意是否被 watch 重启打断正在进行的 SSE。

待用户真实麦克风复测：停顿聚合阈值与回声 bigram 阈值（0.62）
可能需要按实际外放/耳机效果微调；正式录屏仍建议戴耳机。

## 9. 延迟测量与端点/切句微调（2026-12-22 晚）

新增 `scripts/bench-latency.mjs`（`npm run bench:latency`）：不连 Spatius，
每轮独立短输入，测量 LLM 首 token、首句切出、首句 TTS 整段 MP3 与
“提交→首句音频就绪”，并单独记录 TTS 冷启动；报告写 `%TEMP%\digital-human-latency.txt`。

一次 4 轮实测（glm-4-flash + 晓晓）：首 token 中位 487ms、首句切出 539ms、
首句 TTS 1128ms（319–1597ms，抖动明显）、首句音频就绪 1747ms；TTS 冷启动约 1.8–2.0s。
结论：LLM 已较快，**TTS 整句合成的网络抖动 + ASR 尾点/聚合**才是主要等待，
单纯缩短 LLM 输出不能稳定降低端到端。

据此做的小改动：

- 切句长从句阈值 70 字 → 45 字，长复句更早送去 TTS。
- Prompt 要求先用“好的/明白”短承接再提问；首句切出中位从约 0.9s 降到约 0.54s，
  但因 TTS 抖动，端到端中位变化不大——README 中没有夸大成“大幅提速”。
- ASR 聚合从统一 850ms 改为分级：带句末标点 final 280ms、普通 final 550ms、
  interim 兜底 900ms、手动停止 450ms。
- 页面指标卡新增“识别断句等待”，并把标签改为更准确的“模型首字/首句合成完成/
  首块音频送入”；每轮开始重置指标。注意“首块音频送入”是首次 `avatar.send` 时刻，
  不是物理出声，AvatarKit 缓冲无法从 JS 精确测量。

未做（收益更大但改动也更大）：TTS 流式转发 + WebCodecs/MSE 增量播放、
自带 VAD 的流式 ASR、TTS 连接池。已在 README 7.4 写清改造路径与风险。

验证：`check-dom`（25 个 id）、`npm run build`、`test:e2e` 均通过（FAILURES=0）。
