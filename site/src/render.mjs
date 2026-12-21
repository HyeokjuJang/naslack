// Page templates. Strings come from src/i18n/<lang>.mjs and are trusted (they may contain inline HTML).
import { icon, LOGO } from './icons.mjs'

export const ORIGIN = 'https://naslack.spade6.dev'
export const GITHUB = 'https://github.com/HyeokjuJang/naslack'
export const LANGS = ['ko', 'en', 'ja', 'zh']
const LANG_LABEL = { ko: '한국어', en: 'English', ja: '日本語', zh: '简体中文' }
const HREFLANG = { ko: 'ko', en: 'en', ja: 'ja', zh: 'zh-Hans' }

export const prefix = (code) => (code === 'ko' ? '/' : `/${code}/`)
const pricingPath = (code) => `${prefix(code)}pricing/`
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const plain = (s) => String(s).replace(/<[^>]+>/g, '')

/**
 * page: 'home' | 'pricing' | 'doc' | '404'
 * alt: function(code) -> path of the same page in another language, or null when the page exists only in Korean
 */
export function layout(t, { page, path, title, description, body, alt, current }) {
  const home = prefix(t.code)
  const altLinks = alt
    ? LANGS.map((c) => `<link rel="alternate" hreflang="${HREFLANG[c]}" href="${ORIGIN}${alt(c)}">`).join('\n  ') +
      `\n  <link rel="alternate" hreflang="x-default" href="${ORIGIN}${alt('en')}">`
    : ''
  const langTarget = (c) => (alt ? alt(c) : prefix(c))
  const langItems = LANGS.map(
    (c) => `<li><a href="${langTarget(c)}" lang="${HREFLANG[c]}" hreflang="${HREFLANG[c]}"${c === t.code ? ' aria-current="true"' : ''}>${LANG_LABEL[c]}</a></li>`,
  ).join('')
  const install = t.installUrl
  const ext = (u) => (u.startsWith('http') ? ' rel="noopener"' : '')
  const cur = (k) => (current === k ? ' aria-current="page"' : '')
  const navLinks = [
    [`${home}#features`, t.nav.features, 'features'],
    [`${home}#search`, t.nav.search, 'search'],
    [pricingPath(t.code), t.nav.pricing, 'pricing'],
    [install, t.nav.install, 'install'],
    [GITHUB, t.nav.github, 'github'],
  ]
  const nav = navLinks.map(([h, l, k]) => `<a href="${h}"${ext(h)}${cur(k)}>${l}</a>`).join('')
  const menuItems = navLinks.map(([h, l, k]) => `<li><a href="${h}"${ext(h)}${cur(k)}>${l}</a></li>`).join('')
  const noindex = page === '404' ? '\n  <meta name="robots" content="noindex">' : ''
  const canonical = page === '404' ? '' : `\n  <link rel="canonical" href="${ORIGIN}${path}">`

  return `<!doctype html>
<html lang="${t.htmlLang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(description)}">${noindex}
  <meta name="theme-color" content="#f8f7f4" media="(prefers-color-scheme: light)">
  <meta name="theme-color" content="#0f0d1c" media="(prefers-color-scheme: dark)">
  <meta name="format-detection" content="telephone=no">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="NASlack">
  <meta property="og:title" content="${esc(title)}">
  <meta property="og:description" content="${esc(description)}">
  <meta property="og:locale" content="${t.ogLocale}">${page === '404' ? '' : `\n  <meta property="og:url" content="${ORIGIN}${path}">`}${canonical}
  ${altLinks}
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/styles.css">
  <script src="/site.js"></script>
</head>
<body>
  <a class="skip" href="#main">${t.skip}</a>
  <header class="site-header">
    <div class="wrap">
      <a class="logo" href="${home}">${LOGO}<span>NASlack</span></a>
      <nav class="nav-main" aria-label="${esc(t.nav.label)}">${nav}</nav>
      <div class="header-actions">
        <details class="pop lang" data-pop>
          <summary aria-label="${esc(t.nav.language)}: ${LANG_LABEL[t.code]}">${icon('globe')}<span class="lang-name">${LANG_LABEL[t.code]}</span></summary>
          <ul class="pop-panel">${langItems}</ul>
        </details>
        <a class="btn btn-primary btn-sm" href="${install}"${ext(install)}>${t.nav.getStarted}</a>
        <details class="pop menu" data-pop>
          <summary aria-label="${esc(t.nav.menu)}">${icon('menu')}</summary>
          <div class="pop-panel menu-panel">
            <ul class="pop-list">${menuItems}</ul>
            <a class="btn btn-primary" href="${install}"${ext(install)}>${t.nav.getStarted}</a>
          </div>
        </details>
      </div>
    </div>
  </header>

  <main id="main">
${body}
  </main>

${footer(t, alt)}
</body>
</html>
`
}

function footer(t, alt) {
  const f = t.footer
  const home = prefix(t.code)
  const ko = t.code === 'ko' ? '' : ` <span class="muted">${f.koOnly}</span>`
  const langTarget = (c) => (alt ? alt(c) : prefix(c))
  return `  <footer class="site-footer">
    <div class="wrap">
      <div class="foot-grid">
        <div class="foot-brand">
          <a class="logo" href="${home}">${LOGO}<span>NASlack</span></a>
          <p>${f.tagline}</p>
        </div>
        <div class="foot-col">
          <h2>${f.product}</h2>
          <ul>
            <li><a href="${home}#features">${f.features}</a></li>
            <li><a href="${home}#search">${f.search}</a></li>
            <li><a href="${pricingPath(t.code)}">${f.pricing}</a></li>
            <li><a href="${t.installUrl}"${t.installUrl.startsWith('http') ? ' rel="noopener"' : ''}>${f.install}</a></li>
          </ul>
        </div>
        <div class="foot-col">
          <h2>${f.resources}</h2>
          <ul>
            <li><a href="${GITHUB}" rel="noopener">${f.github}</a></li>
            <li><a href="${GITHUB}/issues" rel="noopener">${f.issues}</a></li>
            <li><a href="/support/" hreflang="ko">${f.support}</a>${ko}</li>
            <li><a href="/privacy/" hreflang="ko">${f.privacy}</a>${ko}</li>
          </ul>
        </div>
        <div class="foot-col">
          <h2>${f.language}</h2>
          <ul>
            ${LANGS.map((c) => `<li><a href="${langTarget(c)}" lang="${HREFLANG[c]}" hreflang="${HREFLANG[c]}">${LANG_LABEL[c]}</a></li>`).join('\n            ')}
          </ul>
        </div>
      </div>
      <div class="foot-bottom">
        <p>© 2026 NASlack</p>
        <p><a href="${GITHUB}/blob/main/LICENSE" rel="noopener">${f.license}</a></p>
      </div>
    </div>
  </footer>`
}

/* ------------------------------------------------------------------ home */

export function home(t) {
  const h = t.home
  const pricing = pricingPath(t.code)
  const ext = (u) => (u.startsWith('http') ? ' rel="noopener"' : '')

  const vlang = t.code === 'ko' ? 'ko' : 'en'
  const ins = h.inside
  const insideItems = ins.items
    .map(([ic, tag, title, quote]) => `<li><span class="ic">${icon(ic)}</span><span><span class="tag">${tag}</span><b>${title}</b><span class="q">${quote}</span></span></li>`)
    .join('\n            ')

  const stripIcons = ['chat', 'drive', 'video', 'play', 'search', 'calendar']
  const strip = h.strip.map((s, i) => `<li>${icon(stripIcons[i])}${s}</li>`).join('')

  const rows = h.why.rows
    .map(([topic, them, us]) => `<div class="cmp">
          <h3>${topic}</h3>
          <div class="cmp-col cmp-them"><div class="cmp-label">${icon('x')}${h.why.them}</div><p>${them}</p></div>
          <div class="cmp-col cmp-us"><div class="cmp-label">${icon('check')}${h.why.us}</div><p>${us}</p></div>
        </div>`)
    .join('\n        ')

  const s = h.search
  const checks = s.checks.map(([b, p]) => `<li>${icon('check')}<span><b>${b}.</b> ${p}</span></li>`).join('\n            ')
  const chips = s.chips.map((c) => `<li>${c}</li>`).join('')
  const inputs = s.pipe.inputs.map(([ic, b, d]) => `<li><b>${icon(ic)}${b}</b>${d}</li>`).join('')

  const feats = h.features.items
    .map(([ic, title, p, tags]) => `<li class="feature"><span class="ic">${icon(ic)}</span><h3>${title}</h3><p>${p}</p><ul>${tags.map((x) => `<li>${x}</li>`).join('')}</ul></li>`)
    .join('\n          ')

  const hw = h.how
  const devIcons = ['desktop', 'laptop', 'phone']
  const outIcons = ['phone', 'laptop', 'globe']
  const dev = (names, icons) => names.map((n, i) => `<li>${icon(icons[i])}${n}</li>`).join('')
  const steps3 = hw.steps.map(([b, p]) => `<li><h3>${b}</h3><p>${p}</p></li>`).join('\n          ')

  const priv = h.privacy.items.map(([ic, b, p]) => `<li>${icon(ic)}<h3>${b}</h3><p>${p}</p></li>`).join('\n          ')

  const o = h.open
  const lic = [...o.yes.map((x) => `<li class="yes">${icon('check')}<span>${x}</span></li>`), ...o.no.map((x) => `<li class="no">${icon('x')}<span>${x}</span></li>`)].join('\n              ')

  const u = h.using
  const faq = faqList(h.faq.items)

  return `    <section class="hero center">
      <div class="wrap">
        <a class="pill" href="${pricing}"><b>${h.hero.pillTag}</b>${h.hero.pill} →</a>
        <h1>${h.hero.h1}</h1>
        <p class="sub">${h.hero.sub}</p>
        <ul class="actions">
          <li><a class="btn btn-primary" href="${t.installUrl}"${ext(t.installUrl)}>${h.hero.cta1}</a></li>
          <li><a class="btn btn-line" href="${pricing}">${h.hero.cta2}</a></li>
        </ul>
        <p class="hero-note">${h.hero.note.map((n) => `<span>${n}</span>`).join('')}</p>

        <figure class="hero-video">
          <video poster="/media/poster-${vlang}.jpg" autoplay muted loop playsinline controls preload="metadata" aria-label="${esc(h.video.label)}">
            <source src="/media/naslack-${vlang}.webm" type="video/webm">
            <source src="/media/naslack-${vlang}.mp4" type="video/mp4">
          </video>
          <figcaption>${h.video.caption}</figcaption>
        </figure>

        <ul class="strip">${strip}</ul>
      </div>
    </section>

    <section class="section" id="inside" aria-labelledby="inside-h">
      <div class="wrap">
        <div class="section-head">
          <p class="eyebrow">${ins.eyebrow}</p>
          <h2 id="inside-h">${ins.h}</h2>
          <p class="lead">${ins.lead}</p>
        </div>
        <div class="inside">
          <figure class="wb${vlang === 'en' ? ' wb-en' : ''}">
            <div class="wb-q">${icon('search')}<span>${ins.query}</span></div>
            <div class="wb-img"><img src="/media/${vlang === 'en' ? 'whiteboard-en' : 'whiteboard'}.webp" width="1400" height="1050" loading="lazy" alt="${esc(ins.alt)}"><span class="wb-box" aria-hidden="true"></span></div>
            <figcaption>${ins.figcap}</figcaption>
          </figure>
          <ul class="inside-list">
            ${insideItems}
          </ul>
        </div>
      </div>
    </section>

    <section class="section alt" id="why" aria-labelledby="why-h">
      <div class="wrap">
        <div class="section-head">
          <p class="eyebrow">${h.why.eyebrow}</p>
          <h2 id="why-h">${h.why.h}</h2>
          <p class="lead">${h.why.lead}</p>
        </div>
        <div class="compare">
        ${rows}
        </div>
        <p class="footnote">${h.why.footnote}</p>
      </div>
    </section>

    <section class="section" id="search" aria-labelledby="search-h">
      <div class="wrap split2">
        <div>
          <p class="eyebrow">${s.eyebrow}</p>
          <h2 id="search-h">${s.h}</h2>
          <p class="lead">${s.lead}</p>
          <ul class="checks">
            ${checks}
          </ul>
          <ul class="chips">${chips}</ul>
        </div>
        <div class="pipeline" role="img" aria-label="${esc(`${s.pipe.coreTitle}: ${plain(s.pipe.coreText)}`)}">
          <ul class="pipe-row" aria-hidden="true">${inputs}</ul>
          <div class="pipe-arrow" aria-hidden="true">${icon('arrowDown')}</div>
          <div class="pipe-core" aria-hidden="true">
            <b>${s.pipe.coreTitle}</b>${s.pipe.coreText}
            <div class="two"><span>${s.pipe.vec[0]}<small>${s.pipe.vec[1]}</small></span><span>${s.pipe.kw[0]}<small>${s.pipe.kw[1]}</small></span></div>
          </div>
          <div class="pipe-arrow" aria-hidden="true">${icon('arrowDown')}</div>
          <div class="pipe-out" aria-hidden="true">${s.pipe.out}</div>
        </div>
      </div>
    </section>

    <section class="section alt" id="features" aria-labelledby="features-h">
      <div class="wrap">
        <div class="section-head center">
          <p class="eyebrow">${h.features.eyebrow}</p>
          <h2 id="features-h">${h.features.h}</h2>
          <p class="lead">${h.features.lead}</p>
        </div>
        <ul class="features">
          ${feats}
        </ul>
      </div>
    </section>

    <section class="section" id="how" aria-labelledby="how-h">
      <div class="wrap">
        <div class="section-head center">
          <p class="eyebrow">${hw.eyebrow}</p>
          <h2 id="how-h">${hw.h}</h2>
          <p class="lead">${hw.lead}</p>
        </div>
        <div class="diagram">
          <div class="zone">
            <p class="zone-title">${hw.office}</p>
            <ul class="devices">${dev(hw.officeDevices, devIcons)}</ul>
          </div>
          <div class="link"><span>${hw.lan}</span><small>${hw.lanSub}</small></div>
          <div class="server">
            <div class="box" aria-hidden="true"><i></i></div>
            <b>${hw.server}</b>
            <small>${hw.serverSub}</small>
            <ul>${hw.serverTags.map((x) => `<li>${x}</li>`).join('')}</ul>
            <div class="disks" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
          </div>
          <div class="link dashed"><span>${hw.remote}</span><small>${hw.remoteSub}</small></div>
          <div class="zone">
            <p class="zone-title">${hw.outside}</p>
            <ul class="devices">${dev(hw.outsideDevices, outIcons)}</ul>
          </div>
        </div>
        <ol class="steps3">
          ${steps3}
        </ol>
      </div>
    </section>

    <section class="section alt" id="privacy" aria-labelledby="privacy-h">
      <div class="wrap">
        <div class="section-head">
          <p class="eyebrow">${h.privacy.eyebrow}</p>
          <h2 id="privacy-h">${h.privacy.h}</h2>
        </div>
        <ul class="trio">
          ${priv}
        </ul>
      </div>
    </section>

    <section class="section" id="source" aria-labelledby="source-h">
      <div class="wrap">
        <div class="band">
          <div>
            <p class="eyebrow">${o.eyebrow}</p>
            <h2 id="source-h">${o.h}</h2>
            <p>${o.p}</p>
            <ul class="actions">
              <li><a class="btn btn-accent" href="${GITHUB}" rel="noopener">${icon('github')}${o.cta}</a></li>
              <li><a class="btn btn-ghost" href="${pricing}">${t.nav.pricing}</a></li>
            </ul>
          </div>
          <div class="license-card">
            <ul>
              ${lic}
            </ul>
          </div>
        </div>
      </div>
    </section>

    <section class="section alt" id="use" aria-labelledby="use-h">
      <div class="wrap">
        <div class="section-head">
          <h2 id="use-h">${u.h}</h2>
        </div>
        <div class="split">
          <div class="panel"><h3>${u.p1t}</h3><p>${u.p1}</p></div>
          <div class="panel"><h3>${u.p2t}</h3><p>${u.p2}</p></div>
        </div>
        <div class="hide-from-app">
          <h3 id="apps" class="apps-h">${u.apps}</h3>
          <!-- Store badges: no links before release. Replace each <li class="badge"> with <a class="badge" href="…"> when the apps ship. -->
          <ul class="badges">
            <li class="badge"><b>App Store</b><small>iPhone · iPad · ${u.soon}</small></li>
            <li class="badge"><b>Google Play</b><small>Android · ${u.soon}</small></li>
            <li class="badge"><b>macOS</b><small>${u.soon}</small></li>
            <li class="badge"><b>Windows</b><small>${u.soon}</small></li>
          </ul>
          <p class="muted small">${u.later}</p>
        </div>
      </div>
    </section>

    <section class="section" id="faq" aria-labelledby="faq-h">
      <div class="wrap">
        <div class="faq">
          <h2 id="faq-h" class="center">${h.faq.h}</h2>
          ${faq}
        </div>
      </div>
    </section>

    <section class="cta alt section" aria-labelledby="cta-h">
      <div class="wrap">
        <h2 id="cta-h">${h.cta.h}</h2>
        <p>${h.cta.p}</p>
        <ul class="actions">
          <li><a class="btn btn-primary" href="${t.installUrl}"${ext(t.installUrl)}>${h.cta.b1}</a></li>
          <li><a class="btn btn-line" href="${pricing}">${h.cta.b2}</a></li>
        </ul>
      </div>
    </section>`
}

function faqList(items) {
  return items.map(([q, a]) => `<details class="qa"><summary>${q}</summary><div><p>${a}</p></div></details>`).join('\n          ')
}

/* --------------------------------------------------------------- pricing */

export function pricing(t) {
  const p = t.pricing
  const ext = (u) => (u.startsWith('http') ? ' rel="noopener"' : '')
  const list = (items) =>
    `<ul>${items.map(([x, on]) => `<li${on ? '' : ' class="off"'}>${icon(on ? 'check' : 'x')}<span>${x}</span></li>`).join('')}</ul>`

  const paid = (key, monthly, yearly, eq, hot) => {
    const pl = p.plans[key]
    return `<li class="plan${hot ? ' hot' : ''}">
            ${pl.badge ? `<span class="ribbon">${pl.badge}</span>` : ''}
            <h3>${pl.name}</h3>
            <p class="for">${pl.for}</p>
            <div class="per-m"><p class="price"><b>${monthly}</b><span>${p.perMonth}</span></p><p class="price-sub">${p.billedMonthly}</p></div>
            <div class="per-y"><p class="price"><b>${yearly}</b><span>${p.perYear}</span></p><p class="price-sub">${p.billedYearly(eq)}</p></div>
            <p class="quota"><b>${pl.quota}</b><span>${p.notifs}</span></p>
            <a class="btn ${hot ? 'btn-accent' : 'btn-primary'}" href="#activate">${pl.cta}</a>
            <p class="inc">${p.includes}</p>
            ${list(pl.items)}
          </li>`
  }
  const free = p.plans.free
  const facts = p.facts.items.map(([ic, b, d]) => `<li>${icon(ic)}<h3>${b}</h3><p>${d}</p></li>`).join('\n          ')

  const a = p.activate
  const ui = (k) => {
    const [label, ko] = a.ui[k]
    return t.code === 'ko' ? `<span class="ui">${label}</span>` : `<span class="ui">${label}</span> <span class="ui-ko" lang="ko">(${ko})</span>`
  }
  const fill = (s) => s.replace(/\{(\w+)\}/g, (_, k) => ui(k))
  const steps = a.steps.map(([b, d]) => `<li><h3>${b}</h3><p>${fill(d)}</p></li>`).join('\n            ')
  const adminPath = t.code === 'ko' ? '<span>관리</span> → <span>앱 알림</span>' : `<span>${a.ui.admin[0]}</span> → <span>${a.ui.apush[0]}</span>`

  return `    <section class="hero center hero-tight">
      <div class="wrap">
        <p class="eyebrow">${p.eyebrow}</p>
        <h1>${p.h1}</h1>
        <p class="sub">${p.sub}</p>
      </div>
    </section>

    <section class="section" aria-label="${esc(p.eyebrow)}">
      <div class="wrap billing">
        <input class="sr-only" type="radio" name="billing" id="bill-m" checked>
        <input class="sr-only" type="radio" name="billing" id="bill-y">
        <div class="seg"><label for="bill-m">${p.monthly}</label><label for="bill-y">${p.yearly} <span>${p.save}</span></label></div>
        <ul class="plans">
          <li class="plan">
            <h3>${free.name}</h3>
            <p class="for">${free.for}</p>
            <p class="price"><b>$0</b></p>
            <p class="price-sub">${p.forever}</p>
            <p class="quota"><b>${free.quota}</b><span>${free.quotaSub}</span></p>
            <a class="btn btn-line" href="${t.installUrl}"${ext(t.installUrl)}>${free.cta}</a>
            <p class="inc">${p.includes}</p>
            ${list(free.items)}
          </li>
          ${paid('team', '$3.99', '$29.99', '$2.50', true)}
          ${paid('business', '$9.99', '$89.99', '$7.50', false)}
        </ul>
        <p class="plans-note">${p.note}</p>
      </div>
    </section>

    <section class="section alt" aria-labelledby="facts-h">
      <div class="wrap">
        <div class="section-head center"><h2 id="facts-h">${p.facts.h}</h2></div>
        <ul class="facts">
          ${facts}
        </ul>
      </div>
    </section>

    <section class="section" id="activate" aria-labelledby="activate-h">
      <div class="wrap activate">
        <div>
          <p class="eyebrow">${a.eyebrow}</p>
          <h2 id="activate-h">${a.h}</h2>
          <p class="lead">${a.lead}</p>
          ${t.code === 'ko' ? '' : `<p class="muted small">${a.uiNote}</p>`}
          <ol class="numbered">
            ${steps}
          </ol>
        </div>
        <div class="code-card" role="img" aria-label="${esc(`${a.card.label}: NSP-7K2Q-M9XD-4HTR-PW3C`)}">
          <div aria-hidden="true">
            <div class="phone-top">${LOGO}${a.card.top}</div>
            <div class="ok">${icon('check')}${a.card.ok}</div>
            <small>${a.card.label}</small>
            <div class="code"><span>NSP-7K2Q-M9XD-4HTR-PW3C</span>${icon('copy')}</div>
            <div class="fake-btn">${a.card.apply}</div>
            <div class="fake-btn line">${a.card.copy}</div>
            <div class="path"><small>${a.card.pathLabel}</small>${adminPath}</div>
          </div>
        </div>
      </div>
    </section>

    <section class="section alt" id="faq" aria-labelledby="faq-h">
      <div class="wrap">
        <div class="faq">
          <h2 id="faq-h" class="center">${p.faq.h}</h2>
          ${faqList(p.faq.items)}
        </div>
      </div>
    </section>

    <section class="cta section" aria-labelledby="cta-h">
      <div class="wrap">
        <h2 id="cta-h">${p.cta.h}</h2>
        <ul class="actions">
          <li><a class="btn btn-primary" href="${GITHUB}" rel="noopener">${p.cta.b1}</a></li>
          <li><a class="btn btn-line" href="/support/#contact" hreflang="ko">${p.cta.b2}</a></li>
        </ul>
      </div>
    </section>`
}

/* ------------------------------------------------------------------- 404 */

export function notFound(ko, en) {
  return `    <section class="hero center">
      <div class="wrap narrow">
        <p class="eyebrow">404</p>
        <h1>${ko.notFound.title}</h1>
        <p class="sub">${ko.notFound.p}</p>
        <p class="sub" lang="en">${en.notFound.title}. ${en.notFound.p}</p>
        <ul class="actions">
          <li><a class="btn btn-primary" href="/">${ko.notFound.home}</a></li>
          <li><a class="btn btn-line" href="/en/" lang="en">${en.notFound.home}</a></li>
        </ul>
      </div>
    </section>`
}
