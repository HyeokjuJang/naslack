/**
 * 데모 REST 라우터: (메서드, 경로 무늬) → 처리기. lib/api.ts 의 transport.request 가 dispatch 를 부른다.
 *
 *   route('POST', '/channels/:id/messages', (c) => {
 *     const ch = need(findChannel(c.params.id))      // 없으면 404
 *     if (!c.body.text) throw badRequest('빈 메시지')  // 서버와 같은 문구 · 상태 코드
 *     …db 를 고치고…
 *     publish('message.new', dto)                   // 서버가 보냈을 실시간 이벤트
 *     return dto                                    // 서버와 같은 JSON 모양
 *   })
 *
 * 경로는 '/api' 를 뺀 것이고 ':이름' 은 한 칸을 받는다. 응답은 JSON 처럼 복사해서 돌려주므로 db 의 객체를 그대로 return 해도 된다.
 * GET 이 아닌 요청이 끝나면 db 를 자동으로 저장한다.
 */
import { ApiError } from '../lib/api'
import type { User } from '../lib/types'
import { db, me, save } from './db'
import { clone, unauthorized } from './util'

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface Ctx {
  method: Method
  /** 쿼리를 뺀 경로 ('/channels/c_x/messages') */
  path: string
  /** ':이름' 자리의 값 (URL 디코딩됨) */
  params: Record<string, string>
  /** 쿼리 문자열 값 */
  query: Record<string, string>
  /** 요청 본문. JSON 이면 복사본, FormData · Blob 이면 그대로 */
  body: any
  /** 로그인한 사람 (db 안의 원본). public 경로에서 로그인 전이면 null */
  me: User
}

export type Handler = (c: Ctx) => unknown | Promise<unknown>

interface Route {
  method: Method
  pattern: string
  parts: string[]
  handler: Handler
  public: boolean
  /** 고정 칸 수 (많을수록 먼저 맞춘다: '/channels/browse' 가 '/channels/:id' 보다 앞) */
  score: number
}

const routes: Route[] = []
const split = (p: string) => p.split('/').filter(Boolean)

/** 처리기 등록. opts.public 이면 로그인 전에도 부를 수 있다. 같은 메서드 · 무늬를 다시 등록하면 바꿔 끼운다 */
export function route(method: Method, pattern: string, handler: Handler, opts: { public?: boolean } = {}) {
  const parts = split(pattern)
  const r: Route = { method, pattern, parts, handler, public: !!opts.public, score: parts.filter((p) => !p.startsWith(':')).length }
  const i = routes.findIndex((x) => x.method === method && x.pattern === pattern)
  if (i >= 0) routes[i] = r
  else routes.push(r)
}

/** 등록된 경로 (scripts/demo-coverage.mjs 와 점검용) */
export const listRoutes = () => routes.map((r) => ({ method: r.method, pattern: r.pattern }))

// ───────── 처리기가 없는 요청 ─────────
const fallbacks: { parts: string[]; value: unknown }[] = []
/**
 * 처리기를 만들지 않은 GET 이 돌려줄 빈 모양을 정한다 (예: fallback('/drive/usage', { mine: … })).
 * 정하지 않은 GET 은 [] 를, 쓰기 요청은 { ok: true } 를 돌려준다. 어느 쪽이든 콘솔에 남긴다.
 */
export function fallback(pattern: string, value: unknown) {
  fallbacks.push({ parts: split(pattern), value })
}

const unmapped = new Set<string>()
/** 처리기가 없어 기본값으로 답한 요청 목록 (점검용) */
export const listUnmapped = () => [...unmapped]

function match(parts: string[], segs: string[]): Record<string, string> | null {
  if (parts.length !== segs.length) return null
  const params: Record<string, string> = {}
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].startsWith(':')) {
      try {
        params[parts[i].slice(1)] = decodeURIComponent(segs[i])
      } catch {
        params[parts[i].slice(1)] = segs[i]
      }
    } else if (parts[i] !== segs[i]) return null
  }
  return params
}

const delay = () => new Promise((r) => setTimeout(r, 40 + Math.random() * 80))

/** transport.request 구현. 실패는 ApiError 로 던진다 */
export async function dispatch(method: string, fullPath: string, body?: unknown): Promise<any> {
  const m = method.toUpperCase() as Method
  const qi = fullPath.indexOf('?')
  const path = qi >= 0 ? fullPath.slice(0, qi) : fullPath
  const query = Object.fromEntries(new URLSearchParams(qi >= 0 ? fullPath.slice(qi + 1) : ''))
  const segs = split(path)

  await delay()

  let found: Route | null = null
  let params: Record<string, string> = {}
  for (const r of routes) {
    if (r.method !== m || (found && r.score <= found.score)) continue
    const p = match(r.parts, segs)
    if (p) {
      found = r
      params = p
    }
  }

  if (!found) {
    if (!db.loggedIn) throw unauthorized()
    unmapped.add(`${m} ${path}`)
    console.info(`[demo] 처리기가 없는 요청: ${m} ${path}`)
    if (m !== 'GET') return { ok: true }
    const fb = fallbacks.find((f) => match(f.parts, segs))
    return fb ? clone(fb.value) : []
  }

  if (!found.public && !db.loggedIn) throw unauthorized()
  const plain = body instanceof FormData || body instanceof Blob ? body : clone(body)
  try {
    const out = await found.handler({ method: m, path, params, query, body: plain ?? {}, me: db.loggedIn || db.meId ? me() : (null as unknown as User) })
    return out === undefined ? null : clone(out)
  } catch (e) {
    if (e instanceof ApiError) throw e
    // 처리기의 버그: 서버의 500 과 같은 모양으로 돌려주고 원인은 콘솔에 남긴다
    console.error(`[demo] ${m} ${path}`, e)
    throw new ApiError(500, '요청을 처리하지 못했습니다')
  } finally {
    if (m !== 'GET') save()
  }
}
