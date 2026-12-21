// 장면들: 불편 → 소개 → NAS · 영상 → 검색 → 화상회의 → 마무리
import { AbsoluteFill, Img, interpolate, staticFile, useCurrentFrame } from 'remotion'
import type { Strings } from './strings'
import { Bar, C, FONT, Headline, Icon, Rise, Win, clamp, useIn, useTyped } from './ui'

const Bg = ({ children }: { children: React.ReactNode }) => (
  <AbsoluteFill style={{ background: `radial-gradient(1200px 700px at 50% 0%, #ffffff 0%, ${C.bg} 60%, ${C.bgAlt} 100%)`, fontFamily: FONT, color: C.text }}>
    {children}
  </AbsoluteFill>
)

// ───────── 1. 불편 ─────────
export function Pain({ s }: { s: Strings }) {
  const frame = useCurrentFrame()
  const spin = frame * 9
  const typed = useTyped(s.pain.search[1], 120, 2)
  const noResult = frame > 120 + s.pain.search[1].length * 2 + 12
  const dl = interpolate(frame, [200, 340], [0.03, 0.07], clamp)
  const card = (delay: number, label: string, body: React.ReactNode, caption: string) => (
    <Rise delay={delay} style={{ width: 520 }}>
      <Win title={label} style={{ height: 380 }}>
        <div style={{ padding: 28, height: 334, boxSizing: 'border-box', display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>{body}</div>
      </Win>
      <div style={{ textAlign: 'center', marginTop: 26, fontSize: 32, fontWeight: 700, color: C.bad }}>{caption}</div>
    </Rise>
  )
  return (
    <Bg>
      <Headline text={s.pain.h} />
      <div style={{ position: 'absolute', top: 300, left: 0, right: 0, display: 'flex', justifyContent: 'center', gap: 44 }}>
        {card(
          30,
          s.pain.video[0],
          <div>
            <div style={{ height: 200, borderRadius: 14, background: 'linear-gradient(135deg,#2b2940,#4a4570)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <div style={{ width: 64, height: 64, borderRadius: 32, border: '7px solid rgba(255,255,255,0.25)', borderTopColor: '#fff', transform: `rotate(${spin}deg)` }} />
            </div>
            <div style={{ marginTop: 18, display: 'flex', justifyContent: 'space-between', fontSize: 22, color: C.muted }}>
              <span>{s.pain.video[1]}</span>
              <span>{s.pain.video[2]}</span>
            </div>
            <div style={{ marginTop: 10 }}><Bar p={0.12} color={C.muted} h={8} /></div>
          </div>,
          s.pain.cap[0],
        )}
        {card(
          100,
          s.pain.search[0],
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, border: `2px solid ${C.line}`, borderRadius: 14, padding: '16px 18px', fontSize: 26 }}>
              <Icon name="search" color={C.muted} />
              <span>{typed}<span style={{ opacity: frame % 30 < 15 ? 1 : 0, color: C.accent }}>|</span></span>
            </div>
            <div style={{ marginTop: 34, textAlign: 'center', opacity: noResult ? 1 : 0 }}>
              <div style={{ fontSize: 40, fontWeight: 800, color: C.ink }}>{s.pain.search[2]}</div>
              <div style={{ fontSize: 22, color: C.muted, marginTop: 12 }}>{s.pain.search[3]}</div>
            </div>
          </div>,
          s.pain.cap[1],
        )}
        {card(
          180,
          s.pain.file[0],
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
              <div style={{ width: 64, height: 64, borderRadius: 14, background: C.accentSoft, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <Icon name="down" color={C.accent} size={34} />
              </div>
              <div style={{ fontSize: 24, fontWeight: 700, color: C.ink }}>{s.pain.file[1]}</div>
            </div>
            <div style={{ marginTop: 34 }}><Bar p={dl} color={C.muted} h={14} /></div>
            <div style={{ marginTop: 16, display: 'flex', justifyContent: 'space-between', fontSize: 22, color: C.muted }}>
              <span>{Math.round(dl * 100)}%</span>
              <span>{s.pain.file[2]}</span>
            </div>
          </div>,
          s.pain.cap[2],
        )}
      </div>
    </Bg>
  )
}

// ───────── 2. 소개 ─────────
export function Title({ s }: { s: Strings }) {
  const parts = s.title.parts
  const name = useIn(62)
  return (
    <Bg>
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 28 }}>
          {parts.map((p, i) => (
            <div key={p} style={{ display: 'flex', alignItems: 'center', gap: 28 }}>
              {i > 0 && (
                <Rise delay={i * 14 - 4}>
                  <div style={{ fontSize: 72, fontWeight: 300, color: C.muted }}>+</div>
                </Rise>
              )}
              <Rise delay={i * 14}>
                <div
                  style={{
                    fontSize: 76,
                    fontWeight: 800,
                    padding: '18px 40px',
                    borderRadius: 999,
                    background: i === 2 ? C.accent : C.surface,
                    color: i === 2 ? '#fff' : C.ink,
                    border: `2px solid ${i === 2 ? C.accent : C.line}`,
                    boxShadow: '0 16px 40px rgba(31,26,61,0.10)',
                  }}
                >
                  {p}
                </div>
              </Rise>
            </div>
          ))}
        </div>
        <div style={{ marginTop: 70, opacity: name, transform: `scale(${0.9 + name * 0.1})`, textAlign: 'center' }}>
          <div style={{ fontSize: 120, fontWeight: 900, color: C.ink, letterSpacing: '-0.04em' }}>{s.title.name}</div>
          <div style={{ fontSize: 34, color: C.muted, marginTop: 8 }}>{s.title.sub}</div>
        </div>
      </AbsoluteFill>
    </Bg>
  )
}

// ───────── 3. NAS · 영상 ─────────
function FakeVideo({ t, playing, bar = true }: { t: number; playing: boolean; bar?: boolean }) {
  // 그림으로 그린 현장 영상: 하늘 · 건물 · 크레인 · 지나가는 트럭
  const x = playing ? t : 0
  const pan = x * 0.06
  return (
    <div style={{ position: 'relative', height: '100%', overflow: 'hidden', background: 'linear-gradient(180deg,#7fb2e0 0%,#cfe2f1 58%,#bfb6a0 58%,#9c927b 100%)' }}>
      <div style={{ position: 'absolute', top: '10%', right: `${12 + pan}%`, width: 70, height: 70, borderRadius: 35, background: '#fff6d6', boxShadow: '0 0 60px 20px rgba(255,246,214,0.7)' }} />
      {[0, 1, 2, 3, 4, 5, 6].map((i) => (
        <div key={i} style={{ position: 'absolute', bottom: '42%', left: `${i * 15 - pan}%`, width: '10%', height: `${22 + ((i * 37) % 26)}%`, background: i % 2 ? '#5d6b7d' : '#7b8796', borderRadius: '6px 6px 0 0' }}>
          {[0, 1, 2].map((r) => (
            <div key={r} style={{ position: 'absolute', top: `${18 + r * 26}%`, left: '18%', right: '18%', height: '10%', background: 'rgba(255,255,255,0.35)', borderRadius: 2 }} />
          ))}
        </div>
      ))}
      <div style={{ position: 'absolute', bottom: '42%', left: `${58 - pan}%`, width: 10, height: '50%', background: '#e8a33c' }} />
      <div style={{ position: 'absolute', top: '8%', left: `${42 - pan}%`, width: '30%', height: 10, background: '#e8a33c' }} />
      <div style={{ position: 'absolute', top: '8%', left: `${47 - pan + Math.sin(x / 25) * 3}%`, width: 2, height: `${18 + Math.sin(x / 25) * 4}%`, background: '#444' }} />
      <div style={{ position: 'absolute', bottom: '30%', left: `${-20 + ((x * 0.5) % 140)}%`, width: 120, height: 46, borderRadius: 8, background: '#d35b3a' }}>
        <div style={{ position: 'absolute', right: -34, bottom: 0, width: 34, height: 32, borderRadius: '0 8px 4px 0', background: '#b44a2f' }} />
      </div>
      {bar && (
        <div style={{ position: 'absolute', bottom: 18, left: 20, right: 20, height: 6, borderRadius: 3, background: 'rgba(255,255,255,0.35)' }}>
          <div style={{ width: `${Math.min(100, 8 + t * 0.35)}%`, height: '100%', borderRadius: 3, background: '#fff' }} />
        </div>
      )}
    </div>
  )
}

export function Nas({ s }: { s: Strings }) {
  const frame = useCurrentFrame()
  const sel = frame > 50
  const play = frame > 70
  const dlStart = 170
  const dl = interpolate(frame, [dlStart, dlStart + 50], [0, 1], clamp)
  const cmp = useIn(235)
  return (
    <Bg>
      <Headline text={s.nas.h} />
      <div style={{ position: 'absolute', top: 230, left: 110, right: 110, display: 'flex', gap: 40 }}>
        <Rise delay={8} style={{ width: 620 }}>
          <Win title={s.nas.drive}>
            <div style={{ padding: '10px 0' }}>
              {s.nas.files.map(([icon, name, size], i) => {
                const active = (i === 0 && sel && frame < dlStart - 10) || (i === 1 && frame >= dlStart - 10)
                return (
                  <div key={name} style={{ display: 'flex', alignItems: 'center', gap: 18, padding: '20px 28px', background: active ? C.accentSoft : 'transparent' }}>
                    <Icon name={icon} color={active ? C.accent : C.muted} size={32} />
                    <div style={{ flex: 1, fontSize: 26, fontWeight: 600, color: C.ink }}>{name}</div>
                    <div style={{ fontSize: 22, color: C.muted }}>{size}</div>
                  </div>
                )
              })}
              <div style={{ padding: '18px 28px 26px', opacity: frame >= dlStart - 10 ? 1 : 0 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 22, color: C.muted, marginBottom: 12 }}>
                  <span>{s.nas.download}</span>
                  <span style={{ color: dl >= 1 ? C.good : C.muted, fontWeight: 700 }}>{dl >= 1 ? `✓ ${s.nas.done}` : `${Math.round(dl * 100)}%`}</span>
                </div>
                <Bar p={dl} color={dl >= 1 ? C.good : C.accent} h={14} />
              </div>
            </div>
          </Win>
        </Rise>
        <div style={{ flex: 1 }}>
          <Rise delay={60}>
            <Win title={s.nas.files[0][1]}>
              <div style={{ height: 420 }}>
                <FakeVideo t={Math.max(0, frame - 70)} playing={play} />
              </div>
              <div style={{ padding: '18px 24px', display: 'flex', alignItems: 'center', gap: 12 }}>
                <div style={{ padding: '6px 14px', borderRadius: 999, background: '#e7f6ee', color: C.good, fontWeight: 700, fontSize: 22 }}>▶ {s.nas.playing}</div>
              </div>
            </Win>
          </Rise>
          <Rise delay={90}>
            <div style={{ marginTop: 18, fontSize: 24, color: C.muted, textAlign: 'center' }}>{s.nas.encoder}</div>
          </Rise>
        </div>
      </div>
      <div style={{ position: 'absolute', bottom: 70, left: 0, right: 0, display: 'flex', justifyContent: 'center', gap: 30, opacity: cmp, transform: `translateY(${(1 - cmp) * 20}px)` }}>
        {[
          [s.nas.cloud, s.nas.cloudTime, C.bad, 1],
          [s.nas.ours, s.nas.oursTime, C.good, 0.025],
        ].map(([label, time, color, w]) => (
          <div key={label as string} style={{ width: 560, background: C.surface, border: `1px solid ${C.line}`, borderRadius: 16, padding: '16px 22px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 24, fontWeight: 700 }}>
              <span style={{ color: C.ink }}>{label as string}</span>
              <span style={{ color: color as string }}>{time as string}</span>
            </div>
            <div style={{ marginTop: 10 }}><Bar p={(w as number) * cmp + (w === 1 ? 0 : 0.02)} color={color as string} h={10} /></div>
          </div>
        ))}
      </div>
    </Bg>
  )
}

// ───────── 4. 검색 ─────────
export function Search({ s }: { s: Strings }) {
  const frame = useCurrentFrame()
  const typed = useTyped(s.search.query, 20, 1.3)
  const typedEnd = 20 + s.search.query.length * 1.3
  const showAt = typedEnd + 14
  // 오른쪽 미리보기: 사진 → 슬라이드 → 영상
  const view = frame < showAt + 190 ? 0 : frame < showAt + 300 ? 1 : 2
  const viewStart = [showAt + 30, showAt + 190, showAt + 300][view]
  const v = useIn(viewStart)
  const box = interpolate(frame, [showAt + 70, showAt + 100], [0, 1], clamp)
  const zoom = interpolate(frame, [showAt + 100, showAt + 170], [1, 1.55], { ...clamp, easing: (t) => t * t * (3 - 2 * t) })
  const sub = useIn(showAt + 340)
  return (
    <Bg>
      <Headline text={s.search.h} sub={s.search.sub} />
      <div style={{ position: 'absolute', top: 270, left: 90, right: 90, display: 'flex', gap: 34 }}>
        <Rise delay={4} style={{ width: 860 }}>
          <Win title="NASlack · Search">
            <div style={{ padding: 26 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 14, border: `2px solid ${C.accent}`, borderRadius: 14, padding: '15px 18px', fontSize: 26, boxShadow: `0 0 0 6px ${C.accentSoft}` }}>
                <Icon name="search" color={C.accent} />
                <span style={{ color: C.ink }}>{typed}<span style={{ opacity: frame % 30 < 15 && frame < showAt ? 1 : 0, color: C.accent }}>|</span></span>
              </div>
              <div style={{ fontSize: 20, color: C.muted, margin: '16px 4px 6px', opacity: frame > showAt ? 1 : 0 }}>{s.search.meta}</div>
              {s.search.hits.map(([icon, name, badge, snippet], i) => {
                const p = useIn(showAt + i * 7)
                const active = (view === 0 && i === 0) || (view === 1 && i === 1) || (view === 2 && i === 3)
                return (
                  <div
                    key={name}
                    style={{
                      opacity: p,
                      transform: `translateY(${(1 - p) * 16}px)`,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 16,
                      padding: '14px 14px',
                      borderRadius: 14,
                      marginTop: 6,
                      background: active ? C.accentSoft : 'transparent',
                    }}
                  >
                    <div style={{ width: 52, height: 52, borderRadius: 12, background: active ? '#fff' : C.bgAlt, display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', flexShrink: 0 }}>
                      {icon === 'image' ? <Img src={staticFile(s.search.wb)} style={{ width: 52, height: 52, objectFit: 'cover' }} /> : <Icon name={icon} color={C.accent} />}
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <span style={{ fontSize: 23, fontWeight: 700, color: C.ink }}>{name}</span>
                        <span style={{ fontSize: 17, fontWeight: 700, color: C.accent, background: '#fff', border: `1px solid ${C.line}`, borderRadius: 999, padding: '2px 10px' }}>{badge}</span>
                      </div>
                      <div style={{ fontSize: 20, color: C.muted, marginTop: 4, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{snippet}</div>
                    </div>
                  </div>
                )
              })}
            </div>
          </Win>
        </Rise>
        <div style={{ flex: 1, opacity: frame > showAt + 20 ? 1 : 0 }}>
          <div style={{ opacity: v, transform: `translateY(${(1 - v) * 20}px)` }}>
            {view === 0 && (
              <Win title={s.search.hits[0][1]}>
                <div style={{ position: 'relative', height: 560, overflow: 'hidden' }}>
                  <div style={{ position: 'absolute', inset: 0, transform: `scale(${zoom})`, transformOrigin: '45% 55%' }}>
                    <Img src={staticFile(s.search.wb)} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                    <div
                      style={{
                        position: 'absolute',
                        left: `${s.search.wbBox[0]}%`,
                        top: `${s.search.wbBox[1]}%`,
                        width: `${s.search.wbBox[2] * box}%`,
                        height: `${s.search.wbBox[3]}%`,
                        border: `5px solid ${C.accent}`,
                        background: 'rgba(79,70,229,0.12)',
                        borderRadius: 10,
                        opacity: box,
                      }}
                    />
                  </div>
                  <div style={{ position: 'absolute', left: 20, bottom: 20, padding: '8px 16px', borderRadius: 999, background: 'rgba(31,26,61,0.85)', color: '#fff', fontSize: 21, fontWeight: 700, opacity: box }}>
                    {s.search.ocr}
                  </div>
                </div>
              </Win>
            )}
            {view === 1 && (
              <Win title={`${s.search.hits[1][1]} · ${s.search.hits[1][2]}`}>
                <div style={{ height: 560, padding: 50, boxSizing: 'border-box', background: 'linear-gradient(135deg,#1f1a3d,#352e63)', color: '#fff' }}>
                  <div style={{ fontSize: 48, fontWeight: 800 }}>{s.search.slideTitle}</div>
                  <div style={{ width: 90, height: 6, background: '#8b85f5', borderRadius: 3, margin: '18px 0 40px' }} />
                  {s.search.slideLines.map((l, i) => (
                    <div key={l} style={{ fontSize: 34, margin: '22px 0', padding: '6px 12px', borderRadius: 10, background: i === 2 ? 'rgba(253,230,138,0.25)' : 'transparent', border: i === 2 ? '3px solid #fde68a' : '3px solid transparent' }}>
                      • {l}
                    </div>
                  ))}
                </div>
              </Win>
            )}
            {view === 2 && (
              <Win title={`${s.search.hits[3][1]} · ${s.search.hits[3][2]}`}>
                <div style={{ height: 450 }}>
                  <FakeVideo t={frame - (showAt + 300) + 190} playing bar={false} />
                </div>
                <div style={{ padding: '20px 24px 18px' }}>
                  <div style={{ position: 'relative', height: 10, background: C.bgAlt, borderRadius: 5 }}>
                    <div style={{ position: 'absolute', left: '0%', width: '41%', height: '100%', background: C.accent, borderRadius: 5 }} />
                    <div style={{ position: 'absolute', left: '41%', top: -7, width: 24, height: 24, marginLeft: -12, borderRadius: 12, background: C.accent, border: '4px solid #fff', boxSizing: 'border-box' }} />
                  </div>
                  <div style={{ marginTop: 14, fontSize: 22, fontWeight: 700, color: C.accent }}>▶ 03:15 · {s.search.videoAt}</div>
                </div>
              </Win>
            )}
          </div>
        </div>
      </div>
      <div style={{ position: 'absolute', bottom: 44, left: 0, right: 0, textAlign: 'center', fontSize: 26, color: C.muted, opacity: sub }}>🔒 {s.search.local}</div>
    </Bg>
  )
}

// ───────── 5. 화상회의 ─────────
export function Meet({ s }: { s: Strings }) {
  const frame = useCurrentFrame()
  const speaker = Math.floor(frame / 40) % 3
  const ended = frame > 120
  const endP = useIn(120)
  const findAt = 230
  const typed = useTyped(s.meet.find, findAt, 2)
  const found = frame > findAt + s.meet.find.length * 2 + 8
  const secs = 41 * 60 + 7 + Math.floor(frame / 30)
  const colors = ['#f59e0b', '#10b981', '#6366f1', '#ec4899']
  return (
    <Bg>
      <Headline text={s.meet.h} />
      <div style={{ position: 'absolute', top: 220, left: 100, right: 100, display: 'flex', gap: 40 }}>
        <Rise delay={6} style={{ width: 820 }}>
          <Win title="NASlack Meet">
            <div style={{ position: 'relative', padding: 20, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, background: '#151227' }}>
              {s.meet.people.map((p, i) => (
                <div
                  key={p}
                  style={{
                    height: 250,
                    borderRadius: 16,
                    background: '#26223f',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    position: 'relative',
                    outline: !ended && i === speaker ? `4px solid ${C.good}` : '4px solid transparent',
                    opacity: ended ? 0.35 : 1,
                  }}
                >
                  <div style={{ width: 110, height: 110, borderRadius: 55, background: colors[i], color: '#fff', fontSize: 46, fontWeight: 800, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{p.slice(0, 1)}</div>
                  <div style={{ position: 'absolute', left: 14, bottom: 12, color: '#fff', fontSize: 20, fontWeight: 600 }}>{p}</div>
                </div>
              ))}
              <div style={{ position: 'absolute', top: 34, left: 34, padding: '6px 14px', borderRadius: 999, background: '#dc2626', color: '#fff', fontSize: 20, fontWeight: 700, opacity: ended ? 0 : 1 }}>
                ● {s.meet.rec} {String(Math.floor(secs / 60) % 60).padStart(2, '0')}:{String(secs % 60).padStart(2, '0')}
              </div>
              {ended && (
                <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <div style={{ opacity: endP, transform: `scale(${0.9 + endP * 0.1})`, padding: '20px 30px', borderRadius: 18, background: '#fff', color: C.ink, fontSize: 30, fontWeight: 800, boxShadow: '0 20px 50px rgba(0,0,0,0.3)' }}>
                    ✓ {s.meet.saved}
                  </div>
                </div>
              )}
            </div>
          </Win>
        </Rise>
        <div style={{ flex: 1, opacity: endP, transform: `translateX(${(1 - endP) * 40}px)` }}>
          <Win title={s.meet.transcript}>
            <div style={{ padding: 24 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, border: `2px solid ${C.line}`, borderRadius: 12, padding: '12px 16px', fontSize: 24, marginBottom: 12 }}>
                <Icon name="search" color={C.muted} size={24} />
                <span>{typed}</span>
              </div>
              {s.meet.lines.map(([t, who, text], i) => {
                const p = useIn(140 + i * 12)
                const hit = found && i === 1
                return (
                  <div key={t} style={{ opacity: p, display: 'flex', gap: 16, padding: '14px 12px', borderRadius: 12, background: hit ? C.accentSoft : 'transparent', border: hit ? `2px solid ${C.accent}` : '2px solid transparent', marginTop: 4 }}>
                    <div style={{ fontSize: 20, color: C.accent, fontWeight: 700, width: 64, flexShrink: 0, paddingTop: 2 }}>{t}</div>
                    <div>
                      <div style={{ fontSize: 19, fontWeight: 700, color: C.muted }}>{who}</div>
                      <div style={{ fontSize: 24, color: C.ink, marginTop: 2 }}>{text}</div>
                    </div>
                  </div>
                )
              })}
              <div style={{ marginTop: 16, textAlign: 'right', opacity: found ? 1 : 0 }}>
                <span style={{ padding: '8px 18px', borderRadius: 999, background: C.accent, color: '#fff', fontSize: 22, fontWeight: 700 }}>▶ {s.meet.jump}</span>
              </div>
            </div>
          </Win>
        </div>
      </div>
    </Bg>
  )
}

// ───────── 6. 마무리 ─────────
export function Outro({ s }: { s: Strings }) {
  return (
    <Bg>
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', textAlign: 'center' }}>
        <Rise delay={4}>
          <div style={{ fontSize: 132, fontWeight: 900, color: C.ink, letterSpacing: '-0.04em' }}>NASlack</div>
        </Rise>
        <Rise delay={14}>
          <div style={{ fontSize: 46, fontWeight: 700, color: C.accent, marginTop: 10 }}>{s.outro.line}</div>
        </Rise>
        <Rise delay={24}>
          <div style={{ fontSize: 32, color: C.muted, marginTop: 22 }}>{s.outro.sub}</div>
        </Rise>
        <Rise delay={36}>
          <div style={{ marginTop: 50, display: 'inline-block', padding: '18px 40px', borderRadius: 999, background: C.ink, color: '#fff', fontSize: 34, fontWeight: 700 }}>{s.outro.url}</div>
        </Rise>
      </AbsoluteFill>
    </Bg>
  )
}
