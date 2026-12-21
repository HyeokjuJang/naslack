import fs from 'node:fs'
import path from 'node:path'
import { q, parseJSON } from '../db'
import { enqueue, registerJob } from '../lib/jobs'
import { abs, derivedDir, getFile, onFileRegistered } from './storage'
import { BROWSER_AUDIO, imageToJpeg, probe, transcodeAudio, transcodeHls, videoFrameAt } from './ffmpeg'
import { settings } from './settings'
import { sendToChannel, sendToUser } from '../lib/realtime'
import fsp from 'node:fs/promises'

/**
 * 업로드된 미디어 처리:
 *  - 이미지: 썸네일(480px)
 *  - 영상: ffprobe → 포스터/썸네일 → HLS 멀티 비트레이트 (h264_videotoolbox)
 *  - 오디오: 브라우저 비호환 코덱이면 AAC 변환
 */
export function queueMedia(fileId: string) {
  return enqueue('media', { fileId }, { dedupeKey: `media:${fileId}` })
}

function notify(fileId: string) {
  const f = getFile(fileId)
  if (!f) return
  const data = { id: f.id, procStatus: f.proc_status, procProgress: f.proc_progress, media: parseJSON(f.media, {}) }
  if (f.space === 'channel' && f.space_id) sendToChannel(f.space_id, 'file.updated', data)
  if (f.owner_id) sendToUser(f.owner_id, 'file.updated', data)
}

function setMedia(fileId: string, patch: Record<string, unknown>, status?: string, progress?: number | null) {
  const f = getFile(fileId)
  if (!f) return
  const media = { ...parseJSON<Record<string, unknown>>(f.media, {}), ...patch }
  q.run('UPDATE files SET media=?, proc_status=coalesce(?, proc_status), proc_progress=? WHERE id=?', [
    JSON.stringify(media),
    status ?? null,
    progress ?? null,
    fileId,
  ])
}

async function processMedia(fileId: string, ctx: { progress(p: number): void; log(m: string): void }) {
  const f = getFile(fileId)
  if (!f || f.is_dir) return
  const src = abs(f.path)
  if (!fs.existsSync(src)) return
  const out = derivedDir(f.id)

  if (f.kind === 'image') {
    q.run("UPDATE files SET proc_status='processing' WHERE id=?", [fileId])
    try {
      const thumb = await imageToJpeg(src, 480)
      await fsp.writeFile(path.join(out, 'thumb.jpg'), thumb)
      let dims: { width?: number; height?: number } = {}
      try {
        const info = await probe(src)
        dims = { width: info.width, height: info.height }
      } catch {}
      setMedia(fileId, { thumb: true, ...dims }, 'ready')
    } catch (e: any) {
      setMedia(fileId, { error: e.message }, 'error')
    }
    notify(fileId)
    return
  }

  if (f.kind === 'video') {
    q.run("UPDATE files SET proc_status='processing', proc_progress=0 WHERE id=?", [fileId])
    notify(fileId)
    const info = await probe(src)
    const poster = path.join(out, 'poster.jpg')
    if (info.hasVideo) {
      await videoFrameAt(src, Math.min(1, info.duration / 10), poster, 1280).catch(() => {})
      if (fs.existsSync(poster)) await fsp.writeFile(path.join(out, 'thumb.jpg'), await imageToJpeg(poster, 480)).catch(() => {})
    }
    // 원본이 이미 브라우저 재생 가능(H.264/AAC mp4)인지
    const direct = /mp4|mov/.test(info.container ?? '') && info.videoCodec === 'h264' && (!info.hasAudio || info.audioCodec === 'aac')
    setMedia(fileId, {
      duration: info.duration,
      width: info.width,
      height: info.height,
      poster: fs.existsSync(poster),
      thumb: fs.existsSync(path.join(out, 'thumb.jpg')),
      direct,
      hasAudio: info.hasAudio,
    })
    notify(fileId)
    if (!info.hasVideo) {
      setMedia(fileId, {}, 'ready')
      return notify(fileId)
    }
    if (!settings().media.autoTranscode) {
      setMedia(fileId, {}, 'ready')
      return notify(fileId)
    }
    ctx.log(`HLS 인코딩 시작 (${info.width}x${info.height}, ${info.duration.toFixed(0)}s)`)
    const heights = await transcodeHls(src, path.join(out, 'hls'), info, (p) => {
      ctx.progress(p)
      q.run('UPDATE files SET proc_progress=? WHERE id=?', [p, fileId])
      notify(fileId)
    })
    setMedia(fileId, { hls: true, renditions: heights }, 'ready', 1)
    notify(fileId)
    return
  }

  if (f.kind === 'audio') {
    q.run("UPDATE files SET proc_status='processing' WHERE id=?", [fileId])
    const info = await probe(src)
    const media: Record<string, unknown> = { duration: info.duration }
    if (!BROWSER_AUDIO.has(info.audioCodec ?? '') && !(info.audioCodec === 'aac')) {
      await transcodeAudio(src, path.join(out, 'audio.m4a'))
      media.audio = true
    }
    setMedia(fileId, media, 'ready')
    notify(fileId)
  }
}

export function initMedia() {
  registerJob('media', (p, ctx) => processMedia(p.fileId, ctx), { concurrency: 1, maxAttempts: 2 })
  onFileRegistered((f) => {
    if (['image', 'video', 'audio'].includes(f.kind)) {
      q.run("UPDATE files SET proc_status='pending' WHERE id=?", [f.id])
      queueMedia(f.id)
    }
  })
}
