# MQTT + UDP 传输（2026-12-08，三档）

## 1. 它是什么

设备的控制消息走一个**已有的 MQTT 服务**，音频走 UDP。不配置时设备全部走 WebSocket，行为与之前完全一致。
两种传输可以并存：入网响应里有 `mqtt` 段的设备用 MQTT，否则用 WebSocket；当前由一个全局开关决定
（开启后**所有设备**都拿到 MQTT 配置）。

它能带来什么、不能带来什么（截至 2026-12-08 读到的固件源码）：

| 能做到 | 做不到 |
|---|---|
| 待机中的设备能收到提醒和重启命令（显示在屏幕上） | 把待机的设备叫醒并让它开始听——固件协议里没有服务端发起的唤醒消息 |
| 开口说话时不用先建立 WebSocket 连接 | 待机设备的语音播报：没有音频通道，只能把文字作为提醒显示在屏幕上 |
| 音频走 UDP，不再受 TCP 重传影响 | 让控制台知道设备是否在线：通用 MQTT 服务不提供「某个客户端是否连着」，控制台里待机设备仍显示离线 |

**整个功能没有在真实设备上验证过。** 协议细节是对照固件源码写的，并用模拟的 MQTT 服务端、
模拟的设备和按固件格式构造的加密包做了自动化测试。

## 2. 固件的约定（对照 78/xiaozhi-esp32 源码）

- **选择传输方式**（`main/ota.cc`、`main/application.cc`）：入网响应里有 `mqtt` 对象就用 MQTT，否则看 `websocket` 对象。
- **入网响应的 `mqtt` 段**：`endpoint`（`主机:端口`）、`client_id`、`username`、`password`、`keepalive`、
  `publish_topic`（设备发布）、`subscribe_topic`（设备订阅）。设备把它们存进自己的设置。
- **握手**（`main/protocols/mqtt_protocol.cc`）：设备发 `hello`（`transport: "udp"`），服务端回
  `hello`（`transport: "udp"`、`session_id`、`audio_params`、`udp: { server, port, key, nonce }`），
  `key` 与 `nonce` 是 16 字节的十六进制字符串。
- **音频包**（同文件的 `SendAudio` 与 UDP 接收回调）：

  ```
  |type 1B|flags 1B|payload_len 2B|ssrc 4B|timestamp 4B|sequence 4B|payload|
  ```

  多字节字段为网络字节序。这 16 字节包头就是 AES-128-CTR 的初始向量；`type`、`flags`、`ssrc`
  取自握手下发的 `nonce` 的第 0、1、4–7 字节，所以 `nonce` 的第 0 字节必须是 `0x01`。
  序号单调递增，接收方丢弃不大于上一次序号的包。
- **超时**：固件按「多久没收到服务端消息」判断通道是否可用。服务端按固定间隔发一条 `ping` 续上。

## 3. 本插件的实现

| 部分 | 位置 |
|---|---|
| MQTT 客户端（不依赖第三方库） | `src/transport/mqtt-client.js`：CONNECT / CONNACK、SUBSCRIBE、PUBLISH（QoS 0 与 1）、PUBACK、心跳；断线按退避重连并重新订阅 |
| UDP 音频 | `src/transport/udp-audio.js`：按上面的格式封包、解密、校验序号；靠包头的类型与标识找到通道，并记住第一个包的来源地址 |
| 控制通道 | `src/transport/mqtt-bridge.js`：握手、通道生命周期、消息转发、待机设备的提醒 |
| 接入点 | `src/ingress.js`：创建上面三部分、在入网响应里下发 `mqtt` 段；建语音会话的代码从 WebSocket 路径里抽成 `createVoiceFor`，两条路径共用 |
| 配置 | `index.js` 的 `resolveConfig()`（`transport.mqtt` 段） |

主题：设备 → 服务端 `{topicPrefix}/{设备 id}/c2s`，服务端 → 设备 `{topicPrefix}/{设备 id}/s2c`，
插件订阅 `{topicPrefix}/+/c2s`。设备 id 放在单独一层并做了编码。

## 4. 配置

```yaml
transport:
  mqtt:
    brokerUrl: mqtt://192.168.1.10:1883   # 已有的 MQTT 服务；留空 = 不启用
    username: ''                          # 插件自己连接用的账号
    password: ''
    clientId: ''                          # 留空自动生成
    keepalive: 60
    udpPort: 8888                         # UDP 音频端口；0 = 由系统分配
    advertiseHost: 192.168.1.20           # 握手里告诉设备的本机地址；留空自动取第一个局域网地址
    deviceEndpoint: ''                    # 给设备的 MQTT 地址；留空 = 与 brokerUrl 相同的主机和端口
    deviceUsername: ''                    # 下发给设备的账号
    devicePassword: ''
    deviceKeepalive: 240
    topicPrefix: xiaozhi
```

没有控制台界面，只能改配置文件，改完要重启 DSH。设备下一次入网（重新开机或重新请求入网地址）才会拿到新配置。

## 5. 安全模型（部署前必须看）

- **设备的身份来自主题名。** 谁能向某个设备的主题发布消息，谁就能冒充它。必须在 MQTT 服务上按主题前缀做访问控制：
  设备账号只能发布自己的 `c2s` 主题、订阅自己的 `s2c` 主题；插件账号订阅 `+/c2s`、发布各设备的 `s2c`。
  插件下发给所有设备的是同一组账号，**能不能做到按设备隔离取决于 MQTT 服务是否支持按客户端限制主题**。
- **WebSocket 用的接入点 token 在这条路径上不起作用。** 设备接入 MQTT 靠的是入网响应里下发的账号密码。
- **音频包只加密，没有完整性校验。** 用错密钥解密不会报错，只会得到乱码（固件同样如此）。插件只接受
  第一个包的来源地址，这能减少误收，但不能当作鉴权。
- **入网响应会下发设备的 MQTT 账号密码。** 入网接口本身没有鉴权，所以这组账号密码会被任何能访问设备入口的
  客户端拿到；请给它配置只能收发设备主题的受限账号。
- **待审核队列仍然有效**：没在控制台批准的设备发来 `hello`，不会打开音频通道。

## 6. 已知限制

- 没有控制台界面；控制台里待机设备显示为离线（原因见第 1 节）。
- 不支持固件可选的 UDP 探测扩展（PING/PONG），也不声明该能力。
- MQTT 客户端不支持 QoS 2；保留消息按普通消息处理。
- TLS 连接会校验服务端证书，不支持自签名证书。
- 设备端的账号是全局共用的一组，不能按设备区分。

## 7. 怎么验收

```sh
node --test test/mqtt-client.test.mjs      # 客户端对模拟服务端
node --test test/udp-audio.test.mjs        # 按固件格式构造的加密包
node --test test/mqtt-bridge.test.mjs      # 握手与通道生命周期
node --test --test-name-pattern="MQTT broker" test/http.test.mjs   # 从入网到 UDP 音频的完整路径
```

真机：配置 `transport.mqtt` 后重启 DSH，让设备重新入网。设备开机后应连上 MQTT 服务；
对它说话时应正常对话；设备待机时在控制台对它「发送提醒」，屏幕应显示提醒。
日志里应有 `mqtt transport enabled`、`mqtt connected`、`mqtt audio channel opened` 这些记录；
`/healthz` 的 `mqtt` 段能看到连接状态、UDP 端口和当前通道数。
