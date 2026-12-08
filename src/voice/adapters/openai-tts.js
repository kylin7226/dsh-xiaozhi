/**
 * OpenAI 兼容的语音合成（`POST {baseUrl}/audio/speech`，2026-12-08）。
 *
 * 用途：接入自建的 GPT-SoVITS / CosyVoice / Kokoro / Fish-Speech 等服务——它们大多
 * 提供「OpenAI 兼容」的 `/v1/audio/speech`：请求体 `{ model?, input, voice?,
 * response_format, speed? }`，响应是一段音频。
 *
 * 约定与取舍：
 *   - 固定请求 `response_format: "wav"`：WAV 头里有真实采样率与声道数，服务端换模型、
 *     换采样率时这里不用跟着改；其它格式（mp3/opus）要靠 ffmpeg 解码，先不支持。
 *   - **流式解析 WAV**：读到 `fmt ` 与 `data` 两个块头就开始往下游吐 PCM，不等整段下载完，
 *     这样边合成边传输的服务端也能尽早出首包。`data` 块之后的内容（有的服务端会追加
 *     LIST 等块）直接丢弃。
 *   - 采样率与下行不一致时用 wav.js 的线性插值重采样（逐块边界有 ±1 采样相位差，听感无影响）。
   *   - 立体声按左右取平均降成单声道。
 *   - `apiKey` 可不填（自建服务常常不鉴权）；填了就带 `Authorization: Bearer`。
 *   - `speed` 只在明确配置时下发（0.25–4.0），与其它厂商「不填就不发」的约定一致。
 */

import { resamplePcm16 } from '../wav.js'
import { trace } from '../trace.js'

export const OPENAI_TTS_DEFAULTS = {
  path: '/audio/speech',
  timeoutMs: 60_000,
  format: 'wav',
  maxChars: 500,
}

/** 把 Base URL 拼成请求地址：用户填 `http://host:9880/v1` 或带完整路径都可以。 */
export function resolveSpeechUrl(baseUrl) {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(base)) throw new Error('openai tts: baseUrl 必须以 http:// 或 https:// 开头')
  return /\/audio\/speech$/i.test(base) ? base : `${base}${OPENAI_TTS_DEFAULTS.path}`
}

/** 请求体（导出给单测）。 */
export function buildSpeechRequest({ text, voice = '', model = '', speed } = {}) {
  const body = { input: String(text ?? ''), response_format: OPENAI_TTS_DEFAULTS.format }
  if (voice) body.voice = voice
  if (model) body.model = model
  const value = Number(speed)
  if (Number.isFinite(value) && value > 0) body.speed = Math.min(4, Math.max(0.25, value))
  return body
}

/** `slow` / `fast` / `+20%` 这类语速预设换算成倍率；数字直接用；认不出返回 0（不下发）。 */
export function speedFactor(speed) {
  const raw = String(speed ?? '').trim().toLowerCase()
  if (!raw) return 0
  if (raw === 'slow') return 0.8
  if (raw === 'fast') return 1.25
  const percent = /^([+-]?\d+(?:\.\d+)?)%$/.exec(raw)
  if (percent) return Math.min(4, Math.max(0.25, 1 + Number(percent[1]) / 100))
  const number = Number(raw)
  return Number.isFinite(number) && number > 0 ? number : 0
}

/**
 * 增量 WAV（RIFF）拆包器：喂入任意大小的字节块，吐出 16-bit PCM 块。
 * 头部没读全时返回空数组；不是 RIFF 时抛错（不把别的格式当成 PCM 念出来）。
 */
export function createWavDemuxer() {
  let buffer = Buffer.alloc(0)
  let ready = false
  let sampleRate = 0
  let channels = 0
  let dataRemaining = Number.POSITIVE_INFINITY

  function parseHeader() {
    if (buffer.length < 12) return false
    if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error('openai tts: 服务端返回的不是 WAV（请让服务端输出 wav 格式）')
    }
    let offset = 12
    let fmt = null
    let dataOffset = -1
    let dataSize = Number.POSITIVE_INFINITY
    while (offset + 8 <= buffer.length) {
      const id = buffer.toString('ascii', offset, offset + 4)
      const size = buffer.readUInt32LE(offset + 4)
      if (id === 'fmt ') {
        if (offset + 8 + 16 > buffer.length) return false
        fmt = {
          format: buffer.readUInt16LE(offset + 8),
          channels: buffer.readUInt16LE(offset + 10),
          sampleRate: buffer.readUInt32LE(offset + 12),
          bitsPerSample: buffer.readUInt16LE(offset + 22),
        }
      } else if (id === 'data') {
        dataOffset = offset + 8
        dataSize = size > 0 && size < 0xffffffff ? size : Number.POSITIVE_INFINITY
        break
      }
      // 块按 2 字节对齐。
      offset += 8 + size + (size % 2)
      if (offset > 1_048_576) throw new Error('openai tts: WAV 头部过大，无法解析')
    }
    if (!fmt || dataOffset < 0) return false
    if (fmt.format !== 1 || fmt.bitsPerSample !== 16) {
      throw new Error(`openai tts: 只支持 16-bit PCM WAV（收到 format=${fmt.format} bits=${fmt.bitsPerSample}）`)
    }
    ;({ sampleRate, channels } = fmt)
    dataRemaining = dataSize
    ready = true
    buffer = buffer.subarray(dataOffset)
    return true
  }

  return {
    get sampleRate() {
      return sampleRate
    },
    get channels() {
      return channels
    },
    /** @returns {Buffer[]} 目前可用的 PCM 块（已去掉 data 块之外的字节） */
    push(chunk) {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
      if (!ready && !parseHeader()) return []
      const usableLength = Math.min(buffer.length, dataRemaining)
      const usable = buffer.subarray(0, usableLength)
      buffer = buffer.subarray(usableLength)
      dataRemaining -= usableLength
      return [Buffer.from(usable)]
    },
    /** data 块是否已经读完（之后的内容不属于音频）。 */
    get drained() {
      return ready && dataRemaining === 0
    },
  }
}

/** 立体声（或多声道）取平均降成单声道 16-bit。 */
function downmix(pcm, channels) {
  if (channels <= 1) return pcm
  const samples = Math.floor(pcm.length / 2)
  const frames = Math.floor(samples / channels)
  const out = Buffer.alloc(frames * 2)
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0
    for (let channel = 0; channel < channels; channel += 1) sum += pcm.readInt16LE((frame * channels + channel) * 2)
    out.writeInt16LE(Math.max(-32_768, Math.min(32_767, Math.round(sum / channels))), frame * 2)
  }
  return out
}

export function createOpenAiTts({
  baseUrl,
  apiKey = '',
  voice = '',
  model = '',
  speed,
  sampleRate = 24_000,
  timeoutMs = OPENAI_TTS_DEFAULTS.timeoutMs,
  // 仅单测注入；运行时用全局 fetch。
  fetchImpl = null,
} = {}) {
  const url = resolveSpeechUrl(baseUrl)
  const doFetch = fetchImpl ?? globalThis.fetch
  if (typeof doFetch !== 'function') throw new Error('openai tts: 当前运行环境没有 fetch')
  const resolvedVoice = String(voice ?? '').trim()
  const speedValue = speedFactor(speed)

  return {
    name: 'openai-tts',
    async *synthesize(text, { signal, sampleRate: requestedRate } = {}) {
      const sentence = String(text ?? '').trim()
      if (!sentence) return
      if (signal?.aborted) return
      if (Array.from(sentence).length > OPENAI_TTS_DEFAULTS.maxChars) {
        throw new Error(`openai tts: 单次合成超过 ${OPENAI_TTS_DEFAULTS.maxChars} 字上限`)
      }
      const rate = Number(requestedRate) > 0 ? Number(requestedRate) : sampleRate
      const startedAt = Date.now()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      timer.unref?.()
      const onAbort = () => controller.abort()
      if (signal) {
        if (signal.aborted) controller.abort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
      try {
        const response = await doFetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'audio/wav',
            ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          },
          body: JSON.stringify(buildSpeechRequest({ text: sentence, voice: resolvedVoice, model, speed: speedValue })),
          signal: controller.signal,
        })
        if (!response.ok) {
          const detail = await response.text().catch(() => '')
          trace('openai-tts.error', { status: response.status, detail: String(detail).slice(0, 300) })
          throw new Error(
            `openai tts http ${response.status}: ${response.status === 401 || response.status === 403 ? 'API Key 无效或无权限' : '合成失败'}` +
              (detail ? `（${String(detail).slice(0, 160)}）` : ''),
          )
        }
        const demuxer = createWavDemuxer()
        let emitted = 0
        // 采样帧可能跨块：把不足一帧的尾部留到下一块再处理（半帧不能丢也不能错位）。
        let carry = Buffer.alloc(0)
        let sourceRate = 0
        const body = response.body
        if (!body) throw new Error('openai tts: 响应没有正文')
        for await (const chunk of body) {
          if (signal?.aborted || demuxer.drained) break
          for (const pcm of demuxer.push(Buffer.from(chunk))) {
            sourceRate = demuxer.sampleRate
            const frameBytes = Math.max(2, demuxer.channels * 2)
            const raw = carry.length ? Buffer.concat([carry, pcm]) : pcm
            const usableLength = raw.length - (raw.length % frameBytes)
            carry = Buffer.from(raw.subarray(usableLength))
            if (usableLength === 0) continue
            const mono = downmix(raw.subarray(0, usableLength), demuxer.channels)
            const out = sourceRate === rate ? mono : resamplePcm16(mono, sourceRate, rate)
            emitted += out.length
            yield out
          }
        }
        if (!emitted) {
          trace('openai-tts.empty', { ms: Date.now() - startedAt })
          return
        }
        trace('openai-tts.done', {
          voice: resolvedVoice,
          sourceRate,
          outRate: rate,
          bytes: emitted,
          ms: Date.now() - startedAt,
        })
      } catch (error) {
        if (controller.signal.aborted && !signal?.aborted) {
          throw new Error(`openai tts: 合成超时（${Math.round(timeoutMs / 1000)}s）`)
        }
        throw error
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener?.('abort', onAbort)
      }
    },
  }
}
