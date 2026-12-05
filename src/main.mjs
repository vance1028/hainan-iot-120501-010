import { createService } from './service.mjs'

// 启动本地接入与播放器服务。
// 用法:
//   node src/main.mjs --venue data/venue.json --shift data/shift.json \
//     --device bridge=7410 --device buoy=7411 --device clock=7412 --device listen=7413 \
//     [--poll 250]
// 场地重新布设后，用新的场地文件与来件文件再次启动即可，办理流程不变。

const args = process.argv.slice(2)
const options = { devices: {}, poll: 0 }
for (let i = 0; i < args.length; i++) {
  const [key, value] = args[i].split('=')
  const next = () => value ?? args[++i]
  if (key === '--venue') options.venue = next()
  else if (key === '--shift') options.shift = next()
  else if (key === '--device') {
    const [id, port] = next().split('=')
    options.devices[id] = Number(port)
  } else if (key === '--poll') options.poll = Number(next())
  else if (key === '--help' || key === '-h') {
    console.log('用法: node src/main.mjs --venue <场地文件> --shift <来件文件> --device 编号=端口 ... [--poll 毫秒]')
    process.exit(0)
  }
}
if (!options.venue || !options.shift || Object.keys(options.devices).length === 0) {
  console.error('需要 --venue、--shift 和至少一个 --device 编号=端口')
  process.exit(1)
}

const service = await createService({
  venuePath: options.venue,
  shiftPath: options.shift,
  devicePorts: options.devices,
  pollIntervalMs: options.poll,
})
console.log(JSON.stringify({
  player: 'http://127.0.0.1:' + service.playerPort,
  console: 'http://127.0.0.1:' + service.consolePort,
  venue: options.venue,
  shift: options.shift,
}))

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    await service.close()
    process.exit(0)
  })
}
