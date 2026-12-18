/* UI-слой PWA (Этап 2): поиск, История, Избранное, офлайн-ридер, корзина контекста, настройки. */
const worker = new Worker('./worker.js', { type: 'module' });
worker.onerror = (event) => {
  console.error('worker error', event.message, event.filename, event.lineno);
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const LS = {
  u: 'airag.u',
  backend: 'airag.backend',
  api: 'airag.api',
  apiRemember: 'airag.api.remember',
  theme: 'airag.theme',
  favorites: 'airag.favorites.v1',
};
const SHEET_IDS = ['readerSheet', 'contextSheet', 'ragSheet'];

function loadJson(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch (e) { return fallback; }
}

const API_DEFAULT = { preset: 'gemini', base: '', model: 'gemini-2.5-flash', key: '' };

function loadApi() {
  const remember = localStorage.getItem(LS.apiRemember) === '1';
  // Ключ по умолчанию живёт только до закрытия вкладки. Если раньше он лежал
  // в localStorage, переносим его в sessionStorage и убираем с диска.
  if (!remember && localStorage.getItem(LS.api)) {
    sessionStorage.setItem(LS.api, localStorage.getItem(LS.api));
    localStorage.removeItem(LS.api);
  }
  const raw = sessionStorage.getItem(LS.api) || localStorage.getItem(LS.api);
  try { return { ...API_DEFAULT, ...(JSON.parse(raw) || {}) }; } catch (e) { return { ...API_DEFAULT }; }
}

const settings = {
  u: loadJson(LS.u, {}),
  backend: localStorage.getItem(LS.backend) || 'wasm',
  api: loadApi(),
};

const state = {
  meta: null,
  stats: null,
  results: [],
  picked: new Set(),
  basket: [],
  mode: 'hybrid',
  acc: 'all',
  favOnly: false,
  view: 'search',
  prevView: 'search',
  lastQuery: '',
  lastDebug: null,
  searchId: 0,
  lexicalFallback: false,
  semanticReady: false,
  modelReady: false,
  modelStatus: 'не загружена',
  model: { state: 'cold', backend: settings.backend, error: '', stage: '', loaded: 0, total: 0, pct: 0, file: '' },
  history: { acc: 'all', period: 'all', q: '', favOnly: false, limit: 60 },
  favorites: loadFavorites(),
  reader: null,
  lastContext: '',
  lastCopied: '',
  apiAbort: null,
  pendingRerun: false,
  warming: false,
};

/* ---------- Избранное ---------- */

function favKeyFor(d) {
  return d.fid
    ? `fid:${d.fid}`
    : `at:${d.acc}:${String(d.title || '').trim().toLowerCase()}`;
}

function loadFavorites() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS.favorites) || '[]');
    if (!Array.isArray(raw)) return [];
    return raw.filter((f) => f && typeof f.key === 'string');
  } catch (e) { return []; }
}

function saveFavorites() {
  try { localStorage.setItem(LS.favorites, JSON.stringify(state.favorites)); } catch (e) { /* ignore */ }
}

function isFav(doc) {
  if (!doc) return false;
  const key = favKeyFor(doc);
  return state.favorites.some((f) => f.key === key);
}

function toggleFav(doc, docIndex) {
  if (!doc) return false;
  const key = favKeyFor(doc);
  const at = state.favorites.findIndex((f) => f.key === key);
  let on;
  if (at >= 0) {
    state.favorites.splice(at, 1);
    on = false;
  } else {
    state.favorites.push({
      key, fid: doc.fid || '', acc: doc.acc, title: doc.title || '', savedAt: Date.now(),
    });
    on = true;
  }
  saveFavorites();
  refreshFavViews(docIndex);
  toast(on ? 'Добавлено в Избранное' : 'Убрано из Избранного');
  return on;
}

function refreshFavViews(changedDoc) {
  renderResults();
  if (state.view === 'history') renderHistory();
  if (state.reader) updateReaderStar();
  if (changedDoc != null) {
    $$(`[data-star="${changedDoc}"]`).forEach((b) => {
      const d = state.meta && state.meta.docs[Number(changedDoc)];
      if (d) setStarButton(b, isFav(d), b.closest('.history-row') ? 'row' : 'card');
    });
  }
}

/* ---------- Тема ---------- */

function currentTheme() {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem(LS.theme, theme); } catch (e) { /* ignore */ }
  const meta = $('#metaTheme');
  if (meta) meta.setAttribute('content', theme === 'light' ? '#f4f5fb' : '#0b0d13');
  const btn = $('#themeToggle');
  if (btn) btn.setAttribute('aria-label', theme === 'light' ? 'Включить тёмную тему' : 'Включить светлую тему');
}

/* ---------- Обмен с worker ---------- */

let seq = 0;
const pending = new Map();

function call(type, payload = {}, transfer = []) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ type, id, ...payload }, transfer);
  });
}

worker.onmessage = (event) => {
  const msg = event.data || {};
  switch (msg.type) {
    case 'results': {
      const p = pending.get(msg.id);
      if (p) { pending.delete(msg.id); p.resolve(msg); }
      break;
    }
    case 'stage':
      setSetupStatus(msg.text, true);
      break;
    case 'model-state':
      handleModelState(msg);
      break;
    case 'model-stage':
    case 'model-progress':
      // Детали прогресса приходят также в model-state; здесь подстраховка.
      if (state.model.state !== 'loading') {
        state.model.state = 'loading';
        renderSemChip();
        renderBaseSem();
      }
      state.modelStatus = msg.type === 'model-progress'
        ? `загрузка ${msg.pct ?? 0}% · ${msg.file || ''}`
        : (msg.text || state.model.stage);
      renderModelStatus();
      break;
    case 'model-ready': {
      state.modelReady = true;
      state.model.state = 'ready';
      state.model.backend = msg.backend || state.model.backend;
      renderSemChip();
      renderBaseSem();
      if (state.pendingRerun) {
        state.pendingRerun = false;
        runSearch();
      }
      break;
    }
    case 'backend-fallback':
      settings.backend = msg.backend || 'wasm';
      saveSettings();
      renderBackendSeg();
      toast(`WebGPU недоступен: ${msg.reason}. Использую WASM.`, 5000);
      break;
    case 'error': {
      const p = msg.forId ? pending.get(msg.forId) : null;
      if (p) { pending.delete(msg.forId); p.reject(new Error(msg.text)); }
      else { toast(msg.text, 4000); setSetupStatus(msg.text, false); }
      break;
    }
    default: {
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg);
        if (msg.type === 'unlocked' || msg.type === 'loaded') {
          applyMeta(msg.meta);
          toast('База открыта');
          showView('search');
        } else if (msg.type === 'warm-done') {
          state.warming = false;
          toast(`Модель готова (${(msg.backend || settings.backend).toUpperCase()})`);
          renderBaseSem();
        } else if (msg.type === 'unloaded') {
          state.warming = false;
          state.modelReady = false;
          state.model.state = 'cold';
          state.modelStatus = 'не загружена';
          renderSemChip();
          renderBaseSem();
          renderModelStatus();
        } else if (msg.type === 'cleared') {
          location.reload();
        }
      }
    }
  }
};

/* ---------- Семантика / модель ---------- */

function handleModelState(msg) {
  state.model = {
    state: msg.state || 'cold',
    backend: msg.backend || settings.backend,
    error: msg.error || '',
    stage: msg.stage || '',
    loaded: msg.loaded || 0,
    total: msg.total || 0,
    pct: msg.pct || 0,
    file: msg.file || '',
  };
  state.modelReady = state.model.state === 'ready';
  if (state.model.state === 'ready') {
    state.modelStatus = `готова (${(state.model.backend || 'wasm').toUpperCase()})`;
  } else if (state.model.state === 'loading') {
    state.modelStatus = state.model.stage || `загрузка ${state.model.pct}%`;
  } else if (state.model.state === 'error') {
    state.modelStatus = `ошибка: ${state.model.error || 'не удалось загрузить модель'}`;
  } else {
    state.modelStatus = 'не загружена';
  }
  renderSemChip();
  renderBaseSem();
  renderModelStatus();
  renderSemNote();
  if (state.model.state === 'ready' && state.pendingRerun) {
    state.pendingRerun = false;
    runSearch();
  }
}

function modelReadyNow() {
  return state.model.state === 'ready';
}

function renderSemChip() {
  const chip = $('#semChip');
  const text = $('#semText');
  const prog = $('#semProgress');
  const bar = $('#semProgressBar');
  if (!chip || !text) return;
  const m = state.model;
  chip.classList.remove('state-loading', 'state-ready', 'state-error');
  if (m.state === 'ready') {
    text.textContent = `Семантика готова (${(m.backend || 'wasm').toUpperCase()})`;
    chip.classList.add('state-ready');
    chip.title = 'Семантический индекс прогрет';
    if (prog) prog.hidden = true;
  } else if (m.state === 'loading') {
    text.textContent = `Семантика: загрузка ${m.pct || 0}%`;
    chip.classList.add('state-loading');
    chip.title = m.stage || 'Загрузка модели';
    if (prog) {
      prog.hidden = false;
      if (bar) bar.style.width = `${Math.max(2, m.pct || 0)}%`;
    }
  } else if (m.state === 'error') {
    text.textContent = 'Семантика: ошибка';
    chip.classList.add('state-error');
    chip.title = m.error || 'Ошибка загрузки модели';
    if (prog) prog.hidden = true;
  } else {
    text.textContent = 'Семантика: не прогрета';
    chip.title = 'Нажмите, чтобы прогреть модель';
    if (prog) prog.hidden = true;
  }
  renderSemNote();
}

function renderSemNote() {
  const note = $('#semNote');
  const txt = $('#semNoteText');
  const btn = $('#semNoteBtn');
  if (!note || !txt || !btn) return;
  const m = state.model;
  if (m.state === 'loading') {
    note.hidden = false;
    txt.textContent = `Семантика прогревается: ${m.pct || 0}%${m.file ? ` · ${m.file}` : ''}`;
    btn.hidden = true;
    return;
  }
  if (m.state === 'error') {
    note.hidden = false;
    txt.textContent = `Семантика недоступна: ${m.error || 'ошибка CDN'}. Лексика работает.`;
    btn.hidden = false;
    btn.disabled = false;
    btn.textContent = 'Повторить';
    return;
  }
  if (state.lexicalFallback && state.lastQuery) {
    note.hidden = false;
    txt.textContent = 'Показано по словам — семантика ещё не прогрета';
    btn.hidden = false;
    btn.disabled = false;
    btn.textContent = 'Прогреть и пересчитать';
    return;
  }
  note.hidden = true;
}

function warmModel() {
  if (state.warming || state.model.state === 'loading') return;
  state.warming = true;
  call('warm', { backend: settings.backend })
    .catch((e) => {
      state.warming = false;
      if (settings.backend === 'webgpu') {
        settings.backend = 'wasm';
        saveSettings();
        renderBackendSeg();
        worker.postMessage({ type: 'reset-webgpu' });
        toast(`WebGPU недоступен (${e.message}). Переключаюсь на WASM.`, 4500);
        warmModel();
        return;
      }
      toast(e.message, 5000);
    });
}

function renderModelStatus() {
  const el = $('#modelStatus');
  if (el) el.textContent = state.modelStatus;
}

function renderBaseSem() {
  const pill = $('#baseSemState');
  const prog = $('#baseSemProgress');
  const bar = $('#baseSemProgressBar');
  const err = $('#modelError');
  const m = state.model;
  if (pill) {
    pill.textContent = m.state === 'ready'
      ? `готова (${(m.backend || 'wasm').toUpperCase()})`
      : m.state === 'loading' ? `загрузка ${m.pct || 0}%`
        : m.state === 'error' ? 'ошибка' : 'не прогрета';
    pill.style.color = m.state === 'error' ? 'var(--danger)' : m.state === 'ready' ? 'var(--ok)' : '';
  }
  if (prog) {
    prog.hidden = m.state !== 'loading';
    if (bar) bar.style.width = `${Math.max(2, m.pct || 0)}%`;
  }
  if (err) {
    err.hidden = m.state !== 'error';
    err.textContent = m.state === 'error' ? (m.error || 'Не удалось загрузить модель') : '';
  }
  renderModelStatus();
  renderCacheInfo();
}

async function renderCacheInfo() {
  const el = $('#modelCacheInfo');
  if (!el) return;
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      const used = (est.usage || 0) / 1024 / 1024;
      el.textContent = `использовано ~${used.toFixed(1)} MB`;
    } else {
      el.textContent = 'кэш браузера';
    }
  } catch (e) { el.textContent = 'кэш браузера'; }
}

function renderBackendSeg() {
  $$('#backendSeg button').forEach((b) => {
    const on = b.dataset.backend === settings.backend;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  const note = $('#backendNote');
  if (note) note.hidden = settings.backend !== 'webgpu';
}

/* ---------- Ссылки AI Studio ---------- */

function uIndexFor(doc) {
  const override = settings.u[doc.acc];
  return Number.isInteger(override) ? override : Number(doc.u) || 0;
}

function studioLink(doc) {
  const u = uIndexFor(doc);
  return `https://aistudio.google.com${u > 0 ? `/u/${u}` : ''}/prompts/${doc.fid}`;
}

function newChatLink(acc) {
  if (!state.meta) return 'https://aistudio.google.com/prompts/new_chat';
  const info = state.meta.accounts[acc] || {};
  const override = settings.u[acc];
  const u = Number.isInteger(override) ? override : Number(info.u) || 0;
  return `https://aistudio.google.com${u > 0 ? `/u/${u}` : ''}/prompts/new_chat`;
}

/* ---------- Загрузка / meta ---------- */

async function boot() {
  registerSw();
  applyTheme(currentTheme());
  wireUi();
  await refreshModelStatus();
  try {
    const status = await call('status');
    if (status.exists) {
      await call('load');
    } else {
      showView('setup', { initial: true });
      setSetupStatus('База ещё не загружена на это устройство', false);
    }
  } catch (e) {
    showView('setup', { initial: true });
    setSetupStatus(e.message, false);
  } finally {
    document.body.classList.remove('booting');
  }
}

async function refreshModelStatus() {
  try {
    const ms = await call('model-status');
    state.model = {
      state: ms.state || (ms.ready ? 'ready' : 'cold'),
      backend: ms.backend || settings.backend,
      error: ms.error || '',
      stage: ms.stage || '',
      loaded: ms.loaded || 0,
      total: ms.total || 0,
      pct: ms.pct || 0,
      file: '',
    };
    state.modelReady = !!ms.ready;
    renderSemChip();
    renderBaseSem();
  } catch (e) { /* ignore */ }
}

function registerSw() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

function applyMeta(meta) {
  state.meta = meta;
  state.stats = meta.stats;
  state.results = [];
  state.basket = [];
  state.reader = null;
  state.lexicalFallback = false;
  state.lastQuery = '';
  renderStatusChip();
  renderFilters();
  renderHistoryAccFilters();
  renderSettings();
  renderHistory();
  renderSemChip();
  renderBaseSem();
  updateBasket();
  const q = $('#q');
  if (q) q.value = '';
  const hq = $('#historyQ');
  if (hq) hq.value = '';
  renderResults();
}

function renderStatusChip() {
  const chip = $('#statusChip');
  if (!chip) return;
  if (!state.meta) {
    chip.textContent = 'база не загружена';
    return;
  }
  const docs = state.meta.stats.docs.toLocaleString('ru-RU');
  const built = state.meta.built_at ? formatDay(state.meta.built_at) : '';
  chip.textContent = built ? `${docs} диалогов · ${built}` : `${docs} диалогов`;
}

function renderFilters() {
  const box = $('#filters');
  if (!box) return;
  if (!state.meta) { box.innerHTML = ''; return; }
  const counts = {};
  for (const d of state.meta.docs) counts[d.acc] = (counts[d.acc] || 0) + 1;
  const parts = [`<button type="button" class="chip${state.acc === 'all' ? ' active' : ''}" data-acc="all">Все</button>`];
  for (const acc of Object.keys(state.meta.accounts).sort()) {
    const on = state.acc === acc ? ' active' : '';
    parts.push(`<button type="button" class="chip${on}" data-acc="${acc}"><span class="dot-acc"></span>${acc} · ${counts[acc] || 0}</button>`);
  }
  box.innerHTML = parts.join('');
}

/* ---------- Навигация ---------- */

function showView(name, opts = {}) {
  if (!opts.initial && !['setup', 'agent'].includes(name) && !state.meta) {
    toast('Сначала откройте базу rag_bundle.enc');
    name = 'setup';
  }
  if (state.view !== 'setup' && name === 'setup') state.prevView = state.view;
  state.view = name;
  const map = { setup: '#viewSetup', search: '#viewSearch', history: '#viewHistory', agent: '#viewAgent', base: '#viewBase' };
  for (const [key, sel] of Object.entries(map)) {
    const el = $(sel);
    if (el) el.hidden = key !== name;
  }
  $$('#tabs button').forEach((b) => {
    const on = b.dataset.view === name || (name === 'setup' && b.dataset.view === 'search');
    b.classList.toggle('active', on);
    b.setAttribute('aria-current', on ? 'page' : 'false');
  });
  document.body.classList.toggle('no-base', !state.meta);
  const back = $('#setupBack');
  if (back) back.hidden = !(name === 'setup' && state.meta);
  if (name === 'search' && state.meta) {
    const q = $('#q');
    if (q && !opts.noFocus) q.focus();
  }
  if (name === 'history' && state.meta) renderHistory();
  if (name === 'base') renderSettings();
}

/* ---------- Прочее ---------- */

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function escapeReg(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function tsOf(doc) {
  const raw = doc.ct || doc.mt;
  const t = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(t) ? t : 0;
}

function formatDay(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  return new Date(t).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' });
}

function formatDayShort(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  return new Date(t).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
}

function accBadge(acc) {
  const cls = ['acc1', 'acc2', 'acc3', 'acc4'].includes(acc) ? acc : 'acc1';
  return `<span class="acc-badge ${cls}">${escapeHtml(acc)}</span>`;
}

function queryTokens(query) {
  return [...new Set((String(query).toLowerCase().match(/[\p{L}\p{N}_]+/gu) || []))].filter((t) => t.length > 1);
}

function highlightEscaped(escaped, query) {
  const tokens = queryTokens(query);
  if (!tokens.length) return escaped;
  const re = new RegExp(`(${tokens.map(escapeReg).join('|')})`, 'gi');
  return escaped.replace(re, '<mark>$1</mark>');
}

function highlight(text, query) {
  return highlightEscaped(escapeHtml(text), query);
}

function setSetupStatus(text, busy) {
  const el = $('#setupStatus');
  if (el) el.textContent = text || '';
  const bar = $('#progressBar');
  if (bar) {
    bar.style.width = busy ? '65%' : '0%';
    if (!busy) setTimeout(() => { if (bar) bar.style.width = '0%'; }, 300);
  }
}

let toastTimer = null;
function toast(text, ms = 2400) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

async function copyText(text) {
  const value = String(text ?? '');
  state.lastCopied = value;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch (e) { /* fallback ниже */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch (e) { return false; }
}

/* ---------- Иконки ---------- */

const SVG = {
  star: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8L12 16.9 6.8 19.6l1-5.8L3.6 9.7l5.8-.8L12 3.6z"/></svg>',
  starFill: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8L12 16.9 6.8 19.6l1-5.8L3.6 9.7l5.8-.8L12 3.6z"/></svg>',
  plus: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  copy: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8.5" y="8.5" width="11" height="11" rx="2.2"/><path d="M15.5 8.5V6.2A1.7 1.7 0 0 0 13.8 4.5H6.2A1.7 1.7 0 0 0 4.5 6.2v7.6a1.7 1.7 0 0 0 1.7 1.7h2.3"/></svg>',
  check: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  ext: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9"/><path d="M18 13v5.2a1.8 1.8 0 0 1-1.8 1.8H5.8A1.8 1.8 0 0 1 4 18.2V7.8A1.8 1.8 0 0 1 5.8 6H11"/></svg>',
  chat: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6.2A2.2 2.2 0 0 1 6.2 4h11.6A2.2 2.2 0 0 1 20 6.2v8.1a2.2 2.2 0 0 1-2.2 2.2H10l-4.2 3.2v-3.2H6.2A2.2 2.2 0 0 1 4 14.3V6.2z"/></svg>',
  arrow: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
  trash: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4.8h6V7M6.5 7l.9 12.2h9.2L17.5 7"/></svg>',
};

function plural(n, one, few, many) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

function setStarButton(btn, on, kind) {
  if (!btn) return;
  btn.classList.toggle('on', on);
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  if (kind === 'reader') {
    btn.classList.toggle('star-on', on);
    btn.innerHTML = `${on ? SVG.starFill : SVG.star}<span>${on ? 'В избранном' : 'В избранное'}</span>`;
  } else {
    btn.innerHTML = on ? SVG.starFill : SVG.star;
  }
}

/* ---------- Поиск ---------- */

let searchTimer = null;
function scheduleSearch(delay = 120) {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, delay);
}

async function runSearch() {
  const q = ($('#q') && $('#q').value || '').trim();
  state.lastQuery = q;
  if (!state.meta) return;
  if (!q) {
    state.results = [];
    state.lexicalFallback = false;
    state.lastDebug = null;
    state.pendingRerun = false;
    $('#searchTime').textContent = '';
    renderResults();
    renderSemNote();
    return;
  }
  if (state.mode === 'semantic') state.pendingRerun = false;
  if (state.mode === 'hybrid' && !modelReadyNow()) state.pendingRerun = true;
  const id = ++state.searchId;
  $('#searchTime').textContent = '';
  $('#resultInfo').textContent = state.mode === 'semantic' && !modelReadyNow() ? 'Прогреваю семантику…' : 'Ищу…';
  try {
    const res = await call('search', {
      query: q,
      mode: state.mode,
      acc: state.acc,
      backend: settings.backend,
    });
    if (id !== state.searchId) return;
    state.results = res.items || [];
    state.lastDebug = res.timings || null;
    state.lexicalFallback = !!res.lexicalFallback;
    state.semanticReady = !!res.semanticReady;
    if (res.usedModel) state.modelReady = true;
    state.picked.clear();
    $('#searchTime').textContent = `${Math.max(1, Math.round(res.ms || 0))} мс`;
    renderResults();
    renderSemNote();
  } catch (e) {
    if (id !== state.searchId) return;
    state.results = [];
    state.lexicalFallback = false;
    renderResults();
    $('#resultInfo').textContent = e.message;
    renderSemNote();
    toast(e.message, 4000);
  }
}

function visibleResults() {
  let items = state.results;
  if (state.favOnly && state.meta) {
    items = items.filter((r) => isFav(state.meta.docs[r.doc]));
  }
  return items;
}

function renderResults() {
  const box = $('#results');
  if (!box) return;
  const empty = $('#emptyState');
  const q = state.lastQuery;
  const items = state.meta ? visibleResults() : [];
  if (!items.length) {
    box.innerHTML = '';
    if (empty) {
      empty.hidden = false;
      const title = $('.empty-title', empty);
      const sub = $('.empty-sub', empty);
      if (title) title.textContent = !q ? 'Поиск по всем диалогам сразу' : (state.favOnly ? 'Среди избранных ничего не найдено' : 'Ничего не найдено');
      if (sub) sub.textContent = !q
        ? 'Гибрид сочетает точные слова и смысл. Лексика работает сразу, даже без интернета.'
        : (state.favOnly ? 'Снимите фильтр «Избранное» или добавьте результаты звёздочкой.' : 'Попробуйте другие слова или включите режим «Смысл».');
    }
    $('#resultInfo').textContent = q ? 'Ничего не найдено' : 'Введите запрос';
    return;
  }
  if (empty) empty.hidden = true;
  $('#resultInfo').textContent = `${items.length} ${plural(items.length, 'диалог', 'диалога', 'диалогов')}`;
  box.innerHTML = items.map((r) => {
    const d = state.meta.docs[r.doc];
    if (!d) return '';
    const stamp = d.ct || d.mt;
    const date = stamp ? formatDayShort(stamp) : '';
    const fav = isFav(d);
    const count = r.count > 1 ? `<span class="result-count">${r.count} фрагм.</span>` : '';
    return `<article class="result" data-doc="${r.doc}" data-best="${r.best ?? ''}" tabindex="0">
      <div class="result-top">
        ${accBadge(d.acc)}
        <span class="date">${escapeHtml(date)}</span>
        ${count}
        <span class="spacer"></span>
        <button class="icon-btn star${fav ? ' on' : ''}" type="button" data-star="${r.doc}" aria-pressed="${fav}" aria-label="${fav ? 'Убрать из избранного' : 'В избранное'}">${fav ? SVG.starFill : SVG.star}</button>
        <button class="icon-btn add" type="button" data-add="${r.doc}" data-best="${r.best ?? ''}" aria-label="В корзину контекста">${SVG.plus}</button>
      </div>
      <h3 class="result-title">${escapeHtml(d.title || 'Без названия')}</h3>
      <p class="snippet">${highlight(r.snippet || '', q)}</p>
      <div class="result-bottom">
        <a class="jump-btn" href="${studioLink(d)}" target="_blank" rel="noopener">Открыть в AI Studio ${SVG.ext}</a>
        <span class="read-hint">тап по карточке — читать</span>
      </div>
    </article>`;
  }).join('');
  updateBasket();
}

/* ---------- История ---------- */

function renderHistoryAccFilters() {
  const box = $('#historyAccFilters');
  if (!box) return;
  if (!state.meta) { box.innerHTML = ''; return; }
  const counts = {};
  for (const d of state.meta.docs) counts[d.acc] = (counts[d.acc] || 0) + 1;
  const h = state.history;
  const parts = [`<button type="button" class="chip${h.acc === 'all' ? ' active' : ''}" data-hacc="all">Все</button>`];
  for (const acc of Object.keys(state.meta.accounts).sort()) {
    const on = h.acc === acc ? ' active' : '';
    parts.push(`<button type="button" class="chip${on}" data-hacc="${acc}"><span class="dot-acc"></span>${acc} · ${counts[acc] || 0}</button>`);
  }
  box.innerHTML = parts.join('');
  $$('#historyPeriods [data-period]').forEach((b) => {
    b.classList.toggle('active', b.dataset.period === h.period);
  });
  const favBtn = $('#historyFavFilter');
  if (favBtn) {
    favBtn.classList.toggle('active', h.favOnly);
    favBtn.setAttribute('aria-pressed', h.favOnly ? 'true' : 'false');
  }
}

function filteredHistory() {
  if (!state.meta) return [];
  const h = state.history;
  const now = Date.now();
  const needle = h.q.trim().toLowerCase();
  const rows = [];
  const docs = state.meta.docs;
  for (let i = 0; i < docs.length; i++) {
    const d = docs[i];
    if (h.acc !== 'all' && d.acc !== h.acc) continue;
    if (h.favOnly && !isFav(d)) continue;
    if (needle && !String(d.title || '').toLowerCase().includes(needle)) continue;
    const ts = tsOf(d);
    if (h.period !== 'all') {
      const days = Number(h.period);
      if (!ts || ts < now - days * 86400000) continue;
    }
    rows.push({ d, i, ts });
  }
  rows.sort((a, b) => (b.ts - a.ts) || String(a.d.title || '').localeCompare(String(b.d.title || ''), 'ru'));
  return rows;
}

function dayKey(ts) {
  const dt = new Date(ts);
  return `${dt.getFullYear()}-${dt.getMonth()}-${dt.getDate()}`;
}

function dayLabel(ts) {
  const dt = new Date(ts);
  const now = new Date();
  const start = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((start(now) - start(dt)) / 86400000);
  if (diff === 0) return 'Сегодня';
  if (diff === 1) return 'Вчера';
  return dt.toLocaleDateString('ru-RU', {
    day: 'numeric', month: 'long', year: dt.getFullYear() !== now.getFullYear() ? 'numeric' : undefined,
  });
}

function renderHistory() {
  const box = $('#historyList');
  if (!box) return;
  if (!state.meta) {
    box.innerHTML = '';
    $('#historyCount').textContent = '';
    $('#historyMore').hidden = true;
    return;
  }
  const rows = filteredHistory();
  const h = state.history;
  $('#historyCount').textContent = `${rows.length} ${plural(rows.length, 'диалог', 'диалога', 'диалогов')}`;
  const limit = Math.min(h.limit, rows.length);
  const slice = rows.slice(0, limit);
  let html = '';
  let lastGroup = '';
  for (const { d, i, ts } of slice) {
    const g = ts ? dayKey(ts) : 'nodate';
    if (g !== lastGroup) {
      lastGroup = g;
      html += `<div class="history-group-title">${escapeHtml(ts ? dayLabel(ts) : 'Без даты')}</div>`;
    }
    const fav = isFav(d);
    html += `<div class="history-row" data-doc="${i}" tabindex="0">
      <div class="history-main">
        <div class="history-meta">${accBadge(d.acc)}<span class="date">${escapeHtml(formatDayShort(d.ct || d.mt) || '—')}</span></div>
        <div class="history-title">${escapeHtml(d.title || 'Без названия')}</div>
      </div>
      <button class="icon-btn star${fav ? ' on' : ''}" type="button" data-star="${i}" aria-pressed="${fav}" aria-label="${fav ? 'Убрать из избранного' : 'В избранное'}">${fav ? SVG.starFill : SVG.star}</button>
      <button class="icon-btn add" type="button" data-add="${i}" aria-label="В корзину контекста">${SVG.plus}</button>
    </div>`;
  }
  box.innerHTML = html;
  const more = $('#historyMore');
  more.hidden = rows.length <= limit;
  more.textContent = `Показать ещё (${Math.max(0, rows.length - limit)})`;
}

/* ---------- Шторки (Bottom Sheet) ---------- */

function openSheet(id) {
  for (const sid of SHEET_IDS) {
    const el = document.getElementById(sid);
    if (el) el.hidden = sid !== id;
  }
  const bd = $('#sheetBackdrop');
  if (bd) bd.hidden = false;
  document.body.classList.add('sheet-open');
}

function closeSheets() {
  for (const sid of SHEET_IDS) {
    const el = document.getElementById(sid);
    if (el) el.hidden = true;
  }
  const bd = $('#sheetBackdrop');
  if (bd) bd.hidden = true;
  document.body.classList.remove('sheet-open');
  state.reader = null;
  if (state.apiAbort) { state.apiAbort.abort(); state.apiAbort = null; }
}

/* ---------- Ридер ---------- */

function parseTurns(text) {
  const src = String(text || '');
  const blocks = [];
  const re = /\n{2,}/g;
  let last = 0;
  let m;
  while ((m = re.exec(src))) {
    blocks.push({ text: src.slice(last, m.index), start: last });
    last = re.lastIndex;
  }
  blocks.push({ text: src.slice(last), start: last });
  const turns = [];
  for (const b of blocks) {
    const raw = b.text;
    if (!raw.trim()) continue;
    const mm = /^([UM]):\s?/.exec(raw);
    if (mm) {
      turns.push({
        role: mm[1] === 'U' ? 'user' : 'model',
        text: raw.slice(mm[0].length),
        start: b.start,
        end: b.start + raw.length,
      });
    } else if (turns.length) {
      const t = turns[turns.length - 1];
      t.text += '\n\n' + raw.trim();
      t.end = b.start + raw.length;
    } else {
      turns.push({ role: 'model', text: raw.trim(), start: b.start, end: b.start + raw.length });
    }
  }
  return turns;
}

function renderMarkdown(text, query) {
  const blocks = [];
  let src = String(text ?? '').replace(/```([\w+-]*)\n?([\s\S]*?)```/g, (m, lang, code) => {
    blocks.push(`<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`);
    return `\u0000${blocks.length - 1}\u0000`;
  });
  const parts = src.split(/(\u0000\d+\u0000)/);
  src = parts.map((part) => {
    if (/^\u0000\d+\u0000$/.test(part)) return part;
    let s = escapeHtml(part);
    if (query) s = highlightEscaped(s, query);
    return s;
  }).join('');
  src = src.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  src = src.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  src = src.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  src = src.replace(/\n{2,}/g, '</p><p>');
  src = src.replace(/\n/g, '<br>');
  src = `<p>${src}</p>`;
  src = src.replace(/\u0000(\d+)\u0000/g, (m, i) => blocks[Number(i)]);
  return src;
}

function renderTurn(t, k) {
  const cls = t.role === 'user' ? 'turn turn-user' : 'turn turn-model';
  const label = t.role === 'user' ? 'Вы · U' : 'Модель · M';
  return `<div class="${cls}" data-turn="${k}">
    <div class="turn-head">
      <span class="turn-role">${label}</span>
      <span class="spacer"></span>
      <button class="mini-icon copy-turn" type="button" data-copy-turn="${k}" title="Копировать реплику" aria-label="Копировать реплику">${SVG.copy}</button>
      <button class="mini-icon add-turn" type="button" data-add-turn="${k}" title="Добавить реплику в корзину" aria-label="Реплику в корзину">${SVG.plus}</button>
    </div>
    <div class="turn-body">${renderMarkdown(t.text, state.lastQuery)}</div>
  </div>`;
}

function updateReaderStar() {
  const r = state.reader;
  if (!r) return;
  setStarButton($('#readerStar'), isFav(r.doc), 'reader');
}

async function openReader(docIndex, best) {
  if (!state.meta) return;
  const d = state.meta.docs[docIndex];
  if (!d) return;
  const accEl = $('#readerAcc');
  if (accEl) {
    accEl.textContent = d.acc;
    accEl.className = `acc-badge ${['acc1', 'acc2', 'acc3', 'acc4'].includes(d.acc) ? d.acc : 'acc1'}`;
  }
  $('#readerDate').textContent = formatDay(d.ct || d.mt) || '—';
  $('#readerTitle').textContent = d.title || 'Без названия';
  $('#onlyMine').checked = false;
  $('#readerOpen').href = studioLink(d);
  const docText = $('#docText');
  docText.classList.remove('only-mine');
  docText.innerHTML = '<div class="doc-placeholder">Загрузка диалога…</div>';
  state.reader = {
    docIndex, doc: d,
    best: best != null && Number.isFinite(Number(best)) ? Number(best) : null,
    text: '', ranges: [], turns: [], bestTurn: -1,
  };
  updateReaderStar();
  openSheet('readerSheet');
  try {
    const res = await call('doc', { doc: docIndex });
    if (!state.reader || state.reader.docIndex !== docIndex) return;
    state.reader.text = res.text || '';
    state.reader.ranges = res.ranges || [];
    renderReader();
  } catch (e) {
    if (state.reader) docText.textContent = e.message;
  }
}

function renderReader() {
  const r = state.reader;
  if (!r) return;
  const turns = parseTurns(r.text);
  r.turns = turns;
  let bestTurn = -1;
  if (r.best != null) {
    const rg = (r.ranges || []).find((x) => x.ci === r.best);
    if (rg) {
      bestTurn = turns.findIndex((t) => rg.start >= t.start && rg.start < t.end);
      if (bestTurn < 0 && turns.length) bestTurn = turns.length - 1;
    }
  }
  r.bestTurn = bestTurn;
  const wrap = $('#docText');
  wrap.innerHTML = turns.length
    ? turns.map((t, k) => renderTurn(t, k)).join('')
    : '<div class="doc-placeholder">Диалог пуст</div>';
  if (bestTurn >= 0) {
    const el = wrap.children[bestTurn];
    if (el) {
      const mk = el.querySelector('mark');
      if (mk) mk.classList.add('hit-primary');
    }
  }
  setTimeout(() => {
    if (!state.reader) return;
    if (r.best != null) readerScrollMatch();
    else readerScrollTop();
  }, 60);
}

function readerScrollTo(el) {
  const body = $('#readerBody');
  if (!body || !el) return;
  const top = el.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
  body.scrollTo({ top: Math.max(0, top - body.clientHeight * 0.26), behavior: 'smooth' });
}

function readerScrollTop() {
  const b = $('#readerBody');
  if (b) b.scrollTo({ top: 0, behavior: 'smooth' });
}

function readerScrollBottom() {
  const b = $('#readerBody');
  if (b) b.scrollTo({ top: b.scrollHeight, behavior: 'smooth' });
}

function readerScrollMatch() {
  const r = state.reader;
  if (!r) return;
  if (r.bestTurn >= 0 && r.turns.length) {
    const wrap = $('#docText');
    const el = wrap.children[r.bestTurn];
    if (el) {
      const mk = el.querySelector('mark');
      readerScrollTo(mk || el);
      return;
    }
  }
  readerScrollTop();
}

async function copyTurn(k) {
  const r = state.reader;
  const t = r && r.turns[k];
  if (!t) return;
  const ok = await copyText(t.text);
  toast(ok ? 'Реплика скопирована' : 'Не удалось скопировать');
}

function addTurnToBasket(k) {
  const r = state.reader;
  const t = r && r.turns[k];
  if (!t) return;
  addToBasket({
    kind: 'turn',
    doc: r.docIndex,
    turn: k,
    best: r.best,
    title: r.doc.title || '',
    acc: r.doc.acc,
    date: r.doc.ct || r.doc.mt,
    role: t.role,
    text: t.text.slice(0, 2400),
  });
}

/* ---------- Корзина контекста ---------- */

function hashStr(s) {
  let h = 5381;
  const str = String(s || '');
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

function basketKey(item) {
  return item.kind === 'turn'
    ? `t:${item.doc}:${item.turn}:${hashStr(item.text)}`
    : `d:${item.doc}:${item.best ?? ''}`;
}

function addToBasket(item) {
  if (!item) return false;
  const key = item.key || basketKey(item);
  item.key = key;
  if (state.basket.some((b) => b.key === key)) {
    toast('Уже в корзине');
    return false;
  }
  if (state.basket.length >= 3) {
    toast('В корзине до 3 фрагментов — соберите контекст или очистите её');
    return false;
  }
  state.basket.push(item);
  updateBasket();
  toast(`Добавлено в корзину: ${state.basket.length} из 3`);
  return true;
}

function updateBasket() {
  const bar = $('#ragbar');
  const n = state.basket.length;
  state.picked = new Set(state.basket.filter((b) => b.doc != null).map((b) => b.doc));
  if (bar) bar.hidden = n === 0;
  const count = $('#ragCount');
  if (count) count.textContent = String(n);
  if (state.meta) {
    state.basket.forEach((b) => { void b; });
    for (const el of $$('.result, .history-row')) {
      const idx = Number(el.dataset.doc);
      el.classList.toggle('selected', state.picked.has(idx));
    }
  }
}

function addResultToBasket(docIndex, best) {
  if (!state.meta) return;
  const d = state.meta.docs[docIndex];
  if (!d) return;
  const r = state.results.find((x) => x.doc === docIndex);
  const numericBest = best != null && best !== '' && Number.isFinite(Number(best)) ? Number(best) : null;
  addToBasket({
    kind: 'doc',
    doc: docIndex,
    best: numericBest != null ? numericBest : (r ? r.best : null),
    title: d.title || '',
    acc: d.acc,
    date: d.ct || d.mt,
    text: r ? (r.chunk || r.snippet || '') : '',
    snippet: r ? (r.snippet || '') : '',
  });
}

function compactExcerpt(text, max) {
  let s = String(text || '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (s.length > max) s = s.slice(0, max).replace(/\s+\S*$/, '') + '…';
  return s;
}

async function buildContextText() {
  if (!state.basket.length) return '';
  const docsCache = new Map();
  const parts = [];
  for (let i = 0; i < state.basket.length; i++) {
    const it = state.basket[i];
    let text = String(it.text || '');
    if (!text && it.doc != null) {
      if (!docsCache.has(it.doc)) {
        try {
          const res = await call('doc', { doc: it.doc });
          docsCache.set(it.doc, res);
        } catch (e) { docsCache.set(it.doc, null); }
      }
      const res = docsCache.get(it.doc);
      if (res) {
        if (it.best != null && res.ranges) {
          const rg = res.ranges.find((x) => x.ci === it.best);
          if (rg) {
            const from = Math.max(0, rg.start - 400);
            const to = Math.min(res.text.length, rg.end + 900);
            text = res.text.slice(from, to);
          }
        }
        if (!text) text = res.text;
      }
    }
    text = compactExcerpt(text, 2300);
    const date = it.date ? formatDayShort(it.date) : '';
    const turnNote = it.kind === 'turn'
      ? (it.role === 'user' ? ' · моя реплика' : ' · ответ модели')
      : '';
    parts.push(`[${i + 1}] ${it.acc}${date ? ' · ' + date : ''}${turnNote} · ${it.title || 'Без названия'}\n${text}`);
  }
  let body = parts.join('\n\n---\n\n');
  const max = 11000;
  if (body.length > max) body = body.slice(0, max).replace(/\s+\S*$/, '') + '\n…';
  return `<context_from_archive>\n${body}\n</context_from_archive>`;
}

function renderNewChatLinks() {
  const box = $('#newChatLinks');
  if (!box) return;
  const html = ['acc2', 'acc3', 'acc4'].map((acc) => {
    const info = state.meta && state.meta.accounts ? state.meta.accounts[acc] : null;
    const sub = info ? `u=${Number.isInteger(settings.u[acc]) ? settings.u[acc] : (info.u ?? 0)} · аккаунт из архива` : 'аккаунт AI Studio';
    const cls = ['acc1', 'acc2', 'acc3', 'acc4'].includes(acc) ? acc : 'acc1';
    return `<a class="newchat-btn" href="${newChatLink(acc)}" target="_blank" rel="noopener" data-newchat="${acc}">
      <span class="acc-badge ${cls}">${acc}</span>
      <span>Открыть новый чат<small>${escapeHtml(sub)}</small></span>
      <span class="newchat-arrow">${SVG.arrow}</span>
    </a>`;
  }).join('');
  box.innerHTML = html;
}

async function openContext() {
  if (!state.basket.length) { toast('Корзина пуста'); return; }
  const text = await buildContextText();
  state.lastContext = text;
  $('#contextPreview').textContent = text;
  renderNewChatLinks();
  openSheet('contextSheet');
  const ok = await copyText(text);
  toast(ok ? 'Контекст собран и скопирован в буфер' : 'Контекст собран — нажмите «Скопировать контекст»');
}

/* ---------- RAG по API ---------- */

function apiConfig() { return settings.api; }

function systemPrompt() {
  return 'Ты — ассистент по личному архиву диалогов пользователя. Отвечай только по предоставленным фрагментам, '
    + 'кратко и по делу, на русском языке. Если в фрагментах нет ответа — так и скажи. '
    + 'Ссылайся на фрагменты в формате [1], [2].';
}

async function openRag() {
  const context = state.lastContext || await buildContextText();
  state.lastContext = context;
  const ta = $('#ragContext');
  if (ta) ta.value = context;
  const ans = $('#ragAnswer');
  if (ans) ans.innerHTML = '';
  const src = $('#ragSources');
  if (src) src.innerHTML = '';
  const q = $('#ragQuestion');
  if (q) q.value = '';
  openSheet('ragSheet');
  setTimeout(() => { const el = $('#ragQuestion'); if (el) el.focus(); }, 60);
}

async function sendRag() {
  const cfg = apiConfig();
  if (!cfg.key) { toast('Сначала укажите API-ключ в настройках базы'); return; }
  const question = $('#ragQuestion').value.trim();
  if (!question) { $('#ragQuestion').focus(); return; }
  const context = $('#ragContext').value.trim();
  const answerBox = $('#ragAnswer');
  const btn = $('#ragSend');
  btn.disabled = true;
  answerBox.textContent = '';
  state.apiAbort = new AbortController();
  let acc = '';
  try {
    await streamChat(cfg, context, question, (delta) => {
      acc += delta;
      answerBox.innerHTML = renderMarkdown(acc);
      answerBox.scrollIntoView({ block: 'end', behavior: 'smooth' });
    }, state.apiAbort.signal);
    renderSources();
  } catch (e) {
    if (e.name !== 'AbortError') answerBox.innerHTML = `<span class="error-text">${escapeHtml(e.message)}</span>`;
  } finally {
    btn.disabled = false;
    state.apiAbort = null;
  }
}

function renderSources() {
  const box = $('#ragSources');
  if (!box) return;
  box.innerHTML = state.basket.map((it, i) => {
    const d = it.doc != null && state.meta ? state.meta.docs[it.doc] : null;
    const title = it.title || (d && d.title) || 'Без названия';
    if (!d) return `<span class="muted small">[${i + 1}] ${escapeHtml(title)} — ${escapeHtml(it.acc || '')}</span>`;
    return `<a href="${studioLink(d)}" target="_blank" rel="noopener">[${i + 1}] ${escapeHtml(title)} — ${escapeHtml(d.acc)}</a>`;
  }).join('');
}

async function streamChat(cfg, context, question, onDelta, signal) {
  const userText = `Фрагменты архива:\n\n${context}\n\nВопрос: ${question}`;
  if (cfg.preset === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:streamGenerateContent?alt=sse`;
    const res = await fetch(url, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt() }] },
        contents: [{ role: 'user', parts: [{ text: userText }] }],
      }),
    });
    if (!res.ok) throw new Error(await httpError(res));
    await readSse(res, (obj) => {
      const parts = obj?.candidates?.[0]?.content?.parts || [];
      for (const p of parts) if (p.text) onDelta(p.text);
    });
    return;
  }

  const base = (cfg.base || '').replace(/\/+$/, '');
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.key}`,
      'HTTP-Referer': location.origin,
      'X-Title': 'AI Studio RAG',
    },
    body: JSON.stringify({
      model: cfg.model,
      stream: true,
      messages: [
        { role: 'system', content: systemPrompt() },
        { role: 'user', content: userText },
      ],
    }),
  });
  if (!res.ok) throw new Error(await httpError(res));
  await readSse(res, (obj) => {
    const delta = obj?.choices?.[0]?.delta?.content;
    if (delta) onDelta(delta);
  });
}

async function readSse(res, onData) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const parts = buf.split('\n\n');
    buf = parts.pop() || '';
    for (const part of parts) {
      for (const line of part.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        try { onData(JSON.parse(data)); } catch (e) { /* ignore */ }
      }
    }
  }
}

async function httpError(res) {
  let detail = '';
  try { detail = (await res.text()).slice(0, 300); } catch (e) { /* ignore */ }
  return `HTTP ${res.status}: ${detail || res.statusText}`;
}

/* ---------- Настройки ---------- */

function persistApi() {
  const raw = JSON.stringify(settings.api);
  if (localStorage.getItem(LS.apiRemember) === '1') {
    localStorage.setItem(LS.api, raw);
    sessionStorage.removeItem(LS.api);
  } else {
    sessionStorage.setItem(LS.api, raw);
    localStorage.removeItem(LS.api);
  }
}

function saveSettings() {
  try {
    localStorage.setItem(LS.u, JSON.stringify(settings.u));
    localStorage.setItem(LS.backend, settings.backend);
  } catch (e) { /* ignore */ }
  persistApi();
}

function renderSettings() {
  const statsBox = $('#dbStats');
  if (!statsBox) return;
  if (!state.meta) {
    statsBox.innerHTML = '';
    $('#uOverrides').innerHTML = '<p class="hint">База не загружена.</p>';
    const statePill = $('#baseState');
    if (statePill) statePill.textContent = 'пусто';
    renderBackendSeg();
    renderBaseSem();
    return;
  }
  const basePill = $('#baseState');
  if (basePill) basePill.textContent = 'загружена';

  const st = state.meta.stats;
  const size = (st.chars / 1024 / 1024).toFixed(1);
  const accs = Object.entries(state.meta.accounts || {});
  statsBox.innerHTML = `
    <div class="kv"><span>Диалогов</span><b>${st.docs.toLocaleString('ru-RU')}</b></div>
    <div class="kv"><span>Фрагментов</span><b>${st.chunks.toLocaleString('ru-RU')}</b></div>
    <div class="kv"><span>Текста</span><b>${size} MB</b></div>
    <div class="kv"><span>Собрано</span><b>${escapeHtml(state.meta.built_at ? formatDay(state.meta.built_at) : '—')}</b></div>
    <div class="kv"><span>Модель</span><b>${escapeHtml(state.meta.model || 'e5-small')}</b></div>
  `;

  $('#uOverrides').innerHTML = accs.map(([acc, info]) => {
    const value = Number.isInteger(settings.u[acc]) ? settings.u[acc] : (info.u ?? 0);
    return `<div class="acc-row">
      <div class="name">${escapeHtml(acc)}<small>в архиве u=${info.u ?? '—'}</small></div>
      <input type="number" min="0" max="9" step="1" inputmode="numeric" data-u="${acc}" value="${value}" aria-label="u-индекс для ${acc}">
    </div>`;
  }).join('');

  const preset = settings.api.preset || 'gemini';
  $('#apiPreset').value = preset;
  $('#apiBase').value = settings.api.base || '';
  $('#apiModel').value = settings.api.model || '';
  $('#apiKey').value = settings.api.key || '';
  $('#apiRemember').checked = localStorage.getItem(LS.apiRemember) === '1';
  $('#baseUrlField').hidden = preset === 'gemini';

  renderBackendSeg();
  renderBaseSem();
}

async function testApi() {
  const cfg = {
    ...settings.api,
    base: $('#apiBase').value.trim(),
    model: $('#apiModel').value.trim(),
    key: $('#apiKey').value.trim(),
    preset: $('#apiPreset').value,
  };
  if (!cfg.key) { toast('Укажите API-ключ'); return; }
  toast('Проверяю…');
  try {
    if (cfg.preset === 'gemini') {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.key },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: 1 } }),
      });
      if (!res.ok) throw new Error(await httpError(res));
    } else {
      const base = cfg.base.replace(/\/+$/, '');
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.key}` },
        body: JSON.stringify({ model: cfg.model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }),
      });
      if (!res.ok) throw new Error(await httpError(res));
    }
    toast('Ключ работает');
  } catch (e) {
    toast(e.message, 5000);
  }
}

/* ---------- Загрузка бандла ---------- */

let selectedFile = null;

function setFile(file) {
  selectedFile = file;
  $('#fileName').textContent = `${file.name} · ${(file.size / 1024 / 1024).toFixed(1)} MB`;
  setSetupStatus('Файл выбран, введите пароль', false);
}

async function unlockBundle() {
  const password = $('#password').value;
  if (!selectedFile) { setSetupStatus('Сначала выберите файл rag_bundle.enc', false); return; }
  if (!password) { setSetupStatus('Введите пароль', false); return; }
  const btn = $('#unlockBtn');
  btn.disabled = true;
  setSetupStatus('Читаю файл…', true);
  try {
    const buffer = await selectedFile.arrayBuffer();
    setSetupStatus('Расшифровка…', true);
    await call('unlock', { buffer, password }, [buffer]);
    selectedFile = null;
    $('#password').value = '';
    $('#fileName').textContent = '';
    setSetupStatus('', false);
  } catch (e) {
    setSetupStatus(e.message, false);
  } finally {
    btn.disabled = false;
  }
}

/* ---------- События ---------- */

function wireUi() {
  $('#tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-view]');
    if (!b) return;
    showView(b.dataset.view);
  });

  $('#statusChip').addEventListener('click', () => showView('base'));
  $('#themeToggle').addEventListener('click', () => {
    applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
  });

  $('#semChip').addEventListener('click', () => {
    const m = state.model;
    if (m.state === 'ready') {
      toast(`Семантика готова (${(m.backend || 'wasm').toUpperCase()})`, 2600);
    } else if (m.state === 'loading') {
      toast(`Загрузка модели: ${m.pct || 0}%${m.file ? ' · ' + m.file : ''}`, 2600);
    } else {
      if (m.state === 'error') toast(`Ошибка загрузки: ${m.error || 'CDN'} — пробую снова`, 3200);
      state.pendingRerun = !!state.lastQuery && state.mode !== 'lexical';
      warmModel();
    }
  });

  $('#semNoteBtn').addEventListener('click', () => {
    state.pendingRerun = !!state.lastQuery && state.mode !== 'lexical';
    warmModel();
  });

  // Поиск
  const q = $('#q');
  q.addEventListener('input', () => {
    const has = q.value.length > 0;
    $('#clearQ').classList.toggle('visible', has);
    scheduleSearch(120);
  });
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); clearTimeout(searchTimer); runSearch(); }
  });
  $('#clearQ').addEventListener('click', () => {
    q.value = '';
    $('#clearQ').classList.remove('visible');
    clearTimeout(searchTimer);
    runSearch();
    q.focus();
  });

  $('#modes').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mode]');
    if (!btn) return;
    state.mode = btn.dataset.mode;
    state.lexicalFallback = false;
    if (state.mode === 'lexical') state.pendingRerun = false;
    $$('#modes button').forEach((b) => b.classList.toggle('active', b === btn));
    if (q.value.trim()) runSearch();
    else renderSemNote();
  });

  $('#filters').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-acc]');
    if (!btn) return;
    state.acc = btn.dataset.acc;
    renderFilters();
    if (q.value.trim()) runSearch();
  });

  $('#favFilter').addEventListener('click', () => {
    state.favOnly = !state.favOnly;
    const b = $('#favFilter');
    b.classList.toggle('active', state.favOnly);
    b.setAttribute('aria-pressed', state.favOnly ? 'true' : 'false');
    renderResults();
  });

  $('#results').addEventListener('click', (e) => {
    const star = e.target.closest('[data-star]');
    if (star) {
      e.stopPropagation();
      const i = Number(star.dataset.star);
      toggleFav(state.meta.docs[i], i);
      return;
    }
    const add = e.target.closest('[data-add]');
    if (add) {
      e.stopPropagation();
      addResultToBasket(Number(add.dataset.add), add.dataset.best);
      return;
    }
    if (e.target.closest('a.jump-btn')) return;
    const card = e.target.closest('.result');
    if (card) openReader(Number(card.dataset.doc), card.dataset.best !== '' ? Number(card.dataset.best) : null);
  });
  $('#results').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target.closest('button, a')) return;
    const card = e.target.closest('.result');
    if (!card) return;
    e.preventDefault();
    openReader(Number(card.dataset.doc), card.dataset.best !== '' ? Number(card.dataset.best) : null);
  });

  // История
  $('#historyQ').addEventListener('input', (e) => {
    state.history.q = e.target.value;
    state.history.limit = 60;
    renderHistory();
  });
  $('#historyAccFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-hacc]');
    if (!btn) return;
    state.history.acc = btn.dataset.hacc;
    state.history.limit = 60;
    renderHistoryAccFilters();
    renderHistory();
  });
  $('#historyPeriods').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-period]');
    if (!btn) return;
    state.history.period = btn.dataset.period;
    state.history.limit = 60;
    renderHistoryAccFilters();
    renderHistory();
  });
  $('#historyFavFilter').addEventListener('click', () => {
    state.history.favOnly = !state.history.favOnly;
    state.history.limit = 60;
    renderHistoryAccFilters();
    renderHistory();
  });
  $('#historyMore').addEventListener('click', () => {
    state.history.limit += 60;
    renderHistory();
  });
  $('#historyList').addEventListener('click', (e) => {
    const star = e.target.closest('[data-star]');
    if (star) {
      e.stopPropagation();
      const i = Number(star.dataset.star);
      toggleFav(state.meta.docs[i], i);
      return;
    }
    const add = e.target.closest('[data-add]');
    if (add) {
      e.stopPropagation();
      addResultToBasket(Number(add.dataset.add), null);
      return;
    }
    const row = e.target.closest('.history-row');
    if (row) openReader(Number(row.dataset.doc), null);
  });
  $('#historyList').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target.closest('button, a')) return;
    const row = e.target.closest('.history-row');
    if (!row) return;
    e.preventDefault();
    openReader(Number(row.dataset.doc), null);
  });

  $('#agentToSearch').addEventListener('click', () => showView('search'));

  // Корзина
  $('#pickTop').addEventListener('click', () => {
    const items = state.meta ? visibleResults().slice(0, 3) : [];
    if (!items.length) { toast('Сначала выполните поиск'); return; }
    state.basket = items.map((r) => {
      const d = state.meta.docs[r.doc];
      return {
        kind: 'doc', doc: r.doc, best: r.best,
        title: d.title || '', acc: d.acc, date: d.ct || d.mt,
        text: r.chunk || r.snippet || '', snippet: r.snippet || '',
        key: `d:${r.doc}:${r.best ?? ''}`,
      };
    });
    updateBasket();
    toast(`В корзине: ${state.basket.length} из 3`);
  });
  $('#askBtn').addEventListener('click', openContext);

  $('#sheetBackdrop').addEventListener('click', closeSheets);
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-close-sheet]')) closeSheets();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#sheetBackdrop').hidden) closeSheets();
  });

  // Ридер
  $('#onlyMine').addEventListener('change', (e) => {
    $('#docText').classList.toggle('only-mine', e.target.checked);
  });
  $('#readerTop').addEventListener('click', readerScrollTop);
  $('#readerBottom').addEventListener('click', readerScrollBottom);
  $('#readerMatch').addEventListener('click', readerScrollMatch);
  $('#readerStar').addEventListener('click', () => {
    const r = state.reader;
    if (r) toggleFav(r.doc, r.docIndex);
  });
  $('#readerCopy').addEventListener('click', async () => {
    const r = state.reader;
    if (!r) return;
    const ok = await copyText(r.text);
    toast(ok ? 'Диалог скопирован' : 'Не удалось скопировать');
  });
  $('#readerAdd').addEventListener('click', () => {
    const r = state.reader;
    if (!r) return;
    let text = '';
    if (r.best != null) {
      const rg = (r.ranges || []).find((x) => x.ci === r.best);
      if (rg) text = r.text.slice(Math.max(0, rg.start - 400), Math.min(r.text.length, rg.end + 900));
    }
    if (!text) text = r.text.slice(0, 2300);
    addToBasket({
      kind: 'doc', doc: r.docIndex, best: r.best,
      title: r.doc.title || '', acc: r.doc.acc, date: r.doc.ct || r.doc.mt,
      text, snippet: '',
    });
  });
  $('#readerBody').addEventListener('click', (e) => {
    const cp = e.target.closest('[data-copy-turn]');
    if (cp) { copyTurn(Number(cp.dataset.copyTurn)); return; }
    const add = e.target.closest('[data-add-turn]');
    if (add) { addTurnToBasket(Number(add.dataset.addTurn)); return; }
  });

  // Шторка контекста
  $('#copyContext').addEventListener('click', async () => {
    const text = $('#contextPreview').textContent || state.lastContext;
    const ok = await copyText(text);
    toast(ok ? 'Контекст скопирован в буфер' : 'Не удалось скопировать');
  });
  $('#openRag').addEventListener('click', openRag);
  $('#clearBasket').addEventListener('click', () => {
    state.basket = [];
    state.lastContext = '';
    updateBasket();
    closeSheets();
    toast('Корзина очищена');
  });

  // RAG по API
  $('#ragSend').addEventListener('click', sendRag);
  $('#ragQuestion').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); sendRag(); }
  });

  // Настройки базы
  $('#backendSeg').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-backend]');
    if (!btn || btn.dataset.backend === settings.backend) return;
    settings.backend = btn.dataset.backend;
    saveSettings();
    renderBackendSeg();
    worker.postMessage({ type: 'reset-webgpu' });
    state.model = { state: 'cold', backend: settings.backend, error: '', stage: '', loaded: 0, total: 0, pct: 0, file: '' };
    state.modelReady = false;
    state.modelStatus = 'не загружена';
    renderSemChip();
    renderBaseSem();
    if (settings.backend === 'webgpu') {
      toast('WebGPU — экспериментально. При недоступности будет откат на WASM.', 3600);
    }
  });

  $('#warmModel').addEventListener('click', () => {
    state.pendingRerun = !!state.lastQuery && state.mode !== 'lexical';
    warmModel();
  });
  $('#unloadModel').addEventListener('click', async () => {
    try {
      await call('unload');
      state.modelReady = false;
      state.model.state = 'cold';
      state.modelStatus = 'не загружена';
      renderSemChip();
      renderBaseSem();
      toast('Модель выгружена, память освобождена');
    } catch (e) { toast(e.message, 4000); }
  });

  $('#apiPreset').addEventListener('change', (e) => {
    settings.api.preset = e.target.value;
    $('#baseUrlField').hidden = e.target.value === 'gemini';
    if (e.target.value === 'gemini' && !String(settings.api.model || '').startsWith('gemini')) {
      settings.api.model = 'gemini-2.5-flash';
      $('#apiModel').value = settings.api.model;
    }
  });
  $('#saveApi').addEventListener('click', () => {
    settings.api.base = $('#apiBase').value.trim();
    settings.api.model = $('#apiModel').value.trim();
    settings.api.key = $('#apiKey').value.trim();
    settings.api.preset = $('#apiPreset').value;
    saveSettings();
    toast('Настройки API сохранены');
  });
  $('#testApi').addEventListener('click', testApi);
  $('#apiRemember').addEventListener('change', (e) => {
    localStorage.setItem(LS.apiRemember, e.target.checked ? '1' : '0');
    persistApi();
    toast(e.target.checked ? 'Ключ будет храниться на устройстве' : 'Ключ хранится только до закрытия');
  });
  $('#forgetApi').addEventListener('click', () => {
    settings.api.key = '';
    $('#apiKey').value = '';
    localStorage.removeItem(LS.api);
    sessionStorage.removeItem(LS.api);
    saveSettings();
    toast('API-ключ удалён с устройства');
  });

  $('#uOverrides').addEventListener('change', (e) => {
    const input = e.target.closest('input[data-u]');
    if (!input) return;
    const value = Number(input.value);
    if (!Number.isInteger(value) || value < 0 || value > 9) { input.value = '0'; return; }
    settings.u[input.dataset.u] = value;
    saveSettings();
    if (state.reader) $('#readerOpen').href = studioLink(state.reader.doc);
    toast(`${input.dataset.u} → /u/${value}/`);
  });

  $('#reloadBtn').addEventListener('click', () => {
    selectedFile = null;
    $('#fileName').textContent = '';
    $('#fileInput').value = '';
    showView('setup');
    setSetupStatus('Выберите новый rag_bundle.enc', false);
  });
  $('#setupBack').addEventListener('click', () => showView(state.prevView || 'search'));

  $('#clearBtn').addEventListener('click', () => {
    if (!confirm('Удалить базу и настройки на этом устройстве?')) return;
    call('clear').catch((e) => toast(e.message, 4000));
  });

  // Онбординг
  const drop = $('#drop');
  drop.addEventListener('click', () => $('#fileInput').click());
  drop.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#fileInput').click(); }
  });
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('hover'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('hover'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('hover');
    const file = e.dataTransfer.files[0];
    if (file) setFile(file);
  });
  $('#fileInput').addEventListener('change', (e) => {
    if (e.target.files[0]) setFile(e.target.files[0]);
  });
  $('#unlockBtn').addEventListener('click', unlockBundle);
  $('#password').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); unlockBundle(); }
  });
}

boot();

// Отладочный доступ (не содержит секретов, только состояние базы)
window.__airag = {
  state,
  settings,
  studioLink,
  uIndexFor,
  newChatLink,
  showView,
  openReader,
  openContext,
  contextText: buildContextText,
  toggleFav,
  addToBasket,
  favorites: {
    has: (d) => isFav(d),
    toggle: (d, i) => toggleFav(d, i),
    list: () => state.favorites.slice(),
    keyFor: favKeyFor,
  },
};


