import { useEffect, useState } from 'react'

/** 폰 화면 너비인지 (768px 미만). 화면을 돌리거나 창 크기를 바꾸면 다시 계산한다 */
export const PHONE_QUERY = '(max-width: 767px)'
export function useIsPhone() {
  const [m, setM] = useState(() => typeof window !== 'undefined' && window.matchMedia(PHONE_QUERY).matches)
  useEffect(() => {
    const mq = window.matchMedia(PHONE_QUERY)
    const h = () => setM(mq.matches)
    mq.addEventListener('change', h)
    return () => mq.removeEventListener('change', h)
  }, [])
  return m
}
