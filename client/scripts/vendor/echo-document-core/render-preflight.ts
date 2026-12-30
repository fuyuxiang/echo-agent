import JSZip from 'jszip'
import { children, elements, openOffice } from './readers/office.js'

type Risk = 'invalid_package' | 'unsafe_object' | 'unsafe_link' | 'hidden_shape'
type WordRisk = Risk | 'word_font' | 'word_visibility' | 'word_layout'
type Pack = Awaited<ReturnType<typeof openOffice>>
type Word = { bytes: Buffer; text: string; anchors: { label: string; end: number }[] }

const ns = 'http://schemas.openxmlformats.org'
const w = ns + '/wordprocessingml/2006/main'
const mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'

async function blockedReason(pack: Pack, format: 'docx' | 'pptx'): Promise<Risk | undefined> {
  const types = await pack.xml('[Content_Types].xml')
  const word = format === 'docx'
  const part = word ? '/word/document.xml' : '/ppt/presentation.xml'
  const content = word ? mime : 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml'
  if (!types || !elements(types, 'Override').some(e => e.getAttribute('PartName') === part &&
    e.getAttribute('ContentType') === content)) return 'invalid_package'
  for (const name of pack.names) {
    if (/^ppt\/printerSettings\/printerSettings\d+\.bin$/i.test(name)) continue
    if (/(?:\.bin$|macrosheets?|activeX|customUI|embeddings?|oleObject)/i.test(name)) return 'unsafe_object'
    if (/^ppt\/slides\/[^/]+\.xml$/i.test(name)) {
      const root = await pack.xml(name)
      if (!root) return 'invalid_package'
      if (elements(root, 'cNvPr').some(e => /^(1|true|on)$/i.test(e.getAttribute('hidden') ?? ''))) return 'hidden_shape'
    }
    if (!/\.rels$/i.test(name)) continue
    const links = await pack.xml(name)
    if (!links) return 'invalid_package'
    if (elements(links, 'Relationship').some(link =>
      /^external$/i.test(link.getAttribute('TargetMode')?.trim() ?? '') ||
      /[:\\]|^\/\//.test(link.getAttribute('Target') ?? '') ||
      /vbaProject|oleObject|activeX/i.test(link.getAttribute('Type') ?? ''))) return 'unsafe_link'
  }
}

// Rebuild a minimal package. Copying the original relationships, custom XML,
// styles or arbitrary subtrees could reintroduce text excluded by the reader.
const omit = new Set(('del moveFrom ins moveTo headerReference footerReference commentRangeStart commentRangeEnd ' +
  'commentReference bookmarkStart bookmarkEnd proofErr lastRenderedPageBreak pPrChange rPrChange sectPrChange').split(' '))
const allowed = new Set(('body p pPr r rPr t br cr tab tbl tblPr tblGrid gridCol tr trPr tc tcPr tblW tcW tblLayout ' +
  'gridSpan vMerge trHeight cantSplit tblBorders tcBorders top left right bottom insideH insideV vAlign ' +
  'pgSz pgMar sectPr cols docGrid pageBreakBefore keepLines keepNext widowControl spacing jc ind tabs ' +
  'rFonts b i bCs iCs u sz szCs lang noProof color shd highlight vertAlign').split(' '))
const fonts = new Set(['Liberation Sans', 'Liberation Serif', 'Liberation Mono', 'Noto Sans CJK SC', 'Noto Serif CJK SC'])
const hidden = ['vanish', 'webHidden', 'specVanish']

async function cleanWord(pack: Pack): Promise<Word | { error: WordRisk }> {
  const doc = await pack.xml('word/document.xml')
  const bodies = doc && children(doc).filter(e => e.localName === 'body')
  if (!doc || doc.localName !== 'document' || doc.namespaceURI !== w || bodies?.length !== 1) return {error:'invalid_package'}
  if (pack.names.includes('word/styles.xml')) {
    const styles = await pack.xml('word/styles.xml')
    if (!styles || hidden.some(tag => elements(styles, tag).length)) return {error:'word_visibility'}
    for (const defaults of elements(styles, 'docDefaults')) {
      if (elements(defaults, 'rFonts').length) return {error:'word_font'}
    }
  }
  let error: WordRisk | undefined
  let text = '', end = 0, paragraph = 0, table = 0, row = 0
  const anchors: Word['anchors'] = []
  const escape = (value: string) => value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  function copy(node: Element, depth: number): string {
    const tag = node.localName
    if (error || omit.has(tag)) return ''
    if (depth > 32 || node.namespaceURI !== w || !allowed.has(tag)) {
      error = 'word_layout'
      return ''
    }
    if (tag === 'r' && hidden.some(h => elements(node,h).length)) return ''
    if (tag === 't') {
      if ((node.parentNode as Element)?.localName !== 'r' || children(node).length) error = 'word_visibility'
      const value = node.textContent ?? ''
      text += value
      end += value.replace(/\s/g,'').length
      return '<w:t xml:space="preserve">' + escape(value) + '</w:t>'
    }
    let attrs = ''
    for (const attr of Array.from(node.attributes)) {
      if (attr.namespaceURI !== w || attr.localName.startsWith('rsid')) continue
      if (tag === 'rFonts' && attr.localName !== 'hint' && !fonts.has(attr.value)) { error = 'word_font'; return '' }
      if (!/^[a-zA-Z0-9 .%_-]{1,64}$/.test(attr.value)) error = 'word_layout'
      else attrs += ' w:' + attr.localName + '="' + attr.value + '"'
    }
    // The private text witness carries explicit page boundaries like pdftotext.
    // They must survive rendering even when automatic line wrapping changes.
    if ((tag === 'br' && node.getAttributeNS(w,'type') === 'page') ||
      (tag === 'pageBreakBefore' && end && !/^(false|0|off)$/i.test(node.getAttributeNS(w,'val') ?? ''))) text += '\f'
    const before = end
    if (tag === 'tbl') {
      if (depth !== 1) error = 'word_layout'
      table++; row = 0
    }
    const content = children(node).map(e => copy(e, depth + 1)).join('')
    const label = tag === 'tr' ? '表 ' + table + ' 第 ' + ++row + ' 行'
      : depth === 1 && tag === 'p' ? '段落 ' + ++paragraph : ''
    if (label && end > before) anchors.push({label,end})
    return '<w:' + tag + attrs + '>' + content + '</w:' + tag + '>'
  }
  const body = copy(bodies[0], 0)
  if (error || !end || anchors.at(-1)?.end !== end) return {error:error ?? 'word_layout'}
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<Types xmlns="${ns}/package/2006/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Override PartName="/word/document.xml" ContentType="${mime}"/></Types>`)
  zip.file('_rels/.rels', `<Relationships xmlns="${ns}/package/2006/relationships">
    <Relationship Id="body" Type="${ns}/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`)
  zip.file('word/document.xml', `<w:document xmlns:w="${w}">${body}</w:document>`)
  const bytes = await zip.generateAsync({type:'nodebuffer', compression:'DEFLATE'})
  return { bytes, text, anchors }
}

export function prepareOfficeRender(data: Buffer, format: 'docx'): Promise<Word | { error: WordRisk }>
export function prepareOfficeRender(data: Buffer, format: 'pptx'): Promise<{ bytes: Buffer } | { error: Risk }>
export function prepareOfficeRender(data: Buffer, format: 'docx'|'pptx'): Promise<{ bytes: Buffer; text?: string } | { error: WordRisk }>
export async function prepareOfficeRender(data: Buffer, format: 'docx'|'pptx') {
  try {
    const pack = await openOffice(data)
    const error = await blockedReason(pack, format)
    if (error) return { error }
    return format === 'docx' ? await cleanWord(pack) : { bytes: data }
  } catch { return {error:'invalid_package' as const} }
}
