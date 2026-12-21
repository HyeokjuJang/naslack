import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { config } from '../config'
import { insert, parseJSON, q } from '../db'
import { audit, AuthUser } from '../lib/auth'
import { badRequest, forbidden, now } from '../lib/util'
import { settings } from './settings'
import { channelAccessible, internalDir, spaceRoot } from './storage'

/**
 * S3 호환 API 키.
 *  - Access Key ID 는 공개 식별자, Secret 은 처음 만들 때 한 번만 보여 준다.
 *  - S3 서명(SigV4)을 검증하려면 서버가 Secret 원문을 알아야 하므로 해시가 아니라
 *    data/secret.key 로 AES-256-GCM 암호화해 저장한다 (AWS·R2 도 같은 구조).
 *  - 키는 만든 사람의 권한을 넘지 못한다. 사람의 계정이 정지되면 키도 바로 막힌다.
 */

export interface ApiKeyRow {
  id: string
  user_id: string
  name: string
  secret_enc: string
  permission: 'read' | 'write'
  buckets: string | null
  created_at: number
  expires_at: number | null
  revoked_at: number | null
  revoked_by: string | null
  last_used_at: number | null
  last_ip: string | null
  requests: number
  bytes_in: number
  bytes_out: number
}

// ───────── 서버 키 / 암호화 ─────────

let masterKey: Buffer | null = null
function master(): Buffer {
  if (masterKey) return masterKey
  const p = path.join(config.dataDir, 'secret.key')
  if (!fs.existsSync(p)) fs.writeFileSync(p, crypto.randomBytes(32), { mode: 0o600 })
  const k = fs.readFileSync(p)
  if (k.length !== 32) throw new Error(`${p} 가 손상되었습니다 (32바이트가 아님)`)
  masterKey = k
  return k
}

export function encryptSecret(plain: string): string {
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', master(), iv)
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()])
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join(':')
}

export function decryptSecret(enc: string): string {
  const [v, iv, tag, ct] = enc.split(':')
  if (v !== 'v1') throw new Error('알 수 없는 키 형식')
  const d = crypto.createDecipheriv('aes-256-gcm', master(), Buffer.from(iv, 'base64'))
  d.setAuthTag(Buffer.from(tag, 'base64'))
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8')
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
function accessKeyId(): string {
  const bytes = crypto.randomBytes(17)
  return 'NAS' + [...bytes].map((b) => B32[b & 31]).join('')
}

// ───────── 버킷 = 드라이브 ─────────

export interface Bucket {
  name: string
  label: string
  /** 저장소 안 상대 경로 (users/<handle>, shared, channels/<id>) */
  root: string
  kind: 'user' | 'shared' | 'channel'
  createdAt: number
}

export const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/

/** 채널 버킷 이름: 이름이 영문 소문자/숫자/- 면 ch-<이름>, 아니면 ch-<id> */
export function channelBucketName(c: { id: string; name: string | null }) {
  const n = (c.name ?? '').toLowerCase()
  if (/^[a-z0-9][a-z0-9-]{0,50}[a-z0-9]$/.test(n)) return `ch-${n}`
  return `ch-${c.id.replace(/^[a-z]+_/, '').toLowerCase()}`
}

/** 이 사람이 접근할 수 있는 드라이브 (키 범위를 적용하기 전) */
export function bucketsForUser(user: AuthUser): Bucket[] {
  const me = q.get<{ created_at: number }>('SELECT created_at FROM users WHERE id=?', [user.id])
  const out: Bucket[] = [{ name: 'me', label: '내 드라이브', root: spaceRoot('user', user.id), kind: 'user', createdAt: me?.created_at ?? 0 }]
  if (user.role !== 'guest') out.push({ name: 'team', label: '팀 드라이브', root: 'shared', kind: 'shared', createdAt: me?.created_at ?? 0 })
  const chans = q.all<{ id: string; name: string | null; created_at: number }>(
    "SELECT id, name, created_at FROM channels WHERE kind IN ('public','private') AND archived=0 ORDER BY name",
  )
  for (const c of chans) {
    if (!channelAccessible(user, c.id)) continue
    out.push({ name: channelBucketName(c), label: `#${c.name}`, root: spaceRoot('channel', c.id), kind: 'channel', createdAt: c.created_at })
  }
  return out
}

/** 키 범위까지 적용한 버킷 목록 */
export function bucketsForKey(user: AuthUser, key: Pick<ApiKeyRow, 'buckets'>): Bucket[] {
  const all = bucketsForUser(user)
  const allowed = parseJSON<string[] | null>(key.buckets, null)
  return allowed ? all.filter((b) => allowed.includes(b.name)) : all
}

// ───────── 키 관리 ─────────

export const keyActive = (k: Pick<ApiKeyRow, 'revoked_at' | 'expires_at'>) => !k.revoked_at && (!k.expires_at || k.expires_at > now())

export function apiKeyDTO(k: ApiKeyRow & { owner_name?: string | null; owner_handle?: string | null }) {
  return {
    id: k.id,
    name: k.name,
    userId: k.user_id,
    ownerName: k.owner_name ?? null,
    ownerHandle: k.owner_handle ?? null,
    permission: k.permission,
    buckets: parseJSON<string[] | null>(k.buckets, null),
    createdAt: k.created_at,
    expiresAt: k.expires_at,
    revokedAt: k.revoked_at,
    lastUsedAt: k.last_used_at,
    lastIp: k.last_ip,
    requests: k.requests,
    bytesIn: k.bytes_in,
    bytesOut: k.bytes_out,
    active: keyActive(k),
  }
}

export function canUseApiKeys(user: AuthUser) {
  if (!settings().api.s3Enabled) return false
  if (user.role === 'visitor' || user.role === 'bot') return false
  if (user.role === 'guest' && !settings().api.allowGuests) return false
  return true
}

export function createApiKey(user: AuthUser, o: { name: string; permission: 'read' | 'write'; buckets: string[] | null; days: number | null }) {
  if (!settings().api.s3Enabled) throw forbidden('관리자가 S3 API 를 꺼 두었습니다')
  if (!canUseApiKeys(user)) throw forbidden('API 키를 만들 수 없는 계정입니다')
  const mine = bucketsForUser(user).map((b) => b.name)
  if (o.buckets) {
    if (!o.buckets.length) throw badRequest('드라이브를 하나 이상 고르세요')
    const bad = o.buckets.filter((b) => !mine.includes(b))
    if (bad.length) throw badRequest(`접근할 수 없는 드라이브입니다: ${bad.join(', ')}`)
  }
  const active = q.get<{ n: number }>('SELECT count(*) n FROM api_keys WHERE user_id=? AND revoked_at IS NULL', [user.id])!.n
  if (active >= 20) throw badRequest('API 키는 한 사람당 20개까지 만들 수 있습니다. 쓰지 않는 키를 끊으세요')
  const id = accessKeyId()
  const secret = crypto.randomBytes(30).toString('base64url')
  const row: ApiKeyRow = {
    id,
    user_id: user.id,
    name: o.name,
    secret_enc: encryptSecret(secret),
    permission: o.permission,
    buckets: o.buckets ? JSON.stringify([...new Set(o.buckets)]) : null,
    created_at: now(),
    expires_at: o.days ? now() + o.days * 86400_000 : null,
    revoked_at: null,
    revoked_by: null,
    last_used_at: null,
    last_ip: null,
    requests: 0,
    bytes_in: 0,
    bytes_out: 0,
  }
  insert('api_keys', row as any)
  audit(user.id, 'api.key.create', id, { name: o.name, permission: o.permission, buckets: o.buckets, days: o.days })
  return { key: apiKeyDTO(row), secret }
}

export function revokeApiKey(id: string, by: AuthUser) {
  const k = q.get<ApiKeyRow>('SELECT * FROM api_keys WHERE id=?', [id])
  if (!k) return null
  if (!k.revoked_at) {
    q.run('UPDATE api_keys SET revoked_at=?, revoked_by=? WHERE id=?', [now(), by.id, id])
    // 진행 중이던 멀티파트 업로드도 버린다
    for (const u of q.all<{ id: string }>('SELECT id FROM s3_uploads WHERE key_id=?', [id])) abortUploadFiles(u.id)
    audit(by.id, 'api.key.revoke', id, { owner: k.user_id, name: k.name })
  }
  return q.get<ApiKeyRow>('SELECT * FROM api_keys WHERE id=?', [id])!
}

/** 멀티파트 임시 파일 정리 (s3/server.ts 와 공유) */
export function s3PartsDir(uploadId: string) {
  // 저장소와 같은 디스크에 둬야 큰 파일을 합칠 때 내장 SSD 를 쓰지 않는다
  return internalDir('s3parts', uploadId)
}
export function abortUploadFiles(uploadId: string) {
  fs.rmSync(s3PartsDir(uploadId), { recursive: true, force: true })
  q.run('DELETE FROM s3_upload_parts WHERE upload_id=?', [uploadId])
  q.run('DELETE FROM s3_uploads WHERE id=?', [uploadId])
}

/** 사용 기록 (요청 수 / 받은·보낸 바이트 / 마지막 사용) */
export function touchApiKey(id: string, ip: string | null, bytesIn: number, bytesOut: number) {
  q.run('UPDATE api_keys SET requests=requests+1, bytes_in=bytes_in+?, bytes_out=bytes_out+?, last_used_at=?, last_ip=? WHERE id=?', [bytesIn, bytesOut, now(), ip, id])
}

/** 외부에서 S3 API 에 접속할 주소 */
export function s3Endpoint(): { url: string; lanOnly: boolean } | null {
  if (!config.s3Port) return null
  if (config.s3PublicUrl) return { url: config.s3PublicUrl.replace(/\/+$/, ''), lanOnly: false }
  const https = !!(process.env.TLS_CERT || process.env.HTTPS === '1' || process.env.HTTPS === 'true')
  if (config.publicUrl) {
    try {
      const u = new URL(config.publicUrl)
      return { url: `${u.protocol}//${u.hostname}:${config.s3Port}`, lanOnly: false }
    } catch {
      // 무시하고 LAN 주소로
    }
  }
  return { url: `${https ? 'https' : 'http'}://${config.lanIp}:${config.s3Port}`, lanOnly: true }
}
