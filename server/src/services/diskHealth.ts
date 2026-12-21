import { getSetting, q, setSetting } from '../db'
import { broadcast } from '../lib/realtime'
import { botDm, notifyUser } from './chat'
import { settings } from './settings'
import { storageRoot } from './storage'
import { statfsSafe } from './diskUtil'
import { snapshot } from './diskInfo'
import { listZfs, memberBad, raidSetOk } from './raid'

/**
 * 저장소 상태 감시: RAID 세트/멤버 상태, 디스크 SMART, 저장소 루트 여유 공간, ZFS 풀 상태.
 * 나쁜 상태로 "바뀔 때" 한 번만 관리자에게 알린다 (이전 결과를 settings 에 저장해 재시작 후에도 중복 알림 없음).
 */

export interface HealthIssue {
  key: string
  level: 'error' | 'warning'
  title: string
  body: string
}

export interface StorageHealth {
  checkedAt: number
  durationMs: number
  trigger: string
  status: 'ok' | 'warning' | 'error'
  root: { path: string; total: number; free: number; freePct: number; low: boolean } | null
  raid: {
    uuid: string
    name: string
    type: string
    status: string
    rebuildProgress: number | null
    members: { device: string | null; uuid: string | null; status: string; progress: number | null; role: string }[]
  }[]
  zfs: { name: string; health: string }[]
  disks: { id: string; model: string; bus: string; smart: string; smartOk: boolean | null }[]
  issues: HealthIssue[]
  errors: string[]
}

const KEY = 'storage.health'
export const LOW_SPACE_PCT = 10

export const latestHealth = () => getSetting<StorageHealth | null>(KEY, null)

const statusKo = (s: string) =>
  ({ online: '정상', degraded: '성능 저하(Degraded)', offline: '오프라인(Offline)', failed: '고장(Failed)', rebuilding: '재구축 중' } as Record<string, string>)[
    s.toLowerCase()
  ] ?? s

let running: Promise<StorageHealth> | null = null
let followUp: NodeJS.Timeout | null = null

export function runHealthCheck(trigger = 'manual'): Promise<StorageHealth> {
  if (running) return running
  running = doCheck(trigger).finally(() => {
    running = null
  })
  return running
}

async function doCheck(trigger: string): Promise<StorageHealth> {
  const t0 = Date.now()
  const prev = latestHealth()
  const errors: string[] = []
  const issues: HealthIssue[] = []
  const h: StorageHealth = { checkedAt: t0, durationMs: 0, trigger, status: 'ok', root: null, raid: [], zfs: [], disks: [], issues, errors }

  // 여유 공간
  const rootPath = storageRoot()
  const st = await statfsSafe(rootPath)
  if (st && st.total > 0) {
    const freePct = Math.round((st.free / st.total) * 1000) / 10
    h.root = { path: rootPath, total: st.total, free: st.free, freePct, low: freePct < LOW_SPACE_PCT }
    if (h.root.low)
      issues.push({
        key: 'space:low',
        level: 'warning',
        title: `[저장소] 여유 공간 부족 (${freePct}% 남음)`,
        body: `저장 위치 ${rootPath} 의 여유 공간이 ${LOW_SPACE_PCT}% 미만입니다. 파일을 정리하거나 더 큰 디스크/RAID 로 저장 위치를 옮기세요.`,
      })
  } else errors.push(`저장 위치를 확인할 수 없습니다: ${rootPath}`)

  // RAID + SMART
  let diskOk = false
  try {
    const snap = await snapshot(true)
    diskOk = true
    errors.push(...snap.errors)
    for (const s of snap.raid) {
      h.raid.push({
        uuid: s.uuid,
        name: s.name,
        type: s.type,
        status: s.status,
        rebuildProgress: s.rebuildProgress,
        members: [...s.members, ...s.spares].map((m) => ({ device: m.device, uuid: m.uuid, status: m.status, progress: m.progress, role: m.role })),
      })
      if (!raidSetOk(s)) {
        const rebuilding = s.members.some((m) => m.status === 'Rebuilding')
        issues.push({
          key: `raid:${s.uuid}:${s.status}`,
          level: 'error',
          title: `[저장소] RAID '${s.name}' 상태: ${statusKo(s.status)}`,
          body: rebuilding
            ? `재구축이 진행 중입니다${s.rebuildProgress !== null ? ` (${s.rebuildProgress}%)` : ''}. 끝날 때까지 디스크를 분리하지 마세요.`
            : /^automatic$/i.test(s.rebuild ?? '')
              ? '구성 디스크 중 일부가 빠졌습니다. 케이블이나 케이스 전원이 빠진 경우 다시 연결하면 자동으로 다시 맞춥니다. 디스크가 고장 났다면 관리자 > 저장소 > RAID 에서 새 디스크로 미러 복구를 진행하세요.'
              : '구성 디스크 중 일부에 문제가 있습니다. 관리자 > 저장소 > RAID 에서 상태를 확인하고 새 디스크로 미러 복구를 진행하세요.',
        })
      }
      for (const m of [...s.members, ...s.spares]) {
        if (!memberBad(m)) continue
        const id = m.device ?? m.uuid ?? '?'
        issues.push({
          key: `raid:${s.uuid}:member:${m.uuid ?? m.device}:${m.status}`,
          level: 'error',
          title: `[저장소] RAID '${s.name}' 의 ${m.role === 'spare' ? '스페어' : '멤버'} ${id} 상태: ${statusKo(m.status)}`,
          body: '디스크 연결을 확인하고, 고장이라면 새 디스크로 교체한 뒤 미러 복구를 진행하세요.',
        })
      }
    }
    for (const id of snap.physical) {
      const inf = snap.info.get(id) ?? {}
      const smart = String(inf.SMARTStatus ?? 'Unknown')
      const ok = !smart || /not supported|unknown/i.test(smart) ? null : /^verified$/i.test(smart)
      const model = String(inf.MediaName || inf.IORegistryEntryName || id)
      h.disks.push({ id, model, bus: String(inf.BusProtocol ?? ''), smart, smartOk: ok })
      if (ok === false)
        issues.push({
          key: `smart:${model}|${inf.Size ?? ''}:${smart}`,
          level: 'error',
          title: `[저장소] 디스크 ${id} (${model}) SMART 경고: ${smart}`,
          body: '디스크 고장이 임박했을 수 있습니다. 즉시 데이터를 백업하고 디스크 교체를 준비하세요.',
        })
    }
  } catch (e: any) {
    errors.push(`디스크 정보를 읽지 못했습니다: ${e?.message ?? e}`)
  }
  if (!diskOk && prev) {
    // 조회 실패 시 이전 RAID/SMART 문제를 유지 (해결된 것으로 잘못 알리지 않도록)
    for (const i of prev.issues) if (/^(raid|smart):/.test(i.key) && !issues.some((x) => x.key === i.key)) issues.push(i)
  }

  // ZFS
  const zfs = await listZfs().catch(() => ({ available: false, pools: [] as any[] }))
  for (const p of zfs.pools) {
    h.zfs.push({ name: p.name, health: p.health })
    if (!/^online$/i.test(p.health))
      issues.push({
        key: `zfs:${p.name}:${p.health}`,
        level: 'error',
        title: `[저장소] ZFS 풀 '${p.name}' 상태: ${p.health}`,
        body: '`zpool status` 로 고장 난 디스크를 확인하고 교체(zpool replace)하세요.',
      })
  }

  h.status = issues.some((i) => i.level === 'error') ? 'error' : issues.length ? 'warning' : 'ok'
  h.durationMs = Date.now() - t0
  setSetting(KEY, h)
  broadcast('storage.health', h)
  notifyTransitions(prev, h)

  // 재구축 중이면 1분 뒤 다시 확인 (진행률 갱신)
  if (h.raid.some((s) => s.members.some((m) => m.status === 'Rebuilding')) && !followUp) {
    followUp = setTimeout(() => {
      followUp = null
      void runHealthCheck('rebuild').catch(() => {})
    }, 60_000)
    followUp.unref?.()
  }
  return h
}

function adminIds(): string[] {
  return q.all<{ id: string }>("SELECT id FROM users WHERE role IN ('owner','admin') AND active=1").map((r) => r.id)
}

function notifyTransitions(prev: StorageHealth | null, cur: StorageHealth) {
  // key = "<대상>:<상태>" — 같은 대상이 다른 나쁜 상태로 바뀌면 새 알림, 대상의 문제가 모두 사라지면 해결 알림
  const group = (k: string) => k.replace(/:[^:]*$/, '')
  const prevKeys = new Set((prev?.issues ?? []).map((i) => i.key))
  const curGroups = new Set(cur.issues.map((i) => group(i.key)))
  const fresh = cur.issues.filter((i) => !prevKeys.has(i.key))
  const resolved = (prev?.issues ?? []).filter((i) => !curGroups.has(group(i.key)))
  if (!fresh.length && !resolved.length) return
  const admins = adminIds()
  for (const i of fresh) {
    for (const uid of admins) {
      try {
        notifyUser(uid, { kind: 'storage', title: i.title, body: i.body, link: '/admin/storage' })
        botDm(uid, `${i.title}\n${i.body}`, { kind: 'storage', key: i.key, link: '/admin/storage' })
      } catch (e) {
        console.error('[storage] 알림 실패', e)
      }
    }
  }
  if (resolved.length) {
    const text = `[저장소] 문제가 해결되었습니다:\n${resolved.map((i) => `- ${i.title.replace(/^\[저장소\]\s*/, '')}`).join('\n')}`
    for (const uid of admins) {
      try {
        botDm(uid, text, { kind: 'storage', resolved: resolved.map((i) => i.key) })
      } catch (e) {
        console.error('[storage] 알림 실패', e)
      }
    }
  }
}

let started = false
export function startHealthMonitor() {
  if (started) return
  started = true
  const t = setTimeout(() => void runHealthCheck('boot').catch((e) => console.error('[storage] 상태 검사 실패', e)), 10_000)
  t.unref?.()
  const iv = setInterval(() => void runHealthCheck('interval').catch((e) => console.error('[storage] 상태 검사 실패', e)), 5 * 60_000)
  iv.unref?.()
}
