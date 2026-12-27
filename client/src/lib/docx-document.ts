import type { ZipReader } from './doc-preview';
import { normalizeDocument, type DocumentNode } from './document-model';
import { mergeWordParagraph, normalizeWordParagraph, normalizeWordText, WORD_STYLES, type WordParagraphFormat } from './word-layout';

export interface ImportedDocument { document: DocumentNode; limitations: string[] }
/** Read structure rather than flattening table cells into unrelated paragraphs. */
export function importDocxDocument(zip: ZipReader): ImportedDocument | null {
  const source = zip.readText('word/document.xml');
  if (!source) return null;
  const xml = new DOMParser().parseFromString(source, 'application/xml');
  if (xml.getElementsByTagName('parsererror').length) throw new Error('Word 文档 XML 无法读取');
  const NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const elements = (node: Element, name?: string) => Array.from(node.children).filter(child => !name || child.localName === name);
  const descendant = (node: Element, name: string) => node.getElementsByTagNameNS(NS, name)[0] ?? Array.from(node.getElementsByTagName('*')).find(child => child.localName === name);
  const first = (node: Element | undefined, tag: string) => node && elements(node, tag)[0];
  const attr = (node: Element | undefined, name: string) => node?.getAttributeNS(NS, name) ?? node?.getAttribute(`w:${name}`) ?? undefined;
  const val = (node?: Element) => attr(node, 'val') ?? '';
  const scaled = (node: Element | undefined, name: string, unit = 20) => {
    const value = attr(node, name);
    return value === undefined ? undefined : Number(value) / unit;
  };
  const textFormat = (properties?: Element) => {
    const fonts = first(properties, 'rFonts');
    return normalizeWordText({
      font: attr(fonts, 'eastAsia') ?? attr(fonts, 'hAnsi') ?? attr(fonts, 'ascii'),
      fontSize: scaled(first(properties, 'sz'), 'val', 2),
      color: val(first(properties, 'color')),
    });
  };
  const paragraphFormat = (paragraph?: Element, run = first(paragraph, 'rPr')) => {
    const indent = first(paragraph, 'ind');
    const spacing = first(paragraph, 'spacing');
    const bold = first(run, 'b');
    const align = val(first(paragraph, 'jc'));
    const hanging = scaled(indent, 'hanging');
    const lineRule = attr(spacing, 'lineRule');
    return normalizeWordParagraph({
      ...textFormat(run),
      bold: bold ? !['0', 'false', 'off'].includes(val(bold)) : undefined,
      align: align === 'both' ? 'justify' : align,
      firstLineIndent: hanging === undefined ? scaled(indent, 'firstLine') : -hanging,
      firstLineChars: scaled(indent, 'firstLineChars', 100),
      lineSpacing: !lineRule || lineRule === 'auto' ? scaled(spacing, 'line', 240) : undefined,
      lineHeightPt: lineRule === 'exact' ? scaled(spacing, 'line') : undefined,
      spaceBefore: scaled(spacing, 'before'),
      spaceAfter: scaled(spacing, 'after'),
    });
  };
  const stylesXml = zip.readText('word/styles.xml');
  const styles = stylesXml ? new DOMParser().parseFromString(stylesXml, 'application/xml').documentElement : undefined;
  const stylesById = new Map(styles ? elements(styles, 'style').map(style => [attr(style, 'styleId'), style]) : []);
  const styleCache = new Map<string, WordParagraphFormat>();
  function styleFormat(id: string, visited = new Set<string>()): WordParagraphFormat {
    const cached = styleCache.get(id);
    if (cached) return cached;
    const style = stylesById.get(id);
    if (!style || visited.has(id) || visited.size >= 32) return {};
    visited.add(id);
    const inherited = styleFormat(val(first(style, 'basedOn')), visited);
    const format = mergeWordParagraph(inherited, paragraphFormat(first(style, 'pPr'), first(style, 'rPr')));
    styleCache.set(id, format);
    return format;
  }
  const defaults = first(styles, 'docDefaults');
  const defaultStyle = [...stylesById].find(([, style]) => attr(style, 'type') === 'paragraph' && ['1', 'true'].includes(attr(style, 'default') ?? ''));
  const defaultFormat = mergeWordParagraph(
    paragraphFormat(first(first(defaults, 'pPrDefault'), 'pPr'), first(first(defaults, 'rPrDefault'), 'rPr')),
    styleFormat(defaultStyle?.[0] ?? 'Normal'),
  );
  const limitations = new Set<string>();
  for (const [tag, label] of [['drawing','图片'],['pict','图片'],['object','嵌入对象'],['vMerge','跨行合并单元格'],['ins','修订标记'],['del','修订标记'],['fldChar','动态域'],['footnoteReference','脚注'],['endnoteReference','尾注']] as const) if (descendant(xml.documentElement, tag)) limitations.add(label);
  if (zip.listEntries().some(path => /^word\/(header|footer)\d*\.xml$/.test(path))) limitations.add('页眉页脚');
  for (const [tag, label] of [['numPr','原生编号列表'],['hyperlink','超链接'],['fldSimple','动态域'],['altChunk','外部嵌入内容']] as const) if (descendant(xml.documentElement,tag)) limitations.add(label);
  if (Array.from(xml.getElementsByTagName('*')).some(node => ['oMath','oMathPara'].includes(node.localName))) limitations.add('公式');
  if (xml.getElementsByTagNameNS(NS, 'sectPr').length > 1) limitations.add('多节页面设置');
  function inline(node: Element, inherited: DocumentNode['marks'] = []): DocumentNode[] {
    if (node.localName === 't') return node.textContent ? [{type:'text', text:node.textContent, ...(inherited?.length ? {marks:inherited} : {})}] : [];
    if (node.localName === 'br' || node.localName === 'cr') return [{type:'hardBreak'}];
    if (node.localName === 'tab') return [{type:'text', text:'\t'}];
    let marks = inherited;
    if (node.localName === 'r') {
      const properties = elements(node,'rPr')[0];
      const found = properties ? elements(properties).flatMap(property => {
        const type = ({b:'bold',i:'italic',u:'underline',strike:'strike'} as Record<string,string>)[property.localName];
        return type && !['0','false','none'].includes(val(property)) ? [{type}] : [];
      }) : [];
      const custom = normalizeWordText({ ...styleFormat(val(first(properties, 'rStyle'))), ...textFormat(properties) });
      marks = [...(inherited ?? []), ...found, ...(Object.keys(custom).length ? [{type:'wordTextStyle', attrs:custom}] : [])];
    }
    return elements(node).filter(child => !['rPr','pPr','del'].includes(child.localName)).flatMap(child => inline(child,marks));
  }
  function blocks(parent: Element): DocumentNode[] {
    return elements(parent).flatMap(node => {
      if (node.localName === 'p') {
        const properties = first(node, 'pPr');
        const style = val(first(properties, 'pStyle'));
        const heading = /(?:heading|标题)\s*([1-3])/i.exec(style) ?? /(?:heading|标题)\s*([1-3])/i.exec(val(first(stylesById.get(style), 'name')));
        const level = style === WORD_STYLES.title || style.toLowerCase() === 'title' ? 1 : heading ? Number(heading[1]) : undefined;
        const inherited = mergeWordParagraph({ align: 'left', ...defaultFormat }, styleFormat(style));
        const wordFormat = mergeWordParagraph(inherited, paragraphFormat(properties));
        const content = inline(node);
        return [{type:level ? 'heading':'paragraph', attrs:{...(level ? { level } : {}), textAlign:wordFormat.align, wordFormat}, content}];
      }
      if (node.localName === 'tbl') {
        const rows = elements(node,'tr').map(row => ({type:'tableRow',content:elements(row,'tc').map(cell => ({type:'tableCell',attrs:{colspan:Number(val(descendant(cell,'gridSpan'))) || 1,rowspan:1},content:blocks(cell)}))}));
        if (rows.length) return [{type:'table',content:rows}];
      }
      if (node.localName === 'sdt') { const child=elements(node,'sdtContent')[0]; return child?blocks(child):[]; }
      return [];
    });
  }
  const body = descendant(xml.documentElement,'body');
  if (!body) return null;
  const section = first(body, 'sectPr');
  const page = first(section, 'pgSz'), margins = first(section, 'pgMar');
  const wordLayout = { body: defaultFormat, page: {
    width: scaled(page, 'w'), height: scaled(page, 'h'), top: scaled(margins, 'top'),
    right: scaled(margins, 'right'), bottom: scaled(margins, 'bottom'), left: scaled(margins, 'left'),
  } };
  return {document:normalizeDocument({type:'doc',attrs:{wordLayout},content:blocks(body)}),limitations:[...limitations]};
}
