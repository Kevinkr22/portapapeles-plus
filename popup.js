import { ext, DEFAULT_SETTINGS, detectActions, timeAgo, hostOf } from './lib/common.js';
import { EMOJI, KAOMOJI, SYMBOLS, splitEmoji, splitSpaced } from './lib/pickers.js';
import { maskSensitive } from './lib/sensitive.js';
import { TRANSFORMS, textStats } from './lib/transforms.js';
import qrcode from './lib/vendor/qrcode.mjs';
import { stringToBytes as utf8Bytes } from './lib/vendor/qrcode_UTF8.mjs';

const chrome = ext;
const $ = (s) => document.querySelector(s);
const el = (tag, props = {}, ...children) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) n.append(c);
  return n;
};

// Modo de visualización: ventana emergente del botón, panel flotante en la página o
// ventana "siempre visible" (Picture-in-Picture).
const MODE = (() => {
  const m = new URLSearchParams(location.search).get('mode');
  return m === 'overlay' || m === 'pip' ? m : 'popup';
})();
document.documentElement.classList.add('mode-' + MODE);

// En el panel, el fondo solo responde tras validar el token de un solo uso del content script.
let hello = Promise.resolve();
if (MODE !== 'popup') {
  const token = location.hash.slice(1);
  history.replaceState(null, '', location.pathname + location.search);
  hello = chrome.runtime.sendMessage({ target: 'background', type: 'overlay-hello', token }).catch(() => null);
}

async function bg(msg) {
  await hello;
  const r = await chrome.runtime.sendMessage({ target: 'background', ...msg });
  if (r && r.ok === false && r.error) {
    if (r.locked) refresh();
    throw new Error(r.error);
  }
  return r;
}

let state = null;
let settings = { ...DEFAULT_SETTINGS };
let items = [];
let snippets = [];
let query = '';
let filter = 'all';
let selecting = false;
let selected = [];
let visible = [];
const revealed = new Set();
const imageCache = new Map();
const HAS_TRANSLATOR = 'Translator' in self;
const HAS_SUMMARIZER = 'Summarizer' in self;

// ---------- Utilidades ----------
function toast(text, ms = 1700) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), ms);
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function getImage(id) {
  if (!imageCache.has(id)) imageCache.set(id, (await bg({ type: 'image', id }))?.image || null);
  return imageCache.get(id);
}

async function toPngBlob(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  if (blob.type === 'image/png') return blob;
  const bmp = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  canvas.getContext('2d').drawImage(bmp, 0, 0);
  return canvas.convertToBlob({ type: 'image/png' });
}

async function writeContent(c, plain) {
  if (c.type === 'image') {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': await toPngBlob(c.image) })]);
  } else if (c.html && !plain) {
    await navigator.clipboard.write([new ClipboardItem({
      'text/plain': new Blob([c.text], { type: 'text/plain' }),
      'text/html': new Blob([c.html], { type: 'text/html' })
    })]);
  } else {
    await navigator.clipboard.writeText(c.text);
  }
}

function closePanel() {
  if (MODE === 'popup') window.close();
  else if (MODE === 'overlay') bg({ type: 'overlay-close' }).catch(() => {});
  // En PiP la ventana queda abierta: el usuario la cierra cuando quiera.
}

function closeSoon(okText) {
  toast(okText);
  if (MODE !== 'pip') setTimeout(closePanel, 1100);
}

/** Inserta en el campo activo de la página. Devuelve true si se pudo. */
async function insertInPage(msg, keepOpen = false) {
  if (MODE === 'pip') return false; // la ventana PiP solo copia
  if (MODE === 'overlay') {
    const type = msg.type === 'paste-item' ? 'overlay-insert' : 'overlay-insert-text';
    return !!(await bg({ ...msg, type, keepOpen }).catch(() => null))?.ok;
  }
  const tab = await activeTab();
  return tab ? !!(await bg({ ...msg, tabId: tab.id }).catch(() => null))?.ok : false;
}

const copiedMsg = () => MODE === 'pip' ? 'Copiado. Pulsa Ctrl+V en la página' : 'Copiado. Pulsa Ctrl+V donde quieras pegarlo.';

// ---------- Pegar ----------
async function pasteItem(it, plain = false) {
  let content;
  try {
    content = await bg({ type: 'item', id: it.id });
    await writeContent(content, plain);
  } catch (e) {
    toast('No se pudo copiar: ' + e.message);
    return;
  }
  let ok = false;
  if (settings.autoPaste) ok = await insertInPage({ type: 'paste-item', id: it.id, plain });
  if (ok) closePanel();
  else closeSoon(settings.autoPaste ? copiedMsg() : 'Copiado al portapapeles');
}

async function pasteText(text, { close = true } = {}) {
  try { await navigator.clipboard.writeText(text); } catch { /* sigue */ }
  let ok = false;
  if (settings.autoPaste) ok = await insertInPage({ type: 'insert-text', text }, !close);
  if (!close) { toast(ok ? 'Insertado' : 'Copiado. Pulsa Ctrl+V'); return ok; }
  if (ok) closePanel(); else closeSoon(copiedMsg());
  return ok;
}

async function copyText(text) {
  await navigator.clipboard.writeText(text);
  toast('Copiado');
}

// ---------- Bloqueo y pausa ----------
function showLock() {
  $('#lockScreen').hidden = false;
  $('#pinInput').value = '';
  setTimeout(() => $('#pinInput').focus(), 50);
}

$('#unlockForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.submitter || $('#unlockForm button[type=submit]');
  btn.disabled = true;
  $('#unlockError').textContent = '';
  const r = await chrome.runtime.sendMessage({ target: 'background', type: 'unlock', pin: $('#pinInput').value });
  btn.disabled = false;
  if (r?.ok) {
    $('#lockScreen').hidden = true;
    refresh();
  } else {
    $('#unlockError').textContent = r?.error || 'No se pudo desbloquear';
    $('#pinInput').select();
  }
});

$('#lockBtn').addEventListener('click', async () => {
  await bg({ type: 'lock' });
  imageCache.clear();
  refresh();
});

function updatePauseUi() {
  const paused = state?.paused;
  $('#pauseBtn').textContent = paused ? '▶' : '⏸';
  $('#pauseBtn').title = paused ? 'Reanudar el guardado' : 'Pausar el guardado (modo privado)';
  $('#pausedBanner').hidden = !paused;
  if (paused) {
    $('#pausedText').textContent = state.pausedUntil > 0
      ? `⏸ No se guarda nada hasta las ${new Date(state.pausedUntil).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' })}`
      : '⏸ No se guarda nada hasta que lo reanudes';
  }
}

const setPause = (minutes) => bg({ type: 'pause', minutes }).then(refresh);
$('#resumeBtn').addEventListener('click', () => setPause(0));
$('#pauseBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  if (state?.paused) return setPause(0);
  openMenu(e.currentTarget, [
    { title: 'Pausar el guardado (privacidad)' },
    { label: '15 minutos', onClick: () => setPause(15) },
    { label: '1 hora', onClick: () => setPause(60) },
    { label: '4 horas', onClick: () => setPause(240) },
    { label: 'Hasta que lo reanude', onClick: () => setPause(-1) }
  ]);
});

// ---------- Carga ----------
let refreshTimer = null;
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 120);
}

async function refresh() {
  state = await bg({ type: 'state' });
  settings = { ...DEFAULT_SETTINGS, ...state.settings };
  $('#lockBtn').hidden = !state.vaultEnabled || state.locked;
  updatePauseUi();
  if (state.locked) { showLock(); return; }
  $('#lockScreen').hidden = true;
  const res = await bg({ type: 'list' });
  if (res.locked) { showLock(); return; }
  items = res.items;
  selected = selected.filter((id) => items.some((i) => i.id === id));
  render();
  if ($('#tab-snippets').classList.contains('active')) loadSnippets();
}

chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && (ch.items || ch.settings || ch.vault || ch.snippets)) scheduleRefresh();
  if (area === 'session' && ch.vaultKey) scheduleRefresh();
});

// ---------- Historial ----------
function matches(it) {
  if (filter === 'pinned' && !it.pinned) return false;
  if (filter === 'images' && it.type !== 'image') return false;
  if (filter === 'sensitive' && !it.sensitive) return false;
  if (filter.startsWith('folder:') && it.folder !== filter.slice(7)) return false;
  if (!query) return true;
  const q = query.toLowerCase();
  if (it.sensitive && !revealed.has(it.id)) return (it.sensitive.label || '').toLowerCase().includes(q);
  return (it.text || '').toLowerCase().includes(q) ||
    (it.folder || '').toLowerCase().includes(q) ||
    (it.source?.title || '').toLowerCase().includes(q) ||
    (it.source?.url || '').toLowerCase().includes(q);
}

function renderFilters() {
  const box = $('#filters');
  box.textContent = '';
  const folders = [...new Set(items.map((i) => i.folder).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'es'));
  const chips = [['all', 'Todo']];
  if (items.some((i) => i.pinned)) chips.push(['pinned', '📌 Anclados']);
  for (const f of folders) chips.push(['folder:' + f, '📁 ' + f]);
  if (items.some((i) => i.type === 'image')) chips.push(['images', '🖼 Imágenes']);
  if (items.some((i) => i.sensitive)) chips.push(['sensitive', '🛡 Sensibles']);
  if (!chips.some(([k]) => k === filter)) filter = 'all';
  if (chips.length < 2) return;
  for (const [key, label] of chips) {
    box.append(el('button', { class: 'filter' + (filter === key ? ' on' : ''), text: label, onclick: () => { filter = key; render(); } }));
  }
}

function secondsLeft(it) {
  return it.sensitive?.expires ? Math.max(0, Math.ceil((it.sensitive.expires - Date.now()) / 1000)) : 0;
}

function renderItem(it, idx) {
  const isSel = selected.includes(it.id);
  const li = el('li', {
    class: 'item' + (it.pinned ? ' pinned' : '') + (it.sensitive ? ' sensitive' : '') + (isSel ? ' checked' : ''),
    tabindex: 0, role: 'option', 'data-id': it.id
  });

  if (selecting) {
    li.append(el('input', { type: 'checkbox', class: 'check', tabindex: -1, ...(isSel ? { checked: true } : {}), onclick: (e) => { e.stopPropagation(); toggleSelect(it); } }));
  }

  const content = el('div', { class: 'content' });
  if (it.type === 'image') {
    const img = el('img', { class: 'preview', alt: 'Imagen copiada' });
    getImage(it.id).then((src) => { if (src) img.src = src; });
    content.append(img);
  } else if (it.sensitive && !revealed.has(it.id)) {
    content.classList.add('masked');
    content.textContent = maskSensitive(it.text, it.sensitive.kind);
  } else {
    const text = it.text.length > 2000 ? it.text.slice(0, 2000) + '…' : it.text;
    content.textContent = text;
    if (/^\s*[{[<]|;\s*$|^\s*(const|let|function|def|import|SELECT)\b/m.test(text)) content.classList.add('mono');
  }
  li.append(content);

  const meta = el('div', { class: 'meta' });
  if (idx < 9) meta.append(el('span', { class: 'num', text: String(idx + 1) }));
  meta.append(timeAgo(it.created));
  if (it.source?.url) meta.append(el('span', { text: '· ' + hostOf(it.source.url), title: it.source.title || it.source.url }));
  const badge = (txt, cls = '', title) => meta.append(el('span', { class: 'badge ' + cls, text: txt, title }));
  if (it.folder) badge('📁 ' + it.folder);
  if (it.sensitive) {
    badge('🛡 ' + it.sensitive.label, 'warn', 'Dato sensible: se muestra oculto y no se sincroniza ni se exporta.');
    const left = secondsLeft(it);
    if (left && !it.pinned) meta.append(el('span', { class: 'badge warn', 'data-expires': it.sensitive.expires, text: `⏱ ${left} s` }));
  }
  if (it.cleaned) badge('🧹 enlace limpio', 'ok', 'Se quitaron parámetros de rastreo (utm, fbclid…)');
  if (it.hasHtml) badge('Con formato', '', 'Se pegará con formato. Usa el menú ⋯ para pegar solo texto.');
  if (it.type === 'image' && it.width) badge(`${it.width}×${it.height}`);
  if (it.type !== 'image' && !it.sensitive && it.text.length > 200) badge(`${it.text.length} car.`);
  if (it.synced) badge('☁ sincronizado');
  li.append(meta);

  if (settings.suggestedActions && it.type !== 'image' && !it.sensitive) {
    const actions = detectActions(it.text);
    if (actions.length) {
      const chips = el('div', { class: 'chips' });
      for (const a of actions) {
        if (a.color) {
          chips.append(el('button', { class: 'chip', title: 'Copiar color', onclick: (e) => { e.stopPropagation(); copyText(a.color); } },
            el('span', { class: 'swatch', style: `background:${a.color}` }), ' ' + a.color));
        } else {
          chips.append(el('button', { class: 'chip', text: a.label, title: a.url, onclick: (e) => { e.stopPropagation(); chrome.tabs.create({ url: a.url }); } }));
        }
      }
      li.append(chips);
    }
  }

  const btns = el('div', { class: 'btns' });
  const mk = (txt, title, fn, cls = '') => btns.append(el('button', { class: cls, text: txt, title, tabindex: -1, onclick: (e) => { e.stopPropagation(); fn(e); } }));
  if (it.sensitive && it.type !== 'image') {
    mk(revealed.has(it.id) ? '🙈' : '👁', revealed.has(it.id) ? 'Ocultar' : 'Mostrar', () => {
      revealed.has(it.id) ? revealed.delete(it.id) : revealed.add(it.id);
      render();
    });
  }
  mk('📌', it.pinned ? 'Desanclar' : 'Anclar (no se borra al limpiar ni al reiniciar)', () => bg({ type: 'pin', id: it.id }), 'btn-pin');
  mk('⋯', 'Más acciones', (e) => openItemMenu(it, e.currentTarget));
  li.append(btns);

  li.addEventListener('click', () => (selecting ? toggleSelect(it) : pasteItem(it, false)));
  li.addEventListener('contextmenu', (e) => { e.preventDefault(); openItemMenu(it, li, e); });
  return li;
}

function render() {
  const focusedId = document.activeElement?.closest?.('.item')?.dataset?.id;
  renderFilters();
  const list = $('#list');
  list.textContent = '';
  list.classList.toggle('selecting', selecting);
  $('#disabled').hidden = settings.enabled;
  $('#selectBtn').classList.toggle('on', selecting);

  visible = items.filter(matches);
  visible.forEach((it, idx) => list.append(renderItem(it, idx)));

  const empty = $('#empty');
  empty.textContent = '';
  empty.hidden = !settings.enabled || visible.length > 0;
  if (!visible.length) {
    if (query) empty.append(el('p', { text: 'No hay resultados para la búsqueda.' }));
    else if (filter !== 'all') empty.append(el('p', { text: 'No hay elementos en este filtro.' }));
    else empty.append(el('p', {}, el('strong', { text: 'Aún no hay nada aquí.' })), el('p', { text: 'Copia algo (Ctrl+C) y aparecerá en este historial.' }));
  }

  $('#selBar').hidden = !selecting;
  $('#hint').hidden = selecting;
  $('#selCount').textContent = `${selected.length} sel.`;
  if (focusedId) list.querySelector(`[data-id="${CSS.escape(focusedId)}"]`)?.focus();
}

// Cuenta regresiva de los datos sensibles.
setInterval(() => {
  let expired = false;
  for (const span of document.querySelectorAll('[data-expires]')) {
    const left = Math.max(0, Math.ceil((+span.dataset.expires - Date.now()) / 1000));
    span.textContent = `⏱ ${left} s`;
    if (!left) expired = true;
  }
  if (expired) {
    items = items.filter((i) => i.pinned || !i.sensitive?.expires || i.sensitive.expires > Date.now());
    render();
  }
}, 1000);

// ---------- Selección múltiple ----------
function toggleSelect(it) {
  const i = selected.indexOf(it.id);
  if (i >= 0) selected.splice(i, 1); else selected.push(it.id);
  render();
}

function separator() {
  return $('#separator').value.replace(/\\n/g, '\n').replace(/\\t/g, '\t');
}

function joinedSelection() {
  const texts = selected.map((id) => items.find((i) => i.id === id)).filter((i) => i && i.type !== 'image').map((i) => i.text);
  return texts.join(separator());
}

$('#selectBtn').addEventListener('click', () => {
  selecting = !selecting;
  if (!selecting) selected = [];
  render();
});
$('#selPaste').addEventListener('click', () => {
  if (!selected.length) return toast('Selecciona elementos primero');
  pasteText(joinedSelection());
});
$('#selCopy').addEventListener('click', () => {
  if (!selected.length) return toast('Selecciona elementos primero');
  copyText(joinedSelection());
});
$('#selDelete').addEventListener('click', async () => {
  if (!selected.length) return;
  await bg({ type: 'delete-many', ids: selected });
  selected = [];
  toast('Eliminados');
});

// ---------- Menús ----------
function closeMenu() {
  $('#menu').hidden = true;
}

function openMenu(anchor, entries, evt) {
  const menu = $('#menu');
  menu.textContent = '';
  for (const e of entries) {
    if (e === '-') menu.append(el('hr'));
    else if (e.title) menu.append(el('div', { class: 'menu-title', text: e.title }));
    else {
      menu.append(el('button', {
        class: e.danger ? 'danger' : '', role: 'menuitem',
        onclick: (ev) => { ev.stopPropagation(); if (!e.keepOpen) closeMenu(); e.onClick(); }
      }, e.label));
    }
  }
  menu.hidden = false;
  const r = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  let x = evt ? evt.clientX : r.right - mw;
  let y = evt ? evt.clientY : r.bottom + 2;
  x = Math.max(4, Math.min(x, innerWidth - mw - 4));
  if (y + mh > innerHeight - 4) y = Math.max(4, (evt ? evt.clientY : r.top) - mh - 2);
  menu.style.left = x + 'px';
  menu.style.top = y + 'px';
  menu.querySelector('button')?.focus();
}

document.addEventListener('click', (e) => { if (!e.target.closest('#menu')) closeMenu(); });

async function fullText(it) {
  return (await bg({ type: 'item', id: it.id })).text;
}

function openItemMenu(it, anchor, evt) {
  const isText = it.type !== 'image';
  const entries = [
    { label: '📋 Pegar', onClick: () => pasteItem(it) },
    it.hasHtml && { label: 'T  Pegar como texto', onClick: () => pasteItem(it, true) },
    { label: '⧉ Copiar sin pegar', onClick: async () => { await writeContent(await bg({ type: 'item', id: it.id }), false); toast('Copiado'); } },
    '-',
    isText && { label: '✏️ Editar…', onClick: () => editItem(it) },
    isText && { label: '✨ Transformar…', keepOpen: true, onClick: () => openTransformMenu(it, anchor, evt) },
    isText && HAS_TRANSLATOR && { label: '🌐 Traducir (IA local)', onClick: () => aiAction(it, 'translate') },
    isText && HAS_SUMMARIZER && { label: '📄 Resumir (IA local)', onClick: () => aiAction(it, 'summarize') },
    isText && { label: '▦ Código QR', onClick: () => showQr(it) },
    !isText && { label: '🔤 Extraer texto (OCR)', onClick: () => runOcr(it) },
    !isText && { label: '💾 Guardar imagen', onClick: () => saveImage(it) },
    '-',
    { label: it.pinned ? '📌 Desanclar' : '📌 Anclar', onClick: () => bg({ type: 'pin', id: it.id }) },
    { label: '📁 Mover a carpeta…', onClick: () => folderDialog(it) },
    { label: '🗑 Eliminar', danger: true, onClick: () => bg({ type: 'delete', id: it.id }) }
  ].filter(Boolean);
  openMenu(anchor, entries, evt);
}

function openTransformMenu(it, anchor, evt) {
  openMenu(anchor, [
    { title: 'Transformar y pegar' },
    ...TRANSFORMS.map((t) => ({
      label: t.label,
      onClick: async () => {
        try {
          const out = t.fn(await fullText(it));
          showResult(t.label, out);
        } catch (e) {
          toast(/JSON/.test(e.message) || t.id.startsWith('json') ? 'No es un JSON válido' : 'No se pudo transformar: ' + e.message);
        }
      }
    })),
    '-',
    { label: '🔢 Contar palabras y caracteres', onClick: async () => showStats(await fullText(it)) }
  ], evt);
}

// ---------- Diálogos ----------
function openModal(title, body, actions = []) {
  $('#modalTitle').textContent = title;
  const b = $('#modalBody');
  b.textContent = '';
  b.append(...[].concat(body));
  const a = $('#modalActions');
  a.textContent = '';
  for (const act of actions) {
    a.append(el('button', { class: act.primary ? 'primary' : 'text-btn' + (act.danger ? ' danger' : ''), text: act.label, onclick: act.onClick }));
  }
  $('#modal').hidden = false;
  (b.querySelector('textarea, input') || a.querySelector('.primary'))?.focus();
}

function closeModal() {
  $('#modal').hidden = true;
}
$('#modalClose').addEventListener('click', closeModal);
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });

function showResult(title, text, extra = []) {
  openModal(title, [...extra, el('div', { class: 'result', text })], [
    { label: 'Copiar', onClick: () => copyText(text) },
    { label: 'Pegar', primary: true, onClick: () => pasteText(text) }
  ]);
}

function showStats(text) {
  const s = textStats(text);
  const row = (k, v) => [el('span', { text: k }), el('b', { text: v.toLocaleString('es') })];
  openModal('Estadísticas', el('div', { class: 'stats' },
    row('Caracteres', s.chars), row('Sin espacios', s.charsNoSpaces), row('Palabras', s.words), row('Líneas', s.lines)), [
    { label: 'Cerrar', primary: true, onClick: closeModal }
  ]);
}

async function editItem(it) {
  const ta = el('textarea');
  ta.value = await fullText(it);
  openModal('Editar elemento', [ta, el('p', { class: 'muted small', text: 'Al guardar, el elemento queda como texto sin formato.' })], [
    { label: 'Cancelar', onClick: closeModal },
    {
      label: 'Guardar', primary: true, onClick: async () => {
        try { await bg({ type: 'update-item', id: it.id, text: ta.value }); closeModal(); toast('Guardado'); } catch (e) { toast(e.message); }
      }
    }
  ]);
}

function folderDialog(it) {
  const folders = [...new Set(items.map((i) => i.folder).filter(Boolean))];
  const input = el('input', { type: 'text', list: 'folderList', maxlength: 40, placeholder: 'Ej.: Trabajo, Direcciones, Respuestas' });
  input.value = it.folder || '';
  const dl = el('datalist', { id: 'folderList' }, folders.map((f) => el('option', { value: f })));
  const save = async (value) => { await bg({ type: 'folder', id: it.id, folder: value }); closeModal(); };
  openModal('Mover a carpeta', [el('label', { text: 'Carpeta (se ancla automáticamente)' }), input, dl], [
    it.folder && { label: 'Quitar de la carpeta', onClick: () => save('') },
    { label: 'Cancelar', onClick: closeModal },
    { label: 'Guardar', primary: true, onClick: () => save(input.value) }
  ].filter(Boolean));
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(input.value); });
}

// ---------- Código QR ----------
qrcode.stringToBytes = utf8Bytes; // acentos y emoji en el QR

function drawQr(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text, 'Byte');
  qr.make();
  const count = qr.getModuleCount();
  const cell = Math.max(2, Math.min(8, Math.floor(260 / count)));
  const canvas = el('canvas', { class: 'qr', width: count * cell, height: count * cell });
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000';
  for (let r = 0; r < count; r++) for (let c = 0; c < count; c++) if (qr.isDark(r, c)) ctx.fillRect(c * cell, r * cell, cell, cell);
  return canvas;
}

async function showQr(it) {
  const text = await fullText(it);
  const go = () => {
    let canvas;
    try { canvas = drawQr(text); } catch { return toast('El texto es demasiado largo para un código QR (máx. ~2 300 caracteres).'); }
    openModal('Código QR', [canvas, el('p', { class: 'muted small', text: 'Escanéalo con la cámara del celular. Se genera en tu equipo, sin Internet.' })], [
      {
        label: 'Descargar PNG', onClick: () => {
          const a = el('a', { href: canvas.toDataURL('image/png'), download: 'codigo-qr.png' });
          a.click();
        }
      },
      { label: 'Cerrar', primary: true, onClick: closeModal }
    ]);
  };
  if (it.sensitive) {
    openModal('¿Mostrar un dato sensible como QR?', el('p', { text: `Este elemento es "${it.sensitive.label}". Cualquiera que vea tu pantalla podrá leer el código.` }), [
      { label: 'Cancelar', onClick: closeModal },
      { label: 'Mostrar QR', primary: true, onClick: go }
    ]);
  } else go();
}

// ---------- Imagen: guardar y OCR ----------
async function saveImage(it) {
  const src = await getImage(it.id);
  if (!src) return;
  const fmt = (src.match(/^data:image\/(\w+)/) || [])[1] || 'png';
  el('a', { href: src, download: `imagen-${new Date(it.created).toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${fmt}` }).click();
}

let tesseractLoading = null;
function loadTesseract() {
  tesseractLoading ||= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'lib/vendor/tesseract/tesseract.min.js';
    s.onload = () => resolve(globalThis.Tesseract);
    s.onerror = () => reject(new Error('No se pudo cargar el motor de OCR'));
    document.head.append(s);
  });
  return tesseractLoading;
}

function progressModal(title, note) {
  const bar = el('div');
  const status = el('p', { class: 'muted small', text: note });
  openModal(title, [el('div', { class: 'progress' }, bar), status], [{ label: 'Cancelar', onClick: closeModal }]);
  return {
    set(p, text) { bar.style.width = Math.round(p * 100) + '%'; if (text) status.textContent = text; },
    isOpen: () => !$('#modal').hidden
  };
}

async function runOcr(it) {
  const prog = progressModal('Extrayendo texto…', 'Se procesa en tu equipo: la imagen no sale de él.');
  let worker;
  try {
    const src = await getImage(it.id);
    const T = await loadTesseract();
    const base = chrome.runtime.getURL('lib/vendor/tesseract/');
    worker = await T.createWorker(['spa', 'eng'], 1, {
      workerPath: base + 'worker.min.js',
      corePath: base + 'core',
      langPath: base + 'lang',
      workerBlobURL: false,
      cacheMethod: 'none',
      gzip: true,
      logger: (m) => {
        if (m.status === 'recognizing text') prog.set(m.progress, 'Reconociendo texto…');
        else if (/load|init/i.test(m.status)) prog.set(0.05, 'Preparando el motor de OCR…');
      }
    });
    const { data } = await worker.recognize(src);
    if (!prog.isOpen()) return;
    const text = (data.text || '').trim();
    if (!text) { closeModal(); toast('No se encontró texto en la imagen'); return; }
    showResult('Texto extraído', text);
  } catch (e) {
    closeModal();
    toast('Error de OCR: ' + e.message, 3000);
  } finally {
    worker?.terminate();
  }
}

// ---------- IA local del navegador (traducir / resumir) ----------
async function aiAction(it, kind) {
  const prog = progressModal(kind === 'translate' ? 'Traduciendo…' : 'Resumiendo…', 'Se usa la IA integrada en el navegador: el texto no sale de tu equipo.');
  const monitor = (m) => m.addEventListener('downloadprogress', (e) => prog.set(e.loaded, 'Descargando el modelo (solo la primera vez)…'));
  try {
    const text = await fullText(it);
    if (kind === 'translate') {
      let source = 'en';
      if ('LanguageDetector' in self) {
        const det = await LanguageDetector.create();
        const [best] = await det.detect(text.slice(0, 2000));
        if (best?.detectedLanguage && best.detectedLanguage !== 'und') source = best.detectedLanguage;
      }
      let target = settings.translateTarget || 'es';
      if (source === target) target = target === 'es' ? 'en' : 'es';
      const avail = await Translator.availability({ sourceLanguage: source, targetLanguage: target });
      if (avail === 'unavailable') throw new Error(`la traducción ${source} → ${target} no está disponible en este navegador`);
      const tr = await Translator.create({ sourceLanguage: source, targetLanguage: target, monitor });
      prog.set(0.9, 'Traduciendo…');
      const out = await tr.translate(text);
      tr.destroy?.();
      if (prog.isOpen()) showResult(`Traducción (${source} → ${target})`, out);
    } else {
      const avail = await Summarizer.availability();
      if (avail === 'unavailable') throw new Error('el resumen con IA local no está disponible en este equipo');
      const lang = ['es', 'en', 'ja'].includes(settings.translateTarget) ? settings.translateTarget : 'es';
      let sm;
      try {
        sm = await Summarizer.create({ type: 'key-points', format: 'plain-text', length: 'medium', outputLanguage: lang, monitor });
      } catch {
        sm = await Summarizer.create({ type: 'key-points', format: 'plain-text', length: 'medium', monitor });
      }
      prog.set(0.9, 'Resumiendo…');
      const out = await sm.summarize(text);
      sm.destroy?.();
      if (prog.isOpen()) showResult('Resumen', out);
    }
  } catch (e) {
    closeModal();
    toast('No disponible: ' + e.message, 3500);
  }
}

// ---------- Teclado ----------
function itemEls() { return Array.from(document.querySelectorAll('#list .item')); }

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!$('#menu').hidden) { closeMenu(); e.preventDefault(); return; }
    if (!$('#modal').hidden) { closeModal(); e.preventDefault(); return; }
    if (MODE === 'overlay') { e.preventDefault(); closePanel(); return; }
  }
  if (!$('#modal').hidden || !$('#lockScreen').hidden || !$('#tab-history').classList.contains('active')) return;
  if (!$('#menu').hidden) return;
  const els = itemEls();
  const inSearch = document.activeElement === $('#search');
  const current = document.activeElement?.closest?.('.item');
  const idx = current ? els.indexOf(current) : -1;
  const it = current ? items.find((i) => i.id === current.dataset.id) : null;

  if (e.key === 'ArrowDown') { e.preventDefault(); els[Math.min(idx + 1, els.length - 1)]?.focus(); return; }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (idx <= 0) $('#search').focus(); else els[idx - 1].focus();
    return;
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    const target = it || (inSearch ? visible[0] : null);
    if (target) selecting ? toggleSelect(target) : pasteItem(target, e.shiftKey);
    return;
  }
  if (inSearch) return;
  if (it && e.key === ' ' && selecting) { e.preventDefault(); toggleSelect(it); return; }
  if (it && (e.key === 'Delete' || e.key === 'Backspace')) {
    e.preventDefault();
    const next = els[idx + 1] || els[idx - 1];
    bg({ type: 'delete', id: it.id }).then(() => next?.focus());
    return;
  }
  if (it && e.key.toLowerCase() === 'p' && !e.ctrlKey) { e.preventDefault(); bg({ type: 'pin', id: it.id }); return; }
  if (/^[1-9]$/.test(e.key) && !e.ctrlKey && !e.altKey) {
    const target = visible[+e.key - 1];
    if (target) { e.preventDefault(); pasteItem(target, e.shiftKey); }
    return;
  }
  if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) $('#search').focus();
});

// ---------- Barra de herramientas ----------
$('#search').addEventListener('input', (e) => { query = e.target.value; render(); });
$('#clearAll').addEventListener('click', async () => {
  await bg({ type: 'clear' });
  navigator.clipboard.writeText('').catch(() => {});
  toast('Historial borrado (se conservan los anclados)');
});
$('#enableBtn').addEventListener('click', async () => {
  const s = (await chrome.storage.local.get('settings')).settings || {};
  await chrome.storage.local.set({ settings: { ...DEFAULT_SETTINGS, ...s, enabled: true } });
});
$('#settingsBtn').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('#closeBtn').addEventListener('click', closePanel);
$('#pipBtn').addEventListener('click', async () => {
  const r = await bg({ type: 'pip-open' }).catch(() => null);
  if (!r?.ok) toast('Tu navegador no permite ventanas siempre visibles aquí', 2500);
});

// ---------- Fragmentos ----------
async function loadSnippets() {
  const res = await bg({ type: 'snippets-list' });
  if (res.locked) return showLock();
  snippets = res.snippets.sort((a, b) => a.name.localeCompare(b.name, 'es'));
  renderSnippets();
}

function renderSnippets() {
  const q = $('#snipSearch').value.toLowerCase();
  const list = $('#snipList');
  list.textContent = '';
  const shown = snippets.filter((s) => !q || s.name.toLowerCase().includes(q) || s.trigger.toLowerCase().includes(q) || s.text.toLowerCase().includes(q));
  for (const sn of shown) {
    const li = el('li', { class: 'snip', title: 'Clic para insertar' },
      el('div', { class: 'snip-head' }, el('span', { class: 'snip-name', text: sn.name }), el('code', { text: sn.trigger })),
      el('div', { class: 'snip-text', text: sn.text.replace(/\s+/g, ' ') }),
      el('div', { class: 'btns' },
        el('button', { text: '✏️', title: 'Editar', onclick: (e) => { e.stopPropagation(); snippetDialog(sn); } }),
        el('button', { text: '🗑', title: 'Eliminar', onclick: async (e) => { e.stopPropagation(); await bg({ type: 'snippet-delete', id: sn.id }); loadSnippets(); } }))
    );
    li.addEventListener('click', async () => {
      const r = await bg({ type: 'snippet-expand', trigger: sn.trigger });
      if (r?.text != null) pasteText(r.text);
    });
    list.append(li);
  }
  $('#snipEmpty').hidden = snippets.length > 0;
}

function snippetDialog(sn = null) {
  const name = el('input', { type: 'text', maxlength: 60, placeholder: 'Mi firma' });
  const trigger = el('input', { type: 'text', maxlength: 32, placeholder: ';firma' });
  const text = el('textarea', { placeholder: 'Saludos,\nTu nombre\n{fecha}' });
  if (sn) { name.value = sn.name; trigger.value = sn.trigger; text.value = sn.text; }
  openModal(sn ? 'Editar fragmento' : 'Nuevo fragmento', [
    el('label', { text: 'Nombre' }), name,
    el('label', { text: 'Atajo (escríbelo en cualquier campo para expandirlo)' }), trigger,
    el('label', { text: 'Texto' }), text,
    el('p', { class: 'muted small', text: 'Variables: {fecha} {hora} {portapapeles} (último copiado) {cursor} (dónde queda el cursor). No funciona en campos de contraseña.' })
  ], [
    { label: 'Cancelar', onClick: closeModal },
    {
      label: 'Guardar', primary: true, onClick: async () => {
        try {
          await bg({ type: 'snippet-save', snippet: { id: sn?.id, name: name.value, trigger: trigger.value, text: text.value } });
          closeModal();
          loadSnippets();
          toast('Fragmento guardado');
        } catch (e) { toast(e.message, 3000); }
      }
    }
  ]);
}

$('#snipNew').addEventListener('click', () => snippetDialog());
$('#snipSearch').addEventListener('input', renderSnippets);

// ---------- Pestañas ----------
for (const btn of document.querySelectorAll('.tab-btn')) {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + btn.dataset.tab));
    const tab = btn.dataset.tab;
    if (tab === 'history') $('#search').focus();
    else if (tab === 'snippets') loadSnippets();
    else buildPicker(tab);
  });
}

// ---------- Emoji / Kaomoji / Símbolos ----------
const PICKERS = {
  emoji: { data: EMOJI, split: splitEmoji },
  kaomoji: { data: KAOMOJI, split: splitSpaced },
  symbols: { data: SYMBOLS, split: splitSpaced }
};

async function getRecents(kind) {
  const { recentPicks = {} } = await chrome.storage.local.get('recentPicks');
  return recentPicks[kind] || [];
}

async function addRecent(kind, value) {
  const { recentPicks = {} } = await chrome.storage.local.get('recentPicks');
  const list = (recentPicks[kind] || []).filter((v) => v !== value);
  list.unshift(value);
  recentPicks[kind] = list.slice(0, 32);
  await chrome.storage.local.set({ recentPicks });
}

async function insertPick(kind, value) {
  addRecent(kind, value);
  const ok = await insertInPage({ type: 'insert-text', text: value }, true);
  if (ok) toast('Insertado: ' + value, 900);
  else {
    await navigator.clipboard.writeText(value).catch(() => {});
    toast('Copiado: ' + value + ' — pulsa Ctrl+V');
  }
}

async function buildPicker(kind) {
  const section = $('#tab-' + kind);
  const { data, split } = PICKERS[kind];
  section.textContent = '';
  const cats = el('div', { class: 'cats' });
  const grid = el('div', { class: 'grid' });
  section.append(cats, grid);

  const recents = await getRecents(kind);
  const categories = [
    ...(recents.length ? [{ name: 'Recientes', icon: '🕘', values: recents }] : []),
    ...data.map((c) => ({ name: c.name, icon: c.icon, values: split(c.list) }))
  ];

  const show = (cat, btn) => {
    cats.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
    grid.textContent = '';
    for (const v of cat.values) grid.append(el('button', { text: v, title: v, onclick: () => insertPick(kind, v) }));
    grid.scrollTop = 0;
  };

  categories.forEach((cat, i) => {
    const b = el('button', { text: kind === 'emoji' ? cat.icon : cat.name, title: cat.name });
    b.addEventListener('click', () => show(cat, b));
    cats.append(b);
    if (i === 0) show(cat, b);
  });
}

// ---------- Arranque ----------
async function boot() {
  if (MODE === 'popup') {
    // Con el modo "panel flotante", el botón abre el panel en la página y esta ventana se cierra.
    const s = { ...DEFAULT_SETTINGS, ...((await chrome.storage.local.get('settings')).settings || {}) };
    if (s.openMode === 'overlay') {
      const tab = await activeTab().catch(() => null);
      const r = tab ? await bg({ type: 'overlay-open', tabId: tab.id }).catch(() => null) : null;
      if (r?.ok) { window.close(); return; }
    }
  } else {
    $('#closeBtn').hidden = MODE !== 'overlay';
    $('#pipBtn').hidden = MODE !== 'overlay' || !('documentPictureInPicture' in self);
  }
  document.documentElement.classList.remove('booting');
  await refresh();
  if ($('#lockScreen').hidden) $('#search').focus();
}
boot();
