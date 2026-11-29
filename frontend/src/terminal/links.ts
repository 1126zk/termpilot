import type { IBufferLine, ILink, Terminal } from '@xterm/xterm'
import { FILE_PATH, hideImageHover, IMAGE_PATH, openFilePath, openImagePath, showImageHover } from './imageHover'

// 只收 ASCII。中文和全角标点不是网址的一部分，吞进去的话下划线会铺到地址后面的字上。
const URL_PATTERN = /https?:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&'*+,;=%()]+/g

/**
 * 把一行拼成文字，同时记下每个字符落在哪一格、占几格。
 * 中文等宽字符占两格却只是一个字符，按字符下标当列号会让后面的链接整体左偏。
 */
function lineCells(line: IBufferLine | undefined): { text: string; col: number[]; width: number[] } {
  let text = ''
  const col: number[] = []
  const width: number[] = []
  if (!line) return { text, col, width }
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x)
    const w = cell?.getWidth() ?? 1
    if (w === 0) continue // 宽字符的后半格
    const chars = cell?.getChars() || ' '
    for (let i = 0; i < chars.length; i++) {
      text += chars[i]
      col.push(x)
      width.push(w)
    }
  }
  return { text: text.trimEnd(), col, width }
}

interface OscCell {
  getWidth(): number
  hasExtendedAttrs?: () => number
  extended?: { urlId?: number }
}

/** 程序用 OSC 8 标在这一格上的 http(s) 地址。宽字符的后半格算到前一格。 */
function oscHttpAt(term: Terminal, line: IBufferLine, x: number): string | null {
  const cell = line.getCell(x) as OscCell | undefined
  if (!cell) return null
  if (cell.getWidth() === 0 && x > 0) return oscHttpAt(term, line, x - 1)
  const id = cell.hasExtendedAttrs?.() ? cell.extended?.urlId : 0
  if (!id) return null
  const uri = (term as unknown as {
    _core?: { _oscLinkService?: { getLinkData(linkId: number): { uri?: string } | undefined } }
  })._core?._oscLinkService?.getLinkData(id)?.uri
  return uri && /^https?:\/\//i.test(uri) ? uri : null
}

/** xterm 正在悬停的那条 http(s) 链接。下划线就是它画的，点哪条开哪条。 */
export function activeHttpLink(term: Terminal): string | null {
  const text = linkifierLink(term)?.text
  return typeof text === 'string' && /^https?:\/\//i.test(text) ? text : null
}

/** 去掉句尾标点。成对的括号留着，单独多出来的右括号（包在句子里的网址）去掉。 */
function cleanUrl(raw: string): string {
  let end = raw.length
  while (end > 0 && isUrlTrailer(raw, end - 1)) end -= 1
  return raw.slice(0, end)
}

function isUrlTrailer(raw: string, index: number): boolean {
  const ch = raw[index]
  if ('.,;:!?'.includes(ch) || '，。；、'.includes(ch)) return true
  if (ch !== ')' && ch !== '）' && ch !== ']' && ch !== '】') return false
  const open = ch === ')' || ch === '）' ? '(' : '['
  const openFull = ch === ')' || ch === '）' ? '（' : '【'
  let unmatched = 0
  for (let i = 0; i < index; i++) {
    const c = raw[i]
    if (c === open || c === openFull) unmatched += 1
    else if (c === ch) unmatched -= 1
  }
  return unmatched <= 0
}

function linkifierLink(term: Terminal): ILink | undefined {
  return (term as unknown as {
    _core?: { linkifier?: { currentLink?: { link?: ILink } } }
  })._core?.linkifier?.currentLink?.link
}

/**
 * 这一格上的 http(s) 链接。普通网址会把自动换行的后续行拼回去。
 * 只认点中的那一格，不把整行都当成链接，否则同一行里的地址没法单独选中复制。
 * 全屏程序占着鼠标时，点在链接上的选字和打开都靠它，不把点击发给程序。
 */
export function httpLinkAt(term: Terminal, bufferX: number, bufferY: number): string | null {
  const buffer = term.buffer.active
  const direct = buffer.getLine(bufferY)
  if (!direct || bufferX < 0 || bufferX >= direct.length) return null
  const x = direct.getCell(bufferX)?.getWidth() === 0 && bufferX > 0 ? bufferX - 1 : bufferX
  const osc = oscHttpAt(term, direct, x)
  if (osc) return osc

  let start = bufferY
  while (start > 0 && buffer.getLine(start)?.isWrapped) start -= 1
  let text = ''
  const col: number[] = []
  const row: number[] = []
  for (let y = start; ; y++) {
    const cells = lineCells(buffer.getLine(y) ?? undefined)
    for (let i = 0; i < cells.text.length; i++) {
      text += cells.text[i]
      col.push(cells.col[i])
      row.push(y)
    }
    if (y - start > 80 || !buffer.getLine(y + 1)?.isWrapped) break
  }
  for (const match of text.matchAll(URL_PATTERN)) {
    const cleaned = cleanUrl(match[0])
    if (!cleaned || match.index === undefined) continue
    const end = match.index + cleaned.length
    for (let i = match.index; i < end; i++) {
      if (row[i] === bufferY && col[i] === x) return cleaned
    }
  }
  return null
}

/** 一段文字在屏幕上的位置：横向中点和所在行的上下沿（视口坐标）。终端没挂在画面上时返回 null */
function linkBox(
  term: Terminal,
  cells: { col: number[]; width: number[] },
  index: number,
  length: number,
  lineNumber: number
): { centerX: number; top: number; bottom: number } | null {
  const screen = term.element?.querySelector('.xterm-screen')
  if (!screen || term.cols === 0 || term.rows === 0) return null
  const rect = screen.getBoundingClientRect()
  const cellW = rect.width / term.cols
  const cellH = rect.height / term.rows
  const last = index + length - 1
  const startCol = cells.col[index]
  const endCol = cells.col[last] + cells.width[last]
  const row = lineNumber - 1 - term.buffer.active.viewportY
  const top = rect.top + row * cellH
  return { centerX: rect.left + ((startCol + endCol) / 2) * cellW, top, bottom: top + cellH }
}

/**
 * 终端里的链接，都是按住 Ctrl/Cmd 才有下划线、才能点：
 * - 普通网址，以及程序用 OSC 8 标出的超链接：Ctrl+点击用系统浏览器打开
 * - 图片路径：悬停弹出预览（不用按 Ctrl），Ctrl+点击用图片查看器打开
 * - 普通文件路径：Ctrl+点击进入编辑器，没有悬停预览
 */
export function bindTerminalLinks(term: Terminal, termId: string): () => void {
  let hovered: ILink | null = null
  const updateModifier = (event: { ctrlKey: boolean; metaKey: boolean }) => {
    if (!hovered?.decorations) return
    hovered.decorations.pointerCursor = event.ctrlKey || event.metaKey
    hovered.decorations.underline = event.ctrlKey || event.metaKey
  }
  const clearModifier = () => {
    if (!hovered?.decorations) return
    hovered.decorations.pointerCursor = false
    hovered.decorations.underline = false
  }
  window.addEventListener('keydown', updateModifier)
  window.addEventListener('keyup', updateModifier)
  window.addEventListener('blur', clearModifier)

  // 没设 linkHandler 时，xterm 对 OSC 8 会 window.confirm 再 window.open。
  // 内置 provider 不带 decorations，悬停还会一直带下划线。这里改成和普通网址一样。
  term.options.linkHandler = {
    activate(event, uri) {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      if (/^https?:\/\//i.test(uri)) window.runtime.BrowserOpenURL(uri)
    }
  }
  const unpatchOsc = patchOscLinks(term, {
    hover(link, event) {
      hovered = link
      // xterm 先回调 hover，返回后才把 decorations 换成可监听的代理。
      // 同步改写会被丢掉，所以等当前调用栈结束再按修饰键刷一次。
      queueMicrotask(() => {
        if (hovered === link) updateModifier(event)
      })
    },
    leave(link) {
      if (hovered === link) hovered = null
      clearLinkDecorations(link)
    }
  })

  const makeLink = (
    text: string,
    index: number,
    lineNumber: number,
    cells: { col: number[]; width: number[] },
    open: (url: string) => void,
    onHover?: (event: MouseEvent) => void,
    onLeave?: () => void
  ): ILink => {
    const last = index + text.length - 1
    const link: ILink = {
      text,
      decorations: { pointerCursor: false, underline: false },
      // range 的列号从 1 起、含尾
      range: {
        start: { x: cells.col[index] + 1, y: lineNumber },
        end: { x: cells.col[last] + cells.width[last], y: lineNumber }
      },
      activate: (event, value) => {
        if (!event.ctrlKey && !event.metaKey) return
        event.preventDefault()
        open(value)
      },
      hover: (event) => {
        hovered = link
        updateModifier(event)
        onHover?.(event)
      },
      leave: () => {
        if (hovered === link) hovered = null
        if (link.decorations) {
          link.decorations.pointerCursor = false
          link.decorations.underline = false
        }
        onLeave?.()
      }
    }
    return link
  }

  const provider = term.registerLinkProvider({
    provideLinks(lineNumber, callback) {
      const cells = lineCells(term.buffer.active.getLine(lineNumber - 1))
      const line = cells.text
      const links: ILink[] = []
      for (const match of line.matchAll(URL_PATTERN)) {
        const text = cleanUrl(match[0])
        if (!text || match.index === undefined) continue
        links.push(makeLink(text, match.index, lineNumber, cells, (url) => window.runtime.BrowserOpenURL(url)))
      }
      for (const match of line.matchAll(IMAGE_PATH)) {
        const path = match[1]
        if (!path || match.index === undefined) continue
        links.push(
          makeLink(
            path,
            match.index,
            lineNumber,
            cells,
            () => openImagePath(termId, path),
            () => {
              const box = linkBox(term, cells, match.index!, path.length, lineNumber)
              if (box) showImageHover({ termId, path, ...box })
            },
            () => hideImageHover(termId, path)
          )
        )
      }
      for (const match of line.matchAll(FILE_PATH)) {
        const path = match[1]
        if (!path || match.index === undefined) continue
        links.push(makeLink(path, match.index, lineNumber, cells, () => openFilePath(termId, path)))
      }
      callback(links.length > 0 ? links : undefined)
    }
  })
  return () => {
    unpatchOsc()
    term.options.linkHandler = null
    provider.dispose()
    window.removeEventListener('keydown', updateModifier)
    window.removeEventListener('keyup', updateModifier)
    window.removeEventListener('blur', clearModifier)
  }
}

function clearLinkDecorations(link: ILink): void {
  if (!link.decorations) return
  link.decorations.pointerCursor = false
  link.decorations.underline = false
}

/**
 * OSC 8 由 xterm 构造时注册的内置 provider 提供，排在 registerLinkProvider 之前。
 * linkHandler 管不住下划线，只能在它交出来的链接上把 decorations 改成按住修饰键才显示。
 */
function patchOscLinks(
  term: Terminal,
  hooks: {
    hover: (link: ILink, event: MouseEvent) => void
    leave: (link: ILink) => void
  }
): () => void {
  const provider = (term as unknown as {
    _core?: { _linkProviderService?: { linkProviders?: { provideLinks: (line: number, cb: (links: ILink[] | undefined) => void) => void }[] } }
  })._core?._linkProviderService?.linkProviders?.[0]
  if (!provider) return () => {}
  const original = provider.provideLinks.bind(provider)
  provider.provideLinks = (line, callback) => {
    original(line, (links) => {
      for (const link of links ?? []) {
        link.decorations = { pointerCursor: false, underline: false }
        const previousHover = link.hover
        const previousLeave = link.leave
        link.hover = (event, text) => {
          hooks.hover(link, event)
          previousHover?.(event, text)
        }
        link.leave = (event, text) => {
          hooks.leave(link)
          previousLeave?.(event, text)
        }
      }
      callback(links)
    })
  }
  return () => {
    provider.provideLinks = original
  }
}
