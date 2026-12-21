import { useState } from 'react'
import { Check, Copy, KeyRound, Pencil, Plus, Trash2, Webhook } from 'lucide-react'
import { api } from '../../lib/api'
import { useStore } from '../../lib/store'
import { fmtDateTime, fromNow } from '../../lib/format'
import type { Channel } from '../../lib/types'
import { Button, Input, toast, useAsync, confirmDialog } from '../ui'

interface WebhookItem {
  id: string
  channelId: string
  name: string
  avatarUrl: string | null
  createdBy: string | null
  createdAt: number
  lastUsedAt: number | null
  uses: number
}

/** 채널 설정 안의 웹훅 관리 (디스코드·슬랙 형식으로 외부 도구가 이 채널에 글을 올릴 수 있다) */
export function ChannelWebhooks({ ch }: { ch: Channel }) {
  const me = useStore((s) => s.me!)
  const users = useStore((s) => s.users)
  const usable = ch.kind !== 'dm' && ch.kind !== 'group' && me.role !== 'guest'
  const list = useAsync(() => (usable ? api.get<WebhookItem[]>(`/channels/${ch.id}/webhooks`) : Promise.resolve([] as WebhookItem[])), [ch.id, usable])
  const [creating, setCreating] = useState(false)
  const [draft, setDraft] = useState({ name: '', avatarUrl: '' })
  const [editing, setEditing] = useState<string | null>(null)
  // 주소는 만들거나 새로 발급할 때만 서버가 알려 준다 (토큰은 해시만 저장)
  const [shown, setShown] = useState<{ id: string; url: string } | null>(null)

  if (!usable) return null
  const canManage = (w: WebhookItem) => w.createdBy === me.id || me.role === 'owner' || me.role === 'admin' || ch.role === 'admin'

  const save = async () => {
    try {
      if (editing) {
        await api.patch(`/webhooks/${editing}`, { name: draft.name, avatarUrl: draft.avatarUrl })
      } else {
        const r = await api.post<{ webhook: WebhookItem; url: string }>(`/channels/${ch.id}/webhooks`, { name: draft.name, avatarUrl: draft.avatarUrl })
        setShown({ id: r.webhook.id, url: r.url })
      }
      setCreating(false)
      setEditing(null)
      setDraft({ name: '', avatarUrl: '' })
      list.reload()
    } catch (e: any) {
      toast.error(e.message)
    }
  }

  return (
    <div className="pt-4 mt-4 border-t border-slate-200">
      <div className="flex items-center gap-2 mb-1">
        <Webhook className="w-4 h-4 text-slate-500" />
        <span className="font-semibold text-sm">웹훅</span>
        <div className="flex-1" />
        {!creating && !editing && (
          <Button size="sm" variant="secondary" icon={<Plus className="w-4 h-4" />} onClick={() => setCreating(true)}>
            새 웹훅
          </Button>
        )}
      </div>
      <p className="text-xs text-slate-500 mb-3">
        주소로 JSON 을 POST 하면 이 채널에 글이 올라옵니다. 디스코드 형식(<code>content</code>, <code>embeds</code>)과 슬랙 형식(<code>text</code>, <code>attachments</code>, <code>blocks</code>)을 모두 받습니다.
      </p>

      {(creating || editing) && (
        <div className="space-y-2 mb-3 p-3 rounded-md bg-slate-50 border border-slate-200">
          <Input autoFocus placeholder="이름 (예: GitHub, 서버 모니터링)" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          <Input placeholder="아바타 이미지 주소 (선택, https://...)" value={draft.avatarUrl} onChange={(e) => setDraft({ ...draft, avatarUrl: e.target.value })} />
          <div className="flex gap-2">
            <Button size="sm" disabled={!draft.name.trim()} onClick={save}>
              {editing ? '저장' : '만들기'}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => (setCreating(false), setEditing(null), setDraft({ name: '', avatarUrl: '' }))}>
              취소
            </Button>
          </div>
        </div>
      )}

      {shown && <UrlBox url={shown.url} onClose={() => setShown(null)} />}

      <div className="divide-y divide-slate-100">
        {list.data?.map((w) => (
          <div key={w.id} className="flex items-center gap-3 py-2">
            <HookAvatar name={w.name} url={w.avatarUrl} />
            <div className="flex-1 min-w-0">
              <div className="text-sm font-medium truncate">{w.name}</div>
              <div className="text-xs text-slate-500 truncate" title={w.lastUsedAt ? fmtDateTime(w.lastUsedAt) : undefined}>
                {users[w.createdBy ?? '']?.name ?? '알 수 없음'} 님이 만듦 · {w.lastUsedAt ? `${w.uses}번 사용, 마지막 ${fromNow(w.lastUsedAt)}` : '아직 사용 안 함'}
              </div>
            </div>
            {canManage(w) && (
              <div className="flex gap-1">
                <button
                  title="새 주소 발급 (기존 주소는 바로 끊김)"
                  className="p-1.5 rounded hover:bg-slate-100 text-slate-500"
                  onClick={async () => {
                    if (!(await confirmDialog(`"${w.name}" 의 주소를 새로 발급할까요? 지금 주소로 보내는 도구는 바로 끊깁니다.`))) return
                    try {
                      const r = await api.post<{ url: string }>(`/webhooks/${w.id}/rotate`)
                      setShown({ id: w.id, url: r.url })
                    } catch (e: any) {
                      toast.error(e.message)
                    }
                  }}
                >
                  <KeyRound className="w-4 h-4" />
                </button>
                <button
                  title="이름·아바타 바꾸기"
                  className="p-1.5 rounded hover:bg-slate-100 text-slate-500"
                  onClick={() => (setCreating(false), setEditing(w.id), setDraft({ name: w.name, avatarUrl: w.avatarUrl ?? '' }))}
                >
                  <Pencil className="w-4 h-4" />
                </button>
                <button
                  title="삭제"
                  className="p-1.5 rounded hover:bg-red-50 text-red-500"
                  onClick={async () => {
                    if (!(await confirmDialog(`"${w.name}" 웹훅을 지울까요? 이미 올라온 메시지는 남습니다.`, { danger: true }))) return
                    try {
                      await api.del(`/webhooks/${w.id}`)
                      if (shown?.id === w.id) setShown(null)
                      list.reload()
                    } catch (e: any) {
                      toast.error(e.message)
                    }
                  }}
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            )}
          </div>
        ))}
        {list.data?.length === 0 && !creating && <div className="text-sm text-slate-400 py-2">아직 웹훅이 없습니다</div>}
      </div>
    </div>
  )
}

function UrlBox({ url, onClose }: { url: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false)
  const example = `curl -X POST -H 'Content-Type: application/json' -d '{"content":"안녕하세요"}' '${url}'`
  const copy = async (s: string) => {
    try {
      await navigator.clipboard.writeText(s)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      toast.error('복사하지 못했습니다. 직접 선택해 복사해 주세요')
    }
  }
  return (
    <div className="mb-3 p-3 rounded-md border border-amber-300 bg-amber-50 text-sm space-y-2">
      <div className="font-medium text-amber-900">웹훅 주소 — 지금만 볼 수 있습니다</div>
      <div className="flex gap-2">
        <input readOnly value={url} onFocus={(e) => e.target.select()} className="flex-1 min-w-0 font-mono text-xs bg-white border border-amber-200 rounded px-2 py-1.5" />
        <Button size="sm" icon={copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />} onClick={() => copy(url)}>
          복사
        </Button>
      </div>
      <details className="text-xs text-amber-900">
        <summary className="cursor-pointer">시험해 보기 (curl)</summary>
        <pre className="mt-1 p-2 bg-white border border-amber-200 rounded whitespace-pre-wrap break-all font-mono">{example}</pre>
        <button className="underline" onClick={() => copy(example)}>
          명령 복사
        </button>
      </details>
      <div className="text-xs text-amber-800">
        이 주소를 아는 사람은 누구나 이 채널에 글을 올릴 수 있습니다. 잃어버리거나 새어 나가면 열쇠 버튼으로 새 주소를 발급하세요.{' '}
        <button className="underline" onClick={onClose}>
          닫기
        </button>
      </div>
    </div>
  )
}

/** 웹훅 아바타: 이미지 주소가 있으면 이미지, 없으면 이름 첫 글자 */
export function HookAvatar({ name, url, size = 32 }: { name: string; url?: string | null; size?: number }) {
  const [ok, setOk] = useState(true)
  if (url && ok && /^https?:\/\//.test(url))
    return <img src={url} alt="" referrerPolicy="no-referrer" onError={() => setOk(false)} className="rounded-md object-cover shrink-0" style={{ width: size, height: size }} />
  return (
    <span className="rounded-md shrink-0 flex items-center justify-center text-white font-semibold bg-slate-600" style={{ width: size, height: size, fontSize: size * 0.45 }}>
      {(name.trim()[0] ?? '?').toUpperCase()}
    </span>
  )
}
