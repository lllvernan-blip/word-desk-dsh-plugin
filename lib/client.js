// Word Desk bridge — client half.
// Registers three ways into the same same-origin iframe at /wd/index.html:
//   - a right-sidebar tab type (the body and its chip),
//   - a top-bar entry in the conversation header's global leading seat,
//   - a first-class page in the left sidebar rail (sidebar.panellist + main).
// The iframe's page talks to this component with postMessage; this component
// forwards one request to the Host through Connection RPC.
window.__ModuleLoader__.load({
  id: 'word-desk-dsh-plugin',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement

    const TAB_ID = 'word-desk-dsh-plugin'
    const KIND = 'wordDesk'
    const NS = 'word-desk-dsh'
    const IFRAME_SRC = '/wd/index.html'
    // Main-column panel id: a first-class page in the left sidebar rail.
    const PANEL = 'word-desk'
    // The Plugins page dispatches a row's configuration by `<bundle>#<row id>`:
    // this key is what gives the bridge row a configure control.
    const ROW_CONFIG_KEY = 'word-desk-dsh-plugin#word-desk-bridge'
    // The Host force-settles each attempt at its deadline, but a hung transport
    // must not wedge this panel's serialized ask queue forever. Outlast the
    // page's own give-up budget, then fail and release the queue.
    const CLIENT_RPC_TIMEOUT_MS = 400000

    function targetOrigin() {
      const origin = window.location.origin
      return origin === 'null' ? '*' : origin
    }

    function withTimeout(promise, ms, onTimeout) {
      return new Promise((resolve, reject) => {
        let done = false
        const timer = setTimeout(() => {
          if (done) return
          done = true
          try { if (onTimeout) onTimeout() } catch (_) {}
          reject(new Error('模型调用超时，请重试'))
        }, ms)
        Promise.resolve(promise).then(
          (value) => { if (done) return; done = true; clearTimeout(timer); resolve(value) },
          (error) => { if (done) return; done = true; clearTimeout(timer); reject(error) },
        )
      })
    }

    /** Open the practice platform: reveal the right-side tab, or the full page if no Session is on screen. */
    function openPractice(ctx) {
      try {
        // Pages deduplicate per pane, so a repeat click reveals the open tab and
        // expands the column when it is collapsed.
        ctx.sidebarRight.openTab(KIND)
        return
      } catch (error) {
        // No on-screen Session: the right column has nothing to act on, so fall
        // back to the full-width page in the main column.
        console.warn('[word-desk] 侧栏页签打开失败，改为主面板', error)
      }
      try {
        ctx.layout.selectPanel(PANEL)
      } catch (error) {
        console.error('[word-desk] 主面板打开失败', error)
      }
    }

    /** The plugin mark: an open book with a text line. */
    function WordDeskIcon(props) {
      const size = props && props.size || 18
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true', style: { flex: '0 0 auto', display: 'block' },
      },
      h('path', { d: 'M4 5.5A2.5 2.5 0 0 1 6.5 3H19v16.5H6.5A2.5 2.5 0 0 0 4 22z' }),
      h('path', { d: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H19' }),
      h('path', { d: 'M9 7h6' }),
      h('path', { d: 'M9 10.5h4' }))
    }

    /** Top-bar entry: a labeled button in the header's global leading seat. */
    function WordDeskTopBarEntry(ctx) {
      return function WordDeskHeaderButton() {
        return h('button', {
          type: 'button',
          onClick: () => openPractice(ctx),
          title: '打开 Word Desk 练习台',
          'aria-label': '打开 Word Desk 练习台',
          'data-word-desk-topbar': '',
          style: {
            display: 'inline-flex', alignItems: 'center', gap: '6px',
            height: '28px', padding: '0 9px', margin: '0 2px',
            border: '1px solid transparent', borderRadius: '7px',
            background: 'transparent', color: 'inherit',
            font: 'inherit', fontSize: '13px', lineHeight: 1, cursor: 'pointer',
            whiteSpace: 'nowrap', WebkitAppRegion: 'no-drag',
          },
          onMouseEnter: (event) => { event.currentTarget.style.background = 'rgba(127,127,127,0.12)' },
          onMouseLeave: (event) => { event.currentTarget.style.background = 'transparent' },
        }, h(WordDeskIcon, { size: 16 }), h('span', { style: { fontWeight: 500 } }, 'Word Desk'))
      }
    }

    /** Keep only the transport-relevant shape; the host re-validates everything. */
    function cleanMessages(raw) {
      if (!Array.isArray(raw)) return undefined
      const system = []
      const turns = []
      for (const item of raw) {
        if (!item || typeof item !== 'object') continue
        const role = item.role === 'system' || item.role === 'assistant' ? item.role : item.role === 'user' ? 'user' : ''
        const text = typeof item.text === 'string' ? item.text.slice(0, 4000) : ''
        if (!role || !text.trim()) continue
        // A long conversation must not push the system prompt out of the
        // payload: only turns are capped by count.
        if (role === 'system') system.push({ role, text })
        else turns.push({ role, text })
      }
      return [...system, ...turns.slice(-40)]
    }

    function WordDeskBody(ctx) {
      return function WordDeskPanel() {
        const frameRef = React.useRef(null)
        const tokenRef = React.useRef('')
        // One token is valid for exactly one call; run requests one at a time so
        // concurrent asks cannot race the token rotation.
        const queueRef = React.useRef(Promise.resolve())
        // The ask currently on the Host, so a page give-up (or this panel going
        // away) can stop it instead of leaving it running and billing.
        const inflightRef = React.useRef(null)

        const post = (payload) => {
          const frame = frameRef.current
          if (!frame || !frame.contentWindow) return
          try {
            frame.contentWindow.postMessage({ ...payload, type: NS + ':' + payload.type }, targetOrigin())
          } catch (error) {
            console.error('[word-desk] postMessage failed', error)
          }
        }

        // The browser RPC transport rebuilds responses as `{ ok, value }` or
        // `{ ok, error: { code, message, details } }` and drops extra top-level
        // fields. The Host therefore puts the rotated token inside `value` /
        // `error.details`, and this reads it from there (top level kept as a
        // fallback for raw HTTP callers).
        const readNextToken = (result) => {
          if (!result || typeof result !== 'object') return ''
          if (typeof result.nextToken === 'string' && result.nextToken) return result.nextToken
          const fromValue = result.value && typeof result.value.nextToken === 'string' ? result.value.nextToken : ''
          if (fromValue) return fromValue
          const fromError = result.error && result.error.details && typeof result.error.details.nextToken === 'string'
            ? result.error.details.nextToken
            : ''
          return fromError
        }

        // Last-resort recovery: the Host keeps tokens in memory, so a stale or
        // lost token is fixed by fetching bridge.js for a fresh one. Same-origin
        // only, and the page is told so the next ask uses it.
        const resyncToken = async () => {
          try {
            const response = await fetch('/wd/bridge.js', { cache: 'no-store' })
            if (!response.ok) return false
            const text = await response.text()
            const match = /let token = "([0-9a-f]{16,})"/.exec(text)
            if (!match) return false
            tokenRef.current = match[1]
            post({ type: 'token', token: match[1] })
            return true
          } catch (error) {
            return false
          }
        }

        const cancel = (job) => {
          if (!job) return
          try {
            const pending = ctx.connection.rpc.call('/wd-bridge', 'cancel', {
              token: job.token,
              requestId: job.requestId,
              origin: window.location.origin,
            })
            if (pending && typeof pending.then === 'function') pending.then(() => {}, () => {})
          } catch (error) {
            // The Host call is already over, so there is nothing left to stop.
          }
        }

        const deliver = async (message, retried) => {
          const requestId = typeof message.requestId === 'string' ? message.requestId : ''
          if (typeof message.token !== 'string' || message.token !== tokenRef.current) {
            if (!retried && await resyncToken()) return deliver(message, true)
            post({ type: 'error', requestId, message: 'token 不匹配，请刷新 Word Desk 面板' })
            return
          }
          post({ type: 'thinking', requestId })
          // On a retry the page may not have applied the fresh token yet, so call
          // with the Host's authoritative token instead of the page's copy.
          const token = retried ? tokenRef.current : message.token
          inflightRef.current = { requestId, token }
          try {
            const result = await withTimeout(ctx.connection.rpc.call('/wd-bridge', 'complete', {
              token,
              origin: window.location.origin,
              messages: cleanMessages(message.messages),
              prompt: typeof message.prompt === 'string' ? message.prompt : undefined,
              maxTokens: typeof message.maxTokens === 'number' ? message.maxTokens : undefined,
            }), CLIENT_RPC_TIMEOUT_MS, () => cancel(inflightRef.current))
            const nextToken = readNextToken(result)
            if (nextToken) {
              tokenRef.current = nextToken
              post({ type: 'token', token: nextToken })
            }
            if (result && result.ok === true) {
              post({ type: 'answer', requestId, text: String(result.value && result.value.text || '') })
            } else {
              const code = result && result.error && result.error.code
              if (!retried && !nextToken && code === 'word-desk/bad-token' && await resyncToken()) {
                return deliver(message, true)
              }
              post({ type: 'error', requestId, message: String(result && result.error && result.error.message || '模型调用失败') })
            }
          } catch (error) {
            post({ type: 'error', requestId, message: String(error && error.message || error) })
          } finally {
            const job = inflightRef.current
            if (job && job.requestId === requestId) inflightRef.current = null
          }
        }

        const ask = (message) => {
          queueRef.current = queueRef.current.then(
            () => deliver(message),
            () => deliver(message),
          )
          return queueRef.current
        }

        React.useEffect(() => {
          function onMessage(event) {
            const frame = frameRef.current
            if (!frame || event.source !== frame.contentWindow) return
            const expected = window.location.origin
            if (expected !== 'null' && event.origin !== expected) return
            const message = event.data
            if (!message || typeof message !== 'object') return
            if (message.type === NS + ':ready' && typeof message.token === 'string') {
              tokenRef.current = message.token
              return
            }
            // A give-up must not wait behind the ask it is trying to stop, so
            // this one bypasses the queue.
            if (message.type === NS + ':cancel') {
              const job = inflightRef.current
              if (job && job.requestId === message.requestId) cancel(job)
              return
            }
            if (message.type === NS + ':ask') ask(message)
          }
          window.addEventListener('message', onMessage)
          return () => {
            window.removeEventListener('message', onMessage)
            cancel(inflightRef.current)
          }
        }, [])

        return h('div', {
          style: { display: 'flex', flex: '1 1 auto', height: '100%', minHeight: 0 },
        }, h('iframe', {
          ref: frameRef,
          src: IFRAME_SRC,
          title: 'Word Desk',
          onLoad: () => post({ type: 'hello' }),
          style: {
            width: '100%',
            height: '100%',
            minHeight: 0,
            border: 0,
            display: 'block',
            background: '#f2efe7',
          },
        }))
      }
    }

    const FIELD = {
      width: '100%', boxSizing: 'border-box', height: '30px', padding: '0 8px',
      border: '1px solid rgba(127,127,127,0.35)', borderRadius: '6px',
      background: 'transparent', color: 'inherit', font: 'inherit', fontSize: '13px',
    }
    const NOTE = { margin: 0, fontSize: '12px', opacity: 0.75, lineHeight: 1.5 }

    /**
     * The bridge row's configuration on the Plugins page: `summary` is the
     * one-liner the row falls back to, `page` edits the two volatile Host
     * fields through the page's own form.
     */
    function WordDeskRowConfig(props) {
      const form = props && props.form
      const state = form ? form.state : undefined
      const value = state && state.value && typeof state.value === 'object' ? state.value : {}
      const hostProvider = typeof value.provider === 'string' ? value.provider : ''
      const hostModel = typeof value.model === 'string' ? value.model : ''
      const [draft, setDraft] = React.useState({ provider: hostProvider, model: hostModel })
      const [saving, setSaving] = React.useState(false)
      const [note, setNote] = React.useState('')

      // Follow the Host view, so our own save and any write made elsewhere
      // both replace what the inputs show.
      React.useEffect(() => {
        setDraft({ provider: hostProvider, model: hostModel })
      }, [hostProvider, hostModel])

      // The row only falls back to this when it has no description of its own,
      // and the page view passes no form there, so an unread value must not
      // render as a bare " / ".
      if (props && props.view === 'summary') {
        return hostProvider && hostModel
          ? hostProvider + ' / ' + hostModel
          : '在插件页的这一行配置 provider 与 model'
      }
      if (!form) return h('p', { style: NOTE }, '当前 DSH 没有暴露这个插件的配置。')
      if (!state || state.status === 'loading') return h('p', { style: NOTE }, '正在读取配置…')
      if (state.status !== 'ready') return h('p', { style: NOTE }, '这个插件的配置在当前 DSH 里不可用。')

      const provider = draft.provider.trim()
      const model = draft.model.trim()
      const changed = provider !== hostProvider || model !== hostModel
      const locked = !state.writable || saving

      const save = async () => {
        setSaving(true)
        setNote('')
        try {
          const ops = []
          if (provider !== hostProvider) ops.push({ op: 'set', path: ['provider'], value: provider })
          if (model !== hostModel) ops.push({ op: 'set', path: ['model'], value: model })
          const ok = await form.mutate(ops, state.revision)
          setNote(ok ? '已保存，下一次对话即生效。' : '保存失败，已重新读取配置，请重试。')
        } catch (error) {
          setNote('保存失败：' + String((error && error.message) || error))
        } finally {
          setSaving(false)
        }
      }

      const field = (key, label, placeholder) => h('label', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        h('span', { style: { fontSize: '12px', opacity: 0.75 } }, label),
        h('input', {
          type: 'text', value: draft[key], placeholder, disabled: locked,
          spellCheck: false, autoComplete: 'off', style: FIELD,
          onChange: (event) => setDraft((current) => ({ ...current, [key]: event.target.value })),
        }))

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px', maxWidth: '420px' } },
        h('p', { style: NOTE }, '模型调用走 DSH 自己的账号与路由，provider 和 model 必须与你的 DSH 里已注册的一致。'),
        field('provider', 'provider', 'deepseek-account'),
        field('model', 'model', 'deepseek-flash'),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
          h('button', {
            type: 'button', onClick: save, disabled: locked || !changed || !provider || !model,
            style: {
              height: '30px', padding: '0 12px', border: '1px solid rgba(127,127,127,0.35)',
              borderRadius: '6px', background: 'transparent', color: 'inherit',
              font: 'inherit', fontSize: '13px', cursor: locked || !changed ? 'default' : 'pointer',
              opacity: locked || !changed || !provider || !model ? 0.5 : 1,
            },
          }, saving ? '保存中…' : '保存'),
          note ? h('span', { style: NOTE }, note) : null))
    }

    function apply(ctx) {
      ctx.sidebarRightTabs.register({
        id: TAB_ID,
        kind: KIND,
        multiple: true,
        title: () => 'Word Desk',
        guide: [{
          id: 'open',
          order: 40,
          title: () => 'Word Desk',
          description: () => '背单词、场景对话和讲解；进度只保存在本机',
        }],
      })

      ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: TAB_ID,
      }, WordDeskBody(ctx)))

      // Top-bar entry: the header's global leading seat sits before the Session
      // title and is rendered even without a Session, so the practice platform
      // is one click away at the top of the window.
      ctx.slots.inject('conversation.header.leading', () => ctx.slots.register({
        name: 'conversation.header.leading',
      }, WordDeskTopBarEntry(ctx)))

      // Sidebar entry: a first-class page in the left panel rail (the same seat
      // Plugins and Schedule use). Selecting it opens the practice platform
      // full-width in the main column.
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL,
        order: 8,
        label: () => 'Word Desk',
      }, WordDeskIcon))

      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL,
      }, WordDeskBody(ctx)))

      // Row configuration: the Plugins page shows a configure control for the
      // bridge row and opens this entry on the row's own page.
      ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
        name: 'plugins.row.config',
        key: ROW_CONFIG_KEY,
      }, WordDeskRowConfig))
    }

    exports.isPlugin = true
    exports.inject = ['slots', 'sidebarRightTabs', 'sidebarRight', 'layout', 'connection']
    exports.apply = apply
    return module.exports
  },
})
