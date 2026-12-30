import { includes, type Selection } from '../locations.js'
import { tableSums, type TableRow, type Comparison } from './table-sums.js'
import { attr, elements, openOffice } from './office.js'

/** 群文件只取单元格值，避免执行公式或展开未引用的内嵌文件。 */
export async function readWorkbook(data: Buffer, check: () => void, question = '', scope?: Selection, comparison?: Comparison) {
  const pack = await openOffice(data)
  const book = await pack.xml('xl/workbook.xml')
  if (!book) throw new Error('无法读取工作簿')
  const links = await pack.relations('xl/workbook.xml')
  const strings = await pack.xml('xl/sharedStrings.xml')
  const shared = strings && elements(strings, 'si').map(entry => elements(entry, 't').map(t => t.textContent).join(''))
  const parts: { text: string }[] = []
  const notices = ['仅用可见单元格原值，未套用显示格式。公式值为缓存，另行标注重算结果。']
  const sheets = elements(book, 'sheet').filter(s => !s.getAttribute('state') || s.getAttribute('state') === 'visible')
  const matches = sheets.filter(s => !scope?.sheet || s.getAttribute('name')?.normalize('NFKC') === scope.sheet)
  if ((scope?.sheet || scope?.rows) && matches.length !== 1) return { parts, notices: ['请指定唯一可见工作表及所需范围。'] }
  const gaps = new Set<number>()
  let cellsLeft = 10000, charsLeft = 24000
  for (const [i, sheet] of sheets.entries()) {
    if (i >= 32 || cellsLeft <= 0) {
      notices.push('达到表格上限，从第 ' + (i + 1) + ' 张可见工作表起未读。')
      break
    }
    check()
    if (!matches.includes(sheet)) continue
    const path = links.get('worksheet:' + attr(sheet, 'id'))
    const xml = path && /^xl\/worksheets\/[^/]+\.xml$/.test(path) ? await pack.xml(path) : undefined
    if (!xml) {
      gaps.add(i + 1)
      continue
    }
    const hidden = (e: Element) => /^(1|true)$/i.test(e.getAttribute('hidden') ?? '')
    const columns = elements(xml, 'col').filter(hidden)
    const title = '工作表 ' + sheet.getAttribute('name')
    charsLeft -= title.length + 1
    const lines: string[] = []
    const table: TableRow[] = []
    for (const row of elements(xml, 'row')) {
      if (hidden(row) || !includes(scope?.rows, Number(row.getAttribute('r')))) continue
      const values: string[] = []
      const record: TableRow = { number: Number(row.getAttribute('r')), cells: new Map() }
      for (const cell of elements(row, 'c')) {
        const ref = cell.getAttribute('r')
        if (!ref || !/^[A-Z]{1,3}\d+$/.test(ref)) continue
        const col = [...ref.replace(/\d+$/, '')].reduce((v, c) => v * 26 + c.charCodeAt(0) - 64, 0)
        if (!includes(scope?.cols, col) || !includes(scope?.rows, Number(ref.replace(/^[A-Z]+/, '')))) continue
        if (columns.some(c => col >= Number(c.getAttribute('min')) && col <= Number(c.getAttribute('max')))) continue
        const type = cell.getAttribute('t')
        const raw = elements(cell, 'v')[0]?.textContent
        let value = type === 's' ? shared?.[Number(raw)]
          : type === 'inlineStr' ? elements(cell, 't').map(t => t.textContent).join('')
          : type === 'b' ? raw === '1' ? 'TRUE' : 'FALSE' : raw
        if (type === 's' && value == null) gaps.add(i + 1)
        const formula = elements(cell, 'f')[0]?.textContent ?? undefined
        const column = ref.replace(/\d+$/, '')
        if (record.cells.has(column) || ref !== column + record.number) gaps.add(i+1)
        if (formula !== undefined) {
          record.cells.set(column, { value: value ?? '', formula })
          value = value == null ? '公式无缓存' : '公式缓存 ' + value
        }
        if (value != null) {
          // 相同的共享字符串可重复上万次，拼接前限制展开长度。
          const item = ref + '=' + value
          charsLeft -= values.length ? 3 : lines.length ? 1 : 0
          if (item.length > charsLeft) {
            notices.push('可见工作表 ' + (i + 1) + ' 从 ' + ref + ' 起内容已截断。')
            cellsLeft = 0
            break
          }
          if (formula === undefined) record.cells.set(column, { value })
          values.push(item)
          charsLeft -= item.length
        }
        if (--cellsLeft <= 0) {
          notices.push('仅处理至可见工作表 ' + (i + 1) + ' 的 ' + ref + '。')
          break
        }
      }
      if (values.length) {
        if (table.length && table.at(-1)!.number >= record.number) gaps.add(i+1)
        table.push(record)
        lines.push(values.join(' | '))
      }
      if (cellsLeft <= 0) break
    }
    if (lines.length) {
      const totals = tableSums(table, question, !gaps.has(i+1) && cellsLeft > 0, matches.length === 1 ? comparison : undefined)
      parts.push({ text: [title, ...totals, ...lines].join('\n') })
    }
  }
  if (gaps.size) notices.push('未能完整读取可见工作表 ' + [...gaps].join('、') + '。')
  return { parts, notices }
}
