import { unwrapNext } from './align.mjs'

// 接入存储：现场观测、校时触发、位移窗口、来件、播放与引用记录。
// 只收合成台架数据，场地不录真实路人。

export class Store {
  constructor({ site, devices, requests }) {
    this.site = site
    this.devices = new Map(devices.map(device => [device.id, device]))
    this.requests = requests
    this.frames = new Map()        // deviceId -> [frame]
    this.seen = new Set()          // device/boot/sequence 去重（备用端补发同键）
    this.waveSeen = new Set()      // device/boot/展开块号 去重（寄存器重写回报同一块）
    this.unwrapState = new Map()   // deviceId -> { boot, prevU }
    this.syncs = []                // 校时触发
    this.movements = [...(site.movement ?? [])]
    this.plays = []
    this.citations = []
    this.drops = []                // 循环带丢弃（由服务在接入时登记）
    this.now = 0
    this.playSegment = 0           // 接收端声段号
  }

  device(id) {
    return this.devices.get(id)
  }

  framesOf(id) {
    return this.frames.get(id) ?? []
  }

  advance(at) {
    if (Number.isFinite(at)) this.now = Math.max(this.now, at)
    return this.now
  }

  // 登记一条观测。返回 { added, duplicate?, dropped?, u? }
  ingest({ reference, arrival = reference, device: deviceId, boot, sequence, tick, values, gateway = 'primary' }, spool) {
    const device = this.devices.get(deviceId)
    if (!device) return { added: false, reason: 'unknown-device' }
    const key = [deviceId, boot, sequence].join('/')
    if (this.seen.has(key)) return { added: false, duplicate: true }
    this.seen.add(key)
    this.advance(reference)

    if (device.channel === 'sync') {
      const sync = {
        reference, arrival, tick, gateway,
        trigger: values[0],
        counts: { bridge: values[1], buoy: values[2] },
        direction: values[3],
        wind: [values[4], values[5]],
      }
      this.syncs.push(sync)
      this.syncs.sort((a, b) => a.reference - b.reference)
      return { added: true, sync }
    }

    let u
    if (device.channel === 'wave') {
      const state = this.unwrapState.get(deviceId)
      const prev = state && state.boot === boot ? state.prevU : null
      u = unwrapNext(values[0], prev)
      this.unwrapState.set(deviceId, { boot, prevU: u })
      // 寄存器被重写（如锁定回写）会再次报出同一块，不重复接入
      const waveKey = [deviceId, boot, u].join('/')
      if (this.waveSeen.has(waveKey)) return { added: false, duplicate: true, u }
      // 旧水听盒的循环带：落入受保护槽位的随后数据无法留下
      if (spool && deviceId === 'bridge' && spool.swallow(reference, u, values[0])) {
        const drop = { at: reference, device: deviceId, u, raw: values[0], slot: spool.slotFor(u), task: spool.task }
        this.drops.push(drop)
        return { added: false, dropped: true, u, slot: drop.slot }
      }
      this.waveSeen.add(waveKey)
    }

    const frame = { reference, arrival, device: deviceId, boot, sequence, tick, values: [...values], gateway, u, raw: values[0] }
    const list = this.frames.get(deviceId) ?? []
    list.push(frame)
    this.frames.set(deviceId, list)
    return { added: true, u }
  }

  addMovement({ from, to, distance, witness }) {
    const movement = { from, to, distance, witness: Boolean(witness) }
    this.movements.push(movement)
    this.movements.sort((a, b) => a.from - b.from)
    return movement
  }

  currentDirection() {
    const sync = [...this.syncs].reverse().find(s => s.reference <= this.now)
    return sync ? sync.direction : 0
  }

  // 浮标锚距是否已被见证回位：存在见证窗口覆盖本段记录起点的锚距
  anchorBackConfirmed() {
    const first = this.framesOf('buoy')[0]
    if (!first) return false
    const anchorMeters = first.values[5] / 10
    return this.movements.some(w => w.witness && w.distance[0] <= anchorMeters && anchorMeters <= w.distance[1])
  }

  recordPlay(play) {
    this.playSegment += 1
    const record = { ...play, segment: this.playSegment }
    this.plays.push(record)
    return record
  }

  recordCitation(citation) {
    this.citations.push(citation)
    return citation
  }
}
