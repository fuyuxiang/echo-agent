import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir,mkdtemp,readFile,rm,stat} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import JSZip from 'jszip';
import {PDFDocument,PDFName,decodePDFRawStream} from 'pdf-lib';
const directory=await mkdtemp(join(tmpdir(),'echo-editable-office-'));
const root=resolve(import.meta.dirname,'..'),worker=join(root,'src-tauri/resources/office/worker.mjs'),font=join(root,'src-tauri/resources/office/fonts/NotoSansCJKsc-Regular.otf');
const staged=join(root,'src-tauri/resources/office/node',process.platform==='win32'?'node.exe':'bin/node');
const p=(text,marks)=>({type:'paragraph',content:text?[{type:'text',text,...(marks?{marks}:{})}]:[]});
const cell=(text,header=false)=>({type:header?'tableHeader':'tableCell',attrs:{colspan:1,rowspan:1,colwidth:null},content:[p(text)]});
const document={type:'doc',content:[{type:'heading',attrs:{level:1,textAlign:'center'},content:[{type:'text',text:'当前修订稿'}]},p('人工加粗的内容',[{type:'bold'},{type:'underline'}]),{type:'table',content:[{type:'tableRow',content:[cell('时间',true),cell('儿童安排',true),cell('家长安排',true)]},{type:'tableRow',content:[cell('7:30'),cell('起床、洗漱'),cell('准备早餐')]},{type:'tableRow',content:[cell('8:00'),cell(''),cell('送学')] }]}]};
async function run(format,model=document,markdown,name='current',options={}){
  const output=join(directory,name+'.'+format);
  const child=spawn(staged,[worker,output,font],{stdio:['pipe','ignore','pipe']});let errors='';child.stderr.on('data',chunk=>{errors+=chunk;});
  child.stdin.end(JSON.stringify({format,title:'当前修订稿',...(markdown===undefined?{document:model}:{markdown}),...options}));
  const status=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',resolve);});
  return {output,status,errors};
}
async function checkSplitUtf8() {
  const output = join(directory, 'split-utf8.docx');
  const markdown = '开始 汉字 结束';
  const request = Buffer.from(JSON.stringify({ format: 'docx', title: '回归', markdown }));
  const split = request.indexOf(Buffer.from('汉')) + 1;
  // Wait until the worker consumes the first chunk before sending the rest.
  // Consecutive writes alone can be coalesced by the OS.
  const prelude = `
    const iterator = process.stdin[Symbol.asyncIterator];
    process.stdin[Symbol.asyncIterator] = async function* () {
      let first = true;
      for await (const chunk of iterator.call(this)) {
        if (first) {
          first = false;
          process.send('stdin-started');
        }
        yield chunk;
      }
    };
  `;
  const child = spawn(staged, ['--import', 'data:text/javascript,' + encodeURIComponent(prelude),
    worker, output, font], { stdio: ['pipe', 'ignore', 'pipe', 'ipc'], timeout: 30_000 });
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
    child.stdin.once('error', reject);
  });
  child.once('message', () => child.stdin.end(request.subarray(split)));
  child.stdin.write(request.subarray(0, split));
  assert.equal(await closed, 0, errors);
  const zip = await JSZip.loadAsync(await readFile(output));
  const xml = await zip.file('word/document.xml').async('string');
  assert(xml.includes(markdown), 'Word must preserve UTF-8 split across stdin chunks');
  const sidecar = JSON.parse(await readFile(output + '.document.json', 'utf8'));
  const paragraph = sidecar.content.find(block => block.type === 'paragraph');
  assert.equal(paragraph?.content[0].text, markdown);
}
function pdfRuns(document){
  const maps=new Map();const decode=stream=>new TextDecoder().decode(decodePDFRawStream(stream).decode());const text=[];
  for(const page of document.getPages()){
    const fonts=page.node.Resources().lookup(PDFName.of('Font'));const contents=page.node.Contents();let font,x,y;
    for(let i=0;i<contents.size();i++)for(const match of decode(document.context.lookup(contents.get(i))).matchAll(/\/([^\s]+)\s+[\d.]+\s+Tf|1 0 0 1 ([\d.-]+) ([\d.-]+) Tm|<([\da-f]+)>\s*Tj/gi)){
      if(match[1]){const unicode=fonts.lookup(PDFName.of(match[1])).lookup(PDFName.of('ToUnicode'));if(!maps.has(unicode)){const map=new Map();for(const section of decode(unicode).matchAll(/beginbfchar([\s\S]*?)endbfchar/g))for(const pair of section[1].matchAll(/<([\da-f]{4})>\s*<([\da-f]+)>/gi))map.set(pair[1].toUpperCase(),String.fromCharCode(...pair[2].match(/.{4}/g).map(code=>parseInt(code,16))));maps.set(unicode,map);}font=maps.get(unicode);}
      else if(match[2]){x=Number(match[2]);y=Number(match[3]);}
      else text.push({x,y,text:match[4].match(/.{4}/g).map(code=>font.get(code.toUpperCase())).join('')});
    }
  }return text;
}
const pdfText=document=>pdfRuns(document).map(run=>run.text).join('\n');
try{
  await checkSplitUtf8();
  const generic = await run('docx', undefined, '# 项目进展\n\n本周完成资料核对。\n\n## 下周安排\n\n- 继续评审', 'general-layout');
  assert.equal(generic.status, 0, generic.errors);
  const genericZip = await JSZip.loadAsync(await readFile(generic.output));
  const genericXml = await genericZip.file('word/document.xml').async('string');
  assert.match(genericXml, /w:pStyle w:val="EchoWordTitle"/);
  assert.match(genericXml, /w:pStyle w:val="EchoWordHeading2"/);
  assert.match(genericXml, /w:jc w:val="center"/);
  assert(!genericXml.includes('w:firstLineChars'), 'the ordinary body and list must not inherit a composition indent');
  const wordLayout = { title: { align: 'left', font: 'SimHei', fontSize: 22 }, body: { lineSpacing: 1.75, firstLineChars: 2, spaceAfter: 9 }, page: { left: 54, right: 54 } };
  const customized = await run('docx', undefined, '# 工作简报\n\n待审核的段落。\n\n- 项目清单', 'custom-layout', { wordLayout });
  assert.equal(customized.status, 0, customized.errors);
  const savedLayout = JSON.parse(await readFile(customized.output + '.document.json', 'utf8'));
  assert.deepEqual(savedLayout.attrs.wordLayout, wordLayout);
  savedLayout.content[1].content[0].marks = [{ type: 'bold' }];
  const republished = await run('docx', savedLayout, undefined, 'republished-layout');
  assert.equal(republished.status, 0, republished.errors);
  for (const { output } of [customized, republished]) {
    const parts = await JSZip.loadAsync(await readFile(output));
    const xml = await parts.file('word/document.xml').async('string');
    const paras = Array.from(xml.matchAll(/<w:p>[\s\S]*?<\/w:p>/g), match => match[0]);
    const title = paras.find(p => p.includes('工作简报'));
    assert.match(title, /w:jc w:val="left"/);
    assert.match(title, /w:sz w:val="44"/);
    const body = paras.find(p => p.includes('待审核的段落'));
    assert.match(body, /w:firstLineChars="200"/);
    assert.match(body, /w:line="420"/);
    assert.match(body, /w:after="180"/);
    assert.match(xml, /w:left="1080"/);
    assert(!paras.find(p => p.includes('项目清单')).includes('w:firstLineChars'));
    assert.equal(body.includes('<w:b/>'), output === republished.output);
  }
  const currency = await run('docx', undefined, '预算 $5，命令 `echo $HOME`。\n\n门票 $5，**午餐** $10。', 'currency');
  assert.equal(currency.status, 0, currency.errors);
  const currencySource = JSON.parse(await readFile(currency.output + '.document.json', 'utf8'));
  const marks = currencySource.content.flatMap(block => block.content ?? []);
  assert(marks.some(node => node.text === 'echo $HOME' && node.marks?.some(mark => mark.type === 'code')));
  assert(marks.some(node => node.text === '午餐' && node.marks?.some(mark => mark.type === 'bold')));
  const variables = await run('docx', undefined, '环境变量 $HOME 与 **$PATH** 都会生效，运行 `echo $HOME`。', 'variable');
  assert.equal(variables.status, 0, variables.errors);
  const variablesSource = JSON.parse(await readFile(variables.output + '.document.json', 'utf8'));
  const variableRuns = variablesSource.content.flatMap(block => block.content ?? []);
  assert(variableRuns.some(node => node.text === 'echo $HOME' && node.marks?.some(mark => mark.type === 'code')));
  assert(variableRuns.some(node => node.text === '$PATH' && node.marks?.some(mark => mark.type === 'bold')));
  const variableZip = await JSZip.loadAsync(await readFile(variables.output));
  const variableXml = await variableZip.file('word/document.xml').async('string');
  assert(variableXml.split('</w:r>').some(run => run.includes('<w:b/>') && run.includes('>$PATH</w:t>')));
  assert(!variableXml.includes('**'), 'Word must render bold environment variables without Markdown delimiters');
  const word=await run('docx');assert.equal(word.status,0,word.errors);assert((await stat(word.output)).size>1000);
  const zip=await JSZip.loadAsync(await readFile(word.output));const xml=await zip.file('word/document.xml').async('string');
  for(const value of ['当前修订稿','人工加粗的内容','7:30','准备早餐','8:00','送学'])assert(xml.includes(value),'DOCX lost '+value);
  assert(!xml.includes('6:30'),'DOCX contains a stale time');
  assert.equal((xml.match(/<w:tr>/g)??[]).length,3);assert.equal((xml.match(/<w:tc>/g)??[]).length,9);
  assert(xml.includes('<w:b/>')&&xml.includes('<w:u w:val="single"/>'),'manual formatting was not exported');
  assert(xml.includes('<w:jc w:val="center"/>'),'paragraph alignment was not exported');
  const saved=JSON.parse(await readFile(word.output+'.document.json','utf8'));assert.equal(saved.content[2].content[1].content[0].content[0].content[0].text,'7:30');
  const pdf=await run('pdf');assert.equal(pdf.status,0,pdf.errors);const text=pdfText(await PDFDocument.load(await readFile(pdf.output)));
  assert(text.includes('7:30')&&text.includes('准备早餐')&&!text.includes('6:30'),'PDF must reflect the current source');
  const item = (...content) => ({ type: 'listItem', content });
  const bulletList = (...content) => ({ type: 'bulletList', content });
  const table = text => ({ type: 'table', content: [{ type: 'tableRow', content: [cell(text, true)] }] });
  const list = { type: 'doc', content: [
    p('正文'),
    bulletList(item(p('父项'), { type: 'orderedList', attrs: { start: 9 }, content: [
      item(p('子项'), bulletList(item(p('深层项'))), p('子项后续段落'), table('列表内表格')),
      item(p('同层子项')),
      item(table('表格起始项')),
    ] }, p('父项后续段落')), item(p('同层父项'))),
    bulletList(item(p('分页项' + '\n长行内容'.repeat(68)))),
  ] };
  const listPdf = await run('pdf', list);
  assert.equal(listPdf.status, 0, listPdf.errors);
  const pagedList = await PDFDocument.load(await readFile(listPdf.output));
  const listRuns = pdfRuns(pagedList);
  const labels = ['正文', '父项', '子项', '深层项', '子项后续段落', '列表内表格', '同层子项', '表格起始项', '父项后续段落', '同层父项'];
  const ordered = listRuns.filter(run => labels.includes(run.text));
  assert.deepEqual(ordered.map(run => run.text), labels, 'markers appear once and nested blocks stay in order');
  assert.deepEqual(listRuns.filter(run => /^(?:•|\d+\.)$/.test(run.text)).map(run => run.text), ['•', '9.', '•', '10.', '11.', '•', '•']);
  const [body, parent, child, deep, childContinuation, childTable, childSibling, tableFirst, parentContinuation, parentSibling] = ordered;
  assert(body.x < parent.x && parent.x < child.x && child.x < deep.x);
  assert.equal(childContinuation.x, child.x);
  assert.equal(childSibling.x, child.x);
  assert.equal(childTable.x, child.x + 8);
  assert.equal(tableFirst.x, childTable.x);
  assert.equal(listRuns.find(run => run.text === '11.').y, tableFirst.y);
  assert.equal(parentContinuation.x, parent.x);
  assert.equal(parentSibling.x, parent.x);
  assert(pagedList.getPageCount() > 1, 'the list fixture must span pages');
  const firstLine = listRuns.find(run => run.text === '分页项');
  const continuation = listRuns.filter(run => run.text === '长行内容');
  assert(firstLine && continuation.length === 68 && continuation.every(run => run.x === firstLine.x));
  const markdownList = await run('pdf', undefined, '9. Markdown 首段\n\n   Markdown 次段\n\n   | Markdown 表头 |\n   | --- |\n   | 单元格 |\n\n10. Markdown 同层');
  assert.equal(markdownList.status, 0, markdownList.errors);
  const markdownRuns = pdfRuns(await PDFDocument.load(await readFile(markdownList.output)));
  const markdownBody = markdownRuns.find(run => run.text === 'Markdown 首段');
  assert(markdownBody && markdownRuns.find(run => run.text === '9.')?.x < markdownBody.x);
  assert.equal(markdownRuns.find(run => run.text === 'Markdown 次段')?.x, markdownBody.x);
  assert.equal(markdownRuns.find(run => run.text === 'Markdown 同层')?.x, markdownBody.x);
  assert.equal(markdownRuns.find(run => run.text === 'Markdown 表头')?.x, markdownBody.x + 8);
  const merged={type:'doc',content:[{type:'table',content:[
    {type:'tableRow',content:[cell('项目',true),cell('负责人',true),cell('金额',true)]},
    {type:'tableRow',content:[{...cell('合并说明'),attrs:{colspan:2,rowspan:1,colwidth:null}},cell('100元')]},
    {type:'tableRow',content:[cell('普通项目'),cell('张三'),{...cell('第一段'),content:[p('第一段'),p('第二段')]}]},
  ]}]};
  const mergedWord=await run('docx',merged);assert.equal(mergedWord.status,0,mergedWord.errors);
  const mergedZip=await JSZip.loadAsync(await readFile(mergedWord.output));
  assert((await mergedZip.file('word/document.xml').async('string')).includes('<w:gridSpan w:val="2"/>'),'Word must retain horizontal merges');
  const mergedPdf=await run('pdf',merged);assert.equal(mergedPdf.status,0,mergedPdf.errors);
  const runs=pdfRuns(await PDFDocument.load(await readFile(mergedPdf.output)));
  const amount=runs.find(run=>run.text==='100元'),header=runs.find(run=>run.text==='金额'),owner=runs.find(run=>run.text==='负责人');
  assert(amount&&header&&owner,'PDF must contain the data and headers');
  assert(Math.abs(amount.x-header.x)<.01 && amount.x>owner.x,'amount after a merged cell must stay under the amount column');
  const first=runs.find(run=>run.text==='第一段'),second=runs.find(run=>run.text==='第二段');
  assert(first&&second&&first.x===second.x&&first.y>second.y,'cell paragraph boundaries must survive export');
  const linked='# 链接报告\n\n[结论](#结论) [附件](EchoAgent成果/report.docx) [网站](https://example.com)\n\n## 结论\n\n正文\n\n| 项目 | 金额 |\n| --- | --- |\n| 收入 | 100 |';
  for(const format of ['docx','pdf','xlsx','pptx']){
    const result=await run(format,undefined,linked);assert.equal(result.status,0,`${format}: ${result.errors}`);assert((await stat(result.output)).size>1000);
    if(format==='docx'){
      const source=JSON.parse(await readFile(result.output+'.document.json','utf8'));
      assert(JSON.stringify(source).includes('#结论')&&JSON.stringify(source).includes('EchoAgent成果/report.docx'),'Word must keep local destinations readable');
      assert(!JSON.stringify(source).includes('"href":"#'),'anchors must not become executable file hyperlinks');
    }
  }
  const sidecarBlocked = join(directory, 'sidecar-blocked.docx.document.json');
  await mkdir(sidecarBlocked);
  const wordWithoutDraft = await run('docx', undefined, '可交付的正文', 'sidecar-blocked');
  assert.equal(wordWithoutDraft.status, 0, wordWithoutDraft.errors);
  const wordWithoutDraftZip = await JSZip.loadAsync(await readFile(wordWithoutDraft.output));
  assert((await wordWithoutDraftZip.file('word/document.xml').async('string')).includes('可交付的正文'));
  assert((await stat(sidecarBlocked)).isDirectory(), 'a sidecar write error should leave the completed Word file intact');
  const target = 'https://example.com/' + 'a'.repeat(1950);
  const references = Array.from({length: 2100}, (_, index) => `[引用 ${index}][target]`).join('\n\n');
  const compactMarkdown = references + '\n\n[target]: ' + target;
  assert(Buffer.byteLength(compactMarkdown) < 2 * 1024 * 1024);
  const expandedWord = await run('docx', undefined, compactMarkdown, 'expanded-source');
  assert.equal(expandedWord.status, 0, expandedWord.errors);
  assert((await stat(expandedWord.output + '.document.json')).size > 4 * 1024 * 1024);
  const expandedZip = await JSZip.loadAsync(await readFile(expandedWord.output));
  assert((await expandedZip.file('word/document.xml').async('string')).includes('引用 2099'));
  const invalid=await run('docx',{type:'doc',content:[{type:'script',content:[]}]});assert.notEqual(invalid.status,0,'unsupported document structures must be rejected');
  console.log('Editable document export passed: current content, nested PDF lists and tables, local links, and Word output with missing or oversized editable sources.');
}finally{await rm(directory,{recursive:true,force:true});}
