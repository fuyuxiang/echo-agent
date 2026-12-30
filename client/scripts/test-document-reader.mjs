import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { PDFDocument } from 'pdf-lib'
import JSZip from 'jszip'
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
const pdf = await PDFDocument.create()
pdf.addPage().drawText('PRIVATE')
pdf.addPage().drawText('SECOND')
const bytes = Buffer.from(await pdf.save())
const page = read('x.pdf',bytes,'只看第2页',{ render:true })
assert.deepEqual(page.renderPages,[2])
assert.match(page.parts[0].text,/SECOND/)
assert.doesNotMatch(JSON.stringify(page),/PRIVATE/)

const pair = {multiFile:true,tablePair:true}
const a = read('first.csv',Buffer.from('金额\n18\n24'),'核对两份报表的金额差异',pair)
const b = read('second.csv',Buffer.from('金额\n41.9\n0.08'),'核对两份报表的金额差异',{...pair,priorTotals:a.totals})
assert.match(b.parts[0].text,/41\.98 − 42 = -0\.02/)
const chapter = read('材料.md',Buffer.from('第一章\nPRIVATE\n第二章\nKEEP\n第三章\nPRIVATE'),'概括第二章')
assert.match(chapter.parts[0].text,/KEEP/)
assert.doesNotMatch(JSON.stringify(chapter),/PRIVATE/)
const title = read('演示.pptx',pptx,'只看标题')
assert.doesNotMatch(JSON.stringify(title.parts),/正文/)
console.log('Offline reader passed')
