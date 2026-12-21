import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { Check, CircleCheck, CircleDashed, Download, FileText, Files, Hash, Lock, Plus } from 'lucide-react'
import { api, ApiError } from '../lib/api'
import { useStore } from '../lib/store'
import { Button, Menu, MenuItem, PageHeader, Select, Spinner, toast, useAsync } from '../components/ui'
import { downloadPdf } from './artifacts/Document'
import { Blocks } from './artifacts/Editor'
import { newBlock, normalize, storable, type Comment, type Content, type Doc, type Entry } from './artifacts/model'

type Status = 'saved' | 'dirty' | 'saving' | 'error' | 'conflict'

function Title({ value, editable, onChange, onEnter }: { value: string; editable: boolean; onChange: (v: string) => void; onEnter: () => void }) {
  const ref = useRef<HTMLHeadingElement>(null)
  const last = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (last.current === value) return
    ref.current!.textContent = value
    last.current = value
  })
  return (
    <h1
      ref={ref}
      className="nb-title"
      data-ph="제목 없음"
      contentEditable={editable}
      suppressContentEditableWarning
      onInput={(e) => {
        const el = e.currentTarget
        if (!el.textContent && el.innerHTML) el.innerHTML = ''
        const text = (el.textContent ?? '').replace(/\s+/g, ' ')
        last.current = text.length > 200 ? null : text
        onChange(text.slice(0, 200))
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
        e.preventDefault()
        onEnter()
      }}
      onPaste={(e) => {
        e.preventDefault()
        document.execCommand('insertText', false, e.clipboardData.getData('text/plain').replace(/\s+/g, ' '))
      }}
    />
  )
}

function Thread({
  list,
  label,
  canResolve,
  onResolve,
  onAdd,
}: {
  list: Comment[]
  label?: (c: Comment) => string
  canResolve: (c: Comment) => boolean
  onResolve: (c: Comment) => void
  onAdd: (text: string) => Promise<boolean>
}) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  async function send() {
    if (!text.trim() || busy) return
    setBusy(true)
    if (await onAdd(text)) setText('')
    setBusy(false)
  }
  return (
    <div className="space-y-3">
      {list.map((c) => (
        <div key={c.id} className={c.resolved ? 'opacity-50' : ''}>
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
            <strong className="text-sm text-slate-800">{c.authorName ?? '알 수 없음'}</strong>
            {label?.(c) && <span>{label(c)}</span>}
            {!!c.resolved && <span>해결됨</span>}
            {canResolve(c) && (
              <button type="button" className="ml-auto hover:underline" onClick={() => onResolve(c)}>
                {c.resolved ? '다시 열기' : '해결'}
              </button>
            )}
          </div>
          <p className="whitespace-pre-wrap text-sm text-slate-700">{c.text}</p>
        </div>
      ))}
      <div className="flex items-end gap-2">
        <textarea
          rows={1}
          aria-label="댓글 작성"
          placeholder="댓글 추가…"
          className="min-h-8 flex-1 resize-none bg-transparent py-1 text-sm outline-none placeholder:text-slate-400"
          style={{ fieldSizing: 'content' } as React.CSSProperties}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
            e.preventDefault()
            void send()
          }}
        />
        <Button size="sm" disabled={busy || !text.trim()} onClick={() => void send()}>
          등록
        </Button>
      </div>
    </div>
  )
}

function DocPage({ id, channel, onCreated }: { id: string; channel: string; onCreated: (id: string) => void }) {
  const [server, setServer] = useState<Doc | null>(null)
  const [draft, setDraft] = useState<Content | null>(() =>
    id === 'new' ? { title: '', channels: channel && channel !== 'none' ? [channel] : [], blocks: [newBlock('markdown')], resolved: false } : null,
  )
  const [status, setStatus] = useState<Status>('saved')
  const [error, setError] = useState('')
  const [thread, setThread] = useState<string | null>(null)
  const [pdf, setPdf] = useState(false)
  const paper = useRef<HTMLElement>(null)
  const print = useRef<HTMLElement>(null)
  // 저장 · 새로고침이 항상 최신 값을 보도록 화면 상태와 따로 들고 있는다
  const st = useRef({ server, draft, dirty: false, saving: false, conflict: false, gone: false, timer: 0 }).current
  const me = useStore((s) => s.me)
  const all = useStore((s) => s.channels)
  const suffix = channel ? '?channel=' + encodeURIComponent(channel) : ''

  function adopt(d: Doc) {
    st.server = d
    st.draft = { title: d.title, channels: d.channels, blocks: normalize(d.blocks), resolved: d.resolved }
    st.dirty = st.conflict = false
    setServer(d)
    setDraft(st.draft)
    setStatus('saved')
  }
  const fetchDoc = (docId: string) =>
    api
      .get<Doc>('/artifacts/' + docId)
      .then((d) => !st.gone && adopt(d))
      .catch((e) => !st.gone && setError(e.message))

  async function save() {
    clearTimeout(st.timer)
    const d = st.draft
    if (st.saving || st.conflict || !st.dirty || !d) return
    st.saving = true
    st.dirty = false
    if (!st.gone) setStatus('saving')
    let ok = false
    try {
      const s = st.server
      const body = { title: d.title.trim() || '제목 없음', blocks: storable(d.blocks), resolved: d.resolved }
      const moved = s?.canAssign && [...s.channels].sort().join() !== [...d.channels].sort().join()
      const r = s
        ? await api.put<Doc>('/artifacts/' + s.id, { ...body, version: s.version, ...(moved ? { channels: d.channels } : {}) })
        : await api.post<Doc>('/artifacts', { ...body, channels: d.channels })
      st.server = r
      ok = true
      if (st.gone) return
      setServer(r)
      if (!s) onCreated(r.id)
      setStatus(st.dirty ? 'dirty' : 'saved')
    } catch (e: any) {
      st.dirty = true
      st.conflict = e instanceof ApiError && e.status === 409
      if (st.gone) return
      setStatus(st.conflict ? 'conflict' : 'error')
      if (!st.conflict) toast.error(e.message)
    } finally {
      st.saving = false
      if (ok && st.dirty) st.timer = window.setTimeout(save, 800)
    }
  }

  function edit(patch: Partial<Content>) {
    if (!st.draft) return
    st.draft = { ...st.draft, ...patch }
    st.dirty = true
    setDraft(st.draft)
    if (!st.conflict) setStatus('dirty')
    clearTimeout(st.timer)
    st.timer = window.setTimeout(save, 800)
  }

  useEffect(() => {
    st.gone = false
    if (id !== 'new' && !st.server) void fetchDoc(id)
    // 다른 사람 · 에이전트가 고친 내용과 새 댓글을 가져온다. 내가 고치는 중이면 건드리지 않는다
    const refresh = async () => {
      const s = st.server
      if (!s || st.dirty || st.saving || st.conflict || document.visibilityState !== 'visible') return
      const d = await api.get<Doc>('/artifacts/' + s.id).catch(() => null)
      if (!d || st.gone || st.dirty || st.saving || st.server !== s) return
      if (d.version !== s.version) adopt(d)
      else {
        st.server = d
        setServer(d)
      }
    }
    window.addEventListener('focus', refresh)
    const poll = window.setInterval(refresh, 15000)
    return () => {
      st.gone = true
      window.removeEventListener('focus', refresh)
      window.clearInterval(poll)
      void save()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!pdf) return
    downloadPdf(print.current!, st.draft?.title || '제목 없음')
      .catch((e) => toast.error(e.message))
      .finally(() => setPdf(false))
  }, [pdf, st])

  const title = draft?.title || '제목 없음'
  const editable = server ? server.editable : true
  const canAssign = server ? server.canAssign : true
  const saveLabel: Record<Status, string> = {
    saved: server ? '저장됨' : '',
    dirty: '저장 중…',
    saving: '저장 중…',
    error: '저장하지 못했습니다',
    conflict: '',
  }
  const header = (
    <PageHeader
      icon={<Files className="h-5 w-5" />}
      title={
        <span className="flex min-w-0 items-center gap-2">
          <Link className="hover:underline" to={'/artifacts' + suffix}>
            아티팩트
          </Link>
          <span className="text-slate-300">/</span>
          <span className="max-w-[40vw] truncate font-normal text-slate-600">{title}</span>
        </span>
      }
      actions={
        draft && (
          <>
            <span className="text-xs text-slate-400" role="status">
              {saveLabel[status]}
            </span>
            {status === 'error' && (
              <Button size="sm" variant="secondary" onClick={() => void save()}>
                다시 시도
              </Button>
            )}
            <Button size="sm" variant="secondary" disabled={pdf} onClick={() => setPdf(true)}>
              <Download className="h-4 w-4" /> PDF
            </Button>
          </>
        )
      }
    />
  )
  if (!draft)
    return (
      <>
        {header}
        <main className="flex-1 bg-white p-8">{error ? <p role="alert">{error}</p> : <Spinner />}</main>
      </>
    )

  const comments = server?.comments ?? []
  const ids = new Set(draft.blocks.map((b) => b.id))
  const general = comments.filter((c) => !c.block || !ids.has(c.block))
  const canResolve = (c: Comment) => editable || c.author === me?.id
  const merge = (d: Doc) => {
    if (st.gone || !st.server) return
    st.server = { ...st.server, comments: d.comments }
    setServer(st.server)
  }
  async function addComment(block: string | null, text: string) {
    try {
      if (st.dirty) await save()
      merge(await api.post<Doc>(`/artifacts/${st.server!.id}/comments`, { block, text }))
      return true
    } catch (e: any) {
      toast.error(e.message)
      return false
    }
  }
  const resolve = (c: Comment) =>
    api
      .patch<Doc>(`/artifacts/${st.server!.id}/comments/${c.id}`, { resolved: !c.resolved })
      .then(merge)
      .catch((e) => toast.error(e.message))
  const choices = all.filter((c) => c.isMember && !c.archived && ['public', 'private'].includes(c.kind))

  return (
    <>
      {header}
      <main className="flex-1 overflow-y-auto bg-white">
        {status === 'conflict' && (
          <div role="alert" className="flex flex-wrap items-center justify-center gap-3 bg-amber-50 px-4 py-2 text-sm text-amber-900">
            다른 사람이 이 문서를 먼저 고쳤습니다. 최신 내용을 불러오면 방금 고친 부분은 사라집니다.
            <Button size="sm" variant="secondary" onClick={() => void fetchDoc(st.server!.id)}>
              최신 내용 불러오기
            </Button>
          </div>
        )}
        <article ref={paper} className="artifact-paper nb-page">
          <Title
            value={draft.title}
            editable={editable}
            onChange={(v) => edit({ title: v })}
            onEnter={() => paper.current?.querySelector<HTMLElement>('.nb-blocks [data-edit]')?.focus()}
          />
          <div className="nb-props">
            <div>
              <span className="nb-prop-name">
                <Hash size={14} /> 채널
              </span>
              <span className="flex flex-wrap items-center gap-1">
                {draft.channels.map((cid) => (
                  <span key={cid} className="nb-chip">
                    #{all.find((c) => c.id === cid)?.name ?? cid}
                  </span>
                ))}
                {!draft.channels.length && (
                  <span className="nb-chip" title="채널에 올리기 전에는 나만 볼 수 있습니다">
                    <Lock size={12} /> 나만 보기
                  </span>
                )}
                {editable && canAssign && (
                  <Menu
                    align="left"
                    trigger={(open) => (
                      <button type="button" className="nb-prop-btn" aria-label="공유할 채널 고르기" onClick={open}>
                        <Plus size={14} />
                      </button>
                    )}
                  >
                    {() =>
                      choices.map((c) => {
                        const on = draft.channels.includes(c.id)
                        return (
                          <MenuItem
                            key={c.id}
                            icon={<Check size={15} className={on ? '' : 'invisible'} />}
                            onClick={() => {
                              edit({ channels: on ? draft.channels.filter((x) => x !== c.id) : [...draft.channels, c.id] })
                            }}
                          >
                            #{c.name}
                          </MenuItem>
                        )
                      })
                    }
                  </Menu>
                )}
              </span>
            </div>
            <div>
              <span className="nb-prop-name">
                <CircleDashed size={14} /> 상태
              </span>
              <button
                type="button"
                className="nb-chip"
                data-tone={draft.resolved ? 'green' : 'blue'}
                disabled={!editable}
                title={editable ? '눌러서 상태 바꾸기' : undefined}
                onClick={() => edit({ resolved: !draft.resolved })}
              >
                {draft.resolved ? <CircleCheck size={13} /> : <CircleDashed size={13} />}
                {draft.resolved ? '해결됨' : '진행 중'}
              </button>
            </div>
          </div>
          <Blocks
            blocks={draft.blocks}
            editable={editable}
            onChange={(blocks) => edit({ blocks })}
            comments={
              server
                ? {
                    count: (bid) => comments.filter((c) => c.block === bid && !c.resolved).length,
                    open: thread,
                    toggle: (bid) => setThread((t) => (t === bid ? null : bid)),
                    thread: (
                      <Thread
                        list={comments.filter((c) => c.block === thread)}
                        canResolve={canResolve}
                        onResolve={resolve}
                        onAdd={(text) => addComment(thread, text)}
                      />
                    ),
                  }
                : undefined
            }
          />
        </article>
        {server && (
          <section className="nb-page nb-comments">
            <h2>댓글{general.length ? ' ' + general.length : ''}</h2>
            <Thread
              list={general}
              label={(c) => (c.block ? '삭제된 블록' : '')}
              canResolve={canResolve}
              onResolve={resolve}
              onAdd={(text) => addComment(null, text)}
            />
          </section>
        )}
        {pdf && (
          <div style={{ position: 'fixed', left: -10000, top: 0, width: 720 }} aria-hidden>
            <article ref={print} className="artifact-paper">
              <h1 className="nb-title">{title}</h1>
              <Blocks blocks={storable(draft.blocks)} editable={false} />
            </article>
          </div>
        )}
      </main>
    </>
  )
}

export default function ArtifactsPage() {
  const { id } = useParams()
  const [params, setParams] = useSearchParams()
  const [made, setMade] = useState('')
  const channel = params.get('channel') ?? ''
  const suffix = channel ? '?channel=' + encodeURIComponent(channel) : ''
  const nav = useNavigate()
  const channels = useStore((s) => s.channels).filter(
    (c) => c.isMember && !c.archived && ['public', 'private'].includes(c.kind),
  )
  const list = useAsync(() => (id ? Promise.resolve<Entry[]>([]) : api.get<Entry[]>('/artifacts' + suffix)), [channel, id])
  if (id)
    return (
      // 새 문서가 처음 저장돼 주소가 바뀌어도 편집 중인 화면을 그대로 둔다
      <DocPage
        key={id === made ? 'new' : id}
        id={id}
        channel={channel}
        onCreated={(next) => {
          setMade(next)
          nav('/artifacts/' + next + suffix, { replace: true })
        }}
      />
    )
  return (
    <>
      <PageHeader
        title="아티팩트"
        icon={<Files className="h-5 w-5" />}
        actions={<Button onClick={() => nav('/artifacts/new' + suffix)}>새 아티팩트</Button>}
      />
      <main className="flex-1 overflow-y-auto bg-white p-4 md:p-8">
        <div className="mx-auto max-w-3xl">
          <Select
            aria-label="채널 필터"
            className="mb-4"
            value={channel}
            onChange={(e) => setParams(e.target.value ? { channel: e.target.value } : {})}
          >
            <option value="">모든 아티팩트</option>
            <option value="none">나만 보기 (채널 없음)</option>
            {channels.map((c) => (
              <option key={c.id} value={c.id}>
                #{c.name}
              </option>
            ))}
          </Select>
          {list.loading ? (
            <Spinner />
          ) : list.error ? (
            <p role="alert">{list.error.message}</p>
          ) : !list.data?.length ? (
            <p className="py-10 text-center text-slate-500">아티팩트가 없습니다.</p>
          ) : (
            <div className="border-t border-slate-100">
              {list.data.map((d) => (
                <Link
                  key={d.id}
                  className="flex items-center gap-3 border-b border-slate-100 px-2 py-2.5 hover:bg-slate-50"
                  to={'/artifacts/' + d.id + suffix}
                >
                  <FileText className="h-[18px] w-[18px] shrink-0 text-slate-400" />
                  <span className="min-w-0 flex-1 truncate font-medium text-slate-800">{d.title}</span>
                  {!!d.personal && (
                    <span className="nb-chip shrink-0" title="채널에 올리지 않아 나만 볼 수 있습니다">
                      <Lock size={12} /> 나만 보기
                    </span>
                  )}
                  <span className={'nb-chip shrink-0'} data-tone={d.resolved ? 'green' : 'blue'}>
                    {d.resolved ? '해결됨' : '진행 중'}
                  </span>
                  <span className="hidden shrink-0 text-xs text-slate-400 sm:block">{new Date(d.updated).toLocaleDateString()}</span>
                </Link>
              ))}
            </div>
          )}
        </div>
      </main>
    </>
  )
}
