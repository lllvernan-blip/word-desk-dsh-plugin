/* =========================================================
   单词场景练习台 · 长期场景库（Word Desk 插件增强）
   ---------------------------------------------------------
   新数据只写 sceneLibrary.v1；旧 scenePractice.v1/v2 只读迁移不改写。
   对话、草稿、复习集只留在页面 IndexedDB；插件和桥不落盘。
   ========================================================= */
(() => {
'use strict';

const LIB_KEY = 'sceneLibrary.v1';
const LIB_VERSION = 1;
const LEGACY_V2_KEY = 'scenePractice.v2';
const LEGACY_V1_KEY = 'scenePractice.v1';
const MAX_NEW_SCENES = 6;
const PROMPT_MAX_SCENES = 60;
const PROMPT_WORDS_PER_SCENE = 12;
const PROMPT_USER_BUDGET = 3600;

const $ = (sel, root) => (root || document).querySelector(sel);
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const str = (v) => (typeof v === 'string' ? v.trim() : '');
const bridge = () => (window.WordDeskBridge && typeof window.WordDeskBridge.ask === 'function') ? window.WordDeskBridge : null;
const clone = (value) => (value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value);
const store = () => (window.WordDeskStore && typeof window.WordDeskStore.get === 'function' && typeof window.WordDeskStore.set === 'function' ? window.WordDeskStore : null);
const newId = (prefix) => prefix + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
const clip = (text, max) => { const t = str(text); return t.length > max ? t.slice(0, max - 1) + '…' : t; };
const wordKey = (word) => String(word || '').trim().toLowerCase();
const normalizeTitle = (title) => String(title || '').replace(/\s+/g, ' ').trim().toLowerCase();
const reducedMotion = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

const state = {
  root: null, isHomeScene: false, epoch: 0, mode: 'list', roundKey: '', mergedRoundKey: '',
  batchWords: [], activeSceneId: '', explain: null, explainWord: '', lastExplainWord: '',
  rephrase: null, rephraseInput: '', rephraseOpen: false, rephraseClosing: false, rephraseFresh: false,
  rephraseIntent: '', lastRephraseIntent: '', rephraseSending: false, rephraseFilled: '',
  hintDismissed: '', hintClosing: false, busyKind: '', error: '', errorKind: '', notice: '',
  draft: '', hydrated: true, scrollToBottom: false, jumpTop: false, focusInput: false,
  confirmOrganize: false, organizePreview: null, retryNotice: false, retryNoticeKind: '',
  readBlocked: false, storageFails: 0, storageError: '', legacyUpdate: null, libraryExpanded: false
};

let lastRenderedScreen = null;
function screenKey() {
  if (state.readBlocked) return 'blocked';
  if (!state.hydrated) return 'loading';
  if (state.busyKind === 'group') return 'grouping';
  return state.activeSceneId ? 'chat:' + state.activeSceneId : 'list';
}

const cache = { loaded: false, readState: 'pending', readError: '', dirty: false, writeSeq: 0, library: null };
let persistChain = Promise.resolve(), noticeTimer = null, draftTimer = null, rephraseCloseTimer = null, hintCloseTimer = null, hintCheckTimer = null;
const boundRoots = new WeakSet();
let homeListEl = null, homePanelEl = null, homeRootEl = null, homeBound = false;
let layerEl = null, layerBodyEl = null, layerTitleEl = null, layerOpen = false, launcherHostEl = null;

function clearTransientUi() {
  state.explain = null; state.explainWord = '';
  state.error = ''; state.errorKind = ''; state.notice = '';
  state.confirmOrganize = false; state.organizePreview = null;
}

/* ---------- 下一轮复习集（独立 key） ---------- */
const REVIEW_KEY = 'sceneReview.v1';
const REVIEW_VERSION = 1;
let reviewEl = null, reviewBound = false, reviewChain = Promise.resolve();
const review = { loaded: false, readState: 'pending', readError: '', items: [], dirty: false, saveError: false };

function normalizeReview(saved) {
  if (saved == null) return [];
  if (typeof saved !== 'object' || Array.isArray(saved) || saved.version !== REVIEW_VERSION || !Array.isArray(saved.items)) return null;
  return saved.items
    .filter((it) => it && typeof it.word === 'string' && it.word.trim())
    .map((it) => ({
      word: it.word.trim(), zh: typeof it.zh === 'string' ? it.zh : '',
      scene: typeof it.scene === 'string' ? it.scene : '', sceneId: typeof it.sceneId === 'string' ? it.sceneId : '',
      at: Number(it.at) || 0
    }));
}

async function loadReview() {
  const api = store();
  if (!api) { review.readState = 'failed'; review.readError = 'store-not-ready'; review.loaded = false; return review; }
  try {
    const items = normalizeReview(await api.get(REVIEW_KEY));
    if (!items) { review.readState = 'failed'; review.readError = 'unrecognized-format'; review.loaded = false; return review; }
    review.items = items; review.readState = 'ok'; review.readError = ''; review.loaded = true;
  } catch (e) { review.readState = 'failed'; review.readError = String((e && e.message) || e || 'read-failed'); review.loaded = false; }
  return review;
}

async function saveReview(items) {
  const api = store();
  if (!api || review.readState !== 'ok') { review.dirty = true; return false; }
  try {
    const ok = await api.set(REVIEW_KEY, { version: REVIEW_VERSION, updatedAt: Date.now(), items: Array.isArray(items) ? items : review.items });
    review.dirty = ok === false; review.saveError = ok === false;
    return ok !== false;
  } catch (e) { review.dirty = true; review.saveError = true; return false; }
}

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
  const forms = new Set([w, w + 's', w + 'ed', w + 'ing']);
  if (/[^aeiou]y$/.test(w)) { const stem = w.slice(0, -1); forms.add(stem + 'ies'); forms.add(stem + 'ied'); }
  if (/e$/.test(w)) { forms.add(w + 'd'); forms.add(w.slice(0, -1) + 'ing'); }
  if (/(s|x|z|ch|sh|o)$/.test(w)) forms.add(w + 'es');
  (IRREGULAR_FORMS[w] || []).forEach((f) => forms.add(f));
  return Array.from(forms);
}

function usedInText(text, word) {
  const w = String(word || '').trim().toLowerCase(), raw = String(text || '').toLowerCase();
  if (!w || !raw) return false;
  const pattern = wordForms(w).sort((a, b) => b.length - a.length)
    .map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')).join('|');
  return new RegExp('(^|[^a-z])(?:' + pattern + ')(?=$|[^a-z])', 'i').test(raw);
}

function userTextOf(scene, ownOnly) {
  const chat = scene && Array.isArray(scene.chats) ? scene.chats : [];
  return chat.filter((m) => m && m.role === 'user' && str(m.text) && (!ownOnly || !m.viaRephrase)).map((m) => m.text).join(' \n ');
}

function sceneSaidCount(scene) {
  if (!scene || !Array.isArray(scene.words)) return 0;
  const text = userTextOf(scene, true);
  return text ? scene.words.reduce((n, w) => n + (usedInText(text, w.word) ? 1 : 0), 0) : 0;
}

function sceneTotal(scene) { return scene && Array.isArray(scene.words) ? scene.words.length : 0; }
function sceneComplete(scene) { const total = sceneTotal(scene); return total > 0 && sceneSaidCount(scene) >= total; }
function sceneHasDialog(scene) { return !!(scene && Array.isArray(scene.chats) && scene.chats.some((m) => m && (m.role === 'user' || (m.role === 'assistant' && !m.opening)))); }
function sceneEngaged(scene) { return !!(scene && (sceneHasDialog(scene) || scene.rephrased)); }

function unspokenFromLibrary() {
  const out = [];
  if (!cache.library) return out;
  cache.library.scenes.forEach((scene) => {
    if (!sceneEngaged(scene)) return;
    const ownText = userTextOf(scene, true);
    (scene.words || []).forEach((w) => {
      if (!usedInText(ownText, w.word)) out.push({ word: w.word, zh: str(w.zh), scene: str(scene.title), sceneId: scene.id, at: Date.now() });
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

async function syncReview() {
  if (!cache.library || cache.readState !== 'ok' || state.readBlocked) return;
  if (!review.loaded) await loadReview();
  if (review.readState !== 'ok') return;
  const earlier = new Map(review.items.map((it) => [String(it.word || '').toLowerCase(), Number(it.at) || 0]));
  const fresh = unspokenFromLibrary();
  fresh.forEach((it) => { const old = earlier.get(String(it.word).toLowerCase()); if (old) it.at = old; });
  const merged = mergeReviewItems(fresh);
  if (JSON.stringify(merged) === JSON.stringify(review.items)) { refreshReview(); return; }
  if (await saveReview(merged)) review.items = merged;
  refreshReview();
}

const queueSyncReview = () => { reviewChain = reviewChain.then(syncReview, () => {}); return reviewChain; };

async function clearReview(words) {
  if (!Array.isArray(words) || !words.length) return;
  if (!review.loaded) await loadReview();
  if (review.readState !== 'ok') return;
  const drop = new Set(words.map((w) => String(w || '').trim().toLowerCase()).filter(Boolean));
  const next = review.items.filter((it) => !drop.has(it.word.toLowerCase()));
  if (next.length !== review.items.length && await saveReview(next)) review.items = next;
  refreshReview();
}

function refreshReview() {
  if (!reviewEl) return;
  if (review.readState === 'failed') {
    reviewEl.hidden = false;
    reviewEl.innerHTML = '<div class="scene-review-bar is-muted" data-review-bar><span class="scene-resume-kicker">下一轮复习</span><span class="scene-resume-meta">复习集暂时读不到，未改写旧数据</span><button class="btn ghost tiny" type="button" data-review="retry">重试</button></div>';
    return;
  }
  if (!review.items.length) { reviewEl.hidden = true; reviewEl.innerHTML = ''; return; }
  const shown = review.items.slice(0, 6);
  reviewEl.hidden = false;
  reviewEl.innerHTML = `<div class="scene-review-bar" data-review-bar><div class="scene-review-main"><span class="scene-resume-kicker">下一轮复习</span><b class="scene-resume-title">还有 ${review.items.length} 个词没说出口</b><span class="scene-review-words">${shown.map((it) => `<span class="scene-word"><b>${esc(it.word)}</b>${it.zh ? `<span>${esc(it.zh)}</span>` : ''}</span>`).join('')}${review.items.length > shown.length ? '<span class="scene-review-more">…</span>' : ''}</span></div>${review.saveError ? '<button class="btn ghost tiny" type="button" data-review="save">重试保存</button>' : ''}<button class="btn tiny" type="button" data-review="start">练这 ${review.items.length} 个词</button></div>`;
}

async function mountReview(container) {
  if (!container) return;
  reviewEl = container;
  if (!reviewBound) {
    reviewBound = true;
    container.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-review]') : null;
      if (!btn) return;
      if (btn.dataset.review === 'retry') loadReview().then(refreshReview);
      else if (btn.dataset.review === 'save') saveReview(review.items).then(() => refreshReview());
      else if (btn.dataset.review === 'start') window.dispatchEvent(new CustomEvent('worddesk:review-start', { detail: { words: review.items.map((it) => ({ word: it.word, zh: it.zh })) } }));
    });
  }
  if (!review.loaded) await loadReview();
  refreshReview();
}

/* ---------- 规范化与只读旧数据迁移 ---------- */
const messageSig = (m) => [m && m.role, m && m.text, (m && m.zh) || '', JSON.stringify((m && m.correction) || null), m && m.viaRephrase ? '1' : '', m && m.opening ? 'o' : ''].join('\u0001');

function normalizeWords(list) {
  const out = [], seen = new Set();
  (Array.isArray(list) ? list : []).forEach((item) => {
    const word = typeof item === 'string' ? item : item && item.word, zh = typeof item === 'string' ? '' : item && item.zh;
    const w = typeof word === 'string' ? word.trim() : '', key = w.toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key); out.push({ word: w, zh: str(zh) });
  });
  return out;
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function hashString(input) {
  const text = String(input == null ? '' : input);
  let h1 = 0x811c9dc5, h2 = 5381;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 16777619);
    h2 = Math.imul(h2, 33) ^ code;
  }
  return ((h1 >>> 0).toString(16).padStart(8, '0')) + ((h2 >>> 0).toString(16).padStart(8, '0')) + ':' + text.length;
}
function legacySig(raw) { if (raw == null) return null; try { return hashString(stableStringify(raw)); } catch (e) { return 'unreadable'; } }

const emptyLibrary = () => ({ version: LIB_VERSION, updatedAt: 0, scenes: [], migration: { doneAt: 0, sources: { v1: null, v2: null }, sceneMap: {}, dismissed: {} } });

function normalizeMessage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw.role !== 'user' && raw.role !== 'assistant')) return null;
  const text = str(raw.text);
  if (!text) return null;
  const out = { id: str(raw.id), role: raw.role, text, zh: str(raw.zh) };
  if (raw.opening) out.opening = true;
  if (raw.viaRephrase) out.viaRephrase = true;
  if (raw.correction && typeof raw.correction === 'object' && !Array.isArray(raw.correction)) {
    const c = { original: str(raw.correction.original), fixed: str(raw.correction.fixed), note: str(raw.correction.note) };
    if (c.fixed || c.original || c.note) out.correction = c;
  }
  return out;
}

function normalizeLibrary(saved) {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved) || saved.version !== LIB_VERSION || !Array.isArray(saved.scenes) || !saved.migration || typeof saved.migration !== 'object' || Array.isArray(saved.migration)) return null;
  const out = emptyLibrary();
  out.updatedAt = Number(saved.updatedAt) || 0;
  out.migration.doneAt = Number(saved.migration.doneAt) || 0;
  ['v1', 'v2'].forEach((k) => {
    const s = saved.migration.sources && saved.migration.sources[k];
    out.migration.sources[k] = typeof s === 'string' ? s : null;
    const d = saved.migration.dismissed && saved.migration.dismissed[k];
    if (saved.migration.dismissed && typeof saved.migration.dismissed === 'object') out.migration.dismissed[k] = typeof d === 'string' ? d : null;
  });
  if (saved.migration.sceneMap && typeof saved.migration.sceneMap === 'object' && !Array.isArray(saved.migration.sceneMap)) {
    Object.keys(saved.migration.sceneMap).forEach((k) => { if (typeof saved.migration.sceneMap[k] === 'string' && saved.migration.sceneMap[k]) out.migration.sceneMap[k] = saved.migration.sceneMap[k]; });
  }
  const ids = new Set(), titles = new Set(), words = new Set();
  for (const raw of saved.scenes) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const id = str(raw.id), title = str(raw.title), titleKey = normalizeTitle(title);
    if (!id || !title || !titleKey || ids.has(id) || titles.has(titleKey) || !Array.isArray(raw.words) || !Array.isArray(raw.chats)) return null;
    ids.add(id); titles.add(titleKey);
    const scene = { id, title, desc: str(raw.desc), opening: str(raw.opening), words: [], chats: [], draft: str(raw.draft), rephrased: !!raw.rephrased, createdAt: Number(raw.createdAt) || 0, updatedAt: Number(raw.updatedAt) || 0, lastAt: Number(raw.lastAt) || 0, parkedDrafts: [] };
    for (const item of raw.words) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const key = wordKey(item.word), label = str(item.word);
      if (!key || !label || words.has(key)) return null;
      words.add(key); scene.words.push({ word: label, zh: str(item.zh) });
    }
    const chatIds = new Set();
    for (const c of raw.chats) {
      const msg = normalizeMessage(c);
      if (!msg || !msg.id || chatIds.has(msg.id)) return null;
      chatIds.add(msg.id); scene.chats.push(msg);
    }
    if (Array.isArray(raw.parkedDrafts)) {
      raw.parkedDrafts.forEach((e) => { if (e && typeof e === 'object' && str(e.text)) scene.parkedDrafts.push({ text: str(e.text), at: Number(e.at) || 0 }); });
    }
    out.scenes.push(scene);
  }
  return out;
}

function normalizeLegacySession(raw, fallbackKey) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.scenes) || !raw.scenes.length) return null;
  const scenes = [];
  for (const r of raw.scenes) {
    if (!r || typeof r !== 'object' || Array.isArray(r) || !str(r.id)) return null;
    scenes.push({ id: str(r.id), title: str(r.title) || '未命名场景', desc: str(r.desc), opening: str(r.opening), words: normalizeWords(r.words), chats: Array.isArray(r.chats) ? r.chats.map(normalizeMessage).filter(Boolean) : [] });
  }
  const chats = {}, drafts = {}, rephraseScenes = {};
  if (raw.chats && typeof raw.chats === 'object' && !Array.isArray(raw.chats)) {
    Object.keys(raw.chats).forEach((id) => { chats[id] = (Array.isArray(raw.chats[id]) ? raw.chats[id] : []).map(normalizeMessage).filter(Boolean); });
  }
  if (raw.drafts && typeof raw.drafts === 'object' && !Array.isArray(raw.drafts)) {
    Object.keys(raw.drafts).forEach((id) => { if (str(raw.drafts[id])) drafts[id] = str(raw.drafts[id]); });
  }
  if (raw.rephraseScenes && typeof raw.rephraseScenes === 'object' && !Array.isArray(raw.rephraseScenes)) {
    Object.keys(raw.rephraseScenes).forEach((id) => { if (raw.rephraseScenes[id]) rephraseScenes[id] = Number(raw.rephraseScenes[id]) || 1; });
  }
  return { key: str(raw.key) || str(fallbackKey), scenes, chats, drafts, rephraseScenes, updatedAt: Number(raw.updatedAt) || 0 };
}

const isV2Store = (raw) => !!(raw && typeof raw === 'object' && !Array.isArray(raw) && raw.version === 2 && raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions));

function collectLegacySessions(v2Raw, v1Raw) {
  const sessions = [];
  const pushStore = (raw, source) => {
    Object.keys(raw.sessions).forEach((key) => {
      const record = normalizeLegacySession(raw.sessions[key], key);
      if (!record) throw new Error(`legacy-${source}-format`);
      sessions.push({ source, key: record.key || key, record });
    });
  };
  if (v2Raw != null) { if (!isV2Store(v2Raw)) throw new Error('legacy-v2-format'); pushStore(v2Raw, 'v2'); }
  if (v1Raw != null) {
    if (isV2Store(v1Raw)) pushStore(v1Raw, 'v1');
    else {
      if (typeof v1Raw !== 'object' || Array.isArray(v1Raw)) throw new Error('legacy-v1-format');
      const record = normalizeLegacySession(v1Raw, v1Raw.key);
      if (!record || !record.key) throw new Error('legacy-v1-format');
      sessions.push({ source: 'v1', key: record.key, record });
    }
  }
  return sessions.sort((a, b) => (a.key === b.key && a.source !== b.source ? (a.source === 'v2' ? -1 : 1) : (a.record.updatedAt || 0) - (b.record.updatedAt || 0)));
}

function makeScene(fields) {
  return {
    id: fields.id, title: fields.title, desc: str(fields.desc), opening: str(fields.opening),
    words: [], chats: [], draft: str(fields.draft), rephrased: !!fields.rephrased,
    createdAt: fields.createdAt || Date.now(), updatedAt: fields.updatedAt || Date.now(), lastAt: fields.lastAt || 0,
    parkedDrafts: Array.isArray(fields.parkedDrafts) ? fields.parkedDrafts : []
  };
}
const findSceneByTitle = (lib, title) => { const k = normalizeTitle(title); return k ? (lib.scenes.find((s) => normalizeTitle(s.title) === k) || null) : null; };
function sceneIdForTitle(lib, title) {
  const base = 'sc-' + hashString('title:' + normalizeTitle(title)).split(':')[0];
  let id = base, n = 2;
  while (lib.scenes.some((s) => s.id === id)) { id = base + '-' + n; n += 1; }
  return id;
}
function addWordToScene(lib, owned, scene, word, zh) {
  const key = wordKey(word);
  if (!key) return false;
  if (owned.has(key)) {
    if (owned.get(key) === scene.id && !scene.words.some((w) => wordKey(w.word) === key)) { scene.words.push({ word: str(word), zh: str(zh) }); return true; }
    return false;
  }
  scene.words.push({ word: str(word), zh: str(zh) }); owned.set(key, scene.id);
  return true;
}
function ownedWords(lib) {
  const map = new Map();
  lib.scenes.forEach((s) => s.words.forEach((w) => { const k = wordKey(w.word); if (k && !map.has(k)) map.set(k, s.id); }));
  return map;
}

function foldSessions(lib, sessions, opts) {
  const initial = !!(opts && opts.initial), owned = ownedWords(lib);
  const report = { sessions: sessions.length, scenes: 0, addedMessages: 0, addedWords: 0 };
  sessions.forEach((session) => {
    const rec = session.record, stamp = Number(rec.updatedAt) || Date.now();
    rec.scenes.forEach((old) => {
      const mapKey = `${session.source}|${session.key}|${old.id}`, mappedId = lib.migration.sceneMap[mapKey] || '';
      let target = mappedId ? lib.scenes.find((s) => s.id === mappedId) : null;
      const oldChat = Array.isArray(rec.chats[old.id]) ? rec.chats[old.id] : [];
      const hasDialog = oldChat.some((m) => m && (m.role === 'user' || (m.role === 'assistant' && !m.opening)));
      if (!target && mappedId && !initial && !hasDialog) return;
      if (!target) target = findSceneByTitle(lib, old.title);
      if (!target) {
        target = makeScene({ id: mappedId || sceneIdForTitle(lib, old.title), title: old.title, desc: old.desc, opening: old.opening, createdAt: stamp, updatedAt: stamp, lastAt: Number(rec.updatedAt) || 0 });
        lib.scenes.push(target); report.scenes += 1;
      }
      if (!lib.migration.sceneMap[mapKey]) lib.migration.sceneMap[mapKey] = target.id;
      old.words.forEach((w) => { if (addWordToScene(lib, owned, target, w.word, w.zh)) report.addedWords += 1; });
      const sigCounts = new Map();
      target.chats.forEach((m) => { const s = messageSig(m); sigCounts.set(s, (sigCounts.get(s) || 0) + 1); });
      oldChat.forEach((msg, index) => {
        const id = 'mig-' + hashString(`${session.source}|${session.key}|${old.id}`).split(':')[0] + '-' + index;
        if (msg.opening && target.chats.some((m) => m.opening && m.text === msg.text)) return;
        if (session.source === 'v1') {
          const s = messageSig(msg), count = sigCounts.get(s) || 0;
          if (count > 0) { sigCounts.set(s, count - 1); return; }
        } else if (target.chats.some((m) => m.id === id)) return;
        target.chats.push(Object.assign({}, msg, { id }));
        const ps = messageSig(msg); sigCounts.set(ps, (sigCounts.get(ps) || 0) + 1);
        report.addedMessages += 1;
      });
      const oldDraft = str(rec.drafts[old.id]);
      if (oldDraft) {
        if (!target.draft) target.draft = oldDraft;
        else if (target.draft !== oldDraft && !target.parkedDrafts.some((e) => e.text === oldDraft)) target.parkedDrafts.push({ text: oldDraft, at: stamp });
      }
      if (rec.rephraseScenes[old.id]) target.rephrased = true;
      target.lastAt = Math.max(Number(target.lastAt) || 0, stamp);
      target.updatedAt = Math.max(Number(target.updatedAt) || 0, stamp);
    });
  });
  return report;
}

function patchLegacyUpdate(lib, sessions, sigs) {
  const sources = lib.migration.sources || {}, dismissed = lib.migration.dismissed || {};
  const changed = ['v1', 'v2'].some((k) => sigs[k] && sigs[k] !== (sources[k] || null) && sigs[k] !== (dismissed[k] || null));
  if (!changed) { state.legacyUpdate = null; return; }
  const report = foldSessions(clone(lib), sessions, { initial: false });
  state.legacyUpdate = { sigs: { v1: sigs.v1 || null, v2: sigs.v2 || null }, newMessages: report.addedMessages, newWords: report.addedWords, scenes: report.scenes };
}

/* ---------- 读取、写入 ---------- */
async function loadLibrary(force) {
  if (cache.loaded && (!force || cache.dirty || state.storageFails)) return cache;
  const api = store();
  if (!api) { cache.readState = 'failed'; cache.readError = 'store-not-ready'; cache.loaded = false; return cache; }
  try {
    const [libRaw, v2Raw, v1Raw] = await Promise.all([api.get(LIB_KEY), api.get(LEGACY_V2_KEY), api.get(LEGACY_V1_KEY)]);
    const sigs = { v2: legacySig(v2Raw), v1: legacySig(v1Raw) };
    const sessions = collectLegacySessions(v2Raw, v1Raw);
    if (libRaw == null) {
      const lib = emptyLibrary();
      lib.migration.sources = { v1: sigs.v1 || null, v2: sigs.v2 || null };
      lib.migration.doneAt = Date.now();
      foldSessions(lib, sessions, { initial: true });
      lib.updatedAt = Date.now();
      cache.library = lib; cache.readState = 'ok'; cache.readError = ''; cache.loaded = true; cache.dirty = sessions.length > 0; state.legacyUpdate = null;
      if (sessions.length) { state.notice = `已把旧版场景并入场景库：${lib.scenes.length} 个场景，对话原样保留。`; await persistLibrary(); queueSyncReview(); }
    } else {
      const lib = normalizeLibrary(libRaw);
      if (!lib) throw new Error('unrecognized-format');
      cache.library = lib; cache.readState = 'ok'; cache.readError = ''; cache.loaded = true;
      patchLegacyUpdate(lib, sessions, sigs);
    }
    state.readBlocked = false;
  } catch (e) {
    cache.readState = 'failed'; cache.readError = String((e && e.message) || e || 'read-failed'); cache.loaded = false; state.readBlocked = true;
  }
  return cache;
}

function persistLibrary() {
  const api = store();
  if (!api || !cache.library) return Promise.resolve(false);
  if (cache.readState !== 'ok') { cache.dirty = true; return Promise.resolve(false); }
  const data = clone(cache.library); data.updatedAt = Date.now();
  const seq = ++cache.writeSeq; cache.dirty = true;
  persistChain = persistChain.then(async () => {
    if (cache.readState !== 'ok') { cache.dirty = true; return false; }
    if (seq !== cache.writeSeq) return false;
    const target = store();
    if (!target) return false;
    let saved = false;
    try { saved = (await target.set(LIB_KEY, data)) === true; } catch (e) {}
    if (seq === cache.writeSeq) {
      cache.dirty = !saved;
      if (saved) clearUnsavedNotice();
    }
    return saved;
  }, () => false);
  return persistChain;
}

function flushNow() {
  if (draftTimer) { clearTimeout(draftTimer); draftTimer = null; }
  return cache.dirty ? persistLibrary() : Promise.resolve(true);
}

async function retryRead() {
  if (state.busyKind) return;
  const draftSceneId = state.activeSceneId, draftText = str(state.draft);
  state.busyKind = 'read'; state.error = ''; state.errorKind = ''; state.notice = ''; renderAll();
  await loadLibrary(true);
  state.busyKind = '';
  if (cache.readState === 'ok') {
    state.readBlocked = false;
    if (state.activeSceneId && !activeScene()) { state.activeSceneId = ''; state.draft = ''; }
    if (draftSceneId && draftText) {
      const scene = cache.library.scenes.find((item) => item.id === draftSceneId);
      if (scene && !str(scene.draft)) { scene.draft = draftText; persistLibrary(); }
      if (scene) state.draft = str(scene.draft);
    }
    if (state.legacyUpdate) state.notice = '旧版数据有更新，确认后才会并入。';
    else if (layerOpen && launcherHostEl?.isConnected && state.roundKey && state.roundKey !== state.mergedRoundKey && state.batchWords.length) {
      state.notice = '记录已恢复。要归入本轮词，请返回并点「用模型归入场景」。';
    }
  } else state.readBlocked = true;
  renderAll();
}

/* ---------- 场景库模型 ---------- */
const scenesSorted = () => (!cache.library ? [] : cache.library.scenes.slice().sort((a, b) => ((Number(b.lastAt) || 0) - (Number(a.lastAt) || 0)) || ((Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))));
const activeScene = () => (!cache.library ? null : cache.library.scenes.find((s) => s.id === state.activeSceneId) || null);
function ensureChat(scene) {
  if (!Array.isArray(scene.chats)) scene.chats = [];
  if (!scene.chats.length) scene.chats.push({ id: newId('m-'), role: 'assistant', text: scene.opening || 'Hi! Let’s practice this scene. Ready?', zh: '', opening: true });
  return scene.chats;
}
function chatMessages(scene, chat) {
  return [{ role: 'system', text: chatSystemPrompt(scene) }].concat(chat.slice(-20).filter((m) => (m.role === 'user' || m.role === 'assistant') && str(m.text)).map((m) => ({ role: m.role, text: m.text })));
}
const chatTranscript = (scene) => ensureChat(scene).slice(-6).filter((m) => str(m.text)).map((m) => `${m.role === 'user' ? '我' : '对方'}: ${m.text}`).join('\n');
function touchScene(scene, at) { scene.lastAt = Math.max(Number(scene.lastAt) || 0, Number(at) || Date.now()); scene.updatedAt = Math.max(Number(scene.updatedAt) || 0, Date.now()); }
const sceneByWord = (word) => { const k = wordKey(word); return (!cache.library || !k) ? null : (cache.library.scenes.find((s) => s.words.some((w) => wordKey(w.word) === k)) || null); };

function timeLabel(at) {
  const ts = Number(at) || 0;
  if (!ts) return '还没聊过';
  const date = new Date(ts), now = new Date(), pad = (n) => String(n).padStart(2, '0');
  if (date.toDateString() === now.toDateString()) return `今天 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return '昨天';
  const diff = now.getTime() - ts;
  if (diff > 0 && diff < 7 * 86400000) return `${Math.floor(diff / 86400000)} 天前`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/* ---------- 提示词与模型调用 ---------- */
const promptSceneList = () => scenesSorted().slice(0, PROMPT_MAX_SCENES).map((s) => ({ id: s.id, title: s.title, desc: s.desc || '', words: s.words.slice(0, PROMPT_WORDS_PER_SCENE).map((w) => w.word) }));

function groupSystemPrompt() {
  return [
    '你是「单词场景练习台」的英语学习教练。用户刚背完一组新词，现在要把新词并入一个长期生活场景库，随后进入场景对话。',
    '要求：',
    '1. 只能使用用户给出的新词，原样拼写，不得新增、改写或翻译。',
    '2. 强优先归入已有场景：只要语义合适，就必须放进已有场景，不要新建。',
    '3. 只有某个词确实和所有已有场景都不匹配，才放进 newScenes 新建场景；新建标题必须避免与现有标题语义重复。',
    '4. 每个词只归入一个场景；同一个词不要重复出现。',
    `5. 一次最多新建 ${MAX_NEW_SCENES} 个场景。新场景标题用简短中文（点餐、旅行、工作等），desc 是 16 字以内的中文情境说明，opening 是一句能直接开始对话的自然英文。`,
    '6. 仍然无法归类的词放进 ungrouped 数组。',
    '7. 只输出一个 JSON 对象，不要代码块、不要解释、不要多余文字。',
    '{"assignments":[{"sceneId":"已有场景 id","words":["word"]}],"newScenes":[{"title":"点餐","desc":"在餐厅点单和结账","opening":"Hi! Are you ready to order?","words":["menu"]}],"ungrouped":[]}'
  ].join('\n');
}

function fitScenesToBudget(scenes, budget) {
  const out = [];
  let used = 2;
  for (const scene of scenes) {
    const cost = JSON.stringify(scene).length + 1;
    if (used + cost > budget) break;
    out.push(scene); used += cost;
  }
  return out;
}

function groupUserMessage(existing, newWords) {
  const wordsText = newWords.map((w) => { const zh = String(w.zh || '').slice(0, 16); return zh ? `${w.word} | ${zh}` : w.word; }).join('\n');
  const head = '已有场景（优先归入；能归就不要新建）：\n', tail = '\n\n新词表：\n' + wordsText;
  return head + JSON.stringify(fitScenesToBudget(existing, PROMPT_USER_BUDGET - head.length - tail.length)) + tail;
}

function organizeUserMessage(anchorInfo, movableInfo) {
  const movableText = '可重排的空场景：\n' + JSON.stringify(movableInfo), head = '有对话的锚点场景（词表固定，只能接收）：\n';
  return head + JSON.stringify(fitScenesToBudget(anchorInfo, PROMPT_USER_BUDGET - head.length - movableText.length - 2)) + '\n\n' + movableText;
}

function organizeSystemPrompt() {
  return [
    '你是「单词场景练习台」的场景整理器。用户要把长期场景库里的空场景词重新归位。',
    '规则：1. 有对话的场景是固定锚点：词表不能移出，只能接收新词。2. 只能整理可重排场景里的词，原样拼写。3. 优先归入已有锚点场景，确无归属再新建（避免标题语义重复）。4. 每词只归一个场景。',
    `5. 一次最多新建 ${MAX_NEW_SCENES} 个场景。6. 无法归类放 ungrouped。7. 只输出一个 JSON 对象，不要多余文字。`,
    '{"assignments":[{"sceneId":"锚点场景 id","words":["word"]}],"newScenes":[{"title":"运动","desc":"健身和户外活动","opening":"Ready for a workout?","words":["gym"]}],"ungrouped":[]}'
  ].join('\n');
}

function chatSystemPrompt(scene) {
  return [
    '你是「单词场景练习台」的场景口语陪练。',
    `当前场景：${scene.title}（${scene.desc || '日常交流'}）。本场景目标词：${scene.words.map((w) => w.word).join(', ')}。`,
    '对话规则：1. 用自然简单英文（A2~B1），每次 1~2 句并以简短问题结尾。2. 自然使用目标词，每次最多 3 个。3. 有错误挑最重要一处纠正，无错 has=false。4. 纠错给更自然完整说法并简短中文说明。5. 只输出 JSON：',
    '{"reply":"英文回复","replyZh":"中文翻译","correction":{"has":false,"original":"","fixed":"","note":""},"using":["word"]}'
  ].join('\n');
}

function explainSystemPrompt(scene) {
  return [
    '你是词汇教练。用户在场景对话中记不住某个词，请用中文简洁具体地帮他当场表达出来，例句真实可用。',
    `当前场景：${scene.title}（${scene.desc || '日常交流'}）。只输出一个 JSON 对象：`,
    '{"core":"一句话核心含义","synonym":"近义或可替换表达（英文，括号附中文）","breakdown":"构词/联想拆解，2 句以内","example":{"en":"场景例句","zh":"中文"},"usage":"在这个场景里可以这样说：英文一句"}'
  ].join('\n');
}

function rephraseSystemPrompt(scene) {
  return [
    '你是「单词场景练习台」的场景口语老师。用户说到一半卡住了（可能夹中文、留空或只说一半），请换更简单口语的方式教他。',
    `当前场景：${scene.title}（${scene.desc || '日常交流'}）。目标词：${scene.words.map((w) => w.word).join(', ')}。`,
    '要求：1. intro 给一句自然安抚或过渡；2. 1–2 条 A1~A2 英文替代表达贴合场景；3. note 简短中文说明差别或场合；4. 优先目标词与简单词；5. 不评价用户语法错误；6. 只输出 JSON：',
    '{"intro":"一句安抚或过渡","alternatives":[{"en":"英文表达","note":"一句中文说明差别或适用场合"}]}'
  ].join('\n');
}

function isAutoRetryable(raw) {
  return /network|fetch|econnrefused|空回答|empty/i.test(String(raw == null ? '' : raw).trim());
}

function parseJson(text) {
  const raw = str(text);
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1].trim() : raw;
  try { return JSON.parse(body); } catch (e) {}
  const starts = [body.indexOf('{'), body.indexOf('[')].filter((i) => i >= 0);
  if (!starts.length) return null;
  const start = Math.min(...starts), end = Math.max(body.lastIndexOf('}'), body.lastIndexOf(']'));
  if (end <= start) return null;
  try { return JSON.parse(body.slice(start, end + 1)); } catch (e) { return null; }
}

const looksLikeJson = (text) => { const raw = str(text); return raw.startsWith('{') || raw.startsWith('[') || /"reply"\s*:/.test(raw); };

async function askStructured(messages, maxTokens) {
  const api = bridge();
  if (!api) throw new Error('当前不在 DeepSeek Harness 面板里，模型不可用');
  let text = '', lastError = null, retryReason = 'format';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) { state.retryNotice = true; state.retryNoticeKind = retryReason; renderAll(); }
    try {
      text = await api.ask({ messages, maxTokens });
      lastError = null;
    } catch (error) {
      lastError = error;
      if (attempt === 0 && isAutoRetryable(error && error.message)) { retryReason = 'network'; await new Promise((r) => setTimeout(r, 700)); continue; }
      state.retryNotice = false; throw error;
    }
    const parsed = parseJson(text);
    if (parsed) { state.retryNotice = false; return { parsed, text }; }
    retryReason = 'format';
  }
  state.retryNotice = false;
  if (lastError) throw lastError;
  return { parsed: null, text };
}

/* ---------- 新词并入 & 整理 ---------- */
function cleanWordList(list, allowed) {
  const out = [], seen = new Set();
  (Array.isArray(list) ? list : []).forEach((entry) => {
    const k = wordKey(typeof entry === 'string' ? entry : entry && (entry.word || entry.en));
    if (!k || seen.has(k) || !allowed.has(k)) return;
    seen.add(k); out.push(allowed.get(k));
  });
  return out;
}

function applyMergePlan(lib, parsed, fresh) {
  const allowed = new Map(fresh.map((w) => [wordKey(w.word), w])), owned = ownedWords(lib);
  const report = { added: 0, created: 0, byScene: {}, ungrouped: 0 };
  const assignTo = (scene, wordList, markUngrouped) => {
    wordList.forEach((word) => {
      if (addWordToScene(lib, owned, scene, word.word, word.zh)) {
        report.added += 1; report.byScene[scene.id] = (report.byScene[scene.id] || 0) + 1;
        if (markUngrouped) report.ungrouped += 1;
      }
    });
  };
  (Array.isArray(parsed && parsed.assignments) ? parsed.assignments : []).forEach((item) => {
    if (!item || typeof item !== 'object') return;
    const scene = lib.scenes.find((s) => s.id === str(item.sceneId));
    if (scene) assignTo(scene, cleanWordList(item.words, allowed));
  });
  (Array.isArray(parsed && parsed.newScenes) ? parsed.newScenes : []).slice(0, MAX_NEW_SCENES).forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    const picked = cleanWordList(item.words, allowed);
    if (!picked.length) return;
    const title = str(item.title) || `新场景 ${index + 1}`;
    let scene = findSceneByTitle(lib, title);
    if (!scene) {
      scene = makeScene({ id: newId('sc-'), title, desc: item.desc, opening: item.opening, createdAt: Date.now(), updatedAt: Date.now(), lastAt: 0 });
      lib.scenes.push(scene); report.created += 1;
    }
    assignTo(scene, picked);
  });
  const leftovers = fresh.filter((w) => !owned.has(wordKey(w.word)));
  if (leftovers.length) {
    let other = findSceneByTitle(lib, '其他场景');
    if (!other) {
      other = makeScene({ id: newId('sc-'), title: '其他场景', desc: '这些词也能自然融进任何闲聊', opening: 'Let’s just chat. Tell me about your day!', createdAt: Date.now(), updatedAt: Date.now(), lastAt: 0 });
      lib.scenes.push(other); report.created += 1;
    }
    assignTo(other, leftovers, true);
  }
  lib.scenes.forEach((s) => { if (report.byScene[s.id]) touchScene(s); });
  return report;
}

function mergeNotice(report) {
  if (!report.added) return '这些词都已在场景库里，没有重复添加。';
  const names = Object.keys(report.byScene).map((id) => { const s = cache.library.scenes.find((x) => x.id === id); return s ? `${s.title} +${report.byScene[id]}` : ''; }).filter(Boolean);
  return `已并入场景库：${names.join('、')}${report.created ? `，新建 ${report.created} 个场景` : ''}；旧对话和草稿都保留。`;
}

async function mergeBatch(words) {
  if (state.busyKind || !cache.library) return;
  if (cache.readState !== 'ok') { state.error = '暂时读不到场景库，未做任何改写；先重试读取。'; state.errorKind = 'group'; renderAll(); return; }
  if (!bridge()) { state.error = '当前不在 DeepSeek Harness 面板里，无法归入新词；已保存的场景仍可浏览。'; state.errorKind = 'group'; renderAll(); return; }
  const owned = ownedWords(cache.library), fresh = words.filter((w) => !owned.has(wordKey(w.word)));
  if (!fresh.length) {
    const owner = sceneByWord(words[0] && words[0].word);
    if (owner) enterScene(owner.id);
    state.notice = '这批词都已在场景库里；进入对应场景继续聊即可。';
    renderAll(); return;
  }
  const existing = promptSceneList();
  dismissRephraseNow();
  state.busyKind = 'group'; state.error = ''; state.errorKind = ''; state.retryNotice = false; state.confirmOrganize = false; renderAll();
  try {
    const { parsed } = await askStructured([{ role: 'system', text: groupSystemPrompt() }, { role: 'user', text: groupUserMessage(existing, fresh) }], 2600);
    if (!parsed) throw new Error('模型没有返回可用的分组');
    const preview = clone(cache.library), report = applyMergePlan(preview, parsed, fresh);
    if (!report.added) throw new Error('模型没有给出可用的分组');
    cache.library = preview;
    const best = Object.keys(report.byScene).sort((a, b) => report.byScene[b] - report.byScene[a])[0] || '';
    await persistLibrary(); queueSyncReview();
    state.busyKind = ''; state.retryNotice = false;
    if (best) enterScene(best);
    state.notice = mergeNotice(report);
  } catch (error) {
    state.busyKind = ''; state.retryNotice = false; state.error = friendlyError(error); state.errorKind = 'group';
  }
  renderAll();
}

function organizePreview() {
  const scenes = scenesSorted();
  return {
    anchors: scenes.filter((s) => s.chats.length > 0 || s.rephrased),
    movable: scenes.filter((s) => s.chats.length === 0 && !s.rephrased && s.words.length),
    rest: scenes.filter((s) => s.chats.length === 0 && !s.rephrased && !s.words.length)
  };
}

function organizeConfirmHTML(preview) {
  if (!state.confirmOrganize) return '';
  const list = (items) => (items.length ? items.map((s) => `「${esc(s.title)}」`).join('、') : '无');
  return `<div class="scene-confirm scene-organize-confirm" role="alert"><b>整理场景</b><p>会重新分配这些空场景的词：${list(preview.movable)}。</p><p>这些场景有对话，只接收新词，已有词不会移走：${list(preview.anchors)}。对话内容不会改动。</p>${preview.rest && preview.rest.length ? `<p>这些场景没有词也没有对话，原样保留：${list(preview.rest)}。</p>` : ''}<button class="btn tiny" type="button" data-scene="confirm-organize">确认整理</button><button class="btn ghost tiny" type="button" data-scene="cancel-organize">取消</button></div>`;
}

function organizeButtonHTML() {
  if (state.busyKind === 'organize') return '';
  if (state.confirmOrganize && state.organizePreview) return organizeConfirmHTML(state.organizePreview);
  return '<div class="action-row scene-actions"><button class="btn ghost tiny" type="button" data-scene="organize" title="空场景重新归类；有对话的场景只增词、不迁出">整理场景</button></div>';
}

function askOrganize() {
  if (state.busyKind) return;
  const preview = organizePreview();
  if (!preview.movable.length) return showNotice('当前没有需要整理的空场景；有对话的场景只接收新词，已有词不会移走。');
  state.confirmOrganize = true; state.organizePreview = preview; state.error = ''; state.errorKind = ''; renderAll();
}
function cancelOrganize() { state.confirmOrganize = false; state.organizePreview = null; renderAll(); }

async function runOrganize(preview) {
  if (state.busyKind || !cache.library) return;
  if (cache.readState !== 'ok') { state.error = '暂时读不到场景库，未做任何改写；先重试读取。'; state.errorKind = 'organize'; renderAll(); return; }
  if (!bridge()) { state.error = '当前不在 DeepSeek Harness 面板里，无法整理场景。'; state.errorKind = 'organize'; renderAll(); return; }
  const movableWords = [];
  preview.movable.forEach((s) => s.words.forEach((w) => movableWords.push(w)));
  if (!movableWords.length) { state.confirmOrganize = false; return showNotice('没有可重排的词。'); }
  const anchorInfo = preview.anchors.map((s) => ({ id: s.id, title: s.title, desc: s.desc || '', words: s.words.slice(0, PROMPT_WORDS_PER_SCENE).map((w) => w.word) }));
  const movableInfo = preview.movable.map((s) => ({ id: s.id, title: s.title, words: s.words.map((w) => w.word) }));
  state.busyKind = 'organize'; state.confirmOrganize = false; state.error = ''; state.errorKind = ''; state.retryNotice = false; renderAll();
  try {
    const { parsed } = await askStructured([{ role: 'system', text: organizeSystemPrompt() }, { role: 'user', text: organizeUserMessage(anchorInfo, movableInfo) }], 2600);
    if (!parsed) throw new Error('模型没有返回可用的整理结果');
    const next = clone(cache.library), anchorIds = new Set(anchorInfo.map((s) => s.id)), allowed = new Map(movableWords.map((w) => [wordKey(w.word), w])), placements = new Map();
    (Array.isArray(parsed.assignments) ? parsed.assignments : []).forEach((item) => {
      if (!item || typeof item !== 'object' || !anchorIds.has(str(item.sceneId))) return;
      cleanWordList(item.words, allowed).forEach((w) => { const k = wordKey(w.word); if (!placements.has(k)) placements.set(k, { kind: 'anchor', sceneId: str(item.sceneId) }); });
    });
    const newGroups = [];
    (Array.isArray(parsed.newScenes) ? parsed.newScenes : []).slice(0, MAX_NEW_SCENES).forEach((item) => {
      if (!item || typeof item !== 'object') return;
      const picked = cleanWordList(item.words, allowed);
      if (!picked.length) return;
      const index = newGroups.length;
      newGroups.push({ index, title: str(item.title) || `新场景 ${index + 1}`, desc: str(item.desc), opening: str(item.opening), words: picked });
      picked.forEach((w) => { const k = wordKey(w.word); if (!placements.has(k)) placements.set(k, { kind: 'new', index }); });
    });
    const moved = [], touched = new Set();
    preview.movable.forEach((orig) => {
      const scene = next.scenes.find((s) => s.id === orig.id);
      if (!scene || scene.chats.length) return;
      const before = scene.words.length, keep = [];
      scene.words.forEach((word) => {
        const place = placements.get(wordKey(word.word));
        const valid = place && ((place.kind === 'anchor' && next.scenes.some((s) => s.id === place.sceneId)) || (place.kind === 'new' && newGroups.some((g) => g.index === place.index)));
        if (valid) moved.push({ word, place }); else keep.push(word);
      });
      scene.words = keep;
      if (!scene.words.length && !scene.chats.length) { next.scenes = next.scenes.filter((s) => s.id !== scene.id); touched.add(scene.id); }
      else if (keep.length !== before) touched.add(scene.id);
    });
    const groupScenes = new Map(), createdGroupIds = new Set();
    newGroups.forEach((g) => {
      let scene = findSceneByTitle(next, g.title);
      if (!scene) { scene = makeScene({ id: newId('sc-'), title: g.title, desc: g.desc, opening: g.opening }); next.scenes.push(scene); createdGroupIds.add(scene.id); }
      groupScenes.set(g.index, scene);
    });
    const owned = ownedWords(next);
    moved.forEach(({ word, place }) => {
      const target = place.kind === 'anchor' ? next.scenes.find((s) => s.id === place.sceneId) : groupScenes.get(place.index);
      if (target && addWordToScene(next, owned, target, word.word, word.zh)) touched.add(target.id);
    });
    next.scenes = next.scenes.filter((s) => !createdGroupIds.has(s.id) || s.words.length > 0 || s.chats.length > 0);
    if (!touched.size) { state.busyKind = ''; state.notice = '这次没有需要调整的词。'; renderAll(); return; }
    next.migration.sceneMap = next.migration.sceneMap || {};
    cache.library = next; await persistLibrary(); queueSyncReview();
    state.busyKind = ''; state.notice = `整理完成：更新了 ${touched.size} 个场景；有对话的场景保持原词，对话一字未改。`; state.organizePreview = null;
  } catch (error) {
    state.busyKind = ''; state.error = friendlyError(error); state.errorKind = 'organize';
  }
  renderAll();
}

/* ---------- 场景对话 & 换讲法 ---------- */
function enterScene(id) {
  const scene = cache.library && cache.library.scenes.find((s) => s.id === id);
  if (!scene) return;
  dismissRephraseNow();
  state.epoch += 1; state.activeSceneId = id; state.rephraseFilled = '';
  clearTransientUi();
  ensureChat(scene);
  state.draft = str(scene.draft); state.scrollToBottom = true; state.jumpTop = true; state.focusInput = true;
  persistLibrary(); renderAll();
}

async function requestReply(scene, chat) {
  const epoch = state.epoch, sceneId = scene.id;
  state.busyKind = 'chat'; state.error = ''; state.errorKind = ''; state.notice = ''; state.retryNotice = false; state.scrollToBottom = true; renderAll();
  try {
    const { parsed, text } = await askStructured(chatMessages(scene, chat), 1400);
    const reply = parsed && str(parsed.reply) ? str(parsed.reply) : (!parsed && !looksLikeJson(text) ? str(text) : '');
    if (!reply) throw new Error('模型返回了空回答');
    const raw = parsed && parsed.correction;
    const correction = (raw && raw.has === true && str(raw.fixed)) ? { original: str(raw.original), fixed: str(raw.fixed), note: str(raw.note) } : null;
    chat.push({ id: newId('m-'), role: 'assistant', text: reply, zh: parsed ? str(parsed.replyZh) : '', correction });
    touchScene(scene); await persistLibrary();
    if (state.epoch === epoch && state.activeSceneId === sceneId) state.scrollToBottom = true;
  } catch (error) {
    if (state.epoch === epoch) {
      if (state.activeSceneId === sceneId) { state.error = friendlyError(error); state.errorKind = 'chat'; }
      else state.notice = `「${scene.title}」的一条回复没发出去，回去后可以继续回复。`;
    }
  }
  state.busyKind = ''; state.retryNotice = false; renderAll();
}

function sendDraft() {
  const scene = activeScene();
  if (!scene) return;
  if (state.busyKind) { state.rephraseSending = false; return showNotice('等这轮回复结束再发送'); }
  const text = str(state.draft);
  if (!text) { state.rephraseSending = false; return showNotice('先写一句英文再发送'); }
  dismissRephraseNow();
  const chat = ensureChat(scene);
  const viaRephrase = state.rephraseSending === true || (!!str(state.rephraseFilled) && text === str(state.rephraseFilled));
  state.rephraseSending = false; state.rephraseFilled = '';
  chat.push(viaRephrase ? { id: newId('m-'), role: 'user', text, viaRephrase: true } : { id: newId('m-'), role: 'user', text });
  scene.draft = ''; state.draft = '';
  touchScene(scene); persistLibrary(); queueSyncReview(); requestReply(scene, chat);
}

function retryReply() {
  const scene = activeScene();
  if (!scene || state.busyKind) return;
  const chat = ensureChat(scene), last = chat[chat.length - 1];
  if (!last || last.role !== 'user') return showNotice('当前没有待回复的消息');
  requestReply(scene, chat);
}

function shouldSuggestRephrase(text) {
  const t = str(text);
  return !!t && (/[\u3400-\u9fff]/.test(t) || /_{2,}|\?{2,}|…|\.{3,}/.test(t)
    || /(忘了|忘记|不会|不记得|想不起来|说不出来|怎么说|卡住)/.test(t)
    || /(don'?t know (the|this) word|forgot (the|this) word|how (do|can) (i|you) say)/i.test(t));
}

async function explainOne(wordText, opts) {
  const scene = activeScene();
  if (!scene) return;
  if (state.busyKind) return showNotice('等这轮回复结束再看讲解');
  const entry = scene.words.find((w) => w.word.toLowerCase() === String(wordText || '').toLowerCase());
  if (!entry) { if (opts && opts.force) showNotice('这个词已不在当前场景里，没法重新讲解'); return; }
  if ((!opts || !opts.force) && state.explain && state.explain.word.toLowerCase() === entry.word.toLowerCase()) {
    state.explain = null; state.explainWord = ''; state.error = ''; state.errorKind = ''; renderAll(); return;
  }
  const epoch = state.epoch, sceneId = scene.id;
  state.busyKind = 'explain'; state.explain = null; state.explainWord = entry.word; state.lastExplainWord = entry.word;
  state.error = ''; state.errorKind = ''; state.notice = ''; state.retryNotice = false; renderAll();
  try {
    const { parsed } = await askStructured([{ role: 'system', text: explainSystemPrompt(scene) }, { role: 'user', text: `单词：${entry.word}${entry.zh ? '（释义：' + entry.zh + '）' : ''}\n场景：${scene.title}` }], 1600);
    if (state.epoch === epoch && state.activeSceneId === sceneId) {
      if (!parsed) throw new Error('模型没有返回可用的讲解');
      state.explain = { word: entry.word, data: parsed };
    }
  } catch (error) {
    if (state.epoch === epoch && state.activeSceneId === sceneId) { state.error = friendlyError(error); state.errorKind = 'explain'; }
  }
  state.busyKind = ''; state.explainWord = ''; state.retryNotice = false; renderAll();
  if (state.explain) { const p = $('.scene-explain', state.root); if (p && p.scrollIntoView) p.scrollIntoView({ block: 'nearest' }); }
}

const hintEligible = () => !state.rephraseOpen && state.busyKind !== 'rephrase' && state.draft !== state.hintDismissed && shouldSuggestRephrase(state.draft);

function scheduleHintCheck() {
  clearTimeout(hintCheckTimer);
  hintCheckTimer = setTimeout(() => {
    hintCheckTimer = null;
    if (!state.root) return;
    const want = hintEligible(), has = !!$('.scene-hint', state.root);
    if (want && !has && !state.hintClosing) renderAll();
    else if (!want && has && !state.hintClosing) hideHint(false);
  }, 260);
}

function hideHint(markDismissed) {
  if (!state.root) return;
  if (!$('.scene-hint', state.root)) { if (markDismissed) state.hintDismissed = str(state.draft); return; }
  state.hintClosing = true; renderAll();
  clearTimeout(hintCloseTimer);
  hintCloseTimer = setTimeout(() => { hintCloseTimer = null; state.hintClosing = false; if (markDismissed) state.hintDismissed = str(state.draft); renderAll(); }, 150);
}

function dismissRephraseNow() {
  clearTimeout(rephraseCloseTimer); clearTimeout(hintCloseTimer); clearTimeout(hintCheckTimer);
  rephraseCloseTimer = hintCloseTimer = hintCheckTimer = null;
  state.rephraseOpen = false; state.rephraseClosing = false; state.rephrase = null;
  state.rephraseInput = ''; state.rephraseIntent = ''; state.rephraseFresh = false;
  state.hintClosing = false; state.hintDismissed = '';
  if (state.errorKind === 'rephrase') { state.error = ''; state.errorKind = ''; }
}

function openRephrase(prefill, autoRequest) {
  if (state.busyKind === 'rephrase') return;
  if (state.busyKind) return showNotice('等这轮结束再换说法');
  clearTimeout(hintCloseTimer); clearTimeout(hintCheckTimer); hintCloseTimer = hintCheckTimer = null;
  state.hintClosing = false; state.hintDismissed = ''; state.rephraseOpen = true; state.rephraseClosing = false;
  state.rephrase = null; state.rephraseInput = str(prefill != null ? prefill : state.draft);
  if (state.errorKind === 'rephrase') { state.error = ''; state.errorKind = ''; }
  state.notice = ''; renderAll();
  if (autoRequest && str(state.rephraseInput)) return requestRephrase();
  const box = $('[data-rephrase-input]', state.root);
  if (box) try { box.focus({ preventScroll: true }); const n = box.value.length; box.setSelectionRange(n, n); } catch (e) {}
}

function closeRephrase() {
  if (!state.rephraseOpen && !state.rephrase) return;
  if (state.busyKind === 'rephrase') return showNotice('正在想说法，稍等一下');
  state.rephraseClosing = true; renderAll();
  clearTimeout(rephraseCloseTimer);
  rephraseCloseTimer = setTimeout(() => { rephraseCloseTimer = null; dismissRephraseNow(); renderAll(); }, 160);
}

async function requestRephrase() {
  const scene = activeScene();
  if (!scene) return;
  if (state.busyKind) { if (state.busyKind !== 'rephrase') showNotice('等这轮回复结束再换说法'); return; }
  const intent = str(state.rephraseInput);
  if (!intent) return showNotice('先写半句英文、句中留空，或用中文说说想表达什么');
  const epoch = state.epoch, sceneId = scene.id;
  state.rephraseOpen = true; state.rephrase = null; state.rephraseClosing = false;
  state.rephraseIntent = intent; state.lastRephraseIntent = intent;
  state.busyKind = 'rephrase'; state.error = ''; state.errorKind = ''; state.notice = ''; state.retryNotice = false; renderAll();
  try {
    const transcript = chatTranscript(scene);
    const { parsed } = await askStructured([{ role: 'system', text: rephraseSystemPrompt(scene) }, { role: 'user', text: (transcript ? `最近对话：\n${transcript}\n\n` : '') + `我想表达：${intent}` }], 900);
    if (state.epoch === epoch && state.activeSceneId === sceneId && state.rephraseOpen) {
      const alternatives = (parsed && Array.isArray(parsed.alternatives) ? parsed.alternatives : []).map((a) => ({ en: str(a && a.en), note: str(a && a.note) })).filter((a) => a.en).slice(0, 2);
      if (!alternatives.length) throw new Error('模型没有返回可用的说法');
      state.rephrase = { intent, intro: parsed && str(parsed.intro) ? str(parsed.intro) : '这句还有种说法：', alternatives };
      state.rephraseFresh = true; scene.rephrased = true; touchScene(scene); persistLibrary();
    }
  } catch (error) {
    if (state.epoch === epoch && state.activeSceneId === sceneId && state.rephraseOpen) { state.error = friendlyError(error); state.errorKind = 'rephrase'; }
  }
  state.busyKind = ''; state.retryNotice = false; renderAll();
}

function retryRephrase() {
  if (!state.rephraseOpen) { state.rephraseOpen = true; state.rephraseInput = state.lastRephraseIntent || str(state.draft); }
  if (!str(state.rephraseInput)) state.rephraseInput = state.lastRephraseIntent || str(state.draft);
  requestRephrase();
}

function useRephrase(index, send) {
  const info = state.rephrase, scene = activeScene();
  if (!info || !scene) return;
  const alt = info.alternatives[index];
  if (!alt || !str(alt.en)) return;
  clearTimeout(hintCloseTimer); clearTimeout(hintCheckTimer); hintCloseTimer = hintCheckTimer = null;
  state.hintClosing = false; state.draft = alt.en; scene.draft = alt.en; state.hintDismissed = alt.en; state.rephraseFilled = alt.en;
  if (send) { state.rephraseSending = true; dismissRephraseNow(); persistLibrary(); sendDraft(); return; }
  persistLibrary(); dismissRephraseNow(); state.focusInput = true; renderAll();
  const input = $('[data-scene-input]', state.root);
  if (input) try { input.focus({ preventScroll: true }); const n = input.value.length; input.setSelectionRange(n, n); } catch (e) {}
}

/* ---------- 反馈文案 ---------- */
function friendlyError(error) {
  const raw = str(error && error.message) || '未知错误', lower = raw.toLowerCase();
  if (/没有可用的模型|不能使用「|word-desk\/no-model|word-desk-bridge/.test(raw)) return raw;
  if (/bad-token|token 不匹配|token missing|expired/.test(lower)) return '连接凭证过期了，已自动换新；再试一次即可。';
  if (/超时|timeout|timed out/.test(lower)) return '模型 100 秒内没有回应，可能正忙；稍等几秒再试。';
  if (/fetch|network|failed to fetch|连不上|econnrefused/.test(lower)) return '连不上本机模型服务；确认 DeepSeek Harness 正在运行后重试。';
  if (/空回答|没有返回|empty/.test(lower)) return '模型这次没有返回内容（可能被截断），再试一次通常就好。';
  if (/401|403|429|quota|额度|账号/.test(lower)) return '本机模型账号暂时不可用或额度不足；检查 dsh 账号后再试。';
  return `这次没有成功：${raw}。可以再试一次；连续失败请检查 dsh 模型账号。`;
}
const errorLabel = (kind) => ({ group: '再试一次并入', organize: '再整理一次', explain: '重新看这个词', rephrase: '再换一次' }[kind] || '重试这条回复');
function showNotice(text) {
  state.notice = text; renderAll();
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { if (state.notice === text) { state.notice = ''; renderAll(); } }, 2800);
}

/* ---------- 渲染 ---------- */
function wordChip(w, clickable) {
  if (!clickable) return `<span class="scene-word static"><b>${esc(w.word)}</b>${w.zh ? `<span>${esc(w.zh)}</span>` : ''}</span>`;
  const expanded = !!(state.explain && state.explain.word.toLowerCase() === w.word.toLowerCase());
  return `<button type="button" class="scene-word" data-scene-word="${esc(w.word)}" title="${expanded ? '收起单词说法' : '看单词说法'}" aria-expanded="${expanded ? 'true' : 'false'}"><b>${esc(w.word)}</b>${w.zh ? `<span>${esc(w.zh)}</span>` : ''}</button>`;
}
const errorBox = (kind) => (state.error && state.errorKind === kind ? `<div class="scene-error" role="alert"><p>${esc(state.error)}</p><button class="btn ghost tiny" type="button" data-scene="retry-${esc(kind)}">${esc(errorLabel(kind))}</button></div>` : '');
const noticeBox = () => (state.notice ? `<div class="scene-notice" role="status">${esc(state.notice)}</div>` : '');
const statusBox = (text) => `<div class="scene-status" role="status"><span class="typing" aria-hidden="true"><span></span><span></span><span></span></span><span>${esc(text)}</span></div>`;
const retryLine = () => (state.retryNotice ? `<p class="scene-retry-note">${state.retryNoticeKind === 'network' ? '网络有点不稳，正在自动再试一次…' : '模型这次没按格式回答，正在自动再试一次…'}</p>` : '');

function legacyBannerHTML() {
  const info = state.legacyUpdate;
  if (!info) return '';
  const bits = [];
  if (info.newMessages) bits.push(`${info.newMessages} 条新消息`);
  if (info.newWords) bits.push(`${info.newWords} 个新词`);
  return `<div class="scene-legacy-update" role="alert"><div class="scene-legacy-main"><b>检测到旧版数据有更新</b><span>旧版页面后来又写了${esc(bits.length ? bits.join('、') : '内容有变化')}；并入只追加，不改旧数据。</span></div><div class="scene-legacy-actions"><button class="btn tiny" type="button" data-lib="merge-legacy">并入场景库</button><button class="btn ghost tiny" type="button" data-lib="dismiss-legacy">不再提示</button></div></div>`;
}

function sceneCardHTML(scene, compact) {
  const total = sceneTotal(scene), said = sceneSaidCount(scene), done = sceneComplete(scene);
  const words = compact ? scene.words.slice(0, 5) : scene.words;
  const more = compact && scene.words.length > words.length ? `<span class="scene-word static scene-word-more">+${scene.words.length - words.length}</span>` : '';
  return `<button class="scene-card${done ? ' is-done' : ''}" type="button" data-scene-id="${esc(scene.id)}"><span class="scene-card-top"><span class="scene-card-title">${esc(scene.title)}</span>${done ? '<span class="scene-card-done">都会说了</span>' : ''}</span>${scene.desc ? `<span class="scene-card-desc">${esc(scene.desc)}</span>` : ''}<span class="scene-card-progress" title="按词形估算（含常见不规则变形）；只算你自己说出的词，换讲法代说的不计">${esc(said ? `能说 ${said} / ${total} 个词` : `${total} 个词`)}${said ? '<span class="scene-estimate">按词形估算</span>' : ''}</span><span class="scene-word-row">${words.map((w) => wordChip(w, false)).join('')}${more}</span><span class="scene-card-foot"><span class="scene-card-time">${esc(timeLabel(scene.lastAt))}</span><span class="scene-card-open">${sceneHasDialog(scene) ? '继续聊' : '进入练习'} →</span></span></button>`;
}

const emptyGuideHTML = () => '<div class="scene-empty scene-lib-empty"><b>场景库还是空的</b><p>练完后可选择用模型把词归入场景，不选就不会发送。相近的词会放在一起，对话保存在本机。</p></div>';

function renderLibraryList() {
  const scenes = scenesSorted(), busy = state.busyKind === 'group' || state.busyKind === 'organize';
  const busyHtml = busy ? `${statusBox(state.busyKind === 'organize' ? '正在整理空场景的词…' : '正在把新词并入场景库…')}${retryLine()}` : '';
  return `<div class="section-kicker">场景对话练习 · 长期场景库</div>${scenes.length ? '<p class="hint-line">场景按最近练习排序；新词会并入已有场景，有对话的场景保留全部历史。</p>' : ''}${busyHtml}${scenes.length ? `<div class="scene-grid">${scenes.map((s) => sceneCardHTML(s, false)).join('')}</div>${organizeButtonHTML()}` : emptyGuideHTML()}${errorBox('group')}${errorBox('organize')}${noticeBox()}`;
}

function bubbleHTML(m, fresh) {
  const cls = fresh ? ' is-new' : '';
  if (m.role === 'user') return `<div class="chat-msg user${cls}"><div class="bubble">${esc(m.text)}</div></div>`;
  const c = m.correction;
  const fix = c ? `<div class="scene-fix"><div class="scene-fix-head">更自然的说法</div><div class="scene-fix-line">${c.original ? `<s>${esc(c.original)}</s> → ` : ''}<b>${esc(c.fixed)}</b></div>${c.note ? `<p class="scene-fix-note">${esc(c.note)}</p>` : ''}</div>` : '';
  return `<div class="chat-msg assistant${cls}"><div class="bubble"><div class="bubble-en">${esc(m.text)}</div>${m.zh ? `<div class="bubble-zh">${esc(m.zh)}</div>` : ''}${fix}</div></div>`;
}

function explainHTML() {
  if (state.busyKind === 'explain') return `<div class="scene-explain" role="status" aria-live="polite"><div class="scene-explain-head">正在整理「${esc(state.explainWord)}」的单词说法…</div><p class="hint-line">近义、拆解、例句、场景用法一起来。</p>${retryLine()}</div>`;
  const info = state.explain;
  if (!info) return '';
  const d = info.data || {}, rows = [];
  if (str(d.core)) rows.push(`<p class="scene-explain-core">${esc(d.core)}</p>`);
  if (str(d.synonym)) rows.push(`<p><span class="scene-explain-tag">近义</span>${esc(d.synonym)}</p>`);
  if (str(d.breakdown)) rows.push(`<p><span class="scene-explain-tag">拆解</span>${esc(d.breakdown)}</p>`);
  if (d.example && (str(d.example.en) || str(d.example.zh))) rows.push(`<p><span class="scene-explain-tag">例句</span>${esc(str(d.example.en))}${str(d.example.zh) ? `<br><span class="scene-explain-zh">${esc(str(d.example.zh))}</span>` : ''}</p>`);
  if (str(d.usage)) rows.push(`<p><span class="scene-explain-tag">场景</span>${esc(d.usage)}</p>`);
  return `<div class="scene-explain" role="status" aria-live="polite"><div class="scene-explain-head"><span>单词说法 · <b>${esc(info.word)}</b></span><button class="btn ghost tiny" type="button" data-scene="close-explain">收起</button></div>${rows.length ? rows.join('') : '<p class="scene-explain-raw">模型这次返回的讲解没有可用内容。点「收起」后再点一次单词，可以重新生成。</p>'}</div>`;
}

function rephraseHTML(fresh) {
  if (!state.rephraseOpen && state.busyKind !== 'rephrase' && !state.rephrase) return '';
  const cls = (fresh && !state.rephraseClosing ? ' is-enter' : '') + (state.rephraseClosing ? ' is-leaving' : '');
  const head = (title) => `<div class="scene-rephrase-head"><span>${title}</span>${state.busyKind === 'rephrase' ? '' : '<button class="btn ghost tiny" type="button" data-scene="close-rephrase">收起</button>'}</div>`;
  if (state.busyKind === 'rephrase') {
    return `<div class="scene-rephrase${cls}" role="status" aria-live="polite">${head('换个说法 · 同一句话还能这么说')}<p class="scene-rephrase-intent">想表达：${esc(clip(state.rephraseIntent, 80))}</p><div class="scene-rephrase-loading"><span class="typing" aria-hidden="true"><span></span><span></span><span></span></span><span>正在想 1–2 条更简单的说法…</span></div>${retryLine()}</div>`;
  }
  if (state.rephrase) {
    const info = state.rephrase;
    const items = info.alternatives.map((alt, i) => `<div class="scene-rephrase-item"><div class="scene-rephrase-en">${esc(alt.en)}</div>${alt.note ? `<div class="scene-rephrase-note">${esc(alt.note)}</div>` : ''}<div class="scene-rephrase-actions"><button class="btn ghost tiny" type="button" data-scene="use-rephrase" data-rephrase-index="${i}">填入</button><button class="btn tiny" type="button" data-scene="send-rephrase" data-rephrase-index="${i}">填入并发送</button></div></div>`).join('');
    return `<div class="scene-rephrase${cls}" role="region" aria-label="换个说法">${head('这句怎么说 · 换个说法')}<div class="scene-rephrase-intro">${esc(info.intro)}</div><p class="scene-rephrase-intent">想表达：${esc(clip(info.intent, 80))}</p><div class="scene-rephrase-list">${items}</div></div>`;
  }
  return `<div class="scene-rephrase${cls}" role="region" aria-label="换个说法">${head('卡词了 · 换个说法')}<p class="hint-line">写原句、半句英文、句中留空，或用中文说想表达什么；不会替你发送。</p><div class="scene-rephrase-form"><textarea class="scene-rephrase-input" data-rephrase-input rows="2" placeholder="例：I want to order a … / 我想说这杯咖啡我请客" spellcheck="false">${esc(state.rephraseInput)}</textarea><div class="scene-rephrase-form-actions"><button class="btn primary tiny" type="button" data-scene="submit-rephrase">帮我换说法</button></div></div></div>`;
}

function hintHTML(fresh) {
  if (!hintEligible() && !state.hintClosing) return '';
  return `<div class="scene-hint${state.hintClosing ? ' is-leaving' : (fresh ? ' is-enter' : '')}" role="status" aria-live="polite"><button class="scene-hint-main" type="button" data-scene="hint-rephrase"><b>这句可以这样说</b><span>点开看更简单的表达，不会替你把消息发出去</span></button><button class="scene-hint-close" type="button" data-scene="dismiss-hint" aria-label="收起提示">×</button></div>`;
}

function renderScene(freshFrom, hintFresh, rephraseFresh) {
  const scene = activeScene();
  if (!scene) return renderLibraryList();
  const chat = ensureChat(scene), said = sceneSaidCount(scene), total = sceneTotal(scene), done = sceneComplete(scene);
  const chatting = state.busyKind === 'chat', last = chat[chat.length - 1], needsReply = !chatting && !state.error && last && last.role === 'user';
  const rephraseOn = state.rephraseOpen || state.busyKind === 'rephrase' || !!state.rephrase, hintOn = hintEligible() || state.hintClosing;
  const log = chat.map((m, i) => bubbleHTML(m, i >= freshFrom)).join('') + (chatting ? '<div class="chat-msg assistant"><div class="bubble typing"><span></span><span></span><span></span><span class="sr-only">AI 正在回复</span></div></div>' : '');
  return `${legacyBannerHTML()}<div class="scene-top"><button class="btn ghost tiny" type="button" data-scene="back">${state.isHomeScene ? '← 场景库' : '← 换场景'}</button><div class="scene-top-title"><h3 class="scene-heading">${esc(scene.title)}${done ? '<span class="scene-done-badge">都会说了</span>' : ''}</h3>${scene.desc ? `<span class="scene-top-desc">${esc(scene.desc)}</span>` : ''}<span class="scene-top-progress" title="按词形估算（含常见不规则变形）；只算你自己说出的词，换讲法代说的不计">这个场景你能说 ${said} / ${total} 个词<span class="scene-estimate">按词形估算</span></span></div></div><p class="hint-line">用英文回一句；卡住时点「卡词了？」，写原句、半句英文或中文都行。点场景词可看单词说法。对话自动保存在本机。</p><div class="scene-words scene-words-chat">${scene.words.map((w) => wordChip(w, true)).join('')}</div>${explainHTML()}${errorBox('explain')}<div class="chat-log" role="log" aria-live="polite">${log}</div>${errorBox('chat')}${needsReply ? '<div class="scene-status"><span>上一条还没有回复</span><button class="btn ghost tiny" type="button" data-scene="retry">继续回复</button></div>' : ''}${errorBox('rephrase')}${rephraseHTML(rephraseFresh)}${hintHTML(hintFresh)}<div class="chat-input-row">${(!rephraseOn && !hintOn) ? '<button class="btn ghost tiny scene-rephrase-entry" type="button" data-scene="open-rephrase" title="卡词了？写半句英文或用中文，让 AI 换个说法">卡词了？</button>' : ''}<textarea class="chat-input" data-scene-input data-scene-input-key="${esc(scene.id)}" rows="2" placeholder="用英文回一句…（Enter 发送，Shift+Enter 换行）" spellcheck="false">${esc(state.draft)}</textarea>${chatting ? '<span class="scene-send-wait" role="status">等回复…</span>' : '<button class="btn primary" type="button" data-scene="send">发送</button>'}</div>${noticeBox()}`;
}

const readErrorLabel = (raw) => (raw === 'store-not-ready' ? '页面存储还没准备好' : raw === 'unrecognized-format' ? '本机记录格式无法识别，未做任何改写' : /legacy-/.test(raw) ? '旧版场景数据格式无法识别，未做任何改写' : '本机存储读取失败');
const storageFailHTML = () => (state.storageFails ? `<div class="scene-error" role="alert"><b>未保存 · 本机存储写入失败（第 ${state.storageFails} 次）</b><p>对话暂时只在内存里；请清理磁盘空间或关闭占用的标签页后再试。关闭应用会丢失尚未写入的内容。</p></div>` : '');
const unsavedHTML = () => (cache.library && !state.storageFails && cache.readState === 'ok' && cache.dirty ? '<div class="scene-unsaved" role="status"><b>未保存</b> 当前场景和对话还在内存里，关闭窗口会丢失。</div>' : '');
function clearUnsavedNotice() { if (!cache.dirty && !state.storageFails && cache.readState === 'ok') document.querySelectorAll('.scene-unsaved').forEach((n) => n.remove()); }

function restoreInputSelection(el, selStart, selEnd) {
  if (!el) return;
  try {
    el.focus({ preventScroll: true });
    const max = el.value.length;
    if (selStart != null) el.setSelectionRange(Math.min(selStart, max), Math.min(selEnd == null ? selStart : selEnd, max));
    else el.setSelectionRange(max, max);
  } catch (e) {}
}

function render() {
  const root = state.root;
  if (!root) return;
  const active = activeScene();
  if (layerTitleEl) layerTitleEl.textContent = active ? active.title : state.busyKind === 'group' ? '新词归类' : '场景对话练习';
  const prevLog = $('.chat-log', root), prevScroll = prevLog ? prevLog.scrollTop : 0;
  const stick = state.scrollToBottom || !prevLog || (prevLog.scrollHeight - prevLog.scrollTop - prevLog.clientHeight < 32);
  const prevInput = $('[data-scene-input]', root), hadFocus = !!prevInput && document.activeElement === prevInput;
  const focusKey = prevInput && prevInput.dataset ? prevInput.dataset.sceneInputKey || '' : '';
  const selStart = prevInput ? prevInput.selectionStart : null, selEnd = prevInput ? prevInput.selectionEnd : null;
  const prevRInput = $('[data-rephrase-input]', root), rHadFocus = !!prevRInput && document.activeElement === prevRInput;
  const rSelStart = prevRInput ? prevRInput.selectionStart : null, rSelEnd = prevRInput ? prevRInput.selectionEnd : null;
  const screen = screenKey(), screenChanged = screen !== lastRenderedScreen;
  const prevCount = prevLog ? prevLog.querySelectorAll('.chat-msg').length - (prevLog.querySelector('.bubble.typing') ? 1 : 0) : 0;
  const freshFrom = (!prevLog || screenChanged) ? Infinity : prevCount;
  lastRenderedScreen = screen;
  const hintFresh = (hintEligible() || state.hintClosing) && !state.hintClosing && !$('.scene-hint', root);
  const rephraseFresh = state.rephraseFresh || ((state.rephraseOpen || state.busyKind === 'rephrase' || !!state.rephrase) && !$('.scene-rephrase', root));
  state.rephraseFresh = false;

  const body = !state.hydrated
    ? `<div class="section-kicker">场景对话练习</div>${statusBox('正在准备场景库…')}`
    : (cache.readState !== 'ok' || state.readBlocked) && !cache.library
      ? (state.busyKind === 'read' ? `<div class="section-kicker">场景对话练习 · 本机存储</div>${statusBox('正在重新读取本机记录…')}` : `<div class="section-kicker">场景对话练习 · 本机存储</div><div class="scene-error" role="alert"><b>未保存 · 暂时读不到本机记录，已暂停保存</b><p>为了不覆盖已有的场景和对话，分组、开场白、发言和草稿都不会写入。请稍后重试。</p><p class="hint-line">原因：${esc(readErrorLabel(cache.readError))}</p><button class="btn primary tiny" type="button" data-scene="retry-read">重试读取</button></div>`)
      : state.activeSceneId && cache.library ? renderScene(freshFrom, hintFresh, rephraseFresh) : renderLibraryList();
  const paused = cache.readState !== 'ok' && cache.library ? '<div class="scene-save-pause" role="status"><b>未保存 · 暂时读不到本机记录，已暂停保存</b>；当前内容先留在内存，恢复后会重新读取，不会覆盖旧数据。<button class="btn ghost tiny" type="button" data-scene="retry-read">重试读取</button></div>' : '';
  root.innerHTML = `<section class="scene-panel${screenChanged ? ' is-enter' : ''}">${storageFailHTML()}${unsavedHTML()}${paused}${body}</section>`;

  if (state.activeSceneId && cache.library) {
    const log = $('.chat-log', root);
    if (log) log.scrollTop = stick ? log.scrollHeight : Math.min(prevScroll, log.scrollHeight);
    if (!state.busyKind && (hadFocus || state.focusInput)) {
      const wantKey = hadFocus ? focusKey : state.activeSceneId;
      const input = Array.from(root.querySelectorAll('[data-scene-input]')).find((el) => !wantKey || el.dataset.sceneInputKey === wantKey);
      if (input) restoreInputSelection(input, hadFocus ? selStart : null, selEnd);
    }
    state.focusInput = false;
    if (rHadFocus && state.rephraseOpen && !state.busyKind) restoreInputSelection($('[data-rephrase-input]', root), rSelStart, rSelEnd);
  }
  if (state.jumpTop) {
    state.jumpTop = false;
    const panel = $('.scene-panel', root) || root;
    try { panel.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' }); } catch (e) {}
  }
  state.scrollToBottom = false;
}

/* ---------- 首页：长期场景库 ---------- */
function renderHome() {
  if (!homeListEl) return;
  const scenes = scenesSorted();
  let listBody;
  if (!cache.loaded && cache.readState === 'pending') listBody = statusBox('正在读取场景库…');
  else if (cache.readState !== 'ok') listBody = `<div class="scene-error" role="alert"><b>暂时读不到场景库</b><p>未改写任何旧数据；恢复后场景和对话会照常出现。</p><p class="hint-line">原因：${esc(readErrorLabel(cache.readError))}</p><button class="btn primary tiny" type="button" data-lib="retry-read">重试读取</button></div>`;
  else if (!scenes.length) listBody = emptyGuideHTML();
  else {
    const recent = scenes.slice(0, 3), more = scenes.length - recent.length, expanded = state.libraryExpanded;
    listBody = `<p class="hint-line">最近练过的场景。练完后可选择把新词归入这里；对话保存在本机。</p><div class="scene-grid scene-lib-recent">${recent.map((s) => sceneCardHTML(s, true)).join('')}</div>${more > 0 ? `<div class="action-row scene-lib-more"><button class="btn ghost tiny" type="button" data-lib="toggle-all">${expanded ? '收起全部场景' : `全部场景（${scenes.length}）`}</button></div>` : ''}${expanded ? `<div class="scene-lib-all" data-scene-lib-all><div class="scene-grid">${scenes.map((s) => sceneCardHTML(s, true)).join('')}</div></div>` : ''}<div class="action-row scene-lib-footer"><button class="btn ghost tiny" type="button" data-lib="organize" title="空场景重新归类；有对话的场景只增词、不迁出">整理场景</button></div>${state.confirmOrganize && state.organizePreview ? organizeConfirmHTML(state.organizePreview) : ''}`;
  }
  homeListEl.innerHTML = `<div class="scene-lib-head"><span class="section-kicker">场景对话练习 · 长期场景库</span><span class="scene-lib-count">${scenes.length ? `${scenes.length} 个场景` : '还没有场景'}</span></div>${legacyBannerHTML()}${storageFailHTML()}${listBody}${errorBox('group')}${errorBox('organize')}${noticeBox()}`;
}

function renderAll() { renderHome(); if (state.root) render(); renderLauncher(); }

/* ---------- 事件 ---------- */
async function mergeLegacyUpdate() {
  if (state.busyKind) return;
  if (cache.readState !== 'ok') return showNotice('暂时读不到场景库，未改写任何数据');
  if (!state.legacyUpdate) return;
  state.busyKind = 'group'; renderAll();
  try {
    const api = store();
    const [v2Raw, v1Raw] = await Promise.all([api.get(LEGACY_V2_KEY), api.get(LEGACY_V1_KEY)]);
    const sessions = collectLegacySessions(v2Raw, v1Raw), sigs = { v2: legacySig(v2Raw), v1: legacySig(v1Raw) };
    const next = clone(cache.library), report = foldSessions(next, sessions, { initial: false });
    next.migration.sources = { v1: sigs.v1 || null, v2: sigs.v2 || null };
    next.migration.dismissed = { v1: null, v2: null }; next.migration.doneAt = Date.now(); next.updatedAt = Date.now();
    cache.library = next; await persistLibrary();
    state.legacyUpdate = null; state.busyKind = '';
    state.notice = `已并入旧版更新：${report.addedMessages} 条消息、${report.addedWords} 个词；旧数据未被改写。`;
    queueSyncReview();
  } catch (error) { state.busyKind = ''; state.error = friendlyError(error); state.errorKind = 'group'; }
  renderAll();
}

async function dismissLegacyUpdate() {
  if (!state.legacyUpdate || cache.readState !== 'ok') return;
  if (state.busyKind) return showNotice('等这轮回复结束再操作');
  const next = clone(cache.library), prev = cache.library;
  next.migration.dismissed = { v1: state.legacyUpdate.sigs.v1 || null, v2: state.legacyUpdate.sigs.v2 || null };
  cache.library = next;
  if (!await persistLibrary().then(() => !cache.dirty)) {
    cache.library = prev; state.error = '保存「不再提示」失败，未改写旧数据；可以稍后再试。'; state.errorKind = 'group'; renderAll(); return;
  }
  state.legacyUpdate = null; renderAll();
}

const SCENE_ACTIONS = {
  organize: askOrganize,
  'confirm-organize': () => { if (state.organizePreview) runOrganize(state.organizePreview); },
  'cancel-organize': cancelOrganize,
  back: () => {
    dismissRephraseNow();
    const wasHome = state.isHomeScene;
    state.activeSceneId = ''; state.draft = ''; state.rephraseFilled = ''; state.jumpTop = true; state.epoch += 1;
    clearTransientUi(); persistLibrary(); queueSyncReview();
    if (wasHome) {
      state.isHomeScene = false; state.root = null;
      if (homePanelEl) homePanelEl.hidden = true;
      renderHome();
      const home = $('[data-scene-library]', document) || homeRootEl;
      if (home && home.scrollIntoView) try { home.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' }); } catch (e) {}
    } else renderAll();
  },
  send: sendDraft,
  'open-rephrase': () => openRephrase(null, false),
  'hint-rephrase': () => openRephrase(state.draft, true),
  'dismiss-hint': () => hideHint(true),
  'submit-rephrase': requestRephrase,
  'retry-rephrase': retryRephrase,
  'close-rephrase': closeRephrase,
  retry: retryReply,
  'retry-chat': retryReply,
  'retry-group': () => { if (state.batchWords.length) mergeBatch(state.batchWords); },
  'retry-organize': () => { const p = organizePreview(); if (p.movable.length) runOrganize(p); },
  'retry-explain': () => { if (state.lastExplainWord) explainOne(state.lastExplainWord, { force: true }); },
  'close-explain': () => { state.explain = null; state.explainWord = ''; state.error = ''; state.errorKind = ''; renderAll(); },
  'retry-read': retryRead
};
function handleAction(kind) { if (SCENE_ACTIONS[kind]) SCENE_ACTIONS[kind](); }

function bind(root) {
  if (!root || boundRoots.has(root)) return;
  boundRoots.add(root);
  root.addEventListener('click', (e) => {
    const t = e.target && e.target.closest ? e.target : null;
    if (!t) return;
    const wordBtn = t.closest('[data-scene-word]');
    if (wordBtn) return explainOne(wordBtn.dataset.sceneWord);
    const sceneBtn = t.closest('[data-scene-id]');
    if (sceneBtn) return enterScene(sceneBtn.dataset.sceneId);
    const libBtn = t.closest('[data-lib]');
    if (libBtn) {
      const k = libBtn.dataset.lib;
      if (k === 'merge-legacy') mergeLegacyUpdate();
      else if (k === 'dismiss-legacy') dismissLegacyUpdate();
      else if (k === 'retry-read') retryRead();
      return;
    }
    const action = t.closest('[data-scene]');
    if (!action) return;
    const kind = action.dataset.scene;
    if (kind === 'use-rephrase' || kind === 'send-rephrase') useRephrase(Number(action.dataset.rephraseIndex), kind === 'send-rephrase');
    else handleAction(kind);
  });
  root.addEventListener('input', (e) => {
    if (!e.target || !e.target.matches) return;
    if (e.target.matches('[data-rephrase-input]')) { state.rephraseInput = e.target.value; return; }
    if (!e.target.matches('[data-scene-input]')) return;
    state.draft = e.target.value;
    const scene = activeScene();
    if (scene) scene.draft = state.draft;
    if (state.hintDismissed && state.hintDismissed !== state.draft) state.hintDismissed = '';
    scheduleHintCheck();
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => { if (cache.library) persistLibrary(); }, 600);
  });
  root.addEventListener('keydown', (e) => {
    const el = e.target;
    if (el && el.matches && el.matches('[data-rephrase-input]')) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeRephrase(); }
      else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); requestRephrase(); }
      return;
    }
    if (e.key === 'Escape') {
      if (state.rephraseOpen && state.busyKind !== 'rephrase') { e.preventDefault(); e.stopPropagation(); closeRephrase(); return; }
      if (state.explain || state.errorKind === 'explain') { e.stopPropagation(); state.explain = null; state.explainWord = ''; state.error = ''; state.errorKind = ''; renderAll(); return; }
    }
    if (el && el.matches && el.matches('[data-scene-input]') && e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendDraft(); }
  });
}

let lifecycleBound = false;
function bindLifecycle() {
  if (lifecycleBound) return;
  lifecycleBound = true;
  window.addEventListener('pagehide', flushNow);
  document.addEventListener('visibilitychange', () => { if (document.hidden) flushNow(); });
  window.addEventListener('worddesk:storage-fail', (e) => {
    const d = (e && e.detail) || {}, keys = Array.isArray(d.keys) ? d.keys : [];
    if (!keys.some((k) => String(k).indexOf('sceneLibrary.') === 0)) return;
    state.storageFails = Number.isFinite(Number(d.count)) && Number(d.count) > 0 ? Number(d.count) : state.storageFails + 1;
    state.storageError = typeof d.error === 'string' ? d.error : '';
    renderAll();
  });
  window.addEventListener('worddesk:storage-ok', (e) => {
    const d = (e && e.detail) || {}, keys = Array.isArray(d.keys) ? d.keys : [];
    if (!keys.some((k) => String(k).indexOf('sceneLibrary.') === 0) || (!state.storageFails && !state.storageError)) return;
    state.storageFails = 0; state.storageError = ''; renderAll();
  });
}

/* ---------- 独立对话层与入口 ---------- */
function ensureLayer() {
  if (layerEl) return layerEl;
  layerEl = document.createElement('div');
  layerEl.id = 'sceneLayer'; layerEl.className = 'scene-layer'; layerEl.hidden = true;
  layerEl.innerHTML = '<div class="scene-layer-shell" role="dialog" aria-modal="true" aria-label="场景对话"><div class="scene-layer-head"><button class="btn ghost tiny" type="button" data-scene="layer-back">← 返回</button><span class="scene-layer-title" data-scene-layer-title>场景对话</span><span class="scene-layer-note">记录存本机 · 回复由 DSH 模型生成</span></div><div class="scene-layer-body" data-scene-layer-body></div></div>';
  document.body.appendChild(layerEl);
  layerBodyEl = $('[data-scene-layer-body]', layerEl); layerTitleEl = $('[data-scene-layer-title]', layerEl);
  bind(layerBodyEl);
  layerEl.addEventListener('click', (e) => { if (e.target && e.target.closest && e.target.closest('[data-scene="layer-back"]')) closeLayer(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && layerOpen) { e.preventDefault(); closeLayer(); } });
  return layerEl;
}

function openLayer() { ensureLayer(); layerOpen = true; layerEl.hidden = false; layerEl.classList.toggle('is-home', !!state.isHomeScene); document.body.classList.add('scene-layer-open'); }
function closeLayer() {
  if (!layerOpen) return;
  layerOpen = false; if (layerEl) layerEl.hidden = true; document.body.classList.remove('scene-layer-open');
  if (cache.dirty) persistLibrary();
  if (state.isHomeScene) {
    state.isHomeScene = false; state.activeSceneId = ''; state.draft = ''; state.lastExplainWord = '';
    state.rephrase = null; state.rephraseInput = ''; state.root = null; clearTransientUi(); renderHome(); return;
  }
  renderLauncher();
}

function renderLauncher() {
  const host = launcherHostEl;
  if (!host) return;
  if (!host.__sceneLauncherBound) {
    host.__sceneLauncherBound = true;
    host.addEventListener('click', (e) => {
      const b = e.target?.closest?.('[data-scene]');
      if (b?.dataset.scene === 'merge-round' && cache.readState === 'ok' && state.roundKey
        && state.roundKey !== state.mergedRoundKey && !state.busyKind && state.batchWords.length) {
        state.mergedRoundKey = state.roundKey;
        openLayer();
        mergeBatch(state.batchWords);
      } else if (b?.dataset.scene === 'open-layer') {
        openLayer(); renderAll(); state.focusInput = true; render();
      }
    });
  }
  const scene = activeScene(), busy = ['group', 'organize', 'read'].includes(state.busyKind);
  const needsChoice = cache.readState === 'ok' && !busy && state.roundKey
    && state.roundKey !== state.mergedRoundKey && state.batchWords.length > 0;
  const title = needsChoice ? '可选 · 场景对话练习' : '场景对话';
  const text = needsChoice ? '点按钮才会把本轮词和释义发给 DSH 模型。只复习单词不用点。'
    : state.busyKind === 'read' ? '正在重新读取本机记录…'
    : (state.readBlocked || cache.readState !== 'ok') ? '场景库暂时读不到，未改写任何数据。'
    : busy ? '正在把本轮词归入场景…' : scene ? `已经在「${scene.title}」里，可以接着聊。` : '场景对话和本轮复习分开。';
  const label = needsChoice ? '用模型归入场景' : busy ? '查看进度' : '打开场景对话';
  host.innerHTML = `<div class="scene-launcher"><div class="scene-launcher-text"><b>${title}</b><span>${esc(text)}</span></div><button class="btn ghost tiny" type="button" data-scene="${needsChoice ? 'merge-round' : 'open-layer'}">${label}</button></div>`;
}

function openHomeScene(id) {
  const scene = cache.library && cache.library.scenes.find((s) => s.id === id);
  if (!scene) return;
  dismissRephraseNow();
  state.isHomeScene = true; state.activeSceneId = id; state.rephraseFilled = ''; state.epoch += 1; launcherHostEl = null;
  ensureLayer(); state.root = layerBodyEl; openLayer(); clearTransientUi(); ensureChat(scene);
  state.draft = str(scene.draft); state.scrollToBottom = true; state.jumpTop = true; state.focusInput = true;
  persistLibrary(); render(); renderHome();
}

function bindHome(container) {
  if (homeBound) return;
  homeBound = true;
  container.addEventListener('click', (e) => {
    const t = e.target && e.target.closest ? e.target : null;
    if (!t || (homePanelEl && homePanelEl.contains(t))) return;
    const card = t.closest('[data-scene-id]');
    if (card) return openHomeScene(card.dataset.sceneId);
    const libBtn = t.closest('[data-lib]');
    if (libBtn) {
      const k = libBtn.dataset.lib;
      if (k === 'toggle-all') { state.libraryExpanded = !state.libraryExpanded; renderHome(); }
      else if (k === 'organize') askOrganize();
      else if (k === 'merge-legacy') mergeLegacyUpdate();
      else if (k === 'dismiss-legacy') dismissLegacyUpdate();
      else if (k === 'retry-read') retryRead();
      return;
    }
    const action = t.closest('[data-scene]');
    if (action) handleAction(action.dataset.scene);
  });
}

async function mountLibrary(container) {
  if (!container) return;
  bindLifecycle(); homeRootEl = container;
  container.innerHTML = '<div class="scene-lib" data-scene-library><div class="scene-lib-list" data-scene-lib-list></div><div class="scene-lib-panel" data-scene-lib-panel hidden></div></div>';
  homeListEl = $('[data-scene-lib-list]', container); homePanelEl = $('[data-scene-lib-panel]', container);
  bindHome(container); await loadLibrary(true); renderHome();
  if (state.isHomeScene && state.activeSceneId && homePanelEl) { bind(homePanelEl); render(); }
}

async function mount(options) {
  const container = options && options.container;
  if (!container) return;
  const roundKey = str(options.batchKey), words = normalizeWords(options.words), fresh = roundKey !== state.roundKey;
  const epoch = state.epoch + 1; state.epoch = epoch;
  if (fresh) {
    if (layerOpen) closeLayer();
    state.mode = 'round'; state.roundKey = roundKey; state.batchWords = words; state.activeSceneId = '';
    dismissRephraseNow(); state.lastExplainWord = ''; state.rephraseSending = false; state.rephraseFilled = '';
    state.busyKind = ''; state.draft = ''; state.hydrated = false; state.scrollToBottom = true;
    state.retryNotice = false; state.isHomeScene = false; clearTransientUi();
  } else if (words.length) state.batchWords = words;
  if (state.isHomeScene && homePanelEl) { state.isHomeScene = false; homePanelEl.hidden = true; }
  launcherHostEl = container; ensureLayer(); state.root = layerBodyEl; bindLifecycle(); bind(layerBodyEl);
  if (fresh) render();
  await loadLibrary(true);
  if (state.epoch !== epoch) return;
  state.hydrated = true;
  if (cache.readState !== 'ok') { state.readBlocked = true; render(); renderLauncher(); return; }
  state.readBlocked = false;
  render();
  renderLauncher();
}

window.WordDeskScenes = {
  mount, mountLibrary, mountReview, clearReview, flush: flushNow, refreshHome: renderHome,
  exportDraft: () => clone(cache.library),
  reloadStore: async (force) => {
    const r = await loadLibrary(force !== false), lib = r.library || { scenes: [] };
    return { state: r.readState, error: r.readError, count: lib.scenes.length, messages: lib.scenes.reduce((n, s) => n + s.chats.length, 0) };
  },
  storageStats: () => ({ failures: state.storageFails, lastError: state.storageError, readState: cache.readState, readError: cache.readError, dirty: cache.dirty, scenes: cache.library ? cache.library.scenes.length : 0, reviewReadState: review.readState, reviewReadError: review.readError, reviewItems: review.items.length, legacyUpdate: state.legacyUpdate }),
  libraryStats: () => ({ readState: cache.readState, readError: cache.readError, dirty: cache.dirty, scenes: cache.library ? cache.library.scenes.map((s) => ({ id: s.id, title: s.title, words: s.words.length, messages: s.chats.length, lastAt: s.lastAt })) : [], legacyUpdate: state.legacyUpdate, migration: cache.library ? cache.library.migration : null }),
  hasUnsaved: () => Boolean(cache.library && (cache.dirty || state.storageFails > 0 || cache.readState !== 'ok'))
};
})();
