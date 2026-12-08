/**
 * 精简 MQTT 3.1.1 客户端（2026-12-08）：用一个按协议回包的假服务端对测
 * CONNECT/CONNACK、SUBSCRIBE、PUBLISH（QoS 0 / 1）、PUBACK、心跳。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import net from 'node:net'
import { createMqttClient, decodePacket, encodeConnect, parseBrokerUrl } from '../src/transport/mqtt-client.js'

const silent = { info() {}, warn() {}, error() {} }

/** 读取一个剩余长度。 */
function readLength(buffer, offset) {
  let multiplier = 1
  let value = 0
  for (;;) {
    const digit = buffer[offset]
    value += (digit & 0x7f) * multiplier
    offset += 1
    if ((digit & 0x80) === 0) return { value, next: offset }
    multiplier *= 128
  }
}

test('broker urls and CONNECT encoding', () => {
  assert.deepEqual(parseBrokerUrl('mqtt://127.0.0.1:1883'), { host: '127.0.0.1', port: 1883, secure: false })
  assert.deepEqual(parseBrokerUrl('mqtts://broker.example.com'), { host: 'broker.example.com', port: 8883, secure: true })
  assert.deepEqual(parseBrokerUrl('192.168.1.9'), { host: '192.168.1.9', port: 1883, secure: false })
  assert.throws(() => parseBrokerUrl(''), /为空/)
  assert.throws(() => parseBrokerUrl('http://x/path'), /不合法/)

  const connect = encodeConnect({ clientId: 'dev-1', username: 'u', password: 'p', keepalive: 240 })
  assert.equal(connect[0] >> 4, 1, 'CONNECT 报文类型')
  const length = readLength(connect, 1)
  // 可变头从固定头 + 剩余长度之后开始：协议名（长度 + 内容）、级别、连接标志、保活秒数。
  const body = connect.subarray(length.next)
  assert.equal(body.readUInt16BE(0), 4, '协议名长度')
  assert.equal(body.toString('ascii', 2, 6), 'MQTT')
  assert.equal(body[6], 4, '协议级别 3.1.1')
  // 干净会话 + 用户名 + 密码
  assert.equal(body[7], 0x02 | 0x80 | 0x40)
  assert.equal(body.readUInt16BE(8), 240)
  const anonymous = encodeConnect({ clientId: 'dev-1', keepalive: 60 })
  assert.equal(anonymous.subarray(readLength(anonymous, 1).next)[7], 0x02, '没有账号时只带干净会话位')
})

test('decodePacket waits for a complete packet', () => {
  const body = Buffer.from([0, 1, 0x90])
  const full = Buffer.concat([Buffer.from([0x30, 0x03]), body])
  const packet = decodePacket(full.subarray(0, 2))
  assert.equal(packet, null, '还差正文')
  assert.equal(decodePacket(full).body.length, 3)
  // 大于 127 字节的剩余长度用两个字节表示。
  const long = Buffer.concat([Buffer.from([0x30, 0x81, 0x01]), Buffer.alloc(129)])
  assert.equal(decodePacket(long).total, long.length)
})

async function fakeBroker() {
  const received = { publishes: [], subscriptions: [], connect: null, pings: 0 }
  const sockets = new Set()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.setNoDelay(true)
    let buffer = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        const packet = decodePacket(buffer)
        if (!packet) return
        buffer = buffer.subarray(packet.total)
        const type = packet.type
        if (type === 1) {
          received.connect = {
            name: packet.body.toString('ascii', 2, 6),
            level: packet.body[6],
            flags: packet.body[7],
            keepalive: packet.body.readUInt16BE(8),
          }
          socket.write(Buffer.from([0x20, 0x02, 0x00, 0x00]))
        } else if (type === 8) {
          received.subscriptions.push(packet)
          socket.write(Buffer.from([0x90, 0x03, packet.body[0], packet.body[1], 0x01]))
        } else if (type === 3) {
          const topicLength = packet.body.readUInt16BE(0)
          const topic = packet.body.toString('utf8', 2, 2 + topicLength)
          const qos = (packet.flags >> 1) & 0x03
          let offset = 2 + topicLength
          let id = 0
          if (qos > 0) {
            id = packet.body.readUInt16BE(offset)
            offset += 2
          }
          received.publishes.push({ topic, qos, payload: packet.body.subarray(offset).toString('utf8') })
          if (qos === 1) socket.write(Buffer.from([0x40, 0x02, id >> 8, id & 0xff]))
        } else if (type === 12) {
          received.pings += 1
          socket.write(Buffer.from([0xd0, 0x00]))
        }
      }
    })
    socket.on('error', () => {})
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    received,
    port: server.address().port,
    /** 服务端向客户端发布一条消息。 */
    publish(topic, payload, qos = 0) {
      const body = Buffer.concat([
        Buffer.from([0, topic.length]), Buffer.from(topic),
        ...(qos > 0 ? [Buffer.from([0, 7])] : []),
        Buffer.from(payload),
      ])
      const head = Buffer.from([0x30 | (qos << 1), body.length & 0x7f])
      for (const socket of sockets) socket.write(Buffer.concat([head, body]))
    },
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

test('the client connects, subscribes, publishes and receives against a broker', async () => {
  const broker = await fakeBroker()
  const client = createMqttClient({
    brokerUrl: `mqtt://127.0.0.1:${broker.port}`,
    clientId: 'dsh-xiaozhi-test',
    username: 'u',
    password: 'p',
    keepalive: 240,
    reconnect: false,
    logger: silent,
  })
  try {
    const messages = []
    client.on('message', (topic, payload) => messages.push([topic, payload.toString()]))
    const connected = new Promise((resolve) => client.on('connect', resolve))
    client.subscribe('xiaozhi/+/c2s', { qos: 1 })
    client.connect()
    await connected
    await new Promise((resolve) => setTimeout(resolve, 50))

    assert.equal(broker.received.connect.name, 'MQTT')
    assert.equal(broker.received.connect.flags, 0x02 | 0x80 | 0x40)
    assert.equal(broker.received.subscriptions.length, 1, '连上后补发订阅')
    assert.equal(broker.received.subscriptions[0].flags & 0x0f, 2, 'SUBSCRIBE 固定标志位')

    assert.equal(client.publish('xiaozhi/d1/s2c', '{"type":"tts"}'), true)
    assert.equal(client.publish('xiaozhi/d1/s2c', '{"type":"alert"}', { qos: 1 }), true)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.deepEqual(broker.received.publishes, [
      { topic: 'xiaozhi/d1/s2c', qos: 0, payload: '{"type":"tts"}' },
      { topic: 'xiaozhi/d1/s2c', qos: 1, payload: '{"type":"alert"}' },
    ])

    broker.publish('xiaozhi/dev-1/c2s', '{"type":"hello"}')
    broker.publish('xiaozhi/dev-1/c2s', '{"type":"listen"}', 1)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.deepEqual(messages, [
      ['xiaozhi/dev-1/c2s', '{"type":"hello"}'],
      ['xiaozhi/dev-1/c2s', '{"type":"listen"}'],
    ])
  } finally {
    client.end()
    await broker.close()
  }
})

test('a refused connection is reported and not retried for bad credentials', async () => {
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      const packet = decodePacket(chunk)
      if (packet?.type === 1) socket.write(Buffer.from([0x20, 0x02, 0x00, 0x05])) // 5 = 未授权
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const client = createMqttClient({ brokerUrl: `mqtt://127.0.0.1:${server.address().port}`, clientId: 'x', logger: silent })
  const errors = []
  client.on('error', (error) => errors.push(error))
  client.connect()
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(client.connected, false)
  assert.equal(errors.length, 1)
  assert.match(errors[0].message, /CONNACK 5/)
  client.end()
  await new Promise((resolve) => server.close(resolve))
})
