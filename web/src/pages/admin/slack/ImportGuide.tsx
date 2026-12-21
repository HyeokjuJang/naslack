import { useState } from 'react'
import { ChevronDown, ChevronRight, Info } from 'lucide-react'

/** 슬랙에서 내보내기 ZIP 을 만드는 방법 안내 */
export default function ImportGuide() {
  const [open, setOpen] = useState(true)
  return (
    <div className="rounded-lg border border-sky-200 bg-sky-50/60">
      <button onClick={() => setOpen((v) => !v)} className="w-full flex items-center gap-2 px-4 py-3 text-left">
        <Info className="w-4 h-4 text-sky-600 shrink-0" />
        <span className="font-semibold text-sm text-slate-800 flex-1">슬랙에서 데이터 내보내는 방법</span>
        {open ? <ChevronDown className="w-4 h-4 text-slate-400" /> : <ChevronRight className="w-4 h-4 text-slate-400" />}
      </button>
      {open && (
        <div className="px-4 pb-4 text-sm text-slate-700 space-y-3">
          <ol className="list-decimal pl-5 space-y-1.5">
            <li>
              슬랙 워크스페이스 <b>소유자/관리자</b> 계정으로 로그인한 뒤{' '}
              <b>워크스페이스 설정 → 데이터 가져오기/내보내기 → 내보내기</b> 탭으로 이동합니다.
              <span className="text-slate-500"> (주소: https://&lt;워크스페이스&gt;.slack.com/services/export)</span>
            </li>
            <li>
              내보낼 기간(보통 <b>전체 기록</b>)을 고르고 <b>내보내기 시작</b>을 누릅니다. 준비가 끝나면 메일로 알림이 오고, 같은 화면에서 ZIP 파일을 내려받을 수 있습니다.
            </li>
            <li>내려받은 ZIP 파일을 압축을 풀지 말고 그대로 아래에 올린 뒤, 가져올 채널과 옵션을 고르고 <b>가져오기 시작</b>을 누르세요.</li>
          </ol>
          <ul className="space-y-1.5 text-[13px] text-slate-600">
            <li>
              • 무료/Pro 요금제의 기본 내보내기에는 <b>공개 채널만</b> 들어 있습니다. 비공개 채널과 DM까지 옮기려면 Business+ 이상 요금제에서 슬랙에 <b>전체 내보내기(모든 채널 및 대화)</b> 승인을 받아야 합니다.
            </li>
            <li>
              • 내보내기 ZIP에는 첨부 파일 자체가 아니라 <b>다운로드 링크</b>만 들어 있습니다. 링크에 토큰(<code className="text-xs bg-white px-1 rounded">?t=…</code>)이 붙어 있으면 그대로 받을 수 있고,
              그렇지 않으면 <code className="text-xs bg-white px-1 rounded">files:read</code> 권한이 있는 슬랙 앱 토큰(xoxb-/xoxp-)을 입력해야 합니다. 링크는 슬랙 워크스페이스가 살아 있을 때만 동작하니, 슬랙을 해지하기 전에 가져오기를 끝내세요.
            </li>
            <li>• 사용자는 이메일(또는 슬랙 ID)이 같은 기존 계정과 연결되고, 없으면 비밀번호 없는 계정으로 만들어집니다. 완료 후 <b>가입 초대 링크</b>를 보내 각자 비밀번호를 정하게 하세요.</li>
            <li>• 슬랙의 #general · #random 은 이 서버의 같은 이름 기본 채널에 합쳐집니다. 그 밖에 이름이 겹치는 채널은 이름 뒤에 <code className="text-xs bg-white px-1 rounded">-slack</code>이 붙습니다.</li>
            <li>• 같은 ZIP을 여러 번 가져와도 이미 가져온 메시지는 건너뜁니다. 실패한 첨부 파일은 <b>다시 실행</b>으로 재시도할 수 있습니다.</li>
          </ul>
        </div>
      )}
    </div>
  )
}
