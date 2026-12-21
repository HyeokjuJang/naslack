import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Archive, ArchiveRestore, Check, Trash2 } from 'lucide-react'
import { api } from '../../lib/api'
import { useStore } from '../../lib/store'
import { cx } from '../../lib/format'
import { Avatar, Button, Field, Input, Modal, Select, Textarea, Toggle, UserPicker, toast, confirmDialog } from '../../components/ui'
import { deriveKey, Project, PROJECT_COLORS } from './types'

function ColorPicker({ value, onChange }: { value: string; onChange: (c: string) => void }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {PROJECT_COLORS.map((c) => (
        <button
          key={c}
          type="button"
          onClick={() => onChange(c)}
          className={cx('w-7 h-7 rounded-md flex items-center justify-center ring-offset-2 transition', value === c && 'ring-2 ring-slate-400')}
          style={{ background: c }}
          title={c}
        >
          {value === c && <Check className="w-4 h-4 text-white" />}
        </button>
      ))}
    </div>
  )
}

function ChannelSelect({ value, onChange }: { value: string | null; onChange: (v: string | null) => void }) {
  const channels = useStore((s) => s.channels).filter((c) => (c.kind === 'public' || c.kind === 'private') && !c.archived)
  return (
    <Select value={value ?? ''} onChange={(e) => onChange(e.target.value || null)} className="w-full">
      <option value="">연결 안 함</option>
      {channels.map((c) => (
        <option key={c.id} value={c.id}>
          {c.kind === 'private' ? '🔒 ' : '#'}
          {c.name}
        </option>
      ))}
    </Select>
  )
}

/** 새 프로젝트 */
export function NewProjectModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const nav = useNavigate()
  const me = useStore((s) => s.me)!
  const [name, setName] = useState('')
  const [key, setKey] = useState('')
  const [description, setDescription] = useState('')
  const [color, setColor] = useState(PROJECT_COLORS[0])
  const [priv, setPriv] = useState(false)
  const [memberIds, setMemberIds] = useState<string[]>([])
  const [channelId, setChannelId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (open) {
      setName('')
      setKey('')
      setDescription('')
      setColor(PROJECT_COLORS[Math.floor(Math.random() * PROJECT_COLORS.length)])
      setPriv(false)
      setMemberIds([])
      setChannelId(null)
    }
  }, [open])

  const keyValid = !key || /^[A-Za-z]{2,6}$/.test(key)
  const submit = async () => {
    if (!name.trim()) return toast.error('프로젝트 이름을 입력하세요')
    if (!keyValid) return toast.error('키는 영문 2~6자입니다')
    setSaving(true)
    try {
      const p = await api.post<Project>('/projects', {
        name: name.trim(),
        key: key.trim().toUpperCase() || undefined,
        description: description.trim() || null,
        color,
        private: priv,
        memberIds,
        channelId,
      })
      toast.success(`프로젝트를 만들었습니다 (${p.key})`)
      onClose()
      nav(`/projects/${p.id}`)
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="새 프로젝트"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            취소
          </Button>
          <Button onClick={submit} loading={saving}>
            만들기
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid grid-cols-[1fr_120px] gap-3">
          <Field label="이름">
            <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="예: Website Renewal" onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && submit()} />
          </Field>
          <Field label="키" hint={keyValid ? '작업 번호 앞에 붙습니다' : '영문 2~6자'}>
            <Input value={key} onChange={(e) => setKey(e.target.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 6))} placeholder={deriveKey(name || 'PRJ')} />
          </Field>
        </div>
        <Field label="설명">
          <Textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="프로젝트 목표, 범위 등" />
        </Field>
        <div>
          <span className="block text-xs font-semibold text-slate-600 mb-1">색상</span>
          <ColorPicker value={color} onChange={setColor} />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <span className="block text-xs font-semibold text-slate-600 mb-1">공개 범위</span>
            <div className="pt-1">
              <Toggle checked={priv} onChange={setPriv} label="비공개 프로젝트" />
            </div>
            <span className="block text-xs text-slate-400 mt-1">{priv ? '멤버만 볼 수 있습니다' : '모든 직원이 볼 수 있습니다'}</span>
          </div>
          <Field label="알림 채널" hint="작업 생성/완료 시 봇 메시지">
            <ChannelSelect value={channelId} onChange={setChannelId} />
          </Field>
        </div>
        <div>
          <span className="block text-xs font-semibold text-slate-600 mb-1">멤버</span>
          <UserPicker value={memberIds} onChange={setMemberIds} exclude={[me.id]} placeholder="멤버 추가 (이름 검색)" />
        </div>
      </div>
    </Modal>
  )
}

/** 프로젝트 설정 */
export function ProjectSettingsModal({ project, open, onClose, onSaved }: { project: Project; open: boolean; onClose: () => void; onSaved: (p: Project) => void }) {
  const nav = useNavigate()
  const users = useStore((s) => s.users)
  const me = useStore((s) => s.me)!
  const [name, setName] = useState(project.name)
  const [key, setKey] = useState(project.key)
  const [description, setDescription] = useState(project.description ?? '')
  const [color, setColor] = useState(project.color)
  const [priv, setPriv] = useState(project.private)
  const [channelId, setChannelId] = useState<string | null>(project.channelId)
  const [adding, setAdding] = useState<string[]>([])
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    setName(project.name)
    setKey(project.key)
    setDescription(project.description ?? '')
    setColor(project.color)
    setPriv(project.private)
    setChannelId(project.channelId)
    setAdding([])
    // 멤버 변경으로 project 가 갱신돼도 편집 중인 값은 유지
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, project.id])

  const save = async () => {
    if (!/^[A-Z]{2,6}$/.test(key)) return toast.error('키는 영문 대문자 2~6자입니다')
    setSaving(true)
    try {
      const p = await api.patch<Project>(`/projects/${project.id}`, { name: name.trim(), key, description: description.trim() || null, color, private: priv, channelId })
      onSaved(p)
      toast.success('저장했습니다')
      onClose()
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setSaving(false)
    }
  }
  const addMembers = async () => {
    if (!adding.length) return
    try {
      onSaved(await api.post<Project>(`/projects/${project.id}/members`, { userIds: adding }))
      setAdding([])
    } catch (e: any) {
      toast.error(e.message)
    }
  }
  const setRole = async (userId: string, role: 'admin' | 'member') => {
    try {
      onSaved(await api.post<Project>(`/projects/${project.id}/members`, { userId, role }))
    } catch (e: any) {
      toast.error(e.message)
    }
  }
  const remove = async (userId: string) => {
    try {
      onSaved(await api.del<Project>(`/projects/${project.id}/members/${userId}`))
    } catch (e: any) {
      toast.error(e.message)
    }
  }
  const toggleArchive = async () => {
    if (!project.archived && !(await confirmDialog(`'${project.name}' 프로젝트를 보관할까요? 보관된 프로젝트는 목록에서 숨겨집니다.`))) return
    try {
      if (project.archived) onSaved(await api.patch<Project>(`/projects/${project.id}`, { archived: false }))
      else {
        await api.del(`/projects/${project.id}`)
        toast.success('프로젝트를 보관했습니다')
        nav('/projects')
      }
      onClose()
    } catch (e: any) {
      toast.error(e.message)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="프로젝트 설정"
      width="max-w-2xl"
      footer={
        <>
          <Button variant="ghost" className="mr-auto" icon={project.archived ? <ArchiveRestore className="w-4 h-4" /> : <Archive className="w-4 h-4" />} onClick={toggleArchive}>
            {project.archived ? '보관 해제' : '보관'}
          </Button>
          <Button variant="secondary" onClick={onClose}>
            닫기
          </Button>
          <Button onClick={save} loading={saving}>
            저장
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid grid-cols-[1fr_120px] gap-3">
          <Field label="이름">
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="키" hint="변경 시 작업 번호 앞부분이 바뀝니다">
            <Input value={key} onChange={(e) => setKey(e.target.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 6))} />
          </Field>
        </div>
        <Field label="설명">
          <Textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <div>
          <span className="block text-xs font-semibold text-slate-600 mb-1">색상</span>
          <ColorPicker value={color} onChange={setColor} />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <span className="block text-xs font-semibold text-slate-600 mb-1">공개 범위</span>
            <div className="pt-1">
              <Toggle checked={priv} onChange={setPriv} label="비공개 프로젝트" />
            </div>
          </div>
          <Field label="알림 채널">
            <ChannelSelect value={channelId} onChange={setChannelId} />
          </Field>
        </div>

        <div>
          <div className="text-xs font-semibold text-slate-600 mb-1">멤버 ({project.members.length})</div>
          <div className="border border-slate-200 rounded-lg divide-y divide-slate-100">
            {project.members.map((m) => (
              <div key={m.userId} className="flex items-center gap-2 px-3 py-2">
                <Avatar userId={m.userId} size={26} />
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium truncate">
                    {users[m.userId]?.name ?? '알 수 없음'}
                    {m.userId === me.id && <span className="text-slate-400 font-normal"> (나)</span>}
                  </div>
                  <div className="text-xs text-slate-400">{project.ownerId === m.userId ? '소유자' : m.role === 'admin' ? '관리자' : '멤버'}</div>
                </div>
                {project.ownerId !== m.userId && (
                  <>
                    <Select value={m.role} onChange={(e) => setRole(m.userId, e.target.value as 'admin' | 'member')} className="!py-1 text-xs">
                      <option value="member">멤버</option>
                      <option value="admin">관리자</option>
                    </Select>
                    <button onClick={() => remove(m.userId)} className="p-1.5 text-slate-400 hover:text-rose-600" title="멤버 제외">
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </>
                )}
              </div>
            ))}
          </div>
          <div className="mt-3">
            <UserPicker value={adding} onChange={setAdding} exclude={project.memberIds} placeholder="멤버 추가 (이름 검색)" />
            {adding.length > 0 && (
              <Button size="sm" className="mt-2" onClick={addMembers}>
                {adding.length}명 추가
              </Button>
            )}
          </div>
        </div>
      </div>
    </Modal>
  )
}
