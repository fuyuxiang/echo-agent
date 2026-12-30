import { pageList } from './scope.js'
import { lexicalOverlapScore } from './lexical.js'


type Part = { text: string; page?: number }
export interface Reading {
  question?: string
  full?: boolean
  budget?: number
  summarize?: (parts: Part[], batch: number, size: number) => Promise<string[]>
  check: () => void
}

// Keep exact provenance. Extractive summaries are checked against their own
// input segment before any untrusted text reaches the final answer model.
export async function boundDocument(parts: Part[], notices: string[], options: Reading) {
  const budget = options.budget ?? 24_000
  const size = parts.reduce((n,p) => n + p.text.length, 0)
  if (size <= budget) return { parts, notices }
  const chunks: Part[] = []
  let left = 144_000
  for (const part of parts) {
    for (let offset = 0; offset < part.text.length;) {
      const end = Math.min(part.text.length, offset + 3000, offset + left)
      if (end === offset) break
      const newline = part.text.lastIndexOf('\n', end - 1)
      const next = end < part.text.length && newline > offset + 2000 ? newline + 1 : end
      chunks.push({ ...part, text: part.text.slice(offset, next) })
      left -= next - offset
      offset = next
    }
    if (!left) break
  }
  if (size > 144_000) {
    const page = chunks.at(-1)?.page
    notices.push('达到 144000 字处理上限' + (page ? '，请从第 ' + page + ' 页起补读' : '，请拆分文档') + '。后续已截断。')
  }
  if (options.full && options.summarize) {
    const selected: Part[] = [], missing: number[] = []
    const length = Math.min(320, Math.floor(budget / chunks.length))
    let index = 0, batches = 0
    while (index < chunks.length) {
      const start = index
      let chars = 0
      while (index < chunks.length && index - start < 24 && chars + chunks[index].text.length <= 12000) {
        chars += chunks[index++].text.length
      }
      const group = chunks.slice(start, index)
      options.check()
      const result = await options.summarize(group, ++batches, length)
      options.check()
      for (const [i, item] of group.entries()) {
        const quote = result[i]?.trim()
        if (!quote || !item.text.includes(quote)) missing.push(item.page ?? start + i + 1)
        else selected.push({ ...item, text: quote.slice(0, length) })
      }
    }
    notices.push('分 ' + batches + ' 批核对 ' + chunks.length + ' 个片段，取得原文摘录 ' + selected.length + ' 段。')
    if (missing.length) notices.push('未取得可信摘录的' + (chunks[0].page ? '页码' : '片段编号') + '为 ' +
      pageList([...new Set(missing)]) + '，请指定范围补读。')
    return { parts: selected, notices }
  }

  const query = options.question?.trim() ?? ''
  const ranked = chunks.map((item, index) => ({
    index, item, score: query ? lexicalOverlapScore(query, item.text) : 0
  })).sort((a,b) => b.score - a.score)
  const chosen: {index: number; item: Part}[] = []
  let remaining = budget
  for (const { index, item } of ranked) {
    if (!remaining) break
    chosen.push({index, item: { ...item, text: item.text.slice(0, remaining) }})
    remaining = Math.max(0, remaining - item.text.length)
  }
  const selected = chosen.sort((a,b) => a.index - b.index).map(c => c.item)
  const pages = [...new Set(selected.flatMap(part => part.page ? [part.page] : []))]
  notices.push((query ? '按问题选取了相关片段' : '仅读取开头内容') +
    (pages.length ? '，涉及第 ' + pageList(pages) + ' 页' : '') + '，超出 ' + budget + ' 字部分已截断。')
  return { parts: selected, notices }
}
