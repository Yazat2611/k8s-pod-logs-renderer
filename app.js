/* ════════════════════════════════════════════════════════════════════
   LogScope — k8s log viewer
   ════════════════════════════════════════════════════════════════════ */

/* ─── CONSTANTS ──────────────────────────────────────────────────── */
const CHUNK_SIZE    = 1024 * 1024 * 2;   // 2 MB
const MAX_RENDER    = 120;
const OVERSCAN      = 20;
const ROW_H         = 44;
const MAX_FIELD_VAL = 50;
const TOP_VALS_SHOW = 8;
const CONTEXT_LINES = 15;
const HIST_BUCKETS  = 80;

const LS = {
  columns:  'logscope.columns',
  settings: 'logscope.settings',
  presets:  'logscope.presets',
  recent:   'logscope.recent',
};

const DEFAULT_COLUMNS = [
  { key: '_time',    label: 'Time',    width: 175 },
  { key: '_level',   label: 'Level',   width: 80  },
  { key: '_service', label: 'Service', width: 140 },
  { key: '_pod',     label: 'Pod',     width: 150 },
];

/* ─── STATE ──────────────────────────────────────────────────────── */
const state = {
  files:        [],
  entries:      [],
  filtered:     [],
  display:      [],   // [{ entry, count, groupIdx:[...] }]
  parseErrors:  0,

  fieldMap:     {},
  fieldOrder:   [],

  activeLevel:  'ALL',
  searchRaw:    '',
  searchMode:   'text',           // 'text' | 'regex'
  fieldFilters: [],               // [{ key, value, op:'is'|'is_not' }]
  timeRange:    null,             // { from, to } in ms

  columns:      DEFAULT_COLUMNS.slice(),
  collapse:     false,
  contextAnchor: null,            // global entry index

  selectedIdx:  -1,               // index into display
  lastStart:    -1,
  lastEnd:      -1,
  renderScheduled: false,

  searchTerms:  { fields: [], free: [], regex: null },
  multiFile:    false,
};

/* ─── DOM ────────────────────────────────────────────────────────── */
const $ = id => document.getElementById(id);
const el = {
  uploadScreen: $('uploadScreen'), appScreen: $('appScreen'),
  logFile: $('logFile'), dropZone: $('dropZone'),
  uploadProgress: $('uploadProgress'), progressFill: $('progressFill'),
  progressLabel: $('progressLabel'), recentFiles: $('recentFiles'),
  fileBadge: $('fileBadge'),
  statTotal: $('statTotal'), statFiltered: $('statFiltered'),
  statErrors: $('statErrors'), statWarns: $('statWarns'),
  searchInput: $('searchInput'), regexToggle: $('regexToggle'),
  chipsWrap: $('chipsWrap'), clearAllFilters: $('clearAllFilters'),
  collapseToggle: $('collapseToggle'), columnsBtn: $('columnsBtn'),
  fieldList: $('fieldList'), fieldCount: $('fieldCount'),
  tableHeader: $('tableHeader'), listViewport: $('listViewport'),
  spacerTop: $('spacerTop'), rows: $('rows'), spacerBottom: $('spacerBottom'),
  histogramWrap: $('histogramWrap'), histogram: $('histogram'),
  histTooltip: $('histTooltip'), histSelection: $('histSelection'),
  contextBanner: $('contextBanner'), contextBannerText: $('contextBannerText'),
  exitContextBtn: $('exitContextBtn'),
  sheetBackdrop: $('sheetBackdrop'), entrySheet: $('entrySheet'),
  closeSheetBtn: $('closeSheetBtn'), contextBtn: $('contextBtn'),
  sheetMeta: $('sheetMeta'), sheetFields: $('sheetFields'),
  newFileBtn: $('newFileBtn'), addFileBtn: $('addFileBtn'),
  exportBtn: $('exportBtn'), exportMenu: $('exportMenu'), exportCount: $('exportCount'),
  exportCopyRaw: $('exportCopyRaw'), exportCopyJson: $('exportCopyJson'),
  exportDownload: $('exportDownload'),
  columnsMenu: $('columnsMenu'), columnsMenuBody: $('columnsMenuBody'),
  viewsBtn: $('viewsBtn'), viewsMenu: $('viewsMenu'),
  viewNameInput: $('viewNameInput'), saveViewBtn: $('saveViewBtn'), viewsList: $('viewsList'),
  toast: $('toast'),
};

/* ─── UTILS ──────────────────────────────────────────────────────── */
function formatBytes(b) {
  if (b < 1024) return b + ' B';
  if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
  return (b / 1048576).toFixed(1) + ' MB';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

function parseTsMain(s) {
  if (!s) return NaN;
  const t = Date.parse(s);
  return isNaN(t) ? NaN : t;
}

function toast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.toast.classList.add('hidden'), 1800);
}

/* ─── PARSING (shared source, used inline + in worker) ───────────── */
const PARSER_SRC = `
function safeJson(t){try{return JSON.parse(t);}catch(e){return null;}}
function flattenObject(obj, prefix, out){
  out = out || {};
  for(const k in obj){
    const v = obj[k];
    const key = prefix ? prefix+'.'+k : k;
    if(v!==null && typeof v==='object' && !Array.isArray(v)) flattenObject(v,key,out);
    else out[key] = v===null ? 'null' : Array.isArray(v) ? JSON.stringify(v) : String(v);
  }
  return out;
}
function parseTs(s){ if(!s) return NaN; const t=Date.parse(s); return isNaN(t)?NaN:t; }
function unpackMessage(rawMsg){
  let text='', nested=null, inline='';
  if(typeof rawMsg==='string'){
    const j = safeJson(rawMsg);
    if(j && typeof j==='object'){
      nested = j;
      const flat = flattenObject(j);
      const parts = [];
      for(const k in flat){ parts.push(k+'='+flat[k]); if(parts.length>=4) break; }
      inline = parts.join('  ');
      text = String(j.title || j.type || j.message || j.event || inline || '[json]');
    } else { text = rawMsg; inline = rawMsg; }
  } else if(rawMsg){ text = String(rawMsg); inline = text; }
  return { text, nested, inline };
}
function parseLine(line, source, idx){
  const trimmed = line.trim();
  if(!trimmed) return null;
  let leftTime='', payloadText=trimmed;
  const pipeIdx = trimmed.indexOf(' | ');
  if(pipeIdx!==-1){ leftTime=trimmed.slice(0,pipeIdx).trim(); payloadText=trimmed.slice(pipeIdx+3).trim(); }
  else { const m = trimmed.match(/^(\\d{4}-\\d{2}-\\d{2}T\\S+)\\s+(\\{.*\\})\\s*$/); if(m){ leftTime=m[1]; payloadText=m[2]; } }
  const payload = safeJson(payloadText);
  if(!payload || typeof payload!=='object'){
    return { _time:leftTime, _level:'OTHER', _service:'', _pod:'', _message:payloadText,
      _messageInline:payloadText, _raw:line, _flat:{message:payloadText}, _payload:null,
      _nestedMsg:null, _trace:'', _flow:'', _ts:parseTs(leftTime), _source:source, _idx:idx, _err:true };
  }
  const mdc = (payload.mdc && typeof payload.mdc==='object') ? payload.mdc : {};
  const level = String(payload.level || payload.severity || '').toUpperCase() || 'OTHER';
  const service = String(payload.service || payload.app || payload.application || mdc.service || '');
  const pod = String(payload.pod || payload.host || payload.hostname || mdc.pod || '');
  const time = String(payload.timestamp || payload.time || payload['@timestamp'] || leftTime || '');
  const um = unpackMessage(payload.message || payload.msg || payload.log || '');
  const trace = String(mdc.trace_id || payload.trace_id || payload.traceId || (um.nested && (um.nested.trace_id||um.nested.traceId)) || '');
  const flow = String(mdc.flowID || mdc.flowId || payload.flowID || payload.flowId || payload.flow_id || (um.nested && (um.nested.flowID||um.nested.flowId)) || '');
  const flat = flattenObject(payload);
  return { _time:time, _level:level, _service:service, _pod:pod, _message:um.text,
    _messageInline:um.inline, _raw:line, _flat:flat, _payload:payload, _nestedMsg:um.nested,
    _trace:trace, _flow:flow, _ts:parseTs(time), _source:source, _idx:idx, _err:false };
}
`;

// Build the main-thread parser by evaluating the shared source in a local scope
// and capturing parseLine explicitly (robust regardless of eval global semantics).
const parseLine = (function () {
  eval(PARSER_SRC);
  return parseLine;
})();

/* ─── WORKER ─────────────────────────────────────────────────────── */
const WORKER_SRC = PARSER_SRC + `
self.onmessage = async (e) => {
  const { file, source, startIdx } = e.data;
  const CHUNK = ${CHUNK_SIZE};
  const decoder = new TextDecoder('utf-8');
  let offset = 0, carry = '', idx = startIdx, errors = 0;
  let batch = [];
  while(offset < file.size){
    const next = Math.min(offset + CHUNK, file.size);
    const buf = await file.slice(offset, next).arrayBuffer();
    const text = decoder.decode(buf, { stream:true });
    const lines = (carry + text).split(/\\r?\\n/);
    carry = lines.pop() || '';
    for(const ln of lines){
      const entry = parseLine(ln, source, idx);
      if(entry){ if(entry._err) errors++; batch.push(entry); idx++; }
    }
    offset = next;
    if(batch.length >= 2000){ self.postMessage({ type:'batch', entries:batch }); batch = []; }
    self.postMessage({ type:'progress', read:offset, total:file.size });
  }
  if(carry.trim()){ const entry = parseLine(carry, source, idx); if(entry){ if(entry._err) errors++; batch.push(entry); idx++; } }
  if(batch.length) self.postMessage({ type:'batch', entries:batch });
  self.postMessage({ type:'done', errors, nextIdx:idx });
};
`;

let workerUrl = null;
function getWorker() {
  if (!workerUrl) {
    try { workerUrl = URL.createObjectURL(new Blob([WORKER_SRC], { type:'application/javascript' })); }
    catch { return null; }
  }
  try { return new Worker(workerUrl); } catch { return null; }
}

/* ─── FIELD DISCOVERY ────────────────────────────────────────────── */
function discoverFields(entry) {
  const flat = entry._flat || {};
  for (const key in flat) {
    const val = flat[key];
    if (key[0] === '_' || String(val).length > 200) continue;
    if (!state.fieldMap[key]) { state.fieldMap[key] = new Map(); state.fieldOrder.push(key); }
    const map = state.fieldMap[key];
    if (map.size < MAX_FIELD_VAL || map.has(val)) map.set(val, (map.get(val) || 0) + 1);
  }
}

/* ─── FILE LOADING ───────────────────────────────────────────────── */
async function parseFileWithWorker(file, source, startIdx, onProgress) {
  return new Promise((resolve, reject) => {
    const worker = getWorker();
    if (!worker) { reject(new Error('no-worker')); return; }
    let errors = 0, nextIdx = startIdx;
    worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'batch') {
        for (const entry of m.entries) { state.entries.push(entry); discoverFields(entry); }
      } else if (m.type === 'progress') {
        onProgress(m.read, m.total);
      } else if (m.type === 'done') {
        errors = m.errors; nextIdx = m.nextIdx;
        worker.terminate();
        resolve({ errors, nextIdx });
      }
    };
    worker.onerror = () => { worker.terminate(); reject(new Error('worker-error')); };
    worker.postMessage({ file, source, startIdx });
  });
}

async function parseFileMainThread(file, source, startIdx, onProgress) {
  const decoder = new TextDecoder('utf-8');
  let offset = 0, carry = '', idx = startIdx, errors = 0;
  while (offset < file.size) {
    const next = Math.min(offset + CHUNK_SIZE, file.size);
    const buf = await file.slice(offset, next).arrayBuffer();
    const text = decoder.decode(buf, { stream:true });
    const lines = (carry + text).split(/\r?\n/);
    carry = lines.pop() || '';
    for (const ln of lines) {
      const entry = parseLine(ln, source, idx);
      if (entry) { if (entry._err) errors++; state.entries.push(entry); discoverFields(entry); idx++; }
    }
    offset = next;
    onProgress(offset, file.size);
    if (offset % (CHUNK_SIZE * 4) === 0) await new Promise(r => setTimeout(r, 0));
  }
  if (carry.trim()) { const entry = parseLine(carry, source, idx); if (entry) { if (entry._err) errors++; state.entries.push(entry); discoverFields(entry); idx++; } }
  return { errors, nextIdx: idx };
}

async function loadFiles(fileList, append) {
  const files = Array.from(fileList);
  if (!files.length) return;

  if (!append) {
    state.entries = []; state.parseErrors = 0;
    state.fieldMap = {}; state.fieldOrder = []; state.files = [];
    state.contextAnchor = null; state.timeRange = null;
  }

  el.uploadProgress.classList.remove('hidden');
  el.progressFill.style.width = '0%';

  let startIdx = state.entries.length;
  const totalBytes = files.reduce((a, f) => a + f.size, 0);
  let doneBytes = 0;

  for (const file of files) {
    state.files.push({ name: file.name, size: file.size });
    const onProgress = (read, total) => {
      const pct = ((doneBytes + read) / totalBytes * 100).toFixed(1);
      el.progressFill.style.width = pct + '%';
      el.progressLabel.textContent = `Parsing ${file.name} — ${pct}%`;
    };
    let result;
    try { result = await parseFileWithWorker(file, file.name, startIdx, onProgress); }
    catch { result = await parseFileMainThread(file, file.name, startIdx, onProgress); }
    state.parseErrors += result.errors;
    startIdx = result.nextIdx;
    doneBytes += file.size;
  }

  // Sort by timestamp (stable-ish; entries without ts keep original order at end)
  state.entries.sort((a, b) => {
    const at = a._ts, bt = b._ts;
    if (isNaN(at) && isNaN(bt)) return a._idx - b._idx;
    if (isNaN(at)) return 1;
    if (isNaN(bt)) return -1;
    return at - bt || a._idx - b._idx;
  });
  // Reassign sequential global indices after sort (for context lines)
  state.entries.forEach((e, i) => { e._gidx = i; });

  state.multiFile = state.files.length > 1;
  ensureSourceColumn();
  saveRecentFiles();

  el.uploadScreen.classList.add('hidden');
  el.appScreen.classList.remove('hidden');
  el.uploadProgress.classList.add('hidden');

  el.fileBadge.textContent = state.files.length === 1
    ? `${state.files[0].name} · ${formatBytes(state.files[0].size)}`
    : `${state.files.length} files · ${formatBytes(totalBytes)}`;

  parseSearch();
  applyFilters();
  renderSidebar();
  renderColumnsMenu();
}

function ensureSourceColumn() {
  if (state.multiFile && !state.columns.some(c => c.key === '_source')) {
    state.columns.splice(1, 0, { key: '_source', label: 'Source', width: 150 });
  }
}

/* ─── SEARCH PARSING ─────────────────────────────────────────────── */
function parseSearch() {
  const raw = state.searchRaw.trim();
  state.searchTerms = { fields: [], free: [], regex: null };
  if (!raw) return;

  // Extract field:value tokens (value may be quoted)
  const tokens = raw.match(/(?:[^\s"]+:"[^"]*")|(?:[^\s"]+:\S+)|"[^"]*"|\S+/g) || [];
  const free = [];
  for (const tok of tokens) {
    const m = tok.match(/^([\w.@#-]+):(.+)$/);
    if (m) {
      let val = m[2];
      if (val[0] === '"' && val[val.length-1] === '"') val = val.slice(1, -1);
      state.searchTerms.fields.push({ key: m[1], value: val.toLowerCase() });
    } else {
      let t = tok;
      if (t[0] === '"' && t[t.length-1] === '"') t = t.slice(1, -1);
      free.push(t);
    }
  }
  if (state.searchMode === 'regex' && free.length) {
    try { state.searchTerms.regex = new RegExp(free.join('|'), 'i'); el.regexToggle.classList.remove('err'); }
    catch { state.searchTerms.regex = null; el.regexToggle.classList.add('err'); }
  } else {
    state.searchTerms.free = free.map(f => f.toLowerCase());
    el.regexToggle.classList.remove('err');
  }
}

/* ─── FILTERING ──────────────────────────────────────────────────── */
function getEntryValue(entry, key) {
  if (key[0] === '_') return entry[key];
  return entry._flat ? entry._flat[key] : undefined;
}

function applyFilters() {
  // Context mode overrides normal filtering
  if (state.contextAnchor !== null) { buildDisplay(); updateStats(); renderHistogram(); renderVirtualRows(true); return; }

  const level = state.activeLevel;
  const chips = state.fieldFilters;
  const { fields, free, regex } = state.searchTerms;
  const tr = state.timeRange;

  state.filtered = state.entries.filter(entry => {
    if (level !== 'ALL' && entry._level !== level) return false;

    if (tr) { const t = entry._ts; if (isNaN(t) || t < tr.from || t > tr.to) return false; }

    for (const f of chips) {
      const v = String(getEntryValue(entry, f.key) ?? '');
      if (f.op === 'is_not') { if (v === f.value) return false; }
      else { if (v !== f.value) return false; }
    }

    // field:value search terms (substring)
    for (const ft of fields) {
      const v = String(getEntryValue(entry, ft.key) ?? '').toLowerCase();
      if (!v.includes(ft.value)) return false;
    }

    if (regex) {
      const pool = entry._raw;
      if (!regex.test(pool)) return false;
    } else if (free.length) {
      const pool = (Object.values(entry._flat || {}).join(' ') + ' ' + entry._raw).toLowerCase();
      if (!free.every(p => pool.includes(p))) return false;
    }
    return true;
  });

  buildDisplay();
  state.selectedIdx = -1;
  closeSheet();
  updateStats();
  renderHistogram();
  renderVirtualRows(true);
}

/* Build display list: collapse consecutive identical rows when enabled */
function buildDisplay() {
  let source;
  if (state.contextAnchor !== null) {
    const a = state.contextAnchor;
    const from = Math.max(0, a - CONTEXT_LINES);
    const to = Math.min(state.entries.length, a + CONTEXT_LINES + 1);
    source = state.entries.slice(from, to);
    state.display = source.map(e => ({ entry: e, count: 1, isAnchor: e._gidx === a }));
    return;
  }
  source = state.filtered;
  if (!state.collapse) {
    state.display = source.map(e => ({ entry: e, count: 1 }));
    return;
  }
  const out = [];
  let prev = null;
  for (const e of source) {
    const sig = e._level + '\u0000' + e._service + '\u0000' + e._message;
    if (prev && prev.sig === sig) { prev.count++; }
    else { prev = { entry: e, count: 1, sig }; out.push(prev); }
  }
  state.display = out;
}

function addFieldFilter(key, value, op) {
  op = op || 'is';
  const i = state.fieldFilters.findIndex(f => f.key === key && f.value === value);
  if (i !== -1) { state.fieldFilters[i].op = op; }   // flip op if re-added
  else state.fieldFilters.push({ key, value, op });
  renderChips(); applyFilters();
}

function removeFieldFilter(key, value) {
  state.fieldFilters = state.fieldFilters.filter(f => !(f.key === key && f.value === value));
  renderChips(); applyFilters();
}

function clearAllFilters() {
  state.fieldFilters = []; state.searchRaw = ''; state.activeLevel = 'ALL'; state.timeRange = null;
  el.searchInput.value = '';
  document.querySelectorAll('.lvl-btn').forEach(b => b.classList.toggle('active', b.dataset.level === 'ALL'));
  parseSearch(); renderChips(); applyFilters();
}

/* ─── TRACE PIVOT ────────────────────────────────────────────────── */
function pivotToTrace(key, value) {
  if (!value) return;
  state.fieldFilters = [{ key, value, op: 'is' }];
  state.activeLevel = 'ALL'; state.searchRaw = ''; state.timeRange = null;
  state.contextAnchor = null; el.contextBanner.classList.add('hidden');
  el.searchInput.value = '';
  document.querySelectorAll('.lvl-btn').forEach(b => b.classList.toggle('active', b.dataset.level === 'ALL'));
  parseSearch(); renderChips(); applyFilters();
  toast(`Pivoted to ${key} = ${value}`);
}

/* ─── CONTEXT LINES ──────────────────────────────────────────────── */
function showContext(entry) {
  state.contextAnchor = entry._gidx;
  el.contextBanner.classList.remove('hidden');
  el.contextBannerText.textContent =
    `Showing ${CONTEXT_LINES} lines around #${entry._gidx} (${entry._time || 'no time'}) — filters paused`;
  closeSheet();
  buildDisplay();
  updateStats();
  renderHistogram();
  renderVirtualRows(true);
  // Center on the anchor
  const anchorPos = state.display.findIndex(d => d.isAnchor);
  if (anchorPos >= 0) {
    requestAnimationFrame(() => {
      el.listViewport.scrollTop = Math.max(0, anchorPos * ROW_H - el.listViewport.clientHeight / 2);
      renderVirtualRows();
    });
  }
}

function exitContext() {
  state.contextAnchor = null;
  el.contextBanner.classList.add('hidden');
  applyFilters();
}

/* ─── STATS ──────────────────────────────────────────────────────── */
function updateStats() {
  el.statTotal.textContent = state.entries.length.toLocaleString();
  el.statFiltered.textContent = state.filtered.length.toLocaleString();
  el.statErrors.textContent = state.entries.reduce((n, e) => n + (e._level === 'ERROR' ? 1 : 0), 0).toLocaleString();
  el.statWarns.textContent = state.entries.reduce((n, e) => n + (e._level === 'WARN' ? 1 : 0), 0).toLocaleString();
}

/* ─── CHIPS ──────────────────────────────────────────────────────── */
function renderChips() {
  el.chipsWrap.innerHTML = '';
  for (const f of state.fieldFilters) {
    const chip = document.createElement('div');
    chip.className = 'chip' + (f.op === 'is_not' ? ' chip-exclude' : '');
    const opSym = f.op === 'is_not' ? '≠' : '=';
    chip.innerHTML = `<span>${escapeHtml(f.key)} ${opSym} <b>${escapeHtml(f.value)}</b></span><button class="chip-remove" title="Remove">✕</button>`;
    chip.querySelector('.chip-remove').addEventListener('click', () => removeFieldFilter(f.key, f.value));
    el.chipsWrap.appendChild(chip);
  }
  el.clearAllFilters.style.display = (state.fieldFilters.length || state.timeRange) ? '' : 'none';
  highlightSidebarFilters();
}

/* ─── SIDEBAR ────────────────────────────────────────────────────── */
function renderSidebar() {
  el.fieldCount.textContent = state.fieldOrder.length;
  el.fieldList.innerHTML = '';
  for (const key of state.fieldOrder) {
    const valMap = state.fieldMap[key];
    if (!valMap) continue;
    const sorted = [...valMap.entries()].sort((a, b) => b[1] - a[1]);
    const maxCount = sorted[0] ? sorted[0][1] : 1;
    const topVals = sorted.slice(0, TOP_VALS_SHOW);

    const item = document.createElement('div');
    item.className = 'field-item'; item.dataset.key = key;

    const nameRow = document.createElement('div');
    nameRow.className = 'field-name';
    nameRow.innerHTML = `<span>${escapeHtml(key)}</span><span class="toggle">▸</span>`;

    const vals = document.createElement('div');
    vals.className = 'field-values';
    for (const [val, count] of topVals) {
      const row = document.createElement('div');
      row.className = 'field-val-row';
      const barW = Math.max(4, Math.round((count / maxCount) * 50));
      row.innerHTML =
        `<div class="field-val-bar" style="width:${barW}px"></div>` +
        `<span class="field-val-text" title="${escapeHtml(val)}">${escapeHtml(val)}</span>` +
        `<span class="field-val-count">${count}</span>` +
        `<span class="field-val-add" title="include">+</span>` +
        `<span class="field-val-excl" title="exclude (or shift-click)">−</span>`;
      row.querySelector('.field-val-text').addEventListener('click', e => { e.stopPropagation(); addFieldFilter(key, val, e.shiftKey ? 'is_not' : 'is'); });
      row.querySelector('.field-val-add').addEventListener('click', e => { e.stopPropagation(); addFieldFilter(key, val, 'is'); });
      row.querySelector('.field-val-excl').addEventListener('click', e => { e.stopPropagation(); addFieldFilter(key, val, 'is_not'); });
      row.dataset.key = key; row.dataset.val = val;
      vals.appendChild(row);
    }
    item.appendChild(nameRow); item.appendChild(vals);
    nameRow.addEventListener('click', () => {
      const open = item.classList.toggle('expanded');
      nameRow.querySelector('.toggle').textContent = open ? '▾' : '▸';
    });
    el.fieldList.appendChild(item);
  }
  highlightSidebarFilters();
}

function highlightSidebarFilters() {
  document.querySelectorAll('.field-val-row').forEach(row => {
    const f = state.fieldFilters.find(x => x.key === row.dataset.key && x.value === row.dataset.val);
    row.classList.toggle('active-filter', !!f && f.op === 'is');
    row.classList.toggle('active-exclude', !!f && f.op === 'is_not');
  });
}

/* ─── TABLE HEADER + COLUMNS ─────────────────────────────────────── */
function colLabel(key) {
  const known = { _time:'Time', _level:'Level', _service:'Service', _pod:'Pod', _source:'Source', _trace:'Trace', _flow:'Flow' };
  return known[key] || key;
}

function renderTableHeader() {
  el.tableHeader.innerHTML = '';
  for (const col of state.columns) {
    const th = document.createElement('div');
    th.className = 'th'; th.style.width = col.width + 'px';
    th.textContent = col.label || colLabel(col.key);
    el.tableHeader.appendChild(th);
  }
  const msg = document.createElement('div');
  msg.className = 'th flex'; msg.textContent = 'Message';
  el.tableHeader.appendChild(msg);
}

/* ─── HIGHLIGHT MATCHES ──────────────────────────────────────────── */
function highlightText(text) {
  const { free, regex } = state.searchTerms;
  if (regex) {
    try { return escapeHtml(text).replace(new RegExp('(' + regex.source + ')', 'gi'), '<mark>$1</mark>'); }
    catch { return escapeHtml(text); }
  }
  if (!free.length) return escapeHtml(text);
  let out = escapeHtml(text);
  for (const term of free) {
    if (!term) continue;
    const re = new RegExp('(' + term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi');
    out = out.replace(re, '<mark>$1</mark>');
  }
  return out;
}

/* ─── ROW BUILDER ────────────────────────────────────────────────── */
function makeRow(item, displayIdx) {
  const entry = item.entry;
  const row = document.createElement('div');
  row.className = 'row';
  if (entry._level === 'ERROR') row.classList.add('row-error');
  if (entry._level === 'WARN') row.classList.add('row-warn');
  if (item.isAnchor) row.classList.add('row-anchor');
  if (displayIdx === state.selectedIdx) row.classList.add('active');
  row.dataset.idx = displayIdx;

  for (const col of state.columns) {
    const cell = document.createElement('div');
    cell.className = 'cell mono'; cell.style.width = col.width + 'px';
    if (col.key === '_level') {
      const lvl = ['ERROR','WARN','INFO','DEBUG'].includes(entry._level) ? entry._level : 'OTHER';
      cell.className = 'cell'; cell.innerHTML = `<span class="pill pill-${lvl}">${entry._level}</span>`;
    } else if (col.key === '_trace' || col.key === '_flow') {
      const v = entry[col.key] || '';
      cell.innerHTML = v ? `<span class="trace-link" title="Pivot to this">${escapeHtml(v)}</span>` : '—';
      if (v) cell.querySelector('.trace-link').addEventListener('click', e => {
        e.stopPropagation(); pivotToTrace(col.key, v);
      });
    } else {
      const v = getEntryValue(entry, col.key);
      cell.textContent = (v === undefined || v === '') ? '—' : v;
      cell.title = v || '';
    }
    row.appendChild(cell);
  }

  // Message (flex)
  const msg = document.createElement('div');
  msg.className = 'cell flex msg-cell';
  let inner = highlightText(entry._messageInline || entry._message || entry._raw || '');
  if (item.count > 1) inner = `<span class="dup-badge">×${item.count}</span>` + inner;
  if (entry._nestedMsg) inner = `<span class="json-tag">{}</span>` + inner;
  msg.innerHTML = inner;
  row.appendChild(msg);

  return row;
}

/* ─── VIRTUAL SCROLL ─────────────────────────────────────────────── */
function renderVirtualRows(reset) {
  if (reset) { el.listViewport.scrollTop = 0; state.lastStart = state.lastEnd = -1; }

  const list = state.display;
  if (!list.length) {
    el.rows.innerHTML = '<div class="empty-state">No log entries match the current filters.</div>';
    el.spacerTop.style.height = '0px'; el.spacerBottom.style.height = '0px';
    return;
  }

  const vpH = el.listViewport.clientHeight || 500;
  const scrollTop = el.listViewport.scrollTop;
  const visible = Math.ceil(vpH / ROW_H);
  let start = Math.max(Math.floor(scrollTop / ROW_H) - OVERSCAN, 0);
  let end = Math.min(start + visible + OVERSCAN * 2, list.length);
  if (end - start > MAX_RENDER) end = start + MAX_RENDER;

  if (!reset && start === state.lastStart && end === state.lastEnd) return;
  state.lastStart = start; state.lastEnd = end;

  el.spacerTop.style.height = (start * ROW_H) + 'px';
  el.spacerBottom.style.height = Math.max((list.length - end) * ROW_H, 0) + 'px';

  const frag = document.createDocumentFragment();
  for (let i = start; i < end; i++) frag.appendChild(makeRow(list[i], i));
  el.rows.replaceChildren(frag);
}

function scheduleRender() {
  if (state.renderScheduled) return;
  state.renderScheduled = true;
  requestAnimationFrame(() => { state.renderScheduled = false; renderVirtualRows(); });
}

/* ─── HISTOGRAM ──────────────────────────────────────────────────── */
const LEVEL_COLORS = { ERROR:'#ff5f5f', WARN:'#f5a623', INFO:'#5aacff', DEBUG:'#b57bee', OTHER:'#5a7062' };
let histBuckets = [];

function renderHistogram() {
  const canvas = el.histogram;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  if (!W || !H) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, W, H);

  const entries = state.filtered.filter(e => !isNaN(e._ts));
  histBuckets = [];
  if (entries.length < 2) return;

  const tMin = entries[0]._ts;
  const tMax = entries[entries.length - 1]._ts;
  const span = Math.max(1, tMax - tMin);
  const n = HIST_BUCKETS;
  const buckets = Array.from({ length: n }, () => ({ ERROR:0, WARN:0, INFO:0, DEBUG:0, OTHER:0, total:0, t0:0, t1:0 }));
  for (let i = 0; i < n; i++) { buckets[i].t0 = tMin + span * i / n; buckets[i].t1 = tMin + span * (i+1) / n; }
  for (const e of entries) {
    let bi = Math.floor((e._ts - tMin) / span * n);
    if (bi >= n) bi = n - 1; if (bi < 0) bi = 0;
    const lvl = ['ERROR','WARN','INFO','DEBUG'].includes(e._level) ? e._level : 'OTHER';
    buckets[bi][lvl]++; buckets[bi].total++;
  }
  histBuckets = buckets;

  const maxTotal = Math.max(...buckets.map(b => b.total), 1);
  const bw = W / n;
  const order = ['ERROR','WARN','INFO','DEBUG','OTHER'];
  for (let i = 0; i < n; i++) {
    const b = buckets[i];
    let y = H;
    for (const lvl of order) {
      if (!b[lvl]) continue;
      const h = (b[lvl] / maxTotal) * (H - 4);
      ctx.fillStyle = LEVEL_COLORS[lvl];
      ctx.fillRect(i * bw + 0.5, y - h, Math.max(bw - 1, 1), h);
      y -= h;
    }
  }
}

/* histogram interaction: hover tooltip + drag to select time range */
let histDrag = null;
function bucketAtX(x) {
  const W = el.histogramWrap.clientWidth;
  const bi = Math.floor(x / W * HIST_BUCKETS);
  return Math.max(0, Math.min(HIST_BUCKETS - 1, bi));
}

el.histogramWrap.addEventListener('mousemove', e => {
  if (!histBuckets.length) return;
  const rect = el.histogramWrap.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const b = histBuckets[bucketAtX(x)];
  if (b) {
    el.histTooltip.classList.remove('hidden');
    el.histTooltip.style.left = Math.min(x + 10, rect.width - 160) + 'px';
    const d = new Date(b.t0);
    el.histTooltip.innerHTML = `<b>${b.total}</b> logs<br>${d.toLocaleTimeString()}<br>` +
      `<span style="color:${LEVEL_COLORS.ERROR}">E ${b.ERROR}</span> ` +
      `<span style="color:${LEVEL_COLORS.WARN}">W ${b.WARN}</span> ` +
      `<span style="color:${LEVEL_COLORS.INFO}">I ${b.INFO}</span>`;
  }
  if (histDrag) {
    const x0 = Math.min(histDrag.x, x), x1 = Math.max(histDrag.x, x);
    el.histSelection.classList.remove('hidden');
    el.histSelection.style.left = x0 + 'px';
    el.histSelection.style.width = (x1 - x0) + 'px';
  }
});
el.histogramWrap.addEventListener('mouseleave', () => el.histTooltip.classList.add('hidden'));
el.histogramWrap.addEventListener('mousedown', e => {
  if (!histBuckets.length) return;
  const rect = el.histogramWrap.getBoundingClientRect();
  histDrag = { x: e.clientX - rect.left };
});
window.addEventListener('mouseup', e => {
  if (!histDrag || !histBuckets.length) { histDrag = null; return; }
  const rect = el.histogramWrap.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const b0 = histBuckets[bucketAtX(Math.min(histDrag.x, x))];
  const b1 = histBuckets[bucketAtX(Math.max(histDrag.x, x))];
  el.histSelection.classList.add('hidden');
  const moved = Math.abs(x - histDrag.x) > 4;
  histDrag = null;
  if (moved && b0 && b1) {
    state.timeRange = { from: b0.t0, to: b1.t1 };
    renderChips(); applyFilters();
    toast('Zoomed to time range — clear to reset');
  }
});

/* ─── DETAIL SHEET ───────────────────────────────────────────────── */
let sheetEntry = null;
function openSheet(entry) {
  sheetEntry = entry;
  const lvl = ['ERROR','WARN','INFO','DEBUG'].includes(entry._level) ? entry._level : 'OTHER';
  el.sheetMeta.innerHTML =
    `<span class="pill pill-${lvl}">${entry._level}</span>` +
    `<span class="meta-mono">${escapeHtml(entry._time)}</span>` +
    (entry._service ? `<span class="meta-mono dim">${escapeHtml(entry._service)}</span>` : '') +
    (entry._source && state.multiFile ? `<span class="meta-mono dim">${escapeHtml(entry._source)}</span>` : '');

  el.sheetFields.innerHTML = '';
  if (entry._trace || entry._flow) {
    addSheetSection('Correlation');
    if (entry._trace) addPivotRow('trace_id', entry._trace, '_trace');
    if (entry._flow) addPivotRow('flowID', entry._flow, '_flow');
  }
  if (entry._payload) { addSheetSection('All Fields'); renderPayloadFields(entry._payload, ''); }
  else { addSheetSection('Raw'); addSheetRow('message', entry._message, true, false); }

  el.entrySheet.classList.add('open');
  el.sheetBackdrop.classList.add('open');
}

function addSheetSection(title) {
  const s = document.createElement('div'); s.className = 'sf-section'; s.textContent = title;
  el.sheetFields.appendChild(s);
}

function addPivotRow(label, value, key) {
  const row = document.createElement('div'); row.className = 'sf-row';
  row.innerHTML = `<div class="sf-key">${escapeHtml(label)}</div>`;
  const val = document.createElement('div');
  val.className = 'sf-val sf-val-clickable';
  val.innerHTML = `${escapeHtml(value)} <span class="sf-pivot-badge">→ pivot to trace</span>`;
  val.addEventListener('click', () => pivotToTrace(key, value));
  row.appendChild(val); el.sheetFields.appendChild(row);
}

function renderPayloadFields(obj, prefix) {
  for (const k in obj) {
    const v = obj[k];
    const full = prefix ? prefix + '.' + k : k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) addSheetNested(full, v);
    else addSheetRow(full, Array.isArray(v) ? JSON.stringify(v) : String(v), true, false);
  }
}

function addSheetNested(key, obj) {
  const header = document.createElement('div'); header.className = 'sf-nested-header';
  header.innerHTML = `<span class="sf-nested-toggle">▸</span><span class="sf-key sf-nested-key">${escapeHtml(key)}</span><span class="sf-nested-hint">{${Object.keys(obj).length}}</span>`;
  const body = document.createElement('div'); body.className = 'sf-nested-body';
  for (const k in obj) {
    const v = obj[k]; const full = key + '.' + k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      const r = document.createElement('div'); r.className = 'sf-row sf-indented';
      r.innerHTML = `<div class="sf-key">${escapeHtml(k)}</div><div class="sf-val json-nested">${escapeHtml(JSON.stringify(v, null, 2))}</div>`;
      body.appendChild(r);
    } else body.appendChild(buildSheetRow(full, k, Array.isArray(v) ? JSON.stringify(v) : String(v), true, true));
  }
  header.addEventListener('click', () => {
    const o = body.classList.toggle('open');
    header.querySelector('.sf-nested-toggle').textContent = o ? '▾' : '▸';
  });
  el.sheetFields.appendChild(header); el.sheetFields.appendChild(body);
}

function buildSheetRow(full, disp, value, clickable, indented) {
  const row = document.createElement('div'); row.className = 'sf-row' + (indented ? ' sf-indented' : '');
  const k = document.createElement('div'); k.className = 'sf-key'; k.textContent = disp;
  const val = document.createElement('div'); val.className = 'sf-val' + (clickable ? ' sf-val-clickable' : '');
  val.textContent = value;
  if (clickable) {
    const badge = document.createElement('span'); badge.className = 'sf-filter-badge'; badge.textContent = '+ filter';
    val.appendChild(badge);
    row.addEventListener('click', e => { addFieldFilter(full, value, e.shiftKey ? 'is_not' : 'is'); row.classList.add('sf-row-filtered'); });
  }
  row.appendChild(k); row.appendChild(val);
  return row;
}
function addSheetRow(key, value, clickable, indented) {
  el.sheetFields.appendChild(buildSheetRow(key, key, String(value == null ? '' : value), clickable, indented));
}
function closeSheet() { el.entrySheet.classList.remove('open'); el.sheetBackdrop.classList.remove('open'); sheetEntry = null; }

/* ─── COLUMNS MENU ───────────────────────────────────────────────── */
function renderColumnsMenu() {
  const body = el.columnsMenuBody; body.innerHTML = '';
  const core = ['_time','_level','_service','_pod','_source','_trace','_flow'];
  const all = core.concat(state.fieldOrder.filter(k => !core.includes(k)));
  for (const key of all) {
    const active = state.columns.some(c => c.key === key);
    const item = document.createElement('label'); item.className = 'col-item';
    item.innerHTML = `<input type="checkbox" ${active ? 'checked' : ''}><span>${escapeHtml(colLabel(key))}</span>`;
    item.querySelector('input').addEventListener('change', ev => {
      if (ev.target.checked) { if (!state.columns.some(c => c.key === key)) state.columns.push({ key, label: colLabel(key), width: 150 }); }
      else state.columns = state.columns.filter(c => c.key !== key);
      saveColumns(); renderTableHeader(); renderVirtualRows(true);
    });
    body.appendChild(item);
  }
}

/* ─── PERSISTENCE ────────────────────────────────────────────────── */
function lsGet(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }

function saveColumns() { lsSet(LS.columns, state.columns); }
function saveSettings() { lsSet(LS.settings, { collapse: state.collapse, searchMode: state.searchMode }); }
function saveRecentFiles() {
  const prev = lsGet(LS.recent) || [];
  const names = state.files.map(f => f.name);
  const merged = [...names, ...prev.filter(n => !names.includes(n))].slice(0, 8);
  lsSet(LS.recent, merged);
}
function loadPersisted() {
  const cols = lsGet(LS.columns); if (Array.isArray(cols) && cols.length) state.columns = cols;
  const set = lsGet(LS.settings);
  if (set) {
    state.collapse = !!set.collapse; state.searchMode = set.searchMode || 'text';
    el.collapseToggle.classList.toggle('active', state.collapse);
    el.regexToggle.classList.toggle('active', state.searchMode === 'regex');
  }
  renderRecentFiles();
}
function renderRecentFiles() {
  const recent = lsGet(LS.recent) || [];
  if (!recent.length) { el.recentFiles.innerHTML = ''; return; }
  el.recentFiles.innerHTML = '<div class="recent-label">Recent:</div>' +
    recent.map(n => `<span class="recent-chip" title="Re-select to open">${escapeHtml(n)}</span>`).join('');
}

/* ─── SAVED VIEWS ────────────────────────────────────────────────── */
function getFilterState() {
  return { activeLevel: state.activeLevel, searchRaw: state.searchRaw, searchMode: state.searchMode,
    fieldFilters: state.fieldFilters, collapse: state.collapse };
}
function applyFilterState(s) {
  state.activeLevel = s.activeLevel || 'ALL';
  state.searchRaw = s.searchRaw || ''; state.searchMode = s.searchMode || 'text';
  state.fieldFilters = s.fieldFilters || []; state.collapse = !!s.collapse;
  el.searchInput.value = state.searchRaw;
  el.regexToggle.classList.toggle('active', state.searchMode === 'regex');
  el.collapseToggle.classList.toggle('active', state.collapse);
  document.querySelectorAll('.lvl-btn').forEach(b => b.classList.toggle('active', b.dataset.level === state.activeLevel));
  parseSearch(); renderChips(); applyFilters();
}
function renderViewsList() {
  const presets = lsGet(LS.presets) || [];
  el.viewsList.innerHTML = presets.length ? '' : '<div class="views-empty">No saved views yet.</div>';
  presets.forEach((p, i) => {
    const row = document.createElement('div'); row.className = 'view-row';
    row.innerHTML = `<span class="view-name">${escapeHtml(p.name)}</span><button class="view-del" title="Delete">✕</button>`;
    row.querySelector('.view-name').addEventListener('click', () => { applyFilterState(p.state); el.viewsMenu.classList.add('hidden'); });
    row.querySelector('.view-del').addEventListener('click', () => { presets.splice(i, 1); lsSet(LS.presets, presets); renderViewsList(); });
    el.viewsList.appendChild(row);
  });
}

/* ─── EXPORT ─────────────────────────────────────────────────────── */
function exportRaw() { return state.filtered.map(e => e._raw).join('\n'); }
function exportJsonArr() { return JSON.stringify(state.filtered.map(e => e._payload || { message: e._message, raw: e._raw }), null, 2); }
async function copyText(t, label) {
  try { await navigator.clipboard.writeText(t); toast(label + ' copied'); }
  catch { toast('Copy failed — clipboard blocked'); }
}
function download(text, name) {
  const blob = new Blob([text], { type: 'text/plain' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  a.click(); URL.revokeObjectURL(a.href);
}

/* ─── KEYBOARD NAV ───────────────────────────────────────────────── */
function moveSelection(delta) {
  if (!state.display.length) return;
  let i = state.selectedIdx + delta;
  i = Math.max(0, Math.min(state.display.length - 1, i));
  state.selectedIdx = i;
  const top = i * ROW_H, bottom = top + ROW_H;
  const vTop = el.listViewport.scrollTop, vBot = vTop + el.listViewport.clientHeight;
  if (top < vTop) el.listViewport.scrollTop = top;
  else if (bottom > vBot) el.listViewport.scrollTop = bottom - el.listViewport.clientHeight;
  state.lastStart = state.lastEnd = -1;
  renderVirtualRows();
}

/* ─── EVENTS ─────────────────────────────────────────────────────── */
el.logFile.addEventListener('change', e => { if (e.target.files.length) loadFiles(e.target.files, el.logFile.dataset.append === '1'); el.logFile.dataset.append = '0'; el.logFile.value = ''; });

['dragover','dragenter'].forEach(ev => el.dropZone.addEventListener(ev, e => { e.preventDefault(); el.dropZone.classList.add('dragover'); }));
['dragleave','drop'].forEach(ev => el.dropZone.addEventListener(ev, e => { e.preventDefault(); el.dropZone.classList.remove('dragover'); }));
el.dropZone.addEventListener('drop', e => { if (e.dataTransfer.files.length) loadFiles(e.dataTransfer.files, false); });

document.querySelectorAll('.lvl-btn').forEach(btn => btn.addEventListener('click', () => {
  document.querySelectorAll('.lvl-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active'); state.activeLevel = btn.dataset.level; applyFilters();
}));

el.searchInput.addEventListener('input', () => { state.searchRaw = el.searchInput.value; parseSearch(); applyFilters(); });
el.regexToggle.addEventListener('click', () => {
  state.searchMode = state.searchMode === 'regex' ? 'text' : 'regex';
  el.regexToggle.classList.toggle('active', state.searchMode === 'regex');
  saveSettings(); parseSearch(); applyFilters();
});

el.collapseToggle.addEventListener('click', () => {
  state.collapse = !state.collapse;
  el.collapseToggle.classList.toggle('active', state.collapse);
  saveSettings(); buildDisplay(); renderVirtualRows(true);
});

el.clearAllFilters.addEventListener('click', clearAllFilters);

el.rows.addEventListener('click', e => {
  if (e.target.closest('.trace-link')) return;
  const row = e.target.closest('.row'); if (!row) return;
  const idx = +row.dataset.idx; if (isNaN(idx) || !state.display[idx]) return;
  state.selectedIdx = idx; openSheet(state.display[idx].entry); scheduleRender();
});

el.closeSheetBtn.addEventListener('click', closeSheet);
el.sheetBackdrop.addEventListener('click', closeSheet);
el.contextBtn.addEventListener('click', () => { if (sheetEntry) showContext(sheetEntry); });
el.exitContextBtn.addEventListener('click', exitContext);

el.listViewport.addEventListener('scroll', scheduleRender);
window.addEventListener('resize', () => { scheduleRender(); renderHistogram(); });

el.newFileBtn.addEventListener('click', () => {
  el.appScreen.classList.add('hidden'); el.uploadScreen.classList.remove('hidden');
  renderRecentFiles();
});
el.addFileBtn.addEventListener('click', () => { el.logFile.dataset.append = '1'; el.logFile.click(); });

/* popover helpers */
function toggleMenu(menu, anchor) {
  const open = menu.classList.contains('hidden');
  document.querySelectorAll('.popover').forEach(p => p.classList.add('hidden'));
  if (open) {
    menu.classList.remove('hidden');
    const r = anchor.getBoundingClientRect();
    menu.style.top = (r.bottom + 6) + 'px';
    menu.style.right = (window.innerWidth - r.right) + 'px';
  }
}
el.columnsBtn.addEventListener('click', e => { e.stopPropagation(); renderColumnsMenu(); toggleMenu(el.columnsMenu, el.columnsBtn); });
el.exportBtn.addEventListener('click', e => { e.stopPropagation(); el.exportCount.textContent = state.filtered.length.toLocaleString(); toggleMenu(el.exportMenu, el.exportBtn); });
el.viewsBtn.addEventListener('click', e => { e.stopPropagation(); renderViewsList(); toggleMenu(el.viewsMenu, el.viewsBtn); });
document.addEventListener('click', e => {
  if (!e.target.closest('.popover') && !e.target.closest('.btn-ghost') && !e.target.closest('.toggle-btn'))
    document.querySelectorAll('.popover').forEach(p => p.classList.add('hidden'));
});

el.exportCopyRaw.addEventListener('click', () => copyText(exportRaw(), 'Raw lines'));
el.exportCopyJson.addEventListener('click', () => copyText(exportJsonArr(), 'JSON'));
el.exportDownload.addEventListener('click', () => download(exportRaw(), 'logscope-filtered.log'));

el.saveViewBtn.addEventListener('click', () => {
  const name = el.viewNameInput.value.trim(); if (!name) { toast('Name the view first'); return; }
  const presets = lsGet(LS.presets) || [];
  presets.unshift({ name, state: getFilterState() });
  lsSet(LS.presets, presets.slice(0, 20)); el.viewNameInput.value = ''; renderViewsList(); toast('View saved');
});

window.addEventListener('keydown', e => {
  if (e.key === 'Escape') { if (state.contextAnchor !== null) exitContext(); else closeSheet(); document.querySelectorAll('.popover').forEach(p => p.classList.add('hidden')); return; }
  const inInput = /input|textarea/i.test(document.activeElement.tagName);
  if (e.key === '/' && !inInput) { e.preventDefault(); el.searchInput.focus(); return; }
  if (inInput) return;
  if (el.appScreen.classList.contains('hidden')) return;
  if (e.key === 'j') { e.preventDefault(); moveSelection(1); }
  else if (e.key === 'k') { e.preventDefault(); moveSelection(-1); }
  else if (e.key === 'Enter') { if (state.display[state.selectedIdx]) openSheet(state.display[state.selectedIdx].entry); }
  else if (e.key === 'c') { if (state.display[state.selectedIdx]) showContext(state.display[state.selectedIdx].entry); }
});

/* ─── INIT ───────────────────────────────────────────────────────── */
loadPersisted();
renderTableHeader();