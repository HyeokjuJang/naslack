/**
 * 휴대폰 앱에 넣는 데모 화면 (embed.html -> dist-embed/demo.html, `pnpm --filter web build:embed`).
 * 서버 없이 내장 예시 데이터로, 로그인된 상태 · 끼워 넣은 화면(위 · 옆 · 아래 바 없음) · bridge 3 으로 바로 시작한다.
 * 주소(file: · about: 등)와 상관없이 돌도록 화면 이동은 메모리 라우터가 맡는다. 바깥으로는 아무 연결도 하지 않는다.
 */
import { initialPath, pathFromHash } from './env'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import '../index.css'
import App from '../App'
import { installDemo } from '../demo'
import { native } from '../lib/native'

async function boot() {
  await installDemo({ mode: 'demo', demoLoggedIn: true })
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <MemoryRouter initialEntries={[initialPath]}>
        <App />
      </MemoryRouter>
    </StrictMode>,
  )
  // 앱이 같은 화면에서 다른 경로를 열 때: location.hash = '#/projects'
  window.addEventListener('hashchange', () => {
    const p = pathFromHash(location.hash)
    if (p) window.dispatchEvent(new CustomEvent('naslack:navigate', { detail: p }))
  })
  void native.appReady()
}

void boot()
