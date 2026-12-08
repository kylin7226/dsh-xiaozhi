/**
 * 声纹识别（2026-12-08，二档增强）：按说话人切换智能体。
 *
 * 模型本身不在插件里跑：调用外部声纹服务（对照 [xinnan-tech/voiceprint-api]
 * (https://github.com/xinnan-tech/voiceprint-api) 的接口，2026-12-08 读其源码确认）：
 *   - `POST {base}/voiceprint/identify`：表单 `speaker_ids`（候选说话人 id，逗号分隔）+ `file`（WAV），
 *     返回 `{ speaker_id, score }`；候选为空时 400。
 *   - `POST {base}/voiceprint/register`：表单 `speaker_id` + `file`（WAV）。
 *   - `DELETE {base}/voiceprint/{speaker_id}`。
 * 服务的鉴权依赖在源码里叫 `security`，具体请求头我没有读到——这里支持可选的
 * `Authorization: Bearer`，**鉴权方式未实测**；服务不鉴权时留空即可。
 *
 * 用法：给智能体配一个 `speakerId`（在声纹服务里登记过的说话人 id）。设备说完一句话，
 * 插件把这句话的录音拿去识别；分数达到阈值且对应另一个智能体时，这一句以及之后的
 * 几句话都交给那个智能体回答（人设、音色、DSH 会话都跟着换），直到识别出别人或超时。
 */
import { encodeWav16 } from './wav.js'

const DEFAULT_TIMEOUT_MS = 4_000
const DEFAULT_REMEMBER_MS = 5 * 60_000
const DEFAULT_MIN_AUDIO_MS = 800

/** 调外部声纹服务。`baseUrl` 形如 `http://127.0.0.1:8005`（服务把路由挂在 `/voiceprint` 下）。 */
export function createVoiceprintClient({ baseUrl, apiKey = '', fetchImpl = null, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(base)) throw new Error('voiceprint: baseUrl 必须以 http:// 或 https:// 开头')
  const doFetch = fetchImpl ?? globalThis.fetch
  if (typeof doFetch !== 'function') throw new Error('voiceprint: 当前运行环境没有 fetch')
  const root = /\/voiceprint$/.test(base) ? base : `${base}/voiceprint`
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {}

  async function post(path, fields) {
    const form = new FormData()
    for (const [key, value] of Object.entries(fields)) {
      if (key === 'file') {
        form.append('file', new Blob([value], { type: 'audio/wav' }), 'utterance.wav')
      } else {
        form.append(key, String(value))
      }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    try {
      const response = await doFetch(`${root}${path}`, { method: 'POST', headers, body: form, signal: controller.signal })
      const detail = await response.text().catch(() => '')
      if (!response.ok) throw new Error(`voiceprint http ${response.status}${detail ? `: ${detail.slice(0, 160)}` : ''}`)
      return detail ? JSON.parse(detail) : {}
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`voiceprint: 请求超时（${Math.round(timeoutMs / 1000)}s）`)
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    /** @returns {Promise<{ speakerId: string, score: number } | null>} 没有候选人或服务说没匹配上时返回 null */
    async identify(speakerIds, pcm, sampleRate = 16_000) {
      const candidates = [...new Set((speakerIds ?? []).map((id) => String(id ?? '').trim()).filter(Boolean))]
      if (candidates.length === 0) return null
      const result = await post('/identify', {
        speaker_ids: candidates.join(','),
        file: encodeWav16(pcm, sampleRate),
      })
      const speakerId = String(result?.speaker_id ?? result?.speakerId ?? '').trim()
      if (!speakerId) return null
      return { speakerId, score: Number(result?.score ?? 0) }
    },
    async register(speakerId, pcm, sampleRate = 16_000) {
      const id = String(speakerId ?? '').trim()
      if (!id) throw new Error('voiceprint: speakerId is required')
      return post('/register', { speaker_id: id, file: encodeWav16(pcm, sampleRate) })
    },
    async remove(speakerId) {
      const id = String(speakerId ?? '').trim()
      if (!id) throw new Error('voiceprint: speakerId is required')
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      timer.unref?.()
      try {
        const response = await doFetch(`${root}/${encodeURIComponent(id)}`, { method: 'DELETE', headers, signal: controller.signal })
        const detail = await response.text().catch(() => '')
        if (!response.ok && response.status !== 404) {
          throw new Error(`voiceprint http ${response.status}${detail ? `: ${detail.slice(0, 160)}` : ''}`)
        }
        return response.status !== 404
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

/** 分数达到阈值且 `speakerId` 属于某个智能体时，返回那个智能体；否则 null。 */
export function pickSpeakerAgent(result, agents, { threshold = 0 } = {}) {
  if (!result?.speakerId) return null
  if (!(Number(result.score) >= threshold)) return null
  return (agents ?? []).find((agent) => String(agent?.speakerId ?? '').trim() === String(result.speakerId)) ?? null
}

/**
 * 每台设备「现在是谁在说话」的路由表。
 *
 * @param {object} options
 * @param {object} options.client `createVoiceprintClient()` 的结果
 * @param {() => Array<{ id: string, speakerId: string }>} options.speakers 带声纹 id 的智能体
 * @param {number} [options.threshold] 最低分数（服务自己也有内部门槛；这里是额外的一道）
 * @param {number} [options.rememberMs] 识别结果在这段时间内继续生效
 * @param {number} [options.minAudioMs] 短于此的录音不送去识别（太短识别不准）
 * @param {() => number} [options.now]
 */
export function createSpeakerRouter({
  client,
  speakers,
  threshold = 0,
  rememberMs = DEFAULT_REMEMBER_MS,
  minAudioMs = DEFAULT_MIN_AUDIO_MS,
  now = () => Date.now(),
  logger = {},
} = {}) {
  const active = new Map()
  const busy = new Set()

  /** 识别一段 16k 单声道 PCM；识别成功就更新这台设备的当前说话人。 */
  async function identify(deviceId, pcm, { sampleRate = 16_000 } = {}) {
    const id = String(deviceId ?? '')
    if (!id || !client || typeof speakers !== 'function') return null
    const list = speakers()
    if (list.length === 0) return null
    const bytes = pcm?.length ?? 0
    if (bytes < (sampleRate * 2 * minAudioMs) / 1000) return null
    // 同一台设备的上一句还没识别完就不叠新请求：识别是锦上添花，不能拖慢回答。
    if (busy.has(id)) return null
    busy.add(id)
    try {
      const result = await client.identify(
        list.map((agent) => agent.speakerId),
        pcm,
        sampleRate,
      )
      if (!result) return null
      const agent = pickSpeakerAgent(result, list, { threshold })
      logger.info?.(`dsh-xiaozhi: 声纹识别 ${id}: ${result.speakerId}（分数 ${result.score.toFixed?.(3) ?? result.score}）${agent ? `→ ${agent.id}` : '，未匹配到智能体'}`)
      if (agent) active.set(id, { agentId: agent.id, at: now() })
      // 没匹配到（或分数不够）时保留上一次的结果，由 rememberMs 负责过期：
      // 一句噪声不该把「现在是谁」清掉。
      return agent ? { agentId: agent.id, ...result } : result
    } catch (error) {
      logger.warn?.(`dsh-xiaozhi: 声纹识别失败: ${error?.message ?? error}`)
      return null
    } finally {
      busy.delete(id)
    }
  }

  return {
    identify,
    /** 这台设备当前按说话人应当使用的智能体 id；没有或已过期返回空串。 */
    agentIdFor(deviceId) {
      const id = String(deviceId ?? '')
      const entry = active.get(id)
      if (!entry) return ''
      if (now() - entry.at > rememberMs) {
        active.delete(id)
        return ''
      }
      return entry.agentId
    },
    forget(deviceId) {
      active.delete(String(deviceId ?? ''))
    },
    forgetAgent(agentId) {
      for (const [deviceId, entry] of active) {
        if (entry.agentId === agentId) active.delete(deviceId)
      }
    },
  }
}
