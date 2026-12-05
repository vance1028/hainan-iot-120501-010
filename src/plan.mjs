import {
  anchorLine, timeBlocks, bearingCovered, spliceErrMs, buildWaves, maxInterArrivalSeconds,
} from './align.mjs'

// 观察办理与引用规则。所有判定只依据接入存储与循环带状态，
// 已播混音不作为引用资格的依据。

const EPS = 1e-9

export class Planner {
  constructor(store, spool) {
    this.store = store
    this.spool = spool
  }

  anchorsOf(deviceId) {
    return anchorLine(this.store.syncs, deviceId)
  }

  // 单设备带时刻的块（含循环带锁定窗口标记）
  timedBlocks(deviceId) {
    const device = this.store.device(deviceId)
    const blocks = timeBlocks(deviceId, this.store.framesOf(deviceId), this.anchorsOf(deviceId), this.store.site, device)
    return blocks.map(block => {
      const lock = this.spool.lockAt(block.arrival)
      return { ...block, tapeTask: deviceId === 'bridge' && lock ? lock.task : null }
    })
  }

  waveBlocks() {
    return ['bridge', 'buoy'].filter(id => this.store.device(id)).flatMap(id => this.timedBlocks(id))
  }

  // 单个块对某来件是否可引用；返回 null 表示可用，否则给出原因
  gate(block, request) {
    if (block.quality !== 'synced') return 'uncalibrated'
    if (block.tapeTask && block.tapeTask !== request.id) return 'foreign-lock-window'
    if (block.device === 'buoy') {
      if (!this.store.anchorBackConfirmed()) return 'buoy-anchor-unconfirmed'
      const witnessed = this.store.movements.some(w => w.witness &&
        block.arrival >= w.from && block.arrival <= w.to &&
        block.values[5] >= w.distance[0] * 10 && block.values[5] <= w.distance[1] * 10)
      if (!witnessed) return 'buoy-distance-unwitnessed'
    }
    if (!this.store.syncs.some(sync => sync.reference <= block.t1)) return 'wind-unknown'
    return null
  }

  eligibleSources(request) {
    return Object.entries(this.store.site.sources)
      .filter(([, source]) => bearingCovered(source.bearing, request.bearing))
      .map(([id]) => id)
  }

  // 跨源拼接判定：同一潮浪的另一接收端可在允许时长内接续
  canSplice(run, block, request) {
    const prev = run.blocks.at(-1)
    if (block.device === prev.device) return block.u === prev.u + 1 && block.t0 <= run.t1 + EPS
    if (request.gapMs == null) return false
    const buoyBlock = block.device === 'buoy' ? block : prev.device === 'buoy' ? prev : null
    if (!buoyBlock) return false
    const shared = block.anchors.some(id => prev.anchors.includes(id))
    const errMs = spliceErrMs(this.store.site, buoyBlock.values[5], shared)
    if (errMs > request.gapMs) return false
    run.spliceMs = Math.max(run.spliceMs ?? 0, errMs)
    return block.t0 <= run.t1 + errMs / 1000 + EPS
  }

  mergeRuns(blocks, request) {
    const runs = []
    for (const block of [...blocks].sort((a, b) => a.t0 - b.t0 || a.device.localeCompare(b.device) || a.u - b.u)) {
      const last = runs.at(-1)
      if (last && this.canSplice(last, block, request)) {
        last.t1 = Math.max(last.t1, block.t1)
        last.blocks.push(block)
      } else {
        runs.push({ t0: block.t0, t1: block.t1, blocks: [block], spliceMs: 0 })
      }
    }
    return runs
  }

  spanOf(request, citable, allBlocks) {
    if (request.startBlock != null) {
      const start = allBlocks.find(b => b.raw === request.startBlock || b.u === request.startBlock)
      if (!start) return null
      return [start.t0, request.until]
    }
    // 未指定起点块：从两组共同可用的最早可辨块起，到本次结束
    if (!citable.length) return null
    return [Math.min(...citable.map(b => b.t0)), request.until]
  }

  // 评估来件：覆盖、缺口、状态
  evaluate(request, at = this.store.now) {
    const eligible = this.eligibleSources(request)
    const allBlocks = this.waveBlocks().filter(b => eligible.includes(b.device))
    const gated = allBlocks.map(b => ({ block: b, reason: this.gate(b, request) }))
    const citable = gated.filter(g => !g.reason).map(g => g.block)
    const span = this.spanOf(request, citable, allBlocks)
    const tapeBlock = this.spool.locked && this.spool.task !== request.id
    if (!span) {
      return { request: request.id, state: 'pending', reason: request.startBlock != null ? 'start-block-unseen' : 'no-citable-blocks', citableSpans: [], unconfirmed: [], tapeBlocked: tapeBlock }
    }
    const [spanStart, spanEnd] = span
    const runs = this.mergeRuns(citable.filter(b => b.t1 > spanStart + EPS && b.t0 < spanEnd - EPS), request)
      .map(run => ({ ...run, t0: Math.max(run.t0, spanStart), t1: Math.min(run.t1, spanEnd) }))
      .filter(run => run.t1 > run.t0 + EPS)

    // 缺口与原因
    const unconfirmed = []
    let cursor = spanStart
    const gaps = []
    for (const run of runs) {
      if (run.t0 > cursor + EPS) gaps.push([cursor, run.t0])
      cursor = Math.max(cursor, run.t1)
    }
    if (cursor < spanEnd - EPS) gaps.push([cursor, spanEnd])
    for (const [g0, g1] of gaps) {
      const reasons = new Set()
      for (const drop of this.store.drops) {
        const t = this.counterInterval(drop.device, drop.u)
        if (t && t[0] < g1 - EPS && t[1] > g0 + EPS) reasons.add('tape-drop')
      }
      for (const { block, reason } of gated) {
        if (reason && block.t0 < g1 - EPS && block.t1 > g0 + EPS) reasons.add(reason)
      }
      if (reasons.size === 0) reasons.add(g0 >= at ? 'awaiting-capture' : 'missing-block')
      unconfirmed.push({ t0: g0, t1: g1, reasons: [...reasons] })
    }

    const full = runs.some(run => run.t0 <= spanStart + EPS && run.t1 >= spanEnd - EPS)
    let state
    if (full) {
      state = 'dry-complete'
    } else {
      const head = runs.find(run => run.t0 <= spanStart + EPS)
      const coveredTo = head ? head.t1 : spanStart
      if (head && coveredTo >= Math.min(at, spanEnd) - EPS) {
        state = head.blocks.every(b => b.device === 'bridge') ? 'continuous-bridge' : 'continuous-substituted'
      } else {
        state = 'mix-only'
      }
    }
    return {
      request: request.id,
      state,
      span,
      citableSpans: runs.map(run => this.runSummary(run)),
      unconfirmed,
      tapeBlocked: tapeBlock,
    }
  }

  runSummary(run) {
    return {
      t0: run.t0,
      t1: run.t1,
      sources: [...new Set(run.blocks.map(b => b.device))],
      blocks: run.blocks.map(b => ({ device: b.device, raw: b.raw, u: b.u, t0: b.t0, t1: b.t1, anchors: b.anchors })),
      spliceMs: run.spliceMs ?? 0,
    }
  }

  counterInterval(deviceId, u) {
    const anchors = this.anchorsOf(deviceId)
    const device = this.store.device(deviceId)
    const [block] = timeBlocks(deviceId, [{ u, raw: u & 65535, reference: 0, arrival: 0, values: [] }], anchors, this.store.site, device)
    return block && block.quality === 'synced' ? [block.t0, block.t1] : null
  }

  // 播放器片段视图：连续或局部片段及各段出处
  segments() {
    const blocks = this.waveBlocks()
    const waves = buildWaves(blocks, this.store.site)
    const segments = []
    for (const deviceId of [...new Set(blocks.map(b => b.device))]) {
      const mine = blocks.filter(b => b.device === deviceId).sort((a, b) => a.u - b.u)
      let run = null
      for (const block of mine) {
        if (run && block.u === run.uTo + 1) {
          run.uTo = block.u
          run.rawTo = block.raw
          run.t1 = block.t1
          run.blocks += 1
          run.calibrated &&= block.quality === 'synced'
        } else {
          run = { device: deviceId, uFrom: block.u, uTo: block.u, rawFrom: block.raw, rawTo: block.raw, t0: block.t0, t1: block.t1, blocks: 1, calibrated: block.quality === 'synced' }
          segments.push(run)
        }
      }
    }
    return {
      now: this.store.now,
      segments,
      waves: waves.map(wave => ({ id: wave.id, t0: wave.t0, t1: wave.t1, devices: wave.devices, blocks: wave.blocks.length })),
      drops: this.store.drops,
    }
  }

  // 下一次允许开的观察
  next(at = this.store.now) {
    return this.store.requests.map(request => {
      const done = this.store.citations.some(c => c.request === request.id && c.full)
      if (done) return { request: request.id, status: 'complete' }
      if (at < request.at) return { request: request.id, status: 'scheduled', opensAt: request.at }
      if (at > request.until) return { request: request.id, status: 'closed' }
      const reasons = []
      if (this.eligibleSources(request).length === 0) reasons.push('bearing-uncovered')
      if (this.spool.locked && this.spool.task !== request.id) reasons.push('tape-locked:' + this.spool.task)
      const needsBuoy = this.eligibleSources(request).includes('buoy') &&
        !bearingCovered(this.store.site.sources.bridge?.bearing ?? [0, -1], request.bearing)
      if (request.kind === 'coherent' && needsBuoy && !this.store.anchorBackConfirmed()) reasons.push('buoy-anchor-unconfirmed')
      return { request: request.id, status: reasons.length ? 'blocked' : 'openable', reasons }
    })
  }

  mixSpans(request, at) {
    const eligible = this.eligibleSources(request)
    const blocks = this.waveBlocks().filter(b => eligible.includes(b.device))
    const span = this.spanOf(request, blocks, blocks) ?? [request.at, request.until]
    const end = Math.min(at, span[1])
    const runs = this.mergeRuns(blocks.filter(b => b.t1 > span[0] + EPS && b.t0 < end - EPS), { ...request, gapMs: request.gapMs ?? 0 })
      .map(run => ({ ...run, t0: Math.max(run.t0, span[0]), t1: Math.min(run.t1, end) }))
      .filter(run => run.t1 > run.t0 + EPS)
    return { span, runs }
  }

  // 播放：只播当前能获得的片段，出处随播记录，不给相位承诺
  playPlan(requestId, at = this.store.now) {
    const request = this.store.requests.find(r => r.id === requestId)
    if (!request) return { error: 'unknown-request', status: 404 }
    const evaluation = this.evaluate(request, at)
    const { span, runs } = this.mixSpans(request, at)
    if (!runs.length) return { error: 'no-material', status: 409, evaluation }
    const primary = runs.some(run => run.blocks.some(b => b.device === 'bridge')) ? 'bridge' : runs[0].blocks[0].device
    const primaryBlocks = runs.flatMap(run => run.blocks).filter(b => b.device === primary).sort((a, b) => a.u - b.u)
    return {
      request,
      evaluation,
      mode: evaluation.state === 'dry-complete' ? 'dry' : 'mix',
      phaseCommitment: false,
      spans: runs.map(run => this.runSummary(run)),
      listen: {
        number: request.number,
        direction: this.store.currentDirection(),
        startBlock: primaryBlocks[0].raw,
        endBlock: primaryBlocks.at(-1).raw,
      },
      sources: runs.map(run => ({
        t0: run.t0, t1: run.t1,
        blocks: run.blocks.map(b => ({ device: b.device, raw: b.raw, u: b.u, quality: b.quality, tapeTask: b.tapeTask })),
      })),
      wind: this.windFor(span[1]),
      at,
    }
  }

  windFor(until) {
    const winds = this.store.syncs.filter(s => s.reference <= until).map(s => s.wind)
    if (!winds.length) return null
    return [Math.min(...winds.map(w => w[0])), Math.max(...winds.map(w => w[1]))]
  }

  // 完成整段观察：只有真正完成符合这次观察的干声才发引用
  completePlan(requestId, at = this.store.now) {
    const request = this.store.requests.find(r => r.id === requestId)
    if (!request) return { error: 'unknown-request', status: 404 }
    if (request.kind !== 'coherent') return { error: 'mix-not-citable', status: 409 }
    const evaluation = this.evaluate(request, at)
    if (evaluation.state !== 'dry-complete') return { error: 'not-complete', status: 409, evaluation }
    return this.citationPlan(request, evaluation, evaluation.span, at, true)
  }

  // 部分引用：例如为第二组确认桥下入口
  citePlan(requestId, span, at = this.store.now) {
    const request = this.store.requests.find(r => r.id === requestId)
    if (!request) return { error: 'unknown-request', status: 404 }
    if (request.kind !== 'coherent') return { error: 'mix-not-citable', status: 409 }
    if (!Array.isArray(span) || span.length !== 2 || !(span[0] < span[1])) return { error: 'bad-span', status: 400 }
    const evaluation = this.evaluate(request, at)
    if (!evaluation.span) return { error: 'no-span', status: 409, evaluation }
    const [s0, s1] = evaluation.span
    if (span[0] < s0 - EPS || span[1] > s1 + EPS) return { error: 'span-outside-request', status: 409, evaluation }
    const run = evaluation.citableSpans.find(r => r.t0 <= span[0] + EPS && r.t1 >= span[1] - EPS)
    if (!run) return { error: 'span-not-citable', status: 409, evaluation }
    return this.citationPlan(request, evaluation, span, at, false)
  }

  citationPlan(request, evaluation, span, at, full) {
    const runs = evaluation.citableSpans.filter(r => r.t0 < span[1] - EPS && r.t1 > span[0] + EPS)
    const blocks = runs.flatMap(r => r.blocks.filter(b => b.t0 < span[1] - EPS && b.t1 > span[0] + EPS))
    const primary = blocks.some(b => b.device === 'bridge') ? 'bridge' : blocks[0].device
    const primaryBlocks = blocks.filter(b => b.device === primary)
    // 为该段作保的校时触发与风噪，按块的锚点取
    const syncIds = [...new Set(blocks.flatMap(b => b.anchors ?? []))]
    const winds = this.store.syncs.filter(s => syncIds.includes(s.trigger)).map(s => s.wind)
    const wind = winds.length ? [Math.min(...winds.map(w => w[0])), Math.max(...winds.map(w => w[1]))] : null
    return {
      request,
      citation: {
        id: 'cite-' + request.id + '-' + (this.store.citations.filter(c => c.request === request.id).length + 1),
        request: request.id,
        number: request.number,
        full,
        span,
        createdAt: at,
        sources: [...new Set(blocks.map(b => b.device))],
        blocks: blocks.map(({ anchors, ...block }) => block),
        calibration: { syncs: syncIds, errorMs: this.store.site.clockSyncErrorMs },
        spliceMaxMs: Math.max(0, ...runs.map(r => r.spliceMs ?? 0)),
        wind,
        tape: { drops: this.store.drops.filter(d => d.at <= at), lockedTask: this.spool.task },
        listen: {
          number: request.number,
          direction: this.store.currentDirection(),
          startBlock: primaryBlocks[0].raw,
          endBlock: primaryBlocks.at(-1).raw,
        },
        synthetic: true,
        note: '合成台架声样，未录真实路人',
      },
    }
  }
}
