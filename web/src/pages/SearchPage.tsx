import { useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { CalendarDays, Hash, ImageUp, KanbanSquare, MessageSquare, Search, Sparkles, Video, X, Zap, FileAudio, Image as ImageIcon, Film, FileText } from 'lucide-react'
import { api, qs, thumbUrl, posterUrl, frameUrl } from '../lib/api'
import { useStore } from '../lib/store'
import { cx, fmtDate, fmtDateTime, fmtDuration } from '../lib/format'
import type { FileItem, SearchResult } from '../lib/types'
import { Avatar, Badge, Button, Empty, Spinner, toast } from '../components/ui'
import { MessageText, renderMrkdwn } from '../components/messages/MessageText'
import { FilePreview, FileTypeIcon } from '../components/files/Media'

const TYPES = [
  { v: '', label: '전체', icon: Search },
  { v: 'message', label: '메시지', icon: MessageSquare },
  { v: 'file', label: '파일', icon: FileText },
  { v: 'meeting', label: '회의', icon: Video },
  { v: 'task', label: '작업', icon: KanbanSquare },
  { v: 'event', label: '일정', icon: CalendarDays },
]
const KINDS = [
  { v: '', label: '모든 형식' },
  { v: 'image', label: '이미지' },
  { v: 'video', label: '영상' },
  { v: 'audio', label: '오디오' },
  { v: 'pdf', label: 'PDF' },
  { v: 'doc', label: '문서' },
  { v: 'text', label: '텍스트/코드' },
]
const RANGES = [
  { v: '', label: '전체 기간' },
  { v: '7', label: '최근 7일' },
  { v: '30', label: '최근 30일' },
  { v: '365', label: '최근 1년' },
]

export default function SearchPage() {
  const [sp, setSp] = useSearchParams()
  const q = sp.get('q') ?? ''
  const type = sp.get('type') ?? ''
  const kind = sp.get('kind') ?? ''
  const range = sp.get('range') ?? ''
  const channel = sp.get('channel') ?? ''
  const person = sp.get('person') ?? ''
  const channels = useStore((s) => s.channels)
  const allUsers = useStore((s) => s.users)
  const [res, setRes] = useState<{ results: SearchResult[]; vectorUsed: boolean; tookMs?: number; vectorError?: string; notice?: string } | null>(null)
  const [loading, setLoading] = useState(false)
  const [imageQuery, setImageQuery] = useState<{ file: File; url: string } | null>(null)
  const [answer, setAnswer] = useState<{ answer: string | null; sources: SearchResult[]; reason?: string } | null>(null)
  const [answering, setAnswering] = useState(false)
  const [preview, setPreview] = useState<{ file: FileItem; at?: number } | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const set = (k: string, v: string) =>
    setSp((p) => {
      v ? p.set(k, v) : p.delete(k)
      return p
    })

  useEffect(() => {
    setAnswer(null)
    if (imageQuery) return
    if (!q.trim() && !channel && !person) return setRes(null)
    setLoading(true)
    const from = range ? Date.now() - Number(range) * 86400_000 : undefined
    api
      .get(`/search${qs({ q, types: type || undefined, fileKind: kind || undefined, from, channelId: channel || undefined, authorId: person || undefined, limit: 50 })}`)
      .then(setRes)
      .catch((e) => toast.error(e.message))
      .finally(() => setLoading(false))
  }, [q, type, kind, range, channel, person, imageQuery])

  const searchByImage = async (file: File) => {
    setImageQuery({ file, url: URL.createObjectURL(file) })
    setLoading(true)
    const fd = new FormData()
    fd.append('q', q)
    fd.append('image', file)
    try {
      setRes(await api.post('/search/image', fd))
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setLoading(false)
    }
  }

  const ask = async () => {
    setAnswering(true)
    try {
      setAnswer(await api.post('/search/answer', { q }))
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setAnswering(false)
    }
  }

  const results = res?.results ?? []
  return (
    <div
      className="flex-1 flex flex-col min-h-0"
      onDragOver={(e) => e.dataTransfer.types.includes('Files') && e.preventDefault()}
      onDrop={(e) => {
        const f = e.dataTransfer.files[0]
        if (f?.type.startsWith('image/')) {
          e.preventDefault()
          void searchByImage(f)
        }
      }}
    >
      <div className="border-b border-slate-200 px-3 md:px-6 pt-3 md:pt-4 pb-3 space-y-3">
        <PhoneSearchBox initial={q} />
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-lg font-bold">검색</h1>
          {q && !imageQuery && <span className="text-slate-500 text-sm">“{q}”</span>}
          {imageQuery && (
            <span className="flex items-center gap-2 bg-slate-100 rounded-md pl-1 pr-2 py-1">
              <img src={imageQuery.url} className="w-8 h-8 rounded object-cover" alt="" />
              <span className="text-sm text-slate-600">이 이미지와 비슷한 사진·영상 장면</span>
              <button onClick={() => (setImageQuery(null), setRes(null))}>
                <X className="w-4 h-4 text-slate-400" />
              </button>
            </span>
          )}
          <div className="flex-1" />
          <Button size="sm" variant="secondary" icon={<ImageUp className="w-4 h-4" />} onClick={() => fileRef.current?.click()}>
            이미지로 검색
          </Button>
          <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => e.target.files?.[0] && searchByImage(e.target.files[0])} />
          {q && !imageQuery && (
            <Button size="sm" icon={<Sparkles className="w-4 h-4" />} loading={answering} onClick={ask}>
              AI 답변
            </Button>
          )}
        </div>
        {!imageQuery && (
          <div className="flex items-center gap-2 flex-wrap">
            {TYPES.map((t) => (
              <button
                key={t.v}
                onClick={() => set('type', t.v)}
                className={cx('flex items-center gap-1.5 px-3 py-1 rounded-full text-sm border', type === t.v ? 'bg-slate-900 text-white border-slate-900' : 'border-slate-300 text-slate-600 hover:bg-slate-50')}
              >
                <t.icon className="w-3.5 h-3.5" /> {t.label}
              </button>
            ))}
            <span className="w-px h-5 bg-slate-200 mx-1" />
            <select value={kind} onChange={(e) => set('kind', e.target.value)} className="text-sm border border-slate-300 rounded-full px-3 py-1 bg-white">
              {KINDS.map((k) => (
                <option key={k.v} value={k.v}>
                  {k.label}
                </option>
              ))}
            </select>
            <select value={range} onChange={(e) => set('range', e.target.value)} className="text-sm border border-slate-300 rounded-full px-3 py-1 bg-white">
              {RANGES.map((k) => (
                <option key={k.v} value={k.v}>
                  {k.label}
                </option>
              ))}
            </select>
            <select value={channel} onChange={(e) => set('channel', e.target.value)} className="text-sm border border-slate-300 rounded-full px-3 py-1 bg-white max-w-40" title="채널 (in:#채널)">
              <option value="">모든 채널</option>
              {channels
                .filter((c) => c.kind === 'public' || c.kind === 'private')
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    #{c.name}
                  </option>
                ))}
            </select>
            <select value={person} onChange={(e) => set('person', e.target.value)} className="text-sm border border-slate-300 rounded-full px-3 py-1 bg-white max-w-40" title="보낸 사람 (from:@사람)">
              <option value="">모든 사람</option>
              {Object.values(allUsers)
                .filter((u) => u.role !== 'bot')
                .sort((a, b) => a.name.localeCompare(b.name, 'ko'))
                .map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
            </select>
            {res && (
              <span className="ml-auto text-xs text-slate-400 flex items-center gap-1">
                {res.vectorUsed ? (
                  <>
                    <Zap className="w-3.5 h-3.5 text-amber-500" /> 의미(벡터)+키워드 검색
                  </>
                ) : (
                  <span title={res.vectorError}>키워드 검색 (임베딩 모델 미연결)</span>
                )}
                {res.tookMs !== undefined && ` · ${res.tookMs}ms · ${results.length}건`}
              </span>
            )}
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-4xl mx-auto px-6 py-4 space-y-3">
          {answer && (
            <div className="border border-indigo-200 bg-indigo-50/60 rounded-xl p-4">
              <div className="flex items-center gap-2 text-sm font-semibold text-indigo-800 mb-2">
                <Sparkles className="w-4 h-4" /> AI 답변
              </div>
              {answer.answer ? (
                <div className="msg-text text-[15px] whitespace-pre-wrap">{answer.answer}</div>
              ) : (
                <div className="text-sm text-slate-500">{answer.reason ?? '답변을 만들 수 없습니다'} — 관리자 설정에서 외부 LLM API 를 연결하세요.</div>
              )}
              {answer.sources.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {answer.sources.map((s, i) => (
                    <span key={s.type + s.id} className="text-xs bg-white border border-indigo-200 rounded px-1.5 py-0.5 text-indigo-700">
                      [{i + 1}] {s.title.slice(0, 30)}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
          {loading && (
            <div className="flex justify-center py-12">
              <Spinner />
            </div>
          )}
          {!loading && res && results.length === 0 && (
            <Empty icon={<Search className="w-10 h-10" />} title={res.notice ?? '검색 결과가 없습니다'}>
              다른 표현으로 검색하거나 필터를 바꿔 보세요. 의미 검색이라 정확한 단어가 아니어도 찾을 수 있어요.
            </Empty>
          )}
          {!loading && !res && (
            <Empty icon={<Search className="w-10 h-10" />} title="모든 것을 한 곳에서 검색하세요">
              메시지 · 파일(PDF/문서/코드) · 사진 · 영상 장면 · 음성 · 회의록 · 작업 · 일정을 EmbeddingGemma 2 로 함께 검색합니다.
              <br />
              이미지를 이 화면에 끌어다 놓으면 비슷한 사진/영상 장면을 찾아줍니다.
              <br />
              조건도 쓸 수 있어요: <code>in:#채널</code> <code>from:@사람</code> <code>in:@사람</code>(DM) <code>has:image</code> <code>before:2026-01-31</code>{' '}
              <code>after:2026-01-01</code> <code>on:2026-01-15</code>
            </Empty>
          )}
          {!loading &&
            results.map((r) => (
              <ResultCard
                key={`${r.type}:${r.id}`}
                r={r}
                q={imageQuery ? undefined : q}
                onPreview={async (at) => {
                  const f = await api.get<FileItem>(`/files/${r.id}`)
                  setPreview({ file: f, at })
                }}
              />
            ))}
        </div>
      </div>
      <FilePreview file={preview?.file ?? null} startAt={preview?.at} onClose={() => setPreview(null)} />
    </div>
  )
}

function ResultCard({ r, q, onPreview }: { r: SearchResult; q?: string; onPreview: (at?: number) => void }) {
  const nav = useNavigate()
  const users = useStore((s) => s.users)
  const at = r.match.startMs != null ? r.match.startMs / 1000 : undefined
  const sim = r.similarity !== undefined ? Math.round(r.similarity * 100) : null
  const matchBadge =
    r.match.modality === 'image' ? (
      <Badge color="violet">
        <ImageIcon className="w-3 h-3" /> {r.match.meta?.frame ? '영상 장면' : '이미지'}
      </Badge>
    ) : r.match.modality === 'audio' ? (
      <Badge color="amber">
        <FileAudio className="w-3 h-3" /> 음성
      </Badge>
    ) : r.match.meta?.transcript ? (
      <Badge color="sky">전사</Badge>
    ) : r.match.meta?.minutes ? (
      <Badge color="green">회의록</Badge>
    ) : r.match.meta?.ocr ? (
      <Badge color="sky">사진 속 글자</Badge>
    ) : r.match.meta?.page ? (
      <Badge>{r.match.meta.page}쪽</Badge>
    ) : r.match.meta?.slide ? (
      <Badge>슬라이드 {r.match.meta.slide}</Badge>
    ) : r.match.meta?.sheet ? (
      <Badge>시트 {r.match.meta.sheet}</Badge>
    ) : null

  if (r.type === 'message' && r.message) {
    const m = r.message
    return (
      <button
        onClick={() => nav(m.parentId ? `/c/${m.channelId}?thread=${m.parentId}` : `/c/${m.channelId}?m=${r.id}`)}
        className="w-full text-left border border-slate-200 rounded-xl p-3.5 hover:border-slate-300 hover:shadow-sm bg-white"
      >
        <div className="flex items-center gap-2 text-xs text-slate-500 mb-1.5">
          <MessageSquare className="w-3.5 h-3.5" />
          {m.channelKind === 'dm' || m.channelKind === 'group' ? '다이렉트 메시지' : <span className="flex items-center"><Hash className="w-3 h-3" />{m.channelName}</span>}
          {m.parentId && <Badge>스레드</Badge>}
          <span>· {fmtDateTime(r.createdAt)}</span>
          {sim !== null && <span className="ml-auto">관련도 {sim}%</span>}
        </div>
        <div className="flex gap-2.5">
          <Avatar userId={m.userId} size={28} />
          <div className="min-w-0">
            <div className="text-sm font-semibold">{users[m.userId]?.name}</div>
            <MessageText text={m.text.length > 600 ? m.text.slice(0, 600) + '…' : m.text} highlight={q} className="!text-sm" />
          </div>
        </div>
      </button>
    )
  }
  if (r.type === 'file' && r.file) {
    const f = r.file
    const thumb = f.media?.thumb || f.media?.poster
    // 글에 올린 파일은 그 글로 간다 (슬랙처럼). 파일만 크게 보려면 '미리보기'
    const post = f.post
    const open = () => (post ? nav(post.parentId ? `/c/${post.channelId}?thread=${post.parentId}` : `/c/${post.channelId}?m=${post.messageId}`) : onPreview(at))
    return (
      <div
        role="button"
        tabIndex={0}
        onClick={open}
        onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), open())}
        className="w-full text-left border border-slate-200 rounded-xl p-3.5 hover:border-slate-300 hover:shadow-sm bg-white flex gap-3.5 cursor-pointer"
      >
        <div className="w-28 h-20 shrink-0 rounded-lg bg-slate-100 overflow-hidden flex items-center justify-center relative">
          {f.kind === 'video' && r.match.startMs != null ? (
            // 영상은 검색어와 맞은 바로 그 장면을 보여 준다
            <img src={frameUrl(r.id, r.match.startMs)} className="w-full h-full object-cover" alt="" />
          ) : thumb ? (
            <img src={f.kind === 'video' && f.media.poster ? posterUrl(r.id) : thumbUrl(r.id)} className="w-full h-full object-cover" alt="" />
          ) : (
            <FileTypeIcon file={{ name: f.name, kind: f.kind as any }} className="w-9 h-9" />
          )}
          {f.kind === 'video' && <Film className="absolute bottom-1 right-1 w-4 h-4 text-white drop-shadow" />}
          {at !== undefined && (f.kind === 'video' || f.kind === 'audio') && (
            <span className="absolute bottom-1 left-1 text-[10px] font-mono bg-black/70 text-white rounded px-1">{fmtDuration(at)}</span>
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-sm truncate">{f.name}</span>
            {matchBadge}
            {sim !== null && <span className="ml-auto text-xs text-slate-400 shrink-0">관련도 {sim}%</span>}
          </div>
          <div className="text-xs text-slate-500 mt-0.5 truncate">
            {f.path} · {fmtDate(r.createdAt)}
            {r.authorId && ` · ${users[r.authorId]?.name ?? ''}`}
          </div>
          {r.match.text && !r.match.meta?.header && r.match.modality === 'text' && (
            <div className="text-sm text-slate-600 mt-1.5 line-clamp-2" dangerouslySetInnerHTML={{ __html: highlightPlain(r.match.text, q) }} />
          )}
          {r.match.modality !== 'text' && r.match.text && !r.match.text.startsWith('[') && <div className="text-sm text-slate-600 mt-1.5 line-clamp-2">{r.match.text}</div>}
          {at !== undefined && (
            <div className="text-xs text-indigo-600 mt-1">
              ▶ {fmtDuration(at)} 지점부터 재생
            </div>
          )}
          {post && (
            <div className="flex items-center gap-3 mt-1.5 text-xs">
              <span className="text-indigo-600 flex items-center gap-1">
                <MessageSquare className="w-3 h-3" /> 올린 글로 이동
              </span>
              <button
                className="text-slate-500 hover:text-slate-800 underline-offset-2 hover:underline"
                onClick={(e) => {
                  e.stopPropagation()
                  onPreview(at)
                }}
              >
                {f.kind === 'video' || f.kind === 'audio' ? '바로 재생' : '미리보기'}
              </button>
            </div>
          )}
        </div>
      </div>
    )
  }
  if (r.type === 'meeting' && r.meeting) {
    return (
      <button onClick={() => nav(`/meetings/${r.id}${at !== undefined ? `?t=${Math.floor(at)}` : ''}`)} className="w-full text-left border border-slate-200 rounded-xl p-3.5 hover:border-slate-300 hover:shadow-sm bg-white">
        <div className="flex items-center gap-2 text-xs text-slate-500 mb-1">
          <Video className="w-3.5 h-3.5" /> 회의 · {r.meeting.startedAt ? fmtDateTime(r.meeting.startedAt) : ''}
          {matchBadge}
          {at !== undefined && <span className="font-mono text-indigo-600">{fmtDuration(at)}</span>}
          {sim !== null && <span className="ml-auto">관련도 {sim}%</span>}
        </div>
        <div className="font-semibold text-sm">{r.meeting.title}</div>
        <div className="text-sm text-slate-600 mt-1 line-clamp-3 whitespace-pre-line" dangerouslySetInnerHTML={{ __html: highlightPlain(r.match.text, q) }} />
      </button>
    )
  }
  if (r.type === 'task' && r.task) {
    return (
      <button onClick={() => nav(`/projects/${r.task!.projectId}?task=${r.id}`)} className="w-full text-left border border-slate-200 rounded-xl p-3.5 hover:border-slate-300 bg-white">
        <div className="flex items-center gap-2 text-xs text-slate-500 mb-1">
          <KanbanSquare className="w-3.5 h-3.5" /> 작업 · {r.task.key}
          <Badge>{r.task.status}</Badge>
        </div>
        <div className="font-semibold text-sm">{r.task.title}</div>
        <div className="text-sm text-slate-600 mt-1 line-clamp-2" dangerouslySetInnerHTML={{ __html: highlightPlain(r.match.text, q) }} />
      </button>
    )
  }
  if (r.type === 'event' && r.event) {
    return (
      <button onClick={() => nav(`/calendar?event=${r.id}`)} className="w-full text-left border border-slate-200 rounded-xl p-3.5 hover:border-slate-300 bg-white">
        <div className="flex items-center gap-2 text-xs text-slate-500 mb-1">
          <CalendarDays className="w-3.5 h-3.5" /> 일정 · {r.event.allDay ? fmtDate(r.event.startAt) : fmtDateTime(r.event.startAt)}
        </div>
        <div className="font-semibold text-sm">{r.event.title}</div>
      </button>
    )
  }
  return null
}

function highlightPlain(text: string, q?: string) {
  const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  if (!q) return esc
  const words = q
    .split(/\s+/)
    .filter((w) => w.length >= 2)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/&/g, '&amp;'))
  if (!words.length) return esc
  return esc.replace(new RegExp(`(${words.join('|')})`, 'gi'), '<mark class="bg-amber-100 rounded">$1</mark>')
}

void renderMrkdwn

/** 폰: 위쪽 바에 검색창이 없어서 검색 화면 안에 둔다 */
function PhoneSearchBox({ initial }: { initial: string }) {
  const [v, setV] = useState(initial)
  const nav = useNavigate()
  useEffect(() => setV(initial), [initial])
  return (
    <form
      className="md:hidden"
      onSubmit={(e) => {
        e.preventDefault()
        if (v.trim()) nav(`/search?q=${encodeURIComponent(v.trim())}`)
      }}
    >
      <label className="flex items-center gap-2 bg-slate-100 rounded-lg px-3 h-10">
        <Search className="w-4 h-4 text-slate-400" />
        <input value={v} onChange={(e) => setV(e.target.value)} placeholder="메시지·파일·회의·영상·이미지 검색" enterKeyHint="search" className="flex-1 bg-transparent outline-none" />
        {v && (
          <button type="button" onClick={() => setV('')}>
            <X className="w-4 h-4 text-slate-400" />
          </button>
        )}
      </label>
    </form>
  )
}
