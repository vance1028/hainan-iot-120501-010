import assert from 'node:assert/strict'
import { test } from 'node:test'
import { unwrapNext, anchorLine, cadencePairs, timeBlocks, bearingCovered, spliceErrMs, buildWaves } from '../src/align.mjs'
import { Spool, SpoolError } from '../src/spool.mjs'
import { Store } from '../src/store.mjs'
import { readFile } from 'node:fs/promises'

const read = async name => JSON.parse(await readFile(new URL('../data/' + name, import.meta.url), 'utf8'))
const venueFile = await read('venue.json')
const site = venueFile.venue

test('回绕计数按最近倍数展开，迟到块与补发都能落位', () => {
  assert.equal(unwrapNext(65533, null), 65533)
  assert.equal(unwrapNext(65534, 65533), 65534)
  assert.equal(unwrapNext(0, 65534), 65536)
  assert.equal(unwrapNext(65535, 65536), 65535) // 迟到的旧块
  assert.equal(unwrapNext(1, 65535), 65537)
  assert.equal(unwrapNext(65535, 65537), 65535) // 备用端补发同一块
})

test('校时括号内插值，括号外退回本机秒', () => {
  const syncs = [
    { reference: 6, trigger: 81, counts: { bridge: 65533, buoy: 732 }, direction: 1, wind: [1, 4] },
    { reference: 53, trigger: 82, counts: { bridge: 1, buoy: 735 }, direction: 2, wind: [3, 8] },
  ]
  const anchors = anchorLine(syncs, 'bridge')
  assert.deepEqual(anchors.map(a => a.c), [65533, 65537])
  const pairs = cadencePairs(anchors)
  assert.equal(pairs.length, 1)
  assert.ok(Math.abs(pairs[0].cadence - 11.75) < 1e-9)
  const device = venueFile.devices.find(d => d.id === 'bridge')
  const frames = [
    { u: 65533, raw: 65533, reference: 11, arrival: 11, values: [] },
    { u: 65534, raw: 65534, reference: 19, arrival: 19, values: [] },
    { u: 65538, raw: 2, reference: 70, arrival: 70, values: [] },
  ]
  const blocks = timeBlocks('bridge', frames, anchors, site, device)
  assert.equal(blocks[0].quality, 'synced')
  assert.ok(Math.abs(blocks[0].t0 - 6) < 1e-9)
  assert.ok(Math.abs(blocks[1].t0 - 17.75) < 1e-9)
  assert.equal(blocks[2].quality, 'tick-only') // 括号之外不给相位承诺
  assert.equal(blocks[2].errMs, 2000)
})

test('指向覆盖必须完整落在声源范围内', () => {
  assert.equal(bearingCovered([25, 95], [37, 46]), true)
  assert.equal(bearingCovered([71, 160], [37, 46]), false)
  assert.equal(bearingCovered([71, 160], [78, 97]), true)
  assert.equal(bearingCovered([25, 95], null), true)
})

test('拼接不确定度随锚距与共享校时而变', () => {
  const shared = spliceErrMs(site, 150, true)
  const apart = spliceErrMs(site, 150, false)
  assert.ok(shared < 18) // 同一触发锁定两端：9 + 15*0.07
  assert.ok(apart > shared)
  assert.ok(spliceErrMs(site, 220, true) > shared)
})

test('循环带保护一小段，随后落入的数据无法留下', () => {
  const spool = new Spool(site.spool.bridge)
  const mask = spool.checkSlots([1, 2])
  assert.equal(mask, 0b110)
  spool.confirmLock(mask, 'task-b', 50)
  assert.equal(spool.swallow(64, 65537, 1), false) // 槽 5 未保护
  assert.equal(spool.swallow(76, 65539, 3), true)  // 槽 1 受保护，丢弃
  assert.equal(spool.drops.length, 1)
  assert.equal(spool.drops[0].task, 'task-b')
  assert.throws(() => spool.confirmLock(1, 'task-a', 60), SpoolError) // 一条带同一时刻只能一个任务
  spool.confirmRelease(86)
  assert.equal(spool.lockAt(64).task, 'task-b')
  assert.equal(spool.lockAt(90), null)
})

test('循环带保护段必须连续且不超长', () => {
  const spool = new Spool(site.spool.bridge)
  assert.throws(() => spool.checkSlots([1, 3]), SpoolError)
  assert.throws(() => spool.checkSlots([0, 1, 2, 3]), SpoolError)
  assert.throws(() => spool.checkSlots([9]), SpoolError)
  assert.equal(spool.checkSlots([2, 3, 4]), 0b11100)
})

test('同一潮浪的两端记录并为一波，不作两个独立潮浪', () => {
  const device = id => venueFile.devices.find(d => d.id === id)
  const syncs = [
    { reference: 6, trigger: 81, counts: { bridge: 65533, buoy: 732 }, direction: 1, wind: [1, 4] },
    { reference: 53, trigger: 82, counts: { bridge: 1, buoy: 735 }, direction: 2, wind: [3, 8] },
  ]
  const bridge = timeBlocks('bridge', [
    { u: 65533, raw: 65533, reference: 11, arrival: 11, values: [] },
    { u: 65534, raw: 65534, reference: 19, arrival: 19, values: [] },
  ], anchorLine(syncs, 'bridge'), site, device('bridge'))
  const buoy = timeBlocks('buoy', [
    { u: 732, raw: 732, reference: 15, arrival: 15, values: [] },
  ], anchorLine(syncs, 'buoy'), site, device('buoy'))
  const waves = buildWaves([...bridge, ...buoy], site)
  assert.equal(waves.length, 1)
  assert.deepEqual([...waves[0].devices].sort(), ['bridge', 'buoy'])
})

test('备用端补发按设备/重启号/序号去重', () => {
  const store = new Store({ site, devices: venueFile.devices, requests: [] })
  const frame = { reference: 11, arrival: 11, device: 'bridge', boot: 1, sequence: 1, tick: 65531, values: [65533, 11, 17, -2, -10, 0, 1] }
  assert.equal(store.ingest(frame).added, true)
  const again = store.ingest({ ...frame, arrival: 80, gateway: 'aux' })
  assert.equal(again.added, false)
  assert.equal(again.duplicate, true)
  assert.equal(store.framesOf('bridge').length, 1)
})

test('浮标锚距见证回位才算确认', () => {
  const store = new Store({ site, devices: venueFile.devices, requests: [] })
  store.ingest({ reference: 15, device: 'buoy', boot: 1, sequence: 1, tick: 8, values: [732, 12, 16, -3, -11, 150, 88, 8] })
  assert.equal(store.anchorBackConfirmed(), false) // 既有见证窗 [16,19] 不含 15 米
  store.addMovement({ from: 66, to: 120, distance: [14.7, 15.4], witness: true })
  assert.equal(store.anchorBackConfirmed(), true)
})
