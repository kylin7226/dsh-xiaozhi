/**
 * 拍照识物（2026-12-08）：固件上传格式、看图请求、入口鉴权、设备侧 MCP 的 vision 能力。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseMultipart, sniffImage, createVisionExplainer, createVisionHandler, safeEqual } from '../src/vision.js'

/** 按固件 esp32_camera.cc 的格式拼一个表单。 */
function cameraBody(question, jpeg) {
  const boundary = '----ESP32_CAMERA_BOUNDARY'
  const head =
    `--${boundary}\r\n` +
    'Content-Disposition: form-data; name="question"\r\n\r\n' +
    `${question}\r\n` +
    `--${boundary}\r\n` +
    'Content-Disposition: form-data; name="file"; filename="camera.jpg"\r\n' +
    'Content-Type: image/jpeg\r\n\r\n'
  const tail = `\r\n--${boundary}--\r\n`
  return { body: Buffer.concat([Buffer.from(head), jpeg, Buffer.from(tail)]), type: `multipart/form-data; boundary=${boundary}` }
}

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)])

test('the firmware multipart shape is parsed', () => {
  const { body, type } = cameraBody('这是什么？', JPEG)
  const parsed = parseMultipart(body, type)
  assert.equal(parsed.fields.question, '这是什么？')
  assert.equal(parsed.files.length, 1)
  assert.equal(parsed.files[0].name, 'file')
  assert.ok(parsed.files[0].data.equals(JPEG), '照片字节原样保留')
  assert.throws(() => parseMultipart(body, 'text/plain'), /boundary/)
})

test('image sniffing and constant-time compare', () => {
  assert.equal(sniffImage(JPEG), 'image/jpeg')
  assert.equal(sniffImage(Buffer.from('RIFF....WEBPVP8 ')), 'image/webp')
  assert.equal(sniffImage(Buffer.from('<html>')), '')
  assert.equal(safeEqual('abc', 'abc'), true)
  assert.equal(safeEqual('abc', 'abd'), false)
  assert.equal(safeEqual('abc', 'ab'), false)
})

test('the explainer sends an OpenAI-compatible image request and returns the text', async () => {
  const calls = []
  const explain = createVisionExplainer({
    baseUrl: 'http://127.0.0.1:11434/v1/',
    model: 'qwen2.5-vl',
    apiKey: 'k',
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization })
      return { ok: true, json: async () => ({ choices: [{ message: { content: '一只猫。' } }] }) }
    },
  })
  assert.equal(await explain(JPEG, '这是什么？'), '一只猫。')
  assert.equal(calls[0].url, 'http://127.0.0.1:11434/v1/chat/completions')
  assert.equal(calls[0].body.model, 'qwen2.5-vl')
  assert.equal(calls[0].auth, 'Bearer k')
  const image = calls[0].body.messages[1].content.find((block) => block.type === 'image_url')
  assert.ok(image.image_url.url.startsWith('data:image/jpeg;base64,/9j/'))
  assert.throws(() => createVisionExplainer({ baseUrl: 'http://h/v1', model: '' }), /model/)
})

function fakeExchange({ body, type, authorization, deviceId = '02:4A:7D:E3:89:BF' } = {}) {
  const headers = {}
  if (type) headers['content-type'] = type
  if (authorization) headers.authorization = authorization
  const req = { headers }
  const res = {
    status: 0,
    payload: '',
    writeHead(status, head) {
      this.status = status
      this.head = head
    },
    end(text = '') {
      this.payload = text
    },
  }
  return { req, res, ctx: { deviceId, readBody: async () => body, sendJson: (r, status, json) => { r.writeHead(status, {}); r.end(JSON.stringify(json)) } } }
}

test('the upload route checks the device and token, then answers with plain text', async () => {
  const handle = createVisionHandler({
    explainer: async () => '桌上有三个苹果。',
    token: 'secret-token',
    isKnownDevice: (id) => id === '02:4A:7D:E3:89:BF',
  })
  const { body, type } = cameraBody('有几个苹果？', JPEG)

  let exchange = fakeExchange({ body, type, authorization: 'Bearer secret-token' })
  await handle(exchange.req, exchange.res, exchange.ctx)
  assert.equal(exchange.res.status, 200)
  assert.equal(exchange.res.head['content-type'], 'text/plain; charset=utf-8')
  assert.equal(exchange.res.payload, '桌上有三个苹果。')

  exchange = fakeExchange({ body, type, authorization: 'Bearer wrong' })
  await handle(exchange.req, exchange.res, exchange.ctx)
  assert.equal(exchange.res.status, 401)

  exchange = fakeExchange({ body, type, authorization: 'Bearer secret-token', deviceId: 'AA:AA:AA:AA:AA:AA' })
  await handle(exchange.req, exchange.res, exchange.ctx)
  assert.equal(exchange.res.status, 403, '未登记的设备不收照片')

  const empty = cameraBody('q', Buffer.alloc(0))
  exchange = fakeExchange({ body: empty.body, type: empty.type, authorization: 'Bearer secret-token' })
  await handle(exchange.req, exchange.res, exchange.ctx)
  assert.equal(exchange.res.status, 400)

  const failing = createVisionHandler({ explainer: async () => { throw new Error('vision http 500') }, isKnownDevice: () => true })
  exchange = fakeExchange({ body, type })
  await failing(exchange.req, exchange.res, exchange.ctx)
  assert.equal(exchange.res.status, 502)
})

test('device MCP initialize advertises vision only when configured', async () => {
  const { DeviceMcpClient } = await import('../src/voice/device-mcp.js')
  const sent = []
  const withVision = new DeviceMcpClient({ sendJson: (payload) => sent.push(payload), vision: { url: 'http://h:8989/xiaozhi/vision/', token: 't' } })
  withVision.initialize()
  const init = sent.find((message) => message.method === 'initialize')
  assert.deepEqual(init.params.capabilities.vision, { url: 'http://h:8989/xiaozhi/vision/', token: 't' })

  const plain = []
  new DeviceMcpClient({ sendJson: (payload) => plain.push(payload) }).initialize()
  assert.equal('vision' in plain.find((message) => message.method === 'initialize').params.capabilities, false)
})
