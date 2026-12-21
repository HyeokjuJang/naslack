import { Fragment, useEffect, useMemo, useState } from 'react'
import { Hash, Lock, MessageSquare } from 'lucide-react'
import { api } from '../lib/api'
import { channelLabel, useStore } from '../lib/store'
import { cx, fromNow } from '../lib/format'
import { navigateInApp, parseInternalLink, previewLinks, type InternalLink } from '../lib/internalLinks'
import type { Message } from '../lib/types'
import type { TaskDetailData } from '../pages/projects/types'
import { StatusBadge } from '../pages/projects/common'
import { Avatar } from './ui'
import { plainText } from './messages/MessageText'

type Loaded = { ok: true; data: any } | { ok: false }
const cache = new Map<string, Promise<Loaded>>()
type PreviewPath = `/messages/${string}` | `/tasks/${string}`
const load = (key: string, path: PreviewPath) => {
  let p = cache.get(key)
  if (!p) {
    // 경로 무늬를 이 줄에 적어 둔다 (scripts/demo-coverage.mjs 가 데모 처리기와 맞춰 본다)
    const url = path satisfies `/messages/${string}` | `/tasks/${string}`
    p = api.get<any>(url).then(
      (data) => ({ ok: true as const, data }),
      () => ({ ok: false as const }),
    )
    cache.set(key, p)
    // 내용이 바뀔 수 있으니 잠깐만 기억한다
    setTimeout(() => cache.delete(key), 60_000)
  }
  return p
}

function useLoaded(key: string, path: PreviewPath) {
  const [v, setV] = useState<Loaded | null>(null)
  useEffect(() => {
    let alive = true
    void load(key, path).then((r) => alive && setV(r))
    return () => {
      alive = false
    }
  }, [key, path])
  return v
}

const shell = 'group/lp block w-full max-w-xl text-left rounded-lg border border-slate-200 bg-white hover:border-indigo-300 hover:bg-indigo-50/30 transition-colors px-3 py-2'

function MessagePreview({ link }: { link: Extract<InternalLink, { kind: 'message' }> }) {
  const r = useLoaded('m:' + link.id, `/messages/${link.id}`)
  const users = useStore((s) => s.users)
  const meId = useStore((s) => s.me?.id ?? '')
  const ch = useStore((s) => s.channels.find((c) => c.id === link.channelId))
  if (!r?.ok) return null
  const m = r.data as Message
  const text = m.deleted ? '삭제된 메시지입니다' : plainText(m.text, users)
  const isChannel = ch && (ch.kind === 'public' || ch.kind === 'private')
  return (
    <button type="button" className={shell} onClick={(e) => (e.stopPropagation(), navigateInApp(link.path))}>
      <div className="flex items-center gap-1.5 text-xs text-slate-500">
        <Avatar userId={m.userId} size={18} />
        <span className="font-semibold text-slate-800 truncate">{users[m.userId]?.name ?? '알 수 없음'}</span>
        {ch && (
          <span className="flex items-center gap-0.5 truncate">
            · {isChannel ? ch.kind === 'private' ? <Lock className="w-3 h-3" /> : <Hash className="w-3 h-3" /> : null}
            {channelLabel(ch, meId)}
          </span>
        )}
        <span className="shrink-0">· {fromNow(m.createdAt)}</span>
      </div>
      <div className={cx('mt-1 text-[13px] leading-snug line-clamp-3 whitespace-pre-line break-words', m.deleted ? 'italic text-slate-400' : 'text-slate-700')}>
        {text || (m.files.length ? `파일 ${m.files.length}개` : '')}
      </div>
      {m.replyCount > 0 && (
        <div className="mt-1 flex items-center gap-1 text-[11px] text-indigo-600">
          <MessageSquare className="w-3 h-3" /> 답글 {m.replyCount}개
        </div>
      )}
    </button>
  )
}

function TaskPreview({ link }: { link: Extract<InternalLink, { kind: 'task' }> }) {
  const r = useLoaded('t:' + link.id, `/tasks/${link.id}`)
  const users = useStore((s) => s.users)
  if (!r?.ok) return null
  const t = r.data as TaskDetailData
  return (
    <button type="button" className={shell} onClick={(e) => (e.stopPropagation(), navigateInApp(link.path))}>
      <div className="flex items-center gap-1.5 text-xs text-slate-500">
        <span className="w-2 h-2 rounded-full shrink-0" style={{ background: t.project?.color }} />
        <span className="truncate">{t.project?.name}</span>
        <span className="font-semibold text-slate-600 shrink-0">{t.key}</span>
      </div>
      <div className={cx('mt-0.5 text-[14px] font-semibold leading-snug line-clamp-2', t.status === 'done' ? 'text-slate-500 line-through' : 'text-slate-900')}>{t.title}</div>
      <div className="mt-1 flex items-center gap-3 text-xs text-slate-500">
        <StatusBadge status={t.status} />
        {t.assigneeId && (
          <span className="flex items-center gap-1">
            <Avatar userId={t.assigneeId} size={16} /> {users[t.assigneeId]?.name}
          </span>
        )}
        {t.commentCount > 0 && (
          <span className="flex items-center gap-1">
            <MessageSquare className="w-3 h-3" /> {t.commentCount}
          </span>
        )}
      </div>
    </button>
  )
}

/** 텍스트에 든 NASlack 메시지·작업 링크의 미리보기 카드 */
export function LinkPreviews({ text, className, exclude }: { text: string; className?: string; exclude?: string }) {
  const links = useMemo(() => previewLinks(text).filter((l) => l.id !== exclude), [text, exclude])
  if (!links.length) return null
  return (
    <div className={cx('space-y-1.5', className)}>
      {links.map((l) => (l.kind === 'message' ? <MessagePreview key={l.id} link={l} /> : <TaskPreview key={l.id} link={l} />))}
    </div>
  )
}

/** 평문에서 URL 을 링크로. NASlack 링크는 앱 안에서 연다 */
export function Linkify({ text }: { text: string }) {
  const parts = useMemo(() => {
    const out: { s: string; url?: string }[] = []
    const re = /https?:\/\/[^\s<>]+[^\s<>.,;:!?)\]'"]/g
    let last = 0
    for (const m of text.matchAll(re)) {
      if (m.index! > last) out.push({ s: text.slice(last, m.index) })
      out.push({ s: m[0], url: m[0] })
      last = m.index! + m[0].length
    }
    if (last < text.length) out.push({ s: text.slice(last) })
    return out
  }, [text])
  return (
    <>
      {parts.map((p, i) => {
        if (!p.url) return <Fragment key={i}>{p.s}</Fragment>
        const internal = parseInternalLink(p.url)
        return (
          <a
            key={i}
            href={internal ? internal.path : p.url}
            target={internal ? undefined : '_blank'}
            rel="noreferrer"
            className="text-indigo-600 hover:underline break-all"
            onClick={(e) => {
              e.stopPropagation()
              if (internal) {
                e.preventDefault()
                navigateInApp(internal.path)
              }
            }}
          >
            {p.s}
          </a>
        )
      })}
    </>
  )
}
