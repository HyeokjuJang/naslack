import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { ArrowLeft, FileText, Loader2, Pencil, RefreshCw, Trash2, Users, Video, Plus, Mic, Film, Sparkles, Download, Archive, UserPlus } from 'lucide-react'
import { api, fileUrl } from '../lib/api'
import { rt } from '../lib/ws'
import { downloadClick, openMeeting } from '../lib/native'
import { useStore } from '../lib/store'
import { cx, fmtDate, fmtDateTime, fmtDuration } from '../lib/format'
import type { FileItem, Meeting } from '../lib/types'
import { Avatar, Badge, Button, Empty, PageHeader, Spinner, Tabs, Textarea, Toggle, toast, useAsync, confirmDialog } from '../components/ui'
import { GuestLinksPanel } from '../components/GuestLinks'
import { AudioPlayer, VideoPlayer, FileTypeIcon } from '../components/files/Media'
import { StartMeetingModal } from './MessagesPage'

const MODE: Record<string, { label: string; color: 'slate' | 'indigo' | 'amber' | 'rose' }> = {
  none: { label: '기록 안 함', color: 'slate' },
  minutes: { label: '회의록', color: 'indigo' },
  audio: { label: '음성', color: 'amber' },
  video: { label: '녹화', color: 'rose' },
}

export default function MeetingsPage() {
  const { id } = useParams()
  return id ? <MeetingDetail id={id} /> : <MeetingList />
}

function MeetingList() {
  const [tab, setTab] = useState<'all' | 'live' | 'past'>('all')
  const [start, setStart] = useState(false)
  const r = useAsync(() => api.get<(Meeting & { live: boolean; peers: number })[]>(`/meetings?scope=${tab}`), [tab])
  const nav = useNavigate()
  useEffect(() => rt.on('meeting.updated', () => r.reload()), [r.reload])
  return (
    <>
      <PageHeader
        title="회의"
        icon={<Video className="w-5 h-5" />}
        actions={
          <Button icon={<Plus className="w-4 h-4" />} onClick={() => setStart(true)}>
            새 회의
          </Button>
        }
      />
      <div className="px-5">
        <Tabs
          value={tab}
          onChange={setTab}
          items={[
            { value: 'all', label: '전체' },
            { value: 'live', label: '진행 중' },
            { value: 'past', label: '지난 회의' },
          ]}
        />
      </div>
      <div className="flex-1 overflow-y-auto p-5">
        {r.loading ? (
          <Spinner className="mx-auto" />
        ) : !r.data?.length ? (
          <Empty icon={<Video className="w-10 h-10" />} title="회의가 없습니다">
            채널 상단의 ‘회의’ 버튼이나 새 회의로 시작하세요. 맥미니가 중계 서버가 되고, 설정에 따라 녹화·녹음·회의록이 NAS 에 저장됩니다.
          </Empty>
        ) : (
          <div className="grid gap-2 max-w-4xl">
            {r.data.map((m) => (
              <button key={m.id} onClick={() => (m.status === 'live' ? openMeeting(m.id, nav) : nav(`/meetings/${m.id}`))} className="text-left border border-slate-200 rounded-xl p-3.5 hover:border-slate-300 hover:shadow-sm flex items-center gap-3">
                <div className={cx('w-10 h-10 rounded-lg flex items-center justify-center', m.status === 'live' ? 'bg-emerald-600 text-white' : 'bg-slate-100 text-slate-500')}>
                  {m.recordMode === 'video' ? <Film className="w-5 h-5" /> : m.recordMode === 'audio' ? <Mic className="w-5 h-5" /> : <Video className="w-5 h-5" />}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="font-semibold text-sm flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="min-w-0">{m.title}</span>
                    <Badge color={MODE[m.recordMode].color} className="shrink-0 whitespace-nowrap">{MODE[m.recordMode].label}</Badge>
                    {m.status === 'live' && <Badge color="green" className="shrink-0 whitespace-nowrap">진행 중 · {m.peers}명</Badge>}
                    {m.status === 'processing' && (
                      <Badge>
                        <Loader2 className="w-3 h-3 animate-spin" /> 정리 중
                      </Badge>
                    )}
                  </div>
                  <div className="text-xs text-slate-500 mt-0.5">
                    {m.startedAt ? fmtDateTime(m.startedAt) : m.scheduledAt ? `예정 ${fmtDateTime(m.scheduledAt)}` : fmtDateTime(m.createdAt)}
                    {m.startedAt && m.endedAt && ` · ${fmtDuration((m.endedAt - m.startedAt) / 1000)}`}
                  </div>
                </div>
                <div className="flex -space-x-1.5">
                  {m.participants.slice(0, 5).map((p) => (
                    <Avatar key={p.userId} userId={p.userId} size={24} />
                  ))}
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
      <StartMeetingModal open={start} onClose={() => setStart(false)} />
    </>
  )
}

type Detail = Meeting & { live: boolean; peers: number; files: { id: string; name: string; kind: string; size: number; mime: string }[]; canManage: boolean }

function MeetingDetail({ id }: { id: string }) {
  const [sp] = useSearchParams()
  const nav = useNavigate()
  const users = useStore((s) => s.users)
  const [m, setM] = useState<Detail | null>(null)
  const [err, setErr] = useState('')
  const [tab, setTab] = useState<'minutes' | 'transcript' | 'files'>('minutes')
  const [seek, setSeek] = useState<number | undefined>(sp.get('t') ? Number(sp.get('t')) : undefined)
  const [media, setMedia] = useState<FileItem | null>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [regen, setRegen] = useState(false)

  const load = () =>
    api
      .get<Detail>(`/meetings/${id}`)
      .then((d) => {
        setM(d)
        const fid = d.recordingFileId ?? d.audioFileId
        if (fid) api.get<FileItem>(`/files/${fid}`).then(setMedia).catch(() => {})
        if (!d.minutes && d.transcript?.length) setTab('transcript')
      })
      .catch((e) => setErr(e.message))
  useEffect(() => {
    load()
    const off1 = rt.on('meeting.updated', (d) => d.id === id && load())
    const off2 = rt.on('file.updated', (f) => media && f.id === media.id && setMedia({ ...media, ...f }))
    return () => {
      off1()
      off2()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])

  const minutesHtml = useMemo(() => (m?.minutes ? DOMPurify.sanitize(marked.parse(m.minutes) as string) : ''), [m?.minutes])

  if (err) return <Empty title={err} />
  if (!m) return <Spinner className="m-8" />
  const speakers = [...new Set((m.transcript ?? []).map((s) => s.userId))]
  return (
    <>
      <PageHeader
        title={m.title}
        icon={
          <button onClick={() => nav('/meetings')}>
            <ArrowLeft className="w-5 h-5" />
          </button>
        }
        actions={
          <>
            {m.status !== 'processing' && (
              <Button size="sm" variant={m.status === 'live' ? 'success' : 'secondary'} icon={<Video className="w-4 h-4" />} onClick={() => openMeeting(m.id, nav)}>
                {m.status === 'live' ? '참가' : '다시 열기'}
              </Button>
            )}
            {m.canManage && (
              <Button
                size="sm"
                variant="ghost"
                icon={<Trash2 className="w-4 h-4" />}
                onClick={async () => {
                  if (!(await confirmDialog('회의와 녹화/회의록을 모두 삭제할까요?', { danger: true }))) return
                  await api.del(`/meetings/${m.id}`)
                  nav('/meetings')
                }}
              />
            )}
          </>
        }
      >
        <span className="text-sm text-slate-500">
          {m.startedAt && fmtDateTime(m.startedAt)} {m.startedAt && m.endedAt && `· ${fmtDuration((m.endedAt - m.startedAt) / 1000)}`}
        </span>
      </PageHeader>
      <div className="flex-1 min-h-0 flex">
        <div className="flex-1 min-w-0 overflow-y-auto p-5 space-y-4">
          {m.status === 'processing' && (
            <div className="border border-indigo-200 bg-indigo-50 rounded-lg p-3 text-sm flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" /> 맥미니에서 녹화 합성 · 화자별 전사 · 회의록 요약을 진행 중입니다…
            </div>
          )}
          {m.error && <div className="border border-rose-200 bg-rose-50 rounded-lg p-3 text-sm text-rose-700">후처리 오류: {m.error}</div>}
          {media && (media.kind === 'video' ? <VideoPlayer key={seek} file={media} startAt={seek} autoPlay={seek !== undefined} className="max-h-[55vh]" /> : <AudioPlayer key={seek} file={media} startAt={seek} />)}
          <Tabs
            value={tab}
            onChange={setTab}
            items={[
              { value: 'minutes', label: '회의록' },
              { value: 'transcript', label: `전사본 ${m.transcript?.length ? `(${m.transcript.length})` : ''}` },
              { value: 'files', label: `파일 ${m.files.length}` },
            ]}
          />
          {tab === 'minutes' &&
            (editing ? (
              <div>
                <Textarea rows={20} value={draft} onChange={(e) => setDraft(e.target.value)} className="font-mono text-xs" />
                <div className="flex gap-2 mt-2">
                  <Button
                    onClick={async () => {
                      // 호스트가 아니면 서버가 거절한다. 조용히 멈추지 않게 이유를 보여 준다
                      try {
                        await api.patch(`/meetings/${m.id}`, { minutes: draft })
                        setEditing(false)
                        load()
                      } catch (e: any) {
                        toast.error(e?.message || '저장하지 못했습니다')
                      }
                    }}
                  >
                    저장
                  </Button>
                  <Button variant="secondary" onClick={() => setEditing(false)}>
                    취소
                  </Button>
                </div>
              </div>
            ) : m.minutes ? (
              <div>
                <div className="flex gap-2 justify-end mb-2">
                  <Button size="sm" variant="ghost" icon={<Pencil className="w-3.5 h-3.5" />} onClick={() => (setDraft(m.minutes ?? ''), setEditing(true))}>
                    편집
                  </Button>
                  {!!m.transcript?.length && (
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={regen}
                      icon={<RefreshCw className="w-3.5 h-3.5" />}
                      onClick={async () => {
                        setRegen(true)
                        try {
                          await api.post(`/meetings/${m.id}/minutes`)
                          load()
                        } catch (e: any) {
                          toast.error(e.message)
                        } finally {
                          setRegen(false)
                        }
                      }}
                    >
                      다시 요약
                    </Button>
                  )}
                </div>
                <div className="prose-minutes text-[15px] leading-relaxed" dangerouslySetInnerHTML={{ __html: minutesHtml }} />
              </div>
            ) : (
              <Empty icon={<FileText className="w-8 h-8" />} title="회의록이 없습니다">
                {m.transcript?.length ? (
                  <Button
                    className="mt-3"
                    size="sm"
                    icon={<Sparkles className="w-4 h-4" />}
                    loading={regen}
                    onClick={async () => {
                      setRegen(true)
                      try {
                        await api.post(`/meetings/${m.id}/minutes`)
                        load()
                      } catch (e: any) {
                        toast.error(e.message)
                      } finally {
                        setRegen(false)
                      }
                    }}
                  >
                    AI 회의록 만들기
                  </Button>
                ) : m.recordMode === 'none' ? (
                  '이 회의는 기록하지 않도록 설정되었습니다.'
                ) : (
                  '외부 LLM API 가 설정되면 전사본으로 회의록을 자동 작성합니다.'
                )}
              </Empty>
            ))}
          {tab === 'transcript' &&
            (m.transcript?.length ? (
              <div className="space-y-1">
                {m.transcript.map((s, i) => (
                  <button key={i} onClick={() => media && setSeek(Math.floor(s.start))} className={cx('w-full text-left flex gap-3 px-2 py-1.5 rounded-md', media ? 'hover:bg-slate-50' : 'cursor-default')}>
                    <span className="text-xs font-mono text-indigo-600 w-12 shrink-0 pt-0.5">{fmtDuration(s.start)}</span>
                    <Avatar userId={s.userId} size={22} />
                    <div className="min-w-0">
                      <span className="text-xs font-semibold text-slate-700 mr-2">{s.name}</span>
                      <span className="text-sm text-slate-800">{s.text}</span>
                    </div>
                  </button>
                ))}
              </div>
            ) : (
              <Empty title="전사본이 없습니다">음성 인식(STT)이 설정되면 참가자별 음성을 따로 전사해 화자 구분된 전사본을 만듭니다.</Empty>
            ))}
          {tab === 'files' && (
            <div className="divide-y divide-slate-100">
              {m.files.map((f) => (
                <a key={f.id} href={fileUrl(f.id, true)} onClick={downloadClick(f)} className="flex items-center gap-3 py-2 hover:bg-slate-50 px-2 rounded">
                  <FileTypeIcon file={f as any} className="w-5 h-5" />
                  <span className="text-sm flex-1">{f.name}</span>
                  <Download className="w-4 h-4 text-slate-400" />
                </a>
              ))}
              {!m.files.length && <Empty title="저장된 파일이 없습니다" />}
            </div>
          )}
        </div>
        <aside className="w-72 shrink-0 border-l border-slate-200 p-4 space-y-5 overflow-y-auto">
          <div>
            <div className="text-xs font-semibold text-slate-500 mb-2">기록 방식</div>
            <Badge color={MODE[m.recordMode].color}>{MODE[m.recordMode].label}</Badge>
          </div>
          <div>
            <div className="text-xs font-semibold text-slate-500 mb-2 flex items-center gap-1">
              <Users className="w-3.5 h-3.5" /> 참석자 {m.participants.length}명
            </div>
            <div className="space-y-1.5">
              {m.participants.map((p) => (
                <div key={p.userId} className="flex items-center gap-2 text-sm">
                  <Avatar user={users[p.userId] ?? ({ id: p.userId, name: p.name ?? '참가자', avatarColor: '#64748b' } as any)} size={22} />
                  <span>{users[p.userId]?.name ?? p.name}</span>
                  {p.visitor && <Badge color="sky">외부</Badge>}
                  {p.userId === m.hostId && <span className="text-xs text-amber-600">호스트</span>}
                </div>
              ))}
            </div>
          </div>
          <Retention m={m} onChange={load} />
          {m.canManage && (
            <div>
              <div className="text-xs font-semibold text-slate-500 mb-2 flex items-center gap-1">
                <UserPlus className="w-3.5 h-3.5" /> 외부인 초대 링크
              </div>
              <GuestLinksPanel meetingId={m.id} />
            </div>
          )}
          {speakers.length > 0 && (
            <div>
              <div className="text-xs font-semibold text-slate-500 mb-2">발언 비중</div>
              {speakers.map((u) => {
                const total = m.transcript!.reduce((n, s) => n + (s.end - s.start), 0) || 1
                const mine = m.transcript!.filter((s) => s.userId === u).reduce((n, s) => n + (s.end - s.start), 0)
                return (
                  <div key={u} className="mb-1.5">
                    <div className="flex justify-between text-xs">
                      <span>{users[u]?.name ?? m.transcript!.find((s) => s.userId === u)?.name}</span>
                      <span className="text-slate-400">{Math.round((mine / total) * 100)}%</span>
                    </div>
                    <div className="h-1.5 bg-slate-100 rounded-full overflow-hidden">
                      <div className="h-full bg-indigo-500" style={{ width: `${(mine / total) * 100}%` }} />
                    </div>
                  </div>
                )
              })}
            </div>
          )}
          {m.processLog && (
            <details className="text-xs text-slate-500">
              <summary className="cursor-pointer">처리 로그</summary>
              <pre className="whitespace-pre-wrap mt-1">{m.processLog}</pre>
            </details>
          )}
        </aside>
      </div>
    </>
  )
}

/** 보관 기간: 자동 삭제 예정일과 '영구 보관' 표시 */
function Retention({ m, onChange }: { m: Meeting & { canManage?: boolean; files?: { kind: string }[] }; onChange: () => void }) {
  const [busy, setBusy] = useState(false)
  const p = m.purgeAt
  // 정리 작업은 회의 폴더의 파일 종류(영상/음성)로 지우므로 화면도 같은 기준으로 보여 준다
  const has = (kind: string) => !!m.files?.some((f) => f.kind === kind)
  const rows = [
    p?.all && { label: '회의 기록 전체', at: p.all },
    p?.video && has('video') && { label: '화면 녹화', at: p.video },
    p?.audio && has('audio') && { label: '음성 녹음', at: p.audio },
  ].filter(Boolean) as { label: string; at: number }[]
  const limited = !!(p?.all || p?.video || p?.audio)
  if (!m.canManage && !rows.length && !m.keepForever && !m.mediaPurgedAt) return null
  return (
    <div>
      <div className="text-xs font-semibold text-slate-500 mb-2 flex items-center gap-1">
        <Archive className="w-3.5 h-3.5" /> 보관
      </div>
      {m.keepForever ? (
        <div className="text-sm text-slate-600">영구 보관 — 자동으로 지워지지 않습니다.</div>
      ) : rows.length ? (
        <div className="space-y-0.5">
          {rows.map((r) => (
            <div key={r.label} className="text-sm text-slate-600">
              {r.label}: <b>{fmtDate(r.at)}</b> 자동 삭제
            </div>
          ))}
        </div>
      ) : (
        <div className="text-sm text-slate-500">
          {m.status !== 'ended' ? '회의가 끝나면 보관 기간이 적용됩니다' : limited ? '자동으로 지울 녹화·녹음이 없습니다' : '보관 기간 제한 없음'}
        </div>
      )}
      {m.mediaPurgedAt && <div className="text-xs text-slate-400 mt-1">{fmtDate(m.mediaPurgedAt)}에 보관 기간이 지나 녹화/녹음 파일을 지웠습니다.</div>}
      {m.canManage && (
        <div className="mt-2">
          <Toggle
            checked={!!m.keepForever}
            disabled={busy}
            label="영구 보관"
            onChange={async (v) => {
              setBusy(true)
              try {
                await api.patch(`/meetings/${m.id}`, { keepForever: v })
                onChange()
              } catch (e: any) {
                toast.error(e.message)
              } finally {
                setBusy(false)
              }
            }}
          />
        </div>
      )}
    </div>
  )
}
