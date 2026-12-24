# AI 面试模拟官 · 能真正对话的实时数字人

一个运行在浏览器里的实时数字人 Demo：对着麦克风回答面试问题，数字人面试官会听懂、思考、用语音追问，并且口型和动作与声音同步。支持**语音/按钮打断**、**流式低延迟合成**和**端到端耗时可视化**。

> 默认场景是「求职面试模拟官」（中文语音）。想换成电商导购、酒店前台、英语教练等其他角色，只需改 `server/prompt.js`，详见文末「想换场景/人设」。

链路：

```
麦克风
  │  Web Speech API（ASR，浏览器自带，免费）
  ▼
识别文本
  │  POST /api/chat（SSE 流式）
  ▼
GLM-4-Flash（LLM，免费，System Prompt 扮演资深面试官）
  │  按句切分的回复文本流
  ▼
Edge TTS（msedge-tts，免费，输出 24kHz MP3）
  │  浏览器解码、重采样为 PCM16 单声道
  ▼
Spatius AvatarKit Direct Mode（Motion Server 生成动作，本地渲染数字人）
```

> Spatius 只负责最后一环：把「数字人要说的语音」变成口型/动作并渲染。ASR、LLM、TTS 全部自行接入。

---

## 功能对照

### 必做项

- [x] 完整跑通 3 轮以上语音对话（见 `docs/演示脚本.md` 的对话设计）。
- [x] **岗位 JD 驱动**：开始前可直接粘贴目标岗位 JD（也可留空走通用方向），后端 `buildSystemPrompt()` 据此动态生成面试官 Prompt。默认是**盲面模式**——不提前注入候选人简历，面试官只能根据现场回答深挖，更接近真实面试；JD 仅保存在浏览器 `localStorage` 并随对话请求发送，不写入代码或 Git。
- [x] **4 种面试官风格可选**：常规专业面（默认）、压力面试（严肃质疑、专挑数据与逻辑漏洞，对事不对人）、亲和 HR 初面（温和引导、关注动机与稳定性）、专业深挖面（连环追问方案取舍与方法论）。开始前与岗位/JD 一起选择，每种风格有独立的开场白和提问规则。
- [x] 本 README：服务与 AI 工具、关键迭代、踩坑、用时（见下文）。

### 加分项

- [x] **支持打断**：可点「打断面试官」按钮，或在戴耳机时开启「语音打断」直接开口；前端会 abort 未完成的 LLM/TTS 请求、清空音频队列并调用 `controller.interrupt()`。外放且未开启语音打断时进入半双工模式：面试官播放期间忽略麦克风结果，避免扬声器回声被当成用户提问。
- [x] **降低延迟**：
  - LLM 流式输出，按句号/长从句切句，第一句不必等整段生成；
  - 句子级 TTS 提前合成，合成与播放流水线并行；
  - 后端对 LLM `429 / 5xx / 网络抖动`做指数退避重试（遵守 `Retry-After`），模型不接受 `thinking` 字段时自动去字段重试；
  - 页面实时显示「首字延迟 / 首句合成 / 开口总延迟」。
- [ ] **端到端语音模型（Qwen-Omni 等）**：未实现，当前为 ASR + LLM + TTS 三段式。
- [x] **更像真人的细节**：主动开场白、对话字幕、识别中临时字幕、连接/说话状态指示、追问式对话设计。

---

## 技术栈与免费服务

| 环节 | 选型 | 费用 | 备注 |
|---|---|---|---|
| 数字人 | [Spatius AvatarKit](https://docs.spatius.ai) Direct Mode | Free 套餐（以官方页面为准） | App ID / API Key / Avatar ID |
| ASR | 浏览器 Web Speech API | 免费 | 国内建议 Edge；可替换为 SenseVoice |
| LLM | 智谱 [GLM-4-Flash](https://docs.bigmodel.cn/cn/guide/models/text/glm-4) | 免费模型 | OpenAI 兼容接口；也可换硅基流动。曾用 GLM-4.7-Flash，高峰期返回 429 code 1305，故默认切回更稳的 GLM-4-Flash |
| TTS | [`msedge-tts`](https://www.npmjs.com/package/msedge-tts) | 免费、无需 Key | 24kHz 单声道 MP3；默认中文音色 `zh-CN-XiaoyiNeural`（实测 `zh-CN-XiaoxiaoNeural` 高峰节点断流率高，故切到更稳的晓伊），可在 `.env` 切换 |
| 后端 | Node.js + Express | 本地运行 | 保管 Key、签发 Spatius Token、代理 LLM/TTS |
| 前端 | Vite + 原生 JS | — | `@spatius/avatarkit` 官方 Vite 插件处理 WASM |

---

## 快速开始

### 1. 环境要求

- Node.js 18+（开发机实测 v22.23.2）
- **Edge 或 Chrome 90+**（Web Speech 与 WebGPU/WebGL 支持）
- 麦克风；建议佩戴耳机，避免外放声音被麦克风回收导致误打断

### 2. 安装依赖

```powershell
npm install
```

### 3. 配置环境变量

复制模板并填写（注册步骤见 **[`docs/注册指引.md`](docs/注册指引.md)**）：

```powershell
Copy-Item .env.example .env
```

```env
SPATIUS_APP_ID=...
SPATIUS_API_KEY=...
SPATIUS_AVATAR_ID=...
SPATIUS_REGION=auto           # auto | us-west | ap-northeast | cn-beijing

LLM_BASE_URL=https://open.bigmodel.cn/api/paas/v4
LLM_API_KEY=...
LLM_MODEL=glm-4-flash
LLM_THINKING_DISABLED=false

TTS_VOICE=zh-CN-XiaoyiNeural
PORT=8787
```

`.env` 已在 `.gitignore` 中，**不会被提交**。

### 4. 启动

开发模式（同时启动 API `8787` 和 Vite `5180`）：

```powershell
npm run dev
```

打开 <http://localhost:5180>，在开始面板可填写目标岗位名称并粘贴 JD（均可留空，留空走通用面试方向）；等数字人资源下载完成，点击 **「开始对话」** 并允许麦克风。JD 会保存在本浏览器，下次自动回填。

生产模式：

```powershell
npm run build
npm start
# 打开 http://localhost:8787
```

### 5. 没有麦克风时

底部文本框可以直接打字，走的是同一条 LLM → TTS → 数字人链路，便于调试和录屏兜底。

### 6. 自动化自检（不消耗 Spatius 额度）

以下测试都不会申请 Spatius Session Token、不会建立数字人实时会话：

```powershell
npm run check:text     # 回声判定 / 语音断句聚合等纯函数
npm run check:prompt   # JD 动态 System Prompt 构造
npm run check:dom      # 前端代码引用的 DOM id 与 index.html 一致性
npm run build          # 前端构建

# 先在另一个终端启动后端（node server/index.js 或 npm start），再跑：
npm run test:e2e       # 3 轮真实 /api/chat + 逐句 /api/tts + PCM 分块契约测试
```

最近一次 `test:e2e` 结果为 `FAILURES=0`，首字约 0.5–0.7s、首句就绪约 0.5–1.1s（不含数字人端播放与网络波动）。

### 7. 开口延迟实测与优化

作业加分项要求“测一下从用户说完到数字人开口用了多久，并说明延迟来源与优化方式”。需要先说明：**“说完”的精确时刻在浏览器里拿不到**（麦克风没有可靠的端点事件），因此拆成两段测量——文本提交之后由脚本基准测量，语音尾点由页面指标和人工/录屏估算。

#### 7.1 自动化基准（不连数字人、不耗 Spatius 额度）

后端启动后运行：

```powershell
npm run bench:latency        # 默认 4 轮独立短输入，可传轮数：npm run bench:latency 8
```

2026-12-22 本机、`glm-4-flash` + Edge TTS `zh-CN-XiaoxiaoNeural`、4 轮短输入的一次结果（免费服务波动较大，仅作量级参考）：

| 阶段（从文本提交起） | 中位数 | 区间 |
|---|---:|---:|
| LLM 首个 token | 487 ms | 428–616 ms |
| 第一句可切出 | 539 ms | 428–800 ms |
| 首句 TTS 整段 MP3 合成 | 1128 ms | 319–1597 ms |
| **首句音频就绪（可解码）** | **1747 ms** | 816–2170 ms |
| LLM 整轮流式结束 | 942 ms | 891–1233 ms |

另外，**第一次 TTS 冷启动约 1.8–2.0 s**（建立到 Edge 语音服务的 WebSocket/鉴权）；开场白会在点击开始后立即合成，顺带预热这条连接。

这个脚本**没有**计入：浏览器 ASR 尾点、MP3 解码与 24k→16k 重采样（通常几十 ms）、AvatarKit/Motion Server 的抖动缓冲与声卡出声（约百 ms 量级，且 SDK 未暴露精确回调）。报告写入 `%TEMP%\digital-human-latency.txt`。

#### 7.2 语音模式的完整链路与延迟来源

```
用户停嘴
  └─ ① 浏览器/Web Speech 出最后一个 final（ASR 尾点，约数百 ms~1s+，依赖网络与识别器）
      └─ ② 前端断句聚合：句末标点 450ms / 普通 final 850ms 静默（防说话中途停顿被截断），剥离开头回声并去重
          └─ ③ 本地后端转发 + 公网 RTT
              └─ ④ LLM 首 token（约 0.4–0.6s）
                  └─ ⑤ 等到第一句标点/长从句切分（与④重叠，首句切出约 0.5s）
                      └─ ⑥ 首句 TTS 整句合成（约 0.3–1.6s，冷启动约 2s，当前最大抖动项）
                          └─ ⑦ MP3 解码 + 重采样为 16k PCM（几十 ms）
                              └─ ⑧ 100ms 分块推送 + AvatarKit 缓冲/口型同步 + 声卡（约 0.1–0.5s）
```

因此戴耳机、网络正常时，“说完→听到开口”的典型体感约 **2.5–3.5s**，TTS 抖动或 ASR 尾点变长时会更高；这是由免费 ASR/LLM/TTS 与“整句合成、整段解码”架构共同决定的，不是数字人渲染本身慢。页面底部四张卡分别显示「识别断句等待 / 模型首字 / 首句合成完成 / 首块音频送入」，可在真实对话时逐轮观察（“首块音频送入”是第一块 PCM 调 `avatar.send` 的时刻，略早于物理出声）。

#### 7.3 已经做的优化

- **LLM 流式 + 按逗号/句号切分**：不等整段回复，第一句出现句号或逗号分句达到 10 字就送去 TTS。
- **句子级流水线**：每句一切出立即请求 TTS，合成与后续 LLM 生成、前一句播放并行；100ms PCM 小块持续推送，而不是整段播完再送。
- **首句更短**：Prompt 要求先用“好的/明白”等短承接再提问，缩短第一句文本与等待标点的时间（实测首句切出中位数从约 0.9s 降到约 0.54s；但本轮 TTS 抖动较大，端到端中位数变化不明显，故不夸大收益）。
- **默认手动发送 + 可选自动断句，杜绝 AI 抢话**：默认手动模式——用户说话时字幕只实时预览，按 **空格键** 或点「发送语音」才发出去（若面试官正在说/思考，按键会先打断再发送），彻底避免想词停顿被 Web Speech 误判为说完。也可勾选「自动断句发送」切回 850ms 静默自动端点。外放未开语音打断时只在面试官真正播放声音期间屏蔽麦克风（思考期可继续收音预览）。
- **三层防回声与防重复识别**：① 开场白播完后再启动麦克风；② `stripEchoPrefix` 剥离用户句首混入的面试官尾音而保留真实回答；③ `dedupeRecentUserText` 结合精确前缀与最长公共子串模糊匹配（占比 ≥60%）拦截 Web Speech 自动重启产生的重复听写及首尾变体，只发实质新增后缀或整条丢弃。
- **TTS 音色选路与并发对冲重试**：抓包发现单条 Edge TTS 连接约 30% 概率连上“坏节点”（收到 `turn.start` 后不发音频、约 3.2s 以 1006 异常断线），且音色集群负载差异大——实测 `zh-CN-XiaoxiaoNeural` 6 句仅 3 句成功，换 `zh-CN-XiaoyiNeural` 后 18/18 全部成功（单句约 1.2–1.8s）。同时后端从串行排队改为**多句独立连接并行合成 + 1.7s 并发对冲重试**（1.7s 未出结果并行抢跑新连接，先成功的那路胜出并立即掐掉其余连接），并保留 50 条 MP3 内存缓存与服务启动时对 4 种开场白的预合成缓存。
- **稳定性优先**：LLM 429/5xx 指数退避重试、模型不接受 `thinking` 时去字段重试，避免限流时长时间无响应被误判为“更慢”。

#### 7.4 如果继续做，收益从大到小

1. **流式 TTS（最值得）**：Edge TTS 的 `audioStream` 本身按块返回，但当前后端缓冲完整 MP3、前端整段 `decodeAudioData`。可改为后端 chunked 转发 + 前端 WebCodecs `AudioDecoder`（或 MSE）增量解码、PCM 队列播放，把第⑥段从“整句合成完”压到“首个音频帧”（通常 200–400ms）；需要处理 MP3 帧边界、打断时销毁上游流与未播放队列。
2. **可控的流式 ASR / VAD**：Web Speech 的端点不可控。换成自带 VAD 的流式识别（自建 SenseVoice、火山/讯飞等）可把尾点稳定压到 300ms 左右，并能做真正的边说边打断。
3. **换用支持稳定并发的付费/额度制 TTS 或就近部署**：当前免费 Edge TTS 接口存在坏节点与音色集群波动，已通过“独立连接并行 + 对冲重试”掩盖抖动，但极端网络下仍可能偶发重连；若换用阿里百炼 CosyVoice 免费额度或按 Key 计费的火山 TTS，稳定性与首包延迟可进一步提升。把后端部署到与 LLM/TTS/Spatius 相近的区域也能减少公网 RTT。
4. **输出长度与模型**：进一步限制首句字数、选用 TTFT 更低的模型或更近的接入点；`max_tokens` 已限制为 1024。
5. **数字人侧**：保持 `region=auto`、音频块持续供给避免句间断流触发 SDK 重新缓冲；AvatarKit 内部 jitter buffer 无法从业务侧直接调参。

---

## 目录结构

```
.
├── index.html               # 页面结构（舞台、对话面板、指标、控制条）
├── src/
│   ├── main.js              # UI 绑定与模块组装
│   ├── avatar.js            # Spatius AvatarKit 封装（加载/连接/send/interrupt）
│   ├── speech.js            # Web Speech ASR 封装（自动重启、错误提示）
│   ├── pipeline.js          # 对话编排：流式切句、TTS 队列、PCM 推送、打断
│   ├── audio.js             # MP3 解码、重采样、PCM16 转换与分块
│   ├── api.js               # 后端接口封装（SSE 解析、TTS 下载、Token）
│   └── styles.css
├── server/
│   ├── index.js             # Express 入口：/api/config|session-token|chat|tts
│   ├── spatius.js           # Spatius Console API（Session Token）
│   ├── llm.js               # OpenAI 兼容流式对话（SSE 解析）
│   ├── tts.js               # Edge TTS 合成与文本清洗
│   └── prompt.js            # 面试官人设、候选人背景与开场白
├── scripts/check-tts.mjs    # TTS 连通性自检
├── docs/
│   ├── 注册指引.md
│   └── 演示脚本.md
├── DEVLOG.md                # 真实开发/排障记录
├── .env.example
└── vite.config.js
```

---

## 关键实现说明

### 为什么 TTS 输出还要解码转码？

Spatius Direct Mode 的 `controller.send()` 接收的是**数字人要说的语音**，格式为单声道 PCM16。本项目与官方示例统一使用 **16kHz**（SDK 默认值）。Edge TTS 给的是 24kHz MP3，因此前端用 `AudioContext({sampleRate:16000}).decodeAudioData()` 解码、重采样并混音为单声道，再把 Float32 样本转成 16-bit 小端整数，按 100ms 切块发送。浏览器自带的 `speechSynthesis` 无法导出音频字节，所以不能用于本链路。

### 一轮对话如何结束？

真实音频块全部以 `end=false` 发送，最后调用 `controller.send(new ArrayBuffer(0), true)` 关闭本轮，数字人播完缓冲后回到 idle。注意：**只有本轮确实发送过音频时才能发这个结束标记**；若整轮没有音频（例如 TTS 失败），发 `end=true` 会打开又关闭一个空流，可能被 Motion Server 拒绝并断开连接。这一写法对照自官方 `spatius-integration-demo` 的 `realtimeClient.ts`。

### 打断如何清理在途任务？

每次开新轮次生成一个递增的 `generation` 令牌，并为 LLM/TTS 各准备一个 `AbortController`。打断时：abort 两个请求 → 关闭句子队列唤醒播放协程 → `avatar.interrupt()` 停止当前播放。旧协程醒来后发现令牌过期即退出，不会出现「打断后旧回复又响起来」。

### 延迟指标口径

- **首字延迟**：ASR 出最终文本（或发送文本）到 LLM 第一个正文 token。
- **首句合成**：第一个完整句子的 TTS PCM 准备完成（相对开始时间）。
- **开口总延迟**：第一块 PCM 被 `send()` 给 AvatarKit（相对用户说完）。
- 指标在每轮结束后更新；数字人实际出声还会有少量播放缓冲。

---

## AI 协作记录（如实填写）

本项目在 **Trae AI 编程助手**协作下完成：AI 负责读官方文档、生成第一版代码和重构，所有接口行为均由本人在本机实际运行验证。开发过程中的命令输出、报错与修复过程另见 [`DEVLOG.md`](DEVLOG.md)。

### 3 条最关键的 Prompt 迭代（AI 第一次给的结果哪里不对、我怎么改的）

> 以下均为联调时真实发生、反复验证过的迭代（可在 `DEVLOG.md` 找到完整记录），不是凭空设计。

1. **面试官人设：单次单问 + 第一句极短承接**
   - AI 第一版给的 System Prompt 让面试官"可以一次问 2–3 个相关问题"、"用完整段落作答"。
   - 实测问题：面试官一次抛出"哪个专业？为什么选？怎么做的？"连珠炮，回复动辄上百字，TTS 要等很久，体感像机器人念稿，还挤占了用户打断的窗口。
   - 修改（写入 `server/prompt.js` 的 `COMMON_RULES` + 各风格 rules）：每次只围绕一个考察点问一件事，严禁连珠炮；第一句话必须是 12 字以内的极短句直接抛问题，先说出来再补解释；每句不超 30 字，整段按风格限 50–80 字。实测首句切出时间从约 0.9s 降到约 0.54s。

2. **禁复述式开头 + 禁编造候选人项目**
   - AI 第一版默认会礼貌地用"姓名，……"或复述关键词开场。
   - 实测问题（有截图为证）：面试官说"苏晨，你提到的全球数码产品线上推广项目……"，但用户根本没提过这个项目——是模型把 JD 里的业务词脑补成了候选人经历；还出现过"传播学专业？"这种复述式反问开场，用户明确反感。
   - 修改（`COMMON_RULES` 第 2、6 条硬约束）：严禁用候选人姓名/学校/专业/公司名做复述式开头；严禁把岗位 JD 里的词或想象中的项目说成"候选人提到的"；第一句话直接提问或给观点，不要复述候选人背景。后端 `/api/chat` 另加一层兜底：最后一句是「嗯/啊/面试官」等纯语气碎片时，不送给模型自由发挥，直接固定追问"请直接开始自我介绍"，杜绝模型顺着碎片编项目。

3. **语音识别容错 + 禁替候选人回答**
   - AI 第一版把 ASR 文本当成准确输入处理。
   - 实测问题：① 外放回声让"面试官说的话"被识别成"用户说的话"，模型真的开始以候选人口吻生成"我叫李明……"；② 用户只说了「嗯面试官」四个字，模型就顺着 JD 编了一整段项目经历。
   - 修改（双端）：前端 `src/textguard.js` 用 bigram 命中率 + 包含关系判断回声，剥离句首回声、25s 模糊去重；后端 `COMMON_RULES` 第 5、6 条：绝对不要自问自答、不要以候选人口吻生成自我介绍/经历、不要编造学校公司数据；遇到碎片/答非所问请复述，不自行补全经历；JD 词不能当成候选人说过的项目。

### 卡住最久的三个问题（按耗时排序）

1. **最久：外放回声 + ASR 自动重启重复识别 + 自动断句抢话**（联调中后期反复打磨，耗时最长）
   - 现象：外放时面试官的话被麦克风回收，蓝色用户气泡里出现的是面试官原话；Web Speech 识别器自动重启会把缓存音频重听一遍，同一句话被发两三次；默认 850ms 静默自动发送，用户想词停顿时半句就被发出去。
   - 排查：浏览器麦克风没有可靠的端点事件，无法区分"说话中停顿"和"说完了"；回声比对最初只在发送瞬间做，但 ASR 有延迟——面试官说完 0.5s 后才吐出 final，那时状态已回到 idle，拦截就漏了。
   - 解决：① 加 `src/textguard.js` 三层防回声（剥离句首回声、bigram 判定、25s 模糊去重）；② 改成**默认手动发送**——说话时字幕只实时预览，按空格才发，彻底杜绝想词停顿被截断；③ 面试官说话期间屏蔽麦克风防回声；④ 空格职责单一化：她在说话时按空格 = 只打断不发送，她闲着时按空格 = 发送。最后实测不再出现回声气泡和半句抢发。

2. **第二久：Edge TTS 断流与"坏节点"抖动**（影响首句延迟，多轮优化）
   - 现象：首句有时 7 秒才出声；抓包发现单条 Edge TTS WebSocket 约 30% 概率连上"坏节点"——收到 `turn.start` 后不发任何音频，约 3.2s 后以 1006 异常断线；音色 `zh-CN-XiaoxiaoNeural`（晓晓）高峰时段断流率尤其高。
   - 排查：坏节点与并发无关，是单条连接独立失败；串行排队重试会把后续句子堵到 16 秒。
   - 解决：`server/tts.js` 改为 3 条常驻预热连接池 + 多句独立并行合成 + 2.2s/4.2s 无首字节并发对冲重试（先成功的胜出并掐掉其余连接）；默认音色从晓晓换成更稳的 `zh-CN-XiaoyiNeural`；启动时预合成 4 段开场白入缓存；前端复用单个 AudioContext 解码。实测压力面首句就绪从约 7s 降到约 1.4–1.5s。

3. **第三：数字人只张嘴不出声 / Motion Server 协议细节**（联调初期，对照官方示例一次修好）
   - 现象：点开始后数字人嘴在动但没声音，或播完一轮后无法回到 idle、打断不生效。
   - 排查：对照官方 `spatius-integration-demo` 的 `realtimeClient.ts` 逐行比对，发现三处偏差。
   - 解决：① 结束轮次用 `send(空 buffer, true)`，且只有发过真实音频才能发 end（否则 Motion Server 会断开连接）；② 采样率统一到官方的 16kHz（Edge 24k MP3 由浏览器解码时重采样）；③ 新增 `AvatarPlayer.waitUntilIdle()`，等 `onConversationState` 真正回到 idle 才结束本轮，否则打断窗口没覆盖真实播放时长。详见 `DEVLOG.md` 第 5 节。

### 实际用时

- AI 辅助完成可运行骨架与本地接口自测：约 2 小时。
- 注册 Key、真实联调、打磨体验与录屏文档：约 3 小时。
- 合计：约 5 小时。

---

## 常见问题

| 现象 | 处理 |
|---|---|
| 数字人一直停在加载 | 检查 App ID / Avatar ID / 区域；首次模型较大，等待下载进度 |
| Session Token 401/403 | API Key 错误，或 `SPATIUS_REGION` 与 App 所在区域不一致 |
| 点开始后没有声音 | 必须由「开始对话」点击触发音频初始化；检查标签页静音和系统音量 |
| 识别报 `network` 错误 | 换 Edge；Chrome 的 Web Speech 在部分网络下依赖 Google 服务 |
| 外放时数字人“自己接话”/被回声打断 | 优先戴耳机；不戴时保持「语音打断」关闭，系统会在面试官说话期间忽略麦克风结果，等她说完再回答，插话用「打断面试官」按钮 |
| 面试官问得不够贴合岗位 | 开始前在面板粘贴 JD；或调整 `server/prompt.js` 的通用规则。默认盲面、不注入简历；若以后要做“面试前看过简历”的模式，可调用 `buildSystemPrompt({ candidateProfile })` 传入简历要点 |
| 想换场景/人设（如英语教练、导购） | 改 `server/prompt.js` 的 System Prompt 与开场白；中文场景用 `zh-CN-*` 音色，英语场景可换 `en-US-EmmaMultilingualNeural`；同时改 `index.html` 默认识别语言 |
| 想换 LLM | 改 `LLM_BASE_URL` / `LLM_MODEL`，任何 OpenAI 兼容服务均可；`LLM_THINKING_DISABLED` 仅在模型支持 `thinking` 开关时设 `true`，否则保持 `false`（glm-4-flash 传该字段会报错，后端也会自动去字段重试） |

---

## 安全与部署

- **不要把 `.env` 提交到 Git**，不要把带 API Key 的后端公开部署。
- 当前后端没有鉴权，默认只监听本机；如需部署，请自行加登录/限流，并通过 HTTPS 提供页面（麦克风权限要求安全上下文）。
- 前端构建产物是纯静态文件，但 Token 签发与 LLM/TTS 代理仍需这个 Node 后端。

---

## 提交清单

- [ ] 3 轮以上语音对话录屏（2–3 分钟，带声音）
- [ ] GitHub 仓库（不含 `.env`、`node_modules`、录屏大文件）
- [ ] 本 README 中「卡住最久的问题」「实际用时」与联调截图/GIF 补全
- [ ] （可选）把录屏或演示 GIF 放到仓库并在本文件顶部展示

## 参考资料

- Spatius 文档：<https://docs.spatius.ai>
- Web SDK API：<https://docs.spatius.ai/sdk-reference/web-sdk/reference>
- Session Token：<https://docs.spatius.ai/api-reference/auth>
- 官方示例：<https://github.com/spatius-ai/spatius-integration-demo>
- 智谱 GLM-4-Flash 模型说明：<https://docs.bigmodel.cn/cn/guide/models/text/glm-4>
- 智谱开放平台（API Key / 用量）：<https://open.bigmodel.cn/>
