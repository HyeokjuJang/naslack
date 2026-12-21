// 릴리스 만들기: 빌드 → 묶기 → 서명 → R2 업로드 → index.json 갱신 → git 태그
//   node tools/release/release.mjs 0.2.0 [--notes "바뀐 점"] [--min-version 0.1.5] [--allow-dirty]
// 노트를 안 주면 지난 태그 이후 커밋 제목으로 만든다.
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { BUCKET, ROOT, WORKER_DIR, privateKey, releaseMessage } from './lib.mjs'

const { values: a, positionals } = parseArgs({
  allowPositionals: true,
  options: { notes: { type: 'string' }, 'min-version': { type: 'string' }, 'allow-dirty': { type: 'boolean' }, 'skip-build': { type: 'boolean' } },
})
const version = positionals[0]
if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error('버전을 x.y.z 로 주세요 (예: 0.2.0)')

const sh = (cmd, args, opts = {}) => (execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...opts }) ?? '').toString().trim()
const wrangler = (args, opts = {}) => sh('npx', ['wrangler', ...args], { cwd: WORKER_DIR, ...opts })
const cmp = (x, y) => {
  const p = x.split('.').map(Number), q = y.split('.').map(Number)
  for (let i = 0; i < 3; i++) if (p[i] !== q[i]) return p[i] - q[i]
  return 0
}

// 0) 작업 트리 확인: 커밋 안 된 코드가 릴리스에 섞이지 않게
const dirty = sh('git', ['status', '--porcelain'])
if (dirty && !a['allow-dirty']) {
  console.error('커밋하지 않은 변경이 있습니다. 커밋한 뒤 다시 하거나 --allow-dirty 를 붙이세요.\n' + dirty)
  process.exit(1)
}

// 1) 기존 릴리스 목록
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'naslack-release-'))
const idxFile = path.join(tmp, 'index.json')
let index = { releases: [] }
try {
  wrangler(['r2', 'object', 'get', `${BUCKET}/index.json`, '--remote', '--file', idxFile], { stdio: 'ignore' })
  index = JSON.parse(fs.readFileSync(idxFile, 'utf8'))
} catch {
  console.log('index.json 이 아직 없습니다 (첫 릴리스)')
}
const newest = index.releases.map((r) => r.version).sort(cmp).pop()
if (newest && cmp(version, newest) <= 0) throw new Error(`${version} 은 이미 올라간 최신 버전(${newest})보다 높아야 합니다`)

// 2) 버전 적고 빌드
const pkgFile = path.join(ROOT, 'package.json')
const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
pkg.version = version
fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n')
if (!a['skip-build']) sh('pnpm', ['build'], { stdio: 'inherit' })

// 3) 묶기: 실행에 필요한 것만 (소스·data·node_modules 제외. 설치본에서 pnpm install 로 의존성을 받는다)
const SHIP = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'server/package.json', 'server/dist', 'web/package.json', 'web/dist', 'scripts']
const stage = path.join(tmp, 'stage')
for (const p of SHIP) {
  const src = path.join(ROOT, p)
  if (!fs.existsSync(src)) throw new Error(`${p} 가 없습니다`)
  fs.cpSync(src, path.join(stage, p), { recursive: true })
}
const file = `naslack-${version}.tgz`
const tgz = path.join(tmp, file)
sh('tar', ['-czf', tgz, '-C', stage, ...SHIP], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
const buf = fs.readFileSync(tgz)
const sha256 = crypto.createHash('sha256').update(buf).digest('hex')
const signature = crypto.sign(null, Buffer.from(releaseMessage(version, sha256)), privateKey('release')).toString('base64')

// 4) 노트
let notes = a.notes
if (!notes) {
  let range = []
  try {
    range = [`${sh('git', ['describe', '--tags', '--abbrev=0', '--match', 'v*'])}..HEAD`]
  } catch {
    range = ['-n', '20']
  }
  notes = sh('git', ['log', '--pretty=- %s', ...range]) || '- 자잘한 수정'
}

// 5) 올리기 (묶음 먼저, 목록은 마지막에: 목록에 있는데 파일이 없는 순간이 없게)
wrangler(['r2', 'object', 'put', `${BUCKET}/releases/${file}`, '--remote', '--file', tgz, '--content-type', 'application/gzip'], { stdio: 'inherit' })
const rel = { version, publishedAt: Date.now(), file, size: buf.length, sha256, signature, notes, ...(a['min-version'] ? { minVersion: a['min-version'] } : {}) }
index.releases.push(rel)
fs.writeFileSync(idxFile, JSON.stringify(index, null, 2))
wrangler(['r2', 'object', 'put', `${BUCKET}/index.json`, '--remote', '--file', idxFile, '--content-type', 'application/json'], { stdio: 'inherit' })

// 커밋 안 된 코드로 만든 릴리스는 태그가 실제 내용과 달라지므로 태그를 달지 않는다
if (!dirty) {
  try {
    sh('git', ['tag', `v${version}`])
  } catch {
    console.warn(`git 태그 v${version} 를 만들지 못했습니다 (이미 있을 수 있음)`)
  }
} else console.warn('커밋 안 된 변경이 있어 git 태그는 달지 않았습니다')
fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n✅ ${file} 올림 (${(buf.length / 1024 / 1024).toFixed(1)}MB, sha256 ${sha256.slice(0, 12)}…)`)
console.log(`   package.json 버전을 ${version} 으로 바꿨습니다. 커밋해 두세요.`)
