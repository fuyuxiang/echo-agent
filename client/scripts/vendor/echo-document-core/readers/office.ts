import { posix } from 'node:path'
import { Readable } from 'node:stream'
import { DOMParser } from '@xmldom/xmldom'
import JSZip from 'jszip'
import { CHAT_OFFICE_LIMIT } from '../limits.js'

export interface PageRead {
  (page: number, stage: string, read: () => Promise<string>): Promise<string>
  record(pages: { page: number; status: 'read' | 'partial' | 'failed' | 'blank' }[]): void
}
export type VisualOptions = ReadOptions & { describe: NonNullable<ReadOptions['describe']>; signal: AbortSignal }

export interface ReadOptions {
  pageRead?: PageRead
  targetPages?: number[]
  check: () => void
  documentMode?: 'auto' | 'text' | 'layout'
  wordPageRender?: boolean
  selection?: import('../locations.js').Selection
  maxImages?: number
  capture?: (data: Buffer, mime: string, page: number, form: 'embeddedImage' | 'pageImage') => Promise<boolean>
  describe?: (data: Buffer, mime: string, page?: number, form?: 'embeddedImage' | 'pageImage') => Promise<string>
}

export function elements(root: Element, name: string): Element[] {
  return Array.from(root.getElementsByTagNameNS('*', name))
}

export function children(root: Element): Element[] {
  return Array.from(root.childNodes).filter((n): n is Element => n.nodeType === 1)
}

export function attr(node: Element, name: string) {
  return Array.from(node.attributes).find(a => a.localName === name && a.prefix)?.value ?? ''
}

// 仅允许随包提供的内部关系。即使文件含外链，也不按它取数。
export async function openOffice(data: Buffer) {
  const zip = await JSZip.loadAsync(data)
  let remaining: number = CHAT_OFFICE_LIMIT.bytes
  async function read(path: string, limit: number) {
    const part = zip.file(path)
    if (!part || remaining <= 0) return
    const buffers: Buffer[] = []
    for await (const bytes of new Readable().wrap(part.nodeStream('nodebuffer'))) {
      remaining -= bytes.length
      limit -= bytes.length
      if (remaining < 0 || limit < 0) return
      buffers.push(bytes)
    }
    return Buffer.concat(buffers)
  }

  async function xml(path: string) {
    const bytes = await read(path, 3 * 1024 * 1024)
    if (!bytes) return
    const content = bytes.toString('utf8')
    if (/<!DOCTYPE|<!ENTITY/i.test(content)) return
    let invalid = false
    const dom = new DOMParser({ errorHandler() { invalid = true } }).parseFromString(content, 'application/xml')
    if (!invalid) return dom.documentElement
  }

  async function relations(path: string) {
    const dir = posix.dirname(path)
    const root = await xml(`${dir}/_rels/${posix.basename(path)}.rels`)
    const links = new Map<string, string>()
    for (const rel of root ? elements(root, 'Relationship') : []) {
      const target = rel.getAttribute('Target')
      if (!target || /[:\\?#]/.test(target) || /^external$/i.test(rel.getAttribute('TargetMode') ?? '')) continue
      const key = rel.getAttribute('Type')?.split('/').pop() + ':' + rel.getAttribute('Id')
      links.set(key, posix.resolve('/', dir, target).slice(1))
    }
    return links
  }

  // 只处理正文实际引用的位图。裁剪后的原图可能包含用户未展示的信息。
  async function image(blip: Element, links: Map<string, string>, options: ReadOptions, page = 0, index = 0) {
    const path = links.get('image:' + attr(blip, 'embed'))
    if ((!options.describe && !options.capture) || !path || !/^(ppt|word)\/media\/[^/]+$/i.test(path)) return
    const parent = blip.parentNode as Element
    if (elements(parent, 'srcRect').some(rect => Array.from(rect.attributes).some(a => Number(a.value) !== 0))) return
    const bytes = await read(path, 5 * 1024 * 1024)
    if (!bytes) return
    const mime = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? 'image/png'
      : bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) ? 'image/jpeg'
      : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp'
      : null
    if (!mime) return
    options.check()
    const position = path.startsWith('word/') ? 0 : page
    if (await options.capture?.(bytes, mime, position, 'embeddedImage')) {
      options.check()
      return null // Captured bytes are not a description and must not enter pageRead.
    }
    if (!options.describe) return
    const describe = () => (options.documentMode ? options.describe!(bytes, mime, position, 'embeddedImage')
      : options.describe!(bytes, mime)).catch(() => '')
    const result = await (options.pageRead ? options.pageRead(page, 'image-' + index, describe) : describe())
    options.check()
    return result.trim()
  }

  // 与上传扫描一致，空目录不代表嵌入对象，目录内的文件仍逐个检查。
  return { xml, relations, image, names: Object.keys(zip.files).filter(name => !zip.files[name].dir) }
}
