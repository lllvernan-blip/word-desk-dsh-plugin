/* =========================================================
   单词翻译练习台 · 核心应用逻辑（跨独立站与 DSH 插件共享）
   纯静态、无依赖；数据存 IndexedDB（不可用时降级 localStorage）
   ========================================================= */
(() => {
'use strict';

const $ = (id) => document.getElementById(id);
const ENV = window.__WD_ENV || {};
const CONFIG = {
  contentUrl: './content/manifest.json',
  pageSize: 24,
  maxEvents: 1200,
  version: '2026.12.03.7',
  markReportUrl: ''
};
if (ENV.appVersion) CONFIG.version = ENV.appVersion;

const FEATURES = { listenDictation: true };
const LS_PREFIX = 'wtp.ls.';
const DB_NAME = 'wtp.db.v3';

/* ---------- 通用工具 ---------- */
const pad2 = (n) => String(n).padStart(2, '0');
const dateKey = (d = new Date()) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const addDays = (d, n) => { const x = new Date(d.getTime()); x.setDate(x.getDate() + n); return x; };
const startOfDay = (d = new Date()) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const normalizeEnglish = (s) => String(s || '').toLowerCase().replace(/[^a-z' -]/g, '').replace(/\s+/g, ' ').trim();
const normalizeChinese = (s) => String(s || '').replace(/[\s，,。；;、！!？?：:…·"'（）()【】[\]]/g, '');
const percent = (n, d) => (d ? Math.round((n / d) * 100) : 0);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now() + '-' + Math.random().toString(16).slice(2));
const splitMeanings = (v) => Array.isArray(v)
  ? v.map((x) => String(x).trim()).filter(Boolean)
  : String(v || '').split(/[；;]/).map((x) => x.trim()).filter(Boolean);
const splitTokens = (v) => Array.isArray(v)
  ? v.map((x) => String(x).trim()).filter(Boolean)
  : String(v || '').split(/[,，、\s]+/).map((x) => x.trim()).filter(Boolean);
const normAffix = (token, type) => {
  const t = String(token || '').trim().toLowerCase();
  if (!t) return '';
  if (type === 'prefix') return t.endsWith('-') ? t : t + '-';
  if (type === 'suffix') return t.startsWith('-') ? t : '-' + t;
  return t;
};

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/* 情景例句：词条自带 examples / 可选 content/examples.json 旁路；无句不渲染 */
function normalizeExamples(raw) {
  if (raw == null || raw === '') return [];
  if (typeof raw === 'string') return raw.trim() ? [raw.trim()] : [];
  return Array.isArray(raw) ? raw.map((x) => String(x == null ? '' : x).trim()).filter(Boolean) : [];
}

const EXAMPLE_BANK = { loaded: false, map: new Map() };

async function loadExamplesContent() {
  try {
    const res = await fetch('./content/examples.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const map = new Map();
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      Object.keys(data).forEach((k) => {
        const key = normalizeEnglish(k);
        const list = normalizeExamples(data[k]);
        if (key && list.length) map.set(key, list);
      });
    }
    EXAMPLE_BANK.map = map;
    EXAMPLE_BANK.loaded = true;
  } catch (e) {
    EXAMPLE_BANK.map = new Map();
    EXAMPLE_BANK.loaded = false;
  }
}

function wordExamples(w) {
  if (!w) return [];
  const own = normalizeExamples(w.examples);
  if (own.length) return own;
  const k = wordKey(w);
  const bank = k ? EXAMPLE_BANK.map.get(k) : null;
  return bank && bank.length ? bank.slice() : [];
}

function examplesHTML(w) {
  if (!settings.showExamples) return '';
  const list = wordExamples(w);
  return list.length ? `<div class="examples-block" aria-label="情景例句">${list.map((s) => `<p class="example-line">${esc(s)}</p>`).join('')}</div>` : '';
}

function makeWord(raw, origin) {
  if (typeof raw === 'string') {
    const parts = raw.split('|');
    const confNum = parts[8] == null || parts[8] === '' ? null : Number(parts[8]);
    return makeWord({
      word: parts[0], meaning: parts[1], pos: parts[2],
      prefixes: parts[3], suffixes: parts[4], phonetic: parts[5],
      freqRank: parts[6], examTags: parts[7],
      confidence: Number.isFinite(confNum) ? confNum : null
    }, origin);
  }
  raw = raw || {};
  const word = String(raw.word || '').trim();
  if (!word) return null;
  const freqRaw = raw.freqRank != null ? raw.freqRank : (raw.frequency != null ? raw.frequency : raw.bnc);
  const freqRank = freqRaw === '' || freqRaw == null || isNaN(Number(freqRaw)) ? null : Number(freqRaw);
  return {
    word,
    lower: word.toLowerCase(),
    meanings: splitMeanings(raw.meanings || raw.meaning || raw.zh || raw.cn || raw.translation),
    pos: splitTokens(raw.pos || raw.partOfSpeech || raw.part_of_speech),
    prefixes: splitTokens(raw.prefixes || raw.prefix).map((t) => normAffix(t, 'prefix')).filter(Boolean),
    suffixes: splitTokens(raw.suffixes || raw.suffix).map((t) => normAffix(t, 'suffix')).filter(Boolean),
    phonetic: String(raw.phonetic || raw.ipa || '').trim(),
    freqRank,
    examTags: splitTokens(raw.examTags || raw.exam || raw.tags),
    lemma: String(raw.lemma || '').trim(),
    exchange: raw.exchange == null ? '' : String(raw.exchange).trim(),
    affixConfidence: raw.affixConfidence && typeof raw.affixConfidence === 'object' ? raw.affixConfidence : null,
    confidence: typeof raw.confidence === 'number' ? raw.confidence : null,
    origin: raw.origin || origin || 'user',
    source: raw.source || origin || 'user',
    createdAt: raw.createdAt || Date.now(),
    updatedAt: raw.updatedAt || Date.now(),
    examples: normalizeExamples(raw.examples != null ? raw.examples : raw.example)
  };
}

const AMBIGUOUS_PREFIXES = new Set(['re-', 'de-', 'ex-', 'in-', 'co-', 'per-', 'pro-', 'sub-', 'bi-', 'se-', 'para-']);
const AMBIGUOUS_SUFFIXES = new Set(['-y', '-al', '-er', '-or', '-en', '-ic', '-ly', '-ant', '-ent', '-ate', '-ish']);
const AFFIX_MIN_CONF = 0.75;

function affixScore(word, token, type) {
  if (word.affixConfidence && typeof word.affixConfidence[token] === 'number') return word.affixConfidence[token];
  if (!AFFIX_INFO[token]) return 0.4;
  return type === 'prefix' ? (AMBIGUOUS_PREFIXES.has(token) ? 0.55 : 0.88) : (AMBIGUOUS_SUFFIXES.has(token) ? 0.6 : 0.85);
}

function wordConfidence(word) {
  if (typeof word.confidence === 'number') return word.confidence;
  const parts = splitAffixes(word);
  if (!parts.prefix.length && !parts.suffix.length) return 0;
  const scores = [
    ...parts.prefix.map((t) => affixScore(word, t, 'prefix')),
    ...parts.suffix.map((t) => affixScore(word, t, 'suffix'))
  ];
  return scores.length ? Math.min.apply(null, scores) : 0;
}

/* ---------- 本地数据层：IndexedDB，失败时降级 localStorage ---------- */
const DB = (() => {
  const stores = {
    userWords: { keyPath: 'lower' },
    srs: { keyPath: 'word' },
    events: { keyPath: 'id' },
    kv: { keyPath: 'key' }
  };
  let db = null;
  const mode = { current: 'idb' };
  const GENERATION_KEY = '__writerGeneration';
  const LS_GENERATION_KEY = LS_PREFIX + 'generation';
  let generation, writeChain = Promise.resolve();

  function lsRead(store) {
    try { const raw = localStorage.getItem(LS_PREFIX + store); return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
  }
  function lsRows(store) {
    const data = lsRead(store);
    if (!data) return [];
    return Array.isArray(data) ? data : Object.keys(data).map((k) => data[k]);
  }
  function lsWriteOrThrow(store, val) {
    try { localStorage.setItem(LS_PREFIX + store, JSON.stringify(val)); } catch (e) { throw new Error('localStorage write failed'); }
  }
  async function idbWrite(fn) {
    let lastErr = null;
    for (let i = 0; i < 2; i++) {
      try { return await fn(); } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('idb write failed');
  }
  const keyOf = (store, val) => (store === 'kv' ? val.key : store === 'userWords' ? val.lower : val.word);

  function open() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('idb timeout')), 2500);
      let req;
      try { req = indexedDB.open(DB_NAME, 1); } catch (e) { clearTimeout(timer); reject(e); return; }
      req.onupgradeneeded = () => {
        const d = req.result;
        Object.keys(stores).forEach((name) => {
          if (!d.objectStoreNames.contains(name)) d.createObjectStore(name, stores[name]);
        });
      };
      req.onsuccess = () => { clearTimeout(timer); resolve(req.result); };
      req.onerror = () => { clearTimeout(timer); reject(req.error || new Error('idb error')); };
      req.onblocked = () => { clearTimeout(timer); reject(new Error('idb blocked')); };
    });
  }

  function txRun(store, mode2, run) {
    return new Promise((resolve, reject) => {
      let t;
      try { t = db.transaction(store, mode2); } catch (e) { reject(e); return; }
      let result, requestError = null, settled = false;
      const fail = (err) => { if (!settled) { settled = true; reject(err || new Error('idb transaction failed')); } };
      t.oncomplete = () => { if (!settled) { settled = true; resolve(result); } };
      t.onabort = () => fail(t.error || requestError || new Error('idb transaction aborted'));
      t.onerror = () => { requestError = requestError || t.error || null; };
      let req;
      try { req = run(t.objectStore(store)); }
      catch (e) { try { t.abort(); } catch (ignored) {} fail(e); return; }
      req.onsuccess = () => { result = req.result; };
      req.onerror = () => { requestError = requestError || req.error || null; };
    });
  }

  // The generation check and mutation share one IDB transaction, including when
  // Web Locks or localStorage are unavailable. Never rebase an already loaded page.
  function guardedTransaction(store, run) {
    return new Promise((resolve, reject) => {
      const t = db.transaction(store === 'kv' ? ['kv'] : ['kv', store], 'readwrite');
      const meta = t.objectStore('kv'), next = uid();
      let error = null;
      t.oncomplete = () => { generation = next; resolve(); };
      t.onabort = () => reject(error || t.error || new Error('idb transaction aborted'));
      t.onerror = () => { error = error || t.error; };
      const req = meta.get(GENERATION_KEY);
      req.onsuccess = () => {
        try {
          if (!ensureWriter() || generation === undefined || (req.result ? req.result.value : null) !== generation) throw writerConflict();
          run(t.objectStore(store));
          meta.put({ key: GENERATION_KEY, value: next });
        } catch (e) { error = e; t.abort(); }
      };
    });
  }
  function write(store, idbRun, lsRun) {
    const run = () => {
      if (!ensureWriter()) throw writerConflict();
      if (db) return idbWrite(() => guardedTransaction(store, idbRun));
      if (generation === undefined || localStorage.getItem(LS_GENERATION_KEY) !== generation) throw writerConflict();
      const next = uid();
      // Reserve a generation before the synchronous fallback mutation. A failed
      // data write may invalidate other snapshots, but cannot hide a partial write.
      localStorage.setItem(LS_GENERATION_KEY, next);
      generation = next;
      return lsRun();
    };
    const locked = () => typeof navigator !== 'undefined' && navigator.locks && navigator.locks.request
      ? navigator.locks.request(DB_NAME + ':write', run) : run();
    const next = writeChain.then(locked, locked);
    writeChain = next.catch(() => {});
    return next;
  }

  return {
    mode,
    async init() {
      try { db = await open(); mode.current = 'idb'; }
      catch (e) { db = null; mode.current = 'ls'; }
      return mode.current;
    },
    async all(store) {
      if (db) {
        try { return (await txRun(store, 'readonly', (s) => s.getAll())) || []; } catch (e) {}
      }
      return lsRows(store);
    },
    async allStrict(store) {
      const rows = db ? (await txRun(store, 'readonly', (s) => s.getAll())) || [] : lsRows(store);
      if (store === 'kv' && generation === undefined) {
        const meta = rows.find((row) => row && row.key === GENERATION_KEY);
        generation = db ? (meta ? meta.value : null) : localStorage.getItem(LS_GENERATION_KEY);
      }
      return rows;
    },
    async getStrict(store, key) {
      const rows = db ? ((await txRun(store, 'readonly', (s) => s.getAll())) || []) : lsRows(store);
      const row = rows.find((r) => r && r.key === key);
      return row ? row.value : null;
    },
    async put(store, val) {
      return write(store, (s) => s.put(val), () => {
        if (store === 'events') {
          const arr = lsRead(store) || [];
          const i = arr.findIndex((x) => x && x.id === val.id);
          if (i >= 0) arr[i] = val; else arr.push(val);
          lsWriteOrThrow(store, arr.slice(-CONFIG.maxEvents));
          return;
        }
        const obj = lsRead(store) || {};
        obj[keyOf(store, val)] = val;
        lsWriteOrThrow(store, obj);
      });
    },
    async del(store, key) {
      return write(store, (s) => s.delete(key), () => {
        const data = lsRead(store);
        if (!data) return;
        if (Array.isArray(data)) lsWriteOrThrow(store, data.filter((x) => x.id !== key));
        else { delete data[key]; lsWriteOrThrow(store, data); }
      });
    },
    async clear(store) {
      return write(store, (s) => s.clear(), () => lsWriteOrThrow(store, store === 'events' ? [] : {}));
    },
    async putMany(store, list) {
      for (const item of list) await this.put(store, item);
    }
  };
})();

/* ---------- 发音（系统 TTS 与音频播放壳） ---------- */
const VOICE = { status: 'unknown', voice: null, unlocked: false, cachedProbe: null, forced: false, ttsActive: false, lastError: '' };
const speechSupported = () => typeof window.speechSynthesis !== 'undefined'
  && typeof window.SpeechSynthesisUtterance === 'function'
  && typeof window.speechSynthesis.speak === 'function';

const VOICE_HINTS = new Set();
const VOICE_HINT_TEXT = {
  unsupported: '发音不可用：这台浏览器不支持语音朗读，也没有离线音频。已改为先看音标拼写，没有音标就看词形拼写。',
  none: '发音不可用：系统里没有可用的英文语音。已改为先看音标拼写，没有音标就看词形拼写。',
  blocked: '发音被浏览器拦截（首次需先点一下页面）：已改为先看音标拼写，没有音标就看词形拼写。',
  error: '发音播放失败：已改为先看音标拼写，没有音标就看词形拼写。'
};
function reportVoiceFailure(reason) {
  let key = 'error';
  if (reason === 'unsupported') key = 'unsupported';
  else if (reason === 'none' || reason === 'no-voice') key = 'none';
  else if (reason === 'blocked' || reason === 'no-start' || reason === 'stalled') key = 'blocked';
  if (VOICE_HINTS.has(key)) return;
  VOICE_HINTS.add(key);
  toast(VOICE_HINT_TEXT[key]);
}

const AUDIO = {
  els: new Map(),
  current: null,
  waSource: null,
  ctx: null,
  seq: 0
};

function audioKey(word) {
  return normalizeEnglish(word).replace(/[^a-z]/g, '');
}

const AUDIO_CACHE_PREFIX = 'wtp-audio-v';
const SHELL_CACHE_PREFIX = 'wtp-shell-';

function formatBytes(n) {
  if (!n) return '0 B';
  if (n >= 1048576) return (n / 1048576).toFixed(2) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}

async function refreshAudioCacheStat() {
  const el = $('audioCacheStat');
  if (!el) return;
  if (!('caches' in window)) { el.textContent = '当前浏览器不支持离线音频缓存'; return; }
  const s = ENV.readAudioCacheStat ? await ENV.readAudioCacheStat() : { count: 0, bytes: 0 };
  el.textContent = s.count ? `已缓存 ${s.count} 个音频片段 · ${formatBytes(s.bytes)}` : '暂无缓存，播过的词会自动缓存';
}

async function clearAudioCache() {
  if (ENV.clearAudioCache) return ENV.clearAudioCache();
}

function stopAudioFile() {
  if (AUDIO.waSource) { try { AUDIO.waSource.stop(); } catch (e) {} AUDIO.waSource = null; }
  if (!AUDIO.current) return;
  try { AUDIO.current.pause(); AUDIO.current.currentTime = 0; } catch (e) {}
}

const PLAYING_CLASS = 'is-playing';
let playingTimer = null;
function clearPlayingState() {
  if (playingTimer) { clearTimeout(playingTimer); playingTimer = null; }
  document.querySelectorAll('.' + PLAYING_CLASS).forEach((b) => b.classList.remove(PLAYING_CLASS));
}
function setPlayingState(btn, ms) {
  clearPlayingState();
  const target = btn && btn.closest ? btn.closest('button') : null;
  if (!target) return;
  target.classList.add(PLAYING_CLASS);
  playingTimer = setTimeout(clearPlayingState, ms || 8000);
}

const prefetchAudio = (word) => ENV.prefetchAudio && ENV.prefetchAudio(word);
const hasPlayableAudio = (word) => !!(ENV.hasPlayableAudio && ENV.hasPlayableAudio(word));
const loadPlayableUrlWithTimeout = (key, ms) => (ENV.loadUrlWithTimeout ? ENV.loadUrlWithTimeout(key, ms) : Promise.resolve(null));
const playAudioFile = (word, rate) => (ENV.playAudioFile ? ENV.playAudioFile(word, rate) : Promise.resolve({ ok: false, reason: 'no-file' }));

function audioContext() {
  if (AUDIO.ctx) return AUDIO.ctx;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  try { AUDIO.ctx = new AC(); } catch (e) { return null; }
  return AUDIO.ctx;
}
function unlockAudio() {
  const ctx = audioContext();
  if (ctx && ctx.state === 'suspended') { try { ctx.resume(); } catch (e) {} }
}

function playViaWebAudio(key, rate, loader) {
  const seq = AUDIO.seq;
  const ctx = audioContext();
  if (!ctx || !loader) return Promise.resolve({ ok: false, reason: 'unsupported' });
  return loader(key).then((url) => {
    if (!url) return { ok: false, reason: 'no-file' };
    return fetch(url).then((r) => r.arrayBuffer()).then((buf) => new Promise((resolve) => {
      const resume = ctx.state === 'suspended' ? ctx.resume().catch(() => null) : Promise.resolve();
      resume.then(() => {
        ctx.decodeAudioData(buf, (decoded) => {
          if (seq !== AUDIO.seq) { resolve({ ok: false, reason: 'stale' }); return; }
          try {
            const src = ctx.createBufferSource();
            src.buffer = decoded;
            src.playbackRate.value = Number(rate) === 0.8 ? 0.8 : 1;
            src.connect(ctx.destination);
            AUDIO.waSource = src;
            src.onended = () => { if (AUDIO.waSource === src) AUDIO.waSource = null; };
            src.start(0);
            resolve({ ok: true, source: 'webaudio' });
          } catch (e) { resolve({ ok: false, reason: 'error' }); }
        }, () => resolve({ ok: false, reason: 'decode' }));
      });
    }));
  }).catch(() => ({ ok: false, reason: 'error' }));
}

function startAudioEl(key, url, rate) {
  return new Promise((resolve) => {
    stopAudioFile();
    let el = AUDIO.els.get(key);
    if (!el) {
      try { el = new Audio(); } catch (e) { resolve({ ok: false, reason: 'unsupported' }); return; }
      el.preload = 'auto';
      AUDIO.els.set(key, el);
    }
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; resolve(r); } };
    el.onended = () => done({ ok: true, source: 'file' });
    el.onerror = () => done({ ok: false, reason: 'decode' });
    AUDIO.current = el;
    try { el.src = url; el.currentTime = 0; } catch (e) {}
    try { el.defaultPlaybackRate = Number(rate) === 0.8 ? 0.8 : 1; el.playbackRate = el.defaultPlaybackRate; } catch (e) {}
    try {
      const p = el.play();
      if (p && typeof p.catch === 'function') p.catch((err) => done({ ok: false, reason: 'blocked', error: err && err.name }));
    } catch (e) { done({ ok: false, reason: 'blocked' }); }
  });
}

const PREFERRED_EN_VOICES = ['Samantha', 'Daniel', 'Karen', 'Moira'];
const CHARACTER_VOICE_RE = /^(Albert|Agnes|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Deranged|Fred|Good News|Hysterical|Jester|Junior|Kathy|Organ|Princess|Ralph|Superstar|Trinoids|Vicki|Victoria|Whisper|Wobble|Zarvox|Eddy|Flo|Grandma|Grandpa|Reed|Rocko|Sandy|Shelley)(\s*\(|$)/i;
const isCharacterVoice = (voice) => CHARACTER_VOICE_RE.test(String(typeof voice === 'string' ? voice : ((voice && voice.name) || '')));

function pickEnglishVoice(list) {
  const en = (Array.isArray(list) ? list : []).filter((v) => /^en([-_]|$)/i.test(String(v.lang || '')));
  for (const pref of PREFERRED_EN_VOICES) {
    const hit = en.find((v) => String(v.name || '').toLowerCase().startsWith(pref.toLowerCase()));
    if (hit) return hit;
  }
  const rest = en.filter((v) => !isCharacterVoice(v));
  return rest.find((v) => /en[-_]us/i.test(v.lang)) || rest.find((v) => /en[-_]gb/i.test(v.lang)) || rest[0] || null;
}

function persistVoiceProbe() {
  saveKV('audioProbe', { status: VOICE.status, voice: VOICE.voice ? VOICE.voice.name : '', lang: VOICE.voice ? VOICE.voice.lang : '', at: Date.now() });
}

function waitVoices(ms) {
  return new Promise((resolve) => {
    if (!speechSupported()) return resolve([]);
    const now = speechSynthesis.getVoices();
    if (now && now.length) return resolve(now);
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(speechSynthesis.getVoices() || []); } };
    try { speechSynthesis.addEventListener('voiceschanged', finish, { once: true }); } catch (e) {}
    setTimeout(finish, ms || 1500);
  });
}

async function probeVoice() {
  if (!speechSupported()) { VOICE.status = 'unsupported'; VOICE.voice = null; persistVoiceProbe(); return VOICE.status; }
  VOICE.voice = pickEnglishVoice(await waitVoices(1500));
  VOICE.status = VOICE.voice ? 'ok' : 'none';
  persistVoiceProbe();
  return VOICE.status;
}

function stopSpeaking() {
  AUDIO.seq += 1;
  stopAudioFile();
  if (!speechSupported() || !VOICE.ttsActive) return;
  try { speechSynthesis.cancel(); } catch (e) {}
  VOICE.ttsActive = false;
}

async function speakWord(text, opts) {
  const o = opts || {};
  unlockAudio();
  const n = await playAudioFile(text, o.rate);
  if (n.ok || n.reason === 'stale') return n;
  if (n.reason === 'blocked' || n.reason === 'unsupported') {
    if (!o.auto) reportVoiceFailure(n.reason);
    return n;
  }
  const t = await speakWithTTS(text, opts);
  if (!t.ok && !o.auto) reportVoiceFailure(t.reason);
  return t;
}

async function speakWithTTS(text, opts) {
  const o = opts || {};
  if (!speechSupported()) return { ok: false, reason: 'unsupported' };
  if (VOICE.voice && isCharacterVoice(VOICE.voice)) VOICE.voice = null;
  if (!VOICE.voice) {
    let voices = speechSynthesis.getVoices() || [];
    if (!voices.length) voices = await waitVoices(800);
    VOICE.voice = pickEnglishVoice(voices);
    if (!VOICE.voice) { VOICE.status = 'none'; persistVoiceProbe(); return { ok: false, reason: 'no-voice' }; }
  }
  return new Promise((resolve) => {
    stopSpeaking();
    let started = false, settled = false, timer = null;
    const settle = (r) => { if (!settled) { settled = true; clearTimeout(timer); VOICE.ttsActive = false; resolve(r); } };
    let u;
    try { u = new SpeechSynthesisUtterance(String(text || '')); } catch (e) { resolve({ ok: false, reason: 'error' }); return; }
    u.lang = 'en-US';
    u.rate = Number(o.rate) === 0.8 ? 0.8 : 1;
    u.pitch = 1;
    u.volume = 1;
    u.voice = VOICE.voice;
    timer = setTimeout(() => settle({ ok: false, reason: started ? 'stalled' : 'no-start' }), 2500);
    u.onstart = () => { started = true; VOICE.unlocked = true; if (VOICE.status !== 'ok') { VOICE.status = 'ok'; persistVoiceProbe(); } };
    u.onend = () => settle({ ok: true });
    u.onerror = (ev) => { VOICE.lastError = (ev && ev.error) || 'error'; settle({ ok: false, reason: 'error', error: VOICE.lastError }); };
    try { VOICE.ttsActive = true; speechSynthesis.speak(u); }
    catch (e) { VOICE.lastError = 'exception'; settle({ ok: false, reason: 'error' }); }
  });
}

/* ---------- 词库与状态 ---------- */
const BUILTIN = (() => {
  const lines = RAW_WORDS.concat(typeof RAW_CORE_WORDS !== 'undefined' ? RAW_CORE_WORDS : []);
  const seen = new Set();
  const list = [];
  lines.forEach((line) => {
    const w = makeWord(line, 'builtin');
    if (w && !seen.has(w.lower)) { seen.add(w.lower); list.push(w); }
  });
  return list;
})();

let settings = {
  libMode: 'all', direction: 'en2zh', answerType: 'choice', count: '10',
  shuffle: true, dailyNew: 10, endpoint: '', report: false, listenRate: 1,
  haptic: true, includeSpell: true, showExamples: !!ENV.defaultShowExamples
};
let userWords = [];
let remoteWords = [];
let pasteList = null;
let srsMap = Object.create(null);
let wrongBook = [];
let stats = { answered: 0, correct: 0 };
let daily = {};
let events = [];
let contentInfo = { version: BUILTIN_VERSION, source: 'builtin', updatedAt: '', count: 0 };
let libCache = null;
let libLimit = CONFIG.pageSize;
let filters = { q: '', pos: '', letter: '', prefixes: new Set(), suffixes: new Set(), roots: new Set(), affixQ: '' };
let filterModalSnapshot = null;
let session = null;
let sessionEditing = false;
let lastAudioKey = '';
let pickerScope = 'review';

const DAILY_REVIEW_CAP = 120;
const DAILY_NEW_MAX = 15;

/* ---------- 敏感词与屏蔽 ---------- */
const SENSITIVE = { loaded: false, words: new Map(), removed: new Set(['ass', 'bloody', 'rape', 'sex', 'sexual']) };
let blockedWords = new Set();
let blockedOrder = [];
let markLog = {};
let markReportAt = {};
const MARK_REPORT_GAP = 24 * 60 * 60 * 1000;
const UNSAFE_ZH_RE = /性交|性欲|色情|妓女|娼妓|卖淫|阴茎|阴道|精液|裸体|全裸|强奸|乱伦|手淫|猥亵|吸毒|毒品|海洛因|可卡因|古柯碱|大麻(?!哈)|鸦片|吗啡|冰毒|成瘾|自杀|谋杀|凶杀|屠杀|血腥|暴力|恐怖分子|暴行|尸体|斩首|肢解|酷刑|虐待|白痴|蠢货|废物|人渣|贱人|婊子|黑鬼|犹太佬|娘炮|残废/;

const wordKey = (w) => (typeof w === 'string' ? normalizeEnglish(w) : ((w && w.lower) || (w ? normalizeEnglish(w.word) : '')));
const isSubstringUnsafeMeaning = (text) => UNSAFE_ZH_RE.test(String(text || ''));
const isSensitiveWord = (w) => SENSITIVE.words.has(wordKey(w));
function isHiddenWord(w) { const k = wordKey(w); return !k || SENSITIVE.removed.has(k) || blockedWords.has(k); }
function isDistractorSafe(w) {
  const k = wordKey(w);
  if (!k || isHiddenWord(w) || SENSITIVE.words.has(k)) return false;
  return !isSubstringUnsafeMeaning(w.meanings ? w.meanings.join('；') : '');
}

async function loadSensitiveContent() {
  try {
    const res = await fetch('./content/sensitive.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const map = new Map();
    (data.words || []).forEach((e) => { const k = e && e.word ? normalizeEnglish(e.word) : ''; if (k) map.set(k, e); });
    SENSITIVE.words = map;
    SENSITIVE.removed = new Set((data.removed || ['ass', 'bloody', 'rape', 'sex', 'sexual']).map((w) => normalizeEnglish(w)).filter(Boolean));
    SENSITIVE.loaded = true;
  } catch (e) { SENSITIVE.loaded = false; }
  invalidateLib();
}

function anonId() {
  const key = LS_PREFIX + 'anonId';
  try { let v = localStorage.getItem(key); if (!v) { v = uid(); localStorage.setItem(key, v); } return v; }
  catch (e) { return 'temp-' + uid(); }
}

function recordMark(k, source) {
  const now = new Date().toISOString();
  const e = markLog[k] || { count: 0, firstAt: now, lastAt: now };
  e.count = (e.count || 0) + 1;
  e.firstAt = e.firstAt || now;
  e.lastAt = now;
  if (source) e.lastSource = source;
  markLog[k] = e;
  saveKV('markLog', markLog);
}

function reportMark(k, source) {
  const url = CONFIG.markReportUrl;
  if (!url) return;
  const now = Date.now();
  if (now - Number(markReportAt[k] || 0) < MARK_REPORT_GAP) return;
  markReportAt[k] = now;
  saveKV('markReportAt', Object.assign({}, markReportAt));
  try {
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
      body: JSON.stringify({ word: k, source: source || '', at: new Date(now).toISOString(), version: CONFIG.version, anonId: anonId() })
    }).catch(() => {});
  } catch (e) {}
}

function buildMarkExport() {
  const keys = new Set(Object.keys(markLog).concat(blockedOrder));
  const marks = Array.from(keys).sort().map((k) => ({
    word: k,
    count: (markLog[k] && markLog[k].count) || 0,
    firstAt: markLog[k] ? (markLog[k].firstAt || null) : null,
    lastAt: markLog[k] ? (markLog[k].lastAt || null) : null,
    hidden: blockedWords.has(k)
  }));
  return { app: 'word-desk', schema: 'mark-export-v1', version: CONFIG.version, exportedAt: new Date().toISOString(), total: marks.length, marks };
}

function exportMarks() {
  const data = buildMarkExport();
  downloadFile(`word-desk-不需要-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data, null, 2), 'application/json');
  toast(data.total ? `已导出 ${data.total} 个「不需要」标记` : '还没有「不需要」标记，已导出空清单');
  track('mark_export', { total: data.total });
}

function refreshBlockedUI() {
  const stat = $('blockedStat'), btn = $('unblockBtn'), list = $('blockedList');
  if (stat) stat.textContent = blockedOrder.length ? `已屏蔽 ${blockedOrder.length} 个词` : '还未屏蔽任何词';
  if (btn) btn.disabled = blockedOrder.length === 0;
  if (list) {
    list.innerHTML = blockedOrder.length
      ? blockedOrder.slice().reverse().map((k) => `<span class="blocked-chip"><span>${esc(k)}</span><button class="btn tiny ghost" type="button" data-unblock="${esc(k)}" aria-label="恢复 ${esc(k)}">恢复</button></span>`).join('')
      : '<p class="hint">还没有隐藏的词。词库页点「不需要」后会列在这里。</p>';
  }
}

function addBlockedWord(lower, source) {
  const k = normalizeEnglish(lower);
  if (!k || blockedWords.has(k)) return false;
  blockedWords.add(k);
  blockedOrder.push(k);
  saveKV('blocked', blockedOrder.slice());
  recordMark(k, source);
  reportMark(k, source);
  invalidateLib();
  refreshBlockedUI();
  return true;
}

function restoreBlockedWord(word) {
  const k = normalizeEnglish(word);
  if (!k || !blockedWords.has(k)) return false;
  blockedWords.delete(k);
  blockedOrder = blockedOrder.filter((x) => x !== k);
  saveKV('blocked', blockedOrder.slice());
  invalidateLib();
  refreshBlockedUI();
  renderLibrary(); renderPractice(); renderWrong();
  toast(`已恢复「${k}」`);
  return true;
}

function markNotNeeded(word) {
  const k = normalizeEnglish(word);
  if (!addBlockedWord(k, 'library')) { toast('这个词已在隐藏列表里'); return; }
  renderLibrary(); renderPractice();
  toast(`已隐藏「${k}」，可在设置里恢复`);
}

function undoBlockedWord() {
  const k = blockedOrder.pop();
  if (!k) return null;
  blockedWords.delete(k);
  saveKV('blocked', blockedOrder.slice());
  invalidateLib();
  refreshBlockedUI();
  return k;
}

function invalidateLib() { libCache = null; }

function library() {
  if (libCache) return libCache;
  const list = new Map();
  if (settings.libMode !== 'user') {
    BUILTIN.forEach((w) => { if (!isHiddenWord(w)) list.set(w.lower, w); });
    remoteWords.forEach((w) => { if (!isHiddenWord(w)) list.set(w.lower, w); });
    (ENV.extraBuiltinWords ? ENV.extraBuiltinWords() : []).forEach((w) => {
      if (!isHiddenWord(w) && !list.has(w.lower)) list.set(w.lower, w);
    });
  }
  if (settings.libMode !== 'builtin') {
    userWords.forEach((w) => { if (!isHiddenWord(w)) list.set(w.lower, w); });
  }
  libCache = Array.from(list.values()).sort((a, b) => a.word.localeCompare(b.word, 'en'));
  return libCache;
}

function findWord(lower) {
  const key = normalizeEnglish(lower);
  if (isHiddenWord(key)) return null;
  const lib = library();
  const libIndex = lib.index || (lib.index = new Map(lib.map((w) => [w.lower, w])));
  const direct = libIndex.get(key);
  if (direct) return direct;
  const extra = userWords.find((w) => w.lower === key) || BUILTIN.find((w) => w.lower === key) || null;
  return extra && !isHiddenWord(extra) ? extra : null;
}

function quickFilterPass(w) {
  if (filters.pos && !w.pos.includes(filters.pos)) return false;
  if (filters.letter && !w.word.toLowerCase().startsWith(filters.letter)) return false;
  if (filters.q) {
    const q = /[a-z]/i.test(filters.q) ? filters.q.trim().toLowerCase() : '';
    const qzh = normalizeChinese(filters.q);
    if ((!q || !w.word.toLowerCase().includes(q)) && (!qzh || !w.meanings.some((m) => normalizeChinese(m).includes(qzh)))) return false;
  }
  return true;
}

function filteredWords() {
  return library().filter((w) =>
    quickFilterPass(w) &&
    (!filters.prefixes.size || w.prefixes.some((t) => filters.prefixes.has(t))) &&
    (!filters.suffixes.size || w.suffixes.some((t) => filters.suffixes.has(t))) &&
    (!filters.roots.size || filters.roots.has(wordRootId(w)))
  );
}

const filtersActive = () => !!(filters.q || filters.pos || filters.letter || filters.prefixes.size || filters.suffixes.size || filters.roots.size);

/* ---------- 持久化与单写者租约 ---------- */
const WRITER_LEASE_KEY = LS_PREFIX + 'writer';
const WRITER_LEASE_STALE_MS = 20000;
const INSTANCE_ID = uid();
let writerActive = null, writerNoticeShown = false;

function leaseDecision(lease, now, id, staleMs) {
  if (!lease || typeof lease !== 'object' || lease.id === id) return 'claim';
  const at = Number(lease.at);
  return (!(at > 0) || now - at > staleMs) ? 'claim' : 'yield';
}
function readWriterLease() {
  try { return JSON.parse(localStorage.getItem(WRITER_LEASE_KEY) || 'null'); } catch (e) { return undefined; }
}
function showWriterNotice() {
  if (writerNoticeShown) return;
  writerNoticeShown = true;
  try { toast('此页已失去写权，仅保留内存草稿；请先导出备份，再刷新页面继续。'); } catch (e) {}
}
function writerConflict() {
  writerActive = false; showWriterNotice();
  return new Error('此页为只读：写权或数据快照已失效，请先导出备份，再刷新页面继续');
}
function ensureWriter() {
  if (writerActive === false) return false;
  const now = Date.now(), lease = readWriterLease();
  const lost = writerActive === true && lease !== undefined
    && (!lease || lease.id !== INSTANCE_ID || now - Number(lease.at) > WRITER_LEASE_STALE_MS);
  if (lost || leaseDecision(lease, now, INSTANCE_ID, WRITER_LEASE_STALE_MS) === 'yield') {
    writerConflict(); return false;
  }
  try {
    localStorage.setItem(WRITER_LEASE_KEY, JSON.stringify({ id: INSTANCE_ID, at: now }));
    const after = readWriterLease();
    if (after && after.id && after.id !== INSTANCE_ID) { writerActive = false; showWriterNotice(); return false; }
  } catch (e) {}
  writerActive = true;
  return true;
}
function releaseWriterLease() {
  writerActive = false;
  try { const l = readWriterLease(); if (l && l.id === INSTANCE_ID) localStorage.removeItem(WRITER_LEASE_KEY); } catch (e) {}
}

// Keep an uninterrupted single page writable; a suspended/expired page must refresh.
setInterval(() => { if (writerActive === true) ensureWriter(); }, 5000);

const pendingKV = {};
let kvTimer = null, saveFailTimer = null, kvFailCount = 0;
let kvFlushChain = Promise.resolve();
const KV_LABELS = {
  wrong: '错题本', settings: '设置', stats: '统计', daily: '每日进度',
  markLog: '标记记录', markReportAt: '标记状态', blocked: '屏蔽词',
  audioProbe: '语音缓存', pasteList: '粘贴列表',
  scenePractice: '场景练习', 'scenePractice.v1': '场景练习', 'scenePractice.v2': '场景练习',
  'sceneLibrary.v1': '场景库', 'sceneReview.v1': '下一轮复习'
};
function kvFailLabel(keys) {
  if (!keys || !keys.length) return '本机保存失败';
  const labels = [];
  keys.forEach((k) => { const l = KV_LABELS[k] || '学习进度'; if (!labels.includes(l)) labels.push(l); });
  return `${labels.join('、')}保存失败`;
}
function toastSaveFail(keys, error) {
  kvFailCount += 1;
  try { window.dispatchEvent(new CustomEvent('worddesk:storage-fail', { detail: { count: kvFailCount, keys: keys || [], error: String(error && error.message || error || '') } })); } catch (e) {}
  if (saveFailTimer) return;
  saveFailTimer = setTimeout(() => { saveFailTimer = null; }, 3000);
  toast(`${kvFailLabel(keys)}，可先导出备份`);
}

async function flushKV() {
  clearTimeout(kvTimer);
  kvTimer = null;
  const run = async () => {
    if (!ensureWriter()) { toastSaveFail(Object.keys(pendingKV), writerConflict()); return false; }
    const keys = Object.keys(pendingKV);
    if (!keys.length) return flushPendingSrs();
    const batch = {};
    keys.forEach((k) => { batch[k] = pendingKV[k]; });
    try {
      for (const k of keys) {
        await DB.put('kv', { key: k, value: batch[k] });
        if (pendingKV[k] === batch[k]) delete pendingKV[k];
      }
      try { window.dispatchEvent(new CustomEvent('worddesk:storage-ok', { detail: { keys } })); } catch (e) {}
      return flushPendingSrs();
    } catch (e) {
      toastSaveFail(keys, e);
      return false;
    }
  };
  const next = kvFlushChain.then(run, run);
  kvFlushChain = next;
  return next;
}

const pendingSrs = new Set();
async function flushPendingSrs() {
  if (!pendingSrs.size) return true;
  let ok = true;
  for (const key of Array.from(pendingSrs)) {
    const rec = srsMap[key];
    if (!rec) { pendingSrs.delete(key); continue; }
    try { await DB.put('srs', rec); pendingSrs.delete(key); } catch (e) { ok = false; }
  }
  return ok;
}
function saveKV(key, value) {
  pendingKV[key] = value;
  clearTimeout(kvTimer);
  kvTimer = setTimeout(flushKV, 220);
}
async function saveSrs(record) {
  const key = record && record.word;
  if (key) pendingSrs.add(key);
  if (!ensureWriter()) { toastSaveFail([], writerConflict()); return false; }
  try { await DB.put('srs', record); if (key) pendingSrs.delete(key); return true; }
  catch (e) { if (key) pendingSrs.add(key); toastSaveFail(); return false; }
}
const saveWrong = () => saveKV('wrong', wrongBook);
const saveSettings = () => saveKV('settings', settings);
const saveStats = () => { saveKV('stats', stats); saveKV('daily', daily); };

async function loadState() {
  await DB.init();
  ensureWriter();
  const kvRows = await DB.allStrict('kv');
  const kv = {};
  kvRows.forEach((r) => { kv[r.key] = r.value; });
  if (kv.settings) settings = sanitizeBackupSettings(kv.settings);
  if (!['en2zh', 'zh2en', 'listen'].includes(settings.direction)) settings.direction = 'en2zh';
  if (settings.direction === 'listen' && !FEATURES.listenDictation) settings.direction = 'en2zh';
  settings.listenRate = Number(settings.listenRate) === 0.8 ? 0.8 : 1;
  settings.haptic = settings.haptic !== false;
  settings.includeSpell = settings.includeSpell !== false;
  settings.showExamples = !!settings.showExamples;
  if (settings.direction === 'listen' && !settings.includeSpell) settings.direction = 'en2zh';
  if (kv.audioProbe && typeof kv.audioProbe === 'object') {
    VOICE.cachedProbe = kv.audioProbe;
    VOICE.status = kv.audioProbe.status || 'unknown';
  }
  if (!Number.isFinite(Number(settings.dailyNew)) || settings.dailyNew < 0) settings.dailyNew = 10;
  settings.dailyNew = Math.min(DAILY_NEW_MAX, Math.max(0, Number(settings.dailyNew)));
  if (kv.stats) stats = Object.assign(stats, kv.stats);
  daily = normalizeDaily(kv.daily);
  wrongBook = Array.isArray(kv.wrong) ? kv.wrong : [];
  blockedOrder = Array.isArray(kv.blocked) ? kv.blocked.map((w) => normalizeEnglish(w)).filter(Boolean) : [];
  blockedWords = new Set(blockedOrder);
  markLog = isPlainObject(kv.markLog) ? kv.markLog : {};
  markReportAt = isPlainObject(kv.markReportAt) ? kv.markReportAt : {};
  if (kv.content && Array.isArray(kv.content.words)) {
    remoteWords = kv.content.words.map((w) => makeWord(w, 'remote')).filter(Boolean);
    contentInfo = { version: kv.content.version || BUILTIN_VERSION, source: 'remote', updatedAt: kv.content.fetchedAt || '', count: remoteWords.length };
  }
  if (ENV.onLoadKV) ENV.onLoadKV(kv);
  userWords = (await DB.allStrict('userWords')).map((w) => makeWord(w, 'user')).filter(Boolean);
  pasteList = kv.pasteList && Array.isArray(kv.pasteList.words) && kv.pasteList.words.length
    ? { words: kv.pasteList.words.slice(), createdAt: kv.pasteList.createdAt || Date.now() } : null;
  const srsRows = await DB.allStrict('srs');
  srsMap = Object.create(null);
  srsRows.forEach((r) => { if (r && r.word) srsMap[r.word] = r; });
  events = ((await DB.all('events')) || []).sort((a, b) => (a.ts || 0) - (b.ts || 0)).slice(-CONFIG.maxEvents);
  pruneStoredEvents();
  let touched = false;
  for (const r of Object.values(srsMap)) {
    if (!r.state) { r.state = r.stability > 0 ? 'review' : 'new'; touched = true; }
    if (!Number.isFinite(r.step)) { r.step = 0; touched = true; }
  }
  if (!daily[dateKey()]) daily[dateKey()] = { answers: 0, correct: 0, reviews: 0, newWords: 0, wrongAdded: 0, wrongTotal: wrongBook.length };
  if (touched) { try { await DB.putMany('srs', Object.values(srsMap)); } catch (e) { toastSaveFail(); } }
}

/* ---------- 词缀拆解 ---------- */
function splitAffixes(w) {
  const lower = w.word.toLowerCase();
  const pre = w.prefixes.slice().sort((a, b) => b.length - a.length);
  const suf = w.suffixes.slice().sort((a, b) => b.length - a.length);
  let prefix = '', prefixCore = '', suffix = '', suffixCore = '';
  for (const p of pre) {
    const core = p.replace(/-+$/, '').toLowerCase();
    if (core && lower.startsWith(core) && lower.length > core.length + 2) { prefix = p; prefixCore = core; break; }
  }
  for (const s of suf) {
    const core = s.replace(/^-+/, '').toLowerCase();
    if (core && lower.endsWith(core) && lower.length > core.length + 2) { suffix = s; suffixCore = core; break; }
  }
  const start = prefixCore.length;
  let end = lower.length - suffixCore.length;
  if (end <= start) { suffix = ''; end = lower.length; }
  return { prefix: prefix ? [prefix] : [], suffix: suffix ? [suffix] : [], stem: w.word.slice(start, end) };
}

function wordDisplayHTML(w) {
  const p = splitAffixes(w);
  return (p.prefix.length ? `<span class="seg-pre">${esc(p.prefix[0])}</span>` : '')
    + `<span class="seg-stem">${esc(p.stem)}</span>`
    + (p.suffix.length ? `<span class="seg-suf">${esc(p.suffix[0])}</span>` : '');
}

function affixTagsHTML(w) {
  return w.prefixes.map((t) => `<span class="tag pre" title="${esc('前缀 ' + t + '：' + (AFFIX_INFO[t] || '未知含义'))}">${esc(t)}</span>`)
    .concat(w.suffixes.map((t) => `<span class="tag suf" title="${esc('后缀 ' + t + '：' + (AFFIX_INFO[t] || '未知含义'))}">${esc(t)}</span>`)).join('');
}

function dueText(ts) {
  if (!Number.isFinite(ts)) return '暂无计划';
  const diff = ts - Date.now();
  if (diff <= 0) return '现在';
  const min = Math.ceil(diff / 60000);
  if (min < 60) return `${min} 分钟后`;
  const hrs = Math.floor(min / 60);
  return hrs < 24 ? `${hrs} 小时后` : `${Math.round(hrs / 24)} 天后`;
}

function dueBadgeHTML(w) {
  const r = srsMap[w.lower];
  if (!r) return '';
  return `<span class="due-badge" title="下次复习：${esc(dueText(r.due))}">${esc(r.due <= Date.now() ? '待复习' : dueText(r.due))}</span>`;
}

function masteryLevel(r) {
  if (!r) return -1;
  if (r.state === 'new' || r.state === 'learning' || r.state === 'relearning') return 0;
  const s = r.stability || 0;
  return s < 1 ? 1 : s < 3 ? 2 : s < 8 ? 3 : s < 20 ? 4 : 5;
}

/* ---------- 顶部 / 今日 ---------- */
const dailyReviews = (k) => (daily[k] && Number(daily[k].reviews)) || 0;

function computeStreak() {
  let d = startOfDay(), count = 0;
  if (!dailyReviews(dateKey(d))) d = addDays(d, -1);
  while (count < 3650 && dailyReviews(dateKey(d))) { count++; d = addDays(d, -1); }
  return count;
}

function todaySnapshot() {
  const now = Date.now();
  const words = library();
  const libIndex = words.index || (words.index = new Map(words.map((w) => [w.lower, w])));
  const dueList = Object.values(srsMap).filter((r) => r && r.due <= now && libIndex.has(r.word));
  const learnedToday = Object.values(srsMap).filter((r) => r && r.firstReview && !r.fromDrill && libIndex.has(r.word) && dateKey(new Date(r.firstReview)) === dateKey()).length;
  const newLeft = Math.max(0, settings.dailyNew - learnedToday);
  const unlearned = words.filter((w) => !srsMap[w.lower]).length;
  const d = daily[dateKey()] || { reviews: 0, answers: 0, correct: 0 };
  return { due: Math.min(DAILY_REVIEW_CAP, dueList.length), dueTotal: dueList.length, newLeft: Math.min(newLeft, unlearned), unlearned, done: d.reviews || 0, streak: computeStreak() };
}

/* ---------- 练词：选词面板 ---------- */
function libraryScopeCount() {
  const total = library().length;
  return { total, count: settings.count === 'all' ? total : Math.min(total, Math.max(1, Number(settings.count) || 10)) };
}
const isFirstRun = () => !userWords.length && Object.keys(srsMap).length === 0;

function pickerPlan() {
  if (filtersActive()) {
    const n = filteredWords().length;
    return { kind: 'filter', count: n, button: n ? `用这 ${n} 个词开始练习` : '没有命中的词', note: `当前筛选命中 ${n} 词` };
  }
  const first = isFirstRun();
  if (pickerScope !== 'library') {
    const plan = buildQueue('review', 'all', false);
    if (plan.length) {
      return { kind: 'review', count: plan.length, button: first ? `用 ${plan.length} 个新词试一轮` : `用今日复习计划（${plan.length} 词）开始练习`, note: first ? '第一次使用：先练一轮熟悉流程' : '' };
    }
  }
  const { count } = libraryScopeCount();
  const fallbackNote = pickerScope === 'library' ? '' : '今日无待复习词';
  return {
    kind: 'library',
    count,
    button: first ? `用 ${count} 个新词试一轮` : (fallbackNote ? `今日无待复习词 · 改用全库 ${count} 词` : `从全库抽 ${count} 词开始练习`),
    note: first ? '第一次使用：先练一轮熟悉流程' : fallbackNote
  };
}

function renderPractice() {
  const t = todaySnapshot();
  $('planStats').innerHTML = [['待复习', t.due], ['新词', t.newLeft], ['今日已练', t.done], ['连续', `${t.streak} 天`]]
    .map(([l, v]) => `<span class="plan-stat"><b>${esc(v)}</b>${esc(l)}</span>`).join('')
    + (isFirstRun() ? '<span class="plan-first-hint">今天还没有复习记录，先试一轮。</span>' : '');
  renderChips();
  renderPickerState();
  renderRootDrill();
}

/* ---------- 词根同族词专项 ---------- */
function drillRoots() {
  if (!rootData) return [];
  const libMap = new Map(library().map((w) => [w.lower, w]));
  return Object.values(rootData.roots || {})
    .map((r) => ({ id: r.id, form: r.form, zh: r.zh, words: (r.family || []).filter((l) => libMap.has(l)).map((l) => libMap.get(l)) }))
    .filter((r) => r.words.length >= ROOT_DRILL_MIN)
    .sort((a, b) => b.words.length - a.words.length || a.form.localeCompare(b.form, 'en'));
}

function renderRootDrill() {
  const wrap = $('rootDrillChips');
  if (!wrap) return;
  const roots = drillRoots();
  $('rootDrillMeta').textContent = roots.length ? `${roots.length} 个词根 · ${roots.reduce((n, r) => n + r.words.length, 0)} 词` : '';
  $('rootDrillHint').textContent = '';
  wrap.innerHTML = roots.length
    ? roots.map((r) => `<button type="button" class="root-chip" data-root="${esc(r.id)}" title="${esc(`词根 ${r.form}：${r.zh}`)}"><span class="rc-form">${esc(r.form)}</span><span class="rc-zh">${esc(r.zh)}</span><span class="rc-n">覆盖 ${r.words.length} 词</span></button>`).join('')
    : `<div class="root-empty"><b>暂无可专项练习的词根</b><p>可用词根不足，先用前后缀筛选练习。</p><div class="empty-actions"><button class="btn tiny" type="button" data-root-action="library">去词库导入词表</button><button class="btn tiny ghost" type="button" data-root-action="all">回全库随机练习</button></div></div>`;
}

function startDrill(rootId) {
  const r = drillRoots().find((x) => x.id === rootId);
  if (!r) { toast('这个词根的高置信词不足，换一个词根试试'); return; }
  if (r.words.length < ROOT_DRILL_MIN) { toast(`这个词根只有 ${r.words.length} 个高置信词，去全库练更合适`); return; }
  startSession('drill', 'all', { drillRoot: r.id });
}

function pickerEmptyHTML() {
  return filtersActive()
    ? `<b>这组条件没有命中词</b><p>去掉一个分类或清空条件即可。</p><div class="empty-actions"><button class="btn tiny" type="button" data-picker-action="clear-affix">清空分类</button><button class="btn tiny ghost" type="button" data-picker-action="clear-all">清空全部条件</button><button class="btn tiny ghost" type="button" data-picker-action="library">去词库导入词表</button></div>`
    : `<b>词库还没有可练的词</b><p>先导入词表或新增词条。</p><div class="empty-actions"><button class="btn tiny" type="button" data-picker-action="library">去词库导入或新增</button><button class="btn tiny ghost" type="button" data-picker-action="sample">载入示例词表</button></div>`;
}

function planAudioWords() {
  if (filtersActive()) return filteredWords();
  if (pickerScope === 'library') return library();
  const plan = buildQueue('review', 'all', false);
  return plan.length ? plan : library();
}
const planHasPlayableAudio = () => !!(FEATURES.listenDictation && ENV.hasIndex && ENV.hasIndex() && planAudioWords().some(hasPlayableAudio));

function syncListenAvailability() {
  const btn = $('directionSeg') && $('directionSeg').querySelector('button[data-dir="listen"]');
  const note = $('directionNote');
  const spellOn = settings.includeSpell !== false;
  const canListen = spellOn && planHasPlayableAudio();
  if (btn) btn.disabled = !canListen;
  if (note) {
    note.hidden = canListen;
    if (!canListen) note.textContent = !spellOn ? '已关闭「练习含拼写」，听音拼写不可用' : (ENV.listenFallbackNote || '当前队列没有可播放的发音，听音拼写不可用');
  }
  document.querySelectorAll('#directionSeg button').forEach((b) => b.classList.toggle('active', b.dataset.dir === settings.direction));
  const listen = settings.direction === 'listen';
  document.querySelectorAll('#answerSeg button').forEach((b) => { b.disabled = listen; });
  $('answerSeg').classList.toggle('is-disabled', listen);
}

function renderPickerState() {
  const plan = pickerPlan();
  $('pickerCount').textContent = plan.count;
  $('pickerCountLabel').textContent = plan.kind === 'filter' ? '命中' : plan.kind === 'review' ? '计划' : '取词';
  $('pickerScopeNote').textContent = plan.kind === 'filter' ? '' : plan.note;
  const sum = $('filterSummary');
  if (sum) {
    const n = filters.prefixes.size + filters.suffixes.size + filters.roots.size + (filters.q ? 1 : 0) + (filters.pos ? 1 : 0) + (filters.letter ? 1 : 0);
    sum.textContent = n ? `${n} 项条件` : '';
  }
  const btn = $('startPickerBtn');
  btn.textContent = plan.count === 0 || ((plan.kind === 'library' || plan.kind === 'review') && plan.note)
    ? plan.button : (plan.kind === 'library' ? '从全库开始练习' : '开始练习');
  btn.disabled = plan.count === 0;
  if (ENV.onRenderPicker) ENV.onRenderPicker(plan, directionLabel(settings.direction));
  syncListenAvailability();
  $('scopeSeg').hidden = filtersActive();
  document.querySelectorAll('#scopeSeg button').forEach((b) => b.classList.toggle('active', b.dataset.scope === pickerScope));
  const quickCount = (filters.q ? 1 : 0) + (filters.pos ? 1 : 0) + (filters.letter ? 1 : 0);
  $('moreFilterCount').textContent = quickCount ? `已用 ${quickCount} 个条件` : '';
  if (quickCount) $('moreFilters').open = true;
  $('pickerHint').textContent = !plan.count ? '' : plan.count < 4 ? '命中词少于 4 个，本轮就练这几个词；选项凑不齐 4 个时会自动改成输入作答' : '';
  const empty = $('pickerEmpty');
  empty.hidden = !!plan.count;
  empty.innerHTML = plan.count ? '' : pickerEmptyHTML(plan);
  $('cancelEditBtn').hidden = !(session && sessionEditing);
}

function renderHeader() {
  $('contentStatus').textContent = contentInfo.source === 'remote' ? `内容 v${contentInfo.version} · 已缓存` : `内置词库 v${BUILTIN_VERSION}`;
  if ($('appVersion')) $('appVersion').textContent = `V${CONFIG.version}`;
  $('netDot').classList.toggle('off', !navigator.onLine);
  $('netDot').title = navigator.onLine ? '在线' : '离线';
}

/* ---------- 分类标签：前缀 / 后缀 / 词根 ---------- */
const AFFIX_CHIP_LIMIT = 6;
const affixExpanded = { prefix: false, suffix: false, root: false };
const TAG_CLASS = { prefix: 'pre', suffix: 'suf', root: 'root' };

function wordRootId(w) {
  if (!rootData || !rootData.words) return '';
  const row = rootData.words[w.lower || String(w.word || '').toLowerCase()];
  return (row && row.segmentable && Number(row.confidence || 0) >= ROOT_CONF_MIN) ? (row.rootId || '') : '';
}
function rootLabel(id) {
  const r = rootData && rootData.roots ? rootData.roots[id] : null;
  return r ? { form: r.form || id, zh: r.zh || '' } : { form: id, zh: '' };
}
function tagTokens(w, type) {
  if (type === 'prefix') return w.prefixes;
  if (type === 'suffix') return w.suffixes;
  const id = wordRootId(w);
  return id ? [id] : [];
}
const tagText = (type, token) => (type === 'root' ? rootLabel(token) : { form: token, zh: AFFIX_INFO[token] || '未知含义' });

function affixBaseWords(type) {
  const passPrefix = (w) => !filters.prefixes.size || w.prefixes.some((t) => filters.prefixes.has(t));
  const passSuffix = (w) => !filters.suffixes.size || w.suffixes.some((t) => filters.suffixes.has(t));
  const passRoot = (w) => !filters.roots.size || filters.roots.has(wordRootId(w));
  return library().filter((w) => quickFilterPass(w) && (type === 'prefix' ? passSuffix(w) && passRoot(w) : type === 'suffix' ? passPrefix(w) && passRoot(w) : passPrefix(w) && passSuffix(w)));
}

function renderChipGroup(type) {
  const counts = new Map();
  affixBaseWords(type).forEach((w) => tagTokens(w, type).forEach((t) => counts.set(t, (counts.get(t) || 0) + 1)));
  const allTags = new Set();
  library().forEach((w) => tagTokens(w, type).forEach((t) => allTags.add(t)));
  const activeSet = type === 'prefix' ? filters.prefixes : type === 'suffix' ? filters.suffixes : filters.roots;
  const q = filters.affixQ.trim().toLowerCase();
  const items = Array.from(counts.entries())
    .filter(([token]) => {
      if (!q) return true;
      const txt = tagText(type, token);
      return token.toLowerCase().includes(q) || txt.form.toLowerCase().includes(q) || txt.zh.toLowerCase().includes(q);
    })
    .sort((a, b) => (activeSet.has(b[0]) ? 1 : 0) - (activeSet.has(a[0]) ? 1 : 0) || b[1] - a[1] || a[0].localeCompare(b[0], 'en'));
  activeSet.forEach((token) => { if (!items.some(([t]) => t === token)) items.push([token, counts.get(token) || 0]); });
  const expanded = !!q || !!affixExpanded[type];
  const labelPrefix = type === 'prefix' ? '前缀 ' : type === 'suffix' ? '后缀 ' : '词根 ';
  const chips = items.map(([token, count]) => {
    const txt = tagText(type, token);
    const active = activeSet.has(token) ? ' active ' + TAG_CLASS[type] : '';
    const zh = type === 'root' ? `<span class="rz">${esc(txt.zh)}</span>` : '';
    return `<button type="button" class="chip${active}" data-affix="${esc(token)}" data-type="${type}" title="${esc(labelPrefix + txt.form + '：' + txt.zh)}">${esc(txt.form)}${zh}<span class="n">${count}</span></button>`;
  }).join('');
  const html = items.length ? chips : `<span class="hint">${q ? `没有匹配「${esc(filters.affixQ)}」的分类` : '当前词库没有该类标签'}</span>`;
  const targets = type === 'prefix' ? [$('prefixChips'), $('libPrefixChips')] : type === 'suffix' ? [$('suffixChips'), $('libSuffixChips')] : [$('rootChips'), $('libRootChips')];
  targets.forEach((el) => {
    if (!el) return;
    el.innerHTML = html;
    el.classList.toggle('is-expanded', expanded || (items.length > 0 && items.length <= AFFIX_CHIP_LIMIT));
  });
  const needMore = !q && items.length > AFFIX_CHIP_LIMIT;
  document.querySelectorAll(`[data-expand="${type}"]`).forEach((btn) => {
    btn.hidden = !needMore; btn.textContent = expanded ? '收起' : '展开'; btn.setAttribute('aria-expanded', String(expanded));
  });
  const meta = $(type === 'prefix' ? 'prefixGroupMeta' : type === 'suffix' ? 'suffixGroupMeta' : 'rootGroupMeta');
  if (meta) meta.textContent = activeSet.size ? `已选 ${activeSet.size}` : (counts.size < allTags.size ? `${counts.size} / ${allTags.size}` : `${allTags.size}`);
  return allTags.size;
}

function renderChips() {
  renderChipGroup('prefix'); renderChipGroup('suffix'); renderChipGroup('root');
  const selected = filters.prefixes.size + filters.suffixes.size + filters.roots.size;
  if ($('libAffixFoldCount')) $('libAffixFoldCount').textContent = selected ? `已选 ${selected}` : '';
  const picks = [
    ...Array.from(filters.prefixes).map((t) => ({ t, type: 'prefix' })),
    ...Array.from(filters.suffixes).map((t) => ({ t, type: 'suffix' })),
    ...Array.from(filters.roots).map((t) => ({ t, type: 'root' }))
  ];
  [$('affixSelected'), $('libAffixSelected')].forEach((box) => {
    if (!box) return;
    box.hidden = !picks.length;
    box.innerHTML = picks.length
      ? '<span class="affix-selected-label">已选</span>' + picks.map(({ t, type }) => {
          const txt = tagText(type, t);
          return `<button type="button" class="chip active ${TAG_CLASS[type]}" data-affix="${esc(t)}" data-type="${type}" title="点击移除">${esc(txt.form)}${type === 'root' ? `<span class="rz">${esc(txt.zh)}</span>` : ''}<span class="x" aria-hidden="true">×</span></button>`;
        }).join('') + '<button type="button" class="affix-clear" data-clear-affix>清空分类</button>'
      : '';
  });
}

/* ---------- 词库 ---------- */
function renderLibrary() {
  const list = filteredWords();
  $('resultCount').textContent = list.length;
  $('filterNote').textContent = filtersActive() ? '（已筛选，与练词页共用条件）' : '';
  setCounter($('libraryCount'), `${library().length} 词`);
  const startBtn = $('libStartBtn');
  if (filtersActive() && list.length) { startBtn.hidden = false; startBtn.textContent = `用当前筛选（${list.length} 词）开始练习`; }
  else if (!library().length) startBtn.hidden = true;
  else { startBtn.hidden = false; startBtn.textContent = '去练词页选一批词'; }
  const grid = $('libraryGrid');
  if (!list.length) {
    const emptyLib = !library().length;
    grid.innerHTML = `<div class="empty-state"><b>${emptyLib ? '词库还没有词' : '没有匹配的词'}</b><p>${emptyLib ? '导入 CSV / JSON，或手动新增词条后再练习。' : '换个关键词，或清空筛选；也可以回练词页重新选一批词。'}</p><div class="empty-actions">${emptyLib ? '' : '<button class="btn tiny" type="button" data-empty-action="clear">清空筛选</button>'}<button class="btn tiny ghost" type="button" data-empty-action="practice">去练词页</button><button class="btn tiny ghost" type="button" data-empty-action="import">导入词表</button></div></div>`;
    $('loadMoreWrap').hidden = true;
    return;
  }
  grid.innerHTML = list.slice(0, libLimit).map((w) => `
    <article class="word-card" data-word="${esc(w.word)}">
      <div class="wd"><b>${wordDisplayHTML(w)}</b><span class="pos">${esc(w.pos.join('/') || '—')}</span></div>
      <div class="mn">${esc(w.meanings.join('；') || '暂无释义')}${w.phonetic ? ` · <span class="phon">${esc(w.phonetic)}</span>` : ''}</div>
      ${examplesHTML(w)}
      <div class="ft">
        <div class="word-tags">
          ${affixTagsHTML(w)}
          ${w.origin === 'user' ? '<span class="origin-badge user">我的</span>' : ''}
          ${w.origin === 'remote' ? '<span class="origin-badge remote">远端</span>' : ''}
          ${ENV.originBadgeHTML ? ENV.originBadgeHTML(w) : ''}
          ${dueBadgeHTML(w)}
        </div>
        <div class="ops">
          ${w.origin === 'user' ? `<button class="btn tiny" type="button" data-edit="${esc(w.word)}">编辑</button><button class="btn tiny ghost" type="button" data-del="${esc(w.word)}">删除</button>` : ''}
          <button class="btn tiny ghost block-lib-btn" type="button" data-block-lib="${esc(w.word)}" title="以后不想再看到这个词">不需要</button>
        </div>
      </div>
    </article>`).join('');
  $('loadMoreWrap').hidden = list.length <= libLimit;
}

/* ---------- 错题本 ---------- */
function renderWrong() {
  const visible = wrongBook.filter((x) => !isHiddenWord(x.word));
  setCounter($('wrongCount'), `${visible.length} 词`);
  const box = $('wrongList');
  if (!visible.length) { box.innerHTML = '<div class="empty-state"><b>错题本是空的</b>练习中答错的词会自动收进来，答对后自动移出。</div>'; return; }
  box.innerHTML = visible.slice(0, 30).map((x) => `
    <div class="wrong-item" data-wrong="${esc(x.word)}">
      <div class="wi-main"><div class="wi-word">${esc(x.word)} <span class="tag">错 ${Number(x.count) || 1} 次</span></div><div class="wi-mn">${esc((x.meanings || []).join('；'))}</div></div>
      <div class="wi-ops"><button class="btn tiny" type="button" data-retry="${esc(x.word)}">重练</button><button class="btn tiny ghost" type="button" data-remove-wrong="${esc(x.word)}">移除</button></div>
    </div>`).join('');
}

/* ---------- 图表 ---------- */
function lastDateKeys(n) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) out.push(dateKey(addDays(startOfDay(), -i)));
  return out;
}

function renderHeatmap() {
  const today = startOfDay();
  const base = addDays(today, -90);
  const start = addDays(base, -((base.getDay() + 6) % 7));
  const cells = [];
  for (let d = start; d <= today; d = addDays(d, 1)) {
    const k = dateKey(d), n = (daily[k] && daily[k].reviews) || 0;
    const lv = n === 0 ? 0 : n < 4 ? 1 : n < 10 ? 2 : n < 20 ? 3 : n < 30 ? 4 : 5;
    cells.push(`<div class="heat-cell" data-l="${lv}" title="${k} · ${Number(n) || 0} 次复习"></div>`);
  }
  while (cells.length % 7) cells.push('<div class="heat-cell blank" data-l="0"></div>');
  $('heatmap').innerHTML = cells.join('');
}

const svgFrame = (W, H, inner) => `<svg viewBox="0 0 ${W} ${H}" class="chart-svg" preserveAspectRatio="xMidYMid meet" role="img">${inner}</svg>`;

function buildPolyline(vals, x, y, color, radiusFn, titleFn) {
  let path = '', started = false, dots = '';
  vals.forEach((v, i) => {
    if (v == null) { started = false; return; }
    const cx = x(i).toFixed(1), cy = y(v).toFixed(1);
    path += `${started ? 'L' : 'M'}${cx},${cy} `;
    started = true;
    dots += `<circle cx="${cx}" cy="${cy}" r="${radiusFn(i)}" style="fill:${color}"><title>${titleFn(v, i)}</title></circle>`;
  });
  return `<path d="${path.trim()}" fill="none" style="stroke:${color}" stroke-width="1.8" stroke-linejoin="round"/>${dots}`;
}

function renderCurve() {
  const keys = lastDateKeys(14);
  const answers = keys.map((k) => (daily[k] || {}).answers || 0);
  const acc = keys.map((k) => { const d = daily[k]; return d && d.answers ? percent(d.correct, d.answers) : null; });
  if (!answers.some((v) => v > 0)) { $('curveChart').innerHTML = '<div class="chart-empty">还没有答题记录，练习几题后这里会出现曲线。</div>'; return; }
  const W = 340, H = 120, L = 26, R = 8, T = 10, B = 20, n = keys.length, maxA = Math.max(4, ...answers), plotW = W - L - R, plotH = H - T - B;
  const x = (i) => L + (n <= 1 ? 0 : (i / (n - 1)) * plotW);
  const yA = (v) => T + (1 - v / maxA) * plotH;
  const yP = (v) => T + (1 - v / 100) * plotH;
  const bw = Math.max(5, plotW / n * 0.5);
  const bars = answers.map((v, i) => v ? `<rect x="${(x(i) - bw / 2).toFixed(1)}" y="${yA(v).toFixed(1)}" width="${bw.toFixed(1)}" height="${(plotH - (yA(v) - T)).toFixed(1)}" rx="2.5" style="fill:var(--brand-soft)"></rect>` : '').join('');
  const labels = [0, 6, 13].map((i) => `<text x="${x(i).toFixed(1)}" y="${H - 5}" font-size="9" style="fill:var(--muted)" text-anchor="${i === 0 ? 'start' : i === 13 ? 'end' : 'middle'}">${keys[i].slice(5).replace('-', '/')}</text>`).join('');
  $('curveChart').innerHTML = svgFrame(W, H, `
    <line x1="${L}" y1="${T}" x2="${L}" y2="${H - B}" style="stroke:var(--line)" stroke-width="1"/>
    <line x1="${L}" y1="${yP(50)}" x2="${W - R}" y2="${yP(50)}" style="stroke:var(--line)" stroke-width="1" stroke-dasharray="3 3"/>
    <text x="2" y="${yP(50) + 3}" font-size="9" style="fill:var(--muted)">50%</text>
    <text x="2" y="${T + 8}" font-size="9" style="fill:var(--muted)">${maxA}</text>
    ${bars}${buildPolyline(acc, x, yP, 'var(--brand)', () => 2.6, (v, i) => `${keys[i]} 正确率 ${v}%`)}${labels}`);
}

function renderWrongTrend() {
  const keys = lastDateKeys(14);
  let prev = null;
  const vals = keys.map((k) => { const d = daily[k]; if (d && Number.isFinite(d.wrongTotal)) { prev = d.wrongTotal; return d.wrongTotal; } return prev; });
  const known = vals.filter((v) => v != null);
  if (!known.length) { $('wrongChart').innerHTML = '<div class="chart-empty">还没有错题记录。</div>'; return; }
  if (known.length < 2) { $('wrongChart').innerHTML = `<div class="chart-empty">当前 ${known[known.length - 1]} 个错题</div>`; return; }
  const W = 340, H = 120, L = 26, R = 10, T = 26, B = 20, n = keys.length, max = Math.max(2, ...known);
  const x = (i) => L + (n <= 1 ? 0 : (i / (n - 1)) * (W - L - R));
  const y = (v) => T + (1 - v / max) * (H - T - B);
  $('wrongChart').innerHTML = svgFrame(W, H, `
    <line x1="${L}" y1="${T}" x2="${L}" y2="${H - B}" style="stroke:var(--line)"/>
    ${buildPolyline(vals, x, y, 'var(--rose)', (i) => (i === n - 1 ? 3.4 : 2.3), (v, i) => `${keys[i]} · ${v} 个错题`)}
    <text x="${W - R}" y="${T - 10}" font-size="9" style="fill:var(--muted)" text-anchor="end">当前 ${known[known.length - 1]} 个</text>
    <text x="${L}" y="${H - 5}" font-size="9" style="fill:var(--muted)">${keys[0].slice(5).replace('-', '/')}</text>
    <text x="${W - R}" y="${H - 5}" font-size="9" style="fill:var(--muted)" text-anchor="end">今天</text>`);
}

function renderMastery() {
  const words = library(), buckets = [0, 0, 0, 0, 0, 0];
  words.forEach((w) => {
    const r = srsMap[w.lower];
    if (!r) buckets[0]++; else buckets[Math.max(1, Math.min(5, masteryLevel(r) + 1))]++;
  });
  const labels = ['未学', '重学', '初级', '熟悉', '掌握', '长期'], total = words.length || 1;
  $('masteryChart').innerHTML = labels.map((label, i) => `<div class="bar-row"><span>${label}</span><div class="bar-track"><div class="bar-fill" style="transform:scaleX(${(buckets[i] / total).toFixed(4)}); opacity:${i === 0 ? .35 : 1}"></div></div><span class="cnt">${buckets[i]}</span></div>`).join('');
}

function renderStats() {
  renderHeatmap(); renderMastery(); renderCurve(); renderWrongTrend();
  const total = Object.values(daily).reduce((n, d) => n + ((d && Number(d.reviews)) || 0), 0);
  setCounter($('totalReviewed'), `累计 ${total} 次复习 · 拼写差一点 ${Number(stats.spellErrors) || 0} 次`);
  const next = Object.values(srsMap).filter((r) => r && Number(r.due) > Date.now() && !isHiddenWord(r.word)).sort((a, b) => a.due - b.due)[0];
  $('nextDuePreview').textContent = next ? `下次复习：${dueText(next.due)}` : '还没有复习计划';
  $('endpointInput').value = settings.endpoint || '';
  $('reportToggle').checked = !!settings.report;
  $('reportState').textContent = settings.report && settings.endpoint ? '已开启' : '已关闭';
}

/* ---------- 本地备份 / 恢复 ---------- */
const BACKUP_SCHEMA = 1;
const FIRST_BACKUP_HINT_KEY = 'wd-backup-export-hint-v1';
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

async function buildProgressPayload() {
  // Export this page's snapshot, including refused SRS writes, not another tab's state.
  const srsRecords = Object.values(srsMap);
  return {
    app: 'word-desk', kind: 'backup', schemaVersion: BACKUP_SCHEMA, appVersion: CONFIG.version, exportedAt: new Date().toISOString(),
    data: {
      userWords: userWords.map((w) => ({
        word: w.word, meanings: w.meanings, pos: w.pos, prefixes: w.prefixes, suffixes: w.suffixes,
        phonetic: w.phonetic, freqRank: w.freqRank, origin: w.origin, source: w.source, examples: w.examples,
        examTags: w.examTags, lemma: w.lemma, exchange: w.exchange, confidence: w.confidence, affixConfidence: w.affixConfidence,
        createdAt: w.createdAt, updatedAt: w.updatedAt
      })),
      srs: srsRecords, wrongBook, blocked: blockedOrder.slice(), settings: Object.assign({}, settings), daily, stats, pasteList,
      pendingKV: JSON.parse(JSON.stringify(pendingKV)),
      sceneLibrary: window.WordDeskScenes && window.WordDeskScenes.exportDraft ? window.WordDeskScenes.exportDraft() : null
    },
    summary: { userWords: userWords.length, srsRecords: srsRecords.length, wrongWords: wrongBook.length, blocked: blockedOrder.length, dailyDays: Object.keys(daily).length }
  };
}

async function exportProgress() {
  try {
    const payload = await buildProgressPayload();
    downloadFile(`word-desk-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(payload, null, 2), 'application/json');
    const s = payload.summary;
    toast(`已导出本地备份：自建词 ${s.userWords} 条 · 复习记录 ${s.srsRecords} 条 · 屏蔽 ${s.blocked} 条。文件请自行保存。`);
    let firstHint = false;
    try { firstHint = localStorage.getItem(FIRST_BACKUP_HINT_KEY) !== '1'; } catch (e) {}
    if (firstHint) {
      try { localStorage.setItem(FIRST_BACKUP_HINT_KEY, '1'); } catch (e) {}
      setTimeout(() => toast('这份文件是唯一的进度副本，请自己保存'), 900);
    }
    track('backup_export', { userWords: s.userWords, srs: s.srsRecords });
  } catch (e) { toast('导出失败：' + (e && e.message ? e.message : e)); }
}

function sanitizeBackupSettings(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const merged = Object.assign({}, settings);
  ['direction', 'answerType', 'count', 'dailyNew', 'listenRate', 'shuffle', 'haptic', 'includeSpell', 'showExamples', 'report', 'endpoint', 'libMode'].forEach((k) => {
    if (Object.prototype.hasOwnProperty.call(src, k)) merged[k] = src[k];
  });
  if (!['en2zh', 'zh2en', 'listen'].includes(merged.direction)) merged.direction = 'en2zh';
  if (merged.direction === 'listen' && !FEATURES.listenDictation) merged.direction = 'en2zh';
  if (!['choice', 'input'].includes(merged.answerType)) merged.answerType = 'choice';
  merged.count = ['10', '20', 'all'].includes(String(merged.count)) ? String(merged.count) : '10';
  merged.dailyNew = Math.min(DAILY_NEW_MAX, Math.max(0, Number(merged.dailyNew) || 0));
  merged.listenRate = Number(merged.listenRate) === 0.8 ? 0.8 : 1;
  merged.shuffle = merged.shuffle !== false;
  merged.haptic = merged.haptic !== false;
  merged.includeSpell = merged.includeSpell !== false;
  merged.showExamples = !!merged.showExamples;
  if (merged.direction === 'listen' && !merged.includeSpell) merged.direction = 'en2zh';
  merged.report = !!merged.report;
  if (typeof merged.endpoint === 'string' && merged.endpoint) {
    try {
      const u = new URL(merged.endpoint, location.href);
      merged.endpoint = (u.origin !== location.origin && u.protocol !== 'https:') ? '' : u.href;
    } catch (e) { merged.endpoint = ''; }
  } else merged.endpoint = '';
  merged.libMode = ['all', 'builtin', 'user'].includes(merged.libMode) ? merged.libMode : 'all';
  return merged;
}

function normalizeSrsRecord(raw) {
  if (!isPlainObject(raw)) return null;
  const key = normalizeEnglish(raw.word);
  if (!key) return null;
  const base = FSRS.empty(key);
  const rec = Object.assign({}, base, raw, { word: key });
  rec.history = Array.isArray(raw.history) ? raw.history.filter(isPlainObject).map((h) => ({
    t: Number(h.t) >= 0 ? Number(h.t) : 0,
    rating: [1, 2, 3, 4].includes(Number(h.rating)) ? Number(h.rating) : 3,
    ms: Number(h.ms) >= 0 ? Math.floor(Number(h.ms)) : null,
    correct: !!h.correct
  })).slice(-12) : [];
  ['stability', 'difficulty', 'due', 'interval', 'reps', 'lapses', 'lastReview', 'firstReview', 'step'].forEach((k) => {
    const n = Number(rec[k]);
    rec[k] = Number.isFinite(n) && n >= 0 ? n : base[k];
  });
  ['reps', 'lapses', 'step'].forEach((k) => { rec[k] = Math.floor(rec[k]); });
  rec.step = Math.min(1, rec.step);
  rec.difficulty = Math.min(10, rec.difficulty);
  rec.stability = Math.min(365, rec.stability);
  rec.interval = Math.min(365, rec.interval);
  if (!['new', 'learning', 'relearning', 'review'].includes(rec.state)) rec.state = base.state;
  return rec;
}

function normalizeWrongEntry(raw) {
  if (!isPlainObject(raw)) return null;
  const w = makeWord(raw, 'user');
  if (!w) return null;
  const created = Number(raw.createdAt) > 0 ? Number(raw.createdAt) : Date.now();
  return {
    word: w.word, meanings: w.meanings, pos: w.pos, prefixes: w.prefixes, suffixes: w.suffixes,
    count: Math.max(1, Math.min(999999, Number(raw.count) || 1)),
    createdAt: created, lastAt: Number(raw.lastAt) > 0 ? Number(raw.lastAt) : created
  };
}

function normalizeDaily(raw) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  Object.entries(raw).forEach(([day, record]) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !isPlainObject(record)) return;
    const values = {};
    ['answers', 'correct', 'reviews', 'newWords', 'wrongAdded', 'wrongTotal', 'drills', 'spellErrors'].forEach((k) => {
      const n = Number(record[k]);
      if (Number.isSafeInteger(n) && n >= 0) values[k] = n;
    });
    out[day] = values;
  });
  return out;
}

function parseBackup(raw) {
  if (!isPlainObject(raw)) throw new Error('文件内容不是有效的 JSON 对象');
  if (raw.app !== 'word-desk') throw new Error('这不是单词练习台的备份文件（缺少 app: "word-desk" 标记）');
  const schema = raw.schemaVersion == null ? 0 : Number(raw.schemaVersion);
  if (!Number.isFinite(schema) || schema < 0) throw new Error('备份的 schemaVersion 字段无效');
  if (schema > BACKUP_SCHEMA) throw new Error(`备份版本 ${schema} 比当前应用（${BACKUP_SCHEMA}）新，请先更新应用再恢复`);
  const d = isPlainObject(raw.data) ? raw.data : raw;
  return {
    schema,
    appVersion: String(raw.appVersion || ''),
    exportedAt: String(raw.exportedAt || ''),
    userWords: (Array.isArray(d.userWords) ? d.userWords : []).map((w) => makeWord(w, 'user')).filter(Boolean),
    srs: (Array.isArray(d.srs) ? d.srs : []).map(normalizeSrsRecord).filter(Boolean),
    wrongBook: (Array.isArray(d.wrongBook) ? d.wrongBook : []).map(normalizeWrongEntry).filter(Boolean),
    blocked: (Array.isArray(d.blocked) ? d.blocked : []).map((w) => normalizeEnglish(typeof w === 'string' ? w : (w && w.word))).filter(Boolean),
    settings: sanitizeBackupSettings(d.settings),
    daily: normalizeDaily(d.daily),
    stats: isPlainObject(d.stats) ? d.stats : {},
    pasteList: isPlainObject(d.pasteList) && Array.isArray(d.pasteList.words) && d.pasteList.words.length
      ? { words: d.pasteList.words.map((x) => normalizeEnglish(x)).filter(Boolean), createdAt: Number(d.pasteList.createdAt) || Date.now() }
      : null,
    pendingKV: normalizePendingKV(d.pendingKV),
    sceneLibrary: isPlainObject(d.sceneLibrary) ? JSON.parse(JSON.stringify(d.sceneLibrary)) : null
  };
}

// 导出页没落盘的键值草稿，按键原样带回；__ 开头是存储层的内部键，不收。
function normalizePendingKV(raw) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  Object.keys(raw).forEach((key) => { if (key && key.indexOf('__') !== 0) out[key] = raw[key]; });
  return JSON.parse(JSON.stringify(out));
}

// 没有整键可比的时间，就按条目合：本机较新的保留，备份补上缺的或更新的。
// 返回 null 表示本机这份不用动。
function mergeLocalDraft(key, local, incoming) {
  // 语音探测结果只跟导出那台设备有关，本机没有也不补。
  if (key === 'audioProbe') return null;
  if (local == null) return incoming;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if (key === 'markLog') {
    const out = Object.assign({}, local);
    Object.keys(incoming || {}).forEach((k) => {
      const mine = local[k] ? Date.parse(local[k].lastAt) || 0 : 0;
      const theirs = incoming[k] ? Date.parse(incoming[k].lastAt) || 0 : 0;
      if (!out[k] || theirs > mine) out[k] = incoming[k];
    });
    return same(out, local) ? null : out;
  }
  if (key === 'markReportAt') {
    const out = Object.assign({}, local);
    Object.keys(incoming || {}).forEach((k) => { if (Number(incoming[k]) > Number(out[k] || 0)) out[k] = incoming[k]; });
    return same(out, local) ? null : out;
  }
  if (key === 'sceneReview.v1') {
    // 版本不同就不合：合并会把两种格式的条目混进同一个壳里，读不回来。
    if (Number(local.version) !== Number(incoming && incoming.version)) return null;
    const mine = Array.isArray(local.items) ? local.items : [];
    const theirs = Array.isArray(incoming && incoming.items) ? incoming.items : [];
    if (!theirs.length) return null;
    const map = new Map();
    mine.concat(theirs).forEach((it) => {
      const k = String((it && it.word) || '').toLowerCase();
      if (!k) return;
      const prev = map.get(k);
      if (!prev || (Number(it.at) || 0) >= (Number(prev.at) || 0)) map.set(k, it);
    });
    const items = Array.from(map.values()).sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
    if (same(items, mine)) return null;
    return Object.assign({}, local, { updatedAt: Date.now(), items });
  }
  return incoming;
}

let pendingBackup = null;

function backupPreviewHTML(b) {
  const when = b.exportedAt ? b.exportedAt.replace('T', ' ').slice(0, 16) : '未知时间';
  const extra = [];
  const scenes = b.sceneLibrary && Array.isArray(b.sceneLibrary.scenes) ? b.sceneLibrary.scenes.length : 0;
  const drafts = Object.keys(b.pendingKV).length;
  if (scenes) extra.push(`场景草稿 <b>${scenes}</b> 条`);
  if (drafts) extra.push(`未落盘改动 <b>${drafts}</b> 项`);
  return `<p>备份导出时间：<b>${esc(when)}</b>${b.appVersion ? ` · 应用版本 ${esc(b.appVersion)}` : ''}</p>`
    + `<p>将合并恢复：<b>${b.userWords.length}</b> 个自建词条 · <b>${b.srs.length}</b> 条复习记录 · <b>${b.wrongBook.length}</b> 个错题 · <b>${b.blocked.length}</b> 个屏蔽词${extra.length ? '；另带回' + extra.join('、') : ''}。</p>`
    + '<p>同词取较新的记录，不删除本机更新的数据；场景库同理，本机更新的或本页没保存的场景不会被替换。恢复完成后页面会自动重载。</p>';
}

async function handleBackupFile(file) {
  if (!file) return;
  const msg = $('backupMsg');
  if (msg) { msg.className = 'import-errors'; msg.textContent = ''; }
  try {
    if (file.size > 20 * 1024 * 1024) throw new Error('文件超过 20 MB，可能不是备份文件');
    let raw;
    try { raw = JSON.parse(await file.text()); } catch (e) { throw new Error('JSON 解析失败：文件可能已损坏或被截断'); }
    pendingBackup = parseBackup(raw);
    $('backupPreview').innerHTML = backupPreviewHTML(pendingBackup);
    $('backupModal').hidden = false;
  } catch (e) {
    pendingBackup = null;
    const text = '恢复失败：' + (e && e.message ? e.message : e) + '。现有数据没有改动。';
    if (msg) msg.textContent = text;
    toast(text);
    track('backup_import_fail', { reason: String(e && e.message || e).slice(0, 120) });
  } finally {
    if ($('backupInput')) $('backupInput').value = '';
  }
}

function snapshotLocalState() {
  return {
    settings: Object.assign({}, settings), blockedOrder: blockedOrder.slice(), userWords: userWords.slice(),
    srsMap: Object.assign(Object.create(null), srsMap), wrongBook: wrongBook.slice(),
    daily: JSON.parse(JSON.stringify(daily)), stats: Object.assign({}, stats),
    pasteList: pasteList ? { words: pasteList.words.slice(), createdAt: pasteList.createdAt } : null,
    markLog: JSON.parse(JSON.stringify(markLog)), markReportAt: Object.assign({}, markReportAt)
  };
}
function restoreLocalState(snap) {
  Object.keys(settings).forEach((k) => delete settings[k]); Object.assign(settings, snap.settings);
  blockedOrder = snap.blockedOrder; blockedWords = new Set(blockedOrder);
  userWords = snap.userWords; srsMap = snap.srsMap; wrongBook = snap.wrongBook;
  Object.keys(daily).forEach((k) => delete daily[k]); Object.assign(daily, snap.daily);
  Object.keys(stats).forEach((k) => delete stats[k]); Object.assign(stats, snap.stats);
  pasteList = snap.pasteList;
  markLog = snap.markLog; markReportAt = snap.markReportAt;
}
async function rollbackBackupWrites(ops) {
  for (const op of ops.slice().reverse()) {
    try {
      if (op.store === 'kv') {
        if (op.prev == null) await DB.del('kv', op.key); else await DB.put('kv', { key: op.key, value: op.prev });
      } else {
        for (const rec of (op.revert || []).slice().reverse()) {
          if (rec.prev) await DB.put(op.store, rec.prev); else await DB.del(op.store, rec.key);
        }
      }
    } catch (e) {}
  }
}

async function applyBackup(b) {
  if (!await flushKV()) throw writerConflict();
  clearTimeout(kvTimer);
  const snap = snapshotLocalState(), revert = [];
  let sceneNote = '';
  try {
    const blockedSet = new Set(blockedOrder), nextBlocked = blockedOrder.slice();
    (Array.isArray(b.blocked) ? b.blocked : []).forEach((k) => { if (!blockedSet.has(k)) { blockedSet.add(k); nextBlocked.push(k); } });
    await DB.put('kv', { key: 'blocked', value: nextBlocked });
    revert.push({ store: 'kv', key: 'blocked', prev: snap.blockedOrder });
    blockedOrder = nextBlocked; blockedWords = blockedSet;

    const userOps = [];
    (b.userWords || []).forEach((w) => {
      if (!w || !w.lower) return;
      const idx = userWords.findIndex((x) => x.lower === w.lower);
      if (idx >= 0 && (Number(userWords[idx].updatedAt) || 0) >= (Number(w.updatedAt) || 0)) return;
      const prev = idx >= 0 ? userWords[idx] : null;
      if (idx >= 0) userWords[idx] = w; else userWords.push(w);
      userOps.push({ w, prev, key: w.lower });
    });
    for (const op of userOps) { await DB.put('userWords', op.w); revert.push({ store: 'userWords', revert: [{ prev: op.prev, key: op.key }] }); }

    const srsOps = [];
    (b.srs || []).forEach((r) => {
      if (!r || !r.word) return;
      const existing = srsMap[r.word];
      if (existing && (Number(existing.lastReview) || 0) >= (Number(r.lastReview) || 0)) return;
      srsMap[r.word] = r;
      srsOps.push({ w: r, prev: existing || null, key: r.word });
    });
    for (const op of srsOps) { await DB.put('srs', op.w); revert.push({ store: 'srs', revert: [{ prev: op.prev, key: op.key }] }); }

    (b.wrongBook || []).forEach((x) => {
      const key = normalizeEnglish(x.word), idx = wrongBook.findIndex((y) => normalizeEnglish(y.word) === key);
      if (idx >= 0) {
        const prev = wrongBook[idx];
        const base = (Number(x.lastAt) || 0) > (Number(prev.lastAt) || 0) ? Object.assign({}, prev, x) : Object.assign({}, x, prev);
        base.count = Math.max(Number(prev.count) || 1, Number(x.count) || 1);
        base.lastAt = Math.max(Number(prev.lastAt) || 0, Number(x.lastAt) || 0);
        wrongBook[idx] = base;
      } else wrongBook.unshift(x);
    });
    await DB.put('kv', { key: 'wrong', value: wrongBook.slice() }); revert.push({ store: 'kv', key: 'wrong', prev: snap.wrongBook });

    b.daily = normalizeDaily(b.daily);
    Object.keys(b.daily).forEach((day) => {
      const inc = b.daily[day];
      if (!isPlainObject(inc)) return;
      if (!isPlainObject(daily[day])) { daily[day] = Object.assign({}, inc); return; }
      Object.keys(inc).forEach((k) => { if (typeof inc[k] === 'number') daily[day][k] = Math.max(Number(daily[day][k]) || 0, inc[k]); });
    });
    Object.keys(isPlainObject(b.stats) ? b.stats : {}).forEach((k) => {
      const n = Number(b.stats[k]);
      if (Number.isSafeInteger(n) && n >= 0) stats[k] = Math.max(Number(stats[k]) || 0, n);
    });
    await DB.put('kv', { key: 'daily', value: daily }); revert.push({ store: 'kv', key: 'daily', prev: snap.daily });
    await DB.put('kv', { key: 'stats', value: stats }); revert.push({ store: 'kv', key: 'stats', prev: snap.stats });
    if (b.pasteList) {
      pasteList = b.pasteList;
      await DB.put('kv', { key: 'pasteList', value: pasteList }); revert.push({ store: 'kv', key: 'pasteList', prev: snap.pasteList });
    }
    await DB.put('kv', { key: 'settings', value: b.settings }); revert.push({ store: 'kv', key: 'settings', prev: snap.settings });
    Object.assign(settings, b.settings);

    // 导出页没落盘的内容。错题、设置、统计、屏蔽词、粘贴列表在上面已按各自的合并规则恢复，
    // 不整份覆盖；其余键原样写回。
    const kvRows = {};
    (await DB.allStrict('kv')).forEach((row) => { if (row && typeof row.key === 'string') kvRows[row.key] = row.value; });
    const drafts = Object.assign({}, b.pendingKV);
    ['blocked', 'wrong', 'settings', 'stats', 'daily', 'pasteList'].forEach((key) => { delete drafts[key]; });
    const scenes = window.WordDeskScenes, sceneKey = 'sceneLibrary.v1';
    const sceneAPI = scenes && ['flush', 'hasUnsaved', 'reloadStore'].every((name) => typeof scenes[name] === 'function') ? scenes : null;
    const sceneLib = sceneAPI ? (b.sceneLibrary || drafts[sceneKey] || null) : null;
    delete drafts[sceneKey];
    if (sceneLib) {
      // 本机库的时间戳和「本页还有没保存的场景」都要在 flush 之前取：flush 会把草稿落盘并清掉 dirty。
      const local = kvRows[sceneKey], exportedAt = Date.parse(b.exportedAt) || 0;
      const localNewer = !!local && exportedAt > 0 && (Number(local.updatedAt) || 0) > exportedAt;
      const hadUnsaved = sceneAPI.hasUnsaved();
      try { await sceneAPI.flush(); } catch (e) {}
      if (localNewer || hadUnsaved) sceneNote = '场景库没恢复：本机有更新或没保存的场景，本页的保持不变';
      else drafts[sceneKey] = sceneLib;
    }
    // 这四个键跟本机绑得更紧：audioProbe 只跟导出那台设备有关，整键不导入；
    // 其余三键按条目时间戳合并，本机较新的保留，备份补上缺的或更新的。
    const keepLocal = new Set(['markLog', 'markReportAt', 'sceneReview.v1', 'audioProbe']);
    for (const key of Object.keys(drafts)) {
      if (keepLocal.has(key)) {
        const merged = mergeLocalDraft(key, kvRows[key], drafts[key]);
        if (merged === null) continue;
        drafts[key] = merged;
      }
      await DB.put('kv', { key, value: drafts[key] });
      revert.push({ store: 'kv', key, prev: kvRows[key] === undefined ? null : kvRows[key] });
      if (key === 'markLog') markLog = drafts[key];
      else if (key === 'markReportAt') markReportAt = drafts[key];
    }
    if (sceneLib && drafts[sceneKey]) {
      // 场景模块读不回这份库就撤回：磁盘上不留一份读不出的库，内存里也还是原来那份。
      let info = null;
      try { info = await sceneAPI.reloadStore(true); } catch (e) {}
      if (!info || info.state !== 'ok') {
        const prev = kvRows[sceneKey];
        if (prev === undefined) await DB.del('kv', sceneKey); else await DB.put('kv', { key: sceneKey, value: prev });
        try { await sceneAPI.reloadStore(true); } catch (e) {}
        sceneNote = '场景库没恢复：备份里的场景库读不出来，本机的保持不变';
      }
    }
  } catch (e) {
    restoreLocalState(snap);
    await rollbackBackupWrites(revert);
    throw e;
  }
  track('backup_import_ok', { userWords: (b.userWords || []).length, srs: (b.srs || []).length });
  toast('恢复完成，页面即将重载' + (sceneNote ? '。' + sceneNote : ''));
  setTimeout(() => location.reload(), 300);
}

/* ---------- 简化版 FSRS 调度 ---------- */
const FSRS = (() => {
  const RETENTION = 0.9;
  const MAX_IVL = 365;
  const DECAY = -0.5;
  const FACTOR = 19 / 81;
  const STEP_1M = 1 / 1440;
  const STEP_10M = 10 / 1440;
  const INIT_S = [0.4, 1.18, 3.17, 15.69];
  const INIT_D = 7.19;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function retrievability(elapsedDays, stability) {
    if (stability <= 0) return 0;
    return Math.pow(1 + FACTOR * Math.max(0, elapsedDays) / stability, DECAY);
  }
  const initDifficulty = (rating) => clamp(INIT_D - (rating - 3) * 0.53, 1, 10);
  const initStability = (rating) => Math.max(0.2, INIT_S[rating - 1] || 3);
  const nextDifficulty = (d, rating) => clamp(0.95 * (d + (3 - rating) * 0.5) + 0.05 * INIT_D, 1, 10);
  function nextStabilityOk(d, s, r, rating) {
    const inc = Math.exp(1.54575) * (11 - d) * Math.pow(Math.max(0.2, s), -0.1192)
      * (Math.exp((1 - Math.max(0, Math.min(1, r))) * 1.01925) - 1) * (rating === 2 ? 0.8 : 1) * (rating === 4 ? 1.3 : 1);
    return clamp(s * (1 + inc), 0.2, MAX_IVL);
  }
  const nextStabilityFail = (d, s, r) => clamp(Math.pow(d, -0.3) * (Math.pow(Math.max(0.2, s) + 1, 0.5) - 1) * Math.exp(0.5 * (1 - Math.max(0, Math.min(1, r)))), 0.2, MAX_IVL);
  const intervalFromStability = (s) => clamp(Math.round(s * (Math.log(RETENTION) / Math.log(0.9))), 1, MAX_IVL);

  function empty(word) {
    return { word, stability: 0, difficulty: 0, state: 'new', step: 0, due: Date.now(), interval: 0, reps: 0, lapses: 0, lastReview: 0, firstReview: 0, history: [] };
  }

  function schedule(rec, rating, now) {
    const r = Object.assign({}, rec);
    const wasNew = r.state === 'new' || r.reps === 0;
    const elapsed = r.lastReview ? Math.max(0, (now - r.lastReview) / 86400000) : 0;
    const R = r.stability > 0 ? retrievability(elapsed, r.stability) : 0;
    r.reps = (r.reps || 0) + 1;
    r.lastReview = now;
    if (!r.firstReview) r.firstReview = now;
    if (rating === 1) {
      r.lapses = (r.lapses || 0) + 1;
      r.difficulty = wasNew ? initDifficulty(1) : nextDifficulty(r.difficulty, 1);
      r.stability = wasNew ? initStability(1) : nextStabilityFail(r.difficulty, r.stability, R);
      r.state = wasNew ? 'learning' : 'relearning';
      r.step = 0; r.interval = STEP_1M;
    } else if (wasNew) {
      r.difficulty = initDifficulty(rating);
      r.stability = initStability(rating);
      if (rating === 4) { r.state = 'review'; r.step = 0; r.interval = intervalFromStability(r.stability); }
      else { r.state = 'learning'; r.step = rating === 2 ? 0 : 1; r.interval = rating === 2 ? STEP_1M : STEP_10M; }
    } else if (r.state === 'learning' || r.state === 'relearning') {
      r.difficulty = nextDifficulty(r.difficulty, rating);
      r.stability = nextStabilityOk(r.difficulty, r.stability, R, rating);
      if (rating === 2) { r.step = 0; r.interval = STEP_1M; }
      else if (rating === 3 && r.step === 0) { r.step = 1; r.interval = STEP_10M; }
      else { r.state = 'review'; r.step = 0; r.interval = Math.max(1, intervalFromStability(r.stability)); }
    } else {
      r.difficulty = nextDifficulty(r.difficulty, rating);
      r.stability = nextStabilityOk(r.difficulty, r.stability, R, rating);
      r.interval = Math.max(1, intervalFromStability(r.stability));
      r.state = 'review';
    }
    r.due = now + r.interval * 86400000;
    r.history = (r.history || []).concat({ t: now, rating, ms: null }).slice(-12);
    return r;
  }

  return { empty, schedule, retrievability };
})();

/* ---------- 每日统计 / 埋点 ---------- */
async function pruneStoredEvents() {
  try {
    const rows = (await DB.all('events')) || [];
    if (rows.length <= CONFIG.maxEvents) return;
    rows.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    for (const e of rows.slice(0, rows.length - CONFIG.maxEvents)) { if (e && e.id) await DB.del('events', e.id); }
  } catch (e) {}
}

function todayRec() {
  const k = dateKey();
  if (!daily[k]) daily[k] = { answers: 0, correct: 0, reviews: 0, newWords: 0, wrongAdded: 0, wrongTotal: wrongBook.length, drills: 0 };
  return daily[k];
}

function track(name, props) {
  const ev = { id: uid(), name, ts: Date.now(), date: dateKey(), props: props || {} };
  events.push(ev);
  if (events.length > CONFIG.maxEvents) events = events.slice(-CONFIG.maxEvents);
  DB.put('events', ev).catch(() => null);
}

async function flushAnalytics() {
  if (!settings.report || !settings.endpoint) { toast('先在设置里填写上报端点并开启'); return; }
  const batch = events.filter((e) => !e.sentAt).slice(0, 500);
  if (!batch.length) { toast('没有待上报事件'); return; }
  try {
    const res = await fetch(settings.endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app: 'word-translation-practice', version: CONFIG.version, events: batch })
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    for (const e of batch) {
      e.sentAt = Date.now();
      try { await DB.put('events', e); } catch (err) { toastSaveFail(); break; }
    }
    toast(`已上报 ${batch.length} 条事件`);
  } catch (e) { toast('上报失败，事件仍保留在本机'); }
}

/* ---------- 复习队列 ---------- */
function countTodayNew() {
  const lib = library(), libIndex = lib.index || (lib.index = new Map(lib.map((w) => [w.lower, w])));
  return Object.values(srsMap).filter((r) => r && r.firstReview && !r.fromDrill && libIndex.has(r.word) && dateKey(new Date(r.firstReview)) === dateKey()).length;
}

function buildQueue(source, count, doShuffle, drillRoot, reviewWords) {
  let words = [];
  if (source === 'review') {
    const now = Date.now(), lib = library(), libIndex = lib.index || (lib.index = new Map(lib.map((w) => [w.lower, w])));
    const due = Object.values(srsMap).filter((r) => r && r.due <= now && libIndex.has(r.word)).sort((a, b) => a.due - b.due).slice(0, DAILY_REVIEW_CAP);
    const remainingNew = Math.max(0, settings.dailyNew - countTodayNew());
    const newPool = lib.filter((w) => !srsMap[w.lower]);
    const newTake = Math.min(remainingNew, due.length ? Math.max(3, Math.ceil(due.length / 3)) : remainingNew, newPool.length);
    words = due.map((r) => libIndex.get(r.word)).concat((doShuffle ? shuffle(newPool) : newPool).slice(0, newTake));
  } else if (source === 'filter') words = filteredWords();
  else if (source === 'library') words = library();
  else if (source === 'list') words = (pasteList && Array.isArray(pasteList.words) ? pasteList.words : []).map((l) => findWord(l)).filter(Boolean);
  else if (source === 'drill') {
    const r = rootData && rootData.roots ? rootData.roots[drillRoot] : null;
    words = (r ? r.family : []).map((l) => findWord(l)).filter(Boolean);
  } else if (source === 'sceneReview') words = Array.isArray(reviewWords) ? reviewWords.filter(Boolean) : [];
  else words = wrongBook.filter((x) => !isHiddenWord(x.word)).map((x) => findWord(x.word.toLowerCase()) || makeWord(x, 'user')).filter(Boolean);

  if (doShuffle && source !== 'review' && source !== 'sceneReview') words = shuffle(words);
  if (source === 'drill') return words.slice(0, ROOT_DRILL_MAX);
  return words.slice(0, count === 'all' ? words.length : Math.min(words.length, Number(count) || 10));
}

/* ---------- 训练卡片与阶段 ---------- */
const STEP_LABELS = { breakdown: '拆解', clue: '线索', guess: '猜义', reveal: '验证', recall: '拼写', listen: '听音' };
const DIR_LABELS = { en2zh: '英译中', zh2en: '中译英', listen: '听音拼写' };
const directionLabel = (dir) => DIR_LABELS[dir] || '英译中';

function makeCard(w) {
  let dir = settings.direction, audioGated = false;
  if (dir === 'listen' && settings.includeSpell === false) dir = 'en2zh';
  if (dir === 'listen' && !hasPlayableAudio(w)) { dir = 'en2zh'; audioGated = true; }
  const conf = wordConfidence(w);
  let steps = dir === 'listen'
    ? ['listen', 'reveal']
    : dir === 'en2zh'
      ? ((w.prefixes.length || w.suffixes.length) && conf >= AFFIX_MIN_CONF ? ['breakdown', 'guess', 'reveal', 'recall'] : ['guess', 'reveal', 'recall'])
      : ['clue', 'guess', 'reveal', 'recall'];
  if (settings.includeSpell === false) steps = steps.filter((s) => s !== 'recall');
  return demoteListenSteps({
    word: w, dir, audioGated, method: settings.answerType, confidence: conf, steps, step: 0,
    stageShownAt: Date.now(), guess: '', guessOk: null, guessMs: 0, choices: [], selected: -1,
    recallOk: null, result: null, record: null, audioPlayed: false, audioAutoTried: false, listenFailed: false, listenFallback: ''
  });
}

function demoteListenSteps(card) {
  if (!card || FEATURES.listenDictation) return card;
  const i = Array.isArray(card.steps) ? card.steps.indexOf('listen') : -1;
  if (i >= 0) { card.steps[i] = 'recall'; card.dir = 'en2zh'; card.listenDemoted = true; }
  return card;
}

const currentCard = () => (session && session.queue[session.index] ? session.queue[session.index] : null);
const cardStage = (card) => card.steps[card.step] || 'result';
const stepLabelFor = (card, step) => (step === 'recall' && card.dir === 'zh2en' ? '回忆' : (STEP_LABELS[step] || step));
const stepPrefix = (card, stage) => { const i = card.steps.indexOf(stage); return i >= 0 ? `第 ${i + 1} 步 · ` : ''; };
const letterPattern = (word) => word.split('').map((ch, i, a) => (i === 0 || i === a.length - 1 ? ch : '·')).join('');
const wordMetaHTML = (w) => `<div class="meta-line">${w.pos.length ? `<span class="tag pos">${esc(w.pos.join('/'))}</span>` : ''}${w.phonetic ? `<span class="tag">${esc(w.phonetic)}</span>` : ''}${Number.isFinite(w.freqRank) ? `<span class="tag">词频 #${esc(w.freqRank)}</span>` : ''}${(w.examTags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>`;
const speakToolsHTML = () => '<div class="word-tools"><button class="speak-btn" type="button" data-action="speak-word" aria-label="播放单词发音"><svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M3 6.2h2.2L8.5 3.4v9.2L5.2 9.8H3z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M10.6 5.6a3 3 0 0 1 0 4.8" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg><span>发音</span></button><button class="block-word-btn" type="button" data-action="block-word" aria-label="不再出现这个词" title="不再出现这个词">别出现</button></div>';

/* ---------- 词根数据（教学层） ---------- */
let rootData = (typeof ROOT_DATA !== 'undefined') ? ROOT_DATA : null;
const ROOT_CONF_MIN = 0.75, ROOT_DRILL_MIN = 2, ROOT_DRILL_MAX = 8;

function rootEntry(w) {
  if (!rootData || !w) return null;
  const key = w.lower || String(w.word || '').toLowerCase();
  if (rootData.overall && rootData.overall[key]) return { overall: true, note: rootData.overall[key] };
  const row = rootData.words && rootData.words[key];
  if (!row) return null;
  if (!row.segmentable || row.confidence < ROOT_CONF_MIN) return { overall: true, note: row.note || '词根切分置信度较低，按整体记忆' };
  return { row, root: rootData.roots[row.rootId] || null };
}

function rootFamily(root, selfLower) {
  return (!root || !Array.isArray(root.family)) ? [] : root.family.filter((x) => x !== selfLower && !isHiddenWord(x)).slice(0, 5);
}

function rootRowsHTML(w, entry, opts) {
  const row = entry.row;
  const rows = (row.segments || []).map((s) => {
    if (s.type === 'prefix') return `<div class="affix-row"><span class="affix-tag pre">${esc(s.text)}</span><span class="mean">前缀 · ${esc(s.gloss_zh || '含义未知')}</span></div>`;
    if (s.type === 'root') return `<div class="affix-row"><span class="affix-tag root">${esc(s.text)}</span><span class="mean">词根 · ${esc(s.gloss_zh || row.rootZh || '')}</span></div>`;
    if (s.type === 'suffix') return `<div class="affix-row"><span class="affix-tag suf">${esc(s.text)}</span><span class="mean">后缀 · ${esc(s.gloss_zh || '含义未知')}</span></div>`;
    return s.type === 'base' && s.text ? `<div class="affix-row"><span class="affix-tag base">${esc(s.text)}</span><span class="mean">词干</span></div>` : '';
  }).filter(Boolean);
  if (!rows.length) rows.push('<div class="affix-row"><span class="affix-tag base">整体记忆</span><span class="mean">暂无可用切分</span></div>');
  const fam = (opts && opts.family === false) ? [] : rootFamily(entry.root, w.lower);
  const famHTML = fam.length ? `<div class="root-family"><span class="rf-label">同族词</span>${fam.map((x) => `<span class="rf-word">${esc(x)}</span>`).join('')}</div>` : '';
  const note = entry.root && entry.root.homograph ? `<p class="hint-line">${esc(entry.root.homograph)}</p>` : '';
  return `<div class="affix-list">${rows.join('')}</div>${famHTML}${note}`;
}

function affixRowsHTML(w, opts) {
  const entry = rootEntry(w);
  if (entry && entry.overall) return `<div class="affix-list"><div class="affix-row"><span class="affix-tag base">整体记忆</span><span class="mean">${esc(entry.note)}</span></div></div><p class="hint-line">这个词不按词根硬拆，记住整体意思更可靠。</p>`;
  if (entry && entry.row) return rootRowsHTML(w, entry, opts);
  const p = splitAffixes(w);
  const rows = p.prefix.map((t) => `<div class="affix-row"><span class="affix-tag pre">${esc(t)}</span><span class="mean">前缀 · ${esc(AFFIX_INFO[t] || '含义未知')}</span></div>`);
  rows.push(!p.prefix.length && !p.suffix.length ? '<div class="affix-row"><span class="affix-tag base">基础词</span><span class="mean">整体记忆</span></div>' : `<div class="affix-row"><span class="affix-tag base">${esc(p.stem)}</span><span class="mean">词干</span></div>`);
  p.suffix.forEach((t) => rows.push(`<div class="affix-row"><span class="affix-tag suf">${esc(t)}</span><span class="mean">后缀 · ${esc(AFFIX_INFO[t] || '含义未知')}</span></div>`));
  return `<div class="affix-list">${rows.join('')}</div>`;
}

function stageBarHTML(card) {
  const finished = card.result != null;
  const stageOk = (s) => (s === 'guess' ? card.guessOk : s === 'recall' || s === 'listen' ? card.recallOk : true);
  const items = card.steps.map((s, i) => {
    const passed = finished || i < card.step, cls = passed ? 'done' : i === card.step ? 'active' : '';
    let mark = passed ? '✓' : i + 1, miss = false;
    if (passed) { const ok = stageOk(s); if (ok === false) { mark = '×'; miss = true; } else if (ok === null) mark = i + 1; }
    return `<div class="stage-item ${cls}${miss ? ' miss' : ''}"><span class="num">${mark}</span><span>${esc(stepLabelFor(card, s))}</span></div>`;
  });
  return `<div class="stage-bar" aria-label="本题内部流程"><span class="stage-kicker">本题</span>${items.join('<span class="stage-sep"></span>')}</div>`;
}

function breakdownHTML(card) {
  const w = card.word;
  return `<div class="reveal-anim"><div class="prompt-label">第 1 步 · 先拆一下（辅助）</div><div class="word-display">${wordDisplayHTML(w)}</div>${wordMetaHTML(w)}${affixRowsHTML(w)}<p class="hint-line">这一步只帮你认识词缀，不评分；看完点下一步。</p><div class="action-row"><button class="btn primary" type="button" data-action="next-stage">${card.confidence < AFFIX_MIN_CONF ? '看标准答案 →' : '开始猜义 →'}</button><span class="spacer"></span><span class="hint-line kbd-hint">Enter 继续</span></div></div>`;
}

function clueHTML(card) {
  const w = card.word;
  return `<div class="reveal-anim"><div class="prompt-label">第 1 步 · 从释义回想单词</div><div class="meaning-list">${w.meanings.map((m, i) => `<div class="meaning-item"><span class="idx">${i + 1}</span><span>${esc(m)}</span></div>`).join('')}</div>${wordMetaHTML(w)}<div class="affix-list"><div class="affix-row"><span class="affix-tag base">${esc(letterPattern(w.word))}</span></div></div>${card.confidence >= AFFIX_MIN_CONF ? affixRowsHTML(w, { family: false }) : ''}<div class="action-row"><button class="btn primary" type="button" data-action="next-stage">开始拼写 →</button><span class="spacer"></span><span class="hint-line kbd-hint">Enter 继续</span></div></div>`;
}

function guessHTML(card) {
  const w = card.word, isEn = card.dir === 'en2zh';
  ensureChoices(card);
  const stem = isEn
    ? `<div class="word-display small">${wordDisplayHTML(w)}</div>${speakToolsHTML()}<p class="hint-line">${card.steps.includes('breakdown') ? '根据刚才的词缀拆解，猜一猜它的中文意思。' : '根据词形线索，猜一猜它的中文意思。'}</p>`
    : `<div class="meaning-list">${w.meanings.map((m, i) => `<div class="meaning-item"><span class="idx">${i + 1}</span><span>${esc(m)}</span></div>`).join('')}</div><p class="hint-line">根据释义、词性和字母提示，写出对应的英文单词。</p>`;
  const ans = card.method === 'choice'
    ? `<div class="choice-list">${card.choices.map((opt, i) => `<button class="choice${card.selected === i ? ' selected' : ''}" type="button" data-choice="${i}"><span class="key">${i + 1}</span><span>${esc(opt.text)}</span></button>`).join('')}</div>`
    : `<input class="answer-input" id="guessInput" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="${isEn ? '写下你的中文猜测，例如“不快乐的”' : '输入英文单词'}" value="${esc(card.guessTyped || '')}" />`;
  return `<div class="reveal-anim"><div class="prompt-label">${stepPrefix(card, 'guess')}${isEn ? '猜中文意思' : '写出英文单词'}</div>${stem}<div class="answer-box">${ans}</div><div class="action-row"><button class="btn primary" type="button" data-action="submit-guess">${card.method === 'choice' ? '提交选择' : '提交猜测'}</button><button class="btn ghost" type="button" data-action="skip-guess">不确定，直接看答案</button><span class="spacer"></span><span class="hint-line kbd-hint">${card.method === 'choice' ? '数字键 1-4 选择 · Enter 提交' : 'Enter 提交'}</span></div></div>`;
}

const verdictHTML = (kind, mark, text) => `<div class="verdict ${kind}" role="status" aria-live="polite"><span class="verdict-mark">${mark}</span><div>${text}</div></div>`;
const revealBoxHTML = (w) => `<div class="reveal-box"><div class="word-display small">${wordDisplayHTML(w)}</div>${speakToolsHTML()}${wordMetaHTML(w)}<div class="meaning-list">${w.meanings.map((m, i) => `<div class="meaning-item"><span class="idx">${i + 1}</span><span>${esc(m)}</span></div>`).join('')}</div>${examplesHTML(w)}${affixRowsHTML(w)}</div>`;

function revealHTML(card) {
  const w = card.word;
  let verdict;
  if (card.dir === 'listen') verdict = card.recallOk ? verdictHTML('good', '✓', `听写正确：<strong>${esc(w.word)}</strong>。`) : verdictHTML('bad', '×', `这次没听对，正确拼写是 <strong>${esc(w.word)}</strong>。`);
  else if (card.listenDemoted) verdict = verdictHTML('skip', '—', '听音拼写不可用，这题按普通拼写继续。<strong>下面是拆解与答案</strong>。');
  else if (card.guessOk === null) verdict = verdictHTML('skip', '—', '你跳过了猜义。<strong>没关系</strong>，下面用拼写验证来确认记忆。');
  else if (card.dir === 'zh2en' && card.guessGrade === 'close') verdict = verdictHTML('skip', '≈', `意思对了，拼写差一点：你写的是 <strong>${esc(card.guess)}</strong>，正确拼写 <strong>${esc(w.word)}</strong>。这次算难，拼写错误单独计数。`);
  else if (card.dir === 'zh2en' && card.guessGrade === 'synonym') verdict = verdictHTML('good', '✓', `同义也算对：<strong>${esc(card.guess)}</strong> 同样表示这个释义。这题的标准答案是 <strong>${esc(w.word)}</strong>。`);
  else if (card.guessOk) verdict = verdictHTML('good', '✓', `猜义命中：<strong>${esc(card.guess)}</strong>。${card.steps.includes('breakdown') ? '词缀推理方向是对的。' : ''}`);
  else verdict = verdictHTML('bad', '×', `你的猜测：<strong>${esc(card.guess || '（空）')}</strong>，和标准答案有差距。${card.steps.includes('breakdown') ? '对照下面的拆解再看一遍。' : '对照下面的答案和释义再看一遍。'}`);
  const nextLabel = card.dir === 'listen' || !card.steps.includes('recall') ? '看结果 →' : (card.dir === 'en2zh' ? '开始拼写验证 →' : '再回忆一次 →');
  return `<div class="reveal-anim"><div class="prompt-label">${stepPrefix(card, 'reveal')}${card.dir === 'listen' ? '核对拼写' : '核对答案'}</div>${verdict}${revealBoxHTML(w)}<div class="action-row"><button class="btn primary" type="button" data-action="next-stage">${nextLabel}</button><span class="spacer"></span><span class="hint-line kbd-hint">Enter 继续</span></div></div>`;
}

function recallHTML(card) {
  const w = card.word;
  return `<div class="reveal-anim"><div class="prompt-label">${stepPrefix(card, 'recall')}${card.dir === 'zh2en' ? '回忆验证' : '拼写验证'}</div><p class="recall-hint">${card.dir === 'zh2en' ? '再写一次这个英文单词，确认不是刚刚照着抄。' : '不看上面的答案，把英文单词完整拼出来。'}</p><div class="meaning-list"><div class="meaning-item"><span class="idx">释义</span><span>${esc(w.meanings.join('；'))}</span></div><div class="meaning-item"><span class="idx">提示</span><span class="letter-hint">${esc(letterPattern(w.word))}</span></div></div><input class="answer-input" id="recallInput" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="输入英文单词" value="${esc(card.recallTyped || '')}" /><div class="action-row"><button class="btn primary" type="button" data-action="submit-recall">提交拼写</button><button class="btn ghost" type="button" data-action="give-up">想不起来，看答案</button><span class="spacer"></span><span class="hint-line kbd-hint">Enter 提交</span></div></div>`;
}

function listenHTML(card) {
  const w = card.word, rate = settings.listenRate === 0.8 ? 0.8 : 1;
  const fallback = !card.listenFailed ? '' : w.phonetic
    ? `<div class="listen-fallback"><span class="listen-fb-label">发音不可用 · 看音标拼写</span><span class="phon">${esc(w.phonetic)}</span></div>`
    : `<div class="listen-fallback"><span class="listen-fb-label">发音不可用 · 字母提示</span><span class="letter-hint">${esc(letterPattern(w.word))}</span><span class="hint">${esc(w.word.length)} 个字母</span></div>`;
  return `<div class="reveal-anim"><div class="prompt-label">第 1 步 · 听音拼写</div><div class="listen-player"><button class="listen-play" type="button" data-action="play-audio" aria-label="播放单词发音"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4z"></path><path d="M17 9a4 4 0 0 1 0 6M19.5 6.5a8 8 0 0 1 0 11"></path></svg><span>${card.audioPlayed ? '再听一遍' : '播放发音'}</span></button><div class="seg small listen-rate" role="group" aria-label="播放语速"><button type="button" data-rate="0.8" class="${rate === 0.8 ? 'active' : ''}">0.8×</button><button type="button" data-rate="1" class="${rate === 1 ? 'active' : ''}">1.0×</button></div></div><p class="recall-hint">只听发音，把单词完整拼出来。这里不显示原词拼写。</p>${fallback}<input class="answer-input" id="recallInput" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="输入你听到的单词" value="${esc(card.recallTyped || '')}" /><div class="action-row listen-actions"><button class="btn primary" type="button" data-action="submit-recall">提交拼写</button><button class="btn ghost" type="button" data-action="give-up">想不起来，看答案</button><span class="spacer"></span><button class="btn tiny ghost" type="button" data-action="listen-to-recall">改看释义拼写</button></div></div>`;
}

function resultHTML(card) {
  const w = card.word, rec = card.record, ok = card.result;
  const verdict = !ok
    ? verdictHTML('bad', '×', `这次没${card.dir === 'listen' ? '听对' : (card.steps.includes('recall') ? '拼对' : '答对')}。正确答案是 <strong>${esc(w.word)}</strong>，已自动加入错题本。`)
    : card.recallGrade === 'close'
      ? verdictHTML('skip', '≈', `意思对了，拼写差一点：你写的是 <strong>${esc(card.recallTyped || '')}</strong>，正确拼写 <strong>${esc(w.word)}</strong>。这次算难，拼写错误单独计数。`)
      : card.recallGrade === 'synonym'
        ? verdictHTML('good', '✓', `同义也算对：<strong>${esc(card.recallTyped || '')}</strong> 同样表示这个释义。这题的标准答案是 <strong>${esc(w.word)}</strong>，记不错。`)
        : verdictHTML('good', '✓', `${card.dir === 'listen' ? '听写正确' : (card.steps.includes('recall') ? '拼写正确' : '答对了')}，本题记为 <strong>${card.rating === 2 ? (card.spellClose ? '困难（拼写差一点，按困难记）' : '困难（答得太快，按困难记）') : '不错'}</strong>。`);
  return `<div class="reveal-anim">${verdict}${revealBoxHTML(w)}<p class="hint-line">下次复习：<b>${rec ? esc(dueText(rec.due)) : '—'}</b> · 稳定度 ${rec ? esc((rec.stability || 0).toFixed(1)) : '0'} 天 · 难度 ${rec ? esc((rec.difficulty || 0).toFixed(1)) : '—'}</p><div class="action-row"><button class="btn primary" type="button" data-action="next-card">${session.index + 1 >= session.total ? '完成本轮' : '下一题'}</button><span class="spacer"></span><span class="hint-line kbd-hint">Enter 继续</span></div></div>`;
}

function sessionFilterTags() {
  if (!session) return '';
  if (session.source === 'filter') {
    const snap = session.filtersSnapshot || { prefixes: [], suffixes: [], roots: [], pos: '', letter: '', q: '' };
    const tags = [
      ...snap.prefixes.map((t) => `<span class="sf-tag pre">${esc(t)}<i aria-hidden="true">×</i></span>`),
      ...snap.suffixes.map((t) => `<span class="sf-tag suf">${esc(t)}<i aria-hidden="true">×</i></span>`),
      ...(snap.roots || []).map((t) => `<span class="sf-tag root">词根 ${esc(rootLabel(t).form)} · ${esc(rootLabel(t).zh)}<i aria-hidden="true">×</i></span>`),
      ...(snap.pos ? [`<span class="sf-tag plain">词性 ${esc(snap.pos)}</span>`] : []),
      ...(snap.letter ? [`<span class="sf-tag plain">首字母 ${esc(snap.letter)}</span>`] : []),
      ...(snap.q ? [`<span class="sf-tag plain">关键词「${esc(snap.q)}」</span>`] : [])
    ];
    return tags.length ? tags.join('<span class="sf-sep">｜</span>') : '<span class="sf-plain">未加筛选条件</span>';
  }
  if (session.source === 'drill') {
    const r = rootData && rootData.roots ? rootData.roots[session.drillRoot] : null;
    return r ? `<span class="sf-tag root">词根 ${esc(r.form)} · ${esc(r.zh)}</span><span class="sf-sep">｜</span><span class="sf-plain">同族词成组</span>` : '<span class="sf-plain">词根专项</span>';
  }
  return `<span class="sf-plain">${{ review: '今日复习计划', library: '全库随机', wrong: '错题重练', sceneReview: '场景复习', list: '粘贴词表' }[session.source] || '单题重练'}</span>`;
}

function renderSession() {
  clearPlayingState();
  const onPractice = document.body.dataset.currentView === 'practice';
  const active = !!session && !sessionEditing && onPractice;
  document.body.classList.toggle('is-session', !!session && onPractice);
  $('pickerSheet').hidden = active;
  $('sessionSheet').hidden = !active;
  $('cancelEditBtn').hidden = !(session && sessionEditing);
  if (!session) {
    $('sessionBody').innerHTML = '';
    if ($('sessionDrillNote')) $('sessionDrillNote').hidden = true;
    return;
  }
  $('sessionFilterTags').innerHTML = sessionFilterTags();
  $('sessionFilterCount').textContent = `${session.total} 词`;
  $('sessionFilterDir').textContent = directionLabel(session.direction);
  if ($('sessionDrillNote')) $('sessionDrillNote').hidden = session.source !== 'drill';
  if (sessionEditing) return;
  if (session.finished || !currentCard()) { renderFinish(); return; }

  const card = currentCard();
  demoteListenSteps(card);
  if (cardStage(card) === 'guess' && !card.guessShownAt) card.guessShownAt = Date.now();
  const progress = session.total ? ((session.index + (card.result != null ? 1 : 0)) / session.total) * 100 : 0;
  $('progressBar').style.transform = `scaleX(${Math.min(1, progress / 100).toFixed(4)})`;
  setCounter($('progressMeta'), `${session.index + 1} / ${session.total}`);
  setCounter($('sessionStats'), `正确 ${session.correct} · 连对 ${session.streakNow}`);
  const stage = cardStage(card);
  const stageSeqKey = `${session.startedAt}:${session.index}:${stage}`;
  if (stageSeqKey !== lastAudioKey) { lastAudioKey = stageSeqKey; stopSpeaking(); }
  const renderers = { breakdown: breakdownHTML, clue: clueHTML, guess: guessHTML, reveal: revealHTML, recall: recallHTML, listen: listenHTML };
  $('sessionBody').innerHTML = stageBarHTML(card)
    + (card.audioGated && card.step === 0 ? `<p class="hint-line audio-gate-note">${esc(ENV.cardGatedNote || '这个词没有可播放的发音，本次用文字练习。')}</p>` : '')
    + (renderers[stage] || resultHTML)(card);
  prefetchAudio(card.word.word);
  if (stage === 'guess' || stage === 'recall' || stage === 'listen') {
    const input = $(stage === 'guess' ? 'guessInput' : 'recallInput');
    if (input) {
      input.addEventListener('input', () => {
        if (!session || session.queue[session.index] !== card) return;
        if (stage === 'guess') card.guessTyped = input.value; else card.recallTyped = input.value;
      });
      setTimeout(() => input.focus({ preventScroll: true }), 60);
    }
  }
  if (stage === 'listen') applyListenEntry(card);
}

/* ---------- 听音拼写 ---------- */
function applyListenEntry(card) {
  if (!FEATURES.listenDictation || card.listenEntryDone) return;
  card.listenEntryDone = true;
  const s = session, key = audioKey(card.word.word);
  if (!key || !hasPlayableAudio(card.word)) { handleListenFailure(card, 'no-file'); return; }
  loadPlayableUrlWithTimeout(key, 5000).then((url) => {
    if (!url && session === s && currentCard() === card && cardStage(card) === 'listen' && !card.audioPlayed) handleListenFailure(card, 'timeout');
  });
}

function switchListenToRecall(card, note) {
  const typed = $('recallInput');
  if (typed) card.recallTyped = typed.value;
  const i = card.steps.indexOf('listen');
  if (i >= 0) card.steps[i] = 'recall';
  card.listenFailed = true; card.listenFallback = 'recall';
  renderSession(); restoreRecallFocus();
  if (note) toast(note);
}

function handleListenFailure(card, reason) {
  if (card.listenFailed && card.listenFallback) return;
  const typed = $('recallInput');
  if (typed) card.recallTyped = typed.value;
  const note = reason === 'timeout' ? '这个词的音频取不到或超时，已改为看词拼写' : reason === 'blocked' ? '发音被浏览器拦截，已改为看音标拼写' : '这个词的音频不可用，已改为看词拼写';
  if (card.word.phonetic) { card.listenFailed = true; card.listenFallback = 'phonetic'; renderSession(); restoreRecallFocus(); }
  else switchListenToRecall(card);
  toast(note);
}

function restoreRecallFocus() {
  const inp = $('recallInput');
  if (!inp) return;
  try { inp.focus(); const n = inp.value.length; inp.setSelectionRange(n, n); } catch (e) {}
}

async function playListenAudio(card) {
  if (!session || currentCard() !== card || cardStage(card) !== 'listen') return;
  const s = session;
  card.audioPlayed = true;
  unlockAudio();
  const res = await playAudioFile(card.word.word, settings.listenRate);
  if (session !== s || currentCard() !== card || cardStage(card) !== 'listen') return;
  if (res.ok) {
    if (card.listenFailed) { card.listenFailed = false; card.listenFallback = ''; renderSession(); }
    else { const label = document.querySelector('[data-action="play-audio"] span'); if (label) label.textContent = '再听一遍'; }
    return;
  }
  if (res.reason === 'decode' && ENV.onListenDecodeFail) ENV.onListenDecodeFail(audioKey(card.word.word));
  handleListenFailure(card, res.reason);
}

function renderFinish() {
  const s = session, rate = s.answered ? percent(s.correct, s.answered) : 0, mins = Math.max(1, Math.round((Date.now() - s.startedAt) / 60000));
  $('progressBar').style.transform = 'scaleX(1)';
  setCounter($('progressMeta'), `${s.total} / ${s.total}`);
  setCounter($('sessionStats'), `正确 ${s.correct} · 连对 ${s.streakNow}`);
  const hasScenes = ENV.mode === 'plugin';
  $('sessionBody').innerHTML = `
    <div class="reveal-anim session-summary">
      <div class="section-kicker">本轮完成</div>
      <h3 class="summary-rate">正确率 ${rate}%</h3>
      <p class="hint-line">${s.answered} 题 · ${s.correct} 题正确 · 用时约 ${mins} 分钟 · 最长连对 ${s.bestStreak}</p>
      <div class="meaning-list summary-next">
        <div class="meaning-item"><span class="idx">到期</span><span>${todaySnapshot().due} 个词</span></div>
        <div class="meaning-item"><span class="idx">错题</span><span>${wrongBook.filter((x) => !isHiddenWord(x.word)).length} 个词在错题本</span></div>
      </div>
      ${hasScenes ? '' : '<div class="action-row summary-actions"><button class="btn primary" type="button" data-action="restart">再来一轮</button><button class="btn" type="button" data-action="go-wrong">去错题本</button><button class="btn ghost" type="button" data-action="close-session">返回</button></div>'}
    </div>
    ${hasScenes ? '<div class="scene-mount" id="sceneMount"></div><div class="action-row summary-actions summary-secondary"><button class="btn ghost" type="button" data-action="restart">再来一轮</button><button class="btn ghost" type="button" data-action="go-wrong">去错题本</button><button class="btn ghost" type="button" data-action="close-session">返回</button></div>' : ''}`;
  if (ENV.onRenderFinish) ENV.onRenderFinish(s);
}

/* ---------- 训练动作与评分 ---------- */
function meaningSignature(w) {
  if (w._mSig) return w._mSig;
  const sig = new Set(), full = [];
  (w.meanings || []).forEach((m) => {
    const n = normalizeChinese(m);
    if (!n) return;
    full.push(n); sig.add(n);
    for (let i = 0; i + 2 <= n.length; i++) sig.add(n.slice(i, i + 2));
  });
  w._mSig = sig; w._mFull = full;
  return sig;
}
function meaningsOverlap(a, b) {
  if (!a || !b) return false;
  const sa = meaningSignature(a), sb = meaningSignature(b);
  for (const s of sa) if (sb.has(s)) return true;
  return (a._mFull || []).some((x) => (b._mFull || []).some((y) => x.includes(y) || y.includes(x)));
}
function spellingTooClose(a, b) {
  const x = normalizeEnglish(a), y = normalizeEnglish(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (Math.abs(x.length - y.length) > 2) return false;
  return levenshtein(x, y) <= Math.min(2, x.length <= 3 || y.length <= 3 ? 1 : 2);
}
function distractorScore(cand, correct) {
  let s = 0;
  const sharedPos = (cand.pos || []).filter((p) => (correct.pos || []).includes(p)).length;
  if (sharedPos) s += 30 + (sharedPos - 1) * 8;
  if (correct.prefixes[0] && cand.prefixes[0] === correct.prefixes[0]) s += 12;
  if (correct.suffixes[0] && cand.suffixes[0] === correct.suffixes[0]) s += 12;
  if (correct.freqRank && cand.freqRank) { const d = Math.abs(correct.freqRank - cand.freqRank); s += d < 500 ? 18 : d < 2000 ? 11 : d < 5000 ? 5 : 0; }
  return s + Math.max(0, 10 - Math.abs(correct.word.length - cand.word.length)) + Math.random() * 2;
}
function buildChoices(card) {
  const dir = card.dir, correct = card.word, correctText = dir === 'en2zh' ? correct.meanings.join('；') : correct.word;
  const seen = new Set([dir === 'en2zh' ? normalizeChinese(correctText) : normalizeEnglish(correctText)]);
  const best = [];
  for (const w of library()) {
    if (w.lower === correct.lower || !isDistractorSafe(w)) continue;
    const text = dir === 'en2zh' ? (w.meanings[0] || '') : w.word;
    const norm = text ? (dir === 'en2zh' ? normalizeChinese(text) : normalizeEnglish(text)) : '';
    if (!norm || seen.has(norm) || best.some((b) => b.norm === norm)) continue;
    const score = distractorScore(w, correct);
    if (best.length === 3 && score <= best[2].score) continue;
    if (meaningsOverlap(w, correct) || spellingTooClose(w.word, correct.word)) continue;
    best.push({ text, norm, score });
    best.sort((a, b) => b.score - a.score);
    if (best.length > 3) best.pop();
  }
  if (best.length < 3) { card.choices = []; card.method = 'input'; return; }
  card.choices = shuffle([{ text: correctText, ok: true }].concat(best.map((b) => ({ text: b.text, ok: false }))));
}
function ensureChoices(card) { if (card.method === 'choice' && !card.choices.length) buildChoices(card); }

const ZH_NEG_CHARS = '不无没非未别莫勿';
const ZH_NEG_LEXICAL = new Set(['非常', '非凡', '非洲', '非同', '非但', '未来', '别人', '别的', '别处', '别样', '别墅', '别致', '别名', '特别']);
function negatedNear(s, i) {
  for (let j = Math.max(0, i - 3); j < i; j++) {
    if (!ZH_NEG_CHARS.includes(s[j])) continue;
    if ((j + 1 < s.length && ZH_NEG_LEXICAL.has(s.slice(j, j + 2))) || (j > 0 && ZH_NEG_LEXICAL.has(s.slice(j - 1, j + 1)))) continue;
    return true;
  }
  return false;
}
function hasPlainHit(container, sub) {
  let i = container.indexOf(sub);
  while (i !== -1) { if (!negatedNear(container, i)) return true; i = container.indexOf(sub, i + 1); }
  return false;
}
function looseChineseMatch(input, meanings) {
  const g = normalizeChinese(input);
  if (!g) return false;
  return meanings.some((m) => {
    const t = normalizeChinese(m);
    if (!t) return false;
    if (hasPlainHit(g, t) || hasPlainHit(t, g)) return true;
    for (let len = Math.min(6, t.length); len >= 2; len--) {
      for (let i = 0; i + len <= t.length; i++) if (!negatedNear(t, i) && hasPlainHit(g, t.slice(i, i + len))) return true;
    }
    return false;
  });
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
const lookupWordAll = (lower) => BUILTIN.find((w) => w.lower === lower) || remoteWords.find((w) => w.lower === lower) || userWords.find((w) => w.lower === lower) || null;
const NEG_PREFIXES = ['un', 'dis', 'in', 'im', 'ir', 'il', 'non'];
function negPrefixOf(w, otherLower) {
  if (otherLower.length < 3) return false;
  const annotated = (w.prefixes || []).map((p) => p.replace(/-+$/, ''));
  const pres = annotated.length ? annotated.filter((p) => NEG_PREFIXES.includes(p)) : NEG_PREFIXES;
  return pres.some((p) => w.lower === p + otherLower);
}
function isNegatedPair(a, b) {
  if (negPrefixOf(a, b.lower) || negPrefixOf(b, a.lower)) return true;
  const less = (w) => (w.lower.length > 5 && w.lower.endsWith('less') ? w.lower.slice(0, -4) : '');
  const sa = less(a), sb = less(b);
  return (sa && b.lower.startsWith(sa) && b.lower.length > sa.length) || (sb && a.lower.startsWith(sb) && a.lower.length > sb.length);
}
function gradeEnglish(word, input) {
  const target = normalizeEnglish(word.word), got = normalizeEnglish(input);
  if (!got) return { level: 'wrong' };
  if (got === target) return { level: 'exact' };
  const tol = target.length >= 9 ? 2 : target.length >= 5 ? 1 : 0;
  const alt = lookupWordAll(got);
  if (isNegatedPair(word, alt || { lower: got, prefixes: [], suffixes: [] })) return { level: 'wrong' };
  if (tol > 0 && levenshtein(got, target) <= tol) return { level: 'close' };
  if (alt && alt.meanings.some((m) => looseChineseMatch(m, word.meanings))) return { level: 'synonym', match: alt.word };
  return { level: 'wrong' };
}

function startSession(source, countOverride, opts) {
  const o = opts || {};
  const count = countOverride || (source === 'review' || source === 'filter' || source === 'drill' ? 'all' : settings.count);
  const words = buildQueue(source, count, settings.shuffle, o.drillRoot, o.reviewWords);
  if (!words.length) {
    toast({ review: '今天没有到期词，也没有可学的新词了', wrong: '错题本还是空的', drill: '这个词根暂时没有可用词，换一个词根或去全库', sceneReview: '这批复习词已经练完了', list: '粘贴的词表是空的' }[source] || '当前筛选没有匹配的词');
    return;
  }
  const replacing = !!session;
  stopSpeaking(); lastAudioKey = '';
  const wantListen = settings.direction === 'listen' && settings.includeSpell !== false;
  const listenable = wantListen && words.some(hasPlayableAudio);
  if (settings.direction === 'listen' && settings.includeSpell === false) toast('已关闭拼写：听音拼写改为英译中');
  else if (wantListen && !listenable) toast(ENV.listenDisabledToast || '当前队列没有可播放的离线发音，已改为英译中');
  session = {
    source, drillRoot: o.drillRoot || '', reviewWords: Array.isArray(o.reviewWords) ? o.reviewWords : null,
    countMode: count, direction: listenable ? 'listen' : (settings.direction === 'listen' ? 'en2zh' : settings.direction),
    filtersSnapshot: snapshotFilters(), queue: words.map(makeCard), index: 0, total: words.length,
    correct: 0, answered: 0, streakNow: 0, bestStreak: 0, startedAt: Date.now(), finished: false
  };
  sessionEditing = false;
  track('practice_start', { source, total: words.length, direction: settings.direction, method: settings.answerType, replaced: replacing });
  renderSession(); showView('practice');
  if (replacing) toast(`已换成新的队列：${words.length} 词`);
}

function startFromPicker() {
  const plan = pickerPlan();
  if (!plan.count) { toast(filtersActive() ? '当前条件没有命中词，换个条件或清空筛选' : '词库还没有可练的词'); return; }
  if (ENV.onStartPicker) ENV.onStartPicker();
  startSession(plan.kind === 'filter' ? 'filter' : plan.kind === 'review' ? 'review' : 'library', plan.kind === 'library' ? settings.count : 'all');
}

function openPickerForSession() {
  if (!session) { showView('practice'); return; }
  stopSpeaking(); sessionEditing = true; renderPractice(); renderSession(); showView('practice');
  if ($('filterModal')) { filterModalSnapshot = snapshotFilters(); $('filterModal').hidden = false; }
  setTimeout(() => { if ($('pickerSheet')) $('pickerSheet').scrollIntoView({ behavior: motionReduced() ? 'auto' : 'smooth', block: 'start' }); }, 60);
}
function cancelPickerEdit() { if (session) restoreFilters(session.filtersSnapshot); sessionEditing = false; renderAll(); }

function advanceStage() {
  const card = currentCard();
  if (!card) return;
  const stage = cardStage(card);
  if (card.result != null && stage !== 'reveal') return;
  if (stage === 'reveal' && card.result == null && !card.steps.includes('recall') && !card.steps.includes('listen')) {
    finishCard(card, card.guessOk === true, { grade: card.guessGrade || '' }); return;
  }
  card.step = Math.min(card.steps.length, card.step + 1);
  card.stageShownAt = Date.now();
  if (cardStage(card) === 'guess' && !card.guessShownAt) card.guessShownAt = Date.now();
  renderSession();
}

function selectChoice(index) {
  const card = currentCard();
  if (!card || cardStage(card) !== 'guess') return;
  ensureChoices(card);
  card.selected = index;
  renderSession();
}

function submitGuess() {
  const card = currentCard();
  if (!card || cardStage(card) !== 'guess') return;
  let value;
  if (card.method === 'choice') {
    if (card.selected < 0) { toast('先选一个选项'); return; }
    value = card.choices[card.selected].text;
  } else {
    const input = $('guessInput');
    value = (input ? input.value.trim() : '') || String(card.guessTyped || '').trim();
    if (!value) { toast('写点你的猜测，或者直接跳过'); return; }
  }
  card.guessMs = Date.now() - (card.guessShownAt || Date.now());
  card.guess = value;
  if (card.dir === 'en2zh') card.guessOk = card.method === 'choice' ? !!card.choices[card.selected].ok : looseChineseMatch(value, card.word.meanings);
  else {
    const g = gradeEnglish(card.word, value);
    card.guessOk = g.level !== 'wrong'; card.guessGrade = g.level; card.guessSynonym = g.match || '';
  }
  track('practice_step', { word: card.word.word, stage: 'guess', correct: card.guessOk, ms: card.guessMs });
  hapticFeedback(!!card.guessOk);
  advanceStage();
}

function skipGuess() {
  const card = currentCard();
  if (!card || cardStage(card) !== 'guess') return;
  card.guess = ''; card.guessOk = null; card.guessMs = 0;
  card.step = Math.min(card.steps.length, card.step + 1);
  renderSession();
}

function submitRecall() {
  const card = currentCard(), stage = card ? cardStage(card) : '';
  if (!card || (stage !== 'recall' && stage !== 'listen')) return;
  const input = $('recallInput');
  const value = (input ? input.value.trim() : '') || String(card.recallTyped || '').trim();
  if (!value) { toast('先拼一下，或点“想不起来”'); return; }
  const g = gradeEnglish(card.word, value);
  card.recallOk = g.level !== 'wrong'; card.recallGrade = g.level; card.recallSynonym = g.match || ''; card.recallTyped = value;
  stopSpeaking();
  finishCard(card, g.level !== 'wrong', { stayReveal: stage === 'listen', grade: g.level });
}

function giveUp() {
  const card = currentCard(), stage = card ? cardStage(card) : '';
  if (!card || (stage !== 'recall' && stage !== 'listen')) return;
  stopSpeaking(); card.recallOk = false;
  finishCard(card, false, { stayReveal: stage === 'listen' });
}

function addWrong(word) {
  const key = word.lower, existing = wrongBook.find((x) => x.word.toLowerCase() === key);
  if (existing) { existing.count = (existing.count || 1) + 1; existing.lastAt = Date.now(); }
  else wrongBook.unshift({ word: word.word, meanings: word.meanings, pos: word.pos, prefixes: word.prefixes, suffixes: word.suffixes, count: 1, createdAt: Date.now(), lastAt: Date.now() });
  saveWrong();
  todayRec().wrongAdded = (todayRec().wrongAdded || 0) + 1;
  todayRec().wrongTotal = wrongBook.length;
  track('answer_wrong', { word: word.word });
}
function removeWrong(lower) {
  const before = wrongBook.length;
  wrongBook = wrongBook.filter((x) => x.word.toLowerCase() !== lower);
  if (wrongBook.length !== before) { saveWrong(); todayRec().wrongTotal = wrongBook.length; saveKV('daily', daily); }
}
function hapticFeedback(ok) {
  if (!settings.haptic) return;
  try { if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') navigator.vibrate(ok ? 12 : [30, 40, 30]); } catch (e) {}
}

function finishCard(card, correct, opts) {
  const o = opts || {}, now = Date.now(), key = card.word.lower, existing = srsMap[key], base = existing || FSRS.empty(key);
  const close = o.grade === 'close' || card.guessGrade === 'close';
  const rating = !correct ? 1 : ((card.method === 'choice' && card.guessMs > 0 && card.guessMs < 800) || close ? 2 : 3);
  const rec = FSRS.schedule(base, rating, now);
  const isDrill = session && session.source === 'drill';
  if (isDrill && !existing) rec.fromDrill = true;
  if (rec.history && rec.history.length) { rec.history[rec.history.length - 1].ms = card.guessMs || 0; rec.history[rec.history.length - 1].correct = correct; }
  srsMap[key] = rec;
  saveSrs(rec).catch(() => false);
  const d = todayRec();
  if (isDrill) d.drills = (d.drills || 0) + 1; else d.reviews = (d.reviews || 0) + 1;
  d.answers = (d.answers || 0) + 1; if (correct) d.correct = (d.correct || 0) + 1;
  if (!existing && !isDrill) d.newWords = (d.newWords || 0) + 1;
  stats.answered = (stats.answered || 0) + 1; if (correct) stats.correct = (stats.correct || 0) + 1;
  if (close) { d.spellErrors = (d.spellErrors || 0) + 1; stats.spellErrors = (stats.spellErrors || 0) + 1; }
  saveStats(); saveKV('daily', daily);
  if (correct) removeWrong(key); else addWrong(card.word);
  d.wrongTotal = wrongBook.length;
  session.answered += 1;
  if (correct) { session.correct += 1; session.streakNow += 1; session.bestStreak = Math.max(session.bestStreak, session.streakNow); }
  else session.streakNow = 0;
  card.rating = rating; card.spellClose = close; card.record = rec; card.result = correct; card.recallOk = correct; card.step = card.steps.length;
  track('review_complete', { word: card.word.word, correct, grade: o.grade || '', rating, ms: card.guessMs || 0, interval: rec.interval, state: rec.state });
  if (o.stayReveal) { const i = card.steps.indexOf('reveal'); if (i >= 0) card.step = i; }
  renderSession(); renderHeaderStats();
}

function nextCard() {
  if (!session) return;
  stopSpeaking();
  session.index += 1;
  if (session.index >= session.queue.length) {
    session.finished = true;
    track('session_complete', { source: session.source, total: session.total, correct: session.correct, answered: session.answered, ms: Date.now() - session.startedAt });
    renderFinish(); renderPractice(); renderStats();
    return;
  }
  renderSession(); renderPractice();
}

function blockCurrentWord() {
  const card = currentCard();
  if (!session || !card) return;
  const lower = card.word.lower;
  if (!addBlockedWord(lower, 'practice')) { toast('这个词已经在屏蔽列表里'); return; }
  const idx = session.index;
  let removedBefore = 0;
  const kept = session.queue.filter((c, i) => {
    if (c && c.word && c.word.lower === lower) { if (i < idx) removedBefore += 1; return false; }
    return true;
  });
  session.queue = kept; session.total = kept.length; session.index = Math.max(0, idx - removedBefore); sessionEditing = false; card.blocked = true;
  if (!kept.length || session.index >= kept.length) session.finished = true;
  renderSession(); renderPractice();
  const before = wrongBook.length;
  wrongBook = wrongBook.filter((x) => String(x.word || '').toLowerCase() !== lower);
  if (wrongBook.length !== before) { saveWrong(); renderWrong(); }
  toast(`已屏蔽「${card.word.word}」，之后的练习不再出现`);
}

function undoBlockedFromSettings() {
  const k = undoBlockedWord();
  if (!k) { toast('没有可撤销的屏蔽词'); return; }
  invalidateLib(); renderLibrary(); renderPractice(); toast(`已恢复「${k}」`);
}

function restartSession() {
  if (!session) return;
  if (session.countMode === 'single') {
    const w = session.queue[0] && session.queue[0].word ? session.queue[0].word.word : '';
    if (!w || isHiddenWord(w)) { toast('这个词已不在练习范围里，不再重练'); return; }
    startSessionForWord(w); return;
  }
  const { source, countMode, drillRoot, reviewWords } = session;
  stopSpeaking(); session = null;
  startSession(source, countMode, { drillRoot, reviewWords });
}

function closeSession() {
  if (session && !session.finished) track('practice_abandon', { at: session.index + 1, total: session.total, answered: session.answered });
  stopSpeaking(); session = null; sessionEditing = false; lastAudioKey = '';
  renderAll(); showView('practice'); toast('已结束本轮');
}

function renderHeaderStats() { renderPractice(); renderStats(); renderWrong(); renderLibrary(); }

/* ---------- 视图切换 ---------- */
const VIEWS = ['practice', 'library', 'data'];
function showView(name, opts = {}) {
  if (!VIEWS.includes(name)) name = 'practice';
  clearPlayingState();
  document.body.dataset.currentView = name;
  document.body.classList.toggle('is-session', !!session && name === 'practice');
  document.querySelectorAll('.view').forEach((v) => { v.hidden = v.dataset.view !== name; });
  document.querySelectorAll('.nav-item, .tab-item').forEach((btn) => {
    const on = btn.dataset.view === name;
    btn.classList.toggle('active', on);
    if (on) btn.setAttribute('aria-current', 'page'); else btn.removeAttribute('aria-current');
  });
  if (opts.scroll !== false) window.scrollTo({ top: 0, behavior: motionReduced() ? 'auto' : 'smooth' });
  if (name === 'practice') { renderSession(); if (ENV.onPracticeView) ENV.onPracticeView(); }
}

/* ---------- 提示 / 导入 / 词条管理 ---------- */
const motionQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
const motionReduced = () => !!(motionQuery && motionQuery.matches);

function setCounter(el, text) {
  if (!el) return;
  const next = String(text);
  if (el.textContent === next) return;
  const hadValue = !!el.textContent;
  el.textContent = next;
  if (!hadValue || motionReduced() || typeof el.animate !== 'function') return;
  if (el.__bump) el.__bump.cancel();
  el.__bump = el.animate([{ transform: 'translateY(2px)', opacity: .45 }, { transform: 'none', opacity: 1 }], { duration: 180, easing: 'cubic-bezier(.16, 1, .3, 1)' });
}

let toastTimer = null;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg; el.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

function downloadFile(filename, content, mime) {
  const url = URL.createObjectURL(new Blob([content], { type: mime || 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

const CSV_TEMPLATE = '\uFEFFword,meaning,pos,prefixes,suffixes,phonetic,freqRank,examTags\r\nunhappy,"不快乐的；不幸的",adj,un-,,\u002fʌnˈhæpi\u002f,1800,\r\nrewrite,"重写；改写",v,re-,,,3200,CET6\r\ncomfortable,"舒适的；舒服的",adj,,-able,,4500,\r\n';
const JSON_EXAMPLE = JSON.stringify([
  { word: 'biweekly', meaning: '两周一次的；双周刊', pos: 'adj', prefixes: ['bi-'], suffixes: ['-ly'], phonetic: '/baɪˈwiːkli/', freqRank: 9000 },
  { word: 'hyperlink', meanings: ['超链接'], pos: ['n'], prefixes: ['hyper-'], suffixes: [] },
  { word: 'postgraduate', meaning: '研究生；毕业后的', pos: 'n,adj', prefixes: ['post-'], suffixes: [], examTags: ['CET6'] }
], null, 2);
const SAMPLE_WORDS = [
  { word: 'biweekly', meaning: '两周一次的；双周刊', pos: 'adj,adv', prefixes: 'bi-', suffixes: '-ly', phonetic: '/baɪˈwiːkli/', freqRank: 9000, examTags: 'GRE' },
  { word: 'coauthor', meaning: '合著者；共同作者', pos: 'n', prefixes: 'co-', suffixes: '', phonetic: '/koʊˈɔːθər/' },
  { word: 'decentralize', meaning: '使分散；去中心化', pos: 'v', prefixes: 'de-', suffixes: '-ize', examTags: 'TOEFL' },
  { word: 'hyperlink', meaning: '超链接', pos: 'n', prefixes: 'hyper-', suffixes: '' },
  { word: 'monolingual', meaning: '单语的；只用一种语言的', pos: 'adj', prefixes: 'mono-', suffixes: '-al' },
  { word: 'postgraduate', meaning: '研究生；毕业后的', pos: 'n,adj', prefixes: 'post-', suffixes: '-ate', examTags: 'CET6' },
  { word: 'autopilot', meaning: '自动驾驶仪；自动导航', pos: 'n', prefixes: 'auto-', suffixes: '' },
  { word: 'transcontinental', meaning: '横贯大陆的', pos: 'adj', prefixes: 'trans-', suffixes: '-al', examTags: 'GRE' }
];

function parseCSVRows(text) {
  const rows = [], src = String(text || '').replace(/^\uFEFF/, '');
  let row = [], field = '', inQuotes = false, line = 1, rowLine = 1;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') { if (src[i + 1] === '"') { field += '"'; i++; } else inQuotes = false; }
      else { if (ch === '\n') line++; field += ch; }
    } else if (ch === '"' && field === '') inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push({ cells: row, line: rowLine }); row = []; field = ''; line++; rowLine = line; }
    else if (ch !== '\r') field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push({ cells: row, line: rowLine }); }
  return rows.filter((r) => r.cells.some((c) => String(c).trim() !== ''));
}

const HEADER_ALIASES = {
  word: ['word', 'term', 'vocabulary', '单词', '英文', '词汇'],
  meaning: ['meaning', 'meanings', 'translation', 'zh', 'cn', '中文', '释义', '翻译'],
  pos: ['pos', 'partofspeech', '词性', '词类'], prefixes: ['prefix', 'prefixes', '前缀'],
  suffixes: ['suffix', 'suffixes', '后缀'], phonetic: ['phonetic', 'ipa', '音标'],
  freqRank: ['freqrank', 'frequency', 'rank', 'bnc', '词频'], examTags: ['examtags', 'exam', 'tags', '考试标签'],
  lemma: ['lemma', '词元'], exchange: ['exchange', '词形变化', '变形']
};

function parseCSVWords(text) {
  const errors = [], rows = parseCSVRows(text);
  if (!rows.length) return { words: [], errors: ['文件是空的：第一行需要是表头（word,meaning,...）'] };
  const header = rows[0].cells.map((h) => h.trim().toLowerCase().replace(/[\s_-]/g, ''));
  const map = {};
  header.forEach((h, i) => Object.keys(HEADER_ALIASES).forEach((k) => { if (HEADER_ALIASES[k].includes(h) && map[k] == null) map[k] = i; }));
  if (map.word == null) errors.push('第 1 行：表头里找不到 word（单词）列，请参考 CSV 模板');
  if (map.meaning == null) errors.push('第 1 行：表头里找不到 meaning（中文释义）列，请参考 CSV 模板');
  if (map.word == null || map.meaning == null) return { words: [], errors };
  const words = [];
  rows.slice(1).forEach((row) => {
    const get = (k) => (map[k] != null ? String(row.cells[map[k]] || '').trim() : '');
    const word = get('word'), meaning = get('meaning');
    if (!word) return errors.push(`第 ${row.line} 行第 ${map.word + 1} 列：单词为空`);
    if (!/^[a-zA-Z][a-zA-Z' -]*$/.test(word)) return errors.push(`第 ${row.line} 行第 ${map.word + 1} 列：单词「${word}」只能包含英文字母、空格、连字符或撇号`);
    if (!meaning) return errors.push(`第 ${row.line} 行第 ${map.meaning + 1} 列：中文释义为空`);
    words.push(makeWord({ word, meaning, pos: get('pos'), prefixes: get('prefixes'), suffixes: get('suffixes'), phonetic: get('phonetic'), freqRank: get('freqRank'), examTags: get('examTags'), lemma: get('lemma'), exchange: get('exchange'), origin: 'user', source: 'import' }, 'user'));
  });
  return { words, errors };
}

function parseJSONWords(text) {
  let data;
  try { data = JSON.parse(String(text || '').replace(/^\uFEFF/, '')); }
  catch (err) {
    const m = /position\s+(\d+)/i.exec(err.message || '');
    let line = 1, col = 1;
    if (m) { const pos = Math.min(Number(m[1]), text.length), before = text.slice(0, pos); line = before.split('\n').length; col = pos - before.lastIndexOf('\n'); }
    return { words: [], errors: [`JSON 语法错误（第 ${line} 行第 ${col} 列附近）：${err.message}`] };
  }
  const list = Array.isArray(data) ? data : (data && Array.isArray(data.words) ? data.words : (data && typeof data === 'object' ? [data] : []));
  if (!list.length) return { words: [], errors: ['JSON 里没有找到词条：请使用数组，或 {"words": [...]} 结构'] };
  const errors = [], words = [];
  list.forEach((item, idx) => {
    const raw = typeof item === 'string' ? { word: item } : item;
    if (!raw || typeof raw !== 'object') return errors.push(`第 ${idx + 1} 条（第 1 列）：应该是对象或单词字符串`);
    const w = makeWord(raw, 'user');
    if (!w || !w.word) return errors.push(`第 ${idx + 1} 条（第 1 列）：缺少 word 字段`);
    if (!/^[a-zA-Z][a-zA-Z' -]*$/.test(w.word)) return errors.push(`第 ${idx + 1} 条（第 1 列）：单词「${w.word}」包含不支持的字符`);
    if (!w.meanings.length) return errors.push(`第 ${idx + 1} 条（第 2 列）：缺少中文释义（meaning 或 meanings），音标、词频可以留空`);
    words.push(w);
  });
  return { words, errors };
}

function showImportErrors(errors) {
  const box = $('importErrors');
  if (!errors.length) { box.innerHTML = ''; return; }
  box.innerHTML = errors.slice(0, 8).map((e) => `<div class="import-error">${esc(e)}</div>`).join('')
    + (errors.length > 8 ? `<div class="import-error">还有 ${errors.length - 8} 处问题，修正后重新上传即可。</div>` : '')
    + '<div class="empty-actions"><button class="btn tiny" type="button" data-retry-import>重新选择文件</button></div>';
}
const showImportOk = (html) => { $('importResult').innerHTML = `<div class="import-ok">${html}</div>`; };
const clearImportMessages = () => { $('importErrors').innerHTML = ''; $('importResult').innerHTML = ''; };
const audioCoverageLine = (words) => (ENV.audioCoverageLine ? ENV.audioCoverageLine(words) : Promise.resolve(''));

async function mergeImported(list, format) {
  let added = 0, replaced = 0, invalid = 0, hidden = 0, failed = 0;
  const seen = new Set(), toPersist = [];
  list.forEach((raw) => {
    const w = makeWord(Object.assign({}, raw, { origin: 'user', source: format }), 'user');
    if (!w || !w.meanings.length || seen.has(w.lower)) { invalid++; return; }
    if (isHiddenWord(w)) { hidden++; return; }
    seen.add(w.lower);
    const idx = userWords.findIndex((x) => x.lower === w.lower);
    w.createdAt = idx >= 0 ? userWords[idx].createdAt : Date.now();
    w.updatedAt = Date.now();
    if (idx >= 0) { userWords[idx] = w; replaced++; } else { userWords.push(w); added++; }
    toPersist.push(w);
  });
  for (const w of toPersist) { try { await DB.put('userWords', w); } catch (e) { failed++; } }
  if (failed) toastSaveFail();
  invalidateLib(); libLimit = Math.max(libLimit, CONFIG.pageSize); renderAll();
  return { added, replaced, invalid, hidden };
}

async function handleFile(file) {
  clearImportMessages();
  if (!file) return;
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  if (!['csv', 'json', 'txt', 'tsv'].includes(ext)) {
    showImportErrors([`文件类型 .${ext} 不支持：请上传 .csv、.tsv、.txt 或 .json 文件`]);
    track('import_fail', { format: ext, reason: 'unsupported' });
    return;
  }
  try {
    const text = await file.text();
    if (ext === 'txt' || ext === 'tsv') {
      const r = parseTXTWords(text);
      if (r.errors.length) showImportErrors(r.errors);
      if (r.listWords.length) { pasteList = { words: r.listWords.slice(), createdAt: Date.now() }; saveKV('pasteList', pasteList); }
      if (r.words.length) {
        const merged = await mergeImported(r.words, 'txt'), cover = await audioCoverageLine(r.words);
        showImportOk(`成功导入 ${merged.added + merged.replaced} 条（新增 ${merged.added}，覆盖 ${merged.replaced}）${merged.hidden ? `，跳过 ${merged.hidden} 条已屏蔽/已剔除的词` : ''}。${cover ? ` ${cover}` : ''}${r.listWords.length ? ` 另有 ${r.listWords.length} 个纯单词已存为「粘贴批次」，<button type="button" class="btn tiny" data-start-list>用这批词开始 →</button>` : ''}`);
        track('import_success', { format: 'txt', added: merged.added, replaced: merged.replaced });
        toast(`TXT 导入完成，共 ${merged.added + merged.replaced} 条`);
      } else if (r.listWords.length) {
        const cover = await audioCoverageLine(r.listWords);
        showImportOk(`纯词表命中 ${r.listWords.length} 个内置词${r.listUnknown.length ? `，未收录 ${r.listUnknown.length} 个已跳过` : ''}。${cover ? ` ${cover}` : ''}<button type="button" class="btn tiny" data-start-list>用这批词开始 →</button>`);
        syncPasteEntry(); toast(`识别到 ${r.listWords.length} 个词，可以开始练习`);
      } else {
        track('import_fail', { format: 'txt', errors: r.errors.length });
        if (!r.errors.length) showImportErrors(['没有解析到任何词条：每行「单词,释义」或直接粘贴纯单词列表']);
      }
      return;
    }
    const result = ext === 'csv' ? parseCSVWords(text) : parseJSONWords(text);
    if (result.errors.length) showImportErrors(result.errors);
    if (!result.words.length) { track('import_fail', { format: ext, errors: result.errors.length }); if (!result.errors.length) showImportErrors(['没有解析到任何词条']); return; }
    const merged = await mergeImported(result.words, ext), cover = await audioCoverageLine(result.words);
    const parts = [`成功导入 ${merged.added + merged.replaced} 条（新增 ${merged.added}，覆盖 ${merged.replaced}）`];
    if (merged.invalid) parts.push(`跳过 ${merged.invalid} 条重复或无效`);
    if (merged.hidden) parts.push(`跳过 ${merged.hidden} 条已屏蔽/已剔除的词`);
    if (result.errors.length) parts.push(`另有 ${result.errors.length} 条有问题已标红`);
    showImportOk(parts.join('，') + '。' + (cover ? ` ${cover}` : ''));
    track('import_success', { format: ext, added: merged.added, replaced: merged.replaced, errors: result.errors.length });
    toast(`导入完成，共 ${merged.added + merged.replaced} 条`);
  } catch (e) { showImportErrors([`读取文件失败：${e.message}`]); track('import_fail', { format: ext, reason: 'exception' }); }
}

/* ---------- 纯单词表：粘贴 / TXT ---------- */
const PASTE_TOKEN_RE = /[A-Za-z][A-Za-z'-]*/g;

function restorePasteWord(lower) {
  const hit = findWord(lower);
  if (hit) return hit;
  const candidates = [], add = (s) => { if (s && s.length >= 3) candidates.push(s); };
  if (/ies$|ied$/.test(lower)) add(lower.slice(0, -3) + 'y');
  if (/es$/.test(lower)) add(lower.slice(0, -2));
  if (/s$/.test(lower)) add(lower.slice(0, -1));
  ['ed', 'ing'].forEach((suf) => {
    if (lower.endsWith(suf)) { const b = lower.slice(0, -suf.length); add(b); add(b + 'e'); if (/(.)\1$/.test(b)) add(b.slice(0, -1)); }
  });
  for (const c of candidates) { const w = findWord(c); if (w) return w; }
  return null;
}

function resolvePasteList(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const matched = [], unknown = [], errors = [], seen = new Set(), resolved = new Set();
  let duplicates = 0, tokens = 0;
  lines.forEach((line, i) => {
    const found = line.match(PASTE_TOKEN_RE) || [];
    if (!found.length) { if (line.trim()) errors.push(`第 ${i + 1} 行：「${line.trim().slice(0, 24)}」不是英文单词，已跳过`); return; }
    found.forEach((rawToken) => {
      const t = rawToken.toLowerCase().replace(/^'+|'+$/g, '');
      if (t.length < 3) return;
      tokens++;
      if (seen.has(t)) { duplicates++; return; }
      seen.add(t);
      const w = restorePasteWord(t);
      if (w) { if (resolved.has(w.lower)) duplicates++; else { resolved.add(w.lower); matched.push(w.lower); } }
      else { unknown.push(t); errors.push(`第 ${i + 1} 行：「${rawToken}」内置词库未收录且没有释义，已跳过`); }
    });
  });
  return { matched, unknown, duplicates, errors, tokens };
}

function renderPastePreview() {
  const r = resolvePasteList($('pasteInput').value), btn = $('pasteStart');
  const hint = `识别 ${r.tokens} 个单词 · 内置可查 ${r.matched.length} · 未收录 ${r.unknown.length} · 重复已去重 ${r.duplicates}`;
  $('pastePreview').innerHTML = `<div class="paste-stat">${esc(hint)}</div>`
    + r.errors.slice(0, 3).map((e) => `<div class="import-error">${esc(e)}</div>`).join('')
    + (r.errors.length > 3 ? `<div class="import-error">还有 ${r.errors.length - 3} 处问题…</div>` : '');
  btn.disabled = !r.matched.length;
  btn.textContent = `开始练习（${r.matched.length} 词）`;
  return r;
}

let pasteTimer = null;
const onPasteInput = () => { clearTimeout(pasteTimer); pasteTimer = setTimeout(() => { try { renderPastePreview(); } catch (_) {} }, 280); };
const openImportModal = () => { if ($('importModal')) $('importModal').hidden = false; };
const closeImportModal = () => { if ($('importModal')) $('importModal').hidden = true; };
function openPasteModal() {
  $('pasteModal').hidden = false;
  if (!$('pasteInput').value && pasteList && pasteList.words.length) $('pasteInput').value = pasteList.words.join('\n');
  renderPastePreview();
  setTimeout(() => $('pasteInput').focus(), 60);
}
const closePasteModal = () => { $('pasteModal').hidden = true; };
function startPasteSession() {
  const r = resolvePasteList($('pasteInput').value);
  if (!r.matched.length) { toast('先粘贴至少一个内置词库里有的单词'); return; }
  pasteList = { words: r.matched.slice(), createdAt: Date.now() };
  saveKV('pasteList', pasteList); closePasteModal(); closeImportModal(); syncPasteEntry(); startSession('list', 'all');
}
function syncPasteEntry() {
  const resume = $('pasteResumeBtn');
  if (!resume) return;
  const n = pasteList && pasteList.words ? pasteList.words.length : 0;
  resume.hidden = !n; resume.textContent = `继续练上次粘贴的 ${n} 词`;
}

function parseTXTWords(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const errors = [], words = [], listWords = [], listUnknown = [], listSeen = new Set();
  lines.forEach((line, i) => {
    const src = line.trim();
    if (!src || src.startsWith('#') || (i === 0 && /^(word|单词)\s*[,，\t]/i.test(src))) return;
    const pair = /^([A-Za-z][A-Za-z' -]*?)[\t,，]\s*(.+)$/.exec(src);
    if (pair) {
      const rawWord = pair[1].trim(), meaning = pair[2].trim();
      if (!/^[a-zA-Z][a-zA-Z' -]*$/.test(rawWord)) return errors.push(`第 ${i + 1} 行第 1 列：单词「${rawWord}」包含不支持的字符`);
      if (!meaning) return errors.push(`第 ${i + 1} 行第 2 列：缺少中文释义`);
      words.push(makeWord({ word: rawWord, meaning }, 'user'));
      return;
    }
    const toks = src.match(PASTE_TOKEN_RE) || [];
    if (toks.length === 1) {
      const w = restorePasteWord(toks[0].toLowerCase());
      if (w) { if (!listSeen.has(w.lower)) { listSeen.add(w.lower); listWords.push(w.lower); } else errors.push(`第 ${i + 1} 行：「${toks[0]}」与前文重复，已只保留一次`); }
      else listUnknown.push(toks[0].toLowerCase());
    } else errors.push(`第 ${i + 1} 行：TXT 每行只支持「单词,释义」或一个纯单词（这一行识别到 ${toks.length} 个）`);
  });
  return { words, errors, listWords, listUnknown };
}

async function loadSampleLibrary() {
  clearImportMessages();
  const merged = await mergeImported(SAMPLE_WORDS, 'sample'), cover = await audioCoverageLine(SAMPLE_WORDS);
  showImportOk(`已载入示例词表 ${merged.added + merged.replaced} 条，可以直接去练习或筛选。${cover ? ` ${cover}` : ''}`);
  track('import_success', { format: 'sample', added: merged.added, replaced: merged.replaced });
  toast('示例词表已载入');
}

/* ---------- 词条编辑 ---------- */
let editingWord = null, modalReturnFocus = null;
function openWordModal(wordText) {
  modalReturnFocus = document.activeElement;
  editingWord = wordText || null;
  const w = wordText ? userWords.find((x) => x.lower === wordText.toLowerCase()) : null;
  $('modalTitle').textContent = w ? '编辑词条' : '新增词条';
  $('fWord').value = w ? w.word : '';
  $('fPos').value = w ? w.pos.join(',') : '';
  $('fMeanings').value = w ? w.meanings.join('；') : '';
  $('fPrefixes').value = w ? w.prefixes.join(',') : '';
  $('fSuffixes').value = w ? w.suffixes.join(',') : '';
  $('wordModal').hidden = false;
  setTimeout(() => $('fWord').focus(), 80);
}
function closeWordModal() {
  $('wordModal').hidden = true; editingWord = null;
  if (modalReturnFocus && modalReturnFocus.isConnected) modalReturnFocus.focus();
  modalReturnFocus = null;
}
async function handleWordForm(event) {
  event.preventDefault();
  const word = $('fWord').value.trim(), meanings = splitMeanings($('fMeanings').value);
  if (!word || !/^[a-zA-Z][a-zA-Z' -]*$/.test(word)) { toast('单词只能用英文字母、空格、连字符或撇号'); return; }
  if (!meanings.length) { toast('请填写中文释义'); return; }
  const original = editingWord ? userWords.find((x) => x.lower === editingWord.toLowerCase()) : null;
  if (original && original.lower !== word.toLowerCase()) { toast('暂不支持修改拼写：如需换词请删除后重新添加'); return; }
  const existing = userWords.find((x) => x.lower === word.toLowerCase());
  const obj = makeWord(Object.assign({}, original || {}, {
    word, meanings, pos: $('fPos').value, prefixes: $('fPrefixes').value, suffixes: $('fSuffixes').value,
    origin: 'user', source: 'manual', createdAt: existing ? existing.createdAt : Date.now(), updatedAt: Date.now()
  }), 'user');
  const idx = userWords.findIndex((x) => x.lower === obj.lower);
  if (idx >= 0) userWords[idx] = obj; else userWords.push(obj);
  let stored = true;
  try { await DB.put('userWords', obj); } catch (e) { stored = false; toastSaveFail(); }
  invalidateLib(); renderAll(); closeWordModal();
  if (stored) toast(idx >= 0 ? '已更新词条' : '已新增词条');
}
async function deleteUserWord(word) {
  if (!window.confirm(`确定删除「${word}」吗？`)) return;
  const lower = word.toLowerCase();
  await DB.del('userWords', lower);
  userWords = userWords.filter((x) => x.lower !== lower);
  invalidateLib(); renderAll(); toast('已删除');
}
async function clearUserWords() {
  if (!userWords.length) { toast('我的词库已经是空的'); return; }
  if (!window.confirm(`确定清空 ${userWords.length} 条自建词条吗？内置词库不受影响。`)) return;
  await DB.clear('userWords'); userWords = []; invalidateLib(); renderAll(); toast('我的词库已清空');
}

/* ---------- 设置与筛选 UI ---------- */
function buildFilterOptions() {
  const words = library(), posSet = new Set();
  words.forEach((w) => w.pos.forEach((p) => posSet.add(p)));
  const posHTML = '<option value="">全部词性</option>' + Array.from(posSet).sort().map((p) => `<option value="${esc(p)}">${esc(p)}${POS_LABELS[p] ? ' · ' + POS_LABELS[p] : ''}</option>`).join('');
  const letters = Array.from(new Set(words.map((w) => w.word[0].toLowerCase()))).sort();
  const letterHTML = '<option value="">全部字母</option>' + letters.map((l) => `<option value="${esc(l)}">${esc(l.toUpperCase())}</option>`).join('');
  [$('posSelect'), $('pickPosSelect')].forEach((sel) => { if (sel) sel.innerHTML = posHTML; });
  [$('letterSelect'), $('pickLetterSelect')].forEach((sel) => { if (sel) sel.innerHTML = letterHTML; });
  syncQuickFilterUI();
}
function syncQuickFilterUI() {
  [['searchInput', 'q'], ['pickSearchInput', 'q'], ['posSelect', 'pos'], ['pickPosSelect', 'pos'], ['letterSelect', 'letter'], ['pickLetterSelect', 'letter'], ['affixSearch', 'affixQ']]
    .forEach(([id, key]) => { const el = $(id); if (el && el.value !== (filters[key] || '')) el.value = filters[key] || ''; });
}
function syncSettingsUI() {
  [['#libModeSeg button', 'mode', settings.libMode], ['#directionSeg button', 'dir', settings.direction],
    ['#answerSeg button', 'answer', settings.answerType], ['#scopeSeg button', 'scope', pickerScope]]
    .forEach(([sel, attr, val]) => document.querySelectorAll(sel).forEach((b) => b.classList.toggle('active', b.dataset[attr] === val)));
  const listen = settings.direction === 'listen';
  document.querySelectorAll('#answerSeg button').forEach((b) => { b.disabled = listen; });
  $('answerSeg').classList.toggle('is-disabled', listen);
  $('countSelect').value = settings.count; $('dailyNewInput').value = settings.dailyNew; $('shuffleToggle').checked = !!settings.shuffle;
  if ($('hapticToggle')) $('hapticToggle').checked = settings.haptic !== false;
  if ($('includeSpellToggle')) $('includeSpellToggle').checked = settings.includeSpell !== false;
  if ($('showExamplesToggle')) $('showExamplesToggle').checked = !!settings.showExamples;
  if ($('pickerCount')) renderPickerState();
}
function renderAll() { invalidateLib(); renderHeader(); renderPractice(); renderLibrary(); renderWrong(); renderStats(); renderSession(); buildFilterOptions(); syncPasteEntry(); }
function clearAllFilters() { filters = { q: '', pos: '', letter: '', prefixes: new Set(), suffixes: new Set(), roots: new Set(), affixQ: '' }; libLimit = CONFIG.pageSize; syncQuickFilterUI(); renderAll(); }
function clearAllTags() { filters.prefixes.clear(); filters.suffixes.clear(); filters.roots.clear(); libLimit = CONFIG.pageSize; renderChips(); renderPickerState(); renderLibrary(); }
function toggleAffix(token, type) {
  const set = type === 'prefix' ? filters.prefixes : type === 'suffix' ? filters.suffixes : filters.roots;
  if (set.has(token)) set.delete(token); else set.add(token);
  libLimit = CONFIG.pageSize; renderChips(); renderPickerState(); renderLibrary();
}
const snapshotFilters = () => ({ prefixes: Array.from(filters.prefixes), suffixes: Array.from(filters.suffixes), roots: Array.from(filters.roots), pos: filters.pos, letter: filters.letter, q: filters.q });
function restoreFilters(snap) {
  if (!snap) return;
  filters.prefixes = new Set(snap.prefixes); filters.suffixes = new Set(snap.suffixes); filters.roots = new Set(snap.roots || []);
  filters.pos = snap.pos; filters.letter = snap.letter; filters.q = snap.q; filters.affixQ = '';
  libLimit = CONFIG.pageSize; syncQuickFilterUI();
}
function pruneFilters() {
  const preSet = new Set(), sufSet = new Set(), rootSet = new Set();
  library().forEach((w) => { w.prefixes.forEach((t) => preSet.add(t)); w.suffixes.forEach((t) => sufSet.add(t)); const rid = wordRootId(w); if (rid) rootSet.add(rid); });
  Array.from(filters.prefixes).forEach((t) => { if (!preSet.has(t)) filters.prefixes.delete(t); });
  Array.from(filters.suffixes).forEach((t) => { if (!sufSet.has(t)) filters.suffixes.delete(t); });
  Array.from(filters.roots).forEach((t) => { if (!rootSet.has(t)) filters.roots.delete(t); });
}
function setLibMode(mode) { settings.libMode = mode; saveSettings(); pruneFilters(); libLimit = CONFIG.pageSize; invalidateLib(); syncSettingsUI(); renderAll(); }

/* ---------- 词根与远端内容热更新 ---------- */
let rootsInfo = { source: 'builtin', version: '' };
async function loadRootContent(expectedVersion) {
  const builtin = (typeof ROOT_DATA !== 'undefined') ? ROOT_DATA : null;
  if (!rootData) rootData = builtin;
  if (!rootData) return false;
  rootsInfo = { source: rootData === builtin ? 'builtin' : 'remote', version: rootData.version || '' };
  if (!/^http/i.test(location.protocol) || (expectedVersion && rootData.version === expectedVersion)) return false;
  try {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 2500) : null;
    const res = await fetch(`./content/roots.json?_=${Date.now()}`, { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined });
    if (timer) clearTimeout(timer);
    if (!res.ok) return false;
    const data = await res.json();
    if (!data || !data.roots || !data.words) return false;
    rootData = data; rootsInfo = { source: 'remote', version: data.version || '' };
    return true;
  } catch (e) { return false; }
}

async function refreshRemoteContent() {
  if (!/^http/i.test(location.protocol)) return;
  try {
    const res = await fetch(`${CONFIG.contentUrl}?_=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return;
    const man = await res.json();
    if (!man) return;
    const rootsChanged = man.roots && man.roots.version ? await loadRootContent(man.roots.version) : false;
    if (!man.version || !Array.isArray(man.sources) || (contentInfo.source === 'remote' && contentInfo.version === man.version)) {
      if (rootsChanged) { invalidateLib(); renderAll(); }
      return;
    }
    const base = new URL(CONFIG.contentUrl, location.href), collected = [];
    for (const src of man.sources) {
      if (!src || !src.url) continue;
      try {
        const r = await fetch(new URL(src.url, base).href, { cache: 'no-store' });
        if (!r.ok) continue;
        const data = await r.json();
        (Array.isArray(data) ? data : (data.words || [])).forEach((raw) => {
          const w = makeWord(raw, 'remote');
          if (w && w.meanings.length) { w.source = 'remote'; w.origin = 'remote'; collected.push(w); }
        });
      } catch (e) {}
    }
    if (!collected.length) return;
    const prevSource = contentInfo.source, prevVersion = contentInfo.version;
    remoteWords = collected;
    contentInfo = { version: man.version, source: 'remote', updatedAt: new Date().toISOString(), count: collected.length };
    await DB.put('kv', { key: 'content', value: { version: man.version, fetchedAt: contentInfo.updatedAt, words: collected } });
    invalidateLib(); renderAll(); track('content_update', { version: man.version, count: collected.length });
    if (prevSource === 'remote' && prevVersion !== man.version) toast(`词库已更新至内容版本 ${man.version}`);
  } catch (e) {}
}

/* ---------- PWA / 引导 / 隐私 / 清除 ---------- */
let deferredPrompt = null;
function showUpdateBar() {
  if ($('updateBar')) return;
  const bar = document.createElement('div');
  bar.id = 'updateBar'; bar.className = 'update-bar';
  bar.innerHTML = '有新版本，<button type="button">点此刷新</button>';
  bar.querySelector('button').addEventListener('click', () => location.reload());
  document.body.appendChild(bar);
}
function setupPWA() {
  if ('serviceWorker' in navigator && /^https?:/.test(location.protocol)) {
    navigator.serviceWorker.register('./sw.js').then((reg) => {
      if (navigator.serviceWorker.controller) reg.update().catch(() => {});
      reg.addEventListener('updatefound', () => {
        const w = reg.installing;
        if (w) w.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) showUpdateBar(); });
      });
      document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
    }).catch(() => {});
    $('offlineNote').textContent = '离线可用';
  } else if (location.protocol === 'file:') $('offlineNote').textContent = '本地文件模式：可正常使用，离线安装需通过 http 访问';
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredPrompt = e; $('installBtn').hidden = false; });
  $('installBtn').addEventListener('click', async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    try { await deferredPrompt.userChoice; } catch (e) {}
    deferredPrompt = null; $('installBtn').hidden = true;
  });
  window.addEventListener('online', renderHeader);
  window.addEventListener('offline', renderHeader);
}

const ONBOARD_KEY = 'wd-onboarding-v1';
function onboardingSeen() { try { return localStorage.getItem(ONBOARD_KEY) === '1'; } catch (e) { return true; } }
const hasPracticeHistory = () => Object.keys(srsMap).length > 0 || (Array.isArray(events) && events.length > 0) || userWords.length > 0;
function maybeShowOnboarding() {
  if (onboardingSeen()) return;
  if (hasPracticeHistory()) { try { localStorage.setItem(ONBOARD_KEY, '1'); } catch (e) {} return; }
  if ($('onboardingModal')) $('onboardingModal').hidden = false;
}
function dismissOnboarding() { try { localStorage.setItem(ONBOARD_KEY, '1'); } catch (e) {} if ($('onboardingModal')) $('onboardingModal').hidden = true; }

function showStorageNotice() {
  const el = $('storageNotice');
  if (!el) return;
  el.hidden = DB.mode.current === 'idb';
  if (!el.hidden) el.textContent = '本地数据库不可用，已临时改用浏览器存储；清理站点数据会丢失进度，建议到「进度」页导出备份。';
}

async function refreshPrivacyInfo() {
  const el = $('privacyStorage');
  if (!el) return;
  if ($('privacyMaxEvents')) $('privacyMaxEvents').textContent = String(CONFIG.maxEvents);
  let cacheText = '离线缓存未启用';
  try {
    if ('caches' in window) {
      const keys = (await caches.keys()).filter((k) => k.startsWith(SHELL_CACHE_PREFIX));
      const version = (name) => Number(String(name).slice('wtp-shell-v'.length)) || 0;
      const newest = keys.sort((a, b) => version(a) - version(b)).pop();
      cacheText = newest ? `离线缓存 ${newest}` : '离线缓存未启用';
    }
  } catch (e) {}
  el.textContent = `${cacheText} · 应用版本 V${CONFIG.version}`;
}

let clearArmTimer = null;
function armClearData() {
  const btn = $('clearDataBtn');
  if (!btn) return;
  if (btn.dataset.armed === '1') { clearTimeout(clearArmTimer); clearAllLocalData(); return; }
  btn.dataset.armed = '1'; btn.classList.add('is-danger'); btn.textContent = '再点一次确认清除（离线缓存也会删）';
  clearArmTimer = setTimeout(() => { btn.dataset.armed = ''; btn.classList.remove('is-danger'); btn.textContent = '清除本机全部数据'; }, 5000);
}

async function clearAllLocalData() {
  const btn = $('clearDataBtn');
  if (btn) { btn.disabled = true; btn.textContent = '正在清除…'; }
  try {
    clearTimeout(kvTimer);
    for (const store of ['kv', 'userWords', 'srs', 'events']) await DB.clear(store);
    Object.keys(pendingKV).forEach((k) => delete pendingKV[k]);
    pendingSrs.clear();
    try {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && (k.startsWith('wtp.') || k.startsWith('wd-'))) keys.push(k); }
      keys.forEach((k) => localStorage.removeItem(k));
    } catch (e) {}
    stopAudioFile(); AUDIO.els.clear();
    if (ENV.clearMemoryAudio) ENV.clearMemoryAudio();
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys
        .filter((k) => k.startsWith(AUDIO_CACHE_PREFIX) || (ENV.clearShellOnWipe && k.startsWith(SHELL_CACHE_PREFIX)))
        .map((k) => caches.delete(k)));
    }
    location.reload();
  } catch (e) {
    if (btn) { btn.disabled = false; btn.classList.remove('is-danger'); btn.dataset.armed = ''; btn.textContent = '清除本机全部数据'; }
    toast('清除失败：' + (e && e.message ? e.message : e));
  }
}

/* ---------- 事件绑定 ---------- */
function bindEvents() {
  const on = (id, evt, fn) => { const el = $(id); if (el) el.addEventListener(evt, fn); };
  const onClick = (id, fn) => on(id, 'click', fn);
  const onSeg = (id, attr, fn) => onClick(id, (e) => { const b = e.target.closest(`button[data-${attr}]`); if (b) fn(b.dataset[attr], b); });
  const bindModalClose = (modalId, ids, onClose) => {
    const close = () => { if ($(modalId)) $(modalId).hidden = true; if (onClose) onClose(); };
    ids.forEach((id) => onClick(id, close));
    onClick(modalId, (e) => { if (e.target === $(modalId)) close(); });
    return close;
  };
  const flushDraft = () => { if (ENV.flushDraft) ENV.flushDraft(); };

  window.addEventListener('blur', clearPlayingState);
  window.addEventListener('pagehide', () => { flushDraft(); clearPlayingState(); flushKV().finally(releaseWriterLease); });
  window.addEventListener('beforeunload', (e) => {
    const unsaved = Object.keys(pendingKV).length > 0 || pendingSrs.size > 0 || !!(ENV.hasUnsaved && ENV.hasUnsaved());
    if (!unsaved) return;
    e.preventDefault(); e.returnValue = '仍有内容未保存'; return e.returnValue;
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) { flushDraft(); clearPlayingState(); stopSpeaking(); flushKV(); } });
  document.addEventListener('pointercancel', clearPlayingState, true);

  onClick('clearAudioCacheBtn', clearAudioCache);
  onClick('unblockBtn', undoBlockedFromSettings);
  onClick('exportMarksBtn', exportMarks);
  onClick('blockedList', (e) => { const b = e.target.closest('[data-unblock]'); if (b) restoreBlockedWord(b.dataset.unblock); });
  onClick('privacyOpenBtn', () => { if ($('privacyModal')) { $('privacyModal').hidden = false; refreshPrivacyInfo(); } });
  bindModalClose('privacyModal', ['privacyDone', 'closePrivacyModal']);
  onClick('clearDataBtn', armClearData);
  onClick('onboardSkip', dismissOnboarding);
  onClick('onboardStart', () => { dismissOnboarding(); startFromPicker(); });
  onClick('startPickerBtn', startFromPicker);
  onClick('cancelEditBtn', cancelPickerEdit);
  onClick('sessionFilterBar', openPickerForSession);
  onSeg('scopeSeg', 'scope', (v) => { pickerScope = v; syncSettingsUI(); renderPickerState(); });

  document.querySelectorAll('.nav-item, .tab-item').forEach((btn) => btn.addEventListener('click', () => {
    if (session && !session.finished && !sessionEditing) { toast('先结束本轮练习，再切换页面'); return; }
    if (sessionEditing) cancelPickerEdit();
    showView(btn.dataset.view);
  }));
  onClick('quitBtn', closeSession);

  onSeg('directionSeg', 'dir', (dir) => {
    if (dir === 'listen' && settings.includeSpell === false) { toast('请先开启「练习含拼写」'); return; }
    if (dir === 'listen' && !planHasPlayableAudio()) { toast('当前队列没有可播放的离线发音，听音拼写不可用'); return; }
    settings.direction = dir; saveSettings(); syncSettingsUI(); renderSession();
    toast({ en2zh: '已切换为英译中：看词，选/写中文', zh2en: '已切换为中译英：看释义，写英文', listen: '已切换为听音拼写：只播发音，不显示原词' }[dir] || '已切换方向');
  });
  onSeg('answerSeg', 'answer', (v) => { settings.answerType = v; saveSettings(); syncSettingsUI(); });
  onSeg('libModeSeg', 'mode', setLibMode);

  on('countSelect', 'change', (e) => { settings.count = e.target.value; saveSettings(); renderPickerState(); });
  on('dailyNewInput', 'change', (e) => {
    const n = Math.max(0, Math.min(DAILY_NEW_MAX, Math.round(Number(e.target.value) || 0)));
    settings.dailyNew = Number.isFinite(Number(e.target.value)) ? n : 10;
    e.target.value = settings.dailyNew; saveSettings(); renderPractice(); syncSettingsUI();
  });
  on('shuffleToggle', 'change', (e) => { settings.shuffle = e.target.checked; saveSettings(); });
  on('hapticToggle', 'change', (e) => { settings.haptic = !!e.target.checked; saveSettings(); });
  on('includeSpellToggle', 'change', (e) => {
    settings.includeSpell = !!e.target.checked;
    if (!settings.includeSpell && settings.direction === 'listen') { settings.direction = 'en2zh'; toast('已关闭拼写：听音拼写回落为英译中'); }
    saveSettings(); syncSettingsUI(); syncListenAvailability();
  });
  on('showExamplesToggle', 'change', (e) => {
    settings.showExamples = !!e.target.checked; saveSettings();
    const refresh = () => { if (session) renderSession(); renderLibrary(); };
    if (settings.showExamples && !EXAMPLE_BANK.loaded) loadExamplesContent().then(refresh); else refresh();
  });

  let searchTimer = null;
  const bindQuickFilter = (id, key, debounce) => {
    const el = $(id);
    if (!el) return;
    const apply = () => { filters[key] = el.value; libLimit = CONFIG.pageSize; syncQuickFilterUI(); renderChips(); renderPickerState(); renderLibrary(); };
    if (debounce) el.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(apply, 120); });
    else el.addEventListener('change', apply);
  };
  ['searchInput', 'pickSearchInput'].forEach((id) => bindQuickFilter(id, 'q', true));
  ['posSelect', 'pickPosSelect'].forEach((id) => bindQuickFilter(id, 'pos', false));
  ['letterSelect', 'pickLetterSelect'].forEach((id) => bindQuickFilter(id, 'letter', false));

  let affixSearchTimer = null;
  on('affixSearch', 'input', (e) => {
    clearTimeout(affixSearchTimer);
    const value = e.target.value;
    affixSearchTimer = setTimeout(() => { filters.affixQ = value; renderChips(); }, 120);
  });
  document.querySelectorAll('.chip-row, .affix-selected').forEach((el) => el.addEventListener('click', (e) => {
    if (e.target.closest('[data-clear-affix]')) return clearAllTags();
    const more = e.target.closest('[data-expand]');
    if (more) { affixExpanded[more.dataset.expand] = !affixExpanded[more.dataset.expand]; renderChips(); return; }
    const chip = e.target.closest('[data-affix]');
    if (chip) toggleAffix(chip.dataset.affix, chip.dataset.type);
  }));

  onClick('pickClearFilters', clearAllFilters);
  onClick('clearFilters', clearAllFilters);
  onClick('libStartBtn', () => {
    if (filtersActive() && filteredWords().length) startSession('filter', 'all');
    else { showView('practice'); toast(filtersActive() ? '当前筛选没有命中词' : '在练词页按分类选词，或切到全库开始'); }
  });
  onClick('pickerEmpty', async (e) => {
    const btn = e.target.closest('[data-picker-action]');
    if (!btn) return;
    const act = btn.dataset.pickerAction;
    if (act === 'clear-affix') clearAllTags();
    else if (act === 'clear-all') clearAllFilters();
    else if (act === 'library') showView('library');
    else if (act === 'sample') await loadSampleLibrary();
  });
  onClick('rootDrill', (e) => {
    const chip = e.target.closest('[data-root]');
    if (chip) { startDrill(chip.dataset.root); return; }
    const act = e.target.closest('[data-root-action]');
    if (act && act.dataset.rootAction === 'library') { showView('library'); openImportModal(); }
    else if (act && act.dataset.rootAction === 'all') startSession('library', settings.count);
  });
  onClick('loadMoreBtn', () => { libLimit += CONFIG.pageSize; renderLibrary(); });
  onClick('libraryGrid', (e) => {
    const emptyAct = e.target.closest('[data-empty-action]');
    if (emptyAct) {
      const a = emptyAct.dataset.emptyAction;
      if (a === 'clear') clearAllFilters(); else if (a === 'practice') showView('practice'); else if (a === 'import') { showView('library'); openImportModal(); }
      return;
    }
    const blockLib = e.target.closest('[data-block-lib]');
    if (blockLib) return markNotNeeded(blockLib.dataset.blockLib);
    const edit = e.target.closest('[data-edit]');
    if (edit) return openWordModal(edit.dataset.edit);
    const del = e.target.closest('[data-del]');
    if (del) deleteUserWord(del.dataset.del);
  });
  onClick('wrongList', (e) => {
    const retry = e.target.closest('[data-retry]');
    if (retry) return startSessionForWord(retry.dataset.retry);
    const rm = e.target.closest('[data-remove-wrong]');
    if (rm) { removeWrong(rm.dataset.removeWrong.toLowerCase()); renderWrong(); renderStats(); toast('已移出错题本'); }
  });
  onClick('retryAllWrong', () => startSession('wrong', 'all'));
  onClick('clearWrong', () => {
    if (!wrongBook.length) { toast('错题本已经是空的'); return; }
    wrongBook = []; saveWrong(); todayRec().wrongTotal = 0; saveKV('daily', daily); renderWrong(); renderStats(); toast('错题本已清空');
  });

  onClick('importBtn', () => { showView('library'); openImportModal(); });
  onClick('addWordBtn', () => openWordModal(''));
  bindModalClose('wordModal', ['closeModal', 'cancelModal'], () => { editingWord = null; });
  on('wordForm', 'submit', handleWordForm);
  on('fileInput', 'change', (e) => { handleFile(e.target.files && e.target.files[0]); e.target.value = ''; });
  onClick('filePickBtn', () => $('fileInput').click());
  onClick('importErrors', (e) => { if (e.target.closest('[data-retry-import]')) $('fileInput').click(); });
  const dz = $('dropZone');
  if (dz) {
    ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('over'); }));
    ['dragleave', 'dragend'].forEach((ev) => dz.addEventListener(ev, () => dz.classList.remove('over')));
    dz.addEventListener('drop', (e) => { e.preventDefault(); dz.classList.remove('over'); const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; if (f) handleFile(f); });
  }
  onClick('csvTemplateBtn', () => downloadFile('单词词表模板.csv', CSV_TEMPLATE, 'text/csv;charset=utf-8'));
  onClick('jsonExampleBtn', () => downloadFile('单词词表示例.json', JSON_EXAMPLE, 'application/json'));
  onClick('loadSampleBtn', loadSampleLibrary);
  onClick('clearUserBtn', clearUserWords);
  onClick('pasteFromPanelBtn', openPasteModal);
  bindModalClose('importModal', ['importModalDone', 'closeImportModal']);

  const closeFilterModal = (apply) => {
    if ($('filterModal')) $('filterModal').hidden = true;
    if (!apply) { restoreFilters(filterModalSnapshot); syncQuickFilterUI(); }
    renderChips(); renderPickerState(); renderLibrary();
  };
  onClick('filterOpenBtn', () => { filterModalSnapshot = snapshotFilters(); if ($('filterModal')) $('filterModal').hidden = false; });
  onClick('filterModalApply', () => closeFilterModal(true));
  ['filterModalCancel', 'closeFilterModal'].forEach((id) => onClick(id, () => closeFilterModal(false)));
  onClick('filterModal', (e) => { if (e.target === $('filterModal')) closeFilterModal(false); });

  const openSettings = () => {
    if ($('settingsModal')) $('settingsModal').hidden = false;
    refreshBlockedUI(); refreshAudioCacheStat();
    if (ENV.onOpenSettings) ENV.onOpenSettings();
  };
  onClick('settingsOpenBtn', openSettings);
  onClick('settingsGearBtn', openSettings);
  bindModalClose('settingsModal', ['settingsModalDone', 'closeSettingsModal']);

  onClick('copyBriefBtn', () => {
    const box = $('aiBrief');
    if (!box) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(box.value).then(() => toast('提示词已复制')).catch(() => { box.select(); toast('复制失败，已选中提示词，按 Command+C'); });
    } else { box.select(); toast('已选中提示词，按 Command+C 复制'); }
  });
  onClick('pasteResumeBtn', () => startSession('list', 'all'));
  on('pasteInput', 'input', onPasteInput);
  onClick('pasteStart', startPasteSession);
  bindModalClose('pasteModal', ['pasteCancel', 'closePasteModal']);
  onClick('importResult', (e) => { if (e.target.closest('[data-start-list]')) startSession('list', 'all'); });

  onClick('analyticsBtn', () => { $('analyticsPanel').hidden = !$('analyticsPanel').hidden; });
  onClick('exportBtn', exportProgress);
  onClick('importBackupBtn', () => $('backupInput').click());
  on('backupInput', 'change', (e) => handleBackupFile(e.target.files && e.target.files[0]));
  bindModalClose('backupModal', ['closeBackupModal', 'backupCancel'], () => { pendingBackup = null; });
  onClick('backupConfirm', async () => {
    if (!pendingBackup) return;
    const b = pendingBackup; pendingBackup = null; $('backupModal').hidden = true; $('backupConfirm').disabled = true;
    try { await applyBackup(b); }
    catch (e) {
      $('backupConfirm').disabled = false;
      const msg = '恢复中断：' + (e && e.message ? e.message : e) + '。可重新导入同一个备份。';
      $('backupMsg').textContent = msg; toast(msg);
    }
  });
  on('endpointInput', 'change', (e) => { settings.endpoint = e.target.value.trim(); saveSettings(); renderStats(); });
  on('reportToggle', 'change', (e) => { settings.report = e.target.checked; if (settings.report && !settings.endpoint) toast('先填写上报端点'); saveSettings(); renderStats(); });
  onClick('flushBtn', flushAnalytics);

  const sessionActions = {
    'next-stage': advanceStage, 'submit-guess': submitGuess, 'skip-guess': skipGuess,
    'submit-recall': submitRecall, 'give-up': giveUp, 'next-card': nextCard,
    'block-word': blockCurrentWord, restart: restartSession, 'close-session': closeSession,
    'speak-word': (btn) => { const c = currentCard(); if (c) { setPlayingState(btn, 8000); speakWord(c.word.word).finally(clearPlayingState); } },
    'play-audio': (btn) => { const c = currentCard(); if (c) { setPlayingState(btn, 8000); playListenAudio(c).finally(clearPlayingState); } },
    'listen-to-recall': () => { const c = currentCard(); if (c) switchListenToRecall(c, '已改为看释义拼写'); },
    'go-wrong': () => { closeSession(); showView('data'); setTimeout(() => $('wrongCard').scrollIntoView({ behavior: motionReduced() ? 'auto' : 'smooth', block: 'start' }), 150); }
  };
  onClick('sessionBody', (e) => {
    const rateBtn = e.target.closest('[data-rate]');
    if (rateBtn) {
      settings.listenRate = Number(rateBtn.dataset.rate) === 0.8 ? 0.8 : 1; saveSettings();
      document.querySelectorAll('.listen-rate [data-rate]').forEach((b) => b.classList.toggle('active', Number(b.dataset.rate) === settings.listenRate));
      const c = currentCard();
      if (c) { const pb = document.querySelector('.listen-play'); if (pb) setPlayingState(pb, 8000); playListenAudio(c).finally(clearPlayingState); }
      return;
    }
    const choice = e.target.closest('[data-choice]');
    if (choice) return selectChoice(Number(choice.dataset.choice));
    const btn = e.target.closest('[data-action]');
    if (btn && sessionActions[btn.dataset.action]) sessionActions[btn.dataset.action](btn);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if ($('wordModal') && !$('wordModal').hidden) return closeWordModal();
      if ($('filterModal') && !$('filterModal').hidden) {
        $('filterModal').hidden = true;
        if (sessionEditing) { cancelPickerEdit(); renderChips(); }
        else closeFilterModal(false);
        return;
      }
      for (const id of ['settingsModal', 'pasteModal', 'importModal', 'backupModal']) {
        if ($(id) && !$(id).hidden) { $(id).hidden = true; if (id === 'backupModal') pendingBackup = null; return; }
      }
    }
    if (!session || e.isComposing) return;
    const modalOpen = ['settingsModal', 'wordModal', 'importModal', 'filterModal', 'pasteModal', 'backupModal', 'privacyModal'].some((id) => $(id) && !$(id).hidden);
    if (modalOpen && e.target && e.target.id !== 'guessInput' && e.target.id !== 'recallInput') return;
    const tag = e.target && e.target.tagName;
    if ((tag === 'INPUT' && e.target.id !== 'guessInput' && e.target.id !== 'recallInput') || tag === 'TEXTAREA' || tag === 'SELECT') return;
    const card = currentCard();
    if (!card) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      const st = cardStage(card);
      if (st === 'guess') submitGuess();
      else if (st === 'recall' || st === 'listen') submitRecall();
      else if (st === 'result') nextCard();
      else advanceStage();
    } else if (/^[1-4]$/.test(e.key) && cardStage(card) === 'guess' && card.method === 'choice') {
      e.preventDefault(); selectChoice(Number(e.key) - 1);
    }
  });

  if (ENV.onBindEvents) ENV.onBindEvents();
}

function startReviewSet(words) {
  if (!Array.isArray(words) || !words.length) return;
  const list = [], seen = new Set();
  words.forEach((item) => {
    const raw = typeof item === 'string' ? item : item && item.word, key = String(raw || '').trim().toLowerCase();
    if (!key || seen.has(key) || isHiddenWord(key)) return;
    const w = findWord(key) || makeWord({ word: String(raw).trim(), meanings: [String((item && item.zh) || '').trim() || '（复习词）'] }, 'user');
    if (w) { seen.add(key); list.push(w); }
  });
  if (!list.length) { toast('这些复习词暂时不在词库里'); return; }
  stopSpeaking(); lastAudioKey = '';
  session = {
    source: 'sceneReview', reviewWords: list, countMode: 'all', direction: settings.direction,
    filtersSnapshot: snapshotFilters(), queue: list.map(makeCard), index: 0, total: list.length,
    correct: 0, answered: 0, streakNow: 0, bestStreak: 0, startedAt: Date.now(), finished: false
  };
  sessionEditing = false;
  track('practice_start', { source: 'sceneReview', total: list.length, direction: settings.direction });
  renderSession(); showView('practice');
}

function startSessionForWord(word) {
  if (isHiddenWord(String(word))) return;
  const w = findWord(String(word).toLowerCase()) || makeWord({ word, meanings: ['（词条已删除，仅保留错题记录）'] }, 'user');
  if (!w) return;
  stopSpeaking(); lastAudioKey = '';
  session = {
    source: 'wrong', countMode: 'single', direction: settings.direction === 'listen' && !hasPlayableAudio(w) ? 'en2zh' : settings.direction,
    filtersSnapshot: snapshotFilters(), queue: [makeCard(w)], index: 0, total: 1,
    correct: 0, answered: 0, streakNow: 0, bestStreak: 0, startedAt: Date.now(), finished: false
  };
  track('practice_start', { source: 'wrong', countMode: 'single', total: 1, direction: settings.direction, word: w.word });
  sessionEditing = false; renderSession(); showView('practice');
}

/* ---------- 启动与主题 ---------- */
function applyTheme(theme, persist) {
  const t = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = t;
  if (persist) { try { localStorage.setItem('wd-theme', t); } catch (e) {} }
  const toggle = $('themeToggle');
  if (toggle) { const label = t === 'dark' ? '切到白天' : '切到晚上'; toggle.setAttribute('aria-label', label); toggle.title = label; }
  if ($('themeColorMeta')) $('themeColorMeta').setAttribute('content', t === 'dark' ? '#141713' : '#f2efe7');
  if ($('colorSchemeMeta')) $('colorSchemeMeta').setAttribute('content', t);
}

function initTheme() {
  applyTheme(document.documentElement.dataset.theme || 'light', false);
  if ($('themeToggle')) $('themeToggle').addEventListener('click', () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark', true));
  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    if (mq.addEventListener) mq.addEventListener('change', (e) => {
      let saved = null;
      try { saved = localStorage.getItem('wd-theme'); } catch (err) {}
      if (!saved) applyTheme(e.matches ? 'dark' : 'light', false);
    });
  }
}

function initScrollbarHint() {
  const root = document.documentElement;
  let hideTimer = null;
  const flash = () => { root.classList.add('edge-near'); clearTimeout(hideTimer); hideTimer = setTimeout(() => root.classList.remove('edge-near'), 1000); };
  window.addEventListener('mousemove', (e) => { clearTimeout(hideTimer); root.classList.toggle('edge-near', window.innerWidth - e.clientX <= 64); }, { passive: true });
  window.addEventListener('scroll', flash, { passive: true });
  document.addEventListener('mouseleave', () => root.classList.remove('edge-near'));
}

async function init() {
  if (ENV.bind) {
    ENV.bind({
      AUDIO, audioKey, esc, makeWord, invalidateLib, renderAll, track, toast,
      saveKV, flushKV, DB, findWord, isHiddenWord, startAudioEl, playViaWebAudio,
      stopAudioFile, refreshAudioCacheStat, startReviewSet
    });
  }
  initTheme();
  initScrollbarHint();
  await loadState();
  showStorageNotice();
  await loadRootContent(typeof ROOT_DATA !== 'undefined' ? ROOT_DATA.version : '');
  await loadSensitiveContent();
  buildFilterOptions();
  bindEvents();
  syncSettingsUI();
  refreshAudioCacheStat();
  refreshBlockedUI();
  renderAll();
  showView('practice', { scroll: false });
  maybeShowOnboarding();
  if (ENV.loadIndex) ENV.loadIndex().then(() => { syncListenAvailability(); if (currentCard()) renderSession(); }).catch(() => null);
  if (settings.showExamples) loadExamplesContent().then(() => { if (settings.showExamples) renderAll(); }).catch(() => null);
  track('app_open', { db: DB.mode.current, version: CONFIG.version });
  setupPWA();
  refreshRemoteContent();
  probeVoice().catch(() => null);
  if (new URLSearchParams(location.search).get('action') === 'review') setTimeout(() => startSession('review', 'all'), 250);

  const wtp = {
    get session() { return session; }, get settings() { return settings; }, get library() { return library(); },
    get pasteList() { return pasteList; }, get builtinCount() { return BUILTIN.length; },
    get rawCoreCount() { return typeof RAW_CORE_WORDS !== 'undefined' ? RAW_CORE_WORDS.length : 0; },
    get coreWords() { return typeof RAW_CORE_WORDS !== 'undefined' ? RAW_CORE_WORDS.slice() : []; },
    get curatedWords() { return RAW_WORDS.slice(); }, resolvePasteList, parseTXTWords,
    get srsMap() { return srsMap; }, get wrongBook() { return wrongBook; }, get events() { return events; },
    get daily() { return daily; }, get contentInfo() { return contentInfo; }, get rootsInfo() { return rootsInfo; },
    get rootData() { return rootData; }, get features() { return { listenDictation: FEATURES.listenDictation }; },
    wordExamples, examplesHTML, EXAMPLE_BANK, rootEntry, drillRoots, startDrill, startSessionForWord,
    get voice() { return { status: VOICE.status, voice: VOICE.voice ? VOICE.voice.name : '', unlocked: VOICE.unlocked, error: VOICE.lastError }; },
    probeVoice, forceVoiceStatus(s) { VOICE.status = s; VOICE.forced = true; persistVoiceProbe(); }, speak: speakWord,
    startSession, parseCSVWords, parseJSONWords, renderSession, gradeEnglish, buildChoices,
    get sensitive() { return { loaded: SENSITIVE.loaded, count: SENSITIVE.words.size, removed: Array.from(SENSITIVE.removed) }; },
    isSensitiveWord, isDistractorSafe, isHiddenWord, isUnsafeMeaningText: isSubstringUnsafeMeaning, meaningsOverlap, spellingTooClose,
    blockWord: addBlockedWord, unblockLast: undoBlockedWord, get blockedWords() { return Array.from(blockedWords); },
    buildProgressPayload, renderAll, todaySnapshot, parseBackup, applyBackup, DB, get stats() { return stats; }
  };
  if (ENV.extendWtp) ENV.extendWtp(wtp);
  window.__wtp = wtp;
  if (ENV.onBootReady) ENV.onBootReady();
}

function showInitError(e) {
  const msg = e && e.message ? e.message : String(e);
  document.body.insertAdjacentHTML('beforeend', `<div class="card init-error-card"><b>初始化失败（V${esc(CONFIG.version)}）</b><p>${esc(msg)}</p><div class="empty-actions"><button class="btn tiny" type="button" id="initRetryBtn">重试</button><button class="btn tiny ghost" type="button" id="initCopyBtn">复制错误信息</button></div></div>`);
  $('initRetryBtn').addEventListener('click', () => location.reload());
  $('initCopyBtn').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(`单词练习台 V${CONFIG.version}\n${msg}\n${navigator.userAgent}`); toast('错误信息已复制'); }
    catch (err) { toast('复制失败，请手动记录：' + msg); }
  });
}

init().catch(showInitError);
})();
