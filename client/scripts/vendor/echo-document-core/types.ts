export type Mode = 'auto' | 'text' | 'layout'
export type Need = 'none' | 'ocr' | 'image' | 'page'
export interface Request {
  question: string
  mode?: Mode
  full?: boolean
  pages?: number[]
  multiFile?: boolean
}
export interface ReadingPlan {
  pages?: number[]
  visual: Need
  allowTransfer: boolean
  blocked?: string
}
export type Page = { page: number; status: string; visual?: boolean }
