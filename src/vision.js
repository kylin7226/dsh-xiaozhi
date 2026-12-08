/**
 * 拍照识物（2026-12-08，二档增强）。
 *
 * 固件的流程（对照 78/xiaozhi-esp32 `main/boards/common/esp32_camera.cc` 与 `mcp_server.cc`）：
 *   1. 服务端在设备侧 MCP 的 `initialize` 里给出 `capabilities.vision = { url, token }`；
 *   2. 模型调用设备工具 `self.camera.take_photo` 时，固件拍一张 JPEG，
 *      `POST` 一个 multipart 表单到 `url`：字段 `question`（文字）与 `file`（camera.jpg），
 *      请求头带 `Device-Id`、`Client-Id`，以及 `Authorization: Bearer <token>`；
 *   3. 固件把**响应正文原样**当作这次工具调用的结果交给模型。
 * 所以这里要做两件事：提供一个接收照片的 HTTP 入口，以及把照片交给能看图的模型。
 *
 * 看图的模型走 OpenAI 兼容的 `chat/completions`（`image_url` 用 data URL），
 * 任何这类服务都可以：通义 qwen-vl、智谱 GLM-4V、火山 doubao-vision、本机 Ollama 的 llava 等。
 */
import { timingSafeEqual } from 'node:crypto'

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 30_000

/** 常量时间比较，长度不同直接判否（不泄露内容，长度本身不是秘密）。 */
export function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''))
  const right = Buffer.from(String(b ?? ''))
  return left.length === right.length && timingSafeEqual(left, right)
}

/**
 * 解析 multipart/form-data（固件只发两个字段，不处理嵌套与编码细节）。
 * @returns {{ fields: Record<string, string>, files: Array<{ name: string, filename: string, data: Buffer }> }}
 */
export function parseMultipart(body, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType ?? ''))
  if (!match) throw new Error('missing multipart boundary')
  const boundary = Buffer.from(`--${(match[1] ?? match[2]).trim()}`)
  const fields = {}
  const files = []
  let cursor = body.indexOf(boundary)
  if (cursor < 0) throw new Error('malformed multipart body')
  cursor += boundary.length
  while (cursor < body.length) {
    // 边界之后是 `\r\n`（后面还有一段）或 `--`（结束了）。
    if (body.slice(cursor, cursor + 2).toString() === '--') break
    cursor += 2
    const headerEnd = body.indexOf('\r\n\r\n', cursor)
    if (headerEnd < 0) break
    const headers = body.slice(cursor, headerEnd).toString('utf8')
    const next = body.indexOf(boundary, headerEnd + 4)
    const contentEnd = next < 0 ? body.length : next - 2
    const data = body.slice(headerEnd + 4, Math.max(headerEnd + 4, contentEnd))
    const name = /name="([^"]*)"/i.exec(headers)?.[1] ?? ''
    const filename = /filename="([^"]*)"/i.exec(headers)?.[1]
    if (filename !== undefined) files.push({ name, filename, data })
    else if (name) fields[name] = data.toString('utf8')
    if (next < 0) break
    cursor = next + boundary.length
  }
  return { fields, files }
}

/** JPEG / PNG / WebP 的文件头。固件发 JPEG；其余留给以后的板子。 */
export function sniffImage(data) {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png'
  }
  if (data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp'
  }
  return ''
}

/** OpenAI 兼容的看图问答。 */
export function createVisionExplainer({
  baseUrl,
  apiKey = '',
  model,
  systemPrompt = '你是一个看图助手。用简洁的中文描述或回答关于这张照片的问题。',
  maxTokens = 300,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = null,
} = {}) {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '')
  const doFetch = fetchImpl ?? globalThis.fetch
  const resolvedModel = String(model ?? '').trim()
  if (!/^https?:\/\//i.test(base)) throw new Error('vision: baseUrl 必须以 http:// 或 https:// 开头')
  if (!resolvedModel) throw new Error('vision: 必须指定 model（能看图的模型）')
  if (typeof doFetch !== 'function') throw new Error('vision: 当前运行环境没有 fetch')
  const url = /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`

  return async function explain(image, question = '描述这张照片') {
    const mime = sniffImage(image)
    if (!mime) throw new Error('vision: 不是支持的图片格式')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    try {
      const response = await doFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: resolvedModel,
          max_tokens: maxTokens,
          messages: [
            { role: 'system', content: systemPrompt },
            {
              role: 'user',
              content: [
                { type: 'text', text: String(question ?? '').trim() || '描述这张照片' },
                { type: 'image_url', image_url: { url: `data:${mime};base64,${Buffer.from(image).toString('base64')}` } },
              ],
            },
          ],
        }),
      })
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        throw new Error(`vision http ${response.status}${detail ? `: ${detail.slice(0, 160)}` : ''}`)
      }
      const payload = await response.json()
      const text = payload?.choices?.[0]?.message?.content
      if (Array.isArray(text)) {
        return text.map((block) => (typeof block === 'string' ? block : block?.text ?? '')).join('').trim()
      }
      return String(text ?? '').trim()
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`vision: 看图超时（${Math.round(timeoutMs / 1000)}s）`)
      throw error
    } finally {
      clearTimeout(timer)
    }
  }
}

/**
 * 照片上传入口（挂在设备入口 8989 上）。
 *
 * 鉴权：token 非空时必须带对的 `Authorization: Bearer`；设备必须已登记（未审批的设备不收）。
 * 响应正文就是设备拿到的工具结果，所以**只回纯文本的解释**，错误用状态码 + JSON 说明。
 */
export function createVisionHandler({ explainer, token = '', isKnownDevice, maxBytes = DEFAULT_MAX_BYTES, logger = {} } = {}) {
  if (typeof explainer !== 'function') throw new Error('vision: explainer is required')
  return async function handle(req, res, { deviceId, readBody, sendJson }) {
    if (String(deviceId ?? '').trim() === '' || !isKnownDevice(deviceId)) {
      sendJson(res, 403, { error: { code: 'device-unknown', message: '设备未登记' } })
      return
    }
    if (token && !safeEqual(/^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ''))?.[1] ?? '', token)) {
      sendJson(res, 401, { error: { code: 'unauthorized', message: 'token 无效' } })
      return
    }
    let body
    try {
      body = await readBody(req, maxBytes)
    } catch (error) {
      sendJson(res, error.status === 413 ? 413 : 400, { error: { code: 'bad-request', message: error.message } })
      return
    }
    let parsed
    try {
      parsed = parseMultipart(body, req.headers['content-type'])
    } catch (error) {
      sendJson(res, 400, { error: { code: 'bad-multipart', message: error.message } })
      return
    }
    const file = parsed.files.find((item) => item.name === 'file') ?? parsed.files[0]
    if (!file?.data?.length) {
      sendJson(res, 400, { error: { code: 'no-image', message: '缺少照片' } })
      return
    }
    const question = String(parsed.fields.question ?? '').trim() || '描述这张照片'
    try {
      const text = await explainer(file.data, question)
      logger.info?.(`dsh-xiaozhi: 照片识图 ${deviceId} ${file.data.length} 字节，问题「${question.slice(0, 40)}」`)
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end(text || '这张照片没有可描述的内容。')
    } catch (error) {
      logger.warn?.(`dsh-xiaozhi: 照片识图失败: ${error.message}`)
      sendJson(res, 502, { error: { code: 'explain-failed', message: error.message } })
    }
  }
}
