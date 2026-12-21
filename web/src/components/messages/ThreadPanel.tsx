import { ChannelGoals } from '../../pages/goals/ChannelGoals'
import { useEffect, useRef, useState } from 'react'
import { Sparkles, X } from 'lucide-react'
import { api } from '../../lib/api'
import { rt } from '../../lib/ws'
import { useStore, channelLabel } from '../../lib/store'
import { isDemo, isNativeApp } from '../../lib/runtime'
import { cx } from '../../lib/format'
import type { FileItem, Message } from '../../lib/types'
import { IconButton, Spinner } from '../ui'
import { MessageItem } from './MessageItem'
import { Composer } from './Composer'
import { SummaryModal } from './ProductivityViews'
import { canPostIn } from './ChannelTools'

export function ThreadPanel({ messageId, onClose, onOpenFile }: { messageId: string; onClose: () => void; onOpenFile: (f: FileItem) => void }) {
  const [parent, setParent] = useState<Message | null>(null)
  const [replies, setReplies] = useState<Message[]>([])
  const bottom = useRef<HTMLDivElement>(null)
  const me = useStore((s) => s.me!)
  const channel = useStore((s) => s.channels.find((c) => c.id === parent?.channelId))
  const [summary, setSummary] = useState(false)

  useEffect(() => {
    setParent(null)
    api.get(`/messages/${messageId}/thread`).then((r) => {
      setParent(r.parent)
      setReplies(r.replies)
      setTimeout(() => bottom.current?.scrollIntoView(), 0)
    })
    const offs = [
      rt.on('message.new', (m: Message) => {
        if (m.parentId !== messageId) return
        setReplies((x) => (x.some((y) => y.id === m.id) ? x : [...x, m]))
        setTimeout(() => bottom.current?.scrollIntoView({ behavior: 'smooth' }), 0)
      }),
      rt.on('message.updated', (m: Message) => {
        if (m.id === messageId) setParent(m)
        else if (m.parentId === messageId) setReplies((x) => x.map((y) => (y.id === m.id ? m : y)))
      }),
    ]
    return () => offs.forEach((o) => o())
  }, [messageId])

  const drawer = isNativeApp() || isDemo()
  return (
    <aside
      data-drop-zone
      className={cx(
        'fixed inset-0 z-40 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] md:w-[420px] shrink-0 md:border-l border-slate-200 flex flex-col bg-white',
        // 앱(태블릿 · 좁은 창): 1100px 아래에서는 대화 영역 오른쪽에 겹쳐 띄운다. 메시지 화면 안에만 놓여(MessagesPage 의 relative) 위쪽 바는 가리지 않는다.
        // 브라우저: 전과 같이 768px 부터 대화 옆에 나란히 둔다.
        drawer
          ? 'md:absolute md:inset-y-0 md:left-auto md:right-0 md:pt-0 md:shadow-2xl min-[1100px]:p-0 min-[1100px]:static min-[1100px]:z-auto min-[1100px]:shadow-none'
          : 'md:p-0 md:static md:z-auto',
      )}
    >
      <div className="h-14 shrink-0 border-b border-slate-200 px-4 flex items-center">
        <div>
          <div className="font-semibold text-[15px]">스레드</div>
          {channel && <div className="text-xs text-slate-500">{channel.kind === 'public' || channel.kind === 'private' ? '#' : ''}{channelLabel(channel, me.id)}</div>}
        </div>
        <div className="flex-1" />
        {channel?.isMember && (channel.kind==='public'||channel.kind==='private') && parent?.id===messageId && <ChannelGoals channelId={channel.id} threadId={messageId}/>}
        {parent && replies.length >= 3 && (
          <IconButton title="AI 스레드 요약" onClick={() => setSummary(true)}>
            <Sparkles className="w-4 h-4" />
          </IconButton>
        )}
        <IconButton title="닫기" onClick={onClose}>
          <X className="w-4 h-4" />
        </IconButton>
      </div>
      {summary && parent && <SummaryModal channelId={parent.channelId} parentId={parent.id} onClose={() => setSummary(false)} />}
      <div className="flex-1 overflow-y-auto py-2">
        {!parent ? (
          <div className="flex justify-center py-10">
            <Spinner />
          </div>
        ) : (
          <>
            <MessageItem m={parent} compact={false} inThread onOpenFile={onOpenFile} />
            <div className="flex items-center gap-2 px-5 my-2 text-xs text-slate-500">
              답글 {replies.length}개 <div className="flex-1 border-t border-slate-200" />
            </div>
            {replies.map((r, i) => (
              <MessageItem
                key={r.id}
                m={r}
                inThread
                compact={i > 0 && replies[i - 1].userId === r.userId && r.createdAt - replies[i - 1].createdAt < 5 * 60_000}
                onOpenFile={onOpenFile}
              />
            ))}
            <div ref={bottom} />
          </>
        )}
      </div>
      {parent && (
        <div className="p-3 pt-0">
          {channel && !canPostIn(channel, true) ? (
            <div className="text-sm text-slate-400 text-center py-2">채널 관리자만 답글을 쓸 수 있습니다</div>
          ) : (
          <Composer
            channelId={parent.channelId}
            parentId={parent.id}
            placeholder="답글 남기기…"
            autoFocus
            showAlsoChannel={!channel || canPostIn(channel)}
            onSend={async (text, fileIds, alsoChannel) => {
              await api.post(`/channels/${parent.channelId}/messages`, { text, fileIds, parentId: parent.id, alsoChannel })
            }}
          />
          )}
        </div>
      )}
    </aside>
  )
}
