import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type MouseEvent
} from 'react'
import Editor, { loader } from '@monaco-editor/react'
import { Maximize, RotateCcw, RotateCw, ZoomIn, ZoomOut } from 'lucide-react'
import * as monaco from 'monaco-editor'
import DOMPurify from 'dompurify'
import { marked } from 'marked'
import mermaid from 'mermaid'
import { ScrollArea } from '@/components/ui/scroll-area'
import { cn } from '@/lib/utils'
import editorWorker from 'monaco-editor/editor/editor.worker.js?worker'
import jsonWorker from 'monaco-editor/language/json/json.worker.js?worker'
import cssWorker from 'monaco-editor/language/css/css.worker.js?worker'
import htmlWorker from 'monaco-editor/language/html/html.worker.js?worker'
import tsWorker from 'monaco-editor/language/typescript/ts.worker.js?worker'
import { readBuffer, writeBuffer } from '../editor/editorBuffers'
import { bindFindCloseHover } from '../editor/findCloseHover'
import { bindMiddleScroll } from '../editor/middleScroll'
import { mountMermaidViewport } from './mermaidViewport'
import { mountCodeCopyButtons } from './markdownCodeCopy'
import { useAppStore, type EditorTab } from '../stores/useAppStore'
import { terminalFontStack } from '../theme/applyAppearance'

self.MonacoEnvironment = {
  getWorker(_id, label) {
    if (label === 'json') return new jsonWorker()
    if (label === 'css' || label === 'scss' || label === 'less') return new cssWorker()
    if (label === 'html' || label === 'handlebars' || label === 'razor') return new htmlWorker()
    if (label === 'typescript' || label === 'javascript') return new tsWorker()
    return new editorWorker()
  }
}
loader.config({ monaco })

// 单个文件打开时没有 node_modules、tsconfig 这些项目环境，语言检查几乎全是误报，只保留高亮
for (const defaults of [monaco.typescript.typescriptDefaults, monaco.typescript.javascriptDefaults]) {
  defaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: true, noSuggestionDiagnostics: true })
}
monaco.json.jsonDefaults.setDiagnosticsOptions({ validate: false })
for (const defaults of [monaco.css.cssDefaults, monaco.css.scssDefaults, monaco.css.lessDefaults]) {
  defaults.setOptions({ ...defaults.options, validate: false })
}

const EDITOR_THEME = 'termpilot'

/** 主题变量是 applyAppearance 内联到根元素上的十六进制色，Monaco 只认这种格式。 */
function cssColor(name: string): string | undefined {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(value) ? value : undefined
}

function defineEditorTheme(dark: boolean): void {
  const colors: Record<string, string> = {}
  const pick = (key: string, variable: string) => {
    const value = cssColor(variable)
    if (value) colors[key] = value
  }
  pick('editor.background', '--background')
  pick('editor.foreground', '--foreground')
  pick('editorGutter.background', '--background')
  pick('editorLineNumber.foreground', '--muted-foreground')
  pick('editorLineNumber.activeForeground', '--foreground')
  pick('editor.lineHighlightBackground', '--muted')
  pick('editor.selectionBackground', '--accent')
  pick('editorCursor.foreground', '--primary')
  pick('editorWidget.background', '--card')
  pick('editorWidget.border', '--border')
  pick('editorSuggestWidget.background', '--card')
  pick('editorHoverWidget.background', '--card')
  pick('input.background', '--muted')
  pick('focusBorder', '--ring')
  const primary = cssColor('--primary')?.slice(0, 7)
  if (primary) {
    colors['scrollbarSlider.background'] = `${primary}99`
    colors['scrollbarSlider.hoverBackground'] = `${primary}cc`
    colors['scrollbarSlider.activeBackground'] = `${primary}ee`
  }
  monaco.editor.defineTheme(EDITOR_THEME, { base: dark ? 'vs-dark' : 'vs', inherit: true, rules: [], colors })
  monaco.editor.setTheme(EDITOR_THEME)
}

export function isMarkdown(name: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(name)
}

const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
  avif: 'image/avif'
}

function imageType(name: string): string | undefined {
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''
  return IMAGE_TYPES[ext]
}

export function isImage(name: string): boolean {
  return imageType(name) !== undefined
}

/** 图片的 MIME，拼 data: 地址用；认不出时按 png */
export function imageMime(name: string): string {
  return imageType(name) ?? 'image/png'
}

const errorText = (e: unknown) =>
  e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '') : String(e)

/** 主区域里打开的文件：图片显示预览，其余进文本编辑器。 */
export function RemoteEditor(props: { tab: EditorTab }) {
  return isImage(props.tab.name) ? <ImagePreview tab={props.tab} /> : <TextEditor tab={props.tab} />
}

const MIN_SCALE = 0.05
const MAX_SCALE = 32
const ZOOM_STEP = 1.25
const VIEW_PADDING = 32
const IMAGE_TOOL =
  'flex h-7 shrink-0 items-center gap-1 rounded-md text-[13px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground'

type ImageControls = {
  size: { w: number; h: number }
  scale: number
  zoomIn: () => void
  zoomOut: () => void
  fit: () => void
  actual: () => void
  rotate: (delta: number) => void
}

/** 打开着的图片预览把缩放旋转操作登记在这里，标签栏右侧的工具按钮按标签 key 取用 */
const imageControls = new Map<string, ImageControls>()
const controlListeners = new Set<() => void>()

function publishControls(key: string, controls: ImageControls | null): void {
  if (controls) imageControls.set(key, controls)
  else imageControls.delete(key)
  for (const listener of controlListeners) listener()
}

function subscribeControls(listener: () => void): () => void {
  controlListeners.add(listener)
  return () => controlListeners.delete(listener)
}

/** 正在编辑的文本把保存函数登记在这里，标签栏的保存按钮按标签 key 调用。 */
const textSaves = new Map<string, () => Promise<void>>()

export function saveTextFile(key: string): Promise<void> | undefined {
  return textSaves.get(key)?.()
}

const textReloads = new Map<string, () => Promise<void>>()

export function reloadTextFile(key: string): Promise<void> | undefined {
  return textReloads.get(key)?.()
}

/** 标签栏右侧的图片工具：尺寸、缩放、旋转。compact 只收紧间距，图标大小不变。 */
export function ImageTools(props: { tabKey: string; compact?: boolean }) {
  const controls = useSyncExternalStore(subscribeControls, () => imageControls.get(props.tabKey))
  if (!controls) return null
  const pad = props.compact ? 'px-1' : 'px-2'
  const tool = cn(IMAGE_TOOL, pad)
  return (
    <div className={cn('flex shrink-0 items-center', props.compact ? 'gap-0' : 'gap-1')}>
      <span className={cn('shrink-0 text-xs text-muted-foreground tabular-nums', pad)}>
        {controls.size.w} × {controls.size.h}
      </span>
      <button type="button" title="缩小（-）" className={tool} onClick={controls.zoomOut}>
        <ZoomOut className="size-4" />
      </button>
      <span className="w-11 shrink-0 text-center text-xs text-muted-foreground tabular-nums">
        {Math.round(controls.scale * 100)}%
      </span>
      <button type="button" title="放大（+）" className={tool} onClick={controls.zoomIn}>
        <ZoomIn className="size-4" />
      </button>
      <button type="button" title="适应窗口（0）" className={tool} onClick={controls.fit}>
        <Maximize className="size-4" />
        适应
      </button>
      <button type="button" title="原始大小（1）" className={tool} onClick={controls.actual}>
        1:1
      </button>
      <button type="button" title="向左旋转（Shift+R）" className={tool} onClick={() => controls.rotate(-90)}>
        <RotateCcw className="size-4" />
      </button>
      <button type="button" title="向右旋转（R）" className={tool} onClick={() => controls.rotate(90)}>
        <RotateCw className="size-4" />
      </button>
    </div>
  )
}

/**
 * 图片预览。默认缩放到能看全（小图不放大），点一下在原始大小和适应窗口之间切换。
 * Ctrl+滚轮以鼠标位置为中心缩放；+ - 0 1 R 键分别是放大、缩小、适应、原始大小、旋转。
 * 读出的 data URL 放在编辑器缓存里，切标签不重新下载，关标签时一起丢掉。
 */
function ImagePreview(props: { tab: EditorTab }) {
  const tab = props.tab
  const [src, setSrc] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  const [view, setView] = useState({ w: 0, h: 0 })
  /** null 表示适应窗口，随窗口大小变化 */
  const [zoom, setZoom] = useState<number | null>(null)
  const [rotation, setRotation] = useState(0)
  const rootRef = useRef<HTMLDivElement>(null)
  /** 缩放前鼠标所在的图片相对位置，缩放后把它滚回鼠标下面 */
  const anchorRef = useRef<{ fx: number; fy: number; x: number; y: number } | null>(null)

  const sideways = rotation % 180 !== 0
  const boxW = size ? (sideways ? size.h : size.w) : 0
  const boxH = size ? (sideways ? size.w : size.h) : 0
  const fit =
    size && view.w > 0
      ? Math.min(1, Math.max(view.w - VIEW_PADDING, 1) / boxW, Math.max(view.h - VIEW_PADDING, 1) / boxH)
      : 1
  const scale = zoom ?? fit

  const zoomTo = (next: number, at?: { x: number; y: number }) => {
    const root = rootRef.current
    const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, next))
    if (root && size) {
      const rect = root.getBoundingClientRect()
      const x = at ? at.x - rect.left : rect.width / 2
      const y = at ? at.y - rect.top : rect.height / 2
      const contentW = Math.max(boxW * scale + VIEW_PADDING, rect.width)
      const contentH = Math.max(boxH * scale + VIEW_PADDING, rect.height)
      anchorRef.current = { fx: (root.scrollLeft + x) / contentW, fy: (root.scrollTop + y) / contentH, x, y }
    }
    setZoom(clamped)
  }

  const rotate = (delta: number) => {
    anchorRef.current = null
    setRotation((r) => (r + delta + 360) % 360)
  }

  useLayoutEffect(() => {
    const root = rootRef.current
    const anchor = anchorRef.current
    anchorRef.current = null
    if (!root || !anchor) return
    root.scrollLeft = anchor.fx * root.scrollWidth - anchor.x
    root.scrollTop = anchor.fy * root.scrollHeight - anchor.y
  }, [zoom])

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const observer = new ResizeObserver(() => setView({ w: root.clientWidth, h: root.clientHeight }))
    observer.observe(root)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey || !size) return
      e.preventDefault()
      zoomTo(scale * (e.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP), { x: e.clientX, y: e.clientY })
    }
    root.addEventListener('wheel', onWheel, { passive: false })
    return () => root.removeEventListener('wheel', onWheel)
  })

  const onKeyDown = (e: KeyboardEvent) => {
    if (!size || e.ctrlKey || e.altKey || e.metaKey) return
    const actions: Record<string, () => void> = {
      '+': () => zoomTo(scale * ZOOM_STEP),
      '=': () => zoomTo(scale * ZOOM_STEP),
      '-': () => zoomTo(scale / ZOOM_STEP),
      '0': () => setZoom(null),
      '1': () => zoomTo(1),
      r: () => rotate(90),
      R: () => rotate(-90)
    }
    const action = actions[e.key]
    if (!action) return
    e.preventDefault()
    action()
  }

  useEffect(() => {
    let cancelled = false
    const cached = readBuffer(tab.key)
    if (cached?.loaded) {
      setSrc(cached.text)
      setError(cached.error)
      setLoading(false)
      return
    }
    setLoading(true)
    setError('')
    const read = tab.sessionId
      ? window.api.sftp.readImage(tab.sessionId, tab.path)
      : window.api.localfs.readImage(tab.path)
    read
      .then((base64) => {
        const url = `data:${imageType(tab.name)};base64,${base64}`
        writeBuffer(tab.key, { text: url, saved: url, loaded: true, error: '' })
        if (!cancelled) setSrc(url)
      })
      .catch((e) => {
        const message = errorText(e)
        writeBuffer(tab.key, { text: '', saved: '', loaded: true, error: message })
        if (!cancelled) setError(message)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [tab.key, tab.path, tab.sessionId, tab.name])

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    return bindMiddleScroll(root, (dx, dy) => root.scrollBy(dx, dy))
  }, [])

  useEffect(() => {
    if (!size) return
    publishControls(tab.key, {
      size,
      scale,
      zoomIn: () => zoomTo(scale * ZOOM_STEP),
      zoomOut: () => zoomTo(scale / ZOOM_STEP),
      fit: () => setZoom(null),
      actual: () => zoomTo(1),
      rotate
    })
    return () => publishControls(tab.key, null)
  })

  const zoomedIn = zoom !== null && zoom > fit + 1e-6

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      {error && <p className="px-3 py-2 text-xs text-destructive">{error}</p>}
      <div ref={rootRef} tabIndex={0} className="min-h-0 flex-1 overflow-auto outline-none" onKeyDown={onKeyDown}>
        {loading && <p className="p-4 text-xs text-muted-foreground">正在读取图片…</p>}
        {!loading && src && (
          <div className="flex min-h-full min-w-full w-max p-4">
            <div className="relative m-auto shrink-0" style={{ width: boxW * scale, height: boxH * scale }}>
              <img
                src={src}
                alt={tab.name}
                draggable={false}
                title={zoomedIn ? '点击缩放到窗口大小' : '点击查看原始大小'}
                className={cn(
                  'absolute top-1/2 left-1/2 max-w-none bg-[image:conic-gradient(#8884_25%,transparent_0_50%,#8884_0_75%,transparent_0)] bg-[length:16px_16px]',
                  size ? '' : 'invisible',
                  zoomedIn ? 'cursor-zoom-out' : 'cursor-zoom-in'
                )}
                style={{
                  width: size ? size.w * scale : undefined,
                  height: size ? size.h * scale : undefined,
                  transform: `translate(-50%, -50%) rotate(${rotation}deg)`,
                  imageRendering: scale >= 4 ? 'pixelated' : undefined
                }}
                onLoad={(e) => setSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
                onError={() => setError('图片无法显示，可能已损坏或格式不受支持')}
                onClick={(e) => (zoomedIn ? setZoom(null) : zoomTo(fit < 1 ? 1 : fit * 2, { x: e.clientX, y: e.clientY }))}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

/** 文本编辑器。Ctrl/Cmd+S 写回原文件（SSH 服务器或本机）。查看模式只读，Markdown 显示渲染结果。 */
function TextEditor(props: { tab: EditorTab }) {
  const tab = props.tab
  const setEditorDirty = useAppStore((s) => s.setEditorDirty)
  const dark = useAppStore((s) => s.resolvedApp === 'dark')
  const themeId = useAppStore((s) => s.appearance.theme)
  const fontFamily = useAppStore((s) => terminalFontStack(s.appearance.terminalFont))
  const fontSize = useAppStore((s) => s.appearance.terminalSize)
  const wrap = useAppStore((s) => s.editorWrap)
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const textRef = useRef('')
  const savedRef = useRef('')

  const remember = (next: string, saved: string) => {
    textRef.current = next
    savedRef.current = saved
    writeBuffer(tab.key, { text: next, saved, loaded: true, error: '' })
    const dirty = next !== saved
    const row = useAppStore.getState().editorTabs.find((t) => t.key === tab.key)
    if (row && row.dirty !== dirty) setEditorDirty(tab.key, dirty)
  }

  const load = useCallback(async (force = false) => {
    const cached = readBuffer(tab.key)
    if (!force && cached?.loaded) {
      textRef.current = cached.text
      savedRef.current = cached.saved
      setText(cached.text)
      setError(cached.error)
      setLoading(false)
      return
    }
    setLoading(true)
    setError('')
    try {
      const content = tab.sessionId
        ? await window.api.sftp.read(tab.sessionId, tab.path)
        : await window.api.localfs.read(tab.path)
      remember(content, content)
      setText(content)
    } catch (e) {
      const message = e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '') : String(e)
      writeBuffer(tab.key, { text: '', saved: '', loaded: true, error: message })
      setError(message)
    } finally {
      setLoading(false)
    }
  }, [tab.key, tab.path, tab.sessionId])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    const reload = () => load(true)
    textReloads.set(tab.key, reload)
    return () => {
      if (textReloads.get(tab.key) === reload) textReloads.delete(tab.key)
    }
  }, [tab.key, load])

  const save = useCallback(async () => {
    try {
      if (tab.sessionId) {
        await window.api.sftp.write(tab.sessionId, tab.path, textRef.current)
      } else {
        await window.api.localfs.write(tab.path, textRef.current)
      }
      remember(textRef.current, textRef.current)
      setError('')
    } catch (e) {
      setError(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '') : String(e))
    }
  }, [tab.key, tab.path, tab.sessionId])

  useEffect(() => {
    textSaves.set(tab.key, save)
    return () => {
      if (textSaves.get(tab.key) === save) textSaves.delete(tab.key)
    }
  }, [tab.key, save])

  useEffect(() => {
    defineEditorTheme(dark)
  }, [dark, themeId])

  // 内嵌字体用到才下载，Monaco 先按后备字体量了字宽，到了要重量，否则光标和字错位
  useEffect(() => {
    void document.fonts.load(`${fontSize}px ${fontFamily}`).then(() => monaco.editor.remeasureFonts())
  }, [fontFamily, fontSize])

  const showPreview = tab.readOnly && isMarkdown(tab.name)

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      {error && <p className="px-3 py-2 text-xs text-destructive">{error}</p>}
      <div className="min-h-0 flex-1">
        {!loading && !error && showPreview && (
          <MarkdownPreview text={text} filePath={tab.path} sessionId={tab.sessionId} />
        )}
        {!loading && !error && !showPreview && (
          <Editor
            height="100%"
            language={languageOf(tab.name)}
            theme={EDITOR_THEME}
            value={text}
            beforeMount={() => defineEditorTheme(dark)}
            onChange={(value) => {
              const next = value ?? ''
              setText(next)
              remember(next, savedRef.current)
            }}
            onMount={(ed, api) => {
              // 用 addAction 不用 addCommand：后者的快捷键是全局的，分屏两栏都开着文件时会保存到后建的那个
              ed.addAction({
                id: 'termpilot.save',
                label: '保存',
                keybindings: [api.KeyMod.CtrlCmd | api.KeyCode.KeyS],
                run: () => void save()
              })
              const host = ed.getContainerDomNode()
              const unbindScroll = bindMiddleScroll(host, (dx, dy) =>
                ed.setScrollPosition({ scrollLeft: ed.getScrollLeft() + dx, scrollTop: ed.getScrollTop() + dy })
              )
              const unbindHover = bindFindCloseHover(host)
              ed.onDidDispose(() => {
                unbindScroll()
                unbindHover()
              })
            }}
            options={{
              automaticLayout: true,
              fontFamily,
              fontSize,
              readOnly: tab.readOnly,
              readOnlyMessage: { value: '查看模式，点右上角“编辑”后可修改' },
              minimap: { enabled: false },
              overviewRulerLanes: 0,
              // 中文里的全角括号、逗号会被当成易混淆字符加框
              unicodeHighlight: { ambiguousCharacters: false },
              scrollbar: { verticalScrollbarSize: 6, horizontalScrollbarSize: 6, useShadows: false },
              scrollBeyondLastLine: false,
              wordWrap: wrap ? 'on' : 'off'
            }}
          />
        )}
      </div>
    </div>
  )
}

/**
 * 向 Typora 的宽松习惯对齐：Typora 里任何数字都能打断段落开始一个列表，
 * CommonMark 只认 1.。给紧跟在文字行后面的「数字. 」行补一个空行，
 * 让 marked 也认。上一行已经是列表项或空行时不动，引用块和代码围栏里不动。
 */
function loosenLists(md: string): string {
  const lines = md.split('\n')
  const out: string[] = []
  let inFence = false
  for (const line of lines) {
    if (/^\s{0,3}(```|~~~)/.test(line)) inFence = !inFence
    const prev = out[out.length - 1]
    if (
      !inFence &&
      /^\d{1,9}[.)]\s/.test(line) &&
      prev !== undefined &&
      prev.trim() !== '' &&
      !/^\s*([-*+]|\d{1,9}[.)])\s/.test(prev) &&
      !/^\s*>/.test(prev)
    ) {
      out.push('')
    }
    out.push(line)
  }
  return out.join('\n')
}

mermaid.initialize({
  startOnLoad: false,
  securityLevel: 'strict',
  theme: 'base',
  look: 'neo',
  htmlLabels: false,
  themeVariables: {
    background: 'transparent',
    fontFamily: 'system-ui, sans-serif',
    fontSize: '14px',
    primaryColor: '#1f2937',
    primaryTextColor: '#e5e7eb',
    primaryBorderColor: '#64748b',
    secondaryColor: '#111827',
    tertiaryColor: 'transparent',
    textColor: '#e5e7eb',
    titleColor: '#e5e7eb',
    lineColor: '#64748b',
    clusterBkg: 'rgba(148, 163, 184, 0.06)',
    clusterBorder: '#334155',
    edgeLabelBackground: '#1f2937'
  },
  flowchart: {
    nodeSpacing: 36,
    rankSpacing: 42
  }
})
let mermaidSeq = 0

function isExternalSrc(src: string): boolean {
  return /^(https?:|data:|blob:)/i.test(src)
}

/** 把 Markdown 里的图片路径按当前 .md 文件所在目录解析成完整路径，兼容 POSIX（SSH）与 Windows 本机。 */
function resolveMarkdownImagePath(baseFilePath: string, rawSrc: string): string | null {
  let clean = rawSrc.split(/[?#]/)[0].trim()
  if (!clean) return null
  try {
    clean = decodeURIComponent(clean)
  } catch {
    /* 含非法百分号编码时保留原样 */
  }
  const winBase = /^[a-zA-Z]:[\\/]/.test(baseFilePath)
  if (/^file:\/\//i.test(clean)) {
    const stripped = clean.replace(/^file:\/\//i, '')
    clean = /^\/[a-zA-Z]:[\\/]/.test(stripped) ? stripped.slice(1) : stripped
  }
  if (/^[a-zA-Z]:[\\/]/.test(clean)) return clean.replace(/\//g, '\\')
  if (clean.startsWith('~/')) return clean
  if (clean.startsWith('/') && !winBase) {
    const parts: string[] = []
    for (const seg of clean.split('/')) {
      if (!seg || seg === '.') continue
      if (seg === '..') parts.pop()
      else parts.push(seg)
    }
    return `/${parts.join('/')}`
  }
  const baseNorm = baseFilePath.replace(/\\/g, '/')
  const dir = baseNorm.includes('/') ? baseNorm.slice(0, baseNorm.lastIndexOf('/')) : ''
  const driveMatch = winBase ? /^([a-zA-Z]:)(?:\/(.*))?$/.exec(dir) : null
  const drive = driveMatch?.[1] ?? ''
  const baseParts = (driveMatch ? (driveMatch[2] ?? '') : dir).split('/').filter(Boolean)
  for (const seg of clean.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') baseParts.pop()
    else baseParts.push(seg)
  }
  if (drive) return `${drive}\\${baseParts.join('\\')}`
  return baseNorm.startsWith('/') ? `/${baseParts.join('/')}` : baseParts.join('/')
}

/** 拦截相对/本地图片 src，先挪到 data-md-src，避免 WebView2 先发 404 请求或闪裂图图标。 */
function prepareMarkdownHtml(sanitized: string): string {
  const tpl = document.createElement('template')
  tpl.innerHTML = sanitized
  for (const img of tpl.content.querySelectorAll<HTMLImageElement>('img')) {
    const raw = img.getAttribute('src')?.trim() ?? ''
    if (!raw || isExternalSrc(raw)) continue
    img.setAttribute('data-md-src', raw)
    img.removeAttribute('src')
  }
  return tpl.innerHTML
}

function MarkdownPreview(props: { text: string; filePath: string; sessionId: string | null }) {
  const html = useMemo(
    // gfm + breaks 对齐 Typora：单个换行就换行，不用行尾两个空格
    () =>
      prepareMarkdownHtml(
        DOMPurify.sanitize(marked.parse(loosenLists(props.text), { async: false, gfm: true, breaks: true }))
      ),
    [props.text]
  )
  // 链接默认会把整个应用窗口导航走，外链交给系统浏览器，其他链接不响应
  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    const link = (e.target as HTMLElement).closest('a')
    if (!link) return
    e.preventDefault()
    const href = link.getAttribute('href') ?? ''
    if (/^(https?:|mailto:)/i.test(href)) window.runtime.BrowserOpenURL(href)
  }
  const rootRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const root = rootRef.current
    const viewport = root?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
    if (!root || !viewport) return
    return bindMiddleScroll(root, (dx, dy) => viewport.scrollBy(dx, dy))
  }, [])
  useEffect(() => {
    const root = contentRef.current
    if (!root) return
    let cancelled = false
    mountCodeCopyButtons(root)

    // 按当前 .md 所在目录读取相对/绝对路径图片（SSH 走 sftp.readImage，本机走 localfs.readImage）
    const pendingImages = new Map<string, Promise<string>>()
    for (const img of root.querySelectorAll<HTMLImageElement>('img[data-md-src]')) {
      const raw = img.getAttribute('data-md-src') ?? ''
      const resolved = resolveMarkdownImagePath(props.filePath, raw)
      if (!resolved) {
        img.setAttribute('src', raw)
        continue
      }
      let job = pendingImages.get(resolved)
      if (!job) {
        const read = props.sessionId
          ? window.api.sftp.readImage(props.sessionId, resolved)
          : window.api.localfs.readImage(resolved)
        job = read.then((base64) => `data:${imageMime(resolved)};base64,${base64}`)
        pendingImages.set(resolved, job)
      }
      void job
        .then((url) => {
          if (cancelled || !img.isConnected) return
          img.src = url
        })
        .catch(() => {
          if (cancelled || !img.isConnected) return
          img.setAttribute('src', raw)
        })
    }

    const blocks = Array.from(root.querySelectorAll<HTMLElement>('pre > code.language-mermaid'))
    for (const block of blocks) {
      const pre = block.parentElement
      if (!pre) continue
      const source = block.textContent ?? ''
      void mermaid.render(`mermaid-${++mermaidSeq}`, source).then(({ svg }) => {
        if (cancelled || !pre.isConnected) return
        const container = document.createElement('div')
        container.className = 'relative my-4 h-[65vh] min-h-80 overflow-hidden rounded-md border border-border/60 bg-background select-none'
        container.innerHTML = DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true, html: true } })
        container.querySelectorAll('[filter]').forEach((el) => el.removeAttribute('filter'))
        container.querySelectorAll('[stroke]').forEach((el) => {
          if ((el.getAttribute('stroke') ?? '').startsWith('url(')) el.setAttribute('stroke', '#64748b')
        })
        container.querySelectorAll('style').forEach((style) => {
          style.textContent = (style.textContent ?? '')
            .replace(/filter\s*:\s*drop-shadow\([^)]*\)\s*;?/gi, 'filter:none;')
            .replace(/stroke\s*:\s*url\(#[^)]+\)/gi, 'stroke:#64748b')
        })
        mountMermaidViewport(container)
        pre.replaceWith(container)
      }).catch(() => {
        if (cancelled || !pre.isConnected) return
        const message = document.createElement('p')
        message.className = 'text-sm text-destructive'
        message.textContent = 'Mermaid 图形渲染失败，请检查语法'
        pre.after(message)
      })
    }
    return () => {
      cancelled = true
    }
  }, [html, props.filePath, props.sessionId])
  return (
    <ScrollArea ref={rootRef} className="h-full">
      <div
        ref={contentRef}
        className="markdown-body mx-auto max-w-4xl px-8 py-6"
        onClick={onClick}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </ScrollArea>
  )
}

function languageOf(name: string): string {
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''
  const known: Record<string, string> = {
    js: 'javascript',
    jsx: 'javascript',
    mjs: 'javascript',
    ts: 'typescript',
    tsx: 'typescript',
    json: 'json',
    md: 'markdown',
    py: 'python',
    sh: 'shell',
    bash: 'shell',
    yml: 'yaml',
    yaml: 'yaml',
    html: 'html',
    css: 'css',
    scss: 'scss',
    xml: 'xml',
    sql: 'sql',
    go: 'go',
    rs: 'rust',
    c: 'c',
    cpp: 'cpp',
    h: 'c',
    vue: 'html'
  }
  return known[ext] ?? 'plaintext'
}
