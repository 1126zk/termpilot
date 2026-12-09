import { Terminal, type ITheme, type ITerminalOptions } from '@xterm/xterm'
import { UnicodeGraphemesAddon } from '@xterm/addon-unicode-graphemes'
import { ArrayBufferTarget, Muxer } from 'mp4-muxer'
import type { RecordRenderJob, RecordSnapshotReq } from '../../../shared/types'
import { isCursorHidden, TerminalFramePainter } from './composeGl'
import { terminalPool } from './TerminalPool'

const CHUNK_BYTES = 512 * 1024
const ENCODE_QUEUE_HIGH = 8

let renderQueue: Promise<void> = Promise.resolve()

export function handleRecordSnapshot(req: RecordSnapshotReq): void {
  try {
    const snap = terminalPool.recordSnapshot(req.termId)
    if (!snap) {
      window.api.record.snapshotReply({
        id: req.id,
        cols: 0,
        rows: 0,
        cellWidth: 0,
        cellHeight: 0,
        dpr: 1,
        fontFamily: '',
        fontSize: 14,
        lineHeight: 1,
        initial: '',
        error: '终端不在画面上'
      })
      return
    }
    window.api.record.snapshotReply({ id: req.id, ...snap })
  } catch (error) {
    window.api.record.snapshotReply({
      id: req.id,
      cols: 0,
      rows: 0,
      cellWidth: 0,
      cellHeight: 0,
      dpr: 1,
      fontFamily: '',
      fontSize: 14,
      lineHeight: 1,
      initial: '',
      error: error instanceof Error ? error.message : String(error)
    })
  }
}

export function handleRecordRender(job: RecordRenderJob): void {
  const next = renderQueue.then(() => runRender(job))
  renderQueue = next.then(
    () => undefined,
    () => undefined
  )
}

async function runRender(job: RecordRenderJob): Promise<void> {
  try {
    const mp4 = await renderJobToMp4(job)
    for (let offset = 0; offset < mp4.length; offset += CHUNK_BYTES) {
      const slice = mp4.subarray(offset, Math.min(mp4.length, offset + CHUNK_BYTES))
      await window.api.record.chunk(job.id, bytesToBase64(slice))
    }
    window.api.record.renderReply({ id: job.id })
  } catch (error) {
    window.api.record.renderReply({
      id: job.id,
      error: error instanceof Error ? error.message : String(error)
    })
  }
}

async function renderJobToMp4(job: RecordRenderJob): Promise<Uint8Array> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    throw new Error('当前环境不支持 WebCodecs 视频编码，无法导出 MP4')
  }

  const snap = job.snapshot
  const fps = job.fps > 0 ? job.fps : 30
  const totalMs = Math.max(500, job.totalMs)
  const totalFrames = Math.max(1, Math.ceil((totalMs / 1000) * fps))

  const term = new Terminal({
    cols: Math.max(2, snap.cols),
    rows: Math.max(1, snap.rows),
    scrollback: 2000,
    allowProposedApi: true,
    fontFamily: snap.fontFamily,
    fontSize: snap.fontSize,
    lineHeight: snap.lineHeight,
    fontWeight: snap.fontWeight as ITerminalOptions['fontWeight'],
    fontWeightBold: snap.fontWeightBold as ITerminalOptions['fontWeight'],
    letterSpacing: snap.letterSpacing,
    theme: snap.theme as ITheme
  })
  try {
    term.loadAddon(new UnicodeGraphemesAddon())
    term.unicode.activeVersion = '15-graphemes'
  } catch {
    // 离屏环境不支持扩展字素时回退默认宽度表
  }

  let encoder: VideoEncoder | null = null
  try {
    if (snap.initial) {
      await writeTerm(term, snap.initial)
    }

    const painter = new TerminalFramePainter({
      cols: snap.cols,
      rows: snap.rows,
      cellWidth: snap.cellWidth,
      cellHeight: snap.cellHeight,
      dpr: snap.dpr,
      fontFamily: snap.fontFamily,
      fontSize: snap.fontSize,
      lineHeight: snap.lineHeight,
      fontWeight: snap.fontWeight,
      fontWeightBold: snap.fontWeightBold,
      letterSpacing: snap.letterSpacing,
      theme: (snap.theme ?? {}) as ITheme,
      device: snap.device
    })

    const config = await pickEncoderConfig(painter.width, painter.height, fps)
    const target = new ArrayBufferTarget()
    const muxer = new Muxer({
      target,
      video: {
        codec: 'avc',
        width: painter.width,
        height: painter.height,
        frameRate: fps
      },
      fastStart: 'in-memory',
      firstTimestampBehavior: 'strict'
    })

    let encoderError: Error | null = null
    encoder = new VideoEncoder({
      output: (chunk, meta) => {
        muxer.addVideoChunk(chunk, meta)
      },
      error: (err) => {
        if (!encoderError) {
          encoderError = err instanceof Error ? err : new Error(String(err))
        }
      }
    })
    encoder.configure(config)

    const events = job.events ?? []
    let eventIdx = 0
    let caption = ''
    let lastActivityMs = 0
    let renderedOnce = false
    let lastCursorVisible = true

    for (let frameIdx = 0; frameIdx < totalFrames; frameIdx += 1) {
      if (encoderError) throw encoderError
      const tMs = (frameIdx * 1000) / fps
      let dirty = false
      const pendingBytes: Uint8Array[] = []

      const flushBytes = async () => {
        if (pendingBytes.length === 0) return
        const merged = concatBytes(pendingBytes)
        pendingBytes.length = 0
        await writeTerm(term, merged)
      }

      while (eventIdx < events.length && events[eventIdx]!.atMs <= tMs) {
        const ev = events[eventIdx]!
        eventIdx += 1
        if (ev.kind === 'o' && ev.data) {
          pendingBytes.push(base64ToBytes(ev.data))
          lastActivityMs = Math.max(lastActivityMs, ev.atMs)
          dirty = true
        } else if (ev.kind === 'c') {
          const nextCaption = ev.data ?? ''
          if (nextCaption !== caption) {
            caption = nextCaption
            dirty = true
          }
        } else if (ev.kind === 'r' && ev.cols && ev.rows) {
          await flushBytes()
          term.resize(Math.max(2, ev.cols), Math.max(1, ev.rows))
          lastActivityMs = Math.max(lastActivityMs, ev.atMs)
          dirty = true
        }
      }
      await flushBytes()

      const idleMs = tMs - lastActivityMs
      const showCursor =
        !isCursorHidden(term) && (idleMs < 550 ? true : Math.floor((idleMs - 550) / 530) % 2 === 1)

      if (!renderedOnce || dirty || showCursor !== lastCursorVisible) {
        painter.paint(term, { showCursor, caption })
        renderedOnce = true
        lastCursorVisible = showCursor
      }

      if (encoder.encodeQueueSize >= ENCODE_QUEUE_HIGH) {
        await waitDequeue(encoder)
        if (encoderError) throw encoderError
      }

      const timestamp = Math.round((frameIdx * 1_000_000) / fps)
      const nextTimestamp = Math.round(((frameIdx + 1) * 1_000_000) / fps)
      const duration = Math.max(1, nextTimestamp - timestamp)
      const frame = new VideoFrame(painter.canvas, { timestamp, duration })
      try {
        // 每秒一个关键帧，方便下游 ffmpeg 精准裁剪与拼接
        const keyFrame = frameIdx === 0 || frameIdx % fps === 0
        encoder.encode(frame, { keyFrame })
      } finally {
        frame.close()
      }

      if (frameIdx % 15 === 14) {
        await yieldTick()
      }
    }

    await encoder.flush()
    if (encoderError) throw encoderError
    encoder.close()
    encoder = null
    muxer.finalize()
    return new Uint8Array(target.buffer)
  } finally {
    if (encoder && encoder.state !== 'closed') {
      try {
        encoder.close()
      } catch {
        // 忽略关闭清理错误
      }
    }
    term.dispose()
  }
}

async function pickEncoderConfig(width: number, height: number, fps: number): Promise<VideoEncoderConfig> {
  const pixels = width * height
  // 按像素面积挑 H.264 Level：4.2（1080p）、5.1（4K）、5.2（超高分）
  const level = pixels <= 2_088_960 ? '2a' : pixels <= 8_912_896 ? '33' : '34'
  const bitrate = Math.min(24_000_000, Math.max(4_000_000, Math.round(pixels * 4)))

  const candidates: VideoEncoderConfig[] = [
    {
      codec: `avc1.6400${level}`,
      width,
      height,
      framerate: fps,
      bitrate,
      bitrateMode: 'variable',
      hardwareAcceleration: 'prefer-hardware',
      avc: { format: 'avc' }
    },
    {
      codec: `avc1.4d40${level}`,
      width,
      height,
      framerate: fps,
      bitrate,
      bitrateMode: 'variable',
      hardwareAcceleration: 'prefer-hardware',
      avc: { format: 'avc' }
    },
    {
      codec: `avc1.6400${level}`,
      width,
      height,
      framerate: fps,
      bitrate,
      bitrateMode: 'variable',
      hardwareAcceleration: 'no-preference',
      avc: { format: 'avc' }
    },
    {
      codec: `avc1.4d40${level}`,
      width,
      height,
      framerate: fps,
      bitrate,
      bitrateMode: 'variable',
      hardwareAcceleration: 'no-preference',
      avc: { format: 'avc' }
    },
    {
      codec: `avc1.42e0${level}`,
      width,
      height,
      framerate: fps,
      bitrate,
      hardwareAcceleration: 'no-preference',
      avc: { format: 'avc' }
    }
  ]

  for (const candidate of candidates) {
    try {
      const support = await VideoEncoder.isConfigSupported(candidate)
      if (support.supported && support.config) {
        return support.config
      }
    } catch {
      // 尝试下一个配置
    }
  }
  throw new Error(`当前环境不支持 H.264 视频编码（${width}x${height}）`)
}

function writeTerm(term: Terminal, data: string | Uint8Array): Promise<void> {
  return new Promise((resolve) => {
    term.write(data, resolve)
  })
}

function waitDequeue(encoder: VideoEncoder): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const done = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      encoder.removeEventListener('dequeue', done)
      resolve()
    }
    encoder.addEventListener('dequeue', done, { once: true })
    timer = setTimeout(done, 50)
  })
}

function yieldTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!
  let total = 0
  for (const part of parts) total += part.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

function bytesToBase64(bytes: Uint8Array): string {
  const step = 16384
  const chunks: string[] = []
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + step))
    chunks.push(String.fromCharCode(...slice))
  }
  return btoa(chunks.join(''))
}
