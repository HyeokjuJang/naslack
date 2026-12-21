import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Target } from 'lucide-react'
import { api } from '../../lib/api'
import { useStore } from '../../lib/store'
import { IconButton, Modal, Spinner } from '../../components/ui'

type LinkedGoal = { id: string; title: string; date: string; ownerId: string; threadId: string | null }
export function ChannelGoals({ channelId, threadId }: { channelId: string; threadId?: string }) {
  const [open, setOpen] = useState(false)
  const [rows, setRows] = useState<LinkedGoal[] | null>(null)
  const [error, setError] = useState('')
  const me = useStore((s) => s.me)
  const users = useStore((s) => s.users)
  useEffect(() => {
    if (!open) return
    let active = true
    setRows(null)
    setError('')
    api
      .get<LinkedGoal[]>(`/channels/${channelId}/goals` + (threadId ? '?thread=' + encodeURIComponent(threadId) : ''))
      .then((data) => {
        if (active) setRows(data)
      })
      .catch((e) => {
        if (active) setError(e.message)
      })
    return () => {
      active = false
    }
  }, [open, channelId, threadId])
  const query = new URLSearchParams({ channel: channelId })
  if (threadId) query.set('thread', threadId)
  return (
    <>
      <IconButton title="연결된 목표" onClick={() => setOpen(true)}>
        <Target size={17} />
      </IconButton>
      <Modal open={open} onClose={() => setOpen(false)} title={threadId ? '스레드에 연결된 목표' : '채널에 연결된 목표'}>
        {error ? (
          <p role="alert">{error}</p>
        ) : !rows ? (
          <Spinner />
        ) : rows.length === 0 ? (
          <p className="text-sm text-slate-500">연결된 목표가 없습니다.</p>
        ) : (
          rows.map((g) => (
            <div key={g.id} className="py-2 border-b text-sm">
              {g.ownerId === me?.id ? (
                <Link className="font-medium text-indigo-700" to={'/goals?goal=' + g.id}>
                  {g.title}
                </Link>
              ) : (
                <strong>{g.title}</strong>
              )}
              <div className="flex gap-2 text-xs text-slate-500">
                {users[g.ownerId]?.name} · {g.date}
                {g.threadId && !threadId && (
                  <Link className="text-indigo-700" onClick={() => setOpen(false)} to={'/c/' + channelId + '?thread=' + g.threadId}>
                    스레드 열기
                  </Link>
                )}
              </div>
            </div>
          ))
        )}
        <Link className="inline-block mt-4 text-sm font-medium text-indigo-700" to={'/goals?' + query}>
          이 대화에 목표 추가
        </Link>
      </Modal>
    </>
  )
}
