import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import DOMPurify from 'dompurify'
import { Maximize, X, ZoomIn, ZoomOut } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { useAppStore } from '@/stores/useAppStore'
import { capturePositions, dropIndex, moveTo, startPointerDrag, useFlipSlide } from '../flip'

const STORAGE_KEY = 'termpilot.tool.notes'
const DB_NAME = 'termpilot.notes'
const STORE = 'images'
const LINE_HEIGHT = 22
const PREVIEW_MIN_SCALE = 0.1
const PREVIEW_MAX_SCALE = 16
const PREVIEW_ZOOM_STEP = 1.25
const PREVIEW_PADDING = 48
/** 存盘时图片不带 blob 地址，只留这个占位，打开时再换成库里的图 */
const PLACEHOLDER =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

interface Note {
  id: string
  title: string
  body: string
  /** 正文是编辑器产出的 HTML。旧笔记只有纯文本 */
  rich?: boolean
}

function oneLine(text: string) {
  return text.replace(/\s*\n+\s*/g, ' ')
}

function escapeHtml(text: string) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function sanitize(html: string) {
  // 粘贴来的 color / font 是给浅色底用的，留在深色底上会看不清。颜色只跟主题。
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ['data-note-img', 'data-note-w'],
    FORBID_TAGS: ['font'],
    FORBID_ATTR: ['style', 'color', 'class', 'face', 'size', 'bgcolor'],
  })
}

function clipboardText(data: DataTransfer) {
  const text = data.getData('text/plain')
  if (text) return text
  const html = data.getData('text/html')
  if (!html) return ''
  const root = document.createElement('div')
  root.innerHTML = html
  return root.innerText.replace(/\u00a0/g, ' ')
}

function toEditorHtml(note: Note) {
  if (!note.body) return ''
  if (!note.rich) return note.body.split('\n').map((line) => `<div>${escapeHtml(line) || '<br>'}</div>`).join('')
  const root = document.createElement('div')
  root.innerHTML = blocksFromHtml(note.body)
  for (const img of [...root.querySelectorAll('img')]) isolateImage(root, img)
  return root.innerHTML
}

/** 把 <br> 拆成一行一个块，行号才能贴住每一行。已经是块的不动。 */
function blocksFromHtml(html: string) {
  const root = document.createElement('div')
  root.innerHTML = sanitize(html)
  if (!root.childNodes.length) return ''
  const onlyBlocks = [...root.childNodes].every(
    (node) => node instanceof HTMLElement && (node.tagName === 'DIV' || node.tagName === 'P' || node.tagName === 'IMG')
  )
  if (onlyBlocks) return root.innerHTML
  const parts: string[] = []
  let bucket = document.createElement('div')
  const flush = () => {
    if (!bucket.childNodes.length) bucket.appendChild(document.createElement('br'))
    parts.push(bucket.outerHTML)
    bucket = document.createElement('div')
  }
  for (const node of [...root.childNodes]) {
    if (node instanceof HTMLBRElement) flush()
    else bucket.appendChild(node)
  }
  if (bucket.childNodes.length) flush()
  return parts.join('')
}

function imageIds(html: string) {
  if (!html) return []
  const template = document.createElement('template')
  template.innerHTML = html
  return [...template.content.querySelectorAll('img[data-note-img]')]
    .map((img) => img.getAttribute('data-note-img') ?? '')
    .filter(Boolean)
}

function serialize(el: HTMLElement) {
  const clone = el.cloneNode(true) as HTMLElement
  liftNewlines(clone)
  for (const img of clone.querySelectorAll('img')) {
    const id = img.getAttribute('data-note-img')
    if (!id) {
      img.remove()
      continue
    }
    img.setAttribute('src', PLACEHOLDER)
    img.setAttribute('alt', '')
    const rawW = Number(img.getAttribute('data-note-w'))
    if (Number.isFinite(rawW) && rawW > 0) img.setAttribute('data-note-w', String(Math.round(rawW)))
    else img.removeAttribute('data-note-w')
  }
  const text = (clone.textContent ?? '').replace(/\u00a0/g, ' ').trim()
  if (!text && !clone.querySelector('img') && !hasLineBreaks(clone)) return ''
  return sanitize(clone.innerHTML)
}

/** 文本节点里的换行写成 <br>，再灌回编辑器时才不会被折成一行。 */
function liftNewlines(root: HTMLElement) {
  const texts: Text[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) texts.push(node as Text)
  for (const text of texts) {
    if (!text.data.includes('\n')) continue
    const parts = text.data.split('\n')
    const frag = document.createDocumentFragment()
    parts.forEach((part, index) => {
      if (index > 0) frag.append(document.createElement('br'))
      if (part) frag.append(document.createTextNode(part))
    })
    text.replaceWith(frag)
  }
}

/** 只按回车、一行字都没有，这些空行也要留下。空编辑器里浏览器自带的那一个 <br> 不算。 */
function hasLineBreaks(el: HTMLElement) {
  const blocks = [...el.children].filter((node) => node.tagName === 'DIV' || node.tagName === 'P').length
  return blocks > 1 || el.querySelectorAll('br').length > 1
}

function readNotes(): Note[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as Note[]
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item) => item && typeof item.id === 'string')
      .map((item) => ({
        id: item.id,
        title: typeof item.title === 'string' ? oneLine(item.title).trim() : '',
        body: typeof item.body === 'string' ? item.body : '',
        rich: item.rich === true
      }))
  } catch {
    return []
  }
}

function label(note: Note) {
  return note.title.trim() || '无标题'
}

function autoNumber(title: string) {
  const match = title.trim().match(/^笔记(\d+)$/)
  return match ? Number(match[1]) : null
}

function nextAutoTitle(notes: Note[]) {
  const used = new Set<number>()
  for (const note of notes) {
    const number = autoNumber(note.title)
    if (number != null) used.add(number)
  }
  let number = 1
  while (used.has(number)) number += 1
  return `笔记${number}`
}

function fillAutoTitles(notes: Note[]) {
  let max = 0
  for (const note of notes) {
    const number = autoNumber(note.title)
    if (number != null) max = Math.max(max, number)
  }
  return notes.map((note) => {
    const title = note.title.trim()
    if (title && title !== '无标题') return note
    max += 1
    return { ...note, title: `笔记${max}` }
  })
}

function blankNote(title: string): Note {
  return { id: crypto.randomUUID(), title, body: '' }
}

let dbPromise: Promise<IDBDatabase> | null = null

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1)
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE)
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => {
        dbPromise = null
        reject(request.error)
      }
    })
  }
  return dbPromise
}

async function putImage(id: string, blob: Blob) {
  const db = await openDb()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).put(blob, id)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}

async function getImage(id: string) {
  const db = await openDb()
  return new Promise<Blob | null>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly')
    const request = tx.objectStore(STORE).get(id)
    request.onsuccess = () => resolve((request.result as Blob | undefined) ?? null)
    request.onerror = () => reject(request.error)
  })
}

async function deleteImage(id: string) {
  try {
    const db = await openDb()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite')
      tx.objectStore(STORE).delete(id)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } catch {
    // 图已经不在了就不用再报
  }
}

function dropImages(html: string) {
  for (const id of imageIds(html)) void deleteImage(id)
}

async function compressImage(file: Blob) {
  const bitmap = await createImageBitmap(file)
  try {
    const scale = Math.min(1, 1920 / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) return file
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    const webp = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', 0.86))
    if (webp) return webp
    const jpeg = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.86))
    return jpeg ?? file
  } finally {
    bitmap.close()
  }
}

function noteImageId(target: EventTarget | null) {
  if (!(target instanceof Element)) return null
  const img = target.closest('img[data-note-img]')
  return img?.getAttribute('data-note-img') || null
}

/** 笔记里存的是 webp。剪贴板要 PNG，别的软件才贴得进去。 */
async function pngBlob(blob: Blob) {
  if (blob.type === 'image/png') return blob
  const bitmap = await createImageBitmap(blob)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('复制不了这张图')
    ctx.drawImage(bitmap, 0, 0)
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (!png) throw new Error('复制不了这张图')
    return png
  } finally {
    bitmap.close()
  }
}

function copyNoteImage(id: string) {
  const setNotice = useAppStore.getState().setNotice
  const done = () => setNotice('图片已复制')
  const fail = (error: unknown) => {
    const message = error instanceof Error ? error.message : ''
    setNotice(/[\u4e00-\u9fff]/.test(message) ? message : '复制失败')
  }
  // Promise 放进 ClipboardItem，点下去这一下的手势还在，转成 PNG 之后也能写进剪贴板
  try {
    void navigator.clipboard
      .write([
        new ClipboardItem({
          'image/png': getImage(id).then(async (blob) => {
            if (!blob) throw new Error('这张图不在了')
            return pngBlob(blob)
          })
        })
      ])
      .then(done, fail)
  } catch (error) {
    fail(error)
  }
}

function imageFromEvent(event: React.ClipboardEvent) {
  for (const item of event.clipboardData.items) {
    if (!item.type.startsWith('image/')) continue
    const file = item.getAsFile()
    if (file) return file
  }
  for (const file of event.clipboardData.files) {
    if (file.type.startsWith('image/')) return file
  }
  return null
}

function caretRange(el: HTMLElement) {
  const sel = window.getSelection()
  if (!sel || sel.rangeCount === 0) return null
  const range = sel.getRangeAt(0)
  if (!el.contains(range.startContainer)) return null
  return range.cloneRange()
}

function hasContent(node: Node) {
  if ((node.textContent ?? '').length) return true
  return node instanceof Element || node instanceof DocumentFragment ? !!node.querySelector('br, img') : false
}

/**
 * 把图片拆成独占一行的 <div><img></div>，返回图片所在的块和后面拆出来的块。
 * 图片和下一行挤在同一个块里时，紧挨图片后面的光标 Chrome 有时画在图片上、有时画在下一行，选区读不出是哪种。
 */
function isolateImage(el: HTMLElement, img: HTMLImageElement) {
  let block: Node = img
  while (block.parentNode && block.parentNode !== el) block = block.parentNode
  if (block.parentNode !== el) return null
  if (block === img) {
    const div = document.createElement('div')
    el.insertBefore(div, img)
    div.append(img)
    block = div
  }
  const host = block as HTMLElement
  const before = document.createRange()
  before.setStart(host, 0)
  before.setEndBefore(img)
  const head = before.extractContents()
  const after = document.createRange()
  after.setStartAfter(img)
  after.setEnd(host, host.childNodes.length)
  const tail = after.extractContents()
  // 图片后面紧跟的 <br> 原本是给图片换行用的，拆成块之后就多余了
  if (tail.firstChild instanceof HTMLBRElement) tail.firstChild.remove()
  if (hasContent(head)) {
    const div = document.createElement('div')
    div.append(head)
    el.insertBefore(div, host)
  }
  let next: HTMLElement | null = null
  if (hasContent(tail)) {
    next = document.createElement('div')
    next.append(tail)
    el.insertBefore(next, host.nextSibling)
  }
  return { block: host, next }
}

function insertImage(el: HTMLElement, range: Range | null, id: string, url: string) {
  const img = document.createElement('img')
  img.dataset.noteImg = id
  img.src = url
  img.alt = ''
  img.draggable = false
  if (range) {
    range.deleteContents()
    range.insertNode(img)
  } else {
    el.append(img)
  }
  const parts = isolateImage(el, img)
  if (!parts) return
  let next = parts.next
  if (!next) {
    next = document.createElement('div')
    next.append(document.createElement('br'))
    el.insertBefore(next, parts.block.nextSibling)
  }
  const caret = document.createRange()
  caret.setStart(next, 0)
  caret.collapse(true)
  const sel = window.getSelection()
  sel?.removeAllRanges()
  sel?.addRange(caret)
}

function topBlock(el: HTMLElement, node: Node): Node | null {
  let block: Node | null = node
  while (block && block.parentNode !== el) block = block.parentNode
  return block
}

function isImageBlock(node: Node | null): node is Element {
  if (node instanceof HTMLImageElement) return true
  return node instanceof HTMLElement && !!node.querySelector('img') && !(node.textContent ?? '').trim()
}

/** 跳过块之间的空白文本节点 */
function siblingBlock(node: Node, dir: 'prev' | 'next') {
  let next = dir === 'prev' ? node.previousSibling : node.nextSibling
  while (next && next.nodeType === Node.TEXT_NODE && !(next.textContent ?? '').trim()) {
    next = dir === 'prev' ? next.previousSibling : next.nextSibling
  }
  return next
}

function nodeLength(node: Node) {
  return node.nodeType === Node.TEXT_NODE ? (node.textContent?.length ?? 0) : node.childNodes.length
}

function putCaret(block: Node, atEnd: boolean) {
  const range = document.createRange()
  if (atEnd && block.lastChild instanceof HTMLBRElement) range.setStartBefore(block.lastChild)
  else range.setStart(block, atEnd ? nodeLength(block) : 0)
  range.collapse(true)
  const sel = window.getSelection()
  sel?.removeAllRanges()
  sel?.addRange(range)
}

/**
 * 图片前后按 Backspace / Delete 时自己删图片。
 * 图片是块级元素，Chrome 自带的合并段落在这里什么都不做，或者把下一行文字并进图片块里。
 */
function deleteNearImage(el: HTMLElement, backward: boolean) {
  const sel = window.getSelection()
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return false
  const caret = sel.getRangeAt(0)
  if (!el.contains(caret.startContainer)) return false
  if (caret.startContainer === el) {
    const near = el.childNodes[caret.startOffset - (backward ? 1 : 0)]
    if (!near || !isImageBlock(near)) return false
    near.remove()
    return true
  }
  const block = topBlock(el, caret.startContainer)
  if (!block) return false
  if (isImageBlock(block)) {
    const prev = siblingBlock(block, 'prev')
    const next = siblingBlock(block, 'next')
    block.remove()
    if (backward && prev) putCaret(prev, true)
    else if (next) putCaret(next, false)
    else if (prev) putCaret(prev, true)
    return true
  }
  const side = document.createRange()
  if (backward) {
    side.setStart(block, 0)
    side.setEnd(caret.startContainer, caret.startOffset)
  } else {
    side.setStart(caret.startContainer, caret.startOffset)
    side.setEnd(block, nodeLength(block))
  }
  const between = side.cloneContents()
  if (!hasContent(between)) {
    const near = siblingBlock(block, backward ? 'prev' : 'next')
    if (!near || !isImageBlock(near)) return false
    near.remove()
    return true
  }
  // 之前被并进同一块的图片：光标紧挨着它
  if (!backward || (between.textContent ?? '').length || !(block instanceof Element)) return false
  const imgs = block.querySelectorAll('img')
  const img = imgs[imgs.length - 1]
  if (!img) return false
  const after = document.createRange()
  after.setStartAfter(img)
  after.setEnd(caret.startContainer, caret.startOffset)
  if (hasContent(after.cloneContents())) return false
  img.remove()
  return true
}

function logicalLineCount(el: HTMLElement) {
  let text = el.innerText.replace(/\u00a0/g, ' ')
  if (text.endsWith('\n')) text = text.slice(0, -1)
  if (!text && !el.querySelector('br, img')) return 1
  return Math.max(1, text ? text.split('\n').length : 1)
}

type LineMark = { top: number; node: Node }

/** 每一硬换行的顶部，相对编辑框。包在同一个 div 里的 <br> 也要算。 */
function readLineMarks(el: HTMLElement): { marks: LineMark[]; synthetic: boolean } {
  const base = el.getBoundingClientRect().top
  const marks: LineMark[] = []
  const add = (top: number, node: Node) => {
    const rounded = Math.round(top)
    if (marks.some((item) => Math.abs(item.top - rounded) <= 1)) return
    marks.push({ top: rounded, node })
  }
  const textTop = (node: Text) => {
    if (!(node.textContent ?? '').length) return
    const range = document.createRange()
    range.setStart(node, 0)
    range.setEnd(node, node.textContent?.length ?? 0)
    const rect = range.getClientRects()[0]
    if (rect) add(rect.top - base, node)
  }
  const visit = (node: Node) => {
    if (node instanceof HTMLBRElement) {
      const range = document.createRange()
      range.setStartBefore(node)
      range.setEndAfter(node)
      const short = [...range.getClientRects()].filter((rect) => rect.height > 0 && rect.height <= 40)
      const rect = short[short.length - 1]
      const prev = node.previousElementSibling
      if (prev instanceof HTMLImageElement) {
        const imageBottom = prev.getBoundingClientRect().bottom - base
        if (!rect || rect.top - base < imageBottom - 1) {
          add(imageBottom, node)
          return
        }
      }
      if (rect) {
        add(rect.top - base, node)
        return
      }
      const host = node.parentElement
      if (host && host !== el) add(host.getBoundingClientRect().top - base, node)
      return
    }
    if (node instanceof HTMLImageElement) {
      add(node.getBoundingClientRect().top - base, node)
      return
    }
    if (node instanceof HTMLElement && (node.tagName === 'DIV' || node.tagName === 'P')) {
      const nested = [...node.childNodes].some(
        (kid) =>
          kid instanceof HTMLBRElement ||
          (kid instanceof HTMLElement && (kid.tagName === 'DIV' || kid.tagName === 'P' || kid.tagName === 'IMG'))
      )
      if (!nested) {
        add(node.getBoundingClientRect().top - base, node)
        return
      }
      for (const kid of node.childNodes) visit(kid)
      return
    }
    // 合并行时 Chrome 会把文字包进 <span>，不往里走就量不到这一行
    if (node instanceof HTMLElement) {
      for (const kid of node.childNodes) visit(kid)
      return
    }
    if (node.nodeType === Node.TEXT_NODE) textTop(node as Text)
  }
  for (const node of el.childNodes) visit(node)
  marks.sort((a, b) => a.top - b.top)
  const style = getComputedStyle(el)
  const lineHeight = parseFloat(style.lineHeight)
  const pad = parseFloat(style.paddingTop) || 0
  const logical = logicalLineCount(el)
  // 只在几乎没量到行时才按行高补。空行的 <div><br> 会让 innerText 多算一行，不能拿它盖掉已经量准的位置。
  if (marks.length <= 1 && logical > marks.length && Number.isFinite(lineHeight) && lineHeight > 0 && !el.querySelector('img')) {
    return {
      synthetic: true,
      marks: Array.from({ length: logical }, (_, index) => ({ top: Math.round(pad + index * lineHeight), node: el }))
    }
  }
  if (marks.length) return { synthetic: false, marks }
  return { synthetic: false, marks: [{ top: pad, node: el }] }
}

function sameTops(a: number[], b: number[]) {
  return a.length === b.length && a.every((item, index) => item === b[index])
}

/** 光标落在第几行。图片各自独占一个块，图片前后的光标位置只属于图片这一行。 */
function markIndex(el: HTMLElement, marks: LineMark[]): number | null {
  const sel = window.getSelection()
  if (!sel?.focusNode || !el.contains(sel.focusNode)) return null
  const focus = sel.focusNode
  const caret = document.createRange()
  try {
    const max = focus.nodeType === Node.TEXT_NODE ? (focus.textContent?.length ?? 0) : focus.childNodes.length
    caret.setStart(focus, Math.max(0, Math.min(sel.focusOffset, max)))
  } catch {
    return null
  }
  caret.collapse(true)
  let index = 0
  for (let i = 0; i < marks.length; i++) {
    const node = marks[i].node
    if (!node.isConnected || node === el) continue
    const start = document.createRange()
    try {
      start.setStartBefore(node)
    } catch {
      continue
    }
    start.collapse(true)
    if (caret.compareBoundaryPoints(Range.START_TO_START, start) < 0) break
    index = i
  }
  return index
}

function lineBox(el: HTMLElement, marks: LineMark[], index: number) {
  const lineTop = marks[index].top
  let bottom = marks[index + 1]?.top ?? lineTop + 22
  const node = marks[index].node
  if (node instanceof HTMLImageElement) {
    const imageBottom = Math.round(node.getBoundingClientRect().bottom - el.getBoundingClientRect().top)
    if (imageBottom > lineTop) bottom = Math.max(bottom, imageBottom)
  }
  return { top: lineTop, height: Math.max(bottom - lineTop, 1) }
}

function caretTop(el: HTMLElement): number | null {
  const sel = window.getSelection()
  if (!sel?.focusNode || !el.contains(sel.focusNode)) return null
  const range = document.createRange()
  try {
    range.setStart(sel.focusNode, sel.focusOffset)
  } catch {
    return null
  }
  range.collapse(true)
  const base = el.getBoundingClientRect().top
  const rect = range.getClientRects()[0]
  if (rect && rect.height > 0) return rect.top - base
  const host = sel.focusNode instanceof HTMLElement ? sel.focusNode : sel.focusNode.parentElement
  if (!host || !el.contains(host) || host === el) return parseFloat(getComputedStyle(el).paddingTop) || 0
  return host.getBoundingClientRect().top - base
}

function lineAt(tops: number[], top: number) {
  let index = 0
  let best = Infinity
  tops.forEach((item, i) => {
    const distance = Math.abs(item - top)
    if (distance < best) {
      best = distance
      index = i
    }
  })
  const lineTop = tops[index] ?? top
  const height = tops[index + 1] != null ? Math.max(tops[index + 1] - lineTop, 1) : 22
  return { top: lineTop, height }
}

function NoteEditor(props: { note: Note; autoFocus: boolean; onChange: (html: string) => void }) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const editorWrapRef = useRef<HTMLDivElement>(null)
  const ref = useRef<HTMLDivElement>(null)
  const urls = useRef<string[]>([])
  const onChange = useRef(props.onChange)
  onChange.current = props.onChange
  const [viewportHeight, setViewportHeight] = useState(0)
  const [tops, setTops] = useState<number[]>([0])
  const [current, setCurrent] = useState<{ top: number; height: number } | null>(null)
  const [imageMenu, setImageMenu] = useState<{ x: number; y: number; id: string; resized: boolean } | null>(null)
  const [imgOverlay, setImgOverlay] = useState<{
    img: HTMLImageElement
    left: number
    top: number
    width: number
    height: number
  } | null>(null)
  const [resizing, setResizing] = useState(false)
  const resizingRef = useRef(false)
  const [preview, setPreview] = useState<string | null>(null)
  const marksRef = useRef<{ marks: LineMark[]; synthetic: boolean }>({ marks: [], synthetic: false })
  const overlayFor = (img: HTMLImageElement) => {
    const wrap = editorWrapRef.current
    if (!wrap || !img.isConnected) return null
    const base = wrap.getBoundingClientRect()
    const rect = img.getBoundingClientRect()
    return {
      img,
      left: rect.left - base.left,
      top: rect.top - base.top,
      width: rect.width,
      height: rect.height
    }
  }
  const measure = () => {
    const el = ref.current
    if (!el) return
    const next = readLineMarks(el)
    marksRef.current = next
    const topsOnly = next.marks.map((mark) => mark.top)
    setTops((prev) => (sameTops(prev, topsOnly) ? prev : topsOnly))
    trackRef.current()
    setImgOverlay((prev) => {
      if (!prev) return prev
      const nextBox = overlayFor(prev.img)
      if (!nextBox) return null
      if (
        Math.abs(nextBox.left - prev.left) < 0.5 &&
        Math.abs(nextBox.top - prev.top) < 0.5 &&
        Math.abs(nextBox.width - prev.width) < 0.5 &&
        Math.abs(nextBox.height - prev.height) < 0.5
      ) {
        return prev
      }
      return nextBox
    })
  }
  const measureRef = useRef(measure)
  measureRef.current = measure
  const trackRef = useRef(() => {})
  const track = () => {
    const el = ref.current
    if (!el || document.activeElement !== el) {
      setCurrent((prev) => (prev == null ? prev : null))
      return
    }
    const { marks, synthetic } = marksRef.current
    let next: { top: number; height: number } | null = null
    if (!synthetic) {
      const index = markIndex(el, marks)
      if (index != null && marks[index]) next = lineBox(el, marks, index)
    } else {
      const top = caretTop(el)
      if (top != null) next = lineAt(marks.map((mark) => mark.top), top)
    }
    if (!next) return
    setCurrent((prev) => (prev && prev.top === next.top && prev.height === next.height ? prev : next))
  }
  trackRef.current = track

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const update = () => setViewportHeight(el.clientHeight)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const el = ref.current
    if (!el) return
    let cancelled = false
    setImgOverlay(null)
    el.innerHTML = toEditorHtml(props.note)
    const imgs = [...el.querySelectorAll<HTMLImageElement>('img[data-note-img]')]
    for (const img of imgs) {
      const w = Number(img.getAttribute('data-note-w'))
      if (Number.isFinite(w) && w > 0) img.style.width = `${Math.round(w)}px`
    }
    if (props.autoFocus) el.focus()
    measureRef.current()
    void (async () => {
      for (const img of imgs) {
        const id = img.getAttribute('data-note-img')
        if (!id) continue
        try {
          const blob = await getImage(id)
          if (cancelled || !blob || !img.isConnected) continue
          const url = URL.createObjectURL(blob)
          urls.current.push(url)
          img.src = url
          img.onload = () => measureRef.current()
        } catch {
          // 这张图读不出来就留着占位
        }
      }
    })()
    return () => {
      cancelled = true
      for (const url of urls.current) URL.revokeObjectURL(url)
      urls.current = []
    }
    // 只在换一篇笔记时灌入正文，打字时不能把光标打回去
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.note.id])

  const sync = () => {
    const el = ref.current
    if (!el) return
    setImgOverlay((prev) => (prev && !prev.img.isConnected ? null : prev))
    const html = serialize(el)
    onChange.current(html)
    measure()
  }

  const startImgResize = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || !imgOverlay || !ref.current) return
    event.preventDefault()
    event.stopPropagation()
    const editor = ref.current
    const img = imgOverlay.img
    const startRect = img.getBoundingClientRect()
    const startX = event.clientX
    const startY = event.clientY
    const startWidth = startRect.width
    const startHeight = startRect.height
    const aspect = startHeight > 0 ? startWidth / startHeight : 1
    const minWidth = Math.min(64, img.naturalWidth || 64)
    const style = getComputedStyle(editor)
    const maxWidth = Math.max(
      minWidth,
      editor.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0)
    )
    let finalWidth = Math.round(startWidth)
    resizingRef.current = true
    setResizing(true)

    const onMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX
      const dy = (moveEvent.clientY - startY) * aspect
      const delta = Math.abs(dx) >= Math.abs(dy) ? dx : dy
      const nextWidth = Math.round(Math.min(maxWidth, Math.max(minWidth, startWidth + delta)))
      finalWidth = nextWidth
      img.style.width = `${nextWidth}px`
      const nextBox = overlayFor(img)
      if (nextBox) setImgOverlay(nextBox)
      measureRef.current()
    }

    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      resizingRef.current = false
      setResizing(false)
      if (finalWidth !== Math.round(startWidth)) {
        img.dataset.noteW = String(finalWidth)
        sync()
      } else {
        const nextBox = overlayFor(img)
        if (nextBox) setImgOverlay(nextBox)
      }
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  useEffect(() => {
    const el = ref.current
    if (!el) return
    let frame = 0
    const schedule = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => measureRef.current())
    }
    const observer = new MutationObserver(schedule)
    observer.observe(el, { childList: true, subtree: true, characterData: true })
    const resize = new ResizeObserver(schedule)
    resize.observe(el)
    schedule()
    const onCaret = () => trackRef.current()
    document.addEventListener('selectionchange', onCaret)
    return () => {
      observer.disconnect()
      resize.disconnect()
      cancelAnimationFrame(frame)
      document.removeEventListener('selectionchange', onCaret)
    }
  }, [])

  const place = async (el: HTMLDivElement, range: Range | null, file: Blob) => {
    try {
      const blob = await compressImage(file)
      const id = crypto.randomUUID()
      await putImage(id, blob)
      if (!el.isConnected) {
        void deleteImage(id)
        return
      }
      const url = URL.createObjectURL(blob)
      urls.current.push(url)
      el.focus()
      insertImage(el, range, id, url)
      const img = el.querySelector(`img[data-note-img="${id}"]`)
      if (img instanceof HTMLImageElement) img.onload = () => measureRef.current()
      sync()
    } catch {
      useAppStore.getState().setNotice('图片放不下')
    }
  }

  const onPaste = (event: React.ClipboardEvent<HTMLDivElement>) => {
    const el = event.currentTarget
    const range = caretRange(el)
    const file = imageFromEvent(event)
    if (file) {
      event.preventDefault()
      void place(el, range, file)
      return
    }
    const text = clipboardText(event.clipboardData)
    if (text) {
      event.preventDefault()
      el.focus()
      document.execCommand('insertText', false, text)
      sync()
      return
    }
    event.preventDefault()
    void (async () => {
      try {
        const items = await navigator.clipboard.read()
        for (const item of items) {
          const type = item.types.find((name) => name.startsWith('image/'))
          if (!type) continue
          await place(el, range, await item.getType(type))
          return
        }
      } catch {
        // 剪贴板里没有图片
      }
    })()
  }

  return (
    <div ref={scrollRef} className="relative min-h-0 flex-1 overflow-auto">
      <div className="relative flex min-h-full">
        {current && (
          <div
            className="pointer-events-none absolute right-0 left-0 bg-background"
            style={{ top: current.top, height: current.height }}
          />
        )}
        <div className="relative w-10 shrink-0 self-stretch border-r border-border/70" aria-hidden>
          {tops.map((top, index) => (
            <span
              key={index}
              className="absolute right-2 text-sm leading-[22px] text-muted-foreground/60 tabular-nums"
              style={{ top }}
            >
              {index + 1}
            </span>
          ))}
        </div>
        <div
          ref={editorWrapRef}
          className="relative min-h-full min-w-0 flex-1"
          onPointerMove={(event) => {
            if (resizingRef.current) return
            const target = event.target
            if (target instanceof HTMLImageElement && noteImageId(target) && target.complete && target.naturalWidth > 1) {
              const nextBox = overlayFor(target)
              setImgOverlay((prev) => {
                if (!nextBox) return null
                if (
                  prev &&
                  prev.img === nextBox.img &&
                  Math.abs(prev.left - nextBox.left) < 0.5 &&
                  Math.abs(prev.top - nextBox.top) < 0.5 &&
                  Math.abs(prev.width - nextBox.width) < 0.5 &&
                  Math.abs(prev.height - nextBox.height) < 0.5
                ) {
                  return prev
                }
                return nextBox
              })
              return
            }
            if (target instanceof Element && target.closest('[data-img-resize-handle]')) return
            setImgOverlay((prev) => (prev ? null : prev))
          }}
          onPointerLeave={() => {
            if (resizingRef.current) return
            setImgOverlay((prev) => (prev ? null : prev))
          }}
        >
          <div
            ref={ref}
            contentEditable
            role="textbox"
            aria-multiline="true"
            suppressContentEditableWarning
            style={{ paddingBottom: Math.max(8, viewportHeight - LINE_HEIGHT) }}
            className="note-body min-h-full w-full cursor-text bg-transparent pt-0 pr-2.5 pl-2 text-sm leading-[22px] break-words whitespace-pre-wrap text-foreground outline-none [&_img]:my-2 [&_img]:block [&_img]:h-auto [&_img]:max-w-full [&_img]:cursor-zoom-in [&_img]:rounded-md [&>:first-child>img]:mt-0 [&_img:first-child]:mt-0"
            onInput={sync}
            onPaste={onPaste}
            onKeyDown={(event) => {
              if (event.key !== 'Backspace' && event.key !== 'Delete') return
              if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
              if (!deleteNearImage(event.currentTarget, event.key === 'Backspace')) return
              event.preventDefault()
              sync()
            }}
            onDoubleClick={(event) => {
              const img = event.target
              if (!(img instanceof HTMLImageElement) || !noteImageId(img) || !img.complete || img.naturalWidth <= 1) return
              event.preventDefault()
              setPreview(img.src)
            }}
            onContextMenu={(event) => {
              const id = noteImageId(event.target)
              if (!id) return
              const img = event.target instanceof Element ? event.target.closest('img[data-note-img]') : null
              event.preventDefault()
              setImageMenu({
                x: event.clientX,
                y: event.clientY,
                id,
                resized: img instanceof HTMLImageElement && img.hasAttribute('data-note-w')
              })
            }}
            onFocus={track}
            onBlur={() => setCurrent(null)}
          />
          {imgOverlay && (
            <div
              className={cn(
                'pointer-events-none absolute rounded-md',
                resizing && 'ring-1 ring-primary/60'
              )}
              style={{
                left: imgOverlay.left,
                top: imgOverlay.top,
                width: imgOverlay.width,
                height: imgOverlay.height
              }}
            >
              {resizing && (
                <span className="absolute top-1.5 left-1.5 rounded bg-background/85 px-1.5 py-0.5 text-sm leading-none text-foreground shadow-sm tabular-nums">
                  {Math.round(imgOverlay.width)}px
                </span>
              )}
              <button
                type="button"
                data-img-resize-handle
                title="拖动缩放图片"
                aria-label="拖动缩放图片"
                className="pointer-events-auto absolute right-1.5 bottom-1.5 flex size-5 cursor-nwse-resize items-center justify-center rounded border border-border bg-background/85 text-muted-foreground shadow-sm transition-colors hover:bg-background hover:text-foreground"
                onPointerDown={startImgResize}
              >
                <svg viewBox="0 0 12 12" className="size-3" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden>
                  <path d="M10 4L4 10M10 8L8 10" strokeLinecap="round" />
                </svg>
              </button>
            </div>
          )}
          {imageMenu &&
            createPortal(
              <DropdownMenu open onOpenChange={(open) => !open && setImageMenu(null)}>
                <DropdownMenuTrigger asChild>
                  <span
                    aria-hidden
                    className="pointer-events-none fixed size-px"
                    style={{ left: imageMenu.x, top: imageMenu.y }}
                  />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  key={`${imageMenu.x}-${imageMenu.y}`}
                  align="start"
                  sideOffset={2}
                  className="min-w-36"
                  onCloseAutoFocus={(event) => event.preventDefault()}
                >
                  <DropdownMenuItem onSelect={() => copyNoteImage(imageMenu.id)}>复制</DropdownMenuItem>
                  {imageMenu.resized && (
                    <DropdownMenuItem
                      onSelect={() => {
                        const img = ref.current?.querySelector(`img[data-note-img="${CSS.escape(imageMenu.id)}"]`)
                        if (!(img instanceof HTMLImageElement)) return
                        img.removeAttribute('data-note-w')
                        img.style.width = ''
                        setImgOverlay(null)
                        sync()
                      }}
                    >
                      还原大小
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>,
              document.body
            )}
          <NoteImagePreviewDialog
            src={preview}
            onClose={() => setPreview(null)}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              ref.current?.focus()
            }}
          />
        </div>
      </div>
    </div>
  )
}

function NoteImagePreviewDialog(props: {
  src: string | null
  onClose: () => void
  onCloseAutoFocus: (event: Event) => void
}) {
  const open = props.src !== null
  const shownSrc = useRef<string | null>(null)
  if (props.src) shownSrc.current = props.src

  const [stageNode, setStageNode] = useState<HTMLDivElement | null>(null)
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  const [view, setView] = useState({ w: 0, h: 0 })
  const [zoom, setZoom] = useState<number | null>(null)
  const anchorRef = useRef<{ fx: number; fy: number; x: number; y: number } | null>(null)
  const didDragRef = useRef(false)
  const imgRef = useRef<HTMLImageElement | null>(null)

  useEffect(() => {
    setZoom(null)
    setSize(null)
  }, [props.src])

  useEffect(() => {
    if (!open || !stageNode) return
    const update = () => setView({ w: stageNode.clientWidth, h: stageNode.clientHeight })
    update()
    const observer = new ResizeObserver(update)
    observer.observe(stageNode)
    return () => observer.disconnect()
  }, [open, stageNode])

  useEffect(() => {
    const img = imgRef.current
    if (!open || !img || !img.complete || img.naturalWidth <= 0) return
    setSize((prev) =>
      prev && prev.w === img.naturalWidth && prev.h === img.naturalHeight
        ? prev
        : { w: img.naturalWidth, h: img.naturalHeight }
    )
  }, [open, props.src])

  const fit =
    size && view.w > 0 && view.h > 0
      ? Math.min(1, Math.max(view.w - PREVIEW_PADDING, 1) / size.w, Math.max(view.h - PREVIEW_PADDING, 1) / size.h)
      : 1
  const scale = zoom ?? fit

  const zoomTo = (next: number, at?: { x: number; y: number }) => {
    const clamped = Math.min(PREVIEW_MAX_SCALE, Math.max(PREVIEW_MIN_SCALE, next))
    if (stageNode && size) {
      const rect = stageNode.getBoundingClientRect()
      const x = at ? at.x - rect.left : rect.width / 2
      const y = at ? at.y - rect.top : rect.height / 2
      const contentW = Math.max(size.w * scale + PREVIEW_PADDING, rect.width)
      const contentH = Math.max(size.h * scale + PREVIEW_PADDING, rect.height)
      anchorRef.current = {
        fx: (stageNode.scrollLeft + x) / contentW,
        fy: (stageNode.scrollTop + y) / contentH,
        x,
        y
      }
    }
    setZoom(clamped)
  }

  useLayoutEffect(() => {
    const anchor = anchorRef.current
    anchorRef.current = null
    if (!stageNode || !anchor) return
    stageNode.scrollLeft = anchor.fx * stageNode.scrollWidth - anchor.x
    stageNode.scrollTop = anchor.fy * stageNode.scrollHeight - anchor.y
  }, [zoom, stageNode])

  const scaleRef = useRef(scale)
  scaleRef.current = scale
  const sizeRef = useRef(size)
  sizeRef.current = size
  const zoomToRef = useRef(zoomTo)
  zoomToRef.current = zoomTo

  useEffect(() => {
    if (!open || !stageNode) return
    const onWheel = (event: WheelEvent) => {
      if (!sizeRef.current) return
      event.preventDefault()
      zoomToRef.current(
        scaleRef.current * (event.deltaY < 0 ? PREVIEW_ZOOM_STEP : 1 / PREVIEW_ZOOM_STEP),
        { x: event.clientX, y: event.clientY }
      )
    }
    stageNode.addEventListener('wheel', onWheel, { passive: false })
    return () => stageNode.removeEventListener('wheel', onWheel)
  }, [open, stageNode])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!sizeRef.current || event.ctrlKey || event.altKey || event.metaKey) return
      if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        zoomToRef.current(scaleRef.current * PREVIEW_ZOOM_STEP)
      } else if (event.key === '-') {
        event.preventDefault()
        zoomToRef.current(scaleRef.current / PREVIEW_ZOOM_STEP)
      } else if (event.key === '0') {
        event.preventDefault()
        setZoom(null)
      } else if (event.key === '1') {
        event.preventDefault()
        zoomToRef.current(1)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open])

  const onStagePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !stageNode) return
    if (event.target instanceof Element && event.target.closest('button')) return
    const canPan = stageNode.scrollWidth > stageNode.clientWidth + 1 || stageNode.scrollHeight > stageNode.clientHeight + 1
    const startX = event.clientX
    const startY = event.clientY
    const startLeft = stageNode.scrollLeft
    const startTop = stageNode.scrollTop
    didDragRef.current = false
    if (canPan) event.preventDefault()

    const onMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX
      const dy = moveEvent.clientY - startY
      if (!didDragRef.current && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) didDragRef.current = true
      if (canPan && didDragRef.current) {
        stageNode.scrollLeft = startLeft - dx
        stageNode.scrollTop = startTop - dy
      }
    }

    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  const zoomedIn = zoom !== null && zoom > fit + 1e-6
  const pannable = Boolean(
    stageNode && size && (size.w * scale + PREVIEW_PADDING > view.w + 1 || size.h * scale + PREVIEW_PADDING > view.h + 1)
  )

  return (
    <Dialog open={open} onOpenChange={(next) => !next && props.onClose()}>
      <DialogContent
        aria-describedby={undefined}
        showCloseButton={false}
        overlayClassName="bg-black/70"
        className="inset-0 top-0 left-0 h-screen w-screen max-w-none translate-x-0 translate-y-0 rounded-none border-0 bg-transparent p-0 shadow-none ring-0 sm:max-w-none"
        onCloseAutoFocus={props.onCloseAutoFocus}
      >
        <DialogTitle className="sr-only">图片</DialogTitle>
        <div className="pointer-events-none fixed top-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 rounded-lg border border-border bg-background/90 px-1.5 py-1 shadow-md backdrop-blur">
          <div className="pointer-events-auto flex items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              title="缩小（-）"
              aria-label="缩小"
              onClick={() => zoomTo(scale / PREVIEW_ZOOM_STEP)}
            >
              <ZoomOut className="size-4" />
            </Button>
            <span className="w-12 text-center text-sm text-foreground tabular-nums">
              {Math.round(scale * 100)}%
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              title="放大（+）"
              aria-label="放大"
              onClick={() => zoomTo(scale * PREVIEW_ZOOM_STEP)}
            >
              <ZoomIn className="size-4" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-sm"
              title="适应窗口（0）"
              onClick={() => setZoom(null)}
            >
              <Maximize className="size-4" />
              适应
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-sm"
              title="原始大小（1）"
              onClick={() => zoomTo(1)}
            >
              1:1
            </Button>
            <DialogClose asChild>
              <Button type="button" variant="ghost" size="icon-sm" title="关闭" aria-label="关闭">
                <X className="size-4" />
              </Button>
            </DialogClose>
          </div>
        </div>
        {shownSrc.current && (
          <div
            ref={setStageNode}
            className="h-full w-full overflow-auto select-none"
            onPointerDown={onStagePointerDown}
            onClick={(event) => {
              if (didDragRef.current) {
                didDragRef.current = false
                return
              }
              if (!(event.target instanceof HTMLImageElement)) props.onClose()
            }}
          >
            <div className="flex min-h-full min-w-full w-max p-6">
              <img
                ref={imgRef}
                src={shownSrc.current}
                alt=""
                draggable={false}
                className={cn(
                  'm-auto max-w-none rounded-md object-contain',
                  size ? '' : 'invisible',
                  pannable ? 'cursor-pointer' : zoomedIn ? 'cursor-zoom-out' : 'cursor-zoom-in'
                )}
                style={{
                  width: size ? size.w * scale : undefined,
                  height: size ? size.h * scale : undefined,
                  imageRendering: scale >= 4 ? 'pixelated' : undefined
                }}
                onLoad={(event) =>
                  setSize({ w: event.currentTarget.naturalWidth, h: event.currentTarget.naturalHeight })
                }
                onDoubleClick={(event) => {
                  event.stopPropagation()
                  if (zoomedIn) setZoom(null)
                  else zoomTo(fit < 1 ? 1 : 2, { x: event.clientX, y: event.clientY })
                }}
              />
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

const TAB_MIN = 96
const TAB_MAX = 200
const TAB_CHROME = 52

let measureCtx: CanvasRenderingContext2D | null = null

function measureTab(title: string): { width: number; truncated: boolean } {
  if (!measureCtx && typeof document !== 'undefined') {
    measureCtx = document.createElement('canvas').getContext('2d')
  }
  let textW = title.length * 14
  if (measureCtx) {
    measureCtx.font = "500 14px 'UI Latin', 'UI CJK', 'Microsoft YaHei', system-ui, sans-serif"
    textW = measureCtx.measureText(title).width
  }
  const raw = Math.ceil(textW + TAB_CHROME)
  return {
    width: Math.min(TAB_MAX, Math.max(TAB_MIN, raw)),
    truncated: raw > TAB_MAX
  }
}

function TabArrow(props: { dir: 'left' | 'right' }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className="size-5"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {props.dir === 'left' ? <path d="M15 6l-6 6 6 6" /> : <path d="M9 6l6 6-6 6" />}
    </svg>
  )
}

/** 笔记：单击切换，双击改名，正文可换行，截图 Ctrl+V 贴进来，图片双击预览。只存在本机。 */
export function NotesTool() {
  const [notes, setNotes] = useState<Note[]>(() => {
    const saved = fillAutoTitles(readNotes())
    return saved.length ? saved : [blankNote('笔记1')]
  })
  const [selectedId, setSelectedId] = useState<string | null>(notes[0]?.id ?? null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [focusId, setFocusId] = useState<string | null>(null)
  const cancelRename = useRef(false)

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(notes))
  }, [notes])

  const selected = notes.find((note) => note.id === selectedId) ?? null

  const create = () => {
    const note = blankNote(nextAutoTitle(notes))
    setTailSlot(false)
    setFocusId(note.id)
    setNotes((current) => [...current, note])
    setSelectedId(note.id)
  }

  const patch = (id: string, next: Partial<Note>) => {
    setNotes((current) => current.map((note) => (note.id === id ? { ...note, ...next } : note)))
  }

  const patchBody = (id: string, html: string) => {
    setNotes((current) =>
      current.map((note) => {
        if (note.id !== id) return note
        if (note.rich && note.body === html) return note
        if (note.rich) {
          const nextIds = new Set(imageIds(html))
          for (const imgId of imageIds(note.body)) {
            if (!nextIds.has(imgId)) void deleteImage(imgId)
          }
        }
        return { ...note, body: html, rich: true }
      })
    )
  }

  const remove = (id: string) => {
    const note = notes.find((item) => item.id === id)
    if (note?.rich) dropImages(note.body)
    const next = notes.filter((item) => item.id !== id)
    if (next.length === 0) {
      const fresh = blankNote('笔记1')
      setNotes([fresh])
      setSelectedId(fresh.id)
      setFocusId(fresh.id)
    } else {
      setNotes(next)
      if (selectedId === id) setSelectedId(next[0]?.id ?? null)
    }
    if (renamingId === id) setRenamingId(null)
  }

  const startRename = (note: Note) => {
    cancelRename.current = false
    setSelectedId(note.id)
    setDraft(note.title)
    setRenamingId(note.id)
  }

  const commitRename = () => {
    if (renamingId) patch(renamingId, { title: oneLine(draft).trim() })
    setRenamingId(null)
  }

  const barRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [barWidth, setBarWidth] = useState(0)
  const [firstIndex, setFirstIndex] = useState(0)
  const [tailSlot, setTailSlot] = useState(false)
  const [dragId, setDragId] = useState<string | null>(null)
  const [dragOffset, setDragOffset] = useState(0)
  const suppressClick = useRef(false)
  const prevLeft = useRef(new Map<string, number>())
  const dragStart = useRef({ pos: 0, layout: 0, grab: 0, size: 0 })
  const pointerX = useRef(0)
  const notesRef = useRef(notes)
  notesRef.current = notes

  useLayoutEffect(() => {
    const bar = barRef.current
    if (!bar) return
    const update = () => setBarWidth(bar.clientWidth)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(bar)
    return () => observer.disconnect()
  }, [])

  // 按每个标签实际标题宽度估算所需宽度（96~200px）：重命名输入期间不临时撑宽，避免触发左右箭头跳动
  const tabMetrics = notes.map((note) => measureTab(label(note)))
  const totalWidth = tabMetrics.reduce((sum, item) => sum + item.width, 0)
  const overflowing = barWidth > 0 && totalWidth > barWidth
  const avail = Math.max(TAB_MIN, barWidth - 80)
  const showTailSlot = overflowing && tailSlot && avail >= TAB_MIN * 2
  const tabAvail = showTailSlot ? avail - TAB_MIN : avail

  const spanWidth = (from: number, toExclusive: number) => {
    let sum = 0
    for (let i = from; i < toExclusive; i++) sum += tabMetrics[i].width
    return sum
  }

  const fitEnd = (from: number, limit = tabAvail) => {
    let end = from + 1
    let sum = tabMetrics[from]?.width ?? TAB_MIN
    while (end < notes.length && sum + tabMetrics[end].width <= limit) {
      sum += tabMetrics[end].width
      end += 1
    }
    return end
  }

  let startIndex = 0
  let endIndex = notes.length
  if (overflowing && notes.length > 0) {
    startIndex = Math.max(0, Math.min(firstIndex, notes.length - 1))
    if (showTailSlot) {
      while (startIndex < notes.length - 1 && spanWidth(startIndex, notes.length) > tabAvail) {
        startIndex += 1
      }
      while (startIndex > 0 && spanWidth(startIndex - 1, notes.length) <= tabAvail) {
        startIndex -= 1
      }
    } else {
      while (startIndex > 0 && spanWidth(startIndex - 1, notes.length) <= tabAvail) {
        startIndex -= 1
      }
    }
    endIndex = fitEnd(startIndex)
  }

  const visibleNotes = overflowing ? notes.slice(startIndex, endIndex) : notes
  const visibleIdsRef = useRef<string[]>([])
  visibleIdsRef.current = visibleNotes.map((note) => note.id)
  const startIndexRef = useRef(0)
  startIndexRef.current = startIndex
  const canLeft = overflowing && (startIndex > 0 || showTailSlot)
  const canRight = overflowing && (endIndex < notes.length || (!tailSlot && avail >= TAB_MIN * 2))

  const noteTab = (id: string) => listRef.current?.querySelector<HTMLElement>(`[data-note-id="${CSS.escape(id)}"]`)

  const followPointer = (id: string) => {
    const list = listRef.current
    const el = noteTab(id)
    if (!list || !el) return
    const rawLeft = pointerX.current - list.getBoundingClientRect().left - dragStart.current.grab
    const items = list.querySelectorAll<HTMLElement>('[data-note-id]')
    const first = items[0]
    const last = items[items.length - 1]
    if (!first || !last) return setDragOffset(rawLeft - el.offsetLeft)
    const minLeft = first.offsetLeft
    const maxLeft = last.offsetLeft + last.offsetWidth - el.offsetWidth
    const clampedLeft = Math.min(maxLeft, Math.max(minLeft, rawLeft))
    setDragOffset(clampedLeft - el.offsetLeft)
  }

  const dropOrder = (clientX: number, id: string) => {
    const list = listRef.current
    if (!list) return null
    const visibleIds = visibleIdsRef.current
    const raw = clientX - list.getBoundingClientRect().left - dragStart.current.grab
    const items = list.querySelectorAll<HTMLElement>('[data-note-id]')
    const first = items[0]
    const last = items[items.length - 1]
    const start =
      first && last
        ? Math.min(last.offsetLeft + last.offsetWidth - dragStart.current.size, Math.max(first.offsetLeft, raw))
        : raw
    const movedVisible = moveTo(
      visibleIds,
      id,
      dropIndex(list, 'data-note-id', 'x', start, start + dragStart.current.size, id, visibleIds)
    )
    if (!movedVisible) return null
    const allIds = notesRef.current.map((note) => note.id)
    const s = startIndexRef.current
    return [...allIds.slice(0, s), ...movedVisible, ...allIds.slice(s + visibleIds.length)]
  }

  const reorder = (ids: string[]) => {
    const byId = new Map(notesRef.current.map((note) => [note.id, note]))
    const next: Note[] = []
    for (const id of ids) {
      const note = byId.get(id)
      if (note) next.push(note)
    }
    if (next.length !== notesRef.current.length) return
    notesRef.current = next
    setNotes(next)
  }

  const startDrag = (event: ReactPointerEvent, id: string) => {
    if (event.button !== 0) return
    if (event.target instanceof HTMLElement && event.target.closest('input')) return
    setSelectedId(id)
    startPointerDrag({
      event,
      axis: 'x',
      onActivate: () => {
        const list = listRef.current
        const el = noteTab(id)
        const pointer = list ? event.clientX - list.getBoundingClientRect().left : 0
        pointerX.current = event.clientX
        dragStart.current = {
          pos: event.clientX,
          layout: el?.offsetLeft ?? 0,
          grab: pointer - (el?.offsetLeft ?? 0),
          size: el?.offsetWidth ?? 0
        }
        setDragId(id)
        setDragOffset(0)
      },
      onMove: (x) => {
        pointerX.current = x
        const list = listRef.current
        if (list) {
          const next = dropOrder(x, id)
          if (next) {
            capturePositions(list, 'data-note-id', 'x', prevLeft.current)
            reorder(next)
          }
        }
        followPointer(id)
      },
      onEnd: () => {
        suppressClick.current = true
        prevLeft.current.clear()
        setDragId(null)
        setDragOffset(0)
      }
    })
  }

  useFlipSlide(dragId !== null, listRef, 'data-note-id', 'x', dragId, prevLeft, [notes, dragId, startIndex])
  useLayoutEffect(() => {
    if (dragId) followPointer(dragId)
    // 跟手位移要等这次重排画完再算，算早了用的是旧布局位
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notes, dragId, startIndex])

  const stepStrip = (dir: -1 | 1) => {
    if (!overflowing) return
    if (dir < 0) {
      if (tailSlot) {
        setTailSlot(false)
      } else {
        setFirstIndex(Math.max(0, startIndex - 1))
      }
    } else if (endIndex < notes.length) {
      setFirstIndex(Math.min(notes.length - 1, startIndex + 1))
    } else if (!tailSlot && avail >= TAB_MIN * 2) {
      setTailSlot(true)
    }
  }

  useEffect(() => {
    if (!overflowing) {
      if (firstIndex !== 0) setFirstIndex(0)
      if (tailSlot) setTailSlot(false)
      return
    }
    const idx = selected ? notes.findIndex((note) => note.id === selected.id) : -1
    if (idx < 0) return
    if (idx < startIndex) {
      if (tailSlot) setTailSlot(false)
      setFirstIndex(idx)
    } else if (idx >= endIndex) {
      let next = startIndex
      while (next < idx && fitEnd(next) <= idx) next += 1
      if (next !== firstIndex) setFirstIndex(next)
    } else if (!tailSlot && startIndex !== firstIndex) {
      setFirstIndex(startIndex)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id, notes.length, barWidth, overflowing, totalWidth])

  const eatClick = () => {
    if (!suppressClick.current) return false
    suppressClick.current = false
    return true
  }

  const activeVisIndex = visibleNotes.findIndex((note) => note.id === selected?.id)

  return (
    <div className="flex min-h-0 w-full flex-1 flex-col overflow-hidden rounded-lg border border-border bg-muted">
      <div
        ref={barRef}
        className="flex h-9 shrink-0 items-stretch bg-muted select-none"
        onDoubleClick={(event) => {
          const target = event.target
          if (!(target instanceof HTMLElement) || target.closest('[data-note-tab], button')) return
          create()
        }}
      >
        {overflowing && (
          <button
            type="button"
            title="向左"
            disabled={!canLeft}
            className="flex w-10 shrink-0 cursor-pointer items-center justify-center border-r border-b border-border bg-background/60 text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground disabled:cursor-default disabled:opacity-35 disabled:hover:bg-background/60 disabled:hover:text-muted-foreground"
            onClick={() => stepStrip(-1)}
          >
            <TabArrow dir="left" />
          </button>
        )}
        <div
          ref={listRef}
          className={cn(
            'relative flex min-w-0 items-stretch overflow-hidden',
            overflowing ? 'flex-1' : 'max-w-full'
          )}
          onWheel={(event) => {
            if (!overflowing) return
            const delta = event.deltaY || event.deltaX
            if (delta === 0) return
            event.preventDefault()
            stepStrip(delta > 0 ? 1 : -1)
          }}
        >
          {visibleNotes.map((note, idx) => {
            const realIndex = startIndex + idx
            const metric = tabMetrics[realIndex] ?? { width: TAB_MIN, truncated: false }
            const on = idx === activeVisIndex
            const afterActive = activeVisIndex >= 0 && idx === activeVisIndex + 1
            const dragging = dragId === note.id
            const hideRightBorder = on || (overflowing && !showTailSlot && idx === visibleNotes.length - 1)
            const titleText = label(note)
            const titleButton = (
              <button
                type="button"
                className="h-full min-w-0 flex-1 cursor-pointer truncate px-3 text-center text-sm"
                onClick={() => {
                  if (eatClick()) return
                  setSelectedId(note.id)
                  if (!overflowing) return
                  if (idx === 0 && startIndex > 0) {
                    if (tailSlot) setTailSlot(false)
                    else if (fitEnd(startIndex - 1) > realIndex) setFirstIndex(startIndex - 1)
                  } else if (idx === visibleNotes.length - 1 && endIndex < notes.length) {
                    let next = startIndex + 1
                    while (next < realIndex && fitEnd(next) <= realIndex + 1) next += 1
                    if (fitEnd(next) > realIndex) setFirstIndex(next)
                  }
                }}
                onDoubleClick={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  startRename(note)
                }}
              >
                {titleText}
              </button>
            )
            return (
              <div
                key={note.id}
                data-note-tab
                data-note-id={note.id}
                className={cn(
                  'relative flex h-full min-w-0 cursor-pointer items-center text-sm transition-colors',
                  !overflowing && 'min-w-24 max-w-[200px] shrink-0',
                  !hideRightBorder && 'border-r border-border',
                  afterActive && 'border-l border-border',
                  on
                    ? 'bg-muted text-foreground before:absolute before:inset-x-0 before:top-0 before:h-0.5 before:bg-primary'
                    : 'border-b border-border bg-background/60 text-muted-foreground hover:bg-accent/40 hover:text-foreground',
                  dragging && 'z-20 shadow-md ring-1 ring-foreground/25'
                )}
                style={{
                  ...(overflowing
                    ? { flex: `1 1 ${metric.width}px` }
                    : renamingId === note.id
                      ? { width: metric.width }
                      : {}),
                  ...(dragging ? { transform: `translateX(${dragOffset}px)` } : {})
                }}
                onPointerDown={(event) => startDrag(event, note.id)}
                onAuxClick={(event) => {
                  if (event.button !== 1) return
                  event.preventDefault()
                  remove(note.id)
                }}
              >
                {renamingId === note.id ? (
                  <input
                    autoFocus
                    size={1}
                    value={draft}
                    placeholder="无标题"
                    aria-label="重命名"
                    className="h-full min-w-0 flex-1 rounded-none border border-t-0 border-ring bg-muted px-2.5 text-sm text-foreground outline-none"
                    onChange={(event) => setDraft(oneLine(event.target.value))}
                    onFocus={(event) => {
                      const end = event.currentTarget.value.length
                      event.currentTarget.setSelectionRange(end, end)
                    }}
                    onBlur={() => {
                      if (cancelRename.current) {
                        cancelRename.current = false
                        return
                      }
                      commitRename()
                    }}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.key === 'Process') return
                      if (event.key === 'Enter') event.currentTarget.blur()
                      if (event.key === 'Escape') {
                        cancelRename.current = true
                        setRenamingId(null)
                      }
                    }}
                  />
                ) : metric.truncated ? (
                  <Tooltip delayDuration={1000}>
                    <TooltipTrigger asChild>{titleButton}</TooltipTrigger>
                    <TooltipContent side="bottom">{titleText}</TooltipContent>
                  </Tooltip>
                ) : (
                  titleButton
                )}
              </div>
            )
          })}
          {showTailSlot && (
            <div
              className={cn(
                'h-full border-b border-border bg-background/60',
                activeVisIndex === visibleNotes.length - 1 && 'border-l'
              )}
              style={{ flex: `1 1 ${TAB_MIN}px` }}
            />
          )}
        </div>
        {!overflowing && (
          <div
            className={cn(
              'min-w-4 flex-1 border-b border-border bg-background/60',
              activeVisIndex === visibleNotes.length - 1 && 'border-l'
            )}
          />
        )}
        {overflowing && (
          <button
            type="button"
            title="向右"
            disabled={!canRight}
            className="flex w-10 shrink-0 cursor-pointer items-center justify-center border-l border-b border-border bg-background/60 text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground disabled:cursor-default disabled:opacity-35 disabled:hover:bg-background/60 disabled:hover:text-muted-foreground"
            onClick={() => stepStrip(1)}
          >
            <TabArrow dir="right" />
          </button>
        )}
      </div>
      {selected ? (
        <NoteEditor
          key={selected.id}
          note={selected}
          autoFocus={focusId === selected.id}
          onChange={(html) => patchBody(selected.id, html)}
        />
      ) : (
        <div className="min-h-0 flex-1" />
      )}
    </div>
  )
}
