import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { RightPanel } from './components/RightPanel'
import { TabBar } from './components/TabBar'
import { EditorTabBar } from './components/EditorTabBar'
import { SettingsPage } from './components/SettingsPage'
import { McpConfirmDialog } from './components/McpConfirmDialog'
import { NoticeToast } from './components/NoticeToast'
import { SftpInstallDialog } from './components/SftpInstallDialog'
import { TerminalView } from './components/TerminalView'
import { OpsPanel } from './components/OpsPanel'
import { RemoteEditor } from './components/RemoteEditor'
import { HostsPage } from './components/HostsPage'
import { ToolsPage } from './components/ToolsPage'
import { startPointerDrag } from './components/flip'
import { useAppStore, termIdFromView, type SessionSplit, type SplitDir, type SplitState } from './stores/useAppStore'
import { runCapture } from './terminal/captureView'
import { handleRecordRender, handleRecordSnapshot } from './terminal/recordView'
import { pasteClipboardImage } from './terminal/pasteImage'
import { setImageOpenHandler } from './terminal/imageHover'
import { ImageHoverPreview } from './components/ImageHoverPreview'
import { setAltVHandler, terminalPool } from './terminal/TerminalPool'

export default function App() {
  const loadSessions = useAppStore((s) => s.loadSessions)
  const loadLocalShells = useAppStore((s) => s.loadLocalShells)
  const loadAppearance = useAppStore((s) => s.loadAppearance)
  const loadMcp = useAppStore((s) => s.loadMcp)
  const onTermStatus = useAppStore((s) => s.onTermStatus)
  const onTermMeta = useAppStore((s) => s.onTermMeta)
  const onMcpState = useAppStore((s) => s.onMcpState)
  const onMcpOpenTab = useAppStore((s) => s.onMcpOpenTab)
  const onMcpCloseTab = useAppStore((s) => s.onMcpCloseTab)
  const onSessionsChanged = useAppStore((s) => s.onSessionsChanged)
  const tabs = useAppStore((s) => s.tabs)
  const activeTabId = useAppStore((s) => s.activeTabId)
  const editorKeyByTerm = useAppStore((s) => s.editorKeyByTerm)
  const editorTabs = useAppStore((s) => s.editorTabs)
  const sessionSplit = useAppStore((s) => s.sessionSplit)
  const sideTerms = useAppStore((s) => s.sideTerms)
  const stripDragTermId = useAppStore((s) => s.stripDragTermId)
  const focusPane = useAppStore((s) => s.focusPane)

  useEffect(() => window.api.capture.onRun((job) => void runCapture(job)), [])
  useEffect(() => window.api.record.onSnapshot((req) => handleRecordSnapshot(req)), [])
  useEffect(() => window.api.record.onRender((job) => handleRecordRender(job)), [])
  useEffect(() => window.api.sftp.onTransfer(useAppStore.getState().onSftpTransfer), [])
  useEffect(() => {
    const timer = window.setTimeout(() => void useAppStore.getState().checkUpdate(true), 2000)
    return () => window.clearTimeout(timer)
  }, [])

  // SSH 终端里的 Alt+V：剪贴板是图片就传到服务器并填入路径，否则原样发给服务器。
  // 本机终端不接手，里面的程序自己能读本机剪贴板
  useEffect(() => {
    setAltVHandler((termId) => {
      const state = useAppStore.getState()
      const side = state.sideTerms.find((item) => item.id === termId)
      const tab = state.tabs.find((item) => item.id === (side?.parentId ?? termId))
      if (tab?.kind !== 'ssh' || !tab.sessionId) return false
      void pasteClipboardImage(tab, termId)
      return true
    })
    return () => setAltVHandler(null)
  }, [])

  // 终端里 Ctrl+点击图片路径：用图片查看器打开，盖在这个终端所在的那一栏
  useEffect(() => {
    setImageOpenHandler((termId, path) => {
      const state = useAppStore.getState()
      const side = state.sideTerms.find((item) => item.id === termId)
      const parentId = side?.parentId ?? termId
      const tab = state.tabs.find((item) => item.id === parentId)
      if (!tab) return
      const pane = state.sessionSplit[parentId]
      if (pane) {
        const view = `term:${termId}`
        state.focusSessionSide(parentId, pane.secondary.includes(view) || pane.secondaryView === view ? 'secondary' : 'primary')
      }
      const remote = tab.kind === 'ssh' ? tab.sessionId : null
      if (!remote && path.startsWith('~')) return state.setNotice('本机路径请写完整')
      useAppStore.getState().openRemoteEditor(parentId, remote, {
        path,
        name: path.slice(path.replace(/\\/g, '/').lastIndexOf('/') + 1)
      })
    })
    return () => setImageOpenHandler(null)
  }, [])

  useEffect(() => {
    const open = () => {
      void window.api.app.takeDir().then((dir) => {
        if (dir) void useAppStore.getState().openAtDir(dir)
      })
    }
    const off = window.api.app.onOpenDir(open)
    open()
    return off
  }, [])

  useEffect(
    () =>
      window.api.mcp.onSplit((job) => {
        const result = useAppStore.getState().applyMcpSplit(job.kind, job.termId)
        window.api.mcp.splitReply({ id: job.id, error: result.error, termId: result.termId })
      }),
    []
  )

  useEffect(
    () =>
      window.api.term.onLines((job) => {
        const listed = terminalPool.bufferLines(job.termId, job.startLine, job.endLine)
        window.api.term.linesReply(
          listed
            ? { id: job.id, ...listed }
            : { id: job.id, error: '终端不在画面上' }
        )
      }),
    []
  )

  useEffect(
    () =>
      window.api.term.onMode((job) => {
        window.api.term.modeReply({
          id: job.id,
          applicationCursor: terminalPool.applicationCursor(job.termId)
        })
      }),
    []
  )

  useEffect(() => {
    const onFocus = () => {
      void loadSessions()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [loadSessions])

  useEffect(() => {
    void loadSessions()
    void loadLocalShells()
    loadAppearance()
    loadMcp()
    const offStatus = window.api.term.onStatus(onTermStatus)
    const offMeta = window.api.term.onMeta(onTermMeta)
    const offMcpState = window.api.mcp.onState(onMcpState)
    const offMcpOpen = window.api.mcp.onOpenTab(onMcpOpenTab)
    const offMcpClose = window.api.mcp.onCloseTab(onMcpCloseTab)
    const offSessions = window.api.sessions.onChanged(onSessionsChanged)
    return () => {
      offStatus()
      offMeta()
      offMcpState()
      offMcpOpen()
      offMcpClose()
      offSessions()
    }
  }, [
    loadSessions,
    loadLocalShells,
    loadAppearance,
    loadMcp,
    onTermStatus,
    onTermMeta,
    onMcpState,
    onMcpOpenTab,
    onMcpCloseTab,
    onSessionsChanged
  ])

  const activeTab = tabs.find((t) => t.id === activeTabId)
  const split = useAppStore((s) => s.split)
  const opsPanelTermIds = useAppStore((s) => s.opsPanelTermIds)
  const opsPanelWidth = useAppStore((s) => s.opsPanelWidth)
  const hostsOpen = useAppStore((s) => s.hostsOpen)
  const toolsOpen = useAppStore((s) => s.toolsOpen)
  const [holdTools, setHoldTools] = useState(false)
  if (toolsOpen && !holdTools) setHoldTools(true)
  const rightPanelTermIds = useAppStore((s) => s.rightPanelTermIds)
  const rightPanelOpen = !!activeTab && rightPanelTermIds.includes(activeTab.id)
  const settingsOpen = useAppStore((s) => s.settingsOpen)
  // 文件标签跟着终端页走，切到主机页、工具页、设置页时收起
  const onTerminalPage = !!activeTab && !hostsOpen && !toolsOpen && !settingsOpen
  const editing = useAppStore((s) => s.editing)
  const panelOpen = Boolean(editing || (rightPanelOpen && onTerminalPage))
  const gridRef = useRef<HTMLDivElement>(null)

  // a 是主栏（左 / 上），b 是辅栏（右 / 下）；不分屏时只有 a。每一栏有自己的文件标签和正在看的文件
  const panes = (
    [
      ['a', split ? split.primaryTab : activeTabId],
      ['b', split ? split.secondaryTab : null]
    ] as const
  ).flatMap(([area, termId]) => {
    if (!onTerminalPage || !termId) return []
    const files = editorTabs.filter((t) => t.termId === termId)
    const stored = sessionSplit[termId] ?? null
    const hasSides = sideTerms.some((t) => t.parentId === termId)
    // 右边空了但还有另开的终端时仍交给 SessionSplitPane：这样子标签条留着、两个终端也能正常切换
    const inner = stored && (stored.secondary.length > 0 || hasSides || stripDragTermId === termId) ? stored : null
    const file = inner ? null : (files.find((t) => t.key === editorKeyByTerm[termId]) ?? null)
    return [{ area, termId, files, file, inner }]
  })
  const bars = panes.filter((pane) => pane.files.length > 0 || pane.inner).map((pane) => pane.area)
  // 每个标签放进哪一栏：运维面板只在主栏出现。看文件或会话内分栏时，运维面板留在独立左栏 o，
  // 不被关掉也不挡住右侧内容；普通终端模式下运维面板自己包着主终端占满 a 栏。
  const opsAreas: Record<string, PaneArea> = {}
  const termAreas: Record<string, PaneArea> = {}
  for (const pane of panes) {
    const hasOps = pane.area === 'a' && opsPanelTermIds.includes(pane.termId)
    if (pane.file || pane.inner) {
      if (hasOps) opsAreas[pane.termId] = 'o'
      continue
    }
    if (hasOps) {
      opsAreas[pane.termId] = pane.area
    } else termAreas[pane.termId] = pane.area
  }
  const splitOpsWidth = split?.dir === 'right' && split.primaryTab && opsAreas[split.primaryTab] === 'a' ? opsPanelWidth : 0
  const innerOpsWidth = Object.values(opsAreas).includes('o') ? opsPanelWidth : 0

  return (
    <TooltipProvider>
      <div className="flex h-svh min-h-0 flex-col">
        <TabBar />
        <div className="flex min-h-0 flex-1">
          <div ref={gridRef} className="grid min-h-0 min-w-0 flex-1 overflow-hidden" style={paneGrid(split, bars, splitOpsWidth, innerOpsWidth)}>
            {panes.map((pane) =>
              pane.files.length > 0 || pane.inner ? (
                <div
                  key={`bar:${pane.termId}`}
                  className="min-w-0"
                  style={{ gridArea: `${pane.area}bar` }}
                  onPointerDownCapture={() => focusPane(pane.termId)}
                >
                  <EditorTabBar termId={pane.termId} tabs={pane.files} activeKey={pane.file?.key ?? null} />
                </div>
              ) : null
            )}
            <OpsPanels areas={opsAreas} />
            <TerminalViews
              areas={termAreas}
              parked={panes.flatMap((pane) => (pane.inner ? [pane.termId] : []))}
            />
            {split && onTerminalPage && <SplitDivider dir={split.dir} gridRef={gridRef} offset={splitOpsWidth || innerOpsWidth} />}
            {holdTools && (
              <div className={toolsOpen ? paneCell : 'hidden'} style={toolsOpen ? { gridArea: '1 / 1 / -1 / -1' } : undefined}>
                <ToolsPage visible={toolsOpen} />
              </div>
            )}
            {settingsOpen ? (
              <div className={paneCell} style={{ gridArea: '1 / 1 / -1 / -1' }}>
                <SettingsPage />
              </div>
            ) : !toolsOpen && (hostsOpen || !activeTab) ? (
              <div className={paneCell} style={{ gridArea: '1 / 1 / -1 / -1' }}>
                <HostsPage />
              </div>
            ) : null}
            {panes.map((pane) =>
              pane.inner ? (
                <div key={`split:${pane.termId}`} className={paneCell} style={{ gridArea: pane.area }}>
                  <SessionSplitPane parentId={pane.termId} pane={pane.inner} />
                </div>
              ) : pane.file ? (
                // 文件只盖住它所属的那一栏：面板/终端模式下点文件都能看，切走回落到之前的模式
                <div
                  key={`file:${pane.termId}`}
                  className={paneCell}
                  style={{ gridArea: pane.area }}
                  onPointerDownCapture={() => focusPane(pane.termId)}
                >
                  <RemoteEditor key={pane.file.key} tab={pane.file} />
                </div>
              ) : null
            )}
          </div>
          {/* 面板挤占布局不盖内容，宽度从 0 平滑展开到满宽。编辑表单任何页面都能弹；文件面板只属于终端页 */}
          <div
            className={cn(
              'flex min-h-0 shrink-0 flex-col overflow-hidden transition-[width] duration-200 ease-out',
              panelOpen ? 'w-[400px]' : 'pointer-events-none w-0'
            )}
          >
            <div className="flex min-h-0 w-[400px] flex-1 flex-col py-2 pr-2">
              <RightPanel open={panelOpen} />
            </div>
          </div>
        </div>
        <McpConfirmDialog />
        <SftpInstallDialog />
        <NoticeToast />
        <ImageHoverPreview />
      </div>
    </TooltipProvider>
  )
}

type PaneArea = 'a' | 'b' | 'o'

/** 一栏的格子：竖向排内容，宽高都允许缩到比内容小 */
const paneCell = 'flex min-h-0 min-w-0 flex-col'

/**
 * 内容区网格。两栏 a / b 中间夹分隔线 d；文件标签栏 abar / bbar 在对应那一栏上方。
 * 标签内分栏的运维信息 o 独立跨两行；没有文件标签栏的终端那一栏占满两行，不留空条。
 */
function splitTracks(ratio: number, offset: number): { a: string; b: string } {
  if (offset <= 0) return { a: `minmax(0, ${ratio}fr)`, b: `minmax(0, ${1 - ratio}fr)` }
  return {
    a: `minmax(0, calc(${ratio * 100}% + ${offset - ratio * (offset + 4)}px))`,
    b: `minmax(0, calc(${(1 - ratio) * 100}% - ${(1 - ratio) * (offset + 4)}px))`
  }
}

function paneGrid(split: SplitState | null, bars: PaneArea[], opsWidth = 0, innerOpsWidth = 0): CSSProperties {
  if (!split) {
    return {
      gridTemplateAreas: innerOpsWidth > 0 ? '"o abar" "o a"' : '"abar" "a"',
      gridTemplateRows: 'auto minmax(0, 1fr)',
      gridTemplateColumns: innerOpsWidth > 0 ? `${innerOpsWidth}px minmax(0, 1fr)` : 'minmax(0, 1fr)'
    }
  }
  const { a, b } = splitTracks(split.ratio, opsWidth)
  if (split.dir === 'down') {
    return innerOpsWidth > 0
      ? {
          gridTemplateAreas: '"o abar" "o a" "o d" "o bbar" "o b"',
          gridTemplateRows: `auto ${a} 4px auto ${b}`,
          gridTemplateColumns: `${innerOpsWidth}px minmax(0, 1fr)`
        }
      : {
          gridTemplateAreas: '"abar" "a" "d" "bbar" "b"',
          gridTemplateRows: `auto ${a} 4px auto ${b}`,
          gridTemplateColumns: 'minmax(0, 1fr)'
        }
  }
  const top = `${bars.includes('a') ? 'abar' : 'a'} d ${bars.includes('b') ? 'bbar' : 'b'}`
  if (innerOpsWidth > 0) {
    return {
      gridTemplateAreas: `"o ${top}" "o a d b"`,
      gridTemplateRows: 'auto minmax(0, 1fr)',
      gridTemplateColumns: `${innerOpsWidth}px ${a} 4px ${b}`
    }
  }
  return { gridTemplateAreas: `"${top}" "a d b"`, gridTemplateRows: 'auto minmax(0, 1fr)', gridTemplateColumns: `${a} 4px ${b}` }
}

/** 两栏中间的分隔线，按住拖动调整主栏占比。 */
function SplitDivider(props: {
  dir: SplitDir
  gridRef: RefObject<HTMLDivElement | null>
  onRatio?: (ratio: number) => void
  offset?: number
}) {
  const setSplitRatio = useAppStore((s) => s.setSplitRatio)
  const apply = props.onRatio ?? setSplitRatio
  const axis = props.dir === 'right' ? 'x' : 'y'
  return (
    <div
      className={cn('group flex items-center justify-center', axis === 'x' ? 'cursor-col-resize' : 'cursor-row-resize')}
      style={{ gridArea: 'd' }}
      onPointerDown={(event) => {
        const grid = props.gridRef.current
        if (!grid) return
        // 不让拖动时选中两边的文字
        event.preventDefault()
        startPointerDrag({
          event,
          axis,
          threshold: 0,
          onActivate: () => undefined,
          onMove: (position) => {
            const rect = grid.getBoundingClientRect()
            const offset = axis === 'x' ? (props.offset ?? 0) : 0
            apply(axis === 'x' ? (position - rect.left - offset) / (rect.width - offset) : (position - rect.top) / rect.height)
          },
          onEnd: () => undefined
        })
      }}
    >
      <div className={cn('bg-border transition-colors group-hover:bg-primary/60', axis === 'x' ? 'h-full w-px' : 'h-px w-full')} />
    </div>
  )
}

/** 打开了运维面板的标签。areas 里有的放进对应那一栏，其余藏起来但不卸载。 */
function OpsPanels(props: { areas: Record<string, PaneArea> }) {
  const tabs = useAppStore((s) => s.tabs)
  const openIds = useAppStore((s) => s.opsPanelTermIds)
  const focusPane = useAppStore((s) => s.focusPane)
  const openTabs = tabs.filter((tab) => openIds.includes(tab.id))
  return (
    <>
      {openTabs.map((tab) => {
        const area = props.areas[tab.id]
        return (
          <div
            key={tab.id}
            className={area ? paneCell : 'hidden'}
            style={area ? { gridArea: area } : undefined}
            onPointerDownCapture={() => focusPane(tab.id)}
          >
            <OpsPanel termId={tab.id} active={!!area} showTerminal={area !== 'o'} />
          </div>
        )
      })}
    </>
  )
}

/** 会话内部左主右辅。拖动中不收起，避免标签位置跟着变、再飞起来。松手后一侧没有内容才并成一栏。 */
function SessionSplitPane(props: { parentId: string; pane: SessionSplit }) {
  const editorTabs = useAppStore((s) => s.editorTabs)
  const focusSessionSide = useAppStore((s) => s.focusSessionSide)
  const setSessionSplitRatio = useAppStore((s) => s.setSessionSplitRatio)
  const gridRef = useRef<HTMLDivElement>(null)
  const dragging = useAppStore((s) => s.stripDragTermId === props.parentId)
  const fileOf = (id: string) => editorTabs.find((tab) => tab.key === id) ?? null
  const leftFile = fileOf(props.pane.primaryView)
  const rightFile = fileOf(props.pane.secondaryView)
  const leftTerm = termIdFromView(props.pane.primaryView)
  const rightTerm = termIdFromView(props.pane.secondaryView)
  const split = dragging || (!!(leftFile || leftTerm) && !!(rightFile || rightTerm))
  const { a: primary, b: secondary } = splitTracks(props.pane.ratio, 0)
  const style: CSSProperties =
    props.pane.dir === 'down'
      ? { gridTemplateAreas: '"p" "d" "s"', gridTemplateRows: `${primary} 4px ${secondary}`, gridTemplateColumns: 'minmax(0, 1fr)' }
      : { gridTemplateAreas: '"p d s"', gridTemplateColumns: `${primary} 4px ${secondary}`, gridTemplateRows: 'minmax(0, 1fr)' }
  const side = (which: 'primary' | 'secondary', file: typeof leftFile, termId: string | null, solo: boolean) => (
    <div
      className={cn(paneCell, solo && 'flex-1')}
      style={solo ? undefined : { gridArea: which === 'primary' ? 'p' : 's' }}
      onPointerDownCapture={() => focusSessionSide(props.parentId, which)}
    >
      {file ? (
        <RemoteEditor key={file.key} tab={file} />
      ) : termId ? (
        <TerminalView termId={termId} active={solo || props.pane.focus === which} />
      ) : null}
    </div>
  )
  if (!split) {
    const useRight = !(leftFile || leftTerm) && !!(rightFile || rightTerm)
    return side(useRight ? 'secondary' : 'primary', useRight ? rightFile : leftFile, useRight ? rightTerm : leftTerm, true)
  }
  return (
    <div ref={gridRef} className="grid min-h-0 min-w-0 flex-1" style={style}>
      {side('primary', leftFile, leftTerm, false)}
      <SplitDivider
        dir={props.pane.dir}
        gridRef={gridRef}
        onRatio={(ratio) => setSessionSplitRatio(props.parentId, ratio)}
      />
      {side('secondary', rightFile, rightTerm, false)}
    </div>
  )
}

/** 终端视图。看过的标签保持挂载，切回来不重挂；areas 决定谁显示在哪一栏。 */
function TerminalViews(props: { areas: Record<string, PaneArea>; parked?: string[] }) {
  const tabs = useAppStore((s) => s.tabs)
  const focusPane = useAppStore((s) => s.focusPane)
  const [visited, setVisited] = useState<string[]>([])
  const shownKey = Object.keys(props.areas).join()
  useEffect(() => {
    const shown = Object.keys(props.areas)
    setVisited((ids) => (shown.every((id) => ids.includes(id)) ? ids : [...ids, ...shown.filter((id) => !ids.includes(id))]))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownKey])
  const parked = new Set(props.parked ?? [])
  const visible = tabs.filter((tab) => !parked.has(tab.id) && (visited.includes(tab.id) || props.areas[tab.id]))
  return (
    <>
      {visible.map((tab) => {
        const area = props.areas[tab.id]
        return (
          <div
            key={tab.id}
            className={area ? paneCell : 'hidden'}
            style={area ? { gridArea: area } : undefined}
            onPointerDownCapture={() => focusPane(tab.id)}
          >
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <TerminalView termId={tab.id} active={!!area} />
            </div>
          </div>
        )
      })}
    </>
  )
}
