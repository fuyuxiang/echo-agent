import { attr, elements, openOffice, type ReadOptions } from './office.js'
type ParserUnit = { text: string; location: { kind: 'page_section'; page: number; section: string }; modality?: 'caption' }

export interface SlideStatus {
  page: number
  status: 'read' | 'partial' | 'failed' | 'blank'
  images: number
  visual?: boolean
}

function text(root: Element) {
  return elements(root, 't').map(t => t.textContent).join('').trim()
}

function chartText(chart: Element) {
  const lines = elements(chart, 'title').map(text)
  for (const axis of elements(chart, 'numFmt')) {
    const format = axis.getAttribute('formatCode')
    if (format) lines.push('数字格式 ' + format)
  }
  const groups = elements(chart, 'ser')
  let withValues = 0
  for (const series of groups) {
    // 保留缓存的点序号和数值，不跟随公式或外部工作簿。
    const values = (name: string) => elements(series, name).flatMap(field =>
      elements(field, 'v').map(v => {
        const index = (v.parentNode as Element).getAttribute('idx')
        return (index ? index + '=' : '') + v.textContent
      })
    ).join(', ')
    const name = values('tx') || elements(series, 'tx').map(text).join('')
    const categories = values('cat') || values('xVal')
    const points = values('val') || values('yVal')
    const unit = elements(series, 'formatCode')[0]?.textContent
    if (points) withValues++
    lines.push([name, categories, points, unit].filter(Boolean).join(' | '))
  }
  return { text: lines.filter(Boolean).join('\n'), complete: withValues > 0 && withValues === groups.length }
}

function slideText(slide: Element, titles: boolean) {
  const lines: string[] = []
  for (const shape of elements(slide, 'sp')) {
    const title = elements(shape, 'ph').some(ph => ['title', 'ctrTitle'].includes(ph.getAttribute('type') ?? ''))
    if (titles && !title) continue
    const body = elements(shape, 'p').map(text).filter(Boolean).join('\n') || text(shape)
    if (body) lines.push((title ? '# ' : '') + body)
  }
  if (titles) return lines
  for (const table of elements(slide, 'tbl')) {
    for (const row of elements(table, 'tr')) lines.push(elements(row, 'tc').map(text).join(' | '))
  }
  return lines
}

export async function readPresentation(buf: Buffer, options: ReadOptions & { rendered?: Map<number, string> } = { check() {} }) {
  const pack = await openOffice(buf)
  const main = 'ppt/presentation.xml'
  const manifest = await pack.xml(main)
  const list = manifest && elements(manifest, 'sldIdLst')[0]
  if (!list) throw new Error('无法确定演示文稿页序')
  const links = await pack.relations(main)
  const pages: SlideStatus[] = []
  const units: ParserUnit[] = []
  let hidden = 0
  let imagesLeft = Math.min(12, options.maxImages ?? 12)
  const order = elements(list, 'sldId')
  for (const id of order.slice(0, 200)) {
    options.check()
    const path = links.get('slide:' + attr(id, 'id'))
    const slide = path && /^ppt\/slides\/[^/]+\.xml$/.test(path) ? await pack.xml(path) : undefined
    const page = pages.length + 1
    if (!slide || slide.localName !== 'sld' || !path) {
      pages.push({ page, status: 'failed', images: 0 })
      continue
    }
    if (/^(0|false|off)$/i.test(slide.getAttribute('show')?.trim() ?? '')) {
      hidden++
      continue
    }
    for (const fallback of elements(slide, 'Fallback')) fallback.parentNode?.removeChild(fallback)
    for (const property of elements(slide, 'cNvPr')) {
      if (/^(1|true|on)$/i.test(property.getAttribute('hidden')?.trim() ?? '')) {
        const shape = property.parentNode?.parentNode
        shape?.parentNode?.removeChild(shape)
      }
    }
    const body = elements(slide, 'spTree')[0] ?? slide
    const titles = options.selection?.block === 'title'
    const content = slideText(body, titles)
    const images = titles ? [] : elements(body, 'blip')
    const charts = titles ? [] : elements(body, 'chart')
    const refs = images.length || charts.length ? await pack.relations(path) : new Map<string, string>()
    let incomplete = false
    for (const ref of charts.slice(0, 20)) {
      const target = refs.get('chart:' + attr(ref, 'id'))
      const chart = target && /^ppt\/charts\/[^/]+\.xml$/.test(target) ? await pack.xml(target) : undefined
      const cache = chart && chartText(chart)
      if (cache?.text) content.push('图表缓存\n' + cache.text)
      if (!cache?.complete) incomplete = true
    }
    const text = content.join('\n').trim()
    const location = { kind: 'page_section' as const, page, section: 'slide' }
    if (text) units.push({ text, location })
    const whole = options.rendered?.get(page)
    let captured = 0
    const wholeReady = options.rendered?.has(page)
    const captions: string[] = whole ? [whole] : []
    for (const [index, image] of (!wholeReady && (options.describe || options.capture) && (!options.targetPages || options.targetPages.includes(page)) ? images.slice(0, imagesLeft) : []).entries()) {
      imagesLeft--
      const caption = await pack.image(image, refs, options, page, index)
      if (caption) captions.push(caption)
      if (caption === null) captured++
    }
    if (captions.length) units.push({ text: captions.join('\n'), location, modality: 'caption' })
    const read = text || captions.length || captured || wholeReady
    const missed = incomplete || charts.length > 20 || (!wholeReady && captions.length + captured < images.length) ||
      (!read && ['sp', 'pic', 'graphicFrame', 'cxnSp'].some(name => elements(body, name).length))
    pages.push({ page, images: images.length, visual: !!(images.length || charts.length || elements(body, 'pic').length), status: missed ? read ? 'partial' : 'failed' : read ? 'read' : 'blank' })
  }
  options.check()
  return { units, pages, hidden, skipped: order.length - pages.length - hidden }
}
