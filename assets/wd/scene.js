/* =========================================================
   单词翻译练习台 · 长期场景库（Word Desk 插件增强）
   ---------------------------------------------------------
   场景是长期资产：每背完一轮，新词按语义并入已有场景，
   对话跟着场景走，不按轮次隔离。

   - 新数据只写 sceneLibrary.v1；旧 scenePractice.v1/v2 只读迁移，
     原样保留，不删除、不改写。
   - 迁移/读取失败时进入只读，禁止覆盖写，UI 明示并允许重试。
   - 对话、草稿、复习集都只留在页面 IndexedDB；插件和桥不落盘。
   - 视觉沿用「书桌与词典」设计令牌，不另起一套风格。
   ========================================================= */
(() => {
'use strict';

const LIB_KEY = 'sceneLibrary.v1';
const LIB_VERSION = 1;
const LEGACY_V2_KEY = 'scenePractice.v2';
const LEGACY_V1_KEY = 'scenePractice.v1';
// 一次分组最多新建几个场景；已有场景不算在内。
const MAX_NEW_SCENES = 6;
// 发给模型的已有场景上限，避免长库把提示词撑爆。
const PROMPT_MAX_SCENES = 60;
const PROMPT_WORDS_PER_SCENE = 12;
// The bridge caps every single message at 4000 chars (client + Host). A prompt
// must be built to fit that cap, or the tail — where the new words live — is
// silently sliced off and the model never sees them.
const PROMPT_USER_BUDGET = 3600;

const $ = (sel, root) => (root || document).querySelector(sel);
const esc = (v) => String(v == null ? '' : v)
  .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const str = (v) => (typeof v === 'string' ? v.trim() : '');
const bridge = () => (window.WordDeskBridge && typeof window.WordDeskBridge.ask === 'function')
  ? window.WordDeskBridge : null;
const clone = (value) => (value && typeof value === 'object')
  ? JSON.parse(JSON.stringify(value))
  : value;

const state = {
  root: null,
  isHomeScene: false,
  epoch: 0,
  mode: 'list',        // 'list' | 'round'
  roundKey: '',
  mergedRoundKey: '',
  batchWords: [],
  activeSceneId: '',
  explain: null,
  explainWord: '',
  lastExplainWord: '',
  // 整句“换个说法”：和词层面的讲解分开存、分开渲染。
  rephrase: null,          // { intent, intro, alternatives: [{ en, note }] }
  rephraseInput: '',
  rephraseOpen: false,
  rephraseClosing: false,
  rephraseFresh: false,
  rephraseIntent: '',
  lastRephraseIntent: '',
  // 发送「填入并发送」的那一条时置真，让复习集知道这个词是换讲法救回来的。
  rephraseSending: false,
  // 「填入」后原样发送的替代表达同样算换讲法救回来的。
  rephraseFilled: '',
  // 卡词轻提示：只在草稿像“卡住”时出现，可单独收起。
  hintDismissed: '',
  hintClosing: false,
  busyKind: '',        // '' | 'group' | 'organize' | 'chat' | 'explain' | 'rephrase' | 'read'
  error: '',
  errorKind: '',       // '' | 'group' | 'organize' | 'chat' | 'explain' | 'rephrase'
  notice: '',
  draft: '',
  hydrated: true,
  scrollToBottom: false,
  jumpTop: false,
  focusInput: false,
  confirmOrganize: false,
  organizePreview: null,
  retryNotice: false,
  retryNoticeKind: '',   // 'format' | 'network'：重试原因，提示文案据此区分
  readBlocked: false,
  storageFails: 0,
  storageError: '',
  legacyUpdate: null,   // { sigs, newMessages, newWords }
  libraryExpanded: false
};

/* 上一次画出来的界面阶段，用来判断“换屏”这一状态变化是否需要入场动画 */
let lastRenderedScreen = null;

function screenKey() {
  if (state.readBlocked) return 'blocked';
  if (!state.hydrated) return 'loading';
  if (state.busyKind === 'group') return 'grouping';
  if (state.activeSceneId) return 'chat:' + state.activeSceneId;
  return 'list';
}

const cache = {
  loaded: false,
  readState: 'pending', // 'pending' | 'ok' | 'failed'
  readError: '',
  dirty: false,         // memory changed but not confirmed written
  writeSeq: 0,
  library: null
};
let persistChain = Promise.resolve();
let noticeTimer = null;
let draftTimer = null;
let rephraseCloseTimer = null;
let hintCloseTimer = null;
let hintCheckTimer = null;
const boundRoots = new WeakSet();
let homeListEl = null;
let homePanelEl = null;
let homeRootEl = null;
let homeBound = false;
// 对话是独立一层：场景列表留在首页，进入对话后只显示对话本身。
let layerEl = null;
let layerBodyEl = null;
let layerTitleEl = null;
let layerOpen = false;
let launcherHostEl = null;

/* ---------- 下一轮复习集（独立 key，绝不改写 scenePractice.*） ---------- */

const REVIEW_KEY = 'sceneReview.v1';
const REVIEW_VERSION = 1;
let reviewEl = null;
let reviewBound = false;
let reviewChain = Promise.resolve();

const review = {
  loaded: false,
  readState: 'pending', // 'pending' | 'ok' | 'failed'
  readError: '',
  items: [],            // [{ word, zh, scene, sceneId, at }]
  dirty: false,
  saveError: false
};

function normalizeReview(saved) {
  if (saved == null) return [];
  if (typeof saved !== 'object' || Array.isArray(saved)) return null;
  if (saved.version !== REVIEW_VERSION || !Array.isArray(saved.items)) return null;
  return saved.items
    .filter((it) => it && typeof it.word === 'string' && it.word.trim())
    .map((it) => ({
      word: it.word.trim(),
      zh: typeof it.zh === 'string' ? it.zh : '',
      scene: typeof it.scene === 'string' ? it.scene : '',
      sceneId: typeof it.sceneId === 'string' ? it.sceneId : '',
      at: Number(it.at) || 0
    }));
}

async function loadReview() {
  const api = store();
  if (!api) {
    review.readState = 'failed';
    review.readError = 'store-not-ready';
    review.loaded = false;
    return review;
  }
  try {
    const items = normalizeReview(await api.get(REVIEW_KEY));
    if (!items) {
      review.readState = 'failed';
      review.readError = 'unrecognized-format';
      review.loaded = false;
      return review;
    }
    review.items = items;
    review.readState = 'ok';
    review.readError = '';
    review.loaded = true;
  } catch (e) {
    review.readState = 'failed';
    review.readError = String((e && e.message) || e || 'read-failed');
    review.loaded = false;
  }
  return review;
}

async function saveReview(items) {
  const api = store();
  // 读失败禁写：不在读不到旧数据时覆盖复习集。
  if (!api || review.readState !== 'ok') { review.dirty = true; return false; }
  try {
    const ok = await api.set(REVIEW_KEY, {
      version: REVIEW_VERSION,
      updatedAt: Date.now(),
      items: Array.isArray(items) ? items : review.items
    });
    if (ok === false) {
      review.dirty = true;
      review.saveError = true;
      return false;
    }
    review.dirty = false;
    review.saveError = false;
    return true;
  } catch (e) {
    review.dirty = true;
    review.saveError = true;
    return false;
  }
}

// 常见不规则词形：去/买/孩子等不能靠加 s/ed 命中，靠这张表补上。
const IRREGULAR_FORMS = {
  be: ['am', 'is', 'are', 'was', 'were', 'been'], go: ['went', 'gone'], do: ['did', 'done'],
  have: ['has', 'had'], make: ['made'], take: ['took', 'taken'], get: ['got', 'gotten'],
  come: ['came'], see: ['saw', 'seen'], know: ['knew', 'known'], think: ['thought'],
  say: ['said'], tell: ['told'], give: ['gave', 'given'], find: ['found'], feel: ['felt'],
  leave: ['left'], bring: ['brought'], buy: ['bought'], eat: ['ate', 'eaten'],
  drink: ['drank', 'drunk'], run: ['ran'], write: ['wrote', 'written'],
  speak: ['spoke', 'spoken'], break: ['broke', 'broken'], choose: ['chose', 'chosen'],
  drive: ['drove', 'driven'], fall: ['fell', 'fallen'], fly: ['flew', 'flown'],
  forget: ['forgot', 'forgotten'], hear: ['heard'], keep: ['kept'], lose: ['lost'],
  meet: ['met'], pay: ['paid'], ride: ['rode', 'ridden'], sell: ['sold'], send: ['sent'],
  sing: ['sang', 'sung'], sit: ['sat'], sleep: ['slept'], spend: ['spent'],
  stand: ['stood'], swim: ['swam', 'swum'], teach: ['taught'], understand: ['understood'],
  wear: ['wore', 'worn'], win: ['won'], child: ['children'], man: ['men'],
  woman: ['women'], person: ['people'], foot: ['feet'], tooth: ['teeth'],
  mouse: ['mice'], goose: ['geese'], life: ['lives'], knife: ['knives'],
  leaf: ['leaves'], wife: ['wives'], half: ['halves'], shelf: ['shelves'],
  wolf: ['wolves']
};

function wordForms(w) {
  // Only generate forms that are actually spelled this way in English:
  // "+es" only after a sibilant/o, "+d" only after a silent e. Blindly adding
  // both made "car" match "card"/"cares" and inflated the said-count.
  const forms = new Set([w, w + 's', w + 'ed', w + 'ing']);
  if (/[^aeiou]y$/.test(w)) {
    const stem = w.slice(0, -1);
    forms.add(stem + 'ies');
    forms.add(stem + 'ied');
  }
  if (/e$/.test(w)) {
    forms.add(w + 'd');
    forms.add(w.slice(0, -1) + 'ing');
  }
  if (/(s|x|z|ch|sh|o)$/.test(w)) forms.add(w + 'es');
  (IRREGULAR_FORMS[w] || []).forEach((f) => forms.add(f));
  return Array.from(forms);
}

/** Whole-word match, tolerating inflections and common irregular forms. */
function usedInText(text, word) {
  const w = String(word || '').trim().toLowerCase();
  if (!w) return false;
  const raw = String(text || '').toLowerCase();
  if (!raw) return false;
  const forms = wordForms(w).sort((a, b) => b.length - a.length);
  const pattern = forms
    .map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'))
    .join('|');
  return new RegExp('(^|[^a-z])(?:' + pattern + ')(?=$|[^a-z])', 'i').test(raw);
}

function userTextOf(scene, ownOnly) {
  const chat = scene && Array.isArray(scene.chats) ? scene.chats : [];
  return chat.filter((m) => m && m.role === 'user' && str(m.text)
    && (!ownOnly || !m.viaRephrase))
    .map((m) => m.text).join(' \n ');
}

function sceneSaidCount(scene) {
  if (!scene || !Array.isArray(scene.words)) return 0;
  const text = userTextOf(scene, true);
  if (!text) return 0;
  return scene.words.reduce((n, w) => n + (usedInText(text, w.word) ? 1 : 0), 0);
}

function sceneTotal(scene) {
  return scene && Array.isArray(scene.words) ? scene.words.length : 0;
}

function sceneComplete(scene) {
  const total = sceneTotal(scene);
  return total > 0 && sceneSaidCount(scene) >= total;
}

function sceneEngaged(scene) {
  return !!(scene && (sceneHasDialog(scene) || scene.rephrased));
}

function sceneHasDialog(scene) {
  if (!scene || !Array.isArray(scene.chats)) return false;
  return scene.chats.some((m) => m && (m.role === 'user'
    || (m.role === 'assistant' && !m.opening)));
}

/**
 * Words the user did not manage to say on their own. A scene counts as
 * practised when the user sent anything (even a rephrase alternative) or asked
 * for a rephrase at all. Words that only appeared in a rephrase-sent sentence
 * still count: the teacher supplied that expression, not the user.
 */
function unspokenFromLibrary() {
  const out = [];
  if (!cache.library) return out;
  cache.library.scenes.forEach((scene) => {
    if (!sceneEngaged(scene)) return;
    const ownText = userTextOf(scene, true);
    (scene.words || []).forEach((w) => {
      if (!usedInText(ownText, w.word)) {
        out.push({
          word: w.word,
          zh: str(w.zh),
          scene: str(scene.title),
          sceneId: scene.id,
          at: Date.now()
        });
      }
    });
  });
  return out;
}

function mergeReviewItems(list) {
  const map = new Map();
  list.forEach((it) => {
    const key = String(it.word || '').toLowerCase();
    if (!key) return;
    const prev = map.get(key);
    if (!prev || (Number(it.at) || 0) >= (Number(prev.at) || 0)) map.set(key, it);
  });
  return Array.from(map.values()).sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
}

/** Recompute unspoken words across the whole library into the review set. */
async function syncReview() {
  if (!cache.library) return;
  // 场景数据读失败时不重算复习集：不把“读不到”当成空库覆盖旧集。
  if (cache.readState !== 'ok' || state.readBlocked) return;
  if (!review.loaded) await loadReview();
  if (review.readState !== 'ok') return; // read failure: write nothing
  const fresh = unspokenFromLibrary();
  const earlier = new Map();
  review.items.forEach((it) => {
    const key = String(it.word || '').toLowerCase();
    if (key) earlier.set(key, Number(it.at) || 0);
  });
  fresh.forEach((it) => {
    const old = earlier.get(String(it.word).toLowerCase());
    if (old) it.at = old;
  });
  const merged = mergeReviewItems(fresh);
  if (JSON.stringify(merged) === JSON.stringify(review.items)) {
    refreshReview();
    return;
  }
  // 只有写成功才更新内存和界面，避免“看起来清了、刷新又回来”。
  const ok = await saveReview(merged);
  if (ok) review.items = merged;
  refreshReview();
}

function queueSyncReview() {
  reviewChain = reviewChain.then(syncReview, () => {});
  return reviewChain;
}

async function clearReview(words) {
  if (!Array.isArray(words) || !words.length) return;
  if (!review.loaded) await loadReview();
  if (review.readState !== 'ok') return;
  const drop = new Set(words.map((w) => String(w || '').trim().toLowerCase()).filter(Boolean));
  const next = review.items.filter((it) => !drop.has(it.word.toLowerCase()));
  if (next.length === review.items.length) { refreshReview(); return; }
  const ok = await saveReview(next);
  if (ok) review.items = next;
  refreshReview();
}

function refreshReview() {
  if (!reviewEl) return;
  if (review.readState === 'failed') {
    reviewEl.hidden = false;
    reviewEl.innerHTML = `<div class="scene-review-bar is-muted" data-review-bar>
      <span class="scene-resume-kicker">下一轮复习</span>
      <span class="scene-resume-meta">复习集暂时读不到，未改写旧数据</span>
      <button class="btn ghost tiny" type="button" data-review="retry">重试</button>
    </div>`;
    return;
  }
  if (!review.items.length) {
    reviewEl.hidden = true;
    reviewEl.innerHTML = '';
    return;
  }
  const shown = review.items.slice(0, 6);
  reviewEl.hidden = false;
  reviewEl.innerHTML = `<div class="scene-review-bar" data-review-bar>
    <div class="scene-review-main">
      <span class="scene-resume-kicker">下一轮复习</span>
      <b class="scene-resume-title">还有 ${review.items.length} 个词没说出口</b>
      <span class="scene-review-words">${shown.map((it) => `<span class="scene-word"><b>${esc(it.word)}</b>${it.zh ? `<span>${esc(it.zh)}</span>` : ''}</span>`).join('')}${review.items.length > shown.length ? '<span class="scene-review-more">…</span>' : ''}</span>
    </div>
    ${review.saveError ? '<button class="btn ghost tiny" type="button" data-review="save">重试保存</button>' : ''}
    <button class="btn tiny" type="button" data-review="start">练这 ${review.items.length} 个词</button>
  </div>`;
}

async function mountReview(container) {
  if (!container) return;
  reviewEl = container;
  if (!reviewBound) {
    reviewBound = true;
    container.addEventListener('click', (event) => {
      const btn = event.target && event.target.closest ? event.target.closest('[data-review]') : null;
      if (!btn) return;
      if (btn.dataset.review === 'retry') {
        loadReview().then(refreshReview);
        return;
      }
      if (btn.dataset.review === 'save') {
        saveReview(review.items).then(() => refreshReview());
        return;
      }
      if (btn.dataset.review === 'start') {
        const words = review.items.map((it) => ({ word: it.word, zh: it.zh }));
        window.dispatchEvent(new CustomEvent('worddesk:review-start', { detail: { words } }));
      }
    });
  }
  if (!review.loaded) await loadReview();
  refreshReview();
}

/* ---------- 页面侧存储（唯一真源仍是页面 IndexedDB） ---------- */

function store() {
  const api = window.WordDeskStore;
  return api && typeof api.get === 'function' && typeof api.set === 'function' ? api : null;
}

function newId(prefix) {
  return prefix + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

function messageSig(m) {
  return [m && m.role, m && m.text, (m && m.zh) || '',
    JSON.stringify((m && m.correction) || null),
    m && m.viaRephrase ? '1' : '', m && m.opening ? 'o' : ''].join('\u0001');
}

function normalizeWords(list) {
  const out = [];
  const seen = new Set();
  (Array.isArray(list) ? list : []).forEach((item) => {
    const word = typeof item === 'string' ? item : item && item.word;
    const zh = typeof item === 'string' ? '' : item && item.zh;
    const key = String(word || '').trim().toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({ word: String(word).trim(), zh: str(zh) });
  });
  return out;
}

function normalizeTitle(title) {
  return String(title || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function wordKey(word) {
  return String(word || '').trim().toLowerCase();
}

/** Stable stringify for old-data signatures (object key order must not matter). */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(value).sort()
    .map((key) => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}';
}

function hashString(input) {
  const text = String(input == null ? '' : input);
  let h1 = 0x811c9dc5;
  let h2 = 5381;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 16777619);
    h2 = Math.imul(h2, 33) ^ code;
  }
  return ((h1 >>> 0).toString(16).padStart(8, '0'))
    + ((h2 >>> 0).toString(16).padStart(8, '0'))
    + ':' + text.length;
}

function legacySig(raw) {
  if (raw == null) return null;
  try { return hashString(stableStringify(raw)); } catch (e) { return 'unreadable'; }
}

function emptyLibrary() {
  return {
    version: LIB_VERSION,
    updatedAt: 0,
    scenes: [],
    migration: {
      doneAt: 0,
      sources: { v1: null, v2: null },
      sceneMap: {},
      dismissed: {}
    }
  };
}

function normalizeMessage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.role !== 'user' && raw.role !== 'assistant') return null;
  const text = str(raw.text);
  if (!text) return null;
  const out = {
    id: str(raw.id),
    role: raw.role,
    text,
    zh: str(raw.zh)
  };
  if (raw.opening) out.opening = true;
  if (raw.viaRephrase) out.viaRephrase = true;
  if (raw.correction && typeof raw.correction === 'object' && !Array.isArray(raw.correction)) {
    const correction = {
      original: str(raw.correction.original),
      fixed: str(raw.correction.fixed),
      note: str(raw.correction.note)
    };
    if (correction.fixed || correction.original || correction.note) out.correction = correction;
  }
  return out;
}

/**
 * Accept only the library shape this module writes. Anything else is a read
 * failure, never an "empty library" that could be written over.
 */
function normalizeLibrary(saved) {
  if (saved == null) return null;
  if (typeof saved !== 'object' || Array.isArray(saved)) return null;
  if (saved.version !== LIB_VERSION || !Array.isArray(saved.scenes)) return null;
  if (!saved.migration || typeof saved.migration !== 'object'
    || Array.isArray(saved.migration)) return null;
  const out = emptyLibrary();
  out.updatedAt = Number(saved.updatedAt) || 0;
  out.migration.doneAt = Number(saved.migration.doneAt) || 0;
  ['v1', 'v2'].forEach((key) => {
    const value = saved.migration.sources && saved.migration.sources[key];
    out.migration.sources[key] = typeof value === 'string' ? value : null;
  });
  if (saved.migration.sceneMap && typeof saved.migration.sceneMap === 'object'
    && !Array.isArray(saved.migration.sceneMap)) {
    Object.keys(saved.migration.sceneMap).forEach((key) => {
      const value = saved.migration.sceneMap[key];
      if (typeof value === 'string' && value) out.migration.sceneMap[key] = value;
    });
  }
  if (saved.migration.dismissed && typeof saved.migration.dismissed === 'object'
    && !Array.isArray(saved.migration.dismissed)) {
    ['v1', 'v2'].forEach((key) => {
      const value = saved.migration.dismissed[key];
      out.migration.dismissed[key] = typeof value === 'string' ? value : null;
    });
  }
  const ids = new Set();
  const titles = new Set();
  const words = new Set();
  for (let i = 0; i < saved.scenes.length; i += 1) {
    const raw = saved.scenes[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const id = str(raw.id);
    const title = str(raw.title);
    if (!id || !title || ids.has(id)) return null;
    const titleKey = normalizeTitle(title);
    if (!titleKey || titles.has(titleKey)) return null;
    ids.add(id);
    titles.add(titleKey);
    if (!Array.isArray(raw.words) || !Array.isArray(raw.chats)) return null;
    const scene = {
      id,
      title,
      desc: str(raw.desc),
      opening: str(raw.opening),
      words: [],
      chats: [],
      draft: str(raw.draft),
      rephrased: !!raw.rephrased,
      createdAt: Number(raw.createdAt) || 0,
      updatedAt: Number(raw.updatedAt) || 0,
      lastAt: Number(raw.lastAt) || 0,
      parkedDrafts: []
    };
    for (let j = 0; j < raw.words.length; j += 1) {
      const item = raw.words[j];
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const key = wordKey(item.word);
      const label = str(item.word);
      if (!key || !label || words.has(key)) return null;
      words.add(key);
      scene.words.push({ word: label, zh: str(item.zh) });
    }
    const chatIds = new Set();
    for (let j = 0; j < raw.chats.length; j += 1) {
      const msg = normalizeMessage(raw.chats[j]);
      if (!msg || !msg.id || chatIds.has(msg.id)) return null;
      chatIds.add(msg.id);
      scene.chats.push(msg);
    }
    if (Array.isArray(raw.parkedDrafts)) {
      raw.parkedDrafts.forEach((entry) => {
        if (!entry || typeof entry !== 'object') return;
        const text = str(entry.text);
        if (text) scene.parkedDrafts.push({ text, at: Number(entry.at) || 0 });
      });
    }
    out.scenes.push(scene);
  }
  return out;
}

/* ---------- 旧数据只读迁移 ---------- */

function normalizeLegacyScene(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = str(raw.id);
  if (!id) return null;
  return {
    id,
    title: str(raw.title) || '未命名场景',
    desc: str(raw.desc),
    opening: str(raw.opening),
    words: normalizeWords(raw.words),
    chats: Array.isArray(raw.chats)
      ? raw.chats.map(normalizeMessage).filter(Boolean)
      : []
  };
}

function normalizeLegacySession(raw, fallbackKey) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!Array.isArray(raw.scenes) || !raw.scenes.length) return null;
  const scenes = [];
  for (let i = 0; i < raw.scenes.length; i += 1) {
    const scene = normalizeLegacyScene(raw.scenes[i]);
    if (!scene) return null;
    scenes.push(scene);
  }
  const chats = {};
  if (raw.chats && typeof raw.chats === 'object' && !Array.isArray(raw.chats)) {
    Object.keys(raw.chats).forEach((id) => {
      const list = Array.isArray(raw.chats[id]) ? raw.chats[id] : [];
      chats[id] = list.map(normalizeMessage).filter(Boolean);
    });
  }
  const drafts = {};
  if (raw.drafts && typeof raw.drafts === 'object' && !Array.isArray(raw.drafts)) {
    Object.keys(raw.drafts).forEach((id) => {
      const value = str(raw.drafts[id]);
      if (value) drafts[id] = value;
    });
  }
  const rephraseScenes = {};
  if (raw.rephraseScenes && typeof raw.rephraseScenes === 'object'
    && !Array.isArray(raw.rephraseScenes)) {
    Object.keys(raw.rephraseScenes).forEach((id) => {
      if (raw.rephraseScenes[id]) rephraseScenes[id] = Number(raw.rephraseScenes[id]) || 1;
    });
  }
  return {
    key: str(raw.key) || str(fallbackKey),
    scenes,
    chats,
    drafts,
    rephraseScenes,
    updatedAt: Number(raw.updatedAt) || 0
  };
}

function isV2Store(raw) {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw) && raw.version === 2
    && !!raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions);
}

/**
 * Validate and flatten the two old stores. Any unknown version or broken shape
 * throws: the caller turns that into a read failure, never an empty library.
 * The v1 key is accepted in both shapes the old module ever wrote: a single
 * session record, or a mirror of the v2 store (it wrote both on some installs).
 */
function collectLegacySessions(v2Raw, v1Raw) {
  const sessions = [];
  if (v2Raw != null) {
    if (!isV2Store(v2Raw)) throw new Error('legacy-v2-format');
    Object.keys(v2Raw.sessions).forEach((key) => {
      const record = normalizeLegacySession(v2Raw.sessions[key], key);
      if (!record) throw new Error('legacy-v2-format');
      sessions.push({ source: 'v2', key: record.key || key, record });
    });
  }
  if (v1Raw != null) {
    if (isV2Store(v1Raw)) {
      // Old installs mirrored the v2 store into the v1 key. Read it too: an
      // old tab may have appended messages there. Folding dedupes by signature.
      Object.keys(v1Raw.sessions).forEach((key) => {
        const record = normalizeLegacySession(v1Raw.sessions[key], key);
        if (!record) throw new Error('legacy-v1-format');
        sessions.push({ source: 'v1', key: record.key || key, record });
      });
    } else {
      if (typeof v1Raw !== 'object' || Array.isArray(v1Raw)) {
        throw new Error('legacy-v1-format');
      }
      const record = normalizeLegacySession(v1Raw, v1Raw.key);
      if (!record || !record.key) throw new Error('legacy-v1-format');
      // Keep v1 even when v2 has the same session: an old tab may still append
      // messages there. folding dedupes identical messages by signature, so the
      // duplicate record does not double anything.
      sessions.push({ source: 'v1', key: record.key, record });
    }
  }
  sessions.sort((a, b) => {
    if (a.key === b.key && a.source !== b.source) return a.source === 'v2' ? -1 : 1;
    return (a.record.updatedAt || 0) - (b.record.updatedAt || 0);
  });
  return sessions;
}

function legacySigs(v2Raw, v1Raw) {
  return { v2: legacySig(v2Raw), v1: legacySig(v1Raw) };
}

function sceneIdForTitle(lib, title) {
  const base = 'sc-' + hashString('title:' + normalizeTitle(title)).split(':')[0];
  let id = base;
  let n = 2;
  while (lib.scenes.some((scene) => scene.id === id)) {
    id = base + '-' + n;
    n += 1;
  }
  return id;
}

function findSceneByTitle(lib, title) {
  const key = normalizeTitle(title);
  if (!key) return null;
  return lib.scenes.find((scene) => normalizeTitle(scene.title) === key) || null;
}

function legacyMessageId(source, sessionKey, sceneId, index) {
  return 'mig-' + hashString(source + '|' + sessionKey + '|' + sceneId).split(':')[0]
    + '-' + index;
}

function legacyMapKey(source, sessionKey, sceneId) {
  return source + '|' + sessionKey + '|' + sceneId;
}

function makeScene(fields) {
  return {
    id: fields.id,
    title: fields.title,
    desc: str(fields.desc),
    opening: str(fields.opening),
    words: [],
    chats: [],
    draft: str(fields.draft),
    rephrased: !!fields.rephrased,
    createdAt: fields.createdAt || Date.now(),
    updatedAt: fields.updatedAt || Date.now(),
    lastAt: fields.lastAt || 0,
    parkedDrafts: Array.isArray(fields.parkedDrafts) ? fields.parkedDrafts : []
  };
}

function addWordToScene(lib, owned, scene, word, zh) {
  const key = wordKey(word);
  if (!key) return false;
  if (owned.has(key)) {
    const owner = owned.get(key);
    if (owner === scene.id && !scene.words.some((w) => wordKey(w.word) === key)) {
      scene.words.push({ word: str(word), zh: str(zh) });
      return true;
    }
    return false;
  }
  scene.words.push({ word: str(word), zh: str(zh) });
  owned.set(key, scene.id);
  return true;
}

function ownedWords(lib) {
  const map = new Map();
  lib.scenes.forEach((scene) => {
    scene.words.forEach((w) => {
      const key = wordKey(w.word);
      if (key && !map.has(key)) map.set(key, scene.id);
    });
  });
  return map;
}

/**
 * Fold legacy sessions into a library. Append-only: message ids keep a retry
 * from duplicating, identical system openings collapse, and a word that already
 * has a home is never added a second time.
 */
function foldSessions(lib, sessions, opts) {
  const initial = !!(opts && opts.initial);
  const owned = ownedWords(lib);
  const report = {
    sessions: sessions.length,
    scenes: 0,
    addedMessages: 0,
    addedWords: 0,
    duplicateWords: 0,
    collapsedOpenings: 0,
    parkedDrafts: 0,
    keptScenes: 0
  };
  sessions.forEach((session) => {
    const record = session.record;
    record.scenes.forEach((oldScene) => {
      const mapKey = legacyMapKey(session.source, session.key, oldScene.id);
      const mappedId = lib.migration.sceneMap[mapKey] || '';
      let target = mappedId ? lib.scenes.find((scene) => scene.id === mappedId) : null;
      const oldChat = Array.isArray(record.chats[oldScene.id]) ? record.chats[oldScene.id] : [];
      const oldHasDialog = oldChat.some((m) => m && (m.role === 'user'
        || (m.role === 'assistant' && !m.opening)));
      if (!target && mappedId && !initial && !oldHasDialog) {
        // The scene was dissolved by an explicit "整理场景"; an old tab has no
        // conversation in it, so do not resurrect just its words.
        return;
      }
      if (!target && mappedId) {
        // A conversation exists in a scene that was dissolved: restore it under
        // its old id so no message disappears.
        target = makeScene({
          id: mappedId,
          title: oldScene.title,
          desc: oldScene.desc,
          opening: oldScene.opening,
          createdAt: Number(record.updatedAt) || Date.now(),
          updatedAt: Number(record.updatedAt) || Date.now(),
          lastAt: Number(record.updatedAt) || 0
        });
        lib.scenes.push(target);
        report.scenes += 1;
      }
      if (!target) target = findSceneByTitle(lib, oldScene.title);
      if (!target) {
        target = makeScene({
          id: sceneIdForTitle(lib, oldScene.title),
          title: oldScene.title,
          desc: oldScene.desc,
          opening: oldScene.opening,
          createdAt: Number(record.updatedAt) || Date.now(),
          updatedAt: Number(record.updatedAt) || Date.now(),
          lastAt: Number(record.updatedAt) || 0
        });
        lib.scenes.push(target);
        report.scenes += 1;
      }
      if (!lib.migration.sceneMap[mapKey]) {
        lib.migration.sceneMap[mapKey] = target.id;
      }
      oldScene.words.forEach((word) => {
        if (addWordToScene(lib, owned, target, word.word, word.zh)) {
          report.addedWords += 1;
        } else {
          report.duplicateWords += 1;
        }
      });
      // v1 has no message ids: dedupe its prefix by signature multiset, so a
      // still-open old tab can append new messages without duplicating the old
      // ones. v2 messages carry stable ids and are simply skipped on re-read.
      const sigCounts = new Map();
      target.chats.forEach((m) => {
        const sig = messageSig(m);
        sigCounts.set(sig, (sigCounts.get(sig) || 0) + 1);
      });
      oldChat.forEach((message, index) => {
        const id = legacyMessageId(session.source, session.key, oldScene.id, index);
        if (message.opening && target.chats.some((m) => m.opening && m.text === message.text)) {
          report.collapsedOpenings += 1;
          return;
        }
        if (session.source === 'v1') {
          const sig = messageSig(message);
          const count = sigCounts.get(sig) || 0;
          if (count > 0) {
            sigCounts.set(sig, count - 1);
            return;
          }
        } else if (target.chats.some((m) => m.id === id)) {
          return;
        }
        target.chats.push(Object.assign({}, message, { id }));
        const pushedSig = messageSig(message);
        sigCounts.set(pushedSig, (sigCounts.get(pushedSig) || 0) + 1);
        report.addedMessages += 1;
      });
      const oldDraft = str(record.drafts[oldScene.id]);
      if (oldDraft) {
        if (!target.draft) {
          target.draft = oldDraft;
        } else if (target.draft !== oldDraft
          && !target.parkedDrafts.some((entry) => entry.text === oldDraft)) {
          target.parkedDrafts.push({ text: oldDraft, at: Number(record.updatedAt) || Date.now() });
          report.parkedDrafts += 1;
        }
      }
      if (record.rephraseScenes[oldScene.id]) target.rephrased = true;
      const stamp = Number(record.updatedAt) || Date.now();
      target.lastAt = Math.max(Number(target.lastAt) || 0, stamp);
      target.updatedAt = Math.max(Number(target.updatedAt) || 0, stamp);
    });
  });
  lib.scenes.forEach((scene) => {
    if (sceneHasDialog(scene) || scene.rephrased) report.keptScenes += 1;
  });
  return report;
}

function buildLibraryFromLegacy(sessions, sigs) {
  const lib = emptyLibrary();
  lib.migration.sources = { v1: sigs.v1 || null, v2: sigs.v2 || null };
  lib.migration.doneAt = Date.now();
  lib.migration.dismissed = { v1: null, v2: null };
  const report = foldSessions(lib, sessions, { initial: true });
  lib.updatedAt = Date.now();
  return { lib, report };
}

/**
 * An old tab may still be alive and writing scenePractice.* after the first
 * migration. If its signature changed, surface a one-time prompt and let the
 * user merge incrementally (append-only, same mapping rules).
 */
function patchLegacyUpdate(lib, sessions, sigs) {
  const sources = lib.migration.sources || { v1: null, v2: null };
  const dismissed = lib.migration.dismissed || { v1: null, v2: null };
  let changed = false;
  ['v1', 'v2'].forEach((key) => {
    const current = sigs[key] || null;
    if (!current) return;
    if (current !== (sources[key] || null) && current !== (dismissed[key] || null)) changed = true;
  });
  if (!changed) {
    state.legacyUpdate = null;
    return;
  }
  const preview = clone(lib);
  const report = foldSessions(preview, sessions, { initial: false });
  state.legacyUpdate = {
    sigs: { v1: sigs.v1 || null, v2: sigs.v2 || null },
    newMessages: report.addedMessages,
    newWords: report.addedWords,
    scenes: report.scenes
  };
}

/* ---------- 读取、写入 ---------- */

async function loadLibrary(force) {
  if (cache.loaded && !force) return cache;
  const api = store();
  if (!api) {
    cache.readState = 'failed';
    cache.readError = 'store-not-ready';
    cache.loaded = false;
    return cache;
  }
  try {
    const libRaw = await api.get(LIB_KEY);
    // Old keys are read every time so a still-open old tab is noticed. A read
    // error here must not be mistaken for "no old data": it blocks writes.
    const v2Raw = await api.get(LEGACY_V2_KEY);
    const v1Raw = await api.get(LEGACY_V1_KEY);
    const sigs = legacySigs(v2Raw, v1Raw);
    const sessions = collectLegacySessions(v2Raw, v1Raw);
    if (libRaw == null) {
      const built = buildLibraryFromLegacy(sessions, sigs);
      cache.library = built.lib;
      cache.readState = 'ok';
      cache.readError = '';
      cache.loaded = true;
      cache.dirty = true;
      state.legacyUpdate = null;
      if (sessions.length) {
        state.notice = `已把旧版场景并入场景库：${built.lib.scenes.length} 个场景，对话原样保留。`;
        await persistLibrary();
        queueSyncReview();
      }
    } else {
      const lib = normalizeLibrary(libRaw);
      if (!lib) throw new Error('unrecognized-format');
      cache.library = lib;
      cache.readState = 'ok';
      cache.readError = '';
      cache.loaded = true;
      patchLegacyUpdate(lib, sessions, sigs);
    }
    state.readBlocked = false;
  } catch (e) {
    // Read failure is its own state: never pretend this is an empty library.
    cache.readState = 'failed';
    cache.readError = String((e && e.message) || e || 'read-failed');
    cache.loaded = false;
    state.readBlocked = true;
  }
  return cache;
}

function persistLibrary() {
  const api = store();
  if (!api) return Promise.resolve(false);
  if (!cache.library) return Promise.resolve(false);
  // Never write over data we could not read.
  if (cache.readState !== 'ok') {
    cache.dirty = true;
    return Promise.resolve(false);
  }
  const data = clone(cache.library);
  data.updatedAt = Date.now();
  const seq = ++cache.writeSeq;
  cache.dirty = true;
  persistChain = persistChain.then(async () => {
    // Re-check at commit time: a snapshot queued while reads were healthy must
    // not land after a later forced read failed. Also skip a snapshot that has
    // already been superseded (e.g. a pagehide flush wrote newer data), so a
    // delayed/retried write can never overwrite the fresher copy.
    if (cache.readState !== 'ok') { cache.dirty = true; return; }
    if (seq !== cache.writeSeq) return;
    const target = store();
    if (!target) return;
    try {
      const ok = await target.set(LIB_KEY, data);
      if (seq === cache.writeSeq) cache.dirty = ok === false;
    } catch (e) {
      if (seq === cache.writeSeq) cache.dirty = true;
    }
    if (seq === cache.writeSeq) clearUnsavedNotice();
  }, () => {});
  return persistChain;
}

/**
 * Synchronous "save right now": used when the page is being hidden/closed, so
 * the last few hundred ms of typing are not lost while the normal debounce is
 * still waiting. Returns true when the write was handed off; dirty is only
 * cleared once the store confirms it, so hasUnsaved() stays truthful.
 */
function flushNow() {
  if (draftTimer) { clearTimeout(draftTimer); draftTimer = null; }
  const api = store();
  if (!api || !cache.library) return false;
  if (cache.readState !== 'ok') {
    cache.dirty = true;
    return false;
  }
  const seq = ++cache.writeSeq;
  cache.dirty = true;
  try {
    // 和 persistLibrary 一样刷新 updatedAt，否则切后台时写出去的是上一次的时间戳
    const data = clone(cache.library);
    data.updatedAt = Date.now();
    const pending = api.set(LIB_KEY, data);
    if (pending && typeof pending.then === 'function') {
      pending.then((ok) => {
        if (seq !== cache.writeSeq) return;
        cache.dirty = ok === false;
        clearUnsavedNotice();
      }, () => {
        if (seq === cache.writeSeq) cache.dirty = true;
      });
    }
    return true;
  } catch (e) {
    return false;
  }
}

async function retryRead() {
  if (state.busyKind) return;
  // The draft typed while reads were paused only lives in memory. Carry it back
  // onto its scene once reads recover, but never overwrite a draft the disk
  // already has — the on-disk copy wins on conflict.
  const draftSceneId = state.activeSceneId;
  const draftText = str(state.draft);
  state.busyKind = 'read';
  state.error = '';
  state.errorKind = '';
  renderAll();
  await loadLibrary(true);
  state.busyKind = '';
  if (cache.readState === 'ok') {
    state.readBlocked = false;
    if (state.activeSceneId && !activeScene()) {
      state.activeSceneId = '';
      state.draft = '';
    }
    if (draftSceneId && draftText) {
      const scene = cache.library.scenes.find((item) => item.id === draftSceneId);
      if (scene && !str(scene.draft)) {
        scene.draft = draftText;
        persistLibrary();
      }
      // Show what actually survived: the carried draft, or the disk copy when
      // the two conflicted (disk wins).
      if (scene) state.draft = str(scene.draft);
    }
    if (state.legacyUpdate) {
      // Keep the prompt visible; nothing is written until the user confirms.
      state.notice = '旧版数据有更新，确认后才会并入。';
    }
    // A round that could not be grouped during a read failure is picked up here:
    // once the library is readable again, merge its words instead of dropping them.
    if (state.roundKey && state.roundKey !== state.mergedRoundKey && state.batchWords.length) {
      state.mergedRoundKey = state.roundKey;
      await mergeBatch(state.batchWords);
    }
  } else {
    state.readBlocked = true;
  }
  renderAll();
}

/* ---------- 场景库模型 ---------- */

function scenesSorted() {
  if (!cache.library) return [];
  return cache.library.scenes.slice().sort((a, b) => {
    const diff = (Number(b.lastAt) || 0) - (Number(a.lastAt) || 0);
    if (diff) return diff;
    return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
  });
}

function activeScene() {
  if (!cache.library) return null;
  return cache.library.scenes.find((scene) => scene.id === state.activeSceneId) || null;
}

function ensureChat(scene) {
  if (!Array.isArray(scene.chats)) scene.chats = [];
  if (!scene.chats.length) {
    const opening = scene.opening || 'Hi! Let’s practice this scene. Ready?';
    scene.chats.push({
      id: newId('m-'),
      role: 'assistant',
      text: opening,
      zh: '',
      opening: true
    });
  }
  return scene.chats;
}

function chatMessages(scene, chat) {
  const messages = [{ role: 'system', text: chatSystemPrompt(scene) }];
  chat.slice(-20).forEach((m) => {
    if (m.role !== 'user' && m.role !== 'assistant') return;
    if (!str(m.text)) return;
    messages.push({ role: m.role, text: m.text });
  });
  return messages;
}

function chatTranscript(scene) {
  const chat = ensureChat(scene);
  return chat.slice(-6).filter((m) => str(m.text))
    .map((m) => `${m.role === 'user' ? '我' : '对方'}: ${m.text}`).join('\n');
}

function clip(text, max) {
  const t = str(text);
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

function touchScene(scene, at) {
  const stamp = Number(at) || Date.now();
  scene.lastAt = Math.max(Number(scene.lastAt) || 0, stamp);
  scene.updatedAt = Math.max(Number(scene.updatedAt) || 0, Date.now());
}

function sceneByWord(word) {
  const key = wordKey(word);
  if (!cache.library || !key) return null;
  return cache.library.scenes.find((scene) =>
    scene.words.some((w) => wordKey(w.word) === key)) || null;
}

function timeLabel(at) {
  const ts = Number(at) || 0;
  if (!ts) return '还没聊过';
  const date = new Date(ts);
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  const pad = (n) => String(n).padStart(2, '0');
  if (sameDay) return `今天 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (date.getFullYear() === yesterday.getFullYear()
    && date.getMonth() === yesterday.getMonth() && date.getDate() === yesterday.getDate()) {
    return '昨天';
  }
  const diff = now.getTime() - ts;
  if (diff > 0 && diff < 7 * 24 * 3600 * 1000) return `${Math.floor(diff / (24 * 3600 * 1000))} 天前`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/* ---------- 提示词 ---------- */

function promptSceneList(lib) {
  const scenes = scenesSorted().slice(0, PROMPT_MAX_SCENES);
  return scenes.map((scene) => ({
    id: scene.id,
    title: scene.title,
    desc: scene.desc || '',
    words: scene.words.slice(0, PROMPT_WORDS_PER_SCENE).map((w) => w.word)
  }));
}

function groupSystemPrompt() {
  return [
    '你是「Word Desk」的英语学习教练。用户刚背完一组新词，现在要把新词并入一个长期生活场景库，随后进入场景对话。',
    '要求：',
    '1. 只能使用用户给出的新词，原样拼写，不得新增、改写或翻译。',
    '2. 强优先归入已有场景：只要语义合适，就必须放进已有场景，不要新建。',
    '3. 只有某个词确实和所有已有场景都不匹配，才放进 newScenes 新建场景；新建标题必须避免与现有标题语义重复。',
    '4. 每个词只归入一个场景；同一个词不要重复出现。',
    `5. 一次最多新建 ${MAX_NEW_SCENES} 个场景。新场景标题用简短中文（点餐、旅行、工作等），desc 是 16 字以内的中文情境说明，opening 是一句能直接开始对话的自然英文。`,
    '6. 仍然无法归类的词放进 ungrouped 数组。',
    '7. 只输出一个 JSON 对象，不要代码块、不要解释、不要多余文字。',
    '',
    'JSON 格式：',
    '{"assignments":[{"sceneId":"已有场景 id","words":["word"]}],"newScenes":[{"title":"点餐","desc":"在餐厅点单和结账","opening":"Hi! Are you ready to order?","words":["menu"]}],"ungrouped":[]}'
  ].join('\n');
}

// Keep a prefix of the (recency-sorted) scene list that fits the remaining
// budget. The payload that must never be dropped — new words / movable words —
// is appended by the caller after this trimmed list.
function fitScenesToBudget(scenes, budget) {
  const out = [];
  let used = 2; // the surrounding []
  for (const scene of scenes) {
    const cost = JSON.stringify(scene).length + 1; // element + separating comma
    if (used + cost > budget) break;
    out.push(scene);
    used += cost;
  }
  return out;
}

function groupUserMessage(existing, newWords) {
  const wordsText = newWords.map((w) => {
    const zh = String(w.zh || '').slice(0, 16);
    return zh ? `${w.word} | ${zh}` : w.word;
  }).join('\n');
  const head = '已有场景（优先归入；能归就不要新建）：\n';
  const tail = '\n\n新词表：\n' + wordsText;
  const fit = fitScenesToBudget(existing, PROMPT_USER_BUDGET - head.length - tail.length);
  return head + JSON.stringify(fit) + tail;
}

function organizeUserMessage(anchorInfo, movableInfo) {
  const movableText = '可重排的空场景：\n' + JSON.stringify(movableInfo);
  const head = '有对话的锚点场景（词表固定，只能接收）：\n';
  const fit = fitScenesToBudget(anchorInfo, PROMPT_USER_BUDGET - head.length - movableText.length - 2);
  return head + JSON.stringify(fit) + '\n\n' + movableText;
}

function organizeSystemPrompt() {
  return [
    '你是「Word Desk」的场景整理器。用户要把长期场景库里的空场景词重新归位。',
    '规则：',
    '1. 有对话的场景是固定锚点：它的词表不能移出，只能接收新词。',
    '2. 只能整理用户标为“可重排”的场景里的词，原样拼写，不得新增、改写或翻译。',
    '3. 优先把词归入已有锚点场景；只有确实无归属时才新建场景。新建标题不能与现有标题语义重复。',
    '4. 每个词只归入一个场景；同一个词不要重复出现。',
    `5. 一次最多新建 ${MAX_NEW_SCENES} 个场景。`,
    '6. 无法归类的词放进 ungrouped。',
    '7. 只输出一个 JSON 对象，不要代码块、不要解释、不要多余文字。',
    '',
    'JSON 格式：',
    '{"assignments":[{"sceneId":"锚点场景 id","words":["word"]}],"newScenes":[{"title":"运动","desc":"健身和户外活动","opening":"Ready for a workout?","words":["gym"]}],"ungrouped":[]}'
  ].join('\n');
}

function chatSystemPrompt(scene) {
  const target = scene.words.map((w) => w.word).join(', ');
  return [
    '你是「Word Desk」的场景口语陪练。',
    `当前场景：${scene.title}（${scene.desc || '日常交流'}）。本场景目标词：${target}。`,
    '对话规则：',
    '1. 用自然、简单的英文（A2~B1），每次回复 1~2 句，并以一个简短问题结尾，让用户继续。',
    '2. 自然地使用目标词，每次最多 3 个；不要罗列单词，也不要解释规则。',
    '3. 用户表达有错误（语法、搭配、拼写、中式英语）时，挑最重要的一处纠正；没有错误时 has=false。',
    '4. 纠错要给出更自然的完整说法，并用中文简短说明原因。',
    '5. 只输出一个 JSON 对象，不要代码块或额外文字：',
    '{"reply":"英文回复","replyZh":"中文翻译","correction":{"has":false,"original":"","fixed":"","note":""},"using":["word"]}'
  ].join('\n');
}

function explainSystemPrompt(scene) {
  return [
    '你是词汇教练。用户在场景对话中记不住某个词，请用多种方式帮他当场把意思表达出来。',
    '要求：中文讲解，简洁具体，不要长篇大论；例句必须是真实可用的一句英文。',
    `当前场景：${scene.title}（${scene.desc || '日常交流'}）。`,
    '只输出一个 JSON 对象，不要代码块或额外文字：',
    '{"core":"一句话核心含义","synonym":"近义或可替换表达（英文，括号附中文）","breakdown":"构词/联想拆解，2 句以内","example":{"en":"场景例句","zh":"中文"},"usage":"在这个场景里可以这样说：英文一句"}'
  ].join('\n');
}

function rephraseSystemPrompt(scene) {
  const target = scene.words.map((w) => w.word).join(', ');
  return [
    '你是「Word Desk」的场景口语老师。用户正在对话中表达一句话，说到一半卡住了（可能夹了中文、留了空，或只说了一半）。',
    `当前场景：${scene.title}（${scene.desc || '日常交流'}）。本场景目标词：${target}。`,
    '你的任务：把用户这句想说的话，换一种更简单、更口语的方式教给用户，让用户学到“同一句话还能这么说”。',
    '要求：',
    '1. 先给一句自然的安抚或过渡（例如“不记得也没关系，这句话你可以这样说：”“这句还有种说法：”），放在 intro。',
    '2. 再给 1–2 条可以直接说出口的英文替代表达，口语化、简单（A1~A2），意思与用户想表达的一致，并贴合当前场景。',
    '3. 每条配一句简短中文，点出它和用户原句的差别或适用场合，不要只列同义词。',
    '4. 优先用本场景目标词和常见简单词；不要生僻词。',
    '5. 不要给词典释义，不要长篇讲解；用户可能有语法错误，按他想表达的意思理解，不要评价他的英文。',
    '6. 只输出一个 JSON 对象，不要代码块或额外文字：',
    '{"intro":"一句安抚或过渡","alternatives":[{"en":"英文表达","note":"一句中文说明差别或适用场合"}]}'
  ].join('\n');
}

// 自动重试只针对网络抖动 / 空回答。明确的超时不再自动重试：Host 单次 170s，
// 再自动重试一次会把一次失败拖到数分钟，像卡死；超时交给用户手动「继续回复」。
function isAutoRetryable(raw) {
  return /network|fetch|econnrefused|空回答|empty/i.test(String(raw == null ? '' : raw).trim());
}

function parseJson(text) {
  const raw = str(text);
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1].trim() : raw;
  try { return JSON.parse(body); } catch (e) { /* fall through */ }
  const starts = [body.indexOf('{'), body.indexOf('[')].filter((i) => i >= 0);
  if (!starts.length) return null;
  const start = Math.min(...starts);
  const endObj = body.lastIndexOf('}');
  const endArr = body.lastIndexOf(']');
  const end = Math.max(endObj, endArr);
  if (end <= start) return null;
  try { return JSON.parse(body.slice(start, end + 1)); } catch (e) { return null; }
}

function looksLikeJson(text) {
  const raw = str(text);
  return raw.startsWith('{') || raw.startsWith('[') || /"reply"\s*:/.test(raw);
}

async function askStructured(messages, maxTokens) {
  const api = bridge();
  if (!api) throw new Error('当前不在 DeepSeek Harness 面板里，模型不可用');
  let text = '';
  let lastError = null;
  let retryReason = 'format';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) {
      // 提示要说实话：网络抖动重试和「没按格式回答」重试是两回事
      state.retryNotice = true;
      state.retryNoticeKind = retryReason;
      renderAll();
    }
    try {
      text = await api.ask({ messages, maxTokens });
      lastError = null;
    } catch (error) {
      lastError = error;
      if (attempt === 0 && isAutoRetryable(error && error.message)) {
        retryReason = 'network';
        await new Promise((resolve) => setTimeout(resolve, 700));
        continue;
      }
      state.retryNotice = false;
      throw error;
    }
    const parsed = parseJson(text);
    if (parsed) {
      state.retryNotice = false;
      return { parsed, text };
    }
    retryReason = 'format';
  }
  state.retryNotice = false;
  if (lastError) throw lastError;
  return { parsed: null, text };
}

/* ---------- 新词并入场景库 ---------- */

function cleanWordList(list, allowed) {
  const out = [];
  const seen = new Set();
  (Array.isArray(list) ? list : []).forEach((entry) => {
    const label = typeof entry === 'string' ? entry : entry && (entry.word || entry.en);
    const key = wordKey(label);
    if (!key || seen.has(key)) return;
    const word = allowed.get(key);
    if (!word) return;
    seen.add(key);
    out.push(word);
  });
  return out;
}

function applyNewScenes(lib, owned, rawScenes, allowed, report) {
  (Array.isArray(rawScenes) ? rawScenes : []).slice(0, MAX_NEW_SCENES).forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    const picked = cleanWordList(item.words, allowed);
    if (!picked.length) return;
    const title = str(item.title) || `新场景 ${index + 1}`;
    let scene = findSceneByTitle(lib, title);
    if (!scene) {
      scene = makeScene({
        id: newId('sc-'),
        title,
        desc: item.desc,
        opening: item.opening,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        lastAt: 0
      });
      lib.scenes.push(scene);
      report.created += 1;
    }
    picked.forEach((word) => {
      if (addWordToScene(lib, owned, scene, word.word, word.zh)) {
        report.added += 1;
        report.byScene[scene.id] = (report.byScene[scene.id] || 0) + 1;
      }
    });
  });
}

function applyAssignments(lib, owned, rawAssignments, allowed, report) {
  (Array.isArray(rawAssignments) ? rawAssignments : []).forEach((item) => {
    if (!item || typeof item !== 'object') return;
    const sceneId = str(item.sceneId);
    const scene = lib.scenes.find((s) => s.id === sceneId);
    if (!scene) return;
    cleanWordList(item.words, allowed).forEach((word) => {
      if (addWordToScene(lib, owned, scene, word.word, word.zh)) {
        report.added += 1;
        report.byScene[scene.id] = (report.byScene[scene.id] || 0) + 1;
      }
    });
  });
}

function applyMergePlan(lib, parsed, fresh) {
  const allowed = new Map(fresh.map((w) => [wordKey(w.word), w]));
  const owned = ownedWords(lib);
  const report = { added: 0, created: 0, byScene: {}, ungrouped: 0, skipped: 0 };
  applyAssignments(lib, owned, parsed && parsed.assignments, allowed, report);
  applyNewScenes(lib, owned, parsed && parsed.newScenes, allowed, report);
  // Anything the model forgot, plus explicit ungrouped words, lands in the
  // catch-all scene. No new word is ever silently dropped.
  const leftovers = fresh.filter((w) => !owned.has(wordKey(w.word)));
  if (leftovers.length) {
    let other = findSceneByTitle(lib, '其他场景');
    if (!other) {
      other = makeScene({
        id: newId('sc-'),
        title: '其他场景',
        desc: '这些词也能自然融进任何闲聊',
        opening: 'Let’s just chat. Tell me about your day!',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        lastAt: 0
      });
      lib.scenes.push(other);
      report.created += 1;
    }
    leftovers.forEach((word) => {
      if (addWordToScene(lib, owned, other, word.word, word.zh)) {
        report.added += 1;
        report.byScene[other.id] = (report.byScene[other.id] || 0) + 1;
        report.ungrouped += 1;
      }
    });
  }
  lib.scenes.forEach((scene) => {
    if (report.byScene[scene.id]) {
      touchScene(scene);
    }
  });
  return report;
}

function mergeNotice(report) {
  if (!report.added) return '这些词都已在场景库里，没有重复添加。';
  const names = Object.keys(report.byScene)
    .map((id) => {
      const scene = cache.library.scenes.find((s) => s.id === id);
      return scene ? `${scene.title} +${report.byScene[id]}` : '';
    })
    .filter(Boolean);
  const created = report.created ? `，新建 ${report.created} 个场景` : '';
  return `已并入场景库：${names.join('、')}${created}；旧对话和草稿都保留。`;
}

async function mergeBatch(words) {
  if (state.busyKind || !cache.library) return;
  if (cache.readState !== 'ok') {
    state.error = '暂时读不到场景库，未做任何改写；先重试读取。';
    state.errorKind = 'group';
    renderAll();
    return;
  }
  if (!bridge()) {
    state.error = '当前不在 DeepSeek Harness 面板里，无法归入新词；已保存的场景仍可浏览。';
    state.errorKind = 'group';
    renderAll();
    return;
  }
  const owned = ownedWords(cache.library);
  const fresh = words.filter((w) => !owned.has(wordKey(w.word)));
  if (!fresh.length) {
    const owner = sceneByWord(words[0] && words[0].word);
    const msg = '这批词都已在场景库里；进入对应场景继续聊即可。';
    if (owner) {
      enterScene(owner.id);
      state.notice = msg;
      renderAll();
    } else {
      state.notice = msg;
      renderAll();
    }
    return;
  }
  const existing = promptSceneList(cache.library);
  dismissRephraseNow();
  state.busyKind = 'group';
  state.error = '';
  state.errorKind = '';
  state.retryNotice = false;
  state.confirmOrganize = false;
  renderAll();
  try {
    const { parsed } = await askStructured([
      { role: 'system', text: groupSystemPrompt() },
      { role: 'user', text: groupUserMessage(existing, fresh) }
    ], 2600);
    if (!parsed) throw new Error('模型没有返回可用的分组');
    const preview = clone(cache.library);
    const report = applyMergePlan(preview, parsed, fresh);
    if (!report.added) throw new Error('模型没有给出可用的分组');
    cache.library = preview;
    // Enter the scene that received the most new words; ties keep the earlier
    // (more recently used) scene order.
    let best = '';
    let bestCount = 0;
    Object.keys(report.byScene).forEach((id) => {
      if (report.byScene[id] > bestCount) { best = id; bestCount = report.byScene[id]; }
    });
    await persistLibrary();
    queueSyncReview();
    const msg = mergeNotice(report);
    state.busyKind = '';
    state.retryNotice = false;
    if (best) {
      enterScene(best);
      state.notice = msg;
      renderAll();
    } else {
      state.notice = msg;
      renderAll();
    }
  } catch (error) {
    state.busyKind = '';
    state.retryNotice = false;
    state.error = friendlyError(error);
    state.errorKind = 'group';
    renderAll();
  }
}

/* ---------- 整理场景（只重排空场景，不动对话） ---------- */

function organizePreview() {
  const scenes = scenesSorted();
  // Any scene with a message (including a system opening) is an anchor: moving
  // its words out could strand or drop that message. Only untouched scenes are
  // reorganised.
  const anchors = scenes.filter((scene) => scene.chats.length > 0 || scene.rephrased);
  const movable = scenes.filter((scene) => scene.chats.length === 0 && !scene.rephrased
    && scene.words.length);
  const rest = scenes.filter((scene) => scene.chats.length === 0 && !scene.rephrased
    && !scene.words.length);
  return { anchors, movable, rest };
}

function organizeConfirmHTML(preview) {
  if (!state.confirmOrganize) return '';
  const movableTitles = preview.movable.map((s) => s.title);
  const anchorTitles = preview.anchors.map((s) => s.title);
  const restTitles = (preview.rest || []).map((s) => s.title);
  const list = (titles) => titles.map((title) => `「${esc(title)}」`).join('、');
  return `<div class="scene-confirm scene-organize-confirm" role="alert">
    <b>整理场景</b>
    <p>会重新分配这些空场景的词：${movableTitles.length ? list(movableTitles) : '无'}。</p>
    <p>这些场景有对话，只接收新词，已有词不会移走：${anchorTitles.length ? list(anchorTitles) : '无'}。对话内容不会改动。</p>
    ${restTitles.length ? `<p>这些场景没有词也没有对话，原样保留：${list(restTitles)}。</p>` : ''}
    <button class="btn tiny" type="button" data-scene="confirm-organize">确认整理</button>
    <button class="btn ghost tiny" type="button" data-scene="cancel-organize">取消</button>
  </div>`;
}

function organizeButtonHTML() {
  if (state.busyKind === 'organize') return '';
  if (state.confirmOrganize && state.organizePreview) {
    return organizeConfirmHTML(state.organizePreview);
  }
  return `<div class="action-row scene-actions">
    <button class="btn ghost tiny" type="button" data-scene="organize" title="空场景重新归类；有对话的场景只增词、不迁出">整理场景</button>
  </div>`;
}

function askOrganize() {
  if (state.busyKind) return;
  const preview = organizePreview();
  if (!preview.movable.length) {
    showNotice('当前没有需要整理的空场景；有对话的场景只接收新词，已有词不会移走。');
    return;
  }
  state.confirmOrganize = true;
  state.organizePreview = preview;
  state.error = '';
  state.errorKind = '';
  renderAll();
}

function cancelOrganize() {
  state.confirmOrganize = false;
  state.organizePreview = null;
  renderAll();
}

async function runOrganize(preview) {
  if (state.busyKind || !cache.library) return;
  if (cache.readState !== 'ok') {
    state.error = '暂时读不到场景库，未做任何改写；先重试读取。';
    state.errorKind = 'organize';
    renderAll();
    return;
  }
  if (!bridge()) {
    state.error = '当前不在 DeepSeek Harness 面板里，无法整理场景。';
    state.errorKind = 'organize';
    renderAll();
    return;
  }
  const movableWords = [];
  preview.movable.forEach((scene) => {
    scene.words.forEach((w) => movableWords.push(w));
  });
  if (!movableWords.length) {
    state.confirmOrganize = false;
    showNotice('没有可重排的词。');
    return;
  }
  const anchorInfo = preview.anchors.map((scene) => ({
    id: scene.id,
    title: scene.title,
    desc: scene.desc || '',
    words: scene.words.slice(0, PROMPT_WORDS_PER_SCENE).map((w) => w.word)
  }));
  const movableInfo = preview.movable.map((scene) => ({
    id: scene.id,
    title: scene.title,
    words: scene.words.map((w) => w.word)
  }));
  state.busyKind = 'organize';
  state.confirmOrganize = false;
  state.error = '';
  state.errorKind = '';
  state.retryNotice = false;
  renderAll();
  try {
    const { parsed } = await askStructured([
      { role: 'system', text: organizeSystemPrompt() },
      {
        role: 'user',
        text: organizeUserMessage(anchorInfo, movableInfo)
      }
    ], 2600);
    if (!parsed) throw new Error('模型没有返回可用的整理结果');
    const next = clone(cache.library);
    const anchorIds = new Set(anchorInfo.map((s) => s.id));
    const allowed = new Map(movableWords.map((w) => [wordKey(w.word), w]));
    const placements = new Map(); // wordKey -> { kind:'anchor', sceneId } | { kind:'new', index }
    (Array.isArray(parsed.assignments) ? parsed.assignments : []).forEach((item) => {
      if (!item || typeof item !== 'object') return;
      const sceneId = str(item.sceneId);
      if (!anchorIds.has(sceneId)) return;
      cleanWordList(item.words, allowed).forEach((word) => {
        const key = wordKey(word.word);
        if (!placements.has(key)) placements.set(key, { kind: 'anchor', sceneId });
      });
    });
    const newGroups = [];
    (Array.isArray(parsed.newScenes) ? parsed.newScenes : []).slice(0, MAX_NEW_SCENES)
      .forEach((item, index) => {
        if (!item || typeof item !== 'object') return;
        const picked = cleanWordList(item.words, allowed);
        if (!picked.length) return;
        const title = str(item.title) || `新场景 ${newGroups.length + 1}`;
        newGroups.push({ index, title, desc: str(item.desc), opening: str(item.opening), words: picked });
        picked.forEach((word) => {
          const key = wordKey(word.word);
          if (!placements.has(key)) placements.set(key, { kind: 'new', index });
        });
      });
    // Detach placed words from movable scenes first. Unassigned words stay put.
    // Detaching before adding is what lets the same word move: the global
    // ownership map must no longer point at its old scene.
    const moved = [];
    const touched = new Set();
    preview.movable.forEach((orig) => {
      const scene = next.scenes.find((s) => s.id === orig.id);
      if (!scene) return;
      // It may have gained a conversation since the confirmation was shown
      // (e.g. an old tab merged): with a conversation, its words must stay put.
      if (scene.chats.length) return;
      const before = scene.words.length;
      const keep = [];
      scene.words.forEach((word) => {
        const place = placements.get(wordKey(word.word));
        const valid = place && ((place.kind === 'anchor'
          && next.scenes.some((s) => s.id === place.sceneId))
          || (place.kind === 'new' && newGroups.some((g) => g.index === place.index)));
        if (valid) moved.push({ word, place });
        else keep.push(word);
      });
      scene.words = keep;
      if (!scene.words.length && scene.chats.length === 0) {
        next.scenes = next.scenes.filter((s) => s.id !== scene.id);
        touched.add(scene.id);
      } else if (keep.length !== before) {
        touched.add(scene.id);
      }
    });
    // Create the new scenes (never duplicate an anchor title: merge into it).
    const groupScenes = new Map();
    const createdGroupIds = new Set();
    newGroups.forEach((group) => {
      let scene = findSceneByTitle(next, group.title);
      if (!scene) {
        scene = makeScene({
          id: newId('sc-'),
          title: group.title,
          desc: group.desc,
          opening: group.opening,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          lastAt: 0
        });
        next.scenes.push(scene);
        createdGroupIds.add(scene.id);
      }
      groupScenes.set(group.index, scene);
    });
    const owned = ownedWords(next);
    moved.forEach(({ word, place }) => {
      const target = place.kind === 'anchor'
        ? next.scenes.find((s) => s.id === place.sceneId)
        : groupScenes.get(place.index);
      if (target && addWordToScene(next, owned, target, word.word, word.zh)) {
        touched.add(target.id);
      }
    });
    // A created group that ended up with no words (all duplicates) is not kept.
    // Scenes that merely had no words before this run are left untouched.
    next.scenes = next.scenes.filter((scene) => !createdGroupIds.has(scene.id)
      || scene.words.length > 0 || scene.chats.length > 0);
    if (!touched.size) {
      state.busyKind = '';
      state.notice = '这次没有需要调整的词。';
      renderAll();
      return;
    }
    next.migration.sceneMap = next.migration.sceneMap || {};
    cache.library = next;
    await persistLibrary();
    queueSyncReview();
    state.busyKind = '';
    state.notice = `整理完成：更新了 ${touched.size} 个场景；有对话的场景保持原词，对话一字未改。`;
    state.organizePreview = null;
    renderAll();
  } catch (error) {
    state.busyKind = '';
    state.error = friendlyError(error);
    state.errorKind = 'organize';
    renderAll();
  }
}

/* ---------- 场景对话 ---------- */

function enterScene(id) {
  const scene = cache.library && cache.library.scenes.find((s) => s.id === id);
  if (!scene) return;
  dismissRephraseNow();
  state.epoch += 1;
  state.activeSceneId = id;
  state.rephraseFilled = '';
  state.explain = null;
  state.explainWord = '';
  state.error = '';
  state.errorKind = '';
  state.notice = '';
  state.confirmOrganize = false;
  state.organizePreview = null;
  ensureChat(scene);
  state.draft = str(scene.draft);
  state.scrollToBottom = true;
  state.jumpTop = true;
  state.focusInput = true;
  persistLibrary();
  renderAll();
}

async function requestReply(scene, chat) {
  const epoch = state.epoch;
  const sceneId = scene.id;
  state.busyKind = 'chat';
  state.error = '';
  state.errorKind = '';
  state.notice = '';
  state.retryNotice = false;
  state.scrollToBottom = true;
  renderAll();
  try {
    const { parsed, text } = await askStructured(chatMessages(scene, chat), 1400);
    const reply = parsed && str(parsed.reply) ? str(parsed.reply)
      : (!parsed && !looksLikeJson(text) ? str(text) : '');
    if (!reply) throw new Error('模型返回了空回答');
    let correction = null;
    const raw = parsed && parsed.correction;
    if (raw && raw.has === true && str(raw.fixed)) {
      correction = {
        original: str(raw.original),
        fixed: str(raw.fixed),
        note: str(raw.note)
      };
    }
    // The conversation belongs to the scene, not the visible screen: append
    // even if the user moved on, so a reply is never lost.
    chat.push({
      id: newId('m-'),
      role: 'assistant',
      text: reply,
      zh: parsed ? str(parsed.replyZh) : '',
      correction
    });
    touchScene(scene);
    await persistLibrary();
    if (state.epoch === epoch && state.activeSceneId === sceneId) {
      state.scrollToBottom = true;
    }
  } catch (error) {
    if (state.epoch === epoch) {
      if (state.activeSceneId === sceneId) {
        state.error = friendlyError(error);
        state.errorKind = 'chat';
      } else {
        state.notice = `「${scene.title}」的一条回复没发出去，回去后可以继续回复。`;
      }
    }
  }
  state.busyKind = '';
  state.retryNotice = false;
  renderAll();
}

function sendDraft() {
  const scene = activeScene();
  if (!scene) return;
  // 提前返回时必须清掉「换说法后发送」标记，否则会错标到用户的下一条消息上
  if (state.busyKind) {
    state.rephraseSending = false;
    showNotice('等这轮回复结束再发送');
    return;
  }
  const text = str(state.draft);
  if (!text) {
    state.rephraseSending = false;
    showNotice('先写一句英文再发送');
    return;
  }
  dismissRephraseNow();
  const chat = ensureChat(scene);
  const viaRephrase = state.rephraseSending === true
    || (!!str(state.rephraseFilled) && text === str(state.rephraseFilled));
  state.rephraseSending = false;
  state.rephraseFilled = '';
  chat.push(viaRephrase
    ? { id: newId('m-'), role: 'user', text, viaRephrase: true }
    : { id: newId('m-'), role: 'user', text });
  scene.draft = '';
  state.draft = '';
  touchScene(scene);
  persistLibrary();
  queueSyncReview();
  requestReply(scene, chat);
}

function retryReply() {
  const scene = activeScene();
  if (!scene || state.busyKind) return;
  const chat = ensureChat(scene);
  const last = chat[chat.length - 1];
  if (!last || last.role !== 'user') {
    showNotice('当前没有待回复的消息');
    return;
  }
  requestReply(scene, chat);
}

/* ---------- 换讲法 ---------- */

function shouldSuggestRephrase(text) {
  const t = str(text);
  if (!t) return false;
  if (/[\u3400-\u9fff]/.test(t)) return true;
  if (/_{2,}|\?{2,}|…|\.{3,}/.test(t)) return true;
  if (/(忘了|忘记|不会|不记得|想不起来|说不出来|怎么说|卡住)/.test(t)) return true;
  if (/(don'?t know (the|this) word|forgot (the|this) word|how (do|can) (i|you) say)/i.test(t)) return true;
  return false;
}

async function explainOne(wordText, opts) {
  const scene = activeScene();
  if (!scene) return;
  if (state.busyKind) {
    showNotice('等这轮回复结束再看讲解');
    return;
  }
  const entry = scene.words.find((w) => w.word.toLowerCase() === String(wordText || '').toLowerCase());
  if (!entry) {
    // 「重新看这个词」时词可能已不在当前场景：给反馈，别让按钮像坏了
    if (opts && opts.force) showNotice('这个词已不在当前场景里，没法重新讲解');
    return;
  }
  if (!opts || !opts.force) {
    if (state.explain && state.explain.word.toLowerCase() === entry.word.toLowerCase()) {
      state.explain = null;
      state.explainWord = '';
      state.error = '';
      state.errorKind = '';
      renderAll();
      return;
    }
  }
  const epoch = state.epoch;
  const sceneId = scene.id;
  state.busyKind = 'explain';
  state.explain = null;
  state.explainWord = entry.word;
  state.lastExplainWord = entry.word;
  state.error = '';
  state.errorKind = '';
  state.notice = '';
  state.retryNotice = false;
  renderAll();
  try {
    const { parsed } = await askStructured([
      { role: 'system', text: explainSystemPrompt(scene) },
      { role: 'user', text: `单词：${entry.word}${entry.zh ? '（释义：' + entry.zh + '）' : ''}\n场景：${scene.title}` }
    ], 1600);
    if (state.epoch === epoch && state.activeSceneId === sceneId) {
      if (!parsed) throw new Error('模型没有返回可用的讲解');
      state.explain = { word: entry.word, data: parsed };
    }
  } catch (error) {
    if (state.epoch === epoch && state.activeSceneId === sceneId) {
      state.error = friendlyError(error);
      state.errorKind = 'explain';
    }
  }
  state.busyKind = '';
  state.explainWord = '';
  state.retryNotice = false;
  renderAll();
  if (state.explain) {
    const panel = $('.scene-explain', state.root);
    if (panel && panel.scrollIntoView) panel.scrollIntoView({ block: 'nearest' });
  }
}

function hintEligible() {
  return !state.rephraseOpen
    && state.busyKind !== 'rephrase'
    && state.draft !== state.hintDismissed
    && shouldSuggestRephrase(state.draft);
}

function scheduleHintCheck() {
  clearTimeout(hintCheckTimer);
  hintCheckTimer = setTimeout(() => {
    hintCheckTimer = null;
    if (!state.root) return;
    const want = hintEligible();
    const has = !!$('.scene-hint', state.root);
    if (want && !has && !state.hintClosing) renderAll();
    else if (!want && has && !state.hintClosing) hideHint(false);
  }, 260);
}

function hideHint(markDismissed) {
  if (!state.root) return;
  const has = !!$('.scene-hint', state.root);
  if (!has) {
    if (markDismissed) state.hintDismissed = str(state.draft);
    return;
  }
  state.hintClosing = true;
  renderAll();
  clearTimeout(hintCloseTimer);
  hintCloseTimer = setTimeout(() => {
    hintCloseTimer = null;
    state.hintClosing = false;
    if (markDismissed) state.hintDismissed = str(state.draft);
    renderAll();
  }, 150);
}

function dismissRephraseNow() {
  clearTimeout(rephraseCloseTimer); rephraseCloseTimer = null;
  clearTimeout(hintCloseTimer); hintCloseTimer = null;
  clearTimeout(hintCheckTimer); hintCheckTimer = null;
  state.rephraseOpen = false;
  state.rephraseClosing = false;
  state.rephrase = null;
  state.rephraseInput = '';
  state.rephraseIntent = '';
  state.rephraseFresh = false;
  state.hintClosing = false;
  state.hintDismissed = '';
  if (state.errorKind === 'rephrase') { state.error = ''; state.errorKind = ''; }
}

function openRephrase(prefill, autoRequest) {
  if (state.busyKind === 'rephrase') return;
  if (state.busyKind) { showNotice('等这轮结束再换说法'); return; }
  clearTimeout(hintCloseTimer); hintCloseTimer = null;
  clearTimeout(hintCheckTimer); hintCheckTimer = null;
  state.hintClosing = false;
  state.hintDismissed = '';
  state.rephraseOpen = true;
  state.rephraseClosing = false;
  state.rephrase = null;
  state.rephraseInput = str(prefill != null ? prefill : state.draft);
  state.error = state.errorKind === 'rephrase' ? '' : state.error;
  state.errorKind = state.errorKind === 'rephrase' ? '' : state.errorKind;
  state.notice = '';
  renderAll();
  if (autoRequest && str(state.rephraseInput)) {
    requestRephrase();
    return;
  }
  const box = $('[data-rephrase-input]', state.root);
  if (box) {
    try {
      box.focus({ preventScroll: true });
      const n = box.value.length;
      box.setSelectionRange(n, n);
    } catch (e) { /* ignore */ }
  }
}

function closeRephrase() {
  if (!state.rephraseOpen && !state.rephrase) return;
  if (state.busyKind === 'rephrase') {
    showNotice('正在想说法，稍等一下');
    return;
  }
  state.rephraseClosing = true;
  renderAll();
  clearTimeout(rephraseCloseTimer);
  rephraseCloseTimer = setTimeout(() => {
    rephraseCloseTimer = null;
    state.rephraseClosing = false;
    state.rephraseOpen = false;
    state.rephrase = null;
    state.rephraseInput = '';
    state.rephraseIntent = '';
    if (state.errorKind === 'rephrase') { state.error = ''; state.errorKind = ''; }
    renderAll();
  }, 160);
}

async function requestRephrase() {
  const scene = activeScene();
  if (!scene) return;
  if (state.busyKind) {
    if (state.busyKind !== 'rephrase') showNotice('等这轮回复结束再换说法');
    return;
  }
  const intent = str(state.rephraseInput);
  if (!intent) {
    showNotice('先写半句英文、句中留空，或用中文说说想表达什么');
    return;
  }
  const epoch = state.epoch;
  const sceneId = scene.id;
  state.rephraseOpen = true;
  state.rephrase = null;
  state.rephraseClosing = false;
  state.rephraseIntent = intent;
  state.lastRephraseIntent = intent;
  state.busyKind = 'rephrase';
  state.error = '';
  state.errorKind = '';
  state.notice = '';
  state.retryNotice = false;
  renderAll();
  try {
    const transcript = chatTranscript(scene);
    const promptText = (transcript ? `最近对话：\n${transcript}\n\n` : '') + `我想表达：${intent}`;
    const { parsed } = await askStructured([
      { role: 'system', text: rephraseSystemPrompt(scene) },
      { role: 'user', text: promptText }
    ], 900);
    if (state.epoch === epoch && state.activeSceneId === sceneId && state.rephraseOpen) {
      const raw = parsed && Array.isArray(parsed.alternatives) ? parsed.alternatives : [];
      const alternatives = raw
        .map((a) => ({ en: str(a && a.en), note: str(a && a.note) }))
        .filter((a) => a.en)
        .slice(0, 2);
      if (!alternatives.length) throw new Error('模型没有返回可用的说法');
      state.rephrase = {
        intent,
        intro: parsed && str(parsed.intro) ? str(parsed.intro) : '这句还有种说法：',
        alternatives
      };
      state.rephraseFresh = true;
      scene.rephrased = true;
      touchScene(scene);
      persistLibrary();
    }
  } catch (error) {
    if (state.epoch === epoch && state.activeSceneId === sceneId && state.rephraseOpen) {
      state.error = friendlyError(error);
      state.errorKind = 'rephrase';
    }
  }
  state.busyKind = '';
  state.retryNotice = false;
  renderAll();
}

function retryRephrase() {
  if (!state.rephraseOpen) {
    state.rephraseOpen = true;
    state.rephraseInput = state.lastRephraseIntent || str(state.draft);
  }
  if (!str(state.rephraseInput)) state.rephraseInput = state.lastRephraseIntent || str(state.draft);
  requestRephrase();
}

function useRephrase(index, send) {
  const info = state.rephrase;
  const scene = activeScene();
  if (!info || !scene) return;
  const alt = info.alternatives[index];
  if (!alt || !str(alt.en)) return;
  clearTimeout(hintCloseTimer); hintCloseTimer = null;
  clearTimeout(hintCheckTimer); hintCheckTimer = null;
  state.hintClosing = false;
  state.draft = alt.en;
  scene.draft = alt.en;
  state.hintDismissed = alt.en;
  state.rephraseFilled = alt.en;
  if (send) {
    state.rephraseSending = true;
    dismissRephraseNow();
    persistLibrary();
    sendDraft();
    return;
  }
  persistLibrary();
  dismissRephraseNow();
  state.focusInput = true;
  renderAll();
  const input = $('[data-scene-input]', state.root);
  if (input) {
    try {
      input.focus({ preventScroll: true });
      const n = input.value.length;
      input.setSelectionRange(n, n);
    } catch (e) { /* ignore */ }
  }
}

/* ---------- 反馈文案 ---------- */

function friendlyError(error) {
  const raw = str(error && error.message) || '未知错误';
  const lower = raw.toLowerCase();
  // The Host already answers model-routing failures with the exact place to
  // fix them (Plugins → Word Desk → word-desk-bridge). Rewriting that would
  // hide the actionable part, so pass it through unchanged.
  if (/没有可用的模型|不能使用「|word-desk\/no-model|word-desk-bridge/.test(raw)) return raw;
  if (/bad-token|token 不匹配|token missing|expired/.test(lower)) {
    return '连接凭证过期了，已自动换新；再试一次即可。';
  }
  if (/超时|timeout|timed out/.test(lower)) {
    return '模型 100 秒内没有回应，可能正忙；稍等几秒再试。';
  }
  if (/fetch|network|failed to fetch|连不上|econnrefused/.test(lower)) {
    return '连不上本机模型服务；确认 DeepSeek Harness 正在运行后重试。';
  }
  if (/空回答|没有返回|empty/.test(lower)) {
    return '模型这次没有返回内容（可能被截断），再试一次通常就好。';
  }
  if (/401|403|429|quota|额度|账号/.test(lower)) {
    return '本机模型账号暂时不可用或额度不足；检查 dsh 账号后再试。';
  }
  return `这次没有成功：${raw}。可以再试一次；连续失败请检查 dsh 模型账号。`;
}

function errorLabel(kind) {
  if (kind === 'group') return '再试一次并入';
  if (kind === 'organize') return '再整理一次';
  if (kind === 'explain') return '重新看这个词';
  if (kind === 'rephrase') return '再换一次';
  return '重试这条回复';
}

function showNotice(text) {
  state.notice = text;
  renderAll();
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    if (state.notice === text) {
      state.notice = '';
      renderAll();
    }
  }, 2800);
}

/* ---------- 渲染 ---------- */

function wordChip(w, clickable) {
  const tag = clickable ? 'button' : 'span';
  const expanded = !!(clickable && state.explain && state.explain.word.toLowerCase() === w.word.toLowerCase());
  const attrs = clickable
    ? ` type="button" class="scene-word" data-scene-word="${esc(w.word)}" title="${expanded ? '收起单词说法' : '看单词说法'}" aria-expanded="${expanded ? 'true' : 'false'}"`
    : ' class="scene-word static"';
  return `<${tag}${attrs}><b>${esc(w.word)}</b>${w.zh ? `<span>${esc(w.zh)}</span>` : ''}</${tag}>`;
}

function errorBox(kind) {
  if (!state.error || state.errorKind !== kind) return '';
  return `<div class="scene-error" role="alert">
    <p>${esc(state.error)}</p>
    <button class="btn ghost tiny" type="button" data-scene="retry-${esc(kind)}">${esc(errorLabel(kind))}</button>
  </div>`;
}

function noticeBox() {
  if (!state.notice) return '';
  return `<div class="scene-notice" role="status">${esc(state.notice)}</div>`;
}

function statusBox(text) {
  return `<div class="scene-status" role="status">
    <span class="typing" aria-hidden="true"><span></span><span></span><span></span></span>
    <span>${esc(text)}</span>
  </div>`;
}

function retryLine() {
  return state.retryNotice
    ? `<p class="scene-retry-note">${state.retryNoticeKind === 'network' ? '网络有点不稳，正在自动再试一次…' : '模型这次没按格式回答，正在自动再试一次…'}</p>`
    : '';
}

function legacyBannerHTML() {
  const info = state.legacyUpdate;
  if (!info) return '';
  const bits = [];
  if (info.newMessages) bits.push(`${info.newMessages} 条新消息`);
  if (info.newWords) bits.push(`${info.newWords} 个新词`);
  const what = bits.length ? bits.join('、') : '内容有变化';
  return `<div class="scene-legacy-update" role="alert">
    <div class="scene-legacy-main">
      <b>检测到旧版数据有更新</b>
      <span>旧版页面后来又写了${esc(what)}；并入只追加，不改旧数据。</span>
    </div>
    <div class="scene-legacy-actions">
      <button class="btn tiny" type="button" data-lib="merge-legacy">并入场景库</button>
      <button class="btn ghost tiny" type="button" data-lib="dismiss-legacy">不再提示</button>
    </div>
  </div>`;
}

function sceneCardHTML(scene, compact) {
  const total = sceneTotal(scene);
  const said = sceneSaidCount(scene);
  const done = sceneComplete(scene);
  const progress = said
    ? `能说 ${said} / ${total} 个词`
    : `${total} 个词`;
  const words = compact ? scene.words.slice(0, 5) : scene.words;
  const more = compact && scene.words.length > words.length
    ? `<span class="scene-word static scene-word-more">+${scene.words.length - words.length}</span>`
    : '';
  return `
    <button class="scene-card${done ? ' is-done' : ''}" type="button" data-scene-id="${esc(scene.id)}">
      <span class="scene-card-top">
        <span class="scene-card-title">${esc(scene.title)}</span>
        ${done ? '<span class="scene-card-done">都会说了</span>' : ''}
      </span>
      ${scene.desc ? `<span class="scene-card-desc">${esc(scene.desc)}</span>` : ''}
      <span class="scene-card-progress" title="按词形估算（含常见不规则变形）；只算你自己说出的词，换讲法代说的不计">${esc(progress)}${said ? '<span class="scene-estimate">按词形估算</span>' : ''}</span>
      <span class="scene-word-row">${words.map((w) => wordChip(w, false)).join('')}${more}</span>
      <span class="scene-card-foot">
        <span class="scene-card-time">${esc(timeLabel(scene.lastAt))}</span>
        <span class="scene-card-open">${sceneHasDialog(scene) ? '继续聊' : '进入练习'} →</span>
      </span>
    </button>
  `;
}

function emptyGuideHTML() {
  return `<div class="scene-empty scene-lib-empty">
    <b>场景库还是空的</b>
    <p>背完一轮词后会按主题自动归类到这里；同一个主题的词会并进同一个场景，对话也会一直保留。</p>
  </div>`;
}

function renderLibraryList() {
  const scenes = scenesSorted();
  const busy = state.busyKind === 'group' || state.busyKind === 'organize';
  if (!scenes.length) {
    return `
      <div class="section-kicker">场景练习 · 长期场景库</div>
      ${busy ? `${statusBox(state.busyKind === 'organize' ? '正在整理空场景的词…' : '正在把新词并入场景库…')}${retryLine()}` : ''}
      ${emptyGuideHTML()}
      ${errorBox('group')}
      ${errorBox('organize')}
      ${noticeBox()}
    `;
  }
  const cards = scenes.map((scene) => sceneCardHTML(scene, false)).join('');
  return `
    <div class="section-kicker">场景练习 · 长期场景库</div>
    <p class="hint-line">场景按最近练习排序；新词会并入已有场景，有对话的场景保留全部历史。</p>
    ${busy ? `${statusBox(state.busyKind === 'organize' ? '正在整理空场景的词…' : '正在把新词并入场景库…')}${retryLine()}` : ''}
    <div class="scene-grid">${cards}</div>
    ${organizeButtonHTML()}
    ${errorBox('group')}
    ${errorBox('organize')}
    ${noticeBox()}
  `;
}

function correctionHTML(correction) {
  if (!correction) return '';
  return `
    <div class="scene-fix">
      <div class="scene-fix-head">更自然的说法</div>
      ${correction.original ? `<div class="scene-fix-line"><s>${esc(correction.original)}</s> → <b>${esc(correction.fixed)}</b></div>` : `<div class="scene-fix-line"><b>${esc(correction.fixed)}</b></div>`}
      ${correction.note ? `<p class="scene-fix-note">${esc(correction.note)}</p>` : ''}
    </div>
  `;
}

function bubbleHTML(message, fresh) {
  const cls = fresh ? ' is-new' : '';
  if (message.role === 'user') {
    return `<div class="chat-msg user${cls}"><div class="bubble">${esc(message.text)}</div></div>`;
  }
  return `
    <div class="chat-msg assistant${cls}">
      <div class="bubble">
        <div class="bubble-en">${esc(message.text)}</div>
        ${message.zh ? `<div class="bubble-zh">${esc(message.zh)}</div>` : ''}
        ${correctionHTML(message.correction)}
      </div>
    </div>
  `;
}

function explainHTML() {
  if (state.busyKind === 'explain') {
    return `<div class="scene-explain" role="status" aria-live="polite">
      <div class="scene-explain-head">正在整理「${esc(state.explainWord)}」的单词说法…</div>
      <p class="hint-line">近义、拆解、例句、场景用法一起来。</p>
      ${retryLine()}
    </div>`;
  }
  const info = state.explain;
  if (!info) return '';
  const d = info.data || {};
  const rows = [];
  if (str(d.core)) rows.push(`<p class="scene-explain-core">${esc(d.core)}</p>`);
  if (str(d.synonym)) rows.push(`<p><span class="scene-explain-tag">近义</span>${esc(d.synonym)}</p>`);
  if (str(d.breakdown)) rows.push(`<p><span class="scene-explain-tag">拆解</span>${esc(d.breakdown)}</p>`);
  if (d.example && (str(d.example.en) || str(d.example.zh))) {
    rows.push(`<p><span class="scene-explain-tag">例句</span>${esc(str(d.example.en))}${str(d.example.zh) ? `<br><span class="scene-explain-zh">${esc(str(d.example.zh))}</span>` : ''}</p>`);
  }
  if (str(d.usage)) rows.push(`<p><span class="scene-explain-tag">场景</span>${esc(d.usage)}</p>`);
  // info 上从来没有 raw 字段，旧兜底只会渲染出一个空盒子
  const body = rows.length ? rows.join('') : '<p class="scene-explain-raw">模型这次返回的讲解没有可用内容。点「收起」后再点一次单词，可以重新生成。</p>';
  return `
    <div class="scene-explain" role="status" aria-live="polite">
      <div class="scene-explain-head">
        <span>单词说法 · <b>${esc(info.word)}</b></span>
        <button class="btn ghost tiny" type="button" data-scene="close-explain">收起</button>
      </div>
      ${body}
    </div>
  `;
}

function rephraseHTML(fresh) {
  const open = state.rephraseOpen || state.busyKind === 'rephrase' || !!state.rephrase;
  if (!open) return '';
  const closing = state.rephraseClosing ? ' is-leaving' : '';
  const enter = fresh && !state.rephraseClosing ? ' is-enter' : '';
  const head = (title) => `<div class="scene-rephrase-head">
    <span>${title}</span>
    ${state.busyKind === 'rephrase' ? '' : '<button class="btn ghost tiny" type="button" data-scene="close-rephrase">收起</button>'}
  </div>`;
  if (state.busyKind === 'rephrase') {
    return `<div class="scene-rephrase${enter}${closing}" role="status" aria-live="polite">
      ${head('换个说法 · 同一句话还能这么说')}
      <p class="scene-rephrase-intent">想表达：${esc(clip(state.rephraseIntent, 80))}</p>
      <div class="scene-rephrase-loading">
        <span class="typing" aria-hidden="true"><span></span><span></span><span></span></span>
        <span>正在想 1–2 条更简单的说法…</span>
      </div>
      ${retryLine()}
    </div>`;
  }
  if (state.rephrase) {
    const info = state.rephrase;
    const items = info.alternatives.map((alt, i) => `
      <div class="scene-rephrase-item">
        <div class="scene-rephrase-en">${esc(alt.en)}</div>
        ${alt.note ? `<div class="scene-rephrase-note">${esc(alt.note)}</div>` : ''}
        <div class="scene-rephrase-actions">
          <button class="btn ghost tiny" type="button" data-scene="use-rephrase" data-rephrase-index="${i}">填入</button>
          <button class="btn tiny" type="button" data-scene="send-rephrase" data-rephrase-index="${i}">填入并发送</button>
        </div>
      </div>`).join('');
    return `<div class="scene-rephrase${enter}${closing}" role="region" aria-label="换个说法">
      ${head('这句怎么说 · 换个说法')}
      <div class="scene-rephrase-intro">${esc(info.intro)}</div>
      <p class="scene-rephrase-intent">想表达：${esc(clip(info.intent, 80))}</p>
      <div class="scene-rephrase-list">${items}</div>
    </div>`;
  }
  return `<div class="scene-rephrase${enter}${closing}" role="region" aria-label="换个说法">
    ${head('卡词了 · 换个说法')}
    <p class="hint-line">写原句、半句英文、句中留空，或用中文说想表达什么；不会替你发送。</p>
    <div class="scene-rephrase-form">
      <textarea class="scene-rephrase-input" data-rephrase-input rows="2" placeholder="例：I want to order a … / 我想说这杯咖啡我请客" spellcheck="false">${esc(state.rephraseInput)}</textarea>
      <div class="scene-rephrase-form-actions">
        <button class="btn primary tiny" type="button" data-scene="submit-rephrase">帮我换说法</button>
      </div>
    </div>
  </div>`;
}

function hintHTML(fresh) {
  if (!hintEligible() && !state.hintClosing) return '';
  const cls = state.hintClosing ? ' is-leaving' : (fresh ? ' is-enter' : '');
  return `<div class="scene-hint${cls}" role="status" aria-live="polite">
    <button class="scene-hint-main" type="button" data-scene="hint-rephrase">
      <b>这句可以这样说</b>
      <span>点开看更简单的表达，不会替你把消息发出去</span>
    </button>
    <button class="scene-hint-close" type="button" data-scene="dismiss-hint" aria-label="收起提示">×</button>
  </div>`;
}

function renderScene(freshFrom, hintFresh, rephraseFresh) {
  const scene = activeScene();
  if (!scene) return renderLibraryList();
  const chat = ensureChat(scene);
  const said = sceneSaidCount(scene);
  const total = sceneTotal(scene);
  const done = sceneComplete(scene);
  const chatting = state.busyKind === 'chat';
  const last = chat[chat.length - 1];
  const needsReply = !chatting && !state.error && last && last.role === 'user';
  const rephraseOn = state.rephraseOpen || state.busyKind === 'rephrase' || !!state.rephrase;
  const hintOn = hintEligible() || state.hintClosing;
  const log = chat.map((m, i) => bubbleHTML(m, i >= freshFrom)).join('')
    + (chatting ? '<div class="chat-msg assistant"><div class="bubble typing"><span></span><span></span><span></span><span class="sr-only">AI 正在回复</span></div></div>' : '');
  return `
    ${legacyBannerHTML()}
    <div class="scene-top">
      <button class="btn ghost tiny" type="button" data-scene="back">${state.isHomeScene ? '← 场景库' : '← 换场景'}</button>
      <div class="scene-top-title">
        <h3 class="scene-heading">${esc(scene.title)}${done ? '<span class="scene-done-badge">都会说了</span>' : ''}</h3>
        ${scene.desc ? `<span class="scene-top-desc">${esc(scene.desc)}</span>` : ''}
        <span class="scene-top-progress" title="按词形估算（含常见不规则变形）；只算你自己说出的词，换讲法代说的不计">这个场景你能说 ${said} / ${total} 个词<span class="scene-estimate">按词形估算</span></span>
      </div>
    </div>
    <p class="hint-line">用英文回一句；卡住时点「卡词了？」，写原句、半句英文或中文都行。点场景词可看单词说法。对话自动保存在本机。</p>
    <div class="scene-words scene-words-chat">${scene.words.map((w) => wordChip(w, true)).join('')}</div>
    ${explainHTML()}
    ${errorBox('explain')}
    <div class="chat-log" role="log" aria-live="polite">${log}</div>
    ${errorBox('chat')}
    ${needsReply ? `<div class="scene-status">
      <span>上一条还没有回复</span>
      <button class="btn ghost tiny" type="button" data-scene="retry">继续回复</button>
    </div>` : ''}
    ${errorBox('rephrase')}
    ${rephraseHTML(rephraseFresh)}
    ${hintHTML(hintFresh)}
    <div class="chat-input-row">
      ${(!rephraseOn && !hintOn)
        ? '<button class="btn ghost tiny scene-rephrase-entry" type="button" data-scene="open-rephrase" title="卡词了？写半句英文或用中文，让 AI 换个说法">卡词了？</button>'
        : ''}
      <textarea class="chat-input" data-scene-input data-scene-input-key="${esc(scene.id)}" rows="2" placeholder="用英文回一句…（Enter 发送，Shift+Enter 换行）" spellcheck="false">${esc(state.draft)}</textarea>
      ${chatting
        ? '<span class="scene-send-wait" role="status">等回复…</span>'
        : '<button class="btn primary" type="button" data-scene="send">发送</button>'}
    </div>
    ${noticeBox()}
  `;
}

function readErrorLabel(raw) {
  if (raw === 'store-not-ready') return '页面存储还没准备好';
  if (raw === 'unrecognized-format') return '本机记录格式无法识别，未做任何改写';
  if (/legacy-/.test(raw)) return '旧版场景数据格式无法识别，未做任何改写';
  return '本机存储读取失败';
}

function savePauseHTML() {
  return `<div class="scene-save-pause" role="status">
    <b>未保存 · 暂时读不到本机记录，已暂停保存</b>；当前内容先留在内存，恢复后会重新读取，不会覆盖旧数据。
    <button class="btn ghost tiny" type="button" data-scene="retry-read">重试读取</button>
  </div>`;
}

function storageFailHTML() {
  if (!state.storageFails) return '';
  return `<div class="scene-error" role="alert">
    <b>未保存 · 本机存储写入失败（第 ${state.storageFails} 次）</b>
    <p>对话暂时只在内存里；请清理磁盘空间或关闭占用的标签页后再试。关闭应用会丢失尚未写入的内容。</p>
  </div>`;
}

function unsavedHTML() {
  if (!cache.library) return '';
  if (state.storageFails || cache.readState !== 'ok' || !cache.dirty) return '';
  return `<div class="scene-unsaved" role="status">
    <b>未保存</b> 当前场景和对话还在内存里，关闭窗口会丢失。
  </div>`;
}

/** A write just landed: withdraw the "unsaved" warning without a full rerender. */
function clearUnsavedNotice() {
  if (cache.dirty || state.storageFails || cache.readState !== 'ok') return;
  const nodes = document.querySelectorAll('.scene-unsaved');
  for (let i = 0; i < nodes.length; i += 1) nodes[i].remove();
}

function readErrorHTML() {
  if (state.busyKind === 'read') {
    return `<div class="section-kicker">场景练习 · 本机存储</div>${statusBox('正在重新读取本机记录…')}`;
  }
  return `
    <div class="section-kicker">场景练习 · 本机存储</div>
    <div class="scene-error" role="alert">
      <b>未保存 · 暂时读不到本机记录，已暂停保存</b>
      <p>为了不覆盖已有的场景和对话，分组、开场白、发言和草稿都不会写入。请稍后重试。</p>
      <p class="hint-line">原因：${esc(readErrorLabel(cache.readError))}</p>
      <button class="btn primary tiny" type="button" data-scene="retry-read">重试读取</button>
    </div>
  `;
}

function render() {
  const root = state.root;
  if (!root) return;
  const active = activeScene();
  if (layerTitleEl) {
    layerTitleEl.textContent = active
      ? active.title
      : state.busyKind === 'group' ? '新词归类' : '场景练习';
  }
  const prevLog = $('.chat-log', root);
  const prevScroll = prevLog ? prevLog.scrollTop : 0;
  const nearBottom = !prevLog
    || prevLog.scrollHeight - prevLog.scrollTop - prevLog.clientHeight < 32;
  const stick = state.scrollToBottom || nearBottom;
  const prevInput = $('[data-scene-input]', root);
  const hadFocus = !!prevInput && document.activeElement === prevInput;
  const focusKey = prevInput && prevInput.dataset ? prevInput.dataset.sceneInputKey || '' : '';
  const selStart = prevInput && prevInput.selectionStart != null ? prevInput.selectionStart : null;
  const selEnd = prevInput && prevInput.selectionEnd != null ? prevInput.selectionEnd : null;
  const prevRInput = $('[data-rephrase-input]', root);
  const rHadFocus = !!prevRInput && document.activeElement === prevRInput;
  const rSelStart = prevRInput && prevRInput.selectionStart != null ? prevRInput.selectionStart : null;
  const rSelEnd = prevRInput && prevRInput.selectionEnd != null ? prevRInput.selectionEnd : null;
  const screen = screenKey();
  const screenChanged = screen !== lastRenderedScreen;
  const prevCount = prevLog
    ? prevLog.querySelectorAll('.chat-msg').length - (prevLog.querySelector('.bubble.typing') ? 1 : 0)
    : 0;
  const freshFrom = (!prevLog || screenChanged) ? Infinity : prevCount;
  lastRenderedScreen = screen;
  const prevHint = $('.scene-hint', root);
  const prevRephrase = $('.scene-rephrase', root);
  const hintOn = hintEligible() || state.hintClosing;
  const hintFresh = hintOn && !state.hintClosing && !prevHint;
  const rephraseOn = state.rephraseOpen || state.busyKind === 'rephrase' || !!state.rephrase;
  const rephraseFresh = state.rephraseFresh || (rephraseOn && !prevRephrase);
  state.rephraseFresh = false;

  let body;
  if (!state.hydrated) {
    body = `<div class="section-kicker">场景练习</div>${statusBox('正在准备场景库…')}`;
  } else if (cache.readState !== 'ok' && !cache.library) {
    body = readErrorHTML();
  } else if (state.readBlocked && !cache.library) {
    body = readErrorHTML();
  } else if (state.activeSceneId && cache.library) {
    body = renderScene(freshFrom, hintFresh, rephraseFresh);
  } else {
    body = renderLibraryList();
  }
  const paused = cache.readState !== 'ok' && cache.library ? savePauseHTML() : '';
  root.innerHTML = `<section class="scene-panel${screenChanged ? ' is-enter' : ''}">${storageFailHTML()}${unsavedHTML()}${paused}${body}</section>`;
  if (state.activeSceneId && cache.library) {
    const log = $('.chat-log', root);
    if (log) {
      log.scrollTop = stick ? log.scrollHeight : Math.min(prevScroll, log.scrollHeight);
    }
    if (!state.busyKind && (hadFocus || state.focusInput)) {
      const wantKey = hadFocus ? focusKey : state.activeSceneId;
      const inputs = root.querySelectorAll('[data-scene-input]');
      let input = null;
      for (let i = 0; i < inputs.length; i += 1) {
        if (!wantKey || inputs[i].dataset.sceneInputKey === wantKey) { input = inputs[i]; break; }
      }
      if (input) {
        try {
          input.focus({ preventScroll: true });
          const max = input.value.length;
          if (hadFocus && selStart != null) {
            input.setSelectionRange(Math.min(selStart, max), Math.min(selEnd == null ? selStart : selEnd, max));
          } else {
            input.setSelectionRange(max, max);
          }
        } catch (e) { /* ignore */ }
      }
    }
    state.focusInput = false;
    if (rHadFocus && state.rephraseOpen && !state.busyKind) {
      const rbox = $('[data-rephrase-input]', root);
      if (rbox) {
        try {
          rbox.focus({ preventScroll: true });
          const rmax = rbox.value.length;
          if (rSelStart != null) {
            rbox.setSelectionRange(Math.min(rSelStart, rmax), Math.min(rSelEnd == null ? rSelStart : rSelEnd, rmax));
          } else {
            rbox.setSelectionRange(rmax, rmax);
          }
        } catch (e) { /* ignore */ }
      }
    }
  }
  if (state.jumpTop) {
    state.jumpTop = false;
    const panel = $('.scene-panel', root) || root;
    const reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    try { panel.scrollIntoView({ block: 'start', behavior: reduced ? 'auto' : 'smooth' }); } catch (e) { /* ignore */ }
  }
  state.scrollToBottom = false;
}

/* ---------- 首页：长期场景库 ---------- */

function renderHome() {
  if (!homeListEl) return;
  const scenes = scenesSorted();
  let listBody;
  if (!cache.loaded && cache.readState === 'pending') {
    listBody = statusBox('正在读取场景库…');
  } else if (cache.readState !== 'ok') {
    listBody = `<div class="scene-error" role="alert">
      <b>暂时读不到场景库</b>
      <p>未改写任何旧数据；恢复后场景和对话会照常出现。</p>
      <p class="hint-line">原因：${esc(readErrorLabel(cache.readError))}</p>
      <button class="btn primary tiny" type="button" data-lib="retry-read">重试读取</button>
    </div>`;
  } else if (!scenes.length) {
    listBody = emptyGuideHTML();
  } else {
    const recent = scenes.slice(0, 3);
    const more = scenes.length - recent.length;
    const expanded = state.libraryExpanded;
    listBody = `
      <p class="hint-line">最近练过的场景；每天背完的新词会自动并进对应场景，对话一直保留。</p>
      <div class="scene-grid scene-lib-recent">${recent.map((scene) => sceneCardHTML(scene, true)).join('')}</div>
      ${more > 0 ? `<div class="action-row scene-lib-more">
        <button class="btn ghost tiny" type="button" data-lib="toggle-all">${expanded ? '收起全部场景' : `全部场景（${scenes.length}）`}</button>
      </div>` : ''}
      ${expanded ? `<div class="scene-lib-all" data-scene-lib-all>
        <div class="scene-grid">${scenes.map((scene) => sceneCardHTML(scene, true)).join('')}</div>
      </div>` : ''}
      <div class="action-row scene-lib-footer">
        <button class="btn ghost tiny" type="button" data-lib="organize" title="空场景重新归类；有对话的场景只增词、不迁出">整理场景</button>
      </div>
      ${state.confirmOrganize && state.organizePreview ? organizeConfirmHTML(state.organizePreview) : ''}
    `;
  }
  homeListEl.innerHTML = `
    <div class="scene-lib-head">
      <span class="section-kicker">场景练习 · 长期场景库</span>
      <span class="scene-lib-count">${scenes.length ? `${scenes.length} 个场景` : '还没有场景'}</span>
    </div>
    ${legacyBannerHTML()}
    ${storageFailHTML()}
    ${listBody}
    ${errorBox('group')}
    ${errorBox('organize')}
    ${noticeBox()}
  `;
}

function renderAll() {
  renderHome();
  if (state.root) render();
  renderLauncher();
}

/* ---------- 事件 ---------- */

async function mergeLegacyUpdate() {
  if (state.busyKind) return;
  if (cache.readState !== 'ok') {
    showNotice('暂时读不到场景库，未改写任何数据');
    return;
  }
  const info = state.legacyUpdate;
  if (!info) return;
  state.busyKind = 'group';
  renderAll();
  try {
    const api = store();
    const v2Raw = await api.get(LEGACY_V2_KEY);
    const v1Raw = await api.get(LEGACY_V1_KEY);
    const sessions = collectLegacySessions(v2Raw, v1Raw);
    const sigs = legacySigs(v2Raw, v1Raw);
    const next = clone(cache.library);
    const report = foldSessions(next, sessions, { initial: false });
    next.migration.sources = { v1: sigs.v1 || null, v2: sigs.v2 || null };
    next.migration.dismissed = { v1: null, v2: null };
    next.migration.doneAt = Date.now();
    next.updatedAt = Date.now();
    cache.library = next;
    await persistLibrary();
    state.legacyUpdate = null;
    state.busyKind = '';
    state.notice = `已并入旧版更新：${report.addedMessages} 条消息、${report.addedWords} 个词；旧数据未被改写。`;
    queueSyncReview();
    renderAll();
  } catch (error) {
    state.busyKind = '';
    state.error = friendlyError(error);
    state.errorKind = 'group';
    renderAll();
  }
}

async function dismissLegacyUpdate() {
  if (!state.legacyUpdate || cache.readState !== 'ok') return;
  // 和 mergeLegacyUpdate 一样：有回复在途时不动 cache.library，否则在途回复会写进被换掉的旧对象
  if (state.busyKind) {
    showNotice('等这轮回复结束再操作');
    return;
  }
  const next = clone(cache.library);
  next.migration.dismissed = {
    v1: state.legacyUpdate.sigs.v1 || null,
    v2: state.legacyUpdate.sigs.v2 || null
  };
  const prev = cache.library;
  cache.library = next;
  const ok = await persistLibrary().then(() => !cache.dirty);
  if (!ok) {
    cache.library = prev;
    state.error = '保存「不再提示」失败，未改写旧数据；可以稍后再试。';
    state.errorKind = 'group';
    renderAll();
    return;
  }
  state.legacyUpdate = null;
  renderAll();
}

function handleAction(kind) {
  if (kind === 'organize') {
    askOrganize();
  } else if (kind === 'confirm-organize') {
    const preview = state.organizePreview;
    if (preview) runOrganize(preview);
  } else if (kind === 'cancel-organize') {
    cancelOrganize();
  } else if (kind === 'back') {
    dismissRephraseNow();
    const wasHome = state.isHomeScene;
    state.activeSceneId = '';
    state.explain = null;
    state.explainWord = '';
    state.error = '';
    state.errorKind = '';
    state.notice = '';
    state.confirmOrganize = false;
    state.organizePreview = null;
    state.draft = '';
    state.rephraseFilled = '';
    state.jumpTop = true;
    state.epoch += 1;
    persistLibrary();
    queueSyncReview();
    if (wasHome) {
      state.isHomeScene = false;
      state.root = null;
      if (homePanelEl) homePanelEl.hidden = true;
      renderHome();
      const home = $('[data-scene-library]', document) || homeRootEl;
      if (home && home.scrollIntoView) {
        const reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
        try { home.scrollIntoView({ block: 'start', behavior: reduced ? 'auto' : 'smooth' }); } catch (e) { /* ignore */ }
      }
    } else {
      renderAll();
    }
  } else if (kind === 'send') {
    sendDraft();
  } else if (kind === 'open-rephrase') {
    openRephrase(null, false);
  } else if (kind === 'hint-rephrase') {
    openRephrase(state.draft, true);
  } else if (kind === 'dismiss-hint') {
    hideHint(true);
  } else if (kind === 'submit-rephrase') {
    requestRephrase();
  } else if (kind === 'retry-rephrase') {
    retryRephrase();
  } else if (kind === 'close-rephrase') {
    closeRephrase();
  } else if (kind === 'use-rephrase' || kind === 'send-rephrase') {
    // handled by the caller with the index
  } else if (kind === 'retry' || kind === 'retry-chat') {
    retryReply();
  } else if (kind === 'retry-group') {
    if (state.batchWords.length) mergeBatch(state.batchWords);
  } else if (kind === 'retry-organize') {
    const preview = organizePreview();
    if (preview.movable.length) runOrganize(preview);
  } else if (kind === 'retry-explain') {
    if (state.lastExplainWord) explainOne(state.lastExplainWord, { force: true });
  } else if (kind === 'close-explain') {
    state.explain = null;
    state.explainWord = '';
    state.error = '';
    state.errorKind = '';
    renderAll();
  } else if (kind === 'retry-read') {
    retryRead();
  }
}

function bind(root) {
  if (!root || boundRoots.has(root)) return;
  boundRoots.add(root);
  root.addEventListener('click', (event) => {
    const target = event.target && event.target.closest ? event.target : null;
    if (!target) return;
    const wordBtn = target.closest('[data-scene-word]');
    if (wordBtn) { explainOne(wordBtn.dataset.sceneWord); return; }
    const sceneBtn = target.closest('[data-scene-id]');
    if (sceneBtn) { enterScene(sceneBtn.dataset.sceneId); return; }
    const libBtn = target.closest('[data-lib]');
    if (libBtn) {
      if (libBtn.dataset.lib === 'merge-legacy') { mergeLegacyUpdate(); return; }
      if (libBtn.dataset.lib === 'dismiss-legacy') { dismissLegacyUpdate(); return; }
      if (libBtn.dataset.lib === 'retry-read') { retryRead(); return; }
      return;
    }
    const action = target.closest('[data-scene]');
    if (!action) return;
    const kind = action.dataset.scene;
    if (kind === 'use-rephrase' || kind === 'send-rephrase') {
      useRephrase(Number(action.dataset.rephraseIndex), kind === 'send-rephrase');
      return;
    }
    handleAction(kind);
  });
  root.addEventListener('input', (event) => {
    if (!event.target || !event.target.matches) return;
    if (event.target.matches('[data-rephrase-input]')) {
      state.rephraseInput = event.target.value;
      return;
    }
    if (!event.target.matches('[data-scene-input]')) return;
    state.draft = event.target.value;
    const scene = activeScene();
    if (scene) scene.draft = state.draft;
    if (state.hintDismissed && state.hintDismissed !== state.draft) state.hintDismissed = '';
    scheduleHintCheck();
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => { if (cache.library) persistLibrary(); }, 600);
  });
  root.addEventListener('keydown', (event) => {
    const el = event.target;
    const isChat = !!el && !!el.matches && el.matches('[data-scene-input]');
    const isRephrase = !!el && !!el.matches && el.matches('[data-rephrase-input]');
    if (isRephrase) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeRephrase();
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        requestRephrase();
      }
      return;
    }
    if (event.key === 'Escape') {
      // 这里已经处理掉的 Esc 只关最内层（换说法 / 讲解），不能再冒泡到
      // ensureLayer() 里挂在 document 上的监听，否则整个场景层会被一起关掉。
      if (state.rephraseOpen && state.busyKind !== 'rephrase') {
        event.preventDefault();
        event.stopPropagation();
        closeRephrase();
        return;
      }
      if (state.explain || state.errorKind === 'explain') {
        event.stopPropagation();
        state.explain = null;
        state.explainWord = '';
        state.error = '';
        state.errorKind = '';
        renderAll();
        return;
      }
    }
    if (!isChat) return;
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      sendDraft();
    }
  });
}

let lifecycleBound = false;
function bindLifecycle() {
  if (lifecycleBound) return;
  lifecycleBound = true;
  window.addEventListener('pagehide', flushNow);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) flushNow();
  });
  window.addEventListener('worddesk:storage-fail', (event) => {
    const detail = event && event.detail || {};
    const keys = Array.isArray(detail.keys) ? detail.keys : [];
    // Only scene-library writes matter here; word/SRS/settings failures have
    // their own toast and must not make the scene panel look broken.
    if (!keys.some((key) => String(key).indexOf('sceneLibrary.') === 0)) return;
    const count = Number(detail.count);
    state.storageFails = Number.isFinite(count) && count > 0 ? count : state.storageFails + 1;
    state.storageError = typeof detail.error === 'string' ? detail.error : '';
    renderAll();
  });
  window.addEventListener('worddesk:storage-ok', (event) => {
    const detail = event && event.detail || {};
    const keys = Array.isArray(detail.keys) ? detail.keys : [];
    if (!keys.some((key) => String(key).indexOf('sceneLibrary.') === 0)) return;
    if (!state.storageFails && !state.storageError) return;
    state.storageFails = 0;
    state.storageError = '';
    renderAll();
  });
}

/* ---------- 独立对话层 ---------- */

function ensureLayer() {
  if (layerEl) return layerEl;
  layerEl = document.createElement('div');
  layerEl.id = 'sceneLayer';
  layerEl.className = 'scene-layer';
  layerEl.hidden = true;
  layerEl.innerHTML = `
    <div class="scene-layer-shell" role="dialog" aria-modal="true" aria-label="场景对话">
      <div class="scene-layer-head">
        <button class="btn ghost tiny" type="button" data-scene="layer-back">← 返回</button>
        <span class="scene-layer-title" data-scene-layer-title>场景对话</span>
        <span class="scene-layer-note">记录存本机 · 回复由 DSH 模型生成</span>
      </div>
      <div class="scene-layer-body" data-scene-layer-body></div>
    </div>
  `;
  document.body.appendChild(layerEl);
  layerBodyEl = $('[data-scene-layer-body]', layerEl);
  layerTitleEl = $('[data-scene-layer-title]', layerEl);
  bind(layerBodyEl);
  layerEl.addEventListener('click', (event) => {
    const target = event.target && event.target.closest ? event.target : null;
    if (target && target.closest('[data-scene="layer-back"]')) closeLayer();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && layerOpen) {
      event.preventDefault();
      closeLayer();
    }
  });
  return layerEl;
}

function openLayer() {
  ensureLayer();
  layerOpen = true;
  layerEl.hidden = false;
  layerEl.classList.toggle('is-home', !!state.isHomeScene);
  document.body.classList.add('scene-layer-open');
}

function closeLayer() {
  if (!layerOpen) return;
  layerOpen = false;
  if (layerEl) layerEl.hidden = true;
  document.body.classList.remove('scene-layer-open');
  if (cache.dirty) persistLibrary();
  if (state.isHomeScene) {
    state.isHomeScene = false;
    state.activeSceneId = '';
    state.draft = '';
    state.explain = null;
    state.explainWord = '';
    state.lastExplainWord = '';
    state.rephrase = null;
    state.rephraseInput = '';
    state.error = '';
    state.errorKind = '';
    state.notice = '';
    state.root = null;
    renderHome();
    return;
  }
  // 背词完成后进来的：保留本轮状态，回到成绩页并给出「继续对话」入口。
  renderLauncher();
}

/** 完成页里的一行入口：让「下一步」始终看得见，也不再堆叠对话。 */
function renderLauncher() {
  const host = launcherHostEl;
  if (!host) return;
  if (!host.__sceneLauncherBound) {
    host.__sceneLauncherBound = true;
    host.addEventListener('click', (event) => {
      const target = event.target && event.target.closest ? event.target : null;
      if (!target || !target.closest('[data-scene="open-layer"]')) return;
      openLayer();
      renderAll();
      state.focusInput = true;
      render();
    });
  }
  const scene = activeScene();
  const busy = state.busyKind === 'group' || state.busyKind === 'organize' || state.busyKind === 'read';
  let text;
  if (state.readBlocked || cache.readState !== 'ok') text = '场景库暂时读不到，未改写任何数据。';
  else if (busy) text = '正在把这一轮的词归入场景…';
  else if (scene) text = `已经在「${scene.title}」里，可以接着聊。`;
  else text = '本轮词已并入场景库，去场景里聊一聊。';
  host.innerHTML = `
    <div class="scene-launcher">
      <div class="scene-launcher-text">
        <b>下一步 · 场景对话</b>
        <span>${esc(text)}</span>
      </div>
      <button class="btn primary tiny" type="button" data-scene="open-layer">${busy ? '查看进度' : '进入场景对话'} →</button>
    </div>
  `;
}

/* ---------- 首页入口 ---------- */

function openHomeScene(id) {
  const scene = cache.library && cache.library.scenes.find((s) => s.id === id);
  if (!scene) return;
  dismissRephraseNow();
  state.isHomeScene = true;
  state.activeSceneId = id;
  state.rephraseFilled = '';
  state.epoch += 1;
  launcherHostEl = null;
  ensureLayer();
  state.root = layerBodyEl;
  openLayer();
  state.explain = null;
  state.explainWord = '';
  state.error = '';
  state.errorKind = '';
  state.notice = '';
  state.confirmOrganize = false;
  state.organizePreview = null;
  ensureChat(scene);
  state.draft = str(scene.draft);
  state.scrollToBottom = true;
  state.jumpTop = true;
  state.focusInput = true;
  persistLibrary();
  render();
  renderHome();
}

function bindHome(container) {
  if (homeBound) return;
  homeBound = true;
  container.addEventListener('click', (event) => {
    const target = event.target && event.target.closest ? event.target : null;
    if (!target) return;
    // The chat panel below the list has its own delegated handlers. Without
    // this guard a send/back click would run twice through bubbling.
    if (homePanelEl && homePanelEl.contains(target)) return;
    const card = target.closest('[data-scene-id]');
    if (card) { openHomeScene(card.dataset.sceneId); return; }
    const libBtn = target.closest('[data-lib]');
    if (libBtn) {
      const kind = libBtn.dataset.lib;
      if (kind === 'toggle-all') {
        state.libraryExpanded = !state.libraryExpanded;
        renderHome();
        return;
      }
      if (kind === 'organize') { askOrganize(); return; }
      if (kind === 'merge-legacy') { mergeLegacyUpdate(); return; }
      if (kind === 'dismiss-legacy') { dismissLegacyUpdate(); return; }
      if (kind === 'retry-read') { retryRead(); return; }
      return;
    }
    const action = target.closest('[data-scene]');
    if (!action) return;
    handleAction(action.dataset.scene);
  });
}

async function mountLibrary(container) {
  if (!container) return;
  bindLifecycle();
  homeRootEl = container;
  container.innerHTML = `
    <div class="scene-lib" data-scene-library>
      <div class="scene-lib-list" data-scene-lib-list></div>
      <div class="scene-lib-panel" data-scene-lib-panel hidden></div>
    </div>
  `;
  homeListEl = $('[data-scene-lib-list]', container);
  homePanelEl = $('[data-scene-lib-panel]', container);
  bindHome(container);
  await loadLibrary(true);
  renderHome();
  if (state.isHomeScene && state.activeSceneId && homePanelEl) {
    bind(homePanelEl);
    render();
  }
}

/* ---------- 完成页入口 ---------- */

async function mount(options) {
  const container = options && options.container;
  if (!container) return;
  const roundKey = str(options.batchKey);
  const words = normalizeWords(options.words);
  const fresh = roundKey !== state.roundKey;
  const epoch = state.epoch + 1;
  state.epoch = epoch;

  if (fresh) {
    state.mode = 'round';
    state.roundKey = roundKey;
    state.batchWords = words;
    state.activeSceneId = '';
    state.explain = null;
    state.explainWord = '';
    state.lastExplainWord = '';
    state.rephrase = null;
    state.rephraseInput = '';
    state.rephraseOpen = false;
    state.rephraseClosing = false;
    state.rephraseFresh = false;
    state.rephraseIntent = '';
    state.lastRephraseIntent = '';
    state.rephraseSending = false;
    state.rephraseFilled = '';
    state.hintDismissed = '';
    state.hintClosing = false;
    state.busyKind = '';
    state.error = '';
    state.errorKind = '';
    state.notice = '';
    state.draft = '';
    state.hydrated = false;
    state.scrollToBottom = true;
    state.confirmOrganize = false;
    state.organizePreview = null;
    state.retryNotice = false;
    state.isHomeScene = false;
  } else if (words.length) {
    state.batchWords = words;
  }

  if (state.isHomeScene && homePanelEl) {
    state.isHomeScene = false;
    homePanelEl.hidden = true;
  }
  launcherHostEl = container;
  ensureLayer();
  state.root = layerBodyEl;
  openLayer();
  bindLifecycle();
  bind(layerBodyEl);
  if (fresh) render();
  await loadLibrary(true);
  if (state.epoch !== epoch) return;
  state.hydrated = true;
  if (cache.readState !== 'ok') {
    state.readBlocked = true;
    render();
    renderLauncher();
    return;
  }
  state.readBlocked = false;
  if (words.length && state.roundKey && state.roundKey !== state.mergedRoundKey) {
    state.mergedRoundKey = state.roundKey;
    await mergeBatch(words);
  } else {
    render();
  }
  renderLauncher();
}

/* ---------- 对外接口 ---------- */

window.WordDeskScenes = {
  mount,
  mountLibrary,
  mountReview,
  clearReview,
  flush: flushNow,
  refreshHome: renderHome,
  reloadStore: async (force) => {
    const result = await loadLibrary(force !== false);
    const lib = result.library || { scenes: [] };
    return {
      state: result.readState,
      error: result.readError,
      count: lib.scenes.length,
      messages: lib.scenes.reduce((n, scene) => n + scene.chats.length, 0)
    };
  },
  storageStats: () => ({
    failures: state.storageFails,
    lastError: state.storageError,
    readState: cache.readState,
    readError: cache.readError,
    dirty: cache.dirty,
    scenes: cache.library ? cache.library.scenes.length : 0,
    reviewReadState: review.readState,
    reviewReadError: review.readError,
    reviewItems: review.items.length,
    legacyUpdate: state.legacyUpdate
  }),
  libraryStats: () => ({
    readState: cache.readState,
    readError: cache.readError,
    dirty: cache.dirty,
    scenes: cache.library ? cache.library.scenes.map((scene) => ({
      id: scene.id,
      title: scene.title,
      words: scene.words.length,
      messages: scene.chats.length,
      lastAt: scene.lastAt
    })) : [],
    legacyUpdate: state.legacyUpdate,
    migration: cache.library ? cache.library.migration : null
  }),
  hasUnsaved: () => Boolean(cache.library
    && (cache.dirty || state.storageFails > 0 || cache.readState !== 'ok'))
};
})();
