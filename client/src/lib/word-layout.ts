import type { CSSProperties } from "react";
import type { DocumentNode } from "./document-model";

export interface WordParagraphFormat {
  font?: string;
  fontSize?: number;
  color?: string;
  lineSpacing?: number;
  lineHeightPt?: number;
  spaceBefore?: number;
  spaceAfter?: number;
  firstLineIndent?: number;
  firstLineChars?: number;
  align?: "left" | "center" | "right" | "justify";
  bold?: boolean;
}

export interface WordPageFormat {
  width?: number;
  height?: number;
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
}

export interface WordLayout {
  page?: WordPageFormat;
  title?: WordParagraphFormat;
  body?: WordParagraphFormat;
}

export const WORD_STYLES = { title: "EchoWordTitle", body: "EchoWordBody", heading: "EchoWordHeading" } as const;
const GENERAL_PAGE: Required<WordPageFormat> = { width: 11906 / 20, height: 16838 / 20, top: 72, right: 72, bottom: 72, left: 72 };
const BODY: WordParagraphFormat = { font: "SimSun", fontSize: 12, lineSpacing: 1.5, spaceAfter: 6 };
const TITLE: WordParagraphFormat = { font: "SimHei", fontSize: 18, color: "22252B", bold: true, align: "center", lineSpacing: 1.4, spaceAfter: 12 };
const HEADINGS: WordParagraphFormat[] = [16, 14, 12].map(fontSize => ({
  font: "SimHei", fontSize, color: "22252B", bold: true, lineSpacing: 1.4, spaceBefore: 12, spaceAfter: 6,
}));

const paragraphNumbers = {
  fontSize: [6, 96], lineSpacing: [0.5, 4], lineHeightPt: [5, 240],
  spaceBefore: [0, 180], spaceAfter: [0, 180], firstLineIndent: [-180, 180], firstLineChars: [0, 12],
} as const;
const pageNumbers = { width: [100, 1584], height: [100, 1584], top: [0, 216], right: [0, 216], bottom: [0, 216], left: [0, 216] } as const;
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const hasFields = (value: object) => Object.keys(value).length > 0;

function boundedNumbers<T extends string>(
  source: Record<string, unknown>, bounds: Record<T, readonly [number, number]>,
): Partial<Record<T, number>> {
  const result: Partial<Record<T, number>> = {};
  for (const key of Object.keys(bounds) as T[]) {
    const value = source[key];
    if (typeof value === "number" && value >= bounds[key][0] && value <= bounds[key][1]) result[key] = value;
  }
  return result;
}

export function normalizeWordParagraph(value: unknown): WordParagraphFormat {
  const source = record(value);
  const result: WordParagraphFormat = boundedNumbers(source, paragraphNumbers);
  if (typeof source.font === "string" && /^[\p{L}\p{N} ._()+-]{1,64}$/u.test(source.font)) result.font = source.font;
  if (typeof source.color === "string" && /^[0-9a-f]{6}$/i.test(source.color)) result.color = source.color;
  if (source.align === "left" || source.align === "center" || source.align === "right" || source.align === "justify") result.align = source.align;
  if (typeof source.bold === "boolean") result.bold = source.bold;
  return result;
}

export function normalizeWordText(value: unknown) {
  const { font, fontSize, color } = normalizeWordParagraph(value);
  return { ...(font ? { font } : {}), ...(fontSize ? { fontSize } : {}), ...(color ? { color } : {}) };
}

export function normalizeWordLayout(value: unknown): WordLayout {
  const source = record(value);
  const page = boundedNumbers(record(source.page), pageNumbers);
  const merged = { ...GENERAL_PAGE, ...page };
  const validPaper = merged.width - merged.left - merged.right >= 48 && merged.height - merged.top - merged.bottom >= 48;
  const title = normalizeWordParagraph(source.title);
  const body = normalizeWordParagraph(source.body);
  return {
    ...(validPaper && hasFields(page) ? { page } : {}),
    ...(hasFields(title) ? { title } : {}),
    ...(hasFields(body) ? { body } : {}),
  };
}

export function resolvedWordLayout(document: DocumentNode | undefined) {
  const layout = normalizeWordLayout(document?.attrs?.wordLayout);
  return {
    page: { ...GENERAL_PAGE, ...layout.page },
    title: mergeWordParagraph(TITLE, layout.title),
    body: mergeWordParagraph(BODY, layout.body),
  };
}

export function mergeWordParagraph(base: WordParagraphFormat, override?: WordParagraphFormat): WordParagraphFormat {
  if (!override) return base;
  const merged = { ...base, ...override };
  if (override.lineSpacing !== undefined && override.lineHeightPt === undefined) delete merged.lineHeightPt;
  if (override.firstLineIndent !== undefined && override.firstLineChars === undefined) delete merged.firstLineChars;
  return merged;
}

export function wordParagraphFormat(node: DocumentNode, rootIndex: number | null, layout: ReturnType<typeof resolvedWordLayout>) {
  const level = Number(node.attrs?.level) || 1;
  const role = node.type === "heading" ? (rootIndex === 0 && level === 1 ? "title" : "heading") : "body";
  const base = role === "heading" ? HEADINGS[level - 1] : layout[role];
  const override = normalizeWordParagraph(node.attrs?.wordFormat);
  if (rootIndex === null && role === "body") {
    const { firstLineIndent: _indent, firstLineChars: _chars, ...nested } = base;
    return { role, format: mergeWordParagraph(nested, override) };
  }
  return { role, format: mergeWordParagraph(base, override) };
}

const fontFamily = (font: string) => {
  const serif = /^(simsun|宋体|songti sc|nsimsun)$/i.test(font);
  return `"${font}", ${serif ? '"宋体", "Songti SC", "Noto Serif CJK SC", serif' : '"黑体", "Heiti SC", "Noto Sans CJK SC", sans-serif'}`;
};

export function wordParagraphCss(format: WordParagraphFormat): CSSProperties {
  return {
    fontFamily: format.font ? fontFamily(format.font) : undefined,
    fontSize: format.fontSize === undefined ? undefined : `${format.fontSize}pt`,
    fontWeight: format.bold === undefined ? undefined : format.bold ? 700 : 400,
    color: format.color ? `#${format.color}` : undefined,
    lineHeight: format.lineHeightPt === undefined ? format.lineSpacing : `${format.lineHeightPt}pt`,
    marginTop: format.spaceBefore === undefined ? undefined : `${format.spaceBefore}pt`,
    marginBottom: format.spaceAfter === undefined ? undefined : `${format.spaceAfter}pt`,
    textIndent: format.firstLineChars === undefined
      ? (format.firstLineIndent === undefined ? undefined : `${format.firstLineIndent}pt`)
      : `${format.firstLineChars}em`,
    textAlign: format.align,
  };
}

export function wordFormatHtmlStyle(format: WordParagraphFormat) {
  return Object.entries(wordParagraphCss(format)).flatMap(([name, value]) =>
    value === undefined ? [] : [`${name.replace(/[A-Z]/g, char => "-" + char.toLowerCase())}:${value}`],
  ).join(";");
}

export function wordPageAttributes(document: DocumentNode | undefined) {
  const { page, title, body } = resolvedWordLayout(document);
  const css = (group: string, format: WordParagraphFormat) => Object.entries(wordParagraphCss(format))
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => [`--word-${group}-${key.replace(/[A-Z]/g, char => "-" + char.toLowerCase())}`, value]);
  return {
    "data-word-layout": "",
    style: {
      "--word-paper-width": `${page.width}pt`,
      "--word-paper-height": `${page.height}pt`,
      "--word-paper-padding": `${page.top}pt ${page.right}pt ${page.bottom}pt ${page.left}pt`,
      ...Object.fromEntries([...css("body", body), ...css("title", title), ...HEADINGS.flatMap((format, index) => css(`heading-${index + 1}`, format))]),
    } as CSSProperties,
  };
}
