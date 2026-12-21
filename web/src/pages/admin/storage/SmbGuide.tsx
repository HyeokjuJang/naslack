import type { ReactNode } from 'react'
import { Monitor, Share2 } from 'lucide-react'
import { api } from '../../../lib/api'
import { useAsync } from '../../../components/ui'
import type { Overview } from './types'
import { Callout, Card, CommandBox } from './common'

const Step = ({ n, children }: { n: number; children: ReactNode }) => (
  <li className="flex gap-3">
    <span className="w-6 h-6 shrink-0 rounded-full bg-indigo-100 text-indigo-700 text-xs font-bold flex items-center justify-center">{n}</span>
    <div className="text-sm text-slate-700 pt-0.5 min-w-0">{children}</div>
  </li>
)

export function SmbGuide({ overview }: { overview: Overview }) {
  const stats = useAsync(() => api.get<{ server: { lanIp: string } }>('/admin/stats'), [])
  const settings = useAsync(() => api.get<{ storage: { scanIntervalMin: number } }>('/admin/settings'), [])
  const ip = stats.data?.server.lanIp ?? overview.lanIp
  const root = overview.root.path
  const share = overview.smb.share
  const shareName = share?.smb?.name ?? (root.split('/').filter(Boolean).pop() || 'naslack')
  const sub = share ? root.slice(share.path.replace(/\/$/, '').length).replace(/^\//, '') : ''
  const interval = settings.data?.storage.scanIntervalMin ?? 10

  return (
    <div className="space-y-4">
      {overview.smb.coversRoot && share ? (
        <Callout level="success">
          지금 저장 위치는 공유 폴더 <b>{shareName}</b> ({share.path}) 로 공유되고 있습니다.
        </Callout>
      ) : (
        <Callout level={overview.smb.serviceOn === false ? 'warning' : 'info'}>
          {overview.smb.serviceOn === false ? '파일 공유(SMB) 서비스가 꺼져 있습니다.' : '저장 위치를 덮는 SMB 공유 폴더가 아직 없습니다.'} 아래 순서대로 설정하면 사무실의 Windows/Mac PC 에서 NAS 폴더를 네트워크
          드라이브처럼 쓸 수 있습니다.
        </Callout>
      )}

      <Card title="1. Mac mini 에서 파일 공유 켜기" icon={<Share2 className="w-4 h-4" />}>
        <ol className="space-y-3">
          <Step n={1}>
            <b>시스템 설정 → 일반 → 공유</b> 를 엽니다.
          </Step>
          <Step n={2}>
            <b>파일 공유</b> 를 켜고 옆의 <b>ⓘ</b> 버튼을 누릅니다.
          </Step>
          <Step n={3}>
            <b>공유 폴더</b> 아래 <b>+</b> 를 눌러 NAS 저장 위치 폴더를 추가합니다:
            <div className="mt-1.5">
              <CommandBox command={root} />
            </div>
            <div className="text-xs text-slate-500 mt-1">Finder 의 폴더 선택 창에서 ⌘⇧G 를 누르고 위 경로를 붙여넣으면 바로 찾아갈 수 있습니다.</div>
          </Step>
          <Step n={4}>
            추가한 폴더의 <b>사용자</b> 목록에서 PC 에서 접속할 계정에 <b>읽기 및 쓰기</b> 권한을 줍니다.
          </Step>
          <Step n={5}>
            <b>옵션…</b> 에서 <b>SMB를 사용하여 파일 및 폴더 공유</b> 를 켜고, Windows 에서 접속할 macOS 계정의 <b>Windows 파일 공유</b> 를 체크합니다 (계정 암호 입력).
          </Step>
          <Step n={6}>
            Mac mini 가 잠자기에 들어가지 않도록 <b>시스템 설정 → 에너지</b> 에서 <b>디스플레이가 꺼져 있을 때 자동으로 잠자지 않음</b> 을 켭니다.
          </Step>
        </ol>
        <div className="text-xs text-slate-400 mt-3">터미널을 쓰는 경우: (관리자 암호 필요)</div>
        <CommandBox command={`sudo sharing -a "${root}" -S "${shareName}" -s 001`} />
      </Card>

      <Card title="2. PC 에서 접속하기" icon={<Monitor className="w-4 h-4" />}>
        <div className="grid md:grid-cols-2 gap-4 text-sm">
          <div>
            <div className="font-semibold mb-1">Mac</div>
            <div className="text-slate-600 mb-1.5">
              Finder → <b>이동 → 서버에 연결…</b> (⌘K) 에 입력:
            </div>
            <CommandBox command={`smb://${ip}/${encodeURIComponent(shareName)}`} />
          </div>
          <div>
            <div className="font-semibold mb-1">Windows</div>
            <div className="text-slate-600 mb-1.5">
              파일 탐색기 주소창 또는 <b>네트워크 드라이브 연결</b> 에 입력:
            </div>
            <CommandBox command={`\\\\${ip}\\${shareName}`} />
          </div>
        </div>
        <div className="text-xs text-slate-500 mt-3">
          접속할 때는 Mac mini 의 macOS 사용자 이름과 암호를 입력합니다. 회사 공유기에서 Mac mini 의 IP({ip})가 바뀌지 않도록 고정(DHCP 예약)해 두면 편합니다.
          {sub && ` 공유 폴더 안의 ${sub} 가 NAS 저장 위치입니다.`}
        </div>
      </Card>

      <Card title="3. SMB 로 넣은 파일은 자동으로 색인됩니다">
        <ul className="text-sm text-slate-700 space-y-1.5 list-disc pl-5">
          <li>
            NASlack 은 <b>{interval}분마다</b> 저장 위치를 다시 훑어, PC 에서 복사해 넣은 파일을 자동으로 드라이브에 등록하고 검색 색인(본문·이미지·음성)을 만듭니다.
          </li>
          <li>
            파일은 저장 위치 안의 <span className="font-mono">shared/</span> (공용 드라이브) 또는 <span className="font-mono">users/&lt;아이디&gt;/</span> (개인 드라이브) 폴더에 넣어야 인식됩니다.
          </li>
          <li>바로 반영하려면 개요 탭의 "NAS 파일 다시 스캔" 을 누르세요.</li>
          <li>
            <span className="font-mono">.naslack</span> 폴더는 미리보기·색인용 내부 폴더이니 건드리지 마세요.
          </li>
        </ul>
      </Card>
    </div>
  )
}
