import type { RecordRun } from '../../../shared/types'
import { terminalPool } from './TerminalPool'

const FRAME_MS = 125
const OUTPUT_CAP_MS = 15_000
const MAX_WIDTH = 960

interface RecState {
  id: string
  termId: string
  caption: string
  pace: 'live' | 'fast'
  phase: 'type' | 'output'
  running: boolean
}

let current: RecState | null = null
let loop: Promise<void> = Promise.resolve()

export function runRecord(job: RecordRun): void {
  const prev = current
  if (prev) prev.running = false
  const state: RecState = {
    id: job.id,
    termId: job.termId,
    caption: job.caption,
    pace: job.pace === 'fast' ? 'fast' : 'live',
    phase: job.phase === 'output' ? 'output' : 'type',
    running: true
  }
  current = state
  const task = prev ? loop.then(() => sample(state)) : sample(state)
  loop = task.then(
    () => undefined,
    () => undefined
  )
  void window.api.record.ready(job.id)
}

export function paceRecord(job: RecordRun): void {
  if (!current || current.id !== job.id) return
  current.caption = job.caption
  current.pace = job.pace === 'fast' ? 'fast' : 'live'
  current.phase = job.phase === 'output' ? 'output' : 'type'
}

export function stopRecord(id: string): void {
  if (current?.id === id) current.running = false
}

async function sample(state: RecState): Promise<void> {
  let lastAt = performance.now()
  let lastJpeg = ''
  let holdMs = 0
  let outputMs = 0
  let capped = false
  let faulted = false
  while (state.running) {
    if (capped) {
      await wait(FRAME_MS)
      continue
    }
    const began = performance.now()
    try {
      const shot = await grab(state.termId, state.caption)
      const now = performance.now()
      const gap = Math.min(1000, Math.max(1, now - lastAt))
      lastAt = now
      if (shot === lastJpeg) {
        holdMs += gap
        if (state.phase === 'output') outputMs += gap
        if (holdMs >= 400) {
          await window.api.record.hold(state.id, Math.round(holdMs))
          holdMs = 0
        }
      } else {
        if (holdMs >= 1) {
          await window.api.record.hold(state.id, Math.round(holdMs))
          holdMs = 0
        }
        const delay = state.phase === 'output' && state.pace === 'fast' ? gap / 3 : gap
        if (state.phase === 'output') outputMs += delay
        await window.api.record.frame(state.id, shot, Math.max(1, Math.round(delay)))
        lastJpeg = shot
      }
      if (!capped && state.phase === 'output' && outputMs >= OUTPUT_CAP_MS) {
        capped = true
        void window.api.record.capped(state.id)
      }
    } catch (error) {
      if (!faulted) {
        faulted = true
        const message = error instanceof Error ? error.message : String(error)
        void window.api.record.fault(state.id, message)
      }
    }
    const rest = FRAME_MS - (performance.now() - began)
    if (rest > 0 && state.running) await wait(rest)
  }
  if (holdMs >= 1) await window.api.record.hold(state.id, Math.round(holdMs))
  window.api.record.stopped(state.id)
}

async function grab(termId: string, caption: string): Promise<string> {
  terminalPool.followTail(termId)
  const raw = terminalPool.viewportCanvas(termId)
  if (!raw) throw new Error('终端不在画面上')
  // 这块画布是 alpha:false。直接 toDataURL('image/jpeg') 会把 RGB 乘成 0，整帧变黑。
  // 截图用的是 PNG，先走那条路再画到普通画布上。
  const shot = await loadImage(raw.toDataURL('image/png'))
  const scale = shot.naturalWidth > MAX_WIDTH ? MAX_WIDTH / shot.naturalWidth : 1
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(shot.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(shot.naturalHeight * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('画面没有画出来')
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.imageSmoothingEnabled = false
  ctx.drawImage(shot, 0, 0, canvas.width, canvas.height)
  drawCaption(canvas, caption)
  const url = canvas.toDataURL('image/jpeg', 0.85)
  const comma = url.indexOf(',')
  if (comma < 0) throw new Error('画面没有画出来')
  return url.slice(comma + 1)
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('画面没有画出来'))
    image.src = url
  })
}

function drawCaption(canvas: HTMLCanvasElement, caption: string): void {
  const text = caption.trim()
  if (!text) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const padX = 10
  const margin = 12
  ctx.font = '18px ui-sans-serif, sans-serif'
  const maxW = Math.max(40, canvas.width * 0.46 - padX * 2)
  const shown = shrink(ctx, text, maxW)
  const width = Math.ceil(ctx.measureText(shown).width) + padX * 2
  const height = 34
  const x = canvas.width - width - margin
  const y = margin
  ctx.fillStyle = 'rgba(0, 0, 0, 0.78)'
  ctx.fillRect(x, y, width, height)
  ctx.fillStyle = '#f4f4f5'
  ctx.textBaseline = 'middle'
  ctx.fillText(shown, x + padX, y + height / 2)
}

function shrink(ctx: CanvasRenderingContext2D, text: string, maxW: number): string {
  if (ctx.measureText(text).width <= maxW) return text
  let acc = ''
  for (const ch of text) {
    const next = acc + ch
    if (ctx.measureText(next + '…').width > maxW) break
    acc = next
  }
  return acc ? `${acc}…` : '…'
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
