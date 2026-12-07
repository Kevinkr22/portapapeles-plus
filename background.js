// Service worker: guarda el historial, coordina el documento offscreen que lee el
// portapapeles del sistema, el menú contextual, la sincronización y el pegado en páginas.
import { DEFAULT_SETTINGS, loadSettings, hashString, normalizeForHash, hostOf } from './lib/common.js';

const OFFSCREEN_PATH = 'offscreen.html';
const SYNC_PREFIX = 'pin:';
const SYNC_MAX_CHARS = 2000;
const IGNORE_MS = 15000;

// ---------- Cola de operaciones (evita condiciones de carrera al escribir el historial) ----------
let opQueue = Promise.resolve();
function serial(fn) {
  const p = opQueue.then(fn);
  opQueue = p.catch((e) => console.error('[Portapapeles+]', e));
  return p;
}

async function getItems() {
  const { items } = await chrome.storage.local.get('items');
  return items || [];
}

async function saveItems(items) {
  await chrome.storage.local.set({ items });
  scheduleMenus();
}

async function deleteAssets(removed) {
  const imgKeys = removed.filter((i) => i.type === 'image').map((i) => 'img:' + i.id);
  if (imgKeys.length) await chrome.storage.local.remove(imgKeys);
}

function enforceLimit(items, max) {
  let unpinned = 0;
  const keep = [];
  const removed = [];
  for (const it of items) {
    if (it.pinned) keep.push(it);
    else if (unpinned < max) { keep.push(it); unpinned++; }
    else removed.push(it);
  }
  return { keep, removed };
}

// ---------- Documento offscreen ----------
let creatingOffscreen = null;
async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)]
  });
  if (contexts.length) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_PATH,
        reasons: ['CLIPBOARD'],
        justification: 'Leer y escribir el portapapeles del sistema para mantener el historial.'
      })
      .catch((e) => { if (!String(e).includes('single offscreen')) throw e; })
      .finally(() => { creatingOffscreen = null; });
  }
  await creatingOffscreen;
}

async function offscreenConfig() {
  const s = await loadSettings();
  return {
    polling: s.enabled && s.captureMode === 'system',
    interval: Math.max(300, Number(s.pollInterval) || 1000),
    captureImages: s.captureImages,
    maxImageBytes: s.maxImageMB * 1024 * 1024
  };
}

async function pushConfig() {
  await ensureOffscreen();
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'config', config: await offscreenConfig() }).catch(() => {});
}

async function writeViaOffscreen(text, html) {
  await ensureOffscreen();
  return chrome.runtime.sendMessage({ target: 'offscreen', type: 'write', text, html }).catch(() => false);
}

// ---------- Lista de ignorados (sitios excluidos / incógnito) ----------
async function ignoreHash(hash) {
  const { ignore = {} } = await chrome.storage.session.get('ignore');
  const now = Date.now();
  for (const k of Object.keys(ignore)) if (ignore[k] < now) delete ignore[k];
  ignore[hash] = now + IGNORE_MS;
  await chrome.storage.session.set({ ignore });
}

async function isIgnored(hash) {
  const { ignore = {} } = await chrome.storage.session.get('ignore');
  return ignore[hash] && ignore[hash] > Date.now();
}

// ---------- Alta de elementos ----------
function itemHash(data) {
  return data.type === 'image' ? 'i' + data.sig : hashString(normalizeForHash(data.text));
}

function addClip(data) {
  return serial(async () => {
    const s = await loadSettings();
    if (!s.enabled) return;
    if (data.type !== 'image' && !(data.text || '').trim()) return;
    if (data.type === 'image' && (!s.captureImages || !data.image)) return;

    const hash = itemHash(data);
    if (await isIgnored(hash)) return;

    let items = await getItems();
    const idx = items.findIndex((i) => i.hash === hash);
    const now = Date.now();

    if (idx >= 0) {
      // Ya existe: se mueve arriba y se completa información.
      const [it] = items.splice(idx, 1);
      it.created = now;
      if (!it.html && data.html) { it.html = data.html; it.type = 'html'; }
      if (data.source && !it.source) it.source = data.source;
      items.unshift(it);
    } else {
      if (data.type === 'image' && data.image.length * 0.75 > s.maxImageMB * 1024 * 1024) return;
      const it = { id: crypto.randomUUID(), type: data.type, hash, created: now, pinned: false, source: data.source || null };
      if (data.type === 'image') {
        it.width = data.width || null;
        it.height = data.height || null;
        await chrome.storage.local.set({ ['img:' + it.id]: data.image });
      } else {
        it.text = data.text;
        if (data.html) it.html = data.html.slice(0, 1_000_000);
        it.type = it.html ? 'html' : 'text';
      }
      items.unshift(it);
    }

    const { keep, removed } = enforceLimit(items, s.maxItems);
    await deleteAssets(removed);
    await saveItems(keep);
  });
}

async function handlePageCopy(msg, sender) {
  const s = await loadSettings();
  const url = msg.source?.url || sender.tab?.url || '';
  const host = hostOf(url);
  const excluded = s.excludedSites.some((d) => d && (host === d || host.endsWith('.' + d)));
  const incognito = sender.tab?.incognito && s.ignoreIncognito;
  const hash = hashString(normalizeForHash(msg.text));

  if (excluded || incognito) {
    // El documento offscreen también verá esta copia: se marca para ignorarla
    // y se elimina si ya entró en el historial.
    await ignoreHash(hash);
    await serial(async () => {
      const items = await getItems();
      const recent = items.filter((i) => i.hash === hash && !i.pinned && Date.now() - i.created < IGNORE_MS);
      if (recent.length) {
        await deleteAssets(recent);
        await saveItems(items.filter((i) => !recent.includes(i)));
      }
    });
    return;
  }
  if (s.captureMode === 'system' || s.captureMode === 'browser') {
    await addClip({ type: msg.html ? 'html' : 'text', text: msg.text, html: msg.html, source: msg.source });
  }
}

// ---------- Operaciones del usuario ----------
function togglePin(id) {
  return serial(async () => {
    const items = await getItems();
    const it = items.find((i) => i.id === id);
    if (!it) return;
    it.pinned = !it.pinned;
    await saveItems(items);
    if (it.pinned) await pushPin(it); else await removePinFromSync(it.hash);
  });
}

function deleteItem(id) {
  return serial(async () => {
    const items = await getItems();
    const it = items.find((i) => i.id === id);
    if (!it) return;
    await deleteAssets([it]);
    await saveItems(items.filter((i) => i !== it));
    if (it.pinned) await removePinFromSync(it.hash);
  });
}

function clearUnpinned() {
  return serial(async () => {
    const items = await getItems();
    const removed = items.filter((i) => !i.pinned);
    await deleteAssets(removed);
    await saveItems(items.filter((i) => i.pinned));
  });
}

function clearEverything() {
  return serial(async () => {
    const items = await getItems();
    await deleteAssets(items);
    for (const it of items) if (it.pinned) await removePinFromSync(it.hash);
    await saveItems([]);
  });
}

function importItems(imported) {
  return serial(async () => {
    const s = await loadSettings();
    const items = await getItems();
    const known = new Set(items.map((i) => i.hash));
    for (const raw of imported) {
      if (!raw || known.has(raw.hash)) continue;
      const it = {
        id: crypto.randomUUID(),
        type: raw.type,
        hash: raw.hash || hashString(normalizeForHash(raw.text || '')),
        created: raw.created || Date.now(),
        pinned: !!raw.pinned,
        source: raw.source || null
      };
      if (raw.type === 'image') {
        if (!raw.image) continue;
        await chrome.storage.local.set({ ['img:' + it.id]: raw.image });
      } else {
        if (!raw.text) continue;
        it.text = raw.text;
        if (raw.html) it.html = raw.html;
      }
      items.push(it);
      known.add(it.hash);
    }
    items.sort((a, b) => b.created - a.created);
    const { keep, removed } = enforceLimit(items, s.maxItems);
    await deleteAssets(removed);
    await saveItems(keep);
  });
}

// ---------- Sincronización de anclados (chrome.storage.sync) ----------
async function pushPin(it) {
  const s = await loadSettings();
  if (!s.sync || it.type === 'image' || !it.text || it.text.length > SYNC_MAX_CHARS) return;
  try {
    await chrome.storage.sync.set({ [SYNC_PREFIX + it.hash]: { t: it.text, c: it.created } });
  } catch (e) {
    console.warn('[Portapapeles+] No se pudo sincronizar:', e.message);
  }
}

async function removePinFromSync(hash) {
  const s = await loadSettings();
  if (!s.sync) return;
  await chrome.storage.sync.remove(SYNC_PREFIX + hash).catch(() => {});
}

function applySyncedPin(hash, value) {
  return serial(async () => {
    const items = await getItems();
    const it = items.find((i) => i.hash === hash);
    if (value) {
      if (it) { if (it.pinned) return; it.pinned = true; }
      else items.push({ id: crypto.randomUUID(), type: 'text', hash, text: value.t, created: value.c || Date.now(), pinned: true, source: null, synced: true });
    } else {
      if (!it || !it.pinned) return;
      it.pinned = false;
    }
    items.sort((a, b) => b.created - a.created);
    await saveItems(items);
  });
}

async function syncAll() {
  const s = await loadSettings();
  if (!s.sync) return;
  for (const it of (await getItems()).filter((i) => i.pinned)) await pushPin(it);
  const all = await chrome.storage.sync.get(null);
  for (const [k, v] of Object.entries(all)) {
    if (k.startsWith(SYNC_PREFIX)) await applySyncedPin(k.slice(SYNC_PREFIX.length), v);
  }
}

// ---------- Pegado en la página ----------
// Estas funciones se serializan y se ejecutan dentro de la página: deben ser autónomas.
function probeEditable() {
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (!el || /^(IFRAME|FRAME)$/.test(el.tagName)) return false;
  const isInput = el.tagName === 'TEXTAREA' ||
    (el.tagName === 'INPUT' && /^(text|search|url|tel|email|password|number|)$/i.test(el.getAttribute('type') || ''));
  return !!(isInput || el.isContentEditable);
}

function pageInsert(payload) {
  const { text, html, image, plain } = payload;
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (!el || /^(IFRAME|FRAME)$/.test(el.tagName)) return false;
  const isInput = el.tagName === 'TEXTAREA' ||
    (el.tagName === 'INPUT' && /^(text|search|url|tel|email|password|number|)$/i.test(el.getAttribute('type') || ''));
  const isCE = el.isContentEditable;
  if (!isInput && !isCE) return false;
  el.focus();

  // 1) Evento "paste" sintético: lo atienden editores como Gmail, Slack, Notion, GitHub…
  try {
    const dt = new DataTransfer();
    if (image) {
      const [meta, b64] = image.split(',');
      const mime = (meta.match(/:(.*?);/) || [])[1] || 'image/png';
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      dt.items.add(new File([bytes], 'imagen.' + (mime.split('/')[1] || 'png'), { type: mime }));
    } else {
      dt.setData('text/plain', text);
      if (html && !plain) dt.setData('text/html', html);
    }
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true, composed: true });
    if (!el.dispatchEvent(ev)) return true; // La página lo gestionó.
  } catch (e) { /* continúa con el método manual */ }

  // 2) Inserción manual.
  if (image) return isCE ? document.execCommand('insertHTML', false, `<img src="${image}">`) : false;
  if (isCE && html && !plain && document.execCommand('insertHTML', false, html)) return true;
  if (document.execCommand('insertText', false, text)) return true;
  if (isInput) {
    try {
      const s = el.selectionStart ?? el.value.length;
      const e = el.selectionEnd ?? s;
      el.setRangeText(text, s, e, 'end');
    } catch { el.value += text; }
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: text }));
    return true;
  }
  return false;
}

async function insertInTab(tabId, payload, frameId) {
  try {
    if (frameId === undefined) {
      const probes = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: probeEditable });
      const ok = probes.filter((r) => r.result);
      if (!ok.length) return false;
      frameId = (ok.find((r) => r.frameId === 0) || ok[0]).frameId;
    }
    const [res] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      func: pageInsert,
      args: [payload]
    });
    return !!res?.result;
  } catch (e) {
    // Páginas restringidas (chrome://, Web Store, visor de PDF…)
    return false;
  }
}

async function payloadFor(id, plain) {
  const it = (await getItems()).find((i) => i.id === id);
  if (!it) return null;
  if (it.type === 'image') {
    const key = 'img:' + it.id;
    const data = await chrome.storage.local.get(key);
    return { image: data[key] };
  }
  return { text: it.text, html: plain ? null : it.html, plain: !!plain };
}

// ---------- Menú contextual ----------
let menuTimer = null;
let menuBuilding = Promise.resolve();
function scheduleMenus() {
  clearTimeout(menuTimer);
  menuTimer = setTimeout(() => { menuBuilding = menuBuilding.then(rebuildMenus).catch(() => {}); }, 300);
}

const label = (t) => {
  const one = t.replace(/\s+/g, ' ').trim();
  return (one.length > 45 ? one.slice(0, 45) + '…' : one).replace(/&/g, '&&');
};

async function rebuildMenus() {
  await chrome.contextMenus.removeAll();
  const s = await loadSettings();
  if (!s.contextMenu) return;
  chrome.contextMenus.create({ id: 'root', title: 'Pegar desde Portapapeles+', contexts: ['editable'] });
  const texts = (await getItems()).filter((i) => i.type !== 'image');
  const pinned = texts.filter((i) => i.pinned).slice(0, 8);
  const recent = texts.filter((i) => !i.pinned).slice(0, 10);
  if (!pinned.length && !recent.length) {
    chrome.contextMenus.create({ id: 'empty', parentId: 'root', title: '(historial vacío)', enabled: false, contexts: ['editable'] });
  }
  for (const it of pinned) chrome.contextMenus.create({ id: 'paste:' + it.id, parentId: 'root', title: '📌 ' + label(it.text), contexts: ['editable'] });
  if (pinned.length && recent.length) chrome.contextMenus.create({ id: 'sep1', parentId: 'root', type: 'separator', contexts: ['editable'] });
  for (const it of recent) chrome.contextMenus.create({ id: 'paste:' + it.id, parentId: 'root', title: label(it.text), contexts: ['editable'] });
  chrome.contextMenus.create({ id: 'sep2', parentId: 'root', type: 'separator', contexts: ['editable'] });
  chrome.contextMenus.create({ id: 'options', parentId: 'root', title: 'Configuración…', contexts: ['editable'] });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'options') return chrome.runtime.openOptionsPage();
  const id = String(info.menuItemId);
  if (!id.startsWith('paste:') || !tab) return;
  const payload = await payloadFor(id.slice(6), false);
  if (!payload) return;
  await writeViaOffscreen(payload.text, payload.html);
  await insertInTab(tab.id, payload, info.frameId);
});

// ---------- Mensajes ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target !== 'background') return;
  const reply = (p) => { p.then((r) => sendResponse(r ?? { ok: true })).catch((e) => sendResponse({ ok: false, error: String(e) })); return true; };

  switch (msg.type) {
    case 'offscreen-ready': return reply(offscreenConfig());
    case 'clip': return reply(addClip(msg.data));
    case 'page-copy': return reply(handlePageCopy(msg, sender));
    case 'pin': return reply(togglePin(msg.id));
    case 'delete': return reply(deleteItem(msg.id));
    case 'clear': return reply(clearUnpinned());
    case 'clear-everything': return reply(clearEverything());
    case 'import': return reply(importItems(msg.items));
    case 'paste-item':
      return reply((async () => {
        const payload = await payloadFor(msg.id, msg.plain);
        return { ok: payload ? await insertInTab(msg.tabId, payload) : false };
      })());
    case 'insert-text':
      return reply((async () => ({ ok: await insertInTab(msg.tabId, { text: msg.text, plain: true }) }))());
  }
});

// ---------- Cambios de almacenamiento ----------
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) {
    const oldS = { ...DEFAULT_SETTINGS, ...(changes.settings.oldValue || {}) };
    const newS = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) };
    pushConfig();
    scheduleMenus();
    if (newS.sync && !oldS.sync) syncAll();
    if (newS.maxItems !== oldS.maxItems) {
      serial(async () => {
        const { keep, removed } = enforceLimit(await getItems(), newS.maxItems);
        if (removed.length) { await deleteAssets(removed); await saveItems(keep); }
      });
    }
  }
  if (area === 'sync') {
    loadSettings().then((s) => {
      if (!s.sync) return;
      for (const [k, ch] of Object.entries(changes)) {
        if (k.startsWith(SYNC_PREFIX)) applySyncedPin(k.slice(SYNC_PREFIX.length), ch.newValue);
      }
    });
  }
});

// ---------- Ciclo de vida ----------
chrome.runtime.onInstalled.addListener(async () => {
  const { settings } = await chrome.storage.local.get('settings');
  if (!settings) await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
  scheduleMenus();
  await ensureOffscreen();
});

chrome.runtime.onStartup.addListener(async () => {
  const s = await loadSettings();
  if (s.clearOnStartup) await clearUnpinned();
  scheduleMenus();
  await ensureOffscreen();
  syncAll();
});

// Cada vez que el service worker despierta, garantiza que el lector exista.
ensureOffscreen().catch((e) => console.error('[Portapapeles+] offscreen:', e));
