/* 单词翻译练习台 · DSH 插件环境适配（神经语音 + 场景对话 + 宿主机桥接） */
const NEURAL = {
  dir: './audio-neural/',
  indexUrl: './audio-neural/index.json',
  index: null,
  tried: false,
  indexLoading: null,
  urls: new Map(),
  loading: new Map()
};

let _wdCtx = {};

function loadNeuralIndex() {
  if (NEURAL.index) return Promise.resolve(NEURAL.index);
  if (NEURAL.tried) return Promise.resolve(null);
  if (!NEURAL.indexLoading) {
    NEURAL.indexLoading = fetch(NEURAL.indexUrl)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)
      .then((d) => {
        NEURAL.index = d;
        NEURAL.tried = true;
        NEURAL.indexLoading = null;
        return d;
      });
  }
  return NEURAL.indexLoading;
}

function loadNeuralUrl(key) {
  if (NEURAL.urls.has(key)) return Promise.resolve(NEURAL.urls.get(key));
  if (NEURAL.loading.has(key)) return NEURAL.loading.get(key);
  const task = (async () => {
    const idx = await loadNeuralIndex();
    const slot = idx && idx.words ? idx.words[key] : null;
    if (!slot || !slot.file) return null;
    try {
      const res = await fetch(NEURAL.dir + slot.file);
      if (!res.ok) return null;
      const buf = await res.arrayBuffer();
      if (!buf || !buf.byteLength) return null;
      const url = URL.createObjectURL(new Blob([buf], { type: 'audio/mpeg' }));
      NEURAL.urls.set(key, url);
      if (NEURAL.urls.size > 200) {
        const first = NEURAL.urls.keys().next();
        if (!first.done) {
          try { URL.revokeObjectURL(NEURAL.urls.get(first.value)); } catch (e) {}
          NEURAL.urls.delete(first.value);
        }
      }
      return url;
    } catch (e) { return null; }
  })().then((url) => { NEURAL.loading.delete(key); return url; }).catch(() => { NEURAL.loading.delete(key); return null; });
  NEURAL.loading.set(key, task);
  return task;
}

function prefetchAudio(word) {
  const ctx = typeof _wdCtx === 'object' ? _wdCtx : {};
  const key = (typeof audioKey === 'function' ? audioKey : ctx.audioKey)(word);
  if (!key || NEURAL.urls.has(key) || NEURAL.loading.has(key)) return;
  loadNeuralIndex().then((idx) => {
    if (idx && idx.words && idx.words[key]) loadNeuralUrl(key);
  }).catch(() => null);
}

function playAudioFile(word, rate) {
  const ctx = typeof _wdCtx === 'object' ? _wdCtx : {};
  const key = (typeof audioKey === 'function' ? audioKey : ctx.audioKey)(word);
  if (!key) return Promise.resolve({ ok: false, reason: 'no-file' });
  const audioState = ctx.AUDIO || AUDIO;
  const seq = ++audioState.seq;
  const cached = NEURAL.urls.get(key);
  const playback = cached ? ctx.startAudioEl(key, cached, rate) : loadNeuralUrl(key).then((url) => {
    if (seq !== audioState.seq) return { ok: false, reason: 'stale' };
    return url ? ctx.startAudioEl(key, url, rate) : { ok: false, reason: 'no-file' };
  });
  return playback.then((r) => {
    if (seq !== audioState.seq) return { ok: false, reason: 'stale' };
    if (r.ok || r.reason !== 'blocked') return r;
    return ctx.playViaWebAudio(key, rate, loadNeuralUrl);
  });
}

function isAudioUrl(url) {
  try {
    const path = new URL(url).pathname;
    if (/\.json$/i.test(path)) return false;
    return path.includes('/audio-neural/') || path.includes('/audio/');
  } catch (e) { return false; }
}

(() => {
  'use strict';
  const AUDIO_CACHE_PREFIX = 'wtp-audio-v';
  const SHELL_CACHE_PREFIX = 'wtp-shell-';
  let sceneBooted = false;
  let sceneReadyPromise = null;

  function loadScript(src) {
    return new Promise((resolve) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => resolve(true);
      s.onerror = () => resolve(false);
      document.body.appendChild(s);
    });
  }

  function injectPluginAssetsAndDom() {
    if (window.parent !== window) document.documentElement.classList.add('is-embedded');
    if (document.head && !document.querySelector('link[href*="scene.css"]')) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = './scene.css?v=2026.12.04.2';
      document.head.appendChild(link);
    }
    const vp = document.querySelector('.view-practice');
    if (vp && !document.getElementById('sceneLibrary')) {
      vp.insertAdjacentHTML('afterbegin', `
        <div class="home-route" aria-hidden="true">
          <span class="home-route-step">① 背今天的词</span>
          <span class="home-route-arrow">→</span>
          <span class="home-route-step">② 进场景聊</span>
        </div>
        <div class="scene-review-holder" id="sceneReview" hidden></div>
        <div class="home-step-head home-step-head--practice">
          <span class="home-step-kicker">第一步</span>
          <h2 class="home-step-title">背今天的词</h2>
          <p class="home-step-desc">选好词做完一轮；新词会自动归入场景，不用手动整理。</p>
        </div>`);
      vp.insertAdjacentHTML('beforeend', `
        <div class="home-step-head home-step-head--scenes">
          <span class="home-step-kicker">第二步</span>
          <h2 class="home-step-title">进场景，把词说出来</h2>
          <p class="home-step-desc">对话跟着场景长期保留；点开场景会进入独立对话层，只显示对话本身。</p>
        </div>
        <div class="scene-library-holder" id="sceneLibrary"></div>`);
    }
    const actions = document.querySelector('#pickerSheet .picker-actions');
    const controls = actions && actions.querySelector('.picker-controls');
    if (actions && controls && !document.getElementById('pickerModes')) {
      actions.classList.add('picker-stack');
      const details = document.createElement('details');
      details.className = 'picker-modes';
      details.id = 'pickerModes';
      details.innerHTML = '<summary class="picker-modes-summary" id="pickerModesSummary">本轮：今日复习 · 英译中</summary>';
      actions.insertBefore(details, controls);
      details.appendChild(controls);
    }
    if (!sceneReadyPromise) {
      sceneReadyPromise = Promise.all([
        loadScript('/wd/bridge.js'),
        loadScript('./scene.js?v=2026.12.04.2')
      ]);
    }
  }

  function mountScenesHome() {
    if (sceneBooted || !window.WordDeskScenes) return;
    sceneBooted = true;
    try { window.WordDeskScenes.mountLibrary && window.WordDeskScenes.mountLibrary(document.getElementById('sceneLibrary')); } catch (e) { console.error('[word-desk] 场景库入口挂载失败', e); }
    try { window.WordDeskScenes.mountReview && window.WordDeskScenes.mountReview(document.getElementById('sceneReview')); } catch (e) { console.error('[word-desk] 下一轮复习入口挂载失败', e); }
  }

  async function audioCacheEntries() {
    if (!('caches' in window)) return [];
    const names = await caches.keys();
    const items = [];
    for (const name of names) {
      const legacy = name.indexOf(AUDIO_CACHE_PREFIX) === 0;
      if (!legacy && name.indexOf(SHELL_CACHE_PREFIX) !== 0) continue;
      const c = await caches.open(name);
      for (const req of await c.keys()) {
        if (legacy || isAudioUrl(req.url)) items.push([c, req]);
      }
    }
    return items;
  }

  window.__WD_ENV = {
    mode: 'plugin',
    appVersion: '2026.12.03.7',
    defaultShowExamples: false,
    listenFallbackNote: '当前队列没有可播放的发音，听音拼写不可用',
    listenDisabledToast: '当前队列没有可播放的离线发音，已改为英译中',
    cardGatedNote: '这个词没有可播放的发音，本次用文字练习。',
    clearShellOnWipe: true,
    bind(c) {
      _wdCtx = c;
      injectPluginAssetsAndDom();
    },
    onBindEvents() {
      window.addEventListener('worddesk:review-start', (e) => _wdCtx.startReviewSet(e && e.detail && e.detail.words));
    },
    onBootReady() {
      window.WordDeskStore = {
        get: (key) => _wdCtx.DB.getStrict('kv', key),
        set: (key, value) => {
          _wdCtx.saveKV(key, value);
          return _wdCtx.flushKV().then((ok) => ok !== false);
        }
      };
      if (window.WordDeskScenes) mountScenesHome();
      else if (sceneReadyPromise) sceneReadyPromise.then(mountScenesHome);
    },
    onPracticeView() {
      try { window.WordDeskScenes && window.WordDeskScenes.refreshHome && window.WordDeskScenes.refreshHome(); } catch (e) {}
    },
    onStartPicker() {
      const m = document.getElementById('pickerModes');
      if (m) m.open = false;
    },
    onRenderPicker(plan, dirLabel) {
      const summary = document.getElementById('pickerModesSummary');
      if (summary) {
        const scopeLabel = plan.kind === 'filter' ? '分类筛选' : plan.kind === 'review' ? '今日复习' : '全库';
        summary.textContent = `本轮：${scopeLabel} · ${dirLabel}`;
      }
    },
    onRenderFinish(s) {
      const mountEl = document.getElementById('sceneMount');
      if (!mountEl) return;
      try {
        if (window.WordDeskScenes && typeof window.WordDeskScenes.mount === 'function') {
          const words = (s.queue || []).map((c) => (c && c.word ? { word: c.word.word, zh: (c.word.meanings || []).join('；') } : null)).filter(Boolean);
          window.WordDeskScenes.mount({ container: mountEl, batchKey: `${s.startedAt}:${s.total}:${s.source}`, words });
        }
        if (s.source === 'sceneReview' && window.WordDeskScenes && typeof window.WordDeskScenes.clearReview === 'function') {
          window.WordDeskScenes.clearReview((s.queue || []).map((c) => (c && c.word ? c.word.word : '')).filter(Boolean));
        }
      } catch (e) { console.error('[word-desk] 场景练习挂载失败', e); }
    },
    flushDraft() {
      try { window.WordDeskScenes && window.WordDeskScenes.flush && window.WordDeskScenes.flush(); } catch (e) {}
    },
    hasUnsaved() {
      try { return !!(window.WordDeskScenes && window.WordDeskScenes.hasUnsaved && window.WordDeskScenes.hasUnsaved()); } catch (e) { return false; }
    },
    hasIndex: () => !!NEURAL.index,
    hasPlayableAudio: (word) => {
      const key = _wdCtx.audioKey(typeof word === 'string' ? word : (word && word.word));
      return !!(key && NEURAL.index && NEURAL.index.words && NEURAL.index.words[key]);
    },
    loadIndex: loadNeuralIndex,
    loadUrlWithTimeout: (key, ms) => Promise.race([loadNeuralUrl(key), new Promise((r) => setTimeout(() => r(null), ms || 4000))]),
    prefetchAudio,
    playAudioFile,
    readAudioCacheStat: async () => {
      const items = await audioCacheEntries();
      let bytes = 0;
      for (const [c, req] of items) {
        const r = await c.match(req);
        if (r) try { bytes += (await r.blob()).size; } catch (e) {}
      }
      return { count: items.length, bytes };
    },
    clearMemoryAudio: () => {
      NEURAL.urls.forEach((u) => { try { URL.revokeObjectURL(u); } catch (e) {} });
      NEURAL.urls.clear();
      NEURAL.loading.clear();
    },
    clearAudioCache: async () => {
      if (!('caches' in window)) return;
      const offline = typeof navigator.onLine === 'boolean' && !navigator.onLine;
      const msg = offline ? '当前处于离线状态：清理后离线将无法播放已缓存的发音，确定清理？' : '清理后已缓存的发音会重新按需下载，确定清理音频缓存？';
      if (!window.confirm(msg)) return;
      _wdCtx.stopAudioFile();
      const items = await audioCacheEntries();
      await Promise.all(items.map(([c, req]) => c.delete(req)));
      const legacy = (await caches.keys()).filter((n) => n.indexOf(AUDIO_CACHE_PREFIX) === 0);
      await Promise.all(legacy.map((n) => caches.delete(n)));
      window.__WD_ENV.clearMemoryAudio();
      _wdCtx.AUDIO.els.clear();
      await _wdCtx.refreshAudioCacheStat();
      _wdCtx.toast('音频缓存已清理');
    },
    audioCoverageLine: async (words) => {
      const keys = new Set();
      words.forEach((w) => { const k = _wdCtx.audioKey(typeof w === 'string' ? w : (w && w.word)); if (k) keys.add(k); });
      if (!keys.size) return '';
      const idx = await loadNeuralIndex();
      if (!idx || !idx.words) return '音频命中率暂时无法统计（音频索引没加载到）。';
      let hit = 0;
      keys.forEach((k) => { if (idx.words[k]) hit++; });
      return `其中 ${hit} 个词有可播放音频，其余 ${keys.size - hit} 个词这次用文字练习（不发声）。`;
    }
  };
})();
