/**
 * NASlack 업데이트 서버 (Cloudflare Worker + R2)
 *
 *   GET /v1/latest              라이선스로 받을 수 있는 최신 릴리스
 *   GET /v1/download/<file>     릴리스 묶음 내려받기
 *
 * 모든 요청은 Authorization: Bearer <라이선스> 가 있어야 한다.
 * 라이선스는 NASLACK1.<본문>.<서명> 형식이고, 발급하는 맥의 비밀키로 서명한 것만 받는다.
 *
 * R2 구조:
 *   index.json                  { releases: Release[] }  (tools/release/release.mjs 가 갱신)
 *   releases/naslack-<v>.tgz
 */

import { type License, verifyLicense as verifyLicenseWith } from '../../shared/license'

interface Release {
  version: string
  publishedAt: number
  file: string
  size: number
  sha256: string
  signature: string // 릴리스 서명 (설치본이 직접 확인한다)
  notes: string
  minVersion?: string // 이 버전보다 낮으면 먼저 거쳐야 하는 버전이 있음
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })

// 라이선스 검증은 push-relay/ 와 같이 쓴다 (wrangler 가 묶어 넣는다)
const verifyLicense = (req: Request, env: Env) => verifyLicenseWith(req, env.LICENSE_PUBLIC_KEY, env.REVOKED)

const cmp = (a: string, b: string) => {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0)
  return 0
}

async function releases(env: Env): Promise<Release[]> {
  const obj = await env.BUCKET.get('index.json')
  if (!obj) return []
  const idx = (await obj.json()) as { releases?: Release[] }
  return (idx.releases ?? []).sort((a, b) => cmp(b.version, a.version))
}

/** 라이선스의 업데이트 기간 안에 나온 릴리스만 받을 수 있다 */
const eligible = (lic: License, r: Release) => lic.updatesUntil == null || r.publishedAt <= lic.updatesUntil

export default {
  async fetch(req, env): Promise<Response> {
    const url = new URL(req.url)
    if (req.method !== 'GET') return json({ error: 'method' }, 405)
    if (url.pathname === '/' || url.pathname === '/health') return json({ ok: true })

    const lic = await verifyLicense(req, env)
    if (!lic) return json({ error: '라이선스가 없거나 올바르지 않습니다' }, 401)
    const all = await releases(env)

    if (url.pathname === '/v1/latest') {
      const current = url.searchParams.get('current') ?? ''
      const ok = all.filter((r) => eligible(lic, r))
      const latest = ok[0] ?? null
      // 건너뛸 수 없는 버전이 있으면 그 버전을 먼저 준다
      const next = latest?.minVersion && current && cmp(current, latest.minVersion) < 0 ? (ok.find((r) => r.version === latest.minVersion) ?? latest) : latest
      const { signature, ...pub } = next ?? ({} as Release)
      return json({
        license: { id: lic.id, licensee: lic.licensee, kind: lic.kind, updatesUntil: lic.updatesUntil },
        latest: next ? { ...pub, signature } : null,
        newest: all[0]?.version ?? null, // 업데이트 기간이 끝나 못 받는 더 새 버전이 있는지 알려 주려고
      })
    }

    const dl = /^\/v1\/download\/(naslack-[0-9][0-9A-Za-z.-]*\.tgz)$/.exec(url.pathname)
    if (dl) {
      const rel = all.find((r) => r.file === dl[1])
      if (!rel) return json({ error: '없는 릴리스입니다' }, 404)
      if (!eligible(lic, rel)) return json({ error: '라이선스의 업데이트 기간이 끝났습니다' }, 403)
      const obj = await env.BUCKET.get(`releases/${rel.file}`)
      if (!obj) return json({ error: '파일이 없습니다' }, 404)
      return new Response(obj.body, {
        headers: { 'content-type': 'application/gzip', 'content-length': String(obj.size), 'content-disposition': `attachment; filename="${rel.file}"` },
      })
    }
    return json({ error: 'not found' }, 404)
  },
} satisfies ExportedHandler<Env>
