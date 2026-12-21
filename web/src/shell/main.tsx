/**
 * 앱 셸 진입점 (web/app.html). 앱에 내장되는 화면만 여기서 시작한다:
 * 데모 모드면 내장 예시 데이터로 제품 UI 전체를, 아니면 서버 주소를 묻는 첫 화면을 그린다.
 * 실제 서버에 연결한 뒤에는 WebView 가 그 서버의 화면(web/dist)으로 넘어가므로 이 파일은 관여하지 않는다.
 */
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../index.css'
import Onboarding from './Onboarding'
import { exitDemo, shellState } from './state'
import type { ShellState } from './state'

/** 데모(예시 데이터 · 가짜 서버)는 필요할 때만 따로 불러온다: import('../demo') 와 같고, 첫 화면 묶음에는 들어가지 않는다. */
const demoModules = import.meta.glob<{ installDemo: (state: ShellState) => unknown }>('../demo/index.ts')

async function boot() {
  let st = await shellState()
  const root = createRoot(document.getElementById('root')!)

  // 링크로 열기(#open=…) · 연결 실패(#offline) 화면은 남아 있는 데모보다 먼저다: 데모를 끝내고 첫 화면 쪽으로 간다
  const hash = location.hash
  if (st.mode === 'demo' && (hash.startsWith('#open=') || hash === '#offline' || hash.startsWith('#offline='))) {
    await exitDemo().catch(() => {})
    st = { ...st, mode: 'none', demoLoggedIn: false }
  }

  if (st.mode === 'demo') {
    try {
      const loadDemo = demoModules['../demo/index.ts']
      if (!loadDemo) throw new Error('이 빌드에는 데모가 들어 있지 않습니다')
      const [{ installDemo }, { BrowserRouter }, { default: App }] = await Promise.all([loadDemo(), import('react-router-dom'), import('../App')])
      await installDemo(st)
      root.render(
        <StrictMode>
          <BrowserRouter>
            <App />
          </BrowserRouter>
        </StrictMode>,
      )
      return
    } catch (e) {
      // 데모를 띄우지 못하면 빈 화면 대신 첫 화면으로 돌아간다
      console.error('[shell] demo', e)
      await exitDemo().catch(() => {})
      st = { ...st, mode: 'none', demoLoggedIn: false }
    }
  }

  root.render(
    <StrictMode>
      <Onboarding initial={st} />
    </StrictMode>,
  )
}

void boot()
