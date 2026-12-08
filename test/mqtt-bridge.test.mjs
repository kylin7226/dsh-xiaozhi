/**
 * MQTT 控制通道（2026-12-08）：握手、通道生命周期、待机设备的提醒、入网配置。
 * 用假的 MQTT 客户端 / UDP / 语音会话，不连真实服务。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMqttBridge } from '../src/transport/mqtt-bridge.js'

const silent = { info() {}, warn() {}, error() {} }

function fakeClient() {
  const listeners = new Map()
  return {
    published: [],
    subscriptions: [],
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(listener)
    },
    emit(name, ...args) {
      for (const listener of listeners.get(name) ?? []) listener(...args)
    },
    subscribe(topics, options) {
      this.subscriptions.push({ topics, options })
    },
    publish(topic, payload, options) {
      this.published.push({ topic, payload: JSON.parse(payload), options })
      return true
    },
    // 测试里直接投递一条设备消息。
    device(deviceId, message) {
      this.emit('message', `xiaozhi/${encodeURIComponent(deviceId)}/c2s`, Buffer.from(JSON.stringify(message)))
    },
  }
}

function fakeUdp() {
  return {
    port: 8888,
    opened: [],
    sent: [],
    closed: 0,
    open({ onPacket }) {
      const channel = { onPacket }
      this.opened.push(channel)
      return channel
    },
    send(channel, frame) {
      this.sent.push([channel, frame.toString()])
      return true
    },
    close() {
      this.closed += 1
    },
    describe() {
      return { key: 'A'.repeat(32), nonce: '01' + 'B'.repeat(30) }
    },
  }
}

function harness({ autoProvision = false, known = ['dev-1'], clock } = {}) {
  const client = fakeClient()
  const udp = fakeUdp()
  const devices = new Map(known.map((id) => [id, { deviceId: id }]))
  const registered = new Map()
  const voices = []
  let now = 1_000
  const hub = {
    get: (id) => registered.get(id) ?? null,
    register(session) {
      registered.set(session.deviceId, session)
    },
    unregister(deviceId, session) {
      if (registered.get(deviceId) === session) registered.delete(deviceId)
    },
  }
  const store = {
    get: (id) => devices.get(id) ?? null,
    recordConnection: async () => {},
    ensureDevice: async ({ deviceId }) => {
      devices.set(deviceId, { deviceId })
      return { device: devices.get(deviceId) }
    },
  }
  const bridge = createMqttBridge({
    client,
    udp,
    store,
    hub,
    prefix: 'xiaozhi',
    udpHost: '192.168.1.20',
    autoProvision,
    idleTimeoutMs: 1_000,
    pingIntervalMs: 50,
    logger: silent,
    clock: clock ?? (() => now),
    createVoice: ({ deviceId, sessionId, sink }) => {
      const voice = {
        deviceId,
        sessionId,
        calls: [],
        state: 'idle',
        config: { sampleRate: { downlink: 24_000 }, frameMs: { downlink: 20 } },
        handleHello: (features) => voice.calls.push(['hello', features]),
        handleListen: (message) => voice.calls.push(['listen', message.state]),
        handleAudio: (frame, frameMs) => voice.calls.push(['audio', frame.toString(), frameMs]),
        handleMcp: (payload) => voice.calls.push(['mcp', payload]),
        handleAbort: (reason) => voice.calls.push(['abort', reason]),
        close: async () => {
          voice.calls.push(['close'])
        },
        sink,
      }
      voices.push(voice)
      return voice
    },
    helloReply: ({ voice, audio, transport, sessionId, extra }) => ({
      type: 'hello',
      transport,
      session_id: sessionId,
      audio_params: { format: 'opus', sample_rate: voice.config.sampleRate.downlink, channels: 1, frame_duration: voice.config.frameMs.downlink },
      ...extra,
    }),
  })
  return { bridge, client, udp, voices, registered, devices, tick: () => (now += 1_000) }
}

/** 打开通道是异步的（要先查设备名册）：投递消息后等它完成。 */
const settle = () => new Promise((resolve) => setImmediate(resolve))

const down = (client) => client.published.filter((entry) => entry.topic.endsWith('/s2c') && entry.payload.type !== 'ping')

test('hello opens an audio channel and replies with the UDP address, key and nonce', async () => {
  const { client, udp, voices, registered } = harness()
  assert.equal(client.subscriptions[0].topics, 'xiaozhi/+/c2s', '订阅所有设备的上行主题')

  client.device('dev-1', {
    type: 'hello',
    version: 3,
    transport: 'udp',
    features: { mcp: true },
    audio_params: { format: 'opus', sample_rate: 16_000, channels: 1, frame_duration: 60 },
  })
  await settle()
  const hello = down(client).find((entry) => entry.payload.type === 'hello')
  assert.ok(hello, '应回复 hello')
  assert.equal(hello.topic, 'xiaozhi/dev-1/s2c')
  assert.equal(hello.payload.transport, 'udp')
  assert.equal(hello.payload.audio_params.sample_rate, 24_000, '声明的是本服务端下行的采样率')
  assert.deepEqual(hello.payload.udp, {
    server: '192.168.1.20',
    port: 8888,
    key: 'A'.repeat(32),
    nonce: '01' + 'B'.repeat(30),
  })
  assert.equal(hello.options.qos, 1, '握手回复至少送达一次')
  assert.equal(udp.opened.length, 1)
  assert.equal(voices.length, 1)
  assert.deepEqual(voices[0].calls, [['hello', { mcp: true }]], '先回 hello，再初始化设备侧 MCP')
  assert.ok(registered.get('dev-1'), '通道登记进连接表，控制台与播报能找到它')
})

test('control messages and audio flow into the voice session; the sink publishes and sends over UDP', async () => {
  const { client, udp, voices } = harness()
  client.device('dev-1', { type: 'hello', transport: 'udp', audio_params: { frame_duration: 60 } })
  await settle()
  const voice = voices[0]
  client.device('dev-1', { type: 'listen', state: 'start', mode: 'auto' })
  await settle()
  client.device('dev-1', { type: 'mcp', payload: { jsonrpc: '2.0', id: 1, result: {} } })
  await settle()
  client.device('dev-1', { type: 'abort', reason: 'wake_word_detected' })
  await settle()
  udp.opened[0].onPacket(Buffer.from('frame'), 99)
  assert.deepEqual(voice.calls.slice(1), [
    ['listen', 'start'],
    ['mcp', { jsonrpc: '2.0', id: 1, result: {} }],
    ['abort', 'client abort'],
    ['audio', 'frame', 60],
  ])

  voice.sink.sendJson({ type: 'stt', text: '你好' })
  voice.sink.sendBinary(Buffer.from('opus-downlink'))
  const stt = down(client).find((entry) => entry.payload.type === 'stt')
  assert.equal(stt.topic, 'xiaozhi/dev-1/s2c')
  assert.deepEqual(udp.sent, [[udp.opened[0], 'opus-downlink']])
})

test('goodbye from either side closes the channel, and silence closes it with a goodbye', async () => {
  const { client, udp, voices, registered, tick } = harness()
  client.device('dev-1', { type: 'hello', transport: 'udp' })
  await settle()
  client.device('dev-1', { type: 'goodbye' })
  await settle()
  assert.equal(registered.has('dev-1'), false)
  assert.equal(udp.closed, 1)
  assert.deepEqual(voices[0].calls.at(-1), ['close'])
  assert.equal(down(client).filter((entry) => entry.payload.type === 'goodbye').length, 0, '设备说再见时不必再回')

  client.device('dev-1', { type: 'hello', transport: 'udp' })
  await settle()
  tick(); tick()
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(registered.has('dev-1'), false, '长时间没有设备消息，通道应结束')
  assert.equal(down(client).filter((entry) => entry.payload.type === 'goodbye').length, 1, '服务端结束时通知设备')
})

test('a second hello replaces the channel; unknown devices are refused unless auto-provisioned', async () => {
  const strict = harness()
  strict.client.device('stranger', { type: 'hello', transport: 'udp' })
  await settle()
  assert.equal(strict.udp.opened.length, 0, '未登记的设备不打开通道')
  assert.equal(strict.bridge.hasSeen('stranger'), true)

  const open = harness({ autoProvision: true })
  open.client.device('stranger', { type: 'hello', transport: 'udp' })
  await settle()
  assert.equal(open.udp.opened.length, 1)

  open.client.device('stranger', { type: 'hello', transport: 'udp' })
  await settle()
  assert.equal(open.udp.opened.length, 2)
  assert.equal(open.udp.closed, 1, '旧通道被替换')
})

test('the OTA mqtt block carries per-device topics and the endpoint', async () => {
  const { bridge } = harness()
  const config = bridge.deviceConfig('AA:BB:CC:DD:EE:FF', { endpoint: '192.168.1.20:1883', username: 'dev', password: 'secret', keepalive: 240 })
  assert.deepEqual(config, {
    endpoint: '192.168.1.20:1883',
    client_id: 'dsh-xiaozhi-aabbccddeeff',
    username: 'dev',
    password: 'secret',
    keepalive: 240,
    publish_topic: 'xiaozhi/AA%3ABB%3ACC%3ADD%3AEE%3AFF/c2s',
    subscribe_topic: 'xiaozhi/AA%3ABB%3ACC%3ADD%3AEE%3AFF/s2c',
  })
  // 设备 id 从主题里能还原回来。
  const { client, udp } = harness({ known: ['AA:BB:CC:DD:EE:FF'] })
  client.device('AA:BB:CC:DD:EE:FF', { type: 'hello', transport: 'udp' })
  await settle()
  assert.equal(udp.opened.length, 1)
})

test('an idle known device can still receive a notice or a reboot command', async () => {
  const { bridge, client, registered } = harness()
  assert.equal(bridge.presence('unknown'), null)
  const idle = bridge.presence('dev-1')
  assert.equal(idle.state, 'idle')
  assert.equal(idle.voice.notify({ status: '提醒', message: '该吃药了' }), true)
  assert.equal(idle.voice.systemCommand('reboot'), true)
  assert.throws(() => idle.voice.systemCommand('factory-reset'), /不支持的系统命令/)
  const alerts = client.published.filter((entry) => entry.payload.type === 'alert')
  assert.equal(alerts[0].payload.message, '该吃药了')
  assert.equal(alerts[0].options.qos, 1)

  // 设备打开通道后，由通话中的会话负责，待机对象不再返回。
  client.device('dev-1', { type: 'hello', transport: 'udp' })
  await settle()
  assert.equal(bridge.presence('dev-1'), null)
  assert.ok(registered.get('dev-1'))
})
