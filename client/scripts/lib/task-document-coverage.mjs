// The pinned document core is shared with the server. Keep desktop-only
// coverage checks separate from its localized, user-facing notices.
import { XMLSerializer } from '@xmldom/xmldom'
import { createHash } from 'node:crypto'
import { parseString } from 'fast-csv'
import JSZip from 'jszip'
import { includes } from '../vendor/echo-document-core/locations.ts'
import { attr, children, elements, openOffice } from '../vendor/echo-document-core/readers/office.ts'

const selectionKey = scope => createHash('sha256').update(JSON.stringify(scope)).digest('hex')

// Assign addresses before ranking. Rows 3–5 must have the same addresses
// whether the question selects rows 1–10 or rows 3–12. The pinned core
// preserves the document's original line, paragraph and table labels.
function labelledRows(parts, ext) {
  const units = []
  const labels = new Set()
  const marker = ext === '.docx' ? /^(段落\d+|表\d+) / : /^(第\d+行) /
  for (const part of parts) {
    let unit
    for (const line of part.text.split('\n')) {
      const label = marker.exec(line)?.[1]
      if (!label && unit) {
        unit.text += '\n' + line
        continue
      }
      // An ambiguous Word label can be embedded in user text. In that
      // case keep the entire selection separate instead of conflating it.
      if (!label || labels.has(label)) return
      labels.add(label)
      unit = {origin:'row-' + label,text:line}
      units.push(unit)
    }
  }
  return units
}

// Validate a second inventory against the text the core actually returned.
// Never split on rendered " | " or newline delimiters inside cell values.
function recordCells(units, actual, title, identifier, rows) {
  const body = rows.map(row => row.map(cell => cell.text).join(' | ')).join('\n')
  const header = title ? title + '\n' : ''
  if (!body || !actual?.startsWith(header) || !actual.endsWith(body)) return false
  const prefix = actual.slice(header.length, -body.length)
  if (header.length + prefix.length + body.length !== actual.length || prefix && !prefix.endsWith('\n')) return false
  if (title) units.push({origin:identifier + 'title',text:title})
  if (prefix) units.push({origin:identifier + 'summary',text:prefix.slice(0,-1)})
  for (const row of rows) units.push(...row)
  return true
}

async function csvRanges(text, parts, scope, units) {
  const rows = []
  const column = n => (n > 26 ? column(Math.floor((n-1)/26)) : '') + String.fromCharCode(65 + (n-1)%26)
  let number = 0
  for await (const row of parseString(text, { maxRows: 501 })) {
    if (++number > 500) break
    if (!includes(scope.rows, number)) continue
    const values = []
    for (const [index, value] of row.slice(0,128).entries()) {
      if (!includes(scope.cols, index+1)) continue
      const ref = column(index+1) + number
      values.push({origin:'csv-' + ref,text:ref + '=' + JSON.stringify(value)})
    }
    rows.push(values)
  }
  return parts.length === 1 && recordCells(units, parts[0].text, '', 'csv-', rows)
}

export async function taskRanges(parts, ext, bytes, scope) {
  let units
  if (['.txt','.md','.docx'].includes(ext)) units = labelledRows(parts, ext)
  if (['.csv','.xlsx'].includes(ext)) {
    const cells = []
    const valid = ext === '.csv'
      ? await csvRanges(new TextDecoder().decode(bytes), parts, scope, cells)
      : await workbookComplete(bytes, parts, scope, cells)
    if (valid) units = cells
  }
  const ranges = []
  // Without a verified row/cell inventory, never equate two different
  // selections just because they happen to have a common prefix.
  const fallback = units ? '' : selectionKey(scope)
  for (const [index, part] of (units ?? parts).entries()) {
    const origin = part.origin?.endsWith('summary') ? part.origin + ':' + selectionKey(scope)
      : part.origin ?? ((part.page ? 'page' : 'part-' + index) + ':' + fallback)
    const text = units ? part.text + '\n' : part.text
    for (let start = 0; start < text.length;) {
      const end = Math.min(text.length, start + 3000)
      const newline = text.lastIndexOf('\n', end - 1)
      let next = end < text.length && newline > start + 2000 ? newline + 1 : end
      if (next < text.length && /[\uD800-\uDBFF]/.test(text[next-1])) next--
      ranges.push({ ...part, origin: origin + ':' + start, text: text.slice(start, next) })
      start = next
    }
  }
  return ranges
}

export async function csvComplete(text) {
  let rows = 0
  for await (const row of parseString(text, { maxRows: 501 })) {
    if (++rows > 500 || row.length > 128) return false
  }
  return rows > 0
}

// Check the independent visible-cell inventory against the actual extracted
// content. Missing references, lost sheets, or clipping are coverage gaps.
export async function workbookComplete(bytes, parts, scope, units) {
  const pack = await openOffice(bytes)
  const book = await pack.xml('xl/workbook.xml')
  if (!book) return false
  const links = await pack.relations('xl/workbook.xml')
  const strings = await pack.xml('xl/sharedStrings.xml')
  const shared = strings && elements(strings, 'si').map(entry => elements(entry, 't').map(t => t.textContent).join(''))
  const sheets = elements(book, 'sheet').filter(s => !s.getAttribute('state') || s.getAttribute('state') === 'visible')
  if (sheets.length > 32) return false
  const hidden = e => /^(1|true)$/i.test(e.getAttribute('hidden') ?? '')
  let slot = 0, cells = 0
  for (const [sheetIndex, sheet] of sheets.entries()) {
    if (scope?.sheet && sheet.getAttribute('name')?.normalize('NFKC') !== scope.sheet) continue
    const path = links.get('worksheet:' + attr(sheet, 'id'))
    if (!path || !/^xl\/worksheets\/[^/]+\.xml$/.test(path)) return false
    const xml = await pack.xml(path)
    if (!xml) return false
    const columns = elements(xml, 'col').filter(hidden)
    const title = '工作表 ' + sheet.getAttribute('name'), identifier = 'sheet-' + sheetIndex + '-'
    const rows = []
    let expected = title, prior = 0
    for (const row of elements(xml, 'row')) {
      if (hidden(row)) continue
      const number = Number(row.getAttribute('r'))
      if (!includes(scope?.rows, number)) continue
      if (!Number.isSafeInteger(number) || number <= prior) return false
      prior = number
      const seen = new Set()
      const values = []
      let first = true
      for (const cell of elements(row, 'c')) {
        const ref = cell.getAttribute('r')
        const match = /^([A-Z]{1,3})(\d+)$/.exec(ref)
        if (!match || Number(match[2]) !== number || seen.has(ref)) return false
        seen.add(ref)
        const col = [...match[1]].reduce((v, c) => v * 26 + c.charCodeAt(0) - 64, 0)
        if (!includes(scope?.cols, col)) continue
        if (columns.some(c => col >= Number(c.getAttribute('min')) && col <= Number(c.getAttribute('max')))) continue
        if (++cells > 10000) return false
        const type = cell.getAttribute('t')
        const raw = elements(cell, 'v')[0]?.textContent
        let value = raw
        if (type === 's') {
          if (!/^\d+$/.test(raw ?? '') || shared?.[Number(raw)] == null) return false
          value = shared[Number(raw)]
        } else if (type === 'inlineStr') value = elements(cell, 't').map(t => t.textContent).join('')
        else if (type === 'b') {
          if (raw !== '0' && raw !== '1') return false
          value = raw === '1' ? 'TRUE' : 'FALSE'
        }
        if (elements(cell, 'f').length) {
          if (value == null) return false
          value = '公式缓存 ' + value
        }
        if (value == null) continue
        expected += (first ? '\n' : ' | ') + ref + '=' + value
        if (expected.length > 24000) return false
        if (units) values.push({origin:identifier + ref,text:ref + '=' + value})
        first = false
      }
      if (values.length) rows.push(values)
    }
    if (expected !== title) {
      const actual = parts[slot++]?.text
      if (units ? !recordCells(units, actual, title, identifier, rows) : actual !== expected) return false
    }
  }
  return slot === parts.length && slot > 0
}

// Flatten only static Word controls. Continue to use the core for hidden runs,
// inherited hidden styles, relationship handling and visible-body extraction.
export async function fullWordBody(bytes) {
  const pack = await openOffice(bytes)
  const document = await pack.xml('word/document.xml')
  const bodies = document && elements(document, 'body')
  if (bodies?.length !== 1) return null
  const body = bodies[0]
  for (const tag of ['altChunk','del','moveFrom','ins','moveTo','AlternateContent','Fallback',
    'txbxContent','object','pict','dataBinding','showingPlcHdr','fldSimple','instrText','sym']) {
    if (elements(body, tag).length) return null
  }
  const controls = elements(body, 'sdt')
  for (const control of controls.reverse()) {
    if (control.namespaceURI !== body.namespaceURI) return null
    const content = children(control).filter(n => n.localName === 'sdtContent' && n.namespaceURI === body.namespaceURI)
    if (content.length !== 1) return null
    const parent = control.parentNode
    while (content[0].firstChild) parent.insertBefore(content[0].firstChild, control)
    parent.removeChild(control)
  }
  const allowed = new Set(['p','tbl','sectPr','bookmarkStart','bookmarkEnd','proofErr','permStart','permEnd'])
  if (children(body).some(block => block.namespaceURI !== body.namespaceURI || !allowed.has(block.localName))) return null
  if (elements(body, 't').some(t => t.namespaceURI !== body.namespaceURI)) return null
  if (!controls.length) return bytes
  const zip = await JSZip.loadAsync(bytes)
  zip.file('word/document.xml', new XMLSerializer().serializeToString(document))
  return zip.generateAsync({type:'nodebuffer'})
}
