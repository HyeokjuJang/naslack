import path from 'node:path'
import { getSetting, setSetting } from '../db'
import { run } from './ffmpeg'
import { findZpool } from './raid'
import { settings } from './settings'

/**
 * NASlack 이 만든 ZFS 풀(naslack:managed=on) 돌보기: 매일 스냅샷을 찍고 오래된 것을 지운다.
 * 스냅샷은 그 시점 파일을 읽기 전용으로 남겨 두는 것이라, 실수로 지운 파일이나 랜섬웨어로 바뀐 파일을
 * /Volumes/<풀>/.zfs/snapshot/naslack-<날짜>/ 에서 꺼낼 수 있다. 바뀐 부분만큼만 공간을 쓴다.
 * (권한: 풀을 만들 때 스크립트가 'zfs allow' 로 이 계정에 snapshot·destroy 권한을 준다)
 * 주간 전체 검사(scrub)는 관리자 권한이 필요해서 풀을 만들 때 launchd 에 등록한다.
 */
const PREFIX = 'naslack-'

export interface SnapshotResult {
  at: number
  ok: boolean
  made: string[]
  pruned: string[]
  error?: string
}

export const lastSnapshotRun = () => getSetting<SnapshotResult | null>('zfs.snapshots.last', null)

async function zfsBin() {
  const zpool = await findZpool()
  if (!zpool) return null
  return zpool.includes('/') ? path.join(path.dirname(zpool), 'zfs') : 'zfs'
}

/** naslack:managed=on 인 풀 이름들 */
export async function managedPools(): Promise<string[]> {
  const zfs = await zfsBin()
  if (!zfs) return []
  const r = await run(zfs, ['get', '-H', '-d', '0', '-o', 'name,value', 'naslack:managed'], { timeoutMs: 20_000 }).catch(() => null)
  if (!r || r.code !== 0) return []
  return r.stdout
    .toString()
    .split('\n')
    .map((l) => l.split('\t'))
    .filter(([n, v]) => n && !n.includes('/') && v === 'on')
    .map(([n]) => n)
}

const pad = (n: number) => String(n).padStart(2, '0')
const day = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

export async function snapshotNow(): Promise<SnapshotResult> {
  const keep = settings().storage.zfsSnapshotKeep
  const res: SnapshotResult = { at: Date.now(), ok: true, made: [], pruned: [] }
  const zfs = await zfsBin()
  if (!zfs || keep <= 0) return res
  try {
    for (const pool of await managedPools()) {
      const name = `${pool}@${PREFIX}${day()}`
      const have = await run(zfs, ['list', '-H', '-t', 'snapshot', '-o', 'name', '-s', 'creation', '-d', '1', pool], { timeoutMs: 30_000 })
      const snaps = have.stdout
        .toString()
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.startsWith(`${pool}@${PREFIX}`))
      if (!snaps.includes(name)) {
        const r = await run(zfs, ['snapshot', '-r', name], { timeoutMs: 60_000 })
        if (r.code !== 0) throw new Error(`${name}: ${r.stderr.trim().slice(-300)}`)
        res.made.push(name)
        snaps.push(name)
      }
      for (const old of snaps.slice(0, Math.max(0, snaps.length - keep))) {
        const r = await run(zfs, ['destroy', '-r', old], { timeoutMs: 60_000 })
        if (r.code === 0) res.pruned.push(old)
      }
    }
  } catch (e: any) {
    res.ok = false
    res.error = e?.message ?? String(e)
    console.warn('[zfs] 스냅샷 실패:', res.error)
  }
  setSetting('zfs.snapshots.last', res)
  return res
}

/** 매일 새벽 2시대에 한 번 (꺼져 있었으면 켜진 뒤 26시간이 지났을 때) */
export function startZfsCare() {
  const tick = async () => {
    const last = lastSnapshotRun()
    const age = last ? Date.now() - last.at : Infinity
    if ((new Date().getHours() === 2 && age > 20 * 3600_000) || age > 26 * 3600_000) {
      if ((await managedPools()).length) await snapshotNow()
    }
  }
  setTimeout(() => void tick().catch(() => {}), 6 * 60_000)
  setInterval(() => void tick().catch(() => {}), 15 * 60_000)
}
