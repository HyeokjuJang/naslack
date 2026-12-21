/** 로그인 · 내 정보 · 2단계 인증 (server/src/routes/auth.ts, security.ts 의 응답 모양) */
import { REVIEW_HASH } from '../../shell/config'
import { sha256 } from '../../shell/sha256'
import { enterDemo, exitDemo } from '../../shell/state'
import { clearSaved, db, flush, me, userDTO } from '../db'
import { route } from '../router'
import { demoUnavailable, httpError, notFound } from '../util'

/** 심사용 계정 아이디 (스토어 심사 메모에 적는 값) */
const REVIEW_LOGINS = ['review@naslack.app', 'review']

function reviewLoginOk(login: string, password: string) {
  if (REVIEW_HASH) return sha256(`naslack-review:${login}:${password}`) === REVIEW_HASH
  // 개발 서버(vite dev)에서 VITE_REVIEW_HASH 를 정하지 않았을 때만: 비밀번호 "review" 를 받는다.
  // 배포용 빌드는 해시가 비어 있으면 build:app 이 실패하므로 이 분기에 오지 않는다.
  return import.meta.env.DEV && REVIEW_LOGINS.includes(login) && password === 'review'
}

export function registerAuth() {
  route(
    'GET',
    '/auth/status',
    () => ({ needsSetup: false, workspaceName: db.workspace.name, allowSignup: db.workspace.allowSignup, sso: null, passwordLogin: true }),
    { public: true },
  )

  route(
    'POST',
    '/auth/login',
    async (c) => {
      const login = String(c.body.login ?? '').trim().toLowerCase()
      const password = String(c.body.password ?? '')
      if (!reviewLoginOk(login, password)) throw httpError(401, '아이디 또는 비밀번호가 올바르지 않습니다')
      db.loggedIn = true
      // 화면이 곧 location.href 로 다시 불러오므로 바로 저장하고, 앱에도 로그인된 데모로 기억시킨다
      flush()
      await enterDemo(true, false).catch(() => {})
      return { user: userDTO(me()) }
    },
    { public: true },
  )

  route('POST', '/auth/login/2fa', () => {
    throw httpError(401, '인증 요청이 만료되었습니다. 다시 로그인하세요')
  }, { public: true })

  route(
    'POST',
    '/auth/logout',
    async () => {
      // 데모를 끝낸다: 바꾼 내용을 지우고 첫 화면(서버 주소 입력)으로 돌아가게 한다
      db.loggedIn = false
      clearSaved()
      await exitDemo().catch(() => {})
      return { ok: true }
    },
    { public: true },
  )

  route('POST', '/auth/setup', () => {
    throw demoUnavailable()
  }, { public: true })
  route('GET', '/auth/invite/:token', () => {
    throw notFound('초대 링크가 올바르지 않거나 만료되었습니다')
  }, { public: true })
  route('POST', '/auth/invite/:token', () => {
    throw demoUnavailable()
  }, { public: true })

  // 실험실의 목표관리는 데모에서 켜 둔다 (예시 목표 · 보드가 들어 있고, 휴대폰 앱의 목표 화면도 이 화면을 쓴다)
  route('GET', '/auth/me', () => ({ user: userDTO(me()), workspace: db.workspace, publicUrl: '', needs2faSetup: false, labs: { goals: true } }))

  // 2단계 인증: 꺼진 상태만 보여 준다
  route('GET', '/auth/2fa', () => ({ enabled: false, enabledAt: null, backupLeft: 0, required: false }))
  for (const p of ['/auth/2fa/setup', '/auth/2fa/enable', '/auth/2fa/backup-codes', '/auth/2fa/disable', '/users/me/password']) {
    route('POST', p, () => {
      throw demoUnavailable()
    })
  }
  // 계정 삭제: 데모에는 지울 계정이 없으니 성공으로 답하고, 앱은 데모를 나간다
  route('POST', '/users/me/delete', () => ({ ok: true }))
}
