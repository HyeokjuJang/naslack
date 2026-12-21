/**
 * 데모의 "내려받기" 대신 여는 미리보기 (lib/native.ts 의 demoHooks.preview).
 * 앱의 WebView 는 blob: · data: · 내장 파일을 내려받지 못해, 눌러도 아무 일이 없는 대신 파일 내용을 화면 위에 보여 준다.
 * 어느 화면에서 불러도 되도록 React 밖에서 직접 그린다.
 */
import { toast } from '../components/ui'
import type { DownloadableFile } from '../lib/native'
import { findFile } from './db'
import { isUpload } from './upload'
import { assetUrl, hasContent } from './urls'

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) => {
  const n = document.createElement(tag)
  n.className = className
  if (text !== undefined) n.textContent = text
  return n
}

let closeCurrent: (() => void) | null = null

/** 이미 열려 있는 파일 미리보기(FilePreview)가 같은 파일을 보여 주고 있는지: 그 창의 내려받기 링크로 알아본다 */
function alreadyShown(url: string) {
  for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>('div.fixed.inset-0 a[href]'))) {
    if (a.getAttribute('href') === url && a.querySelector('svg') && /\(.+\)/.test(a.textContent ?? '')) return true
  }
  return false
}

export function demoPreview(file: DownloadableFile) {
  const f = findFile(file.id)
  if (!f || f.isDir) return toast.info('데모에서는 파일을 내려받을 수 없습니다')
  if (!hasContent(f.id)) {
    if (isUpload(f.id)) return toast.info('데모: 화면을 다시 불러와 이 파일의 내용이 사라졌습니다')
    // 내용 없이 이름만 있는 예시 파일: 그림 · 글은 자리 그림 · 안내 글을 그대로 보여 준다
    if (f.kind !== 'image' && f.kind !== 'text') return toast.info('이름만 있는 예시 파일이라 데모에서는 열 수 없습니다')
  }
  const url = assetUrl('raw', f.id)
  if (f.kind === 'pdf' && /Android/i.test(navigator.userAgent)) return toast.info('데모에서는 이 기기에서 PDF를 열 수 없습니다')
  if (!['image', 'video', 'audio', 'pdf', 'text'].includes(f.kind)) return toast.info('데모에서는 이 형식의 파일을 내려받거나 열 수 없습니다')
  if (alreadyShown(url)) return toast.info('데모에서는 파일을 내려받을 수 없습니다. 지금 보이는 미리보기가 파일 내용입니다')

  closeCurrent?.()
  toast.info('데모에서는 내려받기 대신 미리보기를 엽니다')

  const root = el('div', 'fixed inset-0 z-[55] flex flex-col bg-slate-950/90')
  root.setAttribute('role', 'dialog')
  root.setAttribute('aria-modal', 'true')
  root.setAttribute('aria-label', `${f.name} 미리보기`)
  root.style.paddingTop = 'env(safe-area-inset-top)'
  root.style.paddingBottom = 'env(safe-area-inset-bottom)'

  const bar = el('div', 'flex items-center gap-3 px-4 py-3 text-white')
  const name = el('div', 'flex-1 min-w-0 truncate text-sm font-semibold', f.name)
  const close = el('button', 'shrink-0 h-9 px-3.5 rounded-md bg-white/15 hover:bg-white/25 text-sm font-medium', '닫기')
  close.type = 'button'
  bar.append(name, close)

  const body = el('div', 'flex-1 min-h-0 flex items-center justify-center p-4 overflow-auto')
  let media: HTMLMediaElement | null = null
  if (f.kind === 'image') {
    const img = el('img', 'max-w-full max-h-full object-contain')
    img.src = url
    img.alt = f.name
    body.append(img)
  } else if (f.kind === 'video') {
    const v = el('video', 'max-w-full max-h-full bg-black rounded')
    v.controls = true
    v.playsInline = true
    v.src = url
    body.append((media = v))
  } else if (f.kind === 'audio') {
    const a = el('audio', 'w-full max-w-md')
    a.controls = true
    a.src = assetUrl('audio', f.id)
    body.append((media = a))
  } else if (f.kind === 'pdf') {
    const frame = el('iframe', 'w-full h-full rounded bg-white')
    frame.src = url
    frame.title = f.name
    body.append(frame)
  } else {
    const pre = el('pre', 'w-full max-w-3xl max-h-full overflow-auto rounded bg-white p-4 text-xs text-slate-800 whitespace-pre-wrap', '불러오는 중…')
    body.append(pre)
    fetch(url)
      .then((r) => r.text())
      .then(
        (t) => (pre.textContent = t),
        () => (pre.textContent = '내용을 불러오지 못했습니다'),
      )
  }

  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return
    // 아래에 깔린 창까지 함께 닫히지 않게 한다
    e.stopImmediatePropagation()
    done()
  }
  const done = () => {
    media?.pause()
    window.removeEventListener('keydown', onKey, true)
    root.remove()
    if (closeCurrent === done) closeCurrent = null
  }
  closeCurrent = done
  close.onclick = done
  body.onclick = (e) => {
    if (e.target === body) done()
  }
  // 아래에 깔린 창(Modal)의 바깥 누름 닫기가 함께 돌지 않게 한다
  root.onmousedown = (e) => e.stopPropagation()
  window.addEventListener('keydown', onKey, true)

  root.append(bar, body)
  document.body.append(root)
  close.focus()
}
