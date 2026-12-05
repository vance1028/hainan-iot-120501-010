import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { startDevice } from '../bench/device.mjs'
import { createService } from '../src/service.mjs'

// 一班完整流程：短观测已开始 → 第二组窄指向来件 → 锁定循环带 →
// 首组换新声源接续 → 锚距确认回位 → 混音核对 → 下一段观察。
// 全部在合成台架上真实读写，场地不录真实路人。

const read = async name => JSON.parse(await readFile(new URL('../data/' + name, import.meta.url), 'utf8'))
const venue = await read('venue.json')

async function post(port, path, body) {
  const response = await fetch('http://127.0.0.1:' + port + path, { method: 'POST', body: JSON.stringify(body) })
  return { status: response.status, body: await response.json() }
}
async function get(port, path) {
  const response = await fetch('http://127.0.0.1:' + port + path)
  return { status: response.status, body: await response.json() }
}

test('一班观察的完整办理', { timeout: 20000 }, async () => {
  const servers = []
  for (const device of venue.devices) servers.push(await startDevice(device, 0))
  const ports = Object.fromEntries(venue.devices.map((device, i) => [device.id, servers[i].address().port]))
  const service = await createService({
    venuePath: 'data/venue.json',
    shiftPath: 'data/shift.json',
    devicePorts: ports,
  })
  const listenClient = async () => (await fetch('http://127.0.0.1:' + ports.listen + '/frame', {
    method: 'POST', body: JSON.stringify({ id: 1, operation: 'read' }),
  })).json()
  const C = service.consolePort
  const P = service.playerPort
  const requestsOf = async () => (await get(P, '/player/requests')).body.requests
  const stateOf = async id => (await requestsOf()).find(r => r.id === id)
  // 工程台注入应当被设备接受；拒绝时立即报错而不是静默继续
  const inject = async (path, body) => {
    const r = await post(C, path, body)
    assert.equal(r.status, 200, path + ' -> ' + JSON.stringify(r.body))
    return r
  }

  try {
    // —— 短观测已经开始：校时触发与最早可辨的潮声块陆续到达 ——
    let r = await inject('/console/sync', { at: 6, values: [81, 65533, 732, 1, 1, 4] })
    await inject('/console/block', { device: 'bridge', at: 11, values: [65533, 11, 17, -2, -10, 0, 1] })
    await inject('/console/block', { device: 'buoy', at: 15, values: [732, 12, 16, -3, -11, 150, 88, 8] })
    await inject('/console/block', { device: 'bridge', at: 19, values: [65534, 14, 16, 2, -4, 0, 1] })
    await inject('/console/block', { device: 'bridge', at: 37, values: [0, 15, 12, -4, -9, 0, 1] })
    await inject('/console/block', { device: 'bridge', at: 40, values: [65535, 13, 14, -1, -6, 0, 1] })

    // 校时括号尚未闭合：已采得但未校时，只能播不带相位承诺的近似混音
    let morning = await stateOf('class-morning')
    assert.equal(morning.state, 'mix-only')
    assert.ok(morning.unconfirmed.some(g => g.reasons.includes('uncalibrated')))

    // 白天游客混音：播放并留下出处，但不赋予课程引用资格
    r = await post(P, '/player/play', { request: 'boardwalk-listen' })
    assert.equal(r.status, 200)
    assert.equal(r.body.play.mode, 'mix')
    assert.equal(r.body.play.phaseCommitment, false)
    assert.ok(r.body.play.sources.length > 0)
    let listen = await listenClient()
    assert.deepEqual(listen.values, [73, 1, 1, 65533, 0, 1])
    assert.equal((await get(P, '/player/citations')).body.citations.length, 0)
    r = await post(P, '/player/complete', { request: 'boardwalk-listen' })
    assert.equal(r.status, 409) // 混音来件不能引用

    await inject('/console/block', { device: 'buoy', at: 46, values: [733, 14, 17, 2, -5, 220, 109, 8] })

    // —— 第二组窄指向来件已在队列；短时锁住已采得但未校时的开头 ——
    r = await inject('/console/lock', { slots: [1, 2], task: 'bridge-class', at: 50 })
    assert.equal(r.body.echo.values[5], 0b110) // 真实台架读写确认
    r = await post(C, '/console/lock', { slots: [4], task: 'class-morning', at: 51 })
    assert.equal(r.status, 409) // 一条循环带同一时刻只能为一个任务锁定

    // 第二次校时触发闭合括号，开头转为可引用，方向换到 2
    await inject('/console/sync', { at: 53, values: [82, 1, 735, 2, 3, 8] })
    morning = await stateOf('class-morning')
    assert.equal(morning.state, 'continuous-bridge')
    assert.equal(morning.tapeBlocked, true) // 循环带正为别的任务锁定
    let bridgeClass = await stateOf('bridge-class')
    assert.equal(bridgeClass.state, 'continuous-bridge')
    assert.equal(bridgeClass.tapeBlocked, false)

    await inject('/console/block', { device: 'buoy', at: 58, values: [735, 15, 13, -3, -9, 172, 103, 9] })

    // 锚距未确认变回前，浮标声不能替旧盒覆盖；首组只能播近似混音
    morning = await stateOf('class-morning')
    assert.equal(morning.state, 'mix-only')
    assert.ok(morning.unconfirmed.some(g => g.reasons.includes('buoy-anchor-unconfirmed')))

    // 为第二组确认桥下入口（共同前缀，部分引用）
    r = await post(P, '/player/cite', { request: 'bridge-class', span: [6, 29.5] })
    assert.equal(r.status, 200)
    assert.equal(r.body.citation.full, false)
    assert.deepEqual(r.body.citation.sources, ['bridge'])
    assert.deepEqual(r.body.citation.calibration.syncs, [81, 82])

    // 锁定窗口内到达的块仍落带，但只计入锁定任务
    await inject('/console/block', { device: 'bridge', at: 64, values: [1, 13, 10, -1, -7, 6, 1] })

    // 锚距见证回位：新声学来源获准接续
    await inject('/console/move', { at: 68, from: 66, to: 120, distance: [14.7, 15.4], witness: true })
    await inject('/console/block', { device: 'buoy', at: 70, values: [736, 16, 14, -2, -6, 151, 101, 9] })
    await inject('/console/block', { device: 'bridge', at: 71, values: [2, 16, 11, 3, -2, 6, 1] })
    await inject('/console/sync', { at: 74, values: [83, 4, 738, 2, 2, 6] })

    // 保护期间随后来的数据落在受保护槽位：无法留下
    r = await inject('/console/block', { device: 'bridge', at: 76, values: [3, 12, 15, -5, -8, 6, 1] })
    assert.equal(r.body.ingested.dropped, true)
    await inject('/console/block', { device: 'buoy', at: 77, values: [737, 15, 16, -1, -4, 152, 100, 9] })
    r = await inject('/console/block', { device: 'bridge', at: 79, values: [4, 11, 13, -3, -5, 6, 1] })
    assert.equal(r.body.ingested.dropped, true)
    await inject('/console/block', { device: 'buoy', at: 80, values: [738, 13, 15, -2, -6, 150, 102, 9] })

    // 首组经确认后的浮标接续，覆盖到允许时长之内
    morning = await stateOf('class-morning')
    assert.equal(morning.state, 'dry-complete')
    r = await post(P, '/player/complete', { request: 'class-morning' })
    assert.equal(r.status, 200)
    const citation = r.body.citation
    assert.equal(citation.full, true)
    assert.deepEqual(citation.span, [6, 78])
    assert.deepEqual(citation.sources, ['bridge', 'buoy'])
    assert.ok(citation.spliceMaxMs <= 18) // 允许时长内接续
    assert.deepEqual(citation.wind, [1, 8])
    assert.equal(citation.synthetic, true)
    listen = await listenClient()
    assert.deepEqual(listen.values, [71, 2, 2, 65533, 0, 1])

    // —— 释放循环带，滚动捕获恢复 ——
    r = await inject('/console/release', { at: 86 })
    assert.equal(r.status, 200)
    assert.equal(r.body.echo.values[5], 0)
    r = await inject('/console/block', { device: 'bridge', at: 90, values: [5, 14, 12, -4, -7, 0, 1] })
    assert.equal(r.body.ingested.added, true)

    // 第二组整段无法完成：锁定窗口的丢弃留下不可填的缺口，但入口已确认
    r = await post(P, '/player/complete', { request: 'bridge-class' })
    assert.equal(r.status, 409)
    assert.ok(r.body.evaluation.unconfirmed.some(g => g.reasons.includes('tape-drop')))
    assert.deepEqual(r.body.evaluation.citableSpans[0].t0, 6)
    assert.ok(Math.abs(r.body.evaluation.citableSpans[0].t1 - 67) < 1e-9)

    // 下一次允许开的观察
    const next = (await get(P, '/player/next')).body.items
    assert.equal(next.find(i => i.request === 'class-morning').status, 'complete')
    assert.equal(next.find(i => i.request === 'bridge-class').status, 'closed')
    assert.equal(next.find(i => i.request === 'new-shore').status, 'openable')

    // —— 新岸组：方向落在浮标覆盖内，延续采集至本次结束 ——
    await inject('/console/block', { device: 'buoy', at: 83, values: [739, 14, 15, -2, -5, 150, 99, 9] })
    await inject('/console/block', { device: 'buoy', at: 90, values: [740, 15, 14, -3, -4, 152, 98, 9] })
    await inject('/console/sync', { at: 95, values: [84, 7, 741, 2, 2, 5] })
    await inject('/console/block', { device: 'buoy', at: 97, values: [741, 16, 13, -1, -5, 149, 101, 9] })
    // 延续采集进行中：连续但尚未到本次结束
    assert.equal((await stateOf('new-shore')).state, 'continuous-substituted')
    await inject('/console/block', { device: 'buoy', at: 105, values: [742, 14, 16, -4, -3, 151, 100, 9] })
    await inject('/console/sync', { at: 109, values: [85, 9, 742, 2, 1, 3] })
    r = await post(P, '/player/complete', { request: 'new-shore' })
    assert.equal(r.status, 200)
    assert.deepEqual(r.body.citation.sources, ['buoy'])
    assert.equal(r.body.citation.span[1], 111)

    // 同一潮浪不作两个独立潮浪；出处可核对
    const segments = (await get(P, '/player/segments')).body
    const firstWave = segments.waves[0]
    assert.deepEqual([...firstWave.devices].sort(), ['bridge', 'buoy'])
    assert.equal(segments.drops.length, 2)

    // 已播混音可核对当时来源，但不带来引用资格
    const plays = (await get(P, '/player/plays')).body.plays
    const tourist = plays.find(p => p.request === 'boardwalk-listen')
    assert.ok(tourist.sources.some(s => s.blocks.some(b => b.device === 'bridge')))
    assert.equal(tourist.citation, null)
    const citations = (await get(P, '/player/citations')).body.citations
    assert.ok(citations.every(c => c.request !== 'boardwalk-listen'))
    assert.deepEqual(citations.map(c => c.request).sort(), ['bridge-class', 'class-morning', 'new-shore'])
  } finally {
    await service.close()
    await Promise.all(servers.map(server => new Promise(resolve => {
      if (server.close) server.close(resolve)
      else resolve()
    })))
  }
})

test('轮询接入外部注入，锁定回写不重复计块', { timeout: 20000 }, async () => {
  const servers = []
  for (const device of venue.devices) servers.push(await startDevice(device, 0))
  const ports = Object.fromEntries(venue.devices.map((device, i) => [device.id, servers[i].address().port]))
  const service = await createService({
    venuePath: 'data/venue.json',
    shiftPath: 'data/shift.json',
    devicePorts: ports,
    pollIntervalMs: 30,
  })
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  try {
    // 现场人员绕过工程台，直接在设备上注入观测
    const { connect } = await import('../src/wire.mjs')
    const bridge = connect(venue.devices.find(d => d.id === 'bridge'), ports.bridge)
    await bridge.observe(65531, [65533, 11, 17, -2, -10, 0, 1])
    await wait(120)
    assert.equal(service.store.framesOf('bridge').length, 1)
    // 锁定回写会改写寄存器并推进序号，轮询读到同一块不得重复接入
    const r = await post(service.consolePort, '/console/lock', { slots: [1], task: 'bridge-class', at: 20 })
    assert.equal(r.status, 200)
    await wait(120)
    assert.equal(service.store.framesOf('bridge').length, 1)
    assert.equal(service.spool.lockMask, 0b10)
  } finally {
    await service.close()
    await Promise.all(servers.map(server => new Promise(resolve => {
      if (server.close) server.close(resolve)
      else resolve()
    })))
  }
})
