// Baseline for the /wd static route, one-shot bridge tokens and the Service Worker cache.
//   npm test        run the checks (Node 24, no dependencies)
//   npm run smoke   serve the real Host route on a free port (prefers 4321) for browser checks
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import vm from 'node:vm'

// The DSH SDK is supplied by the Harness at runtime; this mirrors only the chunk shape Host uses.
const SDK_STUB = `
export class BlockAssembler {
  finish = { kind: 'stop' }
  parts = []
  push(chunk) {
    if (chunk.type === 'finish') this.finish = chunk.reason
    else if (chunk.type === 'text-delta') this.parts.push({ type: 'text', text: chunk.text })
  }
  blocks() { return this.parts }
}
export const createSystemMessage = (text) => ({ role: 'system', content: [{ type: 'text', text }] })
export const createAssistantMessage = (input) => ({ role: 'assistant', ...input })
export const createUserMessage = (input) => ({ role: 'user', ...input })
`
// Only what lib/index.js uses: an object schema whose fields resolve to the
// volatile references the Loader commits in place.
const SCHEMASTERY_STUB = `
const field = (fallback) => {
  const meta = { default: fallback }
  const chain = {
    meta,
    default(value) { meta.default = value; return chain },
    volatile() { meta.volatile = true; return chain },
  }
  return chain
}
const object = (dict) => ({
  '~standard': {
    vendor: 'schemastery',
    validate(raw) {
      const source = raw && typeof raw === 'object' ? raw : {}
      const value = {}
      for (const [key, schema] of Object.entries(dict)) {
        const current = typeof source[key] === 'string' ? source[key] : schema.meta.default
        let held = current
        const ref = { get: () => held, set: (next) => { held = next } }
        value[key] = schema.meta.volatile ? ref : current
      }
      return { value }
    },
  },
})
export default { object, string: () => field(undefined) }
`
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-llm') {
      return { url: 'data:text/javascript,' + encodeURIComponent(SDK_STUB), shortCircuit: true }
    }
    if (specifier === '@deepseek-ai/schemastery') {
      return { url: 'data:text/javascript,' + encodeURIComponent(SCHEMASTERY_STUB), shortCircuit: true }
    }
    return next(specifier, context)
  },
})
const { apply, Config } = await import('../lib/index.js')

const HOST = '127.0.0.1'
const PREFERRED_PORT = 4321
// Filled once a port is known: a probed free port for `npm test`, or the real
// listening port for `npm run smoke`. Nothing binds 4321 in test mode, so an
// unrelated process holding it cannot break the suite.
let ORIGIN
const SITE = new URL('../assets/wd/', import.meta.url)

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, HOST, () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

function createHost(origin = ORIGIN) {
  let route, rpc
  apply({
    effect: (fn) => fn(),
    webServer: { getOrigin: () => origin, register(value) { route = value; return () => {} } },
    connection: { [Symbol.for('cordis.original')]: { register(_ctx, _channel, handler) { rpc = handler; return () => {} } } },
    agentDefaultModel: { currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }) },
    llm: { async *stream() { yield { type: 'text-delta', index: 0, text: 'ok' } } },
  }, {})
  const request = (url, method = 'GET') => {
    const res = {}
    route.handler({ url, method }, { writeHead(status, headers) { Object.assign(res, { status, headers }) }, end(body) { res.body = body } })
    return res
  }
  return { route, request, rpc: (body) => rpc('complete', body) }
}

/** A host whose model routes, default and plugin config can be varied per test. */
function createCustomHost(options = {}) {
  let route, rpc
  const calls = []
  const ctx = {
    effect: (fn) => fn(),
    webServer: { getOrigin: () => ORIGIN, register(value) { route = value; return () => {} } },
    connection: { [Symbol.for('cordis.original')]: { register(_ctx, _channel, handler) { rpc = handler; return () => {} } } },
    get(name) { return name === 'agentDefaultModel' ? options.agentDefaultModel : undefined },
    llm: {
      async *stream(value) { calls.push(value); yield { type: 'text-delta', index: 0, text: 'ok' } },
      ...options.llm,
    },
  }
  const config = options.config === undefined ? Config['~standard'].validate({}).value : options.config
  apply(ctx, config)
  return {
    calls,
    token() {
      const res = {}
      route.handler({ url: '/wd/bridge.js', method: 'GET' }, { writeHead(status, headers) { Object.assign(res, { status, headers }) }, end(body) { res.body = body } })
      return bridgeToken(res.body)
    },
    ask(body) { return rpc('complete', Object.assign({ origin: ORIGIN, prompt: 'hello' }, body)) },
    call(endpoint, body) { return rpc(endpoint, body) },
  }
}
const bridgeToken = (body) => /let token = "([0-9a-f]{16,})"/.exec(String(body))?.[1]
const askWith = (token) => ({ token, origin: ORIGIN, prompt: 'hello' })

function deferred() {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}
const settle = () => new Promise((resolve) => setImmediate(resolve))

// Execute the shipped client with only React lifecycle/DOM and RPC transport stubbed.
function mountClient(host, options = {}) {
  let registration, cleanup, onMessage, panel
  const posted = [], calls = [], timers = new Map()
  let timerId = 0, refreshes = 0
  const frameWindow = { postMessage: (msg) => posted.push(msg) }
  const React = {
    createElement(type, props, ...children) {
      if (type === 'iframe') props.ref.current = { contentWindow: frameWindow }
      return { type, props, children }
    },
    useRef: (current) => ({ current }),
    useEffect: (fn) => { cleanup = fn() },
  }
  const window = {
    location: { origin: ORIGIN },
    __ModuleLoader__: { load: (value) => { registration = value } },
    addEventListener: (_name, fn) => { onMessage = fn },
    removeEventListener: () => { onMessage = null },
  }
  vm.runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
    window, console,
    setTimeout: (fn) => { timers.set(++timerId, fn); return timerId },
    clearTimeout: (id) => timers.delete(id),
    fetch: async () => { refreshes++; return { ok: true, text: async () => `let token = "${host.token()}"` } },
  })
  registration.factory(() => React).apply({
    sidebarRightTabs: { register() {} },
    slots: {
      inject: (_name, fn) => fn(),
      register: (slot, component) => { if (slot.name === 'main') panel = component },
    },
    connection: { rpc: { call: (channel, endpoint, body) => {
      assert.equal(channel, '/wd-bridge')
      calls.push({ endpoint, body })
      return options.call ? options.call(endpoint, body) : host.call(endpoint, body)
    } } },
  })
  panel()
  const send = (data, event = {}) => onMessage?.({ source: frameWindow, origin: ORIGIN, data: { ...data, type: 'word-desk-dsh:' + data.type }, ...event })
  return { send, posted, calls, timers, unmount: () => cleanup(), get refreshes() { return refreshes } }
}

function createWorker(options = {}) {
  const handlers = {}
  const state = { precache: [], deleted: [], intercepted: [] }
  const cache = { async addAll(requests) { state.precache = requests.map((r) => r.url) }, async put() {}, async match() { return undefined } }
  const self = {
    location: new URL(`${ORIGIN}/wd/sw.js`),
    addEventListener: (name, fn) => { handlers[name] = fn },
    skipWaiting() {},
    clients: { claim() {} },
  }
  const caches = {
    open: options.open || (async () => cache),
    keys: async () => ['wtp-shell-v1', 'other-plugin', 'wtp-audio-v3'],
    match: options.match || (async () => undefined),
    delete: async (name) => { state.deleted.push(name); return true },
  }
  vm.runInNewContext(readFileSync(new URL('sw.js', SITE), 'utf8'), {
    self, caches, URL, Response,
    Request: class { constructor(url) { this.url = url } },
    fetch: options.fetch || (async () => new Response('ok')),
  })
  const fetch = (path) => handlers.fetch({ request: { method: 'GET', url: ORIGIN + path, headers: new Headers() }, waitUntil() {}, respondWith() { state.intercepted.push(path) } })
  return { handlers, state, fetch }
}

// Pull a real shipped function out of a browser bundle so tests exercise the
// actual code, not a re-implementation. Top-level (column 0) declarations end
// at the first column-0 closing brace; nested ones end at their own indent.
function extractTopFunction(src, name) {
  const m = new RegExp('^(?:async )?function ' + name + '\\([\\s\\S]*?^\\}', 'm').exec(src)
  return m ? m[0] : null
}
function extractIndentedFunction(src, name, indent) {
  const pad = ' '.repeat(indent)
  const m = new RegExp('^' + pad + 'function ' + name + '\\([\\s\\S]*?^' + pad + '\\}', 'm').exec(src)
  return m ? m[0] : null
}
function extractConstLine(src, name) {
  const m = new RegExp('^const ' + name + ' = .*$', 'm').exec(src)
  return m ? m[0] : ''
}
// Multi-line top-level const objects (state holders such as AUDIO / NEURAL).
function extractTopConst(src, name) {
  const m = new RegExp('^const ' + name + ' = \\{[\\s\\S]*?^\\}', 'm').exec(src)
  return m ? m[0] : null
}

if (process.argv.includes('--serve')) {
  let host
  let retried = false
  let announced = false
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/__test/rpc') {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', async () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(await host.rpc(JSON.parse(body || '{}'))))
      })
      return
    }
    if (!req.url.startsWith('/wd')) { res.writeHead(404); res.end(); return }
    host.route.handler(req, res)
  })
  const announce = () => {
    if (announced) return
    announced = true
    const { port } = server.address()
    ORIGIN = `http://${HOST}:${port}`
    host = createHost(ORIGIN)
    console.log(`Word Desk smoke site: ${ORIGIN}/wd/ (model replies are stubbed; POST /__test/rpc reaches the real bridge handler)`)
  }
  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE' && !retried && !server.listening) {
      retried = true
      console.warn(`[word-desk] ${HOST}:${PREFERRED_PORT} is in use; listening on a free port instead`)
      server.listen(0, HOST, announce)
      return
    }
    console.error(`[word-desk] smoke server failed: ${error.message}`)
    process.exitCode = 1
  })
  server.listen(PREFERRED_PORT, HOST, announce)
} else {
  ORIGIN = `http://${HOST}:${await freePort()}`
  test('/wd serves the site without letting intermediaries cache it', () => {
    const host = createHost()
    const index = readFileSync(new URL('index.html', SITE), 'utf8')
    for (const url of ['/wd', '/wd/', '/wd/index.html']) {
      const res = host.request(url)
      assert.equal(res.status, 200, url)
      assert.equal(res.headers['cache-control'], 'no-store')
      assert.equal(res.headers['x-content-type-options'], 'nosniff')
      assert.equal(String(res.body), index)
    }
    assert.equal(host.request('/wd/app.js').headers['content-type'], 'text/javascript; charset=utf-8')
    assert.equal(host.request('/wd/app.js', 'HEAD').body, undefined)
    assert.equal(host.request('/wd/missing.js').status, 404)
    assert.equal(host.request('/wd/index.html', 'POST').status, 404)
  })


  test('packed pronunciation preserves the exact bytes and GET/HEAD MP3 URL', () => {
    const index = JSON.parse(readFileSync(new URL('audio-neural/index.json', SITE), 'utf8'))
    const host = createHost()
    const keys = Object.keys(index.words)
    for (const key of ['able', keys[0], keys[Math.floor(keys.length / 2)], keys.at(-1)]) {
      const [pack, offset, count] = index.words[key]
      const expected = readFileSync(new URL('audio-neural/' + index.packs[pack], SITE)).subarray(offset, offset + count)
      const path = '/wd/audio-neural/words/' + key + '.mp3'
      for (const method of ['GET', 'HEAD']) {
        const response = host.request(path, method)
        assert.equal(response.status, 200, path)
        assert.equal(response.headers['content-type'], 'audio/mpeg')
        assert.equal(Number(response.headers['content-length']), count)
        assert.deepEqual(response.body, method === 'GET' ? expected : undefined)
      }
    }
    assert.equal(host.request('/wd/audio-neural/words/unindexedwordfixture.mp3').status, 404)
  })

  test('bridge.js embeds a fresh single-use token that the Host accepts exactly once', async () => {
    const host = createHost()
    const first = host.request('/wd/bridge.js')
    const second = host.request('/wd/bridge.js')
    for (const res of [first, second]) {
      assert.equal(res.status, 200)
      assert.equal(res.headers['cache-control'], 'no-store')
      assert.equal(res.headers['content-type'], 'text/javascript; charset=utf-8')
    }
    const token = bridgeToken(first.body)
    assert.match(token, /^[0-9a-f]{48}$/)
    assert.notEqual(token, bridgeToken(second.body))
    const answer = await host.rpc(askWith(token))
    assert.equal(answer.ok, true)
    assert.equal(answer.value.text, 'ok')
    // A replay, which is what a cached bridge.js would produce, must be refused.
    assert.equal((await host.rpc(askWith(token))).error.code, 'word-desk/bad-token')
    assert.equal((await host.rpc(askWith(answer.value.nextToken))).ok, true)
  })

  test('message budget keeps the system prompt and the newest turns instead of dropping the latest question', async () => {
    let route, rpc, sent
    apply({
      effect: (fn) => fn(),
      webServer: { getOrigin: () => ORIGIN, register(value) { route = value; return () => {} } },
      connection: { [Symbol.for('cordis.original')]: { register(_ctx, _channel, handler) { rpc = handler; return () => {} } } },
      agentDefaultModel: { currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }) },
      llm: { async *stream(options) { sent = options.messages; yield { type: 'text-delta', index: 0, text: 'ok' } } },
    }, {})
    const res = {}
    route.handler({ url: '/wd/bridge.js', method: 'GET' }, { writeHead(status, headers) { Object.assign(res, { status, headers }) }, end(body) { res.body = body } })
    const token = bridgeToken(res.body)
    // 40 x 1000 chars = 40000 > MAX_TOTAL_CHARS (24000): something must be dropped.
    const messages = [{ role: 'system', text: 'S'.repeat(1000) }]
    for (let i = 1; i <= 39; i += 1) messages.push({ role: i % 2 ? 'user' : 'assistant', text: ('m' + i + ' ').padEnd(1000, 'x') })
    const answer = await rpc('complete', { token, origin: ORIGIN, messages })
    assert.equal(answer.ok, true)
    const texts = sent.map((m) => m.content[0].text)
    assert.equal(sent[0].role, 'system')
    assert.equal(sent.filter((m) => m.role === 'system').length, 1)
    assert.ok(texts[texts.length - 1].startsWith('m39 '), 'the latest user turn must be sent')
    assert.equal(sent[sent.length - 1].role, 'user')
    assert.ok(texts.reduce((n, t) => n + t.length, 0) <= 24000, 'budget respected')
  })

  test('count truncation keeps a leading system prompt in a long conversation', async () => {
    let route, rpc, sent
    apply({
      effect: (fn) => fn(),
      webServer: { getOrigin: () => ORIGIN, register(value) { route = value; return () => {} } },
      connection: { [Symbol.for('cordis.original')]: { register(_ctx, _channel, handler) { rpc = handler; return () => {} } } },
      agentDefaultModel: { currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }) },
      llm: { async *stream(options) { sent = options.messages; yield { type: 'text-delta', index: 0, text: 'ok' } } },
    }, {})
    const res = {}
    route.handler({ url: '/wd/bridge.js', method: 'GET' }, { writeHead(status, headers) { Object.assign(res, { status, headers }) }, end(body) { res.body = body } })
    const token = bridgeToken(res.body)
    // 61 messages: a last-40 slice would drop the system prompt entirely.
    const messages = [{ role: 'system', text: 'SYSTEM' }]
    for (let i = 1; i <= 60; i += 1) messages.push({ role: i % 2 ? 'user' : 'assistant', text: 'm' + i })
    const answer = await rpc('complete', { token, origin: ORIGIN, messages })
    assert.equal(answer.ok, true)
    const texts = sent.map((m) => m.content[0].text)
    assert.equal(sent[0].role, 'system')
    assert.equal(texts[0], 'SYSTEM')
    assert.equal(texts[texts.length - 1], 'm60')
    assert.ok(sent.length <= 41, 'turns stay capped by count')
  })

  test('a system prompt that crowds out every turn is refused instead of sent', async () => {
    let route, rpc, sent
    apply({
      effect: (fn) => fn(),
      webServer: { getOrigin: () => ORIGIN, register(value) { route = value; return () => {} } },
      connection: { [Symbol.for('cordis.original')]: { register(_ctx, _channel, handler) { rpc = handler; return () => {} } } },
      agentDefaultModel: { currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }) },
      llm: { async *stream(options) { sent = options.messages; yield { type: 'text-delta', index: 0, text: 'ok' } } },
    }, {})
    const res = {}
    route.handler({ url: '/wd/bridge.js', method: 'GET' }, { writeHead(status, headers) { Object.assign(res, { status, headers }) }, end(body) { res.body = body } })
    const token = bridgeToken(res.body)
    // 7 x 4000 = 28000 > MAX_TOTAL_CHARS (24000): the budget keeps the system
    // prompts and drops the only user turn.
    const messages = []
    for (let i = 0; i < 7; i += 1) messages.push({ role: 'system', text: 'S'.repeat(4000) })
    messages.push({ role: 'user', text: 'hello' })
    const answer = await rpc('complete', { token, origin: ORIGIN, messages })
    assert.equal(answer.ok, false)
    assert.equal(answer.error.code, 'word-desk/empty-prompt')
    assert.equal(sent, undefined, 'the model must not be called without a user turn')
  })

  test('a stream that ends without a finish reason fails cleanly', async () => {
    let route, rpc
    apply({
      effect: (fn) => fn(),
      webServer: { getOrigin: () => ORIGIN, register(value) { route = value; return () => {} } },
      connection: { [Symbol.for('cordis.original')]: { register(_ctx, _channel, handler) { rpc = handler; return () => {} } } },
      agentDefaultModel: { currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }) },
      llm: {
        async *stream() {
          yield { type: 'text-delta', index: 0, text: 'partial' }
          yield { type: 'finish', reason: undefined }
        },
      },
    }, {})
    const res = {}
    route.handler({ url: '/wd/bridge.js', method: 'GET' }, { writeHead(status, headers) { Object.assign(res, { status, headers }) }, end(body) { res.body = body } })
    const token = bridgeToken(res.body)
    const answer = await rpc('complete', { token, origin: ORIGIN, prompt: 'hello' })
    assert.equal(answer.ok, false)
    assert.equal(answer.error.code, 'word-desk/llm-failed')
    assert.equal(typeof answer.error.details.nextToken, 'string', 'the page must still get its next token')
  })

  test('the page gives up only after the Host worst case, then cancels', () => {
    const host = createHost()
    const body = String(host.request('/wd/bridge.js').body)
    const timeout = Number(/setTimeout\([\s\S]*?\}, (\d+)\)/.exec(body)?.[1])
    // One request may run two Host attempts of 170s each, so a shorter page
    // budget would abandon an answer the Host is still going to deliver.
    assert.ok(timeout >= 340000, `page timeout ${timeout} is shorter than two Host attempts`)
    assert.match(body, /type: 'cancel'/)
  })

  test('cancelling stops the Host call, skips the retry and keeps the token rotation', async () => {
    let route, rpc, started = 0, aborted = false
    let announce
    const reached = new Promise((resolve) => { announce = resolve })
    apply({
      effect: (fn) => fn(),
      webServer: { getOrigin: () => ORIGIN, register(value) { route = value; return () => {} } },
      connection: { [Symbol.for('cordis.original')]: { register(_ctx, _channel, handler) { rpc = handler; return () => {} } } },
      agentDefaultModel: { currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }) },
      llm: {
        async *stream(options) {
          started += 1
          if (started > 1) {
            yield { type: 'text-delta', index: 0, text: 'ok' }
            return
          }
          announce()
          yield { type: 'text-delta', index: 0, text: 'partial' }
          await new Promise((resolve) => {
            if (options.signal.aborted) return resolve()
            options.signal.addEventListener('abort', resolve, { once: true })
          })
          aborted = true
          throw new Error('stream aborted')
        },
      },
    }, {})
    const res = {}
    route.handler({ url: '/wd/bridge.js', method: 'GET' }, { writeHead(status, headers) { Object.assign(res, { status, headers }) }, end(body) { res.body = body } })
    const token = bridgeToken(res.body)
    const call = rpc('complete', { token, origin: ORIGIN, prompt: 'hello', requestId: 'wd-1' })
    await reached

    const foreign = await rpc('cancel', { token, requestId: 'wd-1', origin: 'http://evil.example' })
    assert.equal(foreign.error.code, 'word-desk/bad-origin')
    const wrongToken = await rpc('cancel', { token: 'deadbeef', requestId: 'wd-1', origin: ORIGIN })
    assert.deepEqual(wrongToken, { ok: true, value: { cancelled: false } })
    assert.equal(aborted, false, 'a cancel without the starting token must not stop the call')

    assert.deepEqual(await rpc('cancel', { token, requestId: 'wd-1', origin: ORIGIN }), { ok: true, value: { cancelled: true } })
    const answer = await call
    assert.equal(aborted, true, 'the model stream must be aborted')
    assert.equal(answer.ok, false)
    assert.equal(answer.error.code, 'word-desk/cancelled')
    assert.equal(started, 1, 'a cancelled request must not be retried')
    assert.equal(typeof answer.error.details.nextToken, 'string', 'the page must still get its next token')
    assert.equal((await rpc('complete', { token: answer.error.details.nextToken, origin: ORIGIN, prompt: 'hello' })).ok, true)
  })

  for (const action of ['cancel', 'timeout', 'unmount']) {
    test(`client-to-Host ${action} aborts the actual stream without retry`, async () => {
      const started = deferred(), finish = deferred()
      let signal, starts = 0
      const host = createCustomHost({
        agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test' }) },
        llm: { async *stream(options) {
          starts++; signal = options.signal; started.resolve()
          await finish.promise
          yield { type: 'text-delta', text: 'done' }
        } },
      })
      const client = mountClient(host), token = host.token()
      client.send({ type: 'ready', token })
      client.send({ type: 'ask', token, requestId: 'client-' + action, prompt: 'hello' })
      await started.promise
      try {
        if (action === 'cancel') client.send({ type: 'cancel', requestId: 'client-' + action })
        if (action === 'timeout') [...client.timers.values()][0]()
        if (action === 'unmount') client.unmount()
        await settle()
        assert.equal(signal.aborted, true, 'the client request ID must reach the Host cancellation registry')
      } finally { finish.resolve(); await settle(); client.unmount() }
      assert.equal(starts, 1)
    })
  }

  test('unmount discards asks still queued before RPC dispatch', async () => {
    const host = createCustomHost({ agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test' }) } })
    const client = mountClient(host), token = host.token()
    client.send({ type: 'ready', token })
    client.send({ type: 'ask', token, requestId: 'queued', prompt: 'hello' })
    client.unmount()
    await settle()
    assert.equal(host.calls.length, 0)
    assert.equal(client.calls.length, 0)
  })

  test('a trusted expired token refreshes once and reaches the real Host', async () => {
    const host = createCustomHost({ agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test' }) } })
    const client = mountClient(host), token = host.token()
    // Consuming the token produces the same Host bad-token response as expiration.
    await host.ask({ token })
    client.send({ type: 'ready', token })
    client.send({ type: 'ask', token, requestId: 'expired', prompt: 'hello' })
    await settle()
    assert.equal(client.refreshes, 1)
    assert.equal(client.posted.find((m) => m.type.endsWith(':answer'))?.text, 'ok')
    assert.equal(host.calls.length, 2)
    client.unmount()
  })

  test('wrong initial tokens and untrusted sources never obtain fresh credentials', async () => {
    const host = createCustomHost(), client = mountClient(host)
    client.send({ type: 'ready', token: host.token() })
    client.send({ type: 'ask', token: 'wrong', requestId: 'wrong', prompt: 'hello' })
    client.send({ type: 'ask', token: 'wrong', requestId: 'foreign', prompt: 'hello' }, { origin: 'http://evil.example' })
    client.send({ type: 'ask', token: 'wrong', requestId: 'source', prompt: 'hello' }, { source: {} })
    await settle()
    assert.equal(client.refreshes, 0)
    assert.equal(client.calls.length, 0)
    client.unmount()
  })

  test('a second bad-token response is not retried again', async () => {
    const host = createCustomHost()
    const client = mountClient(host, { call: async () => ({ ok: false, error: { code: 'word-desk/bad-token' } }) })
    const token = host.token()
    client.send({ type: 'ready', token })
    client.send({ type: 'ask', token, requestId: 'expired-twice', prompt: 'hello' })
    await settle()
    assert.equal(client.refreshes, 1)
    assert.equal(client.calls.length, 2)
    assert.equal(client.posted.filter((m) => m.type.endsWith(':error')).length, 1)
    client.unmount()
  })

  for (const path of ['/wd/app.js', '/wd/audio-neural/words/able.mp3']) {
    test(`SW caches ${path} after the returned response body is consumed`, async () => {
      const opened = deferred(), writes = [], waits = []
      const worker = createWorker({ open: () => opened.promise, fetch: async () => new Response('fresh') })
      let response
      worker.handlers.fetch({ request: new Request(ORIGIN + path), respondWith: (p) => { response = p }, waitUntil: (p) => waits.push(p) })
      assert.equal(await (await response).text(), 'fresh')
      opened.resolve({ put: async (_req, res) => { writes.push(await res.text()) } })
      await Promise.all(waits); await settle()
      assert.deepEqual(writes, ['fresh'], 'clone must happen before an asynchronous cache open')
      assert.ok(waits.length > 0, 'cache work must extend the event lifetime')
    })
  }

  test('SW cache-first hit owns its background network update until cache put completes', async () => {
    const network = deferred(), opened = deferred(), waits = [], writes = []
    const worker = createWorker({
      match: async () => new Response('cached'), fetch: () => network.promise, open: () => opened.promise,
    })
    let response
    worker.handlers.fetch({ request: new Request(ORIGIN + '/wd/content/sensitive.json'), respondWith: (p) => { response = p }, waitUntil: (p) => waits.push(p) })
    assert.equal(await (await response).text(), 'cached')
    try { assert.ok(waits.length > 0, 'the cache hit must not leave its refresh detached') }
    finally {
      network.resolve(new Response('updated'))
      opened.resolve({ put: async (_req, res) => writes.push(await res.text()) })
      await Promise.all(waits); await settle()
    }
    assert.deepEqual(writes, ['updated'])
  })

  test('activation removes only older Word Desk shell caches', async () => {
    const { handlers, state } = createWorker()
    let done
    handlers.activate({ waitUntil(promise) { done = promise } })
    await done
    assert.deepEqual(state.deleted, ['wtp-shell-v1'])
  })

  test('shell, content and static requests keep their Service Worker strategies', () => {
    const { state, fetch } = createWorker()
    const urls = ['/wd/app.js', '/wd/styles.css', '/wd/content/manifest.json', '/wd/audio-neural/index.json']
    for (const url of urls) fetch(url)
    assert.deepEqual(state.intercepted, urls)
  })

  test('install precaches only files that ship with the site', async () => {
    const { handlers, state } = createWorker()
    let done
    handlers.install({ waitUntil(promise) { done = promise } })
    await done
    assert.ok(state.precache.length > 0)
    for (const url of state.precache) assert.ok(existsSync(new URL(url, SITE)), `precache target is not shipped: ${url}`)
  })

  test('bridge.js always goes to the network, including encoded and query forms', () => {
    const { state, fetch } = createWorker()
    for (const path of ['/wd/bridge.js', '/wd/bridge.js?v=1', '/wd/%62ridge.js', '/wd/bridge%2ejs', '/wd/%zz']) fetch(path)
    assert.deepEqual(state.intercepted, [])
  })

  test('the audio cache tools target the caches the Service Worker actually writes', () => {
    const app = readFileSync(new URL('app.js', SITE), 'utf8')
    const env = readFileSync(new URL('env.js', SITE), 'utf8')
    const src = app + '\n' + env
    // audio/ no longer ships, so every mp3 lives in the shell cache under
    // audio-neural/. Counting or clearing only wtp-audio-v* would leave the
    // stat at zero and the clear button a no-op.
    assert.ok(!existsSync(new URL('audio/', SITE)), 'the legacy offline pack must not be expected on disk')
    assert.match(src, /SHELL_CACHE_PREFIX = 'wtp-shell-'/)
    assert.match(src, /path\.includes\('\/audio-neural\/'\)/)
    // 启动与导入都不再请求不存在的 audio/index.json
    assert.doesNotMatch(src, /loadAudioIndex\(\), loadNeuralIndex\(\)/)
  })

  test('the legacy offline pack request path is gone from the app', () => {
    const app = readFileSync(new URL('app.js', SITE), 'utf8')
    const env = readFileSync(new URL('env.js', SITE), 'utf8')
    const src = app + '\n' + env
    // 旧分片包从未入库：请求路径与整套取包函数都不能再出现
    assert.doesNotMatch(src, /['"]\.\/audio\/index\.json['"]/, 'the legacy pack index must not be requested')
    assert.doesNotMatch(
      src,
      /loadAudioIndex|loadAudioUrl|hasOfflineAudio|audioCacheRead|audioCacheWrite|audioCacheUrl|pruneAudioCaches|toAudioUrl|markAudioBroken|audioBrokenKey|AUDIO_BROKEN/,
      'the legacy pack helpers must be removed',
    )
    // 遗留缓存仍要统计得到、清得掉：前缀与 /audio/ 匹配都得留着
    assert.match(src, /AUDIO_CACHE_PREFIX = 'wtp-audio-v'/)
    assert.match(src, /path\.includes\('\/audio\/'\)/)
  })

  test('every AUDIO field the app reads is actually defined', () => {
    const app = readFileSync(new URL('app.js', SITE), 'utf8')
    const env = readFileSync(new URL('env.js', SITE), 'utf8')
    const def = extractTopConst(app, 'AUDIO')
    assert.ok(def, 'the AUDIO state object must exist')
    const defined = new Set([...def.matchAll(/^ {2}([A-Za-z_$][\w$]*)\s*:/gm)].map((m) => m[1]))
    const used = new Set([...(app + '\n' + env).matchAll(/\bAUDIO\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]))
    assert.ok(used.size > 0, 'the app must read some AUDIO field')
    // 删字段忘了删引用，运行期就会 TypeError；这条断言挡住这种半成品
    for (const field of used) assert.ok(defined.has(field), 'AUDIO.' + field + ' is read but never defined')
  })

  test('prefetching and playing a word without a neural mp3 never hits the legacy pack', async () => {
    const app = readFileSync(new URL('app.js', SITE), 'utf8')
    const env = readFileSync(new URL('env.js', SITE), 'utf8')
    const index = JSON.parse(readFileSync(new URL('audio-neural/index.json', SITE), 'utf8'))
    // 神经包里确实缺这三个词：它们的手动朗读要落到系统 TTS
    for (const word of ['antiviral', 'supersonic', 'telecommunication']) {
      assert.equal(index.words[word], undefined, word + ' is expected to have no neural mp3')
    }
    const requests = []
    const fetchStub = async (url) => {
      requests.push(String(url))
      if (String(url).includes('audio-neural/index.json')) return { ok: true, json: async () => index }
      if (String(url).includes('.mp3')) return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) }
      return { ok: false, status: 404 }
    }
    const sandbox = { fetch: fetchStub, URL, Blob, console }
    vm.createContext(sandbox)
    vm.runInContext([
      extractConstLine(app, 'normalizeEnglish'),
      extractTopConst(app, 'AUDIO'),
      extractTopConst(env, 'NEURAL'),
      extractTopFunction(app, 'audioKey'),
      extractTopFunction(env, 'loadNeuralIndex'),
      extractTopFunction(env, 'loadNeuralUrl'),
      extractTopFunction(env, 'prefetchAudio'),
      extractTopFunction(env, 'playAudioFile'),
      'this.prefetchAudio = prefetchAudio; this.playAudioFile = playAudioFile;',
    ].filter(Boolean).join('\n'), sandbox)
    // 有 mp3 的词：只请求神经索引与神经 mp3
    sandbox.prefetchAudio('able')
    await new Promise((r) => setTimeout(r, 30))
    // 没有 mp3 的词：不再发任何 404
    sandbox.prefetchAudio('antiviral')
    await new Promise((r) => setTimeout(r, 30))
    const res = await sandbox.playAudioFile('antiviral')
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'no-file')
    assert.deepEqual(
      requests.filter((u) => !u.includes('audio-neural/')),
      [],
      'only the neural pack may be requested',
    )
  })

  test('clearing all local data really removes the shell cache and the neural urls', () => {
    const app = readFileSync(new URL('app.js', SITE), 'utf8')
    const env = readFileSync(new URL('env.js', SITE), 'utf8')
    const body = /async function clearAllLocalData\(\) \{([\s\S]*?)\n\}/.exec(app)?.[1] || ''
    assert.ok(body, 'clearAllLocalData must exist')
    // 外壳缓存里装着离线外壳、词库与 audio-neural 发音：只删 wtp-audio-v* 时
    // 这个按钮等于什么都没清，blob URL 也还在内存里可用
    assert.match(body, /SHELL_CACHE_PREFIX/)
    assert.match(body, /ENV\.clearShellOnWipe/)
    assert.match(body, /ENV\.clearMemoryAudio/)
    assert.match(env, /clearShellOnWipe:\s*true/)
    assert.match(env, /NEURAL\.urls\.clear\(\)/)
    assert.match(readFileSync(new URL('index.html', SITE), 'utf8'), /首次打开需要联网重新缓存/)
  })

  test('a volatile config write reaches the next request without a remount', async () => {
    let route, rpc, options
    const config = Config['~standard'].validate({ provider: 'deepseek-account', model: 'deepseek-flash' }).value
    apply({
      effect: (fn) => fn(),
      webServer: { getOrigin: () => ORIGIN, register(value) { route = value; return () => {} } },
      connection: { [Symbol.for('cordis.original')]: { register(_ctx, _channel, handler) { rpc = handler; return () => {} } } },
      agentDefaultModel: { currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }) },
      llm: { async *stream(value) { options = value; yield { type: 'text-delta', index: 0, text: 'ok' } } },
    }, config)
    const res = {}
    route.handler({ url: '/wd/bridge.js', method: 'GET' }, { writeHead(status, headers) { Object.assign(res, { status, headers }) }, end(body) { res.body = body } })
    const first = await rpc('complete', { token: bridgeToken(res.body), origin: ORIGIN, prompt: 'hello' })
    assert.equal(first.value.model, 'deepseek-flash')
    // The Loader commits a settings write into the running reference, so a
    // value captured in apply() would keep answering with the old model.
    config.model.set('deepseek-chat')
    const second = await rpc('complete', { token: first.value.nextToken, origin: ORIGIN, prompt: 'hello' })
    assert.equal(second.value.model, 'deepseek-chat')
    assert.equal(options.model, 'deepseek-chat')
  })

  // --- Multi-machine: never ship or assume the author's provider/model ---
  test('an empty setting follows the host default model on a differently named machine', async () => {
    const host = createCustomHost({
    agentDefaultModel: { currentSelection: () => ({ provider: 'acme-gateway', model: 'acme-chat' }) },
    })
    const answer = await host.ask({ token: host.token() })
    assert.equal(answer.ok, true)
    assert.equal(answer.value.provider, 'acme-gateway')
    assert.equal(answer.value.model, 'acme-chat')
    assert.equal(answer.value.source, 'host-default')
    assert.equal(host.calls[0].provider, 'acme-gateway')
    assert.equal(host.calls[0].model, 'acme-chat')
  })

  test('without a host default, the first advertised provider and model are used', async () => {
    const host = createCustomHost({
      llm: {
        listProviders: () => [{ id: 'local-llm', name: 'Local LLM' }],
        async listModels(provider) { return provider === 'local-llm' ? [{ id: 'small', name: 'Small' }] : [] },
      },
    })
    const answer = await host.ask({ token: host.token() })
    assert.equal(answer.ok, true)
    assert.equal(answer.value.provider, 'local-llm')
    assert.equal(answer.value.model, 'small')
    assert.equal(answer.value.source, 'first-available')
  })

  test('a host with no model route answers with the row to open, and never calls the model', async () => {
    const host = createCustomHost({
      llm: { listProviders: () => [], async listModels() { return [] } },
    })
    const answer = await host.ask({ token: host.token() })
    assert.equal(answer.ok, false)
    assert.equal(answer.error.code, 'word-desk/no-model')
    assert.match(answer.error.message, /word-desk-bridge/)
    assert.match(answer.error.message, /不需要修改任何配置文件/)
    assert.equal(host.calls.length, 0, 'a request without a route must not reach the model')
  })

  test('a stale configured route gets the actionable row hint, not adapter jargon', async () => {
    const config = Config['~standard'].validate({ provider: 'ghost-provider', model: 'ghost-model' }).value
    const host = createCustomHost({
      config,
      llm: {
        async *stream() {
          throw Object.assign(new Error('no adapter registered for provider "ghost-provider"'), { code: 'NO_ADAPTER' })
        },
      },
    })
    const answer = await host.ask({ token: host.token() })
    assert.equal(answer.ok, false)
    assert.equal(answer.error.code, 'word-desk/llm-threw')
    assert.match(answer.error.message, /word-desk-bridge/)
    assert.match(answer.error.message, /不需要修改任何配置文件/)
    assert.match(answer.error.details.raw, /no adapter/)
  })

  test('the catalog lists this host\'s providers, models and effective choice', async () => {
    const host = createCustomHost({
    agentDefaultModel: { currentSelection: () => ({ provider: 'acme', model: 'chat' }) },
      llm: {
        listProviders: () => [{ id: 'acme', name: 'Acme' }, { id: 'empty', name: 'Empty' }],
        async listModels(provider) {
          return provider === 'acme' ? [{ id: 'chat', name: 'Chat' }, { id: 'chat-mini' }] : []
        },
      },
    })
    const result = await host.call('catalog', { origin: ORIGIN })
    assert.equal(result.ok, true)
    assert.deepEqual(result.value.providers.map((item) => item.id), ['acme', 'empty'])
    assert.deepEqual(result.value.providers[0].models.map((item) => item.id), ['chat', 'chat-mini'])
    assert.deepEqual(result.value.default, { provider: 'acme', model: 'chat' })
    assert.equal(result.value.effective.source, 'host-default')
    const foreign = await host.call('catalog', { origin: 'http://evil.example' })
    assert.equal(foreign.error.code, 'word-desk/bad-origin')
  })

  test('the package and its patch carry no author-specific provider or model', () => {
    const empty = Config['~standard'].validate({}).value
    assert.equal(empty.provider.get(), '')
    assert.equal(empty.model.get(), '')
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    assert.doesNotMatch(patch, /deepseek-account|deepseek-flash/)
  })

  test('the Plugins page gets a configuration entry with real model choices', () => {
    const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
    assert.match(client, /ROW_CONFIG_KEY = 'word-desk-dsh-plugin#word-desk-bridge'/)
    assert.match(client, /ctx\.slots\.inject\('plugins\.row\.config'/)
    assert.match(client, /key: ROW_CONFIG_KEY/)
    // The summary view carries no form, so an unread value must not render as " / ".
    assert.match(client, /自动选择 DSH 可用模型/)
    // The row reads this host's routes and offers them instead of asking for
    // hand-edited yml values.
    assert.match(client, /CATALOG_ENDPOINT = 'catalog'/)
    assert.match(client, /自动（跟随 DSH 默认/)
    assert.match(client, /不需要修改任何配置文件/)
  })

  test('the client bundle parses, registers one factory and keeps its three entry points', () => {
    const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
    let registration
    vm.runInNewContext(source, {
      window: { __ModuleLoader__: { load(value) { registration = value } } },
      console,
    })
    assert.equal(registration.id, 'word-desk-dsh-plugin')
    const React = {
      createElement: () => null,
      useRef: () => ({}),
      useState: (initial) => [initial, () => {}],
      useEffect: () => {},
    }
    const exports = registration.factory((name) => {
      if (name === 'react') return React
      throw new Error('unexpected client dependency: ' + name)
    })
    assert.equal(exports.isPlugin, true)
    assert.equal(exports.inject.join(','), 'slots,sidebarRightTabs,sidebarRight,layout,connection')
  })

  test('the package exports the locale and icon resources dsh reads for plugin metadata', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
    assert.equal(manifest.exports['./icon'], './icon.svg')
    assert.ok(manifest.files.includes('locale/') && manifest.files.includes('icon.svg'))
    // English is the resource dsh resolves first; every other file in that
    // directory must carry a language id as its filename.
    const dir = new URL('../locale/', import.meta.url)
    assert.ok(existsSync(new URL('en.json', dir)))
    for (const name of readdirSync(dir)) {
      assert.match(name, /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*\.json$/)
    }
    assert.ok(existsSync(new URL('../icon.svg', import.meta.url)))
    // The Host half imports schemastery unconditionally, so it must not be
    // declared as an optional peer.
    assert.ok(manifest.peerDependencies['@deepseek-ai/schemastery'])
    assert.equal(manifest.peerDependenciesMeta?.['@deepseek-ai/schemastery'], undefined)
  })

  // --- Fix 1: scene prompts must survive the 4000-char per-message cap ---
  function scenePromptSandbox() {
    const sceneSrc = readFileSync(new URL('scene.js', SITE), 'utf8')
    const clientSrc = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
    const parts = [
      extractConstLine(sceneSrc, 'PROMPT_USER_BUDGET'),
      extractTopFunction(sceneSrc, 'fitScenesToBudget') || '',
      extractTopFunction(sceneSrc, 'groupUserMessage') || '',
      extractTopFunction(sceneSrc, 'organizeUserMessage') || '',
      extractIndentedFunction(clientSrc, 'cleanMessages', 4) || '',
    ].join('\n')
    const sandbox = {}
    vm.runInNewContext(parts + '\nthis.groupUserMessage=groupUserMessage;this.organizeUserMessage=typeof organizeUserMessage==="function"?organizeUserMessage:null;this.cleanMessages=cleanMessages;', sandbox)
    return sandbox
  }
  function matureScenes(n) {
    return Array.from({ length: n }, (_, i) => ({
      id: 'sc-' + i.toString(36) + 'abcdefghij',
      title: '场景' + i,
      desc: '日常生活中的一个场景',
      words: ['able', 'ability', 'abandon', 'absorb', 'accept', 'access', 'accident', 'account', 'achieve', 'acquire', 'adapt', 'admit'],
    }))
  }

  test('grouping a mature scene library still sends every new word within the message cap', () => {
    const sb = scenePromptSandbox()
    const existing = matureScenes(30)
    const newWords = [{ word: 'unhappy', zh: '不快乐的；不幸的' }, { word: 'rewrite', zh: '重写；改写' }]
    const userText = sb.groupUserMessage(existing, newWords)
    const cleaned = sb.cleanMessages([{ role: 'system', text: 'S' }, { role: 'user', text: userText }])
    const sent = cleaned.find((m) => m.role === 'user').text
    assert.ok(sent.includes('unhappy'), 'the new word must survive transport truncation')
    assert.ok(sent.includes('rewrite'), 'every new word must survive, not just the first')
    assert.ok(sent.length <= 4000, 'the user message must fit the per-message cap')
    assert.ok(sent.length < JSON.stringify(existing).length, 'the existing-scene list must be trimmed to make room')
  })

  test('organizing keeps the movable words complete and trims anchors to fit', () => {
    const sb = scenePromptSandbox()
    assert.equal(typeof sb.organizeUserMessage, 'function', 'organize payload must be budgeted too')
    const anchors = matureScenes(30)
    const movable = [{ id: 'sc-empty', title: '待整理', words: ['unhappy', 'rewrite', 'comfortable'] }]
    const userText = sb.organizeUserMessage(anchors, movable)
    const cleaned = sb.cleanMessages([{ role: 'user', text: userText }])
    const sent = cleaned.find((m) => m.role === 'user').text
    for (const w of ['unhappy', 'rewrite', 'comfortable']) assert.ok(sent.includes(w), 'movable word ' + w + ' must survive')
    assert.ok(sent.length <= 4000)
  })

  // --- Fix 2: only one live instance may write the shared whole-object keys ---
  test('writer lease yields to a fresh foreign lease, claims own/stale/absent', () => {
    const app = readFileSync(new URL('app.js', SITE), 'utf8')
    const fn = extractTopFunction(app, 'leaseDecision')
    assert.ok(fn, 'leaseDecision must exist')
    const sb = {}
    vm.runInNewContext(fn + '\nthis.leaseDecision=leaseDecision;', sb)
    const now = 1000000, id = 'me', stale = 20000
    assert.equal(sb.leaseDecision(null, now, id, stale), 'claim')
    assert.equal(sb.leaseDecision({ id: 'me', at: now }, now, id, stale), 'claim')
    assert.equal(sb.leaseDecision({ id: 'other', at: now - 1000 }, now, id, stale), 'yield')
    assert.equal(sb.leaseDecision({ id: 'other', at: now - 30000 }, now, id, stale), 'claim')
    assert.equal(sb.leaseDecision({ id: 'other', at: 0 }, now, id, stale), 'claim')
  })

  test('shared KV and SRS writes consult the writer lease before touching disk', () => {
    const app = readFileSync(new URL('app.js', SITE), 'utf8')
    assert.match(app, /WRITER_LEASE_KEY/)
    assert.match(app, /function ensureWriter\(/)
    const flush = extractTopFunction(app, 'flushKV')
    const saveSrs = extractTopFunction(app, 'saveSrs')
    assert.ok(flush && /ensureWriter\(\)/.test(flush), 'flushKV must be gated by the lease')
    assert.ok(saveSrs && /ensureWriter\(\)/.test(saveSrs), 'saveSrs must be gated by the lease')
  })

  // --- Fix 3: the neural index is not an audio fragment ---
  test('audio cache filter excludes the neural index but keeps mp3 and legacy word caches', () => {
    const env = readFileSync(new URL('env.js', SITE), 'utf8')
    const fn = extractTopFunction(env, 'isAudioUrl')
    assert.ok(fn, 'isAudioUrl must exist')
    const sb = { URL }
    vm.runInNewContext(fn + '\nthis.isAudioUrl=isAudioUrl;', sb)
    const base = 'http://127.0.0.1:4321/wd/'
    assert.equal(sb.isAudioUrl(base + 'audio-neural/words/able.mp3'), true, 'mp3 is audio')
    assert.equal(sb.isAudioUrl(base + 'audio-neural/index.json'), false, 'the precached index must not be counted/cleared as audio')
    assert.equal(sb.isAudioUrl(base + 'audio/w/able'), true, 'legacy per-word cache (no extension) is still audio')
    assert.equal(sb.isAudioUrl(base + 'content/examples.json'), false)
  })

  // --- Fix 4: privacy copy must disclose model transmission ---
  test('privacy copy discloses that dialogue is sent to the DSH model provider', () => {
    const html = readFileSync(new URL('index.html', SITE), 'utf8')
    assert.match(html, /是否上传[\s\S]{0,500}模型/, 'the upload paragraph must mention the model service')
    assert.doesNotMatch(html, /数据只存这台设备/, 'no unconditional "all data stays on this device" claim')
    const scene = readFileSync(new URL('scene.js', SITE), 'utf8')
    assert.match(scene, /scene-layer-note">[^<]*模型/, 'the chat layer note must mention the model')
  })

  // --- Fix 5: timeouts must settle, and auto-retry must not double a timeout ---
  test('a stream that ignores abort still settles at the Host deadline', { timeout: 4000 }, async () => {
    let route, rpc
    apply({
      effect: (fn) => fn(),
      webServer: { getOrigin: () => ORIGIN, register(value) { route = value; return () => {} } },
      connection: { [Symbol.for('cordis.original')]: { register(_ctx, _channel, handler) { rpc = handler; return () => {} } } },
      agentDefaultModel: { currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }) },
      llm: {
        async *stream() {
          yield { type: 'text-delta', index: 0, text: 'partial' }
          await new Promise(() => {}) // never resolves, ignores the abort signal
        },
      },
    }, {})
    const res = {}
    route.handler({ url: '/wd/bridge.js', method: 'GET' }, { writeHead(s, h) { Object.assign(res, { status: s, headers: h }) }, end(b) { res.body = b } })
    const token = bridgeToken(res.body)
    // Fire the Host's 170s deadline almost immediately so the test stays fast.
    const realSetTimeout = global.setTimeout
    global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 170000 ? 20 : ms, ...rest)
    try {
      const answer = await rpc('complete', { token, origin: ORIGIN, prompt: 'hello', requestId: 'wd-hang' })
      assert.equal(answer.ok, false)
      assert.equal(answer.error.code, 'word-desk/timeout')
      assert.equal(typeof answer.error.details.nextToken, 'string')
    } finally {
      global.setTimeout = realSetTimeout
    }
  })

  test('the client guards the RPC with a fallback timeout so the queue cannot wedge', () => {
    const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
    assert.match(client, /CLIENT_RPC_TIMEOUT_MS/)
    assert.match(client, /function withTimeout\(/)
    assert.match(client, /withTimeout\(ctx\.connection\.rpc\.call/)
  })

  test('explicit timeouts are not auto-retried; network blips and empty answers are', () => {
    const scene = readFileSync(new URL('scene.js', SITE), 'utf8')
    const fn = extractTopFunction(scene, 'isAutoRetryable')
    assert.ok(fn, 'isAutoRetryable must exist')
    const sb = {}
    vm.runInNewContext(fn + '\nthis.isAutoRetryable=isAutoRetryable;', sb)
    assert.equal(sb.isAutoRetryable('model call timed out'), false)
    assert.equal(sb.isAutoRetryable('模型响应超时，请重试'), false)
    assert.equal(sb.isAutoRetryable('fetch failed'), true)
    assert.equal(sb.isAutoRetryable('模型返回了空回答'), true)
    const ask = extractTopFunction(scene, 'askStructured')
    assert.ok(ask && /isAutoRetryable\(/.test(ask), 'askStructured must use the narrowed predicate')
  })

  // --- Fix 6: a failed main-state read must not be treated as an empty store ---
  function fakeIDB(readFails) {
    const dbObj = {
      objectStoreNames: { contains: () => true },
      createObjectStore() {},
      transaction() {
        const t = { error: null, oncomplete: null, onabort: null, onerror: null }
        t.objectStore = () => ({
          getAll() {
            const req = { result: undefined, onsuccess: null, onerror: null }
            queueMicrotask(() => {
              if (readFails) { t.error = new Error('read failed'); if (t.onabort) t.onabort() }
              else { req.result = []; if (req.onsuccess) req.onsuccess(); if (t.oncomplete) t.oncomplete() }
            })
            return req
          },
        })
        return t
      },
    }
    return {
      open() {
        const req = { result: undefined, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null }
        queueMicrotask(() => { req.result = dbObj; if (req.onsuccess) req.onsuccess() })
        return req
      },
    }
  }
  function loadDB(readFails) {
    const app = readFileSync(new URL('app.js', SITE), 'utf8')
    const m = /^const DB = \(\(\) => \{[\s\S]*?^\}\)\(\);/m.exec(app)
    assert.ok(m, 'DB module must be extractable')
    const sb = {
      LS_PREFIX: 'wtp.ls.', DB_NAME: 'wtp.db.v3', CONFIG: { maxEvents: 1200 },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      indexedDB: fakeIDB(readFails),
      setTimeout, clearTimeout, queueMicrotask,
    }
    vm.runInNewContext(m[0] + '\nthis.DB=DB;', sb)
    return sb.DB
  }

  test('DB.allStrict rejects on a failed IDB read instead of falling back to empty', async () => {
    const db = loadDB(true)
    await db.init()
    assert.equal(db.mode.current, 'idb')
    // The legacy all() silently falls back to localStorage (empty here) ...
    assert.deepEqual([...(await db.all('kv'))], [])
    // ... but a strict read must surface the failure so loadState can abort.
    assert.equal(typeof db.allStrict, 'function', 'allStrict must exist')
    await assert.rejects(() => db.allStrict('kv'))
  })

  test('loadState reads main state strictly so a failed read cannot overwrite history', () => {
    const app = readFileSync(new URL('app.js', SITE), 'utf8')
    const load = extractTopFunction(app, 'loadState')
    assert.ok(load, 'loadState must be extractable')
    assert.match(load, /DB\.allStrict\('kv'\)/)
    assert.match(load, /DB\.allStrict\('userWords'\)/)
    assert.match(load, /DB\.allStrict\('srs'\)/)
    assert.doesNotMatch(load, /DB\.all\('(kv|userWords|srs)'\)/, 'loadState must not use the lossy fallback for core state')
  })

  // --- Fix 7: one shared content-width token across home / practice / chat ---
  test('home, practice and the chat layer share one content width and an aligned topbar', () => {
    const styles = readFileSync(new URL('styles.css', SITE), 'utf8')
    const sceneCss = readFileSync(new URL('scene.css', SITE), 'utf8')
    const html = readFileSync(new URL('index.html', SITE), 'utf8')
    assert.match(styles, /--content-max:\s*1056px/)
    assert.match(styles, /\.views\s*\{[^}]*max-width:\s*var\(--content-max\)/)
    assert.match(styles, /\.view-practice\s*\{[^}]*max-width:\s*var\(--content-max\)/)
    assert.match(styles, /\.train-sheet\s*\{[^}]*max-width:\s*var\(--content-max\)/)
    assert.match(styles, /body\.is-session \.train-sheet\s*\{[^}]*max-width:\s*var\(--content-max\)/)
    assert.match(styles, /body\.is-session \.view-practice[\s\S]*?max-width:\s*var\(--content-max\)/)
    assert.match(sceneCss, /\.scene-layer-shell\s*\{[^}]*width:\s*min\(100%,\s*var\(--content-max\)\)/)
    // topbar stays full-bleed but its inner row aligns to the same content width
    assert.match(html, /class="topbar-inner"/)
    assert.match(styles, /\.topbar-inner\s*\{[^}]*max-width:\s*var\(--content-max\)/)
    // the old tablet re-narrowing must not shrink the plugin pages again
    assert.doesNotMatch(styles, /max-width:\s*760px/)
    assert.doesNotMatch(styles, /max-width:\s*680px/)
  })
}
