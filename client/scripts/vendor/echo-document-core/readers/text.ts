import { chapterRange, includes, type Selection } from '../locations.js'
import { tableSums, type TableRow, type Comparison } from './table-sums.js'

export function readLines(text: string, scope?: Selection) {
  const lines = []
  const source = text.split(/\r\n?|\n/, 24001)
  const chapter = scope?.chapter && chapterRange(source, scope.chapter)
  if (scope?.block === 'chapter' && !chapter) return {parts:[],notices:['无法确定唯一章节范围，未扩读全文。']}
  let number = 0
  for (const line of source) {
    if (number === 24000) return { parts: [{ text: lines.join('\n') }], notices: ['超过 24000 行，后续内容已截断。'] }
    number++
    if (chapter && !includes(chapter, number-1)) continue
    if (scope?.block === 'title' && !/^#{1,6}\s/.test(line)) continue
    if (includes(scope?.rows, number) && line.trim()) lines.push('第' + number + '行 ' + line)
  }
  return { parts: [{ text: lines.join('\n') }], notices: [] }
}

export async function readCsv(text: string, question = '', scope?: Selection, comparison?: Comparison) {
  const { parseString } = await import('fast-csv')
  const column = (n: number): string => (n > 26 ? column(Math.floor((n - 1) / 26)) : '') + String.fromCharCode(65 + (n - 1) % 26)
  const rows: string[] = []
  const notices = ['按 CSV 记录编号。']
  const table: TableRow[] = []
  let wide = false, record = 0
  for await (const row of parseString<string[], string[]>(text, { maxRows: 501 })) {
    if (++record > 500) {
      notices.push('第 501 条记录起未读。')
      break
    }
    if (!includes(scope?.rows, record)) continue
    if (row.length > 128) wide = true
    table.push({ number: record, cells: new Map(row.slice(0, 128).flatMap((value: string, i: number) =>
      includes(scope?.cols, i+1) ? [[column(i + 1), { value }] as const] : [])) })
    rows.push(row.slice(0, 128).flatMap((v: string, index: number) =>
      includes(scope?.cols, index+1) ? [column(index + 1) + record + '=' + JSON.stringify(v)] : []
    ).join(' | '))
  }
  if (wide) notices.push('仅读取前 128 列。')
  const totals = tableSums(table, question, notices.length === 1, comparison)
  return { parts: [{ text: [...totals, ...rows].join('\n') }], notices }
}
