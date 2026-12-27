import { Document, Paragraph, TextRun, Table, TableRow, TableCell, Packer, WidthType, AlignmentType, ExternalHyperlink, UnderlineType, LineRuleType, PageOrientation } from 'docx';
import { writeFile } from 'node:fs/promises';
import { normalizeDocument, documentText } from '../src/lib/document-model.ts';
import { resolvedWordLayout, wordParagraphFormat, WORD_STYLES } from '../src/lib/word-layout.ts';

const twips = points => points === undefined ? undefined : Math.round(points * 20);
const halfPoints = points => points === undefined ? undefined : Math.round(points * 2);
const alignment = { left: AlignmentType.LEFT, center: AlignmentType.CENTER, right: AlignmentType.RIGHT, justify: AlignmentType.JUSTIFIED };

export async function renderDocument(model, title, output) {
  const document = normalizeDocument(model);
  const layout = resolvedWordLayout(document);
  const bodyRun = { font: layout.body.font, size: halfPoints(layout.body.fontSize), color: layout.body.color };
  function runs(node, extra = {}) {
    if (node.type === 'hardBreak') return [new TextRun({ break: 1 })];
    if (node.type !== 'text') return (node.content ?? []).flatMap(child => runs(child, extra));
    const marks = node.marks ?? [];
    const custom = marks.find(mark => mark.type === 'wordTextStyle')?.attrs;
    const options = { ...extra, bold: marks.some(m => m.type === 'bold') || extra.bold,
      italics: marks.some(m => m.type === 'italic'), strike: marks.some(m => m.type === 'strike'),
      underline: marks.some(m => m.type === 'underline') ? { type: UnderlineType.SINGLE } : undefined,
      font: marks.some(m => m.type === 'code') ? 'Consolas' : custom?.font ?? extra.font,
      color: custom?.color ?? extra.color,
      size: custom?.fontSize === undefined ? extra.size : halfPoints(custom.fontSize) };
    const children = node.text.split('\n').map((text, index) => new TextRun({ ...options, text, ...(index ? { break: 1 } : {}) }));
    const link = marks.find(m => m.type === 'link');
    return link ? [new ExternalHyperlink({ link: link.attrs.href, children })] : children;
  }
  function blocks(nodes, depth = 0, prefix = '', topLevel = true) {
    return nodes.flatMap((node, index) => {
      if (node.type === 'table') return [new Table({ width: { size: 100, type: WidthType.PERCENTAGE },
        rows: node.content.map(row => new TableRow({ cantSplit: true, tableHeader: row.content.every(cell => cell.type === 'tableHeader'),
          children: row.content.map(cell => new TableCell({ columnSpan: cell.attrs?.colspan ?? 1,
            children: blocks(cell.content.map(child => cell.type === 'tableHeader' ? { ...child, content: (child.content ?? []).map(inline => inline.type === 'text' ? { ...inline, marks: [...(inline.marks ?? []), { type: 'bold' }] } : inline) } : child), 0, '', false) })) })) })];
      if (node.type === 'bulletList' || node.type === 'orderedList') return node.content.flatMap((item, itemIndex) => blocks(item.content, depth + 1, node.type === 'bulletList' ? '• ' : `${Number(node.attrs?.start ?? 1) + itemIndex}. `, false));
      if (node.type === 'blockquote') return blocks(node.content, depth + 1, '', false);
      if (node.type === 'horizontalRule') return [new Paragraph({ text: '────────────────────' })];
      const { role, format } = wordParagraphFormat(node, topLevel ? index : null, layout);
      const level = Number(node.attrs?.level ?? 1);
      const style = role === 'heading' ? WORD_STYLES.heading + level : WORD_STYLES[role];
      const run = { font: format.font, size: halfPoints(format.fontSize), bold: format.bold, color: format.color };
      const firstLine = format.firstLineChars === undefined ? format.firstLineIndent : format.firstLineChars * (format.fontSize ?? 12);
      return [new Paragraph({
        style, keepNext: node.type === 'heading', widowControl: true,
        children: [...(prefix && index === 0 ? [new TextRun({ ...run, text: prefix })] : []), ...runs(node, run)],
        indent: depth || firstLine !== undefined ? {
          left: depth ? depth * 420 : undefined,
          firstLine: firstLine !== undefined && firstLine >= 0 ? twips(firstLine) : undefined,
          hanging: firstLine !== undefined && firstLine < 0 ? twips(-firstLine) : undefined,
          firstLineChars: format.firstLineChars === undefined ? undefined : Math.round(format.firstLineChars * 100),
        } : undefined,
        alignment: alignment[node.attrs?.textAlign ?? format.align],
        spacing: { before: twips(format.spaceBefore), after: twips(format.spaceAfter),
          line: format.lineHeightPt === undefined ? (format.lineSpacing === undefined ? undefined : Math.round(format.lineSpacing * 240)) : twips(format.lineHeightPt),
          lineRule: format.lineHeightPt === undefined ? LineRuleType.AUTO : LineRuleType.EXACT },
      })];
    });
  }
  const { width, height, top, right, bottom, left } = layout.page;
  const size = width > height
    ? { width: twips(height), height: twips(width), orientation: PageOrientation.LANDSCAPE }
    : { width: twips(width), height: twips(height) };
  const outputDocument = new Document({ creator: 'EchoAgent', title,
    styles: {
      default: { document: { run: bodyRun } },
      paragraphStyles: [
        { id: WORD_STYLES.title, name: 'Document Title', basedOn: 'Heading1', next: WORD_STYLES.body, quickFormat: true },
        { id: WORD_STYLES.body, name: 'Document Body', basedOn: 'Normal', quickFormat: true },
        ...[1, 2, 3].map(level => ({ id: WORD_STYLES.heading + level, name: 'Document Heading ' + level, basedOn: 'Heading' + level, next: WORD_STYLES.body, quickFormat: true })),
      ],
    },
    sections: [{ properties: { page: {
      size,
      margin: { top: twips(top), right: twips(right), bottom: twips(bottom), left: twips(left) },
    } }, children: blocks(document.content) }] });
  await writeFile(output, await Packer.toBuffer(outputDocument));
  try {
    await writeFile(output + '.document.json', JSON.stringify(document));
  } catch (error) {
    // The desktop independently verifies the Word file and checks the sidecar.
    // Keep the completed Word file usable if the optional write fails.
    process.stderr.write(`Unable to save editable source: ${error.message}\n`);
  }
}

export function documentBlocks(document) {
  const output = [];
  function visit(nodes, indentLevel = 0, quote = false, listGutters = [], marker) {
    for (const [index, node] of nodes.entries()) {
      const prefix = index === 0 ? marker : undefined;
      const layout = { indentLevel, quote, listGutters, prefix };
      if (node.type === 'table') {
        output.push({ ...layout, type: 'table', rows: node.content.map(row => row.content.map(cell => ({
          text: documentText(cell), colspan: Number(cell.attrs?.colspan ?? 1),
        }))) });
      } else if (node.type === 'bulletList' || node.type === 'orderedList') {
        if (prefix) output.push({ ...layout, type: 'paragraph', text: '' });
        const ordered = node.type === 'orderedList';
        const start = Number(node.attrs?.start ?? 1);
        const gutter = ordered ? `${start + node.content.length - 1}.` : '•';
        const nestedGutters = [...listGutters, gutter];
        node.content.forEach((item, itemIndex) => {
          visit(item.content, indentLevel + 1, quote, nestedGutters, ordered ? `${start + itemIndex}.` : '•');
        });
      } else if (node.type === 'blockquote') visit(node.content, indentLevel + 1, true, listGutters, prefix);
      else output.push({
        ...layout,
        type: node.type === 'heading' ? 'heading' : node.type === 'codeBlock' ? 'code' : 'paragraph',
        text: node.type === 'horizontalRule' ? '────────────────────' : documentText(node),
        level: node.attrs?.level,
      });
    }
  }
  visit(normalizeDocument(document).content);
  return output;
}
