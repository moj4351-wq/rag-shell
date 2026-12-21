/* Web Worker: расшифровка контейнера, IndexedDB, лексический и векторный поиск. */
const TRANSFORMERS_CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';
const DB_NAME = 'airag';
const DB_STORE = 'bundle';
const DB_KEY = 'current';

const K1 = 1.2;
const B = 0.75;
const RRF_POOL = 300;
const TITLE_BOOST = 3.0;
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
let modelState = 'cold'; // cold | loading | ready | error
let modelError = '';
let modelBackend = null;
let modelStage = '';
let modelProgress = { loaded: 0, total: 0, pct: 0, file: '' };
const postingsCache = new Map();
let stemEnabled = false;
let docTitleTokens = [];
const AGENT_LIMITS = Object.freeze({
  max_steps: 8,
  max_searches: 12,
  max_reads: 20,
  max_read_docs: 15,
  max_read_chars: 60000,
  max_list_rows: 100,
  search_limit: 8,
  search_max_limit: 12,
  read_max_chunks: 8,
  read_max_chars: 12000,
  search_in_default_limit: 6,
  search_in_max_limit: 8,
  list_default_limit: 20,
  list_max_limit: 50,
  list_account_only_limit: 25,
  grep_default_limit: 10,
  grep_max_limit: 20,
  grep_pattern: 200,
  budget_warn_remaining: 2,
});
const AGENT_SEM_NOTE = 'Семантика недоступна: модель не загружена, использован лексический поиск.';
let agentSessions = new Map();

function post(msg, transfer) {
  self.postMessage(msg, transfer || []);
}

function emitModelState() {
  post({
    type: 'model-state',
    state: modelState,
    backend: modelBackend,
    error: modelError,
    stage: modelStage,
    loaded: modelProgress.loaded,
    total: modelProgress.total,
    pct: modelProgress.pct,
    file: modelProgress.file,
  });
}

function isModelReady(backend) {
  if (!pipe) return false;
  if (pipeBackend === backend) return true;
  return backend === 'webgpu' && webgpuBroken && pipeBackend === 'wasm';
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

/* --- Snowball-Russian stemmer: зеркало rag_pack/bm25.py --- */
const VOWELS = new Set('аеиоуыэюя');
const CYRILLIC_RE = /^[а-яё]+$/;
const sortSuffixes = (list) => list.slice().sort((a, b) => b[0].length - a[0].length);
// Одиночные «в/ив/ыв» не срезаем: Snowball так делает, но это ломает
// существительные («состав» → «сост», «мотив» → «мот»).
const PERFECTIVE = sortSuffixes([
  ['вшись', true], ['ившись', false], ['ывшись', false],
  ['вши', true], ['ивши', false], ['ывши', false],
]);
const ADJECTIVE = sortSuffixes(
  'ее ие ые ое ими ыми ей ий ый ой ем им ым ом его ого ему ому их ых ую юю ая яя ою ею'
    .split(' ').map((s) => [s, false]),
);
const PARTICIPLE = sortSuffixes([
  ...['ем', 'нн', 'вш', 'ющ', 'щ'].map((s) => [s, true]),
  ...['ивш', 'ывш', 'ующ'].map((s) => [s, false]),
]);
const REFLEXIVE = sortSuffixes(['ся', 'сь'].map((s) => [s, false]));
const VERB = sortSuffixes([
  ...'ла на ете йте ли й л ем н ло но ет ют ны ть ешь нно'.split(' ').map((s) => [s, true]),
  ...('ила ыла ена ейте уйте ите или ыли ей уй ил ыл им ым ен ' +
      'ило ыло ено ят ует уют ит ыт ены ить ыть ишь ую ю').split(' ')
    .map((s) => [s, false]),
]);
const NOUN = sortSuffixes(
  ('а ев ов ие ье е иями ями ами еи ии и ией ей ой ий й иям ям ' +
   'ием ем ам ом о у ах иях ях ы ь ию ью ю ия ья я').split(' ')
    .map((s) => [s, false]),
);

function afterFirstVowel(word) {
  for (let i = 0; i < word.length; i++) {
    if (VOWELS.has(word[i])) return i + 1;
  }
  return word.length;
}

function regionAfterVowel(word, start) {
  for (let i = Math.max(start, 1); i < word.length; i++) {
    if (!VOWELS.has(word[i]) && VOWELS.has(word[i - 1])) return i + 1;
  }
  return word.length;
}

function stripSuffix(word, rv, suffixes) {
  for (const [suffix, needsVowel] of suffixes) {
    if (!word.endsWith(suffix)) continue;
    const at = word.length - suffix.length;
    if (at < rv) continue;
    if (needsVowel && (at === 0 || (word[at - 1] !== 'а' && word[at - 1] !== 'я'))) continue;
    return word.slice(0, at);
  }
  return null;
}

function stemRuWord(word) {
  if (word.length < 3 || !CYRILLIC_RE.test(word)) return word;
  const rv = afterFirstVowel(word);
  if (rv >= word.length) return word;
  const r1 = regionAfterVowel(word, 1);
  const r2 = regionAfterVowel(word, r1);

  let stem = stripSuffix(word, rv, PERFECTIVE);
  if (stem === null) {
    stem = stripSuffix(word, rv, ADJECTIVE);
    if (stem !== null) {
      const participle = stripSuffix(stem, rv, PARTICIPLE);
      if (participle !== null) stem = stripSuffix(participle, rv, ADJECTIVE) || participle;
      else stem = stripSuffix(stem, rv, REFLEXIVE) || stem;
    } else {
      stem = stripSuffix(word, rv, VERB);
      if (stem === null) stem = stripSuffix(word, rv, NOUN) || word;
    }
  }
  if (!stem) return word;
  for (const suffix of ['ость', 'ости']) {
    const at = stem.length - suffix.length;
    if (at >= r2 && stem.endsWith(suffix)) { stem = stem.slice(0, at); break; }
  }
  if (stem.endsWith('нн')) {
    stem = stem.slice(0, -1);
  } else if (stem.endsWith('ейше') || stem.endsWith('ейш')) {
    stem = stem.endsWith('ейше') ? stem.slice(0, -4) : stem.slice(0, -3);
    if (stem.endsWith('ь')) stem = stem.slice(0, -1);
  } else if (stem.endsWith('ь') && stem.length - 1 >= r2) {
    stem = stem.slice(0, -1);
  }
  if (stem.endsWith('и') && stem.length >= 4) stem = stem.slice(0, -1);
  // Беглая гласная и выпадение «й»: «улиток» → «улитк», «настроек» ↔ «настройка».
  if (stem.length >= 4 && /[оеё]к$/.test(stem)
      && /[а-я]/.test(stem[stem.length - 3]) && /[а-я]/.test(stem[stem.length - 4])) {
    stem = stem.slice(0, -2) + 'к';
  }
  if (stem.endsWith('йк')) stem = stem.slice(0, -2) + 'к';
  return stem;
}
/* --- конец стеммера --- */

function tokenize(text, stem) {
  const words = text.toLowerCase().replace(/ё/g, 'е').match(TOKEN_RE) || [];
  const useStem = stem === undefined ? stemEnabled : stem;
  return useStem ? words.map(stemRuWord) : words;
}

function applyTitleBoost(scores, query) {
  if (!docTitleTokens.length) return;
  const terms = new Set(tokenize(query));
  if (!terms.size) return;
  for (let di = 0; di < docTitleTokens.length; di++) {
    const title = docTitleTokens[di];
    if (!title || !title.size) continue;
    let matched = 0;
    for (const term of terms) if (title.has(term)) matched++;
    if (!matched) continue;
    const boost = TITLE_BOOST * matched / terms.size;
    for (const ci of docChunks[di]) scores[ci] += boost;
  }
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

function modelErrorText(e) {
  const raw = String((e && e.message) || e || 'Неизвестная ошибка');
  if (/fetch|network|failed to fetch|load failed|cors|offline|import|cdn|jsdelivr|dynamically imported/i.test(raw)) {
    return 'ошибка сети/CDN загрузки модели';
  }
  return raw;
}

function makeProgressHandler() {
  let lastPct = -1;
  return (p) => {
    if (!p || p.status !== 'progress' || !p.total) return;
    const pct = Math.max(0, Math.min(100, Math.round((p.loaded / p.total) * 100)));
    modelProgress = { loaded: p.loaded, total: p.total, pct, file: p.file || '' };
    modelStage = `Загрузка весов ${pct}%`;
    if (pct !== lastPct) {
      lastPct = pct;
      emitModelState();
    }
    post({ type: 'model-progress', loaded: p.loaded, total: p.total, pct, file: p.file || '' });
  };
}

async function getPipe(backend) {
  if (backend === 'webgpu' && webgpuBroken) throw new Error('WebGPU недоступен');
  if (pipe && pipeBackend === backend) {
    modelState = 'ready';
    modelBackend = backend;
    return pipe;
  }
  if (pipePromise && pipePromise.backend === backend) return pipePromise.promise;
  const task = (async () => {
    modelState = 'loading';
    modelError = '';
    modelProgress = { loaded: 0, total: 0, pct: 0, file: '' };
    modelStage = 'Инициализация модели…';
    modelBackend = backend;
    emitModelState();
    if (pipe) {
      try { await pipe.dispose(); } catch (e) { /* ignore */ }
      pipe = null;
    }
    let mod;
    try {
      if (backend === 'webgpu') {
        if (!navigator.gpu) throw new Error('WebGPU не поддерживается браузером');
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) throw new Error('WebGPU-адаптер недоступен');
      }
      post({ type: 'model-stage', text: 'Загрузка Transformers.js…' });
      modelStage = 'Загрузка Transformers.js…';
      emitModelState();
      mod = await import(TRANSFORMERS_CDN);
    } catch (e) {
      modelState = 'error';
      modelError = modelErrorText(e);
      modelStage = modelError;
      emitModelState();
      throw new Error(modelError + ': ' + ((e && e.message) || e));
    }
    const { pipeline, env } = mod;
    env.allowLocalModels = false;
    env.useBrowserCache = true;
    try { env.backends.onnx.wasm.numThreads = Math.min(4, navigator.hardwareConcurrency || 2); } catch (e) { /* ignore */ }
    const options = {
      dtype: backend === 'webgpu' ? 'fp32' : 'q8',
      progress_callback: makeProgressHandler(),
    };
    if (backend === 'webgpu') options.device = 'webgpu';
    post({ type: 'model-stage', text: `Инициализация e5-small (${backend.toUpperCase()})…` });
    modelStage = options.device ? 'Инициализация e5-small (WebGPU)…' : 'Загрузка весов e5-small (WASM q8)…';
    emitModelState();
    try {
      pipe = await pipeline('feature-extraction', 'Xenova/multilingual-e5-small', options);
    } catch (e) {
      modelState = 'error';
      modelError = modelErrorText(e);
      modelStage = modelError;
      modelBackend = backend;
      emitModelState();
      throw new Error(modelError + (modelError.endsWith(String((e && e.message) || '')) ? '' : ': ' + ((e && e.message) || e)));
    }
    pipeBackend = backend;
    modelState = 'ready';
    modelBackend = backend;
    modelError = '';
    modelStage = `готова (${backend === 'webgpu' ? 'WebGPU' : 'WASM'})`;
    modelProgress = { loaded: 1, total: 1, pct: 100, file: '' };
    emitModelState();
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
  let current = backend;
  if (current === 'webgpu' && webgpuBroken) current = 'wasm';
  try {
    p = await getPipe(current);
  } catch (e) {
    if (current === 'webgpu') {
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
    const tokens = tokenize(needle, false);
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

function joinChunksWithRanges(parts) {
  if (!parts.length) return { text: '', ranges: [] };
  let out = parts[0].text;
  const ranges = [{ ci: parts[0].ci, start: 0, end: out.length }];
  for (let i = 1; i < parts.length; i++) {
    const next = parts[i].text;
    let overlap = 0;
    const max = Math.min(400, out.length, next.length);
    for (let k = max; k >= 24; k--) {
      if (out.endsWith(next.slice(0, k))) { overlap = k; break; }
    }
    if (overlap) {
      const start = out.length - overlap;
      out += next.slice(overlap);
      ranges.push({ ci: parts[i].ci, start, end: out.length });
    } else {
      out += '\n\n' + next;
      ranges.push({ ci: parts[i].ci, start: out.length - next.length, end: out.length });
    }
  }
  return { text: out, ranges };
}

/* ---------- Агентские инструменты ---------- */

function agentAsInt(value, def, low, high) {
  const n = Number.parseInt(value, 10);
  const v = Number.isFinite(n) ? n : def;
  return Math.max(low, Math.min(high, v));
}

function agentAsBool(value) {
  if (value === true) return true;
  return /^(1|true|yes|on)$/i.test(String(value ?? '').trim());
}

function agentNormalizeAccount(value) {
  const text = String(value ?? '').trim();
  if (!text || text === 'Все' || text === 'all' || text === 'any' || text === 'Все аккаунты') return null;
  return text;
}

function agentDateArg(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (!m) throw new Error('Дата должна быть в формате YYYY-MM-DD');
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    throw new Error('Дата должна быть в формате YYYY-MM-DD');
  }
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function agentDateDisplay(doc) {
  const raw = doc ? (doc.ct || doc.mt || '') : '';
  if (typeof raw === 'number' || (typeof raw === 'string' && /^\d{10,13}(\.\d+)?$/.test(raw.trim()))) {
    let n = Number(raw);
    if (Number.isFinite(n)) {
      if (n < 1e12) n *= 1000;
      const d = new Date(n);
      if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
    }
  }
  return String(raw || '');
}

function agentDateKey(doc) {
  return agentDateDisplay(doc).slice(0, 10);
}

function newAgentSession() {
  return {
    refs: new Map(),
    byDoc: new Map(),
    sources: new Map(),
    sourceChunks: new Map(),
    candidateScore: new Map(),
    readRefs: new Set(),
    readDocs: new Set(),
    cancelledTokens: new Set(),
    searches: 0,
    reads: 0,
    readChars: 0,
    listRows: 0,
    account: null,
  };
}

function agentSession(sessionId) {
  const key = String(sessionId || 'default');
  let session = agentSessions.get(key);
  if (!session) {
    session = newAgentSession();
    agentSessions.set(key, session);
  }
  return session;
}

function resetAgentSession(sessionId, account) {
  const session = newAgentSession();
  session.account = agentNormalizeAccount(account);
  agentSessions.set(String(sessionId || 'default'), session);
  return session;
}

function agentCancelled(session, ctx) {
  return !!ctx.cancelToken && session.cancelledTokens.has(ctx.cancelToken);
}

function agentBudget(ctx) {
  const maxSteps = Math.max(1, Number(ctx.maxSteps) || AGENT_LIMITS.max_steps);
  const index = Math.max(0, Number(ctx.step) || 0);
  const remaining = Math.max(0, maxSteps - index - 1);
  const budget = {
    step: index + 1,
    max_steps: maxSteps,
    remaining_steps: remaining,
  };
  if (remaining <= AGENT_LIMITS.budget_warn_remaining) {
    budget.warning = `Осталось шагов: ${remaining}. Завершай исследование и формируй ответ.`;
  }
  return budget;
}

function agentEnsureRef(session, docIndex) {
  const doc = meta.docs[docIndex];
  if (!doc) throw new Error('Диалог не найден');
  const existing = session.byDoc.get(docIndex);
  if (existing) return existing;
  const ref = `S${session.refs.size + 1}`;
  session.refs.set(ref, docIndex);
  session.byDoc.set(docIndex, ref);
  session.sources.set(ref, {
    ref,
    doc: docIndex,
    title: doc.title || '',
    account: doc.acc || '',
    date: agentDateDisplay(doc),
    chunks: Number(doc.nc || 0),
  });
  return ref;
}

function agentDocForRef(session, ref) {
  const docIndex = session.refs.get(String(ref || '').trim());
  if (docIndex === undefined) {
    throw new Error(`Неизвестный ref: ${ref}. Используй ref из карточек поиска.`);
  }
  return docIndex;
}

function agentRememberSource(session, ref, matchedChunks, score, title) {
  const source = session.sources.get(ref);
  if (!source) return;
  let chunks = session.sourceChunks.get(ref);
  if (!chunks) {
    chunks = new Set();
    session.sourceChunks.set(ref, chunks);
  }
  for (const value of matchedChunks || []) {
    const chunk = Number(value);
    if (Number.isInteger(chunk) && chunk >= 0) chunks.add(chunk);
  }
  if (score !== undefined && score !== null) {
    const value = Number(score);
    if (Number.isFinite(value)) {
      session.candidateScore.set(ref, Math.max(session.candidateScore.get(ref) ?? 0, value));
    }
  }
  if (title && !source.title) source.title = String(title);
}

function agentSourcesSnapshot(sessionId) {
  const session = agentSessions.get(String(sessionId || 'default'));
  if (!session) return [];
  const out = [];
  for (const source of session.sources.values()) {
    const item = { ...source };
    const chunks = [...(session.sourceChunks.get(source.ref) || [])].sort((a, b) => a - b);
    item.matched_chunks = chunks.slice(0, 40);
    const chunkList = source.doc !== undefined ? (docChunks[source.doc] || []) : [];
    item.matched_ci = item.matched_chunks
      .map((local) => chunkList[local])
      .filter((ci) => ci !== undefined);
    if (item.matched_chunks.length) item.chunk = item.matched_chunks[0];
    const score = session.candidateScore.get(source.ref);
    if (score !== undefined) item.score = Math.round(score * 10000) / 10000;
    out.push(item);
  }
  return out;
}

function agentAllowedDocs(session, args) {
  const account = agentNormalizeAccount(session.account) || agentNormalizeAccount(args.account);
  const from = agentDateArg(args.date_from);
  const to = agentDateArg(args.date_to);
  if (!account && !from && !to) return null;
  const allowed = new Set();
  meta.docs.forEach((doc, index) => {
    if (account && doc.acc !== account) return;
    const day = agentDateKey(doc);
    if (from && (!day || day < from)) return;
    if (to && (!day || day > to)) return;
    allowed.add(index);
  });
  return allowed;
}

function agentSnippet(text, query, radius = 160) {
  const raw = String(text || '');
  if (!raw) return '';
  const needle = String(query || '').trim().toLowerCase();
  const lower = raw.toLowerCase();
  let at = needle ? lower.indexOf(needle) : -1;
  if (at < 0) {
    for (const token of tokenize(needle, false).slice(0, 8)) {
      if (!token) continue;
      at = lower.indexOf(token);
      if (at >= 0) break;
    }
  }
  let start;
  let end;
  if (at < 0) {
    start = 0;
    end = Math.min(raw.length, radius * 2);
  } else {
    start = Math.max(0, at - radius);
    end = Math.min(raw.length, at + radius);
  }
  let out = raw.slice(start, end).replace(/\s+/g, ' ').trim();
  if (start > 0) out = '…' + out;
  if (end < raw.length) out += '…';
  return out;
}

function agentSnippetAt(text, at, matchLen, radius = 160) {
  const raw = String(text || '');
  if (!raw) return '';
  const start = Math.max(0, at - radius);
  const end = Math.min(raw.length, at + Math.max(1, matchLen) + radius);
  let out = raw.slice(start, end).replace(/\s+/g, ' ').trim();
  if (start > 0) out = '…' + out;
  if (end < raw.length) out += '…';
  return out;
}

function agentLexicalHits(query, allowed, titleBoost) {
  const scores = bm25Scores(tokenize(query));
  if (titleBoost) applyTitleBoost(scores, query);
  if (allowed) {
    for (let i = 0; i < scores.length; i++) {
      if (!allowed.has(docIdx[i])) scores[i] = 0;
    }
  }
  const candidates = topChunks(scores, 400);
  const qLower = query.toLowerCase();
  for (const item of candidates) {
    if (getText(item.ci).toLowerCase().includes(qLower)) item.score += 0.9;
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

async function agentSemanticHits(query, allowed, backend) {
  const qvec = await embedQuery(query, backend);
  return topChunks(vectorScores(qvec, allowed), 400);
}

function agentGroupDocs(hits) {
  const byDoc = new Map();
  for (const hit of hits) {
    const doc = docIdx[hit.ci];
    if (doc === undefined) continue;
    let cur = byDoc.get(doc);
    if (!cur) {
      cur = { doc, bestCi: hit.ci, bestScore: hit.score, chunks: new Set() };
      byDoc.set(doc, cur);
    }
    if (hit.score > cur.bestScore) {
      cur.bestScore = hit.score;
      cur.bestCi = hit.ci;
    }
    const local = (docChunks[doc] || []).indexOf(hit.ci);
    if (local >= 0) cur.chunks.add(local);
  }
  return [...byDoc.values()].sort((a, b) => b.bestScore - a.bestScore);
}

async function toolSearchDialogs(args, session, ctx) {
  const query = String(args.query ?? '').trim();
  if (!query) throw new Error('Пустой query');
  if (session.searches >= AGENT_LIMITS.max_searches) {
    throw new Error('Лимит поисковых запросов на сессию исчерпан');
  }
  if (agentCancelled(session, ctx)) throw new Error('Агент остановлен');
  session.searches += 1;
  let mode = String(args.mode || 'hybrid');
  if (!['hybrid', 'lexical', 'semantic'].includes(mode)) mode = 'hybrid';
  const limit = agentAsInt(
    args.limit,
    AGENT_LIMITS.search_limit,
    1,
    AGENT_LIMITS.search_max_limit,
  );
  const allowed = agentAllowedDocs(session, args);
  const ready = isModelReady(ctx.backend);
  let hits = [];
  let actualMode = mode;
  let note = '';
  if (mode === 'lexical' || !ready) {
    hits = agentLexicalHits(query, allowed, true);
    if (mode !== 'lexical') {
      actualMode = 'lexical';
      note = AGENT_SEM_NOTE;
    }
  } else if (mode === 'semantic') {
    try {
      hits = await agentSemanticHits(query, allowed, ctx.backend);
    } catch (e) {
      hits = agentLexicalHits(query, allowed, true);
      actualMode = 'lexical';
      note = AGENT_SEM_NOTE;
    }
  } else {
    const lex = agentLexicalHits(query, allowed, true);
    try {
      const sem = await agentSemanticHits(query, allowed, ctx.backend);
      hits = rrf([sem.slice(0, RRF_POOL), lex.slice(0, RRF_POOL)]);
    } catch (e) {
      hits = lex;
      actualMode = 'lexical';
      note = AGENT_SEM_NOTE;
    }
  }
  if (allowed) hits = hits.filter((hit) => allowed.has(docIdx[hit.ci]));
  const docs = agentGroupDocs(hits);
  const items = [];
  for (const grouped of docs.slice(0, limit)) {
    const doc = meta.docs[grouped.doc];
    const ref = agentEnsureRef(session, grouped.doc);
    const matched = [...grouped.chunks].sort((a, b) => a - b);
    agentRememberSource(session, ref, matched, grouped.bestScore, doc.title || '');
    items.push({
      ref,
      title: doc.title || '',
      account: doc.acc || '',
      date: agentDateDisplay(doc),
      chunks: Number(doc.nc || 0),
      matched_chunks: matched.slice(0, 5),
      snippet: agentSnippet(getText(grouped.bestCi), query),
      needs_neighbors: false,
    });
  }
  return { items, mode: actualMode, note };
}

async function toolReadDialog(args, session, ctx) {
  const ref = String(args.ref ?? '').trim();
  const doc = agentDocForRef(session, ref);
  if (session.reads >= AGENT_LIMITS.max_reads) {
    throw new Error('Лимит чтений на сессию исчерпан');
  }
  if (!session.readDocs.has(doc) && session.readDocs.size >= AGENT_LIMITS.max_read_docs) {
    throw new Error('Лимит уникальных прочитанных диалогов исчерпан');
  }
  if (agentCancelled(session, ctx)) throw new Error('Агент остановлен');
  const info = meta.docs[doc];
  const chunkList = docChunks[doc] || [];
  const nc = Number(info.nc || chunkList.length || 0);
  let start = agentAsInt(args.chunk_start, 0, 0, 100000);
  if (nc > 0) start = Math.min(start, nc - 1);
  else start = 0;
  let end = args.chunk_end !== undefined && args.chunk_end !== null
    ? agentAsInt(args.chunk_end, 0, 0, 100000)
    : Math.min(Math.max(0, nc - 1), start + AGENT_LIMITS.read_max_chunks - 1);
  if (nc > 0) end = Math.min(end, nc - 1);
  else end = 0;
  end = Math.min(Math.max(start, end), start + AGENT_LIMITS.read_max_chunks - 1);
  const parts = [];
  for (let local = start; local <= end && nc > 0; local++) {
    const ci = chunkList[local];
    if (ci !== undefined) parts.push({ ci, text: getText(ci) });
  }
  const joined = joinChunksWithRanges(parts);
  let text = joined.text;
  let truncated = end < nc - 1;
  if (text.length > AGENT_LIMITS.read_max_chars) {
    text = text.slice(0, AGENT_LIMITS.read_max_chars);
    truncated = true;
  }
  if (session.readChars + text.length > AGENT_LIMITS.max_read_chars) {
    throw new Error('Бюджет прочитанных символов исчерпан; опирайся на уже прочитанное.');
  }
  session.reads += 1;
  session.readChars += text.length;
  session.readDocs.add(doc);
  session.readRefs.add(ref);
  const range = [];
  for (let local = start; local <= end; local++) range.push(local);
  agentRememberSource(session, ref, range, undefined, info.title || '');
  return {
    ref,
    title: info.title || '',
    date: agentDateDisplay(info),
    chunks_total: nc,
    chunk_start: start,
    chunk_end: end,
    text,
    truncated,
  };
}

async function toolSearchInDialog(args, session, ctx) {
  const ref = String(args.ref ?? '').trim();
  const doc = agentDocForRef(session, ref);
  const query = String(args.query ?? '').trim();
  if (!query) throw new Error('Пустой query');
  if (session.searches >= AGENT_LIMITS.max_searches) {
    throw new Error('Лимит поисковых запросов на сессию исчерпан');
  }
  if (agentCancelled(session, ctx)) throw new Error('Агент остановлен');
  session.searches += 1;
  let mode = String(args.mode || 'hybrid');
  if (!['hybrid', 'lexical', 'semantic'].includes(mode)) mode = 'hybrid';
  const limit = agentAsInt(
    args.limit,
    AGENT_LIMITS.search_in_default_limit,
    1,
    AGENT_LIMITS.search_in_max_limit,
  );
  const allowed = new Set([doc]);
  const ready = isModelReady(ctx.backend);
  let hits = [];
  let actualMode = mode;
  let note = '';
  if (mode === 'lexical' || !ready) {
    hits = agentLexicalHits(query, allowed, false);
    if (mode !== 'lexical') {
      actualMode = 'lexical';
      note = AGENT_SEM_NOTE;
    }
  } else if (mode === 'semantic') {
    try {
      hits = await agentSemanticHits(query, allowed, ctx.backend);
    } catch (e) {
      hits = agentLexicalHits(query, allowed, false);
      actualMode = 'lexical';
      note = AGENT_SEM_NOTE;
    }
  } else {
    const lex = agentLexicalHits(query, allowed, false);
    try {
      const sem = await agentSemanticHits(query, allowed, ctx.backend);
      hits = rrf([sem.slice(0, RRF_POOL), lex.slice(0, RRF_POOL)]);
    } catch (e) {
      hits = lex;
      actualMode = 'lexical';
      note = AGENT_SEM_NOTE;
    }
  }
  const chunkList = docChunks[doc] || [];
  const matches = [];
  const matchedLocal = [];
  for (const hit of hits.slice(0, limit)) {
    if (!allowed.has(docIdx[hit.ci])) continue;
    const local = chunkList.indexOf(hit.ci);
    if (local < 0) continue;
    matchedLocal.push(local);
    matches.push({ chunk: local, snippet: agentSnippet(getText(hit.ci), query) });
  }
  session.readRefs.add(ref);
  agentRememberSource(session, ref, matchedLocal);
  return { ref, matches, mode: actualMode, note };
}

async function toolListDialogs(args, session, ctx) {
  const title = String(args.title_contains ?? '').trim();
  const from = agentDateArg(args.date_from);
  const to = agentDateArg(args.date_to);
  const account = agentNormalizeAccount(session.account) || agentNormalizeAccount(args.account);
  if (!title && !from && !to && !account) {
    throw new Error('Нужен хотя бы один фильтр: title_contains, даты или account');
  }
  if (agentCancelled(session, ctx)) throw new Error('Агент остановлен');
  const remaining = Math.max(0, AGENT_LIMITS.max_list_rows - session.listRows);
  if (remaining <= 0) throw new Error('Лимит строк list_dialogs на сессию исчерпан');
  let limit = agentAsInt(
    args.limit,
    AGENT_LIMITS.list_default_limit,
    1,
    AGENT_LIMITS.list_max_limit,
  );
  if (account && !title && !from && !to) {
    limit = Math.min(limit, AGENT_LIMITS.list_account_only_limit);
  }
  limit = Math.min(limit, remaining);
  const needle = title.toLowerCase();
  const rows = [];
  meta.docs.forEach((doc, index) => {
    if (account && doc.acc !== account) return;
    const day = agentDateKey(doc);
    if (from && (!day || day < from)) return;
    if (to && (!day || day > to)) return;
    if (needle && !String(doc.title || '').toLowerCase().includes(needle)) return;
    rows.push({
      doc: index,
      title: String(doc.title || ''),
      account: doc.acc || '',
      date: agentDateDisplay(doc),
      day,
      chunks: Number(doc.nc || 0),
    });
  });
  const total = rows.length;
  const sort = String(args.sort || 'date_desc');
  const titleCmp = (a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase(), 'ru') || a.doc - b.doc;
  rows.sort((a, b) => {
    if (sort === 'title') return titleCmp(a, b);
    if (sort === 'chunks') return b.chunks - a.chunks || titleCmp(a, b);
    if (sort === 'date_asc') return String(a.day).localeCompare(String(b.day)) || titleCmp(a, b);
    return String(b.day).localeCompare(String(a.day)) || titleCmp(a, b);
  });
  const slice = rows.slice(0, limit);
  const items = slice.map((row) => {
    const ref = agentEnsureRef(session, row.doc);
    agentRememberSource(session, ref, [], undefined, row.title);
    return {
      ref,
      title: row.title,
      account: row.account,
      date: row.date,
      chunks: row.chunks,
    };
  });
  session.listRows += items.length;
  return { items, total, shown: items.length };
}

function agentValidateRegex(pattern) {
  if (pattern.length > AGENT_LIMITS.grep_pattern) {
    throw new Error(`Шаблон длиннее ${AGENT_LIMITS.grep_pattern} символов`);
  }
  if (/\\[1-9]/.test(pattern)) {
    throw new Error('Backreference в шаблоне не поддерживается');
  }
  if (/\(\?(?!:)/.test(pattern)) {
    throw new Error('Lookaround и именованные группы не поддерживаются');
  }
  if (/\([^)]*[*+?][^)]*\)[*+?{]/.test(pattern)) {
    throw new Error('Вложенные квантификаторы не поддерживаются');
  }
}

async function toolGrepExact(args, session, ctx) {
  const pattern = String(args.pattern ?? '').trim();
  if (!pattern) throw new Error('Пустой pattern');
  if (agentCancelled(session, ctx)) throw new Error('Агент остановлен');
  const regexMode = agentAsBool(args.regex);
  let matcher = null;
  let needle = '';
  if (regexMode) {
    agentValidateRegex(pattern);
    try {
      matcher = new RegExp(pattern, 'i');
    } catch (e) {
      throw new Error('Некорректный regex: ' + (e?.message || String(e)));
    }
  } else {
    needle = pattern.toLowerCase();
  }
  const remaining = Math.max(0, AGENT_LIMITS.max_list_rows - session.listRows);
  if (remaining <= 0) throw new Error('Лимит строк grep_exact на сессию исчерпан');
  const limit = Math.min(
    agentAsInt(args.limit, AGENT_LIMITS.grep_default_limit, 1, AGENT_LIMITS.grep_max_limit),
    remaining,
  );
  const allowed = agentAllowedDocs(session, args);
  const docs = [];
  meta.docs.forEach((_, index) => {
    if (!allowed || allowed.has(index)) docs.push(index);
  });
  const items = [];
  let count = 0;
  let stopped = false;
  let scanned = 0;
  outer: for (const doc of docs) {
    const chunks = docChunks[doc] || [];
    for (let local = 0; local < chunks.length; local++) {
      scanned += 1;
      if (scanned % 100 === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (agentCancelled(session, ctx)) {
          stopped = true;
          break outer;
        }
      }
      const ci = chunks[local];
      const text = getText(ci);
      let at = -1;
      let match = '';
      if (regexMode) {
        matcher.lastIndex = 0;
        const found = matcher.exec(text);
        if (found) {
          at = found.index;
          match = found[0] || '';
        }
      } else {
        at = text.toLowerCase().indexOf(needle);
        if (at >= 0) match = text.slice(at, at + needle.length);
      }
      if (at < 0) continue;
      count += 1;
      if (items.length >= limit) continue;
      const ref = agentEnsureRef(session, doc);
      agentRememberSource(session, ref, [local], 0.5);
      items.push({
        ref,
        chunk: local,
        match: String(match).slice(0, 200),
        snippet: agentSnippetAt(text, at, match.length),
      });
    }
  }
  session.listRows += items.length;
  return { items, count, regex: regexMode, stopped };
}

async function runAgentTool(name, args, ctx) {
  const session = agentSession(ctx.sessionId);
  if (agentCancelled(session, ctx)) throw new Error('Агент остановлен');
  let result;
  switch (name) {
    case 'search_dialogs':
      result = await toolSearchDialogs(args || {}, session, ctx);
      break;
    case 'read_dialog':
      result = await toolReadDialog(args || {}, session, ctx);
      break;
    case 'search_in_dialog':
      result = await toolSearchInDialog(args || {}, session, ctx);
      break;
    case 'list_dialogs':
      result = await toolListDialogs(args || {}, session, ctx);
      break;
    case 'grep_exact':
      result = await toolGrepExact(args || {}, session, ctx);
      break;
    default:
      throw new Error(`Неизвестный инструмент: ${name}`);
  }
  if (!result || typeof result !== 'object') result = { result };
  result._budget = agentBudget(ctx);
  return result;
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

  const limit = mode === 'hybrid' ? RRF_POOL : 400;
  let chunkHits = [];
  let usedModel = false;
  let lexicalFallback = false;
  const timings = {};

  const lexicalList = () => {
    const scores = bm25Scores(tokenize(q));
    applyTitleBoost(scores, q);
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
  } else if (mode === 'hybrid' && !isModelReady(backend)) {
    let a = performance.now();
    chunkHits = lexicalList();
    timings.lex = performance.now() - a;
    lexicalFallback = true;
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
    chunkHits = rrf([sem.slice(0, RRF_POOL), lex.slice(0, RRF_POOL)]);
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
  post({
    type: 'results', id, items, ms: performance.now() - t0, mode, usedModel,
    semanticReady: isModelReady(backend),
    lexicalFallback,
    fallback: lexicalFallback ? 'lexical' : null,
    timings,
  });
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
        agentSessions.clear();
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
        const parts = (docChunks[msg.doc] || []).map((ci) => ({ ci, text: getText(ci) }));
        const joined = joinChunksWithRanges(parts);
        post({ type: 'doc', id: msg.id, doc: msg.doc, text: joined.text, ranges: joined.ranges, chunks: parts.length });
        break;
      }
      case 'warm': {
        if (msg.backend === 'webgpu') webgpuBroken = false;
        const backend = msg.backend || 'wasm';
        if (isModelReady(backend)) {
          modelState = 'ready';
          modelBackend = pipeBackend;
          modelError = '';
          emitModelState();
          post({ type: 'warm-done', id: msg.id });
          break;
        }
        const p = await getPipe(backend);
        post({ type: 'warm-done', id: msg.id, backend: pipeBackend });
        if (!p) throw new Error('Модель не инициализирована');
        break;
      }
      case 'unload': {
        if (pipe) {
          try { await pipe.dispose(); } catch (e) { /* ignore */ }
        }
        pipe = null;
        pipeBackend = null;
        pipePromise = null;
        modelState = 'cold';
        modelError = '';
        modelBackend = null;
        modelStage = '';
        modelProgress = { loaded: 0, total: 0, pct: 0, file: '' };
        emitModelState();
        post({ type: 'unloaded', id: msg.id });
        break;
      }
      case 'model-status': {
        post({
          type: 'model-status', id: msg.id, ready: !!pipe, backend: pipeBackend,
          state: modelState, error: modelError, stage: modelStage,
          loaded: modelProgress.loaded, total: modelProgress.total, pct: modelProgress.pct,
        });
        break;
      }
      case 'reset-webgpu': {
        webgpuBroken = false;
        modelState = 'cold';
        modelError = '';
        modelStage = '';
        modelBackend = null;
        modelProgress = { loaded: 0, total: 0, pct: 0, file: '' };
        emitModelState();
        break;
      }
      case 'agent-reset': {
        const session = resetAgentSession(msg.sessionId, msg.account);
        post({ type: 'agent-reset', id: msg.id, sessionId: msg.sessionId || 'default', account: session.account });
        break;
      }
      case 'agent-cancel': {
        const session = agentSession(msg.sessionId);
        session.cancelledTokens.add(String(msg.cancelToken || msg.token || ''));
        post({ type: 'agent-cancelled', id: msg.id, sessionId: msg.sessionId || 'default' });
        break;
      }
      case 'agent-sources': {
        post({
          type: 'agent-sources',
          id: msg.id,
          sessionId: msg.sessionId || 'default',
          items: agentSourcesSnapshot(msg.sessionId),
        });
        break;
      }
      case 'tool': {
        if (!meta) throw new Error('База не загружена');
        const result = await runAgentTool(msg.name, msg.args || {}, {
          sessionId: msg.sessionId || 'default',
          cancelToken: String(msg.cancelToken || ''),
          step: Number.isFinite(Number(msg.step)) ? Number(msg.step) : 0,
          maxSteps: Number.isFinite(Number(msg.maxSteps)) ? Number(msg.maxSteps) : AGENT_LIMITS.max_steps,
          backend: msg.backend,
        });
        post({ type: 'tool-result', id: msg.id, name: msg.name, result });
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
  agentSessions.clear();
  stemEnabled = String(meta.tokenizer || '').includes('snowball-ru');
  docTitleTokens = meta.docs.map((d) => new Set(tokenize(String(d.title || ''))));
  docChunks = meta.docs.map(() => []);
  for (let i = 0; i < docIdx.length; i++) docChunks[docIdx[i]].push(i);
}
