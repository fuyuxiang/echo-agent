import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

// Update only after reviewing the exporting server commit, manifest and lockfile.
const revision = 'ff49fc7714838cbb969882ea06b6a33a2f17bd3d'
const digest = 'bd0a094b614fcce61f48bb185063b981f499492c65e1a29105b1a3dc32015a5b'
export const vendor = resolve(import.meta.dirname,'vendor/echo-document-core')
const sha = data => createHash('sha256').update(data).digest('hex')

export async function verifyCore(dir) {
  assert((await lstat(dir)).isDirectory())
  const names = []
  for (const item of await readdir(dir,{withFileTypes:true,recursive:true})) {
    assert(item.isFile() || item.isDirectory(), 'non-regular source')
    names.push(resolve(item.parentPath,item.name).slice(dir.length+1).split(sep).join('/'))
  }
  const bytes = await readFile(resolve(dir,'manifest.json'))
  assert.equal(sha(bytes),digest)
  const manifest = JSON.parse(bytes)
  assert.equal(manifest.version,1)
  assert.equal(manifest.revision,revision)
  assert.deepEqual(names.sort(), ['manifest.json','readers',...Object.keys(manifest.files)].sort())
  for (const [name, version] of Object.entries(manifest.dependencies)) {
    const installed = JSON.parse(await readFile(resolve(import.meta.dirname,'../node_modules',name,'package.json')))
    assert.equal(installed.version,version)
  }
  const files = new Map([['manifest.json', bytes]])
  for (const [name, hash] of Object.entries(manifest.files)) {
    const data = await readFile(resolve(dir,name))
    assert.equal(sha(data),hash,name)
    files.set(name,data)
  }
  return files
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv[2] !== '--check') {
    const source = await verifyCore(resolve(process.argv[2]))
    for (const [name,bytes] of source) {
      const dest = resolve(vendor,name)
      await mkdir(dirname(dest),{recursive:true})
      assert((await lstat(dirname(dest))).isDirectory())
      const stat = await lstat(dest).catch(e => { if (e.code !== 'ENOENT') throw e })
      assert(!stat || stat.isFile())
      await writeFile(dest,bytes)
    }
  }
  await verifyCore(vendor)
  console.log('Verified document core', revision)
}
