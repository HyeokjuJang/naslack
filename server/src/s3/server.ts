import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import zlib from 'node:zlib'
import { Readable, Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { config } from '../config'
import { q } from '../db'
import { audit, type AuthUser } from '../lib/auth'
import { newId, now } from '../lib/util'
import { settings } from '../services/settings'
import {
  abortUploadFiles,
  type ApiKeyRow,
  type Bucket,
  bucketsForKey,
  bucketsForUser,
  canUseApiKeys,
  decryptSecret,
  keyActive,
  s3PartsDir,
  touchApiKey,
} from '../services/apiKeys'
import { abs, canRead, canWrite, canWriteDir, ensureDirs, type FileRow, getFileByPath, likePrefix, moveIntoStorage, registerFile, tmpDir } from '../services/storage'
import {
  AwsChunkedDecoder,
  type AuthInfo,
  checkTime,
  EMPTY_SHA256,
  parseAuth,
  parseQuery,
  S3Error,
  STREAMING_SIGNED,
  STREAMING_SIGNED_TRAILER,
  STREAMING_UNSIGNED_TRAILER,
  UNSIGNED_PAYLOAD,
  uriEncode,
  verifySignature,
} from './sigv4'

/**
 * S3 호환 API (Cloudflare R2 처럼 aws CLI / rclone / Cyberduck / S3 SDK 로 쓸 수 있다).
 *  - 경로 방식(path-style): https://<주소>:<S3_PORT>/<버킷>/<키>
 *  - 버킷 = 드라이브: me(내 드라이브), team(팀 드라이브), ch-<채널>(채널 파일)
 *  - 키는 만든 사람의 NASlack 권한을 넘지 못한다. 지운 파일은 휴지통으로 간다.
 * 지원: ListBuckets, Head/Get/List(v1·v2) Objects, Put/Copy/Delete(Objects), 멀티파트 업로드, 미리 서명 URL
 */

const XMLNS = 'http://s3.amazonaws.com/doc/2006-03-01/'
const EMPTY_MD5 = 'd41d8cd98f00b204e9800998ecf8427e'
const MAX_XML = 2 * 1024 * 1024
const MAX_META = 2048

interface Ctx {
  req: http.IncomingMessage
  res: http.ServerResponse
  reqId: string
  method: string
  rawPath: string
  query: [string, string][]
  qs: Map<string, string>
  bucketName: string
  objectKey: string
  ip: string | null
  auth?: AuthInfo
  key?: ApiKeyRow
  user?: AuthUser
  secret?: string
  signingKey?: Buffer
  /** 서명에 들어간 본문 해시 (null 이면 본문을 받은 뒤 검증) */
  payloadHash: string | null
  /** 서명을 확인했는지 (본문 해시가 서명에 들어가면 본문을 받은 뒤에 확인된다) */
  verified: boolean
  /** 서명 검증 때문에 먼저 받아 둔 작은 본문 */
  body?: Buffer
  bytesIn: number
  bytesOut: number
}

// ───────── 응답 ─────────

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!)
const unesc = (s: string) =>
  s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (m, e: string) => {
    const map: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
    if (map[e.toLowerCase()]) return map[e.toLowerCase()]
    const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
    return Number.isFinite(code) ? String.fromCodePoint(code) : m
  })
const iso = (ms: number) => new Date(ms).toISOString()

function baseHeaders(ctx: Ctx): Record<string, string> {
  return { 'x-amz-request-id': ctx.reqId, 'x-amz-id-2': ctx.reqId, server: 'NASlack' }
}

function sendXml(ctx: Ctx, status: number, xml: string) {
  const body = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>\n${xml}`, 'utf8')
  ctx.res.writeHead(status, { ...baseHeaders(ctx), 'content-type': 'application/xml', 'content-length': String(body.length) })
  ctx.res.end(ctx.method === 'HEAD' ? undefined : body)
  ctx.bytesOut += body.length
}

function sendEmpty(ctx: Ctx, status: number, headers: Record<string, string> = {}) {
  ctx.res.writeHead(status, { ...baseHeaders(ctx), 'content-length': '0', ...headers })
  ctx.res.end()
}

function sendError(ctx: Ctx, e: unknown) {
  let err: S3Error
  if (e instanceof S3Error) err = e
  else {
    console.error('[s3]', e)
    err = new S3Error('InternalError', '서버 내부 오류가 발생했습니다', 500)
  }
  if (ctx.res.headersSent) {
    ctx.res.destroy()
    return
  }
  const resource = ctx.rawPath
  if (ctx.method === 'HEAD') return sendEmpty(ctx, err.status, { 'x-amz-error-code': err.code })
  sendXml(ctx, err.status, `<Error><Code>${esc(err.code)}</Code><Message>${esc(err.message)}</Message><Resource>${esc(resource)}</Resource><RequestId>${ctx.reqId}</RequestId></Error>`)
}

const denied = (m = '권한이 없습니다') => new S3Error('AccessDenied', m, 403)

// ───────── 인증 ─────────

function userById(id: string): AuthUser | null {
  const u = q.get<AuthUser & { active: number }>('SELECT id, handle, name, email, role, timezone, active FROM users WHERE id=?', [id])
  if (!u || !u.active || u.role === 'visitor' || u.role === 'bot') return null
  const { active, ...user } = u
  return user
}

const BODYLESS = new Set(['GET', 'HEAD', 'DELETE', 'OPTIONS'])

function authenticate(ctx: Ctx) {
  const info = parseAuth(ctx.req.headers, ctx.query)
  if (!info) throw denied('인증 정보가 없습니다. Access Key 와 Secret Key 로 서명한 요청만 받습니다')
  const key = q.get<ApiKeyRow>('SELECT * FROM api_keys WHERE id=?', [info.accessKeyId])
  if (!key || !keyActive(key)) throw new S3Error('InvalidAccessKeyId', '없거나 끊긴 Access Key 입니다', 403)
  const user = userById(key.user_id)
  if (!user || !canUseApiKeys(user)) throw denied('이 키를 만든 계정은 지금 API 를 쓸 수 없습니다')
  checkTime(info)
  ctx.auth = info
  ctx.key = key
  ctx.user = user
  ctx.secret = decryptSecret(key.secret_enc)
  if (info.mode === 'query' || info.version === 2) ctx.payloadHash = UNSIGNED_PAYLOAD
  else {
    const h = String(ctx.req.headers['x-amz-content-sha256'] ?? '')
    ctx.payloadHash = h || (BODYLESS.has(ctx.method) ? EMPTY_SHA256 : null)
  }
  if (ctx.payloadHash !== null) {
    ctx.signingKey = verifySignature(signed(ctx), info, ctx.secret, ctx.payloadHash)
    ctx.verified = true
  }
}

const signed = (ctx: Ctx) => ({ method: ctx.method, rawPath: ctx.rawPath, query: ctx.query, headers: ctx.req.headers })

// ───────── 본문 받기 ─────────

interface Received {
  size: number
  md5: string
}

/**
 * 본문을 파일(또는 메모리)로 받으면서 해시를 계산하고 모두 검증한다.
 * 검증에 실패하면 받은 파일을 지우고 오류를 던진다.
 */
async function receiveBody(ctx: Ctx, dest: string | null, limit: number): Promise<Received & { buffer?: Buffer }> {
  const h = ctx.req.headers
  const ph = ctx.payloadHash
  const chunked = /aws-chunked/i.test(String(h['content-encoding'] ?? '')) || (ph !== null && ph.startsWith('STREAMING-'))
  let src: Readable = ctx.req
  let decoder: AwsChunkedDecoder | null = null
  if (chunked) {
    const signedChunks = ph === STREAMING_SIGNED || ph === STREAMING_SIGNED_TRAILER
    if (ph !== STREAMING_SIGNED && ph !== STREAMING_SIGNED_TRAILER && ph !== STREAMING_UNSIGNED_TRAILER)
      throw new S3Error('InvalidArgument', `지원하지 않는 x-amz-content-sha256 값입니다: ${ph}`)
    decoder = new AwsChunkedDecoder({
      signed: signedChunks,
      trailer: ph !== STREAMING_SIGNED,
      key: ctx.signingKey,
      seed: ctx.auth?.signature,
      amzDate: ctx.auth?.amzDate,
      scope: ctx.auth?.scope,
    })
    src = ctx.req.pipe(decoder)
    ctx.req.on('error', (e) => decoder!.destroy(e))
  }
  const md5 = crypto.createHash('md5')
  const wantSha = ph === null || /^[0-9a-f]{64}$/i.test(ph ?? '') ? crypto.createHash('sha256') : null
  const algo = checksumAlgo(ctx)
  const sum = algo ? checksumState(algo) : null
  let size = 0
  let raw = 0
  ctx.req.on('data', (c: Buffer) => (raw += c.length))
  const chunks: Buffer[] = []
  const sink = dest
    ? fs.createWriteStream(dest)
    : new Writable({
        write(c: Buffer, _e, cb) {
          chunks.push(c)
          cb()
        },
      })
  const meter = new Transform({
    transform(c: Buffer, _e, cb) {
      size += c.length
      if (size > limit) return cb(new S3Error('EntityTooLarge', `업로드 용량 제한(${Math.round(limit / 1024 ** 3)}GB)을 넘었습니다`))
      md5.update(c)
      wantSha?.update(c)
      sum?.update(c)
      cb(null, c)
    },
  })
  try {
    await pipeline(src, meter, sink)
    ctx.bytesIn += raw
    // 길이 확인
    const declared = h['x-amz-decoded-content-length'] ?? (chunked ? undefined : h['content-length'])
    if (declared !== undefined && Number(declared) !== size) throw new S3Error('IncompleteBody', `본문 길이가 맞지 않습니다 (${size}/${declared})`)
    const sha = wantSha?.digest('hex')
    if (ph === null) {
      // x-amz-content-sha256 없이 온 요청: 받은 본문의 해시로 서명을 검사한다
      ctx.signingKey = verifySignature(signed(ctx), ctx.auth!, ctx.secret!, sha!)
      ctx.verified = true
    } else if (/^[0-9a-f]{64}$/i.test(ph) && sha !== ph.toLowerCase()) {
      throw new S3Error('XAmzContentSHA256Mismatch', '본문 SHA-256 이 x-amz-content-sha256 과 다릅니다')
    }
    const md5hex = md5.digest('hex')
    const cmd5 = h['content-md5']
    if (cmd5 && Buffer.from(String(cmd5), 'base64').toString('hex') !== md5hex) throw new S3Error('BadDigest', 'Content-MD5 가 본문과 다릅니다')
    if (algo && sum) {
      const given = String(h[`x-amz-checksum-${algo}`] ?? decoder?.trailers[`x-amz-checksum-${algo}`] ?? '')
      if (given && given !== sum.digest()) throw new S3Error('BadDigest', `${algo.toUpperCase()} 체크섬이 본문과 다릅니다`)
    }
    return { size, md5: md5hex, buffer: dest ? undefined : Buffer.concat(chunks) }
  } catch (e) {
    if (dest) await fsp.rm(dest, { force: true })
    throw e
  }
}

/** 확인할 수 있는 체크섬 (crc32 / sha1 / sha256). crc32c·crc64nvme 는 TLS 와 MD5 로 대신한다 */
function checksumAlgo(ctx: Ctx): 'crc32' | 'sha1' | 'sha256' | null {
  const h = ctx.req.headers
  const named = String(h['x-amz-trailer'] ?? h['x-amz-sdk-checksum-algorithm'] ?? '').toLowerCase()
  for (const a of ['crc32', 'sha1', 'sha256'] as const) {
    if (h[`x-amz-checksum-${a}`] || named === `x-amz-checksum-${a}` || named === a) return a
  }
  return null
}
function checksumState(a: 'crc32' | 'sha1' | 'sha256') {
  if (a === 'crc32') {
    let v = 0
    return {
      update: (c: Buffer) => (v = zlib.crc32(c, v)),
      digest: () => {
        const b = Buffer.alloc(4)
        b.writeUInt32BE(v >>> 0)
        return b.toString('base64')
      },
    }
  }
  const hash = crypto.createHash(a)
  return { update: (c: Buffer) => hash.update(c), digest: () => hash.digest('base64') }
}

// ───────── 버킷 / 키 → 저장 위치 ─────────

function bucketOf(ctx: Ctx, name: string): Bucket {
  const mine = bucketsForUser(ctx.user!)
  const b = mine.find((x) => x.name === name)
  if (!b) throw new S3Error('NoSuchBucket', `없는 버킷입니다: ${name}`, 404)
  if (!bucketsForKey(ctx.user!, ctx.key!).some((x) => x.name === name)) throw denied(`이 키로는 '${name}' 드라이브를 쓸 수 없습니다`)
  return b
}

/** S3 키 → 저장소 상대 경로. 이름에 쓸 수 없는 경로는 거절한다 (조용히 바꾸면 S3 키와 어긋난다) */
function relOf(b: Bucket, key: string): string {
  const k = key.normalize('NFC')
  if (Buffer.byteLength(k) > 1024) throw new S3Error('KeyTooLongError', '키가 너무 깁니다 (최대 1024바이트)')
  const segs = k.replace(/\/$/, '').split('/')
  for (const s of segs) {
    if (!s || s === '.' || s === '..') throw new S3Error('InvalidArgument', `키에 빈 이름이나 . / .. 가 들어갈 수 없습니다: ${key}`)
    if (/[\x00-\x1f\\]/.test(s)) throw new S3Error('InvalidArgument', `키에 제어 문자나 \\ 를 쓸 수 없습니다: ${key}`)
    if (Buffer.byteLength(s) > 255) throw new S3Error('KeyTooLongError', `경로 한 단계 이름이 255바이트를 넘습니다: ${s.slice(0, 40)}…`)
  }
  return `${b.root}/${segs.join('/')}`
}

const live = (rel: string) => {
  const f = getFileByPath(rel)
  return f && !f.trashed_at ? f : undefined
}

function etagOf(f: Pick<FileRow, 'id' | 'size' | 'mtime' | 'md5'>): string {
  if (f.md5) return `"${f.md5}"`
  // MD5 를 모르는 파일(웹·SMB 로 올린 파일)은 멀티파트 형식의 ETag 를 줘서 클라이언트가 MD5 로 오인하지 않게 한다
  return `"${crypto.createHash('sha1').update(`${f.id}:${f.size}:${f.mtime}`).digest('hex').slice(0, 32)}-1"`
}

function requireWrite(ctx: Ctx) {
  if (ctx.key!.permission !== 'write') throw denied('읽기 전용 키입니다')
}

/** 새 파일을 둘 수 있는지: 상위 경로에 같은 이름의 파일이 있거나, 그 자리에 폴더가 있으면 안 된다 */
function assertPlaceable(rel: string, user: AuthUser) {
  assertParentsAreDirs(rel)
  const any = getFileByPath(rel)
  if (any?.is_dir) throw new S3Error('InvalidRequest', any.trashed_at ? '같은 이름의 폴더가 휴지통에 있습니다. 휴지통을 비운 뒤 다시 시도하세요' : '같은 이름의 폴더가 있습니다', 409)
  const existing = live(rel)
  const parent = rel.split('/').slice(0, -1).join('/')
  if (existing ? !canWrite(user, existing) : !canWriteDir(user, parent)) throw denied('이 위치에 쓸 권한이 없습니다')
  return existing
}

function metaFromHeaders(h: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {}
  let total = 0
  for (const [k, v] of Object.entries(h)) {
    if (!k.startsWith('x-amz-meta-') || v === undefined) continue
    const val = Array.isArray(v) ? v.join(',') : v
    total += k.length + val.length
    out[k.slice(11)] = val
  }
  if (total > MAX_META) throw new S3Error('MetadataTooLarge', '사용자 메타데이터는 2KB 까지입니다')
  return out
}

/** rclone 등이 보내는 원래 수정 시각(x-amz-meta-mtime, 초)을 파일에 그대로 남긴다 */
function applyMtime(rel: string, meta: Record<string, string>) {
  const m =
    meta.mtime !== undefined ? Number(meta.mtime) : meta['src-last-modified-millis'] !== undefined ? Number(meta['src-last-modified-millis']) / 1000 : NaN
  if (!Number.isFinite(m) || m <= 0) return
  try {
    fs.utimesSync(abs(rel), new Date(), new Date(m * 1000))
  } catch {
    // 무시
  }
}

const cleanMime = (t: string | undefined) => (!t || /^(binary|application)\/octet-stream$/i.test(t) ? undefined : t.split(';')[0].trim())

/** 받은 임시 파일을 제자리에 넣고 등록 (덮어쓰기면 내용 갱신) */
async function commitFile(ctx: Ctx, rel: string, tmp: string, md5: string, mime: string | undefined, meta: Record<string, string>) {
  const parent = rel.split('/').slice(0, -1).join('/')
  ensureDirs(parent, ctx.user!.id)
  untrashParents(parent)
  await moveIntoStorage(tmp, rel)
  applyMtime(rel, meta)
  return registerFile(rel, { ownerId: ctx.user!.id, mime: cleanMime(mime), md5, s3Meta: meta })
}

const uploadLimit = () => settings().storage.maxUploadGB * 1024 ** 3

// ───────── 처리 ─────────

async function handle(ctx: Ctx) {
  if (!settings().api.s3Enabled) throw denied('관리자가 S3 API 를 꺼 두었습니다')
  authenticate(ctx)
  const qs = ctx.qs
  // x-amz-content-sha256 없이 온 요청은 본문을 받아야 서명을 검사할 수 있다.
  // 큰 본문을 파일로 받는 작업(PutObject, UploadPart)은 받으면서 검사하고, 나머지는 여기서 작은 본문을 먼저 받아 검사한다
  const streamsToFile =
    ctx.method === 'PUT' && !!ctx.objectKey && !ctx.req.headers['x-amz-copy-source'] && !ctx.objectKey.endsWith('/') && ![...qs.keys()].some((k) => k !== 'uploadId' && k !== 'partNumber')
  if (ctx.payloadHash === null && !streamsToFile) ctx.body = (await receiveBody(ctx, null, MAX_XML)).buffer
  if (!ctx.bucketName) {
    if (ctx.method === 'GET') return listBuckets(ctx)
    throw new S3Error('MethodNotAllowed', '지원하지 않는 요청입니다', 405)
  }
  const b = bucketOf(ctx, ctx.bucketName)
  if (!ctx.objectKey) return bucketOp(ctx, b)
  // 객체
  if (qs.has('uploadId')) {
    const id = qs.get('uploadId')!
    if (ctx.method === 'PUT') return uploadPart(ctx, b, id)
    if (ctx.method === 'POST') return completeUpload(ctx, b, id)
    if (ctx.method === 'DELETE') return abortUpload(ctx, b, id)
    if (ctx.method === 'GET') return listParts(ctx, b, id)
  }
  if (qs.has('uploads') && ctx.method === 'POST') return createUpload(ctx, b)
  if (qs.has('acl')) {
    if (ctx.method === 'GET') return sendXml(ctx, 200, aclXml(ctx))
    if (ctx.method === 'PUT') return sendEmpty(ctx, 200)
  }
  if (qs.has('tagging')) {
    if (ctx.method === 'GET') return sendXml(ctx, 200, `<Tagging xmlns="${XMLNS}"><TagSet/></Tagging>`)
    throw new S3Error('NotImplemented', '태그는 지원하지 않습니다', 501)
  }
  for (const sub of ['retention', 'legal-hold', 'attributes', 'torrent', 'restore', 'select'])
    if (qs.has(sub)) throw new S3Error('NotImplemented', `${sub} 는 지원하지 않습니다`, 501)
  if (ctx.method === 'GET' || ctx.method === 'HEAD') return getObject(ctx, b)
  if (ctx.method === 'PUT') return ctx.req.headers['x-amz-copy-source'] ? copyObject(ctx, b) : putObject(ctx, b)
  if (ctx.method === 'DELETE') return deleteObject(ctx, b)
  throw new S3Error('NotImplemented', '지원하지 않는 요청입니다', 501)
}

function aclXml(ctx: Ctx) {
  const u = ctx.user!
  return `<AccessControlPolicy xmlns="${XMLNS}"><Owner><ID>${esc(u.id)}</ID><DisplayName>${esc(u.name)}</DisplayName></Owner><AccessControlList><Grant><Grantee xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="CanonicalUser"><ID>${esc(u.id)}</ID><DisplayName>${esc(u.name)}</DisplayName></Grantee><Permission>${ctx.key!.permission === 'write' ? 'FULL_CONTROL' : 'READ'}</Permission></Grant></AccessControlList></AccessControlPolicy>`
}

function listBuckets(ctx: Ctx) {
  const u = ctx.user!
  const list = bucketsForKey(u, ctx.key!)
  const items = list.map((b) => `<Bucket><Name>${esc(b.name)}</Name><CreationDate>${iso(b.createdAt || now())}</CreationDate></Bucket>`).join('')
  sendXml(ctx, 200, `<ListAllMyBucketsResult xmlns="${XMLNS}"><Owner><ID>${esc(u.id)}</ID><DisplayName>${esc(u.name)}</DisplayName></Owner><Buckets>${items}</Buckets></ListAllMyBucketsResult>`)
}

async function bucketOp(ctx: Ctx, b: Bucket) {
  const qs = ctx.qs
  if (ctx.method === 'HEAD') return sendEmpty(ctx, 200, { 'x-amz-bucket-region': ctx.auth!.region })
  if (ctx.method === 'PUT') {
    if (qs.size) throw new S3Error('NotImplemented', '버킷 설정은 바꿀 수 없습니다', 501)
    // 이미 있는 드라이브: 만들기 요청은 성공으로 (rclone 등이 업로드 전에 확인용으로 보낸다)
    return sendEmpty(ctx, 200, { location: `/${b.name}` })
  }
  if (ctx.method === 'DELETE') throw denied('드라이브(버킷)는 지울 수 없습니다')
  if (ctx.method === 'POST') {
    if (qs.has('delete')) return deleteObjects(ctx, b)
    throw new S3Error('NotImplemented', '지원하지 않는 요청입니다', 501)
  }
  if (ctx.method !== 'GET') throw new S3Error('MethodNotAllowed', '지원하지 않는 요청입니다', 405)
  if (qs.has('location')) return sendXml(ctx, 200, `<LocationConstraint xmlns="${XMLNS}"></LocationConstraint>`)
  if (qs.has('versioning')) return sendXml(ctx, 200, `<VersioningConfiguration xmlns="${XMLNS}"/>`)
  if (qs.has('acl')) return sendXml(ctx, 200, aclXml(ctx))
  if (qs.has('uploads')) return listUploads(ctx, b)
  const missing: Record<string, [string, string]> = {
    policy: ['NoSuchBucketPolicy', '버킷 정책이 없습니다'],
    cors: ['NoSuchCORSConfiguration', 'CORS 설정이 없습니다'],
    lifecycle: ['NoSuchLifecycleConfiguration', '수명 주기 설정이 없습니다'],
    tagging: ['NoSuchTagSet', '태그가 없습니다'],
    encryption: ['ServerSideEncryptionConfigurationNotFoundError', '암호화 설정이 없습니다'],
    'object-lock': ['ObjectLockConfigurationNotFoundError', '객체 잠금 설정이 없습니다'],
    website: ['NoSuchWebsiteConfiguration', '웹사이트 설정이 없습니다'],
  }
  for (const [sub, [code, msg]] of Object.entries(missing)) if (qs.has(sub)) throw new S3Error(code, msg, 404)
  for (const sub of ['logging', 'notification', 'replication', 'requestPayment', 'accelerate', 'analytics', 'metrics', 'inventory', 'intelligent-tiering', 'ownershipControls', 'publicAccessBlock'])
    if (qs.has(sub)) throw new S3Error('NotImplemented', `${sub} 는 지원하지 않습니다`, 501)
  return listObjects(ctx, b)
}

// ───────── 목록 ─────────

const MAX_CHAR = '\u{10FFFF}'

interface Entry {
  key: string
  prefix?: boolean
  row?: FileRow & { k: string }
}

/**
 * prefix 아래 항목을 키 순서로 (폴더는 "이름/" 으로). delimiter 가 있으면 그 아래는 CommonPrefix 하나로 묶는다.
 * after: 이 키 다음부터 (키 기준, 버킷 루트 기준 상대 경로)
 */
function listEntries(b: Bucket, prefix: string, delimiter: string, after: string, max: number): { entries: Entry[]; truncated: boolean } {
  const base = `${b.root}/`
  const lo = base + prefix.normalize('NFC')
  const hi = lo + MAX_CHAR
  let cursor = after ? base + after.normalize('NFC') : ''
  const entries: Entry[] = []
  const onlyFiles = !delimiter
  for (;;) {
    const rows = q.all<FileRow & { k: string }>(
      `SELECT id, path, is_dir, size, mtime, md5, created_at, updated_at, owner_id, CASE WHEN is_dir=1 THEN path || '/' ELSE path END AS k
         FROM files
        WHERE path >= ? AND path < ? AND trashed_at IS NULL ${onlyFiles ? 'AND is_dir=0' : ''}
          AND (CASE WHEN is_dir=1 THEN path || '/' ELSE path END) > ?
        ORDER BY k LIMIT 500`,
      [lo, hi, cursor],
    )
    if (!rows.length) return { entries, truncated: false }
    let jumped = false
    for (const r of rows) {
      const key = r.k.slice(base.length)
      if (!key.startsWith(prefix.normalize('NFC'))) {
        cursor = r.k
        continue
      }
      if (entries.length >= max) return { entries, truncated: true }
      if (delimiter) {
        const i = key.indexOf(delimiter, prefix.length)
        if (i >= 0) {
          const cp = key.slice(0, i + delimiter.length)
          entries.push({ key: cp, prefix: true })
          cursor = base + cp + MAX_CHAR
          jumped = true
          break
        }
      }
      entries.push({ key, row: r })
      cursor = r.k
    }
    if (!jumped && rows.length < 500) return { entries, truncated: false }
  }
}

function listObjects(ctx: Ctx, b: Bucket) {
  const qs = ctx.qs
  const v2 = qs.get('list-type') === '2'
  const prefix = qs.get('prefix') ?? ''
  const delimiter = qs.get('delimiter') ?? ''
  const maxKeys = Math.max(0, Math.min(1000, Number(qs.get('max-keys') ?? 1000) || 0))
  const urlEnc = qs.get('encoding-type') === 'url'
  const enc = (s: string) => esc(urlEnc ? uriEncode(s, true) : s)
  let after = ''
  if (v2) {
    const token = qs.get('continuation-token')
    if (token) {
      try {
        after = Buffer.from(token, 'base64url').toString('utf8')
      } catch {
        throw new S3Error('InvalidArgument', '잘못된 continuation-token 입니다')
      }
    } else after = qs.get('start-after') ?? ''
  } else after = qs.get('marker') ?? ''
  // 앞 페이지의 마지막이 CommonPrefix 였다면 그 아래 전체를 건너뛴다
  if (after && delimiter && after.endsWith(delimiter) && !after.endsWith(MAX_CHAR)) after += MAX_CHAR
  const { entries, truncated } = maxKeys ? listEntries(b, prefix, delimiter, after, maxKeys) : { entries: [], truncated: false }
  const owner = qs.get('fetch-owner') === 'true' || !v2
  const users = new Map<string, string>()
  const ownerXml = (id: string | null) => {
    if (!owner || !id) return ''
    if (!users.has(id)) users.set(id, q.get<{ name: string }>('SELECT name FROM users WHERE id=?', [id])?.name ?? '')
    return `<Owner><ID>${esc(id)}</ID><DisplayName>${esc(users.get(id)!)}</DisplayName></Owner>`
  }
  const contents = entries
    .filter((e) => !e.prefix)
    .map((e) => {
      const r = e.row!
      return `<Contents><Key>${enc(e.key)}</Key><LastModified>${iso(r.mtime ?? r.updated_at ?? r.created_at)}</LastModified><ETag>${esc(r.is_dir ? `"${EMPTY_MD5}"` : etagOf(r))}</ETag><Size>${r.is_dir ? 0 : r.size}</Size>${ownerXml(r.owner_id)}<StorageClass>STANDARD</StorageClass></Contents>`
    })
    .join('')
  const prefixes = entries
    .filter((e) => e.prefix)
    .map((e) => `<CommonPrefixes><Prefix>${enc(e.key)}</Prefix></CommonPrefixes>`)
    .join('')
  const last = entries[entries.length - 1]
  const nextAfter = last ? (last.prefix ? last.key + MAX_CHAR : last.key) : ''
  let xml = `<ListBucketResult xmlns="${XMLNS}"><Name>${esc(b.name)}</Name><Prefix>${enc(prefix)}</Prefix>`
  if (v2) {
    xml += `<KeyCount>${entries.length}</KeyCount><MaxKeys>${maxKeys}</MaxKeys>`
    if (qs.get('continuation-token')) xml += `<ContinuationToken>${esc(qs.get('continuation-token')!)}</ContinuationToken>`
    if (truncated) xml += `<NextContinuationToken>${Buffer.from(nextAfter, 'utf8').toString('base64url')}</NextContinuationToken>`
    if (qs.get('start-after')) xml += `<StartAfter>${enc(qs.get('start-after')!)}</StartAfter>`
  } else {
    xml += `<Marker>${enc(qs.get('marker') ?? '')}</Marker><MaxKeys>${maxKeys}</MaxKeys>`
    if (truncated && last) xml += `<NextMarker>${enc(last.key)}</NextMarker>`
  }
  if (delimiter) xml += `<Delimiter>${enc(delimiter)}</Delimiter>`
  if (urlEnc) xml += `<EncodingType>url</EncodingType>`
  xml += `<IsTruncated>${truncated}</IsTruncated>${contents}${prefixes}</ListBucketResult>`
  sendXml(ctx, 200, xml)
}

// ───────── 읽기 ─────────

function metaHeaders(f: Pick<FileRow, 's3_meta'>): Record<string, string> {
  const out: Record<string, string> = {}
  if (!f.s3_meta) return out
  try {
    for (const [k, v] of Object.entries(JSON.parse(f.s3_meta) as Record<string, string>)) out[`x-amz-meta-${k}`] = v
  } catch {
    // 무시
  }
  return out
}

async function getObject(ctx: Ctx, b: Bucket) {
  const rel = relOf(b, ctx.objectKey)
  const f = live(rel)
  if (f?.is_dir && ctx.objectKey.endsWith('/')) {
    return sendEmpty(ctx, 200, { 'content-type': 'application/x-directory', etag: `"${EMPTY_MD5}"`, 'last-modified': new Date(f.mtime ?? f.created_at).toUTCString() })
  }
  if (!f || f.is_dir) throw new S3Error('NoSuchKey', '없는 키입니다', 404)
  if (!canRead(ctx.user!, f)) throw denied()
  let st: fs.Stats
  try {
    st = await fsp.stat(abs(f.path))
  } catch {
    throw new S3Error('NoSuchKey', '파일이 저장소에 없습니다 (디스크가 분리되었을 수 있습니다)', 404)
  }
  const etag = etagOf(f)
  const mtime = f.mtime ?? Math.round(st.mtimeMs)
  const lastMod = new Date(Math.floor(mtime / 1000) * 1000)
  const h = ctx.req.headers
  // 조건부 요청
  const inm = h['if-none-match']
  const im = h['if-match']
  if (im && im !== '*' && !String(im).split(',').map((s) => s.trim()).includes(etag)) throw new S3Error('PreconditionFailed', 'If-Match 조건이 맞지 않습니다', 412)
  if (h['if-unmodified-since'] && lastMod.getTime() > Date.parse(String(h['if-unmodified-since']))) throw new S3Error('PreconditionFailed', 'If-Unmodified-Since 조건이 맞지 않습니다', 412)
  const notModified =
    (inm && (inm === '*' || String(inm).split(',').map((s) => s.trim()).includes(etag))) ||
    (!inm && h['if-modified-since'] && lastMod.getTime() <= Date.parse(String(h['if-modified-since'])))
  const headers: Record<string, string> = {
    'content-type': f.mime || 'application/octet-stream',
    etag,
    'last-modified': lastMod.toUTCString(),
    'accept-ranges': 'bytes',
    ...metaHeaders(f),
  }
  if (f.md5) headers['content-md5'] = Buffer.from(f.md5, 'hex').toString('base64')
  // 미리 서명 URL 등에서 응답 헤더 바꾸기
  for (const [p, hn] of [
    ['response-content-type', 'content-type'],
    ['response-content-disposition', 'content-disposition'],
    ['response-content-language', 'content-language'],
    ['response-content-encoding', 'content-encoding'],
    ['response-cache-control', 'cache-control'],
    ['response-expires', 'expires'],
  ] as const) {
    const v = ctx.qs.get(p)
    if (v) headers[hn] = v
  }
  if (notModified) {
    delete headers['content-type']
    return sendEmpty(ctx, 304, { etag, 'last-modified': headers['last-modified'] })
  }
  let start = 0
  let end = st.size - 1
  let status = 200
  const range = h.range
  if (range && st.size > 0) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim())
    if (m && (m[1] || m[2])) {
      if (m[1]) {
        start = Number(m[1])
        end = m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1
      } else {
        start = Math.max(0, st.size - Number(m[2]))
      }
      if (start >= st.size || start > end) {
        ctx.res.writeHead(416, { ...baseHeaders(ctx), 'content-range': `bytes */${st.size}`, 'content-type': 'application/xml' })
        ctx.res.end()
        return
      }
      status = 206
      headers['content-range'] = `bytes ${start}-${end}/${st.size}`
      delete headers['content-md5']
    }
  }
  const len = st.size === 0 ? 0 : end - start + 1
  headers['content-length'] = String(len)
  ctx.res.writeHead(status, { ...baseHeaders(ctx), ...headers })
  if (ctx.method === 'HEAD' || len === 0) return ctx.res.end()
  const rs = fs.createReadStream(abs(f.path), { start, end })
  rs.on('data', (c) => (ctx.bytesOut += c.length))
  await pipeline(rs, ctx.res).catch(() => ctx.res.destroy())
}

// ───────── 쓰기 ─────────

async function putObject(ctx: Ctx, b: Bucket) {
  requireWrite(ctx)
  const rel = relOf(b, ctx.objectKey)
  const user = ctx.user!
  // "폴더/" 빈 객체 = 폴더 만들기
  if (ctx.objectKey.endsWith('/')) {
    const body = ctx.body ?? (await receiveBody(ctx, null, MAX_XML)).buffer
    if (body?.length) throw new S3Error('InvalidRequest', '폴더 키(/로 끝남)에는 내용을 넣을 수 없습니다')
    const parent = rel.split('/').slice(0, -1).join('/')
    if (live(rel)?.is_dir === 0) throw new S3Error('InvalidRequest', '같은 이름의 파일이 있습니다', 409)
    if (!canWriteDir(user, parent)) throw denied('이 위치에 쓸 권한이 없습니다')
    assertParentsAreDirs(rel)
    ensureDirs(rel, user.id)
    untrashParents(rel)
    return sendEmpty(ctx, 200, { etag: `"${EMPTY_MD5}"` })
  }
  const meta = metaFromHeaders(ctx.req.headers)
  const check = () => {
    const existing = assertPlaceable(rel, user)
    if (ctx.req.headers['if-none-match'] === '*' && existing) throw new S3Error('PreconditionFailed', '이미 있는 키입니다', 412)
  }
  // 서명을 이미 확인했으면 권한부터 보고(거절될 업로드를 받지 않도록), 아니면 본문을 받아 서명을 확인한 뒤 본다
  const verified = ctx.verified
  if (verified) check()
  const tmp = path.join(tmpDir(), newId('s3_'))
  const r = await receiveBody(ctx, tmp, uploadLimit())
  try {
    if (!verified) check()
  } catch (e) {
    await fsp.rm(tmp, { force: true })
    throw e
  }
  const f = await commitFile(ctx, rel, tmp, r.md5, String(ctx.req.headers['content-type'] ?? ''), meta)
  sendEmpty(ctx, 200, { etag: etagOf(f) })
}

function assertParentsAreDirs(rel: string) {
  const parts = rel.split('/')
  for (let i = 1; i < parts.length; i++) {
    const p = parts.slice(0, i).join('/')
    const f = getFileByPath(p)
    if (f && !f.is_dir) throw new S3Error('InvalidRequest', `'${p}' 는 파일이라 그 아래에 둘 수 없습니다${f.trashed_at ? ' (휴지통에 있음)' : ''}`, 409)
  }
}

/** 휴지통에 있는 상위 폴더 안에 새로 쓰면 그 폴더들을 되살린다 (웹 드라이브에서도 보이도록) */
function untrashParents(rel: string) {
  const parts = rel.split('/')
  const paths = parts.map((_, i) => parts.slice(0, i + 1).join('/'))
  if (paths.length) q.run(`UPDATE files SET trashed_at=NULL WHERE is_dir=1 AND trashed_at IS NOT NULL AND path IN (${paths.map(() => '?').join(',')})`, paths)
}

async function copyObject(ctx: Ctx, b: Bucket) {
  requireWrite(ctx)
  let src = String(ctx.req.headers['x-amz-copy-source'])
  src = src.split('?')[0]
  try {
    src = decodeURIComponent(src)
  } catch {
    throw new S3Error('InvalidArgument', 'x-amz-copy-source 형식이 올바르지 않습니다')
  }
  src = src.replace(/^\//, '')
  const slash = src.indexOf('/')
  if (slash < 1) throw new S3Error('InvalidArgument', 'x-amz-copy-source 는 "버킷/키" 형식이어야 합니다')
  const sb = bucketOf(ctx, src.slice(0, slash))
  const srcRel = relOf(sb, src.slice(slash + 1))
  const sf = live(srcRel)
  if (!sf || sf.is_dir) throw new S3Error('NoSuchKey', '복사할 원본이 없습니다', 404)
  if (!canRead(ctx.user!, sf)) throw denied('원본을 읽을 권한이 없습니다')
  const rel = relOf(b, ctx.objectKey)
  const replace = String(ctx.req.headers['x-amz-metadata-directive'] ?? 'COPY').toUpperCase() === 'REPLACE'
  const meta = replace ? metaFromHeaders(ctx.req.headers) : sf.s3_meta ? (JSON.parse(sf.s3_meta) as Record<string, string>) : {}
  const mime = replace ? String(ctx.req.headers['content-type'] ?? '') || sf.mime || undefined : (sf.mime ?? undefined)
  let f: FileRow
  if (rel === srcRel) {
    // 같은 키 + REPLACE: 메타데이터(수정 시각 등)만 바꾼다 (rclone 이 수정 시각을 맞출 때 쓴다)
    if (!replace) throw new S3Error('InvalidRequest', '같은 위치로 복사하려면 x-amz-metadata-directive: REPLACE 가 필요합니다')
    if (!canWrite(ctx.user!, sf)) throw denied()
    applyMtime(rel, meta)
    f = registerFile(rel, { ownerId: ctx.user!.id, mime: cleanMime(mime), md5: sf.md5 ?? null, s3Meta: meta, silent: true })
  } else {
    assertPlaceable(rel, ctx.user!)
    const tmp = path.join(tmpDir(), newId('s3_'))
    await fsp.copyFile(abs(sf.path), tmp)
    f = await commitFile(ctx, rel, tmp, sf.md5 ?? (await md5File(tmp)), mime, meta)
  }
  sendXml(ctx, 200, `<CopyObjectResult xmlns="${XMLNS}"><LastModified>${iso(f.mtime ?? now())}</LastModified><ETag>${esc(etagOf(f))}</ETag></CopyObjectResult>`)
}

async function md5File(p: string) {
  const h = crypto.createHash('md5')
  await pipeline(fs.createReadStream(p), h)
  return h.digest('hex')
}

/** 휴지통으로 (웹에서 지운 것과 같다) */
function trash(ctx: Ctx, f: FileRow) {
  if (!canWrite(ctx.user!, f)) throw denied('지울 권한이 없습니다')
  const ts = now()
  if (f.is_dir) q.run("UPDATE files SET trashed_at=? WHERE path=? OR path LIKE ? ESCAPE '\\'", [ts, f.path, likePrefix(f.path)])
  else q.run('UPDATE files SET trashed_at=? WHERE id=?', [ts, f.id])
}

function deleteKey(ctx: Ctx, b: Bucket, key: string): boolean {
  const rel = relOf(b, key)
  const f = live(rel)
  if (!f) return false
  if (f.is_dir) {
    // "폴더/" 키 삭제는 빈 폴더일 때만 (S3 에서 폴더 표시 객체만 지우는 것과 같다)
    if (!key.endsWith('/')) return false
    const child = q.get("SELECT 1 FROM files WHERE path LIKE ? ESCAPE '\\' AND trashed_at IS NULL LIMIT 1", [likePrefix(f.path)])
    if (child) return false
  }
  trash(ctx, f)
  trashEmptyParents(b, f.parent_path)
  return true
}

/** S3 처럼 마지막 파일을 지우면 비게 된 상위 폴더도 사라지게 (휴지통으로) 한다. 드라이브 루트는 남긴다 */
function trashEmptyParents(b: Bucket, dir: string) {
  const ts = now()
  let p = dir
  while (p && p !== b.root && p.startsWith(b.root + '/')) {
    const row = getFileByPath(p)
    if (!row?.is_dir) break
    if (!row.trashed_at) {
      const child = q.get("SELECT 1 FROM files WHERE path LIKE ? ESCAPE '\\' AND trashed_at IS NULL LIMIT 1", [likePrefix(p)])
      if (child) break
      q.run('UPDATE files SET trashed_at=? WHERE id=?', [ts, row.id])
    }
    p = row.parent_path
  }
}

async function deleteObject(ctx: Ctx, b: Bucket) {
  requireWrite(ctx)
  if (deleteKey(ctx, b, ctx.objectKey)) audit(ctx.user!.id, 'api.s3.delete', `${b.name}/${ctx.objectKey}`, { keyId: ctx.key!.id })
  sendEmpty(ctx, 204)
}

async function deleteObjects(ctx: Ctx, b: Bucket) {
  requireWrite(ctx)
  const buffer = ctx.body ?? (await receiveBody(ctx, null, MAX_XML)).buffer
  const xml = buffer!.toString('utf8')
  const quiet = /<Quiet>\s*true\s*<\/Quiet>/i.test(xml)
  const keys = [...xml.matchAll(/<Object>([\s\S]*?)<\/Object>/g)].map((m) => unesc(/<Key>([\s\S]*?)<\/Key>/.exec(m[1])?.[1] ?? ''))
  if (!keys.length) throw new S3Error('MalformedXML', '지울 키가 없습니다')
  if (keys.length > 1000) throw new S3Error('MalformedXML', '한 번에 1000개까지 지울 수 있습니다')
  let out = ''
  const done: string[] = []
  for (const k of keys) {
    try {
      if (deleteKey(ctx, b, k)) done.push(k)
      if (!quiet) out += `<Deleted><Key>${esc(k)}</Key></Deleted>`
    } catch (e) {
      const err = e instanceof S3Error ? e : new S3Error('InternalError', String((e as Error)?.message ?? e), 500)
      out += `<Error><Key>${esc(k)}</Key><Code>${esc(err.code)}</Code><Message>${esc(err.message)}</Message></Error>`
    }
  }
  if (done.length) audit(ctx.user!.id, 'api.s3.delete', `${b.name}/${done[0]}${done.length > 1 ? ` 외 ${done.length - 1}개` : ''}`, { keyId: ctx.key!.id, count: done.length, keys: done.slice(0, 50) })
  sendXml(ctx, 200, `<DeleteResult xmlns="${XMLNS}">${out}</DeleteResult>`)
}

// ───────── 멀티파트 업로드 ─────────

interface UploadRow {
  id: string
  key_id: string
  user_id: string
  bucket: string
  object_key: string
  rel: string
  content_type: string | null
  meta: string | null
  created_at: number
}

function getUpload(ctx: Ctx, b: Bucket, id: string): UploadRow {
  const u = q.get<UploadRow>('SELECT * FROM s3_uploads WHERE id=?', [id])
  if (!u || u.user_id !== ctx.user!.id || u.bucket !== b.name || u.object_key !== ctx.objectKey) throw new S3Error('NoSuchUpload', '없거나 끝난 업로드입니다', 404)
  return u
}

async function createUpload(ctx: Ctx, b: Bucket) {
  requireWrite(ctx)
  const rel = relOf(b, ctx.objectKey)
  if (ctx.objectKey.endsWith('/')) throw new S3Error('InvalidRequest', '폴더 키에는 멀티파트 업로드를 할 수 없습니다')
  assertPlaceable(rel, ctx.user!)
  const meta = metaFromHeaders(ctx.req.headers)
  const id = crypto.randomBytes(24).toString('base64url')
  q.run('INSERT INTO s3_uploads(id,key_id,user_id,bucket,object_key,rel,content_type,meta,created_at) VALUES(?,?,?,?,?,?,?,?,?)', [
    id,
    ctx.key!.id,
    ctx.user!.id,
    b.name,
    ctx.objectKey,
    rel,
    String(ctx.req.headers['content-type'] ?? '') || null,
    JSON.stringify(meta),
    now(),
  ])
  s3PartsDir(id)
  sendXml(ctx, 200, `<InitiateMultipartUploadResult xmlns="${XMLNS}"><Bucket>${esc(b.name)}</Bucket><Key>${esc(ctx.objectKey)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`)
}

async function uploadPart(ctx: Ctx, b: Bucket, id: string) {
  requireWrite(ctx)
  if (ctx.req.headers['x-amz-copy-source']) throw new S3Error('NotImplemented', 'UploadPartCopy 는 지원하지 않습니다', 501)
  const n = Number(ctx.qs.get('partNumber'))
  if (!Number.isInteger(n) || n < 1 || n > 10000) throw new S3Error('InvalidArgument', 'partNumber 는 1~10000 이어야 합니다')
  const verified = ctx.verified
  let u = verified ? getUpload(ctx, b, id) : null
  const tmp = path.join(tmpDir(), newId('s3p_'))
  const r = await receiveBody(ctx, tmp, uploadLimit())
  try {
    u ??= getUpload(ctx, b, id)
  } catch (e) {
    await fsp.rm(tmp, { force: true })
    throw e
  }
  const dir = s3PartsDir(u.id)
  await moveIntoPlace(tmp, path.join(dir, `${n}.part`))
  q.run('INSERT OR REPLACE INTO s3_upload_parts(upload_id,part_number,etag,size,created_at) VALUES(?,?,?,?,?)', [u.id, n, r.md5, r.size, now()])
  sendEmpty(ctx, 200, { etag: `"${r.md5}"` })
}

async function completeUpload(ctx: Ctx, b: Bucket, id: string) {
  requireWrite(ctx)
  const u = getUpload(ctx, b, id)
  const buffer = ctx.body ?? (await receiveBody(ctx, null, MAX_XML)).buffer
  const xml = buffer!.toString('utf8')
  const asked = [...xml.matchAll(/<Part>([\s\S]*?)<\/Part>/g)].map((m) => ({
    n: Number(/<PartNumber>\s*(\d+)\s*<\/PartNumber>/.exec(m[1])?.[1]),
    etag: unesc(/<ETag>([\s\S]*?)<\/ETag>/.exec(m[1])?.[1] ?? '').replace(/"/g, '').trim(),
  }))
  if (!asked.length) throw new S3Error('MalformedXML', '부분 목록이 없습니다')
  const parts = q.all<{ part_number: number; etag: string; size: number }>('SELECT part_number, etag, size FROM s3_upload_parts WHERE upload_id=?', [u.id])
  const byN = new Map(parts.map((p) => [p.part_number, p]))
  let prev = 0
  let total = 0
  for (const a of asked) {
    if (!(a.n > prev)) throw new S3Error('InvalidPartOrder', '부분 번호는 오름차순이어야 합니다')
    prev = a.n
    const p = byN.get(a.n)
    if (!p || (a.etag && a.etag !== p.etag)) throw new S3Error('InvalidPart', `${a.n}번 부분이 없거나 ETag 가 다릅니다`)
    total += p.size
  }
  if (total > uploadLimit()) throw new S3Error('EntityTooLarge', '업로드 용량 제한을 넘었습니다')
  const rel = relOf(b, ctx.objectKey)
  assertPlaceable(rel, ctx.user!)
  // 부분들을 이어 붙이며 전체 MD5 계산 (오래 걸리면 공백을 보내 연결을 유지한다 — S3 와 같은 방식)
  ctx.res.writeHead(200, { ...baseHeaders(ctx), 'content-type': 'application/xml' })
  ctx.res.write('<?xml version="1.0" encoding="UTF-8"?>\n')
  const keepAlive = setInterval(() => ctx.res.write(' '), 10_000)
  const dir = s3PartsDir(u.id)
  const out = path.join(tmpDir(), newId('s3_'))
  const whole = crypto.createHash('md5')
  const partMd5s: Buffer[] = []
  try {
    const ws = fs.createWriteStream(out)
    for (const a of asked) {
      partMd5s.push(Buffer.from(byN.get(a.n)!.etag, 'hex'))
      const rs = fs.createReadStream(path.join(dir, `${a.n}.part`))
      rs.on('data', (c) => whole.update(c))
      await pipeline(rs, ws, { end: false })
    }
    await new Promise<void>((res, rej) => ws.end((e?: Error | null) => (e ? rej(e) : res())))
    const meta = u.meta ? (JSON.parse(u.meta) as Record<string, string>) : {}
    await commitFile(ctx, rel, out, whole.digest('hex'), u.content_type ?? undefined, meta)
    abortUploadFiles(u.id)
    const etag = `"${crypto.createHash('md5').update(Buffer.concat(partMd5s)).digest('hex')}-${asked.length}"`
    clearInterval(keepAlive)
    const body = `<CompleteMultipartUploadResult xmlns="${XMLNS}"><Location>/${esc(b.name)}/${esc(ctx.objectKey)}</Location><Bucket>${esc(b.name)}</Bucket><Key>${esc(ctx.objectKey)}</Key><ETag>${esc(etag)}</ETag></CompleteMultipartUploadResult>`
    ctx.res.end(body)
    ctx.bytesOut += body.length
  } catch (e) {
    clearInterval(keepAlive)
    await fsp.rm(out, { force: true })
    const err = e instanceof S3Error ? e : new S3Error('InternalError', String((e as Error)?.message ?? e), 500)
    if (!(e instanceof S3Error)) console.error('[s3] complete', e)
    // 이미 200 을 보냈으므로 S3 처럼 본문에 오류를 담는다
    ctx.res.end(`<Error><Code>${esc(err.code)}</Code><Message>${esc(err.message)}</Message><RequestId>${ctx.reqId}</RequestId></Error>`)
  }
}

async function abortUpload(ctx: Ctx, b: Bucket, id: string) {
  requireWrite(ctx)
  const u = getUpload(ctx, b, id)
  abortUploadFiles(u.id)
  sendEmpty(ctx, 204)
}

function listParts(ctx: Ctx, b: Bucket, id: string) {
  const u = getUpload(ctx, b, id)
  const marker = Number(ctx.qs.get('part-number-marker') ?? 0)
  const max = Math.max(1, Math.min(1000, Number(ctx.qs.get('max-parts') ?? 1000) || 1000))
  const parts = q.all<{ part_number: number; etag: string; size: number; created_at: number }>(
    'SELECT * FROM s3_upload_parts WHERE upload_id=? AND part_number>? ORDER BY part_number LIMIT ?',
    [u.id, marker, max + 1],
  )
  const truncated = parts.length > max
  const shown = parts.slice(0, max)
  const items = shown.map((p) => `<Part><PartNumber>${p.part_number}</PartNumber><LastModified>${iso(p.created_at)}</LastModified><ETag>"${p.etag}"</ETag><Size>${p.size}</Size></Part>`).join('')
  sendXml(
    ctx,
    200,
    `<ListPartsResult xmlns="${XMLNS}"><Bucket>${esc(b.name)}</Bucket><Key>${esc(u.object_key)}</Key><UploadId>${u.id}</UploadId><PartNumberMarker>${marker}</PartNumberMarker><NextPartNumberMarker>${shown.length ? shown[shown.length - 1].part_number : marker}</NextPartNumberMarker><MaxParts>${max}</MaxParts><IsTruncated>${truncated}</IsTruncated>${items}</ListPartsResult>`,
  )
}

function listUploads(ctx: Ctx, b: Bucket) {
  const prefix = ctx.qs.get('prefix') ?? ''
  const rows = q.all<UploadRow>('SELECT * FROM s3_uploads WHERE user_id=? AND bucket=? ORDER BY object_key, created_at LIMIT 1000', [ctx.user!.id, b.name]).filter((u) =>
    u.object_key.startsWith(prefix),
  )
  const items = rows.map((u) => `<Upload><Key>${esc(u.object_key)}</Key><UploadId>${u.id}</UploadId><Initiated>${iso(u.created_at)}</Initiated><StorageClass>STANDARD</StorageClass></Upload>`).join('')
  sendXml(ctx, 200, `<ListMultipartUploadsResult xmlns="${XMLNS}"><Bucket>${esc(b.name)}</Bucket><Prefix>${esc(prefix)}</Prefix><MaxUploads>1000</MaxUploads><IsTruncated>false</IsTruncated>${items}</ListMultipartUploadsResult>`)
}

/** 오래된(7일) 미완료 멀티파트 업로드 정리 */
export function cleanupS3Uploads() {
  const cutoff = now() - 7 * 86400_000
  for (const u of q.all<{ id: string }>('SELECT id FROM s3_uploads WHERE created_at<?', [cutoff])) abortUploadFiles(u.id)
  // 키가 끊긴 업로드
  for (const u of q.all<{ id: string }>('SELECT s.id FROM s3_uploads s LEFT JOIN api_keys k ON k.id=s.key_id WHERE k.id IS NULL OR k.revoked_at IS NOT NULL')) abortUploadFiles(u.id)
}

// ───────── 서버 ─────────

async function onRequest(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = req.url ?? '/'
  const qi = url.indexOf('?')
  const rawPath = qi < 0 ? url : url.slice(0, qi)
  const query = parseQuery(qi < 0 ? '' : url.slice(qi + 1))
  const ctx: Ctx = {
    req,
    res,
    reqId: crypto.randomBytes(8).toString('hex').toUpperCase(),
    method: (req.method ?? 'GET').toUpperCase(),
    rawPath,
    query,
    qs: new Map(query),
    bucketName: '',
    objectKey: '',
    ip: (String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || req.socket.remoteAddress) ?? null,
    payloadHash: null,
    verified: false,
    bytesIn: 0,
    bytesOut: 0,
  }
  try {
    let p: string
    try {
      p = decodeURIComponent(rawPath)
    } catch {
      throw new S3Error('InvalidURI', '경로를 해석할 수 없습니다')
    }
    p = p.replace(/^\/+/, '')
    const slash = p.indexOf('/')
    ctx.bucketName = slash < 0 ? p : p.slice(0, slash)
    ctx.objectKey = slash < 0 ? '' : p.slice(slash + 1)
    await handle(ctx)
  } catch (e) {
    // 본문을 다 받지 않은 채 응답하면 일부 클라이언트가 연결 오류로 본다
    if (!req.readableEnded) req.resume()
    sendError(ctx, e)
  } finally {
    if (ctx.key) {
      try {
        touchApiKey(ctx.key.id, ctx.ip, ctx.bytesIn, ctx.bytesOut)
      } catch {
        // 무시
      }
    }
  }
}

export function startS3Server(tls: { key: Buffer; cert: Buffer } | null) {
  if (!config.s3Port) return null
  const handler = (req: http.IncomingMessage, res: http.ServerResponse) => void onRequest(req, res)
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler)
  // 큰 파일 업로드가 끊기지 않도록 요청 시간 제한을 끈다
  server.requestTimeout = 0
  server.headersTimeout = 60_000
  server.keepAliveTimeout = 65_000
  server.on('error', (e: any) => console.error(`  S3 API 를 열지 못했습니다 (포트 ${config.s3Port}): ${e?.message ?? e}`))
  server.listen(config.s3Port, config.host, () => {
    console.log(`  S3 호환 API: ${tls ? 'https' : 'http'}://${config.lanIp}:${config.s3Port}  (aws CLI / rclone 등, 관리 → 외부 링크 → API 키)`)
  })
  return server
}

async function moveIntoPlace(from: string, to: string) {
  try {
    await fsp.rename(from, to)
  } catch (e: any) {
    if (e.code !== 'EXDEV') throw e
    await fsp.copyFile(from, to)
    await fsp.unlink(from)
  }
}
