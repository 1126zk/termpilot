import { useEffect, useRef, useState } from 'react'
import { Check, Copy, Eraser, FileKey2, KeyRound, Upload, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { RemotePublicKey, SshKeyFile, SshKeyImport, SshKeyPair } from '../../../../shared/types'
import { useAppStore } from '../../stores/useAppStore'

interface PlacedKey {
  path: string
  publicPath?: string
  publicKey: string
  warning?: string
}

function errText(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e)
  return message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
}

function remoteRank(name: string): number {
  if (name === 'id_ed25519.pub') return 0
  if (name === 'id_rsa.pub') return 1
  return 2
}

function sortRemoteKeys(keys: RemotePublicKey[]): RemotePublicKey[] {
  return [...keys].sort((a, b) => remoteRank(a.name) - remoteRank(b.name) || a.name.localeCompare(b.name))
}

function isPublicKeyLine(line: string): boolean {
  const fields = line.trim().split(/\s+/)
  return fields.length >= 2 && /^(ssh-|ecdsa-|sk-)/.test(fields[0]) && /^[A-Za-z0-9+/]+={0,3}$/.test(fields[1]) && fields[1].length >= 16
}

/** 密钥管理：按本机密钥、读取主机公钥、写入公钥分为三个独立区域。 */
export function SshKeyTool() {
  const sessions = useAppStore((s) => s.sessions)
  const setNotice = useAppStore((s) => s.setNotice)
  const [sessionId, setSessionId] = useState('')
  const [sourceId, setSourceId] = useState('')
  const [remoteKeys, setRemoteKeys] = useState<RemotePublicKey[]>([])
  const [publicKey, setPublicKey] = useState('')
  const [placed, setPlaced] = useState<PlacedKey | null>(null)
  const [busy, setBusy] = useState(false)
  const [copiedId, setCopiedId] = useState('')
  const copyTimer = useRef(0)

  useEffect(() => {
    if (sessionId && !sessions.some((s) => s.id === sessionId)) setSessionId('')
    if (sourceId && !sessions.some((s) => s.id === sourceId)) {
      setSourceId('')
      setRemoteKeys([])
    }
  }, [sessions, sessionId, sourceId])

  const fail = (e: unknown) => setNotice(errText(e))

  const remember = (next: PlacedKey) => {
    setPlaced(next)
    if (next.publicKey) setPublicKey(next.publicKey)
  }

  const generate = async () => {
    setBusy(true)
    try {
      const pair = (await window.api.sshkey.generate()) as SshKeyPair
      remember({ path: pair.privatePath, publicPath: pair.publicPath, publicKey: pair.publicKey })
      setNotice('密钥对已生成')
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  const importPrivate = async () => {
    setBusy(true)
    try {
      const imported = (await window.api.sshkey.importPrivate()) as SshKeyImport | null
      if (!imported) return
      remember({ path: imported.path, publicKey: imported.publicKey, warning: imported.warning })
      setNotice('私钥已放入本机 .ssh')
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  const keysToWrite = () => {
    const lines = publicKey.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    const keys = lines.filter(isPublicKeyLine)
    if (keys.length > 0) return keys
    const pasted = publicKey.trim()
    return pasted ? [pasted] : []
  }

  const install = async () => {
    const keys = keysToWrite()
    if (!sessionId || keys.length === 0) return
    setBusy(true)
    try {
      let added = false
      for (const key of keys) {
        const res = await window.api.sshkey.installPublic(sessionId, key)
        if (res.status === 'added') added = true
      }
      setNotice(added ? '公钥已写入这台主机' : '这把公钥已经在这台主机上')
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  const loadRemote = async (id: string) => {
    setSourceId(id)
    if (!id) {
      setRemoteKeys([])
      return
    }
    setBusy(true)
    try {
      const keys = sortRemoteKeys((await window.api.sshkey.listRemote(id)) ?? [])
      setRemoteKeys(keys)
      if (keys.length === 0) setNotice('这台主机没有公钥')
    } catch (e) {
      setRemoteKeys([])
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  const pickFile = async () => {
    setBusy(true)
    try {
      const file = (await window.api.sshkey.readPublicFile()) as SshKeyFile | null
      if (!file) return
      setPublicKey(file.publicKey)
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  const copyKey = async (id: string, text: string) => {
    const key = text.trim()
    if (!key) return
    await navigator.clipboard.writeText(key)
    setCopiedId(id)
    setNotice('公钥已复制')
    window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => setCopiedId(''), 1500)
  }

  return (
    <div className="flex flex-col gap-10">
      {/* 1. 本机密钥（左） + 2. 读取主机公钥（右），结果在下方全宽展示 */}
      <div className="flex flex-col gap-4">
        <div className="flex items-start justify-between gap-6">
          <section className="flex flex-col gap-3">
            <h3 className="text-sm font-medium text-muted-foreground">本机密钥</h3>
            <div className="flex items-center gap-2">
              <Button type="button" size="sm" className="h-8 shrink-0 gap-1.5" disabled={busy} onClick={() => void generate()}>
                <KeyRound className="size-3.5" />
                生成密钥对
              </Button>
              <Button type="button" size="sm" variant="outline" className="h-8 shrink-0 gap-1.5" disabled={busy} onClick={() => void importPrivate()}>
                <Upload className="size-3.5" />
                导入私钥
              </Button>
            </div>
          </section>

          <section className="flex flex-col gap-3">
            <h3 className="text-sm font-medium text-muted-foreground">读取主机公钥</h3>
            <div className="flex items-center gap-2">
              <Select value={sourceId} onValueChange={(id) => void loadRemote(id)}>
                <SelectTrigger className="h-8 w-52 text-sm" disabled={busy}>
                  <SelectValue placeholder={sessions.length === 0 ? '还没有主机' : '选择主机'} />
                </SelectTrigger>
                <SelectContent>
                  {sessions.length === 0 ? (
                    <SelectItem value="__empty" disabled>
                      还没有主机
                    </SelectItem>
                  ) : (
                    sessions.map((session) => (
                      <SelectItem key={session.id} value={session.id}>
                        {session.name}
                      </SelectItem>
                    ))
                  )}
                </SelectContent>
              </Select>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 shrink-0 gap-1 px-2.5 text-muted-foreground"
                disabled={busy || (!sourceId && remoteKeys.length === 0)}
                onClick={() => {
                  setSourceId('')
                  setRemoteKeys([])
                }}
              >
                <Eraser className="size-3.5" />
                清空
              </Button>
            </div>
          </section>
        </div>

        <div className="relative mt-2 flex min-h-24 flex-col gap-3.5 rounded-lg rounded-tr-none bg-muted/50 px-3.5 py-3">
          <span
            aria-hidden="true"
            className="pointer-events-none absolute right-0 bottom-full h-2 w-72 rounded-t-md bg-muted/50"
          />
          {remoteKeys.length === 0 && (
            <p className="text-sm text-muted-foreground/60">选择主机后在此显示公钥</p>
          )}
          {remoteKeys.map((item, index) => {
            const id = `remote-${index}`
            return (
              <div key={`${item.name}-${index}`} className="flex flex-col gap-0.5">
                {item.name && <p className="text-sm text-muted-foreground">{item.name}</p>}
                <div className="flex items-start gap-2.5">
                  <p className="min-w-0 flex-1 font-mono text-sm leading-6 break-all text-foreground select-text">{item.publicKey}</p>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    title="复制公钥"
                    disabled={busy}
                    onClick={() => void copyKey(id, item.publicKey)}
                    className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
                  >
                    {copiedId === id ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                  </Button>
                </div>
              </div>
            )
          })}
        </div>

        {placed && (
          <div className="flex items-start justify-between gap-2 rounded-lg bg-muted/50 px-3.5 py-2.5">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <p className="font-mono text-sm break-all text-muted-foreground">私钥 {placed.path}</p>
              {placed.publicPath && <p className="font-mono text-sm break-all text-muted-foreground">公钥 {placed.publicPath}</p>}
              {placed.warning && <p className="text-sm text-foreground">{placed.warning}</p>}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              title="清除路径提示"
              onClick={() => setPlaced(null)}
            >
              <X className="size-3.5" />
            </Button>
          </div>
        )}
      </div>

      {/* 3. 写入公钥到主机 */}
      <section className="flex flex-col gap-3">
        <h3 className="text-sm font-medium text-muted-foreground">写入公钥到主机</h3>
        <div className="flex items-center justify-between gap-2">
          <div className="flex shrink-0 items-center gap-2">
            <Button type="button" size="sm" variant="outline" className="h-8 shrink-0 gap-1.5" disabled={busy} onClick={() => void pickFile()}>
              <FileKey2 className="size-3.5" />
              选择公钥文件
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 shrink-0 gap-1 px-2.5 text-muted-foreground"
              disabled={busy || (!publicKey && !sessionId)}
              onClick={() => {
                setPublicKey('')
                setSessionId('')
              }}
            >
              <Eraser className="size-3.5" />
              清空
            </Button>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Select value={sessionId} onValueChange={setSessionId}>
              <SelectTrigger className="h-8 w-52 text-sm" disabled={busy}>
                <SelectValue placeholder={sessions.length === 0 ? '还没有主机' : '选择目标主机'} />
              </SelectTrigger>
              <SelectContent>
                {sessions.length === 0 ? (
                  <SelectItem value="__empty" disabled>
                    还没有主机
                  </SelectItem>
                ) : (
                  sessions.map((session) => (
                    <SelectItem key={session.id} value={session.id}>
                      {session.name}
                    </SelectItem>
                  ))
                )}
              </SelectContent>
            </Select>
            <Button type="button" size="sm" className="h-8 shrink-0" disabled={busy || !sessionId || keysToWrite().length === 0} onClick={() => void install()}>
              写入主机
            </Button>
          </div>
        </div>
        <div className="relative rounded-lg bg-muted/50 focus-within:ring-1 focus-within:ring-ring">
          <textarea
            value={publicKey}
            spellCheck={false}
            placeholder="粘贴公钥，例如 ssh-ed25519 AAAA…"
            disabled={busy}
            onChange={(e) => setPublicKey(e.target.value)}
            rows={Math.min(12, Math.max(3, publicKey.split('\n').length + 1))}
            className="min-h-16 w-full resize-y bg-transparent py-3 pr-10 pl-3.5 font-mono text-sm leading-6 break-all text-foreground outline-none placeholder:text-muted-foreground/60 disabled:opacity-50"
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            title="复制公钥"
            disabled={busy || !publicKey.trim()}
            onClick={() => void copyKey('install', publicKey.trim())}
            className="absolute top-1.5 right-1 size-7 text-muted-foreground hover:text-foreground"
          >
            {copiedId === 'install' ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          </Button>
        </div>
      </section>
    </div>
  )
}
