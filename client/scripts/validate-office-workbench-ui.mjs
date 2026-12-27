import assert from 'node:assert/strict';
import { mkdtempSync, copyFileSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, WidthType, Header, Footer, PageNumber, ImageRun } from 'docx';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import PptxGenJS from 'pptxgenjs';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { createUiReviewServer, reviewChromium, reviewOutput } from './ui-review-runtime.mjs';
import { stageDocumentRuntime } from './stage-document-runtime.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { assertNativeReviewSessionUnlocked } from './lib/native-review-window.mjs';
const output = reviewOutput(mkdtempSync(join(tmpdir(), 'echo-office-workbench-')));
const directory = mkdtempSync(join(tmpdir(), 'echo-office-fixtures-'));
stageDocumentRuntime();
const spring = process.env.OFFICE_REVIEW_SOURCE_DIR;
const deck = new PptxGenJS(); deck.layout = 'LAYOUT_WIDE';
const flower = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="280"><rect width="400" height="280" rx="20" fill="#E7F2E8"/><path d="M204 245 Q175 155 220 70" fill="none" stroke="#427658" stroke-width="8"/><ellipse cx="173" cy="178" rx="38" ry="17" fill="#8EC69B" transform="rotate(35 173 178)"/><ellipse cx="233" cy="141" rx="36" ry="17" fill="#9BD2A7" transform="rotate(-25 233 141)"/><g fill="#E5A3B3"><circle cx="220" cy="57" r="24"/><circle cx="244" cy="77" r="24"/><circle cx="234" cy="106" r="24"/><circle cx="204" cy="106" r="24"/><circle cx="196" cy="77" r="24"/></g><circle cx="220" cy="83" r="14" fill="#E7CA7F"/></svg>';
let slide = deck.addSlide(); slide.background = { color: 'FAFBF7' }; slide.addText('春天 · 万物生长', { x: .7, y: 1.1, w: 6.3, h: .8, fontSize: 34, bold: true, color: '2F6B57', fontFace: 'PingFang SC' }); slide.addText('保留真实的版式、颜色、图像与文字位置', { x: .7, y: 2.25, w: 6.4, h: .8, fontSize: 18, color: '657766', fontFace: 'PingFang SC' }); slide.addImage({ data: `data:image/svg+xml;base64,${Buffer.from(flower).toString('base64')}`, x: 7.6, y: 1.1, w: 4.6, h: 3.22 }); slide.addShape(deck.ShapeType.rect, { x: .7, y: 3.6, w: 1.2, h: .06, line: { color: '94BFA0' }, fill: { color: '94BFA0' } });
slide = deck.addSlide(); slide.addText('春日计划', { x: .7, y: .5, w: 10, h: .6, fontSize: 28, color: '2F6B57' }); slide.addTable([['月份','主题','安排'],['三月','新芽','观察与记录'],['四月','花开','踏青与阅读']], { x: .7, y: 1.6, w: 11, h: 2.2, border: { type: 'solid', color: 'B7CABB', pt: 1 }, fontSize: 18, fontFace: 'PingFang SC', color: '284E38', fill: 'F3F8F0' });
await deck.writeFile({ fileName: join(directory, '图文演示.pptx') });
if (spring && existsSync(join(spring, '春天.pptx'))) copyFileSync(join(spring, '春天.pptx'), join(directory, '春天.pptx')); else copyFileSync(join(directory, '图文演示.pptx'), join(directory, '春天.pptx'));
const cell = (text, fill, bold = false) => new TableCell({ shading: fill ? { fill } : undefined, children: [new Paragraph({ children: [new TextRun({ text, bold, color: bold ? 'FFFFFF' : '294B3B' })] })] });
const word = new Document({ styles: { default: { document: { run: { font: 'PingFang SC', size: 22, color: '333B36' }, paragraph: { spacing: { after: 180 } } } } }, sections: [
  { properties: {}, headers: { default: new Header({ children: [new Paragraph({ children: [new TextRun({ text: '春日工作手册', color: '65816B', size: 18 })] })] }) }, footers: { default: new Footer({ children: [new Paragraph({ children: [new TextRun({ children: ['第 ', PageNumber.CURRENT, ' 页'] })], alignment: 'center' })] }) }, children: [new Paragraph({ children: [new TextRun({ text: '春日计划', bold: true, color: '2F6B57', size: 42 })], spacing: { before: 180, after: 320 } }), new Paragraph('春天的意义，在于重新开始。通过阅读、观察与记录，发现日常生活里的变化。'), new Paragraph({ children: [new TextRun({ text: '本周安排', bold: true, size: 28, color: '427658' })] }), new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: [new TableRow({ children: [cell('时间','427658',true),cell('内容','427658',true),cell('完成标准','427658',true)] }), new TableRow({ children: [cell('星期一','EDF5ED'),cell('观察树木的新芽','EDF5ED'),cell('完成一页记录','EDF5ED')] }), new TableRow({ children: [cell('星期三'),cell('阅读与摘抄'),cell('整理三条感想')] }), new TableRow({ children: [cell('星期五','EDF5ED'),cell('复盘与分享','EDF5ED'),cell('记录新的发现','EDF5ED')] })] }), new Paragraph({ children: [new ImageRun({ type: 'png', data: readFileSync(resolve('src-tauri/icons/128x128.png')), transformation: { width: 20, height: 20 } })] })] },
  { properties: {}, children: [new Paragraph({ children: [new TextRun({ text: '阅读与记录', bold: true, color: '2F6B57', size: 36 })] }), new Paragraph('第二页用于验证真正的 Word 分页，保留原始字体、颜色、表格和页眉页脚。'), new Paragraph({ children: [new TextRun({ text: '让每一次观察都有迹可循。', italics: true, color: '657766' })] })] }
] });
writeFileSync(join(directory, '春日计划.docx'), await Packer.toBuffer(word));
const longWord=new Document({sections:[{children:[...Array.from({length:75},(_,i)=>new Paragraph({children:[new TextRun({text:`观察记录 ${i+1}。`+'逐日阅读与观察，保留完整段落并按原始纸张高度分页。'.repeat(3),size:24})],spacing:{after:200}})),new Paragraph('长文结束标记')]}]});
writeFileSync(join(directory,'分页长文.docx'),await Packer.toBuffer(longWord));
const wideWord = new Document({ sections: [{ children: [
  new Paragraph('超宽图表'),
  new Table({ rows: [new TableRow({ children: [new TableCell({ children: [
    new Paragraph({ children: [new ImageRun({ type: 'png', data: readFileSync(resolve('src-tauri/icons/128x128.png')), transformation: { width: 1180, height: 160 } })] }),
  ] })] })] }),
] }] });
writeFileSync(join(directory, '超宽图表.docx'), await Packer.toBuffer(wideWord));
const mixedPdf = await PDFDocument.create();
const mixedFont = await mixedPdf.embedFont(StandardFonts.Helvetica);
for (const size of [[595, 842], [842, 595], [612, 792]]) {
  const p = mixedPdf.addPage(size);
  p.drawText(`Mixed page ${size.join(' x ')}`, { x: 60, y: size[1] - 80, font: mixedFont, size: 24 });
  // A solid mark makes the blank-canvas check independent of font rasterization.
  p.drawRectangle({ x: 60, y: size[1] - 105, width: 220, height: 12, color: rgb(.18, .42, .32) });
}
writeFileSync(join(directory, '混合纸张.pdf'), await mixedPdf.save());
// At 2x these pages straddle the 16 Mi-pixel limit by one PDF point.
const longPdf = await PDFDocument.create();
for (const height of [6765, 6766]) {
  longPdf.addPage([620, height]).drawText('PDF canvas limit', { x: 60, y: height - 80 });
}
writeFileSync(join(directory, 'long.pdf'), await longPdf.save());
const book = new ExcelJS.Workbook();
const sheet = book.addWorksheet('经营数据'); sheet.columns = [{width:20},{width:19},{width:19},{width:19},{width:19},{width:22}];
sheet.mergeCells('A1:F1'); sheet.getCell('A1').value = '2026 春季经营数据'; sheet.getCell('A1').font = { name: 'PingFang SC', size: 18, bold: true, color: { argb: 'FFFFFFFF' } }; sheet.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF356C53' } }; sheet.getRow(1).height = 40;
sheet.getRow(2).values = ['月份','收入','成本','利润','利润率','日期']; sheet.getRow(2).height = 29;
for (const c of sheet.getRow(2).values.keys()) if (c) { const x=sheet.getRow(2).getCell(c); x.fill = {type:'pattern',pattern:'solid',fgColor:{argb:'FFE4F0E6'}};x.font={bold:true,name:'PingFang SC',size:11,color:{argb:'FF315F46'}}; }
for (const [i, income, cost] of [[3,120500.5,72000],[4,146800,84600],[5,158400,87120]]) { sheet.getRow(i).values = [`${i}月`,income,cost,{formula:`B${i}-C${i}`,result:income-cost},{formula:`D${i}/B${i}`,result:(income-cost)/income},new Date(`2026-${String(i).padStart(2,'0')}-01T00:00:00Z`)]; sheet.getRow(i).height = 27; for (const col of ['B','C','D']) sheet.getCell(`${col}${i}`).numFmt = '¥#,##0.00'; sheet.getCell(`E${i}`).numFmt = '0.0%'; sheet.getCell(`F${i}`).numFmt = 'yyyy-mm-dd'; }
sheet.getCell('A5000').value = '远行号也可导航';
sheet.getRow(6).height = 60; sheet.getCell('B6').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFCC00' } };
sheet.getCell('B6').border = { bottom: { style: 'thin', color: { argb: 'FF112233' } } };
const second = book.addWorksheet('阅读说明'); second.getColumn(1).width=64;second.getCell('A1').value='保留合并单元格、列宽、日期、金额与公式缓存值。';second.getCell('A1').font={size:12,color:{argb:'FF356C53'}};
await book.xlsx.writeFile(join(directory, '经营数据.xlsx'));
const unsafe = await JSZip.loadAsync(readFileSync(join(directory, '经营数据.xlsx')));
const unsafeXml = await unsafe.file('xl/worksheets/sheet1.xml').async('string');
unsafe.file('xl/worksheets/sheet1.xml', unsafeXml.replace('</mergeCells>', '<mergeCell ref="A100:XFD1048576"/></mergeCells>'));
writeFileSync(join(directory, '超大合并.xlsx'), await unsafe.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
if (spring && existsSync(join(spring, '春天.pdf'))) copyFileSync(join(spring, '春天.pdf'), join(directory, '春天.pdf')); else { const pdf=await PDFDocument.create(); const font=await pdf.embedFont(StandardFonts.Helvetica);for(let i=1;i<=2;i++){const p=pdf.addPage([595,842]);p.drawText(`Spring PDF preview - page ${i}`,{x:60,y:750,size:24,font,color:rgb(.18,.42,.32)});}writeFileSync(join(directory,'春天.pdf'),await pdf.save()); }
const names=['春天.pptx','春日计划.docx','经营数据.xlsx','春天.pdf','图文演示.pptx','分页长文.docx','混合纸张.pdf','超大合并.xlsx','超宽图表.docx','long.pdf'];
const routes=Object.fromEntries(names.map(name=>[`/__office-fixture/${encodeURIComponent(name)}`,join(directory,name)]));
const server=await createUiReviewServer(0,{fixture:'/scripts/fixtures/office-workbench-review.tsx',fixtureRoutes:routes});
const base=`http://127.0.0.1:${server.httpServer.address().port}/__ui-review`;

async function checkFractionalPdf(page) {
  await page.goto(`${base}?file=${encodeURIComponent('混合纸张.pdf')}`);
  await page.addStyleTag({ content: `
    .office-workbench__viewport { flex: none; width: 419.25px; height: 573px; }
    .office-workbench__viewport::-webkit-scrollbar { width: 17px; height: 17px; }
  ` });
  const viewport = page.locator('.office-workbench__viewport');
  await viewport.locator('.office-page[data-page-rendered=true]').waitFor();
  assert.equal(await page.evaluate(() => devicePixelRatio), 1.5);
  const seen = new Map();
  // Cross both the vertical-overflow threshold and the subpixel scrollbar
  // rounding boundary, then approach the same widths from the other side.
  for (const width of [419.25, 420.625, 430, 460.45, 460.55, 460.45, 430, 420.625, 419.25]) {
    const sample = await viewport.evaluate(async (node, width) => {
      node.style.width = `${width}px`;
      const paper = node.querySelector('.office-page');
      const widths = new Set();
      for (let frame = 0; frame < 14; frame++) {
        await new Promise(requestAnimationFrame);
        if (frame >= 6) widths.add(paper.getBoundingClientRect().width);
      }
      // scrollWidth and clientWidth can round to the same integer even
      // when Chromium has allocated a horizontal bar for one device pixel.
      node.scrollLeft = 100;
      const maxLeft = node.scrollLeft;
      node.scrollLeft = 0;
      return {
        widths: [...widths], maxLeft, height: node.clientHeight,
        gutter: node.getBoundingClientRect().width - node.clientWidth,
        scrollable: node.scrollHeight > node.clientHeight,
      };
    }, width);
    const detail = `at ${width}px: ${JSON.stringify(sample)}`;
    assert.equal(sample.widths.length, 1, `auto-fit width oscillates ${detail}`);
    assert.equal(sample.maxLeft, 0, `unexpected horizontal scroll ${detail}`);
    assert.equal(sample.height, 573, `horizontal scrollbar consumed height ${detail}`);
    assert(Math.abs(sample.gutter - (width > 420 ? 17 : 0)) < 1, `unexpected reserved space ${detail}`);
    assert.equal(sample.scrollable, width > 460, `unexpected vertical overflow ${detail}`);
    if (seen.has(width)) assert.deepEqual(sample, seen.get(width), `resize direction changed layout ${detail}`);
    seen.set(width, sample);
  }
  const fitted = Array.from(seen.values(), sample => sample.widths[0]);
  assert.deepEqual(fitted, [...fitted].sort((a, b) => a - b), 'reserving a scrollbar must not shrink the page as the viewport widens');
  // A 612 pt Letter page fitted to 450 CSS px must use exactly 675 pixels.
  await viewport.evaluate(node => { node.style.width = '498px'; node.style.height = '900px'; });
  await page.getByRole('spinbutton', { name: '跳转到页码' }).fill('3');
  const letter = viewport.locator('.office-page[data-page-index="2"][data-page-rendered=true] canvas');
  assert.deepEqual(await letter.evaluate(c => [c.width, c.height]), [675, 874]);
  await page.getByRole('slider', { name: '文档缩放' }).fill('150');
  assert.deepEqual(await letter.evaluate(c => [c.width, c.height]), [1377, 1782]);
  assert(await viewport.evaluate(node => {
    node.scrollLeft = node.scrollWidth;
    node.scrollTop = node.scrollHeight;
    return node.scrollLeft > 0 && node.scrollTop > 0;
  }), 'manual zoom must still allow panning in both directions');
  await page.getByRole('button', { name: '适合宽度' }).click();
  assert.deepEqual(await letter.evaluate(c => [c.width, c.height]), [675, 874]);
}

async function checkPdfCanvasLimit(page) {
  await page.goto(`${base}?file=long.pdf`);
  const stage = page.locator('.office-workbench__stage');
  const painted = stage.locator('.office-page[data-page-rendered=true] canvas');
  await stage.locator('[data-page-rendered=true], [role=alert]').first().waitFor();
  assert.equal(await stage.getByRole('alert').count(), 0, 'a 1240 × 13530 canvas is inside the pixel budget');
  assert.deepEqual(await painted.evaluate(c => [c.width, c.height]), [1240, 13530]);
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  const alert = stage.getByRole('alert');
  assert.match(await alert.innerText(), /页面尺寸过大/);
  // The alert container can span thousands of pixels. Check the text itself.
  assert(await alert.evaluate(node => {
    const view = node.closest('.office-workbench__viewport').getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(node);
    const text = range.getBoundingClientRect();
    return text.height > 0 && text.top >= view.top && text.bottom <= view.bottom;
  }), 'the oversize message must be readable without scrolling');
  await page.getByRole('slider', { name: '文档缩放' }).fill('95');
  assert.deepEqual(await painted.evaluate(c => [c.width, c.height]), [1178, 12856]);
}

let browser;
let page;
try {
  browser = await (await reviewChromium()).launch({
    headless: true, executablePath: process.env.CHROME_BIN,
    // Emulating deviceScaleFactor alone leaves native scrollbar widths unscaled.
    args: ['--force-device-scale-factor=1.5', '--window-size=1200,1100'],
    ignoreDefaultArgs: ['--hide-scrollbars'],
  });
  const errors = [];
  const openPage = async options => {
    const tab = await browser.newPage(options);
    tab.setDefaultTimeout(30000);
    tab.on('pageerror', error => errors.push(error.message));
    return tab;
  };
  page = await openPage({ viewport: { width: 1120, height: 850 } });
  await page.goto(`${base}?presentation-edit=1&file=${encodeURIComponent('图文演示.pptx')}`);
  await page.waitForFunction(() => document.querySelector('.office-workbench__stage iframe')
    ?.contentDocument?.querySelector('[data-slide-editable]'));
  const glyphs = await page.evaluate(() => {
    const frame = document.querySelector('.office-workbench__stage iframe');
    const doc = frame.contentDocument;
    const title = Array.from(doc.querySelectorAll('[data-slide-editable]'))
      .find(paragraph => paragraph.textContent === '春天 · 万物生长');
    const frameBox = frame.getBoundingClientRect();
    const scaleX = frameBox.width / frame.clientWidth;
    const scaleY = frameBox.height / frame.clientHeight;
    const walker = doc.createTreeWalker(title, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const offset = node.textContent.indexOf('万物生长');
      if (offset < 0) continue;
      const range = doc.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + '万物生长'.length);
      const rect = range.getBoundingClientRect();
      return {
        left: frameBox.x + rect.left * scaleX,
        right: frameBox.x + rect.right * scaleX,
        y: frameBox.y + (rect.bottom + rect.top) * scaleY / 2,
      };
    }
    throw new Error('找不到真实渲染的选区');
  });
  const input = await page.context().newCDPSession(page);
  const start = glyphs.left + 0.5;
  const end = glyphs.right - 0.5;
  await input.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: start, y: glyphs.y });
  await input.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: start, y: glyphs.y, button: 'left', buttons: 1, clickCount: 1,
  });
  for (let step = 1; step <= 8; step++) {
    await input.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: start + (end - start) * step / 8, y: glyphs.y, button: 'left', buttons: 1,
    });
  }
  await input.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: end, y: glyphs.y, button: 'left', buttons: 0, clickCount: 1,
  });
  await input.detach();
  await page.getByRole('button', { name: '帮我修改', exact: true }).click();
  await page.getByRole('textbox', { name: '修改意见', exact: true }).fill('换成新芽初生');
  await page.getByRole('button', { name: '应用选区修改', exact: true }).click();
  const requested = await page.evaluate(() => window.officeReview.edits);
  assert.deepEqual(requested, [{
    selection: { kind: 'slide', part: 'ppt/slides/slide1.xml', paragraph: 0, from: 5, to: 9, text: '万物生长' },
    instruction: '换成新芽初生',
  }]);
  await page.mouse.dblclick(glyphs.left + 5, glyphs.y);
  const manual = page.getByRole('textbox', { name: '幻灯片文字', exact: true });
  assert.equal(await manual.inputValue(), '春天 · 万物生长');
  await manual.fill('春天 · 新芽初生');
  await page.evaluate(() => { window.officeReview.rejectManual = true; });
  await page.getByRole('button', { name: '保存文字', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: '原件已变化' }).waitFor();
  assert.equal(await manual.inputValue(), '春天 · 新芽初生', '保存失败应保留输入');
  await page.evaluate(() => { window.officeReview.rejectManual = false; });
  await page.getByRole('button', { name: '保存文字', exact: true }).click();
  await manual.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.officeReview.edits.at(-1)), {
    selection: { kind: 'slide', part: 'ppt/slides/slide1.xml', paragraph: 0, from: 0, to: 9, text: '春天 · 万物生长' },
    replacement: '春天 · 新芽初生',
  });
  console.log('PPT selection and manual editing passed');
  await page.goto(base);await page.locator('.office-workbench__stage .office-page[data-page-rendered=true]').waitFor({timeout:60000});
  console.log('PPT loaded',await page.locator('.office-workbench__page-count').innerText());
  // OFFICE_REVIEW_SOURCE_DIR may supply a single slide or a landscape PDF.
  // Keep those rendering checks and screenshots separate from the fixed fixtures.
  await page.screenshot({path:join(output,'pptx-light.png')});
  await page.getByRole('tab',{name:'图文演示.pptx',exact:true}).click();await page.locator('.office-workbench__stage .office-page[data-page-rendered=true]').waitFor();await page.screenshot({path:join(output,'pptx-images.png')});
  const slideFit = await page.locator('.office-workbench__viewport').evaluate(viewport => ({
    gutter: getComputedStyle(viewport).scrollbarGutter,
    available: viewport.getBoundingClientRect().width - 48,
    width: viewport.querySelector('.office-page').getBoundingClientRect().width,
    devicePixelRatio,
  }));
  assert.notEqual(slideFit.gutter,'stable','fit-to-window slides must not reserve the paged scrollbar gutter');
  assert(Math.abs(slideFit.width - Math.floor(slideFit.available * slideFit.devicePixelRatio) / slideFit.devicePixelRatio) < 0.03,
    `fit-to-window slides must use the full viewport width: ${JSON.stringify(slideFit)}`);
  await page.getByRole('button',{name:'下一页',exact:true}).click();await page.locator('.office-workbench__stage .office-page[data-page-index="1"][data-page-rendered=true]').waitFor();
  await page.getByRole('button',{name:'搜索文档',exact:true}).click();await page.getByRole('textbox',{name:'搜索文档内容'}).fill('春');await page.locator('.office-search-result').first().waitFor();assert(await page.locator('.office-search-result').count()>0);
  await page.getByRole('button',{name:'关闭文档搜索'}).click();await page.getByRole('button',{name:'全屏预览'}).click();await page.locator('.office-workbench--expanded').waitFor();await page.keyboard.press('Escape');assert.equal(await page.locator('.office-workbench--expanded').count(),0);
  await page.getByRole('tab',{name:'春日计划.docx',exact:true}).click();await page.locator('.office-workbench__stage .office-page[data-page-rendered=true]').waitFor();
  const wordFrame=page.frameLocator('.office-workbench__stage iframe');assert(await wordFrame.getByText('春日计划',{exact:true}).isVisible());assert.equal(await wordFrame.locator('table tr').count(),4);assert.match(await page.locator('.office-workbench__page-count').innerText(),/1 \/ 2/,'Word section and page boundaries must be preserved');await page.screenshot({path:join(output,'docx-light.png')});
  await page.getByRole('tab', { name: '超宽图表.docx', exact: true }).click();
  await wordFrame.getByText('超宽图表', { exact: true }).waitFor();
  const imageBounds = await wordFrame.locator('table img').evaluate(image => ({
    right: image.getBoundingClientRect().right,
    viewport: image.ownerDocument.documentElement.clientWidth,
  }));
  assert(imageBounds.right <= imageBounds.viewport + 1, 'Word content extending past the page should remain visible');
  await page.getByRole('tab',{name:'经营数据.xlsx',exact:true}).click();await page.getByRole('grid').waitFor();assert.match(await page.locator('[data-cell-address="B3"]').innerText(),/120,500\.50/);assert.match(await page.locator('[data-cell-address="E3"]').innerText(),/40\.2%/);
  await page.locator('[data-cell-address="D3"]').click();assert.match(await page.getByRole('textbox',{name:'单元格内容'}).inputValue(),/^=B3-C3$/);
  const blank = page.locator('[data-cell-address="B6"]');assert.equal(Math.round((await blank.boundingBox()).height),80,'blank row height must be preserved');
  assert.equal(await blank.evaluate(element=>getComputedStyle(element).backgroundColor),'rgb(255, 204, 0)','blank formatted cells must retain their fill');
  await page.getByRole('button',{name:'搜索文档',exact:true}).click();await page.getByRole('textbox',{name:'搜索文档内容'}).fill('远行号也可导航');
  await page.getByRole('button',{name:/经营数据 · A5000/}).click();await page.getByRole('gridcell',{name:/A5000：远行号/}).waitFor();
  assert.equal(await page.getByRole('textbox',{name:'跳转到单元格'}).inputValue(),'A5000','search must reveal its actual cell');
  const beforeFullscreen = await page.getByRole('grid').evaluate(element=>element.scrollTop);
  await page.getByRole('button',{name:'全屏预览',exact:true}).click();assert.equal(await page.getByRole('textbox',{name:'跳转到单元格'}).inputValue(),'A5000');
  await page.keyboard.press('Escape');assert(Math.abs(await page.getByRole('grid').evaluate(element=>element.scrollTop)-beforeFullscreen)<200,'fullscreen must preserve the grid viewport within the resized page');
  assert(await page.getByRole('gridcell',{name:/A5000：远行号/}).isVisible(),'fullscreen must retain the selected far cell');
  await page.getByRole('button',{name:'关闭文档搜索'}).click();
  await page.getByRole('textbox',{name:'跳转到单元格'}).fill('A1');await page.getByRole('textbox',{name:'跳转到单元格'}).press('Enter');
  await page.screenshot({path:join(output,'xlsx-light.png')});await page.getByRole('textbox',{name:'跳转到单元格'}).fill('A5000');await page.getByRole('textbox',{name:'跳转到单元格'}).press('Enter');await page.getByRole('gridcell',{name:/A5000：远行号/}).waitFor();
  assert(await page.getByRole('gridcell').count()<1000,'spreadsheet grid must virtualize far rows');await page.getByRole('tab',{name:'阅读说明',exact:true}).click();await page.getByRole('gridcell',{name:/A1：保留合并/}).waitFor();
  await page.getByRole('tab',{name:'超大合并.xlsx',exact:true}).click();await page.getByRole('alert').filter({hasText:'合并区域合计超过'}).waitFor();
  await page.getByRole('tab',{name:'春天.pdf',exact:true}).click();await page.locator('.office-workbench__stage .office-page[data-page-rendered=true]').waitFor({timeout:60000});
  await page.screenshot({path:join(output,'pdf-light.png')});
  await page.getByRole('tab',{name:'混合纸张.pdf',exact:true}).click();await page.locator('.office-workbench__stage .office-page[data-page-rendered=true]').waitFor();
  assert.equal(await page.locator('.office-workbench__viewport').evaluate(element=>getComputedStyle(element).scrollbarGutter),'stable','paged preview must reserve a stable scrollbar gutter');
  const autoFitPdf = await page.locator('.office-workbench__stage .office-page').evaluate(element => {
    const rect = element.getBoundingClientRect(), canvas = element.querySelector('canvas');
    return { width: rect.width, height: rect.height, devicePixelRatio, canvasWidth: canvas?.width, canvasHeight: canvas?.height };
  });
  const pdfScale = Math.min(2, autoFitPdf.devicePixelRatio);
  assert(Math.abs(autoFitPdf.width * autoFitPdf.devicePixelRatio - Math.round(autoFitPdf.width * autoFitPdf.devicePixelRatio)) < 0.01, `auto-fit page width must land on whole device pixels, got ${autoFitPdf.width}`);
  // The page box is already aligned to a device pixel. Layout can report
  // 595.00006px for 595px, so rounding up again would invent a pixel.
  assert.equal(autoFitPdf.canvasWidth, Math.round(autoFitPdf.width * pdfScale), 'auto-fit PDF backing store must match the page box at the render scale');
  assert(Math.abs(autoFitPdf.height * pdfScale - autoFitPdf.canvasHeight) < 0.01, 'auto-fit PDF page height must match its canvas backing store');
  const autoFitWidths = await page.evaluate(async () => {
    const element = document.querySelector('.office-workbench__stage .office-page'), widths = [];
    for (let frame = 0; frame < 12; frame++) { widths.push(element.getBoundingClientRect().width); await new Promise(requestAnimationFrame); }
    return widths;
  });
  assert(Math.max(...autoFitWidths) - Math.min(...autoFitWidths) < 0.01, 'auto-fit page width must stay stable across frames');
  await page.getByRole('slider',{name:'文档缩放'}).fill('150');await page.getByRole('slider',{name:'文档缩放'}).fill('80');
  await page.getByRole('button',{name:'下一页',exact:true}).click();await page.getByRole('button',{name:'上一页',exact:true}).click();
  const paintedPdf = page.locator('.office-workbench__stage .office-page[data-page-index="0"][data-page-rendered=true] canvas');
  await paintedPdf.waitFor();
  const pdfPaint = await paintedPdf.evaluate(canvas => {
    const { width, height } = canvas;
    const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data;
    let ink = 0;
    for (let i = 0; i < pixels.length; i += 16) {
      if (pixels[i + 3] > 200 && Math.min(pixels[i], pixels[i + 1], pixels[i + 2]) < 210) ink++;
    }
    return { ink, width, expectedWidth: Math.ceil(canvas.getBoundingClientRect().width * Math.min(2, devicePixelRatio)) };
  });
  assert(Math.abs(pdfPaint.width - pdfPaint.expectedWidth) <= 1, 'the marked PDF canvas must match the current zoom');
  assert(pdfPaint.ink > 300, `real PDF page must have painted content, found ${pdfPaint.ink} ink samples`);
  await page.getByRole('tab',{name:'分页长文.docx',exact:true}).click();await page.locator('.office-workbench__stage .office-page[data-page-rendered=true]').waitFor();
  const longCount=Number((await page.locator('.office-workbench__page-count').innerText()).split('/')[1]);assert(longCount>3,'Word must paginate overflowing original paragraphs');
  await page.getByRole('spinbutton',{name:'跳转到页码'}).fill(String(longCount));await page.frameLocator('.office-workbench__stage iframe').getByText('长文结束标记',{exact:true}).waitFor();
  await page.getByRole('tab',{name:'混合纸张.pdf',exact:true}).click();await page.locator('.office-workbench__stage .office-page[data-page-rendered=true]').waitFor();
  const geometry=()=>page.locator('.office-workbench__stage .office-page').boundingBox();const portrait=await geometry();assert(portrait.height>portrait.width);
  await page.getByRole('button',{name:'下一页',exact:true}).click();await page.locator('.office-workbench__stage .office-page[data-page-index="1"][data-page-rendered=true]').waitFor();const landscape=await geometry();assert(landscape.width>landscape.height,'each PDF page must use its own original geometry');
  for(const [file,theme,width] of [['春天.pptx','dark',1120],['经营数据.xlsx','dark',900],['春日计划.docx','light',440],['春天.pdf','dark',440]]){
    await page.setViewportSize({width,height:800});await page.goto(`${base}?file=${encodeURIComponent(file)}&theme=${theme}`);await page.locator(file.endsWith('xlsx')?'.office-sheet__viewport':'.office-workbench__stage .office-page[data-page-rendered=true]').waitFor({timeout:60000});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false,'document workspace must not overflow the app window');
    if (file.endsWith('xlsx')) {
      assert.notEqual(await page.locator('.office-workbench__viewport').evaluate(element=>getComputedStyle(element).scrollbarGutter),'stable','sheet preview must not reserve the paged scrollbar gutter');
      // Chromium snaps a 1px outline to a physical pixel at fractional scale.
      const expected = await page.evaluate(() => {
        const probe = document.createElement('span');
        probe.style.cssText = 'outline: 1px solid; outline-offset: -1px';
        document.body.append(probe);
        const { outlineOffset, outlineWidth } = getComputedStyle(probe);
        probe.remove();
        return { outlineOffset, outlineWidth };
      });
      for (const name of ['跳转到单元格', '单元格内容']) {
        const input = page.getByRole('textbox', { name, exact: true });
        await input.focus();
        const focus = await input.evaluate(element => {
          const style = getComputedStyle(element);
          return { color: style.color, outlineColor: style.outlineColor, outlineOffset: style.outlineOffset, outlineWidth: style.outlineWidth };
        });
        assert.equal(focus.outlineColor, focus.color, `${name} needs a dark focus edge on the fixed white formula strip`);
        assert.equal(focus.outlineOffset, expected.outlineOffset);
        assert.equal(focus.outlineWidth, expected.outlineWidth);
        await input.blur();
      }
    }
    await page.screenshot({path:join(output,`${file.split('.').pop()}-${theme}-${width}.png`)});
  }
  await page.setViewportSize({width:1120,height:850});await page.goto(`${base}?attachment=1&file=${encodeURIComponent('春日计划.docx')}`);
  await page.locator('.office-workbench__stage .office-page[data-page-rendered=true]').waitFor();
  await page.getByRole('button',{name:'全屏预览',exact:true}).click();
  const fullscreen = page.getByRole('dialog', { name: '春日计划.docx 文档工作台' });
  const fullscreenActions = fullscreen.getByRole('button', { name: '更多文件操作' });
  await fullscreenActions.press('Enter');
  const fileMenu = page.getByRole('menu', { name: '文件操作', exact: true });
  await fileMenu.waitFor();
  assert(await fileMenu.evaluate(menu => {
    const box = menu.getBoundingClientRect();
    return menu.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }), 'the fullscreen file menu must render above the attachment dialog');
  await page.keyboard.press('Escape');
  await fileMenu.waitFor({ state: 'hidden' });
  assert(await fullscreenActions.evaluate(button => button === document.activeElement), 'closing the menu restores focus inside fullscreen');
  for(let tab=0;tab<24;tab++){await page.keyboard.press('Tab');assert(await page.evaluate(()=>!!document.activeElement?.closest('.office-workbench--expanded')),'fullscreen Tab must stay above the attachment dialog');}
  await page.getByRole('button',{name:'退出全屏预览',exact:true}).focus();await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('dialog',{name:'春日计划.docx',exact:true}).count(),1,'Escape must close only fullscreen');
  assert(await page.getByRole('button',{name:'全屏预览',exact:true}).evaluate(element=>element===document.activeElement),'fullscreen must restore focus');
  const previousReads=await page.evaluate(()=>window.officeReview.fileReads);
  writeFileSync(join(directory,'春日计划.docx'),await Packer.toBuffer(new Document({sections:[{children:[new Paragraph('附件原件已更新，刷新必须读取新版本')]}]})));
  await page.getByRole('button', { name: '更多文件操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '重新加载', exact: true }).click();
  await page.frameLocator('.office-workbench__stage iframe').getByText('附件原件已更新，刷新必须读取新版本',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>window.officeReview.fileReads),previousReads+1,'attachment refresh must re-read its binary');
  await page.getByRole('button',{name:'全屏预览',exact:true}).focus();await page.keyboard.press('Escape');assert.equal(await page.getByRole('dialog').count(),0,'second Escape closes the attachment');
  // Restore the original fixture for the independent native WebKit checks.
  writeFileSync(join(directory,'春日计划.docx'),await Packer.toBuffer(word));
  await page.close();
  page = await openPage({ viewport: null });
  await checkFractionalPdf(page);
  await page.close();
  page = await openPage({ viewport: { width: 1120, height: 850 }, deviceScaleFactor: 2 });
  await checkPdfCanvasLimit(page);
  assert.deepEqual(errors,[]);console.log(`Office workbench: PPT/DOCX/XLSX/PDF previews, navigation, search, fullscreen, formulas, virtualization, dark/narrow layouts, fractional scrolling and canvas limits passed. Screenshots: ${output}`);
  if(process.argv.includes('--webkit') && process.platform==='darwin') {
    assertNativeReviewSessionUnlocked();
    const executable=join(output,'office-webkit-review'), run=promisify(execFile);
    await run('swiftc',[resolve('scripts/validate-office-workbench-webkit.swift'),'-o',executable]);
    const result=await run(executable,[base,output],{timeout:250000});console.log(result.stdout);
  }
} catch (error) {
  if (page) {
    try {
      await page.screenshot({ path: join(output, 'failure.png') });
      console.error('Office UI failure', output, await page.locator('body').innerText());
    } catch (diagnosticError) {
      console.error('Office UI diagnostics failed', output, diagnosticError);
    }
  }
  throw error;
} finally {
  try {
    await browser?.close();
  } finally {
    await server.close();
  }
}
