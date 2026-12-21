import { useEffect, useState } from 'react'
import { NavLink, useNavigate } from 'react-router-dom'
import { AlarmClock, Clock, Users, Workflow, ArrowDown, ArrowUp, Bell, BellOff, Bookmark, CheckCheck, ChevronDown, Folder, FolderPlus, Hash, Lock, MessageSquareText, MoreHorizontal, Pencil, Plus, Search as SearchIcon, Star, Trash2, Undo2 } from 'lucide-react'
import { api } from '../../lib/api'
import { channelLabel, useStore } from '../../lib/store'
import { cx } from '../../lib/format'
import type { Channel, SidebarSection } from '../../lib/types'
import { loadCollapsed, saveCollapsed, sidebarGroups } from '../../lib/sidebar'
import { Avatar, Button, Field, Input, Menu, MenuItem, Modal, Textarea, Toggle, UserPicker, toast, confirmDialog } from '../ui'

export function Sidebar() {
  const channels = useStore((s) => s.channels)
  const sections = useStore((s) => s.sections)
  const ws = useStore((s) => s.workspace)
  const me = useStore((s) => s.me!)
  const [create, setCreate] = useState(false)
  const [browse, setBrowse] = useState(false)
  const [dm, setDm] = useState(false)
  const [newSection, setNewSection] = useState<{ moveChannelId?: string } | null>(null)
  const [renaming, setRenaming] = useState<SidebarSection | null>(null)
  const [collapsed, setCollapsed] = useState(loadCollapsed)
  const toggle = (key: string) => {
    const next = { ...collapsed, [key]: !collapsed[key] }
    setCollapsed(next)
    saveCollapsed(next)
  }
  const groups = sidebarGroups(channels, sections)

  return (
    <aside className="w-full md:w-[260px] shrink-0 bg-side text-white/80 flex flex-col">
      <div className="h-14 shrink-0 flex items-center px-4 border-b border-white/10">
        <span className="font-bold text-white text-[15px] truncate">{ws.name}</span>
      </div>
      <div className="flex-1 overflow-y-auto py-2 text-[14px]">
        <SideLink to="/c/threads" icon={<MessageSquareText className="w-4 h-4" />} label="스레드" />
        <SideLink to="/c/saved" icon={<Bookmark className="w-4 h-4" />} label="저장된 항목" />
        <SideLink to="/c/later" icon={<AlarmClock className="w-4 h-4" />} label="나중에" />
        <SideLink to="/c/scheduled" icon={<Clock className="w-4 h-4" />} label="예약된 메시지" />
        <SideLink to="/c/browse" icon={<SearchIcon className="w-4 h-4" />} label="채널 둘러보기" />
        <SideLink to="/c/directory" icon={<Users className="w-4 h-4" />} label="그룹 · 이모지" />
        <SideLink to="/c/workflows" icon={<Workflow className="w-4 h-4" />} label="워크플로" />

        {groups.map((g) => {
          if (g.kind === 'starred' && !g.items.length) return null
          const open = !collapsed[g.key]
          // 접힌 섹션에도 안 읽은 채널은 보여 준다 (Slack 과 같음)
          const items = open ? g.items : g.items.filter((c) => c.unread > 0 && !c.muted)
          return (
            <Section
              key={g.key}
              title={g.title}
              open={open}
              onToggle={() => toggle(g.key)}
              onAdd={g.kind === 'channels' ? () => setCreate(true) : g.kind === 'dms' ? () => setDm(true) : undefined}
              menu={g.section ? <SectionMenu section={g.section} first={g.section.id === sections[0]?.id} last={g.section.id === sections[sections.length - 1]?.id} onRename={() => setRenaming(g.section!)} /> : undefined}
              forceChildren={!open && items.length > 0}
            >
              {items.map((c) => (
                <ChannelLink key={c.id} c={c} meId={me.id} onNewSection={() => setNewSection({ moveChannelId: c.id })} />
              ))}
              {open && g.kind === 'custom' && !g.items.length && <div className="px-5 py-1 text-xs text-white/40">채널 메뉴(⋯)에서 이 섹션으로 옮기세요</div>}
              {open && g.kind === 'channels' && (
                <button onClick={() => setBrowse(true)} className="w-full flex items-center gap-2 px-4 py-1 hover:bg-side-hover text-white/60">
                  <Plus className="w-4 h-4" /> 채널 추가
                </button>
              )}
              {open && g.kind === 'dms' && (
                <button onClick={() => setDm(true)} className="w-full flex items-center gap-2 px-4 py-1 hover:bg-side-hover text-white/60">
                  <Plus className="w-4 h-4" /> 동료에게 메시지
                </button>
              )}
            </Section>
          )
        })}
        <button onClick={() => setNewSection({})} className="mt-4 w-full flex items-center gap-2 px-4 py-1 hover:bg-side-hover text-white/50 text-[13px]">
          <FolderPlus className="w-4 h-4" /> 섹션 만들기
        </button>
      </div>
      <CreateChannelModal open={create} onClose={() => setCreate(false)} />
      <BrowseModal open={browse} onClose={() => setBrowse(false)} onCreate={() => (setBrowse(false), setCreate(true))} />
      <NewDmModal open={dm} onClose={() => setDm(false)} />
      <SectionNameModal
        open={!!newSection || !!renaming}
        initial={renaming?.name ?? ''}
        title={renaming ? '섹션 이름 바꾸기' : '섹션 만들기'}
        onClose={() => (setNewSection(null), setRenaming(null))}
        onSubmit={async (name) => {
          try {
            if (renaming) await api.patch(`/sidebar/sections/${renaming.id}`, { name })
            else {
              const sec = await api.post<SidebarSection>('/sidebar/sections', { name })
              if (newSection?.moveChannelId) await api.patch(`/channels/${newSection.moveChannelId}/me`, { sectionId: sec.id, starred: false })
            }
            await Promise.all([useStore.getState().refreshSections(), useStore.getState().refreshChannels()])
            setNewSection(null)
            setRenaming(null)
          } catch (e: any) {
            toast.error(e.message)
          }
        }}
      />
    </aside>
  )
}

function SideLink({ to, icon, label }: { to: string; icon: React.ReactNode; label: string }) {
  return (
    <NavLink to={to} className={({ isActive }) => cx('flex items-center gap-2 px-4 py-1 mx-2 rounded-md', isActive ? 'bg-indigo-500 text-white' : 'hover:bg-side-hover')}>
      {icon}
      {label}
    </NavLink>
  )
}

function Section({
  title,
  open,
  onToggle,
  onAdd,
  menu,
  forceChildren,
  children,
}: {
  title: string
  open: boolean
  onToggle: () => void
  onAdd?: () => void
  menu?: React.ReactNode
  forceChildren?: boolean
  children: React.ReactNode
}) {
  return (
    <div className="mt-4">
      <div className="flex items-center px-3 group">
        <button onClick={onToggle} className="flex items-center gap-1 text-[13px] font-medium text-white/60 hover:text-white min-w-0">
          <ChevronDown className={cx('w-3.5 h-3.5 shrink-0 transition-transform', !open && '-rotate-90')} /> <span className="truncate">{title}</span>
        </button>
        <div className="flex-1" />
        {menu}
        {onAdd && (
          <button onClick={onAdd} className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-side-hover" title="추가">
            <Plus className="w-4 h-4" />
          </button>
        )}
      </div>
      {(open || forceChildren) && <div className="mt-1">{children}</div>}
    </div>
  )
}

function SectionMenu({ section, first, last, onRename }: { section: SidebarSection; first: boolean; last: boolean; onRename: () => void }) {
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn()
      await Promise.all([useStore.getState().refreshSections(), useStore.getState().refreshChannels()])
    } catch (e: any) {
      toast.error(e.message)
    }
  }
  return (
    <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 has-data-menu-open:opacity-100 text-slate-700">
      <Menu
        trigger={(open) => (
          <button onClick={open} className="p-0.5 rounded hover:bg-side-hover text-white/80" title="섹션 메뉴">
            <MoreHorizontal className="w-4 h-4" />
          </button>
        )}
      >
        {(close) => (
          <>
            <MenuItem icon={<Pencil className="w-4 h-4" />} onClick={() => (close(), onRename())}>
              이름 바꾸기
            </MenuItem>
            {!first && (
              <MenuItem icon={<ArrowUp className="w-4 h-4" />} onClick={() => (close(), run(() => api.patch(`/sidebar/sections/${section.id}`, { move: 'up' })))}>
                위로
              </MenuItem>
            )}
            {!last && (
              <MenuItem icon={<ArrowDown className="w-4 h-4" />} onClick={() => (close(), run(() => api.patch(`/sidebar/sections/${section.id}`, { move: 'down' })))}>
                아래로
              </MenuItem>
            )}
            <MenuItem
              danger
              icon={<Trash2 className="w-4 h-4" />}
              onClick={() => {
                close()
                void confirmDialog(`"${section.name}" 섹션을 지울까요? 안의 채널은 원래 자리로 돌아갑니다.`, { danger: true }).then((ok) => void (ok && run(() => api.del(`/sidebar/sections/${section.id}`))))
              }}
            >
              섹션 삭제
            </MenuItem>
          </>
        )}
      </Menu>
    </div>
  )
}

function SectionNameModal({ open, initial, title, onClose, onSubmit }: { open: boolean; initial: string; title: string; onClose: () => void; onSubmit: (name: string) => void }) {
  const [name, setName] = useState(initial)
  useEffect(() => {
    if (open) setName(initial)
  }, [open, initial])
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            취소
          </Button>
          <Button onClick={() => onSubmit(name.trim())} disabled={!name.trim()}>
            저장
          </Button>
        </>
      }
    >
      <Field label="이름" hint="예: 프로젝트, 팀, 외부 협업">
        <Input
          autoFocus
          value={name}
          maxLength={40}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && name.trim() && onSubmit(name.trim())}
        />
      </Field>
    </Modal>
  )
}

function ChannelLink({ c, meId, onNewSection }: { c: Channel; meId: string; onNewSection: () => void }) {
  const label = channelLabel(c, meId)
  const bold = c.unread > 0 && !c.muted
  const isDm = c.kind === 'dm' || c.kind === 'group'
  const other = isDm ? c.memberIds.find((id) => id !== meId) ?? meId : null
  const sections = useStore((s) => s.sections)
  const patch = async (body: Record<string, unknown>) => {
    try {
      await api.patch(`/channels/${c.id}/me`, body)
      await useStore.getState().refreshChannels()
    } catch (e: any) {
      toast.error(e.message)
    }
  }
  return (
    <div className="relative group/ch">
      <NavLink
        to={`/c/${c.id}`}
        className={({ isActive }) =>
          cx('flex items-center gap-2 pl-4 pr-3 py-[3px] mx-2 rounded-md', isActive ? 'bg-indigo-500 text-white' : 'hover:bg-side-hover', bold && 'text-white font-semibold', c.muted && 'opacity-50')
        }
      >
        {isDm ? (
          c.kind === 'group' ? (
            <span className="w-4 h-4 rounded bg-white/20 text-[10px] flex items-center justify-center">{c.memberCount - 1}</span>
          ) : (
            <Avatar userId={other!} size={18} presence />
          )
        ) : c.kind === 'private' ? (
          <Lock className="w-3.5 h-3.5 shrink-0" />
        ) : (
          <Hash className="w-3.5 h-3.5 shrink-0" />
        )}
        <span className="truncate flex-1">{label}</span>
        {c.starred && <Star className="w-3 h-3 fill-current opacity-60 group-hover/ch:invisible" />}
        {c.mentions > 0 && !c.muted && (
          <span className="min-w-5 h-[18px] px-1.5 rounded-full bg-rose-500 text-white text-[11px] font-bold flex items-center justify-center group-hover/ch:invisible">{c.mentions}</span>
        )}
      </NavLink>
      <div className="absolute right-3 top-1/2 -translate-y-1/2 hidden group-hover/ch:block focus-within:block has-data-menu-open:block text-slate-700">
        <Menu
          trigger={(open) => (
            <button onClick={open} className="p-0.5 rounded hover:bg-white/20 text-white/80" title="채널 메뉴">
              <MoreHorizontal className="w-4 h-4" />
            </button>
          )}
        >
          {(close) => (
            <>
              <MenuItem icon={<Star className="w-4 h-4" />} onClick={() => (close(), patch({ starred: !c.starred }))}>
                {c.starred ? '즐겨찾기 해제' : '즐겨찾기'}
              </MenuItem>
              <MenuItem icon={c.muted ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />} onClick={() => (close(), patch({ muted: !c.muted }))}>
                {c.muted ? '음소거 해제' : '음소거'}
              </MenuItem>
              {c.unread > 0 && (
                <MenuItem icon={<CheckCheck className="w-4 h-4" />} onClick={() => (close(), api.post(`/channels/${c.id}/read`, {}))}>
                  읽음으로 표시
                </MenuItem>
              )}
              <div className="px-3 pt-2 pb-1 text-[11px] font-semibold text-slate-400 border-t border-slate-100 mt-1">섹션으로 이동</div>
              {sections
                .filter((s) => s.id !== c.sectionId)
                .map((s) => (
                  <MenuItem key={s.id} icon={<Folder className="w-4 h-4" />} onClick={() => (close(), patch({ sectionId: s.id, starred: false }))}>
                    {s.name}
                  </MenuItem>
                ))}
              {c.sectionId && (
                <MenuItem icon={<Undo2 className="w-4 h-4" />} onClick={() => (close(), patch({ sectionId: null }))}>
                  {isDm ? '다이렉트 메시지로' : '채널로'} 되돌리기
                </MenuItem>
              )}
              <MenuItem icon={<FolderPlus className="w-4 h-4" />} onClick={() => (close(), onNewSection())}>
                새 섹션…
              </MenuItem>
            </>
          )}
        </Menu>
      </div>
    </div>
  )
}

export function CreateChannelModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [f, setF] = useState({ name: '', topic: '', description: '', private: false, members: [] as string[] })
  const nav = useNavigate()
  const me = useStore((s) => s.me!)
  const submit = async () => {
    try {
      const c = await api.post('/channels', { name: f.name, topic: f.topic || undefined, description: f.description || undefined, kind: f.private ? 'private' : 'public', members: f.members })
      await useStore.getState().refreshChannels()
      onClose()
      setF({ name: '', topic: '', description: '', private: false, members: [] })
      nav(`/c/${c.id}`)
    } catch (e: any) {
      toast.error(e.message)
    }
  }
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="채널 만들기"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            취소
          </Button>
          <Button onClick={submit} disabled={!f.name.trim()}>
            만들기
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="이름" hint="소문자, 공백은 - 로 바뀝니다">
          <Input autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="예: 마케팅-2분기" />
        </Field>
        <Field label="주제 (선택)">
          <Input value={f.topic} onChange={(e) => setF({ ...f, topic: e.target.value })} />
        </Field>
        <Field label="설명 (선택)">
          <Textarea rows={2} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
        </Field>
        <Toggle checked={f.private} onChange={(v) => setF({ ...f, private: v })} label="비공개 채널 (초대된 사람만)" />
        <Field label="멤버 초대 (선택)">
          <UserPicker value={f.members} onChange={(members) => setF({ ...f, members })} exclude={[me.id]} />
        </Field>
      </div>
    </Modal>
  )
}

function BrowseModal({ open, onClose, onCreate }: { open: boolean; onClose: () => void; onCreate: () => void }) {
  const [list, setList] = useState<Channel[] | null>(null)
  const [q, setQ] = useState('')
  const nav = useNavigate()
  if (open && !list) api.get<Channel[]>('/channels/browse').then(setList)
  return (
    <Modal
      open={open}
      onClose={() => {
        onClose()
        setList(null)
      }}
      title="채널 둘러보기"
      footer={<Button onClick={onCreate}>새 채널 만들기</Button>}
    >
      <Input placeholder="채널 검색" value={q} onChange={(e) => setQ(e.target.value)} className="mb-3" />
      <div className="divide-y divide-slate-100 max-h-[50vh] overflow-y-auto">
        {(list ?? [])
          .filter((c) => (c.name ?? '').includes(q.toLowerCase()) && !c.archived)
          .map((c) => (
            <div key={c.id} className="py-2.5 flex items-center gap-3">
              <Hash className="w-4 h-4 text-slate-400" />
              <div className="flex-1 min-w-0">
                <div className="font-medium text-sm">{c.name}</div>
                <div className="text-xs text-slate-500 truncate">
                  멤버 {c.memberCount}명{c.topic ? ` · ${c.topic}` : ''}
                </div>
              </div>
              {c.isMember ? (
                <Button size="sm" variant="secondary" onClick={() => (onClose(), setList(null), nav(`/c/${c.id}`))}>
                  열기
                </Button>
              ) : (
                <Button
                  size="sm"
                  onClick={async () => {
                    await api.post(`/channels/${c.id}/join`)
                    await useStore.getState().refreshChannels()
                    onClose()
                    setList(null)
                    nav(`/c/${c.id}`)
                  }}
                >
                  참여
                </Button>
              )}
            </div>
          ))}
      </div>
    </Modal>
  )
}

function NewDmModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [ids, setIds] = useState<string[]>([])
  const me = useStore((s) => s.me!)
  const nav = useNavigate()
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="다이렉트 메시지"
      footer={
        <Button
          disabled={!ids.length}
          onClick={async () => {
            const c = await api.post('/dms', { userIds: ids })
            await useStore.getState().refreshChannels()
            setIds([])
            onClose()
            nav(`/c/${c.id}`)
          }}
        >
          대화 시작
        </Button>
      }
    >
      <UserPicker value={ids} onChange={setIds} exclude={[me.id]} placeholder="이름 또는 아이디" />
    </Modal>
  )
}
