import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { config } from '../config'
import { run } from './ffmpeg'
import { settings } from './settings'

/**
 * 글자 인식(OCR): macOS 에 들어 있는 Vision 프레임워크로 스캔한 PDF·사진 속 글자를 읽는다 (한국어·영어).
 * 별도 설치 없이 쓰려고, 처음 쓸 때 아래 Swift 코드를 데이터 폴더에 한 번 컴파일해 둔다.
 * (Homebrew 를 쓰는 맥에는 Xcode 명령줄 도구가 있어서 swiftc 가 있다)
 *
 *   naslack-ocr <파일> [최대 쪽수]
 *   - PDF: 쪽마다 글자 층이 있으면 그대로, 없으면(스캔본) 그 쪽을 그림으로 그려 OCR. "[p.N] 글" 로 출력
 *   - 그림: OCR 결과를 줄 단위로 출력
 */
const SWIFT = String.raw`
import Foundation
import Vision
import PDFKit
import AppKit

// 투명 배경(PNG 캡처·로고)은 검은 글자가 검은 바탕처럼 보여서 못 읽는다 → 흰 바탕에 얹는다
func flatten(_ cg: CGImage) -> CGImage {
  guard let ctx = CGContext(data: nil, width: cg.width, height: cg.height, bitsPerComponent: 8, bytesPerRow: 0,
                            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return cg }
  ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
  ctx.fill(CGRect(x: 0, y: 0, width: cg.width, height: cg.height))
  ctx.draw(cg, in: CGRect(x: 0, y: 0, width: cg.width, height: cg.height))
  return ctx.makeImage() ?? cg
}

func recognize(_ input: CGImage) -> String {
  let cg = flatten(input)
  let req = VNRecognizeTextRequest()
  req.recognitionLevel = .accurate
  req.recognitionLanguages = ["ko-KR", "en-US"]
  req.usesLanguageCorrection = true
  let handler = VNImageRequestHandler(cgImage: cg, options: [:])
  do { try handler.perform([req]) } catch { return "" }
  return (req.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
}

let args = CommandLine.arguments
if args.count < 2 { exit(2) }
let url = URL(fileURLWithPath: args[1])
let maxPages = args.count >= 3 ? (Int(args[2]) ?? 50) : 50
if url.pathExtension.lowercased() == "pdf" {
  guard let doc = PDFDocument(url: url) else { exit(1) }
  for i in 0..<min(doc.pageCount, maxPages) {
    guard let page = doc.page(at: i) else { continue }
    var text = (page.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if text.count < 20 {
      let box = page.bounds(for: .mediaBox)
      let scale: CGFloat = min(3.0, 2400.0 / max(box.width, box.height))
      let img = page.thumbnail(of: NSSize(width: box.width * scale, height: box.height * scale), for: .mediaBox)
      if let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) {
        let r = recognize(cg)
        if !r.isEmpty { text = r }
      }
    }
    print("[p.\(i + 1)] \(text)\n")
  }
} else {
  guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
        let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else { exit(1) }
  print(recognize(cg))
}
`

let building: Promise<string | null> | null = null
let failed = false

/** 컴파일된 도우미 경로. 맥이 아니거나 컴파일할 수 없으면 null */
async function helper(): Promise<string | null> {
  if (!config.isMac || failed) return null
  const hash = crypto.createHash('sha1').update(SWIFT).digest('hex').slice(0, 10)
  const bin = path.join(config.dataDir, 'bin', `naslack-ocr-${hash}`)
  if (fs.existsSync(bin)) return bin
  building ??= (async () => {
    await fsp.mkdir(path.dirname(bin), { recursive: true })
    const src = path.join(config.dataDir, 'bin', `naslack-ocr-${hash}.swift`)
    await fsp.writeFile(src, SWIFT)
    const r = await run('swiftc', ['-O', '-o', bin, src], { timeoutMs: 5 * 60_000 }).catch((e) => ({ code: -1, stderr: String(e?.message ?? e) }) as any)
    await fsp.rm(src, { force: true })
    if (r.code !== 0) {
      failed = true
      console.warn('[ocr] 글자 인식 도우미를 만들지 못했습니다 (Xcode 명령줄 도구 필요: xcode-select --install):', String(r.stderr).slice(-300))
      return null
    }
    console.log('[ocr] 글자 인식 도우미 준비됨')
    return bin
  })().finally(() => {
    building = null
  })
  return building
}

export function ocrEnabled() {
  return config.isMac && settings().ai.ocr
}

/** 스캔한 PDF·그림 속 글자. 못 읽으면 빈 문자열 */
export async function ocrText(file: string, maxPages = 50): Promise<string> {
  if (!ocrEnabled()) return ''
  const bin = await helper()
  if (!bin) return ''
  const r = await run(bin, [file, String(maxPages)], { timeoutMs: 10 * 60_000 })
  if (r.code !== 0) return ''
  return r.stdout.toString('utf8').trim()
}
