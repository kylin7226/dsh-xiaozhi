/**
 * OpenAI 兼容合成适配器（2026-12-08）：地址拼接、请求体、语速换算、
 * 增量 WAV 拆包（分块到达 / 立体声 / data 块之后有别的块）、失败路径。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildSpeechRequest,
  createOpenAiTts,
  createWavDemuxer,
  resolveSpeechUrl,
  speedFactor,
} from '../src/voice/adapters/openai-tts.js'
import { resamplePcm16 } from '../src/voice/wav.js'
import { encodeWav16 } from '../src/voice/wav.js'

/** 按块拼一个合法的 16-bit PCM WAV；可附带 data 之后的 LIST 块（部分服务端会追加）。 */
function buildWav({ channels, sampleRate, samples, trailing = false }) {
  const fmt = Buffer.alloc(16)
  fmt.writeUInt16LE(1, 0)
  fmt.writeUInt16LE(channels, 2)
  fmt.writeUInt32LE(sampleRate, 4)
  fmt.writeUInt32LE(sampleRate * channels * 2, 8)
  fmt.writeUInt16LE(channels * 2, 12)
  fmt.writeUInt16LE(16, 14)
  const data = Buffer.alloc(samples.length * 2)
  samples.forEach((value, index) => data.writeInt16LE(value, index * 2))
  const body = Buffer.concat([
    Buffer.from('fmt ', 'ascii'), u32(fmt.length), fmt,
    Buffer.from('data', 'ascii'), u32(data.length), data,
  ])
  const tail = trailing ? Buffer.concat([Buffer.from('LIST', 'ascii'), u32(4), u32(0)]) : Buffer.alloc(0)
  return Buffer.concat([Buffer.from('RIFF', 'ascii'), u32(4 + body.length + tail.length), Buffer.from('WAVE', 'ascii'), body, tail])
}

function u32(value) {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32LE(value, 0)
  return buffer
}

/** 立体声两个帧：[L,R] = [1000,-1000]、[2000,-2000]（取平均都是 0）。 */
const stereo = { channels: 2, sampleRate: 16_000, samples: [1000, -1000, 2000, -2000] }

test('base URL and request body follow the OpenAI audio/speech shape', () => {
  assert.equal(resolveSpeechUrl('http://127.0.0.1:9880/v1'), 'http://127.0.0.1:9880/v1/audio/speech')
  assert.equal(resolveSpeechUrl('http://127.0.0.1:9880/v1/audio/speech/'), 'http://127.0.0.1:9880/v1/audio/speech')
  assert.throws(() => resolveSpeechUrl('127.0.0.1:9880'), /http/)
  assert.deepEqual(buildSpeechRequest({ text: '你好' }), { input: '你好', response_format: 'wav' })
  assert.deepEqual(buildSpeechRequest({ text: '你好', voice: 'v', model: 'm', speed: 1.5 }), {
    input: '你好', response_format: 'wav', voice: 'v', model: 'm', speed: 1.5,
  })
  assert.deepEqual(buildSpeechRequest({ text: '你好', speed: 99 }), { input: '你好', response_format: 'wav', speed: 4 })
})

test('speed accepts numbers, presets and percentages', () => {
  assert.equal(speedFactor(''), 0)
  assert.equal(speedFactor('1.2'), 1.2)
  assert.equal(speedFactor('slow'), 0.8)
  assert.equal(speedFactor('fast'), 1.25)
  assert.equal(speedFactor('+20%'), 1.2)
  assert.equal(speedFactor('abc'), 0)
})

test('the WAV demuxer handles arbitrary chunking and ignores trailing chunks', () => {
  const wav = buildWav({ ...stereo, trailing: true })
  // 按 1 字节一块喂入：最坏的切块方式。
  const demuxer = createWavDemuxer()
  const pcm = []
  for (const byte of wav) pcm.push(...demuxer.push(Buffer.from([byte])))
  const joined = Buffer.concat(pcm)
  assert.equal(demuxer.sampleRate, 16_000)
  assert.equal(demuxer.channels, 2)
  assert.equal(joined.length, 8, '只有 data 块的 8 个字节是音频，LIST 块不算')
  assert.deepEqual([...joined], [...wav.subarray(44, 52)])
  assert.equal(demuxer.drained, true)
})

test('a non-WAV body is rejected instead of being played as noise', () => {
  const demuxer = createWavDemuxer()
  assert.throws(() => demuxer.push(Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00\x00\x00')), /不是 WAV/)
})

function fakeBody(chunks) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

async function collect(adapter, text, options = {}) {
  const out = []
  for await (const chunk of adapter.synthesize(text, options)) out.push(Buffer.from(chunk))
  return Buffer.concat(out)
}

test('the adapter streams PCM, downmixes to mono and resamples to the downlink rate', async () => {
  const wav = buildWav(stereo)
  const calls = []
  const adapter = createOpenAiTts({
    baseUrl: 'http://127.0.0.1:9880/v1',
    voice: 'alice',
    speed: 'fast',
    sampleRate: 16_000,
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization ?? null })
      // 一个字节一块：最坏的切块方式。
      return { ok: true, body: fakeBody([...wav].map((byte) => Buffer.from([byte]))) }
    },
  })
  const pcm = await collect(adapter, '你好')
  assert.equal(calls[0].url, 'http://127.0.0.1:9880/v1/audio/speech')
  assert.equal(calls[0].body.voice, 'alice')
  assert.equal(calls[0].body.speed, 1.25)
  assert.equal(calls[0].body.response_format, 'wav')
  assert.equal(calls[0].auth, null, '没填 Key 就不带 Authorization')
  // 立体声 [1000,-1000] 平均为 0，[2000,-2000] 平均为 0：单声道两个采样都是 0。
  assert.deepEqual([...pcm], [0, 0, 0, 0])
})

test('resampling matches the whole-buffer result and a mono WAV passes through', async () => {
  const samples = Buffer.alloc(32)
  for (let i = 0; i < 16; i += 1) samples.writeInt16LE((i - 8) * 1000, i * 2)
  const wav = encodeWav16(samples, 16_000)
  const adapter = createOpenAiTts({
    baseUrl: 'http://h/v1',
    apiKey: 'k',
    fetchImpl: async (url, init) => ({ ok: true, body: fakeBody([wav.subarray(0, 20), wav.subarray(20, 30), wav.subarray(30)]) }),
  })
  const pcm = await collect(adapter, '你好', { sampleRate: 24_000 })
  assert.equal(pcm.length, resamplePcm16(samples, 16_000, 24_000).length, '长度与整段重采样一致')
  assert.equal(pcm.length, 48)

  const same = createOpenAiTts({
    baseUrl: 'http://h/v1',
    apiKey: 'k',
    fetchImpl: async () => ({ ok: true, body: fakeBody([wav]) }),
  })
  assert.deepEqual(await collect(same, '你好', { sampleRate: 16_000 }), samples)
})

test('HTTP errors, non-audio bodies and missing base URL fail explicitly', async () => {
  const failing = createOpenAiTts({ baseUrl: 'http://h/v1', fetchImpl: async () => ({ ok: false, status: 401, text: async () => 'bad key' }) })
  await assert.rejects(() => collect(failing, '你好'), /http 401.*API Key/)
  const html = createOpenAiTts({ baseUrl: 'http://h/v1', fetchImpl: async () => ({ ok: true, body: fakeBody([Buffer.from('<html>oops</html>')]) }) })
  await assert.rejects(() => collect(html, '你好'), /不是 WAV/)
  assert.throws(() => createOpenAiTts({ baseUrl: '' }), /http/)
})

test('buildTtsAdapter wires openai-tts and validates the base URL', async () => {
  const { buildTtsAdapter } = await import('../src/voice/adapters/index.js')
  assert.throws(() => buildTtsAdapter({ provider: 'openai-tts' }), /baseUrl/)
  const adapter = buildTtsAdapter({ provider: 'openai-tts', baseUrl: 'http://h/v1', voice: 'my-voice', speed: '1.1' })
  assert.equal(adapter.name, 'openai-tts')
})
