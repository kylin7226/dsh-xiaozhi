/**
 * 语音审批的契约测试。
 *
 * 两条底线：
 *   - 只有明确说「允许/拒绝」才回答；含糊或超时必须交回桌面，不能擅自放行；
 *   - 桥在语音不接/失败时必须调用 next()，不能把审批吞掉。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyApprovalAnswer, describeToolCall, isSensitiveTool } from '../src/voice/approval-speech.js'
import { createSessionBridge } from '../src/host-session.js'

const silent = { info() {}, warn() {}, error() {} }

test('审批意图：先判拒绝，允许必须是整句的许可用语', () => {
  assert.equal(classifyApprovalAnswer('允许'), 'allowed-once')
  assert.equal(classifyApprovalAnswer('请允许吧。'), 'allowed-once')
  assert.equal(classifyApprovalAnswer('可以，没问题'), 'allowed-once')
  assert.equal(classifyApprovalAnswer('好的'), 'allowed-once')
  assert.equal(classifyApprovalAnswer('行'), 'allowed-once')
  assert.equal(classifyApprovalAnswer('不要'), 'rejected')
  assert.equal(classifyApprovalAnswer('不行'), 'rejected')
  assert.equal(classifyApprovalAnswer('不对'), 'rejected')
  assert.equal(classifyApprovalAnswer('不好'), 'rejected')
  assert.equal(classifyApprovalAnswer('取消吧'), 'rejected')
  assert.equal(classifyApprovalAnswer('不允许'), 'rejected')
  assert.equal(classifyApprovalAnswer('no'), 'rejected')
  assert.equal(classifyApprovalAnswer('今天天气不错'), '')
  assert.equal(classifyApprovalAnswer(''), '')
})

test('随口的应答不再是批准：子串命中、带尾随内容、英文单词里的 ok 都不算', () => {
  // 2026-12-08 之前这些都会放行一次工具调用。
  for (const text of ['好的，等一下', '行，让我想想', 'token 失败了', 'smoke test', 'broken', '嗯', '对', '允许吗？', '可以吗', '我不知道']) {
    assert.equal(classifyApprovalAnswer(text), '', text)
  }
})

test('敏感操作只认明确的许可用语', () => {
  for (const text of ['好的', '好', '行', '可以', '没问题', 'ok', 'okay']) {
    assert.equal(classifyApprovalAnswer(text, { strict: true }), '', text)
  }
  for (const text of ['允许', '同意', '批准', '确认', '执行吧', '请允许', 'yes', 'go ahead']) {
    assert.equal(classifyApprovalAnswer(text, { strict: true }), 'allowed-once', text)
  }
  assert.equal(classifyApprovalAnswer('不要', { strict: true }), 'rejected')
})

test('敏感操作判定与工具调用的播报', () => {
  assert.equal(isSensitiveTool('bash', '{"command":"ls"}'), true, '执行命令一律算敏感')
  assert.equal(isSensitiveTool('write', '{"path":"a.txt"}'), false)
  assert.equal(isSensitiveTool('web_fetch', '{"url":"https://x"}'), false)
  assert.equal(isSensitiveTool('read', '{"path":"a","command":"sudo rm -rf /"}'), true, '参数里带高危片段')
  assert.equal(isSensitiveTool('delete_file', '{}'), true, '删除类工具')

  assert.equal(describeToolCall('bash', '{"command":"ls -la /tmp"}'), '运行命令：ls -la /tmp')
  assert.equal(describeToolCall('write', '{"path":"/a/b.txt"}'), '修改文件：/a/b.txt')
  assert.equal(describeToolCall('read', '{"path":"/a"}'), '访问文件：/a')
  assert.equal(describeToolCall('web_fetch', '{"url":"https://x.io"}'), '访问网址：https://x.io')
  assert.equal(describeToolCall('foo', '{"a":1,"b":"x"}'), '调用工具 foo：a=1，b=x')
  assert.equal(describeToolCall('bar', 'not json'), '调用工具 bar')
  // 很长的命令截断，不把整屏内容念上几分钟。
  const long = 'x'.repeat(300)
  assert.ok(describeToolCall('bash', JSON.stringify({ command: long })).length < 120)
})

test('桥把审批交给语音应答器；不接/失败/含糊时 next() 交回桌面', async () => {
  const handlers = new Map()
  const bridge = createSessionBridge({
    sessionController: { prompt() {} },
    on: (name, listener) => {
      const list = handlers.get(name) ?? []
      list.push(listener)
      handlers.set(name, list)
      return () => {}
    },
    logger: silent,
  })
  const approval = handlers.get('approval/request')[0]
  assert.equal(typeof approval, 'function')

  bridge.setApprovalAnswerer(async () => 'allowed-once')
  assert.equal(
    await approval({ agent: { session: { id: 'session-a' } } }, async () => 'unavailable'),
    'allowed-once',
  )

  bridge.setApprovalAnswerer(async () => null)
  let delegated = 0
  assert.equal(
    await approval({ agent: { session: { id: 'session-a' } } }, async () => {
      delegated += 1
      return 'unavailable'
    }),
    'unavailable',
  )
  assert.equal(delegated, 1)

  bridge.setApprovalAnswerer(async () => {
    throw new Error('boom')
  })
  delegated = 0
  assert.equal(
    await approval({}, async () => {
      delegated += 1
      return 'cancelled'
    }),
    'cancelled',
  )
  assert.equal(delegated, 1)

  bridge.setApprovalAnswerer(null)
  delegated = 0
  assert.equal(
    await approval({}, async () => {
      delegated += 1
      return 'rejected'
    }),
    'rejected',
  )
  assert.equal(delegated, 1)

  bridge.dispose()
})
