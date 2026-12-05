# 漂移浮标的互动潮声交付

这是现场设备和独立岗位的本地台架。场地、设备值与班次来件使用合成数据。用 Node.js 22.14.0，无第三方包。从项目目录在不同终端分别启动现场设备。

```text
npm run device -- bridge 7410
npm run device -- buoy 7411
npm run device -- clock 7412
npm run device -- listen 7413
npm test
```

测试实际启动设备进程并在本机通信，覆盖读回、注入观测、写入权限和重启。接线细节见《接线》。场地资料位于 `data/venue.json`，包括设备、位置与业务边界。`data/shift.json` 保存一班记录中的现场观测和办事来件，设备启动时不会自动重放它。

| 台架 | 协议 | 数据项 | 数值依次含义 | 权限 |
| --- | --- | --- | --- | --- |
| bridge | udp | wave | 块号, 样点一, 样点二, 样点三, 样点四, 已锁位, 缓冲代 | 可写 |
| buoy | http | wave | 块号, 样点一, 样点二, 样点三, 样点四, 距离分米, 航向度, 采集段 | 只读与观测 |
| clock | http | sync | 触发号, 桥端计数, 浮标计数, 方向, 风噪下, 风噪上 | 只读与观测 |
| listen | http | receive | 观测号, 声段号, 方向, 开始块, 结束块, 已播标记 | 可写 |

## 接入与播放器服务

`src/` 下是本地接入和播放器服务，在合成声学台架上实际开启、收听和办理下一段观察。场地不录真实路人，全部声样来自台架设备。

```text
npm run service -- --venue data/venue.json --shift data/shift.json \
  --device bridge=7410 --device buoy=7411 --device clock=7412 --device listen=7413
```

启动后打印两个地址：player（播放端）和 console（工程台）。地点重新布设后，换新的场地文件与来件文件（如 `data/venue2.json`、`data/shift2.json`）再启动，整套办理不变。

### 工程台 console

| 接口 | 作用 |
| --- | --- |
| POST /console/block | 输入新的采样块（bridge/buoy，observe 注入并接入） |
| POST /console/sync | 输入校时触发（clock，含两端计数、方向、风噪范围） |
| POST /console/move | 输入位移窗口（from/to 班次秒、距离米区间、是否见证） |
| POST /console/lock | 锁住循环带一小段：slots 连续且不超 maxProtected，绑定唯一任务 |
| POST /console/release | 释放循环带 |
| POST /console/advance | 推进班次钟 |
| GET /console/state | 循环带、锚距确认、接入计数 |

锁定与释放都经过一轮真实台架操作（读出 → 写入已锁位 → 读回核对），设备不确认就不改内部状态。已锁位是受保护槽位的位掩码。

### 播放端 player

| 接口 | 作用 |
| --- | --- |
| GET /player/segments | 当前能获得的连续或局部片段、各段出处、潮浪归并、循环带丢弃 |
| GET /player/requests | 各来件状态与可引用时段、未确认缺口及原因 |
| GET /player/next | 下一次允许开的观察（openable/blocked/scheduled/closed/complete） |
| POST /player/play | 收听：播出当前能获得的片段并写入 listen，出处随播记录 |
| POST /player/complete | 整段观察真正完成时发干声引用，否则 409 给出缺口 |
| POST /player/cite | 为来件中一段已确认区间发部分引用（如桥下入口） |
| GET /player/plays | 已播记录核对：每次播放当时的来源 |
| GET /player/citations | 已发引用 |

来件状态区分：continuous-bridge（仍有连续桥下声）、continuous-substituted（经确认的接续来源）、mix-only（只能播不带相位承诺的近似混音）、dry-complete（真正完成符合这次观察的干声）。

### 办理规则

- 同一潮浪先后到达两个接收端，重叠音频并为一波，不作两个独立潮浪；有缺口的音段不能填没有确认的原声时间。
- 老水听盒只给低速采样块和回绕计数，时刻只能由环境盒的校时触发夹出（括号内 synced，误差 clockSyncErrorMs）；括号外退回本机秒，不给相位承诺。
- 循环带只有一条：保护期间随后落入受保护槽位的数据无法留下；锁定与滚动捕获不能同一时刻为不同任务都算成功，锁定窗口内到达的块只计入锁定任务。
- 浮标独立报姿态、位移和采集段。锚距未经见证窗口确认变回之前，该次已写入的浮标声不能替旧盒覆盖；确认后按块核对见证距离。
- 换向后同一波形只能按当时位置估计对齐；跨源接续的不确定度须在来件允许时长（gapMs）内。
- 确认两组共同可用的前缀后允许保留同一物理来源；已给游客播过的混音可核对当时来源，但不因此赋予课程的引用资格。
