// 서명 키 만들기 (한 번만). 비밀키는 ~/.naslack/keys 에, 공개키는 화면에 출력한다.
//   node tools/release/keygen.mjs
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { KEY_DIR } from './lib.mjs'

fs.mkdirSync(KEY_DIR, { recursive: true, mode: 0o700 })
for (const name of ['release', 'license']) {
  const file = path.join(KEY_DIR, `${name}.key`)
  if (fs.existsSync(file)) {
    console.log(`${name}: 이미 있음 (${file})`)
  } else {
    const { privateKey } = crypto.generateKeyPairSync('ed25519')
    fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
    console.log(`${name}: 새로 만듦 (${file})`)
  }
  const pub = crypto.createPublicKey(fs.readFileSync(file))
  const raw = pub.export({ type: 'spki', format: 'der' }).subarray(-32)
  console.log(`  공개키(raw base64): ${raw.toString('base64')}`)
}
console.log('\n※ 비밀키를 잃어버리면 기존 설치본이 새 릴리스를 믿지 못합니다. 안전한 곳에 따로 백업해 두세요.')
