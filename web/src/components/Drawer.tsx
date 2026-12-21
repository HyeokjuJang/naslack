import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { cx } from '../lib/format'

/**
 * 폰에서 왼쪽 메뉴를 띄우는 서랍 (슬랙 모바일처럼 화면 위에 겹쳐 미끄러져 나온다).
 * 바깥(어두운 곳)을 누르거나, 왼쪽으로 밀거나, Esc 로 닫힌다.
 */
export function Drawer({ open, onClose, children, className }: { open: boolean; onClose: () => void; children: React.ReactNode; className?: string }) {
  const [mounted, setMounted] = useState(open)
  const [shown, setShown] = useState(false)
  const [dx, setDx] = useState(0)
  const start = useRef<{ x: number; y: number; horizontal: boolean | null } | null>(null)

  useEffect(() => {
    if (open) {
      setMounted(true)
      // 처음 그린 다음 프레임에 열어야 미끄러지는 효과가 보인다
      const r = requestAnimationFrame(() => requestAnimationFrame(() => setShown(true)))
      return () => cancelAnimationFrame(r)
    }
    setShown(false)
    const t = setTimeout(() => setMounted(false), 220)
    return () => clearTimeout(t)
  }, [open])

  useEffect(() => {
    if (!open) return
    const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', h)
    // 뒤의 화면이 같이 스크롤되지 않게
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', h)
      document.body.style.overflow = prev
    }
  }, [open, onClose])

  if (!mounted) return null
  return createPortal(
    <div className="fixed inset-0 z-50">
      <div className={cx('absolute inset-0 bg-black/50 transition-opacity duration-200', shown ? 'opacity-100' : 'opacity-0')} onClick={onClose} />
      <div
        className={cx(
          'absolute inset-y-0 left-0 w-[85vw] max-w-sm bg-white shadow-2xl rounded-r-2xl overflow-hidden flex flex-col pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]',
          dx === 0 && 'transition-transform duration-200 ease-out',
          shown ? 'translate-x-0' : '-translate-x-full',
          className,
        )}
        style={dx < 0 ? { transform: `translateX(${dx}px)` } : undefined}
        onTouchStart={(e) => {
          const t = e.touches[0]
          start.current = { x: t.clientX, y: t.clientY, horizontal: null }
        }}
        onTouchMove={(e) => {
          const s = start.current
          if (!s) return
          const t = e.touches[0]
          const mx = t.clientX - s.x
          const my = t.clientY - s.y
          // 처음 움직임이 가로인지 세로인지 보고, 세로면 안쪽 스크롤에 맡긴다
          if (s.horizontal === null && (Math.abs(mx) > 8 || Math.abs(my) > 8)) s.horizontal = Math.abs(mx) > Math.abs(my)
          if (s.horizontal) setDx(Math.min(0, mx))
        }}
        onTouchEnd={() => {
          if (dx < -70) onClose()
          setDx(0)
          start.current = null
        }}
      >
        {children}
      </div>
    </div>,
    document.body,
  )
}
