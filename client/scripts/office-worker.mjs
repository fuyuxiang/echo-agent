import { readFile, writeFile } from "node:fs/promises";
import { marked } from "marked";
import ExcelJS from "exceljs";
import pptxgen from "pptxgenjs";
import { PDFDocument, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { createStructuredWorkbook, createStructuredPresentation } from "./office-structured.mjs";
import { renderDocument, documentBlocks } from "./office-document.mjs";
import { markdownToDocument, normalizeDocument } from "../src/lib/document-model.ts";

const [outputPath, fontPath] = process.argv.slice(2);
if (!outputPath || !fontPath) throw new Error("Missing output or font path");

let input = "";
for await (const chunk of process.stdin) input += chunk;
const request = JSON.parse(input);
const { title, markdown = "", format } = request;
if (typeof title !== "string" || typeof markdown !== "string") throw new Error("Invalid document request");
if (!["docx", "pdf", "xlsx", "pptx"].includes(format)) throw new Error("Unsupported document format");

// Protect mathematical source before Markdown consumes HTML-looking terms or
// backslash escapes. These tokens preserve text; Office does not render TeX.
marked.use({ extensions: [
  {
    name: "math_source", level: "block",
    start(source) { return source.search(/^ {0,3}(?:\${2,}|\\\[)[ \t]*(?:\r?\n|$)/m); },
    tokenizer(source) {
      const opening = /^ {0,3}(\${2,}|\\\[)[ \t]*\r?\n/.exec(source);
      if (!opening) return;
      const remainder = source.slice(opening[0].length);
      const delimiter = opening[1] === "\\[" ? "\\]" : opening[1];
      for (const closing of remainder.matchAll(/^ {0,3}(\${2,}|\\\])[ \t]*(?:\r?\n|$)/gm)) {
        if (closing[1] !== delimiter) continue;
        const raw = source.slice(0, opening[0].length + closing.index + closing[0].length);
        return { type: "math_source", raw, text: raw };
      }
    },
  },
  {
    name: "math_source", level: "inline",
    start(source) {
      const positions = [source.indexOf("$"), source.search(/\\(?:\(|\[)/)].filter((index) => index >= 0);
      return positions.length ? Math.min(...positions) : -1;
    },
    tokenizer(source) {
      const bracket = /^\\(?:\(|\[)/.exec(source)?.[0];
      if (bracket) {
        const closing = source.indexOf(bracket === "\\(" ? "\\)" : "\\]", bracket.length);
        if (closing < 0) return;
        const raw = source.slice(0, closing + 2);
        return { type: "math_source", raw, text: raw };
      }
      const opening = /^\$+/.exec(source)?.[0];
      if (!opening) return;
      for (let index = opening.length; index < source.length; index++) {
        if (source[index] !== "$") continue;
        const closing = /^\$+/.exec(source.slice(index))[0];
        let backslashes = 0;
        for (let previous = index - 1; previous >= 0 && source[previous] === "\\"; previous--) backslashes++;
        if (closing === opening && backslashes % 2 === 0
            && source.slice(opening.length, index).trim()) {
          const raw = source.slice(0, index + closing.length);
          return { type: "math_source", raw, text: raw };
        }
        index += closing.length - 1;
      }
    },
  },
] });
const tokens = marked.lexer(markdown, { ...marked.defaults, gfm: true });

function plain(value) {
  if (Array.isArray(value)) return value.map(plain).join("");
  if (!value || typeof value !== "object") return String(value ?? "");
  if (value.type === "math_source") return value.raw;
  if (value.type === "br") return "\n";
  if (value.type === "image") return value.text || "[图片]";
  if (value.type === "link") return plain(value.tokens ?? value.text);
  // Only HTML tokens contain markup. Comparisons and inline code can contain
  // angle brackets as ordinary text, and must survive all Office formats.
  if (value.type === "html") return String(value.text ?? "").replace(/<[^>]+>/g, "");
  return value.tokens ? plain(value.tokens) : String(value.text ?? "");
}

function blocks(items = tokens, depth = 0, listGutters = []) {
  const out = [];
  for (const token of items) {
    if (token.type === "space") continue;
    if (token.type === "heading") out.push({ type: "heading", level: token.depth, text: plain(token.tokens) });
    else if (token.type === "math_source") out.push({ type: "paragraph", text: plain(token) });
    else if (token.type === "paragraph" || token.type === "text") out.push({ type: "paragraph", text: plain(token.tokens ?? token.text) });
    else if (token.type === "code") out.push({ type: "code", text: token.text });
    else if (token.type === "blockquote") out.push(...blocks(token.tokens, depth, listGutters).map((block) => ({ ...block, quote: true })));
    else if (token.type === "list") {
      const start = Number(token.start || 1);
      const gutter = token.ordered ? `${start + token.items.length - 1}.` : "•";
      const itemGutters = [...listGutters, gutter];
      token.items.forEach((item, index) => {
        const itemTokens = item.tokens ?? [{ type: "text", text: item.text }];
        let first = true;
        const marker = token.ordered ? `${start + index}.` : "•";
        // Preserve source order when a nested list sits between paragraphs.
        // List tokens have no text property and must be traversed recursively.
        for (const part of itemTokens) {
          if (part.type === "space") continue;
          if (part.type === "text" || part.type === "paragraph") {
            out.push({
              type: "list", text: plain(part.tokens ?? part.text), depth,
              listGutters: itemGutters,
              prefix: first ? marker : "",
            });
            first = false;
          } else {
            const nested = blocks([part], depth + 1, itemGutters);
            if (format === "pdf" && first && nested.length) {
              if (nested[0].listGutters === itemGutters) nested[0].prefix = marker;
              else out.push({ type: "list", text: "", depth, listGutters: itemGutters, prefix: marker });
              first = false;
            }
            out.push(...nested);
          }
        }
      });
    } else if (token.type === "table") out.push({
      type: "table",
      rows: [token.header, ...token.rows].map((row) => row.map((cell) => plain(cell.tokens ?? cell.text))),
    });
    else if (token.type === "hr") out.push({ type: "paragraph", text: "────────────────────" });
  }
  return listGutters.length ? out.map(block => block.listGutters ? block : { ...block, listGutters }) : out;
}

const editableDocument = request.document ? normalizeDocument(request.document) : format === 'docx' ? markdownToDocument(markdown) : null;
const content = request.document ? documentBlocks(editableDocument) : blocks();

async function copyPdfPages(sources) {
  const output = await PDFDocument.create();
  const maxPages = 1000;
  let expected = 0;
  for (const [index, source] of sources.entries()) {
    let document;
    try {
      document = await PDFDocument.load(await readFile(source.path), { updateMetadata: false });
    } catch (error) {
      throw new Error(`无法打开第 ${index + 1} 份来源 PDF。请检查文件格式和加密状态。`, { cause: error });
    }
    const count = document.getPageCount();
    const ranges = source.pages ?? [[1, count]];
    const indices = [];
    for (const [first, last] of ranges) {
      if (first < 1 || last < first || last > count) {
        throw new Error(`第 ${index + 1} 份 PDF 有 ${count} 页，页码范围 ${first}–${last} 无效。`);
      }
      expected += last - first + 1;
      if (expected > maxPages) throw new Error(`单个 PDF 成果最多包含 ${maxPages} 页。`);
      for (let page = first; page <= last; page++) indices.push(page - 1);
    }
    for (const page of await output.copyPages(document, indices)) output.addPage(page);
  }
  output.setTitle(title);
  const bytes = await output.save();
  const check = await PDFDocument.load(bytes, { updateMetadata: false });
  if (!expected || check.getPageCount() !== expected) throw new Error("生成的 PDF 页数与所选页码不一致。");
  await writeFile(outputPath, bytes);
}

async function createPdf() {
  const document = await PDFDocument.create();
  document.registerFontkit(fontkit);
  // fontkit's CFF subsetting can produce malformed glyph streams for this
  // OpenType CJK font. Full embedding keeps Chinese text renderable offline.
  // Full-font ToUnicode maps cover cmap glyphs, not fontkit's localized
  // alternates. Keep those direct glyphs so copying currency digits and
  // punctuation yields the original Unicode text as well as readable pixels.
  const font = await document.embedFont(await readFile(fontPath), { features: { locl: false } });
  document.setTitle(title);
  document.setCreator("EchoAgent");
  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const left = 56;
  const right = pageWidth - 56;
  let page = document.addPage([pageWidth, pageHeight]);
  let y = pageHeight - 62;
  const ink = rgb(0.13, 0.17, 0.22);
  const muted = rgb(0.36, 0.42, 0.48);
  const wrap = (value, size, maxWidth) => {
    const lines = [];
    for (const source of String(value).split("\n")) {
      let line = "";
      for (const character of source) {
        if (line && font.widthOfTextAtSize(line + character, size) > maxWidth) {
          lines.push(line);
          line = character;
        } else line += character;
      }
      lines.push(line);
    }
    return lines;
  };
  const nextPage = () => {
    page = document.addPage([pageWidth, pageHeight]);
    y = pageHeight - 62;
  };
  const markerSize = 10.5;
  const digitWidth = Math.max(...Array.from("0123456789", digit => font.widthOfTextAtSize(digit, markerSize)));
  const bulletWidth = font.widthOfTextAtSize("• ", markerSize);
  const numberSuffixWidth = font.widthOfTextAtSize(". ", markerSize);
  const gutterWidth = label => label === "•" ? bulletWidth : digitWidth * (label.length - 1) + numberSuffixWidth;
  const drawMarker = (marker, x, y, color) => {
    if (marker) page.drawText(marker, { x, y, size: markerSize, font, color });
  };
  const draw = (value, size = 10.5, bodyLeft = left, color = ink, after = 8, marker, markerLeft) => {
    const lineHeight = size * 1.62;
    for (const [index, line] of wrap(value, size, right - bodyLeft).entries()) {
      if (y < 64 + lineHeight) nextPage();
      if (index === 0) drawMarker(marker, markerLeft, y, color);
      if (line) page.drawText(line, { x: bodyLeft, y, size, font, color });
      y -= lineHeight;
    }
    y -= after;
  };
  const drawTable = (rows, bodyLeft, marker, markerLeft, color) => {
    const span = cell => typeof cell === 'object' && cell !== null ? cell.colspan ?? 1 : 1;
    const columns = Math.max(1, ...rows.map(row => row.reduce((width, cell) => width + span(cell), 0)));
    const tableWidth = right - bodyLeft;
    const columnWidth = tableWidth / columns;
    const cellPadding = Math.min(8, columnWidth / 6);
    const cellFontSize = Math.min(9, columnWidth * 0.65);
    const lineHeight = 13.5;
    for (const [rowIndex, row] of rows.entries()) {
      let column=0;
      const cells = row.map(cell => {
        const width=span(cell), start=column;column+=width;
        const text=typeof cell==='object' && cell!==null ? cell.text : cell;
        return { start, lines: wrap(text ?? '', cellFontSize, columnWidth * width - 2 * cellPadding) };
      });
      const maxLines = Math.max(1, ...cells.map(cell => cell.lines.length));
      let offset = 0;
      while (offset < maxLines) {
        const available = Math.floor((y - 66 - 16) / lineHeight);
        if (available < 1) nextPage();
        const linesThisPage = Math.min(maxLines - offset, Math.max(1, Math.floor((y - 66 - 16) / lineHeight)));
        const height = linesThisPage * lineHeight + 16;
        const top = y + 5;
        if (rowIndex === 0 && offset === 0) drawMarker(marker, markerLeft, top - 14, color);
        if (rowIndex === 0) {
          page.drawRectangle({ x: bodyLeft, y: top - height, width: tableWidth, height,
            color: rgb(0.90, 0.94, 0.97) });
        }
        page.drawLine({ start: { x: bodyLeft, y: top }, end: { x: right, y: top },
          thickness: 0.6, color: rgb(0.75, 0.80, 0.84) });
        page.drawLine({ start: { x: bodyLeft, y: top - height }, end: { x: right, y: top - height },
          thickness: 0.6, color: rgb(0.75, 0.80, 0.84) });
        for (const boundary of new Set([0,...cells.map(cell=>cell.start),column,columns])) {
          const x = bodyLeft + boundary * columnWidth;
          page.drawLine({ start: { x, y: top }, end: { x, y: top - height },
            thickness: 0.6, color: rgb(0.75, 0.80, 0.84) });
        }
        cells.forEach(({lines,start}) => {
          lines.slice(offset, offset + linesThisPage).forEach((line, index) => {
            if (line) page.drawText(line, { x: bodyLeft + start * columnWidth + cellPadding,
              y: top - 14 - index * lineHeight, size: cellFontSize, font, color });
          });
        });
        y = top - height - 5;
        offset += linesThisPage;
        if (offset < maxLines) nextPage();
      }
    }
    y -= 12;
  };
  if (!content.some((block) => block.type === "heading" && block.level === 1 && !block.indentLevel && !block.quote && !block.listGutters?.length)) draw(title, 20, left, ink, 20);
  for (const block of content) {
    const gutters = block.listGutters ?? [];
    const indentLevel = block.indentLevel ?? gutters.length + (block.quote ? 1 : 0);
    const inset = indentLevel * 14 + gutters.reduce((width, label) => width + gutterWidth(label), 0);
    const bodyLeft = Math.min(left + inset, right - 120);
    const markerLeft = bodyLeft - (gutters.length ? gutterWidth(gutters.at(-1)) : 0);
    const color = block.quote ? muted : ink;
    if (block.type === "table") {
      drawTable(block.rows, bodyLeft, block.prefix, markerLeft, color);
    } else if (block.type === "heading") {
      y -= block.level === 1 ? 9 : 5;
      draw(block.text, block.level === 1 ? 19 : block.level === 2 ? 14 : 12, bodyLeft, color, 12, block.prefix, markerLeft);
    } else draw(block.text, block.type === "code" ? 9 : 10.5, bodyLeft, color, 8, block.prefix, markerLeft);
  }
  const pages = document.getPages();
  pages.forEach((item, index) => item.drawText(`${index + 1} / ${pages.length}`, {
    x: pageWidth - 82, y: 31, font, size: 8, color: muted,
  }));
  await writeFile(outputPath, await document.save());
}

async function createXlsx() {
  const book = new ExcelJS.Workbook();
  book.creator = "EchoAgent";
  const cellText = (value) => {
    const text = String(value);
    if (text.length > 32767) throw new Error("Excel 单元格最多支持 32,767 个字符，请缩短该单元格内容或导出为其他格式。");
    return text;
  };
  const cellValue = (value) => {
    const text = cellText(value);
    const trimmed = text.trim();
    // Keep IDs with leading zeroes and long identifiers as text. Safe ordinary
    // numbers become numeric cells so users can sum/filter them in Excel.
    if (/^-?(?:0|[1-9]\d{0,14}|[1-9]\d{0,2}(?:,\d{3})+)(?:\.\d+)?$/.test(trimmed)) {
      const decimal = trimmed.replace(/,/g, "");
      const significantDigits = decimal.replace(/[.-]/g, "").replace(/^0+|0+$/g, "");
      const number = Number(decimal);
      if (significantDigits.length === 0) return 0;
      if (significantDigits.length <= 15 && Math.abs(number) >= 2.2250738585072014e-308 && Math.abs(number) < 1e15) return number;
    }
    return text;
  };
  let section = title;
  const tables = [];
  for (const block of content) {
    if (block.type === "heading" && block.level <= 2) section = block.text;
    if (block.type === "table") tables.push({ rows: block.rows, section });
  }
  if (tables.length === 0) {
    const sheet = book.addWorksheet("内容");
    sheet.addRow([title]);
    for (const block of content) sheet.addRow([cellText(block.text ?? "")]);
    sheet.getColumn(1).width = 72;
  } else {
    tables.forEach((table, index) => {
      const label = (table.section || "表格").replace(/[\\/\[\]:*?]/g, "-").trim().replace(/^'+/, "").slice(0, 24) || "表格";
      const sheet = book.addWorksheet(`${label}-${index + 1}`);
      if (table.rows[0].length > 16384) throw new Error("Excel 工作表最多支持 16,384 列，请拆分表格。");
      sheet.addRow(table.rows[0].map(cellText));
      for (const row of table.rows.slice(1)) sheet.addRow(row.map(cellValue));
      sheet.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
      sheet.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF22577A" } };
      sheet.columns.forEach((column) => { column.width = 22; });
      sheet.views = [{ state: "frozen", ySplit: 1 }];
      sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: table.rows[0]?.length || 1 } };
    });
  }
  await book.xlsx.writeFile(outputPath);
}

async function createPptx() {
  const deck = new pptxgen();
  deck.layout = "LAYOUT_WIDE";
  deck.author = "EchoAgent";
  deck.subject = title;
  deck.title = title;
  deck.lang = "zh-CN";
  deck.theme = { headFontFace: "Microsoft YaHei", bodyFontFace: "Microsoft YaHei", lang: "zh-CN" };
  const cover = deck.addSlide();
  cover.background = { color: "F7FAFC" };
  cover.addText(title, { x: 0.8, y: 2.4, w: 11.6, h: 1.6, fit: "shrink", fontSize: 32, bold: true, color: "16324F" });
  let sectionTitle = "";
  let sectionNeedsSlide = false;
  let lines = [];
  const addSectionSlide = () => {
    const slide = deck.addSlide();
    slide.background = { color: "FFFFFF" };
    slide.addShape(deck.ShapeType.rect, { x: 0, y: 0, w: 0.18, h: 7.5, line: { color: "2F7C92" }, fill: { color: "2F7C92" } });
    slide.addText(sectionTitle || title, { x: 0.65, y: 0.45, w: 12, h: 0.85, fit: "shrink", fontSize: 25, bold: true, color: "16324F" });
    sectionNeedsSlide = false;
    return slide;
  };
  const flush = () => {
    if (!lines.length && !sectionNeedsSlide) return;
    const slide = addSectionSlide();
    if (lines.length) {
      slide.addText(lines.join("\n"), { x: 0.72, y: 1.45, w: 11.9, h: 5.35, fit: "shrink", fontSize: 18, color: "263746", valign: "top", margin: 0.08 });
    }
    lines = [];
  };
  const visualLines = (source, maxUnits = 78) => {
    const wrapped = [];
    let part = "";
    let units = 0;
    for (const character of source) {
      const width = /[\u2E80-\u9FFF\uAC00-\uD7AF]/u.test(character) ? 2 : 1;
      if (part && units + width > maxUnits) {
        wrapped.push(part);
        part = "";
        units = 0;
      }
      part += character;
      units += width;
    }
    wrapped.push(part);
    return wrapped;
  };
  const appendText = (text) => {
    for (const line of text.split("\n")) {
      for (const visualLine of visualLines(line)) {
        if (lines.length >= 8) flush();
        lines.push(visualLine);
      }
    }
  };
  const addTableSlides = (rows) => {
    if (lines.length) flush();
    const width = 11.9;
    const maxHeight = 5.35;
    // Repeat the first column in each group so wide tables keep their row labels.
    for (let start = 1; start < Math.max(2, rows[0].length); start += 7) {
      const columns = rows.map(row => [row[0], ...row.slice(start, start + 7)]);
      const capacity = Math.floor((width / columns[0].length - 0.14) * 72 / 8);
      const heights = columns.map(row => Math.max(...row.map(cell => cell.split("\n")
        .reduce((total, line) => total + visualLines(line, capacity).length, 0))) * 0.26 + 0.14);
      const [headerHeight, ...rowHeights] = heights;
      if (headerHeight > maxHeight || rowHeights.some(height => headerHeight + height > maxHeight)) {
        // A single oversized row has to continue across slides to stay visible.
        for (const row of columns) appendText(row.join("  |  "));
        flush();
        continue;
      }
      const table = columns.map((row, index) => row.map(text => ({
        text,
        ...(index === 0 ? { options: { bold: true, color: "FFFFFF", fill: { color: "22577A" } } } : {}),
      })));
      let pageRows = [table[0]];
      let pageHeights = [headerHeight];
      let height = headerHeight;
      const drawTable = () => addSectionSlide().addTable(pageRows, {
        x: 0.72, y: 1.45, w: width, h: height, rowH: pageHeights, fontSize: 14, color: "263746", margin: 0.07,
        border: { type: "solid", pt: 0.5, color: "D9E2EC" }, autoPage: false,
      });
      for (const [index, rowHeight] of rowHeights.entries()) {
        if (height + rowHeight > maxHeight) {
          drawTable();
          pageRows = [table[0]];
          pageHeights = [headerHeight];
          height = headerHeight;
        }
        pageRows.push(table[index + 1]);
        pageHeights.push(rowHeight);
        height += rowHeight;
      }
      drawTable();
    }
  };
  for (const block of content) {
    if (block.type === "heading" && block.level <= 2) {
      flush();
      sectionTitle = block.text;
      sectionNeedsSlide = sectionTitle !== title;
      continue;
    }
    if (block.type === "table") {
      addTableSlides(block.rows);
      continue;
    }
    appendText(`${"  ".repeat(block.depth ?? 0)}${block.prefix ? `${block.prefix} ` : ""}${block.text ?? ""}`);
  }
  flush();
  await deck.writeFile({ fileName: outputPath });
}

try {
  if (format === "xlsx" && request.workbook) await createStructuredWorkbook(request.workbook, outputPath);
  else if (format === "pptx" && request.slides) await createStructuredPresentation(title, request.slides, outputPath);
  else if (format === "docx") {
    if (!request.document && !editableDocument.content.some(node => node.type === "heading" && node.attrs?.level === 1)) editableDocument.content.unshift({type:"heading", attrs:{level:1}, content:[{type:"text",text:title}]});
    await renderDocument(editableDocument, title, outputPath);
  }
  else if (format === "pdf" && request.pdfPages) await copyPdfPages(request.pdfPages);
  else if (format === "pdf") await createPdf();
  else if (format === "xlsx") await createXlsx();
  else await createPptx();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
