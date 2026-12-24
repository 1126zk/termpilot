# AGENTS.md

## 打 tag 发版

版本号只有一处来源：`frontend/package.json` 的 `version`。关于页显示的版本是 `main.go` 编译时嵌这份文件，`app.go` 不写死。`wails.json` 没有版本字段。

要改的只有这两个文件，改成同一个号：

- `frontend/package.json` 的 `version`
- `frontend/package-lock.json` 里两处本包 version：文件头一处，`packages[""]` 里一处

锁文件里其它包碰巧同号的不要动。`npm ci` 会核对 package.json 和 lock 是否一致，漏改 lock 会在装依赖时挂。

发版前在 `frontend` 跑 `npm run build`（`tsc --noEmit && vite build`）。CI 的 `wails build` 用的就是这条前端构建，类型或打包错误会让三个平台一起挂。本地不要为了发版跑 `wails build`：本机 CLI 和 go.mod 里的 Wails 版本不一致时，它会改写 `go.mod`。

提交只包含上面两个 json，说明固定为 `chore: 版本 x.y.z。`。`frontend/package.json.md5`、`go.mod` 的换行噪声不要带上。

顺序：

1. 改版本并提交，推到 main
2. 在这个提交上打轻量 tag `vX.Y.Z`（`v` 后面必须和 package.json 的 version 逐字相同），再推 tag

`release.yml` 由 `v*.*.*` tag 触发。校验不等就在三个平台的第一步退出。先打 tag 再改版本，或 tag 打在还没有版本提交的旧提交上，都会挂。

## 构建应用前：必须先跑 prebuild

禁止直接运行 `wails build`。正确顺序永远是：

```bash
node scripts/prebuild.mjs
wails build
```

`prebuild.mjs` 会把 `resources/icon.png` 同步到 `build/appicon.png`，并删除旧的 `icon.ico` 强制重建。缺少这一步时，Wails 会生成默认图标，绝不能把它当成正常结果。

## 有现成的就复用，别重造

动手写新东西之前，先找项目里有没有现成的：

- **UI 组件**：`frontend/src/components/ui/`（button、input、select、switch、dialog、tooltip、dropdown-menu、context-menu……）。要下拉就 `select.tsx`，别用原生 `<select>`；要开关就 `switch.tsx`
- **终端**：挂终端用 `TerminalView`（右键菜单、截图都在里面），别自己裸挂 `terminalPool.attach`
- **拖拽排序**：`frontend/src/components/flip.ts`（pointer 拖拽 + FLIP 让位，TabBar 在用），别用 HTML5 原生 `draggable`；所有拖拽手型一律用 `cursor-pointer`，禁止使用 `cursor-grab`、`cursor-grabbing`、`cursor-move`
- **后端执行**：跑远端命令走 `sshx.Exec`（`ExecOptions` 带超时和逐行回调），调用方必须检查 `res.TimedOut`，超时不等于成功
- **IPC 通道**：加通道按 `shared/ipc-channels.ts` → `internal/app/bridge.go` → `handlers.go` → `frontend/src/wails-api.ts` 这条链走

不确定有没有现成的，先 Glob/Grep 找一圈再问。

## 界面上别写说明废话

控件自己能看懂的，不要在下面再补一段解释：原理、前置条件、下一步该怎么点、文件名举例，都不要。按钮、输入框、占位符、报错把事情说完就停。

## 界面字号不能太小

全局 `body` 基准字号是 `14px`（`text-sm`）。新增或修改界面文案时，标题、正文、按钮、标签、表单项、分组名等一律不小于 `14px`（`text-sm`）；禁止为了「显得精致」随便套 `text-xs`、`text-[11px]`、`text-[10px]`，也不要顺手沿用旧代码里的 `text-xs`。

## 不要再做云浏览器

云浏览器做过，效果不佳，已经删掉。不要再加。
