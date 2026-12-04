import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import type { CaptureDone } from '../terminal/captureView'

function pngBase64ToBlob(base64: string): Blob {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new Blob([bytes], { type: 'image/png' })
}

/** 截图完成后的确认。失败时直接说明原因。可以打开文件所在目录，或把图片复制到剪贴板。 */
export function CaptureDialog(props: { shot: CaptureDone | null; error?: string | null; onClose: () => void }) {
  const file = props.shot?.paths.at(-1) ?? ''
  const [pngBase64, setPngBase64] = useState('')
  const preview = pngBase64 ? `data:image/png;base64,${pngBase64}` : ''
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    setCopied(false)
    setError('')
    setPngBase64('')
    if (!file) return
    let cancelled = false
    void window.api.capture.read(file).then(
      (png) => {
        if (!cancelled) setPngBase64(png)
      },
      (e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      }
    )
    return () => {
      cancelled = true
    }
  }, [file])

  const reveal = async () => {
    setError('')
    try {
      await window.api.capture.reveal(file)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const copy = async () => {
    setError('')
    try {
      const raw = pngBase64 || (await window.api.capture.read(file))
      if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        try {
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBase64ToBlob(raw) })])
          setCopied(true)
          return
        } catch {
          // WebView 剪贴板不可用时退回系统实现
        }
      }
      await window.api.capture.copy(file)
      setCopied(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const count = props.shot?.paths.length ?? 0
  const name = file.split(/[/\\]/).pop() ?? file

  if (props.error) {
    return (
      <Dialog open onOpenChange={(open) => !open && props.onClose()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>截图没有完成</DialogTitle>
            <DialogDescription>{props.error}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button onClick={props.onClose}>知道了</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    )
  }

  return (
    <Dialog open={props.shot !== null} onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>截图已保存</DialogTitle>
          <DialogDescription>
            {count > 1 ? `共 ${count} 张，下面是最后一张。` : '已经保存到截图目录。'}
            {props.shot?.note ? ` ${props.shot.note}` : ''}
          </DialogDescription>
        </DialogHeader>
        {preview && (
          <img src={preview} alt="" className="max-h-56 w-full rounded-md border bg-muted object-contain" />
        )}
        <p className="truncate font-mono text-[11px] text-muted-foreground" title={file}>
          {name}
        </p>
        {error && <p className="text-xs text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={() => void reveal()}>
            打开所在目录
          </Button>
          <Button onClick={() => void copy()}>{copied ? '已复制' : '复制图片'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
