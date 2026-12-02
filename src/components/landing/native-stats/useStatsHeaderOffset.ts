import { useLayoutEffect, useRef } from 'react'

export function useStatsHeaderOffset() {
  const sectionRef = useRef<HTMLElement>(null)

  useLayoutEffect(() => {
    const section = sectionRef.current
    const header = document.querySelector('header')
    if (!section || !header) return

    const updateOffsets = () => {
      section.style.setProperty('--stats-header-height', `${header.getBoundingClientRect().height}px`)
    }
    updateOffsets()
    const observer = new ResizeObserver(updateOffsets)
    observer.observe(header)
    return () => observer.disconnect()
  }, [])

  return sectionRef
}
