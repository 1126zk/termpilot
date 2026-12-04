const COPY_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="size-3.5"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>'

const CHECK_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="size-3.5"><path d="M20 6 9 17l-5-5"/></svg>'

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  }
}

/**
 * 给 Markdown 渲染出的普通代码块右上角挂复制按钮。
 * 按钮挂在 pre 外层容器上，代码横向滚动时不会跟着滚走；默认隐藏，悬停代码块出现。
 */
export function mountCodeCopyButtons(root: HTMLElement): void {
  const blocks = Array.from(root.querySelectorAll<HTMLElement>('pre'))
  for (const pre of blocks) {
    if (pre.closest('.md-code-block')) continue
    if (pre.querySelector('code.language-mermaid')) continue
    const parent = pre.parentNode
    if (!parent) continue

    const wrapper = document.createElement('div')
    wrapper.className = 'md-code-block group/code relative'
    parent.insertBefore(wrapper, pre)
    wrapper.appendChild(pre)

    const button = document.createElement('button')
    button.type = 'button'
    button.title = '复制代码'
    button.setAttribute('aria-label', '复制代码')
    button.className =
      'absolute top-2 right-2 flex size-7 items-center justify-center rounded-md border border-border/60 bg-card/90 text-muted-foreground opacity-0 shadow-sm transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/code:opacity-100 data-[copied=1]:text-primary data-[copied=1]:opacity-100'
    button.innerHTML = COPY_ICON

    let timer: number | undefined
    button.addEventListener('click', () => {
      const code = pre.querySelector('code')
      const text = (code?.textContent ?? pre.textContent ?? '').replace(/\r?\n$/, '')
      void copyText(text).then((ok) => {
        if (!ok) return
        button.dataset.copied = '1'
        button.title = '已复制'
        button.setAttribute('aria-label', '已复制')
        button.innerHTML = CHECK_ICON
        window.clearTimeout(timer)
        timer = window.setTimeout(() => {
          delete button.dataset.copied
          button.title = '复制代码'
          button.setAttribute('aria-label', '复制代码')
          button.innerHTML = COPY_ICON
        }, 1500)
      })
    })

    wrapper.appendChild(button)
  }
}
