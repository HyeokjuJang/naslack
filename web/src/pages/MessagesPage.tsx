import { ChannelGoals } from './goals/ChannelGoals'
import { useEffect, useState } from 'react'
import { Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { BellOff, Bell, Check, ChevronDown, ChevronLeft, Hash, Lock, Pin, Star, UserPlus, Users, Video, LogOut, Archive, Files, FileText, Bookmark, MessageSquareText, Sparkles, NotebookText, ListTodo } from 'lucide-react'
import { api } from '../lib/api'
import { channelLabel, useStore } from '../lib/store'
import { cx, fmtDate } from '../lib/format'
import { useIsPhone } from '../lib/useMedia'
import { openMeeting } from '../lib/native'
import type { Channel, FileItem, Message } from '../lib/types'
import { Sidebar } from '../components/messages/Sidebar'
import { MessageList } from '../components/messages/MessageList'
import { ThreadPanel } from '../components/messages/ThreadPanel'
import { Composer } from '../components/messages/Composer'
import { MessageItem } from '../components/messages/MessageItem'
import { ChannelWebhooks } from '../components/messages/ChannelWebhooks'
import { DirectoryView, LaterView, ScheduledView, SummaryModal } from '../components/messages/ProductivityViews'
import { CanvasPanel, ChannelPolicy, ListPanel, PostingNotice, canPostIn } from '../components/messages/ChannelTools'
import { WorkflowsView } from '../components/messages/WorkflowsView'
import { FilePreview, FileTypeIcon } from '../components/files/Media'
import { Avatar, Button, Empty, Field, IconButton, Input, Menu, MenuItem, Modal, Select, Spinner, UserPicker, toast, useAsync, confirmDialog } from '../components/ui'

export default function MessagesPage() {
  const { channelId } = useParams()
  const [sp, setSp] = useSearchParams()
  const channels = useStore((s) => s.channels)
  const [file, setFile] = useState<FileItem | null>(null)
  const thread = sp.get('thread')
  const openThread = (id: string) => setSp((p) => (p.set('thread', id), p.delete('m'), p))
  const closeThread = () => setSp((p) => (p.delete('thread'), p))
  const phone = useIsPhone()

  // 폰: /c 는 대화 목록, /c/<채널> 은 대화만 (뒤로 가기로 목록)
  if (!channelId && phone)
    return (
      <div className="flex-1 flex min-h-0">
        <Sidebar />
      </div>
    )
  if (!channelId) {
    const first = channels.find((c) => c.name === 'general') ?? channels[0]
    return first ? <Navigate to={`/c/${first.id}`} replace /> : <Sidebarless />
  }
  return (
    <div className="flex-1 flex min-h-0 relative">
      {!phone && <Sidebar />}
      <div className="flex-1 min-w-0 flex flex-col" data-drop-zone>
        {/* 채널·DM id 에는 항상 '_' 가 있다. 스레드·저장 항목 같은 특수 화면에는 대화 목록으로 돌아가는 버튼 */}
        {phone && /^[a-z-]+$/.test(channelId) && <PhoneBack />}
        {channelId === 'threads' ? (
          <ThreadsView onOpenThread={openThread} onOpenFile={setFile} />
        ) : channelId === 'saved' ? (
          <SavedView onOpenThread={openThread} onOpenFile={setFile} />
        ) : channelId === 'browse' ? (
          <BrowseView />
        ) : channelId === 'scheduled' ? (
          <ScheduledView />
        ) : channelId === 'later' ? (
          <LaterView />
        ) : channelId === 'directory' ? (
          <DirectoryView />
        ) : channelId === 'workflows' ? (
          <WorkflowsView />
        ) : (
          <ChannelView key={channelId} channelId={channelId} jumpTo={sp.get('m')} onOpenThread={openThread} onOpenFile={setFile} />
        )}
      </div>
      {thread && <ThreadPanel messageId={thread} onClose={closeThread} onOpenFile={setFile} />}
      <FilePreview file={file} onClose={() => setFile(null)} />
    </div>
  )
}

/** 폰: 스레드·저장 항목·둘러보기 화면 위의 뒤로 가기 */
function PhoneBack() {
  const nav = useNavigate()
  return (
    <button onClick={() => nav('/c')} className="h-11 shrink-0 border-b border-slate-200 px-2 flex items-center gap-1 text-sm text-slate-600">
      <ChevronLeft className="w-5 h-5" /> 대화 목록
    </button>
  )
}

function Sidebarless() {
  return (
    <div className="flex-1 flex min-h-0">
      <Sidebar />
      <Empty title="참여한 채널이 없습니다">왼쪽에서 채널을 만들거나 둘러보세요</Empty>
    </div>
  )
}

function ChannelView({ channelId, jumpTo, onOpenThread, onOpenFile }: { channelId: string; jumpTo: string | null; onOpenThread: (id: string) => void; onOpenFile: (f: FileItem) => void }) {
  const me = useStore((s) => s.me!)
  const fromStore = useStore((s) => s.channels.find((c) => c.id === channelId))
  const [ch, setCh] = useState<Channel | null>(fromStore ?? null)
  const [err, setErr] = useState('')
  const [panel, setPanel] = useState<'members' | 'pins' | 'files' | 'settings' | null>(null)
  const [meeting, setMeeting] = useState(false)
  const [summary, setSummary] = useState(false)
  const [tool, setTool] = useState<'canvas' | 'list' | null>(null)
  const [toolSp] = useSearchParams()
  useEffect(() => {
    const p = toolSp.get('panel')
    if (p === 'list' || p === 'canvas') setTool(p)
  }, [toolSp])
  const nav = useNavigate()
  const phone = useIsPhone()

  useEffect(() => {
    api
      .get<Channel>(`/channels/${channelId}`)
      .then(setCh)
      .catch((e) => setErr(e.message))
  }, [channelId, fromStore?.memberCount, fromStore?.topic, fromStore?.name])

  if (err) return <Empty title={err} />
  if (!ch) return <Spinner className="m-8" />
  const isDm = ch.kind === 'dm' || ch.kind === 'group'
  const label = channelLabel(ch, me.id)
  const otherId = ch.kind === 'dm' ? ch.memberIds.find((x) => x !== me.id) : undefined
  const other = useStore.getState().users[otherId ?? '']

  return (
    <>
      <div className="h-14 shrink-0 border-b border-slate-200 px-2 md:px-5 flex items-center gap-2 md:gap-3">
        {phone && (
          <button onClick={() => nav('/c')} className="p-1.5 -ml-1 rounded-md text-slate-600 active:bg-slate-100" title="대화 목록">
            <ChevronLeft className="w-6 h-6" />
          </button>
        )}
        <Menu
          align="left"
          trigger={(open) => (
            <button onClick={open} className="flex items-center gap-1.5 font-bold text-[17px] text-slate-900 hover:bg-slate-100 rounded-md px-1.5 py-1 -ml-1.5 min-w-0 max-w-[45vw] md:max-w-none">
              {isDm ? otherId ? <Avatar userId={otherId} size={22} presence /> : <Users className="w-4 h-4" /> : ch.kind === 'private' ? <Lock className="w-4 h-4" /> : <Hash className="w-4 h-4" />}
              <span className="truncate">{label}</span>
              <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
            </button>
          )}
        >
          {(close) => (
            <>
              <MenuItem
                icon={<Star className="w-4 h-4" />}
                onClick={async () => {
                  close()
                  await api.patch(`/channels/${ch.id}/me`, { starred: !ch.starred })
                  useStore.getState().refreshChannels()
                }}
              >
                {ch.starred ? '즐겨찾기 해제' : '즐겨찾기'}
              </MenuItem>
              <MenuItem
                icon={ch.muted ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
                onClick={async () => {
                  close()
                  await api.patch(`/channels/${ch.id}/me`, { muted: !ch.muted })
                  useStore.getState().refreshChannels()
                }}
              >
                {ch.muted ? '음소거 해제' : '음소거'}
              </MenuItem>
              <div className="px-3 pt-2 pb-1 text-[11px] font-semibold text-slate-400 border-t border-slate-100 mt-1">알림 받기</div>
              {(
                [
                  ['all', '모든 새 메시지'],
                  ['mentions', isDm ? '모든 새 메시지 (기본)' : '멘션·스레드만 (기본)'],
                  ['none', '받지 않음'],
                ] as const
              )
                .filter(([v]) => !(isDm && v === 'all'))
                .map(([v, text]) => {
                  const cur = ch.notifyLevel ?? 'mentions'
                  return (
                    <MenuItem
                      key={v}
                      icon={<Check className={cx('w-4 h-4', cur === v ? 'text-indigo-600' : 'invisible')} />}
                      onClick={async () => {
                        close()
                        await api.patch(`/channels/${ch.id}/me`, { notifyLevel: v === 'mentions' ? null : v })
                        setCh({ ...ch, notifyLevel: v === 'mentions' ? null : v })
                        useStore.getState().refreshChannels()
                      }}
                    >
                      {text}
                    </MenuItem>
                  )
                })}
              <div className="border-t border-slate-100 my-1" />
              <MenuItem icon={<Sparkles className="w-4 h-4" />} onClick={() => (close(), setSummary(true))}>
                AI 요약
              </MenuItem>
              {!isDm && (
                <MenuItem icon={<FileText className="w-4 h-4" />} onClick={() => (close(), setPanel('settings'))}>
                  채널 설정
                </MenuItem>
              )}
              {!isDm && ch.isMember && (
                <MenuItem
                  danger
                  icon={<LogOut className="w-4 h-4" />}
                  onClick={async () => {
                    close()
                    await api.post(`/channels/${ch.id}/leave`)
                    await useStore.getState().refreshChannels()
                    nav('/c')
                  }}
                >
                  채널 나가기
                </MenuItem>
              )}
            </>
          )}
        </Menu>
        {ch.topic && <span className="hidden md:inline text-sm text-slate-500 truncate">{ch.topic}</span>}
        {other?.statusText && (
          <span className="hidden md:inline text-sm text-slate-500 truncate">
            {other.statusEmoji} {other.statusText}
          </span>
        )}
        <div className="flex-1" />
        {!isDm && ch.isMember && <ChannelGoals channelId={ch.id}/>}
        <button onClick={() => setPanel('members')} className="flex items-center gap-1 border border-slate-200 rounded-md px-1.5 py-1 hover:bg-slate-50" title="멤버">
          <span className="hidden md:flex -space-x-1.5">
            {ch.memberIds.slice(0, 3).map((id) => (
              <Avatar key={id} userId={id} size={20} />
            ))}
          </span>
          <span className="text-xs font-medium text-slate-600 px-1">{ch.memberCount}</span>
        </button>
        <IconButton title="고정된 메시지" onClick={() => setPanel('pins')}>
          <Pin className="w-4 h-4" />
        </IconButton>
        <IconButton title="채널 파일" onClick={() => setPanel('files')}>
          <FileText className="w-4 h-4" />
        </IconButton>
        {ch.isMember && ['public','private'].includes(ch.kind) && <IconButton title="채널 아티팩트" onClick={() => nav('/artifacts?channel='+encodeURIComponent(ch.id))}><Files className="w-4 h-4"/></IconButton>}
        <IconButton title="캔버스" onClick={() => setTool('canvas')}>
          <NotebookText className="w-4 h-4" />
        </IconButton>
        <IconButton title="리스트" onClick={() => setTool('list')}>
          <ListTodo className="w-4 h-4" />
        </IconButton>
        <Button size="sm" variant="secondary" icon={<Video className="w-4 h-4" />} onClick={() => setMeeting(true)} title="회의">
          {!phone && '회의'}
        </Button>
      </div>
      {!ch.isMember && ch.kind === 'public' && (
        <div className="bg-indigo-50 border-b border-indigo-100 px-5 py-2 text-sm flex items-center gap-3">
          <span>#{ch.name} 채널을 미리 보는 중입니다.</span>
          <Button
            size="sm"
            onClick={async () => {
              setCh(await api.post(`/channels/${ch.id}/join`))
              useStore.getState().refreshChannels()
            }}
          >
            참여하기
          </Button>
        </div>
      )}
      {summary && <SummaryModal channelId={ch.id} onClose={() => setSummary(false)} />}
      <MessageList
        channelId={ch.id}
        jumpTo={jumpTo}
        onOpenThread={onOpenThread}
        onOpenFile={onOpenFile}
        header={
          <div className="px-5 pt-8 pb-4">
            <div className="text-2xl font-bold text-slate-900 flex items-center gap-2">
              {isDm ? label : `# ${ch.name}`}
            </div>
            <div className="text-sm text-slate-500 mt-1">
              {isDm ? `${label} 님과의 대화가 여기서 시작됩니다.` : `${fmtDate(ch.createdAt)}에 만들어진 채널의 시작입니다. ${ch.description ?? ''}`}
            </div>
          </div>
        }
      />
      <div className="px-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))] md:px-5 md:pb-4">
        {canPostIn(ch) ? (
          <Composer
            channelId={ch.id}
            placeholder={isDm ? `${label}에게 메시지 보내기` : `#${ch.name}에 메시지 보내기`}
            autoFocus={!phone}
            onSend={async (text, fileIds) => {
              await api.post(`/channels/${ch.id}/messages`, { text, fileIds })
            }}
          />
        ) : (
          <PostingNotice ch={ch} />
        )}
      </div>
      {tool === 'canvas' && <CanvasPanel ch={ch} onClose={() => setTool(null)} />}
      {tool === 'list' && <ListPanel ch={ch} onClose={() => setTool(null)} />}
      <ChannelPanel ch={ch} panel={panel} onClose={() => setPanel(null)} onOpenFile={onOpenFile} onChanged={setCh} onOpenThread={onOpenThread} />
      <StartMeetingModal open={meeting} onClose={() => setMeeting(false)} channel={ch} label={label} />
    </>
  )
}

export function StartMeetingModal({ open, onClose, channel, label }: { open: boolean; onClose: () => void; channel?: Channel; label?: string }) {
  const [title, setTitle] = useState('')
  const [mode, setMode] = useState<'none' | 'minutes' | 'audio' | 'video'>('minutes')
  const nav = useNavigate()
  const caps = useAsync(() => api.get<{ stt: boolean; llm: boolean }>('/meetings/capabilities'), [open])
  useEffect(() => {
    if (open) setTitle(`${label ?? ''} 회의`.trim())
  }, [open, label])
  const start = async () => {
    const m = await api.post('/meetings', { title: title || '회의', channelId: channel?.id, recordMode: mode })
    onClose()
    openMeeting(m.id, nav)
  }
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="화상회의 시작"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            취소
          </Button>
          <Button variant="success" icon={<Video className="w-4 h-4" />} onClick={start}>
            시작
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="회의 제목">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Field label="기록 방식" hint="회의 미디어는 맥미니(NAS)를 통해 중계되며, 선택에 따라 NAS 에 저장되고 검색할 수 있게 임베딩됩니다.">
          <div className="grid grid-cols-2 gap-2">
            {(
              [
                ['none', '기록 안 함', '중계만 하고 아무것도 저장하지 않음'],
                ['minutes', '회의록만', caps.data?.llm ? '전사 후 AI 회의록만 남기고 음성은 삭제' : 'LLM 미설정: 전사본(또는 음성) 저장 + 임베딩'],
                ['audio', '음성 녹음', '참가자 음성을 합쳐 저장 + 전사/회의록'],
                ['video', '화면 녹화', '영상·화면공유까지 합성 저장 (HLS 스트리밍)'],
              ] as const
            ).map(([v, t, d]) => (
              <button
                key={v}
                onClick={() => setMode(v)}
                className={cx('text-left border rounded-lg p-2.5', mode === v ? 'border-indigo-500 bg-indigo-50 ring-1 ring-indigo-500' : 'border-slate-200 hover:border-slate-300')}
              >
                <div className="text-sm font-semibold">{t}</div>
                <div className="text-xs text-slate-500 mt-0.5">{d}</div>
              </button>
            ))}
          </div>
        </Field>
        {caps.data && (
          <div className="text-xs text-slate-500 bg-slate-50 rounded-md p-2">
            음성 인식(STT): {caps.data.stt ? '사용 가능' : '미설정'} · 회의록 요약(LLM): {caps.data.llm ? '사용 가능' : '미설정'} — 관리 → AI 설정에서 바꿀 수 있습니다.
          </div>
        )}
      </div>
    </Modal>
  )
}

function ChannelPanel({
  ch,
  panel,
  onClose,
  onOpenFile,
  onChanged,
  onOpenThread,
}: {
  ch: Channel
  panel: 'members' | 'pins' | 'files' | 'settings' | null
  onClose: () => void
  onOpenFile: (f: FileItem) => void
  onChanged: (c: Channel) => void
  onOpenThread: (id: string) => void
}) {
  const users = useStore((s) => s.users)
  const me = useStore((s) => s.me!)
  const [add, setAdd] = useState<string[]>([])
  const [settings, setSettings] = useState({ name: ch.name ?? '', topic: ch.topic ?? '', description: ch.description ?? '' })
  const pins = useAsync(() => (panel === 'pins' ? api.get<Message[]>(`/channels/${ch.id}/pins`) : Promise.resolve([])), [panel, ch.id])
  const files = useAsync(() => (panel === 'files' ? api.get<any[]>(`/channels/${ch.id}/files`) : Promise.resolve([])), [panel, ch.id])
  if (!panel) return null
  const title = { members: `멤버 ${ch.memberCount}명`, pins: '고정된 메시지', files: '채널 파일', settings: '채널 설정' }[panel]
  return (
    <Modal open onClose={onClose} title={title} width="max-w-xl">
      {panel === 'members' && (
        <div>
          {ch.kind !== 'dm' && (
            <div className="mb-4">
              <UserPicker value={add} onChange={setAdd} exclude={ch.memberIds} placeholder="멤버 추가" />
              {add.length > 0 && (
                <Button
                  className="mt-2"
                  size="sm"
                  icon={<UserPlus className="w-4 h-4" />}
                  onClick={async () => {
                    onChanged(await api.post(`/channels/${ch.id}/members`, { userIds: add }))
                    setAdd([])
                    toast.success('초대했습니다')
                  }}
                >
                  {add.length}명 초대
                </Button>
              )}
            </div>
          )}
          <div className="divide-y divide-slate-100">
            {ch.memberIds.map((id) => (
              <div key={id} className="flex items-center gap-3 py-2">
                <Avatar userId={id} size={32} presence />
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium">
                    {users[id]?.name} {id === me.id && <span className="text-slate-400">(나)</span>}
                  </div>
                  <div className="text-xs text-slate-500">{[users[id]?.title, users[id]?.department].filter(Boolean).join(' · ') || `@${users[id]?.handle}`}</div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
      {panel === 'pins' && (
        <div className="-mx-5">
          {pins.loading ? <Spinner className="mx-auto" /> : pins.data?.length ? pins.data.map((m) => <MessageItem key={m.id} m={m} compact={false} onOpenFile={onOpenFile} onOpenThread={onOpenThread} />) : <Empty title="고정된 메시지가 없습니다" />}
        </div>
      )}
      {panel === 'files' && (
        <div className="divide-y divide-slate-100">
          {files.loading ? (
            <Spinner className="mx-auto" />
          ) : files.data?.length ? (
            files.data.map((f) => (
              <button
                key={f.id}
                onClick={async () => onOpenFile(await api.get(`/files/${f.id}`))}
                className="w-full flex items-center gap-3 py-2 text-left hover:bg-slate-50"
              >
                <FileTypeIcon file={f} className="w-6 h-6" />
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium truncate">{f.name}</div>
                  <div className="text-xs text-slate-500">
                    {users[f.ownerId]?.name} · {fmtDate(f.createdAt)}
                  </div>
                </div>
              </button>
            ))
          ) : (
            <Empty title="공유된 파일이 없습니다" />
          )}
        </div>
      )}
      {panel === 'settings' && (
        <div className="space-y-3">
          <Field label="이름">
            <Input value={settings.name} onChange={(e) => setSettings({ ...settings, name: e.target.value })} />
          </Field>
          <Field label="주제">
            <Input value={settings.topic} onChange={(e) => setSettings({ ...settings, topic: e.target.value })} />
          </Field>
          <Field label="설명">
            <Input value={settings.description} onChange={(e) => setSettings({ ...settings, description: e.target.value })} />
          </Field>
          <div className="flex gap-2">
            <Button
              onClick={async () => {
                try {
                  onChanged(await api.patch(`/channels/${ch.id}`, settings))
                  useStore.getState().refreshChannels()
                  onClose()
                } catch (e: any) {
                  toast.error(e.message)
                }
              }}
            >
              저장
            </Button>
            <Button
              variant="secondary"
              icon={<Archive className="w-4 h-4" />}
              onClick={async () => {
                if (!(await confirmDialog('채널을 보관할까요? 메시지는 검색으로 계속 찾을 수 있습니다.'))) return
                await api.patch(`/channels/${ch.id}`, { archived: true })
                useStore.getState().refreshChannels()
                onClose()
              }}
            >
              채널 보관
            </Button>
          </div>
          <ChannelPolicy ch={ch} onChanged={onChanged} />
          <ChannelWebhooks ch={ch} />
        </div>
      )}
    </Modal>
  )
}

function ThreadsView({ onOpenThread, onOpenFile }: { onOpenThread: (id: string) => void; onOpenFile: (f: FileItem) => void }) {
  const r = useAsync(() => api.get<Message[]>('/threads'), [])
  return (
    <>
      <div className="h-14 shrink-0 border-b border-slate-200 px-5 flex items-center font-bold text-[17px] gap-2">
        <MessageSquareText className="w-5 h-5" /> 스레드
      </div>
      <div className="flex-1 overflow-y-auto py-2">
        {r.loading ? <Spinner className="m-8" /> : r.data?.length ? r.data.map((m) => <MessageItem key={m.id} m={m} compact={false} onOpenThread={onOpenThread} onOpenFile={onOpenFile} />) : <Empty title="참여한 스레드가 없습니다" />}
      </div>
    </>
  )
}

function SavedView({ onOpenThread, onOpenFile }: { onOpenThread: (id: string) => void; onOpenFile: (f: FileItem) => void }) {
  const r = useAsync(() => api.get<Message[]>('/saved'), [])
  return (
    <>
      <div className="h-14 shrink-0 border-b border-slate-200 px-5 flex items-center font-bold text-[17px] gap-2">
        <Bookmark className="w-5 h-5" /> 저장된 항목
      </div>
      <div className="flex-1 overflow-y-auto py-2">
        {r.loading ? <Spinner className="m-8" /> : r.data?.length ? r.data.map((m) => <MessageItem key={m.id} m={m} compact={false} onOpenThread={onOpenThread} onOpenFile={onOpenFile} />) : <Empty title="저장한 메시지가 없습니다">메시지에 마우스를 올리고 북마크 아이콘을 누르세요</Empty>}
      </div>
    </>
  )
}

function BrowseView() {
  const r = useAsync(() => api.get<Channel[]>('/channels/browse'), [])
  const [q, setQ] = useState('')
  const nav = useNavigate()
  return (
    <>
      <div className="h-14 shrink-0 border-b border-slate-200 px-5 flex items-center font-bold text-[17px]">채널 둘러보기</div>
      <div className="p-5 overflow-y-auto">
        <Input placeholder="채널 검색" value={q} onChange={(e) => setQ(e.target.value)} className="mb-4 max-w-md" />
        <div className="grid gap-2">
          {(r.data ?? [])
            .filter((c) => (c.name ?? '').includes(q.toLowerCase()))
            .map((c) => (
              <div key={c.id} className="border border-slate-200 rounded-lg p-3 flex items-center gap-3">
                <Hash className="w-4 h-4 text-slate-400" />
                <div className="flex-1">
                  <div className="font-semibold text-sm">
                    {c.name} {c.archived && <span className="text-xs text-slate-400">(보관됨)</span>}
                  </div>
                  <div className="text-xs text-slate-500">
                    멤버 {c.memberCount}명 {c.topic && `· ${c.topic}`}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant={c.isMember ? 'secondary' : 'primary'}
                  onClick={async () => {
                    if (!c.isMember) await api.post(`/channels/${c.id}/join`)
                    await useStore.getState().refreshChannels()
                    nav(`/c/${c.id}`)
                  }}
                >
                  {c.isMember ? '열기' : '참여'}
                </Button>
              </div>
            ))}
        </div>
      </div>
    </>
  )
}

void Select
