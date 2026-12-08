/**
 * 语音话题指令（2026-12-08）：整句是指令才识别；换新话题时记下离开的会话，回上一个时恢复。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyTopicCommand, createTopicCommands } from '../src/voice/topic-commands.js'

test('only whole-utterance commands are recognized', () => {
  for (const text of ['换个话题', '新话题', '新开一个话题', '我想开始一个新对话', '聊个新话题', '开始新会话吧']) {
    assert.equal(classifyTopicCommand(text), 'new', text)
  }
  for (const text of ['回到刚才的话题', '上一个话题', '我们回到上一个对话吧', '刚才的话题']) {
    assert.equal(classifyTopicCommand(text), 'back', text)
  }
  // 正常提问、闲聊、带尾随内容的句子都不是指令。
  for (const text of [
    '新话题是什么', '我想聊一个新话题相关的方案', '回到刚才的话题，继续说', '回到刚才说过的方案',
    '打开客厅的灯', '今天天气怎么样', '', ' '.repeat(3),
  ]) {
    assert.equal(classifyTopicCommand(text), null, text)
  }
})

function harness({ current = 'session-a', rotateId = 'session-new' } = {}) {
  const calls = []
  let now = current
  const agent = { id: 'agent-1' }
  const device = { deviceId: 'AA:BB:CC:DD:EE:FF' }
  const voiceSessions = {
    async rotate(agentId) {
      calls.push(['rotate', agentId])
      now = rotateId
      return rotateId
    },
    async bind(agentId, sessionId) {
      calls.push(['bind', agentId, sessionId])
      now = sessionId
    },
  }
  const commands = createTopicCommands({
    voiceSessions,
    currentSessionId: () => now,
  })
  return { commands, agent, device, calls, current: () => now }
}

test('new topic remembers the session it left, back restores it', async () => {
  const { commands, agent, device, calls, current } = harness()
  assert.equal(await commands.handle(device, agent, '今天天气怎么样'), null, '非指令不处理')

  const fresh = await commands.handle(device, agent, '换个话题')
  assert.equal(fresh.kind, 'new')
  assert.equal(current(), 'session-new')

  const back = await commands.handle(device, agent, '回到刚才的话题')
  assert.equal(back.kind, 'back')
  assert.equal(current(), 'session-a', '应回到换话题之前的那条会话')
  assert.deepEqual(calls, [['rotate', 'agent-1'], ['bind', 'agent-1', 'session-a']])
})

test('back without history says so instead of switching', async () => {
  const { commands, agent, device, calls } = harness()
  const back = await commands.handle(device, agent, '上一个话题')
  assert.equal(back.kind, 'back')
  assert.match(back.reply, /没有更早的话题/)
  assert.deepEqual(calls, [], '没有历史时不应改绑定')
})

test('a failure to switch is reported, not thrown', async () => {
  const commands = createTopicCommands({
    voiceSessions: { rotate: async () => { throw new Error('DSH 会话服务未装配') }, bind: async () => {} },
    currentSessionId: () => '',
  })
  const result = await commands.handle({ deviceId: 'X' }, { id: 'a' }, '新话题')
  assert.match(result.reply, /没有成功/)
})

test('wrap answers locally for a command and forwards everything else', async () => {
  const { commands, agent, device } = harness()
  const inner = {
    name: 'session',
    systemPrompt: '',
    async *stream() {
      yield { type: 'text', text: '来自 DSH 的回答' }
    },
  }
  const wrapped = commands.wrap(inner, device, agent)
  const collect = async (iterable) => {
    const out = []
    for await (const item of iterable) out.push(item)
    return out
  }
  assert.deepEqual(await collect(wrapped.stream({ messages: [{ role: 'user', content: '今天天气怎么样' }] })), [
    { type: 'text', text: '来自 DSH 的回答' },
  ])
  assert.deepEqual(await collect(wrapped.stream({ messages: [{ role: 'user', content: '新话题' }] })), [
    { type: 'text', text: '好的，我们聊一个新话题。' },
  ])
})
