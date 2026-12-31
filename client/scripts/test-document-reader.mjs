import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { PDFDocument, rgb } from 'pdf-lib'
import JSZip from 'jszip'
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
