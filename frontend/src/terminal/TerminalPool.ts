import { Terminal, type IBufferLine, type ITheme } from '@xterm/xterm'
import { composeTerminalRange, readLiveDevice } from './composeGl'
import { formatCommand, type CopiedRow } from './copyCommand'
import { FitAddon } from '@xterm/addon-fit'
import { SerializeAddon } from '@xterm/addon-serialize'
import { WebglAddon } from '@xterm/addon-webgl'
import { UnicodeGraphemesAddon } from '@xterm/addon-unicode-graphemes'
import type { RecordSnapshot } from '../../../shared/types'
import '@xterm/xterm/css/xterm.css'
import { bindFullscreenWheel } from './fullscreenWheel'
import { bindIme } from './ime'
import { bindTerminalLinks } from './links'
import { terminalPalette } from '../theme/terminalThemes'

/**
 * 进程级 xterm 单例池（关键设计，见 docs/技术方案.md §4.2）：
 *
 * 每个终端（= 标签页）对应全应用唯一的 Terminal 实例，挂在游离的 host div 上。
 * 视图挂载时只做 re-parent（appendChild），卸载时 detach 而不销毁 ——
 * 这样切换标签、折叠面板后 scrollback 缓冲不丢失，TUI 程序无需重绘。
 *
 * 渲染器：WebGL 为默认（GPU 加速），context loss 时自动重建；失败回退 Canvas。
 */

interface PoolEntry {
  term: Terminal
  fit: FitAddon
  host: HTMLDivElement
  disposeData: () => void
  disposeLinks: () => void
  disposeScrollHint: () => void
  disposeMouse: () => void
  settled: boolean
}

// 与默认外观 Source Code Pro 的字体栈一致，外观设置推过来之前先用这一套。
const DEFAULT_FONT_FAMILY = '"SauceCodePro Nerd Font Mono", Consolas, "Cascadia Mono", "Microsoft YaHei", monospace'

/**
 * Pi 这类全屏程序会打开鼠标跟踪和备用屏幕。连接突然断时，关闭序列到不了，
 * 滚轮和鼠标移动仍按 SGR 报告发给新 shell，画面就叠在旧的全屏上。
 * 只写给本地 xterm。退备用屏幕会把光标拉回进入前的位置，所以只在还停在备用屏幕时退。
 */
function releaseProgramModes(leaveAlternate: boolean): string {
  const modes =
    '\x1b[?1;9;45;66;1000;1002;1003;1004;1006;1016;2004;2026l' +
    '\x1b[?7;25h' +
    '\x1b[4l' +
    '\x1b[0 q' +
    '\x1b[0m\x1b(B\x1b)B\x0f'
  if (!leaveAlternate) return modes
  return modes + '\x1b[?6l\x1b[r\x1b[?1049l\x1b[0m\x1b(B\x1b)B\x0f'
}

export interface TermLook {
  cols: number
  rows: number
  fontFamily: string
  fontSize: number
  lineHeight: number
  theme: ITheme
  background: string
}

class TerminalPool {
  private entries = new Map<string, PoolEntry>()
  private palette: ITheme = terminalPalette('termius-dark').theme
  /** 字体设置来自外观配置，启动时 applyAppearance 会推过来。 */
  private font = { family: DEFAULT_FONT_FAMILY, size: 14 }
  /** 退备用屏幕的序列已经排进解析队列时，不要再排一次，否则会把光标拽回进入前的位置。 */
  private altReleaseQueued = new Set<string>()

  /** 换终端配色。已经打开的终端一起改，后面新建的也用这一套。 */
  setTheme(theme: ITheme): void {
    this.palette = theme
    for (const entry of this.entries.values()) this.paint(entry)
  }

  /** 换终端字体/字号。已经打开的终端一起改并重排，后面新建的也用这一套。 */
  setFont(family: string, size: number): void {
    this.font = { family, size }
    for (const [termId, entry] of this.entries) {
      entry.term.options.fontFamily = family
      entry.term.options.fontSize = size
      entry.term.refresh(0, Math.max(0, entry.term.rows - 1))
      this.fit(termId)
    }
    // @font-face 用到才下载。上面量格子、画字形时内嵌字体多半还没到，
    // 用的是后备字体，xterm 之后也不会自己重量，所以等字体到了再按新字体重排一遍。
    void loadFonts(family, size).then(() => {
      if (this.font.family !== family || this.font.size !== size) return
      for (const entry of this.entries.values()) {
        entry.term.options.fontSize = size + 1
        entry.term.options.fontSize = size
      }
      this.clearGlyphAtlas()
      for (const termId of this.entries.keys()) this.fit(termId)
    })
  }

  ensure(termId: string): PoolEntry {
    const existing = this.entries.get(termId)
    if (existing) return existing

    const term = new Terminal({
      fontFamily: this.font.family,
      fontSize: this.font.size,
      lineHeight: 1,
      cursorBlink: true,
      cursorStyle: 'block',
      scrollback: 50000,
      allowProposedApi: true,
      theme: this.palette
    })

    const fit = new FitAddon()
    term.loadAddon(fit)
    // 默认按 Unicode 6 算宽度，✨ 这类 emoji 只占一格，后面的字会压上来。
    // 字素簇宽度和 Pi 一致：⚠️ 这类带样式选择符的字符占两格，
    // 全屏程序按这个宽度画的滚动条才不会整列错开。插件会把宽度版本设成 15-graphemes。
    term.loadAddon(new UnicodeGraphemesAddon())

    const host = document.createElement('div')
    host.style.width = '100%'
    host.style.height = '100%'
    host.style.overflow = 'hidden'
    term.open(host)
    host.style.background = this.palette.background ?? ''
    bindTerminalKeys(term, termId)
    const disposeLinks = bindTerminalLinks(term, termId)
    bindOsc52(term)
    bindIme(host, term)
    const disposeMouse = bindFullscreenWheel(host, term)

    this.enableWebgl(term)

    // 键盘/粘贴输入 → 主进程
    term.onData((d) => window.api.term.input(termId, d))
    // xterm 尺寸变化（fit 之后）→ 同步远端 PTY 窗口
    term.onResize(({ cols, rows }) => window.api.term.resize(termId, cols, rows))

    // 主进程数据 → xterm
    const disposeData = window.api.term.onData((id, data) => {
      if (id === termId) term.write(data)
    })
    window.api.term.bindView(termId)

    const entry: PoolEntry = {
      term,
      fit,
      host,
      disposeData,
      disposeLinks,
      disposeScrollHint: composeDispose(bindScrollHint(host, term), bindPinHorizontal(host)),
      disposeMouse,
      settled: false
    }
    this.entries.set(termId, entry)
    return entry
  }

  /** 挂载到指定容器（re-parent），并做一次同步 fit + 下一帧 refit 强制重绘 */
  attach(termId: string, el: HTMLElement): void {
    const e = this.ensure(termId)
    if (e.host.parentElement !== el) el.appendChild(e.host)
    bindTerminalKeys(e.term, termId)
    this.fit(termId)
    this.scheduleSettle(termId)
    // 菜单关掉时会把焦点还给「新建」按钮，而且往往排在下一帧之后。
    // 多补几次，保证新开的终端不用再点一下才能打字。
    const focus = () => {
      if (e.host.isConnected) e.term.focus()
    }
    focus()
    requestAnimationFrame(() => {
      if (e.host.parentElement === el) {
        this.fit(termId)
        focus()
        pinHorizontal(e.host)
      }
    })
    window.setTimeout(focus, 0)
    window.setTimeout(focus, 60)
    window.setTimeout(focus, 180)
  }

  /**
   * 第一次画的时候 WebGL 画布像素和格子对不齐，正文会往左裁掉一截。
   * 拖动窗口会强制按新尺寸重画，所以能自己对齐。字体加载完再按同样的字号
   * 触发一次重画，就不用等用户去拖。
   */
  private scheduleSettle(termId: string): void {
    const entry = this.entries.get(termId)
    if (!entry || entry.settled) return
    entry.settled = true
    const run = () => {
      if (!entry.host.isConnected) return
      const size = entry.term.options.fontSize
      if (size) {
        entry.term.options.fontSize = size + 1
        entry.term.options.fontSize = size
      }
      this.clearGlyphAtlas()
      this.fit(termId)
      pinHorizontal(entry.host)
    }
    void loadFonts(this.font.family, this.font.size).then(() => {
      requestAnimationFrame(run)
      window.setTimeout(run, 200)
    })
  }

  /**
   * 同字体同配色的终端共用一张 WebGL 字形图。只清一个终端的话，图被它重新排过，
   * 其它终端还按旧坐标取字，画面就成了碎片，要拖一下窗口才恢复。所以一起清。
   */
  private clearGlyphAtlas(): void {
    for (const entry of this.entries.values()) entry.term.clearTextureAtlas()
  }

  detach(termId: string): void {
    const e = this.entries.get(termId)
    if (e?.host.parentElement) e.host.parentElement.removeChild(e.host)
  }

  fit(termId: string): void {
    const e = this.entries.get(termId)
    if (!e || !e.host.parentElement) return
    // 标签切走后外层是 display:none，FitAddon 读到的计算宽高是 "100%"，按 100px 算出十来列，
    // 远端 PTY 跟着缩窄重排，切回来就先看到窄成一列的画面。没布局时不量。
    if (!e.host.offsetWidth || !e.host.offsetHeight) return
    try {
      e.fit.fit()
    } catch {
      /* 容器不可见（0 尺寸）时 fit 会抛错，忽略 */
    }
    pinHorizontal(e.host)
  }

  /** 向终端写入文本（用于打印连接错误等本地提示）。done 在这段文本解析完之后调用。 */
  write(termId: string, text: string, done?: () => void): void {
    const term = this.entries.get(termId)?.term
    if (!term) {
      done?.()
      return
    }
    if (done) term.write(text, done)
    else term.write(text)
  }

  /** 光标是否已经在行首。重开 SSH 时用来决定要不要先换行。 */
  atLineStart(termId: string): boolean {
    const term = this.entries.get(termId)?.term
    if (!term) return true
    return term.buffer.active.cursorX === 0
  }

  /**
   * 字符网格的位置。截图用这块，不把滚动条和外面的留白拍进去，
   * 这样每一行在图片里的高度是稳定的。
   */
  screenRect(termId: string): { x: number; y: number; width: number; height: number } | null {
    const host = this.entries.get(termId)?.host
    const screen = host?.querySelector('.xterm-screen')
    if (screen instanceof HTMLElement && screen.isConnected) return boxOf(screen)
    return this.clientRect(termId)
  }

  /** 终端视图在页面上的位置。没挂到画面上时返回 null */
  clientRect(termId: string): { x: number; y: number; width: number; height: number } | null {
    const host = this.entries.get(termId)?.host
    if (!host?.isConnected) return null
    return boxOf(host)
  }

  /** 新建一块终端重画某一段时，沿用这一份字体和颜色。 */
  look(termId: string): TermLook | null {
    const term = this.entries.get(termId)?.term
    if (!term) return null
    const theme = term.options.theme ?? this.palette
    return {
      cols: term.cols,
      rows: term.rows,
      fontFamily: term.options.fontFamily || DEFAULT_FONT_FAMILY,
      fontSize: term.options.fontSize ?? 14,
      lineHeight: term.options.lineHeight ?? 1,
      theme,
      background: theme.background ?? this.palette.background ?? '#000000'
    }
  }

  /** 按缓冲格子用 WebGL 贴出这一段的 PNG。行号含首不含尾。 */
  composeRange(termId: string, start: number, end: number, cellWidth: number, cellHeight: number): string | null {
    const term = this.entries.get(termId)?.term
    if (!term || end <= start || cellWidth < 1 || cellHeight < 1) return null
    const theme = term.options.theme ?? this.palette
    return composeTerminalRange(term, start, end, {
      cellWidth,
      cellHeight,
      fontFamily: term.options.fontFamily || DEFAULT_FONT_FAMILY,
      fontSize: term.options.fontSize ?? 14,
      theme
    })
  }

  /** 录屏开始时拍一份首屏 ANSI 快照与真实像素外观，供结束时离屏还原。 */
  recordSnapshot(termId: string): Omit<RecordSnapshot, 'id'> | null {
    const term = this.entries.get(termId)?.term
    const look = this.look(termId)
    if (!term || !look) return null
    this.followTail(termId)
    const addon = new SerializeAddon()
    addon.activate(term)
    let initial = ''
    try {
      initial = addon.serialize({ scrollback: 0 })
    } finally {
      addon.dispose()
    }
    const rect = this.screenRect(termId)
    const device = readLiveDevice(term) ?? undefined
    const dpr = window.devicePixelRatio || 1
    return {
      cols: look.cols,
      rows: look.rows,
      cellWidth: rect && look.cols > 0 ? rect.width / look.cols : look.fontSize * 0.6,
      cellHeight: rect && look.rows > 0 ? rect.height / look.rows : look.fontSize * look.lineHeight,
      dpr,
      fontFamily: look.fontFamily,
      fontSize: look.fontSize,
      lineHeight: look.lineHeight,
      fontWeight: term.options.fontWeight ? String(term.options.fontWeight) : undefined,
      fontWeightBold: term.options.fontWeightBold ? String(term.options.fontWeightBold) : undefined,
      letterSpacing: term.options.letterSpacing ?? 0,
      theme: { ...look.theme },
      device,
      initial
    }
  }

  size(termId: string): { cols: number; rows: number } | null {
    const term = this.entries.get(termId)?.term
    if (!term) return null
    return { cols: term.cols, rows: term.rows }
  }

  pageInfo(termId: string): { viewportY: number; length: number; rows: number } | null {
    const term = this.entries.get(termId)?.term
    if (!term) return null
    return {
      viewportY: term.buffer.active.viewportY,
      length: term.buffer.active.length,
      rows: term.rows
    }
  }

  scrollTo(termId: string, line: number): void {
    this.entries.get(termId)?.term.scrollToLine(line)
  }

  /** 录制时跟着最新输出。全屏程序自己管滚动，不打断它。 */
  followTail(termId: string): void {
    const term = this.entries.get(termId)?.term
    if (!term || term.buffer.active.type === 'alternate') return
    term.scrollToBottom()
  }

  /**
   * 当前选区。startLine 含、endLine 不含，和截图的行号一致。
   * xterm 内部行号是 0 起始的缓冲行。
   */
  selectionRange(termId: string): { text: string; startLine: number; endLine: number } | null {
    const term = this.entries.get(termId)?.term
    if (!term?.hasSelection()) return null
    const pos = term.getSelectionPosition()
    if (!pos) return null
    const backward = pos.start.y > pos.end.y || (pos.start.y === pos.end.y && pos.start.x > pos.end.x)
    const from = backward ? pos.end : pos.start
    const to = backward ? pos.start : pos.end
    let endLine = to.y
    if (to.x === 0 && endLine > from.y) endLine -= 1
    return { text: term.getSelection(), startLine: from.y, endLine: endLine + 1 }
  }

  /** 当前程序是否把方向键切到了应用光标模式。没有这个终端时当普通模式。 */
  applicationCursor(termId: string): boolean {
    return this.entries.get(termId)?.term.modes.applicationCursorKeysMode ?? false
  }

  /**
   * 右键「复制命令」：选区整理成粘贴就能跑的命令，规则见 copyCommand.ts。
   * 按屏幕行取，终端自己软折的行先拼好，再记下每行最后一个屏幕行占到第几格。没有选区返回 null。
   */
  selectionAsCommand(termId: string): string | null {
    const term = this.entries.get(termId)?.term
    const pos = term?.getSelectionPosition()
    if (!term || !pos) return null
    // 内部坐标：y 是 0 起始的缓冲行，x 是 0 起始列，结束列不含
    const backward = pos.start.y > pos.end.y || (pos.start.y === pos.end.y && pos.start.x > pos.end.x)
    const from = backward ? pos.end : pos.start
    const to = backward ? pos.start : pos.end
    const buffer = term.buffer.active
    const rows: CopiedRow[] = []
    for (let y = from.y; y <= to.y; y++) {
      const line = buffer.getLine(y)
      if (!line) continue
      const text = line.translateToString(true, y === from.y ? from.x : 0, y === to.y ? to.x : undefined)
      const used = usedCells(line)
      if (y > from.y && line.isWrapped && rows.length > 0) {
        rows[rows.length - 1] = { text: rows[rows.length - 1].text + text, used }
      } else {
        rows.push({ text, used })
      }
    }
    return formatCommand(rows, term.cols)
  }

  paste(termId: string, text: string): void {
    const term = this.entries.get(termId)?.term
    if (!term || !text) return
    term.paste(text)
    term.focus()
  }

  focus(termId: string): void {
    this.entries.get(termId)?.term.focus()
  }

  clear(termId: string): void {
    const term = this.entries.get(termId)?.term
    if (!term) return
    term.clear()
    term.scrollToTop()
  }

  /**
   * 关掉全屏程序留下的模式。after 接在复位序列后面一次写完，断线提示用这个，避免提示画进备用屏幕。
   * done 在解析完之后调用，本机重连要等退回主屏幕再清缓冲。
   */
  releaseProgram(termId: string, after = '', done?: () => void): void {
    const term = this.entries.get(termId)?.term
    if (!term) {
      done?.()
      return
    }
    const leave = term.buffer.active.type === 'alternate' && !this.altReleaseQueued.has(termId)
    if (leave) this.altReleaseQueued.add(termId)
    const finish = () => {
      if (leave) this.altReleaseQueued.delete(termId)
      if (!this.entries.has(termId)) return
      if (leave) term.scrollToBottom()
      done?.()
    }
    term.write(releaseProgramModes(leave) + after, finish)
  }

  /** 读出缓冲里的行。start 含、end 不含。没传范围时返回当前画面。 */
  bufferLines(
    termId: string,
    start?: number,
    end?: number
  ): { length: number; viewportY: number; rows: number; lines: { n: number; text: string }[] } | null {
    const term = this.entries.get(termId)?.term
    if (!term) return null
    const buffer = term.buffer.active
    const length = buffer.length
    const rows = Math.max(1, term.rows)
    const from = clampLine(start ?? buffer.viewportY, length)
    const to = clampLine(end ?? from + rows, length)
    const lines: { n: number; text: string }[] = []
    const last = Math.min(length, from + 200, Math.max(from, to))
    for (let n = from; n < last; n++) {
      lines.push({ n, text: buffer.getLine(n)?.translateToString(true) ?? '' })
    }
    return { length, viewportY: buffer.viewportY, rows, lines }
  }

  dispose(termId: string): void {
    const e = this.entries.get(termId)
    if (!e) return
    e.disposeMouse()
    e.disposeLinks()
    e.disposeData()
    e.disposeScrollHint()
    e.term.dispose()
    this.entries.delete(termId)
    this.altReleaseQueued.delete(termId)
  }

  private paint(entry: PoolEntry): void {
    entry.term.options.theme = this.palette
    entry.host.style.background = this.palette.background ?? ''
    entry.term.refresh(0, Math.max(0, entry.term.rows - 1))
  }

  private enableWebgl(term: Terminal): void {
    try {
      const webgl = new WebglAddon()
      webgl.onContextLoss(() => {
        // GPU 驱动崩溃 / 休眠恢复后重建渲染器
        webgl.dispose()
        this.enableWebgl(term)
      })
      term.loadAddon(webgl)
    } catch {
      // WebGL 不可用时 xterm 自动回退 Canvas 渲染器
    }
  }
}

function composeDispose(...stops: Array<() => void>): () => void {
  return () => {
    for (const stop of stops) stop()
  }
}

/** 组字条、隐藏输入框超出右边界时，浏览器会把终端横向滚走，左边整段就被裁掉。 */
const XTERM_SCROLLERS = '.xterm, .xterm-viewport, .xterm-screen, .xterm-scrollable-element'

function pinHorizontal(host: HTMLElement): void {
  if (host.scrollLeft) host.scrollLeft = 0
  host.querySelectorAll<HTMLElement>(XTERM_SCROLLERS).forEach((el) => {
    if (el.scrollLeft) el.scrollLeft = 0
  })
}

function bindPinHorizontal(host: HTMLElement): () => void {
  const onScroll = (event: Event) => {
    const el = event.target
    if (el instanceof HTMLElement && el.scrollLeft) el.scrollLeft = 0
  }
  host.addEventListener('scroll', onScroll, true)
  return () => host.removeEventListener('scroll', onScroll, true)
}

/**
 * 滚动时给 host 加 term-scrolling 露出细滚动条，停滚 3 秒摘掉。
 * 滚动事件走 xterm 的 onScroll API（不依赖内部 DOM，滚轮/拖滑块/程序滚动都覆盖）。
 * 按住滑块拖的时候（指针没抬）不摘，免得拖到一半条没了。
 * 返回清理函数，终端销毁时调用。
 */
function bindScrollHint(host: HTMLDivElement, term: Terminal): () => void {
  // xterm 6 的自绘滚动条在 viewport 外面,拖它也要算"按住"
  const scrollbar = host.querySelector('.xterm-scrollable-element > .scrollbar')
  let timer = 0
  let holding = false
  const show = () => {
    host.classList.add('term-scrolling')
    window.clearTimeout(timer)
    timer = window.setTimeout(() => {
      if (!holding) host.classList.remove('term-scrolling')
    }, 3000)
  }
  const onDown = () => {
    holding = true
  }
  const onUp = () => {
    holding = false
    // 拖着滑块按住不动时倒计时被挂起，松手后若条还亮着就重新起 3 秒倒计时
    if (host.classList.contains('term-scrolling')) show()
  }
  // 鼠标离开终端立即隐藏（拖住滑块时除外）
  const onLeave = () => {
    if (holding) return
    window.clearTimeout(timer)
    host.classList.remove('term-scrolling')
  }
  const disposeScroll = term.onScroll(show)
  scrollbar?.addEventListener('pointerdown', onDown)
  host.addEventListener('pointerleave', onLeave)
  window.addEventListener('pointerup', onUp)
  return () => {
    window.clearTimeout(timer)
    disposeScroll.dispose()
    scrollbar?.removeEventListener('pointerdown', onDown)
    host.removeEventListener('pointerleave', onLeave)
    window.removeEventListener('pointerup', onUp)
  }
}

export function normalizeTerminalCopy(text: string): string {
  return text.replace(/[ \t]+(?=\r\n|\n|\r|$)/g, '')
}

/**
 * Alt+V 交给上层决定：返回 true 表示接手了（SSH 终端去传剪贴板图片），xterm 不再发 ESC v；
 * 返回 false 照常发。池子不认识标签和会话，所以由 App 注册进来。
 */
let altVHandler: ((termId: string) => boolean) | null = null
export function setAltVHandler(handler: ((termId: string) => boolean) | null): void {
  altVHandler = handler
}

/** Shift+Enter 发送 Ctrl+J 换行；Ctrl/Cmd+C 有选区就复制，否则仍是中断；Ctrl/Cmd+V 只粘贴；Alt+V 见 setAltVHandler。 */
function bindTerminalKeys(term: Terminal, termId: string): void {
  term.attachCustomKeyEventHandler((event) => {
    // 按物理键位认 V：macOS 上 Option+V 的 key 是 √
    const altV =
      event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.code === 'KeyV'
    if (altV && event.type === 'keydown' && altVHandler?.(termId)) {
      event.preventDefault()
      return false
    }
    if (event.type !== 'keydown' || event.altKey) return true
    if (event.key === 'Enter' && event.shiftKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault()
      term.input('\n')
      return false
    }
    const key = event.key.toLowerCase()
    const mac = window.api.platform === 'darwin'
    const mod = mac ? event.metaKey : event.ctrlKey
    const copy = (mod && !event.shiftKey && key === 'c') || (event.ctrlKey && event.shiftKey && !event.metaKey && key === 'c')
    const paste =
      (mod && !event.shiftKey && key === 'v') || (event.ctrlKey && event.shiftKey && !event.metaKey && key === 'v')
    const insertCopy = event.ctrlKey && !event.shiftKey && !event.metaKey && event.key === 'Insert'
    const insertPaste = event.shiftKey && !event.ctrlKey && !event.metaKey && event.key === 'Insert'

    if ((copy || insertCopy) && (event.shiftKey || event.key === 'Insert' || term.hasSelection())) {
      event.preventDefault()
      const text = term.getSelection()
      if (text) void navigator.clipboard.writeText(normalizeTerminalCopy(text))
      return false
    }
    if (paste || insertPaste) {
      event.preventDefault()
      void navigator.clipboard.readText().then((text) => {
        if (text) term.paste(text)
      })
      return false
    }
    return true
  })
}

/** 正文、加粗都要用到，各拉一份。加载失败就当后备字体，不挡后面的重排。 */
function loadFonts(family: string, size: number): Promise<unknown> {
  return Promise.all(
    ['400', '700'].map((weight) => document.fonts.load(`${weight} ${size}px ${family}`).catch(() => []))
  )
}

const OSC52_MAX_BASE64 = 8 * 1024 * 1024

/**
 * OSC 52：远端程序（SSH 上的 pi、vim、tmux 等）要写本机剪贴板，xterm 自己不处理。
 * 只接写入；Pd 为 ? 是读剪贴板，不答，免得远端读走本机内容。
 * 写剪贴板走 Wails 的 Go 端，WebView 的 navigator.clipboard 没有用户手势时可能被拒。
 */
function bindOsc52(term: Terminal): void {
  term.parser.registerOscHandler(52, (data) => {
    const sep = data.indexOf(';')
    if (sep < 0) return true
    const payload = data.slice(sep + 1)
    if (!payload || payload === '?' || payload.length > OSC52_MAX_BASE64) return true
    let text: string
    try {
      const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0))
      text = new TextDecoder().decode(bytes)
    } catch {
      return true
    }
    const write = window.runtime?.ClipboardSetText
    if (write) {
      void write(text).catch(() => navigator.clipboard.writeText(text).catch(() => undefined))
    } else {
      void navigator.clipboard.writeText(text).catch(() => undefined)
    }
    return true
  })
}

function clampLine(line: number, length: number): number {
  if (!Number.isFinite(line)) return 0
  return Math.max(0, Math.min(length, Math.floor(line)))
}

/** 一个屏幕行实际写到第几格：从右往左找第一个非空格子，宽字符算两格 */
function usedCells(line: IBufferLine): number {
  for (let x = line.length - 1; x >= 0; x--) {
    const cell = line.getCell(x)
    const chars = cell?.getChars() ?? ''
    if (chars && chars !== ' ') return x + Math.max(1, cell!.getWidth())
  }
  return 0
}

function boxOf(el: HTMLElement): { x: number; y: number; width: number; height: number } | null {
  const rect = el.getBoundingClientRect()
  const box = {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height)
  }
  if (box.width < 2 || box.height < 2) return null
  return box
}

export const terminalPool = new TerminalPool()
