/**
 * 휴대폰 앱(mobile/)에 넣는 데모 화면 빌드 (embed.html -> dist-embed/demo.html).
 * 데모 모드의 WebView 화면(캘린더 · 프로젝트 · 근태 등)이 서버 없이 이 파일 하나를 연다.
 * 서버에 실리는 일반 빌드(vite.config.ts -> dist) · 데스크톱 앱 셸 빌드(vite.app.config.ts -> dist-app)와는 완전히 따로다.
 *
 *   pnpm --filter web build:embed   web/dist-embed/demo.html
 *
 * 결과는 HTML 파일 하나다: JS · CSS · 데모 그림 · 영상 · PDF 를 모두 안에 넣는다 (data: 주소).
 * 앱은 `window.__NASLACK_APP__ = { platform, appVersion, bridge: 3, embedded: true, initialPath: '/calendar' }` 를 심고
 * 이 파일을 연다 (또는 `demo.html#/calendar`). 바깥으로는 아무 연결도 하지 않는다 (아래 CSP).
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { defineConfig } from 'vite'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const ENTRY = 'embed.html'
const OUT_NAME = 'demo.html'

/**
 * 스크립트는 빌드한 내용의 해시로만 허용하고, 나머지는 파일 안(data: · blob:)과 카메라 · 마이크(mediastream:)만 연다.
 * connect-src 에 'self' 도 없다: 데모는 fetch · 소켓을 쓰지 않는다 (blob: · data: 읽기만).
 */
const csp = (scriptHash: string) =>
  [
    "default-src 'none'",
    `script-src '${scriptHash}'`,
    "style-src 'unsafe-inline'",
    'img-src data: blob:',
    'media-src data: blob: mediastream:',
    'connect-src data: blob:',
    'frame-src data: blob:',
    'worker-src blob:',
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ')

/** `<script>` 안에 넣어도 HTML 파서가 스크립트를 일찍 끝내거나 주석 상태로 들어가지 않게 한다 (문자열 · 정규식 안에서 뜻이 같다) */
const scriptSafe = (js: string) => js.replace(/<(\/?script|!--)/gi, '\\x3C$1')

/** 모든 묶음을 HTML 하나에 넣는 작은 플러그인 (새 의존성 없이) */
function singleFile(): Plugin {
  let outDir = ''
  return {
    name: 'naslack-embed-single-file',
    apply: 'build',
    enforce: 'post',
    configResolved(c) {
      outDir = path.resolve(c.root, c.build.outDir)
    },
    // order: 'post' — Vite 가 묶음을 마무리한 뒤(__VITE_PRELOAD__ 자리 채우기 등)에 넣어야 한다
    generateBundle: {
      order: 'post',
      handler(_opts, bundle) {
        const html = Object.values(bundle).find((b) => b.type === 'asset' && b.fileName.endsWith('.html'))
        if (!html || html.type !== 'asset') throw new Error('embed: HTML 이 없습니다')
        let doc = String(html.source)
        const inlined = new Set<string>()
        const scripts: string[] = []

        doc = doc.replace(/<script\b[^>]*\bsrc="(?:\.?\/)?([^"]+)"[^>]*><\/script>\s*/g, (_m, file: string) => {
          const chunk = bundle[file]
          if (!chunk || chunk.type !== 'chunk') throw new Error(`embed: 스크립트 ${file} 를 찾지 못했습니다`)
          inlined.add(file)
          scripts.push(scriptSafe(chunk.code))
          return ''
        })
        doc = doc.replace(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="(?:\.?\/)?([^"]+)"[^>]*>\s*/g, (_m, file: string) => {
          const css = bundle[file]
          if (!css || css.type !== 'asset') throw new Error(`embed: 스타일 ${file} 를 찾지 못했습니다`)
          inlined.add(file)
          return `<style>${String(css.source).replace(/<\/style/gi, '\\3C/style')}</style>\n`
        })
        doc = doc.replace(/<link\b[^>]*\brel="modulepreload"[^>]*>\s*/g, '')

        const left = Object.keys(bundle).filter((f) => f !== html.fileName && !inlined.has(f))
        if (left.length) throw new Error(`embed: 한 파일에 넣지 못한 묶음이 있습니다: ${left.join(', ')}`)
        if (scripts.length !== 1) throw new Error(`embed: 스크립트가 ${scripts.length}개입니다 (1개여야 합니다)`)

        const code = scripts[0]
        const hash = `sha256-${crypto.createHash('sha256').update(code, 'utf8').digest('base64')}`
        doc = doc.replace('<meta charset="UTF-8" />', `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${csp(hash)}" />`)
        // 화면을 다 읽은 뒤 실행되도록 body 끝에 둔다 (모듈 스크립트라 어차피 미뤄진다)
        doc = doc.replace('</body>', () => `<script type="module">${code}</script>\n  </body>`)

        for (const f of Object.keys(bundle)) delete bundle[f]
        this.emitFile({ type: 'asset', fileName: OUT_NAME, source: doc })
      },
    },
    closeBundle() {
      const f = path.join(outDir, OUT_NAME)
      if (fs.existsSync(f)) console.log(`\nembed: ${path.relative(process.cwd(), f)} ${(fs.statSync(f).size / 1024 / 1024).toFixed(2)} MB`)
    },
  }
}

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss(), singleFile()],
    // 앱이 file: · 임의의 baseUrl 로 열어도 상대 경로로 풀리게 (실제로는 모두 안에 들어가 바깥 주소가 남지 않는다)
    base: './',
    // public/ (서비스 워커 · 아이콘 등)은 넣지 않는다: 데모 화면은 demo.html 하나뿐이다
    publicDir: false,
    build: {
      outDir: 'dist-embed',
      emptyOutDir: true,
      chunkSizeWarningLimit: 10000,
      // 데모 그림 · 영상 · PDF 까지 모두 data: 주소로 넣는다
      assetsInlineLimit: () => true,
      cssCodeSplit: false,
      modulePreload: false,
      rollupOptions: {
        input: ENTRY,
        output: { codeSplitting: false },
      },
    },
  }
})
