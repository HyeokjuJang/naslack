import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { kinds, type Block } from './model'
import './document.css'

export function BlockView({ block: b }: { block: Block }) {
  if (b.kind === 'markdown') {
    const html = DOMPurify.sanitize(marked.parse(b.text, { async: false }), {
      USE_PROFILES: { html: true },
      FORBID_TAGS: ['style', 'form', 'input', 'button', 'audio', 'video'],
      FORBID_ATTR: ['style', 'class', 'id'],
    })
    return <div className="artifact-prose" dangerouslySetInnerHTML={{ __html: html }} />
  }
  if (b.kind === 'code')
    return (
      <pre>
        <code>{b.text}</code>
      </pre>
    )
  return (
    <figure>
      {b.kind === 'image' && <img src={b.url} alt={b.text} />}
      {b.kind === 'audio' && <audio controls preload="metadata" src={b.url} />}
      {b.kind === 'video' && <video controls preload="metadata" src={b.url} />}
      <figcaption>
        <a href={b.url} target="_blank" rel="noreferrer">
          {b.text || kinds[b.kind]}
        </a>
      </figcaption>
    </figure>
  )
}

export async function downloadPdf(node: HTMLElement, title: string) {
  const { default: html2pdf } = await import('html2pdf.js')
  const doc = node.cloneNode(true) as HTMLElement
  doc.querySelectorAll('[data-screen-only],audio,video').forEach((el) => el.remove())
  // html2canvas only parses legacy CSS colors. Keep the PDF independent of the app theme.
  const { default: css } = await import('./document.css?inline')
  await html2pdf()
    .set({
      filename: (title.replace(/[\\/:*?"<>|]/g, '_') || '아티팩트') + '.pdf',
      margin: 15,
      jsPDF: { format: 'a4', unit: 'mm' },
      html2canvas: {
        scale: 1.5,
        useCORS: true,
        logging: false,
        onclone: (copy: Document) => {
          copy.querySelectorAll('style,link[rel=stylesheet]').forEach((el) => el.remove())
          const style = copy.createElement('style')
          style.textContent = css
          copy.head.appendChild(style)
        },
      },
    })
    .from(doc)
    .save()
}
