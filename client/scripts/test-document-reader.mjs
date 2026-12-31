import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { PDFDocument, rgb } from 'pdf-lib'
import JSZip from 'jszip'
import ExcelJS from 'exceljs'
import PptxGenJS from 'pptxgenjs'
const office = resolve(import.meta.dirname, '../src-tauri/resources/office')
const node = resolve(office, process.platform === 'win32' ? 'node/node.exe' : 'node/bin/node')
const script = resolve(office,'reader.mjs')
const sample = JSON.parse(await readFile(resolve(import.meta.dirname,'vendor/echo-document-core/portable.json')))
const pptx = Buffer.from(sample.pptx,'base64')
const frame = data => {
  const n = Buffer.alloc(4)
  n.writeUInt32BE(data.length)
  return Buffer.concat([n, data])
}
const bridge = await readFile(resolve(import.meta.dirname, '../src-tauri/src/document_reader.rs'), 'utf8')
const offline = bridge.match(/const OFFLINE: &str = r#"([\s\S]*?)"#;/)[1]
function child(input) {
  return spawnSync(node,['--permission','--no-addons','--allow-fs-read='+script,'--import=data:text/javascript,'+encodeURIComponent(offline),script],
    { env:{},input,maxBuffer:17*1024*1024,timeout:25000 })
}
function read(name,data,question,extra={}) {
  const meta = {name,question,mode:'auto',maxImages:4,render:false,full:false,multiFile:false,...extra}
  const result = child(Buffer.concat([frame(Buffer.from(JSON.stringify(meta))),frame(data)]))
  assert.equal(result.status,0,result.stderr.toString())
  assert.equal(result.stdout.readUInt32BE(0),result.stdout.length-4)
  return JSON.parse(result.stdout.subarray(4))
}
assert.notEqual(child(Buffer.alloc(0)).status,0)
assert.notEqual(child(Buffer.from('ffffffff','hex')).status,0)
assert.notEqual(child(Buffer.concat([frame(Buffer.from('{}')),frame(Buffer.from('a')),Buffer.from('extra')])).status,0)
const slide = read('演示.pptx',pptx,'第3页单号')
assert.equal(slide.allowTransfer,true)
assert.deepEqual(slide.images.map(i => i.page),[3])
assert.equal(slide.parts.length,0)
assert.equal(read('x.pptx',pptx,'仅读取标题').images.length,0)
assert.equal(read('x.pptx',pptx,'第3页',{multiFile:true}).allowTransfer,false)
assert.equal(read('x.pptx',pptx,'只在本地').allowTransfer,false)
assert.equal(read('x.docx',Buffer.from('bad'),'摘要').allowTransfer,false)
assert.equal(read('x.csv',Buffer.from(sample.csv),'合计').parts[0].text,sample.totals.parts[0].text)
assert.equal(read('x.txt',Buffer.from('PRIVATE\nOK'),'第2行').parts[0].text,'第2行 OK')
for (const name of ['word/embeddings/object.bin','word/vbaProject.bin','word/_foo.xml']) {
  const zip = await JSZip.loadAsync(pptx)
  zip.file(name,'<!DOCTYPE x>')
  const out = read('x.pptx',await zip.generateAsync({type:'nodebuffer'}),'逐页')
  assert.equal(out.allowTransfer,false)
}
const deck = new PptxGenJS()
for (let i=1; i<=14; i++) {
  const slide = deck.addSlide()
  slide.addText(i === 3 ? 'PUBLIC_SECOND' : 'PRIVATE_'+i)
  if (i===2) slide.hidden = true
}
const archive = await JSZip.loadAsync(await deck.write({outputType:'nodebuffer'}))
archive.folder('ppt/embeddings')
const deckBytes = await archive.generateAsync({type:'nodebuffer'})
const scopedDeck = read('课件.pptx',deckBytes,'只看第 2 页版式',{render:true})
assert.equal(scopedDeck.pageCount,13)
assert.equal(scopedDeck.renderSafe,true)
assert.deepEqual(scopedDeck.renderPages,[2])
assert.match(JSON.stringify(scopedDeck.parts), /PUBLIC_SECOND/)
assert.doesNotMatch(JSON.stringify(scopedDeck), /PRIVATE_/)
assert.deepEqual(read('课件.pptx',deckBytes,'只看正文',{render:true}).renderPages,[])
const batch = read('课件.pptx',deckBytes,'逐页检查版式',{render:true,maxImages:15,full:true})
assert.equal(batch.renderPages.length,12)
assert.match(batch.notices.join(''), /13/)
assert.match(read('课件.pptx',deckBytes,'版式').notices.join(''), /本机.*渲染/)
archive.file('ppt/_rels/presentation.xml.rels',(await archive.file('ppt/_rels/presentation.xml.rels').async('string'))
  .replace('</Relationships>','<Relationship Id="ext" Type="hyperlink" TargetMode="External" Target="https://invalid.example/"/></Relationships>'))
const unsafeDeck = read('课件.pptx',await archive.generateAsync({type:'nodebuffer'}),'版式',{render:true})
assert.deepEqual(unsafeDeck.renderPages,[])
assert.match(unsafeDeck.notices.join(''), /外链/)

const pdf = await PDFDocument.create()
pdf.addPage().drawText('PRIVATE')
const pageTwo = pdf.addPage([240,160])
pageTwo.drawText('SECOND',{x:10,y:125})
pageTwo.drawRectangle({x:60,y:40,width:120,height:80,color:rgb(0,0,0)})
const bytes = Buffer.from(await pdf.save())
const page = read('x.pdf',bytes,'只看第2页',{ render:true })
assert.deepEqual(page.renderPages,[2])
assert.match(page.parts[0].text,/SECOND/)
assert.doesNotMatch(JSON.stringify(page),/PRIVATE/)

const word = new JSZip()
const ns = 'http://schemas.openxmlformats.org'
word.file('[Content_Types].xml', `<Types xmlns="${ns}/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`)
word.file('_rels/.rels', `<Relationships xmlns="${ns}/package/2006/relationships">
  <Relationship Id="body" Type="${ns}/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`)
const body = `<w:document xmlns:w="${ns}/wordprocessingml/2006/main"><w:body>
  <w:p><w:r><w:rPr><w:rFonts w:eastAsia="Noto Sans CJK SC"/></w:rPr><w:t>第一页</w:t></w:r>
  <w:r><w:rPr><w:vanish/></w:rPr><w:t>SECRET</w:t></w:r></w:p>
  <w:p><w:r><w:br w:type="page"/><w:t>SECOND</w:t></w:r></w:p>
  </w:body></w:document>`
word.file('word/document.xml', body)
const wordBytes = await word.generateAsync({type:'nodebuffer'})
const second = read('合同.docx',wordBytes,'第2页只看文字',{render:true,maxImages:0})
assert.deepEqual(second.parts,[])
assert.deepEqual(second.renderPages,[2])
assert.equal(second.renderTextOnly,true)
assert.equal(second.renderPrefix,false)
assert.equal(second.renderText,'第一页\fSECOND')
const sanitized = await JSZip.loadAsync(Buffer.from(second.renderBytes,'base64'))
assert.doesNotMatch(await sanitized.file('word/document.xml').async('string'), /SECRET/)
assert.equal(read('合同.docx',wordBytes,'签名栏有没有跨页',{render:true}).renderPrefix,true)
assert.equal(read('合同.docx',wordBytes,'仅第 2 页').allowTransfer,false)
word.file('word/document.xml',body.replace('Noto Sans CJK SC','unknown'))
const rejected = read('合同.docx',await word.generateAsync({type:'nodebuffer'}),'仅第 2 页',{render:true})
assert.deepEqual(rejected.parts,[])
assert.deepEqual(rejected.renderPages,[])
assert.match(rejected.notices.join(''), /字体/)

const pair = {multiFile:true,tablePair:true}
const a = read('first.csv',Buffer.from('金额\n18\n24'),'核对两份报表的金额差异',pair)
const b = read('second.csv',Buffer.from('金额\n41.9\n0.08'),'核对两份报表的金额差异',{...pair,priorTotals:a.totals})
assert.match(b.parts[0].text,/41\.98 − 42 = -0\.02/)
const chapter = read('材料.md',Buffer.from('第一章\nPRIVATE\n第二章\nKEEP\n第三章\nPRIVATE'),'概括第二章')
assert.match(chapter.parts[0].text,/KEEP/)
assert.doesNotMatch(JSON.stringify(chapter),/PRIVATE/)
const title = read('演示.pptx',pptx,'只看标题')
assert.doesNotMatch(JSON.stringify(title.parts),/正文/)
// A tool question can refine the host's constraints, never replace them.
const task = {authorizedQuestions:['只看第2页','只看文字'],render:true}
const fullTask = {authorizedQuestions:['核对全部正文'],mode:'text',full:true,maxImages:0}
const csv = read('normal.csv',Buffer.from('HEAD,2\n3,TAIL'),'仅文字',fullTask)
assert.equal(csv.fullTextComplete,true)
assert.match(csv.parts[0].text,/HEAD[\s\S]*TAIL/)
for (const csv of [Array(501).fill('1,2').join('\n'),Array(129).fill('1').join(',')]) {
  assert.equal(read('limited.csv',Buffer.from(csv),'仅文字',fullTask).allowTransfer,false)
}
const workbook = new ExcelJS.Workbook()
const sheet = workbook.addWorksheet('正常')
sheet.addRow(['SHEET_HEAD',2])
sheet.addRow([3,'SHEET_TAIL'])
const spreadsheet = read('normal.xlsx',Buffer.from(await workbook.xlsx.writeBuffer()),'仅文字',fullTask)
assert.equal(spreadsheet.fullTextComplete,true)
assert.match(spreadsheet.parts[0].text,/SHEET_HEAD[\s\S]*SHEET_TAIL/)
sheet.addRow(['x'.repeat(24000)])
assert.equal(read('large.xlsx',Buffer.from(await workbook.xlsx.writeBuffer()),'仅文字',fullTask).allowTransfer,false)

const control = contents => '<w:sdt><w:sdtPr/><w:sdtContent>'+contents+'</w:sdtContent></w:sdt>'
const extra = control(control('<w:p><w:r><w:t>CONTROL_TAIL</w:t></w:r></w:p>'))
word.file('word/document.xml',body.replace('</w:body>',extra+'</w:body>'))
const nested = read('controlled.docx',await word.generateAsync({type:'nodebuffer'}),'仅文字',fullTask)
assert.equal(nested.fullTextComplete,true)
assert.match(nested.parts[0].text,/第一页[\s\S]*SECOND[\s\S]*CONTROL_TAIL/)
assert.doesNotMatch(JSON.stringify(nested),/SECRET/)
word.file('word/document.xml',body.replace('</w:body>','<w:altChunk/></w:body>'))
assert.equal(read('gap.docx',await word.generateAsync({type:'nodebuffer'}),'仅文字',fullTask).allowTransfer,false)

const long = Buffer.from(Array.from({length:12},(_,i)=>String.fromCharCode(65+i).repeat(2999)).join(''))
const normalTask = {authorizedQuestions:['核对全部正文'],maxImages:0}
const scoped = (name, source, question) => {
  const result = read(name,source,question,normalTask)
  assert.equal(result.allowTransfer,true,JSON.stringify(result.notices))
  assert.ok(result.parts.length)
  return result.parts
}
const rows = Buffer.from(Array(15).fill('x'.repeat(994)).join('\n'))
for (const name of ['lines.txt','lines.md']) {
  const first = scoped(name,rows,'第1至10行')
  const later = scoped(name,rows,'第3至12行')
  assert.equal(first.length,10)
  assert.equal(later.length,10)
  assert.deepEqual(first.slice(2),later.slice(0,8))
  assert.equal(new Set([...first,...later].map(p=>p.origin)).size,12)
  assert.notEqual(first[0].origin,first[1].origin)
  assert.match(later.at(-1).text,/第12行/)
}
const duplicateCells = new ExcelJS.Workbook()
for (const name of ['第一张','第二张']) {
  const sheet = duplicateCells.addWorksheet(name)
  sheet.addRow(['同文','同文','含有 | D1=分隔符\nA2=换行'])
  sheet.addRow(['重复','重复','其他'])
}
const excelBytes = Buffer.from(await duplicateCells.xlsx.writeBuffer())
const csvBytes = Buffer.from('同文,同文,"含有 | D1=分隔符\nA2=换行"\n重复,重复,其他')
for (const [name, source, prefix] of [['table.csv',csvBytes,''],['table.xlsx',excelBytes,'工作表「第二张」 ']]) {
  const first = scoped(name,source,prefix + 'A1:C2').filter(p=>!p.text.startsWith('工作表 '))
  const later = scoped(name,source,prefix + 'B1:C2').filter(p=>!p.text.startsWith('工作表 '))
  assert.equal(first.length,6)
  assert.equal(later.length,4)
  assert.match(first[2].text,/D1=分隔符/)
  assert.deepEqual(later,[first[1],first[2],first[4],first[5]])
  assert.equal(new Set(first.map(p=>p.origin)).size,6)
}
const sameText = scoped('table.xlsx',excelBytes,'核对所有工作表').filter(p=>p.text.startsWith('A1='))
assert.equal(sameText.length,2)
assert.equal(sameText[0].text,sameText[1].text)
assert.notEqual(sameText[0].origin,sameText[1].origin)
const paragraphs = scoped('paragraphs.docx',wordBytes,'第1至2段')
assert.equal(paragraphs.length,2)
assert.deepEqual(scoped('paragraphs.docx',wordBytes,'第2段'),[paragraphs[1]])
const q0 = read('long.txt',long,'请总结',normalTask)
const q1 = read('long.txt',long,'请查找 CC DD EE FF GG HH II JJ',normalTask)
for (const [i,key] of [[0,'C'],[1,'D']]) {
  assert.equal(q1.parts[i].text[42],key)
  assert.equal(q1.parts[i].text,q0.parts[i+2].text)
  assert.ok(q1.parts[i].origin)
  assert.equal(q1.parts[i].origin,q0.parts[i+2].origin)
}
const allPages = read('x.pdf',bytes,'仅文字',fullTask)
assert.equal(allPages.fullTextComplete,true)
assert.match(allPages.parts[0].text, /PRIVATE/)
assert.match(allPages.parts[1].text, /SECOND/)
assert.deepEqual(allPages.parts.map(p=>p.page),[1,2])
assert.equal(read('x.pdf',bytes,'仅文字',{...fullTask,authorizedQuestions:task.authorizedQuestions}).allowTransfer,false)
assert.equal(read('x.txt',Buffer.from('ONE\nTWO'),'仅文字',{...fullTask,authorizedQuestions:['只看第2行']}).allowTransfer,false)
assert.equal(read('x.txt',Buffer.from('x'.repeat(24001)),'仅文字',fullTask).allowTransfer,false)
const missingText = await PDFDocument.create()
missingText.addPage().drawText('FIRST')
missingText.addPage()
assert.equal(read('gap.pdf',Buffer.from(await missingText.save()),'仅文字',fullTask).allowTransfer,false)
const restricted = read('x.pdf',bytes,'请给我完整图片',task)
assert.deepEqual(restricted.renderPages,[])
assert.deepEqual(restricted.parts.map(p=>p.page),[2])
assert.doesNotMatch(JSON.stringify(restricted),/PRIVATE/)
assert.equal(read('x.pdf',bytes,'第1页',{...task,pages:[1]}).allowTransfer,false)
assert.equal(read('x.pdf',bytes,'摘要',{...task,pages:[1,2]}).allowTransfer,false)
assert.equal(read('x.pdf',bytes,'第2页',{...task,authorizedQuestions:['不要联网']}).allowTransfer,false)
assert.equal(read('x.pdf',bytes,'第2页',{...task,authorizedQuestions:[]}).allowTransfer,false)
const restrictedRows = read('x.txt',Buffer.from('PRIVATE\nKEEP'),'读取整份',{authorizedQuestions:['只看第2行']})
assert.match(JSON.stringify(restrictedRows), /KEEP/)
assert.doesNotMatch(JSON.stringify(restrictedRows), /PRIVATE/)
assert.equal(read('x.txt',Buffer.from('PRIVATE\nKEEP'),'第1行',{authorizedQuestions:['只看第2行']}).allowTransfer,false)
const image = Buffer.from(slide.images[0].base64,'base64')
assert.equal(read('x.png',image,'分析图片',{authorizedQuestions:['核对截图']}).images.length,1)
assert.equal(read('x.png',image,'分析图片',{authorizedQuestions:['只看正文']}).images.length,0)

// The optional candidate test uses the same sanitized Word package and
// selected PDF that just passed the portable reader.
if (process.argv[2] === '--fixtures') {
  const output = resolve(process.argv[3])
  const probe = new PptxGenJS()
  const slide = probe.addSlide()
  slide.addShape(probe.ShapeType.rect,{x:2.5,y:1.5,w:5,h:2.625,fill:{color:'101625'}})
  slide.addText('中文版式',{x:3,y:0.4,w:4,h:0.5,fontFace:'Noto Sans CJK SC',fontSize:20})
  const zip = await JSZip.loadAsync(await probe.write({outputType:'nodebuffer'}))
  zip.folder('ppt/embeddings')
  const pptx = await zip.generateAsync({type:'nodebuffer'})
  assert.equal(read('test.pptx',pptx,'版式',{render:true}).renderSafe,true)
  for (const [ext, data] of Object.entries({pdf:bytes,docx:Buffer.from(second.renderBytes,'base64'),pptx})) {
    await writeFile(resolve(output,'test.'+ext),data,{flag:'wx',mode:0o600})
  }
}
console.log('Offline reader passed')
