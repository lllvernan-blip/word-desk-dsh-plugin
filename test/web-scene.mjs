// Behaviour of the scene library's pure logic: word-form matching, the
// "did they actually say it" accounting, and the review-set merge.
//
// The bundling is the point here. scene.js keeps these as top-level functions
// inside an IIFE, so the suite lifts them out and runs them together with their
// real dependencies instead of restating the rules.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readSite, extractTopFunction, extractConstLine, extractTopConst, makeSandbox, assemble, plain } from './harness.mjs'

const src = readSite('scene.js')
const sandbox = makeSandbox()
vm.runInContext(assemble([
  extractConstLine(src, 'str'),
  extractConstLine(src, 'REVIEW_VERSION'),
  extractTopConst(src, 'IRREGULAR_FORMS'),
  extractTopFunction(src, 'wordForms'),
  extractTopFunction(src, 'usedInText'),
  extractTopFunction(src, 'userTextOf'),
  extractTopFunction(src, 'sceneSaidCount'),
  extractTopFunction(src, 'sceneTotal'),
  extractTopFunction(src, 'sceneComplete'),
  extractTopFunction(src, 'sceneHasDialog'),
  extractTopFunction(src, 'sceneEngaged'),
  extractTopFunction(src, 'normalizeWords'),
  extractTopFunction(src, 'normalizeReview'),
  extractTopFunction(src, 'mergeReviewItems'),
  'this.api = { wordForms, usedInText, userTextOf, sceneSaidCount, sceneTotal,'
  + ' sceneComplete, sceneHasDialog, sceneEngaged, normalizeWords, normalizeReview, mergeReviewItems };',
]), sandbox)

const api = sandbox.api

test('the scene helpers all lifted out of the bundle', () => {
  for (const name of ['wordForms', 'usedInText', 'sceneSaidCount', 'sceneComplete', 'mergeReviewItems']) {
    assert.equal(typeof api[name], 'function', name + ' must be extractable from scene.js')
  }
})

test('inflection matching does not invent forms the word never takes', () => {
  const car = api.wordForms('car')
  // "+ed"/"+es" on a bare consonant stem produced card/cares before; a car is
  // not a card, and matching it inflated the said-count.
  assert.ok(!car.includes('card'), 'car must not match card')
  assert.ok(!car.includes('cares'), 'car must not match cares')
  assert.ok(car.includes('cars') && car.includes('car'))
})

test('inflection matching still covers the regular English rules', () => {
  const care = api.wordForms('care')
  assert.ok(care.includes('cared'), 'silent-e verbs take +d')
  assert.ok(care.includes('caring'), 'silent-e verbs drop the e before +ing')
  const watch = api.wordForms('watch')
  assert.ok(watch.includes('watches'), 'sibilant stems take +es')
  const box = api.wordForms('box')
  assert.ok(box.includes('boxes'), 'x stems take +es')
  const toy = api.wordForms('toy')
  assert.ok(toy.includes('toys'), 'vowel+y keeps the y')
})

test('irregular forms are reachable from the base word', () => {
  assert.ok(api.usedInText('He went home early.', 'go'), 'go must match went')
  assert.ok(api.usedInText('She has already eaten.', 'eat'), 'eat must match eaten')
  assert.ok(api.usedInText('They bought two.', 'buy'), 'buy must match bought')
})

test('whole-word matching never fires on a longer word', () => {
  assert.equal(api.usedInText('I like cards.', 'car'), false, 'card must not satisfy car')
  assert.equal(api.usedInText('This is a category.', 'cat'), false, 'category must not satisfy cat')
  assert.equal(api.usedInText('I have a cat.', 'cat'), true)
  assert.equal(api.usedInText('', 'cat'), false, 'empty text says nothing')
  assert.equal(api.usedInText('cat', ''), false, 'empty word matches nothing')
})

test('a scene completes only when every word was said unprompted', () => {
  const scene = { words: [{ word: 'cat' }, { word: 'dog' }], chats: [{ role: 'user', text: 'I have a cat.' }] }
  assert.equal(api.sceneTotal(scene), 2)
  assert.equal(api.sceneSaidCount(scene), 1)
  assert.equal(api.sceneComplete(scene), false)
  scene.chats.push({ role: 'user', text: 'And a dog, too.' })
  assert.equal(api.sceneSaidCount(scene), 2)
  assert.equal(api.sceneComplete(scene), true)
})

test('a word the teacher supplied in a rephrase does not count as said', () => {
  const scene = {
    words: [{ word: 'bird' }, { word: 'nest' }],
    chats: [
      { role: 'user', text: 'There is a nest.', viaRephrase: false },
      { role: 'user', text: 'A bird flew by.', viaRephrase: true },
    ],
  }
  assert.equal(api.sceneSaidCount(scene), 1, 'only the unprompted sentence counts')
  assert.equal(api.sceneComplete(scene), false)
})

test('an empty scene is never complete', () => {
  assert.equal(api.sceneTotal(null), 0)
  assert.equal(api.sceneComplete(null), false)
  assert.equal(api.sceneComplete({ words: [], chats: [] }), false)
  assert.equal(api.sceneSaidCount({ words: [{ word: 'cat' }], chats: [] }), 0)
})

test('dialogue means the user spoke or the teacher answered, not just the opening', () => {
  assert.equal(api.sceneHasDialog({ chats: [{ role: 'assistant', text: 'hi', opening: true }] }), false)
  assert.equal(api.sceneHasDialog({ chats: [{ role: 'user', text: 'hi' }] }), true)
  assert.equal(api.sceneHasDialog({ chats: [{ role: 'assistant', text: 'try again' }] }), true)
  assert.equal(api.sceneHasDialog({}), false)
})

test('a scene counts as engaged once anything was attempted', () => {
  assert.equal(api.sceneEngaged({ chats: [{ role: 'user', text: 'hi' }] }), true)
  assert.equal(api.sceneEngaged({ chats: [], rephrased: true }), true)
  assert.equal(api.sceneEngaged({ chats: [{ role: 'assistant', text: 'hi', opening: true }] }), false)
  assert.equal(api.sceneEngaged(null), false)
})

test('normalizeWords trims, dedupes case-insensitively and drops junk', () => {
  assert.deepEqual(plain(api.normalizeWords(['cat', 'Cat', ' cat ', 'dog'])), [
    { word: 'cat', zh: '' },
    { word: 'dog', zh: '' },
  ])
  assert.deepEqual(plain(api.normalizeWords([{ word: ' Cat ', zh: '猫' }, { word: '', zh: 'x' }])), [
    { word: 'Cat', zh: '猫' },
  ])
  assert.equal(api.normalizeWords(null).length, 0)
  assert.equal(api.normalizeWords([{ zh: '没有单词' }]).length, 0)
})

test('normalizeReview refuses data it cannot trust instead of emptying it', () => {
  assert.equal(api.normalizeReview(null).length, 0, 'no saved data means an empty set')
  assert.equal(api.normalizeReview([1, 2]), null, 'a bare array is not this format')
  assert.equal(api.normalizeReview({ version: 99, items: [] }), null, 'wrong version must not be read')
  const out = api.normalizeReview({
    version: 1,
    items: [{ word: ' cat ', at: '5' }, { word: '   ' }, null, { word: 'dog', scene: 'pets' }],
  })
  assert.equal(out.length, 2, 'blank and null entries are dropped')
  assert.deepEqual(plain(out[0]), { word: 'cat', zh: '', scene: '', sceneId: '', at: 5 })
  assert.equal(out[1].scene, 'pets')
})

test('mergeReviewItems keeps the newest record per word and sorts newest first', () => {
  const merged = api.mergeReviewItems([
    { word: 'cat', at: 10 },
    { word: 'Cat', at: 30, scene: 'pets' },
    { word: 'dog', at: 20 },
    { word: '', at: 99 },
  ])
  assert.equal(merged.length, 2, 'one record per word, blanks ignored')
  assert.equal(merged[0].word, 'Cat', 'newest first')
  assert.equal(merged[0].scene, 'pets', 'the newer record wins')
  assert.equal(merged[1].word, 'dog')
  assert.equal(merged[0].at, 30)
})
