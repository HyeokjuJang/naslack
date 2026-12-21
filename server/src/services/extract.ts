import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { run } from './ffmpeg'
import { config } from '../config'
import { TEXT_EXT, newId } from '../lib/util'
import { ocrText } from './ocr'
import { hwpText } from '../lib/hwp'

const MAX_TEXT = 2_000_000

/** &lt; &#44144; &#xAC00; 같은 문자 참조 풀기 */
function decodeEntities(s: string) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeChar(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeChar(Number(d)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
}
const safeChar = (n: number) => (n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '')

function stripXml(xml: string) {
  return decodeEntities(
    xml
      .replace(/<\/(w:p|a:p|hp:p|text:p|text:h|p|div|br|tr|li|h\d)>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim()
}

/**
 * 오피스 XML(OOXML·HWPX·ODF) 본문 → 글. 한 문단 안의 글 조각(run)은 붙여 쓴다.
 * (태그마다 공백을 넣으면 '189만 원' 이 '189 만 원' 처럼 갈라져 키워드 검색이 안 맞는다)
 */
function officeXmlText(xml: string) {
  return decodeEntities(
    xml
      .replace(/<(a:br|w:br|w:cr|hp:lineBreak|text:line-break)\b[^>]*\/?>/gi, '\n')
      .replace(/<(a:tab|w:tab|hp:tab|text:tab|text:s)\b[^>]*\/?>/gi, ' ')
      .replace(/<\/(w:tc|a:tc|hp:tc|table:table-cell)>/gi, '\t')
      .replace(/<\/(w:p|a:p|hp:p|text:p|text:h)>/gi, '\n')
      // 글 조각이 아닌 곳(속성·스타일)의 글은 버린다: w:t / a:t / hp:t / text:* 안의 글만 남는다
      .replace(/<(w:instrText|w:delText)\b[\s\S]*?<\/\1>/gi, '')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim()
}

async function zipEntries(file: string): Promise<string[]> {
  const r = await run('unzip', ['-Z1', file], { timeoutMs: 30_000 })
  return r.code === 0 ? r.stdout.toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean) : []
}
async function zipRead(file: string, entry: string): Promise<string> {
  // unzip 은 이름을 패턴으로 해석하므로 [ ] * ? 를 이스케이프한다
  const r = await run('unzip', ['-p', file, entry.replace(/([[\]*?])/g, '\\$1')], { timeoutMs: 60_000 })
  return r.code === 0 ? r.stdout.toString('utf8') : ''
}
const numOf = (name: string) => Number(/(\d+)\.xml$/.exec(name)?.[1] ?? 0)

/** 파워포인트: 슬라이드 순서대로, 발표자 메모 포함 */
async function pptxText(file: string) {
  const entries = await zipEntries(file)
  const slides = entries.filter((e) => /^ppt\/slides\/slide\d+\.xml$/.test(e)).sort((a, b) => numOf(a) - numOf(b))
  const out: string[] = []
  for (const sl of slides) {
    const n = numOf(sl)
    const body = officeXmlText(await zipRead(file, sl))
    const notesFile = `ppt/notesSlides/notesSlide${n}.xml`
    // 메모 틀에 들어 있는 슬라이드 번호(숫자 한 줄)는 뺀다
    const notes = entries.includes(notesFile)
      ? officeXmlText(await zipRead(file, notesFile))
          .split('\n')
          .filter((l) => l.trim() && !/^\d+$/.test(l.trim()))
          .join('\n')
      : ''
    out.push(`[슬라이드 ${n}]\n${body}${notes ? `\n[메모] ${notes}` : ''}`)
  }
  return out.join('\n\n')
}

/** 엑셀: 시트마다 "[시트: 이름]" 다음에 한 행씩 "칸 | 칸 | 칸" (숫자·날짜도 그대로) */
async function xlsxText(file: string) {
  const entries = new Set(await zipEntries(file))
  const shared: string[] = []
  if (entries.has('xl/sharedStrings.xml')) {
    const xml = await zipRead(file, 'xl/sharedStrings.xml')
    for (const si of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      // 발음 표기(rPh) 안의 글은 빼고, 글 조각(t)만 이어 붙인다
      const body = si[1].replace(/<rPh\b[\s\S]*?<\/rPh>/g, '')
      shared.push(decodeEntities([...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join('')))
    }
  }
  // 시트 이름 ↔ 파일
  const wb = await zipRead(file, 'xl/workbook.xml')
  const rels = await zipRead(file, 'xl/_rels/workbook.xml.rels')
  const target = new Map<string, string>()
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /\bId="([^"]+)"/.exec(m[0])?.[1]
    const t = /\bTarget="([^"]+)"/.exec(m[0])?.[1]
    if (id && t) target.set(id, t.replace(/^\/?(xl\/)?/, 'xl/'))
  }
  const sheets: { name: string; path: string }[] = []
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = decodeEntities(/\bname="([^"]*)"/.exec(m[0])?.[1] ?? '')
    const rid = /\br:id="([^"]+)"/.exec(m[0])?.[1]
    const p = rid ? target.get(rid) : undefined
    if (p && entries.has(p)) sheets.push({ name, path: p })
  }
  if (!sheets.length) for (const e of [...entries].filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e)).sort((a, b) => numOf(a) - numOf(b))) sheets.push({ name: '', path: e })
  const out: string[] = []
  let total = 0
  for (const sh of sheets) {
    const xml = await zipRead(file, sh.path)
    const rows: string[] = []
    for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: string[] = []
      for (const c of row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1]
        const inner = c[2] ?? ''
        const type = /\bt="([^"]+)"/.exec(attrs)?.[1]
        const v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1]
        let val = ''
        if (type === 's' && v !== undefined) val = shared[Number(v)] ?? ''
        else if (type === 'inlineStr') val = decodeEntities([...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(''))
        else if (v !== undefined) val = decodeEntities(v)
        if (val.trim()) cells.push(val.trim())
      }
      if (cells.length) rows.push(cells.join(' | '))
      total += cells.length
      if (total > 200_000) break
    }
    if (rows.length) out.push(`[시트: ${sh.name}]\n${rows.join('\n')}`)
  }
  return out.join('\n\n')
}

// ───────── 옛 형식(.ppt .xls)·애플 형식(.key .pages .numbers): LibreOffice 가 있으면 새 형식으로 바꿔서 읽는다 ─────────
const SOFFICE = ['/Applications/LibreOffice.app/Contents/MacOS/soffice', '/opt/homebrew/bin/soffice', '/usr/local/bin/soffice', '/usr/bin/soffice']
function sofficePath() {
  return SOFFICE.find((p) => fs.existsSync(p)) ?? null
}
const CONVERT: Record<string, string> = { ppt: 'pptx', pps: 'pptx', key: 'pptx', xls: 'xlsx', numbers: 'xlsx', pages: 'docx', wpd: 'docx' }
let sofficeQueue: Promise<unknown> = Promise.resolve()

async function viaLibreOffice(file: string, to: string): Promise<string> {
  const bin = sofficePath()
  if (!bin) return ''
  // LibreOffice 는 한 번에 하나씩만 (같은 프로필을 동시에 쓰면 실패한다)
  const job = sofficeQueue.then(async () => {
    const work = path.join(config.dataDir, 'tmp', newId('lo_'))
    await fsp.mkdir(work, { recursive: true })
    try {
      const profile = `file://${path.join(config.dataDir, 'tmp', 'lo-profile')}`
      const r = await run(bin, [`-env:UserInstallation=${profile}`, '--headless', '--norestore', '--convert-to', to, '--outdir', work, file], { timeoutMs: 3 * 60_000 })
      const out = (await fsp.readdir(work)).find((n) => n.toLowerCase().endsWith(`.${to}`))
      if (r.code !== 0 || !out) return ''
      const conv = path.join(work, out)
      if (to === 'pptx') return await pptxText(conv)
      if (to === 'xlsx') return await xlsxText(conv)
      const mammoth = await import('mammoth')
      return (await mammoth.extractRawText({ path: conv })).value
    } finally {
      await fsp.rm(work, { recursive: true, force: true })
    }
  })
  sofficeQueue = job.catch(() => {})
  return job
}

async function unzipText(file: string, patterns: string[]): Promise<string> {
  const entries = await zipEntries(file)
  const re = patterns.map((p) => new RegExp(`^${p.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`))
  const picked = entries.filter((e) => re.some((r) => r.test(e))).sort((a, b) => numOf(a) - numOf(b))
  const parts: string[] = []
  for (const e of picked) parts.push(officeXmlText(await zipRead(file, e)))
  return parts.filter(Boolean).join('\n\n')
}

/** 파일에서 검색용 텍스트 추출. 지원하지 않으면 빈 문자열 */
export async function extractText(file: string, kind: string): Promise<string> {
  const ext = path.extname(file).slice(1).toLowerCase()
  try {
    if (kind === 'text' || TEXT_EXT.has(ext)) {
      const buf = await fsp.readFile(file)
      if (buf.includes(0)) return '' // 바이너리
      let s = buf.subarray(0, MAX_TEXT).toString('utf8')
      if (ext === 'html' || ext === 'htm') s = stripXml(s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ''))
      if (ext === 'srt' || ext === 'vtt') s = s.replace(/^\d+\s*$/gm, '').replace(/^[\d:.,\- >]+$/gm, '')
      return s
    }
    if (kind === 'pdf') {
      const { extractText: pdfText, getDocumentProxy } = await import('unpdf')
      const data = new Uint8Array(await fsp.readFile(file))
      const pdf = await getDocumentProxy(data)
      const { text, totalPages } = await pdfText(pdf, { mergePages: false })
      const pages = Array.isArray(text) ? text : [text]
      const chars = pages.join('').replace(/\s+/g, '').length
      // 쪽마다 글자가 거의 없으면 스캔본이다 → 글자 인식(OCR)
      if (chars < Math.max(1, totalPages ?? pages.length) * 20) {
        const ocr = await ocrText(file, 200)
        if (ocr.replace(/\[p\.\d+\]|\s+/g, '').length > chars) return ocr.slice(0, MAX_TEXT)
      }
      return pages.map((t, i) => `[p.${i + 1}] ${t}`).join('\n\n').slice(0, MAX_TEXT)
    }
    if (ext === 'docx') {
      const mammoth = await import('mammoth')
      const r = await mammoth.extractRawText({ path: file })
      return r.value.slice(0, MAX_TEXT)
    }
    if (['pptx', 'ppsx', 'potx'].includes(ext)) return (await pptxText(file)).slice(0, MAX_TEXT)
    if (['xlsx', 'xlsm'].includes(ext)) return (await xlsxText(file)).slice(0, MAX_TEXT)
    if (ext === 'hwp') {
      // HWP 5.0(한글 2002 이후)은 직접 읽고, 그보다 오래된 한글 97 파일만 LibreOffice 로 넘긴다
      const buf = await fsp.readFile(file)
      const t = (() => {
        try {
          return hwpText(buf)
        } catch {
          return ''
        }
      })()
      return (t || (await viaLibreOffice(file, 'docx'))).slice(0, MAX_TEXT)
    }
    if (ext === 'hwpx') return (await unzipText(file, ['Contents/section*.xml'])).slice(0, MAX_TEXT)
    if (['odt', 'odp', 'ods'].includes(ext)) return (await unzipText(file, ['content.xml'])).slice(0, MAX_TEXT)
    if (CONVERT[ext]) return (await viaLibreOffice(file, CONVERT[ext])).slice(0, MAX_TEXT)
    if (config.isMac && ['doc', 'rtf', 'rtfd', 'webarchive', 'wordml'].includes(ext)) {
      const r = await run('textutil', ['-convert', 'txt', '-stdout', file], { timeoutMs: 60_000 })
      return r.code === 0 ? r.stdout.toString('utf8').slice(0, MAX_TEXT) : ''
    }
  } catch (e: any) {
    console.warn('텍스트 추출 실패', file, e?.message)
  }
  return ''
}
