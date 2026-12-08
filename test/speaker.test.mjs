/**
 * 声纹识别（2026-12-08）：外部服务客户端、说话人 → 智能体的映射、每台设备的路由表。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createVoiceprintClient, pickSpeakerAgent, createSpeakerRouter } from '../src/voice/speaker.js'
import { parseWav16 } from '../src/voice/wav.js'

const silent = { info() {}, warn() {}, error() {} }
const pcm = (ms, rate = 16_000) => Buffer.alloc(rate * 2 * (ms / 1000), 1)

test('the client speaks the voiceprint-api contract', async () => {
  const calls = []
  const client = createVoiceprintClient({
    baseUrl: 'http://127.0.0.1:8005/',
    apiKey: 'k',
    fetchImpl: async (url, init) => {
      const fields = {}
      if (init.body) {
        for (const [key, value] of init.body.entries()) fields[key] = key === 'file' ? Buffer.from(await value.arrayBuffer()) : value
      }
      calls.push({ url, fields, auth: init.headers.Authorization ?? null, method: init.method })
      if (url.endsWith('/identify')) return { ok: true, text: async () => JSON.stringify({ speaker_id: 'dad', score: 0.87 }) }
      return { ok: true, text: async () => JSON.stringify({ success: true }) }
    },
  })
  const result = await client.identify(['dad', 'mom', 'dad'], pcm(1000))
  assert.deepEqual(result, { speakerId: 'dad', score: 0.87 })
  assert.equal(calls[0].url, 'http://127.0.0.1:8005/voiceprint/identify')
  assert.equal(calls[0].fields.speaker_ids, 'dad,mom', '候选去重后逗号拼接')
  assert.equal(calls[0].auth, 'Bearer k')
  const wav = parseWav16(calls[0].fields.file)
  assert.equal(wav.sampleRate, 16_000, '录音以 WAV 上传')
  assert.ok(wav.pcm.length > 0)

  await client.register('kid', pcm(500))
  assert.equal(calls[1].url, 'http://127.0.0.1:8005/voiceprint/register')
  assert.equal(calls[1].fields.speaker_id, 'kid')

  assert.equal(await client.remove('kid'), true)
  assert.equal(calls[2].method, 'DELETE')
  // 没有候选人不发请求；服务说没匹配上返回 null。
  assert.equal(await client.identify([], pcm(1000)), null)
  assert.equal(calls.length, 3)
  assert.throws(() => createVoiceprintClient({ baseUrl: '127.0.0.1:8005' }), /http/)
})

test('pickSpeakerAgent requires a known speaker and the threshold', () => {
  const agents = [{ id: 'a1', speakerId: 'dad' }, { id: 'a2', speakerId: 'mom' }]
  assert.equal(pickSpeakerAgent({ speakerId: 'mom', score: 0.5 }, agents)?.id, 'a2')
  assert.equal(pickSpeakerAgent({ speakerId: 'mom', score: 0.5 }, agents, { threshold: 0.8 }), null)
  assert.equal(pickSpeakerAgent({ speakerId: 'stranger', score: 0.99 }, agents), null)
  assert.equal(pickSpeakerAgent(null, agents), null)
})

function routerHarness({ scores = {}, now = () => 1_000_000 } = {}) {
  const client = {
    async identify(ids) {
      const hit = ids.find((id) => scores[id] !== undefined)
      return hit ? { speakerId: hit, score: scores[hit] } : null
    },
  }
  const speakers = () => [
    { id: 'a-dad', speakerId: 'dad' },
    { id: 'a-mom', speakerId: 'mom' },
  ]
  return createSpeakerRouter({ client, speakers, threshold: 0.7, now, logger: silent })
}

test('a matched speaker routes the device to that agent until it expires', async () => {
  let now = 0
  const router = routerHarness({ scores: { dad: 0.9 }, now: () => now })
  assert.equal(router.agentIdFor('dev'), '')
  assert.equal(await router.identify('dev', pcm(100)), null, '太短的录音不送识别')
  const result = await router.identify('dev', pcm(1000))
  assert.equal(result.agentId, 'a-dad')
  assert.equal(router.agentIdFor('dev'), 'a-dad')
  // 分数不够：保留上一次的结果，不清空。
  await router.identify('dev', pcm(1000))
  assert.equal(router.agentIdFor('dev'), 'a-dad')
  now = 300_001
  assert.equal(router.agentIdFor('dev'), '', '超过 rememberMs 后失效')
  router.forget('dev')
})

test('failures and unknown speakers never change the route', async () => {
  const failing = createSpeakerRouter({
    client: { identify: async () => { throw new Error('voiceprint http 500') } },
    speakers: () => [{ id: 'a1', speakerId: 'dad' }],
    logger: silent,
  })
  assert.equal(await failing.identify('dev', pcm(1000)), null)
  assert.equal(failing.agentIdFor('dev'), '')
  const low = routerHarness({ scores: { stranger: 0.95 } })
  const unknown = createSpeakerRouter({ client: { identify: async () => ({ speakerId: 'stranger', score: 0.95 }) }, speakers: () => [{ id: 'a1', speakerId: 'dad' }], logger: silent })
  assert.equal((await unknown.identify('dev', pcm(1000))).agentId, undefined)
  assert.equal(unknown.agentIdFor('dev'), '')
})

test('the session hands each utterance to the hook and waits briefly before answering', async () => {
  const { VoiceSession } = await import('../src/voice/session.js')
  const { createMockAdapters } = await import('../src/voice/adapters/mock.js')
  const RATE = 16_000
  const tone = (ms) => {
    const samples = Math.floor((RATE * ms) / 1000)
    const buffer = Buffer.alloc(samples * 2)
    for (let index = 0; index < samples; index += 1) buffer.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * index) / RATE) * 12_000), index * 2)
    return buffer
  }
  const json = []
  const seen = []
  let feed = () => {}
  let llmCalls = 0
  const adapters = createMockAdapters({ plan: ['你好'], reply: '好的。', deltaMs: 0 })
  const inner = adapters.llm
  adapters.llm = {
    ...inner,
    async *stream(request) {
      llmCalls += 1
      yield* inner.stream(request)
    },
  }
  const session = new VoiceSession({
    sink: { sendJson: (message) => json.push(message), sendBinary: () => {} },
    adapters,
    config: {
      sampleRate: { uplink: RATE, downlink: 24_000 },
      frameMs: { uplink: 60, downlink: 20 },
      silenceMs: 60,
      minSpeechMs: 60,
      vadThreshold: 0.012,
      historyTurns: 4,
      pacingMarginMs: 2,
      language: 'zh',
      identifySpeakerTimeoutMs: 2_000,
    },
    identifySpeaker: async (pcm) => {
      await new Promise((resolve) => setTimeout(resolve, 40))
      seen.push({ bytes: pcm.length, llmCalls })
    },
    createDecoder: ({ onPcm }) => {
      feed = onPcm
      return { push() {}, close() {} }
    },
    encodeSpeech: async () => ({ packets: [Buffer.alloc(40)], frameMs: 20 }),
    sessionId: '',
    deviceId: 'TEST',
  })
  session.start()
  session.handleListen({ state: 'start' })
  feed(tone(400))
  session.handleListen({ state: 'stop' })
  const waitFor = async (predicate) => {
    for (let i = 0; i < 150; i += 1) {
      if (predicate()) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error('timed out')
  }
  await waitFor(() => json.some((message) => message.type === 'tts' && message.state === 'sentence_start'))
  assert.equal(seen.length, 1, '一句话识别一次')
  assert.ok(seen[0].bytes > 12_000, '送去的是这句话的 PCM')
  assert.equal(seen[0].llmCalls, 0, '识别先于回答完成（钩子返回时还没开始回答）')
  await session.close()
})
