// Normalize only numbered locations, never the body being returned as evidence.
export function normalizeOrdinals(question: string) {
  const digit = (s: string) => '零一二三四五六七八九'.indexOf(s)
  return question.normalize('NFKC').replace(/([第前到至–—~-])\s*([一二两三四五六七八九十]{1,3})(?=\s*(?:个|张)?[页行段表章到至–—~-])/g,
    (_, prefix, raw: string) => {
      const n = raw.replace('两','二')
      if (!/^(?:[一二三四五六七八九]|[一二三四五六七八九]?十[一二三四五六七八九]?)$/.test(n)) return prefix + '0'
      const [a,b] = n.split('十')
      return prefix + (b == null ? digit(a) : (a ? digit(a) : 1)*10 + digit(b))
    })
}

export function requestedPages(question: string) {
  question = normalizeOrdinals(question)
    .replace(/\bpages?\s*(\d+)\s*(?:(?:[-–—~]|to)\s*(\d+))?\b/gi,
      (_, a, b) => '第' + a + (b ? '-' + b : '') + '页')
    .replace(/前\s*(\d+)\s*页/g, '第1-$1页')
  const pages = new Set<number>()
  for (const match of question.matchAll(/(?<![\d.])第?\s*(\d+)\s*(?:页?\s*[-–—~至到]\s*第?\s*(\d+)\s*)?页/g)) {
    const first = Number(match[1]), last = Number(match[2] ?? match[1])
    if (!first || first > last || last - first >= 100 || last > 999999) return []
    for (let page = first; page <= last; page++) pages.add(page)
    if (pages.size > 100) return []
  }
  if (pages.size) return [...pages].sort((a, b) => a - b)
}

export function pageList(pages: number[]) {
  const ranges: string[] = []
  for (let i = 0; i < pages.length; i++) {
    const start = pages[i]
    while (pages[i + 1] === pages[i] + 1) i++
    ranges.push(start === pages[i] ? String(start) : start + (pages[i] === start + 1 ? '、' : '–') + pages[i])
  }
  return ranges.join('、')
}
