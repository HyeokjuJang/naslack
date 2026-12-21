// 릴리스·라이선스 도구 공용 (저장소에는 공개키만, 비밀키는 ~/.naslack/keys 에만 둔다)
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const KEY_DIR = process.env.NASLACK_KEYS ?? path.join(os.homedir(), '.naslack', 'keys')
export const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..')
export const BUCKET = 'naslack-releases'
export const WORKER_DIR = path.join(ROOT, 'update-server')

export function privateKey(name) {
  const p = path.join(KEY_DIR, `${name}.key`)
  if (!fs.existsSync(p)) throw new Error(`${p} 가 없습니다. 먼저 node tools/release/keygen.mjs 를 실행하세요`)
  return crypto.createPrivateKey(fs.readFileSync(p))
}

export const b64url = (buf) => Buffer.from(buf).toString('base64url')

/** 라이선스: NASLACK1.<본문 base64url>.<서명 base64url> */
export function signLicense(payload) {
  const body = b64url(JSON.stringify(payload))
  const sig = crypto.sign(null, Buffer.from(`NASLACK1.${body}`), privateKey('license'))
  return `NASLACK1.${body}.${b64url(sig)}`
}

/** 릴리스 서명 대상 문자열 (서버 updater.ts 와 같아야 한다) */
export const releaseMessage = (version, sha256) => `naslack-release:${version}:${sha256}`
