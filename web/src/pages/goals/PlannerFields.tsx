import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { useStore } from '../../lib/store'
import { Button, Input, Modal, toast } from '../../components/ui'
import type { Draft } from './model'

export type Board = { id: string; name: string }
export const selectClass = 'w-full mt-1 rounded-md border border-slate-300 bg-white p-2 text-sm'
export function PlannerFields({ draft, change, boards }: { draft: Draft; change: (patch: Partial<Draft>) => void; boards: Board[] }) {
  const channels = useStore((s) => s.channels)
  const [messages, setMessages] = useState<{ id: string; text: string }[]>([])
  const [loadError, setLoadError] = useState('')
  useEffect(() => {
    let active = true
    setMessages([])
    setLoadError('')
    if (draft.channelId)
      api
        .get<{ messages: { id: string; text: string; parentId: string | null; deleted: boolean }[] }>(
          `/channels/${draft.channelId}/messages?limit=100`,
        )
        .then((r) => {
          if (active) setMessages(r.messages.filter((m) => !m.parentId && !m.deleted).reverse())
        })
        .catch((e) => {
          if (active) setLoadError(e.message)
        })
    return () => {
      active = false
    }
  }, [draft.channelId])
  return (
    <>
      {draft.horizon === 'day' && (
        <fieldset className="space-y-3 rounded-lg bg-slate-50 p-3">
          <legend className="text-sm font-medium">하루 일정</legend>
          <div className="grid grid-cols-2 gap-3">
            <label className="text-sm">
              시작 시간
              <Input
                type="time"
                value={draft.startTime ?? ''}
                required={!!draft.endTime}
                onChange={(e) => change({ startTime: e.target.value || null })}
              />
            </label>
            <label className="text-sm">
              종료 시간
              <Input
                type="time"
                value={draft.endTime ?? ''}
                required={!!draft.startTime}
                onChange={(e) => change({ endTime: e.target.value || null })}
              />
            </label>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="text-sm">
              반복
              <select
                className={selectClass}
                value={draft.repeatRule ?? 'none'}
                onChange={(e) => change({ repeatRule: e.target.value as Draft['repeatRule'] })}
              >
                <option value="none">반복 안 함</option>
                <option value="daily">매일</option>
                <option value="weekdays">평일</option>
                <option value="weekly">매주 같은 요일</option>
                <option value="monthly">매월 같은 날짜</option>
              </select>
            </label>
            {draft.repeatRule && draft.repeatRule !== 'none' && (
              <label className="text-sm">
                반복 종료일 (선택)
                <Input
                  type="date"
                  min={draft.date}
                  value={draft.repeatUntil ?? ''}
                  onChange={(e) => change({ repeatUntil: e.target.value || null })}
                />
              </label>
            )}
          </div>
          <label className="flex gap-2 items-center text-sm">
            <input type="checkbox" checked={!!draft.onCalendar} onChange={(e) => change({ onCalendar: Number(e.target.checked) })} />내
            캘린더에 표시
          </label>
        </fieldset>
      )}
      <label className="block text-sm">
        보드
        <select className={selectClass} value={draft.boardId ?? ''} onChange={(e) => change({ boardId: e.target.value || null })}>
          <option value="">미분류</option>
          {boards.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
      </label>
      <label className="block text-sm">
        협업 채널
        <select
          className={selectClass}
          value={draft.channelId ?? ''}
          onChange={(e) => change({ channelId: e.target.value || null, threadId: null })}
        >
          <option value="">연결 안 함</option>
          {channels
            .filter((c) => c.isMember && !c.archived && (c.kind === 'private' || c.kind === 'public'))
            .map((c) => (
              <option key={c.id} value={c.id}>
                #{c.name}
              </option>
            ))}
        </select>
      </label>
      {draft.channelId && (
        <>
          <label className="block text-sm">
            연결할 대화
            <select className={selectClass} value={draft.threadId ?? ''} onChange={(e) => change({ threadId: e.target.value || null })}>
              <option value="">채널 전체</option>
              {draft.threadId && !messages.some((m) => m.id === draft.threadId) && <option value={draft.threadId}>선택한 스레드</option>}
              {messages.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.text.slice(0, 80) || '첨부 메시지'}
                </option>
              ))}
            </select>
          </label>
          {loadError && (
            <p role="alert" className="text-sm text-red-600">
              {loadError}
            </p>
          )}
          <p className="text-xs text-slate-600">채널에서 목표 이름과 기준 날짜를 볼 수 있습니다. 메모와 개인 캘린더는 비공개입니다.</p>
        </>
      )}
    </>
  )
}

export function PlannerSettings({
  boards,
  calendarDefault,
  setDefault,
  onBoards,
  onClose,
}: {
  boards: Board[]
  calendarDefault: number
  setDefault: (n: number) => void
  onBoards: (rows: Board[], removed?: string) => void
  onClose: () => void
}) {
  const [name, setName] = useState('')
  const [editing, setEditing] = useState('')
  const [remove, setRemove] = useState('')
  const [busy, setBusy] = useState(false)
  async function save(fn: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    try {
      await fn()
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal open onClose={onClose} title="목표관리 설정">
      <div className="space-y-5">
        <label className="flex gap-2 items-center text-sm">
          <input
            type="checkbox"
            disabled={busy}
            checked={!!calendarDefault}
            onChange={(e) => {
              const next = Number(e.target.checked)
              void save(async () => {
                await api.put('/goals/preferences', { calendarDefault: next })
                setDefault(next)
              })
            }}
          />
          새 하루 목표를 기본으로 내 캘린더에 표시
        </label>
        <div>
          <h3 className="mb-2 text-sm font-semibold">내 보드</h3>
          {boards.map((b) => (
            <div className="flex items-center gap-2 py-1" key={b.id}>
              <span className="flex-1 truncate">{b.name}</span>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setEditing(b.id)
                  setName(b.name)
                }}
              >
                이름 변경
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRemove(b.id)}>
                삭제
              </Button>
            </div>
          ))}
          {remove && (
            <div className="py-2 text-sm">
              보드를 삭제하고 목표를 미분류로 옮길까요?
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRemove('')}>
                취소
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={busy}
                onClick={() =>
                  void save(async () => {
                    await api.del('/goals/boards/' + remove)
                    onBoards(
                      boards.filter((b) => b.id !== remove),
                      remove,
                    )
                    setRemove('')
                    setEditing('')
                    setName('')
                  })
                }
              >
                보드 삭제
              </Button>
            </div>
          )}
          <form
            className="mt-2 flex gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              void save(async () => {
                const b = editing
                  ? await api.patch<Board>('/goals/boards/' + editing, { name })
                  : await api.post<Board>('/goals/boards', { name })
                onBoards(editing ? boards.map((old) => (old.id === editing ? b : old)) : [...boards, b])
                setEditing('')
                setName('')
              })
            }}
          >
            <Input aria-label="보드 이름" placeholder="보드 이름" value={name} maxLength={64} onChange={(e) => setName(e.target.value)} />
            <Button disabled={!name.trim() || busy}>{editing ? '저장' : '보드 추가'}</Button>
          </form>
        </div>
      </div>
    </Modal>
  )
}
