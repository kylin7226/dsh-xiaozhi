/**
 * MQTT 控制通道（2026-12-08，三档：MQTT + UDP 传输）。
 *
 * 主题约定（由入网响应下发给设备，所以完全由本插件决定）：
 *   - 设备 → 服务端：`{prefix}/{设备 id}/c2s`
 *   - 服务端 → 设备：`{prefix}/{设备 id}/s2c`
 *   - 插件订阅 `{prefix}/+/c2s` 接收所有设备
 *
 * 一条音频通道的生命周期（对照固件 `MqttProtocol`）：
 *   1. 设备发 `hello`（transport: "udp"）；
 *   2. 服务端生成这次通道的 AES 密钥与 nonce、打开 UDP 通道、建语音会话，
 *      回 `hello`（含 `audio_params` 与 `udp: { server, port, key, nonce }`）；
 *   3. 控制消息走 MQTT，音频走 UDP；服务端按固定周期发 `ping`，让固件
 *      「超过 120 秒没有收到服务端消息就关闭通道」的计时器不过期；
 *   4. 任一方发 `goodbye` 结束；长时间没有设备消息时服务端主动结束。
 *
 * 设备身份来自主题名。能向某个设备的主题发布消息的人就能冒充它，
 * 所以接入的 MQTT 服务应当按主题前缀做访问控制（见 docs/mqtt-udp.md）。
 */

import { randomUUID } from 'node:crypto'

function normalize(deviceId) {
  return String(deviceId ?? '').trim()
}

/**
 * @param {object} options
 * @param {object} options.client `createMqttClient()` 的结果
 * @param {object} options.udp `createUdpAudio()` 的结果
 * @param {object} options.store 设备名册（`get`、`ensureDevice`、`recordConnection`）
 * @param {object} options.hub 连接登记表
 * @param {string} options.prefix 主题前缀
 * @param {string} options.udpHost 握手里告诉设备的 UDP 地址
 * @param {(ctx: object) => object|null} options.createVoice 建语音会话
 * @param {(args: object) => object} options.helloReply 生成 hello 响应
 * @param {boolean} [options.autoProvision] 陌生设备是否自动登记
 * @param {number} [options.idleTimeoutMs] 多久没有设备消息就结束通道
 * @param {number} [options.pingIntervalMs] 保活消息的间隔
 * @param {object} [options.logger]
 * @param {() => number} [options.clock]
 */
export function createMqttBridge({
  client,
  udp,
  store,
  hub,
  prefix = 'xiaozhi',
  topicOf,
  udpHost = '127.0.0.1',
  createVoice,
  helloReply,
  autoProvision = false,
  idleTimeoutMs = 30_000,
  pingIntervalMs = 5_000,
  logger = {},
  clock = () => Date.now(),
} = {}) {
  const topics = topicOf ?? {
    // 设备 id 放在单独一层里并做 URL 编码：MAC 里的冒号没问题，但要防止 id 里出现斜杠。
    up: (deviceId) => `${prefix}/${encodeURIComponent(deviceId)}/c2s`,
    down: (deviceId) => `${prefix}/${encodeURIComponent(deviceId)}/s2c`,
    all: `${prefix}/+/c2s`,
  }
  const channels = new Map()
  const seen = new Set()
  let subscribed = false

  function send(deviceId, message, options) {
    return client.publish(topics.down(deviceId), JSON.stringify(message), options)
  }

  function deviceIdOf(topic) {
    const match = /^([^/]+)\/([^/]+)\/c2s$/.exec(String(topic ?? ''))
    if (!match || match[1] !== prefix) return ''
    try {
      return decodeURIComponent(match[2])
    } catch {
      return match[2]
    }
  }

  function sweep(channel) {
    const idleFor = clock() - channel.lastSeenAt
    if (idleFor > idleTimeoutMs) {
      logger.info?.(`dsh-xiaozhi: mqtt device ${channel.deviceId} silent for ${idleFor}ms; closing channel`)
      closeChannel(channel.deviceId, 'timeout')
      return
    }
    // 固件按「多久没收到服务端消息」判断通道是否可用；一条带 type 的 JSON 就能续上。
    send(channel.deviceId, { type: 'ping', session_id: channel.id, timestamp: clock() })
  }

  function closeChannel(deviceId, reason) {
    const channel = channels.get(deviceId)
    if (!channel) return
    channels.delete(deviceId)
    clearInterval(channel.timer)
    channel.closed = true
    hub.unregister(deviceId, channel.session)
    udp.close(channel.udp)
    if (reason === 'timeout' || reason === 'replaced') {
      // 服务端主动结束：告诉设备关掉通道（设备收到后不会再回 goodbye）。
      send(deviceId, { type: 'goodbye', session_id: channel.id })
    }
    void channel.voice?.close()
    logger.info?.(`dsh-xiaozhi: mqtt audio channel closed for ${deviceId} (${reason})`)
  }

  async function ensureDevice(deviceId) {
    const known = store.get(deviceId)
    if (known) return known
    if (!autoProvision) {
      logger.warn?.(`dsh-xiaozhi: rejected mqtt hello from unknown device ${deviceId}`)
      return null
    }
    const ensured = await store.ensureDevice({ deviceId })
    logger.info?.(`dsh-xiaozhi: device ${deviceId} registered on first mqtt hello`)
    return ensured.device
  }

  async function openChannel(deviceId, message) {
    seen.add(deviceId)
    const device = await ensureDevice(deviceId)
    if (!device) return
    const previous = channels.get(deviceId)
    if (previous) closeChannel(deviceId, 'replaced')

    const audio = message.audio_params && typeof message.audio_params === 'object' ? message.audio_params : {}
    const id = randomUUID()
    const channel = {
      id,
      deviceId,
      features: message.features && typeof message.features === 'object' ? message.features : {},
      frameMs: Number(audio.frame_duration) > 0 ? Number(audio.frame_duration) : 60,
      voice: null,
      udp: null,
      timer: null,
      closed: false,
      lastSeenAt: clock(),
    }
    channel.udp = udp.open({
      onPacket: (payload) => channel.voice?.handleAudio(payload, channel.frameMs),
    })
    channel.session = {
      id,
      deviceId,
      clientId: '',
      remoteIp: '',
      openedAt: clock(),
      lastSeenAt: clock(),
      hello: true,
      audioFrames: 0,
      closed: false,
      frameMs: channel.frameMs,
      get state() {
        return channel.voice?.state ?? 'idle'
      },
      get voice() {
        return channel.voice
      },
      evict(reason) {
        closeChannel(deviceId, reason ?? 'replaced')
      },
    }
    channels.set(deviceId, channel)
    const secrets = udp.describe(channel.udp)
    if (typeof createVoice === 'function') {
      channel.voice = createVoice({
        deviceId,
        sessionId: id,
        sink: {
          sendJson: (value) => send(deviceId, value),
          sendBinary: (frame) => udp.send(channel.udp, frame),
        },
        onClose: () => closeChannel(deviceId, 'exit intent'),
      })
    }
    hub.register(channel.session)
    void store.recordConnection({ deviceId, ip: '' }).catch(() => {})
    send(
      deviceId,
      helloReply({
        voice: channel.voice,
        audio,
        transport: 'udp',
        sessionId: id,
        extra: { udp: { server: udpHost, port: udp.port, key: secrets.key, nonce: secrets.nonce } },
      }),
      { qos: 1 },
    )
    // 官方顺序：先回 hello，再发 MCP initialize / tools/list。
    channel.voice?.handleHello?.(channel.features)
    channel.timer = setInterval(() => {
      if (channel.closed) return
      channel.lastSeenAt = Math.max(channel.lastSeenAt, channel.lastAudioAt ?? 0)
      channel.session.lastSeenAt = channel.lastSeenAt
      sweep(channel)
    }, pingIntervalMs)
    channel.timer.unref?.()
    logger.info?.(
      `dsh-xiaozhi: mqtt audio channel opened for ${deviceId} (session ${id}, udp ${udpHost}:${udp.port})`,
    )
  }

  function onMessage(topic, payload) {
    const deviceId = deviceIdOf(topic)
    if (!deviceId) return
    let message
    try {
      message = JSON.parse(payload.toString('utf8'))
    } catch {
      logger.warn?.(`dsh-xiaozhi: mqtt device ${deviceId} sent invalid JSON`)
      return
    }
    if (!message || typeof message !== 'object') return
    if (message.type === 'hello') {
      void openChannel(deviceId, message)
      return
    }
    const channel = channels.get(deviceId)
    if (!channel) {
      // 没有打开通道时的消息：只有 goodbye 有意义（设备主动结束），其它直接忽略。
      if (message.type === 'goodbye') return
      logger.warn?.(`dsh-xiaozhi: mqtt message from ${deviceId} without an audio channel (${message.type})`)
      return
    }
    channel.lastSeenAt = clock()
    channel.session.lastSeenAt = channel.lastSeenAt
    switch (message.type) {
      case 'mcp':
        channel.voice?.handleMcp?.(message.payload)
        return
      case 'iot':
        channel.voice?.handleIot?.(message)
        return
      case 'listen':
        channel.voice?.handleListen(message)
        return
      case 'abort':
        channel.voice?.handleAbort('client abort')
        return
      case 'ping':
        send(deviceId, { type: 'pong', timestamp: clock() })
        return
      case 'goodbye':
        closeChannel(deviceId, 'device goodbye')
        return
      default:
        return
    }
  }

  client.on('message', onMessage)
  client.on('connect', () => {
    if (!subscribed) {
      client.subscribe(topics.all, { qos: 1 })
      subscribed = true
    }
  })
  // 现在就登记订阅：客户端会记住它，并在每次连上（含重连）之后补发。
  client.subscribe(topics.all, { qos: 1 })
  subscribed = true

  return {
    deviceTopicOf: topics.up,
    onUdpAudio: (deviceId) => {
      const channel = channels.get(deviceId)
      if (channel) channel.lastAudioAt = clock()
    },
    /** 正在通话的设备返回 null（由连接登记表负责）；待机的已知设备返回一个「只能收提醒」的对象。 */
    presence(deviceId) {
      const id = normalize(deviceId)
      if (!id || channels.has(id) || hub.get(id)) return null
      if (!store.get(id)) return null
      return {
        id: `mqtt-idle:${id}`,
        deviceId: id,
        remoteIp: '',
        state: 'idle',
        hello: true,
        closed: false,
        transport: 'mqtt',
        evict() {},
        // 待机的设备没有音频通道：语音念不出来，只能在屏幕上提示。
        voice: {
          notify: (payload) => Boolean(send(id, {
            type: 'alert',
            status: String(payload?.status ?? '提醒').slice(0, 32),
            message: String(payload?.message ?? '').slice(0, 120),
            emotion: String(payload?.emotion ?? 'neutral'),
          }, { qos: 1 })),
          systemCommand: (command) => {
            if (String(command ?? '').trim() !== 'reboot') throw new Error(`不支持的系统命令：${command}`)
            send(id, { type: 'system', command: 'reboot' }, { qos: 1 })
            return true
          },
          // 待机设备放不了语音：把文字作为提醒发到屏幕上，并如实告诉调用方这不是语音播报。
          speak: async (text) => {
            send(id, {
              type: 'alert',
              status: '新消息',
              message: String(text ?? '').slice(0, 120),
              emotion: 'happy',
            }, { qos: 1 })
            return false
          },
        },
      }
    },
    /** 入网响应里的 `mqtt` 段：有这条，设备就会用 MQTT 而不是 WebSocket。 */
    deviceConfig(deviceId, { endpoint, username = '', password = '', keepalive = 240 } = {}) {
      const id = normalize(deviceId)
      if (!id) return null
      return {
        endpoint: String(endpoint ?? ''),
        client_id: `dsh-xiaozhi-${id.replace(/[^A-Za-z0-9]/g, '').toLowerCase()}`,
        ...(username ? { username } : {}),
        ...(password ? { password } : {}),
        keepalive,
        publish_topic: topics.up(id),
        subscribe_topic: topics.down(id),
      }
    },
    /** 收到过 hello 的设备（调试与状态展示用）。 */
    hasSeen(deviceId) {
      return seen.has(normalize(deviceId))
    },
    channelIds() {
      return [...channels.keys()]
    },
    /** 某台设备当前的音频通道（调试与测试用）；没有打开返回 null。 */
    channelOf(deviceId) {
      return channels.get(normalize(deviceId)) ?? null
    },
    close() {
      for (const deviceId of [...channels.keys()]) closeChannel(deviceId, 'shutdown')
    },
  }
}
