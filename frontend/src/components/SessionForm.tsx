import { useEffect, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowRightToLine,
  ArrowUp,
  Check,
  ChevronDown,
  Copy,
  Eye,
  EyeOff,
  Folder,
  Globe,
  Bookmark,
  KeyRound,
  Lock,
  Plus,
  Tag,
  User,
  X
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/utils'
import { useAppStore, type EditingState } from '../stores/useAppStore'
import type { ForwardRule, ForwardType, SessionConfig, SessionInput } from '../../../shared/types'
import type { SshHopInput } from '../../../shared/ssh-options'

const empty = () => ({
  name: '',
  group: '',
  host: '',
  port: '22',
  username: '',
  secret: '',
  useKey: false
})

const validPort = (raw: string) => {
  const port = Number(raw)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null
}

/** 表单里端口先用字符串存，空值留着，保存时再校验转换。左边永远是本机，右边永远是服务器。 */
interface ForwardDraft {
  type: ForwardType
  localPort: string
  remotePort: string
}

interface JumpDraft {
  id: number
  host: string
  port: string
  username: string
  secret: string
  /** 已从库里填过密码。之后空字符串表示清除，否则空着表示先不动已存的密码。 */
  secretReady: boolean
  useKey: boolean
  showSecret: boolean
  /** 这一格改成从已有主机里选。只活在表单里，不入库。 */
  pickHost: boolean
  /** 下拉当前选中的主机。自己改过字段后清空，避免名字和内容对不上。 */
  sourceId: string
}

const newJumpDraft = (id: number): JumpDraft => ({
  id,
  host: '',
  port: '22',
  username: '',
  secret: '',
  secretReady: true,
  useKey: false,
  showSecret: false,
  pickHost: false,
  sourceId: ''
})

const emptyRule = (): ForwardDraft => ({
  type: 'local',
  localPort: '',
  remotePort: ''
})

const ruleHint: Record<ForwardType, string> = {
  local: '访问本机的本地端口 = 访问服务器的远程端口',
  remote: '访问服务器的远程端口 = 回本机的本地端口'
}

/**
 * 新建 / 编辑主机，在右侧面板里展示。没有保存按钮：
 * 改动 600ms 防抖自动入库（字段没齐就静默等着）；字段齐了的第一次保存把
 * 新建面板切成编辑（editing 换成 {action:'edit'}），之后改动走 update。
 */
export function SessionFormPanel(props: { frozen?: EditingState }) {
  const liveEditing = useAppStore((s) => s.editing)
  // 面板收起动画期间 store 已清空，用冻结的最后一份表单把内容撑到动画结束
  const editing = liveEditing ?? props.frozen ?? null
  const setEditing = useAppStore((s) => s.setEditing)
  const loadSessions = useAppStore((s) => s.loadSessions)
  const openSessionTab = useAppStore((s) => s.openSessionTab)
  const sessions = useAppStore((s) => s.sessions)
  const hostGroups = useAppStore((s) => s.hostGroups)

  const creating = editing?.action !== 'edit'
  const session = editing?.action === 'edit' ? editing.session : null
  const hostChoices = sessions.filter((item) => item.id !== session?.id)
  const groupChoices: string[] = hostGroups.filter((g) => g.trim() !== '')
  for (const item of sessions) {
    const g = item.group.trim()
    if (g && !groupChoices.includes(g)) groupChoices.push(g)
  }

  const [form, setForm] = useState(empty())
  const [forwards, setForwards] = useState<ForwardDraft[]>([])
  const [jumps, setJumps] = useState<JumpDraft[]>([])
  const [showSecret, setShowSecret] = useState(false)
  const nextJumpID = useRef(1)
  /** 用户改过才自动保存。初始化填充（含 revealSecret 回填）不算脏 */
  const dirty = useRef(false)
  /** create 在飞时不要并发再建 */
  const creatingRef = useRef(false)
  /** 自动建出来的记录切换成编辑时，跳过那次初始化（表单里已经是这些值） */
  const skipInit = useRef<string | null>(null)

  // 初始化只在编辑对象的身份（id / 新建）变化时做：sessions 刷新会让 editing.session
  // 换成新对象，不能因此重跑初始化把用户正在打的字冲掉
  const editKey = !editing ? null : editing.action === 'edit' ? `edit:${editing.session.id}` : 'create'
  useEffect(() => {
    if (!editing || !editKey) return
    if (skipInit.current === editKey) {
      skipInit.current = null
      return
    }
    dirty.current = false
    setShowSecret(false)
    if (editing.action === 'edit') {
      const s = editing.session
      setForm({
        name: s.name,
        group: s.group ?? '',
        host: s.host,
        port: String(s.port),
        username: s.username,
        secret: '',
        useKey: Boolean(s.useKey)
      })
      const hops = s.jumps ?? []
      const drafts = hops.map((hop) => ({
        id: nextJumpID.current++,
        host: hop.host,
        port: String(hop.port),
        username: hop.username,
        secret: '',
        secretReady: false,
        useKey: Boolean(hop.useKey),
        showSecret: false,
        pickHost: false,
        sourceId: ''
      }))
      setJumps(drafts)
      const jumpIds = drafts.map((jump) => jump.id)
      const hadSecret = hops.map((hop) => Boolean(hop.hasSecret))
      // 编辑时把已存的密码填进密码框。回填不标脏，不会触发自动保存
      void window.api.sessions
        .revealSecret(s.id)
        .then((secret) => setForm((f) => ({ ...f, secret: secret ?? '' })))
        .catch(() => undefined)
      void window.api.sessions
        .revealJumpSecrets(s.id)
        .then((secrets) => {
          const values = secrets ?? []
          setJumps((list) =>
            list.map((jump) => {
              const index = jumpIds.indexOf(jump.id)
              if (index < 0 || jump.secret) return jump
              const value = values[index] ?? ''
              if (!value && hadSecret[index]) return jump
              return { ...jump, secret: value, secretReady: true }
            })
          )
        })
        .catch(() => undefined)
      setForwards(
        (s.forwards ?? []).map((rule) => ({
          type: rule.type,
          localPort: String(rule.type === 'local' ? rule.listenPort : rule.targetPort),
          remotePort: String(rule.type === 'local' ? rule.targetPort : rule.listenPort)
        }))
      )
    } else {
      setForm({
        ...empty(),
        host: editing.host ?? '',
        port: String(editing.port ?? 22)
      })
      setForwards([])
      setJumps([])
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editKey])

  // 右键菜单移组 / 重命名分组后，同步刷新当前打开的表单，避免后续改动把新分组覆盖回去
  const liveGroup = session ? sessions.find((item) => item.id === session.id)?.group : undefined
  useEffect(() => {
    if (liveGroup === undefined || dirty.current) return
    setForm((f) => (f.group === liveGroup ? f : { ...f, group: liveGroup }))
  }, [liveGroup])

  // 点过显示之后，密码一收起就藏回去。表单在收起动画里还挂着，不能留着明文
  useEffect(() => {
    if (liveEditing) return
    setShowSecret(false)
    setJumps((list) => (list.some((jump) => jump.showSecret) ? list.map((jump) => ({ ...jump, showSecret: false })) : list))
  }, [liveEditing])

  const set = <K extends keyof ReturnType<typeof empty>>(k: K, v: ReturnType<typeof empty>[K]) => {
    dirty.current = true
    setForm((f) => ({ ...f, [k]: v }))
  }

  const setRule = (index: number, patch: Partial<ForwardDraft>) => {
    dirty.current = true
    setForwards((list) => list.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)))
  }

  const setJump = (id: number, patch: Partial<JumpDraft>, persist = true) => {
    if (persist) dirty.current = true
    setJumps((list) => list.map((jump) => (jump.id === id ? { ...jump, ...patch } : jump)))
  }

  const addJump = () => {
    dirty.current = true
    const id = nextJumpID.current++
    setJumps((list) => [...list, newJumpDraft(id)])
  }

  const fillJumpFromSession = async (jumpId: number, sessionId: string) => {
    const picked = sessions.find((item) => item.id === sessionId)
    if (!picked || picked.id === session?.id) return
    let secret = ''
    if (!picked.useKey && picked.hasSecret) {
      try {
        secret = (await window.api.sessions.revealSecret(picked.id)) ?? ''
      } catch {
        secret = ''
      }
    }
    setJump(jumpId, {
      host: picked.host,
      port: String(picked.port || 22),
      username: picked.username,
      secret,
      secretReady: true,
      useKey: Boolean(picked.useKey),
      showSecret: false,
      sourceId: picked.id
    })
  }

  const moveJump = (id: number, offset: -1 | 1) => {
    dirty.current = true
    setJumps((list) => {
      const from = list.findIndex((jump) => jump.id === id)
      const to = from + offset
      if (from < 0 || to < 0 || to >= list.length) return list
      const next = [...list]
      const [jump] = next.splice(from, 1)
      next.splice(to, 0, jump)
      return next
    })
  }

  /** 全空的规则直接丢弃；任何一条端口不合法就整体跳过这次保存（静默，等用户继续改） */
  const collectForwards = (): ForwardRule[] | null => {
    const rules: ForwardRule[] = []
    for (const draft of forwards) {
      if (!draft.localPort.trim() && !draft.remotePort.trim()) continue
      const localPort = validPort(draft.localPort)
      const remotePort = validPort(draft.remotePort)
      if (localPort == null || remotePort == null) return null
      // 数据模型按监听/目标存：本地转发听本机，远程转发听服务器
      rules.push(
        draft.type === 'local'
          ? { type: 'local', listenPort: localPort, targetPort: remotePort }
          : { type: 'remote', listenPort: remotePort, targetPort: localPort }
      )
    }
    return rules
  }

  const collectJumps = (): SshHopInput[] | null => {
    const collected: SshHopInput[] = []
    for (const draft of jumps) {
      const host = draft.host.trim()
      const username = draft.username.trim()
      if (!host && !username && !draft.secret) continue
      const port = validPort(draft.port)
      if (!host || !username || port == null) return null
      collected.push({
        host,
        port,
        username,
        useKey: draft.useKey,
        secret: draft.useKey ? undefined : draft.secretReady ? draft.secret : draft.secret || undefined
      })
    }
    return collected
  }

  const autosave = async () => {
    if (!editing) return
    const name = form.name.trim()
    const host = form.host.trim()
    const username = form.username.trim()
    const port = validPort(form.port)
    if (!name || !host || !username || port == null) return
    const rules = collectForwards()
    if (!rules) return
    const nextJumps = collectJumps()
    if (!nextJumps) return
    const patch: SessionInput = {
      name,
      group: form.group.trim(),
      host,
      port,
      username,
      remark: session?.remark,
      secret: form.useKey || !form.secret ? undefined : form.secret,
      useKey: form.useKey,
      jumps: nextJumps,
      sshOptions: creating ? null : undefined,
      forwards: rules
    }
    if (session) {
      dirty.current = false
      await window.api.sessions.update(session.id, patch).catch(() => undefined)
      await loadSessions()
      return
    }
    // 新建：密码登录要等密码。密钥登录和 ssh 用户名@主机一样，不另指定私钥
    if (creatingRef.current) return
    if (!form.useKey && !form.secret) return
    creatingRef.current = true
    try {
      const created = (await window.api.sessions.create(patch)) as SessionConfig
      dirty.current = false
      // 切成编辑模式。表单里已经是这些值，跳过紧接着的那次初始化
      skipInit.current = `edit:${created.id}`
      setEditing({ action: 'edit', session: created })
      await loadSessions()
    } catch {
      /* 建失败就等下一次改动再试 */
    } finally {
      creatingRef.current = false
    }
  }

  // 任何字段改动后 600ms 防抖自动保存；表单再动就重置计时
  useEffect(() => {
    if (!dirty.current) return
    const timer = setTimeout(() => void autosave(), 600)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form, forwards, jumps])

  const connect = () => {
    if (!session) return
    // 每次都新开一扇终端，不复用已打开的。标题用表单里的名字：
    // 自动保存只刷新了主机列表，editing.session 还是打开面板时的那份。
    const name = form.name.trim() || session.name
    openSessionTab({ ...session, name }, true)
    setEditing(null)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between border-b px-3 py-2">
        <p className="text-[13px] font-medium text-muted-foreground">{creating ? '新建主机' : '主机信息'}</p>
        <button
          type="button"
          title="关闭"
          className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted-foreground/10 hover:text-foreground"
          onClick={() => setEditing(null)}
        >
          <ArrowRightToLine className="size-4" />
        </button>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <div className="grid gap-4 px-3 py-4">
          <div className="grid grid-cols-[1fr_6rem] gap-2.5">
            <IconInput
              icon={<Globe />}
              value={form.host}
              placeholder="IP 或主机名"
              onChange={(e) => set('host', e.target.value)}
            />
            <Input
              className="h-10"
              inputMode="numeric"
              placeholder="22"
              value={form.port}
              onChange={(e) => set('port', e.target.value.replace(/\D/g, ''))}
            />
          </div>
          <IconInput
            icon={<Tag />}
            value={form.name}
            placeholder="标签"
            onChange={(e) => set('name', e.target.value)}
          />
          <GroupField value={form.group} choices={groupChoices} onChange={(value) => set('group', value)} />
          <IconInput
            icon={<User />}
            value={form.username}
            placeholder="用户名"
            onChange={(e) => set('username', e.target.value)}
          />
          <SecretField
            value={form.secret}
            useKey={form.useKey}
            revealed={showSecret && !!liveEditing}
            onChange={(value) => set('secret', value)}
            onToggleReveal={() => setShowSecret((v) => !v)}
            onToggleKey={() => {
              dirty.current = true
              setForm((f) => ({ ...f, useKey: !f.useKey }))
            }}
          />

          {forwards.map((rule, index) => (
            <div key={index} className="grid gap-1">
              <div className="flex items-center gap-1.5">
                <Select
                  value={rule.type}
                  onValueChange={(value) => setRule(index, { type: value as ForwardType })}
                >
                  <SelectTrigger className="h-8 w-24 shrink-0 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="local">本地转发</SelectItem>
                    <SelectItem value="remote">远程转发</SelectItem>
                  </SelectContent>
                </Select>
                <Input
                  className="h-8 min-w-0 flex-1 text-xs"
                  type="number"
                  placeholder="本地端口"
                  value={rule.localPort}
                  onChange={(e) => setRule(index, { localPort: e.target.value })}
                />
                <Input
                  className="h-8 min-w-0 flex-1 text-xs"
                  type="number"
                  placeholder="远程端口"
                  value={rule.remotePort}
                  onChange={(e) => setRule(index, { remotePort: e.target.value })}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
                  title="删除这条映射"
                  onClick={() => {
                    dirty.current = true
                    setForwards((list) => list.filter((_, i) => i !== index))
                  }}
                >
                  <X className="size-3.5" />
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">{ruleHint[rule.type]}</p>
            </div>
          ))}
          <button
            type="button"
            className="flex h-9 w-full items-center justify-center gap-1.5 rounded-lg bg-muted text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
            onClick={() => {
              dirty.current = true
              setForwards((list) => [...list, emptyRule()])
            }}
          >
            <Plus className="size-3.5" />
            添加端口映射
          </button>

          <div className="grid gap-2.5">
            {jumps.length > 0 && (
              <p className="text-xs text-muted-foreground">按本机 → 第 1 跳 → 第 2 跳 → 目标主机的顺序排列</p>
            )}

            {jumps.map((jump, index) => (
              <div key={jump.id} className="grid gap-2.5 rounded-lg bg-muted/45 p-2.5">
                <div className="flex h-6 items-center justify-between">
                  <p className="text-xs font-medium text-muted-foreground">第 {index + 1} 跳</p>
                  <div className="flex items-center gap-0.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-6 text-muted-foreground hover:text-foreground"
                      title="上移"
                      disabled={index === 0}
                      onClick={() => moveJump(jump.id, -1)}
                    >
                      <ArrowUp className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-6 text-muted-foreground hover:text-foreground"
                      title="下移"
                      disabled={index === jumps.length - 1}
                      onClick={() => moveJump(jump.id, 1)}
                    >
                      <ArrowDown className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-6 text-muted-foreground hover:text-foreground"
                      title="删除这一跳"
                      onClick={() => {
                        dirty.current = true
                        setJumps((list) => list.filter((item) => item.id !== jump.id))
                      }}
                    >
                      <X className="size-3.5" />
                    </Button>
                  </div>
                </div>

                <div className="grid grid-cols-[1fr_5rem] gap-2">
                  <JumpHostField
                    host={jump.host}
                    pick={jump.pickHost && hostChoices.length > 0}
                    sourceId={jump.sourceId}
                    choices={hostChoices}
                    onHost={(host) => setJump(jump.id, { host, sourceId: '' })}
                    onToggle={() => setJump(jump.id, { pickHost: !jump.pickHost })}
                    onPick={(id) => void fillJumpFromSession(jump.id, id)}
                  />
                  <Input
                    className="h-10"
                    inputMode="numeric"
                    placeholder="22"
                    value={jump.port}
                    disabled={jump.pickHost && hostChoices.length > 0}
                    onChange={(e) => setJump(jump.id, { port: e.target.value.replace(/\D/g, ''), sourceId: '' })}
                  />
                </div>
                <IconInput
                  icon={<User />}
                  value={jump.username}
                  placeholder="跳板用户名"
                  disabled={jump.pickHost && hostChoices.length > 0}
                  onChange={(e) => setJump(jump.id, { username: e.target.value, sourceId: '' })}
                />
                <SecretField
                  value={jump.secret}
                  useKey={jump.useKey}
                  revealed={jump.showSecret && !!liveEditing}
                  locked={jump.pickHost && hostChoices.length > 0}
                  onChange={(value) => setJump(jump.id, { secret: value, secretReady: true })}
                  onToggleReveal={() => setJump(jump.id, { showSecret: !jump.showSecret }, false)}
                  onToggleKey={() => setJump(jump.id, { useKey: !jump.useKey })}
                />
              </div>
            ))}

            <button
              type="button"
              className="flex h-9 w-full items-center justify-center gap-1.5 rounded-lg bg-muted text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
              onClick={addJump}
            >
              <Plus className="size-3.5" />
              添加跳板机
            </button>
          </div>
        </div>
      </ScrollArea>
      <div className="shrink-0 border-t p-3">
        <button
          type="button"
          disabled={!session}
          className="h-10 w-full rounded-lg bg-primary font-medium text-primary-foreground transition hover:brightness-125 disabled:opacity-40"
          onClick={connect}
        >
          连接
        </button>
      </div>
    </div>
  )
}

/** 跳板主机：默认自己填。右边的开关打开后，这一格换成已有主机的下拉。 */
function JumpHostField(props: {
  host: string
  pick: boolean
  sourceId: string
  choices: SessionConfig[]
  onHost: (host: string) => void
  onToggle: () => void
  onPick: (id: string) => void
}) {
  const showToggle = props.choices.length > 0
  const selected = props.choices.some((item) => item.id === props.sourceId) ? props.sourceId : undefined
  return (
    <div className="relative">
      <span className="pointer-events-none absolute top-1/2 left-2.5 z-10 -translate-y-1/2 text-muted-foreground [&_svg]:size-4">
        <Globe />
      </span>
      {props.pick ? (
        <Select value={selected} onValueChange={props.onPick}>
          <SelectTrigger className="h-10 w-full pr-9 pl-8 data-[size=default]:h-10 [&>svg]:hidden">
            <SelectValue placeholder="跳板主机" />
          </SelectTrigger>
          <SelectContent align="start" nativeScroll className="max-h-60 w-(--radix-select-trigger-width)">
            {props.choices.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <Input
          className={cn('h-10 pl-8', showToggle && 'pr-9')}
          value={props.host}
          placeholder="跳板主机"
          onChange={(event) => props.onHost(event.target.value)}
        />
      )}
      {showToggle && (
        <button
          type="button"
          title={props.pick ? '自己填写' : '选择已有主机'}
          className={cn(
            'absolute top-1/2 right-1.5 z-10 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-muted-foreground/10 hover:text-foreground',
            props.pick && 'text-primary hover:text-primary'
          )}
          onClick={props.onToggle}
        >
          <Bookmark className="size-4" />
        </button>
      )}
    </div>
  )
}

/** 密码行：默认圆点，可复制、可显示，也可改用本机密钥。主机和跳板共用。 */
function SecretField(props: {
  value: string
  useKey: boolean
  revealed: boolean
  locked?: boolean
  onChange: (value: string) => void
  onToggleReveal: () => void
  onToggleKey: () => void
}) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="relative">
      <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground [&_svg]:size-4">
        <Lock />
      </span>
      <Input
        className={cn('h-10 pl-8', props.useKey ? 'pr-9' : 'pr-24')}
        type={props.revealed ? 'text' : 'password'}
        value={props.useKey ? '' : props.value}
        placeholder="密码"
        disabled={props.useKey || props.locked}
        onChange={(event) => props.onChange(event.target.value)}
      />
      {!props.useKey && (
        <button
          type="button"
          title="复制密码"
          disabled={!props.value || props.locked}
          className="absolute top-1/2 right-14.5 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-muted-foreground/10 hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
          onClick={() => {
            if (!props.value) return
            void navigator.clipboard.writeText(props.value).then(() => {
              setCopied(true)
              window.setTimeout(() => setCopied(false), 1500)
            })
          }}
        >
          {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
        </button>
      )}
      {!props.useKey && (
        <button
          type="button"
          title={props.revealed ? '隐藏密码' : '显示密码'}
          disabled={props.locked}
          className="absolute top-1/2 right-8 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-muted-foreground/10 hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
          onClick={props.onToggleReveal}
        >
          {props.revealed ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
        </button>
      )}
      <button
        type="button"
        title={props.useKey ? '改用密码' : '用密钥登录'}
        disabled={props.locked}
        className={cn(
          'absolute top-1/2 right-1.5 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-muted-foreground/10 hover:text-foreground disabled:pointer-events-none disabled:opacity-40',
          props.useKey && 'text-primary hover:text-primary'
        )}
        onClick={props.onToggleKey}
      >
        <KeyRound className="size-4" />
      </button>
    </div>
  )
}

/** 分组输入：可直接打新分组名，也可点右侧箭头选已有分组。 */
function GroupField(props: { value: string; choices: string[]; onChange: (value: string) => void }) {
  const showPick = props.choices.length > 0
  const current = props.value.trim()
  return (
    <div className="relative">
      <span className="pointer-events-none absolute top-1/2 left-2.5 z-10 -translate-y-1/2 text-muted-foreground [&_svg]:size-4">
        <Folder />
      </span>
      <Input
        className={cn('h-10 pl-8', showPick && 'pr-9')}
        value={props.value}
        placeholder="分组"
        onChange={(e) => props.onChange(e.target.value)}
      />
      {showPick && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              title="选择已有分组"
              className="absolute top-1/2 right-1.5 z-10 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-muted-foreground/10 hover:text-foreground"
            >
              <ChevronDown className="size-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-h-60 min-w-40">
            {props.choices.map((name) => (
              <DropdownMenuItem key={name} onClick={() => props.onChange(name)}>
                <Check className={cn('size-3.5', current !== name && 'opacity-0')} />
                <span className="truncate">{name}</span>
              </DropdownMenuItem>
            ))}
            {current && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => props.onChange('')}>
                  <X className="size-3.5" />
                  移至默认组
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
}

/** 输入框内嵌图标：图标在左，placeholder 是字段名，不再要上面的文字标签 */
function IconInput(props: React.ComponentProps<typeof Input> & { icon: React.ReactNode }) {
  const { icon, className, ...rest } = props
  return (
    <div className="relative">
      <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground [&_svg]:size-4">
        {icon}
      </span>
      <Input className={cn('h-10 pl-8', className)} {...rest} />
    </div>
  )
}
