// 校时与对齐：把回绕计数换算成班次秒，判定指向覆盖与同一潮浪。
//
// 时间来源分两级：
// - synced：环境盒校时触发给出（设备计数 ↔ 参考时刻）锚点，误差 clockSyncErrorMs；
//   两个锚点之间按线性插值，块计数 u 的时刻 t(u) = T1 + (u-c1)*cadence。
// - tick-only：只有设备本机回绕秒，误差为数秒，只能支撑不带相位承诺的近似混音。

export function unwrapNext(raw, prevU) {
  if (prevU == null) return raw
  return raw + 65536 * Math.round((prevU - raw) / 65536)
}

// 把校时触发整理成某设备的锚点线 [{ T, c, syncId }]，计数同样按回绕展开
export function anchorLine(syncs, deviceId, counterIndex) {
  const line = []
  let prevC = null
  for (const sync of syncs) {
    const raw = sync.counts[deviceId]
    if (raw == null) continue
    const c = unwrapNext(raw, prevC)
    prevC = c
    line.push({ T: sync.reference, c, syncId: sync.trigger, wind: sync.wind, direction: sync.direction })
  }
  return line
}

// 相邻锚点构成校时括号，给出每块秒数
export function cadencePairs(anchors) {
  const pairs = []
  for (let i = 0; i + 1 < anchors.length; i++) {
    const a = anchors[i]
    const b = anchors[i + 1]
    if (b.c > a.c && b.T > a.T) {
      pairs.push({ T1: a.T, c1: a.c, T2: b.T, c2: b.c, cadence: (b.T - a.T) / (b.c - a.c), syncA: a.syncId, syncB: b.syncId })
    }
  }
  return pairs
}

// 计数 u 的起点时刻；返回 { t, pair } 或 null（括号之外）
export function counterStart(pairs, u) {
  for (const pair of pairs) {
    if (u >= pair.c1 && u <= pair.c2) return { t: pair.T1 + (u - pair.c1) * pair.cadence, pair }
  }
  return null
}

// 为单设备排出带时刻的块序列。
// frames: [{ u, raw, reference, arrival, values }]（已按到达序展开计数）
export function timeBlocks(deviceId, frames, anchors, site, device) {
  const pairs = cadencePairs(anchors)
  const hint = site.cadenceSeconds?.[deviceId] ?? 1
  const errSync = site.clockSyncErrorMs
  const errTick = (device.clock?.errorSeconds ?? 1) * 1000
  return frames.map(frame => {
    const start = counterStart(pairs, frame.u)
    if (start) {
      // 终点用同一对括号的节拍推下一块起点，保持括号内稳定
      const next = counterStart(pairs, frame.u + 1)
      const t1 = next ? next.t : start.t + start.pair.cadence
      return { ...frame, device: deviceId, t0: start.t, t1, quality: 'synced', errMs: errSync, anchors: [start.pair.syncA, start.pair.syncB] }
    }
    const single = anchors.find(anchor => anchor.c === frame.u)
    if (single) {
      return { ...frame, device: deviceId, t0: single.T, t1: single.T + hint, quality: 'synced', errMs: errSync, anchors: [single.syncId] }
    }
    // 括号之外：只能用设备本机秒粗排，不给相位承诺
    return { ...frame, device: deviceId, t0: frame.reference, t1: frame.reference + hint, quality: 'tick-only', errMs: errTick, anchors: [] }
  })
}

// 指向覆盖：来件方向区间必须完整落在声源覆盖内
export function bearingCovered(sourceBearing, requestBearing) {
  if (!requestBearing) return true
  return requestBearing[0] >= sourceBearing[0] && requestBearing[1] <= sourceBearing[1]
}

export function pierDistance(site, pierA, pierB) {
  const a = site.piers[pierA]
  const b = site.piers[pierB]
  if (!a || !b) return 0
  return Math.hypot(a[0] - b[0], a[1] - b[1])
}

// 两台接收端之间同一潮浪的最大到时差（秒）
export function maxInterArrivalSeconds(site, deviceA, deviceB) {
  const pierA = site.sources[deviceA]?.pier
  const pierB = site.sources[deviceB]?.pier
  const [, hi] = site.propagationMsPerMeter
  return pierDistance(site, pierA, pierB) * hi / 1000
}

// 跨源拼接的不确定度（毫秒）：同一校时触发同时锁定两端计数时只计一次校时误差
export function spliceErrMs(site, buoyDistanceDm, sharedAnchor) {
  const [lo, hi] = site.propagationMsPerMeter
  return (sharedAnchor ? 1 : 2) * site.clockSyncErrorMs + (buoyDistanceDm / 10) * (hi - lo)
}

// 把两端可能重叠的块并为同一潮浪：重叠音频不允许当作两个独立潮浪。
// 判定按各校时刻外扩（计时误差 + 端间最大到时差）后的区间相交即并。
export function buildWaves(blocks, site) {
  const sorted = [...blocks].sort((a, b) => a.t0 - b.t0 || a.device.localeCompare(b.device) || a.u - b.u)
  const waves = []
  for (const block of sorted) {
    const pad = block.errMs / 1000
    let wave = waves.at(-1)
    const joins = wave && (
      (block.device === wave.lastDevice && block.u === wave.lastU + 1) ||
      block.t0 - pad <= wave.t1 + maxInterArrivalSeconds(site, wave.lastDevice, block.device) + wave.lastPad
    )
    if (!joins) {
      wave = { id: 'wave-' + (waves.length + 1), t0: block.t0 - pad, t1: block.t1 + pad, devices: new Set(), blocks: [], lastDevice: block.device, lastU: block.u, lastPad: pad }
      waves.push(wave)
    }
    wave.t1 = Math.max(wave.t1, block.t1 + pad)
    wave.devices.add(block.device)
    wave.blocks.push(block)
    wave.lastDevice = block.device
    wave.lastU = block.u
    wave.lastPad = pad
  }
  return waves.map(({ lastDevice, lastU, lastPad, ...wave }) => ({ ...wave, devices: [...wave.devices] }))
}
