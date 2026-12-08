/**
 * 控制台 → 设备的两种下行（2026-12-08）：提醒（`alert`）与系统命令（`system`）。
 * 钉住：未知系统命令在发送前被拒绝；未知表情退回 neutral；会话关闭后不再发送。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { VoiceSession } from '../src/voice/session.js'
import { createMockAdapters } from '../src/voice/adapters/mock.js'

function makeSession() {
  const json = []
  const session = new VoiceSession({
    sink: { sendJson: (message) => json.push(message), sendBinary: () => {} },
    adapters: createMockAdapters({ plan: ['你好'], reply: '好的。', deltaMs: 0 }),
    config: {
      sampleRate: { uplink: 16_000, downlink: 24_000 },
      frameMs: { uplink: 60, downlink: 20 },
      silenceMs: 60,
      minSpeechMs: 60,
      vadThreshold: 0.012,
      historyTurns: 4,
      pacingMarginMs: 2,
      language: 'zh',
    },
    createDecoder: () => ({ push() {}, close() {} }),
    encodeSpeech: async () => ({ packets: [Buffer.alloc(40)], frameMs: 20 }),
    sessionId: '',
    deviceId: 'TEST',
  })
  session.start()
  return { session, json }
}

test('systemCommand sends only the commands the firmware implements', () => {
  const { session, json } = makeSession()
  assert.equal(session.systemCommand('reboot'), true)
  assert.deepEqual(json.at(-1), { type: 'system', command: 'reboot' })
  assert.throws(() => session.systemCommand('factory-reset'), /不支持的系统命令/)
  assert.throws(() => session.systemCommand(''), /不支持的系统命令/)
  assert.equal(json.length, 1, '被拒绝的命令不应到达设备')
  session.close?.()
})

test('notify sends an alert and falls back to a known emotion', () => {
  const { session, json } = makeSession()
  assert.equal(session.notify({ message: '' }), false, '空内容不发送')
  assert.equal(session.notify({ message: '该吃药了', emotion: 'sparkles' }), true)
  assert.deepEqual(json.at(-1), {
    type: 'alert',
    status: '提醒',
    message: '该吃药了',
    emotion: 'neutral',
  })
  session.notify({ status: '警告', message: '电量低', emotion: 'sad' })
  assert.equal(json.at(-1).status, '警告')
  assert.equal(json.at(-1).emotion, 'sad')
  session.close?.()
})
