import { useState } from 'react'
import { Copy, KeyRound, Plus, TriangleAlert, Trash2 } from 'lucide-react'
import { api } from '../lib/api'
import { cx, fmtDate, fmtSize, fromNow } from '../lib/format'
import { Badge, Button, Empty, Field, Input, Modal, Select, Spinner, toast, useAsync, confirmDialog } from './ui'
import { copyText, isLanOnly } from './GuestLinks'

export interface ApiKey {
  id: string
  name: string
  userId: string
  ownerName: string | null
  ownerHandle: string | null
  permission: 'read' | 'write'
  buckets: string[] | null
  createdAt: number
  expiresAt: number | null
  revokedAt: number | null
  lastUsedAt: number | null
  lastIp: string | null
  requests: number
  bytesIn: number
  bytesOut: number
  active: boolean
}

interface KeysResponse {
  enabled: boolean
  allowed: boolean
  endpoint: { url: string; lanOnly: boolean } | null
  region: string
  buckets: { name: string; label: string; kind: 'user' | 'shared' | 'channel' }[]
  keys: ApiKey[]
}

const DAYS = [
  { v: 30, label: '30일' },
  { v: 90, label: '90일' },
  { v: 365, label: '1년' },
  { v: 0, label: '만료 없음' },
]

export function scopeLabel(k: Pick<ApiKey, 'buckets'>) {
  return k.buckets ? k.buckets.join(', ') : '접근 가능한 모든 드라이브'
}

/** 내 S3 API 키 관리 (프로필 → API 키) */
export function ApiKeysModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Modal open={open} onClose={onClose} title="API 키 (S3 호환)" width="max-w-2xl">
      {open && <ApiKeysPanel />}
    </Modal>
  )
}

function ApiKeysPanel() {
  const r = useAsync(() => api.get<KeysResponse>('/keys'), [])
  const [creating, setCreating] = useState(false)
  const [created, setCreated] = useState<{ key: ApiKey; secret: string } | null>(null)
  const [showOld, setShowOld] = useState(false)

  if (!r.data) return r.error ? <div className="text-sm text-rose-600">{r.error.message}</div> : <Spinner className="m-6" />
  const d = r.data
  const active = d.keys.filter((k) => k.active)
  const old = d.keys.filter((k) => !k.active)

  const revoke = async (k: ApiKey) => {
    if (!(await confirmDialog(`'${k.name}' 키를 끊을까요? 이 키를 쓰는 프로그램은 바로 접속할 수 없게 됩니다.`, { danger: true }))) return
    try {
      await api.del(`/keys/${k.id}`)
      toast.success('키를 끊었습니다')
      r.reload()
    } catch (e: any) {
      toast.error(e.message)
    }
  }

  if (created) return <CreatedKey created={created} endpoint={d.endpoint} region={d.region} onDone={() => setCreated(null)} />
  if (creating)
    return (
      <CreateKeyForm
        buckets={d.buckets}
        onCancel={() => setCreating(false)}
        onCreated={(c) => {
          setCreating(false)
          setCreated(c)
          r.reload()
        }}
      />
    )

  return (
    <div className="space-y-4 text-slate-800">
      <div className="text-sm text-slate-600">
        aws CLI, rclone, Cyberduck, S3 SDK(boto3 등) 같은 S3 도구로 NASlack 드라이브에 파일을 올리고 받을 수 있습니다. 키는 내 권한을 넘지 못하며, 지운 파일은 휴지통으로 갑니다.
      </div>
      {!d.enabled && <div className="text-sm text-amber-700">관리자가 S3 API 를 꺼 두었습니다 (관리 → 설정).</div>}
      {d.enabled && !d.allowed && <div className="text-sm text-amber-700">이 계정은 API 키를 만들 수 없습니다.</div>}
      {d.endpoint && (
        <div className="text-sm">
          접속 주소 <code className="bg-slate-100 rounded px-1.5 py-0.5 select-all">{d.endpoint.url}</code>
          {d.endpoint.lanOnly && isLanOnly(d.endpoint.url) && <span className="text-xs text-amber-700 ml-2">사내망에서만 열립니다</span>}
        </div>
      )}
      <div className="text-xs text-slate-500">
        버킷 이름: {d.buckets.map((b) => `${b.name} (${b.label})`).join(' · ')}
      </div>
      {active.length ? (
        <div className="space-y-2">
          {active.map((k) => (
            <KeyRow key={k.id} k={k} onRevoke={() => revoke(k)} />
          ))}
        </div>
      ) : (
        <Empty icon={<KeyRound className="w-8 h-8" />} title="API 키가 없습니다" />
      )}
      {old.length > 0 && (
        <button className="text-xs text-slate-500 hover:text-slate-700" onClick={() => setShowOld((v) => !v)}>
          끊기거나 만료된 키 {old.length}개 {showOld ? '숨기기' : '보기'}
        </button>
      )}
      {showOld && old.map((k) => <KeyRow key={k.id} k={k} />)}
      <div className="flex justify-end">
        <Button icon={<Plus className="w-4 h-4" />} disabled={!d.enabled || !d.allowed} onClick={() => setCreating(true)}>
          새 API 키
        </Button>
      </div>
    </div>
  )
}

function KeyRow({ k, onRevoke }: { k: ApiKey; onRevoke?: () => void }) {
  return (
    <div className={cx('border rounded-lg p-2.5', k.active ? 'border-slate-200' : 'border-slate-100 text-slate-400')}>
      <div className="flex items-center gap-2">
        <KeyRound className="w-4 h-4 text-slate-400 shrink-0" />
        <span className="font-medium text-sm truncate">{k.name}</span>
        <Badge color={k.permission === 'write' ? 'amber' : 'slate'}>{k.permission === 'write' ? '읽기·쓰기' : '읽기 전용'}</Badge>
        {!k.active && <Badge color="rose">{k.revokedAt ? '끊김' : '만료'}</Badge>}
        <div className="flex-1" />
        {onRevoke && (
          <button className="p-1 rounded hover:bg-rose-50" title="키 끊기" onClick={onRevoke}>
            <Trash2 className="w-4 h-4 text-rose-500" />
          </button>
        )}
      </div>
      <div className="text-xs text-slate-500 mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
        <span className="font-mono select-all">{k.id}</span>
        <span>{scopeLabel(k)}</span>
        <span>{k.expiresAt ? `${fmtDate(k.expiresAt)}까지` : '만료 없음'}</span>
        <span>{k.lastUsedAt ? `최근 사용 ${fromNow(k.lastUsedAt)}${k.lastIp ? ` (${k.lastIp})` : ''}` : '아직 안 씀'}</span>
        {k.requests > 0 && (
          <span>
            요청 {k.requests.toLocaleString()}회 · 올림 {fmtSize(k.bytesIn)} · 받음 {fmtSize(k.bytesOut)}
          </span>
        )}
      </div>
    </div>
  )
}

function CreateKeyForm({
  buckets,
  onCancel,
  onCreated,
}: {
  buckets: KeysResponse['buckets']
  onCancel: () => void
  onCreated: (c: { key: ApiKey; secret: string }) => void
}) {
  const [name, setName] = useState('')
  const [permission, setPermission] = useState<'read' | 'write'>('read')
  const [all, setAll] = useState(true)
  const [picked, setPicked] = useState<string[]>(['me'])
  const [days, setDays] = useState(90)
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    setBusy(true)
    try {
      const c = await api.post<{ key: ApiKey; secret: string }>('/keys', { name: name.trim(), permission, buckets: all ? null : picked, days: days || null })
      onCreated(c)
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="space-y-4 text-slate-800">
      <Field label="이름" hint="어디에 쓰는 키인지 (예: 편집실 백업, 노트북 rclone)">
        <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
      </Field>
      <Field label="권한">
        <div className="flex gap-2">
          {(
            [
              ['read', '읽기 전용', '목록 보기와 받기만'],
              ['write', '읽기·쓰기', '올리기·덮어쓰기·지우기(휴지통)까지'],
            ] as const
          ).map(([v, t, sub]) => (
            <label key={v} className={cx('flex-1 border rounded-lg px-3 py-2 cursor-pointer', permission === v ? 'border-indigo-500 bg-indigo-50/60' : 'border-slate-200')}>
              <input type="radio" className="mr-2" checked={permission === v} onChange={() => setPermission(v)} />
              <span className="text-sm font-medium">{t}</span>
              <div className="text-xs text-slate-500 ml-5">{sub}</div>
            </label>
          ))}
        </div>
      </Field>
      <Field label="쓸 수 있는 드라이브">
        <label className="flex items-center gap-2 text-sm">
          <input type="radio" checked={all} onChange={() => setAll(true)} /> 내가 접근할 수 있는 모든 드라이브
        </label>
        <label className="flex items-center gap-2 text-sm mt-1">
          <input type="radio" checked={!all} onChange={() => setAll(false)} /> 고른 드라이브만
        </label>
        {!all && (
          <div className="mt-2 ml-6 flex flex-wrap gap-x-4 gap-y-1">
            {buckets.map((b) => (
              <label key={b.name} className="flex items-center gap-1.5 text-sm">
                <input type="checkbox" checked={picked.includes(b.name)} onChange={() => setPicked((p) => (p.includes(b.name) ? p.filter((x) => x !== b.name) : [...p, b.name]))} />
                {b.label} <span className="text-xs text-slate-400 font-mono">{b.name}</span>
              </label>
            ))}
          </div>
        )}
      </Field>
      <Field label="유효 기간">
        <Select value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {DAYS.map((d) => (
            <option key={d.v} value={d.v}>
              {d.label}
            </option>
          ))}
        </Select>
      </Field>
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onCancel}>
          취소
        </Button>
        <Button loading={busy} disabled={!name.trim() || (!all && !picked.length)} onClick={submit}>
          키 만들기
        </Button>
      </div>
    </div>
  )
}

function Snippet({ title, text }: { title: string; text: string }) {
  return (
    <div>
      <div className="flex items-center justify-between text-xs font-semibold text-slate-600 mb-1">
        {title}
        <button className="flex items-center gap-1 font-normal text-slate-500 hover:text-slate-800" onClick={() => copyText(text)}>
          <Copy className="w-3.5 h-3.5" /> 복사
        </button>
      </div>
      <pre className="bg-slate-900 text-slate-100 text-xs rounded-lg p-3 overflow-x-auto whitespace-pre select-all">{text}</pre>
    </div>
  )
}

function CreatedKey({ created, endpoint, region, onDone }: { created: { key: ApiKey; secret: string }; endpoint: KeysResponse['endpoint']; region: string; onDone: () => void }) {
  const { key, secret } = created
  const url = endpoint?.url ?? 'http://<NAS 주소>:9000'
  const bucket = key.buckets?.[0] ?? 'me'
  return (
    <div className="space-y-4 text-slate-800">
      <div className="text-sm bg-amber-50 border border-amber-200 text-amber-800 rounded-lg p-3 flex gap-2">
        <TriangleAlert className="w-4 h-4 shrink-0 mt-0.5" />
        <div>
          <b>Secret Key 는 지금 한 번만 보여 줍니다.</b> 창을 닫기 전에 안전한 곳(비밀번호 관리자 등)에 저장하세요. 잃어버리면 키를 끊고 새로 만드세요.
        </div>
      </div>
      <div className="grid gap-2 text-sm">
        <CopyField label="접속 주소 (Endpoint)" value={url} />
        <CopyField label="Access Key ID" value={key.id} />
        <CopyField label="Secret Access Key" value={secret} />
        <CopyField label="리전 (Region)" value={region} />
      </div>
      <Snippet
        title="aws CLI"
        text={`aws configure set aws_access_key_id ${key.id} --profile naslack\naws configure set aws_secret_access_key ${secret} --profile naslack\naws configure set region ${region} --profile naslack\n\naws s3 ls s3://${bucket}/ --endpoint-url ${url} --profile naslack\naws s3 cp 파일.pdf s3://${bucket}/문서/ --endpoint-url ${url} --profile naslack`}
      />
      <Snippet
        title="rclone (~/.config/rclone/rclone.conf)"
        text={`[naslack]\ntype = s3\nprovider = Other\naccess_key_id = ${key.id}\nsecret_access_key = ${secret}\nendpoint = ${url}\nregion = ${region}\n\n# rclone ls naslack:${bucket}\n# rclone sync ./폴더 naslack:${bucket}/폴더`}
      />
      <Snippet
        title="Python (boto3)"
        text={`import boto3\ns3 = boto3.client('s3', endpoint_url='${url}', region_name='${region}',\n                  aws_access_key_id='${key.id}', aws_secret_access_key='${secret}')\ns3.upload_file('report.pdf', '${bucket}', '문서/report.pdf')`}
      />
      <div className="flex justify-end">
        <Button onClick={onDone}>저장했습니다</Button>
      </div>
    </div>
  )
}

function CopyField({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center gap-2">
      <span className="w-40 shrink-0 text-xs text-slate-500">{label}</span>
      <code className="flex-1 min-w-0 truncate bg-slate-100 rounded px-2 py-1 text-xs select-all">{value}</code>
      <button className="p-1 rounded hover:bg-slate-100" title="복사" onClick={() => copyText(value)}>
        <Copy className="w-4 h-4 text-slate-500" />
      </button>
    </div>
  )
}

/** 관리자: 전체 API 키 (관리 → 외부 링크 → API 키) */
export function AdminApiKeys({ onlyActive }: { onlyActive: boolean }) {
  const r = useAsync(() => api.get<{ enabled: boolean; endpoint: KeysResponse['endpoint']; keys: ApiKey[] }>('/admin/api-keys'), [])
  if (!r.data) return r.error ? <Empty title={r.error.message} /> : <Spinner className="m-8" />
  const keys = r.data.keys.filter((k) => !onlyActive || k.active)
  const cut = async (k: ApiKey) => {
    if (!(await confirmDialog(`${k.ownerName ?? ''} 님의 '${k.name}' 키를 끊을까요? 이 키를 쓰는 프로그램은 바로 접속할 수 없게 됩니다.`, { danger: true }))) return
    try {
      await api.del(`/admin/api-keys/${k.id}`)
      toast.success('키를 끊었습니다')
      r.reload()
    } catch (e: any) {
      toast.error(e.message)
    }
  }
  return (
    <div className="space-y-2">
      <div className="text-sm text-slate-500">
        {r.data.enabled ? (
          <>
            S3 호환 API 주소 <code className="bg-slate-100 rounded px-1.5">{r.data.endpoint?.url ?? '(꺼짐: S3_PORT=0)'}</code>. 키는 각자 프로필 → API 키에서 만듭니다.
          </>
        ) : (
          <span className="text-amber-700">S3 API 가 꺼져 있습니다 (설정 → S3 호환 API). 아래 키는 지금 쓸 수 없습니다.</span>
        )}
      </div>
      {keys.length ? (
        <table className="w-full text-sm">
          <thead className="text-xs text-slate-500 text-left">
            <tr>
              <th className="py-2 font-medium">키</th>
              <th className="font-medium">만든 사람</th>
              <th className="font-medium">권한 · 범위</th>
              <th className="font-medium">사용</th>
              <th className="font-medium">만료</th>
              <th />
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {keys.map((k) => (
              <tr key={k.id} className={k.active ? '' : 'text-slate-400'}>
                <td className="py-2">
                  <div>{k.name}</div>
                  <div className="text-xs text-slate-400 font-mono">{k.id}</div>
                </td>
                <td>{k.ownerName ?? '-'}</td>
                <td>
                  <div>{k.permission === 'write' ? '읽기·쓰기' : '읽기 전용'}</div>
                  <div className="text-xs text-slate-400">{scopeLabel(k)}</div>
                </td>
                <td className="text-xs">
                  {k.lastUsedAt ? (
                    <>
                      <div>
                        {fromNow(k.lastUsedAt)}
                        {k.lastIp ? ` · ${k.lastIp}` : ''}
                      </div>
                      <div className="text-slate-400">
                        {k.requests.toLocaleString()}회 · ↑{fmtSize(k.bytesIn)} ↓{fmtSize(k.bytesOut)}
                      </div>
                    </>
                  ) : (
                    '안 씀'
                  )}
                </td>
                <td>{k.revokedAt ? '끊음' : k.expiresAt ? fmtDate(k.expiresAt) : <Badge color="amber">만료 없음</Badge>}</td>
                <td className="text-right">
                  {k.active && (
                    <button className="p-1 rounded hover:bg-rose-50" title="끊기" onClick={() => cut(k)}>
                      <Trash2 className="w-4 h-4 text-rose-500" />
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <Empty title="API 키가 없습니다" />
      )}
    </div>
  )
}
