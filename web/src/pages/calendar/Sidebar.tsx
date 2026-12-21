import { useEffect, useState } from 'react'
import { AlertCircle, Check, Copy, Link2, MoreHorizontal, Plus, RefreshCw, Rss, Unlink, UserPlus, X } from 'lucide-react'
import { api } from '../../lib/api'
import { cx, fromNow } from '../../lib/format'
import { useStore } from '../../lib/store'
import { isDemo, isNativeApp, shareOrigin } from '../../lib/runtime'
import { native } from '../../lib/native'
import { Avatar, Button, Field, IconButton, Input, Menu, MenuItem, Modal, Select, UserPicker, toast, confirmDialog } from '../../components/ui'
import { CAL_COLORS, CalendarInfo, GoogleStatus, KIND_LABEL, VIS_LABEL, Visibility } from './types'

const isAdminRole = (r?: string) => r === 'owner' || r === 'admin'

export function CalendarSidebar({
  calendars,
  hidden,
  onToggle,
  colleagues,
  onColleagues,
  showInvited,
  onShowInvited,
  google,
  onNew,
  onReload,
  onReloadGoogle,
}: {
  calendars: CalendarInfo[]
  hidden: Set<string>
  onToggle: (id: string) => void
  colleagues: string[]
  onColleagues: (ids: string[]) => void
  showInvited: boolean
  onShowInvited: (v: boolean) => void
  google: GoogleStatus | null
  onNew: () => void
  onReload: () => void
  onReloadGoogle: () => void
}) {
  const me = useStore((s) => s.me)!
  const users = useStore((s) => s.users)
  const [editing, setEditing] = useState<CalendarInfo | 'new' | null>(null)
  const [subscribe, setSubscribe] = useState(false)
  const [feed, setFeed] = useState(false)
  const [pickColleagues, setPickColleagues] = useState(false)
  const [syncing, setSyncing] = useState<string | null>(null)
  const mine = calendars.filter((c) => c.mine)
  const company = calendars.filter((c) => c.company)

  async function sync(c: CalendarInfo) {
    setSyncing(c.id)
    try {
      const r = await api.post<{ stats: { added: number; updated: number; removed: number } }>(`/calendars/${c.id}/sync`)
      toast.success(`동기화 완료 · 추가 ${r.stats.added} · 변경 ${r.stats.updated} · 삭제 ${r.stats.removed}`)
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setSyncing(null)
      onReload()
      if (c.kind === 'google') onReloadGoogle()
    }
  }

  async function remove(c: CalendarInfo) {
    const msg = c.kind === 'google' ? 'Google 캘린더 연결을 해제할까요? 가져온 일정은 NASlack 에서만 사라집니다.' : `'${c.name}' 캘린더와 그 안의 일정을 모두 삭제할까요?`
    if (!(await confirmDialog(msg, { danger: true }))) return
    try {
      await api.del(`/calendars/${c.id}`)
      toast.success(c.kind === 'google' ? '연결을 해제했습니다' : '캘린더를 삭제했습니다')
      onReload()
      if (c.kind === 'google') onReloadGoogle()
    } catch (e: any) {
      toast.error(e.message)
    }
  }

  async function disconnectGoogle() {
    if (!(await confirmDialog('Google 캘린더 연결을 해제할까요? 가져온 일정은 NASlack 에서만 사라지고 Google 쪽 일정은 그대로 남습니다.', { danger: true }))) return
    try {
      await api.del('/calendar/google')
      toast.success('Google 캘린더 연결을 해제했습니다')
      onReload()
      onReloadGoogle()
    } catch (e: any) {
      toast.error(e.message)
    }
  }

  const calRow = (c: CalendarInfo) => (
    <div key={c.id} className="group flex items-center gap-2 px-2 py-1 rounded-md hover:bg-slate-100">
      <button
        onClick={() => onToggle(c.id)}
        className="w-4 h-4 rounded-[4px] border-2 flex items-center justify-center shrink-0"
        style={{ borderColor: c.color, background: hidden.has(c.id) ? 'transparent' : c.color }}
        title={hidden.has(c.id) ? '표시' : '숨기기'}
      >
        {!hidden.has(c.id) && <Check className="w-3 h-3 text-white" strokeWidth={3} />}
      </button>
      <button onClick={() => onToggle(c.id)} className="flex-1 min-w-0 text-left">
        <div className="text-sm text-slate-700 truncate">{c.name}</div>
        {(c.kind === 'ics' || c.kind === 'google') && (
          <div className={cx('text-[11px] truncate', c.lastError ? 'text-rose-600' : 'text-slate-400')} title={c.lastError ?? undefined}>
            {c.lastError ? (
              <span className="inline-flex items-center gap-0.5">
                <AlertCircle className="w-3 h-3" />
                {c.lastError}
              </span>
            ) : c.lastSyncedAt ? (
              `${KIND_LABEL[c.kind]} · ${fromNow(c.lastSyncedAt)} 동기화`
            ) : (
              `${KIND_LABEL[c.kind]} · 동기화 대기`
            )}
          </div>
        )}
      </button>
      {(c.kind === 'ics' || c.kind === 'google') && c.manageable && (
        <IconButton title="지금 동기화" className="opacity-0 group-hover:opacity-100" onClick={() => sync(c)}>
          <RefreshCw className={cx('w-3.5 h-3.5', syncing === c.id && 'animate-spin')} />
        </IconButton>
      )}
      {c.manageable && (
        <Menu
          trigger={(open) => (
            <IconButton title="캘린더 설정" className="opacity-0 group-hover:opacity-100 in-data-menu-open:opacity-100" onClick={open}>
              <MoreHorizontal className="w-3.5 h-3.5" />
            </IconButton>
          )}
        >
          {(close) => (
            <>
              <MenuItem
                onClick={() => {
                  close()
                  setEditing(c)
                }}
              >
                캘린더 설정
              </MenuItem>
              {(c.kind === 'ics' || c.kind === 'google') && (
                <MenuItem
                  onClick={() => {
                    close()
                    void sync(c)
                  }}
                >
                  지금 동기화
                </MenuItem>
              )}
              {c.mine && !c.isDefault && (
                <MenuItem
                  danger
                  onClick={() => {
                    close()
                    void remove(c)
                  }}
                >
                  {c.kind === 'google' ? '연결 해제' : c.kind === 'ics' ? '구독 해제' : '삭제'}
                </MenuItem>
              )}
            </>
          )}
        </Menu>
      )}
    </div>
  )

  return (
    <aside className="w-full md:w-60 h-full md:h-auto shrink-0 md:border-r border-slate-200 bg-slate-50 md:bg-slate-50/60 overflow-y-auto p-3 space-y-5">
      <Button className="w-full" icon={<Plus className="w-4 h-4" />} onClick={onNew}>
        새 일정
      </Button>

      <section>
        <SectionTitle
          action={
            <IconButton title="캘린더 추가" onClick={() => setEditing('new')}>
              <Plus className="w-3.5 h-3.5" />
            </IconButton>
          }
        >
          내 캘린더
        </SectionTitle>
        <div className="space-y-0.5">{mine.map(calRow)}</div>
        <label className="flex items-center gap-2 px-2 py-1 mt-0.5 text-sm text-slate-600 cursor-pointer select-none rounded-md hover:bg-slate-100">
          <input type="checkbox" className="w-4 h-4 accent-indigo-600" checked={showInvited} onChange={(e) => onShowInvited(e.target.checked)} />
          초대받은 일정
        </label>
      </section>

      <section>
        <SectionTitle>회사 캘린더</SectionTitle>
        <div className="space-y-0.5">{company.map(calRow)}</div>
      </section>

      <section>
        <SectionTitle
          action={
            <IconButton title="동료 추가" onClick={() => setPickColleagues(true)}>
              <UserPlus className="w-3.5 h-3.5" />
            </IconButton>
          }
        >
          동료 일정 보기
        </SectionTitle>
        {colleagues.length === 0 ? (
          <button onClick={() => setPickColleagues(true)} className="w-full text-left px-2 py-1.5 text-xs text-slate-500 hover:text-indigo-600">
            + 동료를 선택하면 일정을 겹쳐 볼 수 있습니다
          </button>
        ) : (
          <div className="space-y-0.5">
            {colleagues.map((id) => (
              <div key={id} className="group flex items-center gap-2 px-2 py-1 rounded-md hover:bg-slate-100">
                <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: users[id]?.avatarColor ?? '#94a3b8' }} />
                <Avatar userId={id} size={20} />
                <span className="flex-1 text-sm text-slate-700 truncate">{users[id]?.name ?? '알 수 없음'}</span>
                <IconButton title="빼기" className="opacity-0 group-hover:opacity-100" onClick={() => onColleagues(colleagues.filter((x) => x !== id))}>
                  <X className="w-3.5 h-3.5" />
                </IconButton>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="space-y-2">
        <SectionTitle>외부 캘린더 연동</SectionTitle>
        <Button variant="secondary" size="sm" className="w-full justify-start" icon={<Rss className="w-3.5 h-3.5" />} onClick={() => setSubscribe(true)}>
          ICS 구독 추가
        </Button>
        <GoogleBox google={google} isAdmin={isAdminRole(me.role)} onDisconnect={disconnectGoogle} />
        <Button variant="secondary" size="sm" className="w-full justify-start" icon={<Link2 className="w-3.5 h-3.5" />} onClick={() => setFeed(true)}>
          내 캘린더 피드 URL 복사
        </Button>
      </section>

      {editing && (
        <CalendarFormModal
          calendar={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null)
            onReload()
          }}
        />
      )}
      {subscribe && (
        <SubscribeModal
          onClose={() => setSubscribe(false)}
          onSaved={() => {
            setSubscribe(false)
            onReload()
          }}
        />
      )}
      {feed && <FeedModal onClose={() => setFeed(false)} />}
      {pickColleagues && (
        <Modal open onClose={() => setPickColleagues(false)} title="동료 일정 보기" footer={<Button onClick={() => setPickColleagues(false)}>완료</Button>}>
          <p className="text-sm text-slate-500 mb-3">선택한 동료의 일정이 캘린더에 겹쳐 표시됩니다. 동료가 ‘바쁨’으로 설정한 일정은 시간만, ‘비공개’ 일정은 표시되지 않습니다.</p>
          <UserPicker value={colleagues} onChange={onColleagues} exclude={[me.id]} placeholder="동료 이름으로 검색" />
        </Modal>
      )}
    </aside>
  )
}

function SectionTitle({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between px-2 mb-1">
      <span className="text-xs font-semibold text-slate-500">{children}</span>
      {action}
    </div>
  )
}

function GoogleBox({ google, isAdmin, onDisconnect }: { google: GoogleStatus | null; isAdmin: boolean; onDisconnect: () => void }) {
  if (!google) return null
  const logo = (
    <svg viewBox="0 0 24 24" className="w-3.5 h-3.5" aria-hidden>
      <path fill="#4285F4" d="M22.6 12.2c0-.8-.1-1.5-.2-2.2H12v4.2h5.9a5 5 0 0 1-2.2 3.3v2.7h3.6c2.1-1.9 3.3-4.8 3.3-8z" />
      <path fill="#34A853" d="M12 23c3 0 5.5-1 7.3-2.7l-3.6-2.7c-1 .7-2.2 1.1-3.7 1.1-2.9 0-5.3-1.9-6.2-4.5H2.1v2.8A11 11 0 0 0 12 23z" />
      <path fill="#FBBC05" d="M5.8 14.2a6.6 6.6 0 0 1 0-4.3V7.1H2.1a11 11 0 0 0 0 9.9l3.7-2.8z" />
      <path fill="#EA4335" d="M12 5.4c1.6 0 3.1.6 4.2 1.7l3.2-3.2A11 11 0 0 0 2.1 7.1l3.7 2.8C6.7 7.3 9.1 5.4 12 5.4z" />
    </svg>
  )
  if (!google.configured) {
    return (
      <div>
        <Button variant="secondary" size="sm" className="w-full justify-start" icon={logo} disabled>
          Google 캘린더 연결
        </Button>
        <p className="text-[11px] text-slate-400 mt-1 px-1 leading-relaxed">
          관리자가 관리 &gt; 설정에서 Google OAuth 클라이언트 ID/보안 비밀을 등록하면 사용할 수 있습니다.
          {isAdmin && (
            <>
              {' '}
              승인된 리디렉션 URI: <code className="break-all text-slate-500">{google.redirectUri}</code>
            </>
          )}
        </p>
      </div>
    )
  }
  if (!google.connected) {
    // 데모: 서버가 없어 연결할 수 없다
    if (isDemo())
      return (
        <div>
          <Button variant="secondary" size="sm" className="w-full justify-start" icon={logo} disabled>
            Google 캘린더 연결
          </Button>
          <p className="text-[11px] text-slate-400 mt-1 px-1 leading-relaxed">데모에서는 쓸 수 없습니다.</p>
        </div>
      )
    // 앱: Google 은 앱 안 화면(WebView)에서의 로그인을 막으므로 시스템 브라우저에서 한 번 연결한다
    if (isNativeApp())
      return (
        <div>
          <Button variant="secondary" size="sm" className="w-full justify-start" icon={logo} onClick={() => void native.openExternal(`${location.origin}/calendar`)}>
            웹 브라우저에서 Google 캘린더 연결
          </Button>
          <p className="text-[11px] text-slate-400 mt-1 px-1 leading-relaxed">웹 브라우저에서 한 번 연결하면 앱에도 적용됩니다.</p>
        </div>
      )
    return (
      <Button variant="secondary" size="sm" className="w-full justify-start" icon={logo} onClick={() => (location.href = '/api/calendar/google/start')}>
        Google 캘린더 연결
      </Button>
    )
  }
  return (
    <div className="rounded-md border border-slate-200 bg-white px-2.5 py-2">
      <div className="flex items-center gap-1.5 text-xs text-slate-700">
        {logo}
        <span className="font-medium">Google 연결됨</span>
      </div>
      {google.email && <div className="text-[11px] text-slate-500 truncate mt-0.5">{google.email}</div>}
      {google.lastError && <div className="text-[11px] text-rose-600 mt-0.5">{google.lastError}</div>}
      <button onClick={onDisconnect} className="mt-1.5 inline-flex items-center gap-1 text-[11px] text-slate-500 hover:text-rose-600">
        <Unlink className="w-3 h-3" />
        연결 해제
      </button>
    </div>
  )
}

function ColorPicker({ value, onChange }: { value: string; onChange: (c: string) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {CAL_COLORS.map((c) => (
        <button
          key={c}
          type="button"
          onClick={() => onChange(c)}
          className={cx('w-6 h-6 rounded-full border-2', value.toLowerCase() === c ? 'border-slate-800' : 'border-transparent')}
          style={{ background: c }}
          title={c}
        />
      ))}
      <input type="color" value={value} onChange={(e) => onChange(e.target.value)} className="w-7 h-7 rounded cursor-pointer border border-slate-200 bg-white" title="직접 선택" />
    </div>
  )
}

function CalendarFormModal({ calendar, onClose, onSaved }: { calendar: CalendarInfo | null; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(calendar?.name ?? '')
  const [color, setColor] = useState(calendar?.color ?? CAL_COLORS[1])
  const [visibility, setVisibility] = useState<Visibility>(calendar?.visibility ?? 'public')
  const [icsUrl, setIcsUrl] = useState(calendar?.icsUrl ?? '')
  const [saving, setSaving] = useState(false)
  const company = !!calendar?.company

  async function save() {
    if (!name.trim()) return toast.error('이름을 입력하세요')
    setSaving(true)
    try {
      if (calendar) {
        await api.patch(`/calendars/${calendar.id}`, {
          name: name.trim(),
          color,
          ...(company ? {} : { visibility }),
          ...(calendar.kind === 'ics' && icsUrl !== calendar.icsUrl ? { icsUrl } : {}),
        })
      } else await api.post('/calendars', { name: name.trim(), color, visibility })
      toast.success('저장했습니다')
      onSaved()
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={calendar ? '캘린더 설정' : '새 캘린더'}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            취소
          </Button>
          <Button loading={saving} onClick={save}>
            저장
          </Button>
        </>
      }
    >
      <div className="space-y-3.5">
        <Field label="이름">
          <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={80} onKeyDown={(e) => e.key === 'Enter' && save()} />
        </Field>
        <Field label="색상">
          <ColorPicker value={color} onChange={setColor} />
        </Field>
        {!company && (
          <Field label="동료에게 보이는 방식" hint="일정마다 따로 정할 수도 있습니다. 내가 초대한 참석자는 항상 내용을 볼 수 있습니다.">
            <Select className="w-full" value={visibility} onChange={(e) => setVisibility(e.target.value as Visibility)}>
              {(['public', 'busy', 'private'] as const).map((v) => (
                <option key={v} value={v}>
                  {VIS_LABEL[v]}
                </option>
              ))}
            </Select>
          </Field>
        )}
        {calendar?.kind === 'ics' && (
          <Field label="구독 URL">
            <Input value={icsUrl} onChange={(e) => setIcsUrl(e.target.value)} placeholder="https://… 또는 webcal://…" />
          </Field>
        )}
        {company && <p className="text-xs text-slate-500">회사 캘린더는 모든 직원에게 공개됩니다.</p>}
      </div>
    </Modal>
  )
}

function SubscribeModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [url, setUrl] = useState('')
  const [name, setName] = useState('')
  const [color, setColor] = useState(CAL_COLORS[5])
  const [visibility, setVisibility] = useState<Visibility>('private')
  const [saving, setSaving] = useState(false)

  async function save() {
    if (!url.trim()) return toast.error('ICS 주소를 입력하세요')
    setSaving(true)
    try {
      const r = await api.post<{ stats: { added: number } }>('/calendars/subscribe', { url: url.trim(), name: name.trim() || undefined, color, visibility })
      toast.success(`구독했습니다 · 일정 ${r.stats.added}개를 가져왔습니다`)
      onSaved()
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title="ICS 캘린더 구독"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            취소
          </Button>
          <Button loading={saving} onClick={save}>
            구독
          </Button>
        </>
      }
    >
      <div className="space-y-3.5">
        <p className="text-sm text-slate-500">
          Google·Apple·Outlook 캘린더의 공개/비공개 iCal 주소, 공휴일 캘린더 등을 구독할 수 있습니다. 15분마다 자동으로 동기화되며, 가져온 일정은 읽기 전용입니다.
        </p>
        <Field label="ICS 주소" hint="예: https://calendar.google.com/calendar/ical/…/basic.ics 또는 webcal://…">
          <Input autoFocus value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" />
        </Field>
        <Field label="이름 (선택)">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="예: 대한민국 공휴일" maxLength={80} />
        </Field>
        <Field label="색상">
          <ColorPicker value={color} onChange={setColor} />
        </Field>
        <Field label="동료에게 보이는 방식">
          <Select className="w-full" value={visibility} onChange={(e) => setVisibility(e.target.value as Visibility)}>
            {(['private', 'busy', 'public'] as const).map((v) => (
              <option key={v} value={v}>
                {VIS_LABEL[v]}
              </option>
            ))}
          </Select>
        </Field>
      </div>
    </Modal>
  )
}

function FeedModal({ onClose }: { onClose: () => void }) {
  const [url, setUrl] = useState<string | null>(null)
  const [rotating, setRotating] = useState(false)

  // silent: 자동 복사(사용자 동작 없이)는 브라우저가 막을 수 있으므로 실패해도 안내하지 않는다
  const copy = (u: string, silent = false) =>
    navigator.clipboard
      ? navigator.clipboard.writeText(u).then(
          () => toast.success('피드 URL 을 복사했습니다'),
          () => !silent && toast.info('주소를 직접 선택해 복사하세요'),
        )
      : !silent && toast.info('주소를 직접 선택해 복사하세요')

  useEffect(() => {
    api
      .get<{ path: string }>('/calendar/feed-url')
      .then((r) => {
        const u = `${shareOrigin()}${r.path}`
        setUrl(u)
        void copy(u, true)
      })
      .catch((e) => toast.error(e.message))
  }, [])

  async function rotate() {
    if (!(await confirmDialog('새 주소를 발급하면 기존 주소로 구독한 캘린더는 더 이상 갱신되지 않습니다. 계속할까요?'))) return
    setRotating(true)
    try {
      const r = await api.post<{ path: string }>('/calendar/feed-url/rotate')
      const u = `${shareOrigin()}${r.path}`
      setUrl(u)
      void copy(u)
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setRotating(false)
    }
  }

  return (
    <Modal open onClose={onClose} title="내 캘린더 피드 (ICS)" footer={<Button onClick={onClose}>닫기</Button>}>
      <div className="space-y-3 text-sm text-slate-600">
        <p>아래 주소를 Google 캘린더·Apple 캘린더·Outlook 에서 ‘URL로 구독’하면 내 일정, 초대받은 일정, 회사 일정이 그쪽 캘린더에도 표시됩니다.</p>
        <div className="flex gap-2">
          <Input readOnly value={url ?? '불러오는 중…'} onFocus={(e) => e.currentTarget.select()} className="font-mono text-xs" />
          <Button variant="secondary" icon={<Copy className="w-4 h-4" />} disabled={!url} onClick={() => url && copy(url)}>
            복사
          </Button>
        </div>
        <ul className="list-disc pl-5 space-y-1 text-[13px]">
          <li>
            <b>Google 캘린더</b>: 다른 캘린더 ‘+’ → URL로 추가 (Google 서버가 이 주소에 접속할 수 있어야 하므로 외부에서 접근 가능한 주소(PUBLIC_URL)가 필요합니다)
          </li>
          <li>
            <b>Apple 캘린더</b>: 파일 → 새로운 캘린더 구독 → 주소 붙여넣기
          </li>
          <li>
            <b>Outlook</b>: 캘린더 추가 → 웹에서 구독
          </li>
        </ul>
        <p className="text-xs text-slate-400">이 주소는 로그인 없이 내 일정을 볼 수 있는 비밀 주소입니다. 유출되었다면 새 주소를 발급하세요.</p>
        <Button variant="ghost" size="sm" loading={rotating} icon={<RefreshCw className="w-3.5 h-3.5" />} onClick={rotate}>
          새 주소 발급
        </Button>
      </div>
    </Modal>
  )
}
