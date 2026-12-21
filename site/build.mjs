// Builds site/public HTML from one set of templates (src/render.mjs) and per-language strings (src/i18n/*.mjs).
// No dependencies: `node build.mjs`. Generated files are committed so `wrangler deploy` serves them as-is.
//
//   /, /en/, /ja/, /zh/                    home, per language
//   /pricing/, /en/pricing/, …             pricing, per language
//   /start/, /support/, /privacy/, /delete-account/, /open/  Korean-only pages; bodies live in src/pages/*.html
//   /404.html                              Korean + English
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LANGS, layout, home, pricing, notFound, prefix } from './src/render.mjs'

const root = dirname(fileURLToPath(import.meta.url))
const out = join(root, 'public')
const dict = Object.fromEntries(await Promise.all(LANGS.map(async (c) => [c, (await import(`./src/i18n/${c}.mjs`)).default])))

const written = []
async function emit(path, html) {
  const file = path.endsWith('.html') ? join(out, path) : join(out, path, 'index.html')
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, html)
  written.push(file.slice(root.length + 1))
}

for (const c of LANGS) {
  const t = dict[c]
  await emit(prefix(c), layout(t, {
    page: 'home', path: prefix(c), title: t.home.title, description: t.home.description,
    body: home(t), alt: (x) => prefix(x),
  }))
  const pp = `${prefix(c)}pricing/`
  await emit(pp, layout(t, {
    page: 'pricing', path: pp, title: t.pricing.title, description: t.pricing.description,
    body: pricing(t), alt: (x) => `${prefix(x)}pricing/`, current: 'pricing',
  }))
}

// Korean-only pages: content is hand-written HTML in src/pages, wrapped in the shared header/footer.
const docs = {
  start: { title: '설치 방법 · NASlack', description: '맥미니에 NASlack 서버를 설치하고 앱에 주소를 입력하기까지의 순서와, 폰에서 필요한 HTTPS 인증서 안내입니다.', current: 'install' },
  support: { title: '지원 · 문의 · NASlack', description: 'NASlack 앱 연결 문제와 자주 묻는 질문, 문의 연락처입니다.' },
  privacy: { title: '개인정보 처리방침 · NASlack', description: 'NASlack 앱은 사용자가 입력한 회사 서버 주소로만 연결하며, 앱 배포자는 메시지 · 파일 · 계정 정보를 받지 않습니다.' },
  'delete-account': { title: '계정 삭제 · Delete account · NASlack', description: 'NASlack 계정을 앱에서 직접 삭제하거나 회사 관리자에게 요청하는 방법입니다. How to delete your NASlack account.' },
  open: { title: '앱에서 열기 · NASlack', description: 'NASlack 초대 링크를 앱에서 엽니다.' },
}
for (const [name, meta] of Object.entries(docs)) {
  const body = await readFile(join(root, 'src/pages', `${name}.html`), 'utf8')
  await emit(`/${name}/`, layout(dict.ko, { page: 'doc', path: `/${name}/`, ...meta, body: body.replace(/\s+$/, '') }))
}

await emit('/404.html', layout(dict.ko, {
  page: '404', path: '/404.html', title: `${dict.ko.notFound.title} · NASlack`, description: dict.ko.notFound.p,
  body: notFound(dict.ko, dict.en),
}))

console.log(`built ${written.length} pages:\n  ${written.join('\n  ')}`)
