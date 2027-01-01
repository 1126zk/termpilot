import { useEffect, useSyncExternalStore } from 'react'
import { RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import type { NetworkReport } from '../../../../shared/types'
import { useAppStore } from '../../stores/useAppStore'

function errText(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e)
  return message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
}

function formatMs(ms: number): string {
  if (ms < 0) return '—'
  if (ms < 10) return `${ms.toFixed(1)} ms`
  return `${Math.round(ms)} ms`
}

function formatRange(report: NetworkReport | null): string {
  if (!report || report.latencyMinMs < 0 || report.latencyMaxMs < 0) return '—'
  return `${formatMs(report.latencyMinMs)}～${formatMs(report.latencyMaxMs)}`
}

function formatTimeouts(report: NetworkReport | null): string {
  if (!report || report.probesSent <= 0) return '—'
  return `${report.probesFailed}/${report.probesSent}`
}

function formatSampleRetrans(report: NetworkReport | null, compact = false): string {
  if (!report || !report.tcpAvailable || report.sampleSegments === 0) return '—'
  const pct = (report.sampleRetrans * 100) / report.sampleSegments
  const counts = `${report.sampleRetrans}/${report.sampleSegments}`
  return compact ? `${counts}（${pct.toFixed(1)}%）` : `${counts} 段（${pct.toFixed(1)}%）`
}

function formatSampleRetransReason(report: NetworkReport): string {
  const pct = (report.sampleRetrans * 100) / report.sampleSegments
  return `${pct.toFixed(1)}%，${report.sampleRetrans}/${report.sampleSegments} 段`
}

function formatTotalRetrans(report: NetworkReport | null): string {
  if (!report || !report.tcpAvailable || report.totalSegments === 0) return ''
  const pct = (report.totalRetrans * 100) / report.totalSegments
  return `累计重传 ${report.totalRetrans}/${report.totalSegments} 段（${pct.toFixed(1)}%）`
}

function retransHelp(report: NetworkReport): string {
  if (report.viaJump) return '跳板连接不统计末跳 TCP 重传'
  if (!report.tcpAvailable) return '服务端不支持 ss 重传统计'
  return formatTotalRetrans(report)
}

function formatWhen(at?: number): string {
  if (!at) return ''
  const date = new Date(at)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`
}

function formatTime(at: number): string {
  const date = new Date(at)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`
}

type Tone = 'good' | 'warn' | 'bad' | 'unknown'
type MetricTone = 'normal' | 'warn' | 'bad'
type MetricTones = {
  timeout: MetricTone
  median: MetricTone
  p95: MetricTone
  jitter: MetricTone
  retrans: MetricTone
}
type Assessment = { label: string; reason: string; tone: Tone }

function metricTones(report: NetworkReport): MetricTones {
  const failRate = report.probesSent > 0 ? report.probesFailed / report.probesSent : 0
  const timeout: MetricTone =
    report.probesFailed >= 2 || failRate >= 0.1 ? 'bad' : report.probesFailed > 0 ? 'warn' : 'normal'

  const median: MetricTone =
    report.latencyMs < 0 ? 'normal' : report.latencyMs >= 250 ? 'bad' : report.latencyMs >= 120 ? 'warn' : 'normal'

  const p95Val = report.latencyP95Ms >= 0 ? report.latencyP95Ms : report.latencyMs
  const p95: MetricTone = p95Val < 0 ? 'normal' : p95Val >= 450 ? 'bad' : p95Val >= 250 ? 'warn' : 'normal'

  const tailSpread = report.latencyMinMs >= 0 ? Math.max(0, p95Val - report.latencyMinMs) : 0
  const jitter: MetricTone =
    report.jitterMs >= 60 || tailSpread >= 200
      ? 'bad'
      : report.jitterMs >= 20 || tailSpread >= 80
        ? 'warn'
        : 'normal'

  let retrans: MetricTone = 'normal'
  if (report.tcpAvailable && report.sampleSegments > 0) {
    const retransRate = report.sampleRetrans / report.sampleSegments
    const severeRetrans = report.sampleSegments >= 20 && report.sampleRetrans >= 3 && retransRate >= 0.05
    const cautionRetrans =
      (report.sampleSegments >= 20 && report.sampleRetrans >= 2 && retransRate >= 0.015) ||
      (report.sampleSegments < 20 && report.sampleRetrans >= 3)
    if (severeRetrans) retrans = 'bad'
    else if (cautionRetrans) retrans = 'warn'
  }

  return { timeout, median, p95, jitter, retrans }
}

function assess(report: NetworkReport | null): Assessment {
  if (!report || (report.samples === 0 && report.probesFailed === 0)) {
    return { label: '无法完整判断', reason: '没有采到有效的延迟数据', tone: 'unknown' }
  }
  if (report.samples === 0 && report.probesFailed > 0) {
    return { label: '卡', reason: `探测全部超时（${formatTimeouts(report)}）`, tone: 'bad' }
  }

  const tones = metricTones(report)
  const severe: string[] = []
  const caution: string[] = []

  if (tones.timeout === 'bad') {
    severe.push(`探测超时（${formatTimeouts(report)}）`)
  } else if (tones.timeout === 'warn') {
    caution.push(`出现 ${report.probesFailed} 次探测超时`)
  }

  const med = formatMs(report.latencyMs)
  const p95Val = report.latencyP95Ms >= 0 ? report.latencyP95Ms : report.latencyMs
  const p95Str = formatMs(p95Val)
  if (tones.median === 'bad' && tones.p95 === 'bad') {
    severe.push(`延迟高（中位 ${med}，P95 ${p95Str}）`)
  } else if (tones.median === 'bad') {
    severe.push(`基础延迟高（中位 ${med}，P95 ${p95Str}）`)
  } else if (tones.p95 === 'bad') {
    severe.push(`偶发高延迟（P95 ${p95Str}，中位 ${med}）`)
  } else if (tones.median === 'warn' && tones.p95 === 'warn') {
    caution.push(`延迟偏高（中位 ${med}，P95 ${p95Str}）`)
  } else if (tones.median === 'warn') {
    caution.push(`基础延迟偏高（中位 ${med}，P95 ${p95Str}）`)
  } else if (tones.p95 === 'warn') {
    caution.push(`偶发延迟偏高（P95 ${p95Str}，中位 ${med}）`)
  }

  if (tones.jitter === 'bad') {
    severe.push(`延迟波动大（抖动 ${formatMs(report.jitterMs)}）`)
  } else if (tones.jitter === 'warn') {
    caution.push(`延迟有波动（抖动 ${formatMs(report.jitterMs)}）`)
  }

  if (tones.retrans === 'bad') {
    severe.push(`下行重传严重（${formatSampleRetransReason(report)}）`)
  } else if (tones.retrans === 'warn') {
    caution.push(`下行出现重传（${formatSampleRetransReason(report)}）`)
  }

  if (severe.length > 0) {
    return { label: '卡', reason: [...severe, ...caution].join('；'), tone: 'bad' }
  }
  if (caution.length > 0) {
    return { label: '可能卡', reason: caution.join('；'), tone: 'warn' }
  }
  return {
    label: '不卡',
    reason: `中位延迟 ${med}，波动小，无超时`,
    tone: 'good'
  }
}

const metricToneClass: Record<MetricTone, string> = {
  normal: '',
  warn: 'font-medium text-amber-500',
  bad: 'font-medium text-destructive'
}

const toneText: Record<Tone, string> = {
  good: 'text-primary',
  warn: 'text-amber-500',
  bad: 'text-destructive',
  unknown: 'text-muted-foreground'
}

const toneBox: Record<Tone, string> = {
  good: 'border-primary/30 bg-primary/5',
  warn: 'border-amber-500/30 bg-amber-500/5',
  bad: 'border-destructive/40 bg-destructive/5',
  unknown: 'bg-muted/20'
}

const columns = [
  { label: '时间', help: '本次检测完成的时间' },
  { label: '中位延迟', help: '本机到目标主机端到端 SSH 往返延迟的中位数（P50）' },
  { label: 'P95', help: '95% 探针低于此延迟，反映偶发卡顿与长尾抖动' },
  { label: '范围', help: '本次多次探测的最低与最高 RTT' },
  { label: '抖动', help: '相邻探针 RTT 差值的平均值，越大越不稳定' },
  { label: '超时', help: '单次探测超过 2.5 秒未响应的次数 / 总探测次数' },
  { label: 'TCP 重传', help: '直连 Linux 主机时，测试期间服务端下行 TCP 重传段 / 发送段' },
  { label: '结论', help: '综合中位延迟、P95、抖动、超时与下行重传判断' }
]

function HeaderCell({ label, help }: { label: string; help: string }) {
  return (
    <th scope="col" className="px-2 py-2 font-medium">
      <Tooltip delayDuration={1000}>
        <TooltipTrigger asChild>
          <span tabIndex={0} className="outline-none">
            {label}
          </span>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="start" sideOffset={4} className="w-max max-w-none whitespace-nowrap">
          {help}
        </TooltipContent>
      </Tooltip>
    </th>
  )
}

type NetworkState = {
  sessionId: string
  report: NetworkReport | null
  histories: Record<string, NetworkReport[]>
  running: boolean
  ratio: number
}

let snapshot: NetworkState = {
  sessionId: '',
  report: null,
  histories: {},
  running: false,
  ratio: 0
}

const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function patch(next: Partial<NetworkState>) {
  snapshot = { ...snapshot, ...next }
  listeners.forEach((listener) => listener())
}

function useNetworkState() {
  return useSyncExternalStore(subscribe, () => snapshot, () => snapshot)
}

async function run() {
  const current = snapshot
  if (!current.sessionId || current.running) return
  let settled = false
  patch({ running: true, ratio: 0, report: null })
  const off = window.api.sessions.onNetworkProgress(current.sessionId, (tick) => {
    if (settled || !snapshot.running) return
    patch({ report: tick.report, ratio: Math.max(0, Math.min(1, tick.ratio)) })
  })
  try {
    const result = await window.api.sessions.network(current.sessionId)
    settled = true
    const history = snapshot.histories[current.sessionId] ?? []
    patch({
      report: result,
      ratio: 1,
      histories: { ...snapshot.histories, [current.sessionId]: [result, ...history] }
    })
  } catch (e) {
    settled = true
    useAppStore.getState().setNotice(errText(e))
    patch({ report: null })
  } finally {
    off()
    patch({ running: false })
  }
}

export function NetworkTool() {
  const sessions = useAppStore((s) => s.sessions)
  const { sessionId, report, histories, running, ratio } = useNetworkState()

  useEffect(() => {
    if (sessionId && !sessions.some((s) => s.id === sessionId)) patch({ sessionId: '', report: null })
  }, [sessions, sessionId])

  const history = histories[sessionId] ?? []
  const shown = report ?? history[0] ?? null
  const assessment = assess(shown)
  const when = formatWhen(shown?.at)

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-3">
        <Select
          value={sessionId || undefined}
          onValueChange={(id) => {
            if (id === snapshot.sessionId || snapshot.running) return
            patch({ sessionId: id, report: null, ratio: 0 })
          }}
        >
          <SelectTrigger className="w-52">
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
        <span className="flex-1 text-center text-sm whitespace-nowrap tabular-nums text-muted-foreground">{when}</span>
        <Button
          type="button"
          size="sm"
          className="h-8 w-48 shrink-0 gap-1.5"
          disabled={!sessionId || running}
          onClick={() => void run()}
        >
          {running && <RefreshCw className="size-3.5 animate-spin" />}
          本机到服务器
        </Button>
      </div>
      <div className={cn('h-1.5 overflow-hidden rounded-full bg-muted', !running && 'invisible')}>
        <div
          className="h-full rounded-full bg-primary transition-[width] duration-300 ease-out"
          style={{ width: `${Math.round((running ? ratio : 0) * 100)}%` }}
        />
      </div>
      {shown && (
        <div className={cn('rounded-lg border px-4 py-3', toneBox[assessment.tone])}>
          <div className={cn('text-lg font-medium', toneText[assessment.tone])}>{assessment.label}</div>
          <div className="mt-1 text-sm text-muted-foreground">{assessment.reason}</div>
        </div>
      )}
      {history.length > 0 && (
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-left text-sm">
            <thead className="border-b text-muted-foreground">
              <tr>
                {columns.map((column) => (
                  <HeaderCell key={column.label} {...column} />
                ))}
              </tr>
            </thead>
            <tbody>
              {history.map((item) => {
                const result = assess(item)
                const tones = metricTones(item)
                const retransTip = retransHelp(item)
                return (
                  <tr key={item.at} className="border-b last:border-0 hover:bg-muted/30">
                    <td className="px-2 py-2 whitespace-nowrap tabular-nums">{formatTime(item.at)}</td>
                    <td className={cn('px-2 py-2 whitespace-nowrap tabular-nums', metricToneClass[tones.median])}>
                      {formatMs(item.latencyMs)}
                    </td>
                    <td className={cn('px-2 py-2 whitespace-nowrap tabular-nums', metricToneClass[tones.p95])}>
                      {formatMs(item.latencyP95Ms)}
                    </td>
                    <td className="px-2 py-2 whitespace-nowrap tabular-nums">{formatRange(item)}</td>
                    <td className={cn('px-2 py-2 whitespace-nowrap tabular-nums', metricToneClass[tones.jitter])}>
                      {formatMs(item.jitterMs)}
                    </td>
                    <td className={cn('px-2 py-2 whitespace-nowrap tabular-nums', metricToneClass[tones.timeout])}>
                      {formatTimeouts(item)}
                    </td>
                    <td className={cn('px-2 py-2 whitespace-nowrap tabular-nums', metricToneClass[tones.retrans])}>
                      {retransTip ? (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <span tabIndex={0} className="cursor-help outline-none">
                              {formatSampleRetrans(item, true)}
                            </span>
                          </TooltipTrigger>
                          <TooltipContent side="top" sideOffset={4} className="w-max max-w-none whitespace-nowrap">
                            {retransTip}
                          </TooltipContent>
                        </Tooltip>
                      ) : (
                        formatSampleRetrans(item, true)
                      )}
                    </td>
                    <td className={cn('px-2 py-2 whitespace-nowrap font-medium', toneText[result.tone])}>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span tabIndex={0} className="cursor-help outline-none">
                            {result.label}
                          </span>
                        </TooltipTrigger>
                        <TooltipContent side="top" sideOffset={4} className="w-max max-w-none whitespace-nowrap">
                          {result.reason}
                        </TooltipContent>
                      </Tooltip>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
