# 拍照识物（2026-12-08）

## 1. 它是什么

带摄像头的设备（面包板、DFRobot、LILYGO T-CameraPlus 等板子）可以拍照并让模型说出照片里有什么。
模型调用设备的拍照工具后，设备把照片交给本插件，插件把照片发给能看图的模型，再把解释交回给对话模型。

## 2. 固件的约定（对照 78/xiaozhi-esp32 源码）

- `main/mcp_server.cc`：设备侧 MCP 的 `initialize` 里读取 `params.capabilities.vision = { url, token }`，
  并保存到摄像头对象；没有这个能力时设备不提供 `self.camera.take_photo` 工具。
- `main/boards/common/esp32_camera.cc`：调用拍照工具时，设备拍一张 JPEG，向 `url` 发 `POST`：
  - 请求头：`Device-Id`、`Client-Id`、`Authorization: Bearer <token>`、`Content-Type: multipart/form-data; boundary=…`；
  - 表单字段：`question`（文字）和 `file`（`camera.jpg`，`image/jpeg`）；
  - 响应：状态码 200 才算成功，**响应正文原样**作为这次工具调用的结果交给模型。

## 3. 本插件的实现

| 部分 | 位置 |
|---|---|
| 照片上传入口 | `src/vision.js` 的 `createVisionHandler`；由 `src/ingress.js` 挂在设备入口（8989）的 `voice.vision.path` 上 |
| 表单解析与图片识别 | `parseMultipart`、`sniffImage` |
| 看图模型 | `createVisionExplainer`（OpenAI 兼容 `chat/completions`，图片以 data URL 放进 `image_url`） |
| 把地址告诉设备 | `src/voice/device-mcp.js`：`initialize` 的 `capabilities.vision`；地址由 `src/ingress.js` 按这次连接请求的 Host 拼出 |
| 配置解析与看图客户端 | `index.js` 的 `resolveConfig()`（`vision` 段）与 `apply()` |

鉴权：接入点 token 非空时必须带对的 `Authorization: Bearer`（常量时间比较）；设备必须已登记（待审核的设备返回 403）。
入口只回**纯文本**的解释，错误用状态码加 JSON 说明（502 = 看图模型失败）。

## 4. 配置

```yaml
voice:
  vision:
    baseUrl: http://127.0.0.1:11434/v1   # OpenAI 兼容的看图服务
    model: qwen2.5-vl                     # 能看图的模型；留空或 baseUrl 为空 = 不启用
    apiKey: ''                             # 可选
    path: /xiaozhi/vision/                 # 照片上传路径，默认即此
    maxTokens: 300
    timeoutMs: 30000
    maxBytes: 2097152                     # 照片大小上限（超出 413）
    systemPrompt: ''                      # 可选，看图模型的系统提示词
```

改动 `index.js` / `src/**` 的配置要重启 DSH；设备重新连接后才会拿到新的上传地址。

## 5. 已知边界

- **只在「直连模型」的回答来源下生效**：拍照工具是设备侧 MCP 工具，需要对话模型通过本插件的工具表调用它；
  回答来源为「DSH 会话」时，设备工具不会出现在 DSH 会话的工具里，所以拍不了照。
- **只在设备支持时可用**：板子没有摄像头，或固件没有编入拍照工具，设备不会上报这个工具。
- **真机未实测**：表单格式、请求头、`initialize` 的字段都已对照固件源码和单测核对，但没有在真实带摄像头的板子上跑过。
- **token 为空时不校验**：接入点 token 留空时，任何已登记设备都能上传照片。

## 6. 怎么验收

`node --test test/vision.test.mjs`（表单解析、图片识别、看图请求、入口鉴权、MCP 能力下发）与 `test/http.test.mjs` 里的端到端用例。
真机：设备带摄像头且 Bot 的回答来源是直连模型时，对设备说「看看这是什么」，设备应拍照并说出照片内容；`voice.log` 与日志里应有「照片识图」记录。
