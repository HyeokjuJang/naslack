// 영상 공용 조각: 색, 창 틀, 아이콘, 등장 애니메이션
import type { CSSProperties, ReactNode } from 'react'
import { interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion'

export const C = {
  bg: '#f8f7f4',
  bgAlt: '#f1efea',
  surface: '#ffffff',
  ink: '#1f1a3d',
  text: '#2b2940',
  muted: '#65627a',
  line: '#e4e1d9',
  accent: '#4f46e5',
  accentSoft: '#eceeff',
  good: '#16865a',
  bad: '#b4452f',
  mark: '#fde68a',
}

export const FONT = '"Pretendard", "Apple SD Gothic Neo", "SF Pro Display", -apple-system, "Helvetica Neue", sans-serif'

/** 0→1 부드러운 등장 (프레임 단위 지연) */
export function useIn(delay = 0, damping = 200) {
  const frame = useCurrentFrame()
  const { fps } = useVideoConfig()
  return spring({ frame: frame - delay, fps, config: { damping } })
}

/** 아래에서 떠오르며 나타나기 */
export function Rise({ delay = 0, children, style }: { delay?: number; children: ReactNode; style?: CSSProperties }) {
  const p = useIn(delay)
  return <div style={{ opacity: p, transform: `translateY(${(1 - p) * 24}px)`, ...style }}>{children}</div>
}

/** 장면 맨 위의 큰 제목 */
export function Headline({ text, sub, delay = 0 }: { text: string; sub?: string; delay?: number }) {
  return (
    <div style={{ position: 'absolute', top: 70, left: 0, right: 0, textAlign: 'center', fontFamily: FONT }}>
      <Rise delay={delay}>
        <div style={{ fontSize: 62, fontWeight: 800, color: C.ink, letterSpacing: '-0.03em' }}>{text}</div>
      </Rise>
      {sub && (
        <Rise delay={delay + 8}>
          <div style={{ fontSize: 28, color: C.muted, marginTop: 14 }}>{sub}</div>
        </Rise>
      )}
    </div>
  )
}

/** 앱 창 틀 */
export function Win({ title, children, style }: { title?: string; children: ReactNode; style?: CSSProperties }) {
  return (
    <div
      style={{
        background: C.surface,
        borderRadius: 22,
        border: `1px solid ${C.line}`,
        boxShadow: '0 30px 80px rgba(31,26,61,0.14), 0 4px 14px rgba(31,26,61,0.06)',
        overflow: 'hidden',
        fontFamily: FONT,
        ...style,
      }}
    >
      <div style={{ height: 46, display: 'flex', alignItems: 'center', gap: 9, padding: '0 18px', background: C.bgAlt, borderBottom: `1px solid ${C.line}` }}>
        {['#ff5f57', '#febc2e', '#28c840'].map((c) => (
          <div key={c} style={{ width: 13, height: 13, borderRadius: 7, background: c }} />
        ))}
        {title && <div style={{ marginLeft: 14, fontSize: 18, color: C.muted, fontWeight: 600 }}>{title}</div>}
      </div>
      {children}
    </div>
  )
}

const PATHS: Record<string, string> = {
  film: 'M4 5h16v14H4zM8 5v14M16 5v14M4 9h4M4 15h4M16 9h4M16 15h4',
  file: 'M6 3h8l4 4v14H6zM14 3v4h4',
  doc: 'M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6',
  slides: 'M3 5h18v12H3zM8 21l4-4 4 4M7 9h7M7 13h10',
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 9.5a1.5 1.5 0 1 0 0-.01',
  mic: 'M12 3a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3zM5 11a7 7 0 0 0 14 0M12 18v3',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16.5 16.5L21 21',
  play: 'M8 5l11 7-11 7z',
  down: 'M12 4v12M6 11l6 6 6-6M5 20h14',
}

export function Icon({ name, size = 28, color = C.ink, stroke = 2 }: { name: string; size?: number; color?: string; stroke?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={stroke} strokeLinecap="round" strokeLinejoin="round">
      <path d={PATHS[name] ?? PATHS.file} />
    </svg>
  )
}

/** 0..1 진행 막대 */
export function Bar({ p, color = C.accent, h = 12 }: { p: number; color?: string; h?: number }) {
  return (
    <div style={{ height: h, borderRadius: h, background: C.bgAlt, overflow: 'hidden' }}>
      <div style={{ width: `${Math.max(0, Math.min(1, p)) * 100}%`, height: '100%', background: color, borderRadius: h }} />
    </div>
  )
}

/** 글자를 하나씩 쳐 넣는 효과 */
export function useTyped(text: string, start: number, perChar = 1.6) {
  const frame = useCurrentFrame()
  const n = Math.floor(interpolate(frame - start, [0, text.length * perChar], [0, text.length], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }))
  return text.slice(0, n)
}

export const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const
