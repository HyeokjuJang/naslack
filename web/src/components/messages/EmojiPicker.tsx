import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { cx } from '../../lib/format'
import { useStore } from '../../lib/store'

export const QUICK_EMOJI = ['👍', '❤️', '😂', '🎉', '👀', '🙏', '🔥', '✅']
const ALL = [
  '👍', '👎', '❤️', '😂', '🤣', '😊', '😍', '🥰', '😎', '🤔', '😮', '😢', '😭', '😡', '🙏', '👏',
  '🙌', '💪', '🎉', '🔥', '✨', '💯', '✅', '❌', '⚠️', '❓', '👀', '🚀', '💡', '📌', '📎', '📅',
  '⏰', '☕', '🍕', '🍺', '🏃', '🤝', '👋', '🙇', '😅', '🥲', '😴', '🤯', '🫡', '🫶', '💬', '📣',
]

/** 이모지 하나 그리기. ":name:" 이고 커스텀 이모지가 있으면 이미지로 */
export function Emoji({ value, className }: { value: string; className?: string }) {
  const url = useStore((s) => (/^:[^:\s]+:$/.test(value) ? s.emoji[value.slice(1, -1)] : undefined))
  if (url) return <img src={url} alt={value} title={value} className={cx('inline-block h-[1.2em] w-auto align-text-bottom', className)} />
  return <span className={className}>{value}</span>
}

export function EmojiPicker({ onPick, onClose, className }: { onPick: (e: string) => void; onClose: () => void; className?: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const custom = useStore((s) => s.emoji)
  const [filter, setFilter] = useState('')
  const nav = useNavigate()
  useEffect(() => {
    const h = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && onClose()
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [onClose])
  const names = Object.keys(custom).filter((n) => n.includes(filter.toLowerCase()))
  return (
    <div ref={ref} className={cx('absolute z-40 bg-white border border-slate-200 rounded-lg shadow-lg p-2 w-72', className)}>
      {Object.keys(custom).length > 0 && (
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="커스텀 이모지 검색"
          className="w-full mb-1.5 border border-slate-200 rounded px-2 py-1 text-xs outline-none focus:border-indigo-400"
        />
      )}
      {!filter && (
        <div className="grid grid-cols-8 gap-0.5">
          {ALL.map((e) => (
            <button key={e} onClick={() => onPick(e)} className="text-xl h-8 rounded hover:bg-slate-100">
              {e}
            </button>
          ))}
        </div>
      )}
      {names.length > 0 && (
        <>
          <div className="text-[11px] font-semibold text-slate-400 mt-2 mb-1">우리 회사 이모지</div>
          <div className="grid grid-cols-8 gap-0.5 max-h-40 overflow-y-auto">
            {names.map((n) => (
              <button key={n} onClick={() => onPick(`:${n}:`)} title={`:${n}:`} className="h-8 rounded hover:bg-slate-100 flex items-center justify-center">
                <img src={custom[n]} alt={n} className="max-h-6 max-w-6" />
              </button>
            ))}
          </div>
        </>
      )}
      <button
        onClick={() => {
          onClose()
          nav('/c/directory?tab=emoji')
        }}
        className="mt-1.5 w-full text-left text-[11px] text-slate-400 hover:text-indigo-600"
      >
        + 이모지 추가하기
      </button>
    </div>
  )
}
