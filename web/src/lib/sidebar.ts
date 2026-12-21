import type { Channel, SidebarSection } from './types'
import { tr } from './i18n'

export interface SidebarGroup {
  key: string
  title: string
  section?: SidebarSection
  kind: 'starred' | 'custom' | 'channels' | 'dms'
  items: Channel[]
}

const byName = (a: Channel, b: Channel) => (a.name ?? '').localeCompare(b.name ?? '')
const byRecent = (a: Channel, b: Channel) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0)
const isDm = (c: Channel) => c.kind === 'dm' || c.kind === 'group'

/** 사이드바에 보이는 순서 그대로 채널을 묶는다 (즐겨찾기 → 내 섹션 → 채널 → DM). 단축키 이동도 이 순서를 쓴다 */
export function sidebarGroups(channels: Channel[], sections: SidebarSection[]): SidebarGroup[] {
  const sectionIds = new Set(sections.map((s) => s.id))
  const inSection = (c: Channel) => !c.starred && !!c.sectionId && sectionIds.has(c.sectionId)
  const rest = channels.filter((c) => !c.starred && !inSection(c))
  return [
    { key: 'starred', title: tr('즐겨찾기'), kind: 'starred' as const, items: channels.filter((c) => c.starred).sort(byName) },
    ...sections.map((s) => ({
      key: s.id,
      title: s.name,
      section: s,
      kind: 'custom' as const,
      items: channels.filter((c) => !c.starred && c.sectionId === s.id).sort((a, b) => Number(isDm(a)) - Number(isDm(b)) || byName(a, b)),
    })),
    { key: 'channels', title: tr('채널'), kind: 'channels' as const, items: rest.filter((c) => !isDm(c)).sort(byName) },
    { key: 'dms', title: tr('다이렉트 메시지'), kind: 'dms' as const, items: rest.filter(isDm).sort(byRecent) },
  ]
}

const COLLAPSE_KEY = 'sidebar:collapsed'
export function loadCollapsed(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(COLLAPSE_KEY) ?? '{}')
  } catch {
    return {}
  }
}
export function saveCollapsed(v: Record<string, boolean>) {
  try {
    localStorage.setItem(COLLAPSE_KEY, JSON.stringify(v))
  } catch {
    /* 저장 못 해도 동작에는 지장 없음 */
  }
}

/** 접힌 섹션은 건너뛰고, 보이는 순서대로 펼친 목록 */
export function visibleOrder(channels: Channel[], sections: SidebarSection[]): Channel[] {
  const collapsed = loadCollapsed()
  return sidebarGroups(channels, sections).flatMap((g) => (collapsed[g.key] ? g.items.filter((c) => c.unread > 0) : g.items))
}
