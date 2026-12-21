import crypto from 'node:crypto'
import { Transform, type TransformCallback } from 'node:stream'

/**
 * AWS Signature Version 4 (S3) 검증.
 *  - Authorization 헤더 방식과 미리 서명된 URL(쿼리) 방식
 *  - 본문: 해시 지정 / UNSIGNED-PAYLOAD / aws-chunked (청크마다 서명, 또는 서명 없이 체크섬 trailer)
 * 참고: https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-authenticating-requests.html
 */

export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
export const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD'
export const STREAMING_SIGNED = 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD'
export const STREAMING_SIGNED_TRAILER = 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER'
export const STREAMING_UNSIGNED_TRAILER = 'STREAMING-UNSIGNED-PAYLOAD-TRAILER'

export class S3Error extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
  ) {
    super(message)
  }
}

export interface AuthInfo {
  /** 4 = SigV4, 2 = 예전 서명 방식 (boto3 의 기본 미리 서명 URL 등) */
  version: 2 | 4
  mode: 'header' | 'query'
  accessKeyId: string
  date: string
  region: string
  service: string
  scope: string
  signedHeaders: string[]
  signature: string
  amzDate: string
  expires?: number
}

const sha256 = (d: string | Buffer) => crypto.createHash('sha256').update(d).digest('hex')
const hmac = (key: Buffer | string, d: string) => crypto.createHmac('sha256', key).update(d, 'utf8').digest()

/** RFC 3986 방식 인코딩 (A-Z a-z 0-9 - _ . ~ 만 그대로) */
export function uriEncode(s: string, keepSlash = false): string {
  let out = encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  if (keepSlash) out = out.replace(/%2F/g, '/')
  return out
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/** 쿼리 문자열 → [이름, 값] (디코딩) */
export function parseQuery(raw: string): [string, string][] {
  if (!raw) return []
  return raw
    .split('&')
    .filter(Boolean)
    .map((p) => {
      const i = p.indexOf('=')
      return i < 0 ? [safeDecode(p), ''] : [safeDecode(p.slice(0, i)), safeDecode(p.slice(i + 1))]
    })
}

function canonicalQuery(pairs: [string, string][], skipSignature: boolean): string {
  return pairs
    .filter(([k]) => !(skipSignature && k === 'X-Amz-Signature'))
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string {
  const v = headers[name]
  const s = Array.isArray(v) ? v.join(',') : (v ?? '')
  return s.trim().replace(/\s+/g, ' ')
}

/** "Wed, 01 Jan 2025 00:00:00 GMT" 또는 "20250101T000000Z" → ms */
export function parseAmzDate(s: string): number {
  const m = s.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/)
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])
  const t = Date.parse(s)
  return Number.isNaN(t) ? NaN : t
}
const toAmzDate = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')

/** 요청에서 서명 정보를 꺼낸다. 서명이 없으면 null */
export function parseAuth(headers: Record<string, string | string[] | undefined>, query: [string, string][]): AuthInfo | null {
  const auth = headerValue(headers, 'authorization')
  if (auth) {
    const v2 = auth.match(/^AWS ([^:\s]+):(\S+)$/)
    if (v2) {
      const date = headerValue(headers, 'x-amz-date') || headerValue(headers, 'date')
      return { ...V2_BASE, mode: 'header', accessKeyId: v2[1], signature: v2[2], amzDate: date }
    }
    const m = auth.match(/^AWS4-HMAC-SHA256\s+Credential=([^,\s]+),\s*SignedHeaders=([^,\s]+),\s*Signature=([0-9a-f]{64})\s*$/i)
    if (!m) throw new S3Error('AuthorizationHeaderMalformed', 'Authorization 헤더 형식이 올바르지 않습니다', 400)
    const cred = m[1].split('/')
    if (cred.length !== 5 || cred[4] !== 'aws4_request') throw new S3Error('AuthorizationHeaderMalformed', 'Credential 형식이 올바르지 않습니다', 400)
    let amzDate = headerValue(headers, 'x-amz-date')
    if (!amzDate) {
      const d = parseAmzDate(headerValue(headers, 'date'))
      if (Number.isNaN(d)) throw new S3Error('AccessDenied', 'x-amz-date 또는 Date 헤더가 필요합니다', 403)
      amzDate = toAmzDate(d)
    }
    return {
      version: 4,
      mode: 'header',
      accessKeyId: cred[0],
      date: cred[1],
      region: cred[2],
      service: cred[3],
      scope: cred.slice(1).join('/'),
      signedHeaders: m[2].toLowerCase().split(';'),
      signature: m[3].toLowerCase(),
      amzDate,
    }
  }
  const q = new Map(query)
  if (q.get('X-Amz-Algorithm') !== undefined) {
    if (q.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256') throw new S3Error('AuthorizationQueryParametersError', 'X-Amz-Algorithm 은 AWS4-HMAC-SHA256 이어야 합니다', 400)
    const cred = (q.get('X-Amz-Credential') ?? '').split('/')
    const sig = q.get('X-Amz-Signature') ?? ''
    const amzDate = q.get('X-Amz-Date') ?? ''
    const expires = Number(q.get('X-Amz-Expires') ?? NaN)
    if (cred.length !== 5 || cred[4] !== 'aws4_request' || !/^[0-9a-f]{64}$/i.test(sig) || !amzDate || !Number.isFinite(expires))
      throw new S3Error('AuthorizationQueryParametersError', '미리 서명된 URL 의 인증 정보가 올바르지 않습니다', 400)
    return {
      version: 4,
      mode: 'query',
      accessKeyId: cred[0],
      date: cred[1],
      region: cred[2],
      service: cred[3],
      scope: cred.slice(1).join('/'),
      signedHeaders: (q.get('X-Amz-SignedHeaders') ?? 'host').toLowerCase().split(';'),
      signature: sig.toLowerCase(),
      amzDate,
      expires,
    }
  }
  if (q.get('Signature') !== undefined && q.get('AWSAccessKeyId') !== undefined) {
    const expires = Number(q.get('Expires'))
    if (!Number.isFinite(expires)) throw new S3Error('AuthorizationQueryParametersError', 'Expires 가 필요합니다', 400)
    return { ...V2_BASE, mode: 'query', accessKeyId: q.get('AWSAccessKeyId')!, signature: q.get('Signature')!, amzDate: '', expires }
  }
  return null
}

const V2_BASE = { version: 2 as const, date: '', region: 'us-east-1', service: 's3', scope: '', signedHeaders: [] as string[] }

/** 시간 검사: 헤더 서명은 ±15분, 미리 서명 URL 은 만료 시간까지 */
export function checkTime(info: AuthInfo, at = Date.now()) {
  if (info.version === 2) {
    if (info.mode === 'query') {
      if (info.expires! * 1000 < at) throw new S3Error('AccessDenied', '만료된 URL 입니다', 403)
      if (info.expires! * 1000 - at > 7 * 86400_000 + 15 * 60_000) throw new S3Error('AuthorizationQueryParametersError', '미리 서명 URL 은 7일까지만 유효하게 만들 수 있습니다', 400)
    } else {
      const t = parseAmzDate(info.amzDate)
      if (Number.isNaN(t)) throw new S3Error('AccessDenied', 'Date 헤더가 필요합니다', 403)
      if (Math.abs(at - t) > 15 * 60_000) throw new S3Error('RequestTimeTooSkewed', '요청 시각이 서버 시각과 15분 넘게 차이 납니다. 컴퓨터 시계를 맞추세요', 403)
    }
    return
  }
  const t = parseAmzDate(info.amzDate)
  if (Number.isNaN(t)) throw new S3Error('AccessDenied', 'X-Amz-Date 형식이 올바르지 않습니다', 403)
  if (info.date !== info.amzDate.slice(0, 8)) throw new S3Error('SignatureDoesNotMatch', 'Credential 날짜와 X-Amz-Date 가 다릅니다', 403)
  if (info.service !== 's3') throw new S3Error('SignatureDoesNotMatch', `서비스 이름은 s3 이어야 합니다 (${info.service})`, 403)
  if (info.mode === 'header') {
    if (Math.abs(at - t) > 15 * 60_000) throw new S3Error('RequestTimeTooSkewed', '요청 시각이 서버 시각과 15분 넘게 차이 납니다. 컴퓨터 시계를 맞추세요', 403)
  } else {
    if (info.expires! < 1 || info.expires! > 604800) throw new S3Error('AuthorizationQueryParametersError', 'X-Amz-Expires 는 1~604800(7일) 사이여야 합니다', 400)
    if (t - at > 15 * 60_000) throw new S3Error('AccessDenied', '아직 유효하지 않은 URL 입니다', 403)
    if (t + info.expires! * 1000 < at) throw new S3Error('AccessDenied', '만료된 URL 입니다', 403)
  }
}

export function signingKey(secret: string, info: Pick<AuthInfo, 'date' | 'region' | 'service'>): Buffer {
  return hmac(hmac(hmac(hmac('AWS4' + secret, info.date), info.region), info.service), 'aws4_request')
}

export interface SignedRequest {
  method: string
  rawPath: string
  query: [string, string][]
  headers: Record<string, string | string[] | undefined>
}

function canonicalRequests(req: SignedRequest, info: AuthInfo, payloadHash: string): string[] {
  const decodedPath = safeDecode(req.rawPath)
  // 클라이언트마다 경로 인코딩이 조금씩 달라서, 받은 그대로와 다시 인코딩한 경로를 모두 시도한다
  const uris = [...new Set([req.rawPath || '/', uriEncode(decodedPath, true) || '/'])]
  const cq = canonicalQuery(req.query, info.mode === 'query')
  const ch = info.signedHeaders.map((h) => `${h}:${headerValue(req.headers, h)}\n`).join('')
  return uris.map((u) => [req.method, u, cq, ch, info.signedHeaders.join(';'), payloadHash].join('\n'))
}

/** 서명이 맞으면 서명 키를 돌려준다 (청크 서명 검증에 쓴다) */
export function verifySignature(req: SignedRequest, info: AuthInfo, secret: string, payloadHash: string): Buffer {
  if (info.version === 2) return verifyV2(req, info, secret)
  if (!info.signedHeaders.includes('host')) throw new S3Error('AccessDenied', 'host 헤더가 서명에 포함되어야 합니다', 403)
  const key = signingKey(secret, info)
  const want = Buffer.from(info.signature, 'hex')
  for (const cr of canonicalRequests(req, info, payloadHash)) {
    const sts = ['AWS4-HMAC-SHA256', info.amzDate, info.scope, sha256(cr)].join('\n')
    const got = crypto.createHmac('sha256', key).update(sts).digest()
    if (got.length === want.length && crypto.timingSafeEqual(got, want)) return key
  }
  throw new S3Error('SignatureDoesNotMatch', '서명이 맞지 않습니다. Access Key / Secret Key 와 접속 주소를 확인하세요', 403)
}

// ───────── aws-chunked 본문 ─────────

/**
 * Content-Encoding: aws-chunked 본문을 풀어 원래 데이터만 내보낸다.
 *  - 서명된 청크: 청크마다 이전 서명에 이어지는 서명을 검사 (STREAMING-AWS4-HMAC-SHA256-PAYLOAD[-TRAILER])
 *  - 서명 없는 청크: STREAMING-UNSIGNED-PAYLOAD-TRAILER (최신 AWS SDK 기본값) — 체크섬 trailer 만 붙는다
 */
export class AwsChunkedDecoder extends Transform {
  trailers: Record<string, string> = {}
  decoded = 0
  private buf: Buffer = Buffer.alloc(0)
  private state: 'size' | 'data' | 'crlf' | 'trailer' | 'done' = 'size'
  private remaining = 0
  private chunkSig = ''
  private hash: crypto.Hash | null = null
  private prevSig: string
  private trailerLines: string[] = []

  constructor(
    private o: { signed: boolean; trailer: boolean; key?: Buffer; seed?: string; amzDate?: string; scope?: string },
  ) {
    super()
    this.prevSig = o.seed ?? ''
  }

  private verifyChunk(dataHash: string) {
    if (!this.o.signed) return true
    const sts = ['AWS4-HMAC-SHA256-PAYLOAD', this.o.amzDate, this.o.scope, this.prevSig, EMPTY_SHA256, dataHash].join('\n')
    const sig = crypto.createHmac('sha256', this.o.key!).update(sts).digest('hex')
    if (sig !== this.chunkSig) return false
    this.prevSig = sig
    return true
  }

  _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    try {
      this.drain()
    } catch (e) {
      return cb(e as Error)
    }
    cb()
  }

  private line(): string | null {
    const i = this.buf.indexOf('\r\n')
    if (i < 0) {
      if (this.buf.length > 8192) throw new S3Error('IncompleteBody', 'aws-chunked 형식이 올바르지 않습니다')
      return null
    }
    const l = this.buf.subarray(0, i).toString('latin1')
    this.buf = this.buf.subarray(i + 2)
    return l
  }

  private drain() {
    for (;;) {
      if (this.state === 'size') {
        const l = this.line()
        if (l === null) return
        const [hex, ...ext] = l.split(';')
        const size = parseInt(hex, 16)
        if (!Number.isFinite(size) || size < 0 || !/^[0-9a-fA-F]+$/.test(hex.trim())) throw new S3Error('IncompleteBody', 'aws-chunked 청크 크기가 올바르지 않습니다')
        this.chunkSig = ext.find((e) => e.startsWith('chunk-signature='))?.slice(16) ?? ''
        if (this.o.signed && !this.chunkSig) throw new S3Error('SignatureDoesNotMatch', '청크 서명이 없습니다')
        if (size === 0) {
          if (!this.verifyChunk(EMPTY_SHA256)) throw new S3Error('SignatureDoesNotMatch', '마지막 청크 서명이 맞지 않습니다')
          this.state = 'trailer'
          continue
        }
        this.remaining = size
        this.hash = this.o.signed ? crypto.createHash('sha256') : null
        this.state = 'data'
      } else if (this.state === 'data') {
        if (!this.buf.length) return
        const take = this.buf.subarray(0, Math.min(this.remaining, this.buf.length))
        this.buf = this.buf.subarray(take.length)
        this.remaining -= take.length
        this.decoded += take.length
        this.hash?.update(take)
        this.push(take)
        if (this.remaining === 0) {
          if (this.hash && !this.verifyChunk(this.hash.digest('hex'))) throw new S3Error('SignatureDoesNotMatch', '청크 서명이 맞지 않습니다')
          this.state = 'crlf'
        }
      } else if (this.state === 'crlf') {
        if (this.buf.length < 2) return
        if (this.buf[0] !== 13 || this.buf[1] !== 10) throw new S3Error('IncompleteBody', 'aws-chunked 청크 구분자가 없습니다')
        this.buf = this.buf.subarray(2)
        this.state = 'size'
      } else if (this.state === 'trailer') {
        const l = this.line()
        if (l === null) return
        if (l === '') {
          this.state = 'done'
          continue
        }
        const i = l.indexOf(':')
        const name = (i < 0 ? l : l.slice(0, i)).trim().toLowerCase()
        const value = i < 0 ? '' : l.slice(i + 1).trim()
        if (name === 'x-amz-trailer-signature') {
          if (this.o.signed) {
            const body = this.trailerLines.map((t) => t + '\n').join('')
            const sts = ['AWS4-HMAC-SHA256-TRAILER', this.o.amzDate, this.o.scope, this.prevSig, sha256(body)].join('\n')
            const sig = crypto.createHmac('sha256', this.o.key!).update(sts).digest('hex')
            if (sig !== value) throw new S3Error('SignatureDoesNotMatch', 'trailer 서명이 맞지 않습니다')
          }
        } else {
          this.trailers[name] = value
          this.trailerLines.push(`${name}:${value}`)
        }
      } else {
        // done: 남는 바이트는 무시
        this.buf = Buffer.alloc(0)
        return
      }
    }
  }

  _flush(cb: TransformCallback) {
    // 서명 없는 trailer 방식은 마지막 빈 줄이 없이 끝나기도 한다
    if (this.state === 'trailer' && this.buf.length === 0) this.state = 'done'
    if (this.state !== 'done') return cb(new S3Error('IncompleteBody', '본문이 중간에 끊겼습니다'))
    cb()
  }
}

// ───────── 서명 V2 (예전 방식) ─────────

/** 서명 문자열에 들어가는 하위 리소스/응답 덮어쓰기 쿼리 */
const V2_SUBRESOURCES = new Set([
  'acl', 'cors', 'delete', 'lifecycle', 'location', 'logging', 'notification', 'partNumber', 'policy', 'requestPayment', 'restore',
  'tagging', 'torrent', 'uploadId', 'uploads', 'versionId', 'versioning', 'versions', 'website',
  'response-cache-control', 'response-content-disposition', 'response-content-encoding', 'response-content-language', 'response-content-type', 'response-expires',
])

function verifyV2(req: SignedRequest, info: AuthInfo, secret: string): Buffer {
  const h = req.headers
  const amz = Object.keys(h)
    .filter((k) => k.startsWith('x-amz-'))
    .sort()
    .map((k) => `${k}:${headerValue(h, k)}\n`)
    .join('')
  const date = info.mode === 'query' ? String(info.expires) : h['x-amz-date'] ? '' : headerValue(h, 'date')
  const sub = req.query
    .filter(([k]) => V2_SUBRESOURCES.has(k))
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => (v === '' ? k : `${k}=${v}`))
    .join('&')
  const want = Buffer.from(info.signature, 'base64')
  for (const path of [...new Set([req.rawPath || '/', uriEncode(safeDecode(req.rawPath), true) || '/'])]) {
    const resource = path + (sub ? `?${sub}` : '')
    const sts = [req.method, headerValue(h, 'content-md5'), headerValue(h, 'content-type'), date, amz + resource].join('\n')
    const got = crypto.createHmac('sha1', secret).update(sts, 'utf8').digest()
    if (got.length === want.length && crypto.timingSafeEqual(got, want)) return Buffer.alloc(0)
  }
  throw new S3Error('SignatureDoesNotMatch', '서명이 맞지 않습니다. Access Key / Secret Key 와 접속 주소를 확인하세요', 403)
}
