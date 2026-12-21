import { q } from '../db'

/** 자주 쓰는 슬랙 이모지 이름 → 유니코드. 모르는 이름은 :name: 그대로 둔다. */
export const EMOJI: Record<string, string> = {
  '+1': '👍', thumbsup: '👍', '-1': '👎', thumbsdown: '👎', heart: '❤️', joy: '😂', eyes: '👀', tada: '🎉',
  white_check_mark: '✅', heavy_check_mark: '✔️', ballot_box_with_check: '☑️', pray: '🙏', fire: '🔥', '100': '💯',
  smile: '😄', smiley: '😃', grinning: '😀', grin: '😁', laughing: '😆', satisfied: '😆', sweat_smile: '😅',
  rolling_on_the_floor_laughing: '🤣', rofl: '🤣', slightly_smiling_face: '🙂', upside_down_face: '🙃', wink: '😉',
  blush: '😊', innocent: '😇', relaxed: '☺️', heart_eyes: '😍', smiling_face_with_3_hearts: '🥰', star_struck: '🤩',
  kissing_heart: '😘', kissing_smiling_eyes: '😙', yum: '😋', stuck_out_tongue: '😛', stuck_out_tongue_winking_eye: '😜',
  stuck_out_tongue_closed_eyes: '😝', zany_face: '🤪', money_mouth_face: '🤑', hugging_face: '🤗', hugs: '🤗',
  thinking_face: '🤔', thinking: '🤔', face_with_monocle: '🧐', face_with_raised_eyebrow: '🤨', shushing_face: '🤫',
  zipper_mouth_face: '🤐', neutral_face: '😐', expressionless: '😑', no_mouth: '😶', smirk: '😏', unamused: '😒',
  face_with_rolling_eyes: '🙄', roll_eyes: '🙄', grimacing: '😬', lying_face: '🤥', relieved: '😌', pensive: '😔',
  sleepy: '😪', drooling_face: '🤤', sleeping: '😴', mask: '😷', face_with_thermometer: '🤒', nauseated_face: '🤢',
  sneezing_face: '🤧', hot_face: '🥵', cold_face: '🥶', woozy_face: '🥴', dizzy_face: '😵', exploding_head: '🤯',
  cowboy_hat_face: '🤠', partying_face: '🥳', sunglasses: '😎', nerd_face: '🤓', confused: '😕', worried: '😟',
  slightly_frowning_face: '🙁', white_frowning_face: '☹️', open_mouth: '😮', hushed: '😯', astonished: '😲', flushed: '😳',
  pleading_face: '🥺', face_holding_back_tears: '🥹', frowning: '😦', anguished: '😧', fearful: '😨', cold_sweat: '😰',
  disappointed_relieved: '😥', cry: '😢', sob: '😭', scream: '😱', confounded: '😖', persevere: '😣', disappointed: '😞',
  sweat: '😓', weary: '😩', tired_face: '😫', yawning_face: '🥱', triumph: '😤', rage: '😡', pout: '😡', angry: '😠',
  face_with_symbols_on_mouth: '🤬', smiling_imp: '😈', skull: '💀', poop: '💩', hankey: '💩', shit: '💩',
  clown_face: '🤡', ghost: '👻', alien: '👽', robot_face: '🤖', melting_face: '🫠', saluting_face: '🫡', salute: '🫡',
  smiley_cat: '😺', joy_cat: '😹', heart_eyes_cat: '😻', scream_cat: '🙀', crying_cat_face: '😿',
  see_no_evil: '🙈', hear_no_evil: '🙉', speak_no_evil: '🙊',
  wave: '👋', raised_back_of_hand: '🤚', raised_hand: '✋', hand: '✋', ok_hand: '👌', pinched_fingers: '🤌', v: '✌️',
  crossed_fingers: '🤞', love_you_gesture: '🤟', metal: '🤘', the_horns: '🤘', call_me_hand: '🤙', point_left: '👈',
  point_right: '👉', point_up: '☝️', point_up_2: '👆', point_down: '👇', fist: '✊', facepunch: '👊', punch: '👊',
  clap: '👏', raised_hands: '🙌', open_hands: '👐', palms_up_together: '🤲', heart_hands: '🫶', handshake: '🤝',
  muscle: '💪', writing_hand: '✍️', nail_care: '💅', brain: '🧠', eye: '👁️', kiss: '💋',
  orange_heart: '🧡', yellow_heart: '💛', green_heart: '💚', blue_heart: '💙', purple_heart: '💜', black_heart: '🖤',
  white_heart: '🤍', brown_heart: '🤎', broken_heart: '💔', two_hearts: '💕', sparkling_heart: '💖', heartpulse: '💗',
  heartbeat: '💓', revolving_hearts: '💞', gift_heart: '💝', heavy_heart_exclamation_mark_ornament: '❣️',
  star: '⭐', star2: '🌟', sparkles: '✨', zap: '⚡', boom: '💥', collision: '💥', dizzy: '💫', sweat_drops: '💦',
  droplet: '💧', zzz: '💤', dash: '💨', speech_balloon: '💬', thought_balloon: '💭',
  x: '❌', heavy_multiplication_x: '✖️', negative_squared_cross_mark: '❎', exclamation: '❗', heavy_exclamation_mark: '❗',
  grey_exclamation: '❕', question: '❓', grey_question: '❔', bangbang: '‼️', interrobang: '⁉️', warning: '⚠️',
  no_entry: '⛔', no_entry_sign: '🚫', red_circle: '🔴', large_blue_circle: '🔵', large_green_circle: '🟢',
  large_yellow_circle: '🟡', large_orange_circle: '🟠', white_circle: '⚪', black_circle: '⚫',
  heavy_plus_sign: '➕', heavy_minus_sign: '➖', new: '🆕', ok: '🆗', cool: '🆒', free: '🆓', up: '🆙', sos: '🆘',
  information_source: 'ℹ️', recycle: '♻️', arrow_up: '⬆️', arrow_down: '⬇️', arrow_left: '⬅️', arrow_right: '➡️',
  arrows_counterclockwise: '🔄', repeat: '🔁', rocket: '🚀', bulb: '💡', memo: '📝', pencil: '📝', pencil2: '✏️',
  calendar: '📆', date: '📅', clipboard: '📋', pushpin: '📌', round_pushpin: '📍', paperclip: '📎', link: '🔗',
  lock: '🔒', unlock: '🔓', key: '🔑', bell: '🔔', no_bell: '🔕', mega: '📣', loudspeaker: '📢', email: '📧',
  envelope: '✉️', inbox_tray: '📥', outbox_tray: '📤', package: '📦', chart_with_upwards_trend: '📈',
  chart_with_downwards_trend: '📉', bar_chart: '📊', computer: '💻', iphone: '📱', phone: '☎️', telephone_receiver: '📞',
  camera: '📷', movie_camera: '🎥', tv: '📺', hourglass: '⌛', hourglass_flowing_sand: '⏳', alarm_clock: '⏰',
  stopwatch: '⏱️', watch: '⌚', moneybag: '💰', dollar: '💵', credit_card: '💳', gift: '🎁', balloon: '🎈',
  confetti_ball: '🎊', trophy: '🏆', medal: '🏅', sports_medal: '🏅', first_place_medal: '🥇', crown: '👑', gem: '💎',
  hammer: '🔨', wrench: '🔧', hammer_and_wrench: '🛠️', gear: '⚙️', mag: '🔍', mag_right: '🔎', books: '📚', book: '📖',
  bookmark: '🔖', label: '🏷️', file_folder: '📁', open_file_folder: '📂', page_facing_up: '📄', scroll: '📜', bug: '🐛',
  construction: '🚧', rotating_light: '🚨', checkered_flag: '🏁', triangular_flag_on_post: '🚩', dart: '🎯',
  video_game: '🎮', coffee: '☕', tea: '🍵', beer: '🍺', beers: '🍻', wine_glass: '🍷', clinking_glasses: '🥂',
  pizza: '🍕', hamburger: '🍔', cake: '🍰', birthday: '🎂', cookie: '🍪', doughnut: '🍩', apple: '🍎', rice: '🍚',
  ramen: '🍜', sushi: '🍣', poultry_leg: '🍗', sunny: '☀️', cloud: '☁️', umbrella: '☔', snowflake: '❄️', rainbow: '🌈',
  seedling: '🌱', herb: '🌿', four_leaf_clover: '🍀', cherry_blossom: '🌸', rose: '🌹', sunflower: '🌻', tulip: '🌷',
  earth_asia: '🌏', globe_with_meridians: '🌐', crescent_moon: '🌙', dog: '🐶', cat: '🐱', mouse: '🐭', rabbit: '🐰',
  fox_face: '🦊', bear: '🐻', panda_face: '🐼', koala: '🐨', tiger: '🐯', lion_face: '🦁', cow: '🐮', pig: '🐷',
  frog: '🐸', monkey_face: '🐵', chicken: '🐔', penguin: '🐧', bird: '🐦', unicorn_face: '🦄', bee: '🐝', honeybee: '🐝',
  turtle: '🐢', snake: '🐍', octopus: '🐙', whale: '🐳', dolphin: '🐬', fish: '🐟', crab: '🦀', sloth: '🦥',
  bow: '🙇', raising_hand: '🙋', shrug: '🤷', 'man-shrugging': '🤷‍♂️', 'woman-shrugging': '🤷‍♀️', facepalm: '🤦',
  face_palm: '🤦', 'man-facepalming': '🤦‍♂️', 'woman-facepalming': '🤦‍♀️', ok_woman: '🙆', no_good: '🙅', running: '🏃',
  walking: '🚶', dancer: '💃', man_dancing: '🕺', kr: '🇰🇷', 'flag-kr': '🇰🇷', us: '🇺🇸', 'flag-us': '🇺🇸', jp: '🇯🇵',
  'flag-jp': '🇯🇵',
}

export function slackEmoji(name: string): string {
  const base = name.replace(/::skin-tone-\d$/, '').replace(/:skin-tone-\d$/, '')
  return EMOJI[base] ?? `:${base}:`
}

/** :name: (피부색 표기 포함) → 유니코드. 모르는 이름은 그대로 */
export const emojifyPlain = (s: string, skip?: Set<string>) =>
  s.replace(/:([a-z0-9_+'-]+)(?:::skin-tone-\d)?:/g, (m, name: string) => (EMOJI[name] && !skip?.has(name) ? EMOJI[name] : m))

/**
 * 사용자가 쓴 글의 :fire: 같은 슬랙 이모지 이름을 유니코드로 바꾼다 (슬랙과 같은 입력 습관).
 * 코드(`...`, ```...```) 안과 같은 이름의 커스텀 이모지는 건드리지 않는다.
 */
export function emojifyText(text: string) {
  if (!text.includes(':')) return text
  const custom = new Set(q.all<{ name: string }>('SELECT name FROM custom_emoji').map((r) => r.name))
  return text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) => (i % 2 ? part : emojifyPlain(part, custom)))
    .join('')
}
