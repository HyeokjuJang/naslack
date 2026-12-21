/**
 * 앱 셸 빌드 (app.html -> dist-app). Tauri 앱에 내장되는 화면이다:
 * 첫 화면(서버 주소 입력) · 서버 목록 · 연결 실패 화면 · 심사용 데모.
 * 서버에 실리는 일반 빌드(vite.config.ts -> dist)와는 완전히 따로다.
 *
 *   pnpm --filter web dev:app     http://localhost:5174 (Rust 없이 브라우저로 확인)
 *   pnpm --filter web build:app   web/dist-app
 */
import fs from 'node:fs'
import path from 'node:path'
import { defineConfig, loadEnv } from 'vite'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { DEFAULT_REVIEW_HASH } from './src/shell/reviewHash'

/** 내장 화면은 바깥 호스트에 접속할 수 없다. app/src-tauri/tauri.conf.json 의 csp 와 같은 값으로 유지한다. */
const CSP =
  "default-src 'self'; connect-src 'self' ipc: http://ipc.localhost blob: data:; img-src 'self' data: blob:; media-src 'self' blob: data: mediastream:; frame-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self'"

const ENTRY = 'app.html'

function shell(reviewHash: string): Plugin {
  let outDir = ''
  let building = false
  return {
    name: 'naslack-app-shell',
    configResolved(c) {
      outDir = path.resolve(c.root, c.build.outDir)
      building = c.command === 'build'
      // 심사용 계정이 빠지거나 잘못된 해시로 스토어에 올라가지 않게 한다 (빌드 mode 와 상관없이).
      // 값은 sha256 hex 64자여야 한다: "sha256:" 머리말, shasum 출력의 " -", 잘린 값은 로그인이 영영 실패한다.
      if (building && !/^[0-9a-f]{64}$/i.test(reviewHash)) {
        throw new Error(
          reviewHash
            ? `VITE_REVIEW_HASH 가 올바르지 않습니다 (${reviewHash.length}자). sha256 hex 64자만 넣고 다시 빌드하세요 (app/README.md).`
            : 'VITE_REVIEW_HASH 가 비어 있습니다. 심사용 계정의 해시(sha256 hex 64자)를 넣고 다시 빌드하세요 (app/README.md).',
        )
      }
    },
    // 개발 서버: 파일이 아닌 경로(/login, /c/… 등)는 모두 app.html 로 보낸다. Vite 기본값은 index.html(일반 웹 진입점)이라 직접 바꾼다.
    configureServer(server) {
      // 개발용 주소 확인: 브라우저는 다른 출처인 서버의 /api/app-info 를 읽지 못하므로 (서버가 CORS 를 열지 않는다) 여기서 대신 받아 온다.
      // 앱에서는 Rust 가 하는 일이다. 주소 확인에 쓰는 두 경로만 받고, 빌드에는 들어가지 않는다.
      server.middlewares.use('/__probe', (req, res) => {
        const send = (status: number, body: string) => {
          res.statusCode = status
          res.setHeader('content-type', 'application/json')
          res.setHeader('cache-control', 'no-store')
          res.end(body)
        }
        let target: URL
        try {
          target = new URL(new URL(req.url ?? '', 'http://localhost').searchParams.get('url') ?? '')
        } catch {
          return send(400, '{"error":"bad url"}')
        }
        const allowed = (target.protocol === 'http:' || target.protocol === 'https:') && (target.pathname === '/api/app-info' || target.pathname === '/api/auth/status') && !target.search
        if (req.method !== 'GET' || !allowed) return send(400, '{"error":"bad url"}')
        fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
          .then(async (r) => send(r.status === 502 ? 500 : r.status, await r.text()))
          .catch(() => send(502, '{"error":"unreachable"}'))
      })
      server.middlewares.use((req, _res, next) => {
        const url = req.url ?? '/'
        const p = url.split('?')[0]
        const accept = req.headers.accept ?? ''
        const html = !accept || accept.includes('text/html') || accept.includes('*/*')
        const internal = p.startsWith('/@') || p.startsWith('/src/') || p.startsWith('/node_modules/')
        if ((req.method === 'GET' || req.method === 'HEAD') && html && !internal && (p === '/index.html' || !path.extname(p))) {
          req.url = `/${ENTRY}${url.slice(p.length)}`
        }
        next()
      })
    },
    transformIndexHtml() {
      if (!building) return
      return [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: CSP }, injectTo: 'head-prepend' }]
    },
    // Tauri 는 index.html 을 찾는다
    closeBundle() {
      if (!building) return
      const from = path.join(outDir, ENTRY)
      if (fs.existsSync(from)) fs.renameSync(from, path.join(outDir, 'index.html'))
    },
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  return {
    plugins: [react(), tailwindcss(), shell((env.VITE_REVIEW_HASH || DEFAULT_REVIEW_HASH).trim())],
    server: {
      // 휴대폰 개발 빌드(tauri ios/android dev)는 TAURI_DEV_HOST 로 이 서버에 붙는다
      host: process.env.TAURI_DEV_HOST || 'localhost',
      port: 5174,
      strictPort: true,
      // /api 프록시 없음: 내장 화면은 서버와 같은 origin 이 아니다
    },
    build: {
      outDir: 'dist-app',
      emptyOutDir: true,
      chunkSizeWarningLimit: 2000,
      rollupOptions: { input: ENTRY },
    },
  }
})
