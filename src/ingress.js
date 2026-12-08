/**
 * The device-facing ingress: OTA bootstrap, the WebSocket gate, and the
 * device-side gateway the watch calls to act on this machine.
 *
 * Onboarding is device-driven, not operator-driven: the watch is configured
 * through its own Wi-Fi portal with this server's OTA URL (`ota_url`), so the
 * first OTA poll is the registration event. There is no code to read out; a new
 * device either auto-registers or waits in the pending queue for operator
 * approval, and the operator can rename or forget it afterwards.
 *
 * This listener is separate from the Harness Web UI on purpose. The UI binds to
 * loopback and is for the human; this one binds to the LAN because an ESP32 has
 * no browser session and no cookie.
 */

import { createServer } from 'node:http'
import { createReadStream } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { clientIp, isPrivateAddress, readFirmwareVersion, readIdentity } from './identity.js'
import { createVisionHandler } from './vision.js'
import { createMqttClient } from './transport/mqtt-client.js'
import { createUdpAudio } from './transport/udp-audio.js'
import { createMqttBridge } from './transport/mqtt-bridge.js'
import { DeviceStoreError } from './store.js'
import { VoiceSession } from './voice/session.js'
import { acceptUpgrade, CLOSE_CODE, rejectUpgrade, UpgradeRejection } from './ws.js'
import { InboundMcpChannel } from './mcp/inbound.js'
import { trace } from './voice/trace.js'

const MAX_JSON_BODY = 16 * 1024
const VERSION = '0.2.0'

function sendJson(res, status, body) {
  if (res.headersSent) {
    res.end()
    return
  }
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(payload)
}

async function readRawBody(req, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) {
      const error = new Error('request body is too large')
      error.status = 413
      throw error
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function readJsonBody(req, limit = MAX_JSON_BODY) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) {
      const error = new Error('request body is too large')
      error.status = 413
      throw error
    }
    chunks.push(chunk)
  }
  if (chunks.length === 0) return undefined
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    const error = new Error('request body must be valid JSON')
    error.status = 400
    throw error
  }
}

function sanitizeAudioParams(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const numeric = (value, fallback, min, max) => {
    const number = Number(value)
    return Number.isFinite(number) && number >= min && number <= max ? Math.round(number) : fallback
  }
  return {
    format: typeof source.format === 'string' && source.format ? source.format : 'opus',
    sample_rate: numeric(source.sample_rate, 24_000, 8_000, 48_000),
    channels: numeric(source.channels, 1, 1, 2),
    frame_duration: numeric(source.frame_duration, 60, 10, 120),
  }
}

export function createIngress({ config, store, hub, logger, inboundMcp, pending, firmware = null, clock = () => Date.now() }) {
  const startedAt = clock()
  const ready = store.load()
  const sessions = new Map()
  // 拍照识物入口（2026-12-08）：没有配看图模型时为 null，路由与 initialize 里的 vision 都不启用。
  const visionHandler =
    config.vision?.explainer && config.vision?.path
      ? createVisionHandler({
          explainer: config.vision.explainer,
          token: String(config.endpoints?.token ?? ''),
          isKnownDevice: (deviceId) => Boolean(deviceId && store.get(deviceId)),
          maxBytes: config.vision.maxBytes,
          logger,
        })
      : null
  /** 照片上传地址：按这次连接请求的 Host 拼（设备刚刚用的就是它，一定可达）。 */
  function visionUrl(req) {
    const host = String(req.headers.host ?? '').trim()
    if (!host) return ''
    return `http://${host}${config.vision.path}`
  }

  /**
   * 建一条语音会话（2026-12-08 抽出：WebSocket 与 MQTT+UDP 两条路径共用）。
   * 调用方负责把返回的会话登记到连接表；语音管道起不来时返回 null，设备仍能连着。
   */
  function createVoiceFor({ deviceId, sessionId, sink, vision, onClose }) {
    const device = store.get(deviceId)
    const built = config.voice?.enabled ? config.voice.build?.(device) : null
    if (!built) return null
    let voice
    try {
      voice = new VoiceSession({
        sink,
        adapters: built.adapters,
        config: visionHandler ? { ...built.config, vision } : built.config,
        deviceId: built.deviceId || deviceId,
        // 与控制台历史对话对齐：hello 下发给设备的 session_id 就是历史里的会话 id。
        sessionId,
        logger,
        createDecoder: config.voice.createDecoder,
        encodeSpeech: config.voice.encodeSpeech,
        createStreamEncoder: config.voice.createStreamEncoder,
        identifySpeaker: config.voice.identifySpeaker?.(deviceId) ?? null,
        onClose,
      })
      voice.start()
      logger.info?.(`dsh-xiaozhi: device ${deviceId} voice session ready`)
      return voice
    } catch (error) {
      logger.error?.(`dsh-xiaozhi: voice pipeline failed to start: ${error.message}`)
      voice?.close?.()
      return null
    }
  }

  /** 回给设备的 hello：声明的是**本服务端**下行的音频参数，不是回显设备上行的。 */
  function helloReplyOf({ voice, audio, transport, sessionId, extra = {} }) {
    const uplink = sanitizeAudioParams(audio)
    const downlink = voice?.config
      ? {
          format: 'opus',
          sample_rate: voice.config.sampleRate.downlink,
          channels: 1,
          frame_duration: voice.config.frameMs.downlink,
        }
      : uplink
    return {
      type: 'hello',
      transport,
      session_id: sessionId,
      audio_params: downlink,
      ...extra,
    }
  }

  /**
   * MQTT 控制通道 + UDP 音频（2026-12-08，三档）。没配置 MQTT 服务时为 null，
   * 设备全部走 WebSocket，行为与之前完全一致。
   */
  const mqttConfig = config.transport?.mqtt && config.transport.mqtt.enabled ? config.transport.mqtt : null
  let mqttBridge = null
  let udpAudio = null
  let mqttClient = null
  // 设备入口的实际端口（配置为 0 时由系统分配，监听后才知道）。
  const httpPortRef = { current: Number(config.port) > 0 ? Number(config.port) : 0 }
  if (mqttConfig) {
    try {
      mqttClient = createMqttClient({
        brokerUrl: mqttConfig.brokerUrl,
        clientId: mqttConfig.clientId,
        username: mqttConfig.username,
        password: mqttConfig.password,
        keepalive: mqttConfig.keepalive,
        logger,
      })
      udpAudio = createUdpAudio({ port: mqttConfig.udpPort, logger })
      const udpReady = udpAudio.listen()
      mqttBridge = createMqttBridge({
        client: mqttClient,
        udp: udpAudio,
        store,
        hub,
        prefix: mqttConfig.topicPrefix,
        udpHost: mqttConfig.advertiseHost,
        autoProvision: config.onboarding.autoProvision,
        idleTimeoutMs: config.idleTimeoutMs,
        pingIntervalMs: config.pingIntervalMs,
        logger,
        clock,
        createVoice: ({ deviceId, sessionId, sink, onClose }) =>
          createVoiceFor({
            deviceId,
            sessionId,
            sink,
            vision: visionHandler
              ? { url: `http://${mqttConfig.advertiseHost}:${httpPortRef.current}${config.vision.path}`, token: String(config.endpoints?.token ?? '') }
              : undefined,
            onClose,
          }),
        helloReply: (args) => helloReplyOf(args),
      })
      // 先等 UDP 开始监听再连服务端：否则握手可能早于监听完成，把端口 0 告诉设备。
      udpReady.then(
        () => mqttClient.connect(),
        (error) => logger.error?.(`dsh-xiaozhi: udp audio failed to listen: ${error.message}`),
      )
      logger.info?.(`dsh-xiaozhi: mqtt transport enabled (broker ${mqttConfig.brokerUrl}, udp ${mqttConfig.udpPort})`)
    } catch (error) {
      logger.error?.(`dsh-xiaozhi: mqtt transport not started: ${error.message}`)
      mqttBridge = null
      udpAudio = null
      mqttClient = null
    }
  }
  function advertiseHost() {
    return mqttConfig?.advertiseHost || '127.0.0.1'
  }
  function mqttDeviceConfig(deviceId) {
    return mqttBridge?.deviceConfig(deviceId, {
      endpoint: mqttConfig.deviceEndpoint || mqttConfig.brokerUrl.replace(/^[a-z]+:\/\//i, ''),
      username: mqttConfig.deviceUsername,
      password: mqttConfig.devicePassword,
      keepalive: mqttConfig.deviceKeepalive,
    }) ?? null
  }

  /**
   * Which endpoint the device can actually reach.
   *
   * A LAN address handed to a WAN device is unroutable, so the configured URL for
   * the matching scope wins; when it is empty the Host header is echoed back —
   * that host is reachable by definition because the device just used it.
   */
  function resolveEndpoint(req, ip) {
    const lan = isPrivateAddress(ip, config.lanNetworkCidrs)
    const configured = lan ? config.endpoints.lanWsUrl : config.endpoints.wanWsUrl
    if (configured) return { url: configured, scope: lan ? 'lan' : 'wan' }
    const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim()
    const secure = forwardedProto === 'https' || forwardedProto === 'wss'
    const host = String(req.headers.host ?? '').trim()
    if (!host) return { url: configured, scope: 'unresolved' }
    return { url: `${secure ? 'wss' : 'ws'}://${host}/xiaozhi/v1/`, scope: 'derived' }
  }

  /**
   * 固件下载的绝对地址：按请求的 Host 拼，和 websocket 地址同一个来源。
   * 控制台可能通过反代访问，x-forwarded-proto 优先。
   */
  function firmwareUrl(req, fileName) {
    const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim()
    const secure = forwardedProto === 'https' || forwardedProto === 'wss'
    const host = String(req.headers.host ?? '').trim()
    if (!host) return ''
    return `${secure ? 'https' : 'http'}://${host}/firmware/${encodeURIComponent(fileName)}`
  }

  function serveFirmware(req, res, rawName) {
    let name = ''
    try {
      name = decodeURIComponent(rawName)
    } catch {
      name = ''
    }
    const file = firmware?.stream?.(name) ?? null
    if (!file) {
      sendJson(res, 404, { error: { code: 'firmware-not-found', message: '固件不存在' } })
      return
    }
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': file.size,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    file.stream.on('error', () => {
      try {
        res.destroy()
      } catch {
        // Already gone.
      }
    })
    file.stream.pipe(res)
  }

  /**
   * OTA 的 `firmware` 段。
   *
   * 没有升级包时版本必须等于设备当前版本（或 0.0.0）：固件的判断是
   * `IsNewVersionAvailable(current, version) || force`，如果给了一个新版本号但
   * URL 为空，它会提示有新版本、然后拿空 URL 去升级并失败。
   */
  function firmwarePayload(device, req) {
    if (device.otaEnabled === false) return { version: '', url: '', force: false }
    const info = firmware?.info?.() ?? null
    const configured = config.firmware ?? {}
    const reported = String(device.firmwareVersion || '').trim()
    const url = info ? firmwareUrl(req, info.fileName) : String(configured.url ?? '').trim()
    const version = url
      ? String(info?.version || configured.version || '').trim().slice(0, 40) || reported || '0.0.0'
      : reported || '0.0.0'
    const force = url && configured.force === true ? 1 : 0
    // 固件（ota.cc）用 `cJSON_IsNumber(force) && valueint == 1` 判定强制升级，
    // JSON 布尔 true 在 cJSON 里不是 number，会被忽略——所以这里必须发 1/0。
    trace('ota.firmware', {
      device: device.deviceId,
      version,
      url,
      force,
      file: info?.fileName ?? '',
      reported,
    })
    return { version, url, force }
  }

  async function handleOta(req, res, url) {
    const identity = readIdentity(req, url)
    if (!identity.deviceId || !identity.clientId) {
      sendJson(res, 400, {
        error: {
          code: 'identity-required',
          message: 'missing Device-Id or Client-Id',
          received: { deviceId: Boolean(identity.deviceId), clientId: Boolean(identity.clientId) },
        },
      })
      return
    }
    const ip = clientIp(req)
    // 设备 OTA 请求体里带 `application.version`（固件版本）和 board；头里通常没有。
    // 读一下，既用于设备名册展示，也用于「没有升级包时告诉它已是最新」。
    let otaBody
    try {
      otaBody = await readJsonBody(req, 64 * 1024)
    } catch {
      otaBody = undefined
    }
    const reportedVersion =
      readFirmwareVersion(req) ||
      (typeof otaBody?.application?.version === 'string' ? otaBody.application.version.trim().slice(0, 32) : '')
    let ensured
    try {
      const known = store.get(identity.deviceId)
      if (!known && !config.onboarding.autoProvision) {
        const queued = await pending?.upsert({
          deviceId: identity.deviceId,
          clientId: identity.clientId,
          ip,
          firmwareVersion: reportedVersion,
        })
        if (!queued) {
          logger.warn?.(`dsh-xiaozhi: pending queue unavailable/full for ${identity.deviceId}`)
          sendJson(res, 503, {
            error: { code: 'pending-unavailable', message: '设备等待审核，但待审核队列不可用' },
          })
          return
        }
        logger.info?.(`dsh-xiaozhi: device ${identity.deviceId} is pending approval (${ip || 'unknown'})`)
        sendJson(res, 403, {
          error: { code: 'device-pending', message: '设备等待管理员在控制台批准' },
        })
        return
      }
      ensured = await store.ensureDevice({
        firmwareVersion: reportedVersion,
        deviceId: identity.deviceId,
        clientId: identity.clientId,
        ip,
        autoProvision: config.onboarding.autoProvision,
      })
    } catch (error) {
      if (error instanceof DeviceStoreError) {
        sendJson(res, 503, { error: { code: error.code, message: error.message } })
        return
      }
      throw error
    }
    const { device, created } = ensured
    if (created) {
      logger.info?.(`dsh-xiaozhi: discovered device ${device.deviceId} at ${ip || 'unknown'}`)
    }
    const endpoint = resolveEndpoint(req, ip)
    const now = clock()
    // 固件按「局域网 → 云端」的顺序试 OTA，这条日志就是判断它到底落在哪一侧的依据：
    // 看到它，说明手表连的是我们；看不到，说明它被云端接走了（OTA 地址不对）。
    logger.info?.(`dsh-xiaozhi: ota ${device.deviceId} from ${ip || 'unknown'} -> ${endpoint.url}`)
    trace('ota.request', { device: device.deviceId, ip: ip || '', url: endpoint.url })
    // No activation block: this server is the operator's own, and the device is
    // onboarded by being pointed at it. Returning `activation` here would put the
    // watch into the cloud console flow, which does not exist on a LAN.
    // 传输方式由这里决定（2026-12-08）：固件看到 `mqtt` 段就用 MQTT，否则才用 `websocket` 段。
    const mqtt = mqttBridge ? mqttDeviceConfig(identity.deviceId) : null
    sendJson(res, 200, {
      ...(mqtt ? { mqtt } : { websocket: { url: endpoint.url, token: config.endpoints.token } }),
      server_time: { timestamp: now, timezone_offset: config.timezoneOffset },
      activation: null,
      // 固件升级通道（2026-11-16）：控制台上传 .bin 后这里给设备绝对下载地址；
      // 没有升级包时版本与设备当前版本一致，固件判断为「已是最新」。
      firmware: firmwarePayload(ensured.device, req),
    })
  }

  /**
   * Compatibility shim: firmware that already holds a challenge (for example
   * after switching it from another server) may still POST here. Activation is
   * not part of this deployment, so the honest answer is "already fine" rather
   * than an error that would strand the device.
   */
  function handleActivate(req, res) {
    sendJson(res, 200, { ok: true, activated: true, message: '本服务不使用激活码，设备可直接连接' })
  }

  async function handleInboundMcpUpgrade(req, socket, head, url) {
    if (!inboundMcp) {
      rejectUpgrade(socket, 503, { error: { code: 'mcp-disabled', message: 'MCP 入站未启用' } })
      return
    }
    const expected = String(config.mcpToken ?? '')
    if (!expected) {
      logger.warn?.('dsh-xiaozhi: rejected /mcp upgrade because mcpToken is empty')
      rejectUpgrade(socket, 503, { error: { code: 'mcp-token-required', message: '未配置 mcpToken' } })
      return
    }
    const token = String(url.searchParams.get('token') ?? '')
    if (token !== expected) {
      logger.warn?.(`dsh-xiaozhi: rejected /mcp upgrade with bad token (${clientIp(req)})`)
      rejectUpgrade(socket, 401, { error: { code: 'mcp-unauthorized', message: 'token 无效' } })
      return
    }
    const agentId = String(url.searchParams.get('agentId') || url.searchParams.get('agent') || 'default').slice(0, 64)
    let connection
    try {
      connection = acceptUpgrade(req, socket, head, { maxPayload: config.maxFrameBytes })
    } catch (error) {
      if (error instanceof UpgradeRejection) rejectUpgrade(socket, error.status, error.body)
      else socket.destroy?.()
      return
    }
    const channel = new InboundMcpChannel({
      send: (text) => connection.sendText(text),
      logger,
    })
    connection.on('message', (payload, isBinary) => {
      if (!isBinary) channel.handleText(payload)
    })
    connection.on('close', () => inboundMcp.remove(agentId))
    logger.info?.(`dsh-xiaozhi: inbound MCP connected agent=${agentId} (${clientIp(req)})`)
    void inboundMcp.add(agentId, channel)
  }

  function handleUpgrade(req, socket, head) {
    void (async () => {
      let url
      try {
        url = new URL(req.url ?? '/', 'http://localhost')
      } catch {
        rejectUpgrade(socket, 400, { error: 'malformed request target' })
        return
      }
      if (url.pathname === '/mcp' || url.pathname === '/mcp/') {
        await handleInboundMcpUpgrade(req, socket, head, url)
        return
      }
      const identity = readIdentity(req, url)
      if (!identity.deviceId) {
        logger.warn?.('dsh-xiaozhi: rejected WebSocket upgrade without Device-Id')
        rejectUpgrade(socket, 400, { error: { code: 'device-id-required', message: 'missing Device-Id' } })
        return
      }
      await ready
      const ip = clientIp(req)
      let device = store.get(identity.deviceId)
      if (!device) {
        if (!config.onboarding.autoProvision) {
          const queued = await pending?.upsert({
            deviceId: identity.deviceId,
            clientId: identity.clientId,
            ip,
            firmwareVersion: readFirmwareVersion(req),
          })
          logger.warn?.(`dsh-xiaozhi: rejected pending device ${identity.deviceId} (${ip})`)
          rejectUpgrade(
            socket,
            queued ? 403 : 503,
            {
              error: {
                code: queued ? 'device-pending' : 'pending-unavailable',
                message: queued ? '设备等待管理员在控制台批准' : '待审核队列不可用',
              },
            },
          )
          return
        }
        const ensured = await store.ensureDevice({
          deviceId: identity.deviceId,
          clientId: identity.clientId,
          ip,
        })
        device = ensured.device
        logger.info?.(`dsh-xiaozhi: device ${device.deviceId} registered on first WebSocket connect`)
      }

      let connection
      try {
        connection = acceptUpgrade(req, socket, head, { maxPayload: config.maxFrameBytes })
      } catch (error) {
        if (error instanceof UpgradeRejection) {
          rejectUpgrade(socket, error.status, error.body)
        } else {
          logger.error?.(`dsh-xiaozhi: websocket handshake failed: ${error.message}`)
          socket.destroy?.()
        }
        return
      }

      const now = clock()
      const session = {
        id: randomUUID(),
        deviceId: identity.deviceId,
        clientId: identity.clientId,
        remoteIp: ip,
        openedAt: now,
        lastSeenAt: now,
        hello: false,
        audioFrames: 0,
        closed: false,
        frameMs: 60,
        evict(reason, code = CLOSE_CODE.replaced) {
          connection.close(code, reason)
        },
      }
      sessions.set(session.id, session)
      hub.register(session)
      void store.recordConnection({ deviceId: session.deviceId, ip }).catch(() => {})

      // Each connection is built from the device's behaviour profile, so a
      // profile edited in the console applies from the device's next connect.
      let voice = null
      const built = config.voice?.enabled ? config.voice.build?.(device) : null
      if (built) {
        voice = new VoiceSession({
          sink: {
            sendJson: (value) => connection.sendJson(value),
            sendBinary: (value) => connection.sendBinary(value),
          },
          adapters: built.adapters,
          config: visionHandler
            ? { ...built.config, vision: { url: visionUrl(req), token: String(config.endpoints?.token ?? '') } }
            : built.config,
          deviceId: built.deviceId || session.deviceId,
          // 与控制台历史对话对齐：hello 下发给设备的 session_id 就是历史里的会话 id。
          sessionId: session.id,
          logger,
          createDecoder: config.voice.createDecoder,
          encodeSpeech: config.voice.encodeSpeech,
          createStreamEncoder: config.voice.createStreamEncoder,
          identifySpeaker: config.voice.identifySpeaker?.(session.deviceId) ?? null,
          onClose: () => {
            if (connection.isOpen) connection.close(CLOSE_CODE.normal, 'exit intent')
          },
        })
        session.voice = voice
        logger.info?.(`dsh-xiaozhi: device ${session.deviceId} voice session ready`)
        try {
          voice.start()
        } catch (error) {
          logger.error?.(`dsh-xiaozhi: voice pipeline failed to start: ${error.message}`)
          voice = null
          session.voice = null
        }
      }

      const helloTimeout = setTimeout(() => {
        if (session.hello || session.closed) return
        logger.warn?.(`dsh-xiaozhi: device ${session.deviceId} never sent hello`)
        connection.close(CLOSE_CODE.protocolError, 'hello timeout')
      }, config.helloTimeoutMs)
      helloTimeout.unref?.()

      const heartbeat = setInterval(() => {
        if (session.closed) return
        const idleFor = clock() - session.lastSeenAt
        if (idleFor > config.idleTimeoutMs) {
          logger.warn?.(`dsh-xiaozhi: device ${session.deviceId} silent for ${idleFor}ms; closing`)
          connection.close(CLOSE_CODE.goingAway, 'heartbeat timeout')
          return
        }
        connection.ping()
      }, config.pingIntervalMs)
      heartbeat.unref?.()

      const finish = (code, reason) => {
        if (session.closed) return
        session.closed = true
        clearTimeout(helloTimeout)
        clearInterval(heartbeat)
        sessions.delete(session.id)
        hub.unregister(session.deviceId, session)
        void session.voice?.close()
        logger.info?.(
          `dsh-xiaozhi: device ${session.deviceId} disconnected (code ${code}${reason ? `, ${reason}` : ''})`,
        )
      }

      connection.on('close', finish)
      connection.on('socket-error', (error) => {
        logger.warn?.(`dsh-xiaozhi: socket error for ${session.deviceId}: ${error.message}`)
      })
      connection.on('message', (data, isBinary) => {
        session.lastSeenAt = clock()
        if (isBinary) {
          session.audioFrames += 1
          session.voice?.handleAudio(data, session.frameMs)
          return
        }
        let message
        try {
          message = JSON.parse(data)
        } catch {
          logger.warn?.(`dsh-xiaozhi: device ${session.deviceId} sent invalid JSON`)
          return
        }
        if (!message || typeof message !== 'object') return
        switch (message.type) {
          case 'hello': {
            session.hello = true
            clearTimeout(helloTimeout)
            session.features = message.features && typeof message.features === 'object' ? message.features : {}
            const audio = sanitizeAudioParams(message.audio_params)
            session.frameMs = audio.frame_duration
            // The reply must announce what *this* server will send, not echo the
            // uplink: the watch otherwise resamples 16k → 24k and reports
            // "resampling may cause distortion" (seen on real hardware).
            const downlink = session.voice?.config
              ? {
                  format: 'opus',
                  sample_rate: session.voice.config.sampleRate.downlink,
                  channels: 1,
                  frame_duration: session.voice.config.frameMs.downlink,
                }
              : audio
            connection.sendJson({
              type: 'hello',
              transport: 'websocket',
              session_id: session.id,
              audio_params: downlink,
            })
            // 官方顺序：先回 hello，再发 MCP initialize / tools/list。
            session.voice?.handleHello?.(session.features)
            logger.info?.(
              `dsh-xiaozhi: device ${session.deviceId} hello v${message.version ?? '?'} ` +
                `(uplink ${audio.format}/${audio.sample_rate}Hz/${audio.frame_duration}ms, ` +
                `downlink ${downlink.format}/${downlink.sample_rate}Hz/${downlink.frame_duration}ms)`,
            )
            return
          }
          case 'mcp':
            session.voice?.handleMcp?.(message.payload)
            return
          case 'iot':
            session.voice?.handleIot?.(message)
            return
          case 'listen':
            session.voice?.handleListen(message)
            return
          case 'abort':
            session.voice?.handleAbort('client abort')
            return
          case 'ping':
            connection.sendJson({ type: 'pong', timestamp: clock() })
            return
          case 'goodbye':
            connection.close(CLOSE_CODE.normal, 'device said goodbye')
            return
          default:
            return
        }
      })
    })().catch((error) => {
      logger.error?.(`dsh-xiaozhi: upgrade handler failed: ${error.message}`)
      try {
        rejectUpgrade(socket, 500, { error: 'internal error' })
      } catch {
        socket.destroy?.()
      }
    })
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname
    const ip = clientIp(req)

    // The gateway can be re-created from the console (token/commands change), so
    // it is resolved per request through the holder rather than captured.
    const gateway = config.gatewayRef?.current
    if (gateway && (await gateway.handle(req, res, url, ip))) return

    if (path === '/healthz') {
      sendJson(res, 200, {
        ok: true,
        version: VERSION,
        uptimeMs: clock() - startedAt,
        devices: store.size,
        connections: hub.size,
        autoProvision: config.onboarding.autoProvision,
        gateway: config.gatewayRef?.current ? config.gatewayRef.current.describe() : { enabled: false },
        voice: Boolean(config.voice?.enabled && config.voice.build),
        mqtt: mqttBridge
          ? { enabled: true, connected: Boolean(mqttClient?.connected), udpPort: udpAudio?.port ?? 0, channels: mqttBridge.channelIds().length }
          : { enabled: false },
      })
      return
    }
    // 拍照识物的照片上传入口（2026-12-08）：固件拿到照片后 POST 到这里，正文就是工具结果。
    if (visionHandler && req.method === 'POST' && path === config.vision.path) {
      await visionHandler(req, res, {
        deviceId: readIdentity(req, url).deviceId,
        readBody: readRawBody,
        sendJson,
      })
      return
    }
    if (req.method === 'GET' || req.method === 'POST' || req.method === 'HEAD') {
      const firmwareMatch = /^\/firmware\/([^/]+)$/.exec(path)
      if (firmwareMatch) {
        serveFirmware(req, res, firmwareMatch[1])
        return
      }
      if (path === '/xiaozhi/ota/' || path === '/xiaozhi/ota') {
        await handleOta(req, res, url)
        return
      }
      if (req.method === 'POST' && (path === '/xiaozhi/ota/activate' || path === '/xiaozhi/ota/activate/')) {
        handleActivate(req, res)
        return
      }
    }
    sendJson(res, 404, { error: { code: 'not-found', message: `no route for ${req.method} ${path}` } })
  }

  const server = createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      logger.error?.(`dsh-xiaozhi: request failed: ${error.stack ?? error.message}`)
      sendJson(res, 500, { error: { code: 'internal', message: 'internal error' } })
    })
  })
  server.on('upgrade', (req, socket, head) => handleUpgrade(req, socket, head))
  server.on('clientError', (error, socket) => {
    logger.warn?.(`dsh-xiaozhi: client error: ${error.message}`)
    try {
      socket.destroy()
    } catch {
      // Already gone.
    }
  })

  return {
    server,
    ready,
    stats: () => ({ devices: store.size, connections: hub.size, uptimeMs: clock() - startedAt }),
    /** 某台设备「能收消息」的对象：通话中的会话优先，其次 MQTT 待机设备；都没有返回 null。 */
    presenceFor(deviceId) {
      return hub.get(deviceId) ?? mqttBridge?.presence(deviceId) ?? null
    },
    mqtt: () => mqttBridge,
    /** 某台设备在 MQTT 传输下的 UDP 音频通道（调试与测试用）。 */
    debugUdpChannel: (deviceId) => mqttBridge?.channelOf(deviceId)?.udp ?? null,
    listen() {
      return new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off('listening', onListening)
          reject(error)
        }
        const onListening = () => {
          server.off('error', onError)
          httpPortRef.current = server.address().port
          resolve()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(config.port, config.host)
      })
    },
    async close() {
      mqttBridge?.close()
      mqttClient?.end()
      udpAudio?.closeAll()
      for (const session of sessions.values()) {
        try {
          session.evict('server shutting down', CLOSE_CODE.goingAway)
        } catch {
          // Best effort during shutdown.
        }
      }
      if (!server.listening) return
      await new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
  }
}
