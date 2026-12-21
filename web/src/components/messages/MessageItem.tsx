import { memo, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Bookmark, Copy, MessageSquareText, MoreHorizontal, Pencil, Pin, SmilePlus, Trash2, Video, FileText, Link2, Loader2, Users, Forward, EyeOff, X, Hash, Lock, Paperclip, AlarmClock, Languages, Check, BarChart3 } from 'lucide-react'
import { api } from '../../lib/api'
import { useStore } from '../../lib/store'
import { rt } from '../../lib/ws'
import { isDemo, isMobileApp, shareOrigin } from '../../lib/runtime'
import { openMeeting } from '../../lib/native'
import { cx, dayjs, fmtDateTime, fmtTime, fmtDuration } from '../../lib/format'
import type { FileItem, LinkPreview, Meeting, Message, Poll } from '../../lib/types'
import { Avatar, Badge, Button, Menu, MenuItem, toast, confirmDialog } from '../ui'
import { MessageText } from './MessageText'
import { Attachment } from '../files/Media'
import { Emoji, EmojiPicker, QUICK_EMOJI } from './EmojiPicker'
import { useNavigate } from 'react-router-dom'
import { ForwardModal } from './ForwardModal'
import { LinkPreviews } from '../LinkPreviews'
import { parseInternalLink } from '../../lib/internalLinks'
import { HookAvatar } from './ChannelWebhooks'

export const MessageItem = memo(function MessageItem({
  m,
  compact,
  highlighted,
  inThread,
  onOpenThread,
  onOpenFile,
}: {
  m: Message
  compact: boolean
  highlighted?: boolean
  inThread?: boolean
  onOpenThread?: (id: string) => void
  onOpenFile: (f: FileItem) => void
}) {
  const author = useStore((s) => s.users[m.userId])
  const meId = useStore((s) => s.me!.id)
  const users = useStore((s) => s.users)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(m.text)
  const [picker, setPicker] = useState(false)
  const [forwarding, setForwarding] = useState(false)
  const [translation, setTranslation] = useState<{ lang: string; text: string; loading?: boolean } | null>(null)
  const translate = (lang: string) => {
    setTranslation({ lang, text: '', loading: true })
    api
      .post<{ text: string }>('/ai/translate', { messageId: m.id, lang })
      .then((r) => setTranslation({ lang, text: r.text }))
      .catch((e) => {
        setTranslation(null)
        toast.error(e.message)
      })
  }
  const remindLater = (at: number, label: string) =>
    api
      .post('/reminders', { messageId: m.id, at })
      .then(() => toast.success(`${label}에 알려 드릴게요`))
      .catch((e) => toast.error(e.message))
  const nav = useNavigate()

  // 터치 화면: 메시지를 길게 누르면 호버 툴바와 같은 동작을 아래 시트로 보여 준다 (터치에서는 호버가 없다)
  // 앱(폰 · 태블릿)과 데모에서만 쓴다. 브라우저에서는 전처럼 글자 선택 · 사진 저장 같은 시스템 메뉴를 그대로 둔다.
  const touchSheet = isMobileApp() || isDemo()
  const [sheet, setSheet] = useState(false)
  const [sheetPicker, setSheetPicker] = useState(false)
  const press = useRef({ timer: 0, x: 0, y: 0, fired: false })
  useEffect(() => () => window.clearTimeout(press.current.timer), [])
  const endPress = () => window.clearTimeout(press.current.timer)
  const onTouchStart = (e: React.TouchEvent) => {
    endPress()
    press.current.fired = false
    if (!touchSheet) return
    if (sheet || sheetPicker || editing || m.deleted || e.touches.length !== 1) return
    if ((e.target as HTMLElement).closest?.('a, input, textarea, select, video, audio, [contenteditable]')) return
    const t = e.touches[0]
    press.current.x = t.clientX
    press.current.y = t.clientY
    press.current.timer = window.setTimeout(() => {
      press.current.fired = true
      window.getSelection()?.removeAllRanges()
      setSheet(true)
    }, 500)
  }
  const onTouchMove = (e: React.TouchEvent) => {
    const t = e.touches[0]
    // 손가락이 움직였으면(스크롤) 길게 누르기가 아니다
    if (!t || Math.hypot(t.clientX - press.current.x, t.clientY - press.current.y) > 10) endPress()
  }
  const onTouchEnd = (e: React.TouchEvent) => {
    endPress()
    if (!press.current.fired) return
    // 손을 뗄 때 생기는 클릭이 방금 연 시트를 닫거나 아래 버튼을 누르지 않게
    press.current.fired = false
    if (e.cancelable) e.preventDefault()
  }

  if (m.kind === 'system')
    return (
      <div className="flex items-center gap-2 px-5 py-1 text-sm text-slate-500" id={`m-${m.id}`}>
        <span className="w-9 flex justify-center">
          <Avatar user={author} size={20} />
        </span>
        <span className="font-medium text-slate-600">{author?.name}</span>
        <MessageText text={m.text} className="!text-sm !text-slate-500" />
        <span className="text-xs text-slate-400">{fmtTime(m.createdAt)}</span>
      </div>
    )

  const react = (emoji: string) => api.post(`/messages/${m.id}/reactions`, { emoji }).catch((e) => toast.error(e.message))
  const save = async () => {
    if (!draft.trim()) return
    await api.patch(`/messages/${m.id}`, { text: draft })
    setEditing(false)
  }
  const copyLink = () => {
    navigator.clipboard.writeText(`${shareOrigin()}/c/${m.channelId}?m=${m.id}`)
    toast.info('링크를 복사했습니다')
  }
  const copyText = () => {
    const shown = (document.getElementById(`m-${m.id}`)?.querySelector('.msg-text') as HTMLElement | null)?.innerText
    void navigator.clipboard?.writeText(shown || m.text).then(
      () => toast.info('메시지를 복사했습니다'),
      () => toast.error('복사하지 못했습니다'),
    )
  }
  const canDelete = m.userId === meId || ['owner', 'admin'].includes(useStore.getState().me!.role)

  return (
    <div
      id={`m-${m.id}`}
      className={cx(
        'group relative flex gap-2.5 px-5 hover:bg-slate-50 transition-colors',
        compact ? 'py-0.5' : 'pt-2 pb-0.5',
        highlighted && 'bg-amber-50 hover:bg-amber-50',
        m.pinned && 'bg-amber-50/40',
        // 앱의 터치 화면에서는 길게 눌러도 글자 선택 · 시스템 메뉴 대신 동작 시트가 뜬다 (복사는 시트의 "메시지 복사")
        touchSheet && !editing && !m.deleted && 'pointer-coarse:select-none pointer-coarse:[-webkit-touch-callout:none]',
        sheet && 'bg-slate-100',
      )}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={endPress}
      onContextMenu={(e) => {
        // 안드로이드는 길게 누르면 contextmenu 를 보낸다: 시트와 겹치지 않게 막는다 (링크 · 입력칸은 그대로)
        if (press.current.fired || sheet) e.preventDefault()
      }}
    >
      <div className="w-9 shrink-0">
        {compact ? (
          <span className="invisible group-hover:visible text-[10px] text-slate-400 leading-6 block text-right pr-1">{fmtTime(m.createdAt).replace(/^(오전|오후) /, '')}</span>
        ) : m.meta?.webhookId ? (
          <HookAvatar name={m.meta?.botName ?? '?'} url={m.meta?.botAvatar} size={36} />
        ) : (
          <Avatar user={author} size={36} />
        )}
      </div>
      <div className="flex-1 min-w-0">
        {!compact && (
          <div className="flex items-baseline gap-2">
            <span className="font-semibold text-[15px] text-slate-900">{m.meta?.botName ?? author?.name ?? '알 수 없음'}</span>
            {m.kind === 'bot' && <Badge>봇</Badge>}
            {author?.statusEmoji && <span title={author.statusText ?? ''}>{author.statusEmoji}</span>}
            <span className="text-xs text-slate-400" title={fmtDateTime(m.createdAt)}>
              {fmtTime(m.createdAt)}
            </span>
            {m.pinned && (
              <span className="text-xs text-amber-600 flex items-center gap-0.5">
                <Pin className="w-3 h-3" />
                고정됨
              </span>
            )}
          </div>
        )}
        {m.alsoChannel && !inThread && m.parentId && (
          <button onClick={() => onOpenThread?.(m.parentId!)} className="text-xs text-slate-500 hover:underline">
            스레드에 답글:
          </button>
        )}
        {editing ? (
          <div className="mt-1">
            <textarea
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void save()
                }
                if (e.key === 'Escape') setEditing(false)
              }}
              className="w-full border border-slate-300 rounded-md p-2 text-[15px] outline-none focus:border-indigo-500"
              rows={Math.min(8, draft.split('\n').length + 1)}
            />
            <div className="flex gap-2 mt-1">
              <Button size="sm" variant="secondary" onClick={() => setEditing(false)}>
                취소
              </Button>
              <Button size="sm" onClick={save}>
                저장
              </Button>
            </div>
          </div>
        ) : m.deleted ? (
          <div className="text-sm italic text-slate-400">삭제된 메시지입니다</div>
        ) : (
          m.text && (
            <div className="flex items-end gap-1">
              <MessageText text={m.text} />
              {m.editedAt && <span className="text-[11px] text-slate-400 shrink-0">(편집됨)</span>}
            </div>
          )
        )}
        {m.meta?.link && !m.meta?.card && (
          <button onClick={() => nav(m.meta.link)} className="mt-1 text-sm text-indigo-600 hover:underline">
            열기 →
          </button>
        )}
        {Array.isArray(m.meta?.slackFiles) && m.meta.slackFiles.length > 0 && (
          <div className="mt-1 text-xs text-slate-400">
            슬랙에서 가져오지 못한 첨부: {m.meta.slackFiles.map((f: { name: string }) => f.name).join(', ')}
          </div>
        )}
        {translation && (
          <div className="mt-1 border-l-2 border-sky-300 pl-2.5 text-[14px] text-slate-700">
            <div className="text-[11px] text-sky-600 font-semibold flex items-center gap-1">
              <Languages className="w-3 h-3" /> AI 번역
              <button onClick={() => setTranslation(null)} className="ml-1 text-slate-400 hover:text-slate-600" title="번역 닫기">
                <X className="w-3 h-3" />
              </button>
            </div>
            {translation.loading ? <Loader2 className="w-4 h-4 animate-spin text-slate-400 my-1" /> : <MessageText text={translation.text} className="!text-[14px]" />}
          </div>
        )}
        {m.meta?.poll && !m.deleted && <PollCard m={m} poll={m.meta.poll as Poll} meId={meId} />}
        {m.meta?.forward && <ForwardedCard f={m.meta.forward} />}
        {!m.deleted && <LinkPreviews text={m.text} exclude={m.id} className="mt-1.5" />}
        {!m.deleted && Array.isArray(m.meta?.unfurls) && m.meta.unfurls.some((p: LinkPreview) => !parseInternalLink(p.url)) && (
          <div className="mt-1.5 space-y-1.5">
            {(m.meta.unfurls as LinkPreview[]).filter((p) => !parseInternalLink(p.url)).map((p) => (
              <UnfurlCard key={p.url} p={p} canRemove={m.userId === meId} onRemove={() => api.del(`/messages/${m.id}/unfurls`).catch((e) => toast.error(e.message))} />
            ))}
          </div>
        )}
        {m.meta?.card === 'meeting' && m.meta.meetingId && <MeetingCard meetingId={m.meta.meetingId} />}
        {m.meta?.card === 'meeting-summary' && m.meta.meetingId && <MeetingSummaryLink meetingId={m.meta.meetingId} />}
        {m.files.length > 0 && (
          <div className="flex flex-wrap gap-2 mt-1.5">
            {m.files.map((f) => (
              <Attachment key={f.id} file={f} onOpen={onOpenFile} />
            ))}
          </div>
        )}
        {m.reactions.length > 0 && (
          <div className="flex flex-wrap gap-1 mt-1">
            {m.reactions.map((r) => (
              <button
                key={r.emoji}
                onClick={() => react(r.emoji)}
                title={r.users.map((u) => users[u]?.name).join(', ')}
                className={cx(
                  'flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs',
                  r.users.includes(meId) ? 'bg-indigo-50 border-indigo-300 text-indigo-700' : 'bg-white border-slate-200 text-slate-600 hover:border-slate-400',
                )}
              >
                <Emoji value={r.emoji} className="text-sm leading-none" />
                {r.users.length}
              </button>
            ))}
          </div>
        )}
        {!inThread && m.replyCount > 0 && (
          <button onClick={() => onOpenThread?.(m.id)} className="mt-1 flex items-center gap-2 rounded-md px-1 py-1 -ml-1 hover:bg-white hover:border-slate-200 border border-transparent group/thread">
            <span className="flex -space-x-1">
              {m.replyUsers.slice(0, 4).map((u) => (
                <Avatar key={u} userId={u} size={20} />
              ))}
            </span>
            <span className="text-xs font-semibold text-indigo-600">답글 {m.replyCount}개</span>
            {m.lastReplyAt && <span className="text-xs text-slate-400">마지막 답글 {fmtTime(m.lastReplyAt)}</span>}
          </button>
        )}
      </div>

      {/* 호버 툴바 */}
      {!m.deleted && !editing && (
        <div className="absolute -top-3 right-4 hidden group-hover:flex has-data-menu-open:flex items-center bg-white border border-slate-200 rounded-lg shadow-sm">
          {QUICK_EMOJI.slice(0, 3).map((e) => (
            <button key={e} onClick={() => react(e)} className="px-1.5 py-1 hover:bg-slate-100 rounded-md text-base">
              {e}
            </button>
          ))}
          <div className="relative">
            <button onClick={() => setPicker(true)} className="p-1.5 hover:bg-slate-100 rounded-md text-slate-500" title="반응 추가">
              <SmilePlus className="w-4 h-4" />
            </button>
            {picker && (
              <EmojiPicker
                className="right-0 top-full mt-1"
                onPick={(e) => {
                  react(e)
                  setPicker(false)
                }}
                onClose={() => setPicker(false)}
              />
            )}
          </div>
          {!inThread && (
            <button onClick={() => onOpenThread?.(m.id)} className="p-1.5 hover:bg-slate-100 rounded-md text-slate-500" title="스레드에서 답글">
              <MessageSquareText className="w-4 h-4" />
            </button>
          )}
          <button onClick={() => api.post(`/messages/${m.id}/save`).then(() => toast.success('저장한 항목을 바꿨습니다'))} className="p-1.5 hover:bg-slate-100 rounded-md text-slate-500" title="저장">
            <Bookmark className="w-4 h-4" />
          </button>
          <Menu
            trigger={(open) => (
              <button onClick={open} className="p-1.5 hover:bg-slate-100 rounded-md text-slate-500" title="더보기">
                <MoreHorizontal className="w-4 h-4" />
              </button>
            )}
          >
            {(close) => (
              <>
                <MenuItem
                  icon={<Pin className="w-4 h-4" />}
                  onClick={() => {
                    close()
                    api.post(`/messages/${m.id}/pin`)
                  }}
                >
                  {m.pinned ? '고정 해제' : '채널에 고정'}
                </MenuItem>
                <MenuItem
                  icon={<Copy className="w-4 h-4" />}
                  onClick={() => {
                    close()
                    copyLink()
                  }}
                >
                  링크 복사
                </MenuItem>
                <MenuItem
                  icon={<Forward className="w-4 h-4" />}
                  onClick={() => {
                    close()
                    setForwarding(true)
                  }}
                >
                  전달
                </MenuItem>
                {!inThread && (
                  <MenuItem
                    icon={<EyeOff className="w-4 h-4" />}
                    onClick={() => {
                      close()
                      api
                        .post(`/channels/${m.channelId}/unread`, { messageId: m.id })
                        .then(() => window.dispatchEvent(new CustomEvent('naslack:unread', { detail: { channelId: m.channelId, messageId: m.id } })))
                        .catch((e) => toast.error(e.message))
                    }}
                  >
                    여기부터 안 읽음으로 표시
                  </MenuItem>
                )}
                <div className="px-3 pt-2 pb-1 text-[11px] font-semibold text-slate-400 border-t border-slate-100 mt-1">나중에 알림</div>
                {laterPresets().map((p) => (
                  <MenuItem key={p.label} icon={<AlarmClock className="w-4 h-4" />} onClick={() => (close(), void remindLater(p.at, p.label))}>
                    {p.label}
                  </MenuItem>
                ))}
                {m.text && (
                  <>
                    <div className="px-3 pt-2 pb-1 text-[11px] font-semibold text-slate-400 border-t border-slate-100 mt-1">AI 번역</div>
                    {[
                      ['ko', '한국어로'],
                      ['en', '영어로'],
                      ['ja', '일본어로'],
                    ].map(([lang, label]) => (
                      <MenuItem key={lang} icon={<Languages className="w-4 h-4" />} onClick={() => (close(), translate(lang))}>
                        {label}
                      </MenuItem>
                    ))}
                    <div className="border-t border-slate-100 my-1" />
                  </>
                )}
                {m.userId === meId && (
                  <MenuItem
                    icon={<Pencil className="w-4 h-4" />}
                    onClick={() => {
                      close()
                      setDraft(m.text)
                      setEditing(true)
                    }}
                  >
                    수정
                  </MenuItem>
                )}
                {canDelete && (
                  <MenuItem
                    danger
                    icon={<Trash2 className="w-4 h-4" />}
                    onClick={() => {
                      close()
                      void confirmDialog('메시지를 삭제할까요?', { danger: true }).then((ok) => void (ok && api.del(`/messages/${m.id}`)))
                    }}
                  >
                    삭제
                  </MenuItem>
                )}
              </>
            )}
          </Menu>
        </div>
      )}
      {forwarding && <ForwardModal message={m} onClose={() => setForwarding(false)} />}
      {sheet && (
        <ActionSheet onClose={() => setSheet(false)}>
          {(close) => (
            <>
              <div className="flex items-center justify-between gap-1 px-4 pb-2">
                {QUICK_EMOJI.slice(0, 6).map((e) => (
                  <button key={e} onClick={() => (close(), void react(e))} className="w-11 h-11 rounded-full bg-slate-100 active:bg-slate-200 text-xl flex items-center justify-center">
                    {e}
                  </button>
                ))}
                <button onClick={() => (close(), setSheetPicker(true))} className="w-11 h-11 rounded-full bg-slate-100 active:bg-slate-200 text-slate-600 flex items-center justify-center" title="반응 추가">
                  <SmilePlus className="w-5 h-5" />
                </button>
              </div>
              <div className="border-t border-slate-100" />
              {!inThread && (
                <SheetItem icon={<MessageSquareText className="w-5 h-5" />} onClick={() => (close(), onOpenThread?.(m.id))}>
                  스레드에서 답글
                </SheetItem>
              )}
              <SheetItem icon={<Bookmark className="w-5 h-5" />} onClick={() => (close(), void api.post(`/messages/${m.id}/save`).then(() => toast.success('저장한 항목을 바꿨습니다')))}>
                저장
              </SheetItem>
              <SheetItem icon={<Pin className="w-5 h-5" />} onClick={() => (close(), void api.post(`/messages/${m.id}/pin`))}>
                {m.pinned ? '고정 해제' : '채널에 고정'}
              </SheetItem>
              {m.userId === meId && (
                <SheetItem
                  icon={<Pencil className="w-5 h-5" />}
                  onClick={() => {
                    close()
                    setDraft(m.text)
                    setEditing(true)
                  }}
                >
                  수정
                </SheetItem>
              )}
              {m.text && (
                <SheetItem icon={<Copy className="w-5 h-5" />} onClick={() => (close(), copyText())}>
                  메시지 복사
                </SheetItem>
              )}
              <SheetItem icon={<Link2 className="w-5 h-5" />} onClick={() => (close(), copyLink())}>
                링크 복사
              </SheetItem>
              <SheetItem icon={<Forward className="w-5 h-5" />} onClick={() => (close(), setForwarding(true))}>
                전달
              </SheetItem>
              {canDelete && (
                <SheetItem
                  danger
                  icon={<Trash2 className="w-5 h-5" />}
                  onClick={() => {
                    close()
                    void confirmDialog('메시지를 삭제할까요?', { danger: true }).then((ok) => void (ok && api.del(`/messages/${m.id}`)))
                  }}
                >
                  삭제
                </SheetItem>
              )}
            </>
          )}
        </ActionSheet>
      )}
      {sheetPicker &&
        createPortal(
          <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-end justify-center px-4 pb-[calc(1rem+env(safe-area-inset-bottom))]">
            <EmojiPicker
              className="!relative"
              onPick={(e) => {
                void react(e)
                setSheetPicker(false)
              }}
              onClose={() => setSheetPicker(false)}
            />
          </div>,
          document.body,
        )}
    </div>
  )
})

/** 터치 화면용 아래 시트 (메시지를 길게 눌렀을 때) */
function ActionSheet({ onClose, children }: { onClose: () => void; children: (close: () => void) => React.ReactNode }) {
  const openedAt = useRef(Date.now())
  // 화면 밖(body)에 그려도 React 이벤트는 메시지 줄까지 올라간다: 줄의 터치 처리와 섞이지 않게 여기서 멈춘다
  const stop = (e: React.SyntheticEvent) => e.stopPropagation()
  return createPortal(
    <div
      className="fixed inset-0 z-50 bg-slate-900/50 flex items-end justify-center select-none"
      onClick={(e) => {
        e.stopPropagation()
        // 길게 누른 손을 뗄 때 생기는 클릭으로 바로 닫히지 않게
        if (Date.now() - openedAt.current > 400) onClose()
      }}
      onTouchStart={stop}
      onTouchMove={stop}
      onTouchEnd={stop}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="w-full max-w-md max-h-[80%] overflow-y-auto bg-white rounded-t-2xl pt-3 pb-[calc(0.5rem+env(safe-area-inset-bottom))]" onClick={stop}>
        <div className="mx-auto mb-3 h-1 w-9 rounded-full bg-slate-200" />
        {children(onClose)}
      </div>
    </div>,
    document.body,
  )
}

function SheetItem({ icon, danger, onClick, children }: { icon: React.ReactNode; danger?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button onClick={onClick} className={cx('w-full flex items-center gap-3 px-5 py-3 text-left text-[15px] active:bg-slate-100', danger ? 'text-rose-600' : 'text-slate-700')}>
      {icon}
      {children}
    </button>
  )
}

function laterPresets() {
  const now = dayjs()
  const daysToMon = (8 - now.day()) % 7 || 7
  return [
    { label: '20분 뒤', at: now.add(20, 'minute').valueOf() },
    { label: '1시간 뒤', at: now.add(1, 'hour').valueOf() },
    { label: '3시간 뒤', at: now.add(3, 'hour').valueOf() },
    { label: '내일 오전 9시', at: now.add(1, 'day').hour(9).startOf('hour').valueOf() },
    { label: '다음 주 월요일', at: now.add(daysToMon, 'day').hour(9).startOf('hour').valueOf() },
  ]
}

function PollCard({ m, poll, meId }: { m: Message; poll: Poll; meId: string }) {
  const users = useStore((s) => s.users)
  const [mine, setMine] = useState<number[] | null>(() => (poll.voters ? poll.voters.flatMap((v, i) => (v.includes(meId) ? [i] : [])) : null))
  const [busy, setBusy] = useState(false)
  // 익명 투표는 내가 고른 것을 따로 묻는다
  useEffect(() => {
    if (poll.voters) setMine(poll.voters.flatMap((v, i) => (v.includes(meId) ? [i] : [])))
    else if (mine === null) api.get<{ mine: number[] }>(`/messages/${m.id}/vote`).then((r) => setMine(r.mine)).catch(() => setMine([]))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [poll.voters, m.id, meId])
  const total = poll.counts.reduce((a, b) => a + b, 0)
  const vote = async (i: number) => {
    if (poll.closed || busy) return
    setBusy(true)
    try {
      const r = await api.post<{ mine: number[] }>(`/messages/${m.id}/vote`, { option: i })
      setMine(r.mine)
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="mt-1.5 max-w-md border border-slate-200 rounded-lg p-3 bg-white">
      <div className="flex items-center gap-1.5 text-xs text-slate-500 mb-2">
        <BarChart3 className="w-3.5 h-3.5" />
        {poll.closed ? '마감된 투표' : poll.multi ? '여러 개 고를 수 있어요' : '하나만 고르세요'}
        {poll.anonymous && ' · 익명'}
      </div>
      <div className="space-y-1.5">
        {poll.options.map((o, i) => {
          const n = poll.counts[i] ?? 0
          const pct = total ? Math.round((n / total) * 100) : 0
          const picked = mine?.includes(i)
          return (
            <button
              key={i}
              onClick={() => vote(i)}
              disabled={poll.closed}
              className={cx(
                'relative w-full text-left rounded-md border px-3 py-1.5 overflow-hidden',
                picked ? 'border-indigo-400' : 'border-slate-200',
                !poll.closed && 'hover:border-indigo-300',
              )}
            >
              <div className={cx('absolute inset-y-0 left-0', picked ? 'bg-indigo-100' : 'bg-slate-100')} style={{ width: `${pct}%` }} />
              <div className="relative flex items-center gap-2 text-sm">
                {picked && <Check className="w-3.5 h-3.5 text-indigo-600 shrink-0" />}
                <span className="flex-1 min-w-0 break-words">{o}</span>
                {!poll.anonymous && poll.voters?.[i]?.length ? (
                  <span className="flex -space-x-1" title={poll.voters[i].map((u) => users[u]?.name).join(', ')}>
                    {poll.voters[i].slice(0, 3).map((u) => (
                      <Avatar key={u} userId={u} size={16} />
                    ))}
                  </span>
                ) : null}
                <span className="text-xs text-slate-500 tabular-nums w-14 text-right">
                  {n}표 {total ? `${pct}%` : ''}
                </span>
              </div>
            </button>
          )
        })}
      </div>
      <div className="flex items-center mt-2 text-xs text-slate-400">
        <span>{poll.voterCount}명 참여</span>
        <span className="flex-1" />
        {(m.userId === meId || ['owner', 'admin'].includes(useStore.getState().me?.role ?? '')) && (
          <button onClick={() => api.post(`/messages/${m.id}/poll/close`).catch((e) => toast.error(e.message))} className="hover:text-indigo-600">
            {poll.closed ? '다시 열기' : '마감하기'}
          </button>
        )}
      </div>
    </div>
  )
}

function UnfurlCard({ p, canRemove, onRemove }: { p: LinkPreview; canRemove: boolean; onRemove: () => void }) {
  const [imgOk, setImgOk] = useState(true)
  return (
    <div className="group/unfurl relative flex gap-3 max-w-xl border-l-4 border-slate-200 pl-3 py-0.5">
      <div className="min-w-0 flex-1">
        {p.siteName && <div className="text-xs font-semibold text-slate-500 truncate">{p.siteName}</div>}
        <a href={p.url} target="_blank" rel="noreferrer" className="block text-[14px] font-semibold text-indigo-600 hover:underline line-clamp-2">
          {p.title}
        </a>
        {p.description && <div className="text-[13px] text-slate-600 line-clamp-3 mt-0.5">{p.description}</div>}
      </div>
      {p.image && imgOk && (
        <a href={p.url} target="_blank" rel="noreferrer" className="shrink-0">
          <img src={p.image} alt="" referrerPolicy="no-referrer" loading="lazy" onError={() => setImgOk(false)} className="w-20 h-20 object-cover rounded-md border border-slate-200" />
        </a>
      )}
      {canRemove && (
        <button onClick={onRemove} title="미리보기 지우기" className="absolute -left-2 -top-1 hidden group-hover/unfurl:flex w-5 h-5 items-center justify-center rounded-full bg-white border border-slate-200 text-slate-500 hover:text-rose-600">
          <X className="w-3 h-3" />
        </button>
      )}
    </div>
  )
}

interface ForwardMeta {
  messageId: string
  channelId: string
  channelName: string | null
  channelKind: string
  userId: string
  text: string
  createdAt: number
  files?: { id: string; name: string; kind: string }[]
}

function ForwardedCard({ f }: { f: ForwardMeta }) {
  const author = useStore((s) => s.users[f.userId])
  const nav = useNavigate()
  return (
    <div className="mt-1 max-w-2xl border-l-4 border-slate-300 pl-3 py-0.5">
      <div className="flex items-center gap-1.5 text-[13px]">
        <Avatar user={author} size={18} />
        <span className="font-semibold text-slate-800">{author?.name ?? '알 수 없음'}</span>
        <span className="text-xs text-slate-400">{fmtDateTime(f.createdAt)}</span>
      </div>
      {f.text && <MessageText text={f.text} className="!text-[14px]" />}
      {f.files && f.files.length > 0 && (
        <div className="mt-0.5 text-xs text-slate-500 flex items-center gap-1">
          <Paperclip className="w-3 h-3" />
          {f.files.map((x) => x.name).join(', ')}
        </div>
      )}
      <button onClick={() => nav(`/c/${f.channelId}?m=${f.messageId}`)} className="mt-0.5 text-xs text-slate-500 hover:text-indigo-600 hover:underline flex items-center gap-0.5">
        {f.channelName ? (
          <>
            {f.channelKind === 'private' ? <Lock className="w-3 h-3" /> : <Hash className="w-3 h-3" />}
            {f.channelName}에서 전달됨 · 원본 보기
          </>
        ) : (
          '다이렉트 메시지에서 전달됨 · 원본 보기'
        )}
      </button>
    </div>
  )
}

const MODE_LABEL: Record<string, string> = { none: '기록 안 함', minutes: '회의록만', audio: '음성 녹음', video: '화면 녹화' }

function MeetingCard({ meetingId }: { meetingId: string }) {
  const [m, setM] = useState<(Meeting & { live?: boolean; peers?: number }) | null>(null)
  const [gone, setGone] = useState(false)
  const nav = useNavigate()
  useEffect(() => {
    api.get(`/meetings/${meetingId}`).then(setM).catch(() => setGone(true))
    return rt.on('meeting.updated', (d) => {
      if (d.id !== meetingId) return
      if (d.deleted) return setGone(true)
      api.get(`/meetings/${meetingId}`).then(setM)
    })
  }, [meetingId])
  if (gone) return <div className="mt-1 text-sm text-slate-400">삭제된 회의입니다</div>
  if (!m) return <Loader2 className="w-4 h-4 animate-spin text-slate-400 mt-1" />
  const live = m.status === 'live'
  return (
    <div className={cx('mt-1.5 max-w-md rounded-lg border p-3 flex items-center gap-3', live ? 'border-emerald-300 bg-emerald-50/50' : 'border-slate-200 bg-slate-50')}>
      <div className={cx('w-10 h-10 rounded-lg flex items-center justify-center', live ? 'bg-emerald-600 text-white' : 'bg-slate-200 text-slate-500')}>
        <Video className="w-5 h-5" />
      </div>
      <div className="flex-1 min-w-0">
        <div className="font-semibold text-sm truncate">{m.title}</div>
        <div className="text-xs text-slate-500 flex items-center gap-2">
          {live ? (
            <span className="text-emerald-700 font-medium flex items-center gap-1">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" /> 진행 중 · <Users className="w-3 h-3" /> {m.peers ?? m.participants.filter((p) => !p.leftAt).length}
            </span>
          ) : m.status === 'processing' ? (
            <span className="flex items-center gap-1">
              <Loader2 className="w-3 h-3 animate-spin" /> 회의록 정리 중
            </span>
          ) : m.status === 'ended' ? (
            <span>종료됨{m.startedAt && m.endedAt ? ` · ${fmtDuration((m.endedAt - m.startedAt) / 1000)}` : ''}</span>
          ) : (
            <span>{m.scheduledAt ? `예정 ${fmtDateTime(m.scheduledAt)}` : '대기 중'}</span>
          )}
          <span>· {MODE_LABEL[m.recordMode]}</span>
        </div>
      </div>
      {m.status === 'ended' ? (
        <Button size="sm" variant="secondary" icon={<FileText className="w-3.5 h-3.5" />} onClick={() => nav(`/meetings/${m.id}`)}>
          기록 보기
        </Button>
      ) : m.status !== 'processing' ? (
        <Button size="sm" variant="success" onClick={() => openMeeting(m.id, nav)}>
          참가
        </Button>
      ) : null}
    </div>
  )
}

function MeetingSummaryLink({ meetingId }: { meetingId: string }) {
  const nav = useNavigate()
  return (
    <button onClick={() => nav(`/meetings/${meetingId}`)} className="mt-1 text-sm text-indigo-600 hover:underline flex items-center gap-1">
      <FileText className="w-4 h-4" /> 회의록 · 녹화 보기
    </button>
  )
}
