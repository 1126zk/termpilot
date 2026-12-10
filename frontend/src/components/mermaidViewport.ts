import { useAppStore } from '../stores/useAppStore'

const MIN_SCALE = 0.2
const MAX_SCALE = 8
const EXPORT_PAD = 24
const EXPORT_MAX_EDGE = 8192

const DOWNLOAD_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="size-4"><path d="M12 15V3"/><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/></svg>'

/** 挂在缩放控件左侧的自定义按钮，html 是按钮内部的 SVG。 */
export interface MermaidViewportAction {
  key: string
  title: string
  html: string
  onClick: () => void
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step))
  }
  return btoa(binary)
}

function resolveCanvasHex(el: HTMLElement): string {
  let cur: HTMLElement | null = el
  let raw = ''
  while (cur) {
    const bg = getComputedStyle(cur).backgroundColor
    if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') {
      raw = bg
      break
    }
    cur = cur.parentElement
  }
  const probe = document.createElement('canvas')
  probe.width = 1
  probe.height = 1
  const ctx = probe.getContext('2d')
  if (!ctx) return '#1e1e1e'
  ctx.fillStyle = '#1e1e1e'
  ctx.fillRect(0, 0, 1, 1)
  if (raw) {
    ctx.fillStyle = raw
    ctx.fillRect(0, 0, 1, 1)
  }
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`
}

function buildStandaloneSvg(svg: SVGSVGElement, bgHex: string): { markup: string; width: number; height: number } {
  const vb = svg.viewBox.baseVal
  let vx = vb?.x ?? 0
  let vy = vb?.y ?? 0
  let vw = vb?.width ?? 0
  let vh = vb?.height ?? 0
  if (!(vw > 0 && vh > 0)) {
    const bbox = svg.getBBox()
    vx = bbox.x
    vy = bbox.y
    vw = bbox.width
    vh = bbox.height
  }
  if (!(vw > 0 && vh > 0)) {
    const rect = svg.getBoundingClientRect()
    vx = 0
    vy = 0
    vw = rect.width || 800
    vh = rect.height || 600
  }
  const width = Math.ceil(vw + EXPORT_PAD * 2)
  const height = Math.ceil(vh + EXPORT_PAD * 2)
  const clone = svg.cloneNode(true) as SVGSVGElement
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink')
  clone.setAttribute('viewBox', `${vx - EXPORT_PAD} ${vy - EXPORT_PAD} ${vw + EXPORT_PAD * 2} ${vh + EXPORT_PAD * 2}`)
  clone.setAttribute('width', String(width))
  clone.setAttribute('height', String(height))
  clone.style.removeProperty('max-width')

  const bg = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
  bg.setAttribute('x', String(vx - EXPORT_PAD))
  bg.setAttribute('y', String(vy - EXPORT_PAD))
  bg.setAttribute('width', String(vw + EXPORT_PAD * 2))
  bg.setAttribute('height', String(vh + EXPORT_PAD * 2))
  bg.setAttribute('fill', bgHex)
  clone.insertBefore(bg, clone.firstChild)

  const serialized = new XMLSerializer().serializeToString(clone)
  return { markup: `<?xml version="1.0" encoding="UTF-8"?>\n${serialized}`, width, height }
}

function renderSvgToPngBase64(markup: string, width: number, height: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const scale = Math.max(1, Math.min(3, Math.floor(EXPORT_MAX_EDGE / Math.max(width, height))))
    const img = new Image()
    img.onload = () => {
      const canvas = document.createElement('canvas')
      canvas.width = Math.round(width * scale)
      canvas.height = Math.round(height * scale)
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        reject(new Error('无法创建画布'))
        return
      }
      ctx.scale(scale, scale)
      ctx.drawImage(img, 0, 0, width, height)
      const dataUrl = canvas.toDataURL('image/png')
      const prefix = 'data:image/png;base64,'
      if (!dataUrl.startsWith(prefix)) {
        reject(new Error('PNG 编码失败'))
        return
      }
      resolve(dataUrl.slice(prefix.length))
    }
    img.onerror = () => reject(new Error('无法渲染 Mermaid 图形'))
    img.src = `data:image/svg+xml;base64,${bytesToBase64(new TextEncoder().encode(markup))}`
  })
}

function exportStamp(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

async function exportMermaid(container: HTMLElement, svg: SVGSVGElement, format: 'png' | 'svg'): Promise<void> {
  const { setNotice } = useAppStore.getState()
  try {
    const bgHex = resolveCanvasHex(container)
    const { markup, width, height } = buildStandaloneSvg(svg, bgHex)
    const name = `mermaid-${exportStamp()}.${format}`
    const base64 =
      format === 'svg'
        ? bytesToBase64(new TextEncoder().encode(markup))
        : await renderSvgToPngBase64(markup, width, height)
    const saved = await window.api.app.saveFile(name, base64, format)
    if (saved) setNotice(`已导出 ${format.toUpperCase()}`)
  } catch (error) {
    setNotice(error instanceof Error ? error.message : String(error))
  }
}

export function mountMermaidViewport(container: HTMLElement, actions: MermaidViewportAction[] = []): void {
  container.classList.add('overflow-hidden')
  const stage = document.createElement('div')
  stage.className = 'absolute inset-0 overflow-hidden cursor-grab'
  const content = document.createElement('div')
  content.className = 'absolute top-0 left-0'
  while (container.firstChild) content.appendChild(container.firstChild)
  stage.appendChild(content)
  container.appendChild(stage)

  const svg = content.querySelector('svg')

  const controls = document.createElement('div')
  controls.className = 'absolute top-2 right-2 z-10 flex items-center rounded-md border bg-card/95 shadow-sm'
  for (const action of actions) {
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.viewportAction = action.key
    button.className = 'flex size-7 items-center justify-center text-muted-foreground transition-colors hover:bg-accent hover:text-foreground'
    button.title = action.title
    button.setAttribute('aria-label', action.title)
    button.innerHTML = action.html
    button.addEventListener('click', action.onClick)
    controls.appendChild(button)
  }

  if (svg) {
    const wrap = document.createElement('div')
    wrap.className = 'relative'
    const download = document.createElement('button')
    download.type = 'button'
    download.dataset.viewportAction = 'export'
    download.className = 'flex size-7 items-center justify-center text-muted-foreground transition-colors hover:bg-accent hover:text-foreground'
    download.title = '导出图片'
    download.setAttribute('aria-label', '导出图片')
    download.innerHTML = DOWNLOAD_ICON

    const menu = document.createElement('div')
    menu.className = 'hidden absolute top-full right-0 mt-1 w-20 flex-col overflow-hidden rounded-md border bg-card/95 p-0.5 shadow-md'
    const closeMenu = () => menu.classList.add('hidden')
    const onDocDown = (event: PointerEvent) => {
      if (!container.isConnected) {
        document.removeEventListener('pointerdown', onDocDown, true)
        document.removeEventListener('keydown', onDocKey)
        return
      }
      if (!wrap.contains(event.target as Node)) closeMenu()
    }
    const onDocKey = (event: KeyboardEvent) => {
      if (!container.isConnected) {
        document.removeEventListener('pointerdown', onDocDown, true)
        document.removeEventListener('keydown', onDocKey)
        return
      }
      if (event.key === 'Escape') closeMenu()
    }
    document.addEventListener('pointerdown', onDocDown, true)
    document.addEventListener('keydown', onDocKey)

    for (const format of ['png', 'svg'] as const) {
      const item = document.createElement('button')
      item.type = 'button'
      item.className = 'flex h-7 w-full items-center justify-center rounded-sm px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground'
      item.textContent = format.toUpperCase()
      item.addEventListener('click', () => {
        closeMenu()
        void exportMermaid(container, svg, format)
      })
      menu.appendChild(item)
    }

    download.addEventListener('click', () => {
      menu.classList.toggle('hidden')
    })
    wrap.appendChild(download)
    wrap.appendChild(menu)
    controls.appendChild(wrap)
  }

  const percent = document.createElement('button')
  const zoomOut = document.createElement('button')
  const zoomIn = document.createElement('button')
  for (const button of [zoomOut, percent, zoomIn]) {
    button.type = 'button'
    button.className = 'h-7 px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground'
    controls.appendChild(button)
  }
  zoomOut.textContent = '−'
  zoomOut.title = '缩小'
  zoomOut.setAttribute('aria-label', '缩小')
  zoomIn.textContent = '+'
  zoomIn.title = '放大'
  zoomIn.setAttribute('aria-label', '放大')
  percent.title = '重置视图'
  percent.setAttribute('aria-label', '重置视图')
  container.appendChild(controls)

  let scale = 1
  let x = 0
  let y = 0
  const box = svg?.viewBox.baseVal
  const pad = 16
  let baseWidth = 0
  let baseHeight = 0
  if (box && box.width > 0 && box.height > 0) {
    const cw = container.clientWidth
    const ch = container.clientHeight
    const maxW = cw > pad * 2 ? cw - pad * 2 : cw || box.width
    const maxH = ch > pad * 2 ? ch - pad * 2 : ch || box.height
    const fit = Math.min(1, maxW / box.width, maxH / box.height)
    baseWidth = box.width * fit
    baseHeight = box.height * fit
  }
  if (svg) svg.style.maxWidth = 'none'
  const center = () => {
    x = (container.clientWidth - baseWidth) / 2
    y = (container.clientHeight - baseHeight) / 2
  }
  center()
  const apply = () => {
    content.style.transform = `translate(${x}px, ${y}px)`
    if (svg && baseWidth > 0) {
      svg.setAttribute('width', `${baseWidth * scale}`)
      svg.setAttribute('height', `${baseHeight * scale}`)
    }
    percent.textContent = `${Math.round(scale * 100)}%`
  }
  const zoomAt = (factor: number, px: number, py: number) => {
    const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale * factor))
    const ratio = next / scale
    x = px - (px - x) * ratio
    y = py - (py - y) * ratio
    scale = next
    apply()
  }
  const zoomCenter = (factor: number) => zoomAt(factor, container.clientWidth / 2, container.clientHeight / 2)
  const reset = () => {
    scale = 1
    center()
    apply()
  }
  zoomOut.addEventListener('click', () => zoomCenter(1 / 1.2))
  zoomIn.addEventListener('click', () => zoomCenter(1.2))
  percent.addEventListener('click', reset)
  controls.addEventListener('pointerdown', (event) => event.stopPropagation())

  let drag: { pointerId: number; startX: number; startY: number; x: number; y: number } | null = null
  stage.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return
    event.preventDefault()
    drag = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, x, y }
    stage.setPointerCapture(event.pointerId)
    stage.classList.add('cursor-grabbing')
    stage.classList.remove('cursor-grab')
  })
  stage.addEventListener('pointermove', (event) => {
    if (!drag || drag.pointerId !== event.pointerId) return
    x = drag.x + event.clientX - drag.startX
    y = drag.y + event.clientY - drag.startY
    apply()
  })
  const endDrag = (event: PointerEvent) => {
    if (!drag || drag.pointerId !== event.pointerId) return
    drag = null
    stage.classList.add('cursor-grab')
    stage.classList.remove('cursor-grabbing')
  }
  stage.addEventListener('pointerup', endDrag)
  stage.addEventListener('pointercancel', endDrag)
  stage.addEventListener('dblclick', reset)
  stage.addEventListener('wheel', (event) => {
    event.preventDefault()
    const rect = container.getBoundingClientRect()
    zoomAt(event.deltaY > 0 ? 1 / 1.12 : 1.12, event.clientX - rect.left, event.clientY - rect.top)
  }, { passive: false })
  apply()
}
