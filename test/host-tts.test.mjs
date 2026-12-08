/**
 * host TTS 适配器（复用宿主 `textToSpeech` 服务，DSH ≥0.2.3）的测试。
 *
 * 钉住四件事：
 *   1. 服务缺失在**构建期**显式失败（不是等设备说完第一句话才静音）；
 *   2. 采样率归一与 s16le 奇数字节对齐（audio.cpp 输出率随模型变化，下行固定 24k）；
 *   3. 空音色 = 跟随 DSH 默认；指定音色透传给 resolve，坏音色显式失败；
 *   4. 打断/超时透传 abort；主用 host 构建失败时 failover 链照常降级到备用。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHostTts, hostTtsVoices } from '../src/voice/adapters/host-tts.js'
import { hostTtsIssue } from '../src/voice/host-provider.js'
import { buildTtsAdapter, createVoiceAdapters } from '../src/voice/adapters/index.js'
import { resamplePcm16 } from '../src/voice/wav.js'

const silent = { info() {}, warn() {}, error() {} }

/** 假宿主服务：契约与 Host Service inspect 的 textToSpeech 一致。 */
function fakeService({ voices = ['Vivian', 'stella'], sampleRate = 24_000, chunks = null, stall = false } = {}) {
  const provider = {
    info: {
      id: 'audio-cpp',
      name: 'audio.cpp',
      location: 'host-local',
      audio: { encoding: 'pcm-s16le', sampleRate },
      maxCharacters: 500,
      voices,
    },
    availability: { phase: 'ready' },
    voice: voices[0] ?? '',
  }
  // snapshot() 的 providers 是 SynthesisProviderView：info 的字段**平铺在顶层**。
  const view = { ...provider.info, availability: provider.availability, voice: provider.voice }
  const calls = { resolve: [], synthesize: 0 }
  return {
    calls,
    snapshot: () => ({ providers: [{ ...view }], selected: provider.info.id }),
    resolve(request) {
      calls.resolve.push(request)
      if (request.voice && !voices.includes(request.voice)) throw new Error(`unknown voice "${request.voice}"`)
      return { text: request.text, voice: request.voice ?? provider.voice, provider }
    },
    async *synthesize(spec, signal) {
      calls.synthesize += 1
      if (stall) {
        await new Promise((_, reject) => {
          if (signal.aborted) return reject(new Error('aborted'))
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      for (const chunk of chunks ?? [Buffer.from([1, 0, 2, 0]), Buffer.from([3, 0, 4, 0])]) {
        if (signal?.aborted) throw new Error('aborted')
        yield chunk
      }
    },
  }
}

async function collect(adapter, text, options = {}) {
  const out = []
  for await (const chunk of adapter.synthesize(text, options)) out.push(Buffer.from(chunk))
  return Buffer.concat(out)
}

test('missing textToSpeech service fails at build time, not at first synthesis', () => {
  assert.throws(() => createHostTts({}), /textToSpeech/)
  assert.throws(() => buildTtsAdapter({ provider: 'host' }), /textToSpeech/)
})

test('same sample rate passes chunks through untouched', async () => {
  const chunks = [Buffer.from([1, 0, 2, 0]), Buffer.from([3, 0, 4, 0])]
  const service = fakeService({ sampleRate: 24_000, chunks })
  const adapter = createHostTts({ textToSpeech: service })
  const pcm = await collect(adapter, '你好', { sampleRate: 24_000 })
  assert.deepEqual(pcm, Buffer.concat(chunks))
})

test('provider rate is resampled to the requested downlink rate', async () => {
  const input = Buffer.alloc(16) // 8 samples @16k
  for (let i = 0; i < 8; i += 1) input.writeInt16LE((i - 4) * 1000, i * 2)
  const service = fakeService({ sampleRate: 16_000, chunks: [input] })
  const adapter = createHostTts({ textToSpeech: service })
  const pcm = await collect(adapter, '你好', { sampleRate: 24_000 })
  assert.deepEqual(pcm, resamplePcm16(input, 16_000, 24_000))
  assert.equal(pcm.length, 24) // 8 samples × 1.5 = 12 samples × 2 bytes
})

test('odd-byte chunk boundaries are carried, never dropped or misaligned', async () => {
  // 3 + 3 字节：每块都落在半个采样上；拼接后必须与整段重采样一致。
  const a = Buffer.from([1, 0, 2])
  const b = Buffer.from([0, 3, 0])
  const service = fakeService({ sampleRate: 24_000, chunks: [a, b] })
  const adapter = createHostTts({ textToSpeech: service })
  const pcm = await collect(adapter, '你好', { sampleRate: 24_000 })
  assert.deepEqual(pcm, Buffer.concat([a, b]))

  // 重采样路径：逐块线性插值在块边界与整段插值有 ±1 采样的相位差（听感无影响），
  // 这里用能整除的块钉住「不丢字节、输出 s16le 对齐、总量正确」。
  const c = Buffer.from([1, 0, 2, 0])
  const d = Buffer.from([3, 0, 4, 0])
  const resampled = await collect(
    createHostTts({ textToSpeech: fakeService({ sampleRate: 16_000, chunks: [c, d] }) }),
    '你好',
    { sampleRate: 24_000 },
  )
  assert.equal(resampled.length % 2, 0)
  assert.equal(resampled.length, resamplePcm16(Buffer.concat([c, d]), 16_000, 24_000).length)
  // 奇数字节 + 重采样：不炸、输出对齐、非空。
  const odd = await collect(
    createHostTts({ textToSpeech: fakeService({ sampleRate: 16_000, chunks: [a, b] }) }),
    '你好',
    { sampleRate: 24_000 },
  )
  assert.equal(odd.length % 2, 0)
  assert.ok(odd.length > 0)
})

test('empty voice follows the DSH default; a named voice is passed to resolve', async () => {
  const service = fakeService()
  const adapter = createHostTts({ textToSpeech: service })
  await collect(adapter, '你好')
  assert.equal(Object.hasOwn(service.calls.resolve[0], 'voice'), false, '空音色不该下发 voice，交给 resolve 用 DSH 默认')

  const named = createHostTts({ textToSpeech: service, voice: 'stella' })
  await collect(named, '你好')
  assert.equal(service.calls.resolve[1].voice, 'stella')
})

test('a voice the provider does not offer fails explicitly', async () => {
  const adapter = createHostTts({ textToSpeech: fakeService(), voice: 'not-a-voice' })
  await assert.rejects(() => collect(adapter, '你好'), /unknown voice/)
})

test('external abort and timeout both cancel the host call', async () => {
  const service = fakeService({ stall: true })
  const adapter = createHostTts({ textToSpeech: service, timeoutMs: 60_000 })
  const controller = new AbortController()
  const pending = collect(adapter, '你好', { signal: controller.signal })
  controller.abort()
  await assert.rejects(() => pending, /aborted/)

  const timed = createHostTts({ textToSpeech: fakeService({ stall: true }), timeoutMs: 30 })
  await assert.rejects(() => collect(timed, '你好'), /aborted/)
})

test('timeout is a first-chunk budget, not a whole-sentence budget', async () => {
  // 首块立即到达（在 30ms 首包预算内），之后每块间隔 80ms：
  // 总时长远超首包预算，但每块都在空闲预算（1s）内到达，不应被掐断。
  const service = fakeService({
    chunks: [Buffer.from([1, 0]), Buffer.from([2, 0]), Buffer.from([3, 0])],
  })
  service.synthesize = async function* (spec, signal) {
    for (const [index, chunk] of [Buffer.from([1, 0]), Buffer.from([2, 0]), Buffer.from([3, 0])].entries()) {
      if (index > 0) {
        await new Promise((resolve) => setTimeout(resolve, 80))
      }
      if (signal.aborted) throw new Error('aborted')
      yield chunk
    }
  }
  const adapter = createHostTts({ textToSpeech: service, timeoutMs: 30, idleTimeoutMs: 1_000 })
  const pcm = await collect(adapter, '你好')
  assert.deepEqual(pcm, Buffer.from([1, 0, 2, 0, 3, 0]), '长句不应被首包预算掐断')
})

test('a stall between chunks is cut by the idle timeout', async () => {
  const service = fakeService()
  service.synthesize = async function* (spec, signal) {
    yield Buffer.from([1, 0])
    await new Promise((_, reject) => {
      if (signal.aborted) return reject(new Error('aborted'))
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  }
  const adapter = createHostTts({ textToSpeech: service, timeoutMs: 5_000, idleTimeoutMs: 30 })
  await assert.rejects(() => collect(adapter, '你好'), /aborted/)
})

test('failover: a candidate that returns no audio is skipped for the next one', async () => {
  const quiet = { name: 'quiet', async *synthesize() {} }
  const speaking = { name: 'speaking', async *synthesize() { yield Buffer.from([7, 0]) } }
  const { createFailoverTts } = await import('../src/voice/adapters/failover.js')
  const chained = createFailoverTts([quiet, speaking], { labels: ['quiet', 'speaking'], logger: silent })
  const out = []
  for await (const chunk of chained.synthesize('你好')) out.push(...chunk)
  assert.deepEqual(out, [7, 0], '空输出不算成功，应换到下一家')

  // 只有一家且为空：正常返回（会话层记 tts.empty），不抛错。
  const alone = createFailoverTts([quiet], { labels: ['quiet'], logger: silent })
  const none = []
  for await (const chunk of alone.synthesize('你好')) none.push(...chunk)
  assert.deepEqual(none, [])
})

test('hostTtsVoices reads the live roster and dedupes across providers', () => {
  const service = fakeService({ voices: ['Vivian', 'stella'] })
  const base = service.snapshot()
  service.snapshot = () => ({
    providers: [...base.providers, { ...base.providers[0], id: 'other', voices: ['stella', 'tide'] }],
    selected: 'audio-cpp',
  })
  assert.deepEqual(hostTtsVoices(service), [
    { value: 'Vivian', label: 'Vivian' },
    { value: 'stella', label: 'stella' },
    { value: 'tide', label: 'tide' },
  ])
  assert.deepEqual(hostTtsVoices(undefined), [])
})

test('hostTtsIssue: ready service passes; missing service or empty roster is rejected', () => {
  assert.equal(hostTtsIssue(fakeService()), null)
  assert.match(hostTtsIssue(undefined), /textToSpeech/)
  const empty = fakeService()
  empty.snapshot = () => ({ providers: [], selected: '' })
  assert.match(hostTtsIssue(empty), /没有已注册的合成提供方/)
})

test('failover: a host primary without the service falls back to the configured backup', () => {
  const voice = {
    llm: { provider: 'mock' },
    asr: { provider: 'mock' },
    tts: { provider: 'host', backups: [{ provider: 'baizhi', apiKey: 'bz-key' }] },
  }
  const degraded = createVoiceAdapters(voice, { logger: silent })
  assert.equal(degraded.tts.name, 'baizhi', '主用 host 构建失败应降级到备用，而不是打死整条链路')

  // 服务就绪且只有一家主用时不包 failover，直接是 host 适配器。
  const healthy = createVoiceAdapters(
    { ...voice, tts: { provider: 'host' } },
    { logger: silent, textToSpeech: fakeService() },
  )
  assert.equal(healthy.tts.name, 'host')
  // 主用 + 备用都在时是 failover 包装（候选链首位是 host）。
  const chained = createVoiceAdapters(voice, { logger: silent, textToSpeech: fakeService() })
  assert.equal(chained.tts.name, 'failover')
})
