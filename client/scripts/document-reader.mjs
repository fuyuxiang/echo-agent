// Byte frames only. Never resolve a user file name or accept an output path.
import { extname } from 'node:path'
import { Readable } from 'node:stream'
import JSZip from 'jszip'
import { CHAT_OFFICE_LIMIT, coverage, planReading, selection, visualPages, pageList } from './vendor/echo-document-core/index.ts'
import { csvComplete, workbookComplete, fullWordBody, taskRanges } from './lib/task-document-coverage.mjs'
import { boundDocument } from './vendor/echo-document-core/segments.ts'
import { prepareOfficeRender } from './vendor/echo-document-core/render-preflight.ts'
import { readPresentation } from './vendor/echo-document-core/readers/pptx.ts'
import { readWordBody } from './vendor/echo-document-core/readers/docx.ts'
import { tableComparison } from './vendor/echo-document-core/readers/table-sums.ts'
import { readWorkbook } from './vendor/echo-document-core/readers/xlsx.ts'
import { readCsv, readLines } from './vendor/echo-document-core/readers/text.ts'

const MiB = 1024 * 1024
const decode = bytes => new TextDecoder('utf-8',{fatal:true}).decode(bytes)
const check = () => {}
const reject = reason => ({parts:[], images:[], renderPages:[], notices:[reason], allowTransfer:false})
const invalid = () => { throw Error('invalid') }

// Limit input before allocation, reject extra frames and partial frames.
async function frames() {
  const input = process.stdin.iterator()
  let remaining = Buffer.alloc(0)
  async function take(n) {
    const out = Buffer.allocUnsafe(n)
    for (let offset = 0; offset < n;) {
      if (!remaining.length) {
        const chunk = await input.next()
        if (chunk.done) invalid()
        remaining = chunk.value
      }
      const size = remaining.copy(out,offset,0,n-offset)
      remaining = remaining.subarray(size)
      offset += size
    }
    return out
  }
  async function frame(limit) {
    const n = (await take(4)).readUInt32BE()
    if (n < 1 || n > limit) invalid()
    return take(n)
  }
  const meta = JSON.parse(decode(await frame(256*1024)))
  const bytes = await frame(50*MiB)
  if (remaining.length || !(await input.next()).done) invalid()
  if (typeof meta.name !== 'string' || /[\\/\0]/.test(meta.name) || typeof meta.question !== 'string' ||
      !Number.isSafeInteger(meta.maxImages) || meta.maxImages < 0 ||
      !['auto','text','layout'].includes(meta.mode) ||
      [meta.multiFile,meta.full,meta.render].some(x => typeof x !== 'boolean')) invalid()
  return {meta,bytes}
}

async function preflight(bytes) {
  if (bytes.readUInt32LE(0) !== 0x04034b50) invalid()
  const zip = await JSZip.loadAsync(bytes)
  let {bytes:available,parts} = CHAT_OFFICE_LIMIT
  for (const part of Object.values(zip.files)) {
    if (--parts < 0) invalid()
    if (part.dir) continue
    if (part.name !== part.unsafeOriginalName || /(?:^\/|\\|:|(?:^|\/)(?:embeddings|activeX|customUI|macrosheets)\/|vbaProject|oleObject)/i.test(part.name)) invalid()
    const xml = /\.(?:xml|rels)$/i.test(part.name)
    const chunks = []
    let size = 0
    for await (const chunk of new Readable().wrap(part.nodeStream('nodebuffer'))) {
      available -= chunk.length
      if (available < 0) invalid()
      if (xml) {
        size += chunk.length
        if (size > 3 * MiB) invalid()
        chunks.push(chunk)
      }
    }
    if (xml && /<!DOCTYPE|<!ENTITY|\0/i.test(decode(Buffer.concat(chunks)))) invalid()
  }
  if (!zip.file('[Content_Types].xml')) invalid()
}

async function pdfText(bytes, plan, output, meta, maxImages) {
  if (bytes.toString('ascii',0,5) !== '%PDF-') invalid()
  // Package both modules in-process. Never start a worker from a URL.
  // The packaged Node 22 runtime predates Promise.try used by PDF.js.
  Promise.try ??= (fn,...args) => new Promise(resolve => resolve(fn(...args)))
  globalThis.pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs')
  const { getDocument } = await import('pdfjs-dist/build/pdf.mjs')
  const task = getDocument({data:new Uint8Array(bytes),isEvalSupported:false,useWorkerFetch:false,
    useSystemFonts:false,disableFontFace:true, enableXfa:false, maxImageSize:16000000, verbosity:0})
  try {
    const pdf = await task.promise
    output.pageCount = pdf.numPages
    const pages = plan.pages ?? Array.from({length:Math.min(100,pdf.numPages)},(_,i)=>i+1)
    if (pages.some(n => n > pdf.numPages)) return reject('页码超出 PDF 范围。')
    if (!plan.pages && pdf.numPages > pages.length) output.notices.push('PDF 仅检查前 100 页，其余未读。')
    let left = 144000
    for (const page of pages) {
      if (left <= 0) { output.notices.push('达到文字上限，后续未读。'); break }
      const source = await pdf.getPage(page)
      const layer = await source.getTextContent()
      const text = layer.items.map(i => (i.str ?? '') + (i.hasEOL ? '\n' : '')).join('').trim()
      if (text) output.parts.push({text:text.slice(0,left),page})
      else output.notices.push('第 ' + page + ' 页未取得文字层。')
      left -= text.length
      if (left < 0) output.notices.push('第 ' + page + ' 页文字已截断。')
      source.cleanup()
    }
    output.allPageText = !plan.pages && left >= 0 && output.parts.length === pdf.numPages
    if (plan.visual !== 'none' && meta.render) {
      output.renderSafe = true
      output.renderPages = pages.slice(0,maxImages)
    }
    if (pages.length > output.renderPages.length) output.notices.push(plan.visual === 'none'
      ? '仅处理文字层，本轮未请求图像。' : '第 ' + pageList(pages.slice(output.renderPages.length)) + ' 页未核对图像。')
    return output
  } finally { await task.destroy() }
}

async function read({meta,bytes}) {
  const plan = planReading(meta)
  if (plan.blocked) return reject(plan.blocked)
  const ext = extname(meta.name).toLowerCase()
  let scope = selection(meta.question, ext)
  if (scope.error) return reject(scope.error)
  // Task grants come only from the desktop host. Plan each user instruction
  // separately so model text cannot broaden a selection by adding more pages.
  if (meta.authorizedQuestions !== undefined) {
    const deny = () => reject('任务文档超出本轮授权范围，请重新确认文件、页码和传输范围。')
    if (!plan.allowTransfer || !Array.isArray(meta.authorizedQuestions) || !meta.authorizedQuestions.length) return deny()
    for (const question of meta.authorizedQuestions) {
      if (typeof question !== 'string' || !question.trim()) return deny()
      const grant = planReading({question,mode:'auto',multiFile:meta.multiFile})
      const limited = selection(question,ext)
      if (grant.blocked || !grant.allowTransfer || limited.error) return deny()
      if (grant.pages && plan.pages?.some(page=>!grant.pages.includes(page))) return deny()
      plan.pages ??= grant.pages
      if (grant.visual === 'none') plan.visual = 'none'
      if (Object.keys(limited).length) {
        if (Object.keys(scope).length && JSON.stringify(scope)!==JSON.stringify(limited)) return deny()
        scope = limited
      }
    }
  }
  if (plan.pages && !['.pptx','.docx','.pdf'].includes(ext)) return reject('当前格式不支持分页，请指定行号或单元格。')
  const taskFull = meta.full && meta.authorizedQuestions !== undefined
  const incomplete = () => reject('无法确认已取得每份任务附件的全部可见正文。请检查授权、缺页和文字上限，或缩小范围后分批读取。')
  // A full review never broadens a user grant. Prove coverage before clipping,
  // ranking or sending any text. Unknown formats and gaps fail closed.
  if (taskFull && (plan.pages || Object.keys(scope).length || meta.mode !== 'text' || meta.render)) return incomplete()
  let complete = false
  const out = {parts:[],notices:[],images:[],allowTransfer:plan.allowTransfer, renderPages:[],renderSafe:false}
  const comparison = meta.multiFile && meta.tablePair && plan.allowTransfer && ['.csv','.xlsx'].includes(ext)
    ? tableComparison(meta.question, meta.priorTotals ?? undefined) : undefined
  const maxImages = plan.allowTransfer && plan.visual !== 'none' ? Math.min(12,meta.maxImages) : 0
  let left = 10*MiB
  const options = {check, documentMode:meta.mode, selection:scope, maxImages,
    async capture(data,mime,page) {
      if (out.images.length >= maxImages || data.length > left) return false
      out.images.push({mime,base64:data.toString('base64'),page:page || undefined})
      left -= data.length
      return true
    }}
  if (['.pptx','.docx','.xlsx'].includes(ext)) await preflight(bytes)
  if (ext === '.pptx') {
    const initial = await readPresentation(bytes,{check,selection:scope})
    const wanted = plan.pages
    const visible = initial.pages.filter(p => !wanted || wanted.includes(p.page))
    if (wanted && visible.length !== wanted.length) return reject('指定页不在可见范围内。')
    out.pageCount = initial.pages.length
    out.notices.push('可见 ' + out.pageCount + ' 页，跳过 ' + initial.hidden + ' 页隐藏页及讲者备注。')
    complete = !initial.skipped && initial.pages.every(p => p.status === 'read')
    if (initial.skipped) out.notices.push('第 200 页以后未检查。')
    const selected = visualPages(plan,visible,meta.full)
    out.notices.push(...coverage(visible.map(p => p.page),wanted,selected))
    const render = meta.render && selected.length && maxImages && !initial.skipped &&
      await prepareOfficeRender(bytes,'pptx')
    if (render && !('error' in render)) {
      out.renderSafe = true
      out.renderPages = selected.slice(0,maxImages)
    }
    if (render && 'error' in render) {
      out.notices.push(render.error === 'unsafe_link' ? '文件含外链，已跳过整页渲染。'
        : '文件含隐藏或不安全的对象，未通过整页渲染预检。')
    } else if (!meta.render && selected.length && maxImages) {
      out.notices.push('本机未安装通过验证的隔离渲染器，可提供定稿 PDF。')
    } else if (out.renderPages.length) {
      out.notices.push('按本次隔离环境的字体渲染，缺失字体可能被替代。')
    }
    const structure = maxImages && !out.renderSafe && selected.length
      ? await readPresentation(bytes,{...options,targetPages:selected}) : initial
    out.parts = structure.units.filter(u => !wanted || wanted.includes(u.location.page))
      .map(u => ({page:u.location.page,text:u.text}))
    const missed = selected.filter(page => !out.renderPages.includes(page))
    if (missed.length) out.notices.push('未核对整页版式的页码为 ' + pageList(missed) + '。')
    const gaps = structure.pages.filter(p => missed.includes(p.page) && ['partial','failed'].includes(p.status))
    if (gaps.length) out.notices.push('第 ' + pageList(gaps.map(p=>p.page)) + ' 页有未取得的图像或图表。')
  } else if (ext === '.docx') {
    const pagination = plan.pages || plan.visual === 'page'
    const render = pagination && meta.render && (maxImages || plan.pages) && !scope.block && !scope.rows &&
      await prepareOfficeRender(bytes,'docx')
    const reason = render && 'error' in render ? ({
      word_font:'Word 字体未验证。', word_visibility:'Word 包含无法确认可见性的文字。',
      word_layout:'Word 含无法保真分页的对象或样式。', unsafe_link:'Word 含外链。'
    }[render.error] ?? 'Word 未通过安全预检。') : ''
    if (render && !('error' in render) && render.bytes.length <= left) {
      out.renderSafe = true
      out.renderBytes = render.bytes.toString('base64')
      out.renderText = render.text
      out.renderTextOnly = !maxImages
      out.renderPrefix = !plan.pages
      const limit = maxImages || 12
      const pages = plan.pages ?? Array.from({length:limit},(_,i) => i+1)
      out.renderPages = pages.slice(0,limit)
      if (pages.length > limit) out.notices.push('第 ' + pageList(pages.slice(limit)) + ' 页超出本轮限额，未读。')
      out.notices.push('按本次 Writer 字体和纸张条件重新分页，可能与原文档不同。')
      if (!maxImages) out.notices.push('仅取指定页文字，不核对版式。')
    } else if (plan.pages) return reject(reason + 'Word 分页不可用，未扩读全文，请提供定稿 PDF。')
    if (!plan.pages) {
      const source = taskFull ? await fullWordBody(bytes) : bytes
      if (!source) return incomplete()
      const body = await readWordBody(source,{...options,maxImages:out.renderSafe ? 0 : maxImages})
      complete = taskFull && body.parts.length > 0
      out.parts = body.parts
      out.notices.push(...body.notices)
      if (pagination && !out.renderSafe) out.notices.push(reason + '未核对 Word 整页版式，请提供定稿 PDF。')
    }
  } else if (ext === '.xlsx') {
    Object.assign(out,await readWorkbook(bytes, check, meta.question, scope, comparison))
    complete = taskFull && await workbookComplete(bytes, out.parts)
  } else if (ext === '.pdf') {
    const result = await pdfText(bytes,plan,out,meta,maxImages)
    if (result !== out) return result
    complete = out.allPageText === true
    delete out.allPageText
  } else if (meta.authorizedQuestions && ['.jpg','.jpeg','.png','.webp','.gif'].includes(ext)) {
    if (!maxImages || !await options.capture(bytes, ext==='.jpg' ? 'image/jpeg' : 'image/'+ext.slice(1))) {
      out.notices.push('截图未交给模型，无法确认图片内容。')
    }
  } else if (['.csv','.txt','.md'].includes(ext)) {
    if (ext === '.csv' && bytes.length > 512*1024) return reject('CSV 超过 512 KiB，请拆分。')
    const text = decode(bytes)
    if (text.includes('\0')) invalid()
    Object.assign(out,ext === '.csv' ? await readCsv(text,meta.question,scope,comparison) : readLines(text,scope))
    complete = taskFull && (ext === '.csv' ? await csvComplete(text) : text.split(/\r\n?|\n/, 24001).length <= 24000)
  } else return reject('不支持该格式。')
  if (!plan.allowTransfer) out.notices.push('仅限本机处理，禁止外发。')
  if (taskFull) {
    if (!complete || !out.parts.length || out.parts.some(part=>!part.text.trim()) ||
        out.parts.reduce((total,p)=>total+p.text.length,0)>24000) return incomplete()
    return {...out, fullTextComplete:true}
  }
  const visible = out.parts.filter(p=>p.text.trim())
  const ranges = meta.authorizedQuestions ? await taskRanges(visible,ext,bytes,scope) : visible
  const bounded = await boundDocument(ranges,out.notices,{check,question:meta.question,full:meta.full,budget:meta.full ? 144000 : 24000})
  return {...out,...bounded,...(comparison && {totals:comparison.totals})}
}

const input = await frames().catch(() => process.exit(2))
// Keep library diagnostics off the protocol stream.
console.log = console.warn = console.info = () => {}
const result = await read(input).catch(() => reject('无法安全读取文档，请检查文件格式、密码和内容上限。'))
let json = Buffer.from(JSON.stringify(result))
if (json.length > 16*MiB) json = Buffer.from(JSON.stringify(reject('文档读取结果过大，请缩小范围。')))
const header = Buffer.alloc(4)
header.writeUInt32BE(json.length)
process.stdout.write(header)
process.stdout.write(json)
