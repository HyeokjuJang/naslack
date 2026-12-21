import { useMemo, useState } from 'react'
import { Hash, Lock, Users } from 'lucide-react'
import { api } from '../../lib/api'
import { channelLabel, useStore } from '../../lib/store'
import { cx } from '../../lib/format'
import type { Channel, Message } from '../../lib/types'
import { Avatar, Button, Input, Modal, Textarea, toast } from '../ui'
import { MessageText } from './MessageText'

type Target = { type: 'channel'; channel: Channel; label: string } | { type: 'user'; userId: string; label: string }

/** 메시지를 다른 채널이나 사람에게 전달 */
export function ForwardModal({ message, onClose }: { message: Message; onClose: () => void }) {
  const me = useStore((s) => s.me!)
  const channels = useStore((s) => s.channels)
  const users = useStore((s) => s.users)
  const [query, setQuery] = useState('')
  const [target, setTarget] = useState<Target | null>(null)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)

  const options = useMemo<Target[]>(() => {
    const needle = query.trim().toLowerCase()
    const chans: Target[] = channels
      .filter((c) => !c.archived && c.isMember)
      .map((c) => ({ type: 'channel' as const, channel: c, label: channelLabel(c, me.id) }))
    // 1:1 DM 이 이미 있는 사람은 채널 쪽으로 보이므로 사람 목록에서는 뺀다
    const dmWith = new Set(channels.filter((c) => c.kind === 'dm').flatMap((c) => c.memberIds.filter((id) => id !== me.id)))
    const people: Target[] = Object.values(users)
      .filter((u) => u.active && u.role !== 'bot' && u.role !== 'visitor' && u.id !== me.id && !dmWith.has(u.id))
      .map((u) => ({ type: 'user' as const, userId: u.id, label: u.name }))
    const all = [...chans, ...people]
    const hit = needle
      ? all.filter((t) => (t.label + (t.type === 'user' ? users[t.userId]?.handle ?? '' : '')).toLowerCase().includes(needle))
      : chans.sort((a, b) => ((b as any).channel.lastMessageAt ?? 0) - ((a as any).channel.lastMessageAt ?? 0))
    return hit.slice(0, 30)
  }, [query, channels, users, me.id])

  const send = async () => {
    if (!target) return
    setBusy(true)
    try {
      const channelId = target.type === 'channel' ? target.channel.id : (await api.post<Channel>('/dms', { userIds: [target.userId] })).id
      await api.post(`/messages/${message.id}/forward`, { channelId, text })
      if (target.type === 'user') await useStore.getState().refreshChannels()
      toast.success(`${target.label}에 전달했습니다`)
      onClose()
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setBusy(false)
    }
  }

  const keyOf = (t: Target) => (t.type === 'channel' ? t.channel.id : t.userId)

  return (
    <Modal
      open
      onClose={onClose}
      title="메시지 전달"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            취소
          </Button>
          <Button onClick={send} disabled={!target || busy}>
            전달
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder="채널 또는 사람 이름" />
        <div className="max-h-52 overflow-y-auto border border-slate-200 rounded-md">
          {options.length === 0 && <div className="p-4 text-center text-sm text-slate-400">찾는 대상이 없습니다</div>}
          {options.map((t) => (
            <button
              key={keyOf(t)}
              onClick={() => setTarget(t)}
              className={cx('w-full flex items-center gap-2 px-3 py-1.5 text-left text-sm', target && keyOf(target) === keyOf(t) ? 'bg-indigo-50 text-indigo-700' : 'hover:bg-slate-50')}
            >
              {t.type === 'user' ? (
                <Avatar userId={t.userId} size={20} />
              ) : t.channel.kind === 'dm' ? (
                <Avatar userId={t.channel.memberIds.find((id) => id !== me.id) ?? me.id} size={20} />
              ) : t.channel.kind === 'group' ? (
                <Users className="w-4 h-4 text-slate-500" />
              ) : t.channel.kind === 'private' ? (
                <Lock className="w-4 h-4 text-slate-500" />
              ) : (
                <Hash className="w-4 h-4 text-slate-500" />
              )}
              <span className="truncate">{t.label}</span>
            </button>
          ))}
        </div>
        <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} placeholder="함께 보낼 메시지 (선택)" />
        <div className="border-l-4 border-slate-200 pl-3 text-sm text-slate-600 max-h-28 overflow-y-auto">
          <div className="text-xs font-semibold text-slate-500 mb-0.5">{users[message.userId]?.name}</div>
          {message.text ? <MessageText text={message.text} className="!text-sm" /> : <span className="text-slate-400">첨부 {message.files.length}개</span>}
        </div>
      </div>
    </Modal>
  )
}
