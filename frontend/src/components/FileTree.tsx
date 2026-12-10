import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowUp, Download, Eye, EyeOff, FileArchive, FilePenLine, FolderPlus, FolderSync, FolderUp, Home, Pencil, RefreshCw, Trash2, Upload, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import { useAppStore } from '../stores/useAppStore'
import { FileIcon } from './FileIcon'
import { isImage } from './RemoteEditor'
import { TREE_PATH_MIME } from '../terminal/dropPath'
import { beginTreeMove, finishTreeMove, noteTreeMoveDrop, treeMoveActive } from '../treeMove'
import { PanelConfirm, PanelDialog, useMenuAction } from './PanelDialog'
import { focusedTermId } from './SnippetsPanel'
import { DROP_TARGET_STYLE, dropDirAt, registerDropTree } from '../fileDrop'
import type { RemoteFile, RemoveProgressEvent, Tab } from '../../../shared/types'
import { MAX_EDIT_BYTES } from '../../../shared/file-listing'

type DirListing = { entries: RemoteFile[]; error?: string }

type FsBackend = {
  list: (dir: string) => Promise<{ path: string; entries: RemoteFile[] }>
  mkdir: (dir: string, name: string) => Promise<void>
  remove: (path: string, kind: RemoteFile['kind']) => Promise<void>
  rename: (from: string, to: string) => Promise<void>
  upload: (dir: string) => Promise<number>
  uploadDir: (dir: string) => Promise<number>
  uploadPaths: (dir: string, paths: string[]) => Promise<number>
  download: (file: RemoteFile) => Promise<boolean>
  downloadDir: (file: RemoteFile) => Promise<boolean>
  downloadMany: (files: RemoteFile[]) => Promise<boolean>
  archive: (dir: string) => Promise<void>
}

/**
 * 一个终端标签一棵文件树：组件收 tab prop，RightPanel 按标签各挂一个实例，
 * 切标签只是显隐，状态（当前目录、展开、选中）互不干扰。
 * SSH 窗口显示服务器文件，本地终端显示本机文件。
 * 当前看得到的树每 3 秒静默重读已展开的目录；自己在树上操作时会让开。
 * 条目特别多的目录不参与这轮重读。列表只挂视口里的行。
 */
export function FileTree(props: {
  tab: Tab | null
  active?: boolean
  detached?: boolean
  /** 互传页切走后树还挂着。再次露出时后台刷新，不把已有列表清成「正在连接」。 */
  shown?: boolean
  onForeignDrop?: (from: { path: string; paths?: string[]; tree: string }, dir: string) => void
}) {
  const tab = props.tab
  const local = tab?.kind === 'local'
  const sessionId = local ? null : tab?.sessionId ?? null
  const backendKey = local ? 'local' : sessionId

  const [root, setRoot] = useState('.')
  const [entries, setEntries] = useState<RemoteFile[]>([])
  const [cache, setCache] = useState<Record<string, DirListing>>({})
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [loading, setLoading] = useState<Record<string, boolean>>({})
  const [selected, setSelected] = useState<string[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [making, setMaking] = useState(false)
  const [mkdirTarget, setMkdirTarget] = useState<string | null>(null)
  const [folderError, setFolderError] = useState('')
  const [draft, setDraft] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<RemoteFile | null>(null)
  // 右键选了重命名/新建文件夹后，菜单关闭时阻止 Radix 把焦点还给列表项，否则弹层的输入框会被顶得失焦
  const panelMenu = useMenuAction()
  const [renameError, setRenameError] = useState('')
  const [removing, setRemoving] = useState<RemoteFile[]>([])
  const [removeError, setRemoveError] = useState('')
  const [removeBusy, setRemoveBusy] = useState(false)
  const [removeProgress, setRemoveProgress] = useState<RemoveProgressEvent | null>(null)
  const [removeBatchDone, setRemoveBatchDone] = useState(0)
  const [removeBatchTotal, setRemoveBatchTotal] = useState(0)
  const removingPathRef = useRef<string | null>(null)
  const removeInFlight = useRef(false)
  const [dropDir, setDropDir] = useState<string | null>(null)
  const dropRef = useRef<(dir: string, paths: string[]) => void>(() => undefined)
  // 自己发起的列目录把代数加一，进行中的自动刷新结果作废，避免盖掉更新的列表
  const listingGen = useRef(0)
  // 单击展开；同一行很快再点一次是双击，取消展开，交给双击进入目录
  const dirClick = useRef<{ path: string; timer: number } | null>(null)
  const seenActive = useRef(false)
  const dragging = useRef(false)
  const refreshRef = useRef<() => Promise<void>>(async () => undefined)
  const treeId = tab?.id ?? ''
  const [showHidden, setShowHidden] = useState(() => localStorage.getItem(HIDDEN_KEY) === '1')
  const openRemoteEditor = useAppStore((s) => s.openRemoteEditor)
  const setNotice = useAppStore((s) => s.setNotice)
  const dismissTransfer = useAppStore((s) => s.dismissSftpTransfer)
  const transfers = useAppStore((s) => (sessionId ? s.transfersBySession[sessionId] : undefined)) ?? []
  const sidebarTransfers = useMemo(
    () => (props.detached ? [] : transfers.filter((item) => item.direction !== 'relay')),
    [props.detached, transfers]
  )
  const hasActiveTransfer = sidebarTransfers.some((item) => !item.done)
  const [transferNow, setTransferNow] = useState(() => Date.now())
  useEffect(() => {
    if (!hasActiveTransfer) return
    setTransferNow(Date.now())
    const timer = window.setInterval(() => setTransferNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [hasActiveTransfer])

  // 编辑器/预览收不下的文件不开废标签页，点击时就地提示。图片走预览，上限另算
  const openFile = (item: RemoteFile, pin: boolean, readOnly?: boolean) => {
    if (props.detached) return
    if (isImage(item.name)) {
      if (item.size > 20 * 1024 * 1024) {
        setNotice('图片超过 20MB，不在预览里打开')
        return
      }
    } else if (item.size > MAX_EDIT_BYTES) {
      setNotice('文件超过 20MB，不在编辑器里打开')
      return
    }
    openRemoteEditor(treeId, local ? null : sessionId, { path: item.path, name: item.name }, pin, readOnly)
  }

  const toggleHidden = () =>
    setShowHidden((v) => {
      localStorage.setItem(HIDDEN_KEY, v ? '0' : '1')
      return !v
    })

  // 统一文件后端：本地终端走 localfs，SSH 窗口走绑了 sessionId 的 sftp
  const fs = useMemo<FsBackend | null>(() => {
    if (local) return window.api.localfs
    if (!sessionId) return null
    const id = sessionId
    const sftp = window.api.sftp
    return {
      list: (dir) => sftp.list(id, dir),
      mkdir: (dir, name) => sftp.mkdir(id, dir, name),
      remove: (path, kind) => sftp.remove(id, path, kind),
      rename: (from, to) => sftp.rename(id, from, to),
      upload: (dir) => sftp.upload(id, dir),
      uploadDir: (dir) => sftp.uploadDir(id, dir),
      uploadPaths: (dir, paths) => sftp.uploadPaths(id, dir, paths),
      download: (file) => sftp.download(id, file),
      downloadDir: (file) => sftp.downloadDir(id, file),
      downloadMany: (files) => sftp.downloadMany(id, files),
      archive: (dir) => sftp.archive(id, dir)
    }
  }, [local, sessionId])

  useEffect(() => {
    if (!treeId) return
    return registerDropTree(treeId, (dir, paths) => {
      setDropDir(null)
      dropRef.current(dir, paths)
    })
  }, [treeId])

  const showRoot = useCallback(
    async (path: string) => {
      if (!fs || !backendKey) return
      const token = ++listingGen.current
      const requested = path.trim().replaceAll('\\', '/') || '.'
      const resolved = tab?.shell === 'wsl' ? await window.api.localfs.resolveWsl(requested) : requested
      const res = await fs.list(resolved)
      if (listingGen.current !== token) return
      setRoot(res.path)
      setEntries(orderEntries(res.entries))
      setCache({})
      setOpen({ [res.path]: true })
      setSelected([res.path])
      setError('')
    },
    [fs, backendKey, tab?.shell]
  )

  const loadRoot = useCallback(
    async (path: string) => {
      setBusy(true)
      setError('')
      try {
        await showRoot(path)
      } catch (e) {
        setError(sftpMessage(e))
      } finally {
        setBusy(false)
      }
    },
    [showRoot]
  )

  useEffect(() => {
    listingGen.current += 1
    setBusy(false)
    setRoot('.')
    setEntries([])
    setCache({})
    setOpen({})
    setSelected([])
    setError('')
    setDraft(null)
    setMaking(false)
    setRenaming(null)
    if (!backendKey) return
    void loadRoot('.')
  }, [backendKey, loadRoot])

  const listInto = useCallback(
    async (path: string) => {
      if (!fs) return
      const token = ++listingGen.current
      setLoading((s) => ({ ...s, [path]: true }))
      try {
        const res = await fs.list(path)
        if (listingGen.current !== token) return
        const sorted = orderEntries(res.entries)
        if (path === root) {
          setRoot(res.path)
          setEntries(sorted)
        } else {
          setCache((s) => ({ ...s, [path]: { entries: sorted } }))
        }
      } catch (e) {
        const message = sftpMessage(e)
        if (path === root) setError(message)
        else setCache((s) => ({ ...s, [path]: { entries: [], error: message } }))
      } finally {
        setLoading((s) => ({ ...s, [path]: false }))
      }
    },
    [fs, root]
  )

  const toggle = async (path: string) => {
    if (open[path]) {
      setOpen((s) => ({ ...s, [path]: false }))
      return
    }
    setOpen((s) => ({ ...s, [path]: true }))
    if (path !== root && !cache[path]) await listInto(path)
  }

  const clickDir = (path: string) => {
    const pending = dirClick.current
    if (pending?.path === path) {
      window.clearTimeout(pending.timer)
      dirClick.current = null
      return
    }
    if (pending) {
      window.clearTimeout(pending.timer)
      void toggle(pending.path)
    }
    dirClick.current = {
      path,
      timer: window.setTimeout(() => {
        dirClick.current = null
        void toggle(path)
      }, 220)
    }
  }

  const openDir = (path: string) => {
    const pending = dirClick.current
    if (pending) {
      window.clearTimeout(pending.timer)
      dirClick.current = null
    }
    void loadRoot(path)
  }

  const ensureOpen = async (path: string) => {
    setOpen((s) => ({ ...s, [path]: true }))
    await listInto(path)
  }

  const pollState = useRef({ fs, root, open, busy, making, renaming, removing, error, entries, cache })
  pollState.current = { fs, root, open, busy, making, renaming, removing, error, entries, cache }

  // 只刷当前标签、面板开着的那棵树。第一次打开交给上面的 loadRoot，之后切回来立刻补一次。
  useEffect(() => {
    if (!props.active || !backendKey) return
    let stopped = false
    let inflight = false
    const tick = async () => {
      if (stopped || inflight || document.hidden) return
      const cur = pollState.current
      if (!cur.fs || cur.busy || cur.making || cur.renaming || cur.removing.length > 0 || cur.error === NO_SFTP) return
      const listRoot = cur.entries.length <= LARGE_DIR
      const rootAtStart = cur.root
      const paths = Object.keys(cur.open).filter((p) => {
        if (!cur.open[p] || p === rootAtStart) return false
        return (cur.cache[p]?.entries.length ?? 0) <= LARGE_DIR
      })
      if (!listRoot && paths.length === 0) return
      const token = listingGen.current
      inflight = true
      try {
        let listedRoot: { path: string; entries: RemoteFile[] } | null = null
        if (listRoot) {
          const res = await cur.fs.list(rootAtStart)
          if (stopped || listingGen.current !== token || pollState.current.root !== rootAtStart) return
          listedRoot = { path: res.path, entries: orderEntries(res.entries) }
        }
        const childPaths = listedRoot ? paths.filter((p) => p !== listedRoot.path) : paths
        const nextCache: Record<string, DirListing> = {}
        await Promise.all(
          childPaths.map(async (p) => {
            try {
              const child = await cur.fs!.list(p)
              nextCache[p] = { entries: orderEntries(child.entries) }
            } catch (e) {
              nextCache[p] = { entries: [], error: sftpMessage(e) }
            }
          })
        )
        if (stopped || listingGen.current !== token || pollState.current.root !== rootAtStart) return
        const latest = pollState.current
        if (listedRoot) {
          if (listedRoot.path !== latest.root) setRoot(listedRoot.path)
          if (!sameFiles(latest.entries, listedRoot.entries)) setEntries(listedRoot.entries)
        }
        if (childPaths.length > 0 && !sameCache(latest.cache, nextCache, childPaths)) {
          setCache((prev) => {
            const merged = { ...prev }
            for (const p of childPaths) merged[p] = nextCache[p]
            return merged
          })
        }
      } catch {
        // 自动刷新失败时留着现在的列表，不把短暂的网络错误盖上去
      } finally {
        inflight = false
      }
    }
    const first = seenActive.current
    seenActive.current = true
    if (first) void tick()
    const timer = window.setInterval(() => void tick(), LISTING_POLL_MS)
    const onVisible = () => {
      if (!document.hidden) void tick()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      stopped = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [props.active, backendKey])

  const rootOpen = !!open[root]
  const rows = useMemo(
    () =>
      buildTreeRows({
        entries,
        rootOpen,
        open,
        cache,
        loading,
        showHidden,
        busy,
        error,
        root
      }),
    [entries, rootOpen, open, cache, loading, showHidden, busy, error, root]
  )

  // 切走时树不卸。再次露出来先留着原来的目录，后台对一下，失败也不把列表清掉。
  const resumeListed = useRef(false)
  useEffect(() => {
    if (!props.detached) return
    if (!props.shown) {
      resumeListed.current = true
      return
    }
    if (!resumeListed.current) return
    resumeListed.current = false
    const cur = pollState.current
    if (!cur.fs || cur.busy || cur.making || cur.renaming || cur.removing.length > 0) return
    if (cur.entries.length === 0 && cur.root === '.') return
    const token = ++listingGen.current
    const rootAtStart = cur.root
    void (async () => {
      try {
        const res = await cur.fs!.list(rootAtStart)
        if (listingGen.current !== token || pollState.current.root !== rootAtStart) return
        const listed = orderEntries(res.entries)
        if (res.path !== pollState.current.root) setRoot(res.path)
        if (!sameFiles(pollState.current.entries, listed)) setEntries(listed)
        const paths = Object.keys(cur.open).filter((p) => cur.open[p] && p !== rootAtStart && p !== res.path)
        if (paths.length === 0) return
        const next: Record<string, DirListing> = {}
        await Promise.all(
          paths.map(async (p) => {
            try {
              const child = await cur.fs!.list(p)
              next[p] = { entries: orderEntries(child.entries) }
            } catch (e) {
              next[p] = { entries: [], error: sftpMessage(e) }
            }
          })
        )
        if (listingGen.current !== token) return
        setCache((prev) => {
          const merged = { ...prev }
          for (const p of paths) merged[p] = next[p]
          return merged
        })
      } catch {
        // 留着现在的列表
      }
    })()
  }, [props.detached, props.shown])

  if (!fs && !props.detached) {
    return <Hint text="打开一个终端窗口，这里显示那台机器的文件。" />
  }

  const unsupported = !local && error === NO_SFTP

  const commitRename = async (raw: string) => {
    if (!fs || !renaming) return
    const name = raw.trim()
    if (!name || name.includes('/') || name.includes('\\')) {
      setRenameError('名称不能为空，也不能包含斜杠')
      return
    }
    if (name === renaming.name) {
      setRenaming(null)
      setRenameError('')
      return
    }
    const slash = renaming.path.lastIndexOf('/')
    const to = slash < 0 ? name : slash === 0 ? `/${name}` : `${renaming.path.slice(0, slash)}/${name}`
    const parent = parentDir(renaming.path) ?? root
    try {
      await fs.rename(renaming.path, to)
      setRenaming(null)
      setRenameError('')
      await listInto(parent)
    } catch (e) {
      setRenameError(sftpMessage(e))
    }
  }

  const selectedSet = useMemo(() => new Set(selected), [selected])
  const selectedItems = useMemo(
    () =>
      rows.flatMap((row) =>
        row.type === 'entry' && selectedSet.has(row.item.path) ? [row.item] : []
      ),
    [rows, selectedSet]
  )

  const removingKey = removing.map((item) => item.path).join('\0')
  useEffect(() => {
    setRemoveProgress(null)
    setRemoveBatchDone(0)
    setRemoveBatchTotal(0)
  }, [removingKey])

  useEffect(() => {
    if (removing.length === 0) return
    const apply = (event: RemoveProgressEvent) => {
      if (removingPathRef.current && event.path !== removingPathRef.current) return
      if (!local && event.sessionId !== sessionId) return
      setRemoveProgress(event)
    }
    return local ? window.api.localfs.onRemoveProgress(apply) : window.api.sftp.onRemoveProgress(apply)
  }, [removing.length, local, sessionId])

  const remove = async () => {
    const items = pruneNestedItems(removing)
    if (!fs || items.length === 0 || removeInFlight.current) return
    removeInFlight.current = true
    setRemoveBusy(true)
    setRemoveError('')
    setRemoveProgress(null)
    setRemoveBatchDone(0)
    setRemoveBatchTotal(items.length)
    const removedPaths = new Set<string>()
    const parents = new Set<string>()
    try {
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!
        removingPathRef.current = item.path
        setRemoveProgress(null)
        await fs.remove(item.path, item.kind)
        removedPaths.add(item.path)
        parents.add(parentDir(item.path) ?? root)
        setRemoveBatchDone(i + 1)
      }
      setRemoving([])
      setSelected((prev) => prev.filter((p) => !removedPaths.has(p)))
      for (const dir of parents) await listInto(dir)
    } catch (e) {
      setRemoveError(sftpMessage(e))
      if (removedPaths.size > 0) {
        setRemoving(items.filter((item) => !removedPaths.has(item.path)))
        setSelected((prev) => prev.filter((p) => !removedPaths.has(p)))
        for (const dir of parents) await listInto(dir)
      }
    } finally {
      removingPathRef.current = null
      removeInFlight.current = false
      setRemoveBusy(false)
    }
  }

  const uploadFilesInto = async (dir: string) => {
    if (!fs) return
    setBusy(true)
    try {
      await fs.upload(dir)
      await ensureOpen(dir)
    } catch (e) {
      setError(sftpMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const uploadDirInto = async (dir: string) => {
    if (!fs) return
    setBusy(true)
    try {
      await fs.uploadDir(dir)
      await ensureOpen(dir)
    } catch (e) {
      setError(sftpMessage(e))
    } finally {
      setBusy(false)
    }
  }

  // 本机目录之间、以及从系统拖进本机目录树，都是移动。
  const moveLocalInto = async (dir: string, rawPaths: string[]) => {
    if (!fs) return
    const accepted: string[] = []
    for (const raw of rawPaths) {
      const src = normPath(raw)
      if (!src) continue
      if (pathsEqual(src, dir) || pathInside(src, dir)) {
        setNotice('不能移动到自身或它里面的目录')
        continue
      }
      const parent = parentDir(src)
      if (parent && pathsEqual(parent, dir)) {
        setNotice('它已经在这个目录里')
        continue
      }
      accepted.push(src)
    }
    if (accepted.length === 0) return
    setBusy(true)
    try {
      const listing = await fs.list(dir)
      const todo = accepted.filter((src) => {
        const clash = listing.entries.some((item) => namesEqual(item.name, baseName(src)))
        if (clash) setNotice('目标里已经有同名的文件或文件夹')
        return !clash
      })
      if (todo.length === 0) return
      await window.api.localfs.movePaths(dir, todo)
      const parents = [...new Set(todo.map((src) => parentDir(src)).filter((p): p is string => !!p))]
      for (const parent of parents) {
        if (pathsEqual(parent, root) || open[parent]) await listInto(parent)
      }
      await ensureOpen(dir)
    } catch (e) {
      setError(sftpMessage(e))
    } finally {
      setBusy(false)
    }
  }

  // 远程文件树内部：同一台服务器上换目录，走 SFTP 重命名。跨磁盘由服务器拒绝。
  const moveRemoteInto = async (dir: string, raw: string) => {
    if (!fs) return
    const src = posixNorm(raw)
    const destDir = posixNorm(dir)
    if (!src || src === '/' || src === '.') {
      setNotice('不能移动根目录')
      return
    }
    if (posixEqual(src, destDir) || posixInside(src, destDir)) {
      setNotice('不能移动到自身或它里面的目录')
      return
    }
    const parent = parentDir(src)
    if (parent && posixEqual(parent, destDir)) {
      setNotice('它已经在这个目录里')
      return
    }
    const name = baseName(src)
    if (!name || name === '/' || name === '.' || name === '..') {
      setNotice('不能移动根目录')
      return
    }
    setBusy(true)
    try {
      const listing = await fs.list(destDir)
      if (listing.entries.some((item) => item.name === name)) {
        setNotice('目标里已经有同名的文件或文件夹')
        return
      }
      await fs.rename(src, posixJoin(destDir, name))
      if (parent) await listInto(parent)
      await ensureOpen(destDir)
    } catch (e) {
      setError(sftpMessage(e))
    } finally {
      setBusy(false)
    }
  }

  dropRef.current = (dir, paths) => {
    if (treeMoveActive()) {
      if (!local) {
        setNotice('拖到本机目录才是移动，不会复制到服务器')
        noteTreeMoveDrop(Promise.resolve())
        return
      }
      noteTreeMoveDrop(moveLocalInto(dir, paths))
      return
    }
    if (local) {
      void moveLocalInto(dir, paths)
      return
    }
    void (async () => {
      if (!fs) return
      setBusy(true)
      try {
        await fs.uploadPaths(dir, paths)
        await ensureOpen(dir)
      } catch (e) {
        setError(sftpMessage(e))
      } finally {
        setBusy(false)
      }
    })()
  }

  const download = async (item: RemoteFile) => {
    if (!fs) return
    try {
      await fs.download(item)
    } catch (e) {
      setError(sftpMessage(e))
    }
  }

  const downloadDir = async (item: RemoteFile) => {
    if (!fs) return
    try {
      await fs.downloadDir(item)
    } catch (e) {
      setError(sftpMessage(e))
    }
  }

  const downloadMany = async (items: RemoteFile[]) => {
    if (!fs) return
    const list = pruneNestedItems(items)
    if (list.length === 0) return
    try {
      await fs.downloadMany(list)
    } catch (e) {
      setError(sftpMessage(e))
    }
  }

  const archiveDir = async (path: string) => {
    if (!fs || busy) return
    setBusy(true)
    setError('')
    try {
      await fs.archive(path)
      const parent = parentDir(path)
      if (parent && (parent === root || open[parent])) await listInto(parent)
    } catch (e) {
      setError(sftpMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const mkdir = async (raw: string) => {
    if (!fs) return
    const name = raw.trim()
    if (!name || name.includes('/') || name.includes('\\')) {
      setFolderError('名称不能为空，也不能包含斜杠')
      return
    }
    const dest = mkdirTarget ?? root
    try {
      await fs.mkdir(dest, name)
      setMaking(false)
      setFolderError('')
      await ensureOpen(dest)
    } catch (e) {
      setFolderError(sftpMessage(e))
    }
  }

  const refresh = async () => {
    if (!fs) return
    const token = ++listingGen.current
    setBusy(true)
    setError('')
    try {
      const res = await fs.list(root)
      if (listingGen.current !== token) return
      setRoot(res.path)
      setEntries(orderEntries(res.entries))
      const paths = Object.keys(open).filter((p) => open[p] && p !== root && p !== res.path)
      const next: Record<string, DirListing> = {}
      await Promise.all(
        paths.map(async (p) => {
          try {
            const child = await fs.list(p)
            next[p] = { entries: orderEntries(child.entries) }
          } catch (e) {
            next[p] = { entries: [], error: sftpMessage(e) }
          }
        })
      )
      if (listingGen.current !== token) return
      setCache(next)
    } catch (e) {
      setError(sftpMessage(e))
    } finally {
      setBusy(false)
    }
  }

  refreshRef.current = refresh

  const seenDone = useRef<Set<string> | null>(null)
  useEffect(() => {
    if (seenDone.current === null) {
      seenDone.current = new Set(transfers.filter((item) => item.done).map((item) => item.id))
      return
    }
    let uploaded = false
    for (const item of transfers) {
      if (!item.done || item.error || seenDone.current.has(item.id)) continue
      seenDone.current.add(item.id)
      if (item.direction === 'up' || item.direction === 'relay') uploaded = true
    }
    if (uploaded) void refreshRef.current()
  }, [transfers])

  const dragLocalOut = (paths: string[]) => {
    if (dragging.current || paths.length === 0) return
    dragging.current = true
    beginTreeMove()
    void (async () => {
      let failed = ''
      try {
        await window.api.localfs.dragMove(paths)
      } catch (error) {
        failed = sftpMessage(error)
      } finally {
        try {
          await finishTreeMove()
          await refreshRef.current()
        } finally {
          dragging.current = false
          if (failed) setNotice(failed)
        }
      }
    })()
  }

  const displayRoot = tab?.shell === 'wsl' ? wslDisplayPath(root) : root
  const rootName = baseName(displayRoot)

  const renderTreeRow = (row: TreeRow) => {
    if (row.type === 'note') {
      return (
        <p
          className={`flex h-7 items-center truncate pr-2 ${row.error ? 'text-[11px] text-destructive' : 'text-xs text-muted-foreground'}`}
          style={{ paddingLeft: row.depth * TREE_INDENT }}
          title={row.error ? row.text : undefined}
        >
          {row.text}
        </p>
      )
    }
    if (row.type === 'root') {
      return (
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <div
              role="treeitem"
              aria-expanded={rootOpen}
              aria-selected={selectedSet.has(root)}
              title={root}
              className={`flex h-7 w-full cursor-pointer items-center pr-2 text-sm select-none hover:bg-foreground/5 ${
                dropDir === root ? DROP_HIGHLIGHT : selectedSet.has(root) ? 'bg-foreground/10' : ''
              }`}
              draggable
              onDragStart={(e) => {
                if (local) {
                  e.preventDefault()
                  dragLocalOut([root])
                  return
                }
                e.dataTransfer.setData(TREE_PATH_MIME, JSON.stringify({ path: root, paths: [root], local: false, tree: treeId }))
                e.dataTransfer.effectAllowed = 'copyMove'
              }}
              onContextMenu={() => setSelected([root])}
              onClick={() => {
                setSelected([root])
                void toggle(root)
              }}
            >
              <FileIcon name={rootName} kind="dir" open={rootOpen} />
              <span className="min-w-0 flex-1 truncate pl-1">{rootName}</span>
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent onCloseAutoFocus={panelMenu.keepFocusOnClose}>
            <ContextMenuItem
              onClick={() => {
                panelMenu.openFromMenu(() => {
                  setFolderError('')
                  setMkdirTarget(root)
                  setMaking(true)
                })
              }}
            >
              <FolderPlus /> 新建文件夹
            </ContextMenuItem>
            <ContextMenuItem onClick={() => void uploadFilesInto(root)}>
              <Upload /> 上传文件
            </ContextMenuItem>
            <ContextMenuItem onClick={() => void uploadDirInto(root)}>
              <FolderUp /> 上传文件夹
            </ContextMenuItem>
            <ContextMenuItem onClick={() => downloadDir({ name: rootName, path: root, kind: 'dir', size: 0, mtime: 0 })}>
              <Download /> 下载
            </ContextMenuItem>
            <ContextMenuItem onClick={() => void archiveDir(root)}>
              <FileArchive /> 压缩
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )
    }
    const item = row.item
    const isDir = item.kind === 'dir'
    const expanded = isDir && !!open[item.path]
    const isSelected = selectedSet.has(item.path)
    const multiTargets = isSelected && selectedItems.length > 1 ? pruneNestedItems(selectedItems) : []
    const showBatchMenu =
      multiTargets.length > 1 || (multiTargets.length === 1 && multiTargets[0]!.path !== item.path)
    return (
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            role="treeitem"
            aria-expanded={isDir ? expanded : undefined}
            aria-selected={isSelected}
            title={item.kind === 'dir' ? item.path : `${item.name}  ${formatSize(item.size)}`}
            className={`flex h-7 w-full cursor-pointer items-center pr-2 text-left text-sm select-none hover:bg-foreground/5 ${
              dropDir === item.path ? DROP_HIGHLIGHT : isSelected ? 'bg-foreground/10' : ''
            }`}
            style={{ paddingLeft: row.depth * TREE_INDENT }}
            data-drop-dir={isDir ? item.path : parentDir(item.path) ?? root}
            draggable
            onDragStart={(e) => {
              const dragPaths =
                multiTargets.length > 0 ? multiTargets.map((entry) => entry.path) : [item.path]
              if (local) {
                e.preventDefault()
                dragLocalOut(dragPaths)
                return
              }
              e.dataTransfer.setData(
                TREE_PATH_MIME,
                JSON.stringify({ path: dragPaths[0] ?? item.path, paths: dragPaths, local: false, tree: treeId })
              )
              e.dataTransfer.effectAllowed = 'copyMove'
            }}
            onContextMenu={() => {
              if (!isSelected) setSelected([item.path])
            }}
            onClick={(e) => {
              if (e.ctrlKey || e.metaKey) {
                e.preventDefault()
                if (dirClick.current) {
                  window.clearTimeout(dirClick.current.timer)
                  dirClick.current = null
                }
                setSelected((prev) => {
                  const set = new Set(prev.filter((p) => p !== root))
                  if (isDir) {
                    const group = [item.path, ...descendantPathsOf(rows, item.path)]
                    const allSelected = group.every((p) => set.has(p))
                    if (allSelected) {
                      for (const p of group) set.delete(p)
                      for (const p of Array.from(set)) {
                        if (isDescendantPath(item.path, p)) set.delete(p)
                      }
                    } else {
                      for (const p of group) set.add(p)
                    }
                    return Array.from(set)
                  }
                  if (set.has(item.path)) {
                    set.delete(item.path)
                    for (const p of Array.from(set)) {
                      if (isDescendantPath(item.path, p)) set.delete(p)
                    }
                  } else {
                    set.add(item.path)
                  }
                  return Array.from(set)
                })
                return
              }
              if (isDir) {
                setSelected([])
                clickDir(item.path)
              } else {
                setSelected([item.path])
              }
            }}
            onDoubleClick={(e) => {
              if (e.ctrlKey || e.metaKey) return
              if (isDir) openDir(item.path)
              else openFile(item, true)
            }}
          >
            <FileIcon name={item.name} kind={item.kind} open={expanded} />
            <span className="min-w-0 flex-1 truncate pl-1">{item.name}</span>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent onCloseAutoFocus={panelMenu.keepFocusOnClose}>
          {showBatchMenu ? (
            <>
              <ContextMenuItem onClick={() => void downloadMany(multiTargets)}>
                <Download /> {multiTargets.length > 1 ? `下载 (${multiTargets.length})` : '下载'}
              </ContextMenuItem>
              <ContextMenuItem onClick={() => panelMenu.openFromMenu(() => setRemoving(multiTargets))}>
                <Trash2 /> {multiTargets.length > 1 ? `删除 (${multiTargets.length})` : '删除'}
              </ContextMenuItem>
            </>
          ) : (
            <>
              {item.kind === 'dir' && (
                <ContextMenuItem
                  onClick={() => {
                    panelMenu.openFromMenu(() => {
                      setFolderError('')
                      setMkdirTarget(item.path)
                      setMaking(true)
                    })
                  }}
                >
                  <FolderPlus /> 新建文件夹
                </ContextMenuItem>
              )}
              {item.kind === 'dir' && (
                <ContextMenuItem onClick={() => void uploadFilesInto(item.path)}>
                  <Upload /> 上传文件
                </ContextMenuItem>
              )}
              {item.kind === 'dir' && (
                <ContextMenuItem onClick={() => void uploadDirInto(item.path)}>
                  <FolderUp /> 上传文件夹
                </ContextMenuItem>
              )}
              {item.kind !== 'dir' && (
                <ContextMenuItem onClick={() => openFile(item, true, true)}>
                  <Eye /> 查看
                </ContextMenuItem>
              )}
              {item.kind !== 'dir' && !isImage(item.name) && (
                <ContextMenuItem onClick={() => openFile(item, true, false)}>
                  <FilePenLine /> 编辑
                </ContextMenuItem>
              )}
              <ContextMenuItem
                onClick={() => {
                  panelMenu.openFromMenu(() => {
                    setRenameError('')
                    setRenaming(item)
                  })
                }}
              >
                <Pencil /> 重命名
              </ContextMenuItem>
              {item.kind !== 'dir' && (
                <ContextMenuItem onClick={() => download(item)}>
                  <Download /> 下载
                </ContextMenuItem>
              )}
              {item.kind === 'dir' && (
                <ContextMenuItem onClick={() => downloadDir(item)}>
                  <Download /> 下载
                </ContextMenuItem>
              )}
              {item.kind === 'dir' && (
                <ContextMenuItem onClick={() => void archiveDir(item.path)}>
                  <FileArchive /> 压缩
                </ContextMenuItem>
              )}
              <ContextMenuItem onClick={() => panelMenu.openFromMenu(() => setRemoving([item]))}>
                <Trash2 /> 删除
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>
    )
  }

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      style={DROP_TARGET_STYLE}
      data-drop-tree={treeId}
      data-drop-local={local ? '1' : undefined}
      data-drop-dir={root}
      onDragOver={(e) => {
        const fromTree = e.dataTransfer.types.includes(TREE_PATH_MIME)
        if (fromTree) {
          e.preventDefault()
          e.dataTransfer.dropEffect = 'move'
        }
        if (fromTree || e.dataTransfer.types.includes('Files')) setDropDir(dropDirAt(e.target))
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropDir(null)
      }}
      onDrop={(e) => {
        const dir = dropDirAt(e.target)
        setDropDir(null)
        if (!dir) return
        const raw = e.dataTransfer.getData(TREE_PATH_MIME)
        if (!raw) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        try {
          const item = JSON.parse(raw) as { path?: string; paths?: string[]; local?: boolean; tree?: string }
          const paths = Array.isArray(item.paths) && item.paths.length > 0 ? item.paths : item.path ? [item.path] : []
          if (paths.length === 0) return
          if (item.tree && item.tree !== treeId) {
            props.onForeignDrop?.({ path: paths[0]!, paths, tree: item.tree }, dir)
            return
          }
          if (local) {
            if (item.local) void moveLocalInto(dir, paths)
            return
          }
          if (!item.local) {
            void (async () => {
              for (const p of paths) await moveRemoteInto(dir, p)
            })()
          }
        } catch {
          /* 不是文件树拖出来的 */
        }
      }}
    >
      <div className="flex items-center gap-1 pr-1 pb-1">
        <input
          className="h-8 min-w-0 flex-1 rounded bg-foreground/5 px-2 text-sm outline-none focus:bg-foreground/10"
          value={draft ?? (root === '.' ? '' : displayRoot)}
          title={root === '.' ? '' : displayRoot}
          spellCheck={false}
          onFocus={() => setDraft(root === '.' ? '' : displayRoot)}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              const path = e.currentTarget.value.trim()
              setDraft(null)
              if (path) void loadRoot(path)
            } else if (e.key === 'Escape') {
              setDraft(null)
            }
          }}
          onBlur={() => setDraft(null)}
        />
        <Button variant="ghost" size="icon-sm" title="回到家目录" disabled={busy} onClick={() => void loadRoot('.')}>
          <Home />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          title="回到上级目录"
          disabled={busy || !parentDir(root)}
          onClick={() => void loadRoot(parentDir(root)!)}
        >
          <ArrowUp />
        </Button>
        {!props.detached && (
          <Button
            variant="ghost"
            size="icon-sm"
            title="同步到终端当前目录"
            disabled={busy || !tab}
            onClick={() => {
              void (async () => {
                if (!tab) return
                const termId = focusedTermId(tab.id) ?? tab.id
                try {
                  const dir = await window.api.term.cwd(termId)
                  if (!dir) {
                    setNotice('识别不到终端当前目录')
                    return
                  }
                  setDraft(null)
                  await loadRoot(dir)
                } catch {
                  setNotice('识别不到终端当前目录，重启应用后再试')
                }
              })()
            }}
          >
            <FolderSync />
          </Button>
        )}
        <Button variant="ghost" size="icon-sm" title="刷新" disabled={busy} onClick={() => void refresh()}>
          <RefreshCw />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          title={showHidden ? '隐藏以 . 开头的文件' : '显示隐藏文件'}
          onClick={toggleHidden}
        >
          {showHidden ? <Eye /> : <EyeOff />}
        </Button>
      </div>
      {unsupported ? (
        <Hint text="内置 SFTP 没有用起来，机器上原来的文件通道也打不开。改 sshd 需要 root 或免密 sudo。" />
      ) : (
        <>
          {!local && busy && entries.length === 0 && !error && (
            <Hint text={props.detached ? '正在连接' : '正在通过当前 SSH 连接准备 SFTP，不会另开端口。'} />
          )}
          {error && <p className="px-3 pb-1 text-[11px] text-destructive">{error}</p>}
          {!(busy && entries.length === 0 && root === '.') && !(error && entries.length === 0 && root === '.') && (
            <VirtualTree rows={rows} resetKey={root} renderRow={renderTreeRow} />
          )}
        </>
      )}
      {sidebarTransfers.length > 0 && (
        <div className="shrink-0 border-t px-3 py-1">
          {sidebarTransfers.map((t) => {
            const percent = t.done && !t.error ? 100 : t.total > 0 ? Math.min(99, Math.round((t.transferred / t.total) * 100)) : 0
            const elapsed = formatDuration(Math.max(0, ((t.endedAt ?? transferNow) - t.startedAt) / 1000))
            return (
              <div key={t.id} className="grid gap-0.5 py-0.5 text-xs text-muted-foreground">
                <div className="flex items-start gap-1.5">
                  {t.direction === 'up' ? (
                    <Upload className="mt-0.5 size-3 shrink-0" />
                  ) : t.direction === 'down' ? (
                    <Download className="mt-0.5 size-3 shrink-0" />
                  ) : (
                    <FileArchive className="mt-0.5 size-3 shrink-0" />
                  )}
                  <span className="min-w-0 flex-1 break-all">{t.name}</span>
                  {t.error ? (
                    <span className="min-w-0 shrink-0 text-destructive" title={t.error}>
                      {t.error}
                    </span>
                  ) : t.done ? (
                    <span className="shrink-0 tabular-nums text-primary">完成 · 用时 {elapsed}</span>
                  ) : (
                    <span className="shrink-0 tabular-nums">{percent}%</span>
                  )}
                  <button
                    type="button"
                    title={t.done ? '关闭' : '取消传输'}
                    className="flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
                    onClick={() => {
                      if (t.done) dismissTransfer(t.sessionId, t.id)
                      else void window.api.sftp.cancelTransfer(t.id)
                    }}
                  >
                    <X className="size-3" />
                  </button>
                </div>
                <div className="h-0.5 rounded-full bg-foreground/10">
                  <div
                    className={`h-full rounded-full ${t.error ? 'bg-destructive' : t.done ? 'bg-primary' : 'bg-foreground/40'}`}
                    style={{ width: `${percent}%` }}
                  />
                </div>
                {!t.error && (t.total > 0 || !t.done) && (
                  <div className="flex flex-wrap gap-x-2 gap-y-0.5 pl-[18px] tabular-nums">
                    <span className="min-w-0 flex-1">
                      {t.total > 0 ? (t.done ? formatSize(t.total) : `${formatSize(t.transferred)} / ${formatSize(t.total)}`) : ''}
                    </span>
                    {!t.done && (
                      <span className="shrink-0">
                        {t.speed > 0 &&
                          t.transferred < t.total &&
                          `${formatSize(Math.round(t.speed))}/s · 剩余 ${formatEta((t.total - t.transferred) / t.speed)} · `}
                        已用 {elapsed}
                      </span>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
      <PanelDialog
        open={renaming !== null}
        title="重命名"
        initial={renaming?.name ?? ''}
        placeholder="新的名称"
        error={renameError}
        onClose={() => {
          setRenaming(null)
          setRenameError('')
        }}
        onSave={(value) => void commitRename(value)}
      />
      <PanelDialog
        open={making}
        title="新建文件夹"
        initial=""
        placeholder="文件夹名"
        error={folderError}
        onClose={() => {
          setMaking(false)
          setFolderError('')
        }}
        onSave={(value) => void mkdir(value)}
      />
      <PanelConfirm
        open={removing.length > 0}
        title={
          removing.length > 1
            ? `删除 ${removing.length} 项`
            : removing[0]?.kind === 'dir'
              ? '删除文件夹'
              : '删除文件'
        }
        message={
          removing.length > 1
            ? `删除选中的 ${removing.length} 项？删除后无法恢复。`
            : removing[0]?.kind === 'dir'
              ? `删除 ${removing[0].name} 及其中的所有文件？删除后无法恢复。`
              : `删除 ${removing[0]?.name ?? ''}？删除后无法恢复。`
        }
        error={removeError}
        busy={removeBusy}
        percent={
          removing.length > 1 && removeBatchTotal > 0
            ? Math.min(100, Math.round((removeBatchDone / removeBatchTotal) * 100))
            : removing[0]?.kind === 'dir' && removeProgress && removeProgress.total > 0
              ? Math.min(100, Math.round((removeProgress.removed / removeProgress.total) * 100))
              : undefined
        }
        onClose={() => {
          setRemoving([])
          setRemoveError('')
        }}
        onConfirm={() => void remove()}
      />
    </div>
  )
}

/** 文件树自动重读间隔。3 秒能跟上终端里刚改的文件，又不会连续列远程目录。 */
const LISTING_POLL_MS = 3000

/** 每级缩进 12px，图标自成一列。 */
const TREE_INDENT = 12
/** 和行上的 h-7 对齐。视口按这个高度切出要画的行。 */
const ROW_HEIGHT = 28
/** 视口上下多留的行，快滚时不会露白。 */
const ROW_OVERSCAN = 10
/** 超过这个数就不再在界面上重排，也不再每 3 秒重读。列目录时后端已经排过序。 */
const LARGE_DIR = 400

type TreeRow =
  | { type: 'root' }
  | { type: 'entry'; item: RemoteFile; depth: number }
  | { type: 'note'; id: string; text: string; depth: number; error?: boolean }

function normTreePath(path: string): string {
  const norm = path.replaceAll('\\', '/')
  return norm.length > 1 ? norm.replace(/\/+$/, '') : norm
}

function isDescendantPath(child: string, dir: string): boolean {
  const c = normTreePath(child)
  const d = normTreePath(dir)
  if (!c || !d || c === d) return false
  return c.startsWith(d.endsWith('/') ? d : `${d}/`)
}

function descendantPathsOf(rows: TreeRow[], dirPath: string): string[] {
  return rows.flatMap((row) =>
    row.type === 'entry' && isDescendantPath(row.item.path, dirPath) ? [row.item.path] : []
  )
}

/** 去掉重复项，以及已被同批次选中父目录包含的子项。 */
function pruneNestedItems(items: RemoteFile[]): RemoteFile[] {
  const seen = new Set<string>()
  const uniq: RemoteFile[] = []
  const dirs: string[] = []
  for (const item of items) {
    const p = normTreePath(item.path)
    if (!p || seen.has(p)) continue
    seen.add(p)
    uniq.push(item)
    if (item.kind === 'dir') dirs.push(p)
  }
  if (dirs.length === 0) return uniq
  return uniq.filter((item) => {
    const p = normTreePath(item.path)
    return !dirs.some((d) => isDescendantPath(p, d))
  })
}

function orderEntries(items: RemoteFile[]): RemoteFile[] {
  if (items.length > LARGE_DIR) return items
  return sortEntries(items)
}

function treeRowKey(row: TreeRow): string {
  if (row.type === 'root') return 'root'
  if (row.type === 'note') return row.id
  return row.item.path
}

function buildTreeRows(input: {
  entries: RemoteFile[]
  rootOpen: boolean
  open: Record<string, boolean>
  cache: Record<string, DirListing>
  loading: Record<string, boolean>
  showHidden: boolean
  busy: boolean
  error: string
  root: string
}): TreeRow[] {
  const rows: TreeRow[] = [{ type: 'root' }]
  if (input.rootOpen) appendTreeRows(rows, input.entries, 1, input.root, input)
  return rows
}

function appendTreeRows(
  rows: TreeRow[],
  items: RemoteFile[],
  depth: number,
  parent: string,
  input: {
    open: Record<string, boolean>
    cache: Record<string, DirListing>
    loading: Record<string, boolean>
    showHidden: boolean
    busy: boolean
    error: string
    root: string
  }
) {
  const shown = input.showHidden ? items : items.filter((item) => !item.name.startsWith('.'))
  if (shown.length === 0) {
    if (parent === input.root && (input.busy || input.error)) return
    rows.push({ type: 'note', id: `empty:${parent}`, text: '空目录', depth })
    return
  }
  for (const item of shown) {
    rows.push({ type: 'entry', item, depth })
    if (item.kind !== 'dir' || !input.open[item.path]) continue
    const listing = input.cache[item.path]
    if (input.loading[item.path] && !listing) {
      rows.push({ type: 'note', id: `loading:${item.path}`, text: '正在加载', depth: depth + 1 })
    }
    if (listing?.error) {
      rows.push({ type: 'note', id: `error:${item.path}`, text: listing.error, depth: depth + 1, error: true })
    }
    if (listing && !listing.error) appendTreeRows(rows, listing.entries, depth + 1, item.path, input)
  }
}

/** 文件树的滚动视口：内容按行数撑高，屏幕上只挂看得到的那一段。 */
function VirtualTree(props: { rows: TreeRow[]; resetKey: string; renderRow: (row: TreeRow) => ReactNode }) {
  const scroller = useRef<HTMLDivElement>(null)
  const rowsRef = useRef(props.rows)
  rowsRef.current = props.rows
  const frame = useRef(0)
  const [range, setRange] = useState({ start: 0, end: 40 })

  const measure = useCallback(() => {
    const el = scroller.current
    if (!el) return
    const count = rowsRef.current.length
    const startIndex = Math.floor(el.scrollTop / ROW_HEIGHT)
    const start = Math.max(0, startIndex - ROW_OVERSCAN)
    const visible = Math.max(1, Math.ceil(el.clientHeight / ROW_HEIGHT))
    const end = Math.min(count, startIndex + visible + ROW_OVERSCAN)
    setRange((prev) => (prev.start === start && prev.end === end ? prev : { start, end }))
  }, [])

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    el.scrollTop = 0
    measure()
  }, [props.resetKey, measure])

  useLayoutEffect(() => {
    measure()
  }, [props.rows.length, measure])

  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const observer = new ResizeObserver(() => measure())
    observer.observe(el)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame.current)
    }
  }, [measure])

  const onScroll = () => {
    if (frame.current) return
    frame.current = requestAnimationFrame(() => {
      frame.current = 0
      measure()
    })
  }

  const top = range.start
  return (
    <div
      ref={scroller}
      role="tree"
      className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto [overflow-anchor:none]"
      onScroll={onScroll}
    >
      <div className="relative" style={{ height: props.rows.length * ROW_HEIGHT + 8 }}>
        {props.rows.slice(top, range.end).map((row, i) => (
          <div key={treeRowKey(row)} className="absolute right-0 left-0" style={{ top: (top + i) * ROW_HEIGHT, height: ROW_HEIGHT }}>
            {props.renderRow(row)}
          </div>
        ))}
      </div>
    </div>
  )
}

/** 拖文件经过时，会上传进去的那个目录行 */
const DROP_HIGHLIGHT = 'bg-primary/15 text-primary ring-1 ring-inset ring-primary/50'

function sameFiles(a: RemoteFile[], b: RemoteFile[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (x.name !== y.name || x.path !== y.path || x.kind !== y.kind || x.size !== y.size || x.mtime !== y.mtime) {
      return false
    }
  }
  return true
}

function sameCache(prev: Record<string, DirListing>, next: Record<string, DirListing>, paths: string[]): boolean {
  for (const p of paths) {
    const a = prev[p]
    const b = next[p]
    if (!a || !b || (a.error ?? '') !== (b.error ?? '') || !sameFiles(a.entries, b.entries)) return false
  }
  return true
}

function sortEntries(items: RemoteFile[]): RemoteFile[] {
  return [...items].sort((a, b) => {
    const ad = a.kind === 'dir' ? 0 : 1
    const bd = b.kind === 'dir' ? 0 : 1
    if (ad !== bd) return ad - bd
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true })
  })
}

function posixNorm(path: string): string {
  const trimmed = path.replaceAll('\\', '/').replace(/\/+$/, '')
  return trimmed || '/'
}

function posixEqual(a: string, b: string): boolean {
  return posixNorm(a) === posixNorm(b)
}

function posixInside(parent: string, child: string): boolean {
  const base = posixNorm(parent)
  const target = posixNorm(child)
  const prefix = base === '/' ? '/' : `${base}/`
  return target.startsWith(prefix)
}

function posixJoin(dir: string, name: string): string {
  const base = posixNorm(dir)
  return base === '/' ? `/${name}` : `${base}/${name}`
}

function normPath(path: string): string {
  const trimmed = path.replaceAll('\\', '/').replace(/\/+$/, '')
  return trimmed || '/'
}

function pathsEqual(a: string, b: string): boolean {
  const x = normPath(a)
  const y = normPath(b)
  return window.api.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y
}

function namesEqual(a: string, b: string): boolean {
  return window.api.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** child 是否落在 parent 里面（不含两者相同）。 */
function pathInside(parent: string, child: string): boolean {
  const base = normPath(parent)
  const target = normPath(child)
  const prefix = base === '/' ? '/' : `${base}/`
  if (window.api.platform === 'win32') return target.toLowerCase().startsWith(prefix.toLowerCase())
  return target.startsWith(prefix)
}

function wslDisplayPath(path: string): string {
  const match = /^\/\/(?:wsl\.localhost|wsl\$)\/[^/]+(\/.*)?$/i.exec(path)
  return match ? (match[1] ?? '/') : path
}

function baseName(path: string): string {
  if (path === '/' || path === '.') return path
  const trimmed = path.replace(/\/+$/, '')
  const slash = trimmed.lastIndexOf('/')
  return slash < 0 ? trimmed : trimmed.slice(slash + 1) || '/'
}

function parentDir(path: string): string | null {
  const trimmed = path.replace(/\/+$/, '')
  if (!trimmed || trimmed === '/' || /^\/\/(?:wsl\.localhost|wsl\$)(?:\/[^/]+)?$/i.test(trimmed)) return null
  // POSIX 绝对路径或 Windows 盘符路径（C:/...），其余（相对路径等）没有上级
  if (!trimmed.startsWith('/') && !/^[A-Za-z]:(\/|$)/.test(trimmed)) return null
  const slash = trimmed.lastIndexOf('/')
  if (slash < 0) return null
  if (slash === 0) return '/'
  const parent = trimmed.slice(0, slash)
  return /^[A-Za-z]:$/.test(parent) ? `${parent}/` : parent
}

function Hint(props: { text: string }) {
  return <p className="px-3 py-6 text-center text-xs leading-5 text-muted-foreground">{props.text}</p>
}

const HIDDEN_KEY = 'termpilot.showHidden'

const NO_SFTP = '这台机器没有 SFTP'

const FILE_ERROR_TEXT: Record<string, string> = {
  'The specified path is invalid.': '路径无效',
  'The system cannot find the path specified.': '路径不存在',
  'The system cannot find the file specified.': '文件不存在',
  'Access is denied.': '没有访问权限',
  'Cannot create a file when that file already exists.': '文件或目录已存在',
  'The filename, directory name, or volume label syntax is incorrect.': '文件名、目录名或卷标语法不正确',
  'The process cannot access the file because it is being used by another process.': '文件正被其他程序占用',
  'There is not enough space on the disk.': '磁盘空间不足'
}

const FILE_ERROR_OPS: Record<string, string> = {
  open: '打开',
  readdirent: '读取目录',
  mkdir: '创建目录',
  remove: '删除',
  removeall: '删除目录',
  rename: '重命名',
  read: '读取',
  write: '写入',
  stat: '读取状态',
  lstat: '读取状态'
}

function localizeFileError(raw: string): string {
  for (const [english, chinese] of Object.entries(FILE_ERROR_TEXT)) {
    if (!raw.endsWith(english)) continue
    const match = /^(\S+)\s+(.*):\s*$/.exec(raw.slice(0, -english.length))
    if (!match) return chinese
    return `${FILE_ERROR_OPS[match[1]!] ?? match[1]} ${match[2]} 失败：${chinese}`
  }
  return raw
}

function sftpMessage(error: unknown): string {
  const raw = (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/,
    ''
  )
  if (/Received exit code 127|establishing SFTP/i.test(raw)) return NO_SFTP
  return localizeFileError(raw)
}

function formatSize(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const pad = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`
}

/** 剩余秒数 → 1:05 / 1:02:30 */
function formatEta(seconds: number): string {
  return formatDuration(Math.ceil(seconds))
}
