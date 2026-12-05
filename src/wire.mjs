import { createSocket } from 'node:dgram'
import { once } from 'node:events'

// 台架连线客户端：按设备表中的协议（udp/http）与现场设备通信。
// 与 bench/device.mjs 的线协议一一对应，详见《接线.md》。

const operations = ['read', 'observe', 'write', 'reboot']

export class WireError extends Error {
  constructor(message, device) {
    super(message)
    this.name = 'WireError'
    this.device = device
  }
}

function udpFrame(port, message, timeoutMs) {
  const client = createSocket('udp4')
  try {
    const reply = once(client, 'message', { signal: AbortSignal.timeout(timeoutMs) })
    client.send(message, port, '127.0.0.1')
    return reply.then(([data]) => {
      const [ok, id, boot, sequence, tick, ...values] = data.toString('ascii').trim().split(',').map(Number)
      return { ok: Boolean(ok), id, boot, sequence, tick, values }
    }).finally(() => client.close())
  } catch (error) {
    client.close()
    throw error
  }
}

async function httpFrame(port, body, timeoutMs) {
  const response = await fetch('http://127.0.0.1:' + port + '/frame', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (response.status !== 200) throw new WireError('设备应答状态 ' + response.status)
  return response.json()
}

export function connect(device, port, { timeoutMs = 1500 } = {}) {
  let requestId = 0
  const nextId = () => (requestId = (requestId + 1) & 65535)
  async function call(operation, tick, values) {
    const id = nextId()
    let frame
    try {
      frame = device.wire === 'udp'
        ? await udpFrame(port, [operations.indexOf(operation) + 1, id, ...(operation === 'read' || operation === 'reboot' ? [] : [tick, ...values])].join(','), timeoutMs)
        : await httpFrame(port, operation === 'read' || operation === 'reboot' ? { id, operation } : { id, operation, tick, values }, timeoutMs)
    } catch (error) {
      throw new WireError('设备 ' + device.id + ' 无应答: ' + error.message, device.id)
    }
    return { ...frame, device: device.id }
  }
  return {
    device,
    port,
    read: () => call('read'),
    observe: (tick, values) => call('observe', tick, values),
    write: (tick, values) => call('write', tick, values),
    reboot: () => call('reboot'),
  }
}
