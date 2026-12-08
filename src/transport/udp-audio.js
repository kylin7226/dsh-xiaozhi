/**
 * UDP 音频通道（2026-12-08，三档：MQTT + UDP 传输）。
 *
 * 数据包格式与加密方式对照 78/xiaozhi-esp32 `main/protocols/mqtt_protocol.cc`
 * （`SendAudio` 与 UDP 接收回调，2026-12-08 读源码确认）：
 *
 *   |type 1B|flags 1B|payload_len 2B|ssrc 4B|timestamp 4B|sequence 4B|payload|
 *
 *   - 全部多字节字段为网络字节序；`type` 固定 0x01；
 *   - **这 16 字节包头同时就是 AES-128-CTR 的初始向量**，密钥是 MQTT 握手下发的 16 字节；
 *   - 包头的 type / flags / ssrc 取自握手下发的 `nonce` 的第 0、1、4–7 字节，
 *     其余字段每个包不同——所以 `nonce` 的第 0 字节必须是 0x01，否则对端会当成坏包丢弃；
 *   - 序号单调递增：接收方丢弃序号不大于上一次的包（防重放），中间丢包只告警、照常处理。
 *
 * 服务端靠包头的 type/flags/ssrc 找到对应的会话，并从第一个包记住设备的地址
 * （固件没有单独的 UDP 握手，直接往握手时拿到的地址发包）；之后只接受这个地址发来的包。
 *
 * **音频包没有完整性校验**：AES-CTR 只保证别人听不懂，不保证包没被篡改，
 * 用错密钥解密只会得到乱码而不会报错（固件同样如此）。会话标识是随机 4 字节，
 * 地址绑定只是减少误收，不能当作鉴权。
 */

import dgram from 'node:dgram'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

const HEADER_SIZE = 16
const AUDIO_TYPE = 0x01

/** 生成本次音频通道的密钥与 nonce：nonce 的第 0 字节固定为包类型 0x01。 */
export function createChannelSecrets() {
  const key = randomBytes(16)
  const nonce = randomBytes(16)
  nonce[0] = AUDIO_TYPE
  nonce[1] = 0
  return { key, nonce }
}

/** 按固件格式封一个音频包并加密（导出给单测）。 */
export function encodeAudioPacket({ key, nonce, payload, timestamp, sequence }) {
  if (payload.length > 0xffff) throw new Error('udp audio: payload too large')
  const header = Buffer.from(nonce)
  header.writeUInt16BE(payload.length, 2)
  header.writeUInt32BE(timestamp >>> 0, 8)
  header.writeUInt32BE(sequence >>> 0, 12)
  const cipher = createCipheriv('aes-128-ctr', key, header)
  return Buffer.concat([header, cipher.update(payload), cipher.final()])
}

/** 解析并解密一个音频包；坏包返回 null 并给出原因。 */
export function decodeAudioPacket(buffer, channel) {
  if (buffer.length < HEADER_SIZE) return { error: 'too short' }
  if (buffer[0] !== AUDIO_TYPE) return { error: `unexpected type ${buffer[0]}` }
  const payloadLength = buffer.readUInt16BE(2)
  if (buffer.length !== HEADER_SIZE + payloadLength) return { error: 'length mismatch' }
  // 包头里来自 nonce 的几位必须与握手下发的一致，否则不是这条通道的包。
  if (
    buffer[1] !== channel.nonce[1] ||
    buffer.readUInt32BE(4) !== channel.nonce.readUInt32BE(4)
  ) {
    return { error: 'channel mismatch' }
  }
  const timestamp = buffer.readUInt32BE(8)
  const sequence = buffer.readUInt32BE(12)
  try {
    const decipher = createDecipheriv('aes-128-ctr', channel.key, buffer.subarray(0, HEADER_SIZE))
    const payload = Buffer.concat([decipher.update(buffer.subarray(HEADER_SIZE)), decipher.final()])
    return { payload, timestamp, sequence }
  } catch {
    return { error: 'decrypt failed' }
  }
}

/**
 * @param {object} options
 * @param {number} [options.port] 监听端口（0 = 随机）
 * @param {string} [options.host] 监听地址
 * @param {number} [options.maxPacketBytes] 单个数据报的上限
 * @param {number} [options.maxChannels] 同时打开的音频通道上限
 * @param {object} [options.logger]
 */
export function createUdpAudio({
  port = 8888,
  host = '0.0.0.0',
  maxPacketBytes = 4_096,
  maxChannels = 256,
  logger = {},
  clock = () => Date.now(),
} = {}) {
  let socket = null
  const channels = new Set()

  function find(buffer) {
    for (const channel of channels) {
      if (
        !channel.closed &&
        buffer[0] === channel.nonce[0] &&
        buffer[1] === channel.nonce[1] &&
        buffer.readUInt32BE(4) === channel.nonce.readUInt32BE(4)
      ) {
        return channel
      }
    }
    return null
  }

  return {
    get port() {
      return socket?.address()?.port ?? 0
    },
    get channelCount() {
      return channels.size
    },
    async listen() {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
      socket.on('message', (buffer, remote) => {
        if (buffer.length > maxPacketBytes) return
        const channel = find(buffer)
        if (!channel) return
        // 只认第一个包的来源地址：别的地址即使拿着同样的标识发来的包也不收。
        if (channel.remote && (channel.remote.address !== remote.address || channel.remote.port !== remote.port)) {
          logger.warn?.(`dsh-xiaozhi: udp audio packet from unexpected peer ${remote.address}:${remote.port}`)
          return
        }
        channel.lastSeenAt = clock()
        channel.remote = remote
        const packet = decodeAudioPacket(buffer, channel)
        if (packet.error) {
          logger.warn?.(`dsh-xiaozhi: udp audio packet dropped (${packet.error})`)
          return
        }
        if (packet.sequence <= channel.receiveSequence) return
        if (channel.receiveSequence !== 0 && packet.sequence !== channel.receiveSequence + 1) {
          logger.warn?.(
            `dsh-xiaozhi: udp audio sequence gap: got ${packet.sequence}, expected ${channel.receiveSequence + 1}`,
          )
        }
        channel.receiveSequence = packet.sequence
        try {
          channel.onPacket?.(packet.payload, packet.timestamp)
        } catch (error) {
          logger.warn?.(`dsh-xiaozhi: udp audio handler failed: ${error?.message ?? error}`)
        }
      })
      socket.on('error', (error) => logger.warn?.(`dsh-xiaozhi: udp audio socket error: ${error.message}`))
      await new Promise((resolve, reject) => {
        socket.once('error', reject)
        socket.bind(port, host, () => {
          socket.off('error', reject)
          resolve()
        })
      })
      logger.info?.(`dsh-xiaozhi: udp audio listening on ${host}:${socket.address().port}`)
      return socket.address().port
    },

    /** 打开一条音频通道；`onPacket(payload, timestamp)` 收到的是解密后的 Opus 帧。 */
    open({ onPacket } = {}) {
      if (channels.size >= maxChannels) throw new Error('udp audio: too many open channels')
      const { key, nonce } = createChannelSecrets()
      const channel = {
        key,
        nonce,
        remote: null,
        sendSequence: 0,
        receiveSequence: 0,
        lastSeenAt: clock(),
        closed: false,
        onPacket,
      }
      channels.add(channel)
      return channel
    },

    /** 下发一帧音频；设备地址还没出现（它还没发过包）时丢弃，不盲发。 */
    send(channel, payload) {
      if (!socket || channel.closed || !channel.remote) return false
      channel.sendSequence += 1
      const packet = encodeAudioPacket({
        key: channel.key,
        nonce: channel.nonce,
        payload,
        timestamp: clock(),
        sequence: channel.sendSequence,
      })
      socket.send(packet, channel.remote.port, channel.remote.address)
      return true
    },

    close(channel) {
      channel.closed = true
      channels.delete(channel)
    },

    /** 握手里要告诉设备的 `key` / `nonce`（十六进制）。 */
    describe(channel) {
      return { key: channel.key.toString('hex').toUpperCase(), nonce: channel.nonce.toString('hex').toUpperCase() }
    },

    closeAll() {
      for (const channel of [...channels]) this.close(channel)
      if (socket) {
        socket.close()
        socket = null
      }
    },
  }
}
