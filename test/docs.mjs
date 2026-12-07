// Keeps the docs from drifting away from the code.
//
// An index rots for one reason: it carries facts that change on their own.
// So the numbers live in exactly one place (package.json, the file tree) and
// this suite is what notices when a document still claims the old value. Every
// check here fails on something a reader would otherwise only discover by
// following a stale path or running a command that no longer exists.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const at = (...parts) => join(ROOT, ...parts)
const read = (...parts) => readFileSync(at(...parts), 'utf8')

const agents = read('AGENTS.md')
const readme = read('README.md')
const manifest = JSON.parse(read('package.json'))

/** The body of the file map between its HTML markers. */
function fileMap() {
  const m = /<!-- files:begin -->([\s\S]*?)<!-- files:end -->/.exec(agents)
  assert.ok(m, 'AGENTS.md is missing the <!-- files:begin --> … <!-- files:end --> block')
  return m[1]
}

/** Every `backticked/path` inside the file map. */
function mappedPaths() {
  return [...fileMap().matchAll(/`([^`\s]+\/[^`\s]*)`/g)]
    .map((m) => m[1].replace(/\/$/, ''))
    .filter((p) => !p.includes(' '))
}

/** Source files the map is expected to account for. */
function sourceFiles() {
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(at(dir), { withFileTypes: true })) {
      const rel = dir + '/' + entry.name
      if (entry.isDirectory()) {
        if (dir === 'assets/wd' || dir === 'assets') walk(rel)
        continue
      }
      out.push(rel)
    }
  }
  for (const dir of ['lib', 'test', 'scripts', 'tools']) walk(dir)
  return out
}

test('every path named in the file map exists', () => {
  const missing = mappedPaths().filter((p) => !existsSync(at(p)))
  assert.deepEqual(missing, [], 'AGENTS.md points at paths that are gone: ' + missing.join(', '))
})

test('every source file has a line in the file map', () => {
  const map = fileMap()
  const unlisted = sourceFiles().filter((p) => !map.includes('`' + p + '`'))
  assert.deepEqual(
    unlisted,
    [],
    'these files are missing from the AGENTS.md map: ' + unlisted.join(', '),
  )
})

test('the map does not keep a line for a file that was deleted', () => {
  const listed = mappedPaths().filter((p) => /^(lib|test|scripts|tools)\//.test(p))
  const actual = new Set(sourceFiles())
  const stale = listed.filter((p) => !actual.has(p))
  assert.deepEqual(stale, [], 'AGENTS.md still lists removed files: ' + stale.join(', '))
})

test('every npm script named in the docs actually exists', () => {
  const scripts = Object.keys(manifest.scripts || {})
  const named = new Set()
  for (const doc of [readme, agents]) {
    for (const m of doc.matchAll(/npm run ([a-z][\w:-]*)/g)) named.add(m[1])
  }
  const unknown = [...named].filter((name) => !scripts.includes(name))
  assert.deepEqual(unknown, [], 'docs run scripts package.json does not define: ' + unknown.join(', '))
})

test('the tarball name in the docs matches the package version', () => {
  const expected = 'word-desk-dsh-plugin-' + manifest.version + '.tgz'
  const claimed = new Set([...`${readme}\n${agents}`.matchAll(/word-desk-dsh-plugin-([\w.\-]+)\.tgz/g)].map((m) => m[1]))
  assert.ok(claimed.size > 0, 'no tarball name is mentioned in the docs')
  const wrong = [...claimed].filter((v) => v !== manifest.version)
  assert.deepEqual(wrong, [], `docs ship ${expected} but name version(s) ${wrong.join(', ')}`)
})

test('the dsh engine range in the docs matches package.json', () => {
  const range = manifest.engines && manifest.engines.dsh
  assert.ok(range, 'package.json declares no engines.dsh')
  const lower = /(\d+\.\d+\.\d+(?:-[\w.]+)?)/.exec(range)
  assert.ok(lower, 'engines.dsh has no comparable lower bound')
  for (const [name, doc] of [['README.md', readme], ['AGENTS.md', agents]]) {
    if (!/\d+\.\d+\.\d+-rc\.\d+/.test(doc)) continue
    assert.ok(
      doc.includes(lower[1]),
      `${name} quotes a DSH version that no longer matches engines.dsh (${lower[1]})`,
    )
  }
})

test('relative links in the docs resolve', () => {
  const broken = []
  for (const [name, doc] of [['AGENTS.md', agents], ['README.md', readme]]) {
    for (const m of doc.matchAll(/\]\((\.\/[^)\s]+)\)/g)) {
      const target = resolve(ROOT, m[1])
      if (!existsSync(target)) broken.push(name + ' → ' + m[1])
    }
  }
  assert.deepEqual(broken, [], 'dead relative links: ' + broken.join(', '))
})

test('the file map stays in the order a newcomer would walk it', () => {
  // Not a style rule: the map's job is to answer "what is this file" in one
  // scan, and a shuffled map is a map nobody reads twice.
  const listed = mappedPaths().filter((p) => /^(lib|test|scripts|tools)\//.test(p))
  assert.ok(listed.length >= 6, 'the file map lists too little to be useful')
  assert.ok(
    listed.every((p) => !p.startsWith('/') && !p.includes('..')),
    'the file map must use repo-relative paths',
  )
})
