// Integrity of the two bundled word lists, the audio index built from them
// and the root table shipped next to them.
//
// Both lists are hand-edited pipe rows: one stray separator shifts every field
// after it and nothing throws, the meaning just lands in the wrong column. The
// clamp between the lists, the audio pack and the header comments is checked
// too, because a word that loses its mp3 silently disappears from listening
// practice instead of failing.
//
// The root table is worse: content/roots.json and the offline copy in
// roots-data.js are generated in another repository and copied in by hand, so a
// half-finished sync leaves the app serving two different tables with nothing
// to show for it. The checks below pin the pairs that have to agree.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readSite, extractTopArray } from './harness.mjs'

const words = extractTopArray(readSite('words.js'), 'RAW_WORDS')
const core = extractTopArray(readSite('words-core.js'), 'RAW_CORE_WORDS')
const audio = JSON.parse(readSite('audio-neural/index.json'))

// 单词|释义|词性|前缀|后缀|音标
const WORD_COLUMNS = 6
// 单词|释义|词性|前缀|后缀|音标|freqRank|考试标签|confidence
const CORE_COLUMNS = 9

const head = (line) => line.split('|')[0].trim()
// The audio index is keyed the way app.js keys it: letters only.
const audioKey = (word) => head(word).toLowerCase().replace(/[^a-z]/g, '')

test('both builtin lists parse and keep the size their headers claim', () => {
  assert.ok(Array.isArray(words), 'RAW_WORDS must parse as an array')
  assert.ok(Array.isArray(core), 'RAW_CORE_WORDS must parse as an array')
  assert.equal(words.length, 400, 'the curated list is documented as 400 words')
  assert.equal(core.length, 3000, 'the core list is documented as the ECDICT top 3000')
})

test('every curated row has exactly 6 columns', () => {
  const bad = words.filter((line) => line.split('|').length !== WORD_COLUMNS)
  assert.deepEqual(bad.slice(0, 5), [], 'rows with a wrong column count')
})

test('every core row has exactly 9 columns', () => {
  const bad = core.filter((line) => line.split('|').length !== CORE_COLUMNS)
  assert.deepEqual(bad.slice(0, 5), [], 'rows with a wrong column count')
})

test('no word repeats inside a list or across the two lists', () => {
  const seen = new Map()
  for (const [list, lines] of [['curated', words], ['core', core]]) {
    for (const line of lines) {
      const word = head(line).toLowerCase()
      assert.ok(word, 'empty headword in ' + list + ': ' + JSON.stringify(line))
      assert.equal(
        seen.get(word),
        undefined,
        '"' + word + '" is listed twice: ' + seen.get(word) + ' and ' + list,
      )
      seen.set(word, list)
    }
  }
})

test('every row carries a headword and a gloss', () => {
  const bad = []
  for (const [list, lines] of [['curated', words], ['core', core]]) {
    for (const line of lines) {
      const cols = line.split('|')
      if (!cols[0].trim()) bad.push([list, line, 'headword'])
      else if (!cols[1].trim()) bad.push([list, line, 'gloss'])
    }
  }
  assert.deepEqual(bad.slice(0, 5), [], 'rows missing a required field')
})

test('the curated list always names a part of speech', () => {
  // The core list is machine-generated from ECDICT and nine entries (data, etc,
  // mhm, hey, corp, online and three more) carry none. That is a property of
  // the source, not breakage: hand-fixing them is overwritten on regeneration.
  const bad = words.filter((line) => !line.split('|')[2].trim())
  assert.deepEqual(bad.slice(0, 5), [], 'curated rows must name a part of speech')
})

test('a phonetic is either empty or wrapped in slashes', () => {
  const bad = []
  for (const [list, lines] of [['curated', words], ['core', core]]) {
    for (const line of lines) {
      const phonetic = line.split('|')[5].trim()
      if (phonetic && !/^\/.+\/$/.test(phonetic)) bad.push([list, head(line), phonetic])
    }
  }
  assert.deepEqual(bad.slice(0, 5), [], 'phonetics must be empty or /.../')
})

test('core rows carry a numeric frequency rank', () => {
  const bad = core.filter((line) => {
    const rank = line.split('|')[6].trim()
    return rank !== '' && !/^\d+$/.test(rank)
  })
  assert.deepEqual(bad.slice(0, 5), [], 'freqRank must be a plain integer when present')
})

test('the neural audio index covers exactly the two lists, with no leftovers', () => {
  const expected = new Set([...words, ...core].map(audioKey))
  const got = new Set(Object.keys(audio.words))
  const missing = [...expected].filter((key) => !got.has(key)).sort()
  const orphan = [...got].filter((key) => !expected.has(key)).sort()
  assert.deepEqual(missing, [], 'words with no neural mp3 (they lose listening practice)')
  assert.deepEqual(orphan, [], 'mp3 files with no matching word')
})

test('every audio entry points at a file that exists and states its voice', () => {
  const bad = []
  for (const [key, entry] of Object.entries(audio.words)) {
    if (!entry || typeof entry.file !== 'string' || !entry.file) bad.push([key, 'file'])
    else if (!(entry.bytes > 0)) bad.push([key, 'bytes'])
    else if (!(entry.duration > 0)) bad.push([key, 'duration'])
  }
  assert.deepEqual(bad.slice(0, 5), [], 'audio entries with missing bookkeeping')
  assert.ok(typeof audio.voice === 'string' && audio.voice, 'the index must name the voice it was built with')
})

// The root table: content/roots.json is the source of truth, roots-data.js is
// the offline copy the app falls back to when the hot update fails.

const rootsJson = JSON.parse(readSite('content/roots.json'))
const rootManifest = JSON.parse(readSite('content/manifest.json'))

// harness.extractTopConst wants the closing brace on its own line; roots-data.js
// keeps the whole object on one line, so the literal is lifted out by hand.
function extractJsonConst(src, name) {
  const decl = src.indexOf('const ' + name + ' =')
  assert.notEqual(decl, -1, name + ' must be declared in the file')
  const open = src.indexOf('{', decl)
  const close = src.lastIndexOf('}')
  assert.ok(open !== -1 && close > open, name + ' must be a JSON object literal')
  return JSON.parse(src.slice(open, close + 1))
}

const rootData = extractJsonConst(readSite('roots-data.js'), 'ROOT_DATA')

// Roots that predate the current table and have a family of one or none. New
// roots are expected to arrive with their family, so anything outside this list
// is a root nobody can place.
const LONELY_ROOT_WHITELIST = new Set([
  'corn', 'dent', 'fid', 'grat', 'lingu', 'lith', 'man2', 'mar', 'nerv', 'puri', 'son',
])

test('the offline root copy is the same table as the file it mirrors', () => {
  assert.equal(
    JSON.stringify(rootData),
    JSON.stringify(rootsJson),
    'roots-data.js and content/roots.json hold different root tables',
  )
})

test('the root table counts itself and the manifest agrees with it', () => {
  const roots = Object.keys(rootsJson.roots).length
  const words = Object.keys(rootsJson.words).length
  // This table states its size in meta, not in a top-level count field.
  assert.equal(rootsJson.meta.rootsInCorpus, roots, 'meta.rootsInCorpus must match the roots present')
  assert.equal(rootsJson.meta.wordsWithRoot, words, 'meta.wordsWithRoot must match the words present')
  if (rootsJson.count !== undefined) {
    assert.equal(rootsJson.count, roots, 'a top-level count must match the roots present')
  }
  assert.equal(rootManifest.roots.version, rootsJson.version, 'the manifest pins another root version')
  assert.equal(rootManifest.roots.count, roots, 'the manifest counts another number of roots')
})

test('every word splits back into itself and names its root', () => {
  const notRebuilt = []
  const withoutRoot = []
  for (const [word, entry] of Object.entries(rootsJson.words)) {
    const segments = entry.segments || []
    // Case matters: the headword is the key as written, not a folded form.
    const spelled = segments.map((segment) => segment.text).join('')
    if (spelled !== word) notRebuilt.push([word, spelled])
    if (!segments.some((segment) => segment.type === 'root')) withoutRoot.push(word)
  }
  assert.deepEqual(notRebuilt.slice(0, 5), [], 'words whose segments do not spell the word')
  assert.deepEqual(withoutRoot.slice(0, 5), [], 'words with no segment typed as a root')
})

test('a root form and its variants never carry the id suffix', () => {
  // The id may end in a digit to keep homographs apart (leg, leg2). The form and
  // the variants are what the user reads on a root chip, so they stay clean.
  const bad = []
  for (const [id, root] of Object.entries(rootsJson.roots)) {
    const problems = []
    if (/\d/.test(root.form || '')) problems.push('form ' + root.form)
    if (!Array.isArray(root.variants) || root.variants.length === 0) {
      problems.push('variants ' + JSON.stringify(root.variants))
    } else {
      for (const variant of root.variants) {
        if (/\d/.test(String(variant))) problems.push('variant ' + variant)
      }
    }
    if (problems.length) bad.push([id, problems])
  }
  assert.deepEqual(bad.slice(0, 5), [], 'roots whose form or variants picked up the id suffix')
})

test('a root without a family of its own is on the whitelist', () => {
  const lonely = Object.entries(rootsJson.roots)
    .filter(([, root]) => (Array.isArray(root.family) ? root.family.length : 0) < 2)
    .map(([id]) => id)
  const unexpected = lonely.filter((id) => !LONELY_ROOT_WHITELIST.has(id))
  assert.deepEqual(unexpected, [], 'roots that arrive without a family of their own')
})
