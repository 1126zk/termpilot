import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import {
  Bot,
  Copy,
  FolderX,
  LayoutGrid,
  Pencil,
  Plus,
  Search,
  Trash2
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { useAppStore } from '../stores/useAppStore'
import { cn } from '@/lib/utils'
import { agentOnboardPrompt, copyAgentPrompt } from '../agentPrompt'
import { hostKeyOf } from '../../../shared/host-key'
import { OsIcon, osIconProps } from './OsIcon'
import { useMenuAction } from './PanelDialog'
import {
  capturePoints,
  capturePositions,
  dropIndex,
  gridNeighborSwap,
  moveTo,
  startPointerDrag,
  useFlipMove,
  useFlipSlide,
  type FlipPoint
} from './flip'
import type { SessionConfig, SessionInput } from '../../../shared/types'

const DEFAULT_GROUP_LABEL = '默认组'
const DEFAULT_GROUP_DRAG_ID = '__default__'
const dragIdOf = (key: string) => key || DEFAULT_GROUP_DRAG_ID
const keyOfDragId = (id: string) => (id === DEFAULT_GROUP_DRAG_ID ? '' : id)

interface HostSection {
  key: string
  label: string
  sessions: SessionConfig[]
}

function groupPatch(session: SessionConfig, group: string): SessionInput {
  return {
    name: session.name,
    group: group.trim(),
    host: session.host,
    port: session.port,
    username: session.username,
    remark: session.remark
  }
}

function mergeSectionOrder(saved: string[], sessions: SessionConfig[]): string[] {
  const order: string[] = []
  let hasDefault = false
  for (const raw of saved) {
    const g = raw.trim()
    if (g === DEFAULT_GROUP_LABEL) continue
    if (g === '') {
      if (!hasDefault) {
        order.push('')
        hasDefault = true
      }
    } else if (!order.includes(g)) {
      order.push(g)
    }
  }
  for (const s of sessions) {
    const g = s.group.trim()
    if (g && g !== DEFAULT_GROUP_LABEL && !order.includes(g)) {
      const defIdx = order.indexOf('')
      if (defIdx >= 0) order.splice(defIdx, 0, g)
      else order.push(g)
    }
  }
  if (!hasDefault) order.push('')
  return order
}

function buildSections(
  sessions: SessionConfig[],
  sectionOrder: string[],
  opts: { keepEmptyNamed: boolean; showEmptyDefault: boolean }
): HostSection[] {
  const byKey = new Map<string, SessionConfig[]>()
  for (const key of sectionOrder) byKey.set(key, [])
  for (const s of sessions) {
    const raw = s.group.trim()
    const key = raw === DEFAULT_GROUP_LABEL ? '' : raw
    const list = byKey.get(key)
    if (list) list.push(s)
    else byKey.set(key, [s])
  }
  const sections: HostSection[] = []
  for (const [key, list] of byKey) {
    if (key === '') {
      if (list.length > 0 || opts.showEmptyDefault) {
        sections.push({ key: '', label: DEFAULT_GROUP_LABEL, sessions: list })
      }
    } else if (opts.keepEmptyNamed || list.length > 0) {
      sections.push({ key, label: key, sessions: list })
    }
  }
  return sections
}

type GroupDialogState =
  | null
  | { mode: 'create' }
  | { mode: 'rename'; group: string }

/** 主机页：没有终端标签时的主页。卡片网格列出全部连接，点开即连。 */
export function HostsPage() {
  const sessions = useAppStore((s) => s.sessions)
  const hostGroups = useAppStore((s) => s.hostGroups)
  const setHostGroups = useAppStore((s) => s.setHostGroups)
  const hostNotes = useAppStore((s) => s.hostNotes)
  const search = useAppStore((s) => s.search)
  const setSearch = useAppStore((s) => s.setSearch)
  const setEditing = useAppStore((s) => s.setEditing)
  const reorderSessions = useAppStore((s) => s.reorderSessions)
  const moveSessionLocal = useAppStore((s) => s.moveSessionLocal)
  const saveSessionOrder = useAppStore((s) => s.saveSessionOrder)
  const loadSessions = useAppStore((s) => s.loadSessions)
  const setNotice = useAppStore((s) => s.setNotice)
  const menuAction = useMenuAction()

  const [groupDialog, setGroupDialog] = useState<GroupDialogState>(null)
  const [groupInput, setGroupInput] = useState('')

  const kw = search.trim().toLowerCase()
  const filtered = kw
    ? sessions.filter(
        (s) =>
          s.name.toLowerCase().includes(kw) ||
          s.group.toLowerCase().includes(kw) ||
          s.host.toLowerCase().includes(kw) ||
          (s.remark ?? '').toLowerCase().includes(kw) ||
          (hostNotes[hostKeyOf(s.host)] ?? '').toLowerCase().includes(kw)
      )
    : sessions

  const sectionOrder = useMemo(() => mergeSectionOrder(hostGroups, sessions), [hostGroups, sessions])
  const groupNames = useMemo(() => sectionOrder.filter((key) => key !== ''), [sectionOrder])
  const hasGroups = groupNames.length > 0

  // 把数据库里已有但本地列表还没记下的分组同步进来，避免把组里最后一台主机拖走时分组瞬间消失
  useEffect(() => {
    if (hasGroups && groupNames.some((name) => !hostGroups.includes(name))) {
      setHostGroups(sectionOrder)
    }
  }, [hasGroups, groupNames, hostGroups, sectionOrder, setHostGroups])

  // 整个主机页共用一套长按拖拽：既支持组内排序，也支持拖到任意分组（含空分组与默认组）
  const scrollRef = useRef<HTMLDivElement>(null)
  const boardRef = useRef<HTMLDivElement>(null)
  const [dragId, setDragId] = useState<string | null>(null)
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 })
  const suppressClick = useRef(false)
  const prev = useRef(new Map<string, FlipPoint>())
  const grab = useRef({ x: 0, y: 0 })
  const pointer = useRef({ x: 0, y: 0 })
  const originGroup = useRef('')
  const currentGroup = useRef('')

  const allSections = useMemo(
    () => buildSections(sessions, sectionOrder, { keepEmptyNamed: true, showEmptyDefault: dragId !== null && hasGroups }),
    [sessions, sectionOrder, dragId, hasGroups]
  )
  const visibleSections = useMemo(
    () =>
      kw
        ? buildSections(filtered, sectionOrder, { keepEmptyNamed: false, showEmptyDefault: false })
        : allSections,
    [kw, filtered, sectionOrder, allSections]
  )

  const sectionsRef = useRef(allSections)
  sectionsRef.current = allSections

  // 分组竖向拖拽排序（含默认组，所有分组都可自由调序）
  const [dragGroup, setDragGroup] = useState<string | null>(null)
  const [dragGroupOffset, setDragGroupOffset] = useState(0)
  const prevGroupY = useRef(new Map<string, number>())
  const groupGrabY = useRef(0)
  const groupPointerY = useRef(0)
  const groupDragHeight = useRef(0)

  const createGroup = (raw: string) => {
    const name = raw.trim()
    if (!name || name === DEFAULT_GROUP_LABEL) return
    if (groupNames.includes(name)) return
    if (!hasGroups) {
      setHostGroups([name, ''])
      return
    }
    const next = [...sectionOrder]
    const defIdx = next.indexOf('')
    if (defIdx >= 0) next.splice(defIdx, 0, name)
    else next.push(name)
    setHostGroups(next)
  }

  const renameGroup = async (oldName: string, nextRaw: string) => {
    const next = nextRaw.trim()
    if (!next || next === DEFAULT_GROUP_LABEL || next === oldName) return
    const nextOrder = sectionOrder.map((g) => (g === oldName ? next : g))
    const targets = sessions.filter((s) => s.group.trim() === oldName)
    try {
      if (targets.length > 0) {
        await Promise.all(targets.map((s) => window.api.sessions.update(s.id, groupPatch(s, next))))
        await loadSessions()
      }
      setHostGroups(nextOrder)
    } catch {
      setNotice('重命名分组失败')
    }
  }

  const dissolveGroup = async (groupName: string) => {
    const nextOrder = sectionOrder.filter((g) => g !== groupName)
    const targets = sessions.filter((s) => s.group.trim() === groupName)
    try {
      if (targets.length > 0) {
        await Promise.all(targets.map((s) => window.api.sessions.update(s.id, groupPatch(s, ''))))
        await loadSessions()
      }
      setHostGroups(nextOrder.some((g) => g !== '') ? nextOrder : [])
    } catch {
      setNotice('解除分组失败')
    }
  }

  const follow = (id: string) => {
    const board = boardRef.current
    const el = board?.querySelector<HTMLElement>(`[data-host-id="${id}"]`)
    if (!board || !el) return
    const boardRect = board.getBoundingClientRect()
    let x = pointer.current.x - boardRect.left - grab.current.x - el.offsetLeft
    let y = pointer.current.y - boardRect.top - grab.current.y - el.offsetTop
    const minX = -el.offsetLeft
    const maxX = Math.max(0, board.clientWidth - el.offsetWidth) - el.offsetLeft
    const minY = -20 - el.offsetTop
    const maxY = Math.max(0, board.scrollHeight - el.offsetHeight + 20) - el.offsetTop
    x = Math.min(maxX, Math.max(minX, x))
    y = Math.min(maxY, Math.max(minY, y))
    setDragOffset((cur) => (cur.x === x && cur.y === y ? cur : { x, y }))
  }

  const pickInsertIndex = (board: HTMLElement, targetIds: string[], clientX: number, clientY: number): number => {
    if (targetIds.length === 0) return 0
    let bestIndex = targetIds.length
    let bestDist = Infinity
    let lastRect: DOMRect | null = null
    for (let i = 0; i < targetIds.length; i++) {
      const el = board.querySelector<HTMLElement>(`[data-host-id="${targetIds[i]}"]`)
      if (!el) continue
      const rect = el.getBoundingClientRect()
      lastRect = rect
      const cx = rect.left + rect.width / 2
      const cy = rect.top + rect.height / 2
      const dist = Math.hypot(clientX - cx, clientY - cy)
      if (dist < bestDist) {
        bestDist = dist
        bestIndex = i
      }
    }
    if (lastRect && clientY >= lastRect.top && clientX > lastRect.right) {
      return targetIds.length
    }
    return bestIndex
  }

  const followGroup = (dragKey: string) => {
    const board = boardRef.current
    const el = board?.querySelector<HTMLElement>(`[data-group-drag="${CSS.escape(dragKey)}"]`)
    if (!board || !el) return
    const boardRect = board.getBoundingClientRect()
    let visualTop = groupPointerY.current - boardRect.top - groupGrabY.current
    const items = [...board.querySelectorAll<HTMLElement>('[data-group-drag]')]
    if (items.length > 0) {
      const minTop = items[0].offsetTop
      const last = items[items.length - 1]
      const maxTop = last.offsetTop + last.offsetHeight - el.offsetHeight
      visualTop = Math.min(maxTop, Math.max(minTop, visualTop))
    }
    const offset = visualTop - el.offsetTop
    setDragGroupOffset((cur) => (cur === offset ? cur : offset))
  }

  const sectionOrderKey = allSections.map((sec) => dragIdOf(sec.key)).join('\0')
  useFlipSlide(dragGroup !== null, boardRef, 'data-group-drag', 'y', dragGroup, prevGroupY, [
    sectionOrderKey,
    dragGroup
  ])
  useLayoutEffect(() => {
    if (dragGroup) followGroup(dragGroup)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sectionOrderKey, dragGroup])

  const startGroupDrag = (event: ReactPointerEvent, sectionKey: string) => {
    if (kw || sectionsRef.current.length < 2 || event.button !== 0) return
    if ((event.target as HTMLElement).closest('[data-host-id]')) return
    const dragKey = dragIdOf(sectionKey)
    startPointerDrag({
      event,
      axis: 'y',
      threshold: 6,
      onActivate: () => {
        const board = boardRef.current
        const el = board?.querySelector<HTMLElement>(`[data-group-drag="${CSS.escape(dragKey)}"]`)
        if (!board || !el) return
        groupPointerY.current = event.clientY
        groupGrabY.current = event.clientY - el.getBoundingClientRect().top
        groupDragHeight.current = el.offsetHeight
        setDragGroup(dragKey)
        setDragGroupOffset(0)
      },
      onMove: (y) => {
        groupPointerY.current = y
        const board = boardRef.current
        if (board) {
          const boardRect = board.getBoundingClientRect()
          const startY = y - boardRect.top - groupGrabY.current
          const endY = startY + groupDragHeight.current
          const ordered = sectionsRef.current.map((sec) => dragIdOf(sec.key))
          const insert = dropIndex(board, 'data-group-drag', 'y', startY, endY, dragKey, ordered)
          const moved = moveTo(ordered, dragKey, insert)
          if (moved) {
            const nextKeys = moved.map(keyOfDragId)
            capturePositions(board, 'data-group-drag', 'y', prevGroupY.current)
            setHostGroups(nextKeys)
            const reordered = buildSections(useAppStore.getState().sessions, nextKeys, {
              keepEmptyNamed: true,
              showEmptyDefault: false
            }).flatMap((sec) => sec.sessions.map((item) => item.id))
            reorderSessions(reordered)
          }
        }
        followGroup(dragKey)
      },
      onEnd: () => {
        prevGroupY.current.clear()
        setDragGroup(null)
        setDragGroupOffset(0)
        void saveSessionOrder()
      }
    })
  }

  useFlipMove(dragId !== null, boardRef, 'data-host-id', dragId, prev, [sessions, dragId])
  useLayoutEffect(() => {
    if (dragId) follow(dragId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, dragId])

  // 拖拽接近滚动容器上下边缘时自动平滑滚动，方便长列表跨组拖放或调整分组顺序
  useEffect(() => {
    if (!dragId && !dragGroup) return
    let raf = 0
    const tick = () => {
      const box = scrollRef.current
      if (box) {
        const rect = box.getBoundingClientRect()
        const py = dragId ? pointer.current.y : groupPointerY.current
        const edge = 56
        let delta = 0
        if (py < rect.top + edge) {
          delta = -Math.ceil(((rect.top + edge - py) / edge) * 14)
        } else if (py > rect.bottom - edge) {
          delta = Math.ceil(((py - (rect.bottom - edge)) / edge) * 14)
        }
        if (delta !== 0) {
          const before = box.scrollTop
          box.scrollTop += delta
          if (box.scrollTop !== before) {
            if (dragId) follow(dragId)
            else if (dragGroup) followGroup(dragGroup)
          }
        }
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dragId, dragGroup])

  const startDrag = (event: ReactPointerEvent, session: SessionConfig) => {
    if (kw || event.button !== 0) return
    event.preventDefault()
    const id = session.id
    pointer.current = { x: event.clientX, y: event.clientY }
    const originX = event.clientX
    const originY = event.clientY
    let active = false
    const endListen = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
    const activate = () => {
      const board = boardRef.current
      const el = board?.querySelector<HTMLElement>(`[data-host-id="${id}"]`)
      if (!board || !el) return false
      active = true
      const rect = el.getBoundingClientRect()
      grab.current = { x: originX - rect.left, y: originY - rect.top }
      const startGroup = session.group.trim() === DEFAULT_GROUP_LABEL ? '' : session.group.trim()
      originGroup.current = startGroup
      currentGroup.current = startGroup
      setDragId(id)
      setDragOffset({ x: 0, y: 0 })
      return true
    }
    const onMove = (ev: PointerEvent) => {
      pointer.current = { x: ev.clientX, y: ev.clientY }
      if (!active) {
        if (Math.hypot(ev.clientX - originX, ev.clientY - originY) < 6) return
        if (!activate()) {
          endListen()
          return
        }
      }
      const board = boardRef.current
      if (!board) return

      // 检查指针是否落入另一个分组区
      let targetGroup = currentGroup.current
      if (hasGroups) {
        for (const secEl of board.querySelectorAll<HTMLElement>('[data-group-section]')) {
          const rect = secEl.getBoundingClientRect()
          if (ev.clientY >= rect.top && ev.clientY <= rect.bottom) {
            targetGroup = secEl.getAttribute('data-group-section') ?? ''
            break
          }
        }
      }

      if (targetGroup !== currentGroup.current) {
        const sections = sectionsRef.current
        const targetSec = sections.find((sec) => sec.key === targetGroup)
        const targetIds = (targetSec?.sessions ?? []).map((item) => item.id).filter((item) => item !== id)
        const insertAt = pickInsertIndex(board, targetIds, ev.clientX, ev.clientY)
        const nextTargetIds = [...targetIds.slice(0, insertAt), id, ...targetIds.slice(insertAt)]
        const fullIds = sections.flatMap((sec) => {
          if (sec.key === targetGroup) return nextTargetIds
          return sec.sessions.map((item) => item.id).filter((item) => item !== id)
        })
        capturePoints(board, 'data-host-id', prev.current)
        currentGroup.current = targetGroup
        moveSessionLocal(id, targetGroup, fullIds)
      } else {
        const el = board.querySelector<HTMLElement>(`[data-host-id="${id}"]`)
        const sections = sectionsRef.current
        const sec = hasGroups
          ? sections.find((item) => item.key === currentGroup.current)
          : { key: '', label: '', sessions: useAppStore.getState().sessions }
        const secIds = sec ? sec.sessions.map((item) => item.id) : []
        if (el && secIds.length > 1) {
          const boardRect = board.getBoundingClientRect()
          const visLeft = pointer.current.x - boardRect.left - grab.current.x
          const visTop = pointer.current.y - boardRect.top - grab.current.y
          const swapped = gridNeighborSwap(
            board,
            'data-host-id',
            visLeft,
            visTop,
            el.offsetWidth,
            el.offsetHeight,
            id,
            secIds
          )
          if (swapped) {
            capturePoints(board, 'data-host-id', prev.current)
            if (hasGroups) {
              const fullIds = sections.flatMap((item) =>
                item.key === currentGroup.current ? swapped : item.sessions.map((s) => s.id)
              )
              reorderSessions(fullIds)
            } else {
              reorderSessions(swapped)
            }
          }
        }
      }
      follow(id)
    }
    const onUp = () => {
      endListen()
      if (!active) return
      suppressClick.current = true
      prev.current.clear()
      const finalGroup = currentGroup.current
      const changedGroup = finalGroup !== originGroup.current
      setDragId(null)
      setDragOffset({ x: 0, y: 0 })
      void (async () => {
        if (changedGroup) {
          const current = useAppStore.getState().sessions.find((item) => item.id === id)
          if (current) {
            await window.api.sessions.update(current.id, groupPatch(current, finalGroup)).catch(() => {
              setNotice('修改分组失败')
            })
          }
        }
        await saveSessionOrder()
        if (changedGroup) await loadSessions()
      })()
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  const openCreateGroupDialog = () => {
    setGroupInput('')
    setGroupDialog({ mode: 'create' })
  }

  const openRenameDialog = (group: string) => {
    menuAction.openFromMenu(() => {
      setGroupInput(group)
      setGroupDialog({ mode: 'rename', group })
    })
  }

  const submitGroupDialog = () => {
    const value = groupInput.trim()
    const current = groupDialog
    if (!current || !value || value === DEFAULT_GROUP_LABEL) return
    setGroupDialog(null)
    if (current.mode === 'create') {
      createGroup(value)
    } else {
      void renameGroup(current.group, value)
    }
  }

  const renderCard = (session: SessionConfig) => (
    <HostCard
      key={session.id}
      session={session}
      draggable={!kw}
      dragging={dragId === session.id}
      offset={dragId === session.id ? dragOffset : { x: 0, y: 0 }}
      suppressClick={suppressClick}
      onPointerDown={(event) => startDrag(event, session)}
    />
  )

  return (
    <div ref={scrollRef} className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="@container flex w-full flex-col gap-3 py-5 pr-6 pl-25">
        <div className="flex items-center gap-1.5">
          <label className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-lg bg-muted px-3 text-muted-foreground">
            <Search className="size-4 shrink-0" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索主机"
              className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
            />
          </label>
          <button
            type="button"
            title="新建分组"
            className="flex size-9 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            onClick={openCreateGroupDialog}
          >
            <LayoutGrid className="size-[18px]" strokeWidth={1.9} />
          </button>
          <button
            type="button"
            title="新建主机"
            className="flex size-9 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            onClick={() => setEditing({ action: 'create' })}
          >
            <Plus className="size-5" strokeWidth={2} />
          </button>
        </div>

        {!hasGroups ? (
          <>
            <p className="text-sm text-muted-foreground">主机</p>
            {filtered.length === 0 ? (
              <p className="py-10 text-center text-xs text-muted-foreground">
                {kw ? '没有匹配的主机' : '还没有主机，点上面的 + 新建'}
              </p>
            ) : (
              <div
                ref={boardRef}
                className="relative grid w-full grid-cols-1 gap-2.5 @[440px]:grid-cols-2 @[660px]:grid-cols-3 @[880px]:grid-cols-4 @[1100px]:grid-cols-5"
              >
                {filtered.map(renderCard)}
              </div>
            )}
          </>
        ) : visibleSections.length === 0 ? (
          <p className="py-10 text-center text-xs text-muted-foreground">没有匹配的主机</p>
        ) : (
          <div ref={boardRef} className="relative flex flex-col gap-5">
            {visibleSections.map((section) => {
              const isNamed = section.key !== ''
              const dragKey = dragIdOf(section.key)
              const isDraggingGroup = dragGroup === dragKey
              const canDragGroup = !kw && visibleSections.length > 1
              const box = (
                <div
                  key={dragKey}
                  data-group-section={section.key}
                  data-group-drag={dragKey}
                  className={cn(
                    'flex w-full cursor-default flex-col gap-3 rounded-xl border border-border p-3.5 transition-colors',
                    isDraggingGroup && 'relative z-20 cursor-pointer shadow-lg ring-1 ring-foreground/30'
                  )}
                  style={isDraggingGroup ? { transform: `translateY(${dragGroupOffset}px)` } : undefined}
                >
                  <p
                    className={cn(
                      'w-fit select-none text-sm text-muted-foreground transition-colors',
                      canDragGroup && 'cursor-pointer hover:text-foreground'
                    )}
                    onPointerDown={canDragGroup ? (e) => startGroupDrag(e, section.key) : undefined}
                  >
                    {section.label}
                  </p>
                  {section.sessions.length > 0 ? (
                    <div className="grid grid-cols-1 gap-2.5 @[468px]:grid-cols-2 @[688px]:grid-cols-3 @[908px]:grid-cols-4 @[1128px]:grid-cols-5">
                      {section.sessions.map(renderCard)}
                    </div>
                  ) : (
                    <div className="h-[68px]" />
                  )}
                </div>
              )
              if (!isNamed) return box
              return (
                <ContextMenu key={dragKey}>
                  <ContextMenuTrigger asChild>{box}</ContextMenuTrigger>
                  <ContextMenuContent onCloseAutoFocus={menuAction.keepFocusOnClose}>
                    <ContextMenuItem onClick={() => openRenameDialog(section.key)}>
                      <Pencil />
                      重命名分组
                    </ContextMenuItem>
                    <ContextMenuSeparator />
                    <ContextMenuItem onClick={() => void dissolveGroup(section.key)}>
                      <FolderX />
                      解除分组
                    </ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
              )
            })}
          </div>
        )}
      </div>

      <Dialog open={groupDialog !== null} onOpenChange={(open) => !open && setGroupDialog(null)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{groupDialog?.mode === 'rename' ? '重命名分组' : '新建分组'}</DialogTitle>
          </DialogHeader>
          <Input
            autoFocus
            placeholder="分组名称"
            value={groupInput}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setGroupInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                submitGroupDialog()
              }
            }}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setGroupDialog(null)}>
              取消
            </Button>
            <Button disabled={!groupInput.trim() || groupInput.trim() === DEFAULT_GROUP_LABEL} onClick={submitGroupDialog}>
              确定
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function HostCard(props: {
  session: SessionConfig
  draggable: boolean
  dragging: boolean
  offset: { x: number; y: number }
  suppressClick: { current: boolean }
  onPointerDown: (event: ReactPointerEvent) => void
}) {
  const session = props.session
  const openSessionTab = useAppStore((s) => s.openSessionTab)
  const editing = useAppStore((s) => s.editing)
  const setEditing = useAppStore((s) => s.setEditing)
  const deleteSession = useAppStore((s) => s.deleteSession)
  const loadSessions = useAppStore((s) => s.loadSessions)
  const setNotice = useAppStore((s) => s.setNotice)
  const clickTimer = useRef<number>(0)

  // 单击 = 主机信息面板滑出/滑回；双击 = 新开一扇终端（每次都新开）
  const open = () => {
    if (eaten()) return
    window.clearTimeout(clickTimer.current)
    clickTimer.current = window.setTimeout(() => {
      if (editing?.action === 'edit' && editing.session.id === session.id) setEditing(null)
      else setEditing({ action: 'edit', session })
    }, 250)
  }

  const eaten = () => {
    if (!props.suppressClick.current) return false
    window.setTimeout(() => {
      props.suppressClick.current = false
    }, 0)
    return true
  }

  const openFresh = () => {
    if (eaten()) return
    window.clearTimeout(clickTimer.current)
    openSessionTab(session, true)
  }

  const duplicate = async () => {
    const created = await window.api.sessions.duplicate(session.id).catch(() => null)
    if (!created) {
      setNotice('复制失败')
      return
    }
    await loadSessions()
    setEditing({ action: 'edit', session: created })
    setNotice('已复制，改用户名即可')
  }

  return (
    <div className="min-w-0" data-host-id={session.id}>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            role="button"
            className={cn(
              'group flex w-full min-w-0 cursor-default items-center gap-3 rounded-lg bg-muted-foreground/10 px-4 py-3.5 text-left transition-colors hover:bg-muted-foreground/15',
              props.dragging && 'relative z-10 cursor-pointer shadow-lg ring-1 ring-foreground/30',
              editing?.action === 'edit' && editing.session.id === session.id && 'ring-2 ring-primary/50'
            )}
            style={props.dragging ? { transform: `translate(${props.offset.x}px, ${props.offset.y}px)` } : undefined}
            onClick={open}
            onDoubleClick={openFresh}
          >
            <span
              className={cn(
                'flex size-11 shrink-0 items-center justify-center rounded-lg bg-muted-foreground/15 text-muted-foreground [&_svg]:size-5',
                props.draggable && 'cursor-pointer'
              )}
              onPointerDown={props.draggable ? props.onPointerDown : undefined}
            >
              <OsIcon {...osIconProps(session.os)} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[14px] font-semibold text-muted-foreground">{session.name}</span>
              <span className="block truncate text-xs text-muted-foreground">ssh, {session.username}</span>
            </span>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onClick={() => void duplicate()}>
            <Copy />
            复制主机
          </ContextMenuItem>
          <ContextMenuItem onClick={() => void copyAgentPrompt(agentOnboardPrompt(), setNotice)}>
            <Bot />
            复制 Agent 提示词
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onClick={() => deleteSession(session.id)}>
            <Trash2 />
            删除
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </div>
  )
}
