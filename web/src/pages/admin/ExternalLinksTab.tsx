import { useState } from 'react'
import { Copy, Trash2 } from 'lucide-react'
import { api } from '../../lib/api'
import { fmtDate, fromNow } from '../../lib/format'
import type { MeetingLink } from '../../lib/types'
import { Badge, Empty, Spinner, Tabs, toast, useAsync, confirmDialog } from '../../components/ui'
import { copyText } from '../../components/GuestLinks'
import { AdminApiKeys } from '../../components/ApiKeys'

interface FileLink {
  token: string
  url: string
  fileId: string
  fileName: string | null
  filePath: string | null
  creatorName: string | null
  createdAt: number
  expiresAt: number | null
  downloads: number
  lastAccessAt: number | null
  active: boolean
}

/** 회사 밖으로 나가는 링크 전체: 회의 외부 참가 링크 + 파일 공개 링크 */
export default function ExternalLinksTab() {
  const r = useAsync(() => api.get<{ meetingLinks: (MeetingLink & { url: string })[]; fileLinks: FileLink[]; guestLinksEnabled: boolean }>('/admin/external-links'), [])
  const [tab, setTab] = useState<'meeting' | 'file' | 'keys'>('meeting')
  const [onlyActive, setOnlyActive] = useState(true)
  if (!r.data) return r.error ? <Empty title={r.error.message} /> : <Spinner className="m-8" />
  const { meetingLinks, fileLinks, guestLinksEnabled } = r.data
  const ml = meetingLinks.filter((l) => !onlyActive || l.active)
  const fl = fileLinks.filter((l) => !onlyActive || l.active)

  const cut = async (kind: 'meeting' | 'file', token: string) => {
    const msg = kind === 'meeting' ? '이 회의 링크를 끊을까요? 이 링크로 들어와 있는 외부인도 회의에서 나가게 됩니다.' : '이 파일 공개 링크를 끊을까요?'
    if (!(await confirmDialog(msg, { danger: true }))) return
    try {
      await api.del(`/admin/external-links/${kind}/${token}`)
      toast.success('링크를 끊었습니다')
      r.reload()
    } catch (e: any) {
      toast.error(e.message)
    }
  }

  return (
    <div className="p-6 max-w-5xl space-y-4">
      <div>
        <div className="text-lg font-semibold">외부 링크</div>
        <div className="text-sm text-slate-500">로그인 없이 열리는 링크와 API 키 전체입니다. 끊으면 바로 막힙니다. 만들기·끊기·외부인 입장·API 로 지운 파일은 감사 로그에 남습니다.</div>
        {!guestLinksEnabled && <div className="text-sm text-amber-700 mt-1">회의 외부 참가 링크는 꺼져 있습니다 (설정 → 미디어 · 회의). 아래 회의 링크는 지금 열리지 않습니다.</div>}
      </div>
      <div className="flex items-center gap-4">
        <Tabs
          value={tab}
          onChange={setTab}
          items={[
            { value: 'meeting', label: `회의 외부 참가 ${meetingLinks.filter((l) => l.active).length}` },
            { value: 'file', label: `파일 공개 링크 ${fileLinks.filter((l) => l.active).length}` },
            { value: 'keys', label: 'API 키' },
          ]}
        />
        <label className="text-sm text-slate-600 flex items-center gap-1.5">
          <input type="checkbox" checked={onlyActive} onChange={(e) => setOnlyActive(e.target.checked)} /> 살아 있는 링크만
        </label>
      </div>

      {tab === 'meeting' &&
        (ml.length ? (
          <table className="w-full text-sm">
            <thead className="text-xs text-slate-500 text-left">
              <tr>
                <th className="py-2 font-medium">회의</th>
                <th className="font-medium">만든 사람</th>
                <th className="font-medium">입장</th>
                <th className="font-medium">사용</th>
                <th className="font-medium">만료</th>
                <th />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {ml.map((l) => (
                <tr key={l.token} className={l.active ? '' : 'text-slate-400'}>
                  <td className="py-2">
                    <a href={`/meetings/${l.meetingId}`} className="hover:underline">
                      {l.meetingTitle ?? '(삭제된 회의)'}
                    </a>
                  </td>
                  <td>{l.creatorName ?? '-'}</td>
                  <td>{l.requireApproval ? '승인 후' : <Badge color="amber">바로 입장</Badge>}</td>
                  <td>
                    {l.uses}명{l.lastUsedAt && <span className="text-xs text-slate-400"> · {fromNow(l.lastUsedAt)}</span>}
                  </td>
                  <td>{l.revokedAt ? '끊음' : l.expiresAt ? fmtDate(l.expiresAt) : '없음'}</td>
                  <td className="text-right whitespace-nowrap">
                    {l.active && (
                      <>
                        <button className="p-1 rounded hover:bg-slate-100" title="주소 복사" onClick={() => copyText(l.url)}>
                          <Copy className="w-4 h-4 text-slate-500" />
                        </button>
                        <button className="p-1 rounded hover:bg-rose-50" title="끊기" onClick={() => cut('meeting', l.token)}>
                          <Trash2 className="w-4 h-4 text-rose-500" />
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <Empty title="회의 외부 참가 링크가 없습니다" />
        ))}

      {tab === 'keys' && <AdminApiKeys onlyActive={onlyActive} />}

      {tab === 'file' &&
        (fl.length ? (
          <table className="w-full text-sm">
            <thead className="text-xs text-slate-500 text-left">
              <tr>
                <th className="py-2 font-medium">파일</th>
                <th className="font-medium">만든 사람</th>
                <th className="font-medium">다운로드</th>
                <th className="font-medium">만료</th>
                <th />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {fl.map((l) => (
                <tr key={l.token} className={l.active ? '' : 'text-slate-400'}>
                  <td className="py-2 max-w-xs">
                    <div className="truncate">{l.fileName ?? '(삭제된 파일)'}</div>
                    {l.filePath && <div className="text-xs text-slate-400 truncate">{l.filePath}</div>}
                  </td>
                  <td>{l.creatorName ?? '-'}</td>
                  <td>
                    {l.downloads}회{l.lastAccessAt && <span className="text-xs text-slate-400"> · {fromNow(l.lastAccessAt)}</span>}
                  </td>
                  <td>{l.expiresAt ? fmtDate(l.expiresAt) : <Badge color="amber">만료 없음</Badge>}</td>
                  <td className="text-right whitespace-nowrap">
                    {l.active && (
                      <button className="p-1 rounded hover:bg-slate-100" title="주소 복사" onClick={() => copyText(l.url)}>
                        <Copy className="w-4 h-4 text-slate-500" />
                      </button>
                    )}
                    <button className="p-1 rounded hover:bg-rose-50" title="끊기" onClick={() => cut('file', l.token)}>
                      <Trash2 className="w-4 h-4 text-rose-500" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <Empty title="파일 공개 링크가 없습니다" />
        ))}
    </div>
  )
}
