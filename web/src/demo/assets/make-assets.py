#!/usr/bin/env python3
"""
데모 내장 파일을 다시 만든다: python3 make-assets.py  (이 폴더에 바로 쓴다)
모두 직접 그린 도형 · 글자 · 합성음이다. rsvg-convert 와 ffmpeg (homebrew) 가 필요하다.
크기가 바뀌면 assets.ts 의 ASSET_INFO 도 고친다. 번들에는 들어가지 않는다 (어디서도 import 하지 않는다).
영어 데모(휴대폰 앱의 영어 화면)용 그림: DEMO_LANG=en python3 make-assets.py → 글자가 든 그림만 *-en.webp 로 만든다
(영상 · 소리 · PDF · 글 파일은 만들지 않는다).
"""
import os, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
W = tempfile.mkdtemp(prefix='naslack-demo-assets-')
OUT = HERE
FF = '/opt/homebrew/bin/ffmpeg'
FONT = "font-family=\"Apple SD Gothic Neo, AppleGothic, sans-serif\""
EN = os.environ.get('DEMO_LANG') == 'en'
# 영어판 그림의 글자 (t() 가 바꿔 쓴다)
TR = {
    '건너뛰기': 'Skip', '다음': 'Next', '시작하기': 'Get started',
    '팀과 바로 이야기하세요': 'Talk with your team', '파일은 한곳에 모아 둡니다': 'Keep files in one place', '회의도 여기서 시작합니다': 'Start meetings here too',
    '채널과 스레드로 대화를 정리합니다': 'Channels and threads keep talk tidy', '사진 · 영상 · 문서를 함께 봅니다': 'Photos, videos and docs together', '링크 하나로 바로 참여합니다': 'Join with a single link',
    '온보딩 화면 시안 v3': 'Onboarding screens v3', '첫 화면에서 할 일을 하나로 줄였습니다': 'One task on the first screen',
    '제품 컷 01': 'Product shot 01', '제품 컷 02': 'Product shot 02', '제품 컷 03': 'Product shot 03',
    '자세히 보기': 'Learn more', '매일 쓰는 것을 더 좋게': 'Everyday, made better', '한빛 리빙 가을 컬렉션': 'Oakline Living · Fall collection', 'A 안': 'Option A', 'B 안': 'Option B',
    '한빛디자인': 'Hanbit Design', '로고 변형안': 'Logo variations', '1안 · 밝은 바탕': '1 · Light background', '2안 · 브랜드 색': '2 · Brand color', '3안 · 어두운 바탕': '3 · Dark background',
    '색상 팔레트': 'Color palette', '주 색상': 'Primary', '보조': 'Secondary', '강조': 'Accent', '알림': 'Alert', '글자': 'Text', '바탕': 'Background',
    '아이콘 세트 24종': 'Icon set · 24 icons', '선 굵기 2.5 · 24px 격자': '2.5 stroke · 24px grid',
    '온보딩 일러스트 1차 스케치': 'Onboarding illustrations · first sketch', '사람보다 사물 중심으로': 'Objects rather than people',
    '① 대화': '① Chat', '② 파일': '② Files', '③ 회의': '③ Meetings',
}
L = (lambda s: TR.get(s, s)) if EN else (lambda s: s)


def run(*a):
    subprocess.run(a, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def svg(name, w, h, body):
    p = os.path.join(W, name + '.svg')
    with open(p, 'w') as f:
        f.write(f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}">{body}</svg>')
    png = os.path.join(W, name + '.png')
    run('/opt/homebrew/bin/rsvg-convert', '-o', png, p)
    return png


def webp(name, png, q=74):
    run(FF, '-y', '-i', png, '-c:v', 'libwebp', '-quality', str(q), '-compression_level', '6', os.path.join(OUT, name + ('-en' if EN else '') + '.webp'))


def t(x, y, s, size=28, fill='#0f172a', weight=600, anchor='start', op=1):
    s = L(s)
    return f'<text x="{x}" y="{y}" {FONT} font-size="{size}" font-weight="{weight}" fill="{fill}" fill-opacity="{op}" text-anchor="{anchor}">{s}</text>'


def grad(id, c1, c2, x2=1, y2=1):
    return f'<linearGradient id="{id}" x1="0" y1="0" x2="{x2}" y2="{y2}"><stop offset="0" stop-color="{c1}"/><stop offset="1" stop-color="{c2}"/></linearGradient>'


# ───────── 온보딩 화면 세 장 (시안 그림과 영상이 같이 쓴다) ─────────
SW, SH = 300, 620


def screen(i):
    """휴대폰 화면 한 장의 내용 (0,0 기준 SW x SH)"""
    titles = ['팀과 바로 이야기하세요', '파일은 한곳에 모아 둡니다', '회의도 여기서 시작합니다']
    subs = ['채널과 스레드로 대화를 정리합니다', '사진 · 영상 · 문서를 함께 봅니다', '링크 하나로 바로 참여합니다']
    cols = [('#4f46e5', '#818cf8'), ('#0d9488', '#5eead4'), ('#db2777', '#f9a8d4')]
    c1, c2 = cols[i]
    art = ''
    if i == 0:
        art = (f'<rect x="60" y="150" width="150" height="56" rx="20" fill="{c1}"/><rect x="92" y="222" width="150" height="56" rx="20" fill="{c2}"/>'
               f'<rect x="60" y="294" width="110" height="56" rx="20" fill="{c1}" fill-opacity=".55"/>'
               f'<circle cx="84" cy="178" r="6" fill="#fff"/><circle cx="106" cy="178" r="6" fill="#fff"/><circle cx="128" cy="178" r="6" fill="#fff"/>')
    elif i == 1:
        art = (f'<path d="M62 190h70l16 18h90v130a14 14 0 0 1-14 14H76a14 14 0 0 1-14-14z" fill="{c1}"/>'
               f'<rect x="84" y="232" width="62" height="46" rx="8" fill="#fff" fill-opacity=".9"/><rect x="156" y="232" width="62" height="46" rx="8" fill="{c2}"/>'
               f'<rect x="84" y="290" width="134" height="10" rx="5" fill="#fff" fill-opacity=".7"/><rect x="84" y="310" width="90" height="10" rx="5" fill="#fff" fill-opacity=".5"/>')
    else:
        art = (f'<rect x="56" y="170" width="188" height="130" rx="16" fill="{c1}"/><circle cx="150" cy="222" r="24" fill="#fff" fill-opacity=".92"/>'
               f'<path d="M108 286c4-24 22-34 42-34s38 10 42 34z" fill="#fff" fill-opacity=".92"/>'
               f'<rect x="56" y="312" width="58" height="42" rx="10" fill="{c2}"/><rect x="121" y="312" width="58" height="42" rx="10" fill="{c2}" fill-opacity=".7"/><rect x="186" y="312" width="58" height="42" rx="10" fill="{c2}" fill-opacity=".45"/>')
    dots = ''.join(f'<circle cx="{132 + k * 18}" cy="500" r="5" fill="{c1}" fill-opacity="{1 if k == i else .25}"/>' for k in range(3))
    return (f'<rect width="{SW}" height="{SH}" fill="#ffffff"/>'
            f'<rect x="0" y="0" width="{SW}" height="110" fill="{c1}" fill-opacity=".06"/>'
            + t(SW - 24, 56, '건너뛰기', 17, c1, 700, 'end') + art
            + t(SW / 2, 420, titles[i], 21, '#0f172a', 800, 'middle') + t(SW / 2, 452, subs[i], 14, '#64748b', 500, 'middle') + dots
            + f'<rect x="32" y="536" width="{SW - 64}" height="50" rx="25" fill="{c1}"/>' + t(SW / 2, 568, '시작하기' if i == 2 else '다음', 17, '#fff', 700, 'middle'))


def phone(x, y, inner, scale=1.0):
    return (f'<g transform="translate({x},{y}) scale({scale})"><rect x="-14" y="-14" width="{SW + 28}" height="{SH + 28}" rx="44" fill="#0f172a"/>'
            f'<clipPath id="c{x}"><rect width="{SW}" height="{SH}" rx="30"/></clipPath><g clip-path="url(#c{x})">{inner}</g>'
            f'<rect x="{SW / 2 - 44}" y="8" width="88" height="22" rx="11" fill="#0f172a"/></g>')


# 1. 온보딩 시안
body = ('<defs>' + grad('bg', '#eef2ff', '#e0e7ff') + '</defs><rect width="1280" height="820" fill="url(#bg)"/>'
        + t(64, 84, '온보딩 화면 시안 v3', 34, '#312e81', 800) + t(64, 120, '첫 화면에서 할 일을 하나로 줄였습니다', 18, '#6366f1', 500)
        + phone(120, 170, screen(0), 0.95) + phone(490, 170, screen(1), 0.95) + phone(860, 170, screen(2), 0.95))
webp('onboarding-draft', svg('onboarding-draft', 1280, 820, body))

# 2~4. 제품 촬영 컷 (도형으로 그린 정물)
def still(name, bg1, bg2, items, label):
    body = ('<defs>' + grad('bg', bg1, bg2, 0, 1)
            + '<radialGradient id="l" cx=".3" cy=".2" r=".9"><stop offset="0" stop-color="#fff" stop-opacity=".55"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>'
            + '<filter id="b" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="14"/></filter></defs>'
            + '<rect width="1200" height="800" fill="url(#bg)"/><rect width="1200" height="800" fill="url(#l)"/>'
            + f'<rect y="560" width="1200" height="240" fill="#000" fill-opacity=".07"/>' + items
            + t(1150, 760, label, 16, '#fff', 600, 'end', .8))
    webp(name, svg(name, 1200, 800, body), 70)


def shadow(cx, w):
    return f'<ellipse cx="{cx}" cy="612" rx="{w}" ry="22" fill="#000" fill-opacity=".28" filter="url(#b)"/>'


def bottle(cx, c, h=330, w=120):
    top = 600 - h
    return (shadow(cx, w * .75)
            + f'<rect x="{cx - w / 2}" y="{top + 70}" width="{w}" height="{h - 70}" rx="26" fill="{c}"/>'
            + f'<rect x="{cx - w / 5}" y="{top}" width="{w / 2.5}" height="84" rx="10" fill="{c}"/>'
            + f'<rect x="{cx - w / 4}" y="{top - 14}" width="{w / 2}" height="30" rx="8" fill="#1e293b"/>'
            + f'<rect x="{cx - w / 2 + 16}" y="{top + 150}" width="{w - 32}" height="{h * .3}" rx="8" fill="#fff" fill-opacity=".85"/>'
            + f'<rect x="{cx - w / 2 + 28}" y="{top + 170}" width="{w - 72}" height="8" rx="4" fill="{c}"/>'
            + f'<rect x="{cx - w / 2 + 10}" y="{top + 90}" width="12" height="{h - 120}" rx="6" fill="#fff" fill-opacity=".35"/>')


def jar(cx, c, w=170, h=150):
    top = 600 - h
    return (shadow(cx, w * .7) + f'<rect x="{cx - w / 2}" y="{top}" width="{w}" height="{h}" rx="30" fill="{c}"/>'
            + f'<rect x="{cx - w / 2 - 6}" y="{top - 26}" width="{w + 12}" height="44" rx="12" fill="#f8fafc"/>'
            + f'<rect x="{cx - w / 2 + 14}" y="{top + 30}" width="12" height="{h - 60}" rx="6" fill="#fff" fill-opacity=".35"/>')


def sphere(cx, r, c):
    return (shadow(cx, r) + f'<circle cx="{cx}" cy="{600 - r}" r="{r}" fill="{c}"/>'
            + f'<circle cx="{cx - r * .35}" cy="{600 - r * 1.35}" r="{r * .28}" fill="#fff" fill-opacity=".4"/>')


still('shoot-1', '#fde68a', '#f59e0b', bottle(470, '#7c2d12') + jar(700, '#b45309') + sphere(860, 46, '#fef3c7'), '제품 컷 01')
still('shoot-2', '#bae6fd', '#0ea5e9', bottle(600, '#0c4a6e', 380, 130) + sphere(430, 60, '#e0f2fe') + sphere(790, 38, '#f0f9ff'), '제품 컷 02')
still('shoot-3', '#fbcfe8', '#db2777', jar(450, '#831843', 190, 170) + bottle(690, '#9d174d', 300, 110) + jar(880, '#fdf2f8', 120, 100), '제품 컷 03')

# 5~6. 상세 페이지 배너
def banner(name, c1, c2, fg, head, sub, tag):
    body = ('<defs>' + grad('bg', c1, c2) + '</defs><rect width="1400" height="560" fill="url(#bg)"/>'
            + f'<circle cx="1120" cy="280" r="250" fill="#fff" fill-opacity=".14"/><circle cx="1120" cy="280" r="170" fill="#fff" fill-opacity=".18"/>'
            + f'<rect x="1040" y="150" width="160" height="260" rx="34" fill="{fg}"/><rect x="1088" y="100" width="64" height="70" rx="12" fill="{fg}"/>'
            + f'<rect x="1066" y="250" width="108" height="80" rx="10" fill="#fff" fill-opacity=".88"/>'
            + f'<rect x="96" y="120" width="{len(L(tag)) * (14 if EN else 22) + 36}" height="44" rx="22" fill="{fg}"/>' + t(114, 150, tag, 20, c1, 700)
            + t(96, 270, head, 68, fg, 800) + t(98, 336, sub, 28, fg, 500, 'start', .8)
            + f'<rect x="96" y="390" width="220" height="64" rx="32" fill="{fg}"/>' + t(206, 431, '자세히 보기', 22, c1, 700, 'middle'))
    webp(name, svg(name, 1400, 560, body), 72)


banner('banner-a', '#fef9c3', '#fde047', '#1e293b', '매일 쓰는 것을 더 좋게', '한빛 리빙 가을 컬렉션', 'A 안')
banner('banner-b', '#1e1b4b', '#4338ca', '#e0e7ff', '매일 쓰는 것을 더 좋게', '한빛 리빙 가을 컬렉션', 'B 안')

# 7. 로고 변형안
def mark(x, y, c, bg):
    return (f'<rect x="{x}" y="{y}" width="340" height="340" rx="28" fill="{bg}"/>'
            f'<circle cx="{x + 170}" cy="{y + 140}" r="64" fill="none" stroke="{c}" stroke-width="18"/>'
            f'<path d="M{x + 170} {y + 76}v128M{x + 106} {y + 140}h128" stroke="{c}" stroke-width="10" stroke-linecap="round" opacity=".55"/>'
            + t(x + 170, y + 276, '한빛디자인', 34, c, 800, 'middle'))


body = ('<rect width="1280" height="640" fill="#f8fafc"/>' + t(64, 78, '로고 변형안', 30, '#0f172a', 800)
        + mark(64, 130, '#4f46e5', '#eef2ff') + mark(470, 130, '#ffffff', '#4f46e5') + mark(876, 130, '#f8fafc', '#0f172a')
        + t(234, 520, '1안 · 밝은 바탕', 18, '#64748b', 500, 'middle') + t(640, 520, '2안 · 브랜드 색', 18, '#64748b', 500, 'middle') + t(1046, 520, '3안 · 어두운 바탕', 18, '#64748b', 500, 'middle'))
webp('logo-variants', svg('logo-variants', 1280, 640, body))

# 8. 색상 팔레트
PAL = [('#4f46e5', 'Indigo 600', '주 색상'), ('#818cf8', 'Indigo 400', '보조'), ('#0d9488', 'Teal 600', '강조'), ('#f59e0b', 'Amber 500', '알림'), ('#0f172a', 'Slate 900', '글자'), ('#f1f5f9', 'Slate 100', '바탕')]
body = '<rect width="1280" height="640" fill="#ffffff"/>' + t(64, 78, '색상 팔레트', 30, '#0f172a', 800)
for i, (c, n, use) in enumerate(PAL):
    x = 64 + i * 196
    body += (f'<rect x="{x}" y="130" width="172" height="300" rx="20" fill="{c}" stroke="#e2e8f0"/>' + t(x + 4, 474, n, 20, '#0f172a', 700) + t(x + 4, 504, c.upper(), 17, '#64748b', 500) + t(x + 4, 534, use, 17, '#64748b', 500))
webp('palette', svg('palette', 1280, 640, body))

# 9. 아이콘 세트
ICONS = [
    '<circle cx="0" cy="0" r="22"/>', '<rect x="-22" y="-22" width="44" height="44" rx="8"/>', '<path d="M-24 6l24-26 24 26M-16 0v22h32V0"/>', '<path d="M-22-10h44M-22 4h44M-22 18h28"/>',
    '<path d="M0-24l7 16 17 2-13 12 4 17-15-9-15 9 4-17-13-12 17-2z"/>', '<circle cx="-4" cy="-4" r="16"/><path d="M8 8l14 14"/>', '<path d="M-22-14h44v30h-44zM-22-14l22 18 22-18"/>', '<path d="M-20 20v-8a20 20 0 0 1 40 0v8z"/><circle cx="0" cy="-12" r="10"/>',
    '<path d="M-22 14l14-18 10 12 6-8 14 14z"/><circle cx="12" cy="-12" r="5"/>', '<path d="M-18-22h24l12 12v32h-36z"/><path d="M6-22v12h12"/>', '<path d="M0-24v36M-14 0l14 14 14-14M-22 22h44"/>', '<path d="M-22-6h14l8-12h22v36h-44z"/>',
    '<circle cx="0" cy="0" r="22"/><path d="M0-12v12l8 6"/>', '<path d="M-22-14h44v34h-44zM-22-4h44M-10-22v12M10-22v12"/>', '<path d="M-20-20h26v20h-10l-8 8v-8h-8z"/><path d="M10-6h12v18h-6v6l-6-6"/>', '<path d="M0 20c-16-10-24-18-24-28a12 12 0 0 1 24-6 12 12 0 0 1 24 6c0 10-8 18-24 28z"/>',
    '<path d="M-24 0h10M14 0h10M0-24v10M0 14v10"/><circle cx="0" cy="0" r="10"/>', '<path d="M-20 18l8-36h24l8 36z"/><path d="M-10-4h20"/>', '<path d="M-22-16h30v32h-30zM8-4l14-10v28l-14-10"/>', '<path d="M-6-22h12v22h-12zM-16-4a16 16 0 0 0 32 0M0 12v10"/>',
    '<path d="M-20 0l12 14 28-28"/>', '<path d="M-16-16l32 32M16-16l-32 32"/>', '<path d="M0-22v44M-22 0h44"/>', '<path d="M-22-8l22-14 22 14v26h-44z"/><path d="M-6 18v-14h12v14"/>',
]
body = '<rect width="1280" height="720" fill="#f8fafc"/>' + t(64, 78, '아이콘 세트 24종', 30, '#0f172a', 800) + t(64, 112, '선 굵기 2.5 · 24px 격자', 17, '#64748b', 500)
for i, d in enumerate(ICONS):
    cx, cy = 136 + (i % 8) * 144, 220 + (i // 8) * 160
    body += f'<rect x="{cx - 52}" y="{cy - 52}" width="104" height="104" rx="22" fill="#fff" stroke="#e2e8f0"/><g transform="translate({cx},{cy})" fill="none" stroke="#4f46e5" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round">{d}</g>'
webp('icons', svg('icons', 1280, 720, body))

# 10. 일러스트 스케치 (사물 중심)
body = ('<rect width="1200" height="800" fill="#fffbeb"/>' + t(64, 84, '온보딩 일러스트 1차 스케치', 30, '#78350f', 800) + t(64, 118, '사람보다 사물 중심으로', 18, '#b45309', 500)
        + '<g fill="none" stroke="#92400e" stroke-width="5" stroke-linecap="round" stroke-linejoin="round">'
        + '<rect x="110" y="250" width="280" height="200" rx="18"/><path d="M110 300h280M150 275h10M180 275h10"/><path d="M160 350h120M160 390h180"/><path d="M190 450l-30 70h180l-30-70"/>'
        + '<path d="M480 300h110l24 30h150v190a16 16 0 0 1-16 16H496a16 16 0 0 1-16-16z"/><path d="M520 400h200M520 450h140"/>'
        + '<rect x="850" y="240" width="220" height="150" rx="16"/><path d="M1070 290l60-36v124l-60-36"/><circle cx="960" cy="315" r="34"/><path d="M880 470h250M880 510h180"/>'
        + '</g><g fill="#fbbf24" fill-opacity=".45"><circle cx="340" cy="250" r="46"/><circle cx="740" cy="320" r="40"/><circle cx="870" cy="400" r="34"/></g>'
        + t(250, 600, '① 대화', 24, '#78350f', 700, 'middle') + t(622, 600, '② 파일', 24, '#78350f', 700, 'middle') + t(980, 600, '③ 회의', 24, '#78350f', 700, 'middle'))
webp('sketch', svg('sketch', 1200, 800, body))
if EN:
    sys.exit(0)

# ───────── 영상: 온보딩 전환 효과 녹화 (6초, 소리 있음) ─────────
VW, VH = 1280, 720
PX, PY = (VW - SW) // 2, 50
strip = svg('strip', SW * 3, SH, ''.join(f'<g transform="translate({i * SW},0)">{screen(i)}</g>' for i in range(3)))
# 화면 구멍이 뚫린 틀 (바탕 + 휴대폰 테두리)
frame = svg('frame', VW, VH,
            '<defs>' + grad('bg', '#eef2ff', '#c7d2fe') + f'<mask id="m"><rect width="{VW}" height="{VH}" fill="#fff"/><rect x="{PX}" y="{PY}" width="{SW}" height="{SH}" rx="30" fill="#000"/></mask></defs>'
            + f'<g mask="url(#m)"><rect width="{VW}" height="{VH}" fill="url(#bg)"/><rect x="{PX - 14}" y="{PY - 14}" width="{SW + 28}" height="{SH + 28}" rx="44" fill="#0f172a"/></g>'
            + f'<rect x="{VW / 2 - 44}" y="{PY + 8}" width="88" height="22" rx="11" fill="#0f172a"/>' + t(28, 44, '화면 녹화', 18, '#4338ca', 700))
ease = lambda a: f"(st(0,clip((t-{a})/0.35,0,1))*0+ld(0)*ld(0)*(3-2*ld(0)))"
xexpr = f"{PX}-{SW}*({ease(1.6)}+{ease(3.8)})"
audio = ("0.22*sin(2*PI*660*t)*exp(-9*(t-1.6))*gte(t,1.6)+0.22*sin(2*PI*880*t)*exp(-9*(t-3.8))*gte(t,3.8)"
         "+0.05*sin(2*PI*220*t)*(0.6+0.4*sin(2*PI*0.5*t))+0.04*sin(2*PI*330*t)*(0.6+0.4*cos(2*PI*0.5*t))")
run(FF, '-y', '-f', 'lavfi', '-i', f'color=c=white:s={VW}x{VH}:r=30:d=6', '-loop', '1', '-i', strip, '-loop', '1', '-i', frame,
    '-f', 'lavfi', '-i', f"aevalsrc='{audio}':s=44100:d=6",
    '-filter_complex', f"[0][1]overlay=x='{xexpr}':y={PY}[a];[a][2]overlay=0:0,format=yuv420p[v]",
    '-map', '[v]', '-map', '3:a', '-t', '6', '-c:v', 'libx264', '-profile:v', 'main', '-preset', 'slow', '-crf', '27', '-g', '30', '-movflags', '+faststart',
    '-c:a', 'aac', '-b:a', '64k', '-ac', '1', os.path.join(OUT, 'transition.mp4'))
run(FF, '-y', '-ss', '0.5', '-i', os.path.join(OUT, 'transition.mp4'), '-frames:v', '1', '-c:v', 'libwebp', '-quality', '70', os.path.join(OUT, 'transition-poster.webp'))

# ───────── 소리: 9초짜리 짧은 멜로디 (말소리는 넣지 않는다) ─────────
notes = [(0.0, 523.25), (0.45, 659.25), (0.9, 783.99), (1.35, 659.25), (1.8, 587.33), (2.25, 698.46), (2.7, 880.0), (3.15, 698.46),
         (3.9, 523.25), (4.35, 659.25), (4.8, 783.99), (5.25, 1046.5), (5.9, 880.0), (6.35, 783.99), (6.8, 659.25), (7.4, 523.25)]
expr = '+'.join(f"0.2*sin(2*PI*{f}*t)*exp(-4.5*(t-{s}))*gte(t,{s})" for s, f in notes)
run(FF, '-y', '-f', 'lavfi', '-i', f"aevalsrc='{expr}':s=44100:d=9", '-af', 'afade=t=out:st=8:d=1', '-c:a', 'aac', '-b:a', '56k', '-ac', '1', '-movflags', '+faststart', os.path.join(OUT, 'memo.m4a'))

# ───────── PDF: 브랜드 가이드 (3쪽, 쪽마다 그림 한 장) ─────────
PW, PH = 1000, 1414
pages = []
pages.append('<defs>' + grad('bg', '#4f46e5', '#312e81') + f'</defs><rect width="{PW}" height="{PH}" fill="url(#bg)"/>'
             + '<circle cx="780" cy="330" r="260" fill="#fff" fill-opacity=".08"/><circle cx="180" cy="1180" r="320" fill="#fff" fill-opacity=".06"/>'
             + '<circle cx="150" cy="250" r="54" fill="none" stroke="#fff" stroke-width="16"/>'
             + t(90, 640, '브랜드 가이드', 92, '#fff', 800) + t(94, 720, '색상 · 글꼴 · 로고 사용 규칙', 36, '#c7d2fe', 500)
             + t(94, 1290, '한빛디자인 (데모) · 초안 v1', 26, '#c7d2fe', 500))
p2 = f'<rect width="{PW}" height="{PH}" fill="#fff"/>' + t(90, 150, '1. 색상', 56, '#0f172a', 800) + t(90, 210, '주 색상은 화면마다 한 곳에만 씁니다. 보조 색상은 SNS 템플릿에도 그대로 씁니다.', 24, '#475569', 500)
for i, (c, n, use) in enumerate(PAL):
    x, y = 90 + (i % 3) * 280, 290 + (i // 3) * 420
    p2 += f'<rect x="{x}" y="{y}" width="250" height="250" rx="24" fill="{c}" stroke="#e2e8f0"/>' + t(x, y + 296, n, 28, '#0f172a', 700) + t(x, y + 334, c.upper() + ' · ' + use, 22, '#64748b', 500)
p2 += t(90, 1200, '글자와 바탕의 대비는 4.5:1 이상으로 맞춥니다.', 26, '#0f172a', 600) + t(PW - 90, 1340, '2', 22, '#94a3b8', 500, 'end')
pages.append(p2)
p3 = (f'<rect width="{PW}" height="{PH}" fill="#fff"/>' + t(90, 150, '2. 글꼴과 로고', 56, '#0f172a', 800)
      + t(90, 300, '제목 Bold 32', 64, '#0f172a', 800) + t(90, 390, '부제목 SemiBold 20', 40, '#0f172a', 600) + t(90, 460, '본문 Regular 15 · 줄 간격 1.6', 30, '#334155', 400)
      + t(90, 520, '간격은 4 · 8 · 12 · 16 · 24 · 32 단위로 씁니다.', 26, '#64748b', 500)
      + '<rect x="90" y="620" width="380" height="380" rx="28" fill="#eef2ff"/><circle cx="280" cy="780" r="70" fill="none" stroke="#4f46e5" stroke-width="20"/>' + t(280, 930, '한빛디자인', 36, '#4f46e5', 800, 'middle')
      + '<rect x="530" y="620" width="380" height="380" rx="28" fill="#4f46e5"/><circle cx="720" cy="780" r="70" fill="none" stroke="#fff" stroke-width="20"/>' + t(720, 930, '한빛디자인', 36, '#fff', 800, 'middle')
      + t(90, 1080, '로고 둘레에는 로고 높이의 절반만큼 여백을 둡니다.', 26, '#0f172a', 600) + t(90, 1124, '로고의 비율이나 색을 바꾸지 않습니다.', 26, '#0f172a', 600) + t(PW - 90, 1340, '3', 22, '#94a3b8', 500, 'end'))
pages.append(p3)
jpgs = []
for i, b in enumerate(pages):
    png = svg(f'pdf{i}', PW, PH, b)
    j = os.path.join(W, f'pdf{i}.jpg')
    run(FF, '-y', '-i', png, '-q:v', '5', '-pix_fmt', 'yuvj420p', j)
    jpgs.append(open(j, 'rb').read())

objs = []  # (번호부터 1) 내용 bytes
def add(b):
    objs.append(b)
    return len(objs)
catalog = add(b'')
pagesObj = add(b'')
kids = []
for j in jpgs:
    img = add(b'<< /Type /XObject /Subtype /Image /Width %d /Height %d /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length %d >>\nstream\n' % (PW, PH, len(j)) + j + b'\nendstream')
    content = b'q 595 0 0 842 0 0 cm /Im0 Do Q'
    cs = add(b'<< /Length %d >>\nstream\n' % len(content) + content + b'\nendstream')
    pg = add(b'<< /Type /Page /Parent %d 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im0 %d 0 R >> >> /Contents %d 0 R >>' % (pagesObj, img, cs))
    kids.append(pg)
objs[catalog - 1] = b'<< /Type /Catalog /Pages %d 0 R >>' % pagesObj
objs[pagesObj - 1] = b'<< /Type /Pages /Count %d /Kids [%s] >>' % (len(kids), b' '.join(b'%d 0 R' % k for k in kids))
info = add('<< /Title <FEFF{}> /Producer (NASlack demo) >>'.format('브랜드 가이드'.encode('utf-16-be').hex().upper()).encode())
out = bytearray(b'%PDF-1.4\n%\xe2\xe3\xcf\xd3\n')
offs = []
for i, b in enumerate(objs):
    offs.append(len(out))
    out += b'%d 0 obj\n' % (i + 1) + b + b'\nendobj\n'
xref = len(out)
out += b'xref\n0 %d\n' % (len(objs) + 1) + b'0000000000 65535 f \n' + b''.join(b'%010d 00000 n \n' % o for o in offs)
out += b'trailer\n<< /Size %d /Root %d 0 R /Info %d 0 R >>\nstartxref\n%d\n%%%%EOF\n' % (len(objs) + 1, catalog, info, xref)
open(os.path.join(OUT, 'brand-guide.pdf'), 'wb').write(out)

# ───────── 글 파일 ─────────
open(os.path.join(OUT, 'usability-notes.txt'), 'w').write("""사용성 테스트 메모 (온보딩 개선안)

대상: 사내 참가자 5명 · 각 20분
방법: 시안 v3 를 휴대폰에서 직접 눌러 보며 생각을 말하게 함

1. 첫 화면
   - 5명 모두 '다음' 버튼을 바로 찾음
   - '건너뛰기' 는 2명이 찾지 못함 → 오른쪽 위로 옮기고 글자를 키우기로 함

2. 파일 소개 화면
   - 그림이 무엇을 뜻하는지 바로 이해함
   - 설명 글이 두 줄을 넘으면 읽지 않음 → 한 줄로 줄임

3. 주소 입력 단계
   - 3명이 'https://' 를 직접 써야 하는지 물어봄 → 자동으로 붙이기
   - 틀린 주소를 넣었을 때 안내 문구가 너무 짧음 → 예시 주소를 함께 보여 주기

4. 전환 효과
   - 300ms 는 조금 느리다는 의견 2명 → 250ms 로 줄여 다시 확인

다음 할 일
   - 주소 입력 단계 수정 (이번 주)
   - 수정본으로 3명 추가 테스트
   - 결과를 #디자인 채널 캔버스에 정리
""")

for f in sorted(os.listdir(OUT)):
    if not f.endswith(('.py', '.ts')):
        print(f'{os.path.getsize(os.path.join(OUT, f)):>9}  {f}')
