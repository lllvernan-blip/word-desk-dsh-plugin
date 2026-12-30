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

// Shared memory only: no user IndexedDB/localStorage and no browser network.
function memoryStorage() {
  const data = new Map()
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, String(v)), removeItem: (k) => data.delete(k) }
}
function memoryLocks() {
  let chain = Promise.resolve()
  return { request(_name, fn) { const next = chain.then(fn); chain = next.catch(() => {}); return next } }
}
function memoryIDB() {
  const rows = new Map(['kv', 'srs', 'userWords', 'events'].map((s) => [s, new Map()]))
  let chain = Promise.resolve(), hold = null
  const idb = {
    rows,
    pauseWrite() {
      let release, started
      const gate = new Promise((r) => { release = r })
      const reached = new Promise((r) => { started = r })
      hold = { gate, started }
      return { release, reached }
    },
    open() {
      const req = {}
      queueMicrotask(() => { req.result = db; req.onsuccess() })
      return req
    },
  }
  const db = {
    objectStoreNames: { contains: () => true },
    transaction(names, mode) {
      const writable = mode === 'readwrite', paused = writable ? hold : null
      if (writable) hold = null
      let pending = 0, begun = false, aborted = false, finish, local
      const done = new Promise((r) => { finish = r })
      const operations = []
      const tx = {
        abort() { aborted = true; tx.error = new Error('aborted'); tx.onabort?.(); finish() },
        objectStore(name) {
          const request = (fn) => {
            const req = {}; pending++
            const run = () => queueMicrotask(() => {
              if (aborted) return
              req.result = fn(local.get(name)); req.onsuccess?.(); pending--
              complete()
            })
            if (begun) run(); else operations.push(run)
            return req
          }
          return {
            getAll: () => request((store) => [...store.values()].map((row) => structuredClone(row))),
            get: (key) => request((store) => structuredClone(store.get(key))),
            put: (row) => request((store) => { store.set(row.key ?? row.lower ?? row.word ?? row.id, structuredClone(row)) }),
            delete: (key) => request((store) => store.delete(key)),
            clear: () => request((store) => store.clear()),
          }
        },
      }
      let completing = false
      const complete = () => {
        if (pending || aborted || completing) return
        completing = true
        setImmediate(async () => {
          if (paused) { paused.started(); await paused.gate }
          if (aborted) return
          if (writable) for (const [name, store] of local) rows.set(name, store)
          tx.oncomplete?.(); finish()
        })
      }
      const begin = () => {
        local = new Map([...rows].map(([name, store]) => [name, new Map([...store].map(([k, v]) => [k, structuredClone(v)]))]))
        begun = true; operations.forEach((run) => run()); complete()
        return done
      }
      chain = chain.then(begin)
      return tx
    },
  }
  return idb
}
function storagePage(shared, id) {
  const app = readSite('app.js')
  const notices = [], events = [], listeners = {}
  const clock = shared.clock || { now: 100000 }
  const sb = makeSandbox({
    localStorage: shared.storage, indexedDB: shared.idb,
    navigator: shared.locks ? { locks: shared.locks } : {},
    Date: class extends Date { static now() { return clock.now } },
    uid: (() => { let seq = 0; return () => id + '-' + (++seq) })(),
    window: { dispatchEvent: (e) => events.push(e), WordDeskScenes: shared.scenes, addEventListener: (name, fn) => { listeners[name] = fn } },
    // pagehide hands the scene module its chance to write, as env.js does for the real page.
    flushDraft() { if (shared.scenes && shared.scenes.flush) shared.scenes.flush() }, clearPlayingState() {}, stopSpeaking() {},
    $: () => null, location: { reload: () => events.push({ type: 'reload' }) },
    snapshotLocalState: () => ({}), restoreLocalState() {}, rollbackBackupWrites() {}, track() {},
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail } },
    toast: (text) => notices.push(text),
    setTimeout(fn, ms) { if (ms === 5000 && shared.heartbeats) shared.heartbeats[0] = fn; return 1 }, clearTimeout() {},
    pruneStoredEvents() {}, sanitizeBackupSettings: (x) => x, normalizeDaily: (x) => x || {}, esc: (x) => String(x),
    isPlainObject: (x) => x && typeof x === 'object', normalizeEnglish: (x) => x,
    dateKey: () => '2026-12-09', makeWord: (x) => x,
    ENV: { mode: 'plugin' }, document: {hidden:false}, VOICE: {}, FEATURES: {}, BUILTIN_VERSION: 'test', DAILY_NEW_MAX: 15,
  })
  const persistence = app.slice(app.indexOf('const WRITER_LEASE_KEY'), app.indexOf('/* ---------- 词缀拆解'))
  vm.runInContext([
    "const LS_PREFIX='wtp.ls.', DB_NAME='wtp.db.v3', CONFIG={maxEvents:1200}, BACKUP_SCHEMA=1;",
    "let srsMap={}, settings={}, stats={}, daily={}, wrongBook=[], blockedOrder=[], blockedWords=new Set(), markLog={}, markReportAt={}, userWords=[], remoteWords=[], pasteList=null, events=[], contentInfo={};",
    /^const DB = \(\(\) => \{[\s\S]*?^\}\)\(\);/m.exec(app)[0],
    persistence,
    /^  window.addEventListener\('pagehide'.*$/m.exec(app)[0],
    /^const FSRS = \(\(\) => \{[\s\S]*?^\}\)\(\);/m.exec(app)[0],
    extractTopFunction(app, 'normalizeSrsRecord'), extractTopFunction(app, 'normalizeWrongEntry'),
    extractTopFunction(app, 'buildProgressPayload'), extractTopFunction(app, 'clearAllLocalData'), extractTopFunction(app, 'applyBackup'), extractTopFunction(app, 'applyBackupWrites'),
    extractTopFunction(app, 'parseBackup'), extractTopFunction(app, 'normalizePendingKV'), extractTopFunction(app, 'mergeLocalDraft'), extractTopFunction(app, 'backupPreviewHTML'),
    'this.api={DB, loadState, ensureWriter, releaseWriterLease, saveKV, flushKV, saveSrs, buildProgressPayload, parseBackup, backupPreviewHTML, clearAllLocalData, applyBackup, pendingKV, pendingSrs,'
    + ' setSrs(r){srsMap[r.word]=r}, getSrs(){return srsMap}, setStats(v){stats=v}, getStats(){return stats}, setDaily(v){daily=v}, getDaily(){return daily}};',
  ].join('\n'), sb)
  return { ...sb.api, notices, events, pagehide: () => listeners.pagehide() }
}

// The part of the scene module's public surface that a page talks to. flushNow,
// persistLibrary and hasUnsaved are the shipped code. reloadStore stands in by the
// shipped contract: its real body needs normalizeLibrary and the legacy migration,
// and without unsaved in-memory content it re-reads the library from the store and
// reports what it could not read.
function sceneStorage(storeApi, library) {
  const notices = { removed: 0 }
  const sb = makeSandbox({
    window: { WordDeskStore: storeApi },
    document: { querySelectorAll: () => [{ remove: () => notices.removed++ }] },
    state: { storageFails: 0 },
  })
  vm.runInContext([
    extractConstLine(src, 'LIB_KEY'), extractConstLine(src, 'clone'), extractConstLine(src, 'store'), extractConstLine(src, 'cache'),
    'let persistChain=Promise.resolve(), draftTimer=null;',
    extractTopFunction(src, 'persistLibrary'), extractTopFunction(src, 'flushNow'), extractTopFunction(src, 'loadLibrary'),
    /^function clearUnsavedNotice.*$/m.exec(src)[0],
    `cache.loaded=true; cache.readState='ok'; cache.library=clone(${JSON.stringify(library || { scenes: [{ id: 'draft', draft: 'keep me', chats: [] }] })});`,
    'this.reloadStandIn = async () => {'
    + ' if (cache.dirty || state.storageFails > 0) return { state: cache.readState, error: cache.readError };'
    + ' const raw = await store().get(LIB_KEY);'
    + ' const ok = !!raw && raw.version === 1 && Array.isArray(raw.scenes) && !!raw.migration && typeof raw.migration === "object" && !Array.isArray(raw.migration);'
    + ' if (ok) { cache.library = clone(raw); cache.loaded = true; cache.readState = "ok"; cache.readError = ""; }'
    + ' else { cache.readState = "failed"; cache.readError = "unrecognized-format"; cache.loaded = false; }'
    + ' return { state: cache.readState, error: cache.readError };'
    + '};',
    `this.api={cache, persistLibrary, flushNow, loadLibrary, flush: flushNow, exportDraft: ${/^  exportDraft: (.*),$/m.exec(src)?.[1] || '() => undefined'},`
    + ` hasUnsaved: ${/^  hasUnsaved: (.*)$/m.exec(src)[1]}, reloadStore: reloadStandIn};`,
  ].join('\n'), sb)
  return { ...sb.api, notices }
}

const sceneLibrary = (draft, updatedAt) => ({ version: 1, updatedAt: updatedAt || 0, migration: { doneAt: 0, sources: { v1: null, v2: null } },
  scenes: [{ id: 'draft', title: 'Draft', words: [], chats: [], draft }] })

// A page whose scene module reads and writes that page's own kv store.
async function scenePage(shared, id, library) {
  const storeApi = {}, scene = sceneStorage(storeApi, library)
  const page = storagePage(Object.assign({}, shared, { scenes: scene }), id)
  Object.assign(storeApi, {
    get: (key) => page.DB.getStrict('kv', key),
    set: (key, value) => { page.saveKV(key, value); return page.flushKV().then((ok) => ok !== false) },
  })
  await page.loadState()
  return Object.assign(page, { scene })
}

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

for (const backend of ['ls', 'idb']) {
  test(`${backend}: a yielded page never takes over and keeps KV/SRS drafts for export`, async () => {
    const shared = { storage: memoryStorage(), idb: backend === 'idb' ? memoryIDB() : undefined, locks: memoryLocks() }
    const a = storagePage(shared, 'a'), b = storagePage(shared, 'b')
    await a.loadState(); a.ensureWriter()
    await b.loadState()
    b.saveKV('stats', { answered: 7 })
    b.setSrs({ word: 'cat', due: 123 })
    assert.equal(await b.saveSrs(b.getSrs().cat), false)
    assert.equal(await b.flushKV(), false)
    a.releaseWriterLease()
    assert.equal(await b.flushKV(), false, 'yield is permanent until refresh, not a reload-and-drop success')
    assert.deepEqual(plain(b.pendingKV.stats), { answered: 7 })
    assert.equal(b.pendingSrs.has('cat'), true)
    assert.deepEqual(plain((await b.buildProgressPayload()).data.srs), [{ word: 'cat', due: 123 }])
    assert.ok(b.notices.some((text) => /刷新/.test(text)), 'the user must be told to export and refresh')
  })

  test(`${backend}: every refused DB mutation rejects rather than claiming success`, async () => {
    const shared = { storage: memoryStorage(), idb: backend === 'idb' ? memoryIDB() : undefined }
    const a = storagePage(shared, 'a'), b = storagePage(shared, 'b')
    await a.loadState(); a.ensureWriter(); await a.DB.put('kv', { key: 'keep', value: 42 })
    await b.loadState()
    for (const write of [() => b.DB.put('kv', { key: 'keep', value: 0 }), () => b.DB.del('kv', 'keep'), () => b.DB.clear('kv')]) {
      await assert.rejects(write, /刷新|只读|写权/)
      assert.equal(await a.DB.getStrict('kv', 'keep'), 42)
    }
  })

  test(`${backend}: missed storage events and a removed lease cannot revive an old snapshot`, async () => {
    const shared = { storage: memoryStorage(), idb: backend === 'idb' ? memoryIDB() : undefined, clock: { now: 100000 } }
    const a = storagePage(shared, 'a')
    await a.loadState(); a.ensureWriter()
    await a.DB.put('kv', { key: 'sceneLibrary.v1', value: 'old' })
    a.saveKV('sceneLibrary.v1', 'draft')
    shared.clock.now += 30000
    const b = storagePage(shared, 'b')
    await b.loadState()
    await b.DB.put('kv', { key: 'sceneLibrary.v1', value: 'new' })
    b.releaseWriterLease() // No storage event reaches a, and the foreign lease is now gone.
    assert.equal(await a.flushKV(), false)
    assert.equal(a.pendingKV['sceneLibrary.v1'], 'draft')
    assert.equal(await b.DB.getStrict('kv', 'sceneLibrary.v1'), 'new')
  })

  test(`${backend}: an expired own lease refuses a stale page even before another writer appears`, async () => {
    const shared = { storage: memoryStorage(), idb: backend === 'idb' ? memoryIDB() : undefined, clock: { now: 100000 } }
    const a = storagePage(shared, 'a')
    await a.loadState(); a.ensureWriter(); shared.clock.now += 30000
    a.saveKV('stats', { answered: 2 })
    assert.equal(await a.flushKV(), false)
    assert.equal(a.pendingKV.stats.answered, 2)
  })

  test(`${backend}: first single-page boot and normal writes still persist`, async () => {
    const page = storagePage({ storage: memoryStorage(), idb: backend === 'idb' ? memoryIDB() : undefined }, 'single')
    await page.loadState()
    page.saveKV('stats', { answered: 1 })
    assert.equal(await page.flushKV(), true)
    assert.equal((await page.DB.getStrict('kv', 'stats')).answered, 1)
    await page.DB.del('kv', 'stats')
    assert.equal(await page.DB.getStrict('kv', 'stats'), null)
    await page.DB.clear('kv')
  })
}

test('IDB: the native write lock covers transaction completion, not just the lease check', async () => {
  const idb = memoryIDB(), locks = memoryLocks(), clock = { now: 100000 }
  const shared = { storage: memoryStorage(), idb, locks, clock }
  const a = storagePage(shared, 'a')
  await a.loadState()
  const paused = idb.pauseWrite()
  const writing = a.DB.put('kv', { key: 'stats', value: 'new' })
  await paused.reached
  let acquired = false
  const contender = locks.request('wtp.db.v3:write', () => { acquired = true })
  await new Promise((resolve) => setImmediate(resolve))
  try { assert.equal(acquired, false, 'no other writer may enter before the IDB commit') }
  finally { paused.release(); await writing; await contender }
  clock.now += 30000
  const b = storagePage(shared, 'b')
  await b.loadState()
  // A must refuse after B claims the expired lease, even without a storage event.
  b.ensureWriter()
  await b.DB.put('kv', { key: 'stats', value: 'newer' })
  a.saveKV('stats', 'stale')
  assert.equal(await a.flushKV(), false)
  assert.equal(await b.DB.getStrict('kv', 'stats'), 'newer')
})

test('a running single page renews its lease while idle, without reviving a released page', async () => {
  const shared = { storage: memoryStorage(), clock: { now: 100000 }, heartbeats: [] }
  const page = storagePage(shared, 'idle')
  await page.loadState()
  for (let i = 0; i < 6; i++) { shared.clock.now += 5000; await Promise.all(shared.heartbeats.map((fn) => fn())) }
  page.saveKV('stats', { answered: 1 })
  assert.equal(await page.flushKV(), true)
  page.releaseWriterLease()
  await Promise.all(shared.heartbeats.map((fn) => fn()))
  assert.equal(page.ensureWriter(), false)
})

test('pagehide finishes a legitimate queued save before releasing the lease', async () => {
  const page = storagePage({ storage: memoryStorage() }, 'page')
  await page.loadState(); page.saveKV('stats', { answered: 3 }); page.pagehide()
  await new Promise((r) => setImmediate(r))
  assert.equal((await page.DB.getStrict('kv', 'stats'))?.answered, 3)
  assert.equal(page.ensureWriter(), false)
})

test('overlapping flushes both report a rejected write and keep its queued draft', async () => {
  const locks = memoryLocks(), page = storagePage({ storage: memoryStorage(), locks }, 'page')
  await page.loadState()
  let release
  const gate = new Promise((r) => { release = r })
  const held = locks.request('wtp.db.v3:write', () => gate)
  page.saveKV('sceneLibrary.v1', { draft: 'unsaved' })
  const first = page.flushKV(), second = page.flushKV()
  await new Promise((r) => setImmediate(r))
  page.releaseWriterLease(); release(); await held
  assert.equal(await first, false)
  assert.equal(await second, false)
  assert.equal(page.pendingKV['sceneLibrary.v1'].draft, 'unsaved')
})

test('progress export includes unsaved scene and arbitrary KV drafts without requiring a write', async () => {
  const scene = sceneStorage({ get() {}, set: async () => false })
  const page = storagePage({ storage: memoryStorage(), scenes: scene }, 'page')
  await page.loadState(); page.releaseWriterLease()
  page.saveKV('sceneReview.v1', { items: ['cat'] })
  const payload = await page.buildProgressPayload()
  assert.ok(payload.data.pendingKV, 'the backup must carry drafts that never reached disk')
  assert.deepEqual(plain(payload.data.pendingKV), { 'sceneReview.v1': { items: ['cat'] } })
  assert.equal(payload.data.sceneLibrary.scenes[0].draft, 'keep me')
  payload.data.sceneLibrary.scenes[0].draft = 'changed exported copy'
  assert.equal(scene.cache.library.scenes[0].draft, 'keep me')
})

test('denied wipe and backup import cannot discard pending drafts or erase fallback data', async () => {
  const storage = memoryStorage(), shared = { storage }
  const a = storagePage(shared, 'a'), b = storagePage(shared, 'b')
  await a.loadState(); await a.DB.put('kv', { key: 'keep', value: 42 }); await b.loadState()
  b.saveKV('stats', { answered: 8 })
  await b.clearAllLocalData()
  assert.equal(b.pendingKV.stats?.answered, 8)
  assert.equal(await a.DB.getStrict('kv', 'keep'), 42)
  await assert.rejects(() => b.applyBackup({}), /刷新|只读|写权/)
  assert.equal(b.pendingKV.stats?.answered, 8)
})

for (const backend of ['ls', 'idb']) {
  test(`${backend}: backup import on a new page brings back unsaved KV drafts and the scene library`, async () => {
    const shared = { storage: memoryStorage(), idb: backend === 'idb' ? memoryIDB() : undefined }
    // The page that lost its write right: the scene edit and the KV draft exist only in memory.
    const stale = await scenePage(shared, 'stale', sceneLibrary('unsaved edit'))
    await stale.DB.put('kv', { key: 'sceneLibrary.v1', value: sceneLibrary('as saved') })
    stale.releaseWriterLease()
    stale.saveKV('sceneReview.v1', { items: ['cat'] })
    const payload = plain(await stale.buildProgressPayload())
    assert.deepEqual(payload.data.pendingKV, { 'sceneReview.v1': { items: ['cat'] } })
    assert.equal(payload.data.sceneLibrary.scenes[0].draft, 'unsaved edit')

    // The same browser after a reload: none of that reached disk yet.
    const fresh = await scenePage(shared, 'fresh', sceneLibrary('as saved'))
    assert.equal(await fresh.DB.getStrict('kv', 'sceneReview.v1'), null)
    await fresh.applyBackup(fresh.parseBackup(payload))
    assert.deepEqual(plain(await fresh.DB.getStrict('kv', 'sceneReview.v1')), { items: ['cat'] })
    assert.equal((await fresh.DB.getStrict('kv', 'sceneLibrary.v1')).scenes[0].draft, 'unsaved edit')
    // The import reloads the page, and the unload flush writes the in-memory library,
    // so memory must already hold what was imported.
    fresh.pagehide()
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(fresh.scene.cache.library.scenes[0].draft, 'unsaved edit')
    assert.equal((await fresh.DB.getStrict('kv', 'sceneLibrary.v1')).scenes[0].draft, 'unsaved edit')
  })
}

test('backup import keeps higher stats and daily counts on the new page even when the backup holds them as drafts', async () => {
  const shared = { storage: memoryStorage() }
  const stale = storagePage(shared, 'stale')
  await stale.loadState()
  stale.setStats({ answered: 4 }); stale.setDaily({ '2026-12-09': { answers: 4 } })
  stale.saveKV('stats', stale.getStats()); stale.saveKV('daily', stale.getDaily()); stale.releaseWriterLease()
  const payload = plain(await stale.buildProgressPayload())
  assert.deepEqual(payload.data.pendingKV.stats, { answered: 4 })
  const fresh = storagePage(shared, 'fresh')
  await fresh.loadState()
  fresh.setStats({ answered: 9 }); fresh.setDaily({ '2026-12-09': { answers: 9 } })
  await fresh.DB.put('kv', { key: 'stats', value: { answered: 9 } })
  await fresh.DB.put('kv', { key: 'daily', value: { '2026-12-09': { answers: 9 } } })
  await fresh.applyBackup(fresh.parseBackup(payload))
  assert.equal((await fresh.DB.getStrict('kv', 'stats')).answered, 9)
  assert.equal((await fresh.DB.getStrict('kv', 'daily'))['2026-12-09'].answers, 9)
})

test('backup import keeps a scene library the page saved after the backup was taken', async () => {
  const fresh = await scenePage({ storage: memoryStorage() }, 'fresh', sceneLibrary('newer here'))
  await fresh.DB.put('kv', { key: 'sceneLibrary.v1', value: sceneLibrary('newer here', Date.now() + 60000) })
  const backup = { app: 'word-desk', schemaVersion: 1, exportedAt: new Date().toISOString(), data: { sceneLibrary: sceneLibrary('from the backup') } }
  await fresh.applyBackup(fresh.parseBackup(backup))
  assert.equal((await fresh.DB.getStrict('kv', 'sceneLibrary.v1')).scenes[0].draft, 'newer here')
  assert.equal(fresh.scene.cache.library.scenes[0].draft, 'newer here')
  assert.ok(fresh.notices.some((text) => /场景库没恢复：本机有更新或没保存的场景/.test(text)), 'the result says the scene library was left alone')
})

test('backup import keeps a scene draft the page has not saved yet', async () => {
  const fresh = await scenePage({ storage: memoryStorage() }, 'fresh', sceneLibrary('unsaved edit'));
  fresh.scene.cache.library.scenes[0].draft = 'unsaved edit';
  fresh.scene.cache.dirty = true;
  const backup = { app: 'word-desk', schemaVersion: 1, exportedAt: new Date().toISOString(), data: { sceneLibrary: sceneLibrary('from the backup') } };
  await fresh.applyBackup(fresh.parseBackup(backup));
  assert.equal((await fresh.DB.getStrict('kv', 'sceneLibrary.v1')).scenes[0].draft, 'unsaved edit');
  assert.equal(fresh.scene.cache.library.scenes[0].draft, 'unsaved edit');
  assert.ok(fresh.notices.some((text) => /场景库没恢复：本机有更新或没保存的场景/.test(text)), 'the unsaved draft wins over the backup');
});

test('backup import does not install a scene library the scene module cannot read', async () => {
  const fresh = await scenePage({ storage: memoryStorage() }, 'fresh', sceneLibrary('kept'))
  await fresh.DB.put('kv', { key: 'sceneLibrary.v1', value: sceneLibrary('kept') })
  const backup = { app: 'word-desk', schemaVersion: 1, exportedAt: new Date().toISOString(),
    data: { pendingKV: { 'sceneReview.v1': { items: ['cat'] } }, sceneLibrary: { version: 1, scenes: 'not a list' } } }
  await fresh.applyBackup(fresh.parseBackup(backup))
  assert.equal((await fresh.DB.getStrict('kv', 'sceneLibrary.v1')).scenes[0].draft, 'kept')
  assert.equal(fresh.scene.cache.library.scenes[0].draft, 'kept')
  assert.deepEqual(plain(await fresh.DB.getStrict('kv', 'sceneReview.v1')), { items: ['cat'] }, 'an unreadable library must not block the other drafts')
  assert.ok(fresh.notices.some((text) => /场景库没恢复：备份里的场景库读不出来/.test(text)), 'the result says the scene library was not installed')
})

test('backup import merges local marks by entry time and keeps device probes local', async () => {
  const fresh = storagePage({ storage: memoryStorage() }, 'fresh');
  await fresh.loadState();
  await fresh.DB.put('kv', { key: 'markLog', value: { q1: { count: 1, firstAt: '2026-01-01T00:00:00.000Z', lastAt: '2026-01-01T00:00:00.000Z' } } });
  await fresh.DB.put('kv', { key: 'audioProbe', value: { local: true } });
  const backup = { app: 'word-desk', schemaVersion: 1, exportedAt: new Date().toISOString(),
    data: { pendingKV: { markLog: { q1: { count: 2, firstAt: '2026-01-01T00:00:00.000Z', lastAt: '2026-01-02T00:00:00.000Z' } },
      audioProbe: { remote: true }, 'sceneReview.v1': { version: 1, items: [{ word: 'cat', at: 5 }] } } } };
  await fresh.applyBackup(fresh.parseBackup(backup));
  assert.equal((await fresh.DB.getStrict('kv', 'markLog')).q1.count, 2, 'the newer backed-up mark wins');
  assert.deepEqual(plain(await fresh.DB.getStrict('kv', 'audioProbe')), { local: true }, 'device probe does not travel');
  assert.equal((await fresh.DB.getStrict('kv', 'sceneReview.v1')).items[0].word, 'cat', 'a key the page lacks still comes back');
});

test('backup import keeps a newer local mark instead of an older backed-up one', async () => {
  const fresh = storagePage({ storage: memoryStorage() }, 'fresh');
  await fresh.loadState();
  await fresh.DB.put('kv', { key: 'markLog', value: { q1: { count: 5, firstAt: '2026-01-03T00:00:00.000Z', lastAt: '2026-01-03T00:00:00.000Z' } } });
  const backup = { app: 'word-desk', schemaVersion: 1, exportedAt: new Date().toISOString(),
    data: { pendingKV: { markLog: { q1: { count: 1, firstAt: '2026-01-01T00:00:00.000Z', lastAt: '2026-01-01T00:00:00.000Z' } } } } };
  await fresh.applyBackup(fresh.parseBackup(backup));
  assert.equal((await fresh.DB.getStrict('kv', 'markLog')).q1.count, 5, 'the older backup does not roll the count back');
});

test('backup import leaves a device probe out even when the page never had one', async () => {
  const fresh = storagePage({ storage: memoryStorage() }, 'fresh');
  await fresh.loadState();
  const backup = { app: 'word-desk', schemaVersion: 1, data: { pendingKV: { audioProbe: { remote: true } } } };
  await fresh.applyBackup(fresh.parseBackup(backup));
  assert.equal(await fresh.DB.getStrict('kv', 'audioProbe'), null, 'a probe never travels to another device');
});

test('backup import merges mark report times by the newer timestamp', async () => {
  const fresh = storagePage({ storage: memoryStorage() }, 'fresh');
  await fresh.loadState();
  await fresh.DB.put('kv', { key: 'markReportAt', value: { q1: 1000, q2: 9000 } });
  const backup = { app: 'word-desk', schemaVersion: 1, data: { pendingKV: { markReportAt: { q1: 5000, q2: 100 } } } };
  await fresh.applyBackup(fresh.parseBackup(backup));
  assert.deepEqual(plain(await fresh.DB.getStrict('kv', 'markReportAt')), { q1: 5000, q2: 9000 }, 'newer per key, never rolled back');
});

test('backup import merges scene review entries by their timestamps', async () => {
  const fresh = storagePage({ storage: memoryStorage() }, 'fresh');
  await fresh.loadState();
  await fresh.DB.put('kv', { key: 'sceneReview.v1', value: { version: 1, items: [{ word: 'cat', at: 5 }] } });
  const backup = { app: 'word-desk', schemaVersion: 1, data: { pendingKV: { 'sceneReview.v1': { version: 1, items: [{ word: 'cat', at: 9 }, { word: 'dog', at: 2 }] } } } };
  await fresh.applyBackup(fresh.parseBackup(backup));
  const merged = await fresh.DB.getStrict('kv', 'sceneReview.v1');
  assert.deepEqual(plain(merged.items.map((it) => [it.word, it.at])), [['cat', 9], ['dog', 2]]);
});

test('backup import leaves a scene review queue of another version untouched', async () => {
  const fresh = storagePage({ storage: memoryStorage() }, 'fresh');
  await fresh.loadState();
  const local = { version: 2, items: [{ word: 'cat', at: 5 }] };
  await fresh.DB.put('kv', { key: 'sceneReview.v1', value: local });
  const backup = { app: 'word-desk', schemaVersion: 1, data: { pendingKV: { 'sceneReview.v1': { version: 1, items: [{ word: 'dog', at: 9 }] } } } };
  await fresh.applyBackup(fresh.parseBackup(backup));
  assert.deepEqual(plain(await fresh.DB.getStrict('kv', 'sceneReview.v1')), local, 'two formats are never mixed in one shell');
});

test('backup import survives a broken local value instead of aborting', async () => {
  const fresh = storagePage({ storage: memoryStorage() }, 'fresh');
  await fresh.loadState();
  await fresh.DB.put('kv', { key: 'markLog', value: null });
  const backup = { app: 'word-desk', schemaVersion: 1, data: { pendingKV: { markLog: { q1: { count: 1, lastAt: '2026-01-01T00:00:00.000Z' } } } } };
  await fresh.applyBackup(fresh.parseBackup(backup));
  assert.equal((await fresh.DB.getStrict('kv', 'markLog')).q1.count, 1, 'a null row is treated as missing');
});

test('backup preview counts the scene drafts and the unsaved changes the import brings back', async () => {
  const page = storagePage({ storage: memoryStorage() }, 'preview')
  const html = page.backupPreviewHTML(page.parseBackup({ app: 'word-desk', schemaVersion: 1,
    data: { pendingKV: { 'sceneReview.v1': { items: [] }, markLog: {} }, sceneLibrary: sceneLibrary('draft') } }))
  assert.match(html, /场景草稿 <b>1<\/b> 条/)
  assert.match(html, /未落盘改动 <b>2<\/b> 项/)
  const older = page.backupPreviewHTML(page.parseBackup({ app: 'word-desk', schemaVersion: 1, data: {} }))
  assert.doesNotMatch(older, /场景草稿|未落盘改动/, 'a backup without either field says nothing about them')
})

for (const method of ['persistLibrary', 'flushNow']) {
  test(`scene ${method} reports failure and retains the unsaved notice after a rejected save`, async () => {
    const scene = sceneStorage({ get() {}, set: async () => false })
    scene.cache.dirty = true
    assert.equal(await scene[method](), false)
    assert.equal(scene.cache.dirty, true)
    assert.equal(scene.notices.removed, 0)
    assert.equal(scene.cache.library.scenes[0].draft, 'keep me')
  })
}

test('scene forced reload never discards an unsaved in-memory library', async () => {
  let reads = 0
  const scene = sceneStorage({ get() { reads++; throw new Error('must not reload a dirty snapshot') }, set() {} })
  scene.cache.dirty = true
  await scene.loadLibrary(true)
  assert.equal(reads, 0)
  assert.equal(scene.cache.readState, 'ok')
  assert.equal(scene.cache.library.scenes[0].draft, 'keep me')
})

test('IDB generation blocks stale writes when localStorage is unavailable and no events or native locks exist', async () => {
  const storage = { getItem() { throw new Error('blocked') }, setItem() { throw new Error('blocked') }, removeItem() {} }
  const shared = { storage, idb: memoryIDB() }
  const a = storagePage(shared, 'a'), b = storagePage(shared, 'b')
  await a.loadState(); await b.loadState()
  await a.DB.put('kv', { key: 'stats', value: 'new' })
  b.saveKV('stats', 'stale')
  assert.equal(await b.flushKV(), false)
  assert.equal(b.pendingKV.stats, 'stale')
  assert.equal(await a.DB.getStrict('kv', 'stats'), 'new')
})


test('the real blank scene library remains clean and imports its first backup', async () => {
  const scenes = {};
  const page = storagePage({ storage: memoryStorage(), scenes, locks: memoryLocks() }, 'blank-library');
  await page.loadState();
  const w = { WordDeskStore: {
    get: (key) => page.DB.getStrict('kv', key),
    set: (key, value) => { page.saveKV(key, value); return page.flushKV(); },
  }};
  vm.runInContext(src, makeSandbox({ window: w, document: { querySelectorAll() { return []; } } }));
  Object.assign(scenes, w.WordDeskScenes);
  assert.equal((await scenes.reloadStore(true)).count, 0);
  assert.equal(scenes.hasUnsaved(), false);
  assert.equal(await scenes.flush(), true);
  assert.equal(await page.DB.getStrict('kv', 'sceneLibrary.v1'), null);
  await page.applyBackup(page.parseBackup({ app: 'word-desk', schemaVersion: 1, exportedAt: new Date().toISOString(),
    data: { sceneLibrary: sceneLibrary('the scene survives the first restore') } }));
  assert.equal((await page.DB.getStrict('kv', 'sceneLibrary.v1')).scenes[0].draft, 'the scene survives the first restore');
  assert.equal((await scenes.reloadStore(true)).count, 1);
});

test('retry-read restores the local draft, leaves a pending round opt-in, and never groups', async () => {
  const state = { activeSceneId:'saved', draft:'untouched text', readBlocked:true, roundKey:'round', mergedRoundKey:'', batchWords:[{ word:'able' }], busyKind:'' }
  const scene = { id:'saved', draft:'' }
  const cache = { readState:'failed', library:{ scenes:[scene] } }
  let modelCalls=0, writes=0
  const sb = { state, cache, str: (text) => text.trim(), layerOpen:true, launcherHostEl:{isConnected:true}, renderAll() {}, activeScene() { return scene },
    async loadLibrary(force) { assert.equal(force,true); cache.readState='ok' },
    persistLibrary() { writes++ }, async mergeBatch() { modelCalls++ } }
  vm.runInNewContext(extractTopFunction(readSite('scene.js'),'retryRead') + '\nthis.retryRead=retryRead;',sb)
  await sb.retryRead()
  assert.equal(state.readBlocked,false)
  assert.equal(scene.draft,'untouched text')
  assert.equal(writes,1)
  assert.equal(modelCalls,0)
  assert.equal(state.mergedRoundKey,'')
  assert.match(state.notice,/用模型归入场景/)
})

test('plugin env: clearReview runs once via onSessionFinish, not on repeated onRenderFinish', () => {
  let clearCalls = 0, mountCalls = 0
  const ctx = vm.createContext({
    window: { WordDeskScenes: { mount() { mountCalls++ }, clearReview() { clearCalls++ } } },
    console, Map, Set, URL,
    document: { getElementById: (id) => (id === 'sceneMount' ? {} : null), querySelector: () => null, querySelectorAll: () => [] },
  })
  vm.runInContext(readSite('env.js'), ctx)
  const env = ctx.window.__WD_ENV
  const s = { startedAt: 1, total: 2, answered: 2, source: 'sceneReview', queue: [{ word: { word: 'unhappy', meanings: ['不快乐的'] } }] }
  env.onRenderFinish(s)
  env.onRenderFinish(s)
  assert.equal(mountCalls, 2)
  assert.equal(clearCalls, 0)
  env.onSessionFinish(s)
  assert.equal(clearCalls, 1)
  env.onSessionFinish({ ...s, answered: 0 })
  assert.equal(clearCalls, 1)
})
