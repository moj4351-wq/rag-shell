/* UI-слой PWA (Этап 3): поиск, История, Избранное, офлайн-ридер, корзина контекста, настройки, агент. */
import {
  AgentRunner, LLMCancelled, buildTrace, exportAgentMarkdown, emptyUsage,
  loadAgentContract, getAgentContract, DEFAULT_GEMINI_BASE, LITE_MODEL, DEEP_MODEL,
} from './agent.js';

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
  agent: 'airag.agent.cfg',
  agentKey: 'airag.agent.key',
  syncUrl: 'airag.sync.url',
  syncOnOpen: 'airag.sync.onopen',
  syncSeen: 'airag.sync.seen',
};
const SHEET_IDS = ['readerSheet', 'contextSheet', 'ragSheet', 'agentSettingsSheet'];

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

function agentDefaultSettings() {
  return {
    provider: 'gemini',
    base: '',
    liteModel: LITE_MODEL,
    deepModel: DEEP_MODEL,
    thinkingLevel: 'medium',
    decision: true,
    autoFallback: true,
    strategy: 'handoff',
    preset: 'standard',
    remember: false,
    apiKey: '',
  };
}

function loadAgentSettings() {
  const defs = agentDefaultSettings();
  const saved = loadJson(LS.agent, {});
  const cfg = { ...defs, ...(saved && typeof saved === 'object' ? saved : {}) };
  if (!['gemini', 'openai'].includes(cfg.provider)) cfg.provider = 'gemini';
  if (!['minimal', 'low', 'medium', 'high', 'xhigh'].includes(cfg.thinkingLevel)) cfg.thinkingLevel = 'medium';
  if (!['handoff', 'full'].includes(cfg.strategy)) cfg.strategy = 'handoff';
  if (!['short', 'standard', 'extended'].includes(cfg.preset)) cfg.preset = 'standard';
  cfg.decision = cfg.decision !== false;
  cfg.autoFallback = cfg.autoFallback !== false;
  cfg.remember = !!cfg.remember;
  cfg.apiKey = (cfg.remember
    ? localStorage.getItem(LS.agentKey)
    : sessionStorage.getItem(LS.agentKey)) || '';
  return cfg;
}

const settings = {
  u: loadJson(LS.u, {}),
  backend: localStorage.getItem(LS.backend) || 'wasm',
  api: loadApi(),
  agent: loadAgentSettings(),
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
  compareFrom: null,
  updatingBase: false,
  sync: {
    url: loadSyncUrl(),
    checkOnOpen: loadSyncOnOpen(),
    seen: loadSyncSeen(),
    status: '',
    busy: false,
    update: null,
    fallback: '',
    fallbackUrl: '',
    error: '',
  },
  agent: {
    turns: [],
    history: [],
    running: false,
    mode: 'auto',
    sessionId: 'pwa-' + Date.now().toString(36),
    sessionReady: false,
    runId: 0,
    ctrl: null,
    runner: null,
    stopRequested: false,
    route: '',
    model: '',
    decisions: [],
    status: '',
    lastFailed: null,
    turnSeq: 0,
    contractFailed: false,
  },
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
        if (msg.type === 'unlocked') {
          const cmp = applyMeta(msg.meta);
          if (state.updatingBase) {
            state.updatingBase = false;
            toast('База обновлена без перезагрузки');
            if (state.view !== 'base') showView('base');
          } else {
            toast(cmp || 'База открыта', cmp ? 6000 : 2400);
            showView('search');
          }
        } else if (msg.type === 'loaded') {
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
  agentRenderBadges();
  await refreshModelStatus();
  try {
    const status = await call('status');
    if (status.exists) {
      await call('load');
      if (state.sync.checkOnOpen && state.sync.url) {
        setTimeout(() => { void syncCheckUpdate({ silent: true }); }, 900);
      }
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
  const oldSummary = state.compareFrom || '';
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
  agentResetConversation();
  if (oldSummary) {
    state.compareFrom = null;
    return `Сейчас: ${oldSummary} → Новый файл: ${baseSummary(meta)}`;
  }
  return '';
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
  if (name === 'agent') agentOnShow();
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

function renderTurn(t, k, query = '') {
  const cls = t.role === 'user' ? 'turn turn-user' : 'turn turn-model';
  const label = t.role === 'user' ? 'Вы · U' : 'Модель · M';
  return `<div class="${cls}" data-turn="${k}">
    <div class="turn-head">
      <span class="turn-role">${label}</span>
      <span class="spacer"></span>
      <button class="mini-icon copy-turn" type="button" data-copy-turn="${k}" title="Копировать реплику" aria-label="Копировать реплику">${SVG.copy}</button>
      <button class="mini-icon add-turn" type="button" data-add-turn="${k}" title="Добавить реплику в корзину" aria-label="Реплику в корзину">${SVG.plus}</button>
    </div>
    <div class="turn-body">${renderMarkdown(t.text, query)}</div>
  </div>`;
}

function updateReaderStar() {
  const r = state.reader;
  if (!r) return;
  setStarButton($('#readerStar'), isFav(r.doc), 'reader');
}

async function openReader(docIndex, best, query = null) {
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
    query: query != null ? String(query) : (state.lastQuery || ''),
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
    ? turns.map((t, k) => renderTurn(t, k, r.query)).join('')
    : '<div class="doc-placeholder">Диалог пуст</div>';
  if (bestTurn >= 0) {
    const el = wrap.children[bestTurn];
    if (el) {
      el.classList.add('hit-turn');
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
    renderSyncPanel();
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
    <div class="kv"><span>Версия</span><b>v${escapeHtml(String(state.meta.version ?? 1))} · chunk_ver ${escapeHtml(String(state.meta.chunk_ver ?? 2))} · ${escapeHtml(String(state.meta.dims ?? 384))} dims</b></div>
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
  renderSyncPanel();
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

/* ---------- Агент (Этап 3) ---------- */

const AGENT_PRESETS = {
  short: { max_steps: 4, max_searches: 6, max_reads: 10, label: 'Короткий' },
  standard: { max_steps: 8, max_searches: 12, max_reads: 20, label: 'Стандартный' },
  extended: { max_steps: 16, max_searches: 24, max_reads: 40, label: 'Расширенный' },
};

const AGENT_PHASE_TITLES = {
  search: 'Поиск',
  read: 'Чтение',
  answer: 'Формирование ответа',
  forced_synthesis: 'Формирование ответа',
  instant: 'Поиск',
};

function agentNewSessionId() {
  return 'pwa-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
}

function persistAgentSettings() {
  const cfg = { ...settings.agent };
  const key = String(cfg.apiKey || '');
  delete cfg.apiKey;
  try {
    localStorage.setItem(LS.agent, JSON.stringify(cfg));
    if (!key) {
      localStorage.removeItem(LS.agentKey);
      sessionStorage.removeItem(LS.agentKey);
    } else if (cfg.remember) {
      localStorage.setItem(LS.agentKey, key);
      sessionStorage.removeItem(LS.agentKey);
    } else {
      sessionStorage.setItem(LS.agentKey, key);
      localStorage.removeItem(LS.agentKey);
    }
  } catch (e) { /* ignore */ }
}

function agentFormatMs(ms) {
  const n = Number(ms) || 0;
  return n < 1000 ? `${Math.round(n)} мс` : `${(n / 1000).toFixed(1)} с`;
}

function agentSetStatus(text) {
  state.agent.status = text || '';
  const el = $('#agentStatus');
  if (el) el.textContent = text || '';
}

function agentSetRunning(on) {
  state.agent.running = !!on;
  const send = $('#agentSend');
  const stop = $('#agentStop');
  if (send) send.disabled = !!on;
  if (stop) stop.disabled = !on;
  $$('#agentMode button').forEach((b) => { b.disabled = !!on; });
}

function agentRenderBadges() {
  const modelEl = $('#agentModelBadge');
  if (modelEl) {
    const model = state.agent.model || settings.agent.liteModel || LITE_MODEL;
    modelEl.textContent = `Модель: ${model}`;
    modelEl.title = state.agent.route ? `Маршрут: ${state.agent.route} · модель: ${model}` : `Активная модель: ${model}`;
  }
  const decEl = $('#agentDecisionBadge');
  if (!decEl) return;
  const list = state.agent.decisions || [];
  const last = list.length ? list[list.length - 1] : null;
  decEl.classList.remove('ok', 'warn', 'err');
  if (!last) {
    decEl.textContent = 'Decision 1: —';
    decEl.title = 'Decision 1 ещё не вызывался';
    return;
  }
  if (last.skipped) {
    decEl.textContent = 'Decision 1: пропущен';
    decEl.classList.add('warn');
  } else if (last.ok) {
    decEl.textContent = `Decision 1: ok · ${Math.round(Number(last.ms) || 0)} мс`;
    decEl.classList.add('ok');
  } else {
    decEl.textContent = 'Decision 1: fallback';
    decEl.classList.add('err');
  }
  decEl.title = last.reason || decEl.textContent;
}

function agentOnShow() {
  agentEnsureContract();
  agentRenderBadges();
  if (!state.agent.running && !state.agent.status) {
    if (!state.meta) agentSetStatus('Откройте базу, чтобы агент искал по архиву');
    else if (!settings.agent.apiKey && state.agent.mode !== 'fast') agentSetStatus('Укажите API-ключ в настройках');
    else agentSetStatus('');
  }
  const input = $('#agentInput');
  if (input && state.meta) setTimeout(() => { try { input.focus(); } catch (e) { /* ignore */ } }, 40);
}

async function agentEnsureContract() {
  const cur = getAgentContract();
  if (cur && Array.isArray(cur.tools) && cur.tools.length) return cur;
  try {
    state.agent.contractFailed = false;
    return await loadAgentContract();
  } catch (e) {
    state.agent.contractFailed = true;
    return getAgentContract();
  }
}

function agentOpenSettings() {
  agentRenderSettings();
  openSheet('agentSettingsSheet');
}

function agentRenderLimitsInfo() {
  const sel = $('#agentLimitPreset');
  const info = $('#agentLimitsInfo');
  if (!info || !sel) return;
  const preset = AGENT_PRESETS[sel.value] || AGENT_PRESETS.standard;
  info.textContent = `До ${preset.max_steps} шагов · ${preset.max_searches} поисков · ${preset.max_reads} чтений.`;
}

function agentRenderSettings() {
  const cfg = settings.agent;
  const setVal = (sel, val) => { const el = $(sel); if (el) el.value = val; };
  const setCheck = (sel, val) => { const el = $(sel); if (el) el.checked = !!val; };
  setVal('#agentProvider', cfg.provider);
  setVal('#agentBaseUrl', cfg.base || '');
  setVal('#agentApiKey', cfg.apiKey || '');
  setVal('#agentLiteModel', cfg.liteModel || LITE_MODEL);
  setVal('#agentDeepModel', cfg.deepModel || DEEP_MODEL);
  setVal('#agentThinkingLevel', cfg.thinkingLevel || 'medium');
  setVal('#agentStrategy', cfg.strategy || 'handoff');
  setVal('#agentLimitPreset', cfg.preset || 'standard');
  setCheck('#agentRemember', cfg.remember);
  setCheck('#agentDecision', cfg.decision);
  setCheck('#agentAutoFallback', cfg.autoFallback);
  const base = $('#agentBaseUrl');
  if (base) base.placeholder = cfg.provider === 'gemini' ? DEFAULT_GEMINI_BASE : 'https://api.openai.com/v1';
  const hint = $('#agentBaseHint');
  if (hint) {
    hint.textContent = cfg.provider === 'gemini'
      ? 'Для Gemini можно оставить пустым — используется официальный адрес.'
      : 'Полный базовый URL OpenAI-совместимого API, например https://api.openai.com/v1.';
  }
  agentRenderLimitsInfo();
}

function agentReadSettingsForm() {
  const cfg = settings.agent;
  const val = (sel) => { const el = $(sel); return el ? String(el.value || '').trim() : ''; };
  const checked = (sel) => { const el = $(sel); return !!(el && el.checked); };
  cfg.provider = val('#agentProvider') === 'openai' ? 'openai' : 'gemini';
  cfg.base = val('#agentBaseUrl');
  cfg.apiKey = val('#agentApiKey');
  cfg.remember = checked('#agentRemember');
  cfg.liteModel = val('#agentLiteModel') || LITE_MODEL;
  cfg.deepModel = val('#agentDeepModel') || DEEP_MODEL;
  cfg.thinkingLevel = val('#agentThinkingLevel') || 'medium';
  cfg.strategy = val('#agentStrategy') === 'full' ? 'full' : 'handoff';
  const preset = val('#agentLimitPreset');
  cfg.preset = AGENT_PRESETS[preset] ? preset : 'standard';
  cfg.decision = checked('#agentDecision');
  cfg.autoFallback = checked('#agentAutoFallback');
}

function agentSaveSettings() {
  agentReadSettingsForm();
  if (settings.agent.provider === 'openai' && !settings.agent.base) {
    toast('Укажите Base URL для OpenAI-совместимого провайдера', 3600);
    return;
  }
  persistAgentSettings();
  agentRenderBadges();
  closeSheets();
  if (!state.agent.running && state.meta) {
    if (state.agent.mode !== 'fast' && !settings.agent.apiKey) agentSetStatus('Укажите API-ключ в настройках');
    else agentSetStatus('');
  }
  toast('Настройки агента сохранены');
}

function agentForgetKey() {
  settings.agent.apiKey = '';
  const keyInput = $('#agentApiKey');
  if (keyInput) keyInput.value = '';
  try {
    localStorage.removeItem(LS.agentKey);
    sessionStorage.removeItem(LS.agentKey);
  } catch (e) { /* ignore */ }
  persistAgentSettings();
  agentRenderBadges();
  toast('API-ключ агента удалён с устройства');
}

function agentSetMode(mode) {
  const next = ['auto', 'fast', 'hydrogen'].includes(mode) ? mode : 'auto';
  state.agent.mode = next;
  $$('#agentMode button').forEach((b) => {
    const on = b.dataset.agentMode === next;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  if (!state.agent.running) {
    if (next === 'fast') agentSetStatus('Быстрый: локальный поиск без LLM');
    else if (!state.meta) agentSetStatus('Откройте базу, чтобы агент искал по архиву');
    else if (!settings.agent.apiKey) agentSetStatus('Укажите API-ключ в настройках');
    else agentSetStatus('');
  }
}

function agentEmptyVisible(on) {
  const el = $('#agentEmpty');
  if (el) el.hidden = !on;
}

function agentResetConversation() {
  state.agent.runId += 1;
  if (state.agent.ctrl) {
    try { state.agent.ctrl.abort(); } catch (e) { /* ignore */ }
  }
  state.agent.ctrl = null;
  state.agent.runner = null;
  state.agent.running = false;
  state.agent.stopRequested = false;
  state.agent.turns = [];
  state.agent.history = [];
  state.agent.decisions = [];
  state.agent.route = '';
  state.agent.model = '';
  state.agent.lastFailed = null;
  state.agent.sessionId = agentNewSessionId();
  state.agent.sessionReady = false;
  const feed = $('#agentFeed');
  if (feed) {
    [...feed.children].forEach((child) => { if (child.id !== 'agentEmpty') child.remove(); });
  }
  agentEmptyVisible(true);
  agentSetRunning(false);
  agentRenderBadges();
  agentSetStatus('');
}

async function agentNewChat() {
  if (state.agent.running) {
    state.agent.stopRequested = true;
    if (state.agent.ctrl) {
      try { state.agent.ctrl.abort(); } catch (e) { /* ignore */ }
    }
  }
  agentResetConversation();
  const sessionId = state.agent.sessionId;
  try {
    await call('agent-reset', { sessionId });
    state.agent.sessionReady = true;
  } catch (e) { /* следующая попытка сбросит сессию сама */ }
  const input = $('#agentInput');
  if (input) { input.value = ''; input.style.height = ''; }
  if (state.meta) agentSetStatus('');
  else agentSetStatus('Откройте базу, чтобы агент искал по архиву');
}

function agentPrepareInput() {
  const el = $('#agentInput');
  if (!el) return;
  el.style.height = 'auto';
  const h = Math.min(Math.max(el.scrollHeight || 44, 44), 132);
  el.style.height = h + 'px';
}

function agentCurrentConfig() {
  const cfg = settings.agent;
  const preset = AGENT_PRESETS[cfg.preset] || AGENT_PRESETS.standard;
  const base = cfg.provider === 'gemini'
    ? (cfg.base || DEFAULT_GEMINI_BASE)
    : (cfg.base || '');
  return {
    provider: cfg.provider,
    base,
    apiKey: cfg.apiKey || '',
    liteModel: cfg.liteModel || LITE_MODEL,
    deepModel: cfg.deepModel || DEEP_MODEL,
    thinkingLevel: cfg.thinkingLevel || 'medium',
    preset,
  };
}

function agentConfigProblem(mode) {
  if (!state.meta) return 'Сначала откройте базу rag_bundle.enc';
  if (mode === 'fast') return '';
  const cfg = settings.agent;
  if (!cfg.apiKey) return 'Укажите API-ключ агента в настройках';
  if (cfg.provider === 'openai' && !cfg.base) return 'Укажите Base URL OpenAI-совместимого API';
  return '';
}

function agentNextTurnId() {
  state.agent.turnSeq += 1;
  return 'a' + state.agent.turnSeq;
}

function agentScrollTurn(turn) {
  const feed = $('#agentFeed');
  if (!feed || !turn || !turn.el) return;
  const rect = turn.el.getBoundingClientRect();
  if (rect.bottom > window.innerHeight - 80) {
    turn.el.scrollIntoView({ block: 'end', behavior: 'smooth' });
  }
}

function agentCreateAssistantTurn(userText, opts = {}) {
  const echo = opts.echo !== false;
  const turn = {
    id: agentNextTurnId(),
    userText,
    answer: '',
    sources: [],
    sourceMap: new Map(),
    steps: [],
    stepMap: new Map(),
    activeStepId: '',
    route: '',
    model: '',
    decisions: [],
    fallback: null,
    error: '',
    stopped: false,
    result: null,
    usage: emptyUsage(),
    elapsed: 0,
    stepsUsed: 0,
    maxSteps: 0,
    mode: opts.mode || state.agent.mode,
    baseHistory: opts.history || state.agent.history.slice(),
    startedAt: Date.now(),
    lastToolRaw: null,
  };
  state.agent.turns.push(turn);
  const feed = $('#agentFeed');
  if (!feed) return turn;
  agentEmptyVisible(false);
  if (echo) {
    const user = document.createElement('div');
    user.className = 'agent-msg agent-msg-user';
    user.textContent = userText;
    feed.appendChild(user);
  }
  const el = document.createElement('article');
  el.className = 'agent-msg agent-msg-assistant';
  el.dataset.turn = turn.id;
  el.innerHTML = `
    <div class="agent-msg-head">
      <span class="agent-msg-role">Агент</span>
      <span class="agent-msg-model" data-role="model">—</span>
    </div>
    <div data-role="fallback"></div>
    <div class="agent-steps" data-role="steps"></div>
    <div class="agent-answer" data-role="answer" hidden></div>
    <div data-role="sources"></div>
    <div class="agent-summary" data-role="summary" hidden></div>
    <div data-role="status"></div>
    <div class="agent-actions" data-role="actions" hidden></div>
  `;
  feed.appendChild(el);
  turn.el = el;
  agentScrollTurn(turn);
  return turn;
}

function agentTurnById(id) {
  return state.agent.turns.find((t) => t.id === id) || null;
}

function agentEnsureStep(turn, stepId, data = {}) {
  let step = turn.stepMap.get(stepId);
  if (step) return step;
  step = {
    id: stepId,
    num: Number(data.step_num) || turn.steps.length + 1,
    maxSteps: Number(data.max_steps) || 0,
    model: String(data.model || ''),
    phase: String(data.phase || 'search'),
    thinking: String(data.thinking_level || ''),
    label: '',
    thoughts: '',
    tools: [],
    toolMap: new Map(),
    meta: {},
    usage: null,
    error: '',
    done: false,
    active: true,
    open: true,
    toolsDirty: false,
  };
  turn.steps.push(step);
  turn.stepMap.set(stepId, step);
  turn.activeStepId = stepId;
  for (const other of turn.steps) {
    if (other !== step) { other.active = false; other.open = false; }
  }
  const box = turn.el ? turn.el.querySelector('[data-role="steps"]') : null;
  if (box) {
    const el = document.createElement('div');
    el.className = 'agent-step';
    el.dataset.step = stepId;
    el.innerHTML = `
      <button class="agent-step-head" type="button" data-step-toggle="${escapeHtml(stepId)}">
        <span class="agent-step-dot"></span>
        <span class="agent-step-title"></span>
        <span class="agent-step-num"></span>
        <span class="agent-step-model"></span>
        <span class="agent-step-caret" aria-hidden="true">▾</span>
      </button>
      <div class="agent-step-body">
        <div class="agent-step-meta"></div>
        <div class="agent-thoughts" hidden><b>Размышления</b><span class="agent-thoughts-text"></span></div>
        <div class="agent-tools"></div>
        <div class="agent-step-error" hidden></div>
      </div>
    `;
    step.el = el;
    box.appendChild(el);
  }
  for (const other of turn.steps) {
    if (other !== step && other.el) agentUpdateStep(turn, other);
  }
  agentUpdateStep(turn, step);
  return step;
}

function agentUpdateStep(turn, step) {
  const el = step.el;
  if (!el) return;
  el.classList.toggle('active', !!step.active && !step.done);
  el.classList.toggle('done', !!step.done && !step.error);
  el.classList.toggle('error', !!step.error);
  el.classList.toggle('open', !!step.open);
  const title = AGENT_PHASE_TITLES[step.phase] || 'Шаг';
  const tEl = el.querySelector('.agent-step-title');
  if (tEl) tEl.textContent = title;
  const nEl = el.querySelector('.agent-step-num');
  if (nEl) nEl.textContent = step.maxSteps ? `Шаг ${step.num}/${step.maxSteps}` : `Шаг ${step.num}`;
  const mEl = el.querySelector('.agent-step-model');
  if (mEl) mEl.textContent = step.model || '';
  const metaEl = el.querySelector('.agent-step-meta');
  if (metaEl) {
    const bits = [];
    if (step.label) bits.push(`<span>${escapeHtml(step.label)}</span>`);
    const m = step.meta || {};
    if (m.ttfb_ms !== undefined) bits.push(`<span>TTFB ${escapeHtml(agentFormatMs(m.ttfb_ms))}</span>`);
    if (m.attempts !== undefined) bits.push(`<span>попыток ${Number(m.attempts) || 0}</span>`);
    if (m.retry_reason) bits.push(`<span class="warn">retry: ${escapeHtml(m.retry_reason)}</span>`);
    if (m.retry_note) bits.push(`<span class="warn">${escapeHtml(m.retry_note)}</span>`);
    if (m.llm_ms !== undefined) bits.push(`<span>LLM ${escapeHtml(agentFormatMs(m.llm_ms))}</span>`);
    if (m.total_step_ms !== undefined) bits.push(`<span>шаг ${escapeHtml(agentFormatMs(m.total_step_ms))}</span>`);
    const u = step.usage;
    if (u) bits.push(`<span>↑${Number(u.input) || 0} 💭${Number(u.thoughts) || 0} ↓${Number(u.output) || 0}</span>`);
    metaEl.innerHTML = bits.join('');
    metaEl.hidden = !bits.length;
  }
  const thEl = el.querySelector('.agent-thoughts');
  if (thEl) {
    thEl.hidden = !step.thoughts;
    const txt = thEl.querySelector('.agent-thoughts-text');
    if (txt) txt.textContent = step.thoughts;
  }
  const errEl = el.querySelector('.agent-step-error');
  if (errEl) {
    errEl.hidden = !step.error;
    errEl.textContent = step.error || '';
  }
  if (step.toolsDirty) {
    step.toolsDirty = false;
    for (const tool of step.tools) agentUpdateTool(step, tool);
  }
}

function agentEnsureTool(step, data) {
  const id = String(data.id || data.call_id || `${step.id}-t${step.tools.length + 1}`);
  let tool = step.toolMap.get(id);
  if (tool) return tool;
  tool = {
    id,
    name: String(data.tool || data.name || 'tool'),
    summary: String(data.summary || ''),
    args: data.args && typeof data.args === 'object' ? data.args : {},
    status: 'running',
    duration: null,
    count: null,
    preview: [],
    raw: null,
    note: '',
    rerank: 0,
  };
  step.tools.push(tool);
  step.toolMap.set(id, tool);
  const box = step.el ? step.el.querySelector('.agent-tools') : null;
  if (box) {
    const item = document.createElement('div');
    item.className = 'agent-tool-item';
    item.innerHTML = `
      <button class="agent-tool-chip running" type="button" data-tool-toggle="${escapeHtml(id)}" aria-expanded="false">
        <span class="agent-tool-name"></span>
        <span class="agent-tool-sum"></span>
        <span class="agent-tool-time"></span>
        <span class="agent-tool-count"></span>
      </button>
      <div class="agent-tool-detail" hidden>
        <pre></pre>
        <div class="agent-tool-out"></div>
      </div>
    `;
    tool.el = item;
    tool.chipEl = item.querySelector('.agent-tool-chip');
    tool.detailEl = item.querySelector('.agent-tool-detail');
    tool.preEl = item.querySelector('pre');
    tool.outEl = item.querySelector('.agent-tool-out');
    box.appendChild(item);
  }
  step.toolsDirty = true;
  return tool;
}

function agentUpdateTool(step, tool) {
  if (!tool || !tool.el) return;
  const chip = tool.chipEl;
  const detail = tool.detailEl;
  chip.classList.toggle('running', tool.status === 'running');
  chip.classList.toggle('ok', tool.status === 'ok');
  chip.classList.toggle('error', tool.status === 'error');
  const nameEl = chip.querySelector('.agent-tool-name');
  if (nameEl) nameEl.textContent = tool.name;
  const sumEl = chip.querySelector('.agent-tool-sum');
  if (sumEl) sumEl.textContent = tool.summary || tool.name;
  const timeEl = chip.querySelector('.agent-tool-time');
  if (timeEl) timeEl.textContent = tool.duration !== null && tool.duration !== undefined
    ? agentFormatMs(tool.duration) : '…';
  const countEl = chip.querySelector('.agent-tool-count');
  if (countEl) countEl.textContent = tool.count ? `${tool.count} эл.` : '';
  detail.hidden = tool.open !== true;
  chip.setAttribute('aria-expanded', tool.open === true ? 'true' : 'false');
  if (tool.preEl) {
    let payload = { args: tool.args };
    if (tool.raw) payload = { args: tool.args, result: tool.raw };
    else if (tool.preview && tool.preview.length) payload = { args: tool.args, preview: tool.preview };
    let json = '';
    try { json = JSON.stringify(payload, null, 2); } catch (e) { json = String(payload); }
    if (json.length > 6000) json = json.slice(0, 6000) + '\n…';
    tool.preEl.textContent = json;
  }
  if (tool.outEl) {
    let out = '';
    if (tool.preview && tool.preview.length) {
      out += '<b>Выдача</b><ul>' + tool.preview.map((x) => `<li>${escapeHtml(x)}</li>`).join('') + '</ul>';
    }
    if (tool.raw && tool.raw.error) out += `<div>Ошибка: ${escapeHtml(tool.raw.error)}</div>`;
    if (tool.raw && tool.raw.note) out += `<div>${escapeHtml(tool.raw.note)}</div>`;
    if (tool.rerank) out += `<div>Decision 1 rerank: ${escapeHtml(agentFormatMs(tool.rerank))}</div>`;
    if (tool.note) out += `<div>${escapeHtml(tool.note)}</div>`;
    tool.outEl.innerHTML = out || '<span class="hint small">Нет данных выдачи</span>';
  }
}

function agentActiveStep(turn) {
  let step = turn.stepMap.get(turn.activeStepId);
  if (!step && turn.steps.length) step = turn.steps[turn.steps.length - 1];
  return step || null;
}

function agentAnswerHtml(turn) {
  const text = String(turn.answer || '');
  if (!text) return '';
  const marked = text.replace(/\[(S\d+)\]/g, (m, ref) => `\u0001${ref}\u0001`);
  let html = renderMarkdown(marked, '');
  html = html.replace(/\u0001(S\d+)\u0001/g, (m, ref) => {
    const src = turn.sourceMap.get(ref);
    if (!src) return `<span class="cite-ref missing">[${escapeHtml(ref)}]</span>`;
    const doc = Number.isInteger(Number(src.doc)) && src.doc !== undefined && src.doc !== null && src.doc !== ''
      ? String(Number(src.doc)) : '';
    const ci = Array.isArray(src.matched_ci) && src.matched_ci.length ? String(Number(src.matched_ci[0]) || 0) : '';
    return `<button type="button" class="cite-ref" data-agent-cite="${escapeHtml(ref)}" data-doc="${escapeHtml(doc)}" data-ci="${escapeHtml(ci)}" aria-label="Источник ${escapeHtml(ref)}">[${escapeHtml(ref)}]</button>`;
  });
  return html;
}

function agentUpdateAnswer(turn) {
  const el = turn.el ? turn.el.querySelector('[data-role="answer"]') : null;
  if (!el) return;
  const text = String(turn.answer || '');
  el.hidden = !text;
  el.innerHTML = text ? agentAnswerHtml(turn) : '';
}

function agentSourceChips(src) {
  const parts = [];
  const acc = src.account || src.acc || '';
  if (acc) parts.push(accBadge(acc));
  const rawDate = String(src.date || '');
  if (rawDate) {
    const date = formatDayShort(rawDate) || rawDate;
    parts.push(`<span class="date">${escapeHtml(date)}</span>`);
  }
  if (Array.isArray(src.matched_chunks) && src.matched_chunks.length) {
    parts.push(`<span>фрагм.: ${src.matched_chunks.slice(0, 3).map((n) => Number(n)).join(', ')}</span>`);
  }
  return parts.join('');
}

function agentSourceAttrs(src) {
  const doc = src && src.doc !== undefined && src.doc !== null && Number.isInteger(Number(src.doc))
    ? String(Number(src.doc)) : '';
  const ci = src && Array.isArray(src.matched_ci) && src.matched_ci.length
    ? String(Number(src.matched_ci[0]) || 0) : '';
  return `data-doc="${escapeHtml(doc)}" data-ci="${escapeHtml(ci)}"`;
}

function agentUpdateSources(turn) {
  const box = turn.el ? turn.el.querySelector('[data-role="sources"]') : null;
  if (!box) return;
  const sources = Array.isArray(turn.sources) ? turn.sources : [];
  turn.sourceMap = new Map(sources.filter((s) => s && s.ref).map((s) => [String(s.ref), s]));
  if (!sources.length) {
    box.innerHTML = '';
    agentUpdateAnswer(turn);
    return;
  }
  const rows = sources.map((src) => {
    const ref = String(src.ref || '');
    return `<button class="agent-source" type="button" data-agent-source="${escapeHtml(ref)}" ${agentSourceAttrs(src)}>
      <span class="agent-ref">[${escapeHtml(ref)}]</span>
      <span class="agent-source-main">
        <span class="agent-source-title">${escapeHtml(src.title || 'Без названия')}</span>
        <span class="agent-source-meta">${agentSourceChips(src)}</span>
      </span>
      <span class="agent-source-arrow" aria-hidden="true">›</span>
    </button>`;
  }).join('');
  box.innerHTML = `<div class="agent-sources-block"><div class="agent-sources-title">Источники</div><div class="agent-sources">${rows}</div></div>`;
  agentUpdateAnswer(turn);
}

function agentUpdateFallback(turn) {
  const slot = turn.el ? turn.el.querySelector('[data-role="fallback"]') : null;
  if (!slot) return;
  if (!turn.fallback) { slot.innerHTML = ''; return; }
  const f = turn.fallback || {};
  slot.innerHTML = `<div class="agent-fallback">Fallback: ${escapeHtml(f.from || '—')} → ${escapeHtml(f.to || '—')}${f.reason ? ' · ' + escapeHtml(f.reason) : ''}</div>`;
}

function agentUpdateSummary(turn) {
  const el = turn.el ? turn.el.querySelector('[data-role="summary"]') : null;
  if (!el) return;
  const parts = [];
  const elapsed = turn.elapsed || (turn.startedAt ? Date.now() - turn.startedAt : 0);
  if (elapsed) parts.push(agentFormatMs(elapsed));
  const steps = Number(turn.stepsUsed) || turn.steps.length;
  if (steps) parts.push(`шагов ${steps}`);
  const u = turn.usage || {};
  if (u.input || u.thoughts || u.output || u.total) {
    parts.push(`токены ↑${Number(u.input) || 0} 💭${Number(u.thoughts) || 0} ↓${Number(u.output) || 0}`);
  }
  if (turn.sources && turn.sources.length) parts.push(`источники ${turn.sources.length}`);
  el.textContent = parts.join(' · ');
  el.hidden = !parts.length;
}

function agentTurnResult(turn) {
  if (turn.result) return turn.result;
  const telemetry = turn.steps.map((step) => ({
    step_id: step.id,
    step_num: step.num,
    model: step.model,
    phase: step.phase,
    thinking_level: step.thinking,
    llm_ms: step.meta?.llm_ms,
    total_step_ms: step.meta?.total_step_ms,
    ttfb_ms: step.meta?.ttfb_ms,
    attempts: step.meta?.attempts,
    retry_reason: step.meta?.retry_reason,
    usage: step.usage || emptyUsage(),
    thoughts: step.thoughts || '',
    error: step.error || '',
    tools: step.tools.map((t) => ({
      tool: t.name,
      name: t.name,
      summary: t.summary,
      ok: t.status !== 'error',
      duration_ms: t.duration,
      rerank_ms: t.rerank,
      items_count: t.count,
      args: t.args,
    })),
  }));
  return {
    answer: turn.answer,
    text: turn.answer,
    route: turn.route,
    model: turn.model,
    provider: settings.agent.provider,
    fallback: !!turn.fallback,
    elapsed_ms: turn.elapsed || (turn.startedAt ? Date.now() - turn.startedAt : 0),
    usage: turn.usage || emptyUsage(),
    usage_by_model: {},
    models: turn.model ? [turn.model] : [],
    steps: turn.steps.map((s) => ({ tool: s.phase, summary: s.label || (AGENT_PHASE_TITLES[s.phase] || 'шаг'), ok: !s.error })),
    steps_used: turn.stepsUsed || turn.steps.length,
    max_steps: turn.maxSteps,
    decisions: turn.decisions || [],
    telemetry,
    sources: turn.sources || [],
    sources_dropped: [],
    error: turn.error || '',
  };
}

function agentUpdateActions(turn) {
  const el = turn.el ? turn.el.querySelector('[data-role="actions"]') : null;
  if (!el) return;
  const done = !!(turn.result || turn.error || turn.stopped);
  if (!done) { el.hidden = true; el.innerHTML = ''; return; }
  const bits = [
    `<button class="mini-btn" type="button" data-agent-action="trace" data-turn="${escapeHtml(turn.id)}">Копировать trace</button>`,
    `<button class="mini-btn" type="button" data-agent-action="export" data-turn="${escapeHtml(turn.id)}">Экспорт .md</button>`,
  ];
  if (turn.error || turn.stopped) {
    bits.push(`<button class="mini-btn" type="button" data-agent-action="retry" data-turn="${escapeHtml(turn.id)}">Повторить</button>`);
  }
  el.innerHTML = bits.join('');
  el.hidden = false;
}

function agentDownloadMarkdown(filename, text) {
  const blob = new Blob([String(text || '')], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ } }, 1500);
}

function agentSafeStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function agentOpenSource(turn, ref, docAttr, ciAttr) {
  let src = null;
  if (turn && turn.sourceMap) src = turn.sourceMap.get(String(ref));
  let doc = src && src.doc !== undefined && src.doc !== null && Number.isInteger(Number(src.doc))
    ? Number(src.doc) : NaN;
  if (!Number.isInteger(doc) && docAttr !== '' && Number.isFinite(Number(docAttr))) doc = Number(docAttr);
  if (!Number.isInteger(doc) && state.meta) {
    const title = String(src?.title || '').trim();
    const acc = String(src?.account || src?.acc || '');
    if (title) {
      const idx = state.meta.docs.findIndex((d) => String(d.title || '').trim() === title && (!acc || d.acc === acc));
      if (idx >= 0) doc = idx;
    }
  }
  if (!Number.isInteger(doc) || !state.meta || !state.meta.docs[doc]) {
    toast('Диалог не найден в базе');
    return;
  }
  let ci = null;
  if (src && Array.isArray(src.matched_ci) && src.matched_ci.length) {
    ci = Number(src.matched_ci[0]);
  } else if (ciAttr !== '' && ciAttr !== undefined && Number.isFinite(Number(ciAttr))) {
    ci = Number(ciAttr);
  }
  openReader(doc, Number.isFinite(ci) ? ci : null, turn?.userText || '');
}

function agentOnEvent(turn, payload) {
  if (!payload || !payload.type) return;
  switch (payload.type) {
    case 'route': {
      turn.route = String(payload.mode || '');
      if (payload.model) turn.model = String(payload.model);
      state.agent.route = turn.route;
      if (turn.model) state.agent.model = turn.model;
      agentRenderBadges();
      const modelEl = turn.el?.querySelector('[data-role="model"]');
      if (modelEl) modelEl.textContent = turn.model || '—';
      agentSetStatus(`Маршрут: ${turn.route || '—'}${payload.reason ? ' · ' + payload.reason : ''}`);
      break;
    }
    case 'decision': {
      turn.decisions.push(payload);
      state.agent.decisions = turn.decisions.slice();
      agentRenderBadges();
      break;
    }
    case 'step_start': {
      const step = agentEnsureStep(turn, payload.step_id || `s${turn.steps.length + 1}`, payload);
      if (payload.model) {
        step.model = String(payload.model);
        turn.model = step.model;
        state.agent.model = turn.model;
      }
      const modelEl = turn.el?.querySelector('[data-role="model"]');
      if (modelEl) modelEl.textContent = turn.model || '—';
      agentRenderBadges();
      agentSetStatus(`Шаг ${step.num}${step.maxSteps ? '/' + step.maxSteps : ''} · ${step.model || '—'}`);
      break;
    }
    case 'step': {
      const step = agentActiveStep(turn) || agentEnsureStep(turn, 'instant', {
        step_num: 1, max_steps: 0, phase: 'instant', model: turn.model || 'local-hybrid',
      });
      if (payload.phase) step.phase = String(payload.phase);
      if (payload.label) step.label = String(payload.label);
      agentUpdateStep(turn, step);
      break;
    }
    case 'thought_delta': {
      const step = turn.stepMap.get(payload.step_id) || agentActiveStep(turn);
      if (!step) break;
      step.thoughts += String(payload.text || '');
      agentUpdateStep(turn, step);
      break;
    }
    case 'answer_delta': {
      turn.answer += String(payload.text || '');
      agentUpdateAnswer(turn);
      agentSetStatus('Формирую ответ…');
      break;
    }
    case 'answer_discard': {
      turn.answer = '';
      agentUpdateAnswer(turn);
      break;
    }
    case 'answer': {
      turn.answer = String(payload.text || '');
      agentUpdateAnswer(turn);
      break;
    }
    case 'tool_call': {
      const step = agentActiveStep(turn) || agentEnsureStep(turn, 'instant', {
        step_num: 1, max_steps: 0, phase: 'instant', model: turn.model || 'local-hybrid',
      });
      const callId = payload.call_id || `${step.id}-t${step.tools.length + 1}`;
      const tool = agentEnsureTool(step, { ...payload, id: callId });
      if (tool.name === 'read_dialog' || tool.name === 'search_in_dialog') step.phase = 'read';
      step.toolsDirty = true;
      agentUpdateStep(turn, step);
      agentSetStatus(`Инструмент: ${tool.name}…`);
      break;
    }
    case 'tool_result': {
      const step = agentActiveStep(turn);
      if (!step) break;
      const callId = payload.call_id || `${step.id}-t${step.tools.length}`;
      const tool = agentEnsureTool(step, { id: callId, tool: payload.tool, summary: payload.summary });
      tool.status = payload.ok ? 'ok' : 'error';
      tool.duration = Number(payload.duration_ms) || 0;
      tool.count = Number(payload.items_count) || 0;
      tool.preview = Array.isArray(payload.items_preview) ? payload.items_preview : [];
      tool.rerank = Number(payload.rerank_ms) || 0;
      if (turn.lastToolRaw) {
        tool.raw = turn.lastToolRaw;
        turn.lastToolRaw = null;
      }
      if (tool.name === 'read_dialog' || tool.name === 'search_in_dialog') step.phase = 'read';
      step.toolsDirty = true;
      agentUpdateStep(turn, step);
      break;
    }
    case 'sources': {
      turn.sources = Array.isArray(payload.items) ? payload.items : [];
      agentUpdateSources(turn);
      agentUpdateSummary(turn);
      if (turn.route === 'instant') {
        const step = agentActiveStep(turn);
        if (step) {
          step.done = true;
          step.active = false;
          if (!step.label) step.label = `Найдено диалогов: ${turn.sources.length}`;
          agentUpdateStep(turn, step);
        }
      }
      break;
    }
    case 'fallback': {
      turn.fallback = payload;
      if (payload.to) {
        turn.model = String(payload.to);
        state.agent.model = turn.model;
      }
      agentUpdateFallback(turn);
      agentRenderBadges();
      break;
    }
    case 'retry': {
      const step = agentActiveStep(turn);
      if (step) {
        step.meta.retry_note = String(payload.message || payload.reason || '');
        agentUpdateStep(turn, step);
      }
      agentSetStatus(String(payload.message || `Повтор запроса…`));
      break;
    }
    case 'step_done': {
      const step = turn.stepMap.get(payload.step_id) || agentEnsureStep(turn, payload.step_id || `s${turn.steps.length + 1}`, payload);
      if (payload.phase) step.phase = String(payload.phase);
      step.meta = {
        ttfb_ms: payload.ttfb_ms,
        attempts: payload.attempts,
        retry_reason: payload.retry_reason,
        llm_ms: payload.llm_ms,
        total_step_ms: payload.total_step_ms,
      };
      if (payload.usage) step.usage = payload.usage;
      step.done = true;
      step.active = false;
      if (payload.ok === false) step.error = String(payload.error || 'Ошибка шага');
      agentUpdateStep(turn, step);
      break;
    }
    default:
      break;
  }
}

function agentApplyResult(turn, result) {
  turn.result = result;
  turn.route = String(result.route || turn.route || '');
  if (result.model) turn.model = String(result.model);
  turn.usage = result.usage || emptyUsage();
  turn.elapsed = Number(result.elapsed_ms) || (Date.now() - turn.startedAt);
  turn.stepsUsed = result.steps_used !== undefined ? Number(result.steps_used) : turn.steps.length;
  turn.maxSteps = Number(result.max_steps) || 0;
  if (Array.isArray(result.decisions)) turn.decisions = result.decisions.slice();
  if (result.fallback && !turn.fallback) {
    turn.fallback = { from: '', to: turn.model || '', reason: 'использован резервный маршрут' };
  }
  let answer = String(result.answer ?? result.text ?? '').trim();
  if (!answer && (turn.route === 'instant' || result.provider === 'local')) {
    const count = Array.isArray(result.sources) ? result.sources.length : 0;
    answer = `Найдено диалогов: ${count}.` + (result.note ? ' ' + result.note : '');
  }
  if (answer) turn.answer = answer;
  if (Array.isArray(result.sources)) turn.sources = result.sources;
  for (let i = 0; i < turn.steps.length; i++) {
    const step = turn.steps[i];
    step.done = true;
    step.active = false;
    if (i < turn.steps.length - 1) step.open = false;
    agentUpdateStep(turn, step);
  }
  const statusSlot = turn.el?.querySelector('[data-role="status"]');
  if (statusSlot) statusSlot.innerHTML = '';
  agentUpdateFallback(turn);
  agentUpdateAnswer(turn);
  agentUpdateSources(turn);
  agentUpdateSummary(turn);
  agentUpdateActions(turn);
  const modelEl = turn.el?.querySelector('[data-role="model"]');
  if (modelEl) modelEl.textContent = turn.model || '—';
  if (Array.isArray(result.history)) state.agent.history = result.history;
  state.agent.model = turn.model || state.agent.model;
  state.agent.route = turn.route || state.agent.route;
  state.agent.decisions = turn.decisions.slice();
  agentRenderBadges();
}

function agentFailTurn(turn, err, stopped) {
  const message = String(err?.message || err || 'Неизвестная ошибка').slice(0, 400);
  turn.stopped = !!stopped;
  turn.error = stopped ? '' : message;
  turn.elapsed = Date.now() - turn.startedAt;
  turn.stepsUsed = turn.stepsUsed || turn.steps.length;
  const step = agentActiveStep(turn);
  if (step) {
    step.done = true;
    step.active = false;
    if (!stopped) step.error = message;
    agentUpdateStep(turn, step);
  }
  const slot = turn.el?.querySelector('[data-role="status"]');
  if (slot) {
    if (stopped) {
      slot.innerHTML = '<div class="agent-stopped">Остановлено. Шаги сохранены — можно повторить запрос.</div>';
    } else {
      slot.innerHTML = `<div class="agent-error"><b>Ошибка</b>${escapeHtml(message)}</div>`;
    }
  }
  agentUpdateSummary(turn);
  agentUpdateActions(turn);
  agentSetStatus(stopped ? 'Остановлено' : 'Ошибка');
}

function agentMakeRunner(runId, turn, contract) {
  const cfg = agentCurrentConfig();
  const runner = new AgentRunner({
    sessionId: state.agent.sessionId,
    provider: cfg.provider,
    baseUrl: cfg.base,
    apiKey: cfg.apiKey,
    liteModel: cfg.liteModel,
    deepModel: cfg.deepModel,
    model: cfg.liteModel,
    contract: contract || undefined,
    backend: settings.backend,
    agentCfg: {
      decision: !!settings.agent.decision,
      auto_fallback: !!settings.agent.autoFallback,
      deep_strategy: settings.agent.strategy === 'full' ? 'full' : 'handoff',
      max_steps: cfg.preset.max_steps,
      thinking_level: cfg.thinkingLevel,
      lite_thinking_level: cfg.thinkingLevel,
    },
    limits: {
      max_steps: cfg.preset.max_steps,
      max_searches: cfg.preset.max_searches,
      max_reads: cfg.preset.max_reads,
    },
    emit: (payload) => {
      if (state.agent.runId !== runId) return;
      agentOnEvent(turn, payload);
    },
    reset: async (account, sessionId) => {
      await call('agent-reset', { sessionId, account: account || 'all' });
      state.agent.sessionReady = true;
    },
    callTool: async (name, args, ctx) => {
      try {
        const msg = await call('tool', {
          name,
          args: args || {},
          sessionId: ctx.sessionId,
          cancelToken: ctx.cancelToken,
          step: ctx.step,
          maxSteps: ctx.maxSteps,
          backend: ctx.backend || settings.backend,
        });
        const result = msg && typeof msg === 'object' && 'result' in msg ? msg.result : msg;
        turn.lastToolRaw = result;
        return result;
      } catch (e) {
        turn.lastToolRaw = { error: e?.message || String(e) };
        throw e;
      }
    },
    cancel: async (token, sessionId) => {
      await call('agent-cancel', { token, sessionId });
    },
    getSources: async (sessionId) => {
      const res = await call('agent-sources', { sessionId });
      return Array.isArray(res.items) ? res.items : [];
    },
  });
  if (state.agent.sessionReady) runner._sessionInitialized = true;
  return runner;
}

async function agentStartTurn(turn, text, opts = {}) {
  if (!state.meta) { agentFailTurn(turn, new Error('База не загружена'), false); return; }
  const problem = agentConfigProblem(turn.mode);
  if (problem) {
    agentFailTurn(turn, new Error(problem), false);
    agentOpenSettings();
    return;
  }
  const contract = await agentEnsureContract();
  if (turn.mode !== 'fast' && (!contract || !Array.isArray(contract.tools) || !contract.tools.length)) {
    agentFailTurn(turn, new Error('Не удалось загрузить контракт инструментов agent_tools.json'), false);
    return;
  }
  const runId = ++state.agent.runId;
  const ctrl = new AbortController();
  state.agent.ctrl = ctrl;
  state.agent.stopRequested = false;
  turn.startedAt = Date.now();
  agentSetRunning(true);
  agentSetStatus('Думаю…');
  const runner = agentMakeRunner(runId, turn, contract);
  if (opts.resume && state.agent.lastFailed) {
    const partial = state.agent.lastFailed.partial || state.agent.lastFailed.runner?.lastPartial || null;
    if (partial) runner.lastPartial = partial;
  }
  state.agent.runner = runner;
  try {
    const result = await runner.chat(turn.baseHistory, text, {
      mode: turn.mode,
      signal: ctrl.signal,
      resume: !!opts.resume,
      account: 'all',
    });
    if (state.agent.runId !== runId) return;
    agentApplyResult(turn, result);
    state.agent.lastFailed = null;
    agentSetStatus(`Готово · ${agentFormatMs(turn.elapsed)}`);
  } catch (err) {
    if (state.agent.runId !== runId) return;
    const stopped = state.agent.stopRequested || err instanceof LLMCancelled || err?.name === 'AbortError';
    agentFailTurn(turn, err, stopped);
    if (!stopped) {
      state.agent.lastFailed = {
        turnId: turn.id,
        text,
        mode: turn.mode,
        history: turn.baseHistory.slice(),
        runner,
        partial: err?.partial || runner.lastPartial || null,
      };
    }
  } finally {
    if (state.agent.runId === runId) {
      agentSetRunning(false);
      state.agent.ctrl = null;
      state.agent.stopRequested = false;
      agentUpdateActions(turn);
      agentRenderBadges();
    }
  }
}

async function agentSend(textArg) {
  const input = $('#agentInput');
  const text = String(textArg !== undefined ? textArg : (input ? input.value : '')).trim();
  if (!text) return;
  if (state.agent.running) { toast('Агент ещё отвечает — дождитесь ответа или остановите'); return; }
  const mode = state.agent.mode;
  const problem = agentConfigProblem(mode);
  if (problem) {
    toast(problem, 3400);
    if (state.meta && mode !== 'fast') agentOpenSettings();
    return;
  }
  if (input) { input.value = ''; input.style.height = ''; }
  state.agent.lastFailed = null;
  const turn = agentCreateAssistantTurn(text, { mode });
  await agentStartTurn(turn, text, { resume: false });
}

function agentStop() {
  if (!state.agent.running) return;
  state.agent.stopRequested = true;
  if (state.agent.ctrl) {
    try { state.agent.ctrl.abort(); } catch (e) { /* ignore */ }
  }
  agentSetStatus('Останавливаю…');
}

async function agentRetry(turnId) {
  if (state.agent.running) { toast('Агент ещё отвечает'); return; }
  const failed = state.agent.lastFailed;
  if (!failed || (turnId && failed.turnId !== turnId)) { toast('Нет запроса для повтора'); return; }
  const problem = agentConfigProblem(failed.mode);
  if (problem) { toast(problem, 3400); return; }
  const turn = agentCreateAssistantTurn(failed.text, {
    echo: false,
    mode: failed.mode,
    history: failed.history.slice(),
  });
  await agentStartTurn(turn, failed.text, { resume: true });
}

function agentHandleAction(action, turn) {
  if (!turn) return;
  if (action === 'retry') { agentRetry(turn.id); return; }
  if (action === 'trace') {
    const trace = buildTrace(agentTurnResult(turn));
    copyText(trace).then((ok) => toast(ok ? 'Trace скопирован' : 'Не удалось скопировать trace'));
    return;
  }
  if (action === 'export') {
    const md = exportAgentMarkdown(agentTurnResult(turn), { title: 'Ответ агента' });
    agentDownloadMarkdown(`agent-${agentSafeStamp()}.md`, md);
    toast('Экспорт .md готов');
  }
}

/* ---------- Синхронизация и обновления (Этап 4) ---------- */

function loadSyncUrl() {
  try { return localStorage.getItem(LS.syncUrl) || ''; } catch (e) { return ''; }
}

function loadSyncOnOpen() {
  try { return localStorage.getItem(LS.syncOnOpen) === '1'; } catch (e) { return false; }
}

function loadSyncSeen() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS.syncSeen) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch (e) { return {}; }
}

function persistSyncSeen() {
  try { localStorage.setItem(LS.syncSeen, JSON.stringify(state.sync.seen || {})); } catch (e) { /* ignore */ }
}

function syncNormalizeUrl(raw) {
  let text = String(raw || '').trim();
  if (!text) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = 'http://' + text;
  return text;
}

function syncResolve(raw) {
  const normalized = syncNormalizeUrl(raw);
  if (!normalized) return null;
  let u;
  try { u = new URL(normalized); } catch (e) { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const path = u.pathname || '/';
  let kind = 'folder';
  let manifestUrl = '';
  let downloadUrl = '';
  if (/\.enc$/i.test(path)) {
    kind = 'file';
    downloadUrl = u.toString();
    const m = new URL(u.toString());
    m.pathname = path + '.meta.json';
    manifestUrl = m.toString();
  } else if (/\/share\/meta\/?$/i.test(path)) {
    kind = 'manifest';
    manifestUrl = u.toString();
    const d = new URL(u.toString());
    d.pathname = path.replace(/\/share\/meta\/?$/i, '/share/rag_bundle.enc');
    downloadUrl = d.toString();
  } else if (/\.meta\.json$/i.test(path)) {
    kind = 'manifest-file';
    manifestUrl = u.toString();
    const d = new URL(u.toString());
    d.pathname = path.replace(/\.meta\.json$/i, '');
    downloadUrl = d.toString();
  } else {
    const base = u.toString().endsWith('/') ? u.toString() : `${u.toString()}/`;
    manifestUrl = `${base}rag_bundle.enc.meta.json`;
    downloadUrl = `${base}rag_bundle.enc`;
  }
  return { input: u.toString(), kind, manifestUrl, downloadUrl };
}

function baseSummary(meta) {
  if (!meta) return 'нет базы';
  const docs = Number(meta.stats?.docs ?? (Array.isArray(meta.docs) ? meta.docs.length : 0)) || 0;
  const built = meta.built_at ? (formatDay(meta.built_at) || String(meta.built_at)) : 'дата неизвестна';
  return `${built} · ${docs.toLocaleString('ru-RU')} диалогов`;
}

function manifestSummary(m, fallbackSize = 0) {
  const size = Number(m?.size || fallbackSize || 0);
  const mb = size ? ` · ${(size / 1024 / 1024).toFixed(1)} MB` : '';
  if (!m || !m.built_at) {
    return `файл${mb || ' без метаданных'}`;
  }
  const built = formatDay(m.built_at) || String(m.built_at);
  const docs = Number(m.docs || 0).toLocaleString('ru-RU');
  return `${built} · ${docs} диалогов${mb}`;
}

function syncManifestIsNewer(manifest, info) {
  const cur = state.meta || {};
  const seen = state.sync.seen || {};
  const newBuilt = String(manifest?.built_at || '');
  const curBuilt = String(cur.built_at || '');
  if (newBuilt && curBuilt) {
    const a = Date.parse(curBuilt);
    const b = Date.parse(newBuilt);
    if (Number.isFinite(a) && Number.isFinite(b) && b > a) return true;
  } else if (newBuilt && !curBuilt) {
    return true;
  }
  const sha = String(manifest?.sha256 || '');
  if (sha && seen.sha256 && sha !== seen.sha256) return true;
  const size = Number(manifest?.size || 0);
  if (size && Number(seen.size || 0) && size !== Number(seen.size)) return true;
  if (info && info.kind === 'file') {
    const etag = String(manifest?.etag || '');
    if (etag && seen.etag && etag !== seen.etag) return true;
    if (size && !Number(seen.size || 0)) return true;
  }
  return false;
}

async function syncFetchManifest(info) {
  const res = await fetch(info.manifestUrl, { cache: 'no-store', headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (!data || typeof data.size !== 'number') throw new Error('Некорректный манифест бандла');
  return data;
}

async function syncFetchDirectInfo(info) {
  let res;
  try {
    res = await fetch(info.downloadUrl, { method: 'HEAD', cache: 'no-store' });
  } catch (e) {
    res = await fetch(info.downloadUrl, { cache: 'no-store' });
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (res.body) {
    try { await res.body.cancel(); } catch (e) { /* ignore */ }
  }
  const size = Number(res.headers.get('content-length')) || 0;
  const etag = res.headers.get('etag') || '';
  return { size, etag, sha256: '', built_at: '', docs: 0, direct: true };
}

function syncFetchFailure(raw, err, protocol = location.protocol) {
  const target = syncNormalizeUrl(raw);
  const httpsPage = protocol === 'https:';
  const httpTarget = /^http:\/\//i.test(target);
  const message = String(err?.message || err || '').trim();
  const networkish = /Failed to fetch|NetworkError|Load failed|TypeError|Network request failed|ERR_/i.test(message);
  if (httpsPage && httpTarget) {
    return {
      mixed: true,
      network: true,
      text: 'Страница открыта по HTTPS, а Sync URL использует HTTP — браузер блокирует запрос (Mixed Content). Скачайте бандл по прямой ссылке и откройте его ниже через «Обновить из файла».',
    };
  }
  if (networkish) {
    return {
      mixed: false,
      network: true,
      text: 'Не удалось связаться с адресом синхронизации (сеть или CORS). Проверьте, что компьютер и телефон в одной Wi-Fi-сети и раздача запущена. Можно скачать файл по прямой ссылке.',
    };
  }
  return { mixed: false, network: false, text: `Не удалось проверить обновление: ${message || 'неизвестная ошибка'}` };
}

function setSyncStatus(text) {
  state.sync.status = text || '';
  renderSyncPanel();
}

function setUpdateError(text) {
  const el = $('#updateError');
  if (!el) return;
  el.textContent = text || '';
  el.hidden = !text;
}

function renderSyncPanel() {
  const urlInput = $('#syncUrl');
  if (urlInput && document.activeElement !== urlInput) urlInput.value = state.sync.url || '';
  const onOpen = $('#syncOnOpen');
  if (onOpen) onOpen.checked = !!state.sync.checkOnOpen;
  const statusEl = $('#syncStatus');
  if (statusEl) {
    statusEl.textContent = state.sync.status
      || (state.sync.url ? 'Нажмите «Проверить обновление»' : 'Sync URL не задан');
  }
  const pill = $('#syncPill');
  if (pill) {
    let label = '—';
    let color = '';
    if (state.sync.busy) { label = 'проверка…'; }
    else if (state.sync.update) { label = 'есть обновление'; color = 'var(--ok)'; }
    else if (state.sync.fallback) { label = 'Mixed Content'; color = 'var(--danger)'; }
    else if (state.sync.error) { label = 'ошибка'; color = 'var(--danger)'; }
    else if (state.sync.url) { label = 'готово'; color = 'var(--ok)'; }
    pill.textContent = label;
    pill.style.color = color;
  }
  const banner = $('#updateBanner');
  if (banner) {
    banner.hidden = !state.sync.update;
    if (state.sync.update) {
      const m = state.sync.update.manifest || {};
      const cmp = $('#updateCompare');
      if (cmp) {
        cmp.textContent = `Сейчас: ${baseSummary(state.meta)} → Новая база: ${manifestSummary(m)}`;
      }
    }
  }
  const fallback = $('#syncFallback');
  if (fallback) {
    fallback.hidden = !state.sync.fallback;
    const txt = $('#syncFallbackText');
    if (txt) txt.textContent = state.sync.fallback || '';
    const link = $('#syncFallbackLink');
    if (link) {
      const target = state.sync.fallbackUrl || '';
      link.hidden = !target;
      if (target) link.href = target;
    }
  }
}

function syncPersistUrlFromInput() {
  const input = $('#syncUrl');
  const onOpen = $('#syncOnOpen');
  const normalized = syncNormalizeUrl(input ? input.value : state.sync.url);
  state.sync.url = normalized;
  if (onOpen) state.sync.checkOnOpen = !!onOpen.checked;
  try {
    if (normalized) localStorage.setItem(LS.syncUrl, normalized);
    else localStorage.removeItem(LS.syncUrl);
    localStorage.setItem(LS.syncOnOpen, state.sync.checkOnOpen ? '1' : '0');
  } catch (e) { /* ignore */ }
  if (input && normalized) input.value = normalized;
}

function syncSaveConfig() {
  syncPersistUrlFromInput();
  state.sync.update = null;
  state.sync.fallback = '';
  state.sync.fallbackUrl = '';
  state.sync.error = '';
  state.sync.status = state.sync.url ? 'Адрес сохранён' : 'Sync URL не задан';
  renderSyncPanel();
  toast(state.sync.url ? 'Sync URL сохранён' : 'Sync URL очищен');
}

async function syncCheckUpdate(opts = {}) {
  if (state.sync.busy) return;
  const input = $('#syncUrl');
  if (input && String(input.value || '').trim() !== String(state.sync.url || '')) {
    syncPersistUrlFromInput();
  }
  const raw = state.sync.url || (input ? input.value : '');
  const info = syncResolve(raw);
  state.sync.error = '';
  state.sync.fallback = '';
  state.sync.fallbackUrl = '';
  state.sync.update = null;
  if (!info) {
    state.sync.status = 'Укажите корректный Sync URL (http/https)';
    renderSyncPanel();
    if (!opts.silent) toast('Укажите корректный Sync URL', 3200);
    return;
  }
  if (location.protocol === 'https:' && /^http:\/\//i.test(info.input)) {
    const failure = syncFetchFailure(info.input, new TypeError('Mixed Content'));
    state.sync.error = failure.text;
    state.sync.fallback = failure.text;
    state.sync.fallbackUrl = info.downloadUrl;
    state.sync.status = 'Проверка недоступна из HTTPS — скачайте файл по ссылке';
    renderSyncPanel();
    if (!opts.silent) toast('Mixed Content: откройте ссылку для скачивания файла', 4200);
    return;
  }
  state.sync.busy = true;
  setSyncStatus('Проверяю обновление…');
  renderSyncPanel();
  try {
    const manifest = info.kind === 'file'
      ? await syncFetchDirectInfo(info)
      : await syncFetchManifest(info);
    if (
      info.kind === 'file'
      && !manifest.built_at
      && !manifest.sha256
      && !state.sync.seen.size
      && !state.sync.seen.etag
    ) {
      state.sync.seen = {
        built_at: String(state.meta?.built_at || ''),
        sha256: '',
        size: Number(manifest.size || 0),
        etag: String(manifest.etag || ''),
      };
      persistSyncSeen();
    }
    const newer = syncManifestIsNewer(manifest, info);
    if (newer) {
      state.sync.update = { manifest, downloadUrl: info.downloadUrl, manifestUrl: info.manifestUrl, kind: info.kind };
      state.sync.status = `Доступна свежая база: ${manifestSummary(manifest)}`;
    } else {
      state.sync.seen = {
        built_at: String(manifest.built_at || state.meta?.built_at || ''),
        sha256: String(manifest.sha256 || ''),
        size: Number(manifest.size || state.sync.seen.size || 0),
        etag: String(manifest.etag || state.sync.seen.etag || ''),
      };
      persistSyncSeen();
      state.sync.status = `База актуальна: ${manifestSummary(manifest)}`;
      if (!opts.silent) toast('Обновлений нет');
    }
  } catch (e) {
    const failure = syncFetchFailure(raw, e);
    state.sync.error = failure.text;
    if (failure.network) {
      state.sync.fallback = failure.text;
      state.sync.fallbackUrl = info.downloadUrl;
      state.sync.status = failure.mixed
        ? 'Проверка недоступна из HTTPS — скачайте файл по ссылке'
        : 'Проверка недоступна — скачайте файл по ссылке';
    } else {
      state.sync.status = failure.text;
    }
    if (!opts.silent) {
      toast(failure.mixed ? 'Mixed Content: откройте ссылку для скачивания файла' : 'Не удалось проверить обновление', 4200);
    }
  } finally {
    state.sync.busy = false;
    renderSyncPanel();
  }
}

async function applyBaseUpdate() {
  const upd = state.sync.update;
  if (!upd) { toast('Сначала проверьте обновление'); return; }
  const pwdEl = $('#syncPassword');
  const password = pwdEl ? pwdEl.value : '';
  if (!password) {
    setUpdateError('Введите пароль бандла');
    if (pwdEl) pwdEl.focus();
    return;
  }
  const btn = $('#applyUpdate');
  if (btn) btn.disabled = true;
  setUpdateError('');
  state.sync.error = '';
  state.sync.fallback = '';
  state.compareFrom = null;
  setSyncStatus('Скачиваю свежий бандл…');
  try {
    const res = await fetch(upd.downloadUrl, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buffer = await res.arrayBuffer();
    setSyncStatus('Расшифровка и замена базы…');
    state.updatingBase = true;
    await call('unlock', { buffer, password }, [buffer]);
    const m = upd.manifest || {};
    state.sync.seen = {
      built_at: m.built_at || '',
      sha256: m.sha256 || '',
      size: Number(m.size || buffer.byteLength || 0),
      etag: m.etag || '',
    };
    persistSyncSeen();
    state.sync.update = null;
    if (pwdEl) pwdEl.value = '';
    state.sync.status = `База обновлена: ${manifestSummary(m, buffer.byteLength)}`;
    renderSyncPanel();
  } catch (e) {
    state.updatingBase = false;
    const failure = syncFetchFailure(upd.downloadUrl, e);
    if (failure.network) {
      state.sync.fallback = failure.text;
      state.sync.fallbackUrl = upd.downloadUrl;
      state.sync.error = failure.text;
      setUpdateError(failure.text);
    } else {
      setUpdateError(e?.message || String(e));
    }
    state.sync.status = 'Обновление не применено';
    renderSyncPanel();
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ---------- Загрузка бандла ---------- */

let selectedFile = null;

function setFile(file) {
  selectedFile = file;
  $('#fileName').textContent = `${file.name} · ${(file.size / 1024 / 1024).toFixed(1)} MB`;
  const cmp = $('#fileCompare');
  if (cmp) {
    if (state.meta) {
      cmp.hidden = false;
      cmp.textContent = `Сейчас: ${baseSummary(state.meta)} → Новый файл: ${file.name} · ${(file.size / 1024 / 1024).toFixed(1)} MB (данные появятся после пароля)`;
    } else {
      cmp.hidden = true;
    }
  }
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
    state.compareFrom = null;
    $('#password').value = '';
    $('#fileName').textContent = '';
    const cmp = $('#fileCompare');
    if (cmp) { cmp.hidden = true; cmp.textContent = ''; }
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

  // Агент
  $('#agentMode').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-agent-mode]');
    if (btn && !state.agent.running) agentSetMode(btn.dataset.agentMode);
  });
  $('#agentNewChat').addEventListener('click', agentNewChat);
  $('#agentSettingsBtn').addEventListener('click', agentOpenSettings);
  $('#agentSend').addEventListener('click', () => agentSend());
  $('#agentStop').addEventListener('click', agentStop);
  const agentInput = $('#agentInput');
  agentInput.addEventListener('input', agentPrepareInput);
  agentInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      agentSend();
    }
  });
  $('#agentFeed').addEventListener('click', (e) => {
    const stepBtn = e.target.closest('[data-step-toggle]');
    if (stepBtn) {
      const stepEl = stepBtn.closest('.agent-step');
      const turn = agentTurnById(stepEl?.closest('[data-turn]')?.dataset.turn);
      const step = turn && stepEl ? turn.stepMap.get(stepEl.dataset.step) : null;
      if (step) {
        step.open = !step.open;
        agentUpdateStep(turn, step);
      }
      return;
    }
    const toolBtn = e.target.closest('[data-tool-toggle]');
    if (toolBtn) {
      const stepEl = toolBtn.closest('.agent-step');
      const turn = agentTurnById(stepEl?.closest('[data-turn]')?.dataset.turn);
      const step = turn && stepEl ? turn.stepMap.get(stepEl.dataset.step) : null;
      const tool = step ? step.toolMap.get(toolBtn.dataset.toolToggle) : null;
      if (tool) {
        tool.open = !tool.open;
        agentUpdateTool(step, tool);
      }
      return;
    }
    const cite = e.target.closest('[data-agent-cite]');
    if (cite) {
      const turn = agentTurnById(cite.closest('[data-turn]')?.dataset.turn);
      agentOpenSource(turn, cite.dataset.agentCite, cite.dataset.doc || '', cite.dataset.ci || '');
      return;
    }
    const src = e.target.closest('[data-agent-source]');
    if (src) {
      const turn = agentTurnById(src.closest('[data-turn]')?.dataset.turn);
      agentOpenSource(turn, src.dataset.agentSource, src.dataset.doc || '', src.dataset.ci || '');
      return;
    }
    const action = e.target.closest('[data-agent-action]');
    if (action) {
      const turn = agentTurnById(action.dataset.turn);
      agentHandleAction(action.dataset.agentAction, turn);
    }
  });

  // Настройки агента
  $('#agentProvider').addEventListener('change', (e) => {
    const gemini = e.target.value !== 'openai';
    const base = $('#agentBaseUrl');
    if (base) base.placeholder = gemini ? DEFAULT_GEMINI_BASE : 'https://api.openai.com/v1';
    const hint = $('#agentBaseHint');
    if (hint) {
      hint.textContent = gemini
        ? 'Для Gemini можно оставить пустым — используется официальный адрес.'
        : 'Полный базовый URL OpenAI-совместимого API, например https://api.openai.com/v1.';
    }
  });
  $('#agentLimitPreset').addEventListener('change', agentRenderLimitsInfo);
  $('#agentSaveSettings').addEventListener('click', agentSaveSettings);
  $('#agentForgetKey').addEventListener('click', agentForgetKey);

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
    state.compareFrom = state.meta ? baseSummary(state.meta) : null;
    $('#fileName').textContent = '';
    const cmp = $('#fileCompare');
    if (cmp) { cmp.hidden = true; cmp.textContent = ''; }
    $('#fileInput').value = '';
    showView('setup');
    setSetupStatus('Выберите новый rag_bundle.enc', false);
  });
  $('#setupBack').addEventListener('click', () => {
    state.compareFrom = null;
    showView(state.prevView || 'search');
  });

  // Синхронизация и обновления
  const syncUrlInput = $('#syncUrl');
  if (syncUrlInput) {
    syncUrlInput.addEventListener('change', () => {
      syncPersistUrlFromInput();
      state.sync.update = null;
      state.sync.fallback = '';
      state.sync.error = '';
      state.sync.status = state.sync.url ? 'Адрес сохранён' : 'Sync URL не задан';
      renderSyncPanel();
    });
    syncUrlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); syncPersistUrlFromInput(); void syncCheckUpdate(); }
    });
  }
  const syncOnOpen = $('#syncOnOpen');
  if (syncOnOpen) {
    syncOnOpen.addEventListener('change', () => {
      state.sync.checkOnOpen = !!syncOnOpen.checked;
      try { localStorage.setItem(LS.syncOnOpen, state.sync.checkOnOpen ? '1' : '0'); } catch (e) { /* ignore */ }
    });
  }
  const syncSave = $('#syncSave');
  if (syncSave) syncSave.addEventListener('click', syncSaveConfig);
  const checkUpdate = $('#checkUpdate');
  if (checkUpdate) checkUpdate.addEventListener('click', () => { void syncCheckUpdate(); });
  const applyUpdate = $('#applyUpdate');
  if (applyUpdate) applyUpdate.addEventListener('click', () => { void applyBaseUpdate(); });
  const syncPassword = $('#syncPassword');
  if (syncPassword) {
    syncPassword.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); void applyBaseUpdate(); }
    });
  }
  const syncFallbackLink = $('#syncFallbackLink');
  if (syncFallbackLink) {
    syncFallbackLink.addEventListener('click', () => {
      if (!state.sync.fallbackUrl) syncFallbackLink.href = '#';
    });
  }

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
  sync: {
    resolve: syncResolve,
    failure: syncFetchFailure,
    isNewer: syncManifestIsNewer,
    summary: baseSummary,
    manifestSummary,
    check: syncCheckUpdate,
    apply: applyBaseUpdate,
    render: renderSyncPanel,
  },
  agent: {
    state: state.agent,
    settings: settings.agent,
    run: (text) => agentSend(text),
    stop: agentStop,
    reset: agentNewChat,
    retry: agentRetry,
    setMode: agentSetMode,
    openSettings: agentOpenSettings,
    saveSettings: agentSaveSettings,
    configure: (patch = {}) => {
      if (patch && typeof patch === 'object') Object.assign(settings.agent, patch);
      persistAgentSettings();
      agentRenderSettings();
      agentRenderBadges();
    },
    contract: () => getAgentContract(),
    loadContract: agentEnsureContract,
    turnResult: (turnId) => {
      const turn = agentTurnById(turnId);
      return turn ? agentTurnResult(turn) : null;
    },
    trace: (turnId) => buildTrace(agentTurnResult(agentTurnById(turnId) || {})),
    markdown: (turnId) => exportAgentMarkdown(agentTurnResult(agentTurnById(turnId) || {})),
  },
};


