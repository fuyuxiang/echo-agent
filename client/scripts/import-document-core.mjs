import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

// Update only after reviewing the exporting server commit, manifest and lockfile.
const revision = 'b4b9b26589acd7862c522ab4cc460ca39df8f47e'
const digest = 'b3b96265a5470bfec09d1c8cd659155f8a65e82a0bde4e69d5c4fb0a907fb3e0'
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
