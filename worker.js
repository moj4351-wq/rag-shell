/* Web Worker: расшифровка контейнера, IndexedDB, лексический и векторный поиск. */
const TRANSFORMERS_CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';
const DB_NAME = 'airag';
const DB_STORE = 'bundle';
const DB_KEY = 'current';

const K1 = 1.2;
const B = 0.75;
const TOKEN_RE = /[\p{L}\p{N}_]+/gu;
const FORMAT_VERSION = 1;
const CHUNK_VER = 2;
const EXPECTED_DIMS = 384;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

let meta = null;
let vecs = null;
let scales = null;
let docIdx = null;
let flags = null;
let bm = null;
let texts = null;          // legacy: массив строк (старый формат IndexedDB)
let textBuf = null;        // ленивое хранение: сырые UTF-8 байты
let textStarts = null;
let textLens = null;
let docChunks = null;

let pipe = null;
let pipeBackend = null;
let pipePromise = null;
let webgpuBroken = false;
const postingsCache = new Map();

function post(msg, transfer) {
  self.postMessage(msg, transfer || []);
}

/* ---------- IndexedDB ---------- */

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readonly');
    const req = tx.objectStore(DB_STORE).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbPut(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(DB_STORE, 'readwrite');
      tx.objectStore(DB_STORE).put(value, key);
    } catch (e) {
      reject(e);
      return;
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Запись в IndexedDB прервана'));
  });
}

async function dbClear() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/* ---------- Расшифровка ---------- */

async function decryptBundle(buffer, password) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 41 || decoder.decode(bytes.subarray(0, 8)) !== 'AIRAG001') {
    throw new Error('Это не файл rag_bundle.enc');
  }
  const dv = new DataView(buffer);
  const iters = dv.getUint32(8, true);
  const salt = buffer.slice(12, 28);
  const iv = buffer.slice(28, 40);
  post({ type: 'stage', text: 'Ключ PBKDF2…' });
  const baseKey = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: iters, hash: 'SHA-256' },
    baseKey, { name: 'AES-GCM', length: 256 }, false, ['decrypt']
  );
  post({ type: 'stage', text: 'Расшифровка AES-256-GCM…' });
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, buffer.slice(40));
  } catch (e) {
    throw new Error('Неверный пароль или повреждённый файл');
  }
  post({ type: 'stage', text: 'Распаковка gzip…' });
  const inner = await gunzip(plain);
  return { gz: plain, parsed: parseInner(inner) };
}

async function gunzip(buffer) {
  const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

function parseInner(buf) {
  const dv = new DataView(buf);
  let pos = 0;
  const metaLen = dv.getUint32(pos, true); pos += 4;
  const metaObj = JSON.parse(decoder.decode(new Uint8Array(buf, pos, metaLen)).trimEnd());
  pos += metaLen;
  if (metaObj.version !== FORMAT_VERSION) {
    throw new Error(`Несовместимая версия бандла: ${metaObj.version ?? '?'} (нужна ${FORMAT_VERSION}). Пересоберите rag_bundle.enc.`);
  }
  if (metaObj.dims !== EXPECTED_DIMS) {
    throw new Error(`Несовместимая размерность векторов: ${metaObj.dims} (нужна ${EXPECTED_DIMS}).`);
  }
  if (metaObj.chunk_ver != null && metaObj.chunk_ver !== CHUNK_VER) {
    throw new Error(`Бандл собран другим чанкером (v${metaObj.chunk_ver}, нужен v${CHUNK_VER}). Пересоберите rag_bundle.enc.`);
  }
  const n = metaObj.stats.chunks;
  const dims = metaObj.dims;
  const vec = new Int8Array(buf, pos, n * dims); pos += n * dims;
  const sc = new Float32Array(buf, pos, n); pos += n * 4;
  const di = new Uint32Array(buf, pos, n); pos += n * 4;
  const fl = new Uint8Array(buf, pos, n); pos += n;
  const bmLen = dv.getUint32(pos, true); pos += 4;
  const bmBlob = buf.slice(pos, pos + bmLen); pos += bmLen;
  const count = dv.getUint32(pos, true); pos += 4;
  // Не декодируем десятки тысяч строк сразу: запоминаем смещения и длину,
  // а текст достаём по требованию. Это заметно снижает RAM на телефоне.
  const textStarts = new Uint32Array(count);
  const textLens = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    const ln = dv.getUint32(pos, true); pos += 4;
    textStarts[i] = pos;
    textLens[i] = ln;
    pos += ln;
  }
  return {
    meta: metaObj, vecs: vec, scales: sc, docIdx: di, flags: fl, bm25: bmBlob,
    textBuf: new Uint8Array(buf), textStarts, textLens,
  };
}

function getText(i) {
  if (texts) return texts[i] || '';
  if (!textBuf) return '';
  const start = textStarts[i];
  return decoder.decode(textBuf.subarray(start, start + textLens[i]));
}

/* ---------- BM25 ---------- */

function readVarint(dv, pos) {
  let value = 0, shift = 0, byte;
  do {
    byte = dv.getUint8(pos++);
    value |= (byte & 0x7f) << shift;
    shift += 7;
  } while (byte & 0x80);
  return { value, pos };
}

function parseBm25(blob) {
  const dv = new DataView(blob);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3), dv.getUint8(4));
  if (magic !== 'BM25\u0001') throw new Error('Повреждён лексический индекс');
  const termCount = dv.getUint32(5, true);
  const chunkCount = dv.getUint32(9, true);
  const avgdl = dv.getFloat32(13, true);
  let pos = 17;
  const terms = new Array(termCount);
  const offsets = new Map();
  for (let i = 0; i < termCount; i++) {
    const len = dv.getUint16(pos, true); pos += 2;
    terms[i] = decoder.decode(new Uint8Array(blob, pos, len)); pos += len;
  }
  for (let i = 0; i < termCount; i++) {
    const blockLen = dv.getUint32(pos, true); pos += 4;
    offsets.set(terms[i], pos);
    pos += blockLen;
  }
  const doclens = new Uint16Array(blob.slice(pos, pos + chunkCount * 2));
  return { dv, termCount, chunkCount, avgdl, offsets, doclens };
}

function postingsFor(term) {
  if (postingsCache.has(term)) return postingsCache.get(term);
  const off = bm.offsets.get(term);
  if (off === undefined) {
    postingsCache.set(term, null);
    return null;
  }
  const dv = bm.dv;
  const df = dv.getUint32(off, true);
  const ids = new Uint32Array(df);
  const tfs = new Uint16Array(df);
  let pos = off + 4, idx = 0;
  for (let i = 0; i < df; i++) {
    const d = readVarint(dv, pos); pos = d.pos;
    const t = readVarint(dv, pos); pos = t.pos;
    idx += d.value;
    ids[i] = idx;
    tfs[i] = t.value;
  }
  const result = { df, ids, tfs };
  if (postingsCache.size > 128) postingsCache.clear();
  postingsCache.set(term, result);
  return result;
}

function tokenize(text) {
  return text.toLowerCase().replace(/ё/g, 'е').match(TOKEN_RE) || [];
}

function bm25Scores(tokens) {
  const n = bm.chunkCount;
  const avgdl = bm.avgdl || 1;
  const scores = new Float32Array(n);
  const seen = new Set();
  for (const term of tokens) {
    if (seen.has(term)) continue;
    seen.add(term);
    const p = postingsFor(term);
    if (!p) continue;
    const idf = Math.log(1 + (n - p.df + 0.5) / (p.df + 0.5));
    for (let i = 0; i < p.df; i++) {
      const id = p.ids[i];
      const tf = p.tfs[i];
      const dl = bm.doclens[id] || 1;
      scores[id] += idf * tf * (K1 + 1) / (tf + K1 * (1 - B + B * dl / avgdl));
    }
  }
  return scores;
}

function topChunks(scores, limit) {
  const n = scores.length;
  const heapIdx = [];
  const heapVal = [];
  const push = (i, v) => {
    if (heapIdx.length < limit) {
      heapIdx.push(i); heapVal.push(v);
      let c = heapIdx.length - 1;
      while (c > 0) {
        const p = (c - 1) >> 1;
        if (heapVal[p] <= heapVal[c]) break;
        [heapVal[p], heapVal[c]] = [heapVal[c], heapVal[p]];
        [heapIdx[p], heapIdx[c]] = [heapIdx[c], heapIdx[p]];
        c = p;
      }
    } else if (v > heapVal[0]) {
      heapIdx[0] = i; heapVal[0] = v;
      let c = 0;
      for (;;) {
        const l = c * 2 + 1, r = l + 1;
        let m = c;
        if (l < limit && heapVal[l] < heapVal[m]) m = l;
        if (r < limit && heapVal[r] < heapVal[m]) m = r;
        if (m === c) break;
        [heapVal[m], heapVal[c]] = [heapVal[c], heapVal[m]];
        [heapIdx[m], heapIdx[c]] = [heapIdx[c], heapIdx[m]];
        c = m;
      }
    }
  };
  for (let i = 0; i < n; i++) if (scores[i] > 0) push(i, scores[i]);
  return heapIdx.map((ci, k) => ({ ci, score: heapVal[k] })).sort((a, b) => b.score - a.score);
}

/* ---------- Векторы ---------- */

async function getPipe(backend) {
  if (backend === 'webgpu' && webgpuBroken) throw new Error('WebGPU недоступен');
  if (pipe && pipeBackend === backend) return pipe;
  if (pipePromise && pipePromise.backend === backend) return pipePromise.promise;
  const task = (async () => {
    if (pipe) {
      try { await pipe.dispose(); } catch (e) { /* ignore */ }
      pipe = null;
    }
    if (backend === 'webgpu') {
      if (!navigator.gpu) throw new Error('WebGPU не поддерживается браузером');
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter) throw new Error('WebGPU-адаптер недоступен');
    }
    post({ type: 'model-stage', text: 'Загрузка Transformers.js…' });
    const mod = await import(TRANSFORMERS_CDN);
    const { pipeline, env } = mod;
    env.allowLocalModels = false;
    env.useBrowserCache = true;
    try { env.backends.onnx.wasm.numThreads = Math.min(4, navigator.hardwareConcurrency || 2); } catch (e) { /* ignore */ }
    const options = {
      dtype: backend === 'webgpu' ? 'fp32' : 'q8',
      progress_callback: (p) => {
        if (p && p.status === 'progress' && p.total) {
          post({ type: 'model-progress', loaded: p.loaded, total: p.total, file: p.file });
        }
      },
    };
    if (backend === 'webgpu') options.device = 'webgpu';
    post({ type: 'model-stage', text: `Инициализация e5-small (${backend.toUpperCase()})…` });
    pipe = await pipeline('feature-extraction', 'Xenova/multilingual-e5-small', options);
    pipeBackend = backend;
    post({ type: 'model-ready', backend });
    return pipe;
  })();
  pipePromise = { backend, promise: task };
  try {
    return await task;
  } finally {
    if (pipePromise && pipePromise.promise === task) pipePromise = null;
  }
}

async function embedQuery(text, backend) {
  let p;
  try {
    p = await getPipe(backend);
  } catch (e) {
    if (backend === 'webgpu') {
      webgpuBroken = true;
      post({ type: 'model-stage', text: 'WebGPU недоступен, переключаюсь на WASM…' });
      post({ type: 'backend-fallback', backend: 'wasm', reason: e?.message || 'WebGPU недоступен' });
      p = await getPipe('wasm');
    } else {
      throw e;
    }
  }
  const out = await p('query: ' + text, { pooling: 'mean', normalize: true });
  return Float32Array.from(out.data);
}

function vectorScores(qvec, allowed) {
  const dims = meta.dims;
  const n = vecs.length / dims;
  const scores = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (allowed && !allowed.has(docIdx[i])) continue;
    const base = i * dims;
    let dot = 0;
    for (let d = 0; d < dims; d++) dot += qvec[d] * vecs[base + d];
    scores[i] = dot * scales[i];
  }
  return scores;
}

/* ---------- Выдача ---------- */

function snippetFor(ci, query) {
  const text = getText(ci) || '';
  const lower = text.toLowerCase();
  const needle = query.toLowerCase().trim();
  let at = needle ? lower.indexOf(needle) : -1;
  if (at < 0) {
    const tokens = tokenize(needle);
    for (const t of tokens) {
      at = lower.indexOf(t);
      if (at >= 0) break;
    }
  }
  const radius = 130;
  let start = Math.max(0, at - radius);
  let end = Math.min(text.length, (at < 0 ? 0 : at) + radius * 2);
  if (at < 0) { start = 0; end = Math.min(text.length, 260); }
  let out = text.slice(start, end).replace(/\s+/g, ' ').trim();
  if (start > 0) out = '…' + out;
  if (end < text.length) out += '…';
  return out;
}

function groupDocs(chunks) {
  const byDoc = new Map();
  for (const { ci, score } of chunks) {
    const doc = docIdx[ci];
    const cur = byDoc.get(doc);
    if (!cur) byDoc.set(doc, { doc, score, best: ci, count: 1 });
    else {
      cur.count += 1;
      if (score > cur.score) { cur.score = score; cur.best = ci; }
    }
  }
  return [...byDoc.values()].sort((a, b) => b.score - a.score);
}

function rrf(lists, k = 60) {
  const acc = new Map();
  for (const list of lists) {
    list.forEach((item, rank) => {
      const cur = acc.get(item.ci) || 0;
      acc.set(item.ci, cur + 1 / (k + rank + 1));
    });
  }
  return [...acc.entries()].map(([ci, score]) => ({ ci, score })).sort((a, b) => b.score - a.score);
}

function joinChunks(parts) {
  if (!parts.length) return '';
  let out = parts[0];
  for (let i = 1; i < parts.length; i++) {
    const next = parts[i];
    let overlap = 0;
    const max = Math.min(400, out.length, next.length);
    for (let k = max; k >= 24; k--) {
      if (out.endsWith(next.slice(0, k))) { overlap = k; break; }
    }
    out += overlap ? next.slice(overlap) : '\n\n' + next;
  }
  return out;
}

/* ---------- Поиск ---------- */

async function search({ id, query, mode, acc, backend }) {
  const t0 = performance.now();
  const q = (query || '').trim();
  if (!q) {
    post({ type: 'results', id, items: [], ms: 0, mode });
    return;
  }
  let allowed = null;
  if (acc && acc !== 'all') {
    allowed = new Set();
    meta.docs.forEach((d, i) => { if (d.acc === acc) allowed.add(i); });
  }

  const limit = mode === 'hybrid' ? 120 : 400;
  let chunkHits = [];
  let usedModel = false;
  const timings = {};

  const lexicalList = () => {
    const tokens = tokenize(q);
    const scores = bm25Scores(tokens);
    const candidates = topChunks(scores, 400);
    const qLower = q.toLowerCase();
    for (const item of candidates) {
      if (getText(item.ci).toLowerCase().includes(qLower)) item.score += 0.9;
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates;
  };

  if (mode === 'lexical') {
    let a = performance.now();
    chunkHits = lexicalList();
    timings.lex = performance.now() - a;
  } else if (mode === 'semantic') {
    let a = performance.now();
    const qvec = await embedQuery(q, backend);
    timings.embed = performance.now() - a;
    usedModel = true;
    a = performance.now();
    chunkHits = topChunks(vectorScores(qvec, allowed), limit);
    timings.vec = performance.now() - a;
  } else {
    let a = performance.now();
    const lex = lexicalList();
    timings.lex = performance.now() - a;
    a = performance.now();
    const qvec = await embedQuery(q, backend);
    timings.embed = performance.now() - a;
    usedModel = true;
    a = performance.now();
    const sem = topChunks(vectorScores(qvec, allowed), limit);
    timings.vec = performance.now() - a;
    chunkHits = rrf([sem.slice(0, 100), lex.slice(0, 100)]);
  }

  let a = performance.now();
  if (allowed) chunkHits = chunkHits.filter((h) => allowed.has(docIdx[h.ci]));
  const docs = groupDocs(chunkHits).slice(0, 40);
  const items = docs.map((d) => ({
    doc: d.doc,
    score: d.score,
    best: d.best,
    count: d.count,
    snippet: snippetFor(d.best, q),
    chunk: getText(d.best),
  }));
  timings.render = performance.now() - a;
  post({ type: 'results', id, items, ms: performance.now() - t0, mode, usedModel, timings });
}

/* ---------- Сообщения ---------- */

self.onmessage = async (event) => {
  const msg = event.data || {};
  try {
    switch (msg.type) {
      case 'status': {
        const saved = await dbGet(DB_KEY);
        post({ type: 'status', id: msg.id, exists: !!saved, savedAt: saved?.savedAt || null, meta: saved?.meta || null });
        break;
      }
      case 'unlock': {
        const { gz, parsed } = await decryptBundle(msg.buffer, msg.password);
        post({ type: 'stage', text: 'Сохранение в IndexedDB…' });
        await dbPut(DB_KEY, { gz, meta: parsed.meta, savedAt: Date.now() });
        applyBundle(parsed);
        post({ type: 'unlocked', id: msg.id, meta, stats: meta.stats });
        break;
      }
      case 'load': {
        const saved = await dbGet(DB_KEY);
        if (!saved) throw new Error('База не найдена');
        if (saved.gz) {
          post({ type: 'stage', text: 'Распаковка базы…' });
          applyBundle(parseInner(await gunzip(saved.gz)));
        } else {
          applyBundle(saved.inner ? parseInner(saved.inner) : saved);
        }
        post({ type: 'loaded', id: msg.id, meta, stats: meta.stats });
        break;
      }
      case 'clear': {
        await dbClear();
        meta = vecs = scales = docIdx = flags = bm = texts = docChunks = null;
        textBuf = textStarts = textLens = null;
        post({ type: 'cleared', id: msg.id });
        break;
      }
      case 'search': {
        if (!meta) throw new Error('База не загружена');
        await search(msg);
        break;
      }
      case 'doc': {
        const d = meta.docs[msg.doc];
        if (!d) throw new Error('Диалог не найден');
        const parts = (docChunks[msg.doc] || []).map(getText);
        post({ type: 'doc', id: msg.id, doc: msg.doc, text: joinChunks(parts) });
        break;
      }
      case 'warm': {
        if (msg.backend === 'webgpu') webgpuBroken = false;
        await getPipe(msg.backend || 'wasm');
        post({ type: 'warm-done', id: msg.id });
        break;
      }
      case 'unload': {
        if (pipe) {
          try { await pipe.dispose(); } catch (e) { /* ignore */ }
        }
        pipe = null;
        pipeBackend = null;
        pipePromise = null;
        post({ type: 'unloaded', id: msg.id });
        break;
      }
      case 'model-status': {
        post({ type: 'model-status', id: msg.id, ready: !!pipe, backend: pipeBackend });
        break;
      }
      case 'reset-webgpu': {
        webgpuBroken = false;
        break;
      }
      default:
        post({ type: 'error', text: 'Неизвестная команда: ' + msg.type });
    }
  } catch (e) {
    post({ type: 'error', text: e?.message || String(e), forId: msg.id });
  }
};

function applyBundle(b) {
  meta = b.meta;
  vecs = b.vecs;
  scales = b.scales;
  docIdx = b.docIdx;
  flags = b.flags;
  if (b.texts) {
    // Старый формат: готовый массив строк.
    texts = b.texts;
    textBuf = textStarts = textLens = null;
  } else {
    texts = null;
    textBuf = b.textBuf;
    textStarts = b.textStarts;
    textLens = b.textLens;
  }
  bm = parseBm25(b.bm25);
  postingsCache.clear();
  docChunks = meta.docs.map(() => []);
  for (let i = 0; i < docIdx.length; i++) docChunks[docIdx[i]].push(i);
}
