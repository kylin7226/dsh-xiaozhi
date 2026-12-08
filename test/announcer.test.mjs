/**
 * 主动播报（2026-12-08）：不是语音发起的一轮结束时，向该 Bot 的在线且空闲的设备念结果。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAnnouncer } from '../src/voice/announcer.js'
import { createSessionBridge } from '../src/host-session.js'

const silent = { info() {}, warn() {}, error() {} }
const textEvent = (turn, text) => ({ type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } } })
const toolEvent = (turn) => ({ type: 'assistant/message', data: { turn, message: { content: [{ type: 'tool-call', name: 'bash' }] } } })
const endEvent = (turn, kind = 'completed') => ({ type: 'turn/end', data: { turn, reason: { kind } } })

function harness(overrides = {}) {
  const spoken = []
  const idle = new Set(['dev-1'])
  const announcer = createAnnouncer({
    mode: 'summary',
    summarize: async () => '',
    devicesForSession: () => [{ deviceId: 'dev-1' }],
    agentNameOf: () => '小管家',
    isVoiceTurn: () => false,
    speak: async (deviceId, text) => {
      spoken.push([deviceId, text])
    },
    isIdle: (deviceId) => idle.has(deviceId),
    clock: () => 1_000_000,
    logger: silent,
    ...overrides,
  })
  return { announcer, spoken, idle }
}

test('a non-voice turn ending announces the final answer to the online idle device', async () => {
  const { announcer, spoken } = harness()
  announcer.observe('session-a', toolEvent(3))
  announcer.observe('session-a', textEvent(3, '提醒：该吃药了。'))
  announcer.observe('session-a', endEvent(3))
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(spoken.length, 1)
  assert.equal(spoken[0][0], 'dev-1')
  assert.match(spoken[0][1], /^小管家有新消息：提醒：该吃药了。$/)
})

test('voice-initiated turns, cancelled turns, busy devices and other sessions do not announce', async () => {
  const voice = harness({ isVoiceTurn: () => true })
  voice.announcer.observe('s', textEvent(1, 'x'))
  voice.announcer.observe('s', endEvent(1))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(voice.spoken, [])

  const cancelled = harness()
  cancelled.announcer.observe('s', textEvent(1, 'x'))
  cancelled.announcer.observe('s', endEvent(1, 'aborted'))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(cancelled.spoken, [])

  const busy = harness()
  busy.idle.clear()
  busy.announcer.observe('s', textEvent(1, 'x'))
  busy.announcer.observe('s', endEvent(1))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(busy.spoken, [], '设备正在说话时不打断它')
})

test('summary mode uses the summarizer and falls back to clipped text; notice mode reads no content', async () => {
  const summarized = harness({ summarize: async () => '该吃药了。' })
  summarized.announcer.observe('s', textEvent(1, 'x'.repeat(500)))
  summarized.announcer.observe('s', endEvent(1))
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(summarized.spoken[0][1], '小管家有新消息：该吃药了。')

  const notice = harness({ mode: 'notice' })
  notice.announcer.observe('s', textEvent(1, '机密内容'))
  notice.announcer.observe('s', endEvent(1))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(notice.spoken[0][1], '小管家有新消息，请到电脑上查看。')

  const off = harness({ mode: 'off' })
  off.announcer.observe('s', textEvent(1, 'x'))
  off.announcer.observe('s', endEvent(1))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(off.spoken, [])
})

test('cooldown limits one device to one announcement per window', async () => {
  let now = 0
  const { announcer, spoken } = harness({ clock: () => now, cooldownMs: 10_000 })
  announcer.observe('s', textEvent(1, '一'))
  announcer.observe('s', endEvent(1))
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  now = 1_000
  announcer.observe('s', textEvent(2, '二'))
  announcer.observe('s', endEvent(2))
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(spoken.length, 1, '冷却期内不重复播报')
  now = 20_000
  announcer.observe('s', textEvent(3, '三'))
  announcer.observe('s', endEvent(3))
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(spoken.length, 2)
})

test('the bridge records the prompt origin and hands it to the next turn end', async () => {
  const handlers = new Map()
  const prompts = []
  const bridge = createSessionBridge({
    sessionController: { prompt: async (request) => prompts.push(request) },
    on: (name, listener) => handlers.set(name, listener),
    logger: silent,
  })
  await bridge.prompt({ sessionId: 'session-a', text: '你好', requestId: 'r1', origin: 'voice' })
  assert.equal(bridge.takePromptOrigin('session-a'), 'voice')
  assert.equal(bridge.takePromptOrigin('session-a'), '', '取过一次就清空')

  const events = []
  bridge.setEventWatcher((sessionId, event) => events.push([sessionId, event.type]))
  handlers.get('session/event')({ id: 'session-a' }, { type: 'turn/end', data: {} })
  assert.deepEqual(events, [['session-a', 'turn/end']])
  bridge.dispose()
})
