/**
 * Word Desk bridge — Host half.
 *
 * Responsibilities:
 *   1. Serve the untouched Word Desk static site under /wd (assets/wd).
 *   2. Serve /wd/bridge.js with a fresh single-use token embedded in it.
 *   3. Answer the page's RPC calls by calling ctx.llm.stream without a
 *      sessionId and assembling the text with BlockAssembler.
 *
 * Nothing is written to disk; no session history is touched. Conversation
 * state lives in the page (IndexedDB); every call is stateless here.
 *
 * Token model: one token is issued when bridge.js is served. Each RPC call
 * consumes that token and the response carries the next single-use token, so
 * a long chat never reuses a token while any other page still cannot call.
 */
import { randomBytes } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { extname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BlockAssembler,
  createAssistantMessage,
  createSystemMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'

const ROOT = fileURLToPath(new URL('../assets/wd/', import.meta.url))
const BASE = '/wd'
const CHANNEL = '/wd-bridge'
const ENDPOINT = 'complete'
const CANCEL_ENDPOINT = 'cancel'
const TOKEN_TTL_MS = 30 * 60 * 1000
const MAX_TOKENS = 64
const MAX_MESSAGES = 40
const MAX_MESSAGE_CHARS = 4000
const MAX_TOTAL_CHARS = 24000
const MAX_OUTPUT_TOKENS = 8192
const DEFAULT_OUTPUT_TOKENS = 4096
const REQUEST_TIMEOUT_MS = 170 * 1000
// One request may run two attempts (reasoning off, then the provider default),
// so the page must not give up before the Host's worst case plus transport.
const PAGE_TIMEOUT_MS = REQUEST_TIMEOUT_MS * 2 + 20 * 1000
const MAX_REQUEST_ID_CHARS = 128
const CATALOG_ENDPOINT = 'catalog'
// The plugin row this package inserts into the profile. Every hint that asks
// the person to change the model points here, because this is the only place
// they have to touch: the Plugins page writes the profile itself.
const ROW_LOCATION = '「插件」→ Word Desk → word-desk-bridge'
const NO_MODEL_MESSAGE = `当前 DSH 还没有可用的模型。请打开${ROW_LOCATION}，在 provider / model 里选择一个可用的组合再保存；如果下拉是空的，请先在 DSH 设置里登录或添加模型账号，然后回到这一行点「重新读取」。不需要修改任何配置文件。`

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
}

export const name = 'word-desk-dsh-plugin'
export const inject = ['webServer', 'llm', 'connection']

/**
 * Both fields are volatile: the Loader commits a settings write into the
 * running references instead of remounting the plugin, which is what lets the
 * Plugins page change the model without dropping the bridge's tokens.
 *
 * They deliberately carry no built-in values. An empty field means "use what
 * this DSH already has" (the agent default model, or the first advertised
 * provider/model), so a package built on one machine runs on any other.
 */
export const Config = z.object({
  provider: z.string().default('').volatile(),
  model: z.string().default('').volatile(),
})

/**
 * Read one config field per request. The Host passes the schema-resolved
 * config, so a volatile field is a reference the Loader updates in place; a
 * plain value is still accepted from callers that hand over raw config.
 */
function configField(value, fallback) {
  const current = value && typeof value.get === 'function' ? value.get() : value
  return typeof current === 'string' ? current : fallback
}

/** Read a host service without requiring it in `inject`, so older profiles still load. */
function serviceOf(ctx, name) {
  try {
    if (typeof ctx.get === 'function') return ctx.get(name)
  } catch {
    // A service that is not mounted must not take the plugin down.
  }
  return ctx[name]
}

/** Registered provider routes, or an empty list when the host cannot answer. */
function providerInfos(ctx) {
  try {
    const providers = ctx.llm.listProviders()
    if (!Array.isArray(providers)) return []
    return providers.filter(item => item && typeof item.id === 'string' && item.id.length > 0)
  } catch {
    return []
  }
}

/** One provider's advertised models; an empty list when the adapter cannot answer. */
async function modelsOf(ctx, provider) {
  try {
    const models = await ctx.llm.listModels(provider)
    if (!Array.isArray(models)) return []
    return models
      .filter(item => item && typeof item.id === 'string' && item.id.length > 0)
      .map(item => ({
        id: item.id,
        name: typeof item.name === 'string' && item.name.length > 0 ? item.name : item.id,
      }))
  } catch {
    return []
  }
}

/** The model this DSH already uses when a Session names none. */
function hostDefaultSelection(ctx) {
  const service = serviceOf(ctx, 'agentDefaultModel')
  if (!service || typeof service.currentSelection !== 'function') return undefined
  try {
    const selection = service.currentSelection()
    if (!selection || typeof selection.provider !== 'string' || typeof selection.model !== 'string') return undefined
    if (selection.provider.length === 0 || selection.model.length === 0) return undefined
    return { provider: selection.provider, model: selection.model }
  } catch {
    return undefined
  }
}

/**
 * Pick the provider/model every request uses.
 *
 * Order: an explicit plugin setting, then this DSH's own default model, then
 * the first provider with an advertised model. Nothing here assumes the
 * author's provider or model exists; when no route can be found the caller
 * answers with `NO_MODEL_MESSAGE` instead of calling the model with junk.
 */
async function resolveModelRoute(ctx, config) {
  const configuredProvider = configField(config?.provider, '').trim()
  const configuredModel = configField(config?.model, '').trim()
  // A complete explicit pair is authoritative even when the adapter does not
  // advertise the id: some adapters accept model ids they do not list, and the
  // stream itself is the honest test.
  if (configuredProvider && configuredModel) {
    return { provider: configuredProvider, model: configuredModel, source: 'plugin-config' }
  }

  const hostDefault = hostDefaultSelection(ctx)
  if (hostDefault) return { ...hostDefault, source: 'host-default' }

  if (configuredProvider) {
    const advertised = await modelsOf(ctx, configuredProvider)
    if (advertised.length > 0) {
      return { provider: configuredProvider, model: advertised[0].id, source: 'plugin-config' }
    }
  }

  for (const info of providerInfos(ctx)) {
    const advertised = await modelsOf(ctx, info.id)
    if (advertised.length > 0) {
      return { provider: info.id, model: advertised[0].id, source: 'first-available' }
    }
  }

  return undefined
}

/** Everything the Plugins page needs to offer real choices instead of blank inputs. */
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
    configured: {
      provider: configField(config?.provider, '').trim(),
      model: configField(config?.model, '').trim(),
    },
    effective: (await resolveModelRoute(ctx, config)) ?? null,
  }
}

/** Issued bridge tokens, value -> expiry timestamp. */
const issued = new Map()

/** Running requests, keyed by the page's request id: the token that started it and its abort controller. */
const inflight = new Map()

function issueToken() {
  const token = randomBytes(24).toString('hex')
  const now = Date.now()
  for (const [value, expiresAt] of issued) {
    if (expiresAt <= now) issued.delete(value)
  }
  while (issued.size >= MAX_TOKENS) {
    const oldest = issued.keys().next().value
    issued.delete(oldest)
  }
  issued.set(token, now + TOKEN_TTL_MS)
  return token
}

function consumeToken(token) {
  if (typeof token !== 'string' || token.length === 0) return false
  const expiresAt = issued.get(token)
  if (expiresAt === undefined) return false
  issued.delete(token)
  return expiresAt > Date.now()
}

function expectedOrigins(ctx) {
  const origins = ['dsh-app://app']
  try {
    origins.push(ctx.webServer.getOrigin())
  } catch {
    // Listener not bound yet; the transport's own Host/Origin fence still applies.
  }
  return origins
}

function write(res, status, headers, body) {
  res.writeHead(status, {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  })
  if (body === undefined) res.end()
  else res.end(body)
}

function notFound(res) {
  write(res, 404, { 'content-type': 'text/plain; charset=utf-8' }, 'not found')
}

function serveFile(req, res, relative) {
  const parts = relative.split('/')
  if (parts.some(part => part === '' || part.startsWith('.'))) return notFound(res)
  const file = normalize(join(ROOT, ...parts))
  if (!file.startsWith(ROOT.endsWith(sep) ? ROOT : `${ROOT}${sep}`)) return notFound(res)
  let stat
  try {
    stat = statSync(file)
  } catch {
    return notFound(res)
  }
  if (!stat.isFile()) return notFound(res)
  const type = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream'
  const headers = { 'content-type': type, 'content-length': String(stat.size) }
  if (req.method === 'HEAD') return write(res, 200, headers)
  write(res, 200, headers, readFileSync(file))
}

/**
 * Page-side transport. No UI: the Word Desk page calls
 * `window.WordDeskBridge.ask({ messages })` and gets a Promise back.
 * The host component (lib/client.js) relays requests to the RPC channel.
 */
function bridgeSource(token) {
  return `(() => {
  'use strict'
  const NS = 'word-desk-dsh'
  const parent = window.parent
  const selfOrigin = window.location.origin
  let token = ${JSON.stringify(token)}
  let seq = 0
  const pending = new Map()

  const send = (payload) => {
    try {
      parent.postMessage(Object.assign({}, payload, { type: NS + ':' + payload.type }), selfOrigin === 'null' ? '*' : selfOrigin)
    } catch (_) {}
  }
  const ready = () => send({ type: 'ready', token })

  // Same-origin iframe: the only accepted sender is our parent frame with our
  // own origin. Electron's custom scheme can report "null" for both sides.
  const trusted = (event) => {
    if (event.source !== parent) return false
    if (selfOrigin === 'null') return event.origin === 'null' || event.origin === ''
    return event.origin === selfOrigin
  }

  window.addEventListener('message', (event) => {
    if (!trusted(event)) return
    const message = event.data
    if (!message || typeof message !== 'object') return
    if (message.type === NS + ':hello') { ready(); return }
    if (message.type === NS + ':token' && typeof message.token === 'string') { token = message.token; return }
    if (message.type === NS + ':answer' || message.type === NS + ':error') {
      const job = pending.get(message.requestId)
      if (!job) return
      pending.delete(message.requestId)
      if (message.type === NS + ':answer') job.resolve(String(message.text || ''))
      else job.reject(new Error(String(message.message || 'AI 调用失败')))
    }
  })

  const sendAsk = (request) => new Promise((resolve, reject) => {
    const payload = request && typeof request === 'object' ? request : {}
    const requestId = 'wd-' + (++seq) + '-' + Date.now().toString(36)
    pending.set(requestId, { resolve, reject })
    // Read the token at send time: each Host answer rotates it, so a burst of
    // concurrent asks must not all carry the pre-rotation token.
    const startedWith = token
    send({
      type: 'ask',
      token: startedWith,
      requestId,
      messages: Array.isArray(payload.messages) ? payload.messages : undefined,
      prompt: typeof payload.prompt === 'string' ? payload.prompt : undefined,
      maxTokens: typeof payload.maxTokens === 'number' ? payload.maxTokens : undefined,
    })
    setTimeout(() => {
      const job = pending.get(requestId)
      if (!job) return
      pending.delete(requestId)
      // Giving up here must stop the Host too: otherwise the call keeps
      // billing, and the next ask queues behind it.
      send({ type: 'cancel', token: startedWith, requestId })
      job.reject(new Error('模型响应超时，请重试'))
    }, ${PAGE_TIMEOUT_MS})
  })

  // One token is valid for exactly one Host call. Serialize asks so the next
  // request sends the token rotated by the previous answer; otherwise a burst
  // of concurrent asks would present a stale token and be rejected.
  let chain = Promise.resolve()
  const ask = (request) => {
    const run = () => sendAsk(request)
    const next = chain.then(run, run)
    chain = next.then(() => {}, () => {})
    return next
  }

  window.WordDeskBridge = { ask, available: true }
  ready()
})()
`
}

function normalizeMessages(body) {
  const raw = Array.isArray(body.messages)
    ? body.messages
    : typeof body.prompt === 'string'
      ? [{ role: 'user', text: body.prompt }]
      : []
  const system = []
  const turns = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const role = item.role === 'system' || item.role === 'assistant' ? item.role : item.role === 'user' ? 'user' : ''
    const text = typeof item.text === 'string' ? item.text.trim() : ''
    if (!role || text.length === 0) continue
    const entry = { role, text: text.slice(0, MAX_MESSAGE_CHARS) }
    // Count truncation must not drop the system prompt: it is the coaching
    // contract for the whole conversation, so only turns are capped here and
    // the character budget in toLlmMessages decides which turns survive.
    if (role === 'system') system.push(entry)
    else turns.push(entry)
  }
  return [...system, ...turns.slice(-MAX_MESSAGES)]
}

function budgetMessages(picked) {
  // Spend the budget from the newest end so an over-long history never drops
  // the current question. System prompts are always kept and lead the list.
  const system = picked.filter((item) => item.role === 'system')
  const turns = []
  let total = system.reduce((sum, item) => sum + item.text.length, 0)
  for (let i = picked.length - 1; i >= 0; i -= 1) {
    const item = picked[i]
    if (item.role === 'system') continue
    if (total + item.text.length > MAX_TOTAL_CHARS) break
    total += item.text.length
    turns.push(item)
  }
  turns.reverse()
  // A truncated history must still open with a user turn.
  while (turns.length && turns[0].role === 'assistant') turns.shift()
  return [...system, ...turns]
}

function toLlmMessages(budgeted, provider, model) {
  return budgeted.map((item) => {
    if (item.role === 'system') return createSystemMessage(item.text)
    if (item.role === 'assistant') {
      return createAssistantMessage({
        content: [{ type: 'text', text: item.text }],
        source: { provider, model },
      })
    }
    return createUserMessage({
      content: [{ type: 'text', text: item.text }],
      source: { kind: 'user' },
    })
  })
}

/**
 * dsh's browser RPC client rebuilds the response as `{ ok, value }` or
 * `{ ok, error: { code, message, details } }` — any extra top-level field is
 * dropped before the caller sees it. So the rotated token travels inside
 * `value.nextToken` on success and `error.details.nextToken` on failure.
 */
function failure(code, message, nextToken, details) {
  const payload = details && typeof details === 'object' ? { ...details } : {}
  if (typeof nextToken === 'string' && nextToken) payload.nextToken = nextToken
  return { ok: false, nextToken, error: { code, message, details: payload } }
}

/**
 * An unknown provider/model is the most common first-run failure: the route
 * this DSH offers is rarely the one a package was built with. dsh reports it
 * either as a thrown LlmError or as an `error` finish chunk, and the raw text
 * is adapter jargon (`no adapter registered for provider "x"`), so recognize
 * that shape and answer with the one place the person can change it.
 */
function looksLikeRouteMismatch(message, code) {
  if (typeof code === 'string' && /^(NO_ADAPTER|MODEL_UNSUPPORTED|UNKNOWN_MODEL)$/.test(code)) return true
  const text = typeof message === 'string' ? message : ''
  if (!/(provider|model)/i.test(text)) return false
  return /not\s*found|not\s*exist|unknown|no\s+adapter|not\s+supported|unsupported|no\s+such|invalid\s+model|model\s+not|provider\s+not|not\s+(configured|available|registered)/i.test(text)
}

function routeMismatchHint(provider, model) {
  return `模型调用失败：当前 DSH 里不能使用「${provider} / ${model}」这个组合。请打开${ROW_LOCATION}，从 provider / model 下拉里选择一个可用的组合再保存；不需要修改任何配置文件。`
}

export function apply(ctx, config) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: BASE,
    handler(req, res) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res)
      const url = new URL(req.url ?? '/', 'http://placeholder')
      let rest
      try {
        rest = decodeURIComponent(url.pathname.slice(BASE.length))
      } catch {
        return notFound(res)
      }
      if (rest === '' || rest === '/') rest = '/index.html'

      if (rest === '/bridge.js') {
        const body = bridgeSource(issueToken())
        const headers = {
          'content-type': 'text/javascript; charset=utf-8',
          'content-length': String(Buffer.byteLength(body)),
        }
        return write(res, 200, headers, req.method === 'HEAD' ? undefined : body)
      }

      serveFile(req, res, rest.replace(/^\/+/, ''))
    },
  }), 'word-desk: /wd static route')

  // dsh 0.2.2-rc.5 bug: ctx.connection.rpc.handle resolves `webServer` from the
  // Connection service's own fiber (which only injects `credentials`), so it
  // throws "cannot get property webServer without inject" for outside plugins.
  // Registering through the same service with our own ctx (which injects
  // webServer) mounts the identical channel + HTTP bridge.
  const ORIGINAL = Symbol.for('cordis.original')
  const connectionService = ctx.connection[ORIGINAL]
  ctx.effect(() => connectionService.register(ctx, CHANNEL, async (endpoint, payload) => {
    const body = payload && typeof payload === 'object' ? payload : {}

    // The Plugins page asks this read-only endpoint to fill its dropdowns with
    // the routes this host actually has. It issues no token and touches no
    // model: only names this page is allowed to render anyway.
    if (endpoint === CATALOG_ENDPOINT) {
      const origins = expectedOrigins(ctx)
      if (typeof body.origin !== 'string' || !origins.includes(body.origin)) {
        return failure('word-desk/bad-origin', `unexpected page origin: ${String(body.origin)}`)
      }
      try {
        return { ok: true, value: await readCatalog(ctx, config) }
      } catch (error) {
        return failure('word-desk/catalog-failed', error instanceof Error ? error.message : String(error))
      }
    }

    if (endpoint === CANCEL_ENDPOINT) {
      const origins = expectedOrigins(ctx)
      if (typeof body.origin !== 'string' || !origins.includes(body.origin)) {
        return failure('word-desk/bad-origin', `unexpected page origin: ${String(body.origin)}`)
      }
      const requestId = typeof body.requestId === 'string' ? body.requestId : ''
      const job = requestId ? inflight.get(requestId) : undefined
      // Only the caller that started the request may stop it, and the token it
      // presented then is the capability. Cancelling must not rotate tokens:
      // the in-flight `complete` answer still carries the next one.
      if (!job || job.token !== body.token) return { ok: true, value: { cancelled: false } }
      job.controller.abort()
      return { ok: true, value: { cancelled: true } }
    }

    if (endpoint !== ENDPOINT) {
      return failure('word-desk/unknown-endpoint', `unknown endpoint: ${endpoint}`)
    }
    if (!consumeToken(body.token)) {
      return failure('word-desk/bad-token', 'bridge token missing, expired, or already used')
    }
    // The presented token was valid, so hand back the next single-use token even
    // when this request itself fails — one bad request must not brick the page.
    const nextToken = issueToken()

    const origins = expectedOrigins(ctx)
    if (typeof body.origin !== 'string' || !origins.includes(body.origin)) {
      return failure('word-desk/bad-origin', `unexpected page origin: ${String(body.origin)}`, nextToken, { expected: origins })
    }

    const budgeted = budgetMessages(normalizeMessages(body))
    // Budgeting can drop the only user turn (an oversized system prompt leaves
    // no room for it), so the check has to run on what is actually sent.
    if (!budgeted.some(item => item.role === 'user')) {
      return failure('word-desk/empty-prompt', 'no user message left to send after budgeting the conversation', nextToken)
    }

    const requestId = typeof body.requestId === 'string' && body.requestId.length > 0 && body.requestId.length <= MAX_REQUEST_ID_CHARS
      ? body.requestId
      : ''
    const requestController = new AbortController()
    if (requestId) inflight.set(requestId, { token: body.token, controller: requestController })

    try {
      if (requestController.signal.aborted) {
        return failure('word-desk/cancelled', 'request cancelled before it reached the model', nextToken)
      }

      const requested = Number(body.maxTokens)
      const maxTokens = Number.isFinite(requested)
        ? Math.min(MAX_OUTPUT_TOKENS, Math.max(128, Math.round(requested)))
        : DEFAULT_OUTPUT_TOKENS

      // Read per request: a volatile write from the Plugins page reaches the
      // running references without a remount, so a value captured in apply()
      // would keep answering with the model the user just replaced. An empty
      // setting is resolved against the host instead of a built-in default.
      const route = await resolveModelRoute(ctx, config)
      if (!route) {
        return failure('word-desk/no-model', NO_MODEL_MESSAGE, nextToken)
      }
      const provider = route.provider
      const model = route.model

      const messages = toLlmMessages(budgeted, provider, model)

      const runOnce = async (reasoningEffort) => {
        const controller = new AbortController()
        // A give-up from the page and the per-attempt deadline both abort the
        // stream, but only the deadline is a timeout: the two need different
        // answers, so track which one fired.
        let timedOut = false
        let deadlineReject
        const deadline = new Promise((_, reject) => { deadlineReject = reject })
        const timer = setTimeout(() => {
          timedOut = true
          controller.abort()
          deadlineReject(new Error('model call timed out'))
        }, REQUEST_TIMEOUT_MS)
        const onCancel = () => controller.abort()
        requestController.signal.addEventListener('abort', onCancel, { once: true })
        const assembler = new BlockAssembler()
        const options = { provider, model, messages, maxTokens, signal: controller.signal }
        if (reasoningEffort) options.reasoningEffort = reasoningEffort
        const iterate = (async () => {
          for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
          return { assembler, finish: assembler.finish, timedOut: false, cancelled: requestController.signal.aborted, thrown: null }
        })()
        // The deadline must force a result even when the provider ignores the
        // abort signal and never ends the iterator; otherwise this RPC never
        // settles and the page's serialized ask queue wedges until reload.
        iterate.catch(() => {})
        try {
          return await Promise.race([iterate, deadline])
        } catch (error) {
          return {
            assembler,
            finish: null,
            timedOut,
            cancelled: requestController.signal.aborted,
            thrown: error instanceof Error ? error.message : String(error),
            thrownCode: error && typeof error === 'object' && typeof error.code === 'string' ? error.code : undefined,
          }
        } finally {
          clearTimeout(timer)
          requestController.signal.removeEventListener('abort', onCancel)
        }
      }

      const textOf = (assembler) => assembler.blocks()
        .filter(block => block.type === 'text')
        .map(block => block.text)
        .join('')
        .trim()

      const unsupportedEffort = (finish) => {
        if (!finish || finish.kind !== 'error') return false
        const failure = finish.failure
        return failure?.code === 'UNSUPPORTED_REASONING_EFFORT'
          || /reasoning/i.test(String(failure?.message ?? ''))
      }

      // These are short, structured coaching turns: thinking only burns the user's
      // quota and can truncate the JSON. Ask for reasoning off, and fall back once
      // if this route/model rejects the control.
      let attempt = await runOnce('off')
      if (!attempt.thrown
        && !attempt.cancelled
        && (unsupportedEffort(attempt.finish) || (attempt.finish?.kind === 'max-tokens' && textOf(attempt.assembler) === ''))) {
        attempt = await runOnce(undefined)
      }

      // The page already gave up on this answer, so it must not be billed for a
      // retry it will never see.
      if (attempt.cancelled) {
        return failure('word-desk/cancelled', 'request cancelled by the page', nextToken)
      }

      if (attempt.thrown) {
        if (attempt.timedOut) {
          return failure('word-desk/timeout', 'model call timed out', nextToken)
        }
        const mismatch = looksLikeRouteMismatch(attempt.thrown, attempt.thrownCode)
        return failure(
          'word-desk/llm-threw',
          mismatch ? routeMismatchHint(provider, model) : attempt.thrown,
          nextToken,
          mismatch ? { raw: attempt.thrown } : undefined,
        )
      }

      const finish = attempt.finish
      // A stream that ends without a finish reason would otherwise throw on
      // `finish.kind` and surface as a transport error with no token rotation.
      if (!finish) {
        return failure('word-desk/llm-failed', 'model stream ended without a finish reason', nextToken)
      }
      if (finish.kind === 'error') {
        const failureInfo = finish.failure ?? null
        const raw = failureInfo?.message ?? 'model stream failed'
        const message = looksLikeRouteMismatch(raw, failureInfo?.code) ? routeMismatchHint(provider, model) : raw
        return failure('word-desk/llm-failed', message, nextToken, { failure: failureInfo })
      }
      if (finish.kind === 'aborted') {
        return failure('word-desk/llm-aborted', 'model stream aborted', nextToken)
      }

      const text = textOf(attempt.assembler)
      return { ok: true, nextToken, value: { text, provider, model, source: route.source, finish: finish.kind, nextToken } }
    } finally {
      const job = requestId ? inflight.get(requestId) : undefined
      if (job && job.controller === requestController) inflight.delete(requestId)
    }
  }), 'word-desk: bridge rpc channel')
}
