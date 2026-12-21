/**
 * 데모에 내장하는 그림 · 파일.
 * - ASSETS: 번들에 넣은 파일 주소 (예: `import shot from './shot.webp'` 뒤 ASSETS.shot = shot). db.fileSrc 에서 `asset:shot` 으로 가리킨다.
 * - *Svg(): 파일 없이 그려 내는 SVG data: 주소 (아바타, 미리보기, 이모지)
 * 이 파일은 db 를 import 하지 않는다 (seed 가 가져다 쓴다). 파일 id → 주소는 ../urls.ts 가 푼다.
 */

import bannerA from './banner-a.webp'
import bannerB from './banner-b.webp'
import brandGuide from './brand-guide.pdf'
import icons from './icons.webp'
import logoVariants from './logo-variants.webp'
import memo from './memo.m4a'
import onboardingDraft from './onboarding-draft.webp'
import palette from './palette.webp'
import shoot1 from './shoot-1.webp'
import shoot2 from './shoot-2.webp'
import shoot3 from './shoot-3.webp'
import sketch from './sketch.webp'
import transitionPoster from './transition-poster.webp'
import transition from './transition.mp4'
import usabilityNotes from './usability-notes.txt'
// 영어 데모(휴대폰 앱의 영어 화면)용: 글자가 든 그림의 영어판 (DEMO_LANG=en python3 make-assets.py). seed/en.ts 의 ASSET_EN 이 가리킨다
import bannerAEn from './banner-a-en.webp'
import bannerBEn from './banner-b-en.webp'
import iconsEn from './icons-en.webp'
import logoVariantsEn from './logo-variants-en.webp'
import onboardingDraftEn from './onboarding-draft-en.webp'
import paletteEn from './palette-en.webp'
import shoot1En from './shoot-1-en.webp'
import shoot2En from './shoot-2-en.webp'
import shoot3En from './shoot-3-en.webp'
import sketchEn from './sketch-en.webp'

/**
 * 키 → 번들된 파일 주소. 모두 이 프로젝트에서 직접 그려 만든 것이다 (도형 · 글자 · 합성음. 실제 사람 · 상표 · 남의 저작물 없음).
 * 만드는 법은 같은 폴더의 make-assets.py 에 있다.
 */
export const ASSETS: Record<string, string> = {
  /** 온보딩 화면 시안 (휴대폰 세 대) 1280x820 */
  onboardingDraft,
  /** 온보딩 일러스트 스케치 1200x800 */
  sketch,
  /** 제품 촬영 컷 1200x800 */
  shoot1,
  shoot2,
  shoot3,
  /** 상세 페이지 배너 1400x560 */
  bannerA,
  bannerB,
  /** 로고 변형안 · 색상 팔레트 1280x640 */
  logoVariants,
  palette,
  /** 아이콘 세트 1280x720 */
  icons,
  /** 온보딩 전환 효과 녹화: 6초, 1280x720, H.264 + AAC */
  transition,
  transitionPoster,
  /** 9초짜리 소리 (AAC). 말소리가 아니라 합성한 멜로디다 */
  memo,
  /** 브랜드 가이드 3쪽 */
  brandGuide,
  /** 사용성 테스트 메모 (글) */
  usabilityNotes,
  /** 영어판 (크기는 한국어판과 같다) */
  onboardingDraftEn,
  sketchEn,
  shoot1En,
  shoot2En,
  shoot3En,
  bannerAEn,
  bannerBEn,
  logoVariantsEn,
  paletteEn,
  iconsEn,
}

/** 번들된 그림 · 영상의 크기 (seed 가 media 를 채울 때 쓴다) */
export const ASSET_INFO: Record<string, { size: number; width?: number; height?: number; duration?: number }> = {
  onboardingDraft: { size: 22918, width: 1280, height: 820 },
  sketch: { size: 12970, width: 1200, height: 800 },
  shoot1: { size: 7156, width: 1200, height: 800 },
  shoot2: { size: 7658, width: 1200, height: 800 },
  shoot3: { size: 6942, width: 1200, height: 800 },
  bannerA: { size: 13178, width: 1400, height: 560 },
  bannerB: { size: 11068, width: 1400, height: 560 },
  logoVariants: { size: 14608, width: 1280, height: 640 },
  palette: { size: 11848, width: 1280, height: 640 },
  icons: { size: 14312, width: 1280, height: 720 },
  transition: { size: 151531, width: 1280, height: 720, duration: 6 },
  memo: { size: 62989, duration: 9 },
  brandGuide: { size: 141399 },
  usabilityNotes: { size: 982 },
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

export const svgDataUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`

/** 색을 조금 어둡게 (#rrggbb) */
function shade(hex: string, k: number) {
  const n = parseInt(hex.replace('#', ''), 16)
  const f = (v: number) => Math.max(0, Math.min(255, Math.round(v * k)))
  return `#${[f((n >> 16) & 255), f((n >> 8) & 255), f(n & 255)].map((v) => v.toString(16).padStart(2, '0')).join('')}`
}

/** 사람 아바타: 색 바탕에 단순한 얼굴 모양 */
export function avatarSvg(name: string, color = '#6366f1') {
  const dark = shade(color, 0.72)
  return svgDataUrl(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><title>${esc(name)}</title>` +
      `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${color}"/><stop offset="1" stop-color="${dark}"/></linearGradient></defs>` +
      `<rect width="96" height="96" fill="url(#g)"/>` +
      `<circle cx="48" cy="38" r="17" fill="#fff" fill-opacity=".92"/>` +
      `<path d="M14 96c2-22 16-33 34-33s32 11 34 33z" fill="#fff" fill-opacity=".92"/></svg>`,
  )
}

/** 사진 · 문서 자리에 쓰는 그림: 부드러운 바탕 + 도형 + 글자 */
export function thumbSvg(label: string, color = '#4f46e5', w = 960, h = 640) {
  const dark = shade(color, 0.55)
  const text = esc(label.length > 28 ? `${label.slice(0, 27)}…` : label)
  return svgDataUrl(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">` +
      `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${color}"/><stop offset="1" stop-color="${dark}"/></linearGradient></defs>` +
      `<rect width="${w}" height="${h}" fill="url(#g)"/>` +
      `<circle cx="${w * 0.8}" cy="${h * 0.24}" r="${h * 0.22}" fill="#fff" fill-opacity=".12"/>` +
      `<circle cx="${w * 0.16}" cy="${h * 0.86}" r="${h * 0.34}" fill="#fff" fill-opacity=".08"/>` +
      `<rect x="${w * 0.1}" y="${h * 0.3}" width="${w * 0.46}" height="${h * 0.08}" rx="${h * 0.04}" fill="#fff" fill-opacity=".85"/>` +
      `<rect x="${w * 0.1}" y="${h * 0.44}" width="${w * 0.62}" height="${h * 0.05}" rx="${h * 0.025}" fill="#fff" fill-opacity=".45"/>` +
      `<rect x="${w * 0.1}" y="${h * 0.53}" width="${w * 0.52}" height="${h * 0.05}" rx="${h * 0.025}" fill="#fff" fill-opacity=".45"/>` +
      `<text x="${w * 0.1}" y="${h * 0.8}" font-family="system-ui,-apple-system,'Apple SD Gothic Neo','Noto Sans KR',sans-serif" font-size="${Math.round(h * 0.07)}" font-weight="700" fill="#fff">${text}</text></svg>`,
  )
}

/** 커스텀 이모지: 둥근 바탕에 글자 하나 */
export function emojiSvg(text: string, bg = '#4f46e5', fg = '#fff') {
  return svgDataUrl(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="${bg}"/>` +
      `<text x="32" y="33" text-anchor="middle" dominant-baseline="central" font-family="system-ui,-apple-system,'Apple SD Gothic Neo','Noto Sans KR',sans-serif" font-size="${text.length > 1 ? 24 : 34}" font-weight="800" fill="${fg}">${esc(text)}</text></svg>`,
  )
}

/** 글 파일 내용을 data: 주소로 */
export const textDataUrl = (text: string, mime = 'text/plain') => `data:${mime};charset=utf-8,${encodeURIComponent(text)}`

// ───────── 이번 실행에서만 살아 있는 주소 (올린 파일의 blob:) ─────────
const runtime = new Map<string, string>()
/** 키는 db.fileSrc 와 같은 규칙 (파일 id, `${id}#thumb` …). 화면을 다시 불러오면 사라진다 */
export const registerBlob = (key: string, url: string) => void runtime.set(key, url)
export const runtimeUrl = (key: string) => runtime.get(key)

/** db.fileSrc 값(`asset:<키>` · data: · blob:) → 실제 주소. 모르는 값이면 null */
export function resolveSrc(src: string | null | undefined): string | null {
  if (!src) return null
  if (src.startsWith('asset:')) return ASSETS[src.slice(6)] ?? null
  if (src.startsWith('data:') || src.startsWith('blob:')) return src
  return null
}
