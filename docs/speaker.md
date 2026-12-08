# 声纹识别：按说话人切换智能体（2026-12-08）

## 1. 它是什么

一块设备通常绑在一个智能体上，全家共用时谁说话都是同一个人设。启用声纹识别后，
设备每听完一句话，就把这句话的录音交给外部声纹服务判断「是谁在说话」；
识别出的说话人如果对应另一个智能体，这句话以及之后几分钟内的话都交给那个智能体回答，
人设、音色、回答来源和 DSH 会话都跟着换。

## 2. 外部服务的约定（对照 xinnan-tech/voiceprint-api 源码，2026-12-08）

模型本身不在插件里运行。服务（FastAPI，路由前缀 `/voiceprint`）提供：

| 接口 | 请求 | 响应 |
|---|---|---|
| `POST {base}/voiceprint/identify` | 表单 `speaker_ids`（候选说话人 id，逗号分隔）、`file`（WAV） | `{ speaker_id, score }`；候选为空返回 400 |
| `POST {base}/voiceprint/register` | 表单 `speaker_id`、`file`（WAV） | `{ success, msg }` |
| `DELETE {base}/voiceprint/{speaker_id}` | — | `{ success, msg }` |

服务的鉴权依赖在源码里名为 `security`，它要求什么请求头我没有读到。
本插件支持可选的 `Authorization: Bearer`，**鉴权方式未实测**；服务不鉴权时把 `apiKey` 留空。

## 3. 本插件的实现

| 部分 | 位置 |
|---|---|
| 声纹服务客户端 | `src/voice/speaker.js` 的 `createVoiceprintClient`（identify / register / remove；录音用 `wav.js` 封成 WAV） |
| 说话人 → 智能体的匹配 | `pickSpeakerAgent`（分数达到阈值且声纹 id 属于某个智能体） |
| 每台设备的路由表 | `createSpeakerRouter`（`identify`、`agentIdFor`、`forget`、`forgetAgent`） |
| 一句话的录音交给识别 | `VoiceSession` 的 `identifySpeaker` 钩子：ASR 出结果后、回答之前调用，最多等 `identifySpeakerTimeoutMs` |
| 智能体级配置 | 智能体的 `overrides.speakerId`；控制台「智能体 → 配置 → 角色 → 声纹 ID」，`POST /agents/update` 的 `speakerId` 字段（同一声纹 id 不能属于两个智能体，否则 400 `duplicate-speaker`） |
| 让回答跟着说话人走 | `index.js`：`agentOf()` 优先返回识别出的说话人对应的智能体；语音适配器按当前智能体实时解析（`voice.build` 返回的 `adapters` 是带 getter 的视图），`systemPrompt`、`memoryKey`、`memoryEnabled`、`toolsEnabled` 也随当前智能体读取 |

识别规则：
- 录音短于 `minAudioMs`（默认 800 毫秒）不送去识别。
- 分数低于 `threshold`、或说话人不属于任何智能体时，**保留上一次的识别结果**（一句噪声不应把「现在是谁」清掉）。
- 识别结果在 `rememberMs`（默认 5 分钟）内继续生效，过期后回到设备绑定的智能体。
- 同一台设备上一句还没识别完时不叠新请求；识别失败或超时只记一条警告，不影响回答。

## 4. 配置

```yaml
voice:
  speaker:
    baseUrl: http://127.0.0.1:8005   # 声纹服务地址；留空 = 不启用
    apiKey: ''                        # 可选
    threshold: 0                      # 最低分数；0 = 只要服务给出匹配就接受
    rememberMs: 300000                # 识别结果的有效期
    minAudioMs: 800                   # 短于此的录音不识别
    timeoutMs: 4000                   # 调服务的超时
    identifyTimeoutMs: 2500           # 回答前最多等识别多久；超时先回答，结果留给下一句
```

声纹的**登记**不经过本插件：用服务自己的接口（`POST /voiceprint/register`，一段 WAV 加说话人 id）。
配置改动要重启 DSH。

## 5. 已知边界

- **真机未实测**：接口形状已对照服务源码和单测核对，但没有接真实服务、真实设备跑过。
- **回答来源为「DSH 会话」时同样生效**：会话按当前智能体解析，所以说话人换了，DSH 会话也会换；
  这一点的切换逻辑有单测覆盖，但没有在真机上验证会话切换。
- **家庭模式（dsh-family）不适用**：家庭成员由设备绑定决定，本功能不改它。
- **识别会增加每句的等待**：回答前最多等 `identifyTimeoutMs`；服务慢时表现为第一句回答变慢。

## 6. 怎么验收

`node --test test/speaker.test.mjs`（接口形状、阈值匹配、路由表的有效期与失败处理、会话钩子先于回答），
以及 `test/http.test.mjs` 里声纹 id 的保存与重复校验。
真机：给两个智能体配不同的声纹 id 并在声纹服务登记后，A 说话时由 A 的智能体回答，B 说话时换成 B 的。
