import { getSetting, setSetting } from '../db'
import { config } from '../config'

export interface SearchTuning {
  /** 1등보다 이만큼 넘게 낮으면 숨긴다 */
  window: number
  /**
   * 모달리티별 여유: 질의와 그 모달리티의 '보통' 청크(무작위 표본 중앙값)보다 이만큼은 더 비슷해야 관련 있다고 본다.
   * 사진·음성 임베딩은 아무 질의와도 비슷하게 나오는 편이라 절대 유사도보다 이 차이가 훨씬 잘 가른다.
   */
  margin: { text: number; image: number; audio: number }
  /** 표본이 8개 미만인 모달리티의 기준선 = 글 기준선 − 이 값 */
  offsets: { text: number; image: number; audio: number }
  /** @deprecated 예전 방식(절대 유사도 기준). 지금은 쓰지 않는다 */
  minScore?: number
}

export interface AppSettings {
  workspace: { name: string; timezone: string; allowSignup: boolean }
  storage: {
    root: string
    scanIntervalMin: number
    maxUploadGB: number
    trashDays: number
    /** NASlack 이 만든 ZFS 풀의 매일 스냅샷 보관 개수 (0 이면 끔) */
    zfsSnapshotKeep: number
  }
  ai: {
    ollamaUrl: string
    model: string
    dims: number // 768 | 512 | 256 | 128 (Matryoshka)
    queryPrefix: string
    docPrefix: string
    image: boolean
    audio: boolean
    audioSegmentSec: number
    videoFrameIntervalSec: number
    maxVideoFrames: number
    maxTextChunks: number
    captionModel: string // 선택: Ollama 비전 LLM (예: gemma3) 으로 이미지/키프레임 설명 생성
    /** 스캔한 PDF·사진 속 글자 인식 (macOS Vision) */
    ocr: boolean
    /**
     * 검색 관련도 판단. 점수 = (질의와의 유사도 − 그 모달리티 기준선 − margin) + keywordWeight × 키워드 일치율.
     * 0 이상이면서 1등과 window 이내인 결과만 보여 준다. 질의 단어가 모두 단어 첫머리에서 맞으면 항상 보인다.
     * 기본값은 embeddinggemma-2 로 측정한 값이다. 모델을 바꾸면 다시 맞춰야 한다.
     */
    search: SearchTuning & {
      imageQuery: SearchTuning
      /** 키워드 일치율(0~1)에 곱해 더하는 보너스. 단어 중간에서만 맞으면 절반만 친다 */
      keywordWeight: number
      /** 글과 첨부 파일을 합칠 때 글 점수에서 빼는 값 (내용이 맞는 첨부가 '사진 공유' 같은 글보다 앞서도록) */
      captionPenalty: number
    }
    capabilities?: { text: boolean; image: boolean; audio: boolean; checkedAt: number; error?: string; dims?: number }
  }
  stt: {
    provider: 'none' | 'whisper-cpp' | 'openai'
    whisperBin: string
    whisperModel: string
    language: string
    apiBaseUrl: string
    apiKey: string
    apiModel: string
  }
  llm: {
    provider: 'none' | 'anthropic' | 'openai' | 'ollama'
    apiKey: string
    model: string
    baseUrl: string
  }
  media: { hwaccel: boolean; maxHeight: number; autoTranscode: boolean }
  meetings: {
    defaultRecordMode: 'none' | 'minutes' | 'audio' | 'video'
    keepRawTracks: boolean
    /** 계정 없는 외부인 참가 링크 허용 */
    allowGuestLinks: boolean
    /** 회의가 끝난 뒤 보관 일수 (0 = 무기한). '영구 보관' 표시한 회의는 제외 */
    retention: { videoDays: number; audioDays: number; allDays: number }
  }
  google: { clientId: string; clientSecret: string }
  /** S3 호환 API (API 키로 업로드/다운로드) */
  api: { s3Enabled: boolean; allowGuests: boolean }
  /** 푸시 알림 (설치형 웹앱 + 네이티브 앱). relayUrl: 앱 푸시 중계 서버 주소, 비우면 기본값 (config.pushRelayUrl) */
  push: { enabled: boolean; relayUrl: string }
  /** 회의에 알려 줄 공인 IP ('' = 사내에서만, 'auto' = 자동 감지, 또는 IP). 회사 밖 참가자가 공유기 포트포워딩으로 들어올 때 필요 */
  network: {
    publicIp: string
    /** 회사 밖 접속 방식 (처음 설정 때 고름): local 사무실 안에서만 / router 공유기 포트포워딩 / tunnel 웹은 Cloudflare Tunnel·회의 포트만 열기 / tailscale 사내 VPN */
    mode: '' | 'local' | 'router' | 'tunnel' | 'tailscale'
  }
  /** 로그인 보안 */
  security: { require2fa: boolean; passwordLogin: boolean }
  /** OIDC 통합 로그인 (Google Workspace, Microsoft Entra, Keycloak, Okta 등) */
  sso: {
    enabled: boolean
    issuer: string
    clientId: string
    clientSecret: string
    buttonLabel: string
    /** 처음 로그인한 사람의 계정을 자동으로 만든다 (아니면 같은 이메일의 기존 계정만 연결) */
    autoCreate: boolean
    /** 쉼표로 구분한 허용 이메일 도메인 (비우면 모두) */
    allowedDomains: string
  }
  /** 메시지 보관 기간 (0 = 무기한). 채널마다 따로 정할 수 있다 */
  retention: { channelDays: number; dmDays: number }
  /** DB 자동 백업. dir 을 비우면 저장 위치/.naslack/backups */
  backup: { enabled: boolean; hour: number; keep: number; dir: string }
  /** 자동 업데이트. url 을 비우면 기본 업데이트 서버. 라이선스는 settings 키 'update.license' 에 따로 둔다 */
  update: { autoCheck: boolean; autoInstall: boolean; hour: number; url: string }
  /** 실험실: 아직 개인적이거나 실험적인 기능. 관리자가 켜면 모든 사용자에게 보인다 */
  labs: { goals: boolean }
}

export const defaultSettings: AppSettings = {
  workspace: { name: 'NASlack', timezone: 'Asia/Seoul', allowSignup: false },
  storage: { root: config.defaultStorageRoot, scanIntervalMin: 10, maxUploadGB: 50, trashDays: 30, zfsSnapshotKeep: 14 },
  ai: {
    ollamaUrl: process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434',
    model: process.env.EMBED_MODEL ?? 'embeddinggemma-2',
    dims: 768,
    queryPrefix: 'task: search result | query: ',
    docPrefix: 'title: {title} | text: ',
    image: true,
    audio: true,
    audioSegmentSec: 30,
    videoFrameIntervalSec: 10,
    maxVideoFrames: 120,
    maxTextChunks: 400,
    captionModel: '',
    ocr: true,
    search: {
      window: 0.1,
      // 관련 있는 결과는 기준선보다 글 0.10~0.16, 사진 0.08~0.16, 음성 0.06~0.15 높았고 무관한 결과는 대개 그 아래였다
      margin: { text: 0.09, image: 0.085, audio: 0.06 },
      offsets: { text: 0, image: 0.07, audio: 0.06 },
      keywordWeight: 0.06,
      captionPenalty: 0.03,
      imageQuery: { window: 0.15, margin: { text: 0.12, image: 0.12, audio: 0.12 }, offsets: { text: -0.12, image: 0, audio: -0.12 } },
    },
  },
  stt: {
    provider: 'none',
    whisperBin: 'whisper-cli',
    whisperModel: '',
    language: 'ko',
    apiBaseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    apiModel: 'whisper-1',
  },
  llm: { provider: 'none', apiKey: '', model: 'claude-sonnet-5-5', baseUrl: '' },
  media: { hwaccel: config.isMac, maxHeight: 1080, autoTranscode: true },
  meetings: { defaultRecordMode: 'minutes', keepRawTracks: false, allowGuestLinks: true, retention: { videoDays: 0, audioDays: 0, allDays: 0 } },
  google: { clientId: '', clientSecret: '' },
  api: { s3Enabled: true, allowGuests: false },
  push: { enabled: true, relayUrl: '' },
  network: { publicIp: '', mode: '' },
  security: { require2fa: false, passwordLogin: true },
  sso: { enabled: false, issuer: '', clientId: '', clientSecret: '', buttonLabel: '회사 계정으로 로그인', autoCreate: false, allowedDomains: '' },
  retention: { channelDays: 0, dmDays: 0 },
  backup: { enabled: true, hour: 3, keep: 14, dir: '' },
  update: { autoCheck: true, autoInstall: false, hour: 4, url: '' },
  labs: { goals: false },
}

function deepMerge<T>(base: T, over: any): T {
  if (!over || typeof over !== 'object') return base
  const out: any = Array.isArray(base) ? [...(base as any)] : { ...base }
  for (const [k, v] of Object.entries(over)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof (base as any)?.[k] === 'object') out[k] = deepMerge((base as any)[k], v)
    else if (v !== undefined) out[k] = v
  }
  return out
}

let cached: AppSettings | null = null
export function settings(): AppSettings {
  if (!cached) cached = deepMerge(defaultSettings, getSetting('app', {}))
  return cached
}

const SECRET_KEYS = [
  ['stt', 'apiKey'],
  ['llm', 'apiKey'],
  ['google', 'clientSecret'],
  ['sso', 'clientSecret'],
] as const
const MASK = '••••••••'

export function updateSettings(patch: any): AppSettings {
  const cur = settings()
  // 마스킹된 비밀값은 그대로 유지
  for (const [sec, key] of SECRET_KEYS) {
    if (patch?.[sec]?.[key] === MASK) delete patch[sec][key]
  }
  const next = deepMerge(cur, patch)
  setSetting('app', next)
  cached = next
  return next
}

export function publicSettings() {
  const s = JSON.parse(JSON.stringify(settings())) as AppSettings
  for (const [sec, key] of SECRET_KEYS) {
    if ((s as any)[sec][key]) (s as any)[sec][key] = MASK
  }
  return s
}

export const llmEnabled = () => settings().llm.provider !== 'none' && (settings().llm.provider === 'ollama' || !!settings().llm.apiKey)
export const sttEnabled = () => {
  const s = settings().stt
  return s.provider === 'whisper-cpp' ? !!s.whisperModel : s.provider === 'openai' ? !!s.apiKey : false
}
