import { DEFAULT_SETTINGS, detectActions, timeAgo, hostOf } from './lib/common.js';
import { EMOJI, KAOMOJI, SYMBOLS, splitEmoji, splitSpaced } from './lib/pickers.js';

const $ = (s) => document.querySelector(s);
const bg = (msg) => chrome.runtime.sendMessage({ target: 'background', ...msg });

let items = [];
let settings = { ...DEFAULT_SETTINGS };
let query = '';
let onlyPinned = false;
let visible = [];
const imageCache = new Map();

// ---------- Utilidades ----------
function toast(text, ms = 1600) {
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
  if (imageCache.has(id)) return imageCache.get(id);
  const key = 'img:' + id;
  const data = (await chrome.storage.local.get(key))[key];
  imageCache.set(id, data);
  return data;
}

async function toPngBlob(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  if (blob.type === 'image/png') return blob;
  const bmp = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  canvas.getContext('2d').drawImage(bmp, 0, 0);
  return canvas.convertToBlob({ type: 'image/png' });
}

async function writeClipboard(it, plain) {
  if (it.type === 'image') {
    const blob = await toPngBlob(await getImage(it.id));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  } else if (it.html && !plain) {
    await navigator.clipboard.write([new ClipboardItem({
      'text/plain': new Blob([it.text], { type: 'text/plain' }),
      'text/html': new Blob([it.html], { type: 'text/html' })
    })]);
  } else {
    await navigator.clipboard.writeText(it.text);
  }
}

// ---------- Acciones sobre elementos ----------
async function pasteItem(it, plain = false) {
  try {
    await writeClipboard(it, plain);
  } catch (e) {
    toast('No se pudo escribir en el portapapeles');
    return;
  }
  let ok = false;
  if (settings.autoPaste) {
    const tab = await activeTab();
    if (tab) ok = (await bg({ type: 'paste-item', id: it.id, plain, tabId: tab.id }).catch(() => null))?.ok;
  }
  if (ok) {
    window.close();
  } else {
    toast(settings.autoPaste ? 'Copiado. Pulsa Ctrl+V donde quieras pegarlo.' : 'Copiado al portapapeles');
    setTimeout(() => window.close(), 1100);
  }
}

const togglePin = (it) => bg({ type: 'pin', id: it.id });
const deleteItem = (it) => bg({ type: 'delete', id: it.id });

// ---------- Render del historial ----------
function renderItem(it, idx) {
  const li = document.createElement('li');
  li.className = 'item' + (it.pinned ? ' pinned' : '');
  li.tabIndex = 0;
  li.dataset.id = it.id;
  li.setAttribute('role', 'option');

  const content = document.createElement('div');
  content.className = 'content';
  if (it.type === 'image') {
    const img = document.createElement('img');
    img.className = 'preview';
    img.alt = 'Imagen copiada';
    getImage(it.id).then((src) => { if (src) img.src = src; });
    content.appendChild(img);
  } else {
    const text = it.text.length > 2000 ? it.text.slice(0, 2000) + '…' : it.text;
    content.textContent = text;
    if (/^\s*[{[<]|;\s*$|^\s*(const|let|function|def|import|SELECT)\b/m.test(text)) content.classList.add('mono');
  }
  li.appendChild(content);

  const meta = document.createElement('div');
  meta.className = 'meta';
  if (idx < 9) {
    const n = document.createElement('span');
    n.className = 'num';
    n.textContent = idx + 1;
    meta.appendChild(n);
  }
  meta.append(timeAgo(it.created));
  if (it.source?.url) {
    const s = document.createElement('span');
    s.textContent = '· ' + hostOf(it.source.url);
    s.title = it.source.title || it.source.url;
    meta.appendChild(s);
  }
  const addBadge = (txt, title) => {
    const b = document.createElement('span');
    b.className = 'badge';
    b.textContent = txt;
    if (title) b.title = title;
    meta.appendChild(b);
  };
  if (it.type === 'html') addBadge('Con formato', 'Se pegará con formato. Usa "T" para pegar solo texto.');
  if (it.type === 'image' && it.width) addBadge(`${it.width}×${it.height}`);
  if (it.type !== 'image' && it.text.length > 200) addBadge(`${it.text.length} car.`);
  if (it.synced) addBadge('☁ sincronizado');
  li.appendChild(meta);

  if (settings.suggestedActions && it.type !== 'image') {
    const actions = detectActions(it.text);
    if (actions.length) {
      const chips = document.createElement('div');
      chips.className = 'chips';
      for (const a of actions) {
        const c = document.createElement('button');
        c.className = 'chip';
        if (a.color) {
          const sw = document.createElement('span');
          sw.className = 'swatch';
          sw.style.background = a.color;
          c.append(sw, ' ' + a.label.replace('🎨 ', ''));
          c.title = 'Copiar color';
          c.onclick = (e) => { e.stopPropagation(); navigator.clipboard.writeText(a.color); toast('Color copiado'); };
        } else {
          c.textContent = a.label;
          c.title = a.url;
          c.onclick = (e) => { e.stopPropagation(); chrome.tabs.create({ url: a.url }); };
        }
        chips.appendChild(c);
      }
      li.appendChild(chips);
    }
  }

  const btns = document.createElement('div');
  btns.className = 'btns';
  const mk = (cls, txt, title, fn) => {
    const b = document.createElement('button');
    b.className = cls;
    b.textContent = txt;
    b.title = title;
    b.tabIndex = -1;
    b.onclick = (e) => { e.stopPropagation(); fn(); };
    btns.appendChild(b);
  };
  if (it.type === 'html') mk('btn-plain', 'T', 'Pegar como texto (sin formato)', () => pasteItem(it, true));
  if (it.type !== 'image') mk('btn-copy', '⧉', 'Solo copiar (sin pegar)', async () => { await writeClipboard(it, false); toast('Copiado'); });
  mk('btn-pin', '📌', it.pinned ? 'Desanclar' : 'Anclar (no se borra al limpiar ni al reiniciar)', () => togglePin(it));
  mk('btn-del', '🗑', 'Eliminar', () => deleteItem(it));
  li.appendChild(btns);

  li.addEventListener('click', () => pasteItem(it, false));
  return li;
}

function render() {
  const focusedId = document.activeElement?.dataset?.id;
  const list = $('#list');
  list.textContent = '';
  $('#disabled').hidden = settings.enabled;
  $('#filterPinned').classList.toggle('on', onlyPinned);

  const q = query.toLowerCase();
  visible = items.filter((i) =>
    (!onlyPinned || i.pinned) &&
    (!q || (i.text || '').toLowerCase().includes(q) ||
      (i.source?.title || '').toLowerCase().includes(q) ||
      (i.source?.url || '').toLowerCase().includes(q)));
  visible.forEach((it, idx) => list.appendChild(renderItem(it, idx)));
  $('#empty').hidden = !settings.enabled || visible.length > 0;
  if (q && !visible.length) {
    $('#empty').hidden = false;
    $('#empty').innerHTML = '<p>No hay resultados para la búsqueda.</p>';
  } else if (!visible.length) {
    $('#empty').innerHTML = onlyPinned
      ? '<p>No tienes elementos anclados.</p><p>Usa 📌 para anclar los que quieras conservar.</p>'
      : '<p><strong>Aún no hay nada aquí.</strong></p><p>Copia algo (Ctrl+C) y aparecerá en este historial.</p>';
  }
  if (focusedId) list.querySelector(`[data-id="${CSS.escape(focusedId)}"]`)?.focus();
}

async function load() {
  const d = await chrome.storage.local.get(['items', 'settings']);
  items = d.items || [];
  settings = { ...DEFAULT_SETTINGS, ...(d.settings || {}) };
  render();
}

chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && (ch.items || ch.settings)) load();
});

// ---------- Teclado (como en Win+V) ----------
function itemEls() { return Array.from(document.querySelectorAll('#list .item')); }

document.addEventListener('keydown', (e) => {
  if (!$('#tab-history').classList.contains('active')) return;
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
    if (target) pasteItem(target, e.shiftKey);
    return;
  }
  if (inSearch) return;
  if (it && (e.key === 'Delete' || e.key === 'Backspace')) {
    e.preventDefault();
    const next = els[idx + 1] || els[idx - 1];
    deleteItem(it).then(() => next?.focus());
    return;
  }
  if (it && e.key.toLowerCase() === 'p' && !e.ctrlKey) { e.preventDefault(); togglePin(it); return; }
  if (/^[1-9]$/.test(e.key) && !e.ctrlKey && !e.altKey) {
    const target = visible[+e.key - 1];
    if (target) { e.preventDefault(); pasteItem(target, e.shiftKey); }
    return;
  }
  if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) $('#search').focus();
});

// ---------- Barra de herramientas ----------
$('#search').addEventListener('input', (e) => { query = e.target.value; render(); });
$('#filterPinned').addEventListener('click', () => { onlyPinned = !onlyPinned; render(); });
$('#clearAll').addEventListener('click', async () => {
  await bg({ type: 'clear' });
  // Como en Windows: "Borrar todo" también vacía el portapapeles actual.
  navigator.clipboard.writeText('').catch(() => {});
  toast('Historial borrado (se conservan los anclados)');
});
$('#enableBtn').addEventListener('click', async () => {
  await chrome.storage.local.set({ settings: { ...settings, enabled: true } });
});
$('#settingsBtn').addEventListener('click', () => chrome.runtime.openOptionsPage());

// ---------- Pestañas ----------
for (const btn of document.querySelectorAll('.tab-btn')) {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + btn.dataset.tab));
    if (btn.dataset.tab === 'history') $('#search').focus();
    else buildPicker(btn.dataset.tab);
  });
}

// ---------- Paneles Emoji / Kaomoji / Símbolos ----------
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
  const tab = await activeTab();
  const ok = tab ? (await bg({ type: 'insert-text', text: value, tabId: tab.id }).catch(() => null))?.ok : false;
  if (ok) {
    toast('Insertado: ' + value, 900);
  } else {
    await navigator.clipboard.writeText(value).catch(() => {});
    toast('Copiado: ' + value + ' — pulsa Ctrl+V');
  }
}

async function buildPicker(kind) {
  const section = $('#tab-' + kind);
  const { data, split } = PICKERS[kind];
  section.textContent = '';
  const cats = document.createElement('div');
  cats.className = 'cats';
  const grid = document.createElement('div');
  grid.className = 'grid';
  section.append(cats, grid);

  const recents = await getRecents(kind);
  const categories = [
    ...(recents.length ? [{ name: 'Recientes', icon: '🕘', values: recents }] : []),
    ...data.map((c) => ({ name: c.name, icon: c.icon, values: split(c.list) }))
  ];

  const show = (cat, btn) => {
    cats.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
    grid.textContent = '';
    for (const v of cat.values) {
      const b = document.createElement('button');
      b.textContent = v;
      b.title = v;
      b.onclick = () => insertPick(kind, v);
      grid.appendChild(b);
    }
    grid.scrollTop = 0;
  };

  categories.forEach((cat, i) => {
    const b = document.createElement('button');
    b.textContent = kind === 'emoji' ? cat.icon : cat.name;
    b.title = cat.name;
    b.onclick = () => show(cat, b);
    cats.appendChild(b);
    if (i === 0) show(cat, b);
  });
}

load().then(() => $('#search').focus());
