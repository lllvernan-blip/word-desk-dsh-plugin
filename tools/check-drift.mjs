#!/usr/bin/env node
// Cross-repo drift check (read-only): exits 0 = no drift / no source, 1 = drift, 2 = bad CLI.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_ROOT = join(REPO, 'assets/wd')
const SOURCE_MARKERS = ['dist/content/roots.json', 'tools/build-roots.py']
const LABEL_WIDTH = 26

const COPY_FILES = [
  { label: 'page markup', file: 'index.html' },
  { label: 'app styles', file: 'styles.css' },
  { label: 'app script', file: 'app.js' },
  { label: 'builtin core word list', file: 'words-core.js' },
  { label: 'curated word list', file: 'words.js' },
  { label: 'example sentences', file: 'content/examples.json' },
  { label: 'sensitive word list', file: 'content/sensitive.json' },
  { label: 'extra core words', file: 'content/words-extra.json' },
  { label: 'PWA manifest', file: 'manifest.webmanifest' },
  { label: 'third-party notice', file: 'NOTICE.md' },
  { label: 'icon 192', file: 'icons/icon-192.png' },
  { label: 'icon 512', file: 'icons/icon-512.png' },
  { label: 'maskable icon', file: 'icons/icon-maskable-512.png' },
]

const ROOTS_FILES = [
  { label: 'root table', file: 'content/roots.json', version: d => d.version, payload: d => ({ ...d, version: undefined }) },
  { label: 'root version', file: 'content/manifest.json', version: d => d.roots && d.roots.version, payload: d => ({ ...d, roots: { ...d.roots, version: undefined } }) },
  { label: 'root offline copy', file: 'roots-data.js', version: d => d.version, payload: d => ({ ...d, version: undefined }) },
]

const FORK_FILES = [
  { label: 'platform adapter', file: 'env.js', reason: 'platform-specific audio and integration hooks' },
  { label: 'service worker', file: 'sw.js', reason: 'the plugin caches scene assets and the neural audio set' },
]

const PLUGIN_ONLY_FILES = [
  { label: 'scene dialogue script', file: 'scene.js', reason: 'scene dialogue practice exists only in the plugin' },
  { label: 'scene styles', file: 'scene.css', reason: 'scene practice styles exist only in the plugin' },
]

const SOURCE_ONLY_DIRS = ['content/extension']
const AUDIO_SIDES = { plugin: 'audio-neural', source: 'audio' }

const log = (msg) => process.stdout.write(msg + '\n')
const fail = (msg) => { process.stderr.write('check-drift: ' + msg + '\n'); process.exit(2) }
const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const readText = (p) => readFileSync(p, 'utf8')
const pad = (text, w) => { const s = String(text); return s.length >= w ? s + '  ' : s + ' '.repeat(w - s.length) }

function stable(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']'
  const keys = Object.keys(v).filter(k => v[k] !== undefined).sort()
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}'
}

function differingKeys(a, b) {
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})])
  return [...keys].filter(k => stable(a ? a[k] : undefined) !== stable(b ? b[k] : undefined))
}

function countLines(text) {
  if (!text.length) return 0
  const n = text.split('\n').length
  return text.endsWith('\n') ? n - 1 : n
}

function splitLines(text) {
  const lines = text.split('\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function lineDiff(a, b) {
  const n = a.length, m = b.length
  if (!n) return { inserted: m, deleted: 0, insertedText: b.filter(l => l.trim()).length, deletedText: 0 }
  if (!m) return { inserted: 0, deleted: n, insertedText: 0, deletedText: a.filter(l => l.trim()).length }
  const max = n + m, v = new Int32Array(2 * max + 1), trace = []
  for (let d = 0, done = false; d <= max && !done; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[k - 1 + max] < v[k + 1 + max])) ? v[k + 1 + max] : v[k - 1 + max] + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) { x++; y++ }
      v[k + max] = x
      if (x >= n && y >= m) { done = true; break }
    }
  }
  let x = n, y = m, inserted = 0, deleted = 0, insertedText = 0, deletedText = 0
  for (let d = trace.length - 1; d > 0; d--) {
    const step = trace[d], k = x - y
    const prevK = (k === -d || (k !== d && step[k - 1 + max] < step[k + 1 + max])) ? k + 1 : k - 1
    const prevX = step[prevK + max], prevY = prevX - prevK
    while (x > prevX && y > prevY) { x--; y-- }
    if (x === prevX) { inserted++; if (b[y - 1].trim()) insertedText++; y-- }
    else { deleted++; if (a[x - 1].trim()) deletedText++; x-- }
    x = prevX; y = prevY
  }
  return { inserted, deleted, insertedText, deletedText }
}

function listFiles(dir, base = dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    let st
    try { st = statSync(full) } catch { continue }
    if (st.isDirectory()) out.push(...listFiles(full, base))
    else if (st.isFile()) out.push(relative(base, full).split(sep).join('/'))
  }
  return out.sort()
}

function extractJsonConst(src, name) {
  const decl = src.indexOf('const ' + name + ' =')
  if (decl === -1) throw new Error(name + ' is not declared')
  const open = src.indexOf('{', decl), close = src.lastIndexOf('}')
  if (open === -1 || close <= open) throw new Error(name + ' is not a JSON object literal')
  return JSON.parse(src.slice(open, close + 1))
}

function parseArgs(argv) {
  const options = { source: null }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--source') {
      if (i + 1 >= argv.length) fail('--source needs a path')
      options.source = argv[++i]
    } else if (arg.startsWith('--source=')) {
      options.source = arg.slice('--source='.length)
    } else if (arg === '-h' || arg === '--help') {
      log('usage: node tools/check-drift.mjs [--source <path to word-desk repo>]')
      log('  --source   word-desk source repo (or WORD_DESK_SOURCE, default sibling checkout)')
      process.exit(0)
    } else {
      fail('unknown argument: ' + arg)
    }
  }
  return options
}

function resolveSource(explicit) {
  const fromEnv = process.env.WORD_DESK_SOURCE
  const candidates = explicit ? [resolve(explicit)] : fromEnv ? [resolve(fromEnv)]
    : ['../site', '../word-desk', '../../word-desk', '../../site', '../../../word-desk'].map(p => resolve(REPO, p))
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isDirectory() && SOURCE_MARKERS.every(m => existsSync(join(c, m)))) return c
  }
  return null
}

function checkRootTable(sourceDist, drift, consistent) {
  const pluginVersions = [], versionMismatches = [], payloadMismatches = []
  for (const item of ROOTS_FILES) {
    const pp = join(PLUGIN_ROOT, item.file), sp = join(sourceDist, item.file)
    if (!existsSync(pp) || !existsSync(sp)) continue
    let pd, sd
    try {
      pd = item.file.endsWith('.js') ? extractJsonConst(readText(pp), 'ROOT_DATA') : JSON.parse(readText(pp))
      sd = item.file.endsWith('.js') ? extractJsonConst(readText(sp), 'ROOT_DATA') : JSON.parse(readText(sp))
    } catch (err) {
      drift.push({ item: item.label, file: item.file, detail: 'cannot be parsed: ' + err.message })
      continue
    }
    const pv = item.version(pd), sv = item.version(sd)
    pluginVersions.push({ file: item.file, version: pv })
    if (pv !== sv) versionMismatches.push({ file: item.file, plugin: pv, source: sv })
    const ppay = item.payload(pd), spay = item.payload(sd)
    if (stable(ppay) !== stable(spay)) {
      payloadMismatches.push({ file: item.file, detail: 'differs in ' + (differingKeys(ppay, spay).join(', ') || 'shape') })
    }
  }
  if (versionMismatches.length) {
    const { source: sv, plugin: pv } = versionMismatches[0]
    const dir = sv === pv ? '' : pv > sv ? ' (plugin is newer)' : ' (source is newer)'
    drift.push({ item: 'root table version', file: versionMismatches.map(m => m.file).join(', '), detail: `source ${sv} vs plugin ${pv}${dir}` })
  }
  for (const m of payloadMismatches) drift.push({ item: 'root table payload', file: m.file, detail: m.detail })
  const pVals = [...new Set(pluginVersions.map(e => e.version))]
  if (pVals.length > 1) {
    drift.push({ item: 'root table version', file: 'plugin side', detail: 'the plugin copies disagree: ' + pluginVersions.map(e => `${e.file}=${e.version}`).join(', ') })
  } else if (pluginVersions.length === ROOTS_FILES.length && !versionMismatches.length) {
    consistent.push({ item: 'root table', file: pluginVersions.map(e => e.file).join(', '), detail: 'version ' + pVals[0] })
  }
}

function main() {
  const source = resolveSource(parseArgs(process.argv.slice(2)).source)
  log('cross-repo drift check')
  log('  plugin  ' + PLUGIN_ROOT)
  if (!source) {
    log('  source  not found\n\nThe word-desk source repo is not here, so nothing can be compared.\nPass its path with --source <path> or set WORD_DESK_SOURCE.\nSkipping; nothing to report.')
    return 0
  }
  log('  source  ' + source + '\n')

  const sourceDist = join(source, 'dist')
  const consistent = [], drift = [], forks = []

  for (const item of COPY_FILES) {
    const pp = join(PLUGIN_ROOT, item.file), sp = join(sourceDist, item.file)
    if (!existsSync(pp)) { drift.push({ item: item.label, file: item.file, detail: 'missing on the plugin side' }); continue }
    if (!existsSync(sp)) { drift.push({ item: item.label, file: item.file, detail: 'missing in the source repo' }); continue }
    const pt = readText(pp), st = readText(sp)
    if (pt === st) consistent.push({ item: item.label, file: item.file, detail: pt.length + ' B' })
    else drift.push({ item: item.label, file: item.file, detail: 'sha256 ' + sha256(pt).slice(0, 12) + ' vs ' + sha256(st).slice(0, 12) })
  }

  checkRootTable(sourceDist, drift, consistent)

  for (const item of FORK_FILES) {
    const pp = join(PLUGIN_ROOT, item.file), sp = join(sourceDist, item.file)
    if (!existsSync(pp) || !existsSync(sp)) { drift.push({ item: item.label, file: item.file, detail: 'present on one side only' }); continue }
    const pl = splitLines(readText(pp)), sl = splitLines(readText(sp)), d = lineDiff(sl, pl)
    forks.push({ item: item.label, file: item.file, detail: `${sl.length} -> ${pl.length} lines, ${d.inserted + d.deleted} changed (${d.insertedText + d.deletedText} of them carry text)`, reason: item.reason })
  }

  for (const item of PLUGIN_ONLY_FILES) {
    const pp = join(PLUGIN_ROOT, item.file)
    if (!existsSync(pp)) drift.push({ item: item.label, file: item.file, detail: 'missing on the plugin side' })
    else forks.push({ item: item.label, file: item.file, detail: countLines(readText(pp)) + ' lines, plugin only', reason: item.reason })
  }

  const pAudio = join(PLUGIN_ROOT, AUDIO_SIDES.plugin), sAudio = join(sourceDist, AUDIO_SIDES.source)
  if (existsSync(pAudio) && existsSync(sAudio)) {
    const pi = JSON.parse(readText(join(pAudio, 'index.json'))), si = JSON.parse(readText(join(sAudio, 'index.json')))
    const mp3s = pi.packs?.length ? 0 : listFiles(join(pAudio, 'words')).filter(f => f.endsWith('.mp3')).length
    forks.push({
      item: 'pronunciation audio', file: `${AUDIO_SIDES.plugin}/ vs ${AUDIO_SIDES.source}/`,
      detail: `plugin ${pi.packs?.length ? pi.packs.length + " internal shards" : mp3s + " mp3 files"} (${Object.keys(pi.words || {}).length} words), source ${(si.packs || []).length} byte-range packs (${Object.keys(si.words || {}).length} words)`,
      reason: 'two separate audio implementations',
    })
  }

  const pFiles = listFiles(PLUGIN_ROOT), sFiles = listFiles(sourceDist)
  const variantFiles = [...new Set([...pFiles, ...sFiles].filter(f => f.startsWith('content/pronunciation/')))]
  for (const file of variantFiles) {
    const pp = join(PLUGIN_ROOT, file), sp = join(sourceDist, file)
    if (!existsSync(pp) || !existsSync(sp)) drift.push({ item: 'sense pronunciation', file, detail: 'missing in one distribution' })
    else if (sha256(readFileSync(pp)) !== sha256(readFileSync(sp))) drift.push({ item: 'sense pronunciation', file, detail: 'bytes differ across distributions' })
    else consistent.push({ item: 'sense pronunciation', file, detail: statSync(pp).size + ' B' })
  }
  const accounted = new Set([...COPY_FILES, ...ROOTS_FILES, ...FORK_FILES].map(i => i.file).concat(variantFiles))
  for (const f of listFiles(sourceDist)) {
    if (!f.startsWith(AUDIO_SIDES.source + '/') && !SOURCE_ONLY_DIRS.some(d => f.startsWith(d + '/')) && !accounted.has(f)) {
      drift.push({ item: 'unlisted upstream file', file: f, detail: 'no copy on the plugin side' })
    }
  }
  const knownPlugin = new Set([...accounted, ...PLUGIN_ONLY_FILES.map(i => i.file)])
  for (const f of listFiles(PLUGIN_ROOT)) {
    if (!f.startsWith(AUDIO_SIDES.plugin + '/') && !knownPlugin.has(f)) {
      forks.push({ item: 'plugin-only file', file: f, detail: 'no upstream counterpart, not in the fork list', reason: 'reported for awareness only' })
    }
  }

  log(`consistent (${consistent.length})`)
  log(consistent.length ? consistent.map(e => '  ok    ' + pad(e.item, LABEL_WIDTH) + pad(e.file, 46) + e.detail).join('\n') : '  (none)')
  log(`\ndrift (${drift.length})`)
  log(drift.length ? drift.map(e => '  DRIFT ' + pad(e.item, LABEL_WIDTH) + pad(e.file, 46) + e.detail).join('\n') : '  (none)')
  log(`\nintentional fork (${forks.length})`)
  log(forks.length ? forks.map(e => '  fork  ' + pad(e.item, LABEL_WIDTH) + pad(e.file, 46) + e.detail + (e.reason ? '\n        ' + e.reason : '')).join('\n') : '  (none)')
  log('')
  if (!drift.length) { log('result: no drift. Nothing was changed; this script only reads.'); return 0 }
  log(`result: ${drift.length} drift finding(s). Nothing was changed; this script only reads.\nDecide whether to bring the source repo's dist up to date; this script does not sync.`)
  return 1
}

process.exitCode = main()
