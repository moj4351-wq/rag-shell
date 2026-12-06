/* UI-слой PWA: поиск, настройки, просмотр диалогов, RAG по API. */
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
};

const state = {
  meta: null,
  stats: null,
  results: [],
  picked: new Set(),
  mode: 'hybrid',
  acc: 'all',
  view: 'search',
  lastQuery: '',
  searchId: 0,
  modelReady: false,
  modelStatus: 'не загружена',
  apiAbort: null,
};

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
  try { return JSON.parse(raw) ?? { ...API_DEFAULT }; } catch (e) { return { ...API_DEFAULT }; }
}

const settings = {
  u: loadJson(LS.u, {}),
  backend: localStorage.getItem(LS.backend) || 'wasm',
  api: loadApi(),
};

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
    case 'doc': {
      const p = pending.get(msg.id);
      if (p) { pending.delete(msg.id); p.resolve(msg); }
      break;
    }
    case 'status': {
      const p = pending.get(msg.id);
      if (p) { pending.delete(msg.id); p.resolve(msg); }
      break;
    }
    case 'unlocked':
    case 'loaded': {
      const p = pending.get(msg.id);
      if (p) { pending.delete(msg.id); p.resolve(msg); }
      applyMeta(msg.meta);
      toast('База открыта');
      showView('search');
      break;
    }
    case 'cleared': {
      const p = pending.get(msg.id);
      if (p) { pending.delete(msg.id); p.resolve(msg); }
      location.reload();
      break;
    }
    case 'warm-done': {
      const p = pending.get(msg.id);
      if (p) { pending.delete(msg.id); p.resolve(msg); }
      toast('Модель готова');
      break;
    }
    case 'unloaded': {
      const p = pending.get(msg.id);
      if (p) { pending.delete(msg.id); p.resolve(msg); }
      break;
    }
    case 'model-status': {
      const p = pending.get(msg.id);
      if (p) { pending.delete(msg.id); p.resolve(msg); }
      break;
    }
    case 'stage':
      setSetupStatus(msg.text, true);
      break;
    case 'model-stage':
      state.modelStatus = msg.text;
      renderModelStatus();
      break;
    case 'model-progress': {
      const pct = msg.total ? Math.round(msg.loaded / msg.total * 100) : 0;
      state.modelStatus = `загрузка ${pct}% · ${msg.file || ''}`;
      renderModelStatus();
      break;
    }
    case 'model-ready':
      state.modelReady = true;
      state.modelStatus = `готова · ${msg.backend.toUpperCase()}`;
      renderModelStatus();
      break;
    case 'backend-fallback':
      settings.backend = msg.backend || 'wasm';
      saveSettings();
      if ($('#backend')) $('#backend').value = settings.backend;
      toast(`WebGPU недоступен: ${msg.reason}. Использую WASM.`, 5000);
      break;
    case 'error': {
      const p = msg.forId ? pending.get(msg.forId) : null;
      if (p) { pending.delete(msg.forId); p.reject(new Error(msg.text)); }
      else { toast(msg.text, 4000); setSetupStatus(msg.text, false); }
      break;
    }
  }
};

/* ---------- Инициализация ---------- */

async function boot() {
  registerSw();
  wireUi();
  try {
    const status = await call('status');
    if (status.exists) {
      await call('load');
    } else {
      showView('setup');
      setSetupStatus('База ещё не загружена на это устройство', false);
    }
  } catch (e) {
    showView('setup');
    setSetupStatus(e.message, false);
  }
}

function registerSw() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

/* ---------- Навигация ---------- */

function showView(name) {
  state.view = name;
  $('#viewSetup').hidden = name !== 'setup';
  $('#viewSearch').hidden = name !== 'search';
  $('#viewSettings').hidden = name !== 'settings';
  $$('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  if (name === 'settings') renderSettings();
  if (name === 'search') $('#q').focus();
}

/* ---------- Мета ---------- */

function applyMeta(meta) {
  state.meta = meta;
  state.stats = meta.stats;
  state.picked.clear();
  renderStatusChip();
  renderFilters();
  renderSettings();
  updateRagbar();
  $('#brandSub').textContent = `${meta.stats.docs.toLocaleString('ru-RU')} диалогов · ${meta.stats.chunks.toLocaleString('ru-RU')} фрагментов`;
}

function renderStatusChip() {
  const chip = $('#statusChip');
  if (!state.meta) {
    chip.textContent = 'база не загружена';
    chip.className = 'chip muted';
    return;
  }
  chip.textContent = `${state.meta.stats.docs.toLocaleString('ru-RU')} диалогов`;
  chip.className = 'chip';
}

function renderFilters() {
  const box = $('#filters');
  if (!state.meta) { box.innerHTML = ''; return; }
  const counts = {};
  for (const d of state.meta.docs) counts[d.acc] = (counts[d.acc] || 0) + 1;
  const parts = [`<button data-acc="all" class="${state.acc === 'all' ? 'active' : ''}">Все</button>`];
  for (const acc of Object.keys(state.meta.accounts).sort()) {
    parts.push(`<button data-acc="${acc}" class="${state.acc === acc ? 'active' : ''}">${acc} · ${counts[acc] || 0}</button>`);
  }
  box.innerHTML = parts.join('');
}

function renderModelStatus() {
  const el = $('#modelStatus');
  if (el) el.textContent = state.modelStatus;
}

/* ---------- Поиск ---------- */

let searchTimer = null;

function scheduleSearch() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 280);
}

async function runSearch() {
  const q = $('#q').value.trim();
  state.lastQuery = q;
  if (!q) {
    state.results = [];
    renderResults();
    return;
  }
  if (!state.meta) return;
  const id = ++state.searchId;
  $('#searchTime').textContent = '';
  $('#resultInfo').textContent = 'Ищу…';
  try {
    const res = await call('search', {
      query: q,
      mode: state.mode,
      acc: state.acc,
      backend: settings.backend,
    });
    if (id !== state.searchId) return;
    state.results = res.items;
    state.lastDebug = res.timings || null;
    state.picked.clear();
    updateRagbar();
    $('#searchTime').textContent = `${Math.round(res.ms)} мс`;
    renderResults();
  } catch (e) {
    if (id === state.searchId) {
      $('#resultInfo').textContent = e.message;
      toast(e.message, 4000);
    }
  }
}

function highlight(text, query) {
  let html = escapeHtml(text);
  const tokens = [...new Set((query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) || []))].filter((t) => t.length > 1);
  for (const t of tokens) {
    const re = new RegExp(escapeReg(escapeHtml(t)), 'gi');
    html = html.replace(re, (m) => `<mark>${m}</mark>`);
  }
  return html;
}

function escapeReg(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function renderResults() {
  const box = $('#results');
  const empty = $('#emptyState');
  const q = state.lastQuery;
  if (!state.results.length) {
    box.innerHTML = '';
    empty.hidden = false;
    $('#resultInfo').textContent = q ? 'Ничего не найдено' : 'Введите запрос';
    return;
  }
  empty.hidden = true;
  $('#resultInfo').textContent = `Найдено: ${state.results.length} диалогов`;
  box.innerHTML = state.results.map((r) => {
    const d = state.meta.docs[r.doc];
    const date = d.mt ? new Date(d.mt).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
    const picked = state.picked.has(r.doc) ? ' picked' : '';
    return `
      <article class="result${picked}" data-doc="${r.doc}">
        <label class="pick"><input type="checkbox" data-pick="${r.doc}" ${state.picked.has(r.doc) ? 'checked' : ''}></label>
        <div class="body">
          <div class="head">
            <span class="badge">${d.acc}</span>
            <h3>${escapeHtml(d.title)}</h3>
          </div>
          <div class="sub">${date}${r.count > 1 ? ` · ${r.count} фрагм.` : ''}</div>
          <p class="snippet">${highlight(r.snippet, q)}</p>
          <div class="actions">
            <button class="open" data-open="${r.doc}">Открыть в AI Studio</button>
            <button data-expand="${r.doc}">Показать диалог</button>
          </div>
        </div>
      </article>`;
  }).join('');
}

function updateRagbar() {
  const bar = $('#ragbar');
  bar.hidden = state.picked.size === 0;
  $('#ragCount').textContent = `Выбрано: ${state.picked.size}`;
}

function togglePick(doc, checked) {
  if (checked) state.picked.add(doc); else state.picked.delete(doc);
  const card = $(`.result[data-doc="${doc}"]`);
  if (card) card.classList.toggle('picked', checked);
  updateRagbar();
}

/* ---------- Ссылки ---------- */

function uIndexFor(doc) {
  const override = settings.u[doc.acc];
  return Number.isInteger(override) ? override : doc.u;
}

function studioLink(doc) {
  const u = uIndexFor(doc);
  return `https://aistudio.google.com${u > 0 ? `/u/${u}` : ''}/prompts/${doc.fid}`;
}

/* ---------- Просмотр диалога ---------- */

async function openDoc(docIndex) {
  const d = state.meta.docs[docIndex];
  if (!d) return;
  openModal(`
    <header>
      <h3>${escapeHtml(d.title)}</h3>
      <button class="close" data-close>×</button>
    </header>
    <div class="sub" style="color:var(--muted);font-size:12px;margin-bottom:12px">
      ${d.acc} · ${d.chars.toLocaleString('ru-RU')} символов ·
      <a href="${studioLink(d)}" target="_blank" rel="noopener" style="color:var(--accent)">открыть в AI Studio</a>
    </div>
    <div class="doc-text" id="docText">Загрузка…</div>
  `);
  try {
    const res = await call('doc', { doc: docIndex });
    $('#docText').innerHTML = renderMarkdown(res.text);
  } catch (e) {
    $('#docText').textContent = e.message;
  }
}

/* ---------- Markdown ---------- */

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderMarkdown(text) {
  const blocks = [];
  let src = String(text).replace(/```([\w+-]*)\n?([\s\S]*?)```/g, (m, lang, code) => {
    blocks.push(`<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`);
    return `\u0000${blocks.length - 1}\u0000`;
  });
  src = escapeHtml(src);
  src = src.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  src = src.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  src = src.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  src = src.replace(/\n{2,}/g, '</p><p>');
  src = src.replace(/\n/g, '<br>');
  src = `<p>${src}</p>`;
  src = src.replace(/\u0000(\d+)\u0000/g, (m, i) => blocks[Number(i)]);
  return src;
}

/* ---------- Модальные окна ---------- */

function openModal(html) {
  $('#modalBody').innerHTML = html;
  $('#modal').hidden = false;
  document.body.style.overflow = 'hidden';
}

function closeModal() {
  $('#modal').hidden = true;
  $('#modalBody').innerHTML = '';
  document.body.style.overflow = '';
  if (state.apiAbort) { state.apiAbort.abort(); state.apiAbort = null; }
}

/* ---------- RAG ---------- */

function buildContext() {
  const items = [...state.picked].map((docIndex) => state.results.find((r) => r.doc === docIndex)).filter(Boolean);
  return items.map((r, i) => {
    const d = state.meta.docs[r.doc];
    return `[${i + 1}] ${d.title} (${d.acc})\n${r.chunk || r.snippet}`;
  }).join('\n\n---\n\n').slice(0, 12000);
}

function openRag() {
  const context = buildContext();
  const tokens = Math.round(context.length / 3.2);
  openModal(`
    <header>
      <h3>Вопрос по выбранным фрагментам</h3>
      <button class="close" data-close>×</button>
    </header>
    <div class="field">
      <label>Контекст — можно отредактировать перед отправкой (${context.length.toLocaleString('ru-RU')} симв. ≈ ${tokens} токенов)</label>
      <textarea class="rag-context" id="ragContext">${escapeHtml(context)}</textarea>
    </div>
    <div class="field">
      <label for="ragQuestion">Вопрос</label>
      <input id="ragQuestion" placeholder="Что я уже знаю про…?">
    </div>
    <button class="primary" id="ragSend" style="width:100%">Отправить в нейросеть</button>
    <div class="rag-answer" id="ragAnswer"></div>
    <div class="sources" id="ragSources"></div>
  `);
  setTimeout(() => $('#ragQuestion')?.focus(), 50);
}

function apiConfig() {
  return settings.api;
}

function systemPrompt() {
  return 'Ты — ассистент по личному архиву диалогов пользователя. Отвечай только по предоставленным фрагментам, '
    + 'кратко и по делу, на русском языке. Если в фрагментах нет ответа — так и скажи. '
    + 'Ссылайся на фрагменты в формате [1], [2].';
}

async function sendRag() {
  const cfg = apiConfig();
  if (!cfg.key) { toast('Сначала укажите API-ключ в настройках'); return; }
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
    if (e.name !== 'AbortError') answerBox.innerHTML = `<span style="color:var(--danger)">${escapeHtml(e.message)}</span>`;
  } finally {
    btn.disabled = false;
    state.apiAbort = null;
  }
}

function renderSources() {
  const items = [...state.picked].map((i) => state.results.find((r) => r.doc === i)).filter(Boolean);
  $('#ragSources').innerHTML = items.map((r, i) => {
    const d = state.meta.docs[r.doc];
    return `<a href="${studioLink(d)}" target="_blank" rel="noopener">[${i + 1}] ${escapeHtml(d.title)} — ${d.acc}</a>`;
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

function renderSettings() {
  if (!state.meta) {
    $('#uOverrides').innerHTML = '<p class="hint">База не загружена.</p>';
    $('#dbStats').innerHTML = '';
    return;
  }
  const accs = Object.entries(state.meta.accounts);
  $('#uOverrides').innerHTML = accs.map(([acc, info]) => {
    const value = settings.u[acc] ?? info.u;
    return `
      <div class="acc-row">
        <div class="name">${acc}<small>u=${info.u ?? '—'}</small></div>
        <input type="number" min="0" max="9" step="1" data-u="${acc}" value="${value}">
      </div>`;
  }).join('');

  const st = state.meta.stats;
  const size = (st.chars / 1024 / 1024).toFixed(1);
  $('#dbStats').innerHTML = `
    <div class="kv"><span>Диалогов</span><b>${st.docs.toLocaleString('ru-RU')}</b></div>
    <div class="kv"><span>Фрагментов</span><b>${st.chunks.toLocaleString('ru-RU')}</b></div>
    <div class="kv"><span>Текста</span><b>${size} MB</b></div>
    <div class="kv"><span>Собрано</span><b>${state.meta.built_at || '—'}</b></div>
    <div class="kv"><span>Модель</span><b>${state.meta.model}</b></div>
  `;

  $('#backend').value = settings.backend;
  $('#apiPreset').value = settings.api.preset;
  $('#apiBase').value = settings.api.base || '';
  $('#apiModel').value = settings.api.model || '';
  $('#apiKey').value = settings.api.key || '';
  $('#apiRemember').checked = localStorage.getItem(LS.apiRemember) === '1';
  $('#baseUrlField').hidden = settings.api.preset === 'gemini';
  renderModelStatus();
}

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
  localStorage.setItem(LS.u, JSON.stringify(settings.u));
  localStorage.setItem(LS.backend, settings.backend);
  persistApi();
}

/* ---------- События ---------- */

function wireUi() {
  $$('#tabs button').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.view === 'search' && !state.meta) { showView('setup'); return; }
    showView(b.dataset.view);
  }));

  $('#q').addEventListener('input', scheduleSearch);
  $('#clearQ').addEventListener('click', () => {
    $('#q').value = '';
    state.results = [];
    renderResults();
    $('#q').focus();
  });

  $('#modes').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mode]');
    if (!btn) return;
    state.mode = btn.dataset.mode;
    $$('#modes button').forEach((b) => b.classList.toggle('active', b === btn));
    if ($('#q').value.trim()) runSearch();
  });

  $('#filters').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-acc]');
    if (!btn) return;
    state.acc = btn.dataset.acc;
    renderFilters();
    if ($('#q').value.trim()) runSearch();
  });

  $('#results').addEventListener('click', (e) => {
    const pick = e.target.closest('input[data-pick]');
    if (pick) { togglePick(Number(pick.dataset.pick), pick.checked); return; }
    const open = e.target.closest('button[data-open]');
    if (open) {
      const d = state.meta.docs[Number(open.dataset.open)];
      window.open(studioLink(d), '_blank', 'noopener');
      return;
    }
    const expand = e.target.closest('button[data-expand]');
    if (expand) openDoc(Number(expand.dataset.expand));
  });

  $('#pickTop').addEventListener('click', () => {
    state.picked.clear();
    for (const r of state.results.slice(0, 5)) state.picked.add(r.doc);
    renderResults();
    updateRagbar();
  });

  $('#askBtn').addEventListener('click', openRag);

  $('#modal').addEventListener('click', (e) => {
    if (e.target.id === 'modal' || e.target.closest('[data-close]')) closeModal();
    if (e.target.id === 'ragSend') sendRag();
  });

  $('#modal').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeModal();
    if (e.key === 'Enter' && e.target.id === 'ragQuestion') { e.preventDefault(); sendRag(); }
  });

  $('#drop').addEventListener('click', () => $('#fileInput').click());
  $('#drop').addEventListener('dragover', (e) => { e.preventDefault(); $('#drop').classList.add('hover'); });
  $('#drop').addEventListener('dragleave', () => $('#drop').classList.remove('hover'));
  $('#drop').addEventListener('drop', (e) => {
    e.preventDefault();
    $('#drop').classList.remove('hover');
    const file = e.dataTransfer.files[0];
    if (file) setFile(file);
  });
  $('#fileInput').addEventListener('change', (e) => {
    if (e.target.files[0]) setFile(e.target.files[0]);
  });

  $('#unlockBtn').addEventListener('click', unlockBundle);

  $('#backend').addEventListener('change', (e) => {
    settings.backend = e.target.value;
    saveSettings();
    state.modelReady = false;
    state.modelStatus = 'не загружена';
    renderModelStatus();
    worker.postMessage({ type: 'reset-webgpu' });
  });

  $('#apiPreset').addEventListener('change', (e) => {
    settings.api.preset = e.target.value;
    $('#baseUrlField').hidden = e.target.value === 'gemini';
    if (e.target.value === 'gemini' && !settings.api.model.startsWith('gemini')) {
      settings.api.model = 'gemini-2.5-flash';
      $('#apiModel').value = settings.api.model;
    }
  });

  $('#saveApi').addEventListener('click', () => {
    settings.api.base = $('#apiBase').value.trim();
    settings.api.model = $('#apiModel').value.trim();
    settings.api.key = $('#apiKey').value.trim();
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

  $('#warmModel').addEventListener('click', async () => {
    toast('Загружаю модель…');
    try {
      await call('warm', { backend: settings.backend });
    } catch (e) { toast(e.message, 4000); }
  });

  $('#unloadModel').addEventListener('click', async () => {
    try {
      await call('unload');
      state.modelReady = false;
      state.modelStatus = 'не загружена';
      renderModelStatus();
      toast('Модель выгружена, память освобождена');
    } catch (e) { toast(e.message, 4000); }
  });

  $('#reloadBtn').addEventListener('click', () => {
    showView('setup');
    setSetupStatus('Выберите новый rag_bundle.enc', false);
  });

  $('#clearBtn').addEventListener('click', async () => {
    if (!confirm('Удалить базу и настройки на этом устройстве?')) return;
    await call('clear');
  });

  document.addEventListener('click', (e) => {
    const u = e.target.closest('input[data-u]');
    if (u) return;
  });

  $('#uOverrides').addEventListener('change', (e) => {
    const input = e.target.closest('input[data-u]');
    if (!input) return;
    const value = Number(input.value);
    if (!Number.isInteger(value) || value < 0 || value > 9) return;
    settings.u[input.dataset.u] = value;
    saveSettings();
    toast(`acc ${input.dataset.u.slice(3)} → /u/${value}/`);
  });
}

let selectedFile = null;

function setFile(file) {
  selectedFile = file;
  $('#fileName').textContent = `${file.name} · ${(file.size / 1024 / 1024).toFixed(1)} MB`;
  setSetupStatus('Файл выбран, введите пароль', false);
}

function setSetupStatus(text, busy) {
  const el = $('#setupStatus');
  if (!el) return;
  el.textContent = text || '';
  const bar = $('#progressBar');
  if (bar) bar.style.width = busy ? '65%' : '0%';
  if (!busy) setTimeout(() => { if (bar) bar.style.width = '0%'; }, 400);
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
  } catch (e) {
    setSetupStatus(e.message, false);
  } finally {
    btn.disabled = false;
  }
}

async function testApi() {
  const cfg = { ...settings.api, base: $('#apiBase').value.trim(), model: $('#apiModel').value.trim(), key: $('#apiKey').value.trim(), preset: $('#apiPreset').value };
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

/* ---------- Прочее ---------- */

let toastTimer = null;
function toast(text, ms = 2200) {
  let el = $('.toast');
  if (!el) {
    el = document.createElement('div');
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), ms);
}

boot();

// Отладочный доступ (не содержит секретов, только состояние базы)
window.__airag = { state, studioLink, uIndexFor, settings };
