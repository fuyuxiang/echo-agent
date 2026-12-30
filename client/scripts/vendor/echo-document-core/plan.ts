import { onlyTitles } from './locations.js'
import { normalizeOrdinals, requestedPages } from './scope.js'
import type { Need, Page, ReadingPlan, Request } from './types.js'

export function onlyText(q: string) {
  return /(?:只|仅)(?:需|要)?(?:看|用|读|读取|分析|处理|提取)?(?:正文|文字|文本|原文)|(?:不|别|无需|禁止|请勿)(?:要)?(?:看|读|识别|分析|上传|发送?|传)(?:任何)?图|(?:不|别|请勿)(?:要)?(?:把|将)图.{0,6}(?:发|传)|text[ -]only/i.test(q)
}

export function needsLocalOnly(q: string) {
  return /(?:仅|只)(?:在|允许)?本[地机]|(?:不|别|禁止|不可|无需|请勿)(?:要|得|允许)?(?:向外|对外)?(?:上传|外发|联网|发给模型|传出|发送|调用模型)(?!图)|local[ -]only|do not upload/i.test(q)
}

export function planReading({ question, mode, pages, multiFile }: Request): ReadingPlan {
  const deny = (blocked: string): ReadingPlan => ({ blocked, allowTransfer:false, visual:'none' })
  question = normalizeOrdinals(question)
  const requested = requestedPages(question)
  if (multiFile && (requested || pages || /第.{1,8}[段行表页章]|工作表|[A-Za-z]{1,3}\d+\s*:\s*[A-Za-z]{1,3}\d+/.test(question))) return deny('请分别指定文件和范围。')
  if (requested?.length === 0 || pages && (!pages.length || pages.length > 100 || new Set(pages).size !== pages.length ||
    pages.some(p => !Number.isSafeInteger(p) || p < 1))) return deny('请按正序指定有效页码，每次至多 100 页。')
  if (/(?:除|跳过|忽略|不读|不要看|去掉).{0,10}页|页(?:之外|以外|除外)|\d+\s*[,、和与及]\s*\d+\s*页/.test(question) ||
      /末页|最后.{0,3}页|第\s*[零〇百千万]|第\s*[^\d\s]{1,6}页|\b(?:except|skip|last)\s+pages?\b/i.test(question) ||
      !requested && /第.{1,9}页|(?:只|仅).{0,6}(?:前.{1,4}页|[0-9]页)/.test(question)) return deny('请明确要读取的页码，例如第 2 页。')
  if (pages && requested?.some(p => !pages.includes(p))) return deny('请求页码超出授权范围。')
  const visual: Need = mode === 'text' || onlyText(question) || onlyTitles(question) ? 'none'
    : mode === 'layout' || /布局|排版|版式|位置|整页|遮挡|重叠|对齐|配色|矢量|打印|分页|跨页|换页|跑到下|在哪|哪儿|哪里|位于/.test(question) ? 'page'
    : /转写|抄录|逐字|识别.{0,4}文字|\bocr\b/i.test(question) ? 'ocr'
    : /标题|文字层|段落原文|第\s*\d+\s*章|付款期限/.test(question) && !/图|扫描|达标|单号|编号|实际|对比/.test(question) ? 'none'
    : 'image'
  return { pages: requested ?? pages, visual, allowTransfer: !needsLocalOnly(question) }
}

// The host intersects actual capabilities, grant, limits and remaining budget before calling.
export function pickVisual(input: { need: Need; main: boolean; vision: boolean; ocr: boolean }) {
  if (input.need === 'none') return 'skip'
  if (input.main) return 'main'
  if (input.need === 'ocr' && input.ocr) return 'ocr'
  return input.vision ? 'vision' : 'gap'
}

export function visualPages(plan: ReadingPlan, pages: Page[], full = false) {
  if (plan.blocked || plan.visual === 'none') return []
  return pages.filter(p => (!plan.pages || plan.pages.includes(p.page)) && p.status !== 'blank' &&
    (p.visual || plan.visual === 'page' || full || p.status === 'failed')).map(p => p.page)
}
