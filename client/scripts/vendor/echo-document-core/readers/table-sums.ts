export interface TableRow {
  number: number
  cells: Map<string, { value: string; formula?: string }>
}

// Align decimals in integer space. Reject ambiguous separators, exponents and
// mixed money strings instead of silently rounding, parsing prefixes or coercing.
function decimal(raw: string) {
  const match = /^([+-]?)(\d{1,32}|\d{1,3}(?:,\d{3}){1,9})(?:\.(\d{1,12}))?$/.exec(raw.trim())
  if (!match) return
  return BigInt(match[1] + match[2].replaceAll(',', '') + (match[3] ?? '').padEnd(12, '0'))
}

function display(value: bigint) {
  const digits = (value < 0 ? -value : value).toString().padStart(13, '0')
  const fraction = digits.slice(-12).replace(/0+$/, '')
  return (value < 0 ? '-' : '') + digits.slice(0, -12) + (fraction ? '.' + fraction : '')
}

export function wantsSum(question = '') {
  return /汇总|合计|总计|求和|总和|总额|总数|共计|一共|\bsum\b/i.test(question)
}

// Values travel in the current turn only. Never parse model output or quoted prose as a total.
type Total = { heading:string; range:string; value:string }
export type Comparison = { totals:Total[]; prior?:Total[] }
export function tableComparison(question: string, prior?: Total[]): Comparison | undefined {
  if (/差额|相差|差异|差值|对比|比较|差多少|difference|compare/i.test(question)) return {totals:[],prior}
}

export function tableSums(rows: TableRow[], question: string, complete: boolean, comparison?: Comparison) {
  if (!wantsSum(question) && !comparison) return []
  const failed = '无法可靠合计，'
  if (!complete || rows.length < 2) return [failed + '表头、明细或读取范围不完整。']
  if (/只|仅|筛选|包含|排除|大于|小于|高于|低于|[<>=]|按.+分/.test(question)) {
    return [failed + '暂不支持条件筛选或分组合计。']
  }
  const [header, ...detail] = rows
  const isTotal = (row: TableRow) => [...row.cells.values()].some(cell => /^(合计|总计|小计|汇总|总和|(?:sub)?total)$/i.test(cell.value.trim()))
  const footer = isTotal(detail.at(-1)!) ? detail.pop() : undefined
  if (!detail.length || detail.some(isTotal)) return [failed + '含有小计或多层表头，可能重复计数。']
  const output: string[] = []
  for (const [col, heading] of header.cells) {
    const name = heading.value.trim()
    if (!name || name.length > 80 || heading.formula || decimal(name) !== undefined ||
        /编号|代码|账号|序号|日期|年份|手机号|单价|均值|平均|比例|占比|折扣|率|[%％]|^id$/i.test(name)) continue
    const values = detail.map(row => row.cells.get(col))
    if (values.some(cell => !cell || cell.formula !== undefined)) continue
    const numbers = values.map(cell => decimal(cell!.value))
    if (!numbers.every(n => n !== undefined)) continue
    const sum = numbers.reduce((total, value) => total + value, 0n)
    const first = detail[0].number, last = detail.at(-1)!.number
    const range = col + first + ':' + col + last
    const total = footer?.cells.get(col)
    // The sole supported formula is a straight range SUM over every detail
    // row. Never label a subtotal, a cached formula or a hidden range as fresh.
    if (total?.formula !== undefined && (total.formula.replace(/[$\s]/g, '').toUpperCase() !== 'SUM(' + range + ')' ||
        last - first + 1 !== detail.length)) continue
    if (comparison && last-first+1 === detail.length &&
        [...header.cells.values()].filter(v => v.value.trim() === name).length === 1) {
      comparison.totals.push({ heading:name, range, value:display(sum) })
    }
    let line = '全部可见明细 ' + name + '（' + range + '，' + detail.length + ' 行）重算合计 ' + display(sum)
    if (total && decimal(total.value) !== undefined && decimal(total.value) !== sum) {
      line += '，与 ' + col + footer!.number + (total.formula ? ' 公式缓存 ' : ' 原值 ') + total.value + ' 存在差异'
    }
    output.push(line + '。')
    if (output.length === 12) break
  }
  if (comparison?.prior) {
    let count = 0
    for (const current of comparison.totals) {
      const previous = comparison.prior.filter(t => t.heading === current.heading)
      if (previous.length !== 1) continue
      const [first] = previous
      const a = decimal(first.value), b = decimal(current.value)
      if (a === undefined || b === undefined) continue
      const delta = b - a
      output.push('附件 2 减附件 1，' + current.heading + ' ' + current.value + ' − ' + first.value + ' = ' +
        display(delta) + '（附件 2 的 ' + current.range + ' 与附件 1 的 ' + first.range + '，按可见明细）。')
      count++
    }
    if (output.length && !count) output.push('两份材料缺少可核对的唯一同名数值列，未计算差额。')
  }
  output.push(output.length ? '仅计算以上可核对的列，未按其他条件筛选。'
    : failed + '缺少完整的数值列，或包含未重算的公式、非数字或混合单位。')
  return output
}
