// Integrity of the two bundled word lists, the audio index built from them
// and the root table shipped next to them.
//
// Both lists are hand-edited pipe rows: one stray separator shifts every field
// after it and nothing throws, the meaning just lands in the wrong column. The
// clamp between the lists, the audio pack and the header comments is checked
// too, because a word that loses its mp3 is no longer playable
// practice instead of failing.
//
// The root table is worse: content/roots.json and the offline copy in
// roots-data.js are generated in another repository and copied in by hand, so a
// half-finished sync leaves the app serving two different tables with nothing
// to show for it. The checks below pin the pairs that have to agree.
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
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

test('core rows keep corrected glosses for still/mean and retain noise entries for lookup', () => {
  const byWord = new Map(core.map((line) => [head(line).toLowerCase(), line.split('|')]))
  const still = byWord.get('still')
  const mean = byWord.get('mean')
  assert.ok(still && still.length === CORE_COLUMNS)
  assert.ok(still[1].includes('仍然') && still[1].includes('静止的'), 'still should carry primary glosses')
  assert.ok(mean && mean.length === CORE_COLUMNS)
  assert.ok(mean[1].includes('意思是') && mean[1].includes('打算'), 'mean should carry primary glosses')
  for (const w of ['erm', 'john', 'david', 'paul', 'george', 'peter']) {
    assert.ok(byWord.has(w), w + ' must remain in RAW_CORE_WORDS for lookup/audio/SRS continuity')
  }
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
  assert.deepEqual(missing, [], 'words with no playable local mp3')
  assert.deepEqual(orphan, [], 'mp3 files with no matching word')
})

test('every slot belongs to an exact in-bounds independent MP3 in the shipped shards', () => {
  const dir = new URL('../assets/wd/audio-neural/', import.meta.url)
  assert.equal(audio.version, 2)
  assert.equal(audio.codec, 'mp3')
  assert.equal(audio.sampleRate, 24000)
  assert.ok(typeof audio.voice === 'string' && audio.voice, 'source voice provenance is retained')
  assert.deepEqual(readdirSync(dir).sort(), ['index.json', ...audio.packs].sort(), 'audio folder holds no unindexed leftovers')
  const packs = audio.packs.map(name => {
    assert.match(name, /^pack-slim-[0-9]{3}\.bin$/)
    return readFileSync(new URL(name, dir))
  })
  const ends = packs.map(() => 0)
  for (const [word, slot] of Object.entries(audio.words)) {
    assert.ok(Array.isArray(slot) && slot.length === 3 && slot.every(Number.isSafeInteger), word)
    const [p, offset, count] = slot
    assert.equal(ends[p], offset, word + ' is missing, overlaps, or leaves a gap')
    const bytes = packs[p].subarray(offset, offset + count)
    assert.ok(count > 0 && bytes.length === count, word + ' is out of bounds')
    assert.equal(bytes[0], 0xff, word + ' must start with an MP3 frame sync')
    assert.equal(bytes[1] & 0xfe, 0xf2, word + ' must be MPEG-2 layer III')
    ends[p] += count
  }
  assert.deepEqual(ends, packs.map(pack => pack.length), 'no pack contains unaccounted bytes')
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

test('tracked shared mirror stamp covers byte-exact UI and sense recordings, even without the web checkout', () => {
  const base = new URL('../assets/wd/', import.meta.url)
  const media = 'content/pronunciation/'
  const expected = ['app.js','index.html','styles.css', ...readdirSync(new URL(media, base)).map(f => media + f)].sort()
  const stamp = JSON.parse(readFileSync(new URL('../tools/mirror-hashes.json', import.meta.url)))
  assert.deepEqual(Object.keys(stamp).sort(), expected)
  for (const name of expected) assert.equal(createHash('sha256').update(readFileSync(new URL(name,base))).digest('hex'), stamp[name], name)
})

test('bundled sense recordings have source, PD-self attribution and matching notices', () => {
  const manifest = JSON.parse(readSite('content/pronunciation/sources.json'))
  assert.equal(manifest.length,4)
  const notice = readFileSync(new URL('../NOTICE.md', import.meta.url), 'utf8')
  const licenses = readFileSync(new URL('../THIRD_PARTY_LICENSES.md', import.meta.url), 'utf8')
  assert.match(notice,/\]\(\.\/THIRD_PARTY_LICENSES\.md#分义项发音试点\)/)
  for (const entry of manifest) {
    assert.equal(entry.attribution,'Dvortygirl')
    assert.equal(entry.license,'Public domain (PD-self)')
    assert.ok(licenses.includes(entry.sourceUrl), entry.sourceUrl)
    assert.equal(createHash('sha256').update(readFileSync(new URL('../assets/wd/content/pronunciation/'+entry.name, import.meta.url))).digest('hex'),entry.sha256)
  }
})
