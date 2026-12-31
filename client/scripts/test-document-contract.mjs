import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { verifyCore, vendor } from './import-document-core.mjs'

await verifyCore(vendor)
const temp = await mkdtemp(join(tmpdir(), 'echo-core-'))
try {
  await cp(vendor, temp, { recursive:true })
  await writeFile(join(temp,'other.ts'), 'untrusted')
  await assert.rejects(verifyCore(temp))
  await rm(join(temp,'other.ts'))
  await writeFile(join(temp,'scope.ts'), 'changed')
  await assert.rejects(verifyCore(temp))
} finally {
  await rm(temp,{recursive:true, force:true})
}

const built = await build({
  stdin: { contents: "export * from './index.ts';export * from './readers/text.ts';export * from './readers/pptx.ts'", resolveDir:vendor },
  bundle:true, platform:'node', format:'cjs', write:false
})
const result = {exports:{}}
new Function('module','exports','require',built.outputFiles[0].text)(result,result.exports,createRequire(import.meta.url))
const { readPresentation, readCsv, planReading, visualPages, pickVisual } = result.exports
assert.equal(pickVisual({need:"ocr",main:false,vision:true,ocr:true}),"gap")
assert.equal(planReading({question:"不允许把文件外发"}).allowTransfer,false)
const fixture = JSON.parse(await readFile(resolve(vendor,'portable.json')))
const { pages, units } = await readPresentation(Buffer.from(fixture.pptx,'base64'))
assert.deepEqual(units.map(u => [u.location.page,u.text]),fixture.visible)
for (const {question,expected} of fixture.cases) {
  const plan = planReading({question})
  assert.deepEqual(visualPages(plan,pages),expected)
  for (const main of [false,true]) {
    const recipient = pickVisual({need:plan.visual,main})
    assert.equal(recipient, plan.visual === 'none' ? 'skip' : main ? 'main' : 'gap')
    assert.deepEqual(visualPages(plan,pages),expected)
  }
}
assert.deepEqual(await readCsv(fixture.csv,'合计'),fixture.totals)
console.log('Document contract passed')
