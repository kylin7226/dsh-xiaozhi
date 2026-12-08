/**
 * 精简的 MQTT 3.1.1 客户端（2026-12-08，三档：MQTT + UDP 传输）。
 *
 * 为什么自己写：本插件运行在 DSH 主进程里，目前没有任何运行时依赖；
 * 设备用到的只是「连接 / 订阅 / 发布 / 心跳」这四件事，为此引入一整套 MQTT 库不划算。
 * 这里只实现这三档需要的子集：
 *   - CONNECT / CONNACK（用户名密码，可选 TLS）
 *   - SUBSCRIBE / SUBACK、PUBLISH（QoS 0 与 1）、PUBACK
 *   - PINGREQ / PINGRESP、DISCONNECT
 * 不支持：QoS 2、保留消息的接收语义（会照常收到，但不特殊处理）、遗嘱、$通配符发布。
 *
 * 断线后按退避重连，重连后重新订阅（订阅关系不落盘，所以每次连上都要补发）。
 */

import net from 'node:net'
import tls from 'node:tls'
import { randomBytes } from 'node:crypto'

const PACKET = {
  CONNECT: 1, CONNACK: 2, PUBLISH: 3, PUBACK: 4, PUBREC: 5, PUBREL: 6, PUBCOMP: 7,
  SUBSCRIBE: 8, SUBACK: 9, UNSUBSCRIBE: 10, UNSUBACK: 11, PINGREQ: 12, PINGRESP: 13,
  DISCONNECT: 14,
}

function encodeLength(length) {
  const out = []
  do {
    let digit = length % 128
    length = Math.floor(length / 128)
    if (length > 0) digit |= 0x80
    out.push(digit)
  } while (length > 0)
  return Buffer.from(out)
}

function encodeString(text) {
  const body = Buffer.from(String(text ?? ''), 'utf8')
  const head = Buffer.alloc(2)
  head.writeUInt16BE(body.length, 0)
  return Buffer.concat([head, body])
}

/** 固定头 + 剩余长度。 */
function packet(type, flags, payload = Buffer.alloc(0)) {
  return Buffer.concat([Buffer.from([(type << 4) | (flags & 0x0f)]), encodeLength(payload.length), payload])
}

/** 解析地址：`mqtt://host:1883`、`mqtts://host:8883`、`host:1883`。 */
export function parseBrokerUrl(url) {
  const raw = String(url ?? '').trim()
  if (!raw) throw new Error('mqtt: broker 地址为空')
  const match = /^(?:(mqtt|mqtts|tcp|ssl|tls):\/\/)?([^/?#]+)$/i.exec(raw)
  if (!match) throw new Error(`mqtt: broker 地址不合法「${raw}」`)
  const scheme = (match[1] ?? 'mqtt').toLowerCase()
  const secure = scheme === 'mqtts' || scheme === 'ssl' || scheme === 'tls'
  const authority = match[2]
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(authority)
  const plain = /^([^:]+)(?::(\d+))?$/.exec(authority)
  const parts = bracketed ?? plain
  if (!parts) throw new Error(`mqtt: broker 地址不合法「${raw}」`)
  return {
    host: parts[1],
    port: parts[2] ? Number(parts[2]) : secure ? 8883 : 1883,
    secure,
  }
}

/** CONNECT 可变头 + 载荷（导出给单测）。 */
export function encodeConnect({ clientId, username, password, keepalive, cleanSession = true }) {
  const flags = cleanSession ? 0x02 : 0
  const hasPassword = password !== undefined && password !== null && password !== ''
  const hasUsername = username !== undefined && username !== null && username !== ''
  const connectFlags =
    flags | (hasUsername ? 0x80 : 0) | (hasPassword ? 0x40 : 0)
  const head = Buffer.alloc(10)
  head.writeUInt16BE(4, 0)
  head.write('MQTT', 2, 'ascii')
  head.writeUInt8(4, 6)
  head.writeUInt8(connectFlags, 7)
  head.writeUInt16BE(keepalive, 8)
  return packet(PACKET.CONNECT, 0, Buffer.concat([
    head,
    encodeString(clientId),
    ...(hasUsername ? [encodeString(username)] : []),
    ...(hasPassword ? [encodeString(password)] : []),
  ]))
}

/** 解析一个 MQTT 包；不够一个包时返回 null。 */
export function decodePacket(buffer) {
  if (buffer.length < 2) return null
  let multiplier = 1
  let length = 0
  let offset = 1
  for (;;) {
    if (offset >= buffer.length) return null
    const digit = buffer[offset]
    length += (digit & 0x7f) * multiplier
    offset += 1
    if ((digit & 0x80) === 0) break
    multiplier *= 128
    if (multiplier > 128 * 128 * 128) throw new Error('mqtt: 剩余长度溢出')
  }
  if (buffer.length < offset + length) return null
  const type = buffer[0] >> 4
  const flags = buffer[0] & 0x0f
  const body = buffer.subarray(offset, offset + length)
  return { type, flags, body, total: offset + length }
}

function readString(buffer, offset) {
  if (offset + 2 > buffer.length) throw new Error('mqtt: 字符串长度越界')
  const length = buffer.readUInt16BE(offset)
  const start = offset + 2
  if (start + length > buffer.length) throw new Error('mqtt: 字符串越界')
  return { value: buffer.toString('utf8', start, start + length), next: start + length }
}

/** PUBLISH 可变头：主题 + （QoS 1/2 时）报文标识符。 */
function decodePublish(flags, body) {
  const topic = readString(body, 0)
  const qos = (flags >> 1) & 0x03
  let next = topic.next
  let id = 0
  if (qos > 0) {
    if (next + 2 > body.length) throw new Error('mqtt: PUBLISH 缺少报文标识符')
    id = body.readUInt16BE(next)
    next += 2
  }
  return { topic: topic.value, id, qos, retain: (flags & 0x01) === 1, payload: body.subarray(next) }
}

/**
 * @param {object} options
 * @param {string} options.brokerUrl 例如 `mqtt://127.0.0.1:1883`
 * @param {string} options.clientId
 * @param {string} [options.username]
 * @param {string} [options.password]
 * @param {number} [options.keepalive] 秒
 * @param {boolean} [options.reconnect] 默认 true
 * @param {object} [options.logger]
 */
export function createMqttClient({
  brokerUrl,
  clientId,
  username,
  password,
  keepalive = 60,
  reconnect = true,
  reconnectMinMs = 1_000,
  reconnectMaxMs = 30_000,
  logger = {},
} = {}) {
  const target = parseBrokerUrl(brokerUrl)
  const id = String(clientId ?? '').trim() || `dsh-xiaozhi-${randomBytes(4).toString('hex')}`
  const listeners = new Map()
  let socket = null
  let buffer = Buffer.alloc(0)
  let connected = false
  let ended = false
  let connecting = false
  let nextPacketId = 1
  let reconnectTimer = null
  let pingTimer = null
  let reconnects = 0
  let lastSeenAt = 0
  let attempts = 0
  /** 连上之后要补发的订阅：topic -> qos。 */
  const subscriptions = new Map()

  function emit(name, ...args) {
    for (const listener of listeners.get(name) ?? []) {
      try {
        listener(...args)
      } catch (error) {
        logger.warn?.(`dsh-xiaozhi: mqtt listener failed: ${error?.message ?? error}`)
      }
    }
  }

  function clearTimers() {
    if (pingTimer) clearInterval(pingTimer)
    pingTimer = null
    if (reconnectTimer) clearTimeout(reconnectTimer)
    reconnectTimer = null
  }

  function write(bytes) {
    if (!socket || socket.destroyed || !socket.writable) return false
    socket.write(bytes)
    return true
  }

  function armKeepalive() {
    if (pingTimer) clearInterval(pingTimer)
    // 一半周期发一次心跳；连续两个周期没有任何回应就认为连接已死。
    pingTimer = setInterval(() => {
      if (Date.now() - lastSeenAt > keepalive * 1_500) {
        logger.warn?.('dsh-xiaozhi: mqtt broker silent; dropping connection')
        socket?.destroy()
        return
      }
      write(packet(PACKET.PINGREQ, 0))
    }, Math.max(1_000, keepalive * 500))
    pingTimer.unref?.()
  }

  function nextId() {
    const value = nextPacketId
    nextPacketId = nextPacketId >= 65_535 ? 1 : nextPacketId + 1
    return value
  }

  function handle(message) {
    lastSeenAt = Date.now()
    switch (message.type) {
      case PACKET.CONNACK: {
        if (message.body.length < 2) throw new Error('mqtt: CONNACK 不完整')
        const code = message.body[1]
        if (code !== 0) {
          // 5 = 未授权：凭据问题，重连也没有用，直接停掉。
          if (code === 4 || code === 5) reconnect = false
          throw Object.assign(new Error(`mqtt: 连接被拒绝（CONNACK ${code}）`), { connack: code })
        }
        connected = true
        connecting = false
        lastSeenAt = Date.now()
        armKeepalive()
        logger.info?.(`dsh-xiaozhi: mqtt connected to ${target.host}:${target.port} as ${id}`)
        // 订阅关系不在服务端保留：每次连上都要重新订阅。
        for (const [topic, qos] of subscriptions) {
          const list = [{ topic, qos, id: nextId() }]
          write(buildSubscribe(list))
        }
        emit('connect', { reconnects })
        return
      }
      case PACKET.PUBLISH: {
        const publish = decodePublish(message.flags, message.body)
        if (publish.qos === 1) {
          const head = Buffer.alloc(2)
          head.writeUInt16BE(publish.id, 0)
          write(packet(PACKET.PUBACK, 0, head))
        } else if (publish.qos === 2) {
          // 不支持 QoS 2：回 PUBREC|PUBREL 让对端释放（PUBCOMP 语义）。
          const head = Buffer.alloc(2)
          head.writeUInt16BE(publish.id, 0)
          write(packet(PACKET.PUBCOMP, 0, head))
        }
        emit('message', publish.topic, publish.payload)
        return
      }
      case PACKET.PINGRESP:
      case PACKET.PUBACK:
      case PACKET.PUBCOMP:
      case PACKET.SUBACK:
        return
      case PACKET.SUBSCRIBE:
      case PACKET.UNSUBSCRIBE:
        return
      default:
        return
    }
  }

  function buildSubscribe(list) {
    const head = Buffer.alloc(2)
    head.writeUInt16BE(list[0].id, 0)
    const body = list.map((entry) => Buffer.concat([encodeString(entry.topic), Buffer.from([entry.qos & 0x03])]))
    return packet(PACKET.SUBSCRIBE, 2, Buffer.concat([head, ...body]))
  }

  function onData(chunk) {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
    for (;;) {
      let message
      try {
        message = decodePacket(buffer)
      } catch (error) {
        socket?.destroy()
        emit('error', error)
        return
      }
      if (!message) break
      buffer = buffer.subarray(message.total)
      try {
        handle(message)
      } catch (error) {
        socket?.destroy()
        emit('error', error)
        return
      }
      if (buffer.length === 0) break
    }
  }

  function scheduleReconnect() {
    if (!reconnect || ended) return
    attempts += 1
    reconnects += 1
    const delay = Math.min(reconnectMaxMs, reconnectMinMs * 2 ** Math.min(attempts - 1, 5))
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      open()
    }, delay)
    reconnectTimer.unref?.()
    logger.info?.(`dsh-xiaozhi: mqtt reconnecting in ${delay}ms`)
  }

  function open() {
    if (ended || connecting || connected) return
    connecting = true
    buffer = Buffer.alloc(0)
    const onCreate = (error) => {
      if (error) {
        logger.warn?.(`dsh-xiaozhi: mqtt connect failed: ${error.message}`)
      }
    }
    const options = { host: target.host, port: target.port }
    socket = target.secure ? tls.connect({ ...options, rejectUnauthorized: true }, onCreate) : net.connect(options, onCreate)
    socket.setNoDelay(true)
    socket.on('data', onData)
    socket.on('error', (error) => {
      logger.warn?.(`dsh-xiaozhi: mqtt socket error: ${error.message}`)
      emit('error', error)
    })
    socket.on('close', () => {
      const wasConnected = connected
      connected = false
      connecting = false
      clearTimers()
      socket = null
      if (wasConnected) emit('close')
      scheduleReconnect()
    })
    write(encodeConnect({ clientId: id, username, password, keepalive }))
  }

  return {
    get connected() {
      return connected
    },
    get clientId() {
      return id
    },
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(listener)
      return () => listeners.get(name)?.delete(listener)
    },
    connect() {
      if (connected || connecting) return
      attempts = 0
      if (reconnectTimer) clearTimeout(reconnectTimer)
      reconnectTimer = null
      open()
    },
    subscribe(topics, { qos = 1 } = {}) {
      const list = (Array.isArray(topics) ? topics : [topics]).map((topic) => ({ topic: String(topic), qos }))
      if (list.length === 0) return
      for (const entry of list) subscriptions.set(entry.topic, entry.qos)
      if (connected) write(buildSubscribe(list.map((entry) => ({ ...entry, id: nextId() }))))
    },
    publish(topic, payload, { qos = 0, retain = false } = {}) {
      const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8')
      const head = encodeString(topic)
      const qosValue = qos === 1 ? 1 : 0
      const id = qosValue === 1 ? nextId() : 0
      const idBuffer = qosValue === 1 ? Buffer.from([id >> 8, id & 0xff]) : Buffer.alloc(0)
      return write(packet(PACKET.PUBLISH, (qosValue << 1) | (retain ? 1 : 0), Buffer.concat([head, idBuffer, body])))
    },
    end() {
      ended = true
      reconnect = false
      clearTimers()
      if (connected) write(packet(PACKET.DISCONNECT, 0))
      socket?.destroy()
      socket = null
      connected = false
    },
  }
}
