# dsh-task-float

DeepSeek Harness 的任务悬浮窗插件：把任务钉在桌面上一个置顶小窗里，任务跑完时提醒你，而不是等你切回 DSH 才发现。

窗口本身是一个独立的 Python/tkinter 程序（源码在 [task-float-companion](https://github.com/littleshame/task-float-companion) 仓库），本仓库保留一份同步副本，因此插件装好即可运行，不需要额外下载。

## 它做什么

- 任务按工作区分组，**已完成但未查看**的任务排在最前，其次是等待你确认、仍在运行的任务。
- 状态不只靠颜色：绿色对勾 = 已完成未查看，琥珀色圆点 = 等待确认，灰色细环 = 运行中。
- 任务刚完成时卡片会呼吸约 0.7 秒，之后静止；已完成卡片显示总用时，点 `✓` 标记已读。
- 点击卡片会打开对应的 Session；双击卡片则会打开 Session 并把 DSH 窗口拉到前台，双击标题栏只拉起窗口（都需要 DSH 窗口在运行）。
- 没有任务时窗口收成一条标题栏，不占桌面。

完整设计说明见 [docs/DETAIL.md](docs/DETAIL.md)。

## 仓库结构

| 路径 | 作用 |
| --- | --- |
| `index.js` | Host 端接线：配置、tracker 回调、DSH 事件、持久化、打开 Session 的路由 |
| `client.js` | 侧边栏入口，以及点击卡片后导航所用的长轮询 |
| `lib/tracker.js` | 与框架无关的任务状态机（waiting / running → done → dismissed） |
| `lib/open-bridge.js` | 浏览器长轮询背后的队列 |
| `lib/companion-supervisor.js` | 拉起窗口进程、NDJSON 握手、重启退避 |
| `lib/python-runtime.js` | 定位 DSH 自带的 Python 解释器 |
| `lib/supervisor-policy.js` | 重启策略 |
| `companion.py` / `companion_platform.py` | 悬浮窗的同步副本，**不要在这里改**（见下文） |
| `dev.ps1` | 开发脚本：`status` / `reload` / `standalone` / `test` |

## 安装与启用

本仓库是一个 DSH bundle（`cordis.patch.yml` 会插入 `task-float` 那一行），按 DSH 的插件安装方式装好后：

- 在 **Settings → Plugins** 里打开 `Task float` 的 `enabled` 开关；
- 或在侧边栏的 **More → 显示任务悬浮窗** 里打开。

运行时需要 DSH 桌面版自带的 Python 3.12（含 tkinter）。

## 开发

```powershell
pnpm install
npm test                                             # Node 单元测试
python -m unittest discover -s test -p "test_*.py"   # 悬浮窗的 Python 测试（会短暂弹窗）
powershell -ExecutionPolicy Bypass -File .\dev.ps1 test   # 两套一起
```

改窗口代码时，`dev.ps1 reload` 会让 Host 从磁盘重新拉起窗口；`dev.ps1 standalone` 用演示数据单独跑窗口，改 `.dev/state.ndjson` 即可实时重绘。

## 同步悬浮窗副本

窗口代码只在 `task-float-companion` 仓库里改。改完在本仓库执行：

```powershell
npm run sync:companion -- ..\task-float-companion
```

脚本会把 `companion.py`、`companion_platform.py` 以及窗口的 Python 测试复制过来。默认源目录是 `..\task-float-companion`，也可以用参数或 `TASK_FLOAT_COMPANION` 环境变量指定。
