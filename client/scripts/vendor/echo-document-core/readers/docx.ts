import { chapterRange, includes } from '../locations.js'
import { attr, children, elements, openOffice, type ReadOptions } from './office.js'

const hidden = ['vanish', 'webHidden', 'specVanish']

// Resolve inherited styles before reading text or following image references.
// A hidden default or unreadable style sheet leaves no safe visible baseline.
function hiddenStyles(root: Element) {
  const marked = (node: Element) => hidden.some(tag => elements(node, tag).length)
  if (elements(root, 'docDefaults').some(marked)) throw new Error('无法验证正文可见性')
  const styles = elements(root, 'style')
  const blocked = new Set<string>()
  const inherited = new Map<string, string[]>()
  for (const node of styles) {
    const id = attr(node, 'styleId')
    if (marked(node)) blocked.add(id)
    const base = elements(node, 'basedOn')[0]
    if (!base) continue
    const key = attr(base, 'val')
    if (!inherited.has(key)) inherited.set(key, [])
    inherited.get(key)!.push(id)
  }
  for (const id of blocked) for (const child of inherited.get(id) ?? []) blocked.add(child)
  if (styles.some(s => blocked.has(attr(s, 'styleId')) && /^(1|true|on)$/i.test(attr(s,'default')))) {
    throw new Error('无法验证正文可见性')
  }
  return blocked
}

/** 群内只读正文，按原段落、表格和图片位置引用。 */
export async function readWordBody(data: Buffer, options: ReadOptions) {
  const pack = await openOffice(data)
  const document = await pack.xml('word/document.xml')
  const body = document && elements(document, 'body')[0]
  if (!body) throw new Error('无法读取 Word 正文')
  const refs = await pack.relations('word/document.xml')
  for (const tag of ['del', 'moveFrom', 'ins', 'moveTo', 'Fallback', 'txbxContent', 'object', 'pict']) {
    for (const node of elements(body, tag)) node.parentNode?.removeChild(node)
  }
  for (const property of elements(body, 'docPr')) {
    if (/^(1|true|on)$/i.test(property.getAttribute('hidden')?.trim() ?? '')) {
      const drawing = property.parentNode
      drawing?.parentNode?.removeChild(drawing)
    }
  }
  const excluded = hidden.flatMap(tag => elements(body, tag))
  if (pack.names.includes('word/styles.xml')) {
    const styles = await pack.xml('word/styles.xml')
    if (!styles) throw new Error('无法验证正文可见性')
    const blocked = hiddenStyles(styles)
    for (const tag of ['rStyle','pStyle','tblStyle']) {
      for (const node of elements(body, tag)) if (blocked.has(attr(node, 'val'))) excluded.push(node)
    }
  }
  for (const node of excluded) {
    const owner = node.parentNode?.parentNode
    if (owner) while (owner.firstChild) owner.removeChild(owner.firstChild)
  }
  const lines: string[] = []
  const gaps = new Set<string>()
  let paragraph = 0, table = 0, images = 0
  const content = (node: Element) => elements(node, 't')
    .filter(t => t.namespaceURI ? t.namespaceURI === body.namespaceURI : t.prefix === body.prefix)
    .map(t => t.textContent).join('').trim()
  const filter = options.selection
  const blocks = children(body)
  const chapter = filter?.chapter && chapterRange(blocks.map(block => block.localName === 'p' ? content(block) : ''), filter.chapter)
  if (filter?.block === 'chapter' && !chapter) return {parts:[],notices:['无法确定唯一章节范围，未扩读全文。']}
  for (const [index,block] of blocks.entries()) {
    const isTable = block.localName === 'tbl'
    if (!isTable && block.localName !== 'p') continue
    const label = isTable ? '表' + ++table : '段落' + ++paragraph
    if (chapter && !includes(chapter,index)) continue
    if (filter?.block === 'title') {
      if (!isTable && elements(block,'pStyle').some(node => /^(?:title|heading[1-9]|标题[1-9]?)$/i.test(attr(node,'val')))) {
        const text = content(block)
        if (text) lines.push(label + ' ' + text)
      }
      continue
    }
    if ((filter?.block === 'table' || filter?.block === 'paragraph') &&
      (isTable !== (filter.block === 'table') || !includes(filter.rows, isTable ? table : paragraph))) continue
    const text = isTable ? elements(block, 'tr').map((row, i) =>
      '行' + (i + 1) + ' ' + elements(row, 'tc').map(content).join(' | ')
    ).join('\n') : content(block)
    if (text) lines.push(label + ' ' + text)
    for (const blip of elements(block, 'blip')) {
      const description = images++ < Math.min(12, options.maxImages ?? 12) ? await pack.image(blip, refs, options, paragraph + table, images) : ''
      if (description) lines.push(label + ' 图片 ' + description)
      else if (description !== null && options.maxImages !== 0) gaps.add(label)
    }
  }
  const notices = ['仅解析正文段落和表格，未读批注、修订和页眉页脚。']
  if (filter?.block === 'title') notices.push('只提取明确标记为标题的段落。')
  if (gaps.size) {
    const range = [...gaps].slice(0, 24).join('、')
    notices.push('图片未识别位置为' + range + (gaps.size > 24 ? '等 ' + gaps.size + ' 处' : '') + '。')
  }
  return { parts: [{ text: lines.join('\n') }], notices }
}
