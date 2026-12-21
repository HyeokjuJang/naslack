import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FileArchive, Hash, Lock, Play, RefreshCw, Upload, X } from 'lucide-react'
import { api, uploadFile } from '../../lib/api'
import { rt } from '../../lib/ws'
import { cx, fmtDateTime, fmtSize } from '../../lib/format'
import { Badge, Button, Empty, Field, Input, Spinner, Toggle, toast } from '../../components/ui'
import ImportGuide from './slack/ImportGuide'
import ImportProgressView from './slack/ImportProgressView'
import { ImportItem, ImportProgress, ImportStatus, InspectResult, isActive, STATUS_COLOR, STATUS_LABEL } from './slack/types'

/* 관리자 > 슬랙 가져오기: 워크스페이스 내보내기 ZIP 을 올려 사용자/채널/메시지/첨부를 옮긴다 */

type Uploaded = { id: string; name: string; size: number }

function Section({ title, right, children }: { title: string; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="rounded-lg border border-slate-200 bg-white">
      <div className="flex items-center gap-2 px-4 py-3 border-b border-slate-100">
        <h2 className="font-semibold text-sm text-slate-800 flex-1">{title}</h2>
        {right}
      </div>
      <div className="p-4">{children}</div>
    </section>
  )
}

export default function SlackImportTab() {
  // ───────── 기록 / 선택된 가져오기 ─────────
  const [history, setHistory] = useState<ImportItem[] | null>(null)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [detail, setDetail] = useState<ImportItem | null>(null)
  const activeRef = useRef<string | null>(null)
  activeRef.current = activeId
  const historyRef = useRef(history)
  historyRef.current = history
  const detailRef = useRef(detail)
  detailRef.current = detail

  const loadHistory = useCallback(async (pickActive = false) => {
    try {
      const list = await api.get<ImportItem[]>('/admin/imports')
      const slack = list.filter((i) => i.kind === 'slack')
      setHistory(slack)
      if (pickActive && !activeRef.current && slack.length) setActiveId((slack.find((i) => isActive(i.status)) ?? slack[0]).id)
    } catch (e: any) {
      setHistory([])
      toast.error(e.message)
    }
  }, [])

  const loadDetail = useCallback(async (id: string) => {
    try {
      const it = await api.get<ImportItem>(`/admin/imports/${id}`)
      if (activeRef.current === id) setDetail(it)
      setHistory((h) => h?.map((x) => (x.id === id ? { ...it, log: undefined } : x)) ?? h)
    } catch (e: any) {
      toast.error(e.message)
    }
  }, [])

  useEffect(() => {
    void loadHistory(true)
  }, [loadHistory])

  useEffect(() => {
    setDetail(null)
    if (activeId) void loadDetail(activeId)
  }, [activeId, loadDetail])

  // 실시간 진행 상황 (서버 → 관리자)
  useEffect(() => {
    const off = rt.on('import.progress', (d: { id: string; progress: ImportProgress; status: ImportStatus }) => {
      const h = historyRef.current
      if (h && !h.some((x) => x.id === d.id)) void loadHistory()
      else setHistory((list) => list?.map((x) => (x.id === d.id ? { ...x, progress: d.progress, status: d.status } : x)) ?? list)
      if (d.id !== activeRef.current) return
      const cur = detailRef.current
      // 끝났으면 기록(log)/종료 시각을 다시 받아온다
      if (cur && cur.id === d.id && d.status !== cur.status && !isActive(d.status)) void loadDetail(d.id)
      setDetail((c) => (c && c.id === d.id ? { ...c, progress: d.progress, status: d.status } : c))
    })
    return () => {
      off()
    }
  }, [loadDetail, loadHistory])

  // 폴링 (WebSocket 이 끊겨도 진행 상황과 기록이 갱신되도록)
  const detailActive = isActive(detail?.status)
  useEffect(() => {
    if (!activeId || !detailActive) return
    const t = setInterval(() => void loadDetail(activeId), 2500)
    return () => clearInterval(t)
  }, [activeId, detailActive, loadDetail])

  const anyRunning = !!history?.some((i) => isActive(i.status))

  // ───────── 업로드 ─────────
  const [file, setFile] = useState<File | null>(null)
  const [upPct, setUpPct] = useState(0)
  const [uploading, setUploading] = useState(false)
  const [uploaded, setUploaded] = useState<Uploaded | null>(null)
  const [drag, setDrag] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const [inspect, setInspect] = useState<InspectResult | null>(null)
  const [inspecting, setInspecting] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [chFilter, setChFilter] = useState('')

  const [downloadFiles, setDownloadFiles] = useState(true)
  const [importDms, setImportDms] = useState(false)
  const [token, setToken] = useState('')
  const [starting, setStarting] = useState(false)

  const reset = () => {
    abortRef.current?.abort()
    setFile(null)
    setUploaded(null)
    setUploading(false)
    setUpPct(0)
    setInspect(null)
    setSelected(new Set())
    setChFilter('')
    setToken('')
    if (inputRef.current) inputRef.current.value = ''
  }

  const runInspect = async (fileId: string) => {
    setInspecting(true)
    try {
      const r = await api.post<InspectResult>('/admin/import/slack/inspect', { fileId })
      setInspect(r)
      setSelected(new Set(r.channels.map((c) => c.id)))
      setImportDms(r.dms + r.mpims > 0)
    } catch (e: any) {
      toast.error(e.message)
      setInspect(null)
    } finally {
      setInspecting(false)
    }
  }

  const pick = async (f: File | undefined | null) => {
    if (!f) return
    if (!/\.zip$/i.test(f.name)) {
      toast.error('슬랙 내보내기 ZIP 파일을 선택하세요')
      return
    }
    reset()
    setFile(f)
    setUploading(true)
    const ac = new AbortController()
    abortRef.current = ac
    try {
      const res = await uploadFile(f, { kind: 'import' }, setUpPct, ac.signal)
      if (!res?.id) throw new Error('업로드 응답이 올바르지 않습니다')
      setUploaded({ id: res.id, name: res.name, size: res.size })
      setUpPct(1)
      void runInspect(res.id)
    } catch (e: any) {
      if (!ac.signal.aborted) toast.error(e.message ?? '업로드 실패')
      setFile(null)
    } finally {
      setUploading(false)
    }
  }

  const start = async () => {
    if (!uploaded || !inspect) return
    const all = selected.size === inspect.channels.length
    setStarting(true)
    try {
      const it = await api.post<ImportItem>('/admin/import/slack', {
        fileId: uploaded.id,
        options: {
          downloadFiles,
          importDms,
          slackToken: downloadFiles && token.trim() ? token.trim() : undefined,
          channelFilter: all ? undefined : [...selected],
        },
      })
      toast.success('가져오기를 시작했습니다')
      setHistory((h) => [{ ...it, log: undefined }, ...(h ?? []).filter((x) => x.id !== it.id)])
      setActiveId(it.id)
      setDetail(it)
      reset()
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setStarting(false)
    }
  }

  const visibleChannels = useMemo(() => {
    const f = chFilter.trim().toLowerCase()
    return (inspect?.channels ?? []).filter((c) => !f || c.name.toLowerCase().includes(f))
  }, [inspect, chFilter])

  const toggleCh = (id: string) =>
    setSelected((s) => {
      const n = new Set(s)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })

  const canStart = !!uploaded && !!inspect && (selected.size > 0 || importDms) && !anyRunning

  return (
    <div className="max-w-5xl mx-auto p-5 space-y-5">
      <div>
        <h1 className="text-lg font-semibold text-slate-900">슬랙 가져오기</h1>
        <p className="text-sm text-slate-500">슬랙 워크스페이스 내보내기 파일(ZIP)로 사용자, 채널, 메시지, 스레드, 반응, 첨부 파일을 옮깁니다.</p>
      </div>

      <ImportGuide />

      <Section title="새로 가져오기">
        {!file && !uploaded ? (
          <label
            onDragOver={(e) => {
              e.preventDefault()
              setDrag(true)
            }}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => {
              e.preventDefault()
              setDrag(false)
              void pick(e.dataTransfer.files?.[0])
            }}
            className={cx(
              'flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed py-10 cursor-pointer transition-colors',
              drag ? 'border-indigo-400 bg-indigo-50' : 'border-slate-300 hover:border-indigo-300 hover:bg-slate-50',
            )}
          >
            <Upload className="w-7 h-7 text-slate-400" />
            <div className="text-sm text-slate-700">
              슬랙 내보내기 <b>ZIP 파일</b>을 끌어다 놓거나 <span className="text-indigo-600 font-medium">클릭해서 선택</span>하세요
            </div>
            <div className="text-xs text-slate-400">큰 파일은 나눠서 올리며, 중간에 끊겨도 이어서 올립니다.</div>
            <input ref={inputRef} type="file" accept=".zip,application/zip" className="hidden" onChange={(e) => void pick(e.target.files?.[0])} />
          </label>
        ) : (
          <div className="space-y-4">
            <div className="flex items-center gap-3 rounded-md border border-slate-200 px-3 py-2.5">
              <FileArchive className="w-5 h-5 text-slate-400 shrink-0" />
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium text-slate-800 truncate">{uploaded?.name ?? file?.name}</div>
                <div className="flex items-center gap-2 mt-1">
                  <div className="h-1.5 flex-1 rounded-full bg-slate-100 overflow-hidden">
                    <div className={cx('h-full transition-[width]', uploaded ? 'bg-emerald-500' : 'bg-indigo-500')} style={{ width: `${Math.round(upPct * 100)}%` }} />
                  </div>
                  <span className="text-xs text-slate-500 tabular-nums w-28 text-right">
                    {uploaded ? `업로드 완료 · ${fmtSize(uploaded.size)}` : `${Math.round(upPct * 100)}% · ${fmtSize(file?.size ?? 0)}`}
                  </span>
                </div>
              </div>
              <button title={uploading ? '업로드 취소' : '다른 파일 선택'} onClick={reset} className="p-1.5 rounded hover:bg-slate-100 text-slate-500">
                <X className="w-4 h-4" />
              </button>
            </div>

            {inspecting && (
              <div className="flex items-center gap-2 text-sm text-slate-500">
                <Spinner className="w-4 h-4" /> ZIP 내용을 확인하는 중…
              </div>
            )}

            {inspect && (
              <>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-sm">
                  <div className="rounded-md bg-slate-50 px-3 py-2">
                    <div className="text-[11px] text-slate-500">사용자</div>
                    <div className="font-semibold">{inspect.users.total.toLocaleString()}명</div>
                    <div className="text-[11px] text-slate-400">
                      이메일 {inspect.users.withEmail} · 탈퇴 {inspect.users.deleted} · 봇 {inspect.users.bots}
                      {inspect.users.existing ? ` · 기존 계정 ${inspect.users.existing}` : ''}
                    </div>
                  </div>
                  <div className="rounded-md bg-slate-50 px-3 py-2">
                    <div className="text-[11px] text-slate-500">공개 채널</div>
                    <div className="font-semibold">{inspect.channels.filter((c) => c.kind === 'public').length}개</div>
                  </div>
                  <div className="rounded-md bg-slate-50 px-3 py-2">
                    <div className="text-[11px] text-slate-500">비공개 채널</div>
                    <div className="font-semibold">{inspect.channels.filter((c) => c.kind === 'private').length}개</div>
                  </div>
                  <div className="rounded-md bg-slate-50 px-3 py-2">
                    <div className="text-[11px] text-slate-500">DM / 그룹 DM</div>
                    <div className="font-semibold">
                      {inspect.dms}개 / {inspect.mpims}개
                    </div>
                  </div>
                </div>
                {inspect.channels.length > 0 && inspect.channels.every((c) => c.kind === 'public') && inspect.dms + inspect.mpims === 0 && (
                  <div className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-md px-3 py-2">
                    이 내보내기에는 공개 채널만 들어 있습니다. 비공개 채널과 DM은 슬랙의 전체 내보내기 승인이 필요합니다.
                  </div>
                )}

                <div>
                  <div className="flex items-center gap-2 mb-2">
                    <span className="text-xs font-semibold text-slate-600 flex-1">
                      가져올 채널 ({selected.size}/{inspect.channels.length})
                    </span>
                    <Input value={chFilter} onChange={(e) => setChFilter(e.target.value)} placeholder="채널 검색" className="!w-44 !py-1 text-xs" />
                    <Button size="sm" variant="ghost" onClick={() => setSelected(new Set(inspect.channels.map((c) => c.id)))}>
                      전체 선택
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
                      선택 해제
                    </Button>
                  </div>
                  <div className="max-h-72 overflow-y-auto rounded-md border border-slate-200 divide-y divide-slate-100">
                    {visibleChannels.length === 0 && <div className="text-sm text-slate-400 px-3 py-4 text-center">채널이 없습니다</div>}
                    {visibleChannels.map((c) => (
                      <label key={c.id} className="flex items-center gap-2.5 px-3 py-2 hover:bg-slate-50 cursor-pointer">
                        <input type="checkbox" checked={selected.has(c.id)} onChange={() => toggleCh(c.id)} className="accent-indigo-600" />
                        {c.kind === 'private' ? <Lock className="w-3.5 h-3.5 text-slate-400" /> : <Hash className="w-3.5 h-3.5 text-slate-400" />}
                        <span className="text-sm text-slate-800">{c.name}</span>
                        {c.archived && <Badge>보관됨</Badge>}
                        {c.existing && <Badge color="sky">가져온 적 있음</Badge>}
                        <span className="text-xs text-slate-400 truncate flex-1">{c.topic}</span>
                        <span className="text-xs text-slate-400 whitespace-nowrap">
                          멤버 {c.members} · {c.days}일치
                        </span>
                      </label>
                    ))}
                  </div>
                </div>

                <div className="grid sm:grid-cols-2 gap-4">
                  <div className="space-y-3">
                    <Toggle checked={downloadFiles} onChange={setDownloadFiles} label="첨부 파일도 내려받기" />
                    <Toggle
                      checked={importDms}
                      onChange={setImportDms}
                      disabled={inspect.dms + inspect.mpims === 0}
                      label={`DM 포함 (${inspect.dms + inspect.mpims}개${inspect.dmDays ? `, ${inspect.dmDays}일치` : ''})`}
                    />
                    <p className="text-xs text-slate-400">DM은 참여자 본인만 볼 수 있는 대화로 옮겨집니다.</p>
                  </div>
                  {downloadFiles && (
                    <Field label="슬랙 토큰 (선택)" hint="다운로드 링크에 ?t= 토큰이 없을 때만 필요합니다 (files:read 권한). 토큰은 슬랙 주소로만 보내고, 작업이 끝나면 지웁니다.">
                      <Input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} placeholder="xoxb-… 또는 xoxp-…" />
                    </Field>
                  )}
                </div>

                <div className="flex items-center justify-end gap-2 pt-1">
                  {anyRunning && <span className="text-xs text-amber-600">다른 가져오기가 진행 중입니다.</span>}
                  <Button variant="secondary" onClick={reset}>
                    취소
                  </Button>
                  <Button icon={<Play className="w-4 h-4" />} loading={starting} disabled={!canStart} onClick={start}>
                    가져오기 시작
                  </Button>
                </div>
              </>
            )}
          </div>
        )}
      </Section>

      {activeId && (
        <Section title="진행 상황">
          {detail ? <ImportProgressView item={detail} onChange={(it) => (setDetail(it), setHistory((h) => h?.map((x) => (x.id === it.id ? { ...it, log: undefined } : x)) ?? h))} /> : <Spinner />}
        </Section>
      )}

      <Section
        title="가져오기 기록"
        right={
          <Button size="sm" variant="ghost" icon={<RefreshCw className="w-3.5 h-3.5" />} onClick={() => void loadHistory()}>
            새로고침
          </Button>
        }
      >
        {!history ? (
          <Spinner />
        ) : history.length === 0 ? (
          <Empty icon={<FileArchive className="w-8 h-8" />} title="아직 가져온 기록이 없습니다">
            슬랙 내보내기 ZIP을 올려 시작하세요.
          </Empty>
        ) : (
          <div className="overflow-x-auto -mx-4">
            <table className="w-full text-sm">
              <thead className="text-xs text-slate-500">
                <tr>
                  <th className="text-left font-medium px-4 py-1.5">시작</th>
                  <th className="text-left font-medium px-2 py-1.5">파일</th>
                  <th className="text-left font-medium px-2 py-1.5">상태</th>
                  <th className="text-right font-medium px-2 py-1.5">사용자</th>
                  <th className="text-right font-medium px-2 py-1.5">채널</th>
                  <th className="text-right font-medium px-2 py-1.5">메시지</th>
                  <th className="text-right font-medium px-4 py-1.5">첨부</th>
                </tr>
              </thead>
              <tbody>
                {history.map((it) => {
                  const p = it.progress
                  return (
                    <tr
                      key={it.id}
                      onClick={() => setActiveId(it.id)}
                      className={cx('border-t border-slate-100 cursor-pointer', it.id === activeId ? 'bg-indigo-50/60' : 'hover:bg-slate-50')}
                    >
                      <td className="px-4 py-2 whitespace-nowrap text-slate-600">{fmtDateTime(it.createdAt)}</td>
                      <td className="px-2 py-2 max-w-56 truncate">{it.fileName ?? '-'}</td>
                      <td className="px-2 py-2">
                        <Badge color={STATUS_COLOR[it.status]}>{STATUS_LABEL[it.status]}</Badge>
                      </td>
                      <td className="px-2 py-2 text-right tabular-nums">{p ? p.users.toLocaleString() : '-'}</td>
                      <td className="px-2 py-2 text-right tabular-nums">{p ? `${p.channels.done}/${p.channels.total}` : '-'}</td>
                      <td className="px-2 py-2 text-right tabular-nums">{p ? p.messages.imported.toLocaleString() : '-'}</td>
                      <td className="px-4 py-2 text-right tabular-nums">
                        {p ? p.files.done.toLocaleString() : '-'}
                        {p?.files.failed ? <span className="text-rose-500"> (실패 {p.files.failed})</span> : null}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </div>
  )
}
