import { TransitionSeries, linearTiming } from '@remotion/transitions'
import { fade } from '@remotion/transitions/fade'
import { STR, type Lang } from './strings'
import { Meet, Nas, Outro, Pain, Search, Title } from './scenes'

// 장면 길이 (30fps)
export const SCENES = [360, 150, 330, 560, 400, 180] as const
export const T = 15
export const DURATION = SCENES.reduce((a, b) => a + b, 0) - T * (SCENES.length - 1)

export type Props = { lang: Lang }

export function NASlackVideo({ lang }: Props) {
  const s = STR[lang]
  const parts = [Pain, Title, Nas, Search, Meet, Outro]
  return (
    <TransitionSeries>
      {parts.map((Scene, i) => [
        i > 0 && <TransitionSeries.Transition key={`t${i}`} presentation={fade()} timing={linearTiming({ durationInFrames: T })} />,
        <TransitionSeries.Sequence key={`s${i}`} durationInFrames={SCENES[i]} premountFor={30}>
          <Scene s={s} />
        </TransitionSeries.Sequence>,
      ])}
    </TransitionSeries>
  )
}
