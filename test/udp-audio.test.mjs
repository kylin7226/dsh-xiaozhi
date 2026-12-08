/**
 * UDP 音频通道（2026-12-08）：按 78/xiaozhi-esp32 `MqttProtocol::SendAudio` 的格式
 * **独立**构造数据包（不调用被测代码的编码函数），验证服务端能认出并解密；
 * 再验证服务端下发的包能按同一格式被还原。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import dgram from 'node:dgram'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { createUdpAudio, createChannelSecrets, decodeAudioPacket, encodeAudioPacket } from '../src/transport/udp-audio.js'

const silent = { info() {}, warn() {}, error() {} }

/** 固件侧的发送逻辑（对照 mqtt_protocol.cc 的 SendAudio）。 */
function firmwareSend({ key, nonce }, payload, timestamp, sequence) {
  const header = Buffer.from(nonce)
  header.writeUInt16BE(payload.length, 2)
  header.writeUInt32BE(timestamp >>> 0, 8)
  header.writeUInt32BE(sequence >>> 0, 12)
  const cipher = createCipheriv('aes-128-ctr', key, header)
  return Buffer.concat([header, cipher.update(payload), cipher.final()])
}

test('channel secrets put the audio packet type at nonce byte 0', () => {
  const { key, nonce } = createChannelSecrets()
  assert.equal(key.length, 16)
  assert.equal(nonce.length, 16)
  assert.equal(nonce[0], 0x01, '固件用 nonce 的第 0 字节当包头类型，必须是音频包类型')
  assert.equal(nonce[1], 0)
})

test('a packet built like the firmware is decoded, and ours decodes back', () => {
  const { key, nonce } = createChannelSecrets()
  const channel = { key, nonce }
  const payload = randomBytes(120)
  const wire = firmwareSend(channel, payload, 1_700_000, 1)
  assert.deepEqual(decodeAudioPacket(wire, channel), { payload, timestamp: 1_700_000, sequence: 1 })

  // 服务端下发：按同样的格式还原出原始帧。
  const ours = encodeAudioPacket({ key, nonce, payload, timestamp: 42, sequence: 3 })
  assert.equal(ours[0], 0x01)
  assert.equal(ours.readUInt16BE(2), 120)
  assert.equal(ours.readUInt32BE(12), 3)
  const decipher = createDecipheriv('aes-128-ctr', key, ours.subarray(0, 16))
  assert.deepEqual(Buffer.concat([decipher.update(ours.subarray(16)), decipher.final()]), payload)
})

test('malformed, replayed and mis-routed packets are rejected', () => {
  const { key, nonce } = createChannelSecrets()
  const channel = { key, nonce }
  const good = firmwareSend(channel, Buffer.alloc(40), 1, 1)
  assert.equal(decodeAudioPacket(good.subarray(0, 10), channel).error, 'too short')
  assert.equal(decodeAudioPacket(Buffer.concat([good, Buffer.from([0])]), channel).error, 'length mismatch')
  const otherType = Buffer.from(good)
  otherType[0] = 0x03 // PING/PONG 探测包的类型
  assert.match(decodeAudioPacket(otherType, channel).error, /type 3/)
  const otherChannel = Buffer.from(good)
  otherChannel[7] ^= 0xff // ssrc 不属于这条通道
  assert.equal(decodeAudioPacket(otherChannel, channel).error, 'channel mismatch')
  // 只加密、没有完整性校验：密钥不对不会报错，只会解出乱码（与固件一致）。
  const wrongKey = decodeAudioPacket(good, { ...channel, key: randomBytes(16) })
  assert.equal(wrongKey.error, undefined)
  assert.notDeepEqual([...wrongKey.payload], [...Buffer.alloc(40)])
})

test('audio flows both ways over a real socket and the remote address is learned from the first packet', async () => {
  const udp = createUdpAudio({ port: 0, host: '127.0.0.1', logger: silent })
  try {
    const port = await udp.listen()
    assert.ok(port > 0)
    const received = []
    const channel = udp.open({ onPacket: (payload, timestamp) => received.push([payload.toString(), timestamp]) })
    // 设备还没发过包：不知道往哪发，丢弃而不是盲发。
    assert.equal(udp.send(channel, Buffer.from('x')), false)

    const device = dgram.createSocket('udp4')
    await new Promise((resolve) => device.bind(0, '127.0.0.1', resolve))
    const deviceSeen = []
    device.on('message', (buffer) => deviceSeen.push(buffer))
    const secrets = udp.describe(channel)
    const key = Buffer.from(secrets.key, 'hex')
    const nonce = Buffer.from(secrets.nonce, 'hex')
    device.send(firmwareSend({ key, nonce }, Buffer.from('hello-opus'), 5, 1), port, '127.0.0.1')
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.deepEqual(received, [['hello-opus', 5]])

    assert.equal(udp.send(channel, Buffer.from('reply-opus')), true)
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(deviceSeen.length, 1)
    const packet = decodeAudioPacket(deviceSeen[0], { key, nonce })
    assert.equal(packet.payload.toString(), 'reply-opus')
    assert.equal(packet.sequence, 1, '下发序号从 1 开始')

    // 同一个包重发：序号没有前进，按重放丢弃。
    device.send(firmwareSend({ key, nonce }, Buffer.from('replay'), 6, 1), port, '127.0.0.1')
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(received.length, 1)

    // 换一个来源端口发同样的包：地址已经绑定，不再接收。
    const stranger = dgram.createSocket('udp4')
    await new Promise((resolve) => stranger.bind(0, '127.0.0.1', resolve))
    stranger.send(firmwareSend({ key, nonce }, Buffer.from('spoof'), 7, 2), port, '127.0.0.1')
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(received.length, 1, '其它来源的包不应被接收')
    stranger.close()

    udp.close(channel)
    assert.equal(udp.channelCount, 0)
    device.close()
  } finally {
    udp.closeAll()
  }
})

test('the number of open channels is bounded', () => {
  const udp = createUdpAudio({ maxChannels: 2, logger: silent })
  udp.open({})
  udp.open({})
  assert.throws(() => udp.open({}), /too many/)
})
