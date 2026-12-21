import zlib from 'node:zlib'

/**
 * 한글(.hwp, HWP 5.0 — 한글 2002 이후 기본 형식) 본문 읽기. 별도 프로그램 없이 동작한다.
 * 한컴이 공개한 「한글 문서 파일 형식 5.0」 기준:
 *  - 파일은 MS 복합 문서(CFB/OLE) 형식이고, 그 안의 BodyText/Section0, Section1 … 스트림에 본문이 있다
 *  - FileHeader 의 속성 비트 0 이 켜져 있으면 각 스트림이 deflate(헤더 없는 raw) 로 압축돼 있다
 *  - 스트림은 레코드의 나열이고, HWPTAG_PARA_TEXT(67) 레코드에 문단 글자가 UTF-16LE 로 들어 있다
 *    (표 칸·글상자 안의 문단도 같은 스트림 안에 레코드로 들어 있어서 함께 읽힌다)
 *  - 암호 걸린 문서·배포용 문서는 본문을 못 읽으므로 PrvText(미리보기 글, 앞부분만)로 대신한다
 */

const SIG = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
const END = 0xfffffffe
const FREE = 0xffffffff

interface Entry {
  name: string
  type: number // 1 저장소(폴더), 2 스트림, 5 루트
  left: number
  right: number
  child: number
  start: number
  size: number
}

/** CFB 컨테이너에서 '폴더/이름' → 스트림 내용 읽기 */
class Cfb {
  private sectorSize: number
  private miniSize: number
  private miniCutoff: number
  private fat: number[] = []
  private miniFat: number[] = []
  private entries: Entry[] = []
  private miniStream: Buffer = Buffer.alloc(0)
  readonly paths = new Map<string, Entry>()

  constructor(private buf: Buffer) {
    if (buf.length < 512 || !buf.subarray(0, 8).equals(SIG)) throw new Error('한글 문서(CFB) 형식이 아닙니다')
    this.sectorSize = 1 << buf.readUInt16LE(0x1e)
    this.miniSize = 1 << buf.readUInt16LE(0x20)
    this.miniCutoff = buf.readUInt32LE(0x38)
    // FAT 섹터 목록(DIFAT): 헤더에 109 개, 넘치면 DIFAT 섹터 체인
    const fatSectors: number[] = []
    for (let i = 0; i < 109; i++) {
      const s = buf.readUInt32LE(0x4c + i * 4)
      if (s !== FREE && s !== END) fatSectors.push(s)
    }
    let difat = buf.readUInt32LE(0x44)
    for (let guard = 0; difat !== END && difat !== FREE && guard < 10000; guard++) {
      const off = this.offset(difat)
      const n = this.sectorSize / 4 - 1
      for (let i = 0; i < n; i++) {
        const s = buf.readUInt32LE(off + i * 4)
        if (s !== FREE && s !== END) fatSectors.push(s)
      }
      difat = buf.readUInt32LE(off + n * 4)
    }
    for (const s of fatSectors) {
      const off = this.offset(s)
      for (let i = 0; i < this.sectorSize / 4; i++) this.fat.push(buf.readUInt32LE(off + i * 4))
    }
    // 디렉터리 항목
    const dir = this.chain(buf.readUInt32LE(0x30))
    for (let off = 0; off + 128 <= dir.length; off += 128) {
      const nameLen = dir.readUInt16LE(off + 0x40)
      this.entries.push({
        name: dir.subarray(off, off + Math.max(0, nameLen - 2)).toString('utf16le'),
        type: dir[off + 0x42],
        left: dir.readUInt32LE(off + 0x44),
        right: dir.readUInt32LE(off + 0x48),
        child: dir.readUInt32LE(off + 0x4c),
        start: dir.readUInt32LE(off + 0x74),
        size: dir.readUInt32LE(off + 0x78),
      })
    }
    const root = this.entries[0]
    if (!root) throw new Error('디렉터리가 비어 있습니다')
    // 작은 스트림(4KB 미만)은 루트의 미니 스트림 안에 64바이트 단위로 들어 있다
    this.miniStream = this.chain(root.start).subarray(0, root.size)
    const mf = this.chain(buf.readUInt32LE(0x3c))
    for (let i = 0; i + 4 <= mf.length; i += 4) this.miniFat.push(mf.readUInt32LE(i))
    this.walk(root.child, '', new Set())
  }

  private offset(sector: number) {
    return (sector + 1) * this.sectorSize
  }

  private chain(start: number): Buffer {
    const parts: Buffer[] = []
    const seen = new Set<number>()
    for (let s = start; s !== END && s !== FREE && s < this.fat.length && !seen.has(s); s = this.fat[s]) {
      seen.add(s)
      const off = this.offset(s)
      if (off >= this.buf.length) break
      parts.push(this.buf.subarray(off, off + this.sectorSize))
    }
    return Buffer.concat(parts)
  }

  private miniChain(start: number, size: number): Buffer {
    const parts: Buffer[] = []
    const seen = new Set<number>()
    for (let s = start; s !== END && s !== FREE && s < this.miniFat.length && !seen.has(s); s = this.miniFat[s]) {
      seen.add(s)
      parts.push(this.miniStream.subarray(s * this.miniSize, (s + 1) * this.miniSize))
    }
    return Buffer.concat(parts).subarray(0, size)
  }

  /** 형제는 레드블랙 트리(left/right), 자식은 child 로 이어진다 */
  private walk(id: number, prefix: string, seen: Set<number>) {
    if (id === FREE || id >= this.entries.length || seen.has(id)) return
    seen.add(id)
    const e = this.entries[id]
    this.walk(e.left, prefix, seen)
    this.walk(e.right, prefix, seen)
    const p = prefix + e.name
    this.paths.set(p, e)
    if (e.type === 1) this.walk(e.child, p + '/', seen)
  }

  read(p: string): Buffer | null {
    const e = this.paths.get(p)
    if (!e || e.type !== 2) return null
    return e.size < this.miniCutoff ? this.miniChain(e.start, e.size) : this.chain(e.start).subarray(0, e.size)
  }
}

const PARA_TEXT = 67 // HWPTAG_BEGIN(16) + 51

/** 문단 글자 레코드 → 글. 0~31 은 제어 문자: 일부는 1글자, 나머지는 8글자(16바이트) 크기다 */
function paraText(rec: Buffer) {
  let out = ''
  for (let i = 0; i + 1 < rec.length; ) {
    const c = rec.readUInt16LE(i)
    if (c >= 32) {
      out += String.fromCharCode(c)
      i += 2
      continue
    }
    if (c === 0 || c === 10 || c === 13 || (c >= 24 && c <= 31)) {
      // 글자 크기 제어: 줄바꿈·문단 끝·하이픈·묶음 빈칸 등
      if (c === 10) out += '\n'
      else if (c === 30 || c === 31) out += ' '
      i += 2
      continue
    }
    // 인라인·확장 제어(탭, 표·그림·각주·필드 시작 등): 8글자 크기
    if (c === 9) out += '\t'
    i += 16
  }
  return out
}

function sectionText(data: Buffer) {
  const paras: string[] = []
  for (let off = 0; off + 4 <= data.length; ) {
    const h = data.readUInt32LE(off)
    const tag = h & 0x3ff
    let size = h >>> 20
    off += 4
    if (size === 0xfff) {
      if (off + 4 > data.length) break
      size = data.readUInt32LE(off)
      off += 4
    }
    if (off + size > data.length) break
    if (tag === PARA_TEXT) {
      const t = paraText(data.subarray(off, off + size)).replace(/[ \t]+$/gm, '')
      if (t.trim()) paras.push(t)
    }
    off += size
  }
  return paras.join('\n')
}

const secNum = (p: string) => Number(/Section(\d+)$/.exec(p)?.[1] ?? 0)

/** .hwp 파일 내용 → 검색용 글. 못 읽으면 빈 문자열 */
export function hwpText(buf: Buffer): string {
  const cfb = new Cfb(buf)
  const header = cfb.read('FileHeader')
  if (!header || !header.subarray(0, 17).toString('latin1').startsWith('HWP Document File')) throw new Error('한글 5.0 문서가 아닙니다')
  const flags = header.readUInt32LE(36)
  const compressed = (flags & 1) !== 0
  const locked = (flags & 2) !== 0 || (flags & 4) !== 0 // 암호 / 배포용
  const out: string[] = []
  if (!locked) {
    const sections = [...cfb.paths.keys()].filter((p) => /^BodyText\/Section\d+$/.test(p)).sort((a, b) => secNum(a) - secNum(b))
    for (const p of sections) {
      let data = cfb.read(p)
      if (!data) continue
      if (compressed) {
        try {
          data = zlib.inflateRawSync(data)
        } catch {
          continue
        }
      }
      const t = sectionText(data)
      if (t) out.push(t)
    }
  }
  if (out.length) return out.join('\n\n')
  // 본문을 못 읽으면 미리보기 글(앞부분 약 1,000자)이라도
  const prv = cfb.read('PrvText')
  return prv ? prv.toString('utf16le').replace(/\0+$/, '').trim() : ''
}
