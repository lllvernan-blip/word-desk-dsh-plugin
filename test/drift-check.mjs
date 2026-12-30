// The drift checker's own behaviour, exercised against a synthetic source repo.
//
// The script's contract is worth pinning down on its own: three kinds of
// finding, an exit code per outcome, and a skip (not a failure) when the
// source repo is not on this machine. The fixture below is a throwaway
// directory that mirrors the plugin's own assets, so the test needs nothing
// from a real word-desk checkout and stays green on CI.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = join(ROOT, 'tools/check-drift.mjs')
const SITE = join(ROOT, 'assets/wd')

// Every file the checker compares verbatim or field by field. The fixture
// mirrors them so a clean run really is clean.
const MIRRORED = [
  'words-core.js',
  'words.js',
  'content/examples.json',
  'content/sensitive.json',
  'content/words-extra.json',
  'content/roots.json',
  'content/manifest.json',
  'roots-data.js',
  'manifest.webmanifest',
  'NOTICE.md',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'app.js',
  'env.js',
  'styles.css',
  'index.html',
  'sw.js',
  ...readdirSync(join(SITE,'content/pronunciation')).map(n => 'content/pronunciation/'+n),
]

/** Build a throwaway source repo that mirrors the plugin's own assets. */
function makeSource() {
  const dir = mkdtempSync(join(tmpdir(), 'drift-fixture-'))
  for (const file of MIRRORED) {
    const target = join(dir, 'dist', file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(SITE, file), target)
  }
  // The marker that tells the checker "this is a word-desk checkout".
  mkdirSync(join(dir, 'tools'), { recursive: true })
  writeFileSync(join(dir, 'tools/build-roots.py'), 'VERSION = "0"\n')
  return dir
}

function run(args) {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })
    return { code: 0, stdout }
  } catch (error) {
    return { code: error.status, stdout: error.stdout || '' }
  }
}

test('a source repo that matches the plugin exactly reports no drift', () => {
  const source = makeSource()
  try {
    const result = run(['--source', source])
    assert.equal(result.code, 0, 'a clean comparison must exit 0')
    assert.match(result.stdout, /drift \(0\)/, 'no drift may be reported')
    assert.match(result.stdout, /result: no drift/)
  } finally {
    rmSync(source, { recursive: true, force: true })
  }
})

test('a root table at another version is reported as drift and fails the run', () => {
  const source = makeSource()
  try {
    const path = join(source, 'dist/content/roots.json')
    const table = JSON.parse(readFileSync(path, 'utf8'))
    table.version = '2026.11.28.1'
    writeFileSync(path, JSON.stringify(table, null, 2))

    const result = run(['--source', source])
    assert.equal(result.code, 1, 'drift must exit 1')
    assert.match(result.stdout, /DRIFT root table version/)
    assert.match(result.stdout, /2026\.11\.28\.1/, 'the source version has to be named')
    assert.match(result.stdout, /2026\.11\.28\.2/, 'the plugin version has to be named')
  } finally {
    rmSync(source, { recursive: true, force: true })
  }
})

test('a file that differs only in the plugin counts as drift', () => {
  const source = makeSource()
  try {
    writeFileSync(join(source, 'dist/words-core.js'), 'a completely different word list\n')

    const result = run(['--source', source])
    assert.equal(result.code, 1, 'drift must exit 1')
    assert.match(result.stdout, /DRIFT builtin core word list/)
  } finally {
    rmSync(source, { recursive: true, force: true })
  }
})

test('a file the two repos implement separately is a fork, not an error', () => {
  const source = makeSource()
  try {
    writeFileSync(join(source, 'dist/env.js'), 'the source repo has its own platform adapter\n')

    const result = run(['--source', source])
    assert.equal(result.code, 0, 'a fork must not fail the run')
    assert.match(result.stdout, /fork {2}platform adapter/)
    assert.match(result.stdout, /drift \(0\)/, 'a fork must not be counted as drift')
  } finally {
    rmSync(source, { recursive: true, force: true })
  }
})

test('a source repo that is not on this machine is skipped, not failed', () => {
  const result = run(['--source', join(tmpdir(), 'drift-fixture-does-not-exist')])
  assert.equal(result.code, 0, 'a missing source repo must exit 0')
  assert.match(result.stdout, /source {2}not found/)
  assert.match(result.stdout, /Skipping/)
})

test('the command line is checked before anything is compared', () => {
  const result = run(['--nonsense'])
  assert.equal(result.code, 2, 'a bad argument must exit 2')
})

for (const filename of ['app.js', 'styles.css', 'index.html']) {
  test('shared file cannot diverge: ' + filename, () => {
    const source = makeSource()
    try {
      writeFileSync(join(source, 'dist', filename), 'changed upstream, plugin not regenerated')
      const result = run(['--source', source])
      assert.equal(result.code, 1)
      assert.ok(result.stdout.includes(filename))
      assert.match(result.stdout, /DRIFT/)
    } finally {
      rmSync(source, { recursive: true, force: true })
    }
  })
}
