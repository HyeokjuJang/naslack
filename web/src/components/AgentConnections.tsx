import { useState } from 'react'
import { ChevronDown, Plus } from 'lucide-react'
import { api } from '../lib/api'
import { cx } from '../lib/format'
import { useStore } from '../lib/store'
import { Button, Input, toast, useAsync } from './ui'

type Scope = 'read' | 'post' | 'edit' | 'artifactRead' | 'artifactEdit' | `${'canvas' | 'calendar' | 'projects' | 'goals'}:${'read' | 'write'}`
const groups: { title: string; scopes: Partial<Record<Scope, string>> }[] = [
  { title: '채널 메시지', scopes: { read: '읽기', post: '글·답글 작성', edit: '내 글 수정' } },
  { title: '아티팩트', scopes: { artifactRead: '읽기', artifactEdit: '수정' } },
  { title: '캔버스·리스트', scopes: { 'canvas:read': '읽기', 'canvas:write': '편집' } },
  { title: '캘린더', scopes: { 'calendar:read': '읽기', 'calendar:write': '만들기·수정' } },
  { title: '프로젝트', scopes: { 'projects:read': '읽기', 'projects:write': '만들기·수정' } },
  { title: '목표', scopes: { 'goals:read': '읽기', 'goals:write': '만들기·수정' } },
]
const channelScopes: Scope[] = ['read', 'post', 'edit', 'artifactRead', 'artifactEdit', 'canvas:read', 'canvas:write']
const ALL = '*'
type Connection = { id: string; name: string; channels: string[]; scopes: Scope[]; expires: number; pending: boolean }
type Grant = { name: string; channels: string[]; scopes: Scope[] }

/** Codex·Claude Code 에 그대로 붙여넣는 설정 요청. 코드는 한 번만 쓰이고 15분 뒤 만료된다 */
const setupPrompt = (origin: string, code: string) => `NASlack(${origin})을 이 컴퓨터의 Codex·Claude Code 스킬로 연결해 줘.

1. ${origin}/naslack.py 를 임시 폴더에 내려받아. (예: curl -fsSL ${origin}/naslack.py -o "\${TMPDIR:-/tmp}/naslack.py")
2. Python 3로 실행해: python3 <내려받은 파일> setup ${origin} ${code}
   (Windows는 python3 대신 py -3, 파일은 %TEMP% 에)
3. 끝나면 결과를 알려 줘. 스킬은 새 대화부터 쓸 수 있어.

이 연결 코드는 한 번만 쓰이고 15분 뒤 만료돼. 실패하면 다시 받으면 돼.`

const invalid = (g: Grant) => !g.name.trim() || !g.scopes.length || (!g.channels.length && g.scopes.some(s => channelScopes.includes(s)))
const same = (a: Grant, b: Grant) =>
  a.name === b.name && [...a.channels].sort().join() === [...b.channels].sort().join() && [...a.scopes].sort().join() === [...b.scopes].sort().join()

/** 연결 이름 · 채널 · 영역별 권한 고르기 (새 연결과 권한 수정에 같이 쓴다) */
function GrantEditor({ value, onChange }: { value: Grant; onChange: (g: Grant) => void }) {
  const channels = useStore(s => s.channels).filter(c => c.isMember && !c.archived && ['public', 'private'].includes(c.kind))
  const all = value.channels.includes(ALL)
  const toggle = <T,>(list: T[], item: T, on: boolean) => (on ? [...list, item] : list.filter(x => x !== item))
  const pill = (on: boolean) =>
    cx('inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs',
      on ? 'border-indigo-600 bg-indigo-600 text-white' : 'border-gray-200 text-gray-500 hover:border-gray-400 dark:border-gray-700 dark:text-gray-400')
  return <div className="space-y-4">
    <label className="block space-y-1"><span className="text-xs font-medium text-gray-500">연결 이름</span>
      <Input value={value.name} maxLength={60} onChange={e => onChange({ ...value, name: e.target.value })} /></label>

    <fieldset className="space-y-2">
      <legend className="text-xs font-medium text-gray-500">채널 <span className="font-normal">· 메시지·아티팩트·캔버스에 적용</span></legend>
      <label className={pill(all)}><input type="checkbox" className="sr-only" checked={all}
        onChange={e => onChange({ ...value, channels: e.target.checked ? [ALL] : [] })} />
        참여 중인 모든 채널 <span className="opacity-70">(새 채널 포함)</span></label>
      {!all && <div className="flex max-h-32 flex-wrap gap-1.5 overflow-auto">
        {channels.map(c => {
          const on = value.channels.includes(c.id)
          return <label key={c.id} className={pill(on)}><input type="checkbox" className="sr-only" checked={on}
            onChange={e => onChange({ ...value, channels: toggle(value.channels, c.id, e.target.checked) })} />#{c.name}</label>
        })}
      </div>}
    </fieldset>

    <fieldset className="space-y-1.5">
      <legend className="text-xs font-medium text-gray-500">할 수 있는 일 <span className="font-normal">· 삭제는 어디서도 할 수 없음</span></legend>
      {groups.map(g => <div key={g.title} className="flex items-center gap-3">
        <span className="w-24 shrink-0 text-xs text-gray-500">{g.title}</span>
        <div className="flex flex-wrap gap-1.5">
          {(Object.entries(g.scopes) as [Scope, string][]).map(([s, label]) => {
            const on = value.scopes.includes(s)
            return <label key={s} className={pill(on)}><input type="checkbox" className="sr-only" checked={on}
              onChange={e => onChange({ ...value, scopes: toggle(value.scopes, s, e.target.checked) })} />{label}</label>
          })}
        </div>
      </div>)}
    </fieldset>
  </div>
}

function summary(c: Connection) {
  const ch = c.channels.includes(ALL) ? '모든 채널' : c.channels.length ? `채널 ${c.channels.length}개` : '채널 없음'
  const areas = groups.filter(g => Object.keys(g.scopes).some(s => c.scopes.includes(s as Scope))).map(g => g.title)
  const when = c.pending ? '설정 대기 중' : `${new Date(c.expires).toLocaleDateString()} 만료`
  return `${ch} · ${areas.join(', ')} · ${when}`
}

function ConnectionCard({ c, onChanged }: { c: Connection; onChanged: () => void }) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<Grant>(c)
  const [busy, setBusy] = useState(false)
  const dirty = !same(draft, c)
  async function run(work: () => Promise<unknown>) {
    setBusy(true)
    try { await work(); onChanged() } catch (e: any) { toast.error(e.message) } finally { setBusy(false) }
  }
  const save = () => run(async () => {
    await api.patch('/agent-connections/' + c.id, draft)
    toast.success('권한을 바꿨습니다. 랩탑은 다시 설정하지 않아도 됩니다')
    setOpen(false)
  })
  return <div className="rounded-lg border border-gray-200 dark:border-gray-700">
    <button type="button" className="flex w-full items-center gap-3 p-3 text-left" aria-expanded={open}
      onClick={() => { setOpen(!open); setDraft(c) }}>
      <span className="min-w-0 flex-1">
        <span className="block font-medium">{c.name}</span>
        <span className="block truncate text-xs text-gray-500">{summary(c)}</span>
      </span>
      <ChevronDown className={cx('h-4 w-4 shrink-0 text-gray-400 transition-transform', open && 'rotate-180')} />
    </button>
    {open && <div className="space-y-4 border-t border-gray-200 p-3 dark:border-gray-700">
      <GrantEditor value={draft} onChange={setDraft} />
      <div className="flex items-center gap-2">
        <Button disabled={busy || !dirty || invalid(draft)} onClick={save}>권한 저장</Button>
        <Button variant="secondary" disabled={busy || !dirty} onClick={() => setDraft(c)}>되돌리기</Button>
        <Button variant="danger" className="ml-auto" disabled={busy} onClick={() => run(() => api.del('/agent-connections/' + c.id))}>연결 해제</Button>
      </div>
    </div>}
  </div>
}

const fresh = (): Grant => ({ name: '내 랩탑', channels: [], scopes: ['read'] })

export function AgentConnections() {
  const connections = useAsync(() => api.get<Connection[]>('/agent-connections'), [])
  const [adding, setAdding] = useState(false)
  const [draft, setDraft] = useState<Grant>(fresh)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const list = connections.data ?? []
  const showForm = adding || (connections.data !== undefined && !list.length && !code)
  async function issue() {
    setBusy(true)
    try {
      setCode((await api.post('/agent-connections', draft)).setupCode)
      setAdding(false); setDraft(fresh()); connections.reload()
    } catch (e: any) { toast.error(e.message) } finally { setBusy(false) }
  }
  const prompt = code && setupPrompt(location.origin, code)
  return <div className="mt-5 space-y-3 border-t pt-4 text-sm">
    <div className="flex items-center justify-between gap-2">
      <div>
        <h3 className="font-semibold">Codex · Claude Code 연결</h3>
        <p className="text-xs text-gray-500">30일 동안 쓰지 않으면 만료됩니다. 쓸 때마다 연장됩니다.</p>
      </div>
      {!showForm && <Button variant="secondary" icon={<Plus className="h-4 w-4" />} onClick={() => { setAdding(true); setCode('') }}>새 연결</Button>}
    </div>

    {connections.error && <p role="alert">연결 목록을 불러올 수 없습니다.</p>}
    {list.map(c => <ConnectionCard key={c.id + c.scopes.join() + c.channels.join() + c.name} c={c} onChanged={connections.reload} />)}

    {showForm && <div className="space-y-4 rounded-lg border border-gray-200 p-3 dark:border-gray-700">
      <GrantEditor value={draft} onChange={setDraft} />
      <p className="text-xs text-gray-500">캘린더·프로젝트·목표는 내 계정 권한 그대로 적용됩니다.</p>
      <div className="flex gap-2">
        <Button disabled={busy || invalid(draft)} onClick={issue}>연결 코드 발급</Button>
        {adding && <Button variant="secondary" disabled={busy} onClick={() => { setAdding(false); setDraft(fresh()) }}>취소</Button>}
      </div>
    </div>}

    {prompt && <div className="space-y-2 rounded-lg border border-indigo-300 p-3 dark:border-indigo-700">
      <p>아래 내용을 복사해 Codex나 Claude Code에 붙여 넣으면 알아서 연결합니다. 15분 안에 한 번만 쓸 수 있습니다.</p>
      <textarea aria-label="AI에 붙여넣을 설정 요청" className="h-44 w-full rounded border p-2 font-mono text-xs" readOnly
        value={prompt} onFocus={e => e.target.select()} />
      <div className="flex gap-2">
        <Button onClick={() => navigator.clipboard.writeText(prompt).then(() => toast.success('복사했습니다'), () => toast.error('복사하지 못했습니다. 직접 선택해 복사하세요'))}>복사</Button>
        <Button variant="secondary" onClick={() => setCode('')}>닫기</Button>
      </div>
      <details><summary className="cursor-pointer text-xs text-gray-500">직접 설정하기</summary>
        <p className="mt-1"><a download href="/naslack.py" className="underline">naslack.py</a>를 받아 터미널에서 실행하세요. Python 3.8 이상이 필요합니다.</p>
        <code className="block break-all">python3 naslack.py setup {location.origin} {code}</code>
      </details>
    </div>}
  </div>
}
