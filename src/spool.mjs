// 旧水听盒的短循环带模型。
// 规则要点：
// - 循环带只有一条，槽位有限；块号按取模落入槽位。
// - 可命令保护其中一小段（连续槽位，数量不超过 maxProtected）。
// - 保护期间随后来的数据若落在受保护槽位则无法留下（丢弃并记录）。
// - 锁定与滚动捕获不能同一时刻为不同任务都算成功：锁定绑定唯一任务，
//   锁定窗口内到达的块只为该任务计，其他任务不得据以引用。

export class SpoolError extends Error {
  constructor(message) {
    super(message)
    this.name = 'SpoolError'
  }
}

export class Spool {
  constructor({ slots, maxProtected, blockSize }) {
    this.slots = slots
    this.maxProtected = maxProtected
    this.blockSize = blockSize
    this.lockMask = 0
    this.task = null
    this.since = null
    this.windows = [] // 已结束的锁定窗口 { from, to, task, mask }
    this.drops = []   // 保护期间被丢弃的块 { at, u, raw, slot, task }
  }

  slotFor(u) {
    return ((u % this.slots) + this.slots) % this.slots
  }

  static maskFor(slots) {
    return slots.reduce((mask, slot) => mask | (1 << slot), 0)
  }

  // 校验一组槽位是否构成合法的“一小段”保护
  checkSlots(slots) {
    if (!Array.isArray(slots) || slots.length === 0) throw new SpoolError('保护槽位不能为空')
    const unique = [...new Set(slots)]
    if (unique.length !== slots.length) throw new SpoolError('保护槽位重复')
    if (slots.some(slot => !Number.isInteger(slot) || slot < 0 || slot >= this.slots)) {
      throw new SpoolError('保护槽位超出循环带范围')
    }
    if (slots.length > this.maxProtected) throw new SpoolError('保护段超过允许长度 ' + this.maxProtected)
    const sorted = [...slots].sort((a, b) => a - b)
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i] !== sorted[i - 1] + 1) throw new SpoolError('保护段必须是连续的一小段')
    }
    return Spool.maskFor(slots)
  }

  get locked() {
    return this.lockMask !== 0
  }

  protectsSlot(slot) {
    return (this.lockMask & (1 << slot)) !== 0
  }

  // 设备回包确认后由服务调用，锁定才生效
  confirmLock(mask, task, at) {
    if (this.locked) throw new SpoolError('循环带已有锁定任务 ' + this.task)
    if (!task) throw new SpoolError('锁定必须绑定一个任务')
    this.lockMask = mask
    this.task = task
    this.since = at
  }

  confirmRelease(at) {
    if (!this.locked) throw new SpoolError('循环带当前没有锁定')
    this.windows.push({ from: this.since, to: at, task: this.task, mask: this.lockMask })
    this.lockMask = 0
    this.task = null
    this.since = null
  }

  // 接入块时调用；返回 true 表示该块被保护段吞掉
  swallow(at, u, raw) {
    const slot = this.slotFor(u)
    if (!this.protectsSlot(slot)) return false
    this.drops.push({ at, u, raw, slot, task: this.task })
    return true
  }

  // 某时刻处于哪个任务的锁定窗口（含当前）
  lockAt(at) {
    if (this.locked && at >= this.since) return { task: this.task, mask: this.lockMask }
    const window = this.windows.find(w => at >= w.from && at < w.to)
    return window ? { task: window.task, mask: window.mask } : null
  }

  snapshot() {
    return {
      slots: this.slots,
      maxProtected: this.maxProtected,
      lockMask: this.lockMask,
      task: this.task,
      since: this.since,
      windows: this.windows,
      drops: this.drops,
    }
  }
}
