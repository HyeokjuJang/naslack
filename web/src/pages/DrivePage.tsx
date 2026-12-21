import { useEffect, useRef, useState } from 'react'
import { Menu as MenuIcon } from 'lucide-react'
import { Drawer } from '../components/Drawer'
import { useSearchParams } from 'react-router-dom'
import {
  ChevronRight, Clock, Download, FolderPlus, HardDrive, LayoutGrid, Link2, List, MoreVertical, Pencil, RotateCcw, Share2, Trash2, Upload, Users, Hash, Loader2, Sparkles, FolderInput, CheckCircle2,
} from 'lucide-react'
import { api, fileUrl, qs, thumbUrl, uploadFile, posterUrl } from '../lib/api'
import { useStore } from '../lib/store'
import { shareOrigin } from '../lib/runtime'
import { downloadClick } from '../lib/native'
import { cx, fmtDate, fmtSize, fmtDuration } from '../lib/format'
import type { FileItem } from '../lib/types'
import { Avatar, Button, Empty, Field, Input, Menu, MenuItem, Modal, Select, Spinner, UserPicker, toast, confirmDialog } from '../components/ui'
import { FilePreview, FileTypeIcon } from '../components/files/Media'

interface Listing {
  path: string
  view?: string
  canWrite: boolean
  items: (FileItem & { id: string })[]
  breadcrumbs: { name: string; path: string }[]
}

interface UploadJob {
  key: string
  name: string
  progress: number
  done?: boolean
  error?: string
}

export default function DrivePage() {
  const me = useStore((s) => s.me!)
  const [sp, setSp] = useSearchParams()
  const myRoot = `users/${me.handle}`
  const view = sp.get('view') ?? ''
  const [navOpen, setNavOpen] = useState(false)
  const path = sp.get('path') ?? (view ? '' : myRoot)
  const [data, setData] = useState<Listing | null>(null)
  const [loading, setLoading] = useState(true)
  const [mode, setMode] = useState<'grid' | 'list'>(() => (localStorage.getItem('drive:mode') as any) ?? 'grid')
  const [uploads, setUploads] = useState<UploadJob[]>([])
  const [preview, setPreview] = useState<FileItem | null>(null)
  const [rename, setRename] = useState<FileItem | null>(null)
  const [share, setShare] = useState<FileItem | null>(null)
  const [move, setMove] = useState<FileItem | null>(null)
  const [newFolder, setNewFolder] = useState(false)
  const [drag, setDrag] = useState(false)
  const [usage, setUsage] = useState<any>(null)
  const input = useRef<HTMLInputElement>(null)

  const load = () => {
    setLoading(true)
    api
      .get<Listing>(`/drive${qs({ path: view ? undefined : path, view: view || undefined })}`)
      .then(setData)
      .catch((e) => toast.error(e.message))
      .finally(() => setLoading(false))
  }
  useEffect(load, [path, view])
  useEffect(() => {
    api.get('/drive/usage').then(setUsage)
  }, [uploads.length])

  const go = (p: { path?: string; view?: string }) => setSp(() => new URLSearchParams(Object.entries(p).filter(([, v]) => v) as any))

  const upload = (files: FileList | File[]) => {
    if (!data?.canWrite || view) return toast.error('이 위치에는 업로드할 수 없습니다')
    for (const file of Array.from(files)) {
      const key = Math.random().toString(36).slice(2)
      setUploads((u) => [...u, { key, name: file.name, progress: 0 }])
      uploadFile(file, { kind: 'drive', path: data.path }, (p) => setUploads((u) => u.map((x) => (x.key === key ? { ...x, progress: p } : x))))
        .then(() => {
          setUploads((u) => u.map((x) => (x.key === key ? { ...x, progress: 1, done: true } : x)))
          load()
          setTimeout(() => setUploads((u) => u.filter((x) => x.key !== key)), 4000)
        })
        .catch((e) => setUploads((u) => u.map((x) => (x.key === key ? { ...x, error: e.message } : x))))
    }
  }

  const remove = async (f: FileItem, permanent = false) => {
    if (permanent && !(await confirmDialog(`"${f.name}" 을(를) 영구 삭제할까요? 되돌릴 수 없습니다.`, { danger: true }))) return
    await api.del(`/files/${f.id}${permanent ? '?permanent=1' : ''}`)
    toast.info(permanent ? '영구 삭제했습니다' : '휴지통으로 옮겼습니다')
    load()
  }

  const open = (f: FileItem) => {
    if (f.isDir) go({ path: f.path })
    else setPreview(f)
  }

  const items = data?.items ?? []
  const sideNav = (
    <>
        <Button className="mb-3" icon={<Upload className="w-4 h-4" />} onClick={() => input.current?.click()} disabled={!data?.canWrite || !!view}>
          업로드
        </Button>
        <NavItem active={!view && path.startsWith(myRoot)} icon={<HardDrive className="w-4 h-4" />} onClick={() => go({ path: myRoot })}>
          내 드라이브
        </NavItem>
        <NavItem active={!view && path.startsWith('shared')} icon={<Users className="w-4 h-4" />} onClick={() => go({ path: 'shared' })}>
          팀 드라이브
        </NavItem>
        <NavItem active={view === 'shared-with-me'} icon={<Share2 className="w-4 h-4" />} onClick={() => go({ view: 'shared-with-me' })}>
          공유받은 파일
        </NavItem>
        <NavItem active={view === 'channels' || path.startsWith('channels')} icon={<Hash className="w-4 h-4" />} onClick={() => go({ view: 'channels' })}>
          채널 파일
        </NavItem>
        <NavItem active={view === 'recent'} icon={<Clock className="w-4 h-4" />} onClick={() => go({ view: 'recent' })}>
          최근 파일
        </NavItem>
        <NavItem active={view === 'trash'} icon={<Trash2 className="w-4 h-4" />} onClick={() => go({ view: 'trash' })}>
          휴지통
        </NavItem>
        <div className="flex-1" />
        {usage && (
          <div className="text-xs text-slate-500 border-t border-slate-200 pt-3">
            <div className="flex justify-between mb-1">
              <span>NAS 사용량</span>
              <span>{Math.round(((usage.disk.total - usage.disk.free) / usage.disk.total) * 100)}%</span>
            </div>
            <div className="h-1.5 bg-slate-200 rounded-full overflow-hidden">
              <div className="h-full bg-indigo-500" style={{ width: `${((usage.disk.total - usage.disk.free) / usage.disk.total) * 100}%` }} />
            </div>
            <div className="mt-1">
              {fmtSize(usage.disk.free)} 남음 / {fmtSize(usage.disk.total)}
            </div>
            <div className="mt-1">내 파일 {usage.mine.files}개 · {fmtSize(usage.mine.bytes)}</div>
          </div>
        )}
    </>
  )
  return (
    <div className="flex-1 flex min-h-0">
      {/* 드라이브 메뉴: 컴퓨터는 왼쪽에 고정, 폰은 ☰ 로 여는 서랍 */}
      <aside className="hidden md:flex w-56 shrink-0 border-r border-slate-200 bg-slate-50 p-3 flex-col gap-1 text-sm">{sideNav}</aside>
      <Drawer open={navOpen} onClose={() => setNavOpen(false)}>
        {/* 메뉴를 누르면 서랍을 닫는다 */}
        <div className="flex-1 bg-slate-50 p-3 flex flex-col gap-1 text-sm overflow-y-auto" onClick={(e) => (e.target as HTMLElement).closest('button') && setNavOpen(false)}>
          {sideNav}
        </div>
      </Drawer>
      <input ref={input} type="file" multiple hidden onChange={(e) => (e.target.files && upload(e.target.files), (e.target.value = ''))} />

      <div
        className={cx('flex-1 min-w-0 flex flex-col relative', drag && 'ring-4 ring-inset ring-indigo-300')}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault()
            setDrag(true)
          }
        }}
        onDragLeave={(e) => e.currentTarget === e.target && setDrag(false)}
        onDrop={(e) => {
          e.preventDefault()
          setDrag(false)
          if (e.dataTransfer.files.length) upload(e.dataTransfer.files)
        }}
      >
        <div className="h-14 shrink-0 border-b border-slate-200 px-3 md:px-5 flex items-center gap-2">
          <button className="md:hidden p-1.5 -ml-1 rounded-md text-slate-600 active:bg-slate-100" title="드라이브 메뉴" onClick={() => setNavOpen(true)}>
            <MenuIcon className="w-5 h-5" />
          </button>
          <div className="flex items-center gap-1 text-[15px] min-w-0">
            {view ? (
              <span className="font-semibold">{{ 'shared-with-me': '공유받은 파일', channels: '채널 파일', recent: '최근 파일', trash: '휴지통' }[view]}</span>
            ) : (
              data?.breadcrumbs.map((b, i) => (
                <span key={b.path} className="flex items-center gap-1 min-w-0">
                  {i > 0 && <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />}
                  <button onClick={() => go({ path: b.path })} className={cx('truncate hover:bg-slate-100 rounded px-1.5 py-0.5', i === data.breadcrumbs.length - 1 && 'font-semibold')}>
                    {b.name}
                  </button>
                </span>
              ))
            )}
          </div>
          <div className="flex-1" />
          {data?.canWrite && !view && (
            <Button size="sm" variant="secondary" icon={<FolderPlus className="w-4 h-4" />} onClick={() => setNewFolder(true)} title="새 폴더">
              <span className="hidden sm:inline">새 폴더</span>
            </Button>
          )}
          {data?.canWrite && !view && (
            <Button size="sm" className="md:hidden" icon={<Upload className="w-4 h-4" />} onClick={() => input.current?.click()} title="업로드" />
          )}
          <div className="flex border border-slate-200 rounded-md">
            <button onClick={() => (setMode('grid'), localStorage.setItem('drive:mode', 'grid'))} className={cx('p-1.5', mode === 'grid' && 'bg-slate-100')}>
              <LayoutGrid className="w-4 h-4" />
            </button>
            <button onClick={() => (setMode('list'), localStorage.setItem('drive:mode', 'list'))} className={cx('p-1.5', mode === 'list' && 'bg-slate-100')}>
              <List className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-3 md:p-5">
          {loading && !data ? (
            <Spinner className="mx-auto mt-10" />
          ) : items.length === 0 ? (
            <Empty icon={<HardDrive className="w-12 h-12" />} title={view === 'trash' ? '휴지통이 비어 있습니다' : '파일이 없습니다'}>
              {data?.canWrite && !view && '파일을 이곳에 끌어다 놓거나 업로드 버튼을 누르세요. 영상은 맥미니에서 자동으로 스트리밍용 인코딩되고, 모든 파일은 검색할 수 있게 임베딩됩니다.'}
            </Empty>
          ) : mode === 'grid' ? (
            <div className="grid grid-cols-2 sm:grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-2 md:gap-3">
              {items.map((f) => (
                <div key={f.id} className="group relative border border-slate-200 rounded-xl overflow-hidden hover:shadow-md hover:border-slate-300 bg-white">
                  <button onClick={() => (view === 'channels' ? go({ path: f.path }) : open(f))} className="block w-full">
                    <div className="aspect-[4/3] bg-slate-50 flex items-center justify-center relative">
                      {f.media?.thumb || f.media?.poster ? (
                        <img src={f.kind === 'video' && f.media.poster ? posterUrl(f.id) : thumbUrl(f.id)} className="w-full h-full object-cover" loading="lazy" alt="" />
                      ) : (
                        <FileTypeIcon file={f} className="w-12 h-12" />
                      )}
                      {f.kind === 'video' && f.media?.duration ? <span className="absolute bottom-1.5 right-1.5 text-[11px] bg-black/70 text-white rounded px-1">{fmtDuration(f.media.duration)}</span> : null}
                      {(f.procStatus === 'processing' || f.procStatus === 'pending') && (
                        <span className="absolute top-1.5 left-1.5 text-[10px] bg-white/90 rounded px-1.5 py-0.5 flex items-center gap-1">
                          <Loader2 className="w-3 h-3 animate-spin" /> {f.procProgress ? `인코딩 ${Math.round(f.procProgress * 100)}%` : '처리 중'}
                        </span>
                      )}
                    </div>
                    <div className="px-2.5 py-2 text-left">
                      <div className="text-sm font-medium truncate flex items-center gap-1.5">
                        {!f.isDir && <FileTypeIcon file={f} className="w-3.5 h-3.5 shrink-0" />}
                        {f.name}
                      </div>
                      <div className="text-[11px] text-slate-400 flex items-center gap-1">
                        {f.isDir ? '폴더' : fmtSize(f.size)} · {fmtDate(f.updatedAt)}
                        {f.indexStatus === 'done' && <span title="검색 색인됨"><Sparkles className="w-3 h-3 text-amber-500" /></span>}
                      </div>
                    </div>
                  </button>
                  {view !== 'channels' && (
                    <div className="absolute top-1.5 right-1.5 opacity-0 group-hover:opacity-100 has-data-menu-open:opacity-100">
                      <FileMenu f={f} trash={view === 'trash'} onRename={setRename} onShare={setShare} onMove={setMove} onRemove={remove} onRestore={async () => (await api.post(`/files/${f.id}/restore`), load())} />
                    </div>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-slate-500 border-b border-slate-200">
                  <th className="py-2 font-medium">이름</th>
                  <th className="py-2 font-medium w-32">소유자</th>
                  <th className="py-2 font-medium w-36">수정일</th>
                  <th className="py-2 font-medium w-24 text-right">크기</th>
                  <th className="w-10" />
                </tr>
              </thead>
              <tbody>
                {items.map((f) => (
                  <tr key={f.id} className="border-b border-slate-100 hover:bg-slate-50 group">
                    <td className="py-1.5">
                      <button onClick={() => (view === 'channels' ? go({ path: f.path }) : open(f))} className="flex items-center gap-2.5 text-left">
                        <FileTypeIcon file={f} className="w-5 h-5" />
                        <span className="font-medium">{f.name}</span>
                        {(f.procStatus === 'processing' || f.procStatus === 'pending') && <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-400" />}
                        {f.indexStatus === 'done' && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500" />}
                      </button>
                    </td>
                    <td className="py-1.5 text-slate-500">{f.ownerId && <OwnerName id={f.ownerId} />}</td>
                    <td className="py-1.5 text-slate-500">{f.updatedAt ? fmtDate(f.updatedAt) : ''}</td>
                    <td className="py-1.5 text-slate-500 text-right">{f.isDir ? '—' : fmtSize(f.size)}</td>
                    <td className="py-1.5 text-right">
                      {view !== 'channels' && (
                        <span className="opacity-0 group-hover:opacity-100 has-data-menu-open:opacity-100 inline-block">
                          <FileMenu f={f} trash={view === 'trash'} onRename={setRename} onShare={setShare} onMove={setMove} onRemove={remove} onRestore={async () => (await api.post(`/files/${f.id}/restore`), load())} />
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {uploads.length > 0 && (
          <div className="absolute bottom-4 right-4 w-80 bg-white border border-slate-200 rounded-xl shadow-xl overflow-hidden">
            <div className="px-3 py-2 text-xs font-semibold bg-slate-50 border-b border-slate-200">업로드 {uploads.filter((u) => u.done).length}/{uploads.length}</div>
            <div className="max-h-56 overflow-y-auto">
              {uploads.map((u) => (
                <div key={u.key} className="px-3 py-2 text-sm border-b border-slate-50">
                  <div className="flex justify-between gap-2">
                    <span className="truncate">{u.name}</span>
                    <span className={cx('text-xs shrink-0', u.error ? 'text-rose-500' : 'text-slate-400')}>{u.error ? '실패' : u.done ? '완료' : `${Math.round(u.progress * 100)}%`}</span>
                  </div>
                  <div className="h-1 bg-slate-100 rounded-full mt-1 overflow-hidden">
                    <div className={cx('h-full', u.error ? 'bg-rose-500' : 'bg-indigo-500')} style={{ width: `${u.progress * 100}%` }} />
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <FilePreview file={preview} onClose={() => setPreview(null)} />
      <NewFolderModal open={newFolder} path={data?.path ?? ''} onClose={() => setNewFolder(false)} onDone={load} />
      <RenameModal file={rename} onClose={() => setRename(null)} onDone={load} />
      <ShareModal file={share} onClose={() => setShare(null)} />
      <MoveModal file={move} myRoot={myRoot} onClose={() => setMove(null)} onDone={load} />
    </div>
  )
}

function OwnerName({ id }: { id: string }) {
  const u = useStore((s) => s.users[id])
  return (
    <span className="flex items-center gap-1.5">
      <Avatar user={u} size={18} /> {u?.name}
    </span>
  )
}

function NavItem({ active, icon, children, onClick }: { active: boolean; icon: React.ReactNode; children: React.ReactNode; onClick: () => void }) {
  return (
    <button onClick={onClick} className={cx('flex items-center gap-2.5 px-3 py-1.5 rounded-md text-left', active ? 'bg-indigo-100 text-indigo-800 font-medium' : 'text-slate-700 hover:bg-slate-200/60')}>
      {icon}
      {children}
    </button>
  )
}

function FileMenu({
  f,
  trash,
  onRename,
  onShare,
  onMove,
  onRemove,
  onRestore,
}: {
  f: FileItem
  trash: boolean
  onRename: (f: FileItem) => void
  onShare: (f: FileItem) => void
  onMove: (f: FileItem) => void
  onRemove: (f: FileItem, permanent?: boolean) => void
  onRestore: () => void
}) {
  return (
    <Menu
      trigger={(open) => (
        <button onClick={open} className="p-1 rounded-md bg-white/90 border border-slate-200 text-slate-600 hover:bg-white">
          <MoreVertical className="w-4 h-4" />
        </button>
      )}
    >
      {(close) =>
        trash ? (
          <>
            <MenuItem icon={<RotateCcw className="w-4 h-4" />} onClick={() => (close(), onRestore())}>
              복원
            </MenuItem>
            <MenuItem danger icon={<Trash2 className="w-4 h-4" />} onClick={() => (close(), onRemove(f, true))}>
              영구 삭제
            </MenuItem>
          </>
        ) : (
          <>
            <a
              href={fileUrl(f.id, true)}
              onClick={(e) => {
                downloadClick(f)(e)
                close()
              }}
              className="w-full flex items-center gap-2 px-3 py-1.5 text-sm hover:bg-slate-100 text-slate-700">
              <Download className="w-4 h-4" /> {f.isDir ? 'ZIP으로 다운로드' : '다운로드'}
            </a>
            <MenuItem icon={<Share2 className="w-4 h-4" />} onClick={() => (close(), onShare(f))}>
              공유
            </MenuItem>
            <MenuItem icon={<Pencil className="w-4 h-4" />} onClick={() => (close(), onRename(f))}>
              이름 바꾸기
            </MenuItem>
            <MenuItem icon={<FolderInput className="w-4 h-4" />} onClick={() => (close(), onMove(f))}>
              이동
            </MenuItem>
            {!f.isDir && (
              <MenuItem icon={<Sparkles className="w-4 h-4" />} onClick={() => (close(), api.post(`/files/${f.id}/reprocess`).then(() => toast.info('다시 처리합니다')))}>
                다시 인코딩/색인
              </MenuItem>
            )}
            <MenuItem danger icon={<Trash2 className="w-4 h-4" />} onClick={() => (close(), onRemove(f))}>
              휴지통으로
            </MenuItem>
          </>
        )
      }
    </Menu>
  )
}

function NewFolderModal({ open, path, onClose, onDone }: { open: boolean; path: string; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState('')
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="새 폴더"
      footer={
        <Button
          disabled={!name.trim()}
          onClick={async () => {
            try {
              await api.post('/drive/folder', { path, name })
              setName('')
              onClose()
              onDone()
            } catch (e: any) {
              toast.error(e.message)
            }
          }}
        >
          만들기
        </Button>
      }
    >
      <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="폴더 이름" />
    </Modal>
  )
}

function RenameModal({ file, onClose, onDone }: { file: FileItem | null; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState('')
  useEffect(() => setName(file?.name ?? ''), [file])
  if (!file) return null
  return (
    <Modal
      open
      onClose={onClose}
      title="이름 바꾸기"
      footer={
        <Button
          onClick={async () => {
            try {
              await api.patch(`/files/${file.id}`, { name })
              onClose()
              onDone()
            } catch (e: any) {
              toast.error(e.message)
            }
          }}
        >
          저장
        </Button>
      }
    >
      <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} />
    </Modal>
  )
}

function MoveModal({ file, myRoot, onClose, onDone }: { file: FileItem | null; myRoot: string; onClose: () => void; onDone: () => void }) {
  const [path, setPath] = useState(myRoot)
  const [list, setList] = useState<Listing | null>(null)
  useEffect(() => {
    if (!file) return
    api.get<Listing>(`/drive${qs({ path })}`).then(setList)
  }, [path, file])
  useEffect(() => setPath(file?.parentPath.startsWith('shared') ? 'shared' : myRoot), [file, myRoot])
  if (!file) return null
  return (
    <Modal
      open
      onClose={onClose}
      title={`"${file.name}" 이동`}
      footer={
        <Button
          disabled={!list?.canWrite || path === file.parentPath}
          onClick={async () => {
            try {
              await api.patch(`/files/${file.id}`, { parentPath: path })
              onClose()
              onDone()
            } catch (e: any) {
              toast.error(e.message)
            }
          }}
        >
          여기로 이동
        </Button>
      }
    >
      <div className="flex gap-2 mb-2">
        <Button size="sm" variant="secondary" onClick={() => setPath(myRoot)}>
          내 드라이브
        </Button>
        <Button size="sm" variant="secondary" onClick={() => setPath('shared')}>
          팀 드라이브
        </Button>
      </div>
      <div className="text-xs text-slate-500 mb-2">{list?.breadcrumbs.map((b) => b.name).join(' / ')}</div>
      <div className="border border-slate-200 rounded-md max-h-72 overflow-y-auto divide-y divide-slate-100">
        {list?.breadcrumbs && list.breadcrumbs.length > 1 && (
          <button onClick={() => setPath(list.breadcrumbs[list.breadcrumbs.length - 2].path)} className="w-full text-left px-3 py-2 text-sm hover:bg-slate-50">
            .. 상위 폴더
          </button>
        )}
        {list?.items
          .filter((x) => x.isDir && x.id !== file.id)
          .map((d) => (
            <button key={d.id} onClick={() => setPath(d.path)} className="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-slate-50">
              <FileTypeIcon file={d} className="w-4 h-4" /> {d.name}
            </button>
          ))}
      </div>
    </Modal>
  )
}

function ShareModal({ file, onClose }: { file: FileItem | null; onClose: () => void }) {
  const [info, setInfo] = useState<any>(null)
  const [users, setUsers] = useState<string[]>([])
  const [perm, setPerm] = useState<'read' | 'write'>('read')
  const all = useStore((s) => s.users)
  const reload = () => file && api.get(`/files/${file.id}`).then(setInfo)
  useEffect(() => {
    setInfo(null)
    reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file])
  if (!file) return null
  return (
    <Modal open onClose={onClose} title={`"${file.name}" 공유`}>
      {!info ? (
        <Spinner />
      ) : (
        <div className="space-y-5">
          {file.space === 'user' && (
            <div>
              <Field label="사람에게 공유">
                <UserPicker value={users} onChange={setUsers} />
              </Field>
              <div className="flex gap-2 mt-2">
                <Select value={perm} onChange={(e) => setPerm(e.target.value as any)}>
                  <option value="read">보기 가능</option>
                  <option value="write">편집 가능</option>
                </Select>
                <Button
                  disabled={!users.length}
                  onClick={async () => {
                    for (const u of users) await api.post(`/files/${file.id}/shares`, { targetType: 'user', targetId: u, permission: perm })
                    setUsers([])
                    reload()
                  }}
                >
                  공유
                </Button>
                <Button variant="secondary" onClick={async () => (await api.post(`/files/${file.id}/shares`, { targetType: 'all', permission: 'read' }), reload())}>
                  전 직원에게 공개
                </Button>
              </div>
              {info.shares?.length > 0 && (
                <div className="mt-3 divide-y divide-slate-100 border border-slate-100 rounded-md">
                  {info.shares.map((s: any) => (
                    <div key={s.target_type + s.target_id} className="flex items-center gap-2 px-3 py-2 text-sm">
                      {s.target_type === 'all' ? '전 직원' : all[s.target_id]?.name}
                      <span className="text-xs text-slate-400">{s.permission === 'write' ? '편집' : '보기'}</span>
                      <button
                        className="ml-auto text-xs text-rose-600"
                        onClick={async () => (await api.del(`/files/${file.id}/shares${qs({ targetType: s.target_type, targetId: s.target_id })}`), reload())}
                      >
                        해제
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          {!file.isDir && (
            <div>
              <div className="text-xs font-semibold text-slate-600 mb-1">외부 공유 링크 (로그인 없이 다운로드)</div>
              <div className="space-y-1.5">
                {info.links?.map((l: any) => {
                  const url = `${shareOrigin()}/api/s/${l.token}`
                  return (
                    <div key={l.token} className="flex gap-2 items-center">
                      <Input readOnly value={url} className="text-xs" />
                      <Button size="sm" variant="secondary" onClick={() => (navigator.clipboard.writeText(url), toast.info('복사했습니다'))}>
                        복사
                      </Button>
                      <Button size="sm" variant="ghost" onClick={async () => (await api.del(`/links/${l.token}`), reload())}>
                        삭제
                      </Button>
                    </div>
                  )
                })}
                <Button size="sm" variant="secondary" icon={<Link2 className="w-4 h-4" />} onClick={async () => (await api.post(`/files/${file.id}/link`, { days: 7 }), reload())}>
                  7일짜리 링크 만들기
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </Modal>
  )
}
