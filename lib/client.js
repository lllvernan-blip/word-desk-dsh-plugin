// Word Desk bridge — client half (iframe host, RPC forwarder, plugin row config).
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
    const CHANNEL = '/wd-bridge'
    const CATALOG_ENDPOINT = 'catalog'
    const PANEL = 'word-desk'
    const ROW_CONFIG_KEY = 'word-desk-dsh-plugin#word-desk-bridge'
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

    function openPractice(ctx) {
      try { ctx.sidebarRight.openTab(KIND); return } catch (error) {
        console.warn('[word-desk] 侧栏页签打开失败，改为主面板', error)
      }
      try { ctx.layout.selectPanel(PANEL) } catch (error) {
        console.error('[word-desk] 主面板打开失败', error)
      }
    }

    function WordDeskIcon(props) {
      const size = (props && props.size) || 18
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

    function WordDeskTopBarEntry(ctx) {
      return function WordDeskHeaderButton() {
        return h('button', {
          type: 'button', onClick: () => openPractice(ctx),
          title: '打开 Word Desk 练习台', 'aria-label': '打开 Word Desk 练习台', 'data-word-desk-topbar': '',
          style: {
            display: 'inline-flex', alignItems: 'center', gap: '6px', height: '28px', padding: '0 9px', margin: '0 2px',
            border: '1px solid transparent', borderRadius: '7px', background: 'transparent', color: 'inherit',
            font: 'inherit', fontSize: '13px', lineHeight: 1, cursor: 'pointer', whiteSpace: 'nowrap', WebkitAppRegion: 'no-drag',
          },
          onMouseEnter: (e) => { e.currentTarget.style.background = 'rgba(127,127,127,0.12)' },
          onMouseLeave: (e) => { e.currentTarget.style.background = 'transparent' },
        }, h(WordDeskIcon, { size: 16 }), h('span', { style: { fontWeight: 500 } }, 'Word Desk'))
      }
    }

    function cleanMessages(raw) {
      if (!Array.isArray(raw)) return undefined
      const system = []
      const turns = []
      for (const item of raw) {
        if (!item || typeof item !== 'object') continue
        const role = item.role === 'system' || item.role === 'assistant' ? item.role : item.role === 'user' ? 'user' : ''
        const text = typeof item.text === 'string' ? item.text.slice(0, 4000) : ''
        if (!role || !text.trim()) continue
        if (role === 'system') system.push({ role, text })
        else turns.push({ role, text })
      }
      return [...system, ...turns.slice(-40)]
    }

    function WordDeskBody(ctx) {
      return function WordDeskPanel() {
        const frameRef = React.useRef(null)
        const tokenRef = React.useRef('')
        const queueRef = React.useRef(Promise.resolve())
        const inflightRef = React.useRef(null)
        const lifecycleRef = React.useRef(0)

        const post = (payload) => {
          const frame = frameRef.current
          if (!frame || !frame.contentWindow) return
          try { frame.contentWindow.postMessage({ ...payload, type: NS + ':' + payload.type }, targetOrigin()) }
          catch (error) { console.error('[word-desk] postMessage failed', error) }
        }

        const readNextToken = (result) => {
          if (!result || typeof result !== 'object') return ''
          if (typeof result.nextToken === 'string' && result.nextToken) return result.nextToken
          if (result.value && typeof result.value.nextToken === 'string') return result.value.nextToken
          const errDet = result.error && result.error.details
          return errDet && typeof errDet.nextToken === 'string' ? errDet.nextToken : ''
        }

        const resyncToken = async (lifecycle) => {
          try {
            const response = await fetch('/wd/bridge.js', { cache: 'no-store' })
            if (!response.ok) return false
            const match = /let token = "([0-9a-f]{16,})"/.exec(await response.text())
            if (!match || lifecycle !== lifecycleRef.current) return false
            tokenRef.current = match[1]
            post({ type: 'token', token: match[1] })
            return true
          } catch (_) { return false }
        }

        const cancel = (job) => {
          if (!job) return
          try {
            const p = ctx.connection.rpc.call(CHANNEL, 'cancel', {
              token: job.token, requestId: job.requestId, origin: window.location.origin,
            })
            if (p && typeof p.then === 'function') p.then(() => {}, () => {})
          } catch (_) {}
        }

        const deliver = async (message, retried, lifecycle) => {
          if (lifecycle !== lifecycleRef.current) return
          const requestId = typeof message.requestId === 'string' ? message.requestId : ''
          if (typeof message.token !== 'string' || !message.token || message.token !== tokenRef.current) {
            post({ type: 'error', requestId, message: 'token 不匹配，请刷新 Word Desk 面板' })
            return
          }
          post({ type: 'thinking', requestId })
          const token = retried ? tokenRef.current : message.token
          inflightRef.current = { requestId, token }
          try {
            const result = await withTimeout(ctx.connection.rpc.call(CHANNEL, 'complete', {
              token, requestId, origin: window.location.origin, messages: cleanMessages(message.messages),
              prompt: typeof message.prompt === 'string' ? message.prompt : undefined,
              maxTokens: typeof message.maxTokens === 'number' ? message.maxTokens : undefined,
            }), CLIENT_RPC_TIMEOUT_MS, () => cancel(inflightRef.current))
            if (lifecycle !== lifecycleRef.current) return
            const nextToken = readNextToken(result)
            if (nextToken) {
              tokenRef.current = nextToken
              post({ type: 'token', token: nextToken })
            }
            if (result && result.ok === true) {
              post({ type: 'answer', requestId, text: String(result.value && result.value.text || '') })
            } else {
              const code = result && result.error && result.error.code
              // Only a source-checked ask with the original matching token can get here.
              if (!retried && !nextToken && code === 'word-desk/bad-token' && await resyncToken(lifecycle)) {
                return deliver({ ...message, token: tokenRef.current }, true, lifecycle)
              }
              post({ type: 'error', requestId, message: String(result && result.error && result.error.message || '模型调用失败') })
            }
          } catch (error) {
            if (lifecycle === lifecycleRef.current) post({ type: 'error', requestId, message: String(error && error.message || error) })
          } finally {
            const job = inflightRef.current
            if (job && job.requestId === requestId) inflightRef.current = null
          }
        }

        const ask = (message) => {
          const lifecycle = lifecycleRef.current
          queueRef.current = queueRef.current.then(() => deliver(message, false, lifecycle), () => deliver(message, false, lifecycle))
          return queueRef.current
        }

        React.useEffect(() => {
          function onMessage(event) {
            const frame = frameRef.current
            if (!frame || event.source !== frame.contentWindow) return
            const expected = window.location.origin
            if (expected !== 'null' && event.origin !== expected) return
            const msg = event.data
            if (!msg || typeof msg !== 'object') return
            if (msg.type === NS + ':ready' && typeof msg.token === 'string') { tokenRef.current = msg.token; return }
            if (msg.type === NS + ':cancel') {
              const job = inflightRef.current
              if (job && job.requestId === msg.requestId) cancel(job)
              return
            }
            if (msg.type === NS + ':ask') ask(msg)
          }
          window.addEventListener('message', onMessage)
          return () => { lifecycleRef.current++; window.removeEventListener('message', onMessage); cancel(inflightRef.current) }
        }, [])

        return h('div', { style: { display: 'flex', flex: '1 1 auto', height: '100%', minHeight: 0 } }, h('iframe', {
          ref: frameRef, src: IFRAME_SRC, title: 'Word Desk', onLoad: () => post({ type: 'hello' }),
          style: { width: '100%', height: '100%', minHeight: 0, border: 0, display: 'block', background: '#f2efe7' },
        }))
      }
    }

    const FIELD = {
      width: '100%', boxSizing: 'border-box', height: '30px', padding: '0 8px',
      border: '1px solid rgba(127,127,127,0.35)', borderRadius: '6px',
      background: 'transparent', color: 'inherit', font: 'inherit', fontSize: '13px',
    }
    const SELECT = { ...FIELD, height: '32px', padding: '0 6px' }
    const NOTE = { margin: 0, fontSize: '12px', opacity: 0.75, lineHeight: 1.5 }
    const CALLOUT = { margin: 0, padding: '8px 10px', borderRadius: '6px', fontSize: '12px', lineHeight: 1.5, background: 'rgba(127,127,127,0.08)' }
    const BTN_STYLE = (enabled) => ({
      height: '30px', padding: '0 12px', border: '1px solid rgba(127,127,127,0.35)', borderRadius: '6px',
      background: 'transparent', color: 'inherit', font: 'inherit', fontSize: '13px',
      cursor: enabled ? 'pointer' : 'default', opacity: enabled ? 1 : 0.5,
    })
    const SOURCE_LABEL = { 'plugin-config': '插件里选的', 'host-default': 'DSH 默认', 'first-available': '自动匹配' }
    const optionLabel = (item) => (item.name && item.name !== item.id ? item.name + '（' + item.id + '）' : item.id)

    function makeRowConfig(ctx) {
      return function WordDeskRowConfig(props) {
        const form = props && props.form
        const view = props && props.view
        const state = form ? form.state : undefined
        const value = state && state.value && typeof state.value === 'object' ? state.value : {}
        const hostProvider = typeof value.provider === 'string' ? value.provider : ''
        const hostModel = typeof value.model === 'string' ? value.model : ''
        const [draft, setDraft] = React.useState({ provider: hostProvider, model: hostModel })
        const [manual, setManual] = React.useState(false)
        const [catalog, setCatalog] = React.useState({ status: 'loading', value: null })
        const [reload, setReload] = React.useState(0)
        const [saving, setSaving] = React.useState(false)
        const [note, setNote] = React.useState('')

        React.useEffect(() => { setDraft({ provider: hostProvider, model: hostModel }) }, [hostProvider, hostModel])

        React.useEffect(() => {
          if (view === 'summary') return undefined
          let alive = true
          setCatalog({ status: 'loading', value: null })
          let req
          try { req = ctx.connection.rpc.call(CHANNEL, CATALOG_ENDPOINT, { origin: window.location.origin }) }
          catch (_) { setCatalog({ status: 'error', value: null }); return undefined }
          Promise.resolve(req).then(
            (r) => { if (alive) setCatalog({ status: r && r.ok === true && r.value && Array.isArray(r.value.providers) ? 'ready' : 'error', value: r && r.value }) },
            () => { if (alive) setCatalog({ status: 'error', value: null }) },
          )
          return () => { alive = false }
        }, [reload, view])

        if (view === 'summary') return hostProvider && hostModel ? hostProvider + ' / ' + hostModel : '自动选择 DSH 可用模型'
        if (!form) return h('p', { style: NOTE }, '当前 DSH 没有暴露这个插件的配置。')
        if (!state || state.status === 'loading') return h('p', { style: NOTE }, '正在读取配置…')
        if (state.status !== 'ready') return h('p', { style: NOTE }, '这个插件的配置在当前 DSH 里不可用。')

        const data = catalog.value || {}
        const providers = Array.isArray(data.providers) ? data.providers : []
        const usable = providers.filter((p) => p && typeof p.id === 'string' && Array.isArray(p.models) && p.models.length > 0)
        const hostDefault = data.default && data.default.provider ? data.default : null
        const effective = data.effective || null
        const provider = draft.provider.trim()
        const model = draft.model.trim()
        const changed = provider !== hostProvider || model !== hostModel
        const locked = !state.writable || saving
        const complete = (provider === '' && model === '') || (provider !== '' && model !== '')
        const canSave = changed && !locked && complete

        const chooseProvider = (next) => setDraft((c) => ({ provider: next, model: next === c.provider ? c.model : '' }))
        const save = async () => {
          setSaving(true); setNote('')
          try {
            const ops = []
            if (provider !== hostProvider) ops.push({ op: 'set', path: ['provider'], value: provider })
            if (model !== hostModel) ops.push({ op: 'set', path: ['model'], value: model })
            const ok = await form.mutate(ops, state.revision)
            setNote(ok ? '已保存，下一次对话即生效。' : '保存失败，已重新读取配置，请重试。')
            if (ok) setReload((c) => c + 1)
          } catch (error) { setNote('保存失败：' + String((error && error.message) || error)) }
          finally { setSaving(false) }
        }

        const labelWrap = (label, child) => h('label', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          h('span', { style: { fontSize: '12px', opacity: 0.75 } }, label), child)
        const textField = (key, label, placeholder) => labelWrap(label, h('input', {
          type: 'text', value: draft[key], placeholder, disabled: locked, spellCheck: false, autoComplete: 'off', style: FIELD,
          onChange: (e) => setDraft((c) => ({ ...c, [key]: e.target.value })),
        }))
        const selectField = (label, current, options, onChange) => labelWrap(label, h('select', {
          value: current, disabled: locked, style: SELECT, onChange: (e) => onChange(e.target.value),
        }, options.map((item) => h('option', { key: item.value, value: item.value }, item.label))))

        const providerChoices = usable.slice()
        if (provider && !providerChoices.some((p) => p.id === provider)) providerChoices.unshift({ id: provider, name: '', models: [] })
        const group = providerChoices.find((p) => p.id === provider)
        const modelChoices = group && Array.isArray(group.models) ? group.models.slice() : []
        if (model && !modelChoices.some((m) => m.id === model)) modelChoices.unshift({ id: model, name: '' })
        const providerOptions = [{
          value: '',
          label: hostDefault ? '自动（跟随 DSH 默认：' + hostDefault.provider + ' / ' + hostDefault.model + '）' : '自动（跟随 DSH 当前可用的模型）',
        }].concat(providerChoices.map((p) => ({ value: p.id, label: optionLabel(p) })))
        const modelOptions = modelChoices.map((m) => ({ value: m.id, label: optionLabel(m) }))

        const showManual = manual || catalog.status === 'error' || (catalog.status === 'ready' && usable.length === 0)
        const catalogNote = catalog.status === 'loading' ? '正在读取这台 DSH 有哪些可用模型…'
          : catalog.status === 'error' ? '暂时读不到这台 DSH 的模型列表。可以点「重新读取」再试，或勾选「手动填写」直接填 provider 和 model。'
          : usable.length === 0 ? '这台 DSH 还没有可用的模型。请先在 DSH 设置里登录或添加模型账号，然后点「重新读取」；也可以手动填写 provider 和 model。' : ''
        const effectiveNote = effective
          ? '当前保存的设置实际使用：' + effective.provider + ' / ' + effective.model + (SOURCE_LABEL[effective.source] ? '（' + SOURCE_LABEL[effective.source] + '）' : '')
          : '当前保存的设置还没有匹配到可用模型，保存后可能仍无法对话。'

        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px', maxWidth: '460px' } },
          h('p', { style: NOTE }, '模型调用走 DSH 自己的账号和路由。留空表示自动使用这台 DSH 当前的默认模型，一般不用改；需要指定时，从下面选一个再保存。不需要修改任何配置文件。'),
          catalogNote ? h('p', { style: CALLOUT }, catalogNote) : null,
          catalog.status === 'loading' ? null : showManual
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
                textField('provider', 'provider', '例如 provider-name'), textField('model', 'model', '例如 model-name'))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
                selectField('provider', provider, providerOptions, chooseProvider),
                provider
                  ? (modelChoices.length > 0
                      ? selectField('model', model, modelOptions, (next) => setDraft((c) => ({ ...c, model: next })))
                      : textField('model', 'model', '例如 model-name'))
                  : h('p', { style: NOTE }, '保存后使用 DSH 默认模型' + (hostDefault ? '：' + hostDefault.provider + ' / ' + hostDefault.model : '。')),
                effectiveNote ? h('p', { style: NOTE }, effectiveNote) : null),
          catalog.status === 'ready' && usable.length > 0
            ? h('label', { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', opacity: 0.75 } },
                h('input', { type: 'checkbox', checked: manual, disabled: locked, onChange: (e) => setManual(e.target.checked) }),
                '手动填写（列表里没有要用的 provider/model 时）')
            : null,
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
            h('button', { type: 'button', onClick: save, disabled: !canSave, style: BTN_STYLE(canSave) }, saving ? '保存中…' : '保存'),
            h('button', { type: 'button', onClick: () => setReload((c) => c + 1), disabled: saving || catalog.status === 'loading', style: BTN_STYLE(!(saving || catalog.status === 'loading')) }, '重新读取'),
            note ? h('span', { style: NOTE }, note) : null))
      }
    }

    function apply(ctx) {
      ctx.sidebarRightTabs.register({
        id: TAB_ID, kind: KIND, multiple: true, title: () => 'Word Desk',
        guide: [{ id: 'open', order: 40, title: () => 'Word Desk', description: () => '背单词、场景对话和讲解；进度只保存在本机' }],
      })
      ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, WordDeskBody(ctx)))
      ctx.slots.inject('conversation.header.leading', () => ctx.slots.register({ name: 'conversation.header.leading' }, WordDeskTopBarEntry(ctx)))
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL, order: 8, label: () => 'Word Desk' }, WordDeskIcon))
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL }, WordDeskBody(ctx)))
      ctx.slots.inject('plugins.row.config', () => ctx.slots.register({ name: 'plugins.row.config', key: ROW_CONFIG_KEY }, makeRowConfig(ctx)))
    }

    exports.isPlugin = true
    exports.inject = ['slots', 'sidebarRightTabs', 'sidebarRight', 'layout', 'connection']
    exports.apply = apply
    return module.exports
  },
})
