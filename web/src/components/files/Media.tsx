import { useEffect, useRef, useState } from 'react'
import Hls from 'hls.js'
import { Download, FileArchive, FileAudio, FileCode, FileImage, FileSpreadsheet, FileText, FileVideo, File as FileIcon, Loader2, Folder, Presentation } from 'lucide-react'
import { audioUrl, fileUrl, hlsUrl, posterUrl, thumbUrl, api } from '../../lib/api'
import { downloadClick, native, pdfNeedsExternal } from '../../lib/native'
import { cx, fmtDuration, fmtSize } from '../../lib/format'
import type { FileItem } from '../../lib/types'
import { Modal } from '../ui'

export function FileTypeIcon({ file, className = 'w-5 h-5' }: { file: Pick<FileItem, 'kind' | 'name'>; className?: string }) {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
  if (file.kind === 'dir') return <Folder className={cx(className, 'text-sky-500 fill-sky-100')} />
  if (file.kind === 'image') return <FileImage className={cx(className, 'text-pink-500')} />
  if (file.kind === 'video') return <FileVideo className={cx(className, 'text-violet-500')} />
  if (file.kind === 'audio') return <FileAudio className={cx(className, 'text-orange-500')} />
  if (file.kind === 'archive') return <FileArchive className={cx(className, 'text-amber-600')} />
  if (['xls', 'xlsx', 'csv', 'numbers'].includes(ext)) return <FileSpreadsheet className={cx(className, 'text-emerald-600')} />
  if (['ppt', 'pptx', 'key'].includes(ext)) return <Presentation className={cx(className, 'text-orange-600')} />
  if (file.kind === 'pdf') return <FileText className={cx(className, 'text-rose-600')} />
  if (file.kind === 'text') return <FileCode className={cx(className, 'text-slate-500')} />
  if (file.kind === 'doc') return <FileText className={cx(className, 'text-blue-600')} />
  return <FileIcon className={cx(className, 'text-slate-400')} />
}

/** HLS(적응형) 우선, 원본 직접재생 가능하면 원본, 아니면 처리 중 표시 */
export function VideoPlayer({ file, startAt, className, autoPlay }: { file: FileItem; startAt?: number; className?: string; autoPlay?: boolean }) {
  const ref = useRef<HTMLVideoElement>(null)
  const playable = file.media.hls || file.media.direct
  useEffect(() => {
    const v = ref.current
    if (!v || !playable) return
    let hls: Hls | null = null
    const seek = () => {
      if (startAt) v.currentTime = startAt
      if (autoPlay) v.play().catch(() => {})
    }
    if (file.media.hls) {
      if (v.canPlayType('application/vnd.apple.mpegurl')) {
        v.src = hlsUrl(file.id)
      } else if (Hls.isSupported()) {
        hls = new Hls({ startPosition: startAt ?? -1, xhrSetup: (xhr) => {
          xhr.withCredentials = true
        } })
        hls.loadSource(hlsUrl(file.id))
        hls.attachMedia(v)
      }
    } else v.src = fileUrl(file.id)
    v.addEventListener('loadedmetadata', seek, { once: true })
    return () => {
      hls?.destroy()
    }
  }, [file.id, file.media.hls, file.media.direct, startAt, playable, autoPlay])
  if (!playable)
    return (
      <div className={cx('relative bg-slate-900 rounded-lg overflow-hidden flex items-center justify-center text-white/80 text-sm aspect-video', className)}>
        {file.media.poster && <img src={posterUrl(file.id)} className="absolute inset-0 w-full h-full object-cover opacity-40" alt="" />}
        <div className="relative flex flex-col items-center gap-2">
          {file.procStatus === 'error' ? (
            <span>영상 처리 실패 — 원본 다운로드만 가능</span>
          ) : (
            <>
              <Loader2 className="w-6 h-6 animate-spin" />
              <span>맥미니에서 스트리밍용으로 인코딩 중… {file.procProgress ? `${Math.round(file.procProgress * 100)}%` : ''}</span>
            </>
          )}
        </div>
      </div>
    )
  return <video ref={ref} controls playsInline poster={file.media.poster ? posterUrl(file.id) : undefined} className={cx('bg-black rounded-lg w-full', className)} />
}

export function AudioPlayer({ file, startAt }: { file: FileItem; startAt?: number }) {
  const ref = useRef<HTMLAudioElement>(null)
  useEffect(() => {
    if (ref.current && startAt) {
      const a = ref.current
      a.addEventListener('loadedmetadata', () => (a.currentTime = startAt), { once: true })
    }
  }, [startAt])
  return <audio ref={ref} controls preload="metadata" src={audioUrl(file.id)} className="w-full" />
}

/** 메시지 안의 첨부 표시 */
export function Attachment({ file, onOpen }: { file: FileItem; onOpen: (f: FileItem) => void }) {
  if (file.kind === 'image')
    return (
      <button onClick={() => onOpen(file)} className="block max-w-sm rounded-lg overflow-hidden border border-slate-200 bg-slate-50">
        {file.media.thumb ? (
          <img src={thumbUrl(file.id)} className="max-h-72 object-contain" alt={file.name} loading="lazy" />
        ) : (
          <div className="w-64 h-40 flex items-center justify-center text-slate-400 text-xs gap-2">
            <Loader2 className="w-4 h-4 animate-spin" /> {file.name}
          </div>
        )}
      </button>
    )
  if (file.kind === 'video')
    return (
      <div className="max-w-xl">
        <VideoPlayer file={file} />
        <FileMeta file={file} onOpen={onOpen} />
      </div>
    )
  if (file.kind === 'audio')
    return (
      <div className="max-w-md border border-slate-200 rounded-lg p-2 bg-slate-50">
        <div className="flex items-center gap-2 mb-1">
          <FileTypeIcon file={file} className="w-4 h-4" />
          <span className="text-sm font-medium truncate">{file.name}</span>
          {file.media.duration ? <span className="text-xs text-slate-400">{fmtDuration(file.media.duration)}</span> : null}
        </div>
        <AudioPlayer file={file} />
      </div>
    )
  return (
    <button onClick={() => onOpen(file)} className="flex items-center gap-3 border border-slate-200 rounded-lg px-3 py-2 max-w-sm hover:bg-slate-50 text-left">
      <FileTypeIcon file={file} className="w-8 h-8" />
      <div className="min-w-0">
        <div className="text-sm font-medium truncate">{file.name}</div>
        <div className="text-xs text-slate-400">{fmtSize(file.size)}</div>
      </div>
    </button>
  )
}

function FileMeta({ file, onOpen }: { file: FileItem; onOpen: (f: FileItem) => void }) {
  return (
    <div className="flex items-center gap-2 text-xs text-slate-500 mt-1">
      <button onClick={() => onOpen(file)} className="truncate hover:underline">
        {file.name}
      </button>
      <span>{fmtSize(file.size)}</span>
      {file.media.duration ? <span>{fmtDuration(file.media.duration)}</span> : null}
      <a href={fileUrl(file.id, true)} onClick={downloadClick(file)} className="ml-auto hover:text-slate-800" title="다운로드">
        <Download className="w-3.5 h-3.5" />
      </a>
    </div>
  )
}

interface Seg {
  start: number
  end: number
  text: string
}

/** 파일 미리보기 모달 (이미지/영상/음성/PDF/텍스트 + 전사본) */
export function FilePreview({ file, startAt, onClose }: { file: FileItem | null; startAt?: number; onClose: () => void }) {
  const [text, setText] = useState<string | null>(null)
  const [segs, setSegs] = useState<Seg[]>([])
  const [seek, setSeek] = useState<number | undefined>(startAt)
  useEffect(() => {
    setSeek(startAt)
    setText(null)
    setSegs([])
    if (!file) return
    if (file.kind === 'text' && file.size < 2_000_000)
      fetch(fileUrl(file.id))
        .then((r) => r.text())
        .then(setText)
    if (file.kind === 'video' || file.kind === 'audio') api.get<Seg[]>(`/files/${file.id}/transcript`).then(setSegs).catch(() => {})
  }, [file, startAt])
  if (!file) return null
  return (
    <Modal
      open
      onClose={onClose}
      width={file.kind === 'image' || file.kind === 'video' || file.kind === 'pdf' ? 'max-w-5xl' : 'max-w-3xl'}
      title={
        <span className="flex items-center gap-2">
          <FileTypeIcon file={file} className="w-4 h-4" /> {file.name}
        </span>
      }
      footer={
        <a href={fileUrl(file.id, true)} onClick={downloadClick(file)} className="inline-flex items-center gap-1.5 text-sm font-medium px-3.5 py-2 rounded-md bg-indigo-600 text-white hover:bg-indigo-700">
          <Download className="w-4 h-4" /> 다운로드 ({fmtSize(file.size)})
        </a>
      }
    >
      <div className="flex gap-4">
        <div className="flex-1 min-w-0">
          {file.kind === 'image' && <img src={fileUrl(file.id)} className="max-h-[70vh] mx-auto object-contain" alt="" />}
          {file.kind === 'video' && <VideoPlayer key={seek} file={file} startAt={seek} autoPlay={seek !== undefined} />}
          {file.kind === 'audio' && <AudioPlayer key={seek} file={file} startAt={seek} />}
          {file.kind === 'pdf' &&
            (pdfNeedsExternal() ? (
              <div className="py-16 flex flex-col items-center text-slate-500">
                <FileTypeIcon file={file} className="w-16 h-16" />
                <div className="mt-3 text-sm">이 기기에서는 PDF를 바로 볼 수 없습니다</div>
                <button
                  onClick={() => void native.download(file)}
                  className="mt-4 inline-flex items-center gap-1.5 text-sm font-medium px-3.5 py-2 rounded-md bg-indigo-600 text-white hover:bg-indigo-700"
                >
                  열기
                </button>
              </div>
            ) : (
              <iframe src={fileUrl(file.id)} className="w-full h-[70vh] rounded border" title={file.name} />
            ))}
          {file.kind === 'text' && <pre className="text-xs bg-slate-50 border rounded p-3 max-h-[70vh] overflow-auto whitespace-pre-wrap">{text ?? '불러오는 중…'}</pre>}
          {!['image', 'video', 'audio', 'pdf', 'text'].includes(file.kind) && (
            <div className="py-16 flex flex-col items-center text-slate-500">
              <FileTypeIcon file={file} className="w-16 h-16" />
              <div className="mt-3 text-sm">미리보기를 지원하지 않는 형식입니다</div>
            </div>
          )}
        </div>
        {segs.length > 0 && (
          <div className="w-72 shrink-0 max-h-[70vh] overflow-y-auto border-l border-slate-100 pl-3">
            <div className="text-xs font-semibold text-slate-500 mb-2">전사본 (클릭하면 해당 위치로 이동)</div>
            {segs.map((s, i) => (
              <button key={i} onClick={() => setSeek(s.start)} className="block w-full text-left text-sm py-1 hover:bg-slate-50 rounded px-1">
                <span className="text-xs text-indigo-600 font-mono mr-1.5">{fmtDuration(s.start)}</span>
                {s.text}
              </button>
            ))}
          </div>
        )}
      </div>
    </Modal>
  )
}
