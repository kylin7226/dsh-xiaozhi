# Bot = DSH 会话（`voice.backend = "session"`）

> 状态：2026-11-19 首次实现「回答来源 = 会话」；**2026-11-20 改成以 Bot 为单位**——
> 每个 Bot 是一条长期会话，语音与 DSH 聊天页的文本框共用同一段上下文。
> 摘要/进度/审批已写单元测试；**真实手表 → 会话的端到端链路仍未实测**。
>
> 相关代码：`src/host-session.js`、`src/session-bindings.js`、
> `src/voice/adapters/dsh-session.js`、`src/voice/spoken-summary.js`、`index.js`、
> `src/control.js`。

## 1. 它是什么

控制台里的「智能体」现在按 **Bot** 理解：Bot 不是一段提示词配置，而是一条长期存活的
DSH 会话。会话自己拥有模型、preset/人设、工具、权限、审批、记忆和多轮上下文；插件
只负责把「设备麦克风」接进去、把回答念出来。

```
设备麦克风 → ASR 文本 → sessionController.prompt(用户原话)
                          → 会话里跑（可能有工具/审批）
                          → 工具过程：设备气泡 + 一句进度
                          → 这一轮最终 assistant 消息
                          → 语音摘要（可选）→ 分句 → TTS → Opus 下发
```

一个 Bot 可以绑 0..N 台设备：一人一个 Bot，或者全家共用一个 Bot 都可以。同一 Bot
的多台设备共用一段上下文；历史对话仍按设备落盘（音频/消息互不混淆）。

DSH 的聊天页打开的就是这条会话：在文本框里打字和在手表上说话，看到的是同一段对话。

## 2. 数据与入口

| 东西 | 位置 | 说明 |
|---|---|---|
| Bot 配置 | `agents.json`（`AgentStore`） | 名字、人设、模型、音色、语种、`overrides.backend` / `overrides.sessionId` |
| Bot → 会话 | `voice-sessions.json`（`SessionBindingStore`） | 只缓存「自动建」的会话 id；显式 `overrides.sessionId` 优先 |
| Bot 工作目录 | `~/.dsh-xiaozhi/voice-sessions/<agentId>/` | 每个 Bot 一个目录；`voice.session.cwd` 显式配置时共用 |
| 会话本身 | DSH 的 Session 存储 | 插件不拥有它的生命周期 |

入口：

- `src/host-session.js` 的 `createSessionBridge`：`list/create/prompt/cancel/subscribe/statusOf`，
  以及 `setApprovalAnswerer`（语音审批）/ `setQuestionAnswerer`（语音提问）。
  **会话服务按调用时惰性解析**：桌面版实测插件 `apply()` 早于 `sessionController` 挂载，
  构造时取一次会永远 `available:false`；事件订阅与 `available` 解耦，服务晚到也能收到。
- `src/voice/adapters/dsh-session.js` 的 `createDshSessionLlm`：与直连 LLM 同形状的
  `stream()`，吐文本、`notice`、`progress` 三种事件。
- `index.js` 的 `ensureVoiceSession` / `voiceSessions.rotate|clear|bind`。

## 3. 一轮语音的语义

1. **原话直送**：默认不再拼 `[语音通道]` 指令，会话看到的用户消息就是 ASR 文本，
   与在文本框里输入一致。需要时用 `voice.session.instruction` 显式加前缀。
2. **只念最终结论**：带 `tool-call` 的 assistant 消息是过程，跳过；只取这一轮最后
   一条没有 tool-call 的纯文本消息。`source.rpcId` 把 prompt 与 `user/message` 对上，
   `turn/end` 收口。
3. **过程可见**：
   - 每次 `tool/call` → 设备气泡 `% <工具名>`（不朗读）；
   - 工具名映射成一句进度（`我正在联网查。` / `我正在执行命令，稍等。` …），
     首次工具必念，之后至少间隔 `progressMinIntervalMs`；长任务按 `heartbeatMs`
     念「还在处理，马上就好。」；
   - 摘要调用前念「我整理一下，马上说。」，避免设备静默。
4. **总结式朗读**：最终回复先交给 `createSpeechSummarizer` 压成 2–3 句口语
   （额外一次、无工具、有超时的小模型调用）；摘要为空/超时/回复太短时回落到
   `toSpeech()`（去 Markdown + 按句末截断）。
5. **打断 = cancel**：`VoiceSession` abort → 适配器 `sessionController.cancel({sessionId})`，
   超时同样 cancel 并抛错。
6. **审批 / 提问**：
   - 审批：`ctx.on('approval/request', …, { prepend: true })`，只有「这条会话绑在
     一个有在线设备的 Bot 上，且设备正处在 `thinking`/`speaking`（这一轮是语音发起的）」才接；
     念出原因，等一次「允许/拒绝」，说清则返回 `allowed-once` / `rejected`。含糊、超时、异常
     一律 `next()` 交回桌面审批卡，不擅自放行。**桌面发起的 turn 不抢**，避免一台只是连着的表
     把桌面卡片拖住十几秒。
   - 结构化提问：`user-questions/request` 同一套前置监听；逐题念「问题 + 选项（1. xxx；2. yyy）」，
     收一次回答，按「精确标签 > 标签包含 > 序号」映射到 `selected`；没有选项/匹配不上时作为
     `custom` 自由文本。多选按逗号/顿号/和/与拆开逐项匹配。任何一题说不清（多个选项同时命中、
     超时、异常）都 `next()` 把**整个请求**交回桌面卡片，绝不猜答案。`questionTimeoutMs` 控制每题等待。

## 4. 配置

全局（`cordis.patch.yml` 或 profile patch）：

```yaml
voice:
  backend: session          # session = Bot 会话（主推）；llm = 直连模型（兼容）；
                            # family = 交给 dsh-family 的成员语音会话（见 docs/family-backend.md）
  session:
    sessionId: ''           # 固定绑定；空 = 首次说话自动建
    instruction: ''         # 可选前缀；空 = 原话直送
    timeoutMs: 120000       # 一轮总预算；超时取消该会话当前 turn
    maxChars: 600           # 摘要结果与回落截断共用的上限
    summary: true           # 最终回复是否先做语音摘要
    summaryMaxChars: 160    # 摘要念出来的最大字数
    summaryMinChars: 80     # 回复短于此不摘要，直接 toSpeech
    summaryTimeoutMs: 8000  # 摘要调用超时 → 回落
    progress: true          # 工具/长等待时念进度
    progressMinIntervalMs: 8000
    heartbeatMs: 20000      # 0 = 关闭心跳
    approvalTimeoutMs: 12000
    questionTimeoutMs: 15000 # ask_user_question 每题的等待；超时交回桌面
    cwd: ''                 # 自动建会话的根目录；空 = dataRoot/voice-sessions/<agentId>
```

Bot 级（`agents.json` 的 `overrides`）：`backend`（`llm` / `session` / `family` / 空）、
`sessionId`（空 = 自动建）、人设、模型、音色、语种、TTS 服务商等。

> 第三种回答来源 `family`（2026-11-23）不在本文范围：会话从「一条 DSH Session」换成
> 「dsh-family 里该成员的语音会话」，让路规则与此处 `session` 相同，细节见
> [`family-backend.md`](family-backend.md)。

## 5. 控制台 / 控制 API

- **新建 Bot 默认 `backend=session`**（界面入口）；直连模型仍可在「配置 → 模型与记忆」切回。
- 卡片状态：会话在跑显示「会话运行中」，否则按设备在线/离线/未绑定。
- 「配置 → 模型与记忆」的会话行有 **新建会话** 按钮和「运行中/空闲」提示。
- `GET /agents` 每项带 `session: { id, available, running }`。
- `POST /agents/session`：
  - `{ action: 'new', agentId }` → 立即新建会话并钉死；
  - `{ action: 'auto', agentId }` → 解除钉死，下一轮首次说话自动建/复用；
  - `{ action: 'bind', agentId, sessionId }` → 绑定已有会话（`session-…`）。

## 6. 为什么不做成「接 DS-Bot」

DS-Bot 的 Bot 也是一条普通 DSH Session，但它的 Bot→当前会话映射存在自己的
`state.json`，Bot 换 part 后 sessionId 会变，而且它没有对外注入的服务。这里实现的是
**同样的 Bot 形态**（每个 Bot 一条长期会话、可共享、可加设备），不读 DS-Bot 的内部
状态；以后若 DS-Bot 启用，可以通过「绑定已有会话」手工接，或再补一个只读适配器。

## 7. 验收

```powershell
node --test "test/session-backend.test.mjs"   # 13 项：原话直送/只念结论/进度/摘要/打断/超时
node --test "test/spoken-summary.test.mjs"    # 5 项：短回复跳过/清理/超时回落/话术
node --test "test/approval.test.mjs"          # 2 项：意图分类/桥的 next() 回落
node --test "test/question-voice.test.mjs"    # 5 项：单选/多选/意图映射/自由文本/桥的 next() 回落
node --test "test/question-voice-session.test.mjs" # 2 项：审批/提问进程内真跑 TTS/player + 短捕获
node --test "test/agents.test.mjs"            # 10 项：Bot 会话视图 / 换会话 API
npm run build; npm run smoke
```

真机验收（未做）：

1. 控制台新建 Bot（默认会话）→ 绑手表 → 说一句。
2. `~/.dsh-xiaozhi/voice-sessions.json` 出现该 Bot 的 `session-…`；`voice.log` 的
   `session.build` 带 `backend:"session"`、`summary:true`。
3. 在 DSH 聊天页打开这条会话，应看到用户原话（没有 `[语音通道]` 前缀）和完整回复；
   手表听到的是摘要。
4. 让会话触发一个需要审批的工具：手表应念出原因并等待「允许/拒绝」；说清后会话继续；
   不说/说含糊应在 `approvalTimeoutMs` 后回到桌面审批卡。
5. 让会话调用 `ask_user_question`（单选题、多选题、自由文本各一次）：手表应念题和选项，
   说标签/序号能选中，多选按顿号/和拆开；说不清应在 `questionTimeoutMs` 后回桌面卡片。
6. 记录首字延迟、摘要耗时、长回答截断、播放中打断、审批/提问各一次。

## 8. 已知限制

- 不是流式首字：必须等最终 assistant 消息落库才能摘要 + 合成；工具多时体感偏慢。
- 摘要是额外一次模型调用（默认开），会产生额外 token；主用 LLM 不可用时自动回落截断。
- 会话回复里的表格/代码块在 `toSpeech` 回落路径会被丢掉；摘要路径会提示「详细内容在会话里」。
- 审批/提问语音均**未真机验证**；多题提问是一题一题念，题多时会比较慢。
- 多选题只支持「标签/序号按顿号、和、与、逗号拆开」的简单说法；一句话里绕太多层会交回桌面。
- 一条会话同时只跑一轮；多台设备绑同一 Bot 时会排队（`mode:'queue'`）。
- 审批答案只认「允许 / 拒绝」两类明确说法；否定词优先，避免「不行」被误判为允许。

## 9. 语音话题指令（2026-12-08）

- **是什么**：对设备说「换个话题」「新开一个话题」会给这个 Bot 新建一条 DSH 会话；说「回到刚才的话题」「上一个话题」会切回换话题之前的那条。
- **入口**：`src/voice/topic-commands.js`（`classifyTopicCommand` 识别、`createTopicCommands().handle` 执行、`wrap` 包住会话适配器）；`index.js` 的 `adaptersFor` 在 `backend=session` 时用它包住 `createDshSessionLlm` 的结果。
- **为什么不用 function-calling**：会话模式下工具调用由 DSH 会话自己完成，本插件的工具表不参与，所以只能在本地识别固定说法。
- **生效条件**：Bot 的回答来源是「DSH 会话」；指令必须**整句就是指令**（≤20 字，允许「请 / 我想 / 我们 / 帮我」等前缀和语气词）。识别到就当场换会话并直接应答一句，这一轮不向 DSH 发起提问；其它话原样送进 DSH。
- **「上一个」的记录**：进程内存里每个智能体一个栈，最多 10 条；重启 DSH 后清空（会话本身仍在 DSH 里，可在控制台「回答来源」里手动绑定）。
- **怎么验收**：`node --test test/topic-commands.test.mjs`（识别边界、换话题后返回、无历史时的应答、失败不抛错、`wrap` 的放行与拦截）；真机上连续说「换个话题」→ 问一个只有旧会话才知道的问题 →「回到刚才的话题」→ 再问同一个问题。

## 10. 语音审批：念出操作内容，敏感操作要求明确许可（2026-12-08）

- **是什么**：语音发起的一轮弹出审批卡时，手表念出「将要执行什么」，并按是否敏感决定许可用语的宽严。
- **入口**：`src/voice/approval-speech.js`（`classifyApprovalAnswer`、`isSensitiveTool`、`describeToolCall`）；`src/host-session.js` 的 `setToolCallWatcher`（所有会话的 `tool/call` 事件）；`index.js` 的审批应答器（按 `callId` 从最近 30 条工具调用里找回参数）；`VoiceSession.askApproval({ text, timeoutMs, strict })`。
- **数据来源**：宿主 `approval/request` 只带 `callId`、`toolName`、`reason`，没有参数；参数来自同一会话的 `tool/call` 会话事件（`{ callId, name, arguments }`，`arguments` 是 JSON 字符串）。找不到对应调用时**按敏感操作处理**。
- **生效条件**：Bot 绑在一条有在线设备的会话上、这一轮由语音发起（见 `voiceSessionFor`）。
- **判定规则**：先判拒绝（短句里出现拒绝词即拒绝）；允许必须是整句的许可用语；敏感操作（工具名是 bash / shell / terminal 等、删除类工具、命令里带高危片段）只认「允许 / 同意 / 批准 / 确认 / 执行吧 / yes / allow / approve / confirm / go ahead」；说不清再问一次，仍说不清返回 null 交回桌面。
- **怎么验收**：`node --test test/approval.test.mjs`（判定边界、敏感判定、播报文案、桥的交还）。真机：让语音发起一次会执行命令的任务，手表应念出命令原文；回答「好的」不应放行，回答「允许」才放行。

## 11. 主动播报：不是语音发起的一轮也有声音（2026-12-08）

- **是什么**：Bot 的 DSH 会话在**不是语音发起**的情况下跑完一轮（定时提醒到点、桌面端或后台任务把结果写进了这条会话）时，向这个 Bot 的在线且空闲的设备念「{Bot 名}有新消息：{内容}」。
- **入口**：`src/voice/announcer.js`（`createAnnouncer().observe`）；`src/host-session.js` 的 `setEventWatcher`（所有会话的落库事件）与 `takePromptOrigin`（这一轮是不是语音适配器发起的）；`index.js` 里创建并接到桥上。
- **怎么判断「不是语音发起」**：语音适配器调 `bridge.prompt` 时带 `origin: 'voice'`，桥按会话记下；回合结束（任何结束原因，包括被取消）时取走，所以不会残留到下一个回合。
- **生效条件**：会话绑在一个 Bot 上、这个 Bot 有**在线**设备、设备此刻不在说话或思考、距该设备上次播报超过 10 秒。最终回复与回合结束相隔超过 5 分钟的事件不播（防乱序补发）。
- **配置** `voice.session.announce`：`summary`（默认，念语音摘要，失败回落到截断 200 字）/ `notice`（只提醒有新消息，不念内容）/ `off`。`summary` 依赖全局 LLM 段（mock 或未配置时直接回落到截断），且 `voice.session.summary: false` 时同样回落。
- **已知边界**：设备待机时会断开连接，没有常驻通道，**离线时无法播报**；语音发起的回合由会话适配器自己念，不重复。
- **怎么验收**：`node --test test/announcer.test.mjs`（播报、跳过语音回合/取消回合/忙碌设备、三种模式、冷却、桥的来源记录）。真机：设备在线且空闲时，在电脑上向该 Bot 的会话发一句话，等它回答完，设备应念出结果（**真机未实测**）。

