import type { IBufferCell, ITheme, Terminal } from '@xterm/xterm'
import { tryDrawCustomChar } from './xtermGlyphs'

export interface ComposeLook {
  cellWidth: number
  cellHeight: number
  fontFamily: string
  fontSize: number
  theme: ITheme
}

export interface DeviceMetrics {
  cellW: number
  cellH: number
  charH: number
  charLeft: number
  charTop: number
}

interface DeviceCells extends DeviceMetrics {
  dpr: number
}

export interface FramePainterOptions {
  cols: number
  rows: number
  cellWidth: number
  cellHeight: number
  dpr: number
  fontFamily: string
  fontSize: number
  lineHeight: number
  fontWeight?: string
  fontWeightBold?: string
  letterSpacing?: number
  theme: ITheme
  device?: DeviceMetrics
}

const GLYPH_CACHE_LIMIT = 6000

const ANSI16 = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite'
] as const

/** 把缓冲里的一段行贴成 PNG。行号含首不含尾。不打开第二个终端。 */
export function composeTerminalRange(term: Terminal, start: number, end: number, look: ComposeLook): string {
  const url = composeTerminalCanvas(term, start, end, look).toDataURL('image/png')
  const comma = url.indexOf(',')
  if (comma < 0) throw new Error('合成没有画出来')
  return url.slice(comma + 1)
}

/** 读取 live WebGL 渲染器的设备像素格子尺寸，供离线录屏 1:1 复刻清晰度。 */
export function readLiveDevice(term: Terminal): DeviceMetrics | null {
  return liveDevice(term)
}

/** 终端是否通过 DECTCEM（\x1b[?25l）隐藏了光标。 */
export function isCursorHidden(term: Terminal): boolean {
  const core = (term as { _core?: { coreService?: { isCursorHidden?: boolean } } })._core
  return Boolean(core?.coreService?.isCursorHidden)
}

/**
 * 离屏多帧渲染器：跨帧复用画布与字形缓存，按真实高清像素绘制并保证偶数宽高（H.264 要求）。
 */
export class TerminalFramePainter {
  readonly canvas: HTMLCanvasElement
  readonly width: number
  readonly height: number
  private readonly ctx: CanvasRenderingContext2D
  private readonly masks = new Map<string, HTMLCanvasElement>()
  private readonly device: DeviceCells
  private readonly look: ComposeLook
  private readonly pad: number
  private readonly fallbackFg: [number, number, number, number]
  private readonly fallbackBg: [number, number, number, number]
  private readonly fallbackBgCss: string

  constructor(opts: FramePainterOptions) {
    const dpr = opts.dpr > 0 ? opts.dpr : 1
    const cols = Math.max(2, opts.cols)
    const rows = Math.max(1, opts.rows)
    this.look = {
      cellWidth: opts.cellWidth,
      cellHeight: opts.cellHeight,
      fontFamily: opts.fontFamily,
      fontSize: opts.fontSize,
      theme: opts.theme
    }
    this.device = resolveDevice(opts, dpr)
    this.pad = Math.round(10 * dpr)
    const contentW = this.device.cellW * cols
    const contentH = this.device.cellH * rows
    this.width = alignEven(contentW + this.pad * 2)
    this.height = alignEven(contentH + this.pad * 2)

    this.canvas = document.createElement('canvas')
    this.canvas.width = this.width
    this.canvas.height = this.height
    const ctx = this.canvas.getContext('2d')
    if (!ctx) throw new Error('离屏画布创建失败')
    this.ctx = ctx

    this.fallbackFg = parseColor(opts.theme.foreground ?? '') ?? [0.83, 0.83, 0.83, 1]
    this.fallbackBg = parseColor(opts.theme.background ?? '') ?? [0.12, 0.12, 0.12, 1]
    this.fallbackBgCss = css(this.fallbackBg)
  }

  paint(term: Terminal, opts: { showCursor: boolean; caption: string }): void {
    const ctx = this.ctx
    const buffer = term.buffer.active
    const start = buffer.baseY
    const rows = Math.max(1, term.rows)
    const cols = Math.max(2, term.cols)
    const curW = this.device.cellW * cols
    const curH = this.device.cellH * rows
    const availW = Math.max(1, this.width - this.pad * 2)
    const availH = Math.max(1, this.height - this.pad * 2)

    ctx.fillStyle = this.fallbackBgCss
    ctx.fillRect(0, 0, this.width, this.height)

    if (curW <= availW && curH <= availH) {
      ctx.imageSmoothingEnabled = false
      paintBufferCells(ctx, term, start, rows, cols, this.look, this.device, this.masks, {
        offsetX: Math.floor((this.width - curW) / 2),
        offsetY: Math.floor((this.height - curH) / 2),
        showCursor: opts.showCursor,
        fallbackFg: this.fallbackFg,
        fallbackBg: this.fallbackBg
      })
    } else {
      // 录制途中窗口被拉大时，等比缩放进固定画布，避免右侧和底部被裁掉。
      const scale = Math.min(availW / curW, availH / curH)
      const drawX = Math.floor((this.width - curW * scale) / 2)
      const drawY = Math.floor((this.height - curH * scale) / 2)
      ctx.save()
      ctx.translate(drawX, drawY)
      ctx.scale(scale, scale)
      ctx.imageSmoothingEnabled = true
      paintBufferCells(ctx, term, start, rows, cols, this.look, this.device, this.masks, {
        offsetX: 0,
        offsetY: 0,
        showCursor: opts.showCursor,
        fallbackFg: this.fallbackFg,
        fallbackBg: this.fallbackBg
      })
      ctx.restore()
    }

    if (this.masks.size > GLYPH_CACHE_LIMIT) {
      this.masks.clear()
    }
    if (opts.caption) {
      drawCaptionBadge(ctx, this.width, this.device.dpr, opts.caption)
    }
  }
}

function composeTerminalCanvas(
  term: Terminal,
  start: number,
  end: number,
  look: ComposeLook
): HTMLCanvasElement {
  const cols = Math.max(2, term.cols)
  const rows = Math.max(1, end - start)
  const device = deviceCells(term, look)
  const canvas = document.createElement('canvas')
  canvas.width = device.cellW * cols
  canvas.height = device.cellH * rows
  const ctx = canvas.getContext('2d', { alpha: false })
  if (!ctx) throw new Error('字形图没有建成')
  ctx.imageSmoothingEnabled = false
  const masks = new Map<string, HTMLCanvasElement>()

  const theme = look.theme
  const fallbackFg = parseColor(theme.foreground ?? '') ?? [0.83, 0.83, 0.83, 1]
  const fallbackBg = parseColor(theme.background ?? '') ?? [0.12, 0.12, 0.12, 1]
  ctx.fillStyle = css(fallbackBg)
  ctx.fillRect(0, 0, canvas.width, canvas.height)

  paintBufferCells(ctx, term, start, rows, cols, look, device, masks, {
    offsetX: 0,
    offsetY: 0,
    showCursor: true,
    fallbackFg,
    fallbackBg
  })

  return canvas
}

function paintBufferCells(
  ctx: CanvasRenderingContext2D,
  term: Terminal,
  start: number,
  rows: number,
  cols: number,
  look: ComposeLook,
  device: DeviceCells,
  masks: Map<string, HTMLCanvasElement>,
  extra: {
    offsetX: number
    offsetY: number
    showCursor: boolean
    fallbackFg: [number, number, number, number]
    fallbackBg: [number, number, number, number]
  }
): void {
  const theme = look.theme
  const buffer = term.buffer.active
  const cursorLine = buffer.baseY + buffer.cursorY
  const cursorX = buffer.cursorX
  const cell = buffer.getNullCell()
  const { offsetX, offsetY, fallbackFg, fallbackBg } = extra
  const showCursor = extra.showCursor && !isCursorHidden(term)

  for (let row = 0; row < rows; row += 1) {
    const line = buffer.getLine(start + row)
    for (let col = 0; col < cols; col += 1) {
      const current = line?.getCell(col, cell)
      if (!current || current.getWidth() === 0) continue
      const span = Math.max(1, current.getWidth())
      const cursor = showCursor && start + row === cursorLine && col === cursorX
      let fg = cursor
        ? parseColor(theme.cursorAccent ?? '') ?? fallbackBg
        : cellColor(theme, current, true, fallbackFg, fallbackBg)
      const bg = cursor
        ? parseColor(theme.cursor ?? '') ?? fallbackFg
        : cellColor(theme, current, false, fallbackFg, fallbackBg)
      if (!cursor && current.isDim()) {
        fg = [(fg[0] + bg[0]) * 0.5, (fg[1] + bg[1]) * 0.5, (fg[2] + bg[2]) * 0.5, 1]
      }
      const x = offsetX + col * device.cellW
      const y = offsetY + row * device.cellH
      const w = span * device.cellW
      ctx.fillStyle = css(bg)
      ctx.fillRect(x, y, w, device.cellH)
      if (current.isInvisible()) continue
      const chars = current.getChars()
      if (!chars) continue
      ctx.save()
      ctx.beginPath()
      ctx.rect(x, y, w, device.cellH)
      ctx.clip()
      ctx.fillStyle = css(fg)
      const custom = tryDrawCustomChar(ctx, chars, x, y, device.cellW, device.cellH, look.fontSize, device.dpr)
      if (!custom) {
        const mask = glyphMask(masks, chars, current, term, look, device, w, css(fg), fg)
        ctx.drawImage(mask, x, y)
      }
      const thick = Math.max(1, Math.floor((look.fontSize * device.dpr) / 15))
      if (current.isUnderline() || current.isOverline() || current.isStrikethrough()) {
        ctx.strokeStyle = css(fg)
        ctx.lineWidth = thick
        ctx.beginPath()
        if (current.isUnderline()) {
          const uy = y + device.charTop + device.charH - thick
          ctx.moveTo(x, uy)
          ctx.lineTo(x + w, uy)
        }
        if (current.isOverline()) {
          ctx.moveTo(x, y + device.charTop)
          ctx.lineTo(x + w, y + device.charTop)
        }
        if (current.isStrikethrough()) {
          const sy = y + device.charTop + Math.floor(device.charH / 2)
          ctx.moveTo(x, sy)
          ctx.lineTo(x + w, sy)
        }
        ctx.stroke()
      }
      ctx.restore()
    }
  }
}

function drawCaptionBadge(ctx: CanvasRenderingContext2D, canvasW: number, dpr: number, caption: string): void {
  const text = caption.trim()
  if (!text) return
  ctx.save()
  ctx.imageSmoothingEnabled = true
  const fontPx = Math.round(14 * dpr)
  const padX = Math.round(12 * dpr)
  const height = Math.round(30 * dpr)
  const margin = Math.round(14 * dpr)
  const radius = Math.round(7 * dpr)
  ctx.font = `500 ${fontPx}px "Segoe UI", ui-sans-serif, system-ui, sans-serif`
  const maxW = Math.max(Math.round(60 * dpr), Math.floor(canvasW * 0.48) - padX * 2)
  const shown = shrinkText(ctx, text, maxW)
  const width = Math.ceil(ctx.measureText(shown).width) + padX * 2
  const x = canvasW - width - margin
  const y = margin

  ctx.beginPath()
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, width, height, radius)
  } else {
    ctx.rect(x, y, width, height)
  }
  ctx.fillStyle = 'rgba(12, 13, 16, 0.84)'
  ctx.fill()
  ctx.lineWidth = Math.max(1, Math.round(dpr))
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)'
  ctx.stroke()

  ctx.fillStyle = '#f4f4f5'
  ctx.textBaseline = 'middle'
  ctx.fillText(shown, x + padX, y + height / 2 + Math.round(0.5 * dpr))
  ctx.restore()
}

function shrinkText(ctx: CanvasRenderingContext2D, text: string, maxW: number): string {
  if (ctx.measureText(text).width <= maxW) return text
  let acc = ''
  for (const ch of text) {
    const next = acc + ch
    if (ctx.measureText(next + '…').width > maxW) break
    acc = next
  }
  return acc ? `${acc}…` : '…'
}

function alignEven(n: number): number {
  const v = Math.max(2, Math.round(n))
  return v % 2 === 0 ? v : v + 1
}

function resolveDevice(opts: FramePainterOptions, dpr: number): DeviceCells {
  if (opts.device && opts.device.cellW >= 1 && opts.device.cellH >= 1 && opts.device.charH >= 1) {
    return { ...opts.device, dpr }
  }
  const lineHeight = opts.lineHeight > 0 ? opts.lineHeight : 1
  const letterSpacing = opts.letterSpacing ?? 0
  const charH = Math.max(1, Math.ceil(opts.fontSize * dpr))
  const cellH = Math.max(charH, Math.floor(charH * lineHeight))
  return {
    cellW: Math.max(1, Math.floor(opts.cellWidth * dpr) + Math.round(letterSpacing)),
    cellH,
    charH,
    charLeft: Math.floor(letterSpacing / 2),
    charTop: lineHeight === 1 ? 0 : Math.round((cellH - charH) / 2),
    dpr
  }
}

function deviceCells(term: Terminal, look: ComposeLook): DeviceCells {
  const dpr = window.devicePixelRatio || 1
  const live = liveDevice(term)
  if (live) return { ...live, dpr }
  const lineHeight = term.options.lineHeight ?? 1
  const letterSpacing = term.options.letterSpacing ?? 0
  const charH = Math.max(1, Math.ceil(look.fontSize * dpr))
  const cellH = Math.max(charH, Math.floor(charH * lineHeight))
  return {
    cellW: Math.max(1, Math.floor(look.cellWidth * dpr) + Math.round(letterSpacing)),
    cellH,
    charH,
    charLeft: Math.floor(letterSpacing / 2),
    charTop: lineHeight === 1 ? 0 : Math.round((cellH - charH) / 2),
    dpr
  }
}

function liveDevice(term: Terminal): Omit<DeviceCells, 'dpr'> | null {
  const core = (term as { _core?: { _renderService?: { dimensions?: { device?: DeviceShape } } } })._core
  const device = core?._renderService?.dimensions?.device
  if (!device) return null
  const cellW = device.cell?.width ?? 0
  const cellH = device.cell?.height ?? 0
  const charH = device.char?.height ?? 0
  if (cellW < 1 || cellH < 1 || charH < 1) return null
  return {
    cellW,
    cellH,
    charH,
    charLeft: device.char?.left ?? 0,
    charTop: device.char?.top ?? 0
  }
}

interface DeviceShape {
  cell?: { width?: number; height?: number }
  char?: { height?: number; left?: number; top?: number }
}

/** 白字画在透明底上，再把彩色亚像素收成单一覆盖度，避免截图发虚。 */
function glyphMask(
  cache: Map<string, HTMLCanvasElement>,
  chars: string,
  cell: IBufferCell,
  term: Terminal,
  look: ComposeLook,
  device: DeviceCells,
  slotW: number,
  fgCss: string,
  fg: [number, number, number, number]
): HTMLCanvasElement {
  const key = `${cell.isBold() ? 1 : 0}${cell.isItalic() ? 1 : 0}:${slotW}:${fgCss}:${chars}`
  const hit = cache.get(key)
  if (hit) return hit
  const canvas = document.createElement('canvas')
  canvas.width = slotW
  canvas.height = device.cellH
  const ctx = canvas.getContext('2d', { alpha: true })
  if (!ctx) throw new Error('字形图没有建成')
  ctx.clearRect(0, 0, slotW, device.cellH)
  ctx.font = fontOf(term, cell, device.dpr, look)
  ctx.textBaseline = 'ideographic'
  ctx.fillStyle = '#ffffff'
  ctx.fillText(chars, device.charLeft, device.charTop + device.charH)
  const image = ctx.getImageData(0, 0, slotW, device.cellH)
  const data = image.data
  const red = Math.round(fg[0] * 255)
  const green = Math.round(fg[1] * 255)
  const blue = Math.round(fg[2] * 255)
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3] ?? 0
    const cover = alpha === 0 ? 0 : Math.round((Math.max(data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0) * alpha) / 255)
    data[i] = red
    data[i + 1] = green
    data[i + 2] = blue
    data[i + 3] = cover
  }
  ctx.putImageData(image, 0, 0)
  cache.set(key, canvas)
  return canvas
}

function fontOf(term: Terminal, cell: IBufferCell, dpr: number, look: ComposeLook): string {
  const weight = cell.isBold() ? term.options.fontWeightBold ?? 'bold' : term.options.fontWeight ?? 'normal'
  const italic = cell.isItalic() ? 'italic' : ''
  return `${italic} ${weight} ${Math.max(1, Math.round(look.fontSize * dpr))}px ${look.fontFamily}`
}

function css(color: [number, number, number, number]): string {
  const channel = (value: number) => Math.max(0, Math.min(255, Math.round(value * 255)))
  return `rgb(${channel(color[0])},${channel(color[1])},${channel(color[2])})`
}

function cellColor(
  theme: ITheme,
  cell: IBufferCell,
  wantFg: boolean,
  fallbackFg: [number, number, number, number],
  fallbackBg: [number, number, number, number]
): [number, number, number, number] {
  const fromFg = wantFg !== Boolean(cell.isInverse())
  if (fromFg) {
    if (cell.isFgDefault()) return parseColor(theme.foreground ?? '') ?? fallbackFg
    if (cell.isFgRGB()) return rgb(cell.getFgColor())
    let index = cell.getFgColor()
    if (cell.isBold() && index < 8) index += 8
    return palette(theme, index, fallbackFg)
  }
  if (cell.isBgDefault()) return parseColor(theme.background ?? '') ?? fallbackBg
  if (cell.isBgRGB()) return rgb(cell.getBgColor())
  return palette(theme, cell.getBgColor(), fallbackBg)
}

function palette(theme: ITheme, index: number, fallback: [number, number, number, number]): [number, number, number, number] {
  if (index < 16) {
    const key = ANSI16[index]
    if (!key) return fallback
    return parseColor(theme[key] ?? '') ?? fallback
  }
  if (index < 232) {
    const level = [0, 95, 135, 175, 215, 255]
    const offset = index - 16
    const red = level[Math.floor(offset / 36)] ?? 0
    const green = level[Math.floor((offset % 36) / 6)] ?? 0
    const blue = level[offset % 6] ?? 0
    return [red / 255, green / 255, blue / 255, 1]
  }
  const gray = (8 + (index - 232) * 10) / 255
  return [gray, gray, gray, 1]
}

function rgb(color: number): [number, number, number, number] {
  return [((color >> 16) & 255) / 255, ((color >> 8) & 255) / 255, (color & 255) / 255, 1]
}

function parseColor(input: string): [number, number, number, number] | null {
  const text = input.trim()
  if (text.startsWith('#')) {
    const hex = text.slice(1)
    const full = hex.length === 3 ? hex.split('').map((part) => part + part).join('') : hex
    if (full.length < 6) return null
    return [parseInt(full.slice(0, 2), 16) / 255, parseInt(full.slice(2, 4), 16) / 255, parseInt(full.slice(4, 6), 16) / 255, 1]
  }
  return null
}
