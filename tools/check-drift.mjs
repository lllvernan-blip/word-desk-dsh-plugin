#!/usr/bin/env node
/**
 * Cross-repo drift check: this plugin against the word-desk source repo.
 *
 * The plugin ships copies of files that are generated in the word-desk source
 * repo (word lists, root table, examples, icons). Nothing records when a copy
 * was taken, so an upstream change reaches the plugin unnoticed and the symptom
 * shows up much later as a word that will not load or a root table that
 * disagrees with itself.
 *
 * The result is split into three buckets:
 *
 *   consistent  the copy is byte-identical to its upstream file
 *   drift       the copy should be identical but is not
 *   fork        the two sides differ on purpose; reported, never failed on
 *
 * Read-only. The script writes nothing, syncs nothing and touches no file in
 * either repo. Drift is reported; whether to bring the source repo's dist up to
 * date is a decision left to the person running it.
 *
 * Exit code: 0 = no drift (also when the source repo is not here), 1 = drift
 * found, 2 = bad command line.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_ROOT = join(REPO, 'assets/wd')
const SOURCE_MARKERS = ['dist/content/roots.json', 'tools/build-roots.py']

/** Files copied verbatim from the source repo's dist/. */
const COPY_FILES = [
  { label: 'builtin core word list', file: 'words-core.js' },
  { label: 'curated word list', file: 'words.js' },
  { label: 'example sentences', file: 'content/examples.json' },
  { label: 'sensitive word list', file: 'content/sensitive.json' },
  { label: 'extra core words', file: 'content/words-extra.json' },
  { label: 'PWA manifest', file: 'manifest.webmanifest' },
  { label: 'icon 192', file: 'icons/icon-192.png' },
  { label: 'icon 512', file: 'icons/icon-512.png' },
  { label: 'maskable icon', file: 'icons/icon-maskable-512.png' },
]

/**
 * The root table travels as three files that have to agree on one version
 * number. Each is compared field by field so a report can say what moved, not
 * just that the bytes moved.
 */
const ROOTS_FILES = [
  {
    label: 'root table',
    file: 'content/roots.json',
    version: (data) => data.version,
    payload: (data) => ({ ...data, version: undefined }),
  },
  {
    label: 'root version',
    file: 'content/manifest.json',
    version: (data) => data.roots && data.roots.version,
    payload: (data) => ({ ...data, roots: { ...data.roots, version: undefined } }),
  },
  {
    label: 'root offline copy',
    file: 'roots-data.js',
    version: (data) => data.version,
    payload: (data) => ({ ...data, version: undefined }),
  },
]

/** Files the two repos implement separately. Reported, never failed on. */
const FORK_FILES = [
  { label: 'app script', file: 'app.js', reason: 'the plugin adds scene practice and its own view wiring' },
  { label: 'app styles', file: 'styles.css', reason: 'the plugin adds scene practice styles' },
  { label: 'page markup', file: 'index.html', reason: 'the plugin adds the scene view markup' },
  { label: 'service worker', file: 'sw.js', reason: 'the plugin caches scene assets and the neural audio set' },
]

/** Plugin files with no counterpart in the source repo's dist/. */
const PLUGIN_ONLY_FILES = [
  { label: 'scene dialogue script', file: 'scene.js', reason: 'scene dialogue practice exists only in the plugin' },
  { label: 'scene styles', file: 'scene.css', reason: 'scene practice styles exist only in the plugin' },
]

/** Source repo directories the plugin deliberately does not ship. */
const SOURCE_ONLY_DIRS = ['content/extension']

/** The two pronunciation implementations: one file per word vs byte-range packs. */
const AUDIO_SIDES = { plugin: 'audio-neural', source: 'audio' }

const LABEL_WIDTH = 26

function log(message) {
  process.stdout.write(message + '\n')
}

function usage() {
  log('usage: node tools/check-drift.mjs [--source <path to word-desk repo>]')
  log('')
  log('  --source   the word-desk source repo to compare against.')
  log('             Also read from WORD_DESK_SOURCE.')
  log('             Default: a word-desk checkout next to this repo.')
}

function fail(message) {
  process.stderr.write('check-drift: ' + message + '\n')
  process.exit(2)
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

/** Stable stringify, so two payloads that differ only in key order compare equal. */
function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']'
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort()
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}'
}

/** Names the top-level fields that differ, so a report can point at the cause. */
function differingKeys(a, b) {
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})])
  const out = []
  for (const key of keys) {
    if (stable(a ? a[key] : undefined) !== stable(b ? b[key] : undefined)) out.push(key)
  }
  return out
}

function countLines(text) {
  if (text.length === 0) return 0
  const lines = text.split('\n').length
  return text.endsWith('\n') ? lines - 1 : lines
}

/** Lines of a text, without the empty tail a trailing newline leaves behind. */
function splitLines(text) {
  const lines = text.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * The diff between two line arrays, Myers' greedy algorithm with the edit
 * script recovered by backtracking. Returns how many lines were inserted and
 * deleted, and how many of those carry content (blank lines are counted apart
 * so a reformatted file does not look like a rewritten one).
 */
function lineDiff(a, b) {
  const n = a.length
  const m = b.length
  if (n === 0) return { inserted: m, deleted: 0, insertedText: b.filter((l) => l.trim() !== '').length, deletedText: 0 }
  if (m === 0) return { inserted: 0, deleted: n, insertedText: 0, deletedText: a.filter((l) => l.trim() !== '').length }

  const max = n + m
  const offset = max
  const v = new Int32Array(2 * max + 1)
  const trace = []
  let done = false
  for (let d = 0; d <= max && !done; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x
      if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
        x = v[k + 1 + offset]
      } else {
        x = v[k - 1 + offset] + 1
      }
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[k + offset] = x
      if (x >= n && y >= m) {
        done = true
        break
      }
    }
  }

  // Walk the edit script back to the start: each step is one diagonal run
  // followed by a single insertion or deletion.
  let x = n
  let y = m
  let inserted = 0
  let deleted = 0
  let insertedText = 0
  let deletedText = 0
  for (let d = trace.length - 1; d > 0; d--) {
    const step = trace[d]
    const k = x - y
    const prevK =
      k === -d || (k !== d && step[k - 1 + offset] < step[k + 1 + offset]) ? k + 1 : k - 1
    const prevX = step[prevK + offset]
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      x--
      y--
    }
    if (x === prevX) {
      inserted++
      if (b[y - 1].trim() !== '') insertedText++
      y--
    } else {
      deleted++
      if (a[x - 1].trim() !== '') deletedText++
      x--
    }
    x = prevX
    y = prevY
  }
  return { inserted, deleted, insertedText, deletedText }
}

/** Every file under a directory, as paths relative to it. */
function listFiles(dir, base = dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listFiles(full, base))
    else if (entry.isFile()) out.push(relative(base, full).split(sep).join('/'))
  }
  return out.sort()
}

function readText(path) {
  return readFileSync(path, 'utf8')
}

/** The JSON object assigned to a top-level const in a script file. */
function extractJsonConst(src, name) {
  const decl = src.indexOf('const ' + name + ' =')
  if (decl === -1) throw new Error(name + ' is not declared')
  const open = src.indexOf('{', decl)
  const close = src.lastIndexOf('}')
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
      usage()
      process.exit(0)
    } else {
      fail('unknown argument: ' + arg)
    }
  }
  return options
}

/** The source repo to compare against, or null when it is not around. */
function resolveSource(explicit) {
  const fromEnv = process.env.WORD_DESK_SOURCE
  const candidates = []
  if (explicit) candidates.push(resolve(explicit))
  else if (fromEnv) candidates.push(resolve(fromEnv))
  else {
    // A worktree lives one level deeper than the repo it belongs to, so look
    // a few levels up for a sibling checkout of the source repo. Inside the
    // word-desk kit the site repo sits at ../site rather than ../word-desk.
    candidates.push(resolve(REPO, '../site'))
    candidates.push(resolve(REPO, '../word-desk'))
    candidates.push(resolve(REPO, '../../word-desk'))
    candidates.push(resolve(REPO, '../../site'))
    candidates.push(resolve(REPO, '../../../word-desk'))
  }
  for (const candidate of candidates) {
    if (!existsSync(candidate) || !statSync(candidate).isDirectory()) continue
    if (SOURCE_MARKERS.every((marker) => existsSync(join(candidate, marker)))) return candidate
  }
  return null
}

function pad(text, width) {
  const value = String(text)
  return value.length >= width ? value + '  ' : value + ' '.repeat(width - value.length)
}

/**
 * The three root-table files carry one version number between them. Each file
 * is compared against its upstream twin, and the versions are also compared
 * against each other, because a half-finished sync shows up as one file left
 * behind rather than as a version that disagrees everywhere.
 */
function checkRootTable(sourceDist, drift, consistent) {
  const pluginVersions = []
  const sourceVersions = []
  const versionMismatches = []
  const payloadMismatches = []

  for (const item of ROOTS_FILES) {
    const pluginPath = join(PLUGIN_ROOT, item.file)
    const sourcePath = join(sourceDist, item.file)
    if (!existsSync(pluginPath) || !existsSync(sourcePath)) continue
    let pluginData
    let sourceData
    try {
      pluginData = item.file.endsWith('.js')
        ? extractJsonConst(readText(pluginPath), 'ROOT_DATA')
        : JSON.parse(readText(pluginPath))
      sourceData = item.file.endsWith('.js')
        ? extractJsonConst(readText(sourcePath), 'ROOT_DATA')
        : JSON.parse(readText(sourcePath))
    } catch (error) {
      drift.push({ item: item.label, file: item.file, detail: 'cannot be parsed: ' + error.message })
      continue
    }
    const pluginVersion = item.version(pluginData)
    const sourceVersion = item.version(sourceData)
    pluginVersions.push({ file: item.file, version: pluginVersion })
    sourceVersions.push({ file: item.file, version: sourceVersion })
    if (pluginVersion !== sourceVersion) {
      versionMismatches.push({
        file: item.file,
        plugin: pluginVersion,
        source: sourceVersion,
      })
    }
    const pluginPayload = item.payload(pluginData)
    const sourcePayload = item.payload(sourceData)
    if (stable(pluginPayload) !== stable(sourcePayload)) {
      payloadMismatches.push({
        file: item.file,
        detail: 'differs in ' + (differingKeys(pluginPayload, sourcePayload).join(', ') || 'shape'),
      })
    }
  }

  if (versionMismatches.length > 0) {
    // One table, one version number: it moves together or it is out of sync.
    const sourceVersion = versionMismatches[0].source
    const pluginVersion = versionMismatches[0].plugin
    const direction =
      sourceVersion === pluginVersion ? '' :
      pluginVersion > sourceVersion ? ' (plugin is newer)' : ' (source is newer)'
    drift.push({
      item: 'root table version',
      file: versionMismatches.map((mismatch) => mismatch.file).join(', '),
      detail: 'source ' + sourceVersion + ' vs plugin ' + pluginVersion + direction,
    })
  }
  for (const mismatch of payloadMismatches) {
    drift.push({ item: 'root table payload', file: mismatch.file, detail: mismatch.detail })
  }

  // The plugin's own three copies have to name the same version.
  const pluginVersionValues = [...new Set(pluginVersions.map((entry) => entry.version))]
  if (pluginVersionValues.length > 1) {
    drift.push({
      item: 'root table version',
      file: 'plugin side',
      detail: 'the plugin copies disagree: ' + pluginVersions.map((e) => e.file + '=' + e.version).join(', '),
    })
  } else if (pluginVersions.length === ROOTS_FILES.length && versionMismatches.length === 0) {
    consistent.push({
      item: 'root table',
      file: pluginVersions.map((entry) => entry.file).join(', '),
      detail: 'version ' + pluginVersionValues[0],
    })
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const source = resolveSource(options.source)

  log('cross-repo drift check')
  log('  plugin  ' + PLUGIN_ROOT)
  if (!source) {
    log('  source  not found')
    log('')
    log('The word-desk source repo is not here, so nothing can be compared.')
    log('Pass its path with --source <path> or set WORD_DESK_SOURCE.')
    log('Skipping; nothing to report.')
    return 0
  }
  log('  source  ' + source)
  log('')

  const sourceDist = join(source, 'dist')
  const consistent = []
  const drift = []
  const forks = []

  // 1. Files copied verbatim.
  for (const item of COPY_FILES) {
    const pluginPath = join(PLUGIN_ROOT, item.file)
    const sourcePath = join(sourceDist, item.file)
    if (!existsSync(pluginPath)) {
      drift.push({ item: item.label, file: item.file, detail: 'missing on the plugin side' })
      continue
    }
    if (!existsSync(sourcePath)) {
      drift.push({ item: item.label, file: item.file, detail: 'missing in the source repo' })
      continue
    }
    const pluginText = readText(pluginPath)
    const sourceText = readText(sourcePath)
    if (pluginText === sourceText) {
      consistent.push({ item: item.label, file: item.file, detail: pluginText.length + ' B' })
    } else {
      drift.push({
        item: item.label,
        file: item.file,
        detail: 'sha256 ' + sha256(pluginText).slice(0, 12) + ' vs ' + sha256(sourceText).slice(0, 12),
      })
    }
  }

  // 2. The root table: version number and the rest of the payload.
  checkRootTable(sourceDist, drift, consistent)

  // 3. Files the two repos implement on their own.
  for (const item of FORK_FILES) {
    const pluginPath = join(PLUGIN_ROOT, item.file)
    const sourcePath = join(sourceDist, item.file)
    if (!existsSync(pluginPath) || !existsSync(sourcePath)) {
      drift.push({ item: item.label, file: item.file, detail: 'present on one side only' })
      continue
    }
    const pluginLines = splitLines(readText(pluginPath))
    const sourceLines = splitLines(readText(sourcePath))
    const diff = lineDiff(sourceLines, pluginLines)
    forks.push({
      item: item.label,
      file: item.file,
      detail:
        sourceLines.length + ' -> ' + pluginLines.length +
        ' lines, ' + (diff.inserted + diff.deleted) + ' changed' +
        ' (' + (diff.insertedText + diff.deletedText) + ' of them carry text)',
      reason: item.reason,
    })
  }

  // 4. Plugin files with no upstream counterpart.
  for (const item of PLUGIN_ONLY_FILES) {
    const pluginPath = join(PLUGIN_ROOT, item.file)
    if (!existsSync(pluginPath)) {
      drift.push({ item: item.label, file: item.file, detail: 'missing on the plugin side' })
      continue
    }
    forks.push({
      item: item.label,
      file: item.file,
      detail: countLines(readText(pluginPath)) + ' lines, plugin only',
      reason: item.reason,
    })
  }

  // 5. The two pronunciation implementations.
  const pluginAudioDir = join(PLUGIN_ROOT, AUDIO_SIDES.plugin)
  const sourceAudioDir = join(sourceDist, AUDIO_SIDES.source)
  if (existsSync(pluginAudioDir) && existsSync(sourceAudioDir)) {
    const pluginIndex = JSON.parse(readText(join(pluginAudioDir, 'index.json')))
    const sourceIndex = JSON.parse(readText(join(sourceAudioDir, 'index.json')))
    const pluginMp3s = listFiles(join(pluginAudioDir, 'words')).filter((f) => f.endsWith('.mp3')).length
    const sourcePacks = (sourceIndex.packs || []).length
    forks.push({
      item: 'pronunciation audio',
      file: AUDIO_SIDES.plugin + '/ vs ' + AUDIO_SIDES.source + '/',
      detail:
        'plugin ' + pluginMp3s + ' mp3 files (' + Object.keys(pluginIndex.words || {}).length + ' words), ' +
        'source ' + sourcePacks + ' byte-range packs (' + Object.keys(sourceIndex.words || {}).length + ' words)',
      reason: 'two separate audio implementations',
    })
  }

  // 6. Anything upstream that has no copy on the plugin side yet.
  const accounted = new Set([
    ...COPY_FILES.map((item) => item.file),
    ...ROOTS_FILES.map((item) => item.file),
    ...FORK_FILES.map((item) => item.file),
  ])
  const sourceFiles = listFiles(sourceDist).filter(
    (file) => !file.startsWith(AUDIO_SIDES.source + '/') && !SOURCE_ONLY_DIRS.some((dir) => file.startsWith(dir + '/')),
  )
  for (const file of sourceFiles) {
    if (accounted.has(file)) continue
    drift.push({ item: 'unlisted upstream file', file, detail: 'no copy on the plugin side' })
  }

  // 7. Plugin files the script does not know about.
  const knownPluginFiles = new Set([
    ...COPY_FILES.map((item) => item.file),
    ...ROOTS_FILES.map((item) => item.file),
    ...FORK_FILES.map((item) => item.file),
    ...PLUGIN_ONLY_FILES.map((item) => item.file),
  ])
  const pluginFiles = listFiles(PLUGIN_ROOT).filter(
    (file) => !file.startsWith(AUDIO_SIDES.plugin + '/'),
  )
  for (const file of pluginFiles.filter((entry) => !knownPluginFiles.has(entry))) {
    forks.push({
      item: 'plugin-only file',
      file,
      detail: 'no upstream counterpart, not in the fork list',
      reason: 'reported for awareness only',
    })
  }

  log('consistent (' + consistent.length + ')')
  for (const entry of consistent) {
    log('  ok    ' + pad(entry.item, LABEL_WIDTH) + pad(entry.file, 46) + entry.detail)
  }
  if (consistent.length === 0) log('  (none)')

  log('')
  log('drift (' + drift.length + ')')
  for (const entry of drift) {
    log('  DRIFT ' + pad(entry.item, LABEL_WIDTH) + pad(entry.file, 46) + entry.detail)
  }
  if (drift.length === 0) log('  (none)')

  log('')
  log('intentional fork (' + forks.length + ')')
  for (const entry of forks) {
    log('  fork  ' + pad(entry.item, LABEL_WIDTH) + pad(entry.file, 46) + entry.detail)
    if (entry.reason) log('        ' + entry.reason)
  }
  if (forks.length === 0) log('  (none)')

  log('')
  if (drift.length === 0) {
    log('result: no drift. Nothing was changed; this script only reads.')
    return 0
  }
  log('result: ' + drift.length + ' drift finding(s). Nothing was changed; this script only reads.')
  log('Decide whether to bring the source repo\'s dist up to date; this script does not sync.')
  return 1
}

process.exitCode = main()
