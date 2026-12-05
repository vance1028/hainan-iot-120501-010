import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { connect, WireError } from './wire.mjs'
import { Store } from './store.mjs'
import { Spool, SpoolError } from './spool.mjs'
import { Planner } from './plan.mjs'

// 本地接入与播放器服务：工程台注入合成观测，播放器办理观察。
// 锁定/释放循环带必须经过一轮真实台架读写确认后才改变内部状态。

const json = (status, body) => ({ status, body })

async function serve(routes) {
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    const url = new URL(req.url, 'http://127.0.0.1')
    const route = routes[req.method + ' ' + url.pathname]
    if (!route) {
      res.writeHead(404).end(JSON.stringify({ error: 'not-found' }))
      return
    }
    let body = {}
    if (req.method === 'POST') {
      let input = ''
      for await (const data of req) {
        input += data.toString('utf8')
        if (input.length > 8192) {
          res.writeHead(413).end(JSON.stringify({ error: 'too-large' }))
          return
        }
      }
      try {
        body = input ? JSON.parse(input) : {}
      } catch {
        res.writeHead(400).end(JSON.stringify({ error: 'bad-json' }))
        return
      }
    }
    try {
      const { status, body: result } = await route(body)
      res.writeHead(status).end(JSON.stringify(result))
    } catch (error) {
      if (error instanceof WireError) res.writeHead(502).end(JSON.stringify({ error: 'device-unreachable', detail: error.message }))
      else if (error instanceof SpoolError) res.writeHead(409).end(JSON.stringify({ error: 'spool', detail: error.message }))
      else res.writeHead(500).end(JSON.stringify({ error: 'internal', detail: String(error?.message ?? error) }))
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return server
}

export async function createService({ venuePath, shiftPath, devicePorts, pollIntervalMs = 0 }) {
  const venueFile = JSON.parse(await readFile(venuePath, 'utf8'))
  const shiftFile = JSON.parse(await readFile(shiftPath, 'utf8'))
  const site = venueFile.venue
  const devices = venueFile.devices
  const store = new Store({ site, devices, requests: shiftFile.requests ?? [] })
  const spool = new Spool(site.spool.bridge)
  const planner = new Planner(store, spool)
  const clients = new Map()
  for (const device of devices) {
    const port = devicePorts[device.id]
    if (port != null) clients.set(device.id, connect(device, port))
  }

  // 设备时钟的班次秒近似值，用于注入与写入时的本机秒
  const tickFor = (device, at) => (at + (device.clock?.offset ?? 0)) & 65535

  async function inject(deviceId, values, at, gateway) {
    const device = store.device(deviceId)
    if (!device) return json(400, { error: 'unknown-device' })
    if (!Array.isArray(values) || values.length !== device.width) return json(400, { error: 'bad-width', want: device.width })
    const client = clients.get(deviceId)
    if (!client) return json(502, { error: 'device-unlinked', device: deviceId })
    const when = Number.isInteger(at) ? at : store.now
    const echo = await client.observe(tickFor(device, when), values)
    if (!echo.ok) return json(502, { error: 'device-rejected', echo })
    const ingested = store.ingest({ reference: when, arrival: when, ...echo, gateway: gateway ?? 'primary' }, spool)
    return json(200, { echo, ingested, now: store.now })
  }

  // 一轮真实台架操作：读出现值 → 写入新锁定位 → 读回核对，全部吻合才改内部状态
  async function benchLockRound(mask) {
    const client = clients.get('bridge')
    if (!client) return json(502, { error: 'device-unlinked', device: 'bridge' })
    const device = store.device('bridge')
    const before = await client.read()
    const values = [...before.values]
    values[5] = mask
    const written = await client.write(tickFor(device, store.now), values)
    if (!written.ok) return json(502, { error: 'device-rejected', echo: written })
    const confirm = await client.read()
    if (confirm.values[5] !== mask) return json(502, { error: 'lock-unconfirmed', echo: confirm })
    return { echo: confirm }
  }

  const consoleRoutes = {
    'POST /console/block': body => {
      if (!store.device(body.device) || store.device(body.device).channel !== 'wave') return json(400, { error: 'not-a-wave-device' })
      return inject(body.device, body.values, body.at, body.gateway)
    },
    'POST /console/sync': body => inject('clock', body.values, body.at, body.gateway),
    'POST /console/move': body => {
      const { from, to, distance, witness } = body
      if (![from, to].every(Number.isFinite) || !Array.isArray(distance) || distance.length !== 2) {
        return json(400, { error: 'bad-movement' })
      }
      const movement = store.addMovement({ from, to, distance, witness })
      store.advance(body.at ?? to)
      return json(200, { movement, now: store.now })
    },
    'POST /console/lock': async body => {
      const mask = spool.checkSlots(body.slots)
      if (!body.task) return json(400, { error: 'task-required' })
      if (spool.locked) return json(409, { error: 'already-locked', task: spool.task })
      const round = await benchLockRound(mask)
      if (round.error) return json(502, round)
      const at = Number.isInteger(body.at) ? body.at : store.now
      spool.confirmLock(mask, body.task, at)
      store.advance(at)
      return json(200, { echo: round.echo, lock: { mask, task: body.task, since: at } })
    },
    'POST /console/release': async body => {
      if (!spool.locked) return json(409, { error: 'not-locked' })
      const round = await benchLockRound(0)
      if (round.error) return json(502, round)
      const at = Number.isInteger(body.at) ? body.at : store.now
      const task = spool.task
      spool.confirmRelease(at)
      store.advance(at)
      return json(200, { echo: round.echo, released: { task, at } })
    },
    'POST /console/advance': body => json(200, { now: store.advance(body.at) }),
    'GET /console/state': () => json(200, {
      now: store.now,
      spool: spool.snapshot(),
      anchorBackConfirmed: store.anchorBackConfirmed(),
      devices: Object.fromEntries([...store.frames.keys()].map(id => [id, store.framesOf(id).length])),
      syncs: store.syncs.length,
      movements: store.movements,
    }),
  }

  async function writeListen(plan, played) {
    const client = clients.get('listen')
    if (!client) return null
    const device = store.device('listen')
    const values = [plan.listen.number, store.playSegment + 1, plan.listen.direction, plan.listen.startBlock, plan.listen.endBlock, played ? 1 : 0]
    const echo = await client.write(tickFor(device, store.now), values)
    return echo.ok ? echo : null
  }

  const playerRoutes = {
    'GET /player/segments': () => json(200, planner.segments()),
    'GET /player/requests': () => json(200, {
      now: store.now,
      requests: store.requests.map(request => ({ ...request, ...planner.evaluate(request) })),
    }),
    'GET /player/next': () => json(200, { now: store.now, items: planner.next() }),
    'GET /player/plays': () => json(200, { plays: store.plays }),
    'GET /player/citations': () => json(200, { citations: store.citations }),
    'POST /player/play': async body => {
      const plan = planner.playPlan(body.request)
      if (plan.error) return json(plan.status, plan)
      const echo = await writeListen(plan, true)
      const play = store.recordPlay({
        id: 'play-' + (store.plays.length + 1),
        request: plan.request.id,
        at: plan.at,
        mode: plan.mode,
        phaseCommitment: plan.phaseCommitment,
        spans: plan.spans,
        sources: plan.sources,
        wind: plan.wind,
        listen: echo ? { boot: echo.boot, sequence: echo.sequence } : null,
        citation: null,
        note: '合成台架声样，未录真实路人',
      })
      return json(200, { play, echo, evaluation: plan.evaluation })
    },
    'POST /player/complete': async body => {
      const plan = planner.completePlan(body.request)
      if (plan.error) return json(plan.status, plan)
      const echo = await writeListen(plan.citation ? { listen: plan.citation.listen } : plan, true)
      const citation = store.recordCitation({ ...plan.citation, listen: { ...plan.citation.listen, echo: echo ? { boot: echo.boot, sequence: echo.sequence } : null } })
      store.recordPlay({
        id: 'play-' + (store.plays.length + 1),
        request: plan.request.id,
        at: plan.citation.createdAt,
        mode: 'dry',
        phaseCommitment: true,
        spans: plan.citation.span ? [plan.citation.span] : [],
        sources: plan.citation.sources,
        wind: plan.citation.wind,
        listen: echo ? { boot: echo.boot, sequence: echo.sequence } : null,
        citation: citation.id,
        note: '合成台架声样，未录真实路人',
      })
      return json(200, { citation, echo })
    },
    'POST /player/cite': async body => {
      const plan = planner.citePlan(body.request, body.span)
      if (plan.error) return json(plan.status, plan)
      const citation = store.recordCitation(plan.citation)
      return json(200, { citation })
    },
  }

  const consoleServer = await serve(consoleRoutes)
  const playerServer = await serve(playerRoutes)

  // 轮询接入：把设备当前寄存器读入（备用通道补发按 设备/重启号/序号 去重）
  let poller = null
  if (pollIntervalMs > 0) {
    poller = setInterval(async () => {
      for (const client of clients.values()) {
        try {
          const echo = await client.read()
          store.ingest({ reference: store.now, arrival: store.now, ...echo, gateway: 'poll' }, spool)
        } catch { /* 设备暂不可达，下一轮再试 */ }
      }
    }, pollIntervalMs)
    poller.unref()
  }

  return {
    store,
    spool,
    planner,
    consolePort: consoleServer.address().port,
    playerPort: playerServer.address().port,
    async close() {
      if (poller) clearInterval(poller)
      await Promise.all([
        new Promise(resolve => consoleServer.close(resolve)),
        new Promise(resolve => playerServer.close(resolve)),
      ])
    },
  }
}
