/**
 * 语音话题指令（2026-12-08，一档增强「语音切换/新建话题」）。
 *
 * 为什么不走 function-calling：Bot 默认的回答来源是 **DSH 会话**，那一轮的工具调用由
 * DSH 会话自己完成，本插件的工具表不参与。所以「换个话题」这类与 DSH 会话本身有关的
 * 操作改成在本地识别几句固定说法：识别到就当场换会话，不再把这句话送进 DSH；
 * 没识别到就原样放行，对话链路完全不感知这一层。
 *
 * 只认「整句就是指令」的短话（≤ 20 字），避免把「我想聊一个新话题相关的方案」这类
 * 正常提问误当成指令。
 *
 * 指令：
 *   - 新话题：`新话题` / `换个话题` / `新开一个话题` / `开始新对话`；
 *   - 回上一个：`回到刚才的话题` / `上一个话题` / `回到上一个对话`。
 *     「上一个」记录在进程内存里：每次换新话题时把离开的那条会话 id 压栈，最多留 10 条；
 *     重启 DSH 后这份历史为空（会话本身仍在 DSH 里，可在控制台手动绑定）。
 */

const MAX_COMMAND_CHARS = 20
const HISTORY_LIMIT = 10

const PREFIX = '(?:请|那|嗯|好|我想|我要|我们|咱们|帮我|来|继续)*?'
const NEW_TOPIC = new RegExp(
  `^${PREFIX}(?:新开|开|换|开始|起|聊|说)(?:一个|个|一场|一些)?(?:新)?的?(?:话题|对话|会话|聊天)(?:吧|呗|啊)?$`,
)
const BACK_TOPIC =
  /^(请|那|嗯|好的?|我想?|我们?|帮我)?(回到|返回|切回|切换到|换回|继续)(刚才|之前|上一个|上一次|前一个|原来的?)(的)?(话题|对话|会话|聊天)(吧|呗|啊)?[。！!～~.]*$/
// 光秃秃的一句「新话题」「上一个话题」也算指令；必须整句就是它（「新话题是什么」是提问）。
const BARE_TOPIC = /^(新话题|新对话|新会话|刚才的话题|上一个话题|上次的对话|刚才的对话)[。！!～~.]*$/

/**
 * 识别一句用户原话是不是话题指令。
 * @param {string} text ASR 整句
 * @returns {'new' | 'back' | null}
 */
export function classifyTopicCommand(text) {
  const value = String(text ?? '').trim().replace(/[\s,，、]/g, '')
  if (!value || value.length > MAX_COMMAND_CHARS) return null
  if (BARE_TOPIC.test(value)) return /^(新话题|新对话|新会话)/.test(value) ? 'new' : 'back'
  if (NEW_TOPIC.test(value)) return 'new'
  if (BACK_TOPIC.test(value)) return 'back'
  return null
}

/**
 * 话题指令控制器。
 *
 * @param {{ voiceSessions: { rotate: Function, bind: Function },
 *   currentSessionId: (agentId: string, device: object) => string | Promise<string>,
 *   logger?: object }} options
 *   `currentSessionId` 返回该智能体**当前**生效的会话 id（换话题之前要先记下它）。
 */
export function createTopicCommands({ voiceSessions, currentSessionId, logger } = {}) {
  const history = new Map()

  async function handle(device, agent, text) {
    const kind = classifyTopicCommand(text)
    if (!kind) return null
    try {
      if (kind === 'new') {
        const previous = await currentSessionId(agent.id, device)
        const created = await voiceSessions.rotate(agent.id)
        if (previous && previous !== created) {
          const stack = history.get(agent.id) ?? []
          stack.push(previous)
          while (stack.length > HISTORY_LIMIT) stack.shift()
          history.set(agent.id, stack)
        }
        return { kind, reply: '好的，我们聊一个新话题。' }
      }
      const stack = history.get(agent.id) ?? []
      while (stack.length > 0) {
        const previous = stack.pop()
        if (!previous || previous === (await currentSessionId(agent.id, device))) continue
        await voiceSessions.bind(agent.id, previous)
        return { kind, reply: '好的，回到刚才的话题。' }
      }
      history.delete(agent.id)
      return { kind, reply: '没有更早的话题可以回去。' }
    } catch (error) {
      logger?.warn?.(`dsh-xiaozhi: 话题指令执行失败（${kind}）: ${error.message}`)
      return { kind, reply: '切换话题没有成功，请稍后再试。' }
    }
  }

  /**
   * 包一层会话适配器：最后一条用户消息是话题指令时，本地处理并直接返回一句应答，
   * 不向 DSH 发起这一轮提问；否则原样转给内层适配器。
   */
  function wrap(inner, device, agent) {
    const intercept = (messages) => {
      const last = [...(messages ?? [])].reverse().find((message) => message?.role === 'user')
      return last ? String(last.content ?? '').trim() : ''
    }
    const answer = async (text) => {
      const result = await handle(device, agent, text)
      if (!result) return null
      logger?.info?.(`dsh-xiaozhi: 设备 ${device?.deviceId ?? '?'} 的语音话题指令 ${result.kind} 已处理`)
      return (async function* () {
        yield { type: 'text', text: result.reply }
      })()
    }
    return {
      name: inner.name,
      get model() {
        return inner.model
      },
      get provider() {
        return inner.provider
      },
      get systemPrompt() {
        return inner.systemPrompt
      },
      set systemPrompt(value) {
        inner.systemPrompt = value
      },
      async *stream(request = {}) {
        const text = intercept(request.messages)
        const local = await answer(text)
        if (local) {
          yield* local
          return
        }
        yield* inner.stream(request)
      },
      async *streamWithTools(request = {}) {
        const text = intercept(request.messages)
        const local = await answer(text)
        if (local) {
          yield* local
          return
        }
        yield* inner.streamWithTools ? inner.streamWithTools(request) : inner.stream(request)
      },
    }
  }

  return { handle, wrap }
}
