import { Composition, Still } from 'remotion'
import { DURATION, NASlackVideo } from './Video'
import { Search } from './scenes'
import { STR } from './strings'

export function Root() {
  return (
    <>
      <Composition id="naslack-ko" component={NASlackVideo} durationInFrames={DURATION} fps={30} width={1920} height={1080} defaultProps={{ lang: 'ko' as const }} />
      <Composition id="naslack-en" component={NASlackVideo} durationInFrames={DURATION} fps={30} width={1920} height={1080} defaultProps={{ lang: 'en' as const }} />
      <Composition id="search-ko" component={() => <Search s={STR.ko} />} durationInFrames={560} fps={30} width={1920} height={1080} />
    </>
  )
}
