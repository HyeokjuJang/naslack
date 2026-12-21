import { useEffect, useState } from 'react'
import { CheckCircle2, Copy, ExternalLink, Globe, RefreshCw, TriangleAlert, Wifi } from 'lucide-react'
import { api } from '../../lib/api'
import { cx } from '../../lib/format'
import { Button, Input, Select, Spinner, toast, useAsync } from '../../components/ui'
import { copyText } from '../../components/GuestLinks'

type Brand = 'iptime' | 'kt' | 'lgu' | 'sk' | 'asus' | 'tplink' | 'other'

type Mode = 'local' | 'router' | 'tunnel' | 'tailscale'

interface NetInfo {
  mode: '' | Mode
  tailscale: { ip: string | null; dnsName: string | null }
  cloudflared: { installed: boolean; running: boolean }
  iface: { name: string | null; kind: 'ethernet' | 'wifi' | 'other'; ip: string; mac: string | null }
  gateway: { ip: string | null; mac: string | null; brand: Brand }
  hops: string[]
  selfPublic: boolean
  doubleNat: boolean
  firewall: boolean | null
  smbOn: boolean | null
  https: boolean
  ports: { web: number; http: number; rtc: number; rtcLan: number | null; rtcTailscale: number | null; s3: number | null }
  publicIpSetting: string
  meetingPublicIp: string | null
}

/**
 * 공유기 제조사별 메뉴 위치. confirmed=false 는 모델·펌웨어마다 달라 일반적인 위치만 안내한다.
 * (출처: 제조사·통신사 안내와 사용자 가이드. README 참고)
 */
const BRANDS: Record<Brand, { name: string; admin: string; reserve: string; forward: string; note?: string; noReserve?: boolean; confirmed: boolean }> = {
  iptime: {
    name: 'ipTIME',
    admin: '192.168.0.1',
    reserve: '관리도구 → 고급 설정 → 네트워크 관리 → DHCP 서버 설정 → "사용 중인 IP 주소 정보"에서 맥미니를 선택하고 [등록]',
    forward: '관리도구 → 고급 설정 → NAT/라우터 관리 → 포트포워드 설정 → [새 규칙 추가]',
    confirmed: true,
  },
  kt: {
    name: 'KT (기가 와이파이 등)',
    admin: '172.30.1.254',
    reserve: 'KT 공유기에는 주소 예약 메뉴가 없는 경우가 많습니다. 공유기의 자동 할당 범위를 줄이고, 맥미니에 범위 밖 IP 를 직접 지정하세요 (아래 "맥에서 직접 고정").',
    forward: '장치설정 → 트래픽 관리 → 포트 포워딩 설정 → [추가]',
    noReserve: true,
    confirmed: true,
  },
  lgu: {
    name: 'LG U+',
    admin: '192.168.219.1',
    reserve: '네트워크 설정 또는 상태정보 메뉴의 "DHCP 고정 할당"에서 MAC 주소와 IP 를 등록 (모델마다 위치가 다르고, 메뉴가 잠겨 있으면 고객센터 101 에 문의)',
    forward: '네트워크 설정 → NAT 설정 → 포트 포워딩 → [추가]',
    note: 'LG U+ 회선은 공인 IP 대신 사설 IP 를 주는 경우가 있습니다. 공유기 상태 화면의 WAN(인터넷) IP 가 10.x / 100.x 로 시작하면 포트포워딩이 되지 않으니 고객센터에 공인 IP 를 요청하세요.',
    confirmed: false,
  },
  sk: {
    name: 'SK 브로드밴드',
    admin: '192.168.45.1',
    reserve: '상태정보 → DHCP 할당정보 → DHCP 고정 할당 에서 MAC 주소와 IP 입력',
    forward: '고급 설정의 NAT(또는 포트 포워딩) 메뉴 → [추가] (모델마다 이름이 다릅니다)',
    note: '관리자 비밀번호는 보통 "공유기 유선 MAC 끝 6자리_admin" 입니다 (공유기 뒷면 확인).',
    confirmed: false,
  },
  asus: {
    name: 'ASUS',
    admin: '192.168.50.1',
    reserve: '고급 설정 → LAN → DHCP 서버 → 수동 할당 목록에 맥미니 MAC 과 IP 추가 → [적용]',
    forward: '고급 설정 → WAN → 가상 서버 / 포트 포워딩 → [추가]',
    confirmed: true,
  },
  tplink: {
    name: 'TP-Link',
    admin: '192.168.0.1',
    reserve: '고급 → 네트워크 → DHCP 서버 → 주소 예약 → [추가]',
    forward: '고급 → NAT 포워딩 → 가상 서버 (Port Forwarding) → [추가]',
    confirmed: true,
  },
  other: {
    name: '기타 공유기',
    admin: '',
    reserve: '공유기 관리 페이지에서 "DHCP 고정 할당", "주소 예약", "Static Lease" 같은 메뉴를 찾아 MAC 과 IP 를 등록',
    forward: '"포트 포워딩", "가상 서버", "NAT" 같은 메뉴에서 아래 규칙을 추가',
    confirmed: false,
  },
}

/** 관리 → 외부 접속: 공유기에서 무엇을 어떻게 설정할지 이 맥미니의 실제 값으로 안내 */
export default function RemoteAccessTab() {
  const r = useAsync(() => api.get<NetInfo>('/admin/network'), [])
  const [brand, setBrand] = useState<Brand>('other')
  const [pub, setPub] = useState('')
  const [detected, setDetected] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [upperWay, setUpperWay] = useState<'dmz' | 'forward' | 'ap'>('dmz')
  const [lowerWan, setLowerWan] = useState('')
  const [mode, setModeState] = useState<Mode>('router')
  useEffect(() => {
    if (r.data) {
      setModeState(r.data.mode || 'router')
      setBrand(r.data.gateway.brand)
      setPub(r.data.publicIpSetting.includes('환경 변수') ? '' : r.data.publicIpSetting)
    }
  }, [r.data])
  if (!r.data) return r.error ? <div className="p-6 text-sm text-rose-600">{r.error.message}</div> : <Spinner className="m-8" />
  const n = r.data
  const b = BRANDS[brand]
  // 공유기가 두 대면 '위쪽 공유기' 단계가 1단계가 된다
  const off = n.doubleNat && !n.selfPublic ? 1 : 0
  const adminUrl = `http://${n.gateway.ip ?? b.admin}`
  const fixedIp = n.iface.ip
  const meetingRule = { what: '화상회의 영상·음성', ext: n.ports.rtc, int: n.ports.rtc, proto: 'UDP + TCP', need: mode === 'router' ? '밖에서 회의할 때' : '필수' }
  // 웹을 터널·Tailscale 로 내보내면 공유기에서는 회의 포트만 연다
  const rules =
    mode === 'router'
      ? [
          { what: '웹 (메신저·드라이브·앱·푸시)', ext: n.https ? 443 : n.ports.web, int: n.ports.web, proto: 'TCP', need: '필수' },
          meetingRule,
          ...(n.ports.s3 ? [{ what: 'S3 API (aws CLI·rclone)', ext: n.ports.s3, int: n.ports.s3, proto: 'TCP', need: '밖에서 S3 를 쓸 때' }] : []),
          ...(n.https ? [{ what: 'http:// 주소를 https 로 넘기기', ext: 80, int: n.ports.http, proto: 'TCP', need: '선택' }] : []),
        ]
      : [meetingRule]
  // 단계 번호: 터널·Tailscale 설정이 1단계, 공유기가 두 대면 위쪽 공유기 단계가 그다음
  const pre = mode === 'tunnel' || mode === 'tailscale' ? 1 : 0
  const setMode = async (m: Mode) => {
    setModeState(m)
    try {
      await api.put('/admin/network/mode', { mode: m })
    } catch (e: any) {
      toast.error(e.message)
    }
  }

  const savePublic = async (value: string) => {
    setSaving(true)
    try {
      const res = await api.put<{ applied: boolean; publicIp: string | null; reason?: string }>('/admin/network/public-ip', { value })
      if (res.applied) toast.success(value ? `회의에 공인 IP ${res.publicIp ?? '(감지 실패)'} 를 함께 알립니다` : '회의는 사내 주소만 씁니다')
      else toast.info(res.reason ?? '저장했습니다')
      r.reload()
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setSaving(false)
    }
  }

  const routerSection = (
    <>
      {!n.selfPublic && (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-slate-500">공유기 종류</span>
            <Select value={brand} onChange={(e) => setBrand(e.target.value as Brand)}>
              {(Object.keys(BRANDS) as Brand[]).map((k) => (
                <option key={k} value={k}>
                  {BRANDS[k].name}
                </option>
              ))}
            </Select>
            <a href={adminUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-indigo-600 hover:underline">
              공유기 관리 페이지 열기 ({adminUrl.replace('http://', '')}) <ExternalLink className="w-3.5 h-3.5" />
            </a>
            {!b.confirmed && <span className="text-xs text-slate-400">메뉴 이름은 모델마다 다를 수 있습니다</span>}
          </div>

          {n.doubleNat && (
            <UpperRouterStep
              n={1 + pre}
              upper={n.hops[1]}
              lower={n.gateway.ip ?? ''}
              lowerWan={lowerWan}
              onLowerWan={setLowerWan}
              way={upperWay}
              onWay={setUpperWay}
              rules={rules.map((x) => ({ what: x.what, port: x.ext, proto: x.proto }))}
            />
          )}

          {/* ① IP 고정 */}
          <Step n={1 + pre + off} title={n.doubleNat ? `맥미니 IP 고정 — 아래쪽 공유기(${n.gateway.ip})에서` : '맥미니 IP 고정 (공유기가 IP 를 바꾸지 않게)'}>
            <div className="text-sm">{b.reserve}</div>
            {!b.noReserve && (
              <div className="grid sm:grid-cols-2 gap-2">
                <CopyField label="맥미니 MAC 주소" value={n.iface.mac ?? '(읽지 못함)'} />
                <CopyField label="고정할 IP" value={fixedIp} />
              </div>
            )}
            <details className="text-sm" open={!!b.noReserve}>
              <summary className="cursor-pointer text-slate-600">공유기에 예약 메뉴가 없으면: 맥에서 직접 고정</summary>
              <ol className="list-decimal pl-5 mt-2 space-y-1 text-slate-600">
                <li>공유기의 DHCP(자동 할당) 범위를 줄여서 맥미니에 줄 IP 가 범위 밖에 있게 합니다 (예: 범위 끝을 .199 로, 맥미니는 .200).</li>
                <li>
                  맥미니: 시스템 설정 → 네트워크 → {n.iface.kind === 'wifi' ? 'Wi‑Fi' : '이더넷'} → 세부사항 → TCP/IP → IPv4 구성 <b>수동</b>
                </li>
                <li>
                  IP 주소 <code>{fixedIp.replace(/\.\d+$/, '.200')}</code> (예시), 서브넷 마스크 <code>255.255.255.0</code>, 라우터 <code>{n.gateway.ip}</code>, DNS 는 같은 화면의 DNS 탭에 <code>{n.gateway.ip}</code>
                </li>
                <li>바꾼 뒤에는 아래 표의 "맥미니 IP" 를 새 주소로 넣으세요.</li>
              </ol>
            </details>
          </Step>

          {/* ② 포트포워딩 */}
          <Step n={2 + pre + off} title={`${mode === 'router' ? '포트 열기 (포트포워딩)' : '회의 포트만 열기 (포트포워딩)'}${n.doubleNat ? ` — 아래쪽 공유기(${n.gateway.ip})에서 맥미니로` : ''}`}>
            <div className="text-sm">{b.forward}</div>
            {b.note && <div className="text-xs text-amber-700">{b.note}</div>}
            <div className="overflow-x-auto">
              <table className="w-full text-sm min-w-[520px]">
                <thead className="text-xs text-slate-500 text-left">
                  <tr>
                    <th className="py-1.5 font-medium">용도</th>
                    <th className="font-medium">외부 포트</th>
                    <th className="font-medium">맥미니 IP</th>
                    <th className="font-medium">내부 포트</th>
                    <th className="font-medium">프로토콜</th>
                    <th className="font-medium" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {rules.map((x) => (
                    <tr key={x.what}>
                      <td className="py-2">{x.what}</td>
                      <td className="font-mono">{x.ext}</td>
                      <td className="font-mono">{fixedIp}</td>
                      <td className="font-mono">{x.int}</td>
                      <td>{x.proto}</td>
                      <td className="text-xs text-slate-500">{x.need}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="text-xs text-slate-500">
              {n.https ? '외부 443 을 맥미니 HTTPS 포트로 넘기면 주소에 포트 번호가 붙지 않습니다. ' : '아직 HTTPS 가 꺼져 있습니다. 밖에서 쓰려면 관리 → 설정 → 앱 · HTTPS 에서 인증서를 먼저 설정하세요. '}
              회의 녹화용 포트(41000번대)는 맥미니 안에서만 쓰므로 열 필요가 없습니다.
            </div>
          </Step>
        </>
      )}

      {/* ③ 회의 공인 IP */}
      <Step n={n.selfPublic ? 1 + pre : 3 + pre + off} title="회의에 공인 IP 알리기">
        <div className="text-sm text-slate-600">
          회사 밖 참가자의 영상·음성이 들어올 주소입니다. 켜면 회의 서버가 사내 주소({n.iface.ip}, 포트 {n.ports.rtc + 1})와 공인 주소(포트 {n.ports.rtc})를 함께 알려, 사무실 안은 바로·밖은 공유기를 거쳐 붙습니다. 회선 IP 가 바뀌는
          경우가 많으니 "자동"을 권합니다.
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Select value={pub === '' ? '' : pub === 'auto' ? 'auto' : 'manual'} onChange={(e) => setPub(e.target.value === 'manual' ? (detected ?? '') : e.target.value)}>
            <option value="">사용 안 함 (사무실 안에서만 회의)</option>
            <option value="auto">자동으로 찾기 (권장)</option>
            <option value="manual">직접 입력</option>
          </Select>
          {pub !== '' && pub !== 'auto' && <Input className="!w-40" value={pub} onChange={(e) => setPub(e.target.value)} placeholder="1.2.3.4" />}
          <Button size="sm" loading={saving} onClick={() => savePublic(pub)}>
            저장
          </Button>
          <Button
            size="sm"
            variant="ghost"
            icon={<Globe className="w-4 h-4" />}
            onClick={async () => {
              const d = await api.get<{ ip: string | null }>('/admin/network/public-ip')
              setDetected(d.ip)
              toast.info(d.ip ? `지금 공인 IP: ${d.ip}` : '공인 IP 를 확인하지 못했습니다 (인터넷 연결 확인)')
            }}
          >
            지금 공인 IP 확인
          </Button>
        </div>
        <div className="text-xs text-slate-500">
          현재: {n.publicIpSetting ? `${n.publicIpSetting === 'auto' ? '자동' : n.publicIpSetting} → ${n.meetingPublicIp ?? '감지 실패'}` : '사용 안 함'}
          {detected && <> · 방금 확인한 공인 IP {detected}</>}
        </div>
      </Step>

      {/* ④ 확인 */}
      <Step n={n.selfPublic ? 2 + pre : 4 + pre + off} title="밖에서 되는지 확인">
        <ol className="list-decimal pl-5 text-sm text-slate-600 space-y-1">
          <li>휴대폰 와이파이를 끄고 LTE/5G 로 바꿉니다 (사무실 와이파이로는 확인이 안 됩니다).</li>
          {mode === 'router' && (
            <li>
              <code>{n.https ? 'https' : 'http'}://{detected ?? n.meetingPublicIp ?? '공인IP'}</code>
              {n.https ? '' : `:${n.ports.web}`} 를 열어 로그인 화면이 나오면 성공입니다.{n.https && ' 인증서 경고는 IP 로 열었기 때문이니 정상입니다 — 실제로는 인증서의 도메인 주소로 접속합니다.'}
            </li>
          )}
          {mode === 'tunnel' && (
            <li>
              터널 주소(<code>https://nas.회사.com</code>, PUBLIC_URL)를 열어 로그인 화면이 나오면 웹은 성공입니다.
            </li>
          )}
          <li>{mode === 'tailscale' ? '외부인 참가 링크를 LTE 폰(Tailscale 꺼진 상태)으로 열어 회의에 들어가, 사무실 PC 와 서로 보이면 성공입니다.' : '회의는 LTE 폰으로 회의에 들어가 사무실 PC 와 서로 보이면 성공입니다.'}</li>
        </ol>
      </Step>

      {!n.selfPublic && (
        <details className="text-sm border border-slate-200 rounded-xl p-4">
          <summary className="cursor-pointer font-medium">공유기 설정이 어렵다면: 맥미니를 모뎀에 바로 연결</summary>
          <div className="mt-2 space-y-2 text-slate-600">
            <p>통신사 모뎀(광랜 단말)에 맥미니를 직접 꽂으면 맥미니가 공인 IP 를 받아 공유기 설정 없이 밖에서 접속됩니다. 다만 권장하지 않는 이유가 있습니다.</p>
            <ul className="list-disc pl-5 space-y-1">
              <li>맥의 모든 서비스(파일 공유 SMB, 화면 공유 등)가 인터넷에 그대로 보입니다. macOS 방화벽을 반드시 켜고 파일 공유는 끄세요. NASlack 이 연결 후 이 화면에서 상태를 검사합니다.</li>
              <li>사무실 PC 가 NAS 에 접속할 때도 인터넷 회선을 거쳐 느려지고, 사내 파일 공유(SMB)는 쓸 수 없습니다.</li>
              <li>통신사가 단말 하나당 공인 IP 를 1개만 주는 요금제면 사무실 공유기와 동시에 쓸 수 없습니다.</li>
            </ul>
          </div>
        </details>
      )}

    </>
  )

  return (
    <div className="p-4 md:p-6 max-w-4xl space-y-6 text-slate-800">
      <div>
        <div className="text-lg font-semibold">외부 접속 (회사 밖에서 쓰기)</div>
        <div className="text-sm text-slate-500 mt-1">
          사무실 안에서는 아무 설정 없이 됩니다. 회사 밖에서도 쓰려면 공유기에서 <b>① 맥미니 IP 고정</b>과 <b>② 포트 열기</b> 두 가지만 하면 됩니다. 아래 값은 이 맥미니에서 읽은 실제 값입니다.
        </div>
      </div>

      {/* 지금 상태 */}
      <section className="grid sm:grid-cols-2 gap-2 text-sm">
        <Fact ok={n.iface.kind === 'ethernet'} title="맥미니 연결">
          {n.iface.kind === 'ethernet' ? '유선 랜' : n.iface.kind === 'wifi' ? '와이파이 — 서버는 유선 연결을 권장합니다' : (n.iface.name ?? '알 수 없음')} · 사내 IP <b>{n.iface.ip}</b>
        </Fact>
        <Fact ok={!!n.gateway.ip} title="공유기">
          {n.gateway.ip ?? '찾지 못함'} {n.gateway.ip && <span className="text-slate-500">({BRANDS[n.gateway.brand].name}{n.gateway.brand === 'other' ? '' : ' 추정'})</span>}
        </Fact>
        {n.doubleNat && mode !== 'local' && (
          <Fact warn title="공유기가 두 대이거나 공인 IP 가 아닙니다" wide>
            인터넷으로 나가는 두 번째 구간({n.hops[1]})도 사설 주소입니다. 지금 공유기({n.gateway.ip}) 위에 공유기가 하나 더 있는 구성입니다. 아래 <b>"위쪽 공유기" 단계</b>를 먼저 하세요{mode === 'tailscale' ? ' (외부인 회의용 포트를 열 때만 필요)' : ''}.
            위쪽 장비가 건물·공용 회선 장비라 관리 권한이 없거나 회선이 공인 IP 를 주지 않으면, 포트포워딩으로는 밖에서 접속할 수 없어 통신사나 건물 관리자에게 공인 IP·포트 개방을 요청해야 합니다.
          </Fact>
        )}
        {n.selfPublic && (
          <Fact warn={!n.firewall || !!n.smbOn} ok={!!n.firewall && !n.smbOn} title="맥미니가 모뎀에 바로 연결되어 공인 IP 를 씁니다" wide>
            공유기 설정 없이 밖에서 접속되지만, 맥의 모든 서비스가 인터넷에 그대로 보입니다.
            <ul className="list-disc pl-5 mt-1">
              <li className={n.firewall ? 'text-emerald-700' : 'text-rose-700'}>macOS 방화벽: {n.firewall ? '켜짐' : '꺼짐 — 시스템 설정 → 네트워크 → 방화벽을 켜세요'}</li>
              <li className={!n.smbOn ? 'text-emerald-700' : 'text-rose-700'}>파일 공유(SMB): {n.smbOn ? '켜짐 — 인터넷에 노출됩니다. 끄거나 방화벽으로 막으세요' : '꺼짐'}</li>
            </ul>
          </Fact>
        )}
      </section>

      <ModePicker mode={mode} onChange={setMode} />

      {mode === 'local' && (
        <div className="text-sm bg-slate-50 rounded-xl p-4 text-slate-600">
          사무실 와이파이·랜 안에서만 씁니다. 공유기 설정은 필요 없습니다. 폰 앱 설치와 푸시는 관리 → 설정 → 앱 · HTTPS 의 인증서 설정만 하면 됩니다. 나중에 회사 밖에서도 쓰려면 위에서 방식을 바꾸세요.
        </div>
      )}
      {mode === 'tunnel' && <TunnelStep n={1} info={n} />}
      {mode === 'tailscale' && <TailscaleStep n={1} info={n} />}
      {mode === 'router' || mode === 'tunnel' ? (
        routerSection
      ) : mode === 'tailscale' ? (
        <details className="border border-slate-200 rounded-xl p-4">
          <summary className="cursor-pointer font-medium text-sm">외부인(계정 없는 사람)도 회의에 들어오게 하려면 — 회의 포트만 열기 (선택)</summary>
          <div className="mt-3 space-y-4">
            <div className="text-sm text-slate-600">외부인은 Tailscale 에 들어올 수 없으므로, 공유기에서 회의 포트 하나만 열고 회의에 공인 IP 를 알립니다. 메신저·드라이브는 계속 Tailscale 안에만 있습니다.</div>
            {routerSection}
          </div>
        </details>
      ) : null}

      <Button size="sm" variant="secondary" icon={<RefreshCw className="w-4 h-4" />} onClick={() => r.reload()}>
        다시 검사
      </Button>
    </div>
  )
}

function Fact({ ok, warn, title, wide, children }: { ok?: boolean; warn?: boolean; title: string; wide?: boolean; children: React.ReactNode }) {
  return (
    <div className={cx('rounded-lg border px-3 py-2', wide && 'sm:col-span-2', ok ? 'border-emerald-200 bg-emerald-50/50' : warn ? 'border-amber-200 bg-amber-50/50' : 'border-slate-200')}>
      <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-600">
        {ok ? <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" /> : warn ? <TriangleAlert className="w-3.5 h-3.5 text-amber-600" /> : <Wifi className="w-3.5 h-3.5 text-slate-400" />}
        {title}
      </div>
      <div className="mt-0.5">{children}</div>
    </div>
  )
}

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <section className="border border-slate-200 rounded-xl p-4 space-y-2">
      <div className="flex items-center gap-2 font-semibold">
        <span className="w-6 h-6 rounded-full bg-indigo-600 text-white text-xs flex items-center justify-center">{n}</span>
        {title}
      </div>
      {children}
    </section>
  )
}

function CopyField({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center gap-2 bg-slate-50 rounded-lg px-3 py-2 text-sm">
      <span className="text-xs text-slate-500 w-24 shrink-0">{label}</span>
      <code className="flex-1 font-mono truncate select-all">{value}</code>
      <button className="p-1 rounded hover:bg-slate-200" title="복사" onClick={() => copyText(value)}>
        <Copy className="w-4 h-4 text-slate-500" />
      </button>
    </div>
  )
}

/** 공유기가 두 대인 구성: 위쪽 공유기에서 할 일 (DMZ / 포트포워딩 두 번 / 아래쪽을 AP 모드로) */
function UpperRouterStep({
  n,
  upper,
  lower,
  lowerWan,
  onLowerWan,
  way,
  onWay,
  rules,
}: {
  n: number
  upper: string
  lower: string
  lowerWan: string
  onLowerWan: (v: string) => void
  way: 'dmz' | 'forward' | 'ap'
  onWay: (v: 'dmz' | 'forward' | 'ap') => void
  rules: { what: string; port: number; proto: string }[]
}) {
  const subnet = upper.replace(/\.\d+$/, '')
  const wan = lowerWan.trim() || `${subnet}.x`
  return (
    <Step n={n} title={`위쪽 공유기(${upper}) 설정 — 공유기가 두 대인 구성`}>
      <div className="text-sm text-slate-600">
        먼저{' '}
        <a href={`http://${upper}`} target="_blank" rel="noreferrer" className="text-indigo-600 hover:underline inline-flex items-center gap-1">
          위쪽 공유기 관리 페이지({upper}) <ExternalLink className="w-3.5 h-3.5" />
        </a>
        가 열리는지 보세요. 열리지 않거나 비밀번호를 모르는 건물·통신사 장비라면 관리자에게 아래 설정을 요청하세요.
      </div>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-slate-600">
          아래쪽 공유기({lower})의 <b>인터넷(WAN) IP</b>
        </span>
        <Input className="!w-44" value={lowerWan} onChange={(e) => onLowerWan(e.target.value)} placeholder={`${subnet}.x`} />
        <span className="text-xs text-slate-400">아래쪽 공유기 관리 페이지({lower})의 상태 화면에 나옵니다</span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {(
          [
            ['dmz', 'DMZ 로 넘기기 (가장 간단)'],
            ['forward', '포트포워딩 두 번'],
            ['ap', '아래쪽을 AP 모드로 (공유기 한 대로)'],
          ] as const
        ).map(([v, t]) => (
          <button key={v} onClick={() => onWay(v)} className={cx('text-sm px-3 py-1.5 rounded-lg border', way === v ? 'border-indigo-500 bg-indigo-50 text-indigo-800' : 'border-slate-200 hover:bg-slate-50')}>
            {t}
          </button>
        ))}
      </div>
      {way === 'dmz' && (
        <ol className="list-decimal pl-5 text-sm text-slate-600 space-y-1">
          <li>
            위쪽 공유기에서 아래쪽 공유기의 WAN IP(<code>{wan}</code>)를 고정합니다 (DHCP 고정 할당 — 아래쪽 공유기의 <b>WAN 쪽 MAC</b> 주소로).
          </li>
          <li>
            위쪽 공유기의 <b>DMZ</b> (DMZ 호스트) 를 <code>{wan}</code> 으로 지정합니다. 모든 포트가 아래쪽 공유기로 넘어가고, 아래쪽 공유기가 방화벽 역할을 하므로 맥미니를 바로 DMZ 로 지정하는 것보다
            안전합니다.
          </li>
          <li>이제 아래 단계(맥미니 IP 고정, 포트 열기)는 아래쪽 공유기({lower})에서만 하면 됩니다.</li>
        </ol>
      )}
      {way === 'forward' && (
        <>
          <div className="text-sm text-slate-600">
            위쪽 공유기에서 아래쪽 공유기의 WAN IP(<code>{wan}</code>)를 고정한 뒤, 같은 포트 번호 그대로 아래쪽 공유기로 넘깁니다. 포트 번호를 바꾸는 건(443 → 맥미니 HTTPS 포트) 맥미니 바로 앞의 아래쪽 공유기
            한 곳에서만 합니다.
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-[480px]">
              <thead className="text-xs text-slate-500 text-left">
                <tr>
                  <th className="py-1.5 font-medium">용도</th>
                  <th className="font-medium">외부 포트</th>
                  <th className="font-medium">넘길 IP (아래쪽 공유기)</th>
                  <th className="font-medium">내부 포트</th>
                  <th className="font-medium">프로토콜</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rules.map((x) => (
                  <tr key={x.what}>
                    <td className="py-2">{x.what}</td>
                    <td className="font-mono">{x.port}</td>
                    <td className="font-mono">{wan}</td>
                    <td className="font-mono">{x.port}</td>
                    <td>{x.proto}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="text-xs text-slate-500">그다음 아래 단계의 표대로 아래쪽 공유기({lower})에서 맥미니로 한 번 더 넘깁니다.</div>
        </>
      )}
      {way === 'ap' && (
        <ol className="list-decimal pl-5 text-sm text-slate-600 space-y-1">
          <li>아래쪽 공유기({lower}) 관리 페이지에서 동작 모드를 <b>AP 모드</b>(브리지·허브 모드)로 바꿉니다. 와이파이 이름과 비밀번호는 그대로 쓸 수 있습니다.</li>
          <li>
            공유기가 한 대가 되어 맥미니와 사무실 기기가 위쪽 공유기 주소(<code>{subnet}.x</code>)를 받습니다. <b>연결된 기기들의 IP 가 바뀝니다.</b>
          </li>
          <li>맥미니 IP 가 바뀐 뒤 이 화면에서 [다시 검사]를 누르면 위쪽 공유기 기준으로 다시 안내합니다.</li>
        </ol>
      )}
    </Step>
  )
}

// ───────── 접속 방식 ─────────

export const MODES: { v: Mode; title: string; desc: string }[] = [
  { v: 'local', title: '사무실 안에서만', desc: '공유기 설정 없음. 사무실 와이파이·랜에서만 씁니다.' },
  { v: 'router', title: '공유기 포트포워딩', desc: '웹과 회의 포트를 공유기에서 엽니다. 가장 일반적인 방법.' },
  { v: 'tunnel', title: 'Cloudflare Tunnel + 회의 포트', desc: '웹은 Cloudflare 가 공격(DDoS)을 막아 주고, 공유기에서는 회의 포트 하나만 엽니다.' },
  { v: 'tailscale', title: 'Tailscale (사내 VPN)', desc: '직원 기기만 접속, 포트를 열지 않습니다. 외부인 회의가 필요하면 회의 포트만 엽니다.' },
]

/** 회사 밖 접속 방식 고르기 (처음 설정 화면에서도 쓴다) */
export function ModePicker({ mode, onChange }: { mode: Mode | ''; onChange: (m: Mode) => void }) {
  return (
    <section>
      <div className="text-xs font-semibold text-slate-500 mb-2">회사 밖에서 쓰는 방식</div>
      <div className="grid sm:grid-cols-2 gap-2">
        {MODES.map((m) => (
          <button
            key={m.v}
            onClick={() => onChange(m.v)}
            className={cx('text-left border rounded-xl px-3 py-2.5 transition-colors', mode === m.v ? 'border-indigo-500 bg-indigo-50/70 ring-1 ring-indigo-200' : 'border-slate-200 hover:bg-slate-50')}
          >
            <div className="text-sm font-semibold text-slate-900">{m.title}</div>
            <div className="text-xs text-slate-500 mt-0.5">{m.desc}</div>
          </button>
        ))}
      </div>
    </section>
  )
}

function Cmd({ text }: { text: string }) {
  return (
    <div className="relative">
      <pre className="bg-slate-900 text-slate-100 text-xs rounded-lg p-3 pr-10 overflow-x-auto whitespace-pre">{text}</pre>
      <button className="absolute top-2 right-2 p-1 rounded bg-white/10 hover:bg-white/20" title="복사" onClick={() => copyText(text)}>
        <Copy className="w-3.5 h-3.5 text-white" />
      </button>
    </div>
  )
}

/** 웹은 Cloudflare Tunnel 로 (포트 없이, DDoS 방어), 회의는 다음 단계에서 포트 하나만 */
function TunnelStep({ n, info }: { n: number; info: NetInfo }) {
  return (
    <Step n={n} title="웹을 Cloudflare Tunnel 로 내보내기">
      <div className="flex flex-wrap gap-2 text-xs">
        <span className={cx('rounded-full px-2 py-0.5', info.cloudflared.installed ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-500')}>
          cloudflared {info.cloudflared.installed ? '설치됨' : '설치 안 됨'}
        </span>
        <span className={cx('rounded-full px-2 py-0.5', info.cloudflared.running ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-500')}>
          터널 {info.cloudflared.running ? '실행 중' : '실행 안 됨'}
        </span>
      </div>
      <div className="text-sm text-slate-600">
        회사 도메인을 Cloudflare 에 연결해 두고(네임서버 변경 또는 Cloudflare 에서 구입), 맥미니에서 아래를 실행합니다. 웹 주소는 Cloudflare 를 가리키므로 맥미니의 IP 가 드러나지 않고 공격을 Cloudflare 가 막습니다. NASlack 은 HTTPS 없이
        실행해도 됩니다 (인증서는 Cloudflare 가 처리).
      </div>
      <Cmd
        text={`brew install cloudflared
cloudflared tunnel login
cloudflared tunnel create naslack
cloudflared tunnel route dns naslack nas.회사.com
cloudflared tunnel route dns naslack s3.회사.com   # S3 API 도 쓸 때

# ~/.cloudflared/config.yml
tunnel: naslack
credentials-file: /Users/<사용자>/.cloudflared/<터널ID>.json
ingress:
  - hostname: nas.회사.com
    service: http://localhost:${info.ports.http}
  - hostname: s3.회사.com
    service: http://localhost:${info.ports.s3 ?? 9000}
  - service: http_status:404

sudo cloudflared service install
PUBLIC_URL=https://nas.회사.com S3_PUBLIC_URL=https://s3.회사.com scripts/install-launchd.sh`}
      />
      <ul className="list-disc pl-5 text-xs text-slate-500 space-y-0.5">
        <li>메신저·드라이브·푸시·외부인 회의 링크·S3 는 모두 터널로 갑니다. 회의 영상·음성(UDP)만 터널을 지나가지 못해 다음 단계에서 회의 포트 하나만 엽니다.</li>
        <li>회의 포트의 공인 IP 는 회의에 들어온 사람에게만 알려집니다. 회의 서버는 인증되지 않은 패킷을 바로 버립니다.</li>
        <li>Cloudflare 무료 플랜은 요청 하나가 100MB 까지라 큰 파일은 웹의 이어 올리기(자동으로 나눠 보냄)·S3 멀티파트로 올라갑니다. 영상·대용량 파일 위주 사용은 Cloudflare 약관상 제한될 수 있습니다.</li>
      </ul>
    </Step>
  )
}

/** Tailscale: 직원 기기만 접속 (포트 없음). 회의는 Tailscale 주소를 자동으로 함께 알린다 */
function TailscaleStep({ n, info }: { n: number; info: NetInfo }) {
  const host = info.tailscale.dnsName ?? '맥미니이름.tailnet이름.ts.net'
  return (
    <Step n={n} title="Tailscale 로 직원만 접속하게 하기">
      <div className="flex flex-wrap gap-2 text-xs">
        <span className={cx('rounded-full px-2 py-0.5', info.tailscale.ip ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-500')}>
          {info.tailscale.ip ? `Tailscale 켜짐 · ${info.tailscale.ip}` : 'Tailscale 꺼짐 또는 설치 안 됨'}
        </span>
        {info.tailscale.dnsName && <span className="rounded-full px-2 py-0.5 bg-emerald-50 text-emerald-700">{info.tailscale.dnsName}</span>}
        <span className={cx('rounded-full px-2 py-0.5', info.ports.rtcTailscale ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-500')}>
          {info.ports.rtcTailscale ? `회의에 Tailscale 주소 자동 포함 (포트 ${info.ports.rtcTailscale})` : '회의: Tailscale 이 켜지면 자동 포함'}
        </span>
      </div>
      <ol className="list-decimal pl-5 text-sm text-slate-600 space-y-1">
        <li>맥미니에 Tailscale 설치·로그인 (App Store 또는 <code>brew install --cask tailscale</code>)</li>
        <li>
          Tailscale 관리 콘솔 → DNS 에서 <b>MagicDNS</b> 와 <b>HTTPS Certificates</b> 켜기
        </li>
        <li>아래 명령으로 정식 인증서를 받고 NASlack 을 다시 등록 (폰 앱 설치·푸시에 필요)</li>
      </ol>
      <Cmd
        text={`mkdir -p ~/naslack-certs && cd ~/naslack-certs
tailscale cert ${host}
TLS_CERT=~/naslack-certs/${host}.crt TLS_KEY=~/naslack-certs/${host}.key \\
PUBLIC_URL=https://${host}:${info.ports.web === info.ports.http ? 8443 : info.ports.web} \\
scripts/install-launchd.sh`}
      />
      <ul className="list-disc pl-5 text-xs text-slate-500 space-y-0.5">
        <li>직원은 폰·PC 에 Tailscale 앱을 깔고 회사 Tailscale 에 초대받아 로그인합니다. 그 뒤 위 주소로 메신저·드라이브·회의가 모두 됩니다.</li>
        <li>회의는 NASlack 이 Tailscale 주소를 자동으로 함께 알려 직접 연결됩니다 (포트 안 엶).</li>
        <li>인증서는 90일마다 바뀝니다. 한 달에 한 번 <code>tailscale cert</code> 를 다시 실행하면 NASlack 이 재시작 없이 새 인증서를 읽습니다.</li>
      </ul>
    </Step>
  )
}
