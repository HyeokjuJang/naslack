import { useState } from 'react'
import { CheckCircle2, Copy, TriangleAlert } from 'lucide-react'
import { api } from '../../lib/api'
import { cx, fmtDate } from '../../lib/format'
import { Spinner, Tabs, Toggle, useAsync } from '../../components/ui'
import { copyText } from '../../components/GuestLinks'
import { sw } from '../../lib/pwa'

interface AppStatus {
  https: boolean
  mode: 'none' | 'self-signed' | 'custom'
  certPath: string | null
  cert: { subject: string; issuer: string; names: string[]; validTo: number; selfSigned: boolean } | null
  certError: string | null
  publicUrl: string | null
  lanIp: string
  httpsPort: number
  port: number
  push: { enabled: boolean; devices: number; users: number }
}

type Way = 'tailscale' | 'domain' | 'tunnel'

/**
 * 관리 → 설정 → 앱 · HTTPS
 * 폰에 앱으로 설치하고 푸시를 받으려면 브라우저가 믿는 HTTPS 인증서가 필요하다. 지금 상태와 세 가지 방법을 안내한다.
 */
export function AppHttpsSection({ pushEnabled, onPushEnabled }: { pushEnabled: boolean; onPushEnabled: (v: boolean) => void }) {
  const r = useAsync(() => api.get<AppStatus>('/admin/app-status'), [])
  const [way, setWay] = useState<Way>('tailscale')
  const d = r.data
  const trusted = !!d?.cert && !d.cert.selfSigned && d.mode === 'custom'
  const expiresSoon = d?.cert ? d.cert.validTo - Date.now() < 14 * 86400_000 : false
  const browserOk = window.isSecureContext && location.protocol === 'https:' && sw.done && !sw.error

  return (
    <section className="border border-slate-200 rounded-xl p-5 space-y-4">
      <div>
        <div className="font-semibold">앱 · HTTPS</div>
        <div className="text-sm text-slate-500 mt-0.5">
          폰 홈 화면에 앱으로 설치하고 푸시 알림을 받으려면, 브라우저가 믿는 HTTPS 인증서로 접속해야 합니다. 푸시는 애플·구글·모질라 푸시 서비스로 바로 가므로 따로 계정이나 서버를 만들 필요는 없습니다.
        </div>
      </div>
      <Toggle checked={pushEnabled} onChange={onPushEnabled} label="푸시 알림 허용 (끄면 모든 기기로 보내지 않습니다)" />

      {!d ? (
        r.error ? <div className="text-sm text-rose-600">{r.error.message}</div> : <Spinner />
      ) : (
        <div className="grid sm:grid-cols-2 gap-2 text-sm">
          <Status ok={trusted && !expiresSoon} warn={d.mode === 'self-signed' || expiresSoon} title="서버 인증서">
            {d.mode === 'none' && 'HTTPS 를 쓰지 않습니다 (HTTP 로만 열림)'}
            {d.mode === 'self-signed' && '자체 서명 인증서입니다. 폰에서 앱 설치·푸시가 되지 않습니다'}
            {d.mode === 'custom' && d.cert && (
              <>
                {d.cert.selfSigned ? '자체 서명 인증서' : '공인 인증서'} · {d.cert.names.slice(0, 2).join(', ')}
                <div className={cx('text-xs', expiresSoon ? 'text-rose-600' : 'text-slate-500')}>{fmtDate(d.cert.validTo)}까지 유효 · 갱신되면 자동으로 다시 읽습니다</div>
              </>
            )}
            {d.certError && <div className="text-xs text-rose-600">인증서를 읽지 못했습니다: {d.certError}</div>}
          </Status>
          <Status ok={browserOk} warn={!browserOk} title="지금 이 브라우저">
            {browserOk ? '앱 설치와 푸시를 쓸 수 있습니다' : (sw.error ?? (location.protocol !== 'https:' ? 'HTTPS 주소로 열지 않았습니다' : '확인 중…'))}
          </Status>
          <Status ok={!!d.publicUrl} warn={!d.publicUrl} title="공개 주소 (PUBLIC_URL)">
            {d.publicUrl ?? '설정 안 됨 — 사내망 주소로만 링크가 만들어집니다'}
          </Status>
          <Status ok title="알림 받는 기기">
            {d.push.devices}대 ({d.push.users}명)
          </Status>
        </div>
      )}

      <div>
        <Tabs
          value={way}
          onChange={setWay}
          items={[
            { value: 'tailscale', label: 'Tailscale (가장 쉬움)' },
            { value: 'domain', label: '회사 도메인 + Let’s Encrypt' },
            { value: 'tunnel', label: 'Cloudflare Tunnel' },
          ]}
        />
        <div className="pt-3 space-y-3 text-sm text-slate-700">
          {way === 'tailscale' && (
            <>
              <p>
                무료입니다. 맥미니와 직원 폰·PC 에 Tailscale 앱을 깔면 <b>회사 밖에서도 포트를 열지 않고</b> 안전하게 접속되고, <code>*.ts.net</code> 정식 인증서가 나옵니다. 직원 기기마다
                Tailscale 앱 설치와 로그인이 필요합니다.
              </p>
              <ol className="list-decimal pl-5 space-y-1">
                <li>맥미니에 Tailscale 설치·로그인 (App Store 또는 <code>brew install --cask tailscale</code>)</li>
                <li>
                  Tailscale 관리 콘솔 → DNS 에서 <b>MagicDNS</b> 와 <b>HTTPS Certificates</b> 켜기
                </li>
                <li>아래 명령으로 인증서를 받고 NASlack 을 다시 등록 (이름은 관리 콘솔의 맥미니 주소)</li>
              </ol>
              <Cmd
                text={`mkdir -p ~/naslack-certs && cd ~/naslack-certs
tailscale cert 맥미니이름.tailnet이름.ts.net
TLS_CERT=~/naslack-certs/맥미니이름.tailnet이름.ts.net.crt \\
TLS_KEY=~/naslack-certs/맥미니이름.tailnet이름.ts.net.key \\
PUBLIC_URL=https://맥미니이름.tailnet이름.ts.net:${d?.httpsPort ?? 8443} \\
scripts/install-launchd.sh`}
              />
              <p className="text-xs text-slate-500">
                인증서는 90일마다 바뀝니다. 한 달에 한 번 <code>tailscale cert</code> 를 다시 실행하면(크론·launchd 등록) NASlack 이 새 인증서를 자동으로 읽습니다.
              </p>
            </>
          )}
          {way === 'domain' && (
            <>
              <p>
                회사 도메인(예: <code>nas.회사.com</code>)이 있으면 Let’s Encrypt 무료 인증서를 받을 수 있습니다. DNS 인증 방식이라 <b>사내망에서만 쓰는 경우에도</b> 됩니다. 아래는 도메인 DNS 를 Cloudflare
                에서 관리하는 경우입니다 (다른 DNS 업체도 acme.sh 가 지원).
              </p>
              <ol className="list-decimal pl-5 space-y-1">
                <li>
                  DNS 에 <code>nas.회사.com</code> → 맥미니 IP 를 등록 (사내 전용이면 사내 IP <code>{d?.lanIp}</code>, 밖에서도 쓰면 공인 IP + 공유기 포트 포워딩)
                </li>
                <li>Cloudflare 에서 DNS 편집 권한 API 토큰을 만들고 아래처럼 인증서 받기</li>
              </ol>
              <Cmd
                text={`brew install acme.sh
export CF_Token=Cloudflare_API_토큰
acme.sh --issue --dns dns_cf -d nas.회사.com --server letsencrypt
mkdir -p ~/naslack-certs
acme.sh --install-cert -d nas.회사.com \\
  --key-file ~/naslack-certs/key.pem --fullchain-file ~/naslack-certs/cert.pem
TLS_CERT=~/naslack-certs/cert.pem TLS_KEY=~/naslack-certs/key.pem \\
PUBLIC_URL=https://nas.회사.com:${d?.httpsPort ?? 8443} scripts/install-launchd.sh`}
              />
              <p className="text-xs text-slate-500">acme.sh 가 60일마다 자동 갱신하고 같은 경로에 새 인증서를 둡니다. NASlack 은 재시작 없이 새 인증서를 읽습니다.</p>
            </>
          )}
          {way === 'tunnel' && (
            <>
              <p>
                회사 도메인을 Cloudflare 에 두면, <b>공유기 포트를 열지 않고</b> 밖에서 HTTPS 로 접속됩니다. 인증서는 Cloudflare 가 처리하고 NASlack 은 HTTP 로 그대로 실행합니다. 화상회의 영상(UDP)은 터널을 지나가지 못해
                회사 밖에서 회의하려면 미디어 포트(40000)만 따로 열어야 합니다.
              </p>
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
    service: http://localhost:${d?.port ?? 8787}
  - hostname: s3.회사.com
    service: http://localhost:9000
  - service: http_status:404

sudo cloudflared service install
PUBLIC_URL=https://nas.회사.com S3_PUBLIC_URL=https://s3.회사.com scripts/install-launchd.sh`}
              />
              <p className="text-xs text-slate-500">Cloudflare 무료 플랜은 요청 하나가 100MB 까지라 큰 파일은 웹 드라이브의 이어 올리기(자동으로 나눠 보냄)나 S3 멀티파트로 올라갑니다.</p>
            </>
          )}
        </div>
      </div>
    </section>
  )
}

function Status({ ok, warn, title, children }: { ok?: boolean; warn?: boolean; title: string; children: React.ReactNode }) {
  return (
    <div className={cx('rounded-lg border px-3 py-2', ok ? 'border-emerald-200 bg-emerald-50/50' : warn ? 'border-amber-200 bg-amber-50/50' : 'border-slate-200')}>
      <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-600">
        {ok ? <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" /> : <TriangleAlert className="w-3.5 h-3.5 text-amber-600" />}
        {title}
      </div>
      <div className="mt-0.5 break-words">{children}</div>
    </div>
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
