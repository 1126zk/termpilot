import { Fragment, useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { ArrowRightToLine, ChevronLeft, ChevronRight, Columns2, Eye, FilePenLine, Plus, RefreshCw, Save, SquareTerminal, WrapText, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/context-menu'
import { cn } from '@/lib/utils'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { readBuffer } from '../editor/editorBuffers'
import { SPLIT_MARK, termIdFromView, termViewId, useAppStore, type EditorTab } from '../stores/useAppStore'
import { FileIcon } from './FileIcon'
import { ImageTools, isImage, isMarkdown, reloadTextFile, saveTextFile } from './RemoteEditor'
import { capturePositions, dropIndex, moveTo, startPointerDrag, useFlipSlide } from './flip'

const TOOL_BUTTON =
  'flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground'

const STRIP_BUTTON =
  'flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40'

function unsaved(tab: EditorTab): boolean {
  if (tab.dirty) return true
  const buffer = readBuffer(tab.key)
  return !!buffer?.loaded && buffer.text !== buffer.saved
}

/** 连接标签下面的文件标签。点 × 关闭；没保存会先确认。 */
export function EditorTabBar(props: { termId: string; tabs: EditorTab[]; activeKey: string | null }) {
  const closeEditorTab = useAppStore((s) => s.closeEditorTab)
  const activateEditorTab = useAppStore((s) => s.activateEditorTab)
  const setEditorReadOnly = useAppStore((s) => s.setEditorReadOnly)
  const wrap = useAppStore((s) => s.editorWrap)
  const toggleEditorWrap = useAppStore((s) => s.toggleEditorWrap)
  const setNotice = useAppStore((s) => s.setNotice)
  const windowSplit = useAppStore((s) => s.split)
  const sessionSplit = useAppStore((s) => s.sessionSplit)
  const sideTerms = useAppStore((s) => s.sideTerms)
  const stripTitles = useAppStore((s) => s.stripTitles)
  const termState = useAppStore((s) => s.termState)
  const splitSessionView = useAppStore((s) => s.splitSessionView)
  const addSessionTerm = useAppStore((s) => s.addSessionTerm)
  const cancelSessionSplit = useAppStore((s) => s.cancelSessionSplit)
  const activateSessionView = useAppStore((s) => s.activateSessionView)
  const reorderSessionStrip = useAppStore((s) => s.reorderSessionStrip)
  const settleSessionStrip = useAppStore((s) => s.settleSessionStrip)
  const setStripDrag = useAppStore((s) => s.setStripDrag)
  const closeSideTerm = useAppStore((s) => s.closeSideTerm)
  const reconnectTab = useAppStore((s) => s.reconnectTab)
  const pane = sessionSplit[props.termId]
  const primaryTerm = termViewId(props.termId)
  const focusedView = pane ? (pane.focus === 'secondary' ? pane.secondaryView : pane.primaryView) : props.activeKey ?? primaryTerm
  const focusedFile = termIdFromView(focusedView) ? null : focusedView
  const activeTab = props.tabs.find((t) => t.key === (pane ? focusedFile : props.activeKey))
  const reorderEditorTabs = useAppStore((s) => s.reorderEditorTabs)
  const engageSessionStrip = useAppStore((s) => s.engageSessionStrip)
  const [pending, setPending] = useState<EditorTab | null>(null)
  const [saving, setSaving] = useState(false)
  const [refreshPending, setRefreshPending] = useState<EditorTab | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  // 拖动排序，和顶部会话标签同一套（见 TabBar）：被拖标签跟手，其余 FLIP 让位
  const stripRef = useRef<HTMLDivElement>(null)
  const [dragKey, setDragKey] = useState<string | null>(null)
  const [dragOffset, setDragOffset] = useState(0)
  const suppressClick = useRef(false)
  const prevLeft = useRef(new Map<string, number>())
  const dragStart = useRef({ pos: 0, layout: 0, grab: 0, size: 0 })
  const pointerX = useRef(0)
  const keys = props.tabs.map((t) => t.key)

  /** 标签左边缘允许落到的区间。竖线很窄，限位要让边缘能越过它的中点，否则会来回弹。 */
  const dragSpan = (strip: HTMLElement, key: string, splitting: boolean) => {
    const attr = splitting ? 'data-view-id' : 'data-file-key'
    const el = [...strip.querySelectorAll<HTMLElement>(`[${attr}]`)].find((item) => item.getAttribute(attr) === key)
    if (!el) return null
    const items = [...strip.querySelectorAll<HTMLElement>(`[${attr}]`)]
    const chips = items.filter((item) => item.getAttribute(attr) !== SPLIT_MARK)
    const row = chips.length > 0 ? chips : items
    const first = row[0]
    const last = row[row.length - 1]
    if (!first || !last) return null
    let min = first.offsetLeft
    let max = last.offsetLeft + last.offsetWidth - el.offsetWidth
    const mark = strip.querySelector<HTMLElement>(`[data-view-id="${SPLIT_MARK}"]`)
    if (mark) {
      const mid = mark.offsetLeft + mark.offsetWidth / 2
      // 换边要多过中点 16px。限位只给 20px 时往右贴着线过不去，标签就停在别人上面
      min = Math.min(min, mid - 48)
      max = Math.max(max, mid - el.offsetWidth + 48)
    }
    return { el, min, max }
  }

  /** 被拖标签跟手。 */
  const followPointer = (key: string) => {
    const strip = stripRef.current
    if (!strip) return
    const span = dragSpan(strip, key, !!strip.querySelector(`[data-view-id="${SPLIT_MARK}"]`))
    if (!span) return
    const offset = pointerX.current - dragStart.current.pos - (span.el.offsetLeft - dragStart.current.layout)
    setDragOffset(Math.min(span.max - span.el.offsetLeft, Math.max(span.min - span.el.offsetLeft, offset)))
  }
  useFlipSlide(dragKey !== null, stripRef, 'data-view-id', 'x', dragKey, prevLeft, [
    keys.join(),
    pane?.order?.join(),
    pane?.secondary.join(),
    dragKey
  ])
  useLayoutEffect(() => {
    if (dragKey) followPointer(dragKey)
  }, [keys.join(), pane?.order?.join(), pane?.secondary.join(), dragKey])

  const startDrag = (event: PointerEvent, key: string) => {
    const splitting = !!useAppStore.getState().sessionSplit[props.termId]
    startPointerDrag({
      event,
      axis: 'x',
      // 手抖几像素仍算点击。阈值太小会把这次点击吃掉，要再点才切换
      threshold: 8,
      onActivate: () => {
        const strip = stripRef.current
        const el = strip
          ? [...strip.querySelectorAll<HTMLElement>('[data-view-id]')].find((item) => item.getAttribute('data-view-id') === key)
          : undefined
        const pointer = strip ? event.clientX - strip.getBoundingClientRect().left + strip.scrollLeft : 0
        dragStart.current = {
          pos: event.clientX,
          layout: el?.offsetLeft ?? 0,
          grab: pointer - (el?.offsetLeft ?? 0),
          size: el?.offsetWidth ?? 0
        }
        dragLock.current = true
        setDragKey(key)
        setDragOffset(0)
        if (splitting) setStripDrag(props.termId)
      },
      onMove: (x) => {
        pointerX.current = x
        const strip = stripRef.current
        if (strip) {
          const span = dragSpan(strip, key, !!strip.querySelector(`[data-view-id="${SPLIT_MARK}"]`))
          const raw = x - strip.getBoundingClientRect().left + strip.scrollLeft - dragStart.current.grab
          const start = span ? Math.min(span.max, Math.max(span.min, raw)) : raw
          const state = useAppStore.getState()
          const current = state.sessionSplit[props.termId]
          if (current) {
            const right = new Set(current.secondary)
            const files = state.editorTabs.filter((tab) => tab.termId === props.termId).map((tab) => tab.key)
            const extra = state.sideTerms.filter((term) => term.parentId === props.termId).map((term) => termViewId(term.id))
            const known = current.order?.length
              ? current.order
              : [primaryTerm, ...files.filter((id) => id !== primaryTerm && !right.has(id)), ...extra.filter((id) => !right.has(id)), ...current.secondary]
            const all = known.includes(primaryTerm) ? known : right.has(primaryTerm) ? [...known, primaryTerm] : [primaryTerm, ...known]
            const ids = [...all.filter((id) => !right.has(id)), SPLIT_MARK, ...all.filter((id) => right.has(id))]
            const moved = moveTo(ids, key, dropIndex(strip, 'data-view-id', 'x', start, start + dragStart.current.size, key, ids))
            const markAt = ids.indexOf(SPLIT_MARK)
            const from = ids.indexOf(key)
            const to = moved?.indexOf(key) ?? -1
            const crossed = !!moved && markAt >= 0 && (from < markAt) !== (to < markAt)
            let next = moved
            if (crossed && moved) {
              const markEl = strip.querySelector<HTMLElement>(`[data-view-id="${SPLIT_MARK}"]`)
              const mid = markEl ? markEl.offsetLeft + markEl.offsetWidth / 2 : 0
              const ontoRight = to > markAt
              const lead = ontoRight ? start + dragStart.current.size : start
              if (ontoRight ? lead < mid + 16 : lead > mid - 16) next = null
            }
            if (next) {
              capturePositions(strip, 'data-view-id', 'x', prevLeft.current)
              reorderSessionStrip(props.termId, next)
              const at = next.indexOf(SPLIT_MARK)
              if (at > 0 && at < next.length - 1) setStripDrag(props.termId)
            }
          } else if (strip.querySelector(`[data-view-id="${SPLIT_MARK}"]`)) {
            const files = state.editorTabs.filter((tab) => tab.termId === props.termId).map((tab) => tab.key)
            const extra = state.sideTerms.filter((term) => term.parentId === props.termId).map((term) => termViewId(term.id))
            // 还没分栏：终端和文件都在竖线左边，拖过竖线才到右边
            const ids = [primaryTerm, ...files, ...extra, SPLIT_MARK]
            const moved = moveTo(ids, key, dropIndex(strip, 'data-view-id', 'x', start, start + dragStart.current.size, key, ids))
            if (moved) {
              const from = ids.indexOf(key)
              const oldMark = ids.indexOf(SPLIT_MARK)
              const to = moved.indexOf(key)
              const movedMark = moved.indexOf(SPLIT_MARK)
              const crossed = oldMark >= 0 && movedMark >= 0 && (from < oldMark) !== (to < movedMark)
              if (!crossed) {
                const left = moved.slice(0, movedMark)
                if (left.join() !== ids.slice(0, oldMark).join()) {
                  capturePositions(strip, 'data-view-id', 'x', prevLeft.current)
                  // 竖线还在末尾：终端和文件一起换位，内容仍占满
                  if (state.split) {
                    const only = left.filter((id) => !termIdFromView(id))
                    if (only.join() !== files.join()) reorderEditorTabs(only)
                  } else engageSessionStrip(props.termId, moved)
                }
              } else {
                const markEl = strip.querySelector<HTMLElement>(`[data-view-id="${SPLIT_MARK}"]`)
                const mid = markEl ? markEl.offsetLeft + markEl.offsetWidth / 2 : 0
                const ontoRight = to > movedMark
                const lead = ontoRight ? start + dragStart.current.size : start
                if (!(ontoRight ? lead < mid + 16 : lead > mid - 16)) {
                  capturePositions(strip, 'data-view-id', 'x', prevLeft.current)
                  engageSessionStrip(props.termId, moved)
                }
              }
            }
          }
        }
        followPointer(key)
      },
      onEnd: () => {
        // 拖完会补一个 click，不能当成切换/关闭
        suppressClick.current = true
        prevLeft.current.clear()
        dragLock.current = false
        setDragKey(null)
        setDragOffset(0)
        if (useAppStore.getState().sessionSplit[props.termId]) settleSessionStrip(props.termId)
        else setStripDrag(null)
      }
    })
  }
  const clickAllowed = () => {
    if (!suppressClick.current) return true
    suppressClick.current = false
    return false
  }

  const toolsRef = useRef<HTMLDivElement>(null)
  const slotRef = useRef<HTMLDivElement>(null)
  const dragLock = useRef(false)
  const normalToolsWidth = useRef(0)
  const [overflowing, setOverflowing] = useState(false)
  const [canLeft, setCanLeft] = useState(false)
  const [canRight, setCanRight] = useState(false)
  const [compactTools, setCompactTools] = useState(false)
  const imageOpen = Boolean(activeTab && isImage(activeTab.name))

  const measureStrip = () => {
    const el = stripRef.current
    const slot = slotRef.current
    if (!el || !slot) return
    const row = el.firstElementChild as HTMLElement | null
    const plus = slot.querySelector<HTMLElement>('[data-strip-plus]')
    const gap = parseFloat(getComputedStyle(slot).columnGap || '0') || 0
    const available = slot.clientWidth - (plus?.offsetWidth ?? 0) - (plus ? gap : 0)
    const content = row?.scrollWidth ?? el.scrollWidth
    const overflow = content - available
    if (!dragLock.current) setOverflowing(overflow > 2)
    setCanLeft(el.scrollLeft > 1)
    setCanRight(overflow > 2 && el.scrollLeft + el.clientWidth < content - 1)
    const tools = toolsRef.current
    if (!imageOpen || !tools) {
      setCompactTools(false)
      return
    }
    setCompactTools((prev) => {
      if (!prev) return overflow > 1
      const extra = Math.max(0, normalToolsWidth.current - tools.offsetWidth)
      return overflow > -(Math.max(extra, 8) - 4)
    })
  }

  useLayoutEffect(() => {
    if (!compactTools && toolsRef.current) normalToolsWidth.current = toolsRef.current.offsetWidth
  })

  useEffect(() => {
    measureStrip()
    const el = stripRef.current
    if (!el) return
    const observer = new ResizeObserver(measureStrip)
    observer.observe(el)
    if (slotRef.current) observer.observe(slotRef.current)
    if (toolsRef.current) observer.observe(toolsRef.current)
    return () => observer.disconnect()
  }, [props.tabs.length, props.activeKey, compactTools, imageOpen, pane?.secondary.join(), sideTerms.length])

  useEffect(() => {
    if (!focusedView) return
    stripRef.current
      ?.querySelector(`[data-view-id="${CSS.escape(focusedView)}"]`)
      ?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
  }, [focusedView])

  const scrollStrip = (dir: -1 | 1) => {
    stripRef.current?.scrollBy({ left: dir * 240, behavior: 'smooth' })
  }

  const close = (tab: EditorTab) => {
    if (unsaved(tab)) {
      setPending(tab)
      return
    }
    closeEditorTab(tab.key)
  }

  const discard = () => {
    if (!pending) return
    closeEditorTab(pending.key)
    setPending(null)
  }

  const saveAndClose = async () => {
    if (!pending) return
    const buffer = readBuffer(pending.key)
    if (!buffer?.loaded) {
      discard()
      return
    }
    setSaving(true)
    try {
      if (pending.sessionId) {
        await window.api.sftp.write(pending.sessionId, pending.path, buffer.text)
      } else {
        await window.api.localfs.write(pending.path, buffer.text)
      }
      closeEditorTab(pending.key)
      setPending(null)
    } catch (e) {
      const message = e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '') : String(e)
      setNotice(message)
    } finally {
      setSaving(false)
    }
  }

  const reload = async (tab: EditorTab, force = false) => {
    if (!force && unsaved(tab)) {
      setRefreshPending(tab)
      return
    }
    setRefreshing(true)
    try {
      await reloadTextFile(tab.key)
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e))
    } finally {
      setRefreshing(false)
    }
  }

  const mark = (id: string): 'focus' | 'shown' | null => {
    if (!pane) {
      if (id === primaryTerm) return props.activeKey ? null : 'focus'
      return id === props.activeKey ? 'focus' : null
    }
    if (id === focusedView) return 'focus'
    if (id === pane.primaryView || id === pane.secondaryView) return 'shown'
    return null
  }

  const activate = (id: string) => {
    if (!clickAllowed()) return
    if (pane) activateSessionView(props.termId, id)
    else if (id === primaryTerm) activateEditorTab(props.termId, null)
    else activateEditorTab(props.termId, id)
  }

  const menu = (viewId: string, node: ReactNode) => {
    if (windowSplit) return node
    const termId = termIdFromView(viewId)
    const down = !!termId && termId !== props.termId && (termState[termId]?.status === 'disconnected' || termState[termId]?.status === 'error')
    const canCancel = !!pane && !!termId
    if (!canCancel && pane) return node
    return (
      <ContextMenu>
        <ContextMenuTrigger asChild>{node}</ContextMenuTrigger>
        <ContextMenuContent>
          {canCancel && termId ? (
            <ContextMenuItem onClick={() => cancelSessionSplit(props.termId, termId)}>
              <X />
              取消分栏
            </ContextMenuItem>
          ) : (
            <ContextMenuItem onClick={() => splitSessionView(props.termId, viewId, 'right')}>
              <Columns2 />
              分右栏
            </ContextMenuItem>
          )}
          {down && termId ? (
            <ContextMenuItem onClick={() => reconnectTab(termId)}>
              <RefreshCw />
              重新连接
            </ContextMenuItem>
          ) : null}
        </ContextMenuContent>
      </ContextMenu>
    )
  }

  const chipClass = (id: string, extra?: string) =>
    cn(
      'flex h-7 max-w-52 min-w-0 shrink-0 items-center gap-1.5 rounded-md bg-muted/60 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-accent',
      extra,
      mark(id) === 'focus' && 'bg-primary/15 text-primary hover:bg-primary/15',
      mark(id) === 'shown' && 'bg-primary/10 text-foreground hover:bg-primary/10',
      dragKey === id && 'relative z-10 shadow-lg ring-1 ring-foreground/30'
    )

  const termChip = (id: string, title: string, closable: boolean) => {
    const termId = termIdFromView(id)
    const down = !!termId && (termState[termId]?.status === 'disconnected' || termState[termId]?.status === 'error')
    return menu(
      id,
      <div
        key={id}
        data-view-id={id}
        title={closable ? title : '回到终端，已打开的文件保留'}
        className={chipClass(id, closable ? 'cursor-pointer pl-2.5 pr-1' : 'cursor-pointer px-2.5')}
        style={dragKey === id ? { transform: `translateX(${dragOffset}px)` } : undefined}
        onPointerDown={(e) => {
          if (e.button === 1) {
            e.preventDefault()
            return
          }
          if (e.button !== 0) return
          // 换边会拆掉原来的标签，松手那下 click 到不了，抑制会留下来吃掉下一次点击
          suppressClick.current = false
          startDrag(e, id)
        }}
        onAuxClick={(e) => {
          if (e.button !== 1) return
          e.preventDefault()
          e.stopPropagation()
          if (closable && termId) closeSideTerm(termId)
        }}
        onClick={() => activate(id)}
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5 self-stretch">
          <SquareTerminal className="size-4 shrink-0" />
          <span className="truncate">{title}</span>
          {down && <span className="size-1.5 shrink-0 rounded-full bg-destructive" />}
        </span>
        {closable && (
          <button
            type="button"
            title="关闭"
            className="flex size-5 shrink-0 items-center justify-center rounded-sm opacity-60 hover:bg-foreground/10 hover:opacity-100"
            onClick={(e) => {
              e.stopPropagation()
              if (clickAllowed() && termId) closeSideTerm(termId)
            }}
            onPointerDown={(e) => {
              if (e.button === 1) {
                e.preventDefault()
                return
              }
              e.stopPropagation()
              suppressClick.current = false
            }}
          >
            <X className="size-3.5" />
          </button>
        )}
      </div>
    )
  }

  const fileChip = (tab: EditorTab) =>
    menu(
      tab.key,
      <div
        key={tab.key}
        data-view-id={tab.key}
        data-file-key={tab.key}
        title={tab.path}
        className={chipClass(tab.key, 'cursor-pointer pl-2.5 pr-1')}
        style={dragKey === tab.key ? { transform: `translateX(${dragOffset}px)` } : undefined}
        onPointerDown={(e) => {
          if (e.button === 1) {
            e.preventDefault()
            return
          }
          if (e.button !== 0) return
          suppressClick.current = false
          startDrag(e, tab.key)
        }}
        onAuxClick={(e) => {
          if (e.button !== 1) return
          e.preventDefault()
          e.stopPropagation()
          close(tab)
        }}
        onClick={() => activate(tab.key)}
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5 self-stretch">
          <FileIcon name={tab.name} kind="file" />
          <span className="truncate">{tab.name}</span>
          {tab.readOnly && <Eye className="size-3 shrink-0 opacity-70" />}
          {tab.dirty && <span className="size-2 shrink-0 rounded-full bg-current" />}
        </span>
        <button
          type="button"
          title="关闭"
          className="flex size-5 shrink-0 items-center justify-center rounded-sm opacity-60 hover:bg-foreground/10 hover:opacity-100"
          onClick={(e) => {
            e.stopPropagation()
            if (clickAllowed()) close(tab)
          }}
          onPointerDown={(e) => {
            e.stopPropagation()
            suppressClick.current = false
          }}
        >
          <X className="size-3.5" />
        </button>
      </div>
    )

  const sides = sideTerms.filter((term) => term.parentId === props.termId)
  const multi = sides.length > 0
  const chips = new Map<string, ReactNode>([
    [primaryTerm, termChip(primaryTerm, stripTitles[props.termId] ?? '终端', multi)],
    ...props.tabs.map((tab) => [tab.key, fileChip(tab)] as const),
    ...sides.map((term) => [termViewId(term.id), termChip(termViewId(term.id), stripTitles[term.id] ?? term.title, true)] as const)
  ])
  const right = new Set(pane?.secondary ?? [])
  const splitOpen = !!pane && pane.secondary.length > 0
  const fallback = [
    ...props.tabs.map((tab) => tab.key).filter((id) => !right.has(id)),
    ...sides.map((term) => termViewId(term.id)).filter((id) => !right.has(id)),
    ...(pane?.secondary ?? [])
  ]
  const ordered = (pane?.order?.length ? pane.order : fallback).filter((id) => chips.has(id))
  const listed = ordered.includes(primaryTerm)
    ? ordered
    : right.has(primaryTerm)
      ? [...ordered, primaryTerm]
      : [primaryTerm, ...ordered]
  const leftIds = listed.filter((id) => !right.has(id))
  const rightIds = listed.filter((id) => right.has(id))

  return (
    <>
    <div className="flex h-10 shrink-0 items-center gap-1 border-b bg-background px-2">
      {overflowing && (
        <button type="button" className={STRIP_BUTTON} disabled={!canLeft} title="向左" onClick={() => scrollStrip(-1)}>
          <ChevronLeft className="size-4" strokeWidth={2} />
        </button>
      )}
      <div ref={slotRef} className="flex min-w-0 flex-1 items-center gap-1">
        <div
          ref={stripRef}
          onScroll={measureStrip}
          onWheel={(e) => {
            const el = stripRef.current
            if (!el || !overflowing) return
            el.scrollLeft += e.deltaY + e.deltaX
          }}
          className={cn(
            'strip-scroll relative min-w-0',
            overflowing ? 'flex-1 overflow-x-auto' : 'w-max overflow-x-hidden'
          )}
        >
          <div className="flex w-max items-center gap-1">
            {leftIds.map((id) => (
              <Fragment key={id}>{chips.get(id)}</Fragment>
            ))}
            {!splitOpen && leftIds.length > 1 && (
              <span data-view-id={SPLIT_MARK} className="mx-1 h-4 w-px shrink-0 bg-border" />
            )}
            {splitOpen && <div data-view-id={SPLIT_MARK} className="mx-1 h-5 w-px shrink-0 bg-foreground/30" />}
            {rightIds.map((id) => (
              <Fragment key={id}>{chips.get(id)}</Fragment>
            ))}
          </div>
        </div>
        {!windowSplit && (
          <button type="button" data-strip-plus className={STRIP_BUTTON} title="新建终端" onClick={() => addSessionTerm(props.termId)}>
            <Plus className="size-4" strokeWidth={2} />
          </button>
        )}
      </div>
      {overflowing && (
        <button type="button" className={STRIP_BUTTON} disabled={!canRight} title="向右" onClick={() => scrollStrip(1)}>
          <ChevronRight className="size-4" strokeWidth={2} />
        </button>
      )}
      {activeTab && isImage(activeTab.name) && (
        <div ref={toolsRef} className="flex shrink-0">
          <ImageTools tabKey={activeTab.key} compact={compactTools} />
        </div>
      )}
      {activeTab && !isImage(activeTab.name) && (
        <button
          type="button"
          title="重新读取原文件"
          className={cn(TOOL_BUTTON, 'disabled:opacity-40')}
          disabled={refreshing}
          onClick={() => void reload(activeTab)}
        >
          <RefreshCw className={cn('size-4', refreshing && 'animate-spin')} />
          刷新
        </button>
      )}
      {activeTab && !isImage(activeTab.name) && !activeTab.readOnly && (
        <button
          type="button"
          title="保存到原文件"
          className={cn(TOOL_BUTTON, 'disabled:opacity-40')}
          disabled={saving || !unsaved(activeTab)}
          onClick={() => {
            const key = activeTab.key
            setSaving(true)
            void Promise.resolve(saveTextFile(key)).finally(() => setSaving(false))
          }}
        >
          <Save className="size-4" />
          保存
        </button>
      )}
      {activeTab && !isImage(activeTab.name) && (
        <button
          type="button"
          title={activeTab.readOnly ? '切换到编辑' : '切换到查看'}
          className={TOOL_BUTTON}
          onClick={() => setEditorReadOnly(activeTab.key, !activeTab.readOnly)}
        >
          {activeTab.readOnly ? <FilePenLine className="size-4" /> : <Eye className="size-4" />}
          {activeTab.readOnly ? '编辑' : '查看'}
        </button>
      )}
      {activeTab && !isImage(activeTab.name) && !(activeTab.readOnly && isMarkdown(activeTab.name)) && (
        <button
          type="button"
          title={wrap ? '长行不折行，横向滚动' : '长行按窗口宽度折行'}
          className={TOOL_BUTTON}
          onClick={toggleEditorWrap}
        >
          {wrap ? <ArrowRightToLine className="size-4" /> : <WrapText className="size-4" />}
          {wrap ? '取消换行' : '自动换行'}
        </button>
      )}
    </div>
    <Dialog open={pending !== null} onOpenChange={(open) => !open && !saving && setPending(null)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>文件尚未保存</DialogTitle>
          <DialogDescription>
            {pending?.name} 有未保存的修改。关闭后这些内容会丢失。
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" disabled={saving} onClick={() => setPending(null)}>
            取消
          </Button>
          <Button variant="destructive" disabled={saving} onClick={discard}>
            不保存
          </Button>
          <Button disabled={saving} onClick={() => void saveAndClose()}>
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog open={refreshPending !== null} onOpenChange={(open) => !open && !refreshing && setRefreshPending(null)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>重新读取文件？</DialogTitle>
          <DialogDescription>
            {refreshPending?.name} 有未保存的修改，刷新后这些内容会丢失。
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" disabled={refreshing} onClick={() => setRefreshPending(null)}>
            取消
          </Button>
          <Button
            variant="destructive"
            disabled={refreshing}
            onClick={() => {
              const tab = refreshPending
              setRefreshPending(null)
              if (tab) void reload(tab, true)
            }}
          >
            放弃修改并刷新
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    </>
  )
}
