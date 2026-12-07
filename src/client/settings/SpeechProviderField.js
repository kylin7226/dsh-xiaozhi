import { h, useState, useEffect } from '../react.js'
import { t } from '../core.js'
import { PillSelect } from '../ui/PillSelect.js'

/**
 * DSH 内置识别提供方选择器（ASR `provider: 'local'` 专用）。
 *
 * 选项来自宿主 `speechToText` 的注册 roster（控制台经 `GET /asr/local` 拿到，
 * audio.cpp 等插件可注册 SenseVoice / Qwen3-ASR 等多个提供方）；空 = 跟随 DSH 的默认选择。
 * 拿不到（旧服务端 / 宿主没装配识别插件）时退回文本框手填 provider id——不内置任何
 * 提供方名，否则 DSH 换插件后清单就对不上了。与 HostProviderField 同一套模式。
 */
function SpeechProviderField({ value, onChange, placeholder }) {
  const [options, setOptions] = useState(null)

  useEffect(() => {
    let alive = true
    fetch('dsh-xiaozhi-7c3a/asr/local')
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (!alive) return
        const list = Array.isArray(data?.providers) ? data.providers : []
        setOptions(list.map((item) => ({ value: item.id, label: item.name || item.id })))
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  if (!options || options.length === 0) {
    return h('input', {
      className: 'xz-input',
      value: value || '',
      placeholder,
      onChange: (event) => onChange(event.target.value)
    })
  }

  // 空值是一个真实选项（跟随 DSH 默认），不是「未选择」。
  const merged = [{ value: '', label: t('localAsrAuto') }].concat(options)
  // 已保存的值可能已从宿主 roster 里消失：补进选项，保证回显而不是显示「未选择」。
  const text = typeof value === 'string' ? value : ''
  const withSaved = text.trim() && !merged.some((option) => option.value === value)
    ? [{ value, label: text }, ...merged]
    : merged
  return h(PillSelect, {
    value,
    options: withSaved,
    ariaLabel: t('localProviderId'),
    placeholder,
    onChange
  })
}

export { SpeechProviderField }
