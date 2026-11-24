import { useLayoutEffect, useRef } from 'react'

/** Keep a collapsed file's heading visible without moving the sidebar shell. */
export function useFileCollapse(open: boolean, onToggle: () => void) {
  const fileRef = useRef<HTMLLIElement | null>(null)
  const headerRef = useRef<HTMLDivElement>(null)
  const anchor = useRef<{ scroller: HTMLElement; top: number } | null>(null)

  const collapse = () => {
    if (!open) return
    const header = headerRef.current
    const scroller = fileRef.current?.closest<HTMLElement>('[data-review-scroll]')
    if (header && scroller) {
      anchor.current = {
        scroller,
        top: Math.max(0, header.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientTop),
      }
    }
    onToggle()
  }

  useLayoutEffect(() => {
    if (open || !anchor.current) return
    const { scroller, top } = anchor.current
    anchor.current = null
    const header = headerRef.current
    if (!header || !scroller.isConnected) return
    scroller.scrollTop += header.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientTop - top
    const trigger = header.matches('[role="button"]')
      ? header
      : header.querySelector<HTMLElement>('button[aria-expanded]')
    trigger?.focus({ preventScroll: true })
  }, [open])

  return { fileRef, headerRef, collapse, toggle: () => open ? collapse() : onToggle() }
}
