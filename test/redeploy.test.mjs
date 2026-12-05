import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { startDevice } from '../bench/device.mjs'
import { createService } from '../src/service.mjs'

// 地点重新布设后，桥下又来一组新请求：换场地文件与来件文件，整套办理仍能使用。

const read = async name => JSON.parse(await readFile(new URL('../data/' + name, import.meta.url), 'utf8'))
const venue = await read('venue2.json')

async function post(port, path, body) {
  const response = await fetch('http://127.0.0.1:' + port + path, { method: 'POST', body: JSON.stringify(body) })
  return { status: response.status, body: await response.json() }
}
async function get(port, path) {
  const response = await fetch('http://127.0.0.1:' + port + path)
  return { status: response.status, body: await response.json() }
}

test('重新布设后整套办理仍能使用', { timeout: 20000 }, async () => {
  const servers = []
  for (const device of venue.devices) servers.push(await startDevice(device, 0))
  const ports = Object.fromEntries(venue.devices.map((device, i) => [device.id, servers[i].address().port]))
  const service = await createService({
    venuePath: 'data/venue2.json',
    shiftPath: 'data/shift2.json',
    devicePorts: ports,
  })
  const C = service.consolePort
  const P = service.playerPort

  try {
    let r = await post(C, '/console/sync', { at: 4, values: [1, 100, 300, 1, 0, 2] })
    assert.equal(r.status, 200)
    await post(C, '/console/block', { device: 'bridge', at: 6, values: [100, 8, 9, -1, -3, 0, 1] })
    await post(C, '/console/block', { device: 'buoy', at: 7, values: [300, 7, 9, -2, -4, 90, 60, 1] })
    await post(C, '/console/block', { device: 'bridge', at: 10, values: [101, 9, 8, -2, -2, 0, 1] })

    // 新场地的下一段观察允许开启
    let next = (await get(P, '/player/next')).body.items
    assert.equal(next.find(i => i.request === 'pier-class').status, 'openable')

    // 游客混音照播，出处照记
    r = await post(P, '/player/play', { request: 'pier-walk' })
    assert.equal(r.status, 200)
    assert.equal(r.body.play.mode, 'mix')

    await post(C, '/console/block', { device: 'bridge', at: 14, values: [102, 8, 10, -1, -4, 0, 1] })
    await post(C, '/console/block', { device: 'bridge', at: 18, values: [103, 10, 9, -3, -2, 0, 1] })
    await post(C, '/console/sync', { at: 20, values: [2, 103, 302, 1, 0, 3] })

    // 新循环带（4 槽、最多保护 2 槽）同样一轮真实台架操作锁住再释放
    r = await post(C, '/console/lock', { slots: [0], task: 'pier-class', at: 22 })
    assert.equal(r.status, 200)
    assert.equal(r.body.echo.values[5], 1)
    r = await post(C, '/console/release', { at: 26 })
    assert.equal(r.status, 200)

    await post(C, '/console/block', { device: 'bridge', at: 28, values: [104, 9, 9, -2, -3, 0, 1] })
    await post(C, '/console/block', { device: 'bridge', at: 32, values: [105, 10, 8, -4, -2, 0, 1] })
    await post(C, '/console/block', { device: 'bridge', at: 34, values: [106, 8, 11, -1, -5, 0, 1] })
    await post(C, '/console/sync', { at: 36, values: [3, 107, 304, 1, 0, 2] })
    await post(C, '/console/block', { device: 'bridge', at: 38, values: [107, 11, 9, -2, -4, 0, 1] })

    // 桥下新请求完成整段干声，可引用
    r = await post(P, '/player/complete', { request: 'pier-class' })
    assert.equal(r.status, 200)
    assert.equal(r.body.citation.full, true)
    assert.deepEqual(r.body.citation.span, [4, 40])
    assert.deepEqual(r.body.citation.sources, ['bridge'])
    assert.equal(r.body.citation.calibration.errorMs, 6)

    // 释放及时，循环带没有丢弃；混音仍无引用资格
    const state = (await get(C, '/console/state')).body
    assert.equal(state.spool.drops.length, 0)
    r = await post(P, '/player/complete', { request: 'pier-walk' })
    assert.equal(r.status, 409)
  } finally {
    await service.close()
    await Promise.all(servers.map(server => new Promise(resolve => {
      if (server.close) server.close(resolve)
      else resolve()
    })))
  }
})
