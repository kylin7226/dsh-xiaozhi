/**
 * 复用 Harness 自己的 `textToSpeech` 服务（DSH ≥0.2.3；由 audio.cpp 等合成插件注册 provider）。
 *
 * 好处与 host-llm.js 同理：配置不重复——DSH 里已经配好的合成插件直接可用，本插件不再
 * 自己存凭据。宿主契约（来自 Host Service inspect，2026-12-07 核实）：
 *   resolve({ text, voice? }) -> SynthesisSpec（provider 固定；空音色 = DSH 已配置的默认音色；
 *                                指定音色不在 provider.voices 里、或文本超 maxCharacters 时显式报错）
 *   synthesize(spec, signal)  -> AsyncIterable<Uint8Array>（pcm-s16le，采样率 = provider.info.audio.sampleRate）
 *
 * 与云端适配器的差别：
 *   - 宿主是**流式** PCM：边合成边吐给 session 的流式编码器，首包延迟优于整句模式；
 *   - 输出采样率随合成模型变化（audio.cpp 按模型真实速率注册），与下行配置不一致时
 *     用 wav.js 的线性插值重采样归一，不引入 ffmpeg；
 *   - 没有语速/语种参数（宿主契约没有），与 DeepSeek TTS 同样处理：不下发 speed/rate。
 *   - 超时按「首包 + 块间空闲」计（2026-12-08）：整句总预算会在本地合成慢于实时时长
 *     句播到一半被切断，而首包后失败按契约不换家，用户只听到半句。
 */

import { resamplePcm16 } from '../wav.js'

/**
 * 宿主合成提供方的动态音色表（供控制台 /voices 的 host 分支）。
 * 音色 id 原样做 label：它们来自插件注册时的 roster（如 audio.cpp 的参考音色名），
 * 本插件不内置、也不猜测中文名。跨 provider 去重，保持注册顺序。
 */
export function hostTtsVoices(textToSpeech) {
  try {
    const snapshot = textToSpeech?.snapshot?.()
    const providers = Array.isArray(snapshot?.providers) ? snapshot.providers : []
    const seen = new Set()
    const options = []
    for (const provider of providers) {
      for (const id of provider?.voices ?? []) {
        const value = String(id ?? '').trim()
        if (!value || seen.has(value)) continue
        seen.add(value)
        options.push({ value, label: value })
      }
    }
    return options
  } catch {
    // 读快照失败不拦控制台：下拉为空时前端仍回显已保存的音色 id。
    return []
  }
}

export function createHostTts({
  textToSpeech,
  voice = '',
  sampleRate = 24_000,
  // 首包预算：从发起到收到第一块音频。
  timeoutMs = 30_000,
  // 块间空闲预算：相邻两块音频之间的最长等待；每收到一块就续期。
  idleTimeoutMs = 15_000,
} = {}) {
  if (!textToSpeech?.resolve || !textToSpeech?.synthesize) {
    throw new Error('host tts: textToSpeech 服务不可用（需 DSH ≥0.2.3 且装有 audio.cpp 等合成插件）')
  }
  const wantedVoice = String(voice ?? '').trim()

  return {
    name: 'host',
    async *synthesize(text, { signal, sampleRate: requested } = {}) {
      const target = Number(requested) || sampleRate
      // 空音色 = 跟随 DSH 已配置的默认音色；resolve 在发请求前就校验音色/长度，
      // 坏配置在这里显式失败，而不是等设备「有字没声」。
      const spec = textToSpeech.resolve({
        text: String(text ?? ''),
        ...(wantedVoice ? { voice: wantedVoice } : {}),
      })
      const from = Number(spec?.provider?.info?.audio?.sampleRate) || target

      // 超时与打断合流：外部 signal（代际打断）或超时任一触发都 abort 宿主调用。
      // 计时器按阶段续期：首包前用 timeoutMs，之后每收到一块音频重置为 idleTimeoutMs，
      // 所以一句很长的话只要合成持续出音频就不会被整句总时长掐断。
      const controller = new AbortController()
      let timer = null
      const arm = (ms) => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => controller.abort(), ms)
        timer.unref?.()
      }
      arm(timeoutMs)
      const onAbort = () => controller.abort()
      if (signal) {
        if (signal.aborted) controller.abort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
      try {
        // s16le 对齐：chunk 边界可能落在半个采样上，奇数字节留到下一块再拼。
        let carry = Buffer.alloc(0)
        for await (const chunk of textToSpeech.synthesize(spec, controller.signal)) {
          if (!chunk?.length) continue
          arm(idleTimeoutMs)
          const raw = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          const pcm = carry.length ? Buffer.concat([carry, raw]) : raw
          const usable = pcm.length - (pcm.length % 2)
          carry = usable < pcm.length ? Buffer.from(pcm.subarray(usable)) : Buffer.alloc(0)
          if (usable === 0) continue
          const frame = pcm.subarray(0, usable)
          yield from === target ? frame : resamplePcm16(frame, from, target)
        }
      } finally {
        if (timer) clearTimeout(timer)
        signal?.removeEventListener?.('abort', onAbort)
      }
    },
  }
}
