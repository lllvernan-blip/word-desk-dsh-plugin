// Word Desk bridge — Host half: static serving under /wd, single-use token /wd/bridge.js, and stateless LLM RPC.
import { randomBytes } from 'node:crypto'
import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { extname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BlockAssembler, createAssistantMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'

const ROOT = fileURLToPath(new URL('../assets/wd/', import.meta.url))
const BASE = '/wd'
const CHANNEL = '/wd-bridge'
const ENDPOINT = 'complete'
const CANCEL_ENDPOINT = 'cancel'
const CATALOG_ENDPOINT = 'catalog'
const TOKEN_TTL_MS = 30 * 60 * 1000
const MAX_TOKENS = 64
const MAX_MESSAGES = 40
const MAX_MESSAGE_CHARS = 4000
const MAX_TOTAL_CHARS = 24000
const MAX_OUTPUT_TOKENS = 8192
const DEFAULT_OUTPUT_TOKENS = 4096
const REQUEST_TIMEOUT_MS = 170 * 1000
const PAGE_TIMEOUT_MS = REQUEST_TIMEOUT_MS * 2 + 20 * 1000
const MAX_REQUEST_ID_CHARS = 128
const ROW_LOCATION = '「插件」→ 「单词场景练习台」 → word-desk-bridge'
const NO_MODEL_MESSAGE = `当前 DSH 还没有可用的模型。请打开${ROW_LOCATION}，在 provider / model 里选择一个可用的组合再保存；如果下拉是空的，请先在 DSH 设置里登录或添加模型账号，然后回到这一行点「重新读取」。不需要修改任何配置文件。`
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.mp3': 'audio/mpeg',
}

export const name = 'word-desk-dsh-plugin'
export const inject = ['webServer', 'llm', 'connection']
export const Config = z.object({
  provider: z.string().default('').volatile(),
  model: z.string().default('').volatile(),
})

const configField = (value, fallback) => {
  const cur = value && typeof value.get === 'function' ? value.get() : value
  return typeof cur === 'string' ? cur : fallback
}

function serviceOf(ctx, svc) {
  try { if (typeof ctx.get === 'function') return ctx.get(svc) } catch {}
  return ctx[svc]
}

function providerInfos(ctx) {
  try {
    const list = ctx.llm.listProviders()
    return Array.isArray(list) ? list.filter(x => x && typeof x.id === 'string' && x.id.length > 0) : []
  } catch { return [] }
}

async function modelsOf(ctx, provider) {
  try {
    const list = await ctx.llm.listModels(provider)
    return Array.isArray(list)
      ? list.filter(x => x && typeof x.id === 'string' && x.id.length > 0)
          .map(x => ({ id: x.id, name: typeof x.name === 'string' && x.name.length > 0 ? x.name : x.id }))
      : []
  } catch { return [] }
}

function hostDefaultSelection(ctx) {
  const svc = serviceOf(ctx, 'agentDefaultModel')
  if (!svc || typeof svc.currentSelection !== 'function') return undefined
  try {
    const sel = svc.currentSelection()
    if (sel && typeof sel.provider === 'string' && typeof sel.model === 'string' && sel.provider && sel.model) {
      return { provider: sel.provider, model: sel.model }
    }
  } catch {}
  return undefined
}

async function resolveModelRoute(ctx, config) {
  const cp = configField(config?.provider, '').trim()
  const cm = configField(config?.model, '').trim()
  if (cp && cm) return { provider: cp, model: cm, source: 'plugin-config' }
  const hostDefault = hostDefaultSelection(ctx)
  if (hostDefault) return { ...hostDefault, source: 'host-default' }
  if (cp) {
    const adv = await modelsOf(ctx, cp)
    if (adv.length > 0) return { provider: cp, model: adv[0].id, source: 'plugin-config' }
  }
  for (const info of providerInfos(ctx)) {
    const adv = await modelsOf(ctx, info.id)
    if (adv.length > 0) return { provider: info.id, model: adv[0].id, source: 'first-available' }
  }
  return undefined
}

async function readCatalog(ctx, config) {
  const providers = []
  for (const info of providerInfos(ctx)) {
    providers.push({
      id: info.id,
      name: typeof info.name === 'string' && info.name.length > 0 ? info.name : info.id,
      models: await modelsOf(ctx, info.id),
    })
  }
  return {
    providers,
    default: hostDefaultSelection(ctx) ?? null,
    configured: { provider: configField(config?.provider, '').trim(), model: configField(config?.model, '').trim() },
    effective: (await resolveModelRoute(ctx, config)) ?? null,
  }
}

const issued = new Map()
const inflight = new Map()

function issueToken() {
  const token = randomBytes(24).toString('hex')
  const now = Date.now()
  for (const [v, exp] of issued) if (exp <= now) issued.delete(v)
  while (issued.size >= MAX_TOKENS) issued.delete(issued.keys().next().value)
  issued.set(token, now + TOKEN_TTL_MS)
  return token
}

function consumeToken(token) {
  if (typeof token !== 'string' || !token) return false
  const exp = issued.get(token)
  if (exp === undefined) return false
  issued.delete(token)
  return exp > Date.now()
}

function expectedOrigins(ctx) {
  const origins = ['dsh-app://app']
  try { origins.push(ctx.webServer.getOrigin()) } catch {}
  return origins
}

function write(res, status, headers, body) {
  res.writeHead(status, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers })
  if (body === undefined) res.end()
  else res.end(body)
}

const notFound = (res) => write(res, 404, { 'content-type': 'text/plain; charset=utf-8' }, 'not found')

// The installed plugin stores small MP3s contiguously. Keep the original
// /words/foo.mp3 address so the iframe, old cached indexes and offline
// per-word Service Worker entries don't need a format or storage migration.
let audioIndex
function servePackedWord(req, res, word) {
  if (audioIndex === undefined) {
    try {
      const index = JSON.parse(readFileSync(join(ROOT, 'audio-neural', 'index.json'), 'utf8'))
      audioIndex = index.version === 2 && Array.isArray(index.packs) && index.words ? index : null
    } catch { audioIndex = null }
  }
  if (!audioIndex) return false
  const slot = audioIndex.words[word]
  if (!Array.isArray(slot) || slot.length !== 3 || !slot.every(Number.isSafeInteger)) { notFound(res); return true }
  const [part, offset, length] = slot
  const pack = audioIndex.packs[part]
  if (typeof pack !== 'string' || !/^pack-slim-[0-9]{3}\.bin$/.test(pack) || offset < 0 || length < 1 || length > 65536) {
    notFound(res)
    return true
  }
  let fd, bytes
  try {
    fd = openSync(join(ROOT, 'audio-neural', pack), 'r')
    const stat = fstatSync(fd)
    if (!stat.isFile() || offset > stat.size - length) { notFound(res); return true }
    if (req.method !== 'HEAD') {
      bytes = Buffer.allocUnsafe(length)
      if (readSync(fd, bytes, 0, length, offset) !== length) { notFound(res); return true }
    }
  } catch { notFound(res); return true }
  finally { if (fd !== undefined) closeSync(fd) }
  write(res, 200, { 'content-type': MIME['.mp3'], 'content-length': String(length) }, bytes)
  return true
}

function serveFile(req, res, relative) {
  const parts = relative.split('/')
  if (parts.some(p => p === '' || p.startsWith('.'))) return notFound(res)
  const word = /^audio-neural\/words\/([a-z]+)\.mp3$/.exec(relative)
  if (word && servePackedWord(req, res, word[1])) return
  const file = normalize(join(ROOT, ...parts))
  if (!file.startsWith(ROOT.endsWith(sep) ? ROOT : `${ROOT}${sep}`)) return notFound(res)
  let stat
  try { stat = statSync(file) } catch { return notFound(res) }
  if (!stat.isFile()) return notFound(res)
  const headers = { 'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream', 'content-length': String(stat.size) }
  if (req.method === 'HEAD') return write(res, 200, headers)
  write(res, 200, headers, readFileSync(file))
}

function bridgeSource(token) {
  return `(() => {
  'use strict'
  const NS = 'word-desk-dsh', parent = window.parent, selfOrigin = window.location.origin
  let token = ${JSON.stringify(token)}, seq = 0, chain = Promise.resolve()
  const pending = new Map()
  const send = (p) => { try { parent.postMessage(Object.assign({}, p, { type: NS + ':' + p.type }), selfOrigin === 'null' ? '*' : selfOrigin) } catch (_) {} }
  const ready = () => send({ type: 'ready', token })
  const trusted = (e) => e.source === parent && (selfOrigin === 'null' ? e.origin === 'null' || e.origin === '' : e.origin === selfOrigin)

  window.addEventListener('message', (e) => {
    if (!trusted(e)) return
    const m = e.data
    if (!m || typeof m !== 'object') return
    if (m.type === NS + ':hello') { ready(); return }
    if (m.type === NS + ':token' && typeof m.token === 'string') { token = m.token; return }
    if (m.type === NS + ':answer' || m.type === NS + ':error') {
      const job = pending.get(m.requestId)
      if (!job) return
      pending.delete(m.requestId)
      if (m.type === NS + ':answer') job.resolve(String(m.text || ''))
      else job.reject(new Error(String(m.message || 'AI 调用失败')))
    }
  })

  const sendAsk = (req) => new Promise((resolve, reject) => {
    const p = req && typeof req === 'object' ? req : {}
    const requestId = 'wd-' + (++seq) + '-' + Date.now().toString(36)
    pending.set(requestId, { resolve, reject })
    const startedWith = token
    send({
      type: 'ask', token: startedWith, requestId,
      messages: Array.isArray(p.messages) ? p.messages : undefined,
      prompt: typeof p.prompt === 'string' ? p.prompt : undefined,
      maxTokens: typeof p.maxTokens === 'number' ? p.maxTokens : undefined,
    })
    setTimeout(() => {
      const job = pending.get(requestId)
      if (!job) return
      pending.delete(requestId)
      send({ type: 'cancel', token: startedWith, requestId })
      job.reject(new Error('模型响应超时，请重试'))
    }, ${PAGE_TIMEOUT_MS})
  })

  window.WordDeskBridge = {
    available: true,
    ask: (req) => { const run = () => sendAsk(req); const next = chain.then(run, run); chain = next.then(() => {}, () => {}); return next },
  }
  ready()
})()
`
}

function normalizeMessages(body) {
  const raw = Array.isArray(body.messages) ? body.messages : typeof body.prompt === 'string' ? [{ role: 'user', text: body.prompt }] : []
  const system = [], turns = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const role = item.role === 'system' || item.role === 'assistant' ? item.role : item.role === 'user' ? 'user' : ''
    const text = typeof item.text === 'string' ? item.text.trim() : ''
    if (!role || !text) continue
    const entry = { role, text: text.slice(0, MAX_MESSAGE_CHARS) }
    if (role === 'system') system.push(entry)
    else turns.push(entry)
  }
  return [...system, ...turns.slice(-MAX_MESSAGES)]
}

function budgetMessages(picked) {
  const system = picked.filter(x => x.role === 'system')
  const turns = []
  let total = system.reduce((s, x) => s + x.text.length, 0)
  for (let i = picked.length - 1; i >= 0; i -= 1) {
    const x = picked[i]
    if (x.role === 'system') continue
    if (total + x.text.length > MAX_TOTAL_CHARS) break
    total += x.text.length
    turns.push(x)
  }
  turns.reverse()
  while (turns.length && turns[0].role === 'assistant') turns.shift()
  return [...system, ...turns]
}

const toLlmMessages = (budgeted, provider, model) => budgeted.map(item => {
  if (item.role === 'system') return createSystemMessage(item.text)
  if (item.role === 'assistant') return createAssistantMessage({ content: [{ type: 'text', text: item.text }], source: { provider, model } })
  return createUserMessage({ content: [{ type: 'text', text: item.text }], source: { kind: 'user' } })
})

function failure(code, message, nextToken, details) {
  const payload = details && typeof details === 'object' ? { ...details } : {}
  if (typeof nextToken === 'string' && nextToken) payload.nextToken = nextToken
  return { ok: false, nextToken, error: { code, message, details: payload } }
}

function looksLikeRouteMismatch(message, code) {
  if (typeof code === 'string' && /^(NO_ADAPTER|MODEL_UNSUPPORTED|UNKNOWN_MODEL)$/.test(code)) return true
  const text = typeof message === 'string' ? message : ''
  return /(provider|model)/i.test(text)
    && /not\s*found|not\s*exist|unknown|no\s+adapter|not\s+supported|unsupported|no\s+such|invalid\s+model|model\s+not|provider\s+not|not\s+(configured|available|registered)/i.test(text)
}

const routeMismatchHint = (provider, model) =>
  `模型调用失败：当前 DSH 里不能使用「${provider} / ${model}」这个组合。请打开${ROW_LOCATION}，从 provider / model 下拉里选择一个可用的组合再保存；不需要修改任何配置文件。`

export function apply(ctx, config) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: BASE,
    handler(req, res) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res)
      const url = new URL(req.url ?? '/', 'http://placeholder')
      let rest
      try { rest = decodeURIComponent(url.pathname.slice(BASE.length)) } catch { return notFound(res) }
      if (rest === '' || rest === '/') rest = '/index.html'
      if (rest === '/bridge.js') {
        const body = bridgeSource(issueToken())
        return write(res, 200, { 'content-type': 'text/javascript; charset=utf-8', 'content-length': String(Buffer.byteLength(body)) }, req.method === 'HEAD' ? undefined : body)
      }
      serveFile(req, res, rest.replace(/^\/+/, ''))
    },
  }), 'word-desk: /wd static route')

  const ORIGINAL = Symbol.for('cordis.original')
  const connectionService = ctx.connection[ORIGINAL]
  ctx.effect(() => connectionService.register(ctx, CHANNEL, async (endpoint, payload) => {
    const body = payload && typeof payload === 'object' ? payload : {}
    const checkOrigin = (tok) => {
      const origins = expectedOrigins(ctx)
      if (typeof body.origin === 'string' && origins.includes(body.origin)) return null
      return failure('word-desk/bad-origin', `unexpected page origin: ${String(body.origin)}`, tok, tok ? { expected: origins } : undefined)
    }

    if (endpoint === CATALOG_ENDPOINT) {
      const bad = checkOrigin(); if (bad) return bad
      try { return { ok: true, value: await readCatalog(ctx, config) } }
      catch (err) { return failure('word-desk/catalog-failed', err instanceof Error ? err.message : String(err)) }
    }
    if (endpoint === CANCEL_ENDPOINT) {
      const bad = checkOrigin(); if (bad) return bad
      const requestId = typeof body.requestId === 'string' ? body.requestId : ''
      const job = requestId ? inflight.get(requestId) : undefined
      if (!job || job.token !== body.token) return { ok: true, value: { cancelled: false } }
      job.controller.abort()
      return { ok: true, value: { cancelled: true } }
    }
    if (endpoint !== ENDPOINT) return failure('word-desk/unknown-endpoint', `unknown endpoint: ${endpoint}`)
    if (!consumeToken(body.token)) return failure('word-desk/bad-token', 'bridge token missing, expired, or already used')

    const nextToken = issueToken()
    const bad = checkOrigin(nextToken); if (bad) return bad
    const budgeted = budgetMessages(normalizeMessages(body))
    if (!budgeted.some(x => x.role === 'user')) return failure('word-desk/empty-prompt', 'no user message left to send after budgeting the conversation', nextToken)

    const requestId = typeof body.requestId === 'string' && body.requestId.length > 0 && body.requestId.length <= MAX_REQUEST_ID_CHARS ? body.requestId : ''
    const requestController = new AbortController()
    if (requestId) inflight.set(requestId, { token: body.token, controller: requestController })

    try {
      if (requestController.signal.aborted) return failure('word-desk/cancelled', 'request cancelled before it reached the model', nextToken)
      const requested = Number(body.maxTokens)
      const maxTokens = Number.isFinite(requested) ? Math.min(MAX_OUTPUT_TOKENS, Math.max(128, Math.round(requested))) : DEFAULT_OUTPUT_TOKENS
      const route = await resolveModelRoute(ctx, config)
      if (!route) return failure('word-desk/no-model', NO_MODEL_MESSAGE, nextToken)
      const { provider, model } = route
      const messages = toLlmMessages(budgeted, provider, model)

      const runOnce = async (reasoningEffort) => {
        const controller = new AbortController()
        let timedOut = false, deadlineReject
        const deadline = new Promise((_, reject) => { deadlineReject = reject })
        const timer = setTimeout(() => { timedOut = true; controller.abort(); deadlineReject(new Error('model call timed out')) }, REQUEST_TIMEOUT_MS)
        const onCancel = () => controller.abort()
        requestController.signal.addEventListener('abort', onCancel, { once: true })
        const assembler = new BlockAssembler()
        const options = { provider, model, messages, maxTokens, signal: controller.signal }
        if (reasoningEffort) options.reasoningEffort = reasoningEffort
        const iterate = (async () => {
          for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
          return { assembler, finish: assembler.finish, timedOut: false, cancelled: requestController.signal.aborted, thrown: null }
        })()
        iterate.catch(() => {})
        try { return await Promise.race([iterate, deadline]) }
        catch (err) {
          return {
            assembler, finish: null, timedOut, cancelled: requestController.signal.aborted,
            thrown: err instanceof Error ? err.message : String(err),
            thrownCode: err && typeof err === 'object' && typeof err.code === 'string' ? err.code : undefined,
          }
        } finally {
          clearTimeout(timer)
          requestController.signal.removeEventListener('abort', onCancel)
        }
      }

      const textOf = (asm) => asm.blocks().filter(b => b.type === 'text').map(b => b.text).join('').trim()
      const unsupportedEffort = (fin) => fin?.kind === 'error'
        && (fin.failure?.code === 'UNSUPPORTED_REASONING_EFFORT' || /reasoning/i.test(String(fin.failure?.message ?? '')))

      let attempt = await runOnce('off')
      if (!attempt.thrown && !attempt.cancelled && (unsupportedEffort(attempt.finish) || (attempt.finish?.kind === 'max-tokens' && textOf(attempt.assembler) === ''))) {
        attempt = await runOnce(undefined)
      }
      if (attempt.cancelled) return failure('word-desk/cancelled', 'request cancelled by the page', nextToken)
      if (attempt.thrown) {
        if (attempt.timedOut) return failure('word-desk/timeout', 'model call timed out', nextToken)
        const mismatch = looksLikeRouteMismatch(attempt.thrown, attempt.thrownCode)
        return failure('word-desk/llm-threw', mismatch ? routeMismatchHint(provider, model) : attempt.thrown, nextToken, mismatch ? { raw: attempt.thrown } : undefined)
      }
      const finish = attempt.finish
      if (!finish) return failure('word-desk/llm-failed', 'model stream ended without a finish reason', nextToken)
      if (finish.kind === 'error') {
        const failureInfo = finish.failure ?? null
        const raw = failureInfo?.message ?? 'model stream failed'
        return failure('word-desk/llm-failed', looksLikeRouteMismatch(raw, failureInfo?.code) ? routeMismatchHint(provider, model) : raw, nextToken, { failure: failureInfo })
      }
      if (finish.kind === 'aborted') return failure('word-desk/llm-aborted', 'model stream aborted', nextToken)

      return { ok: true, nextToken, value: { text: textOf(attempt.assembler), provider, model, source: route.source, finish: finish.kind, nextToken } }
    } finally {
      const job = requestId ? inflight.get(requestId) : undefined
      if (job && job.controller === requestController) inflight.delete(requestId)
    }
  }), 'word-desk: bridge rpc channel')
}
