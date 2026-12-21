import { useStore } from './store'

/** 실험실: 아직 개인적이거나 실험적인 기능. 기본은 모두 꺼짐, 관리자가 관리 › 설정에서 워크스페이스 전체에 켠다 */
export const LAB_FEATURES = [
  { key: 'goals', label: '목표관리', description: '연·분기·월·주·일 목표를 세우고 캘린더에 함께 보여 줍니다. 켜면 모든 사용자의 왼쪽 메뉴에 나타납니다.' },
] as const

export type LabKey = (typeof LAB_FEATURES)[number]['key']

export const useLab = (key: LabKey) => useStore((s) => !!s.labs[key])
