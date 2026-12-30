import { pageList } from './scope.js'

export function coverage(available: number[], selected: number[] | undefined, visual: number[]) {
  const pages = selected ?? available
  const missing = pages.filter(page => !available.includes(page))
  return [
    missing.length ? '指定的第 ' + pageList(missing) + ' 页不在可读范围内。' : '',
    !visual.length ? '本轮未请求图像识别。' : ''
  ].filter(Boolean)
}
