/**
 * 主动播报（2026-12-08，二档增强）。
 *
 * 场景：Bot 的 DSH 会话在**不是语音发起**的情况下跑完了一轮——定时提醒到点、
 * 桌面端或后台任务把结果写进了这条会话。语音适配器只在自己发起的那一轮里念结果，
 * 所以这些内容设备原本听不到。这里在会话「回合结束」时看一眼：
 *   - 这条会话绑在一个 Bot 上，且这个 Bot 有**在线**设备；
 *   - 这一轮**不是语音发起**的（语音发起的由会话适配器自己念，不重复）；
 *   - 设备此刻空闲（没有在说话或思考）；
 * 就向设备念一句「{Bot 名}有新消息：{内容}」。
 *
 * 内容的取舍由 `mode` 决定：
 *   - `summary`（默认）：最终回复先经语音摘要（与语音回复同一条摘要链路），失败回落到截断；
 *   - `notice`：只念「{Bot 名}有新消息，请到电脑上查看」，不念内容；
 *   - `off`：不播报。
 *
 * 设备待机时会断开 WebSocket，没有常驻通道，所以**离线时无法播报**——这是已知边界，
 * 需要「主动唤醒设备」得引入 MQTT 传输（三档）。
 */
import { sanitizeForSpeech } from './segmenter.js'
import { trace } from './trace.js'

const DEFAULT_COOLDOWN_MS = 10_000
const DEFAULT_CLIP_CHARS = 200

/**
 * @param {object} options
 * @param {'off'|'notice'|'summary'} [options.mode]
 * @param {(text: string) => Promise<string>} [options.summarize] 语音摘要；返回空串表示没摘要出来
 * @param {(sessionId: string) => Array<{ deviceId: string }>} options.devicesForSession
 *   这条会话所属 Bot 的**在线**设备（由调用方判断在线与归属）
 * @param {(sessionId: string) => string} options.agentNameOf
 * @param {(sessionId: string, event: object) => boolean} options.isVoiceTurn
 *   这一轮是否由语音适配器发起（发起时由桥记下来源）
 * @param {(deviceId: string, text: string) => Promise<boolean|void>} options.speak
 * @param {(deviceId: string) => boolean} [options.isIdle] 设备此刻是否空闲（不在说话或思考）
 * @param {() => number} [options.clock]
 * @param {number} [options.cooldownMs] 同一设备两次播报的最短间隔
 * @param {number} [options.clipChars] 回落截断的最大字数
 */
export function createAnnouncer({
  mode = 'summary',
  summarize = null,
  devicesForSession,
  agentNameOf,
  isVoiceTurn = () => false,
  speak,
  isIdle = () => true,
  clock = () => Date.now(),
  cooldownMs = DEFAULT_COOLDOWN_MS,
  clipChars = DEFAULT_CLIP_CHARS,
  logger = {},
} = {}) {
  const lastAnswer = new Map()
  const lastSpokenAt = new Map()
  const enabled = mode === 'summary' || mode === 'notice'

  async function announce(sessionId, answer) {
    if (!enabled || typeof speak !== 'function') return false
    const devices = devicesForSession(sessionId) ?? []
    const device = devices.find((item) => isIdle(item.deviceId))
    if (!device) return false
    const now = clock()
    const last = lastSpokenAt.get(device.deviceId)
    if (last !== undefined && now - last < cooldownMs) return false
    const name = agentNameOf(sessionId) || '智能体'
    let content = ''
    if (mode === 'summary') {
      content = summarize ? String((await summarize(answer)) ?? '').trim() : ''
      if (!content) content = sanitizeForSpeech(answer).slice(0, clipChars)
    }
    const text = content
      ? `${name}有新消息：${content}`
      : `${name}有新消息，请到电脑上查看。`
    lastSpokenAt.set(device.deviceId, now)
    trace('announce.send', { device: device.deviceId, session: sessionId, chars: text.length, mode })
    try {
      await speak(device.deviceId, text)
      logger.info?.(`dsh-xiaozhi: 已向 ${device.deviceId} 播报会话 ${sessionId} 的新消息（${text.length} 字）`)
      return true
    } catch (error) {
      logger.warn?.(`dsh-xiaozhi: 播报失败: ${error?.message ?? error}`)
      return false
    }
  }

  /** 桥的事件观察者：每条会话的每个落库事件都会进来。 */
  function observe(sessionId, event) {
    if (!enabled || !sessionId || !event) return
    const data = event.data ?? {}
    if (event.type === 'assistant/message') {
      if (data.interrupted === true) return
      const content = Array.isArray(data.message?.content) ? data.message.content : []
      // 带工具调用的那一步是过程，不是结论。
      if (content.some((block) => block?.type === 'tool-call')) return
      const text = content
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('')
        .trim()
      if (text) lastAnswer.set(sessionId, { text, turn: Number(data.turn), at: clock() })
      return
    }
    if (event.type !== 'turn/end') return
    // 来源在每个回合结束时都要取走（包括被取消的回合），否则会残留到下一个回合。
    const voice = isVoiceTurn(sessionId, event)
    const answer = lastAnswer.get(sessionId)
    lastAnswer.delete(sessionId)
    if (data.reason?.kind && data.reason.kind !== 'completed') return
    if (!answer || voice) return
    // 回合结束与最终回复之间不应该隔太久（超过 5 分钟的事件不播，防乱序补发）。
    if (clock() - answer.at > 300_000) return
    void announce(sessionId, answer.text)
  }

  return { observe, announce }
}
