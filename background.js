// Núcleo de Portapapeles+: guarda el historial (opcionalmente cifrado), coordina el lector
// del portapapeles del sistema, los datos sensibles, los fragmentos, el menú contextual,
// la sincronización y el pegado en páginas.
//
// En Chrome se ejecuta como service worker y usa un documento offscreen para leer el
// portapapeles. En Firefox se carga desde background.html junto con offscreen.js.
import { ext, DEFAULT_SETTINGS, loadSettings, hashString, normalizeForHash, isPaused, isExcludedHost } from './lib/common.js';
import { detectSensitive } from './lib/sensitive.js';
import { cleanTextIfUrl } from './lib/transforms.js';
import * as V from './lib/vault.js';

const chrome = ext;
const HAS_OFFSCREEN = !!chrome.offscreen;
const actionApi = chrome.action || chrome.browserAction;
const OFFSCREEN_PATH = 'offscreen.html';
const SYNC_PREFIX = 'pin:';
const SYNC_SALT_KEY = 'pp:salt';
const SYNC_MAX_CHARS = 1500;
const IGNORE_MS = 15000;
const EXT_ORIGIN = chrome.runtime.getURL('');

class LockedError extends Error {
  constructor() { super('LOCKED'); }
}

// ---------- Almacenamiento de sesión (solo memoria; se borra al cerrar el navegador) ----------
const mem = new Map();
const session = {
  async get(k) {
    if (chrome.storage.session) return (await chrome.storage.session.get(k))[k];
    return mem.get(k);
  },
  async set(obj) {
    if (chrome.storage.session) return chrome.storage.session.set(obj);
    for (const [k, v] of Object.entries(obj)) mem.set(k, v);
  },
  async remove(keys) {
    if (chrome.storage.session) return chrome.storage.session.remove(keys);
    for (const k of [].concat(keys)) mem.delete(k);
  }
};
try {
  // Los content scripts NO pueden leer la memoria de sesión (donde vive la clave descifrada).
  chrome.storage.session?.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })?.catch?.(() => {});
} catch { /* no soportado */ }

// ---------- Cola de operaciones ----------
let opQueue = Promise.resolve();
function serial(fn) {
  const p = opQueue.then(fn);
  opQueue = p.catch((e) => { if (!(e instanceof LockedError)) console.error('[Portapapeles+]', e); });
  return p;
}

async function getItems() {
  return (await chrome.storage.local.get('items')).items || [];
}

async function saveItems(items) {
  await chrome.storage.local.set({ items });
  scheduleMenus();
}

async function getSnippets() {
  return (await chrome.storage.local.get('snippets')).snippets || [];
}

async function saveSettingsPatch(patch) {
  const s = await loadSettings();
  await chrome.storage.local.set({ settings: { ...s, ...patch } });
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

// ---------- Bóveda (PIN) ----------
async function getVault() {
  return (await chrome.storage.local.get('vault')).vault || null;
}

async function vaultState() {
  const vault = await getVault();
  const key = vault ? await session.get('vaultKey') : null;
  return { vault, key, enabled: !!vault, locked: !!vault && !key };
}

/** Devuelve los campos privados de un elemento {text, html, source}. */
async function openItem(it, key) {
  if (!it.enc) return { text: it.text, html: it.html || '', source: it.source || null };
  if (!key) throw new LockedError();
  return V.open(it.enc, key);
}

/** Aplica los campos privados a un elemento, cifrándolos si hay bóveda. */
async function setItemFields(it, fields, vault) {
  delete it.text; delete it.html; delete it.source; delete it.enc;
  if (vault) it.enc = await V.seal(fields, vault.pub);
  else Object.assign(it, fields);
  return it;
}

async function storeImage(id, dataUrl, vault) {
  await chrome.storage.local.set({ ['img:' + id]: vault ? { enc: await V.seal(dataUrl, vault.pub) } : dataUrl });
}

async function loadImage(id, key) {
  const v = (await chrome.storage.local.get('img:' + id))['img:' + id];
  if (!v) return null;
  if (typeof v === 'string') return v;
  if (!key) throw new LockedError();
  return V.open(v.enc, key);
}

async function openSnippet(sn, key) {
  if (!sn.enc) return sn.text;
  if (!key) throw new LockedError();
  return V.open(sn.enc, key);
}

async function failState() {
  return (await chrome.storage.local.get('vaultFails')).vaultFails || { count: 0, until: 0 };
}

async function unlock(pin) {
  const vault = await getVault();
  if (!vault) return { ok: true };
  const fails = await failState();
  if (fails.until > Date.now()) {
    return { ok: false, error: `Demasiados intentos. Espera ${Math.ceil((fails.until - Date.now()) / 1000)} s.` };
  }
  try {
    const key = await V.unlockVault(vault, pin);
    await session.set({ vaultKey: key, lastActivity: Date.now() });
    await chrome.storage.local.set({ vaultFails: { count: 0, until: 0 } });
    await setupSyncKey(pin);
    scheduleMenus();
    syncAll();
    return { ok: true };
  } catch {
    fails.count++;
    if (fails.count >= 5) fails.until = Date.now() + Math.min(3600e3, 30e3 * 2 ** (fails.count - 5));
    await chrome.storage.local.set({ vaultFails: fails });
    const wait = fails.until > Date.now() ? ` Bloqueado ${Math.ceil((fails.until - Date.now()) / 1000)} s.` : '';
    return { ok: false, error: `PIN incorrecto (${fails.count} intento${fails.count === 1 ? '' : 's'}).${wait}` };
  }
}

async function lockVault() {
  await session.remove(['vaultKey', 'syncKey']);
  V.forgetKeys();
  scheduleMenus();
}

function enableVault(pin) {
  return serial(async () => {
    if (await getVault()) throw new Error('El bloqueo con PIN ya está activado');
    const { vault, privateKey } = await V.createVault(pin);
    const items = await getItems();
    for (const it of items) {
      if (it.type === 'image') {
        const img = await loadImage(it.id, null).catch(() => null);
        if (img) await storeImage(it.id, img, vault);
      } else if (!it.enc) {
        await setItemFields(it, { text: it.text, html: it.html || '', source: it.source || null }, vault);
      }
    }
    const snippets = await getSnippets();
    for (const sn of snippets) {
      if (!sn.enc) { sn.enc = await V.seal(sn.text, vault.pub); delete sn.text; }
    }
    await chrome.storage.local.set({ vault, items, snippets, vaultFails: { count: 0, until: 0 } });
    await session.set({ vaultKey: privateKey, lastActivity: Date.now() });
    await setupSyncKey(pin);
    scheduleMenus();
    await repushAllPins();
    return { ok: true };
  });
}

function disableVault(pin) {
  return serial(async () => {
    const vault = await getVault();
    if (!vault) return { ok: true };
    let key;
    try { key = await V.unlockVault(vault, pin); } catch { return { ok: false, error: 'PIN incorrecto' }; }
    const items = await getItems();
    for (const it of items) {
      if (it.type === 'image') {
        const img = await loadImage(it.id, key).catch(() => null);
        if (img) await storeImage(it.id, img, null);
      } else if (it.enc) {
        await setItemFields(it, await V.open(it.enc, key), null);
      }
    }
    const snippets = await getSnippets();
    for (const sn of snippets) {
      if (sn.enc) { sn.text = await V.open(sn.enc, key); delete sn.enc; }
    }
    await chrome.storage.local.set({ items, snippets });
    await chrome.storage.local.remove(['vault', 'vaultFails']);
    await lockVault();
    await repushAllPins();
    scheduleMenus();
    return { ok: true };
  });
}

async function changePin(oldPin, newPin) {
  const vault = await getVault();
  if (!vault) return { ok: false, error: 'El bloqueo con PIN no está activado' };
  try {
    const updated = await V.changeVaultPin(vault, oldPin, newPin);
    await chrome.storage.local.set({ vault: updated });
    await setupSyncKey(newPin);
    await repushAllPins();
    return { ok: true };
  } catch {
    return { ok: false, error: 'El PIN actual no es correcto' };
  }
}

/** "Olvidé mi PIN": borra todo lo cifrado. No hay forma de recuperarlo (es intencional). */
function wipeVault() {
  return serial(async () => {
    const items = await getItems();
    await deleteAssets(items);
    for (const it of items) if (it.pinned) await removePinFromSync(it.hash);
    await chrome.storage.local.set({ items: [], snippets: [] });
    await chrome.storage.local.remove(['vault', 'vaultFails']);
    await lockVault();
    return { ok: true };
  });
}

// ---------- Documento offscreen / lector del portapapeles ----------
let creatingOffscreen = null;
async function ensureOffscreen() {
  if (!HAS_OFFSCREEN) return;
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
    polling: s.enabled && s.captureMode === 'system' && !isPaused(s),
    interval: Math.max(300, Number(s.pollInterval) || 1000),
    captureImages: s.captureImages,
    maxImageBytes: s.maxImageMB * 1024 * 1024
  };
}

/** Envía un mensaje al lector: offscreen en Chrome, misma página en Firefox. */
async function toReader(msg) {
  if (!HAS_OFFSCREEN) return globalThis.__clipReader?.handle(msg);
  await ensureOffscreen();
  return chrome.runtime.sendMessage({ target: 'offscreen', ...msg }).catch(() => false);
}

async function pushConfig() {
  await toReader({ type: 'config', config: await offscreenConfig() });
  updateBadge();
}

// ---------- Ignorados (sitios excluidos / incógnito) ----------
async function ignoreHash(hash) {
  const ignore = (await session.get('ignore')) || {};
  const now = Date.now();
  for (const k of Object.keys(ignore)) if (ignore[k] < now) delete ignore[k];
  ignore[hash] = now + IGNORE_MS;
  await session.set({ ignore });
}

async function isIgnored(hash) {
  const ignore = (await session.get('ignore')) || {};
  return ignore[hash] && ignore[hash] > Date.now();
}

// ---------- Vaciado diferido del portapapeles (datos sensibles) ----------
async function scheduleClipboardClear(hash, seconds) {
  const pending = (await session.get('pendingClears')) || [];
  pending.push({ hash, at: Date.now() + seconds * 1000 });
  await session.set({ pendingClears: pending });
}

// ---------- Alta de elementos ----------
function addClip(data) {
  return serial(async () => {
    const s = await loadSettings();
    if (!s.enabled || isPaused(s)) return;
    if (data.type !== 'image' && !(data.text || '').trim()) return;
    if (data.type === 'image' && (!s.captureImages || !data.image)) return;

    let text = data.text;
    let html = data.html || '';
    let cleaned = false;
    let sensitive = null;

    if (data.type !== 'image') {
      if (await isIgnored(hashString(normalizeForHash(text)))) return;
      sensitive = detectSensitive(text);
      if (sensitive) {
        if (s.clearClipboardAfterSensitive) await scheduleClipboardClear(hashString(normalizeForHash(text)), s.sensitiveSeconds);
        if (s.sensitiveMode === 'ignore') return;
        html = ''; // nunca se guarda el formato de un dato sensible
      } else if (s.cleanTrackingLinks) {
        const c = cleanTextIfUrl(text);
        if (c) { text = c; html = ''; cleaned = true; }
      }
    }

    const hash = data.type === 'image' ? 'i' + data.sig : hashString(normalizeForHash(text));
    if (await isIgnored(hash)) return;

    const { vault, key } = await vaultState();
    const items = await getItems();
    const idx = items.findIndex((i) => i.hash === hash);
    const now = Date.now();

    if (idx >= 0) {
      const [it] = items.splice(idx, 1);
      it.created = now;
      if (it.sensitive?.expires) it.sensitive.expires = now + s.sensitiveSeconds * 1000;
      // Completa el formato o el origen si antes no se conocían.
      if (it.type !== 'image' && !it.sensitive && (html || data.source) && (!it.enc || key)) {
        try {
          const f = await openItem(it, key);
          if ((!f.html && html) || (!f.source && data.source)) {
            await setItemFields(it, { text: f.text, html: f.html || html, source: f.source || data.source || null }, vault);
            if (html) it.type = 'html';
          }
        } catch { /* bloqueado: se deja como estaba */ }
      }
      items.unshift(it);
    } else {
      if (data.type === 'image' && data.image.length * 0.75 > s.maxImageMB * 1024 * 1024) return;
      const it = { id: crypto.randomUUID(), type: data.type, hash, created: now, pinned: false, folder: null };
      if (sensitive) {
        it.sensitive = { kind: sensitive.kind, label: sensitive.label, expires: s.sensitiveMode === 'expire' ? now + s.sensitiveSeconds * 1000 : 0 };
      }
      if (cleaned) it.cleaned = true;
      if (data.type === 'image') {
        it.width = data.width || null;
        it.height = data.height || null;
        await storeImage(it.id, data.image, vault);
      } else {
        it.type = html ? 'html' : 'text';
        await setItemFields(it, { text, html: html.slice(0, 1_000_000), source: data.source || null }, vault);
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
  const excluded = isExcludedHost(s, url);
  const incognito = sender.tab?.incognito && s.ignoreIncognito;
  const hash = hashString(normalizeForHash(msg.text));

  if (excluded || incognito) {
    // El lector del sistema también verá esta copia: se marca para ignorarla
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
  await addClip({ type: msg.html ? 'html' : 'text', text: msg.text, html: msg.html, source: msg.source });
}

// ---------- Operaciones del usuario ----------
function togglePin(id) {
  return serial(async () => {
    const items = await getItems();
    const it = items.find((i) => i.id === id);
    if (!it) return;
    it.pinned = !it.pinned;
    if (it.pinned && it.sensitive) it.sensitive.expires = 0; // anclar a propósito lo conserva
    if (!it.pinned) it.folder = null;
    await saveItems(items);
    if (it.pinned) await pushPin(it); else await removePinFromSync(it.hash);
  });
}

function setFolder(id, folder) {
  return serial(async () => {
    const items = await getItems();
    const it = items.find((i) => i.id === id);
    if (!it) return;
    it.folder = (folder || '').trim().slice(0, 40) || null;
    if (it.folder && !it.pinned) {
      it.pinned = true;
      if (it.sensitive) it.sensitive.expires = 0;
      await pushPin(it);
    }
    await saveItems(items);
  });
}

function updateItemText(id, text) {
  return serial(async () => {
    if (!(text || '').trim()) throw new Error('El texto no puede quedar vacío');
    const { vault } = await vaultState();
    const items = await getItems();
    const it = items.find((i) => i.id === id);
    if (!it || it.type === 'image') return;
    const { key } = await vaultState();
    const old = await openItem(it, key);
    const oldHash = it.hash;
    it.hash = hashString(normalizeForHash(text));
    it.type = 'text';
    const sens = detectSensitive(text);
    it.sensitive = sens ? { kind: sens.kind, label: sens.label, expires: 0 } : null;
    delete it.cleaned;
    await setItemFields(it, { text, html: '', source: old.source }, vault);
    // Si ya había otro elemento igual sin anclar, se elimina el duplicado.
    const dupes = items.filter((i) => i !== it && i.hash === it.hash && !i.pinned);
    await saveItems(items.filter((i) => !dupes.includes(i)));
    if (it.pinned) { await removePinFromSync(oldHash); await pushPin(it); }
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

function deleteMany(ids) {
  return serial(async () => {
    const set = new Set(ids);
    const items = await getItems();
    const removed = items.filter((i) => set.has(i.id));
    await deleteAssets(removed);
    await saveItems(items.filter((i) => !set.has(i.id)));
    for (const it of removed) if (it.pinned) await removePinFromSync(it.hash);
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

async function listItems() {
  const { key, locked } = await vaultState();
  if (locked) return { locked: true, items: [] };
  const s = await loadSettings();
  const now = Date.now();
  const out = [];
  for (const it of await getItems()) {
    if (it.sensitive?.expires && it.sensitive.expires <= now && !it.pinned) continue;
    const base = {
      id: it.id, type: it.type, created: it.created, pinned: it.pinned, folder: it.folder || null,
      sensitive: it.sensitive || null, cleaned: !!it.cleaned, synced: !!it.synced, width: it.width, height: it.height
    };
    if (it.type !== 'image') {
      try {
        const f = await openItem(it, key);
        base.text = f.text;
        base.hasHtml = !!f.html;
        base.source = f.source;
      } catch { continue; }
    }
    out.push(base);
  }
  return { locked: false, items: out, sensitiveMode: s.sensitiveMode };
}

async function exportData() {
  const { key, locked } = await vaultState();
  if (locked) throw new Error('Desbloquea el historial antes de exportar');
  const items = [];
  for (const it of await getItems()) {
    if (it.sensitive) continue; // los datos sensibles nunca se exportan
    const base = { type: it.type, hash: it.hash, created: it.created, pinned: it.pinned, folder: it.folder || null };
    if (it.type === 'image') {
      const image = await loadImage(it.id, key).catch(() => null);
      if (image) items.push({ ...base, image });
    } else {
      items.push({ ...base, ...(await openItem(it, key)) });
    }
  }
  const snippets = [];
  for (const sn of await getSnippets()) {
    snippets.push({ name: sn.name, trigger: sn.trigger, text: await openSnippet(sn, key), created: sn.created });
  }
  return { items, snippets };
}

function importData({ items: imported = [], snippets: importedSnippets = [] }) {
  return serial(async () => {
    const { vault, locked } = await vaultState();
    if (locked) throw new Error('Desbloquea el historial antes de importar');
    const s = await loadSettings();
    const items = await getItems();
    const known = new Set(items.map((i) => i.hash));
    let added = 0;
    for (const raw of imported) {
      if (!raw || !['text', 'html', 'image'].includes(raw.type)) continue;
      if (raw.type !== 'image' && typeof raw.text !== 'string') continue;
      const hash = raw.type === 'image' ? raw.hash : hashString(normalizeForHash(raw.text));
      if (!hash || known.has(hash)) continue;
      const it = {
        id: crypto.randomUUID(), type: raw.type, hash, created: Number(raw.created) || Date.now(),
        pinned: !!raw.pinned, folder: typeof raw.folder === 'string' ? raw.folder.slice(0, 40) : null
      };
      if (raw.type === 'image') {
        if (typeof raw.image !== 'string' || !raw.image.startsWith('data:image/')) continue;
        await storeImage(it.id, raw.image, vault);
      } else {
        const sens = detectSensitive(raw.text);
        if (sens) it.sensitive = { kind: sens.kind, label: sens.label, expires: 0 };
        await setItemFields(it, { text: raw.text, html: typeof raw.html === 'string' ? raw.html : '', source: raw.source || null }, vault);
      }
      items.push(it);
      known.add(hash);
      added++;
    }
    items.sort((a, b) => b.created - a.created);
    const { keep, removed } = enforceLimit(items, s.maxItems);
    await deleteAssets(removed);
    await saveItems(keep);

    const snippets = await getSnippets();
    const triggers = new Set(snippets.map((x) => x.trigger));
    for (const raw of importedSnippets) {
      if (!raw || typeof raw.trigger !== 'string' || typeof raw.text !== 'string' || triggers.has(raw.trigger)) continue;
      const sn = { id: crypto.randomUUID(), name: String(raw.name || raw.trigger).slice(0, 60), trigger: raw.trigger, created: Number(raw.created) || Date.now() };
      if (vault) sn.enc = await V.seal(raw.text, vault.pub); else sn.text = raw.text;
      snippets.push(sn);
      triggers.add(sn.trigger);
    }
    await chrome.storage.local.set({ snippets });
    return { ok: true, added };
  });
}

// ---------- Fragmentos (expansión de texto) ----------
const TRIGGER_RE = /^\S{2,32}$/;

async function listSnippets() {
  const { key, locked } = await vaultState();
  if (locked) return { locked: true, snippets: [] };
  const out = [];
  for (const sn of await getSnippets()) {
    out.push({ id: sn.id, name: sn.name, trigger: sn.trigger, text: await openSnippet(sn, key), created: sn.created });
  }
  return { locked: false, snippets: out };
}

function saveSnippet(input) {
  return serial(async () => {
    const { vault, locked } = await vaultState();
    if (locked) throw new Error('Desbloquea el historial primero');
    const trigger = String(input.trigger || '').trim();
    const name = String(input.name || '').trim().slice(0, 60) || trigger;
    const text = String(input.text || '');
    if (!TRIGGER_RE.test(trigger)) throw new Error('El atajo debe tener entre 2 y 32 caracteres, sin espacios (por ejemplo ;firma).');
    if (!text.trim()) throw new Error('El texto del fragmento no puede estar vacío.');
    const snippets = await getSnippets();
    if (snippets.some((x) => x.trigger === trigger && x.id !== input.id)) throw new Error('Ya existe un fragmento con ese atajo.');
    let sn = snippets.find((x) => x.id === input.id);
    if (!sn) { sn = { id: crypto.randomUUID(), created: Date.now() }; snippets.push(sn); }
    sn.name = name;
    sn.trigger = trigger;
    delete sn.text; delete sn.enc;
    if (vault) sn.enc = await V.seal(text, vault.pub); else sn.text = text;
    await chrome.storage.local.set({ snippets });
    return { ok: true, id: sn.id };
  });
}

function deleteSnippet(id) {
  return serial(async () => {
    const snippets = (await getSnippets()).filter((x) => x.id !== id);
    await chrome.storage.local.set({ snippets });
  });
}

async function snippetAllowed(sender) {
  const s = await loadSettings();
  if (!s.snippetsEnabled) return false;
  if (sender.tab?.incognito && s.ignoreIncognito) return false;
  return !isExcludedHost(s, sender.url || sender.tab?.url || '');
}

async function expandSnippet(trigger) {
  const sn = (await getSnippets()).find((x) => x.trigger === trigger);
  if (!sn) return { text: null };
  const { key } = await vaultState();
  let text;
  try { text = await openSnippet(sn, key); } catch { return { locked: true }; }

  const now = new Date();
  if (text.includes('{portapapeles}')) {
    let last = '';
    try {
      const it = (await getItems()).find((i) => i.type !== 'image' && !i.sensitive);
      if (it) last = (await openItem(it, key)).text;
    } catch { /* bloqueado */ }
    text = text.split('{portapapeles}').join(last);
  }
  text = text
    .split('{fecha}').join(now.toLocaleDateString('es'))
    .split('{hora}').join(now.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' }));
  const cursor = text.indexOf('{cursor}');
  if (cursor >= 0) text = text.replace('{cursor}', '');
  return { text, cursorFromEnd: cursor >= 0 ? text.length - cursor : 0 };
}

// ---------- Sincronización de anclados ----------
async function setupSyncKey(pin) {
  try {
    let salt = (await chrome.storage.sync.get(SYNC_SALT_KEY))[SYNC_SALT_KEY];
    if (!salt) {
      salt = V.randomSaltB64();
      await chrome.storage.sync.set({ [SYNC_SALT_KEY]: salt });
    }
    await session.set({ syncKey: await V.deriveRawKey(pin, salt) });
  } catch (e) {
    console.warn('[Portapapeles+] sync key:', e.message);
  }
}

async function pushPin(it) {
  const s = await loadSettings();
  if (!s.sync || it.type === 'image' || it.sensitive) return;
  const { vault, key } = await vaultState();
  let f;
  try { f = await openItem(it, key); } catch { return; }
  if (!f.text || f.text.length > SYNC_MAX_CHARS) return;
  let value = { t: f.text, c: it.created, f: it.folder || undefined };
  if (vault) {
    const syncKey = await session.get('syncKey');
    if (!syncKey) return;
    value = { e: await V.encryptRaw(value, syncKey) };
  }
  try {
    await chrome.storage.sync.set({ [SYNC_PREFIX + it.hash]: value });
  } catch (e) {
    console.warn('[Portapapeles+] No se pudo sincronizar:', e.message);
  }
}

async function removePinFromSync(hash) {
  const s = await loadSettings();
  if (!s.sync) return;
  await chrome.storage.sync.remove(SYNC_PREFIX + hash).catch(() => {});
}

async function repushAllPins() {
  for (const it of (await getItems()).filter((i) => i.pinned)) await pushPin(it);
}

async function decodeSyncValue(value) {
  if (!value) return null;
  if (!value.e) return value;
  const syncKey = await session.get('syncKey');
  if (!syncKey) return null;
  try { return await V.decryptRaw(value.e, syncKey); } catch { return null; }
}

function applySyncedPin(hash, rawValue) {
  return serial(async () => {
    const { vault, locked } = await vaultState();
    if (locked) return; // se aplicará al desbloquear
    const items = await getItems();
    const it = items.find((i) => i.hash === hash);
    if (rawValue) {
      const value = await decodeSyncValue(rawValue);
      if (!value || typeof value.t !== 'string') return;
      if (it) {
        if (it.pinned) return;
        it.pinned = true;
        it.folder = value.f || it.folder || null;
      } else {
        const sens = detectSensitive(value.t);
        if (sens) return;
        const n = { id: crypto.randomUUID(), type: 'text', hash, created: value.c || Date.now(), pinned: true, folder: value.f || null, synced: true };
        await setItemFields(n, { text: value.t, html: '', source: null }, vault);
        items.push(n);
      }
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
  await repushAllPins();
  const all = await chrome.storage.sync.get(null);
  for (const [k, v] of Object.entries(all)) {
    if (k.startsWith(SYNC_PREFIX)) await applySyncedPin(k.slice(SYNC_PREFIX.length), v);
  }
}

// ---------- Pegado en la página ----------
// lib/insert.js define globalThis.__ppInsert dentro de la página (también lo carga el content script).
async function injectInserter(target) {
  await chrome.scripting.executeScript({ target, files: ['lib/insert.js'] });
}

async function insertInTab(tabId, payload, frameId) {
  try {
    if (frameId === undefined) {
      await injectInserter({ tabId, allFrames: true });
      const probes = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true }, func: () => !!globalThis.__ppInsert?.probe()
      });
      const ok = probes.filter((r) => r.result);
      if (!ok.length) return false;
      frameId = (ok.find((r) => r.frameId === 0) || ok[0]).frameId;
    } else {
      await injectInserter({ tabId, frameIds: [frameId] });
    }
    const [res] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      func: (p) => !!globalThis.__ppInsert?.insertActive(p),
      args: [payload]
    });
    return !!res?.result;
  } catch {
    return false; // páginas restringidas (chrome://, tienda, visor de PDF…)
  }
}

// ---------- Panel flotante dentro de la página ----------
// El content script crea un iframe con popup.html?mode=overlay#<token>. El token (de un solo
// uso, 30 s) demuestra que ese marco lo creó nuestro content script y no una página que
// incrusta popup.html para engañar al usuario (clickjacking) o recibir lo que pega.
const frameKey = (sender) => `${sender.tab?.id}:${sender.documentId || sender.frameId}`;

async function overlayToken(msg, sender) {
  if (!sender.tab || sender.frameId !== 0) throw new Error('No permitido');
  const token = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const now = Date.now();
  const tokens = ((await session.get('overlayTokens')) || []).filter((t) => t.exp > now);
  tokens.push({ token, tabId: sender.tab.id, pip: !!msg.pip, exp: now + 30e3 });
  await session.set({ overlayTokens: tokens });
  return { token };
}

async function overlayHello(msg, sender) {
  const now = Date.now();
  const tokens = ((await session.get('overlayTokens')) || []).filter((t) => t.exp > now);
  // La ventana PiP es otra pestaña: su token no se ata a la pestaña de origen.
  const i = tokens.findIndex((t) => t.token === String(msg.token || '') && (t.pip || t.tabId === sender.tab?.id));
  if (i < 0) throw new Error('No autorizado');
  tokens.splice(i, 1);
  const auth = ((await session.get('overlayAuth')) || []).slice(-50);
  auth.push(frameKey(sender));
  await session.set({ overlayTokens: tokens, overlayAuth: auth });
  return { ok: true };
}

async function frameAuthorized(sender) {
  return ((await session.get('overlayAuth')) || []).includes(frameKey(sender));
}

function toTabTop(tabId, msg) {
  return chrome.tabs.sendMessage(tabId, { type: 'pp-overlay', ...msg }, { frameId: 0 });
}

async function overlayInsert(tabId, payload, keepOpen) {
  const r = await toTabTop(tabId, { action: 'insert', payload, keepOpen: !!keepOpen }).catch(() => null);
  if (r?.retry) return { ok: await insertInTab(tabId, payload) }; // el campo está en un iframe
  return { ok: !!r?.ok };
}

async function overlayOpen(tabId) {
  try {
    return { ok: !!(await toTabTop(tabId, { action: 'toggle' }))?.ok };
  } catch {
    // Pestaña abierta antes de instalar la extensión: se inyecta el content script.
    try {
      await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['lib/insert.js', 'content.js'] });
      return { ok: !!(await toTabTop(tabId, { action: 'toggle' }))?.ok };
    } catch {
      return { ok: false }; // página restringida: se usa la ventana emergente
    }
  }
}


async function getItemContent(id) {
  const it = (await getItems()).find((i) => i.id === id);
  if (!it) return null;
  const { key } = await vaultState();
  if (it.type === 'image') return { type: 'image', image: await loadImage(it.id, key) };
  const f = await openItem(it, key);
  return { type: it.type, text: f.text, html: f.html, source: f.source };
}

async function payloadFor(id, plain) {
  const c = await getItemContent(id);
  if (!c) return null;
  if (c.type === 'image') return { image: c.image };
  return { text: c.text, html: plain ? null : c.html, plain: !!plain };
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
  const ctx = ['editable'];
  chrome.contextMenus.create({ id: 'root', title: 'Pegar desde Portapapeles+', contexts: ctx });
  const { key, locked } = await vaultState();
  if (locked) {
    chrome.contextMenus.create({ id: 'locked', parentId: 'root', title: '🔒 Historial bloqueado — ábrelo para desbloquear', enabled: false, contexts: ctx });
    return;
  }
  const texts = (await getItems()).filter((i) => i.type !== 'image' && !i.sensitive);
  const pinned = texts.filter((i) => i.pinned).slice(0, 8);
  const recent = texts.filter((i) => !i.pinned).slice(0, 10);
  if (!pinned.length && !recent.length) {
    chrome.contextMenus.create({ id: 'empty', parentId: 'root', title: '(historial vacío)', enabled: false, contexts: ctx });
  }
  const add = async (it, prefix) => {
    try {
      const { text } = await openItem(it, key);
      chrome.contextMenus.create({ id: 'paste:' + it.id, parentId: 'root', title: prefix + label(text), contexts: ctx });
    } catch { /* omitido */ }
  };
  for (const it of pinned) await add(it, '📌 ');
  if (pinned.length && recent.length) chrome.contextMenus.create({ id: 'sep1', parentId: 'root', type: 'separator', contexts: ctx });
  for (const it of recent) await add(it, '');
  chrome.contextMenus.create({ id: 'sep2', parentId: 'root', type: 'separator', contexts: ctx });
  chrome.contextMenus.create({ id: 'options', parentId: 'root', title: 'Configuración…', contexts: ctx });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'options') return chrome.runtime.openOptionsPage();
  const id = String(info.menuItemId);
  if (!id.startsWith('paste:') || !tab) return;
  const payload = await payloadFor(id.slice(6), false).catch(() => null);
  if (!payload) return;
  await toReader({ type: 'write', text: payload.text, html: payload.html });
  await insertInTab(tab.id, payload, info.frameId);
});

// ---------- Insignia (pausa) ----------
async function updateBadge() {
  if (!actionApi) return;
  const s = await loadSettings();
  const paused = isPaused(s);
  await actionApi.setBadgeText({ text: paused ? 'II' : (!s.enabled ? 'off' : '') });
  await actionApi.setBadgeBackgroundColor({ color: '#777' });
  await actionApi.setTitle({ title: paused ? 'Portapapeles+ (en pausa)' : 'Portapapeles+ (Alt+Shift+V)' });
}

// ---------- Mantenimiento periódico ----------
async function maintenance() {
  const s = await loadSettings();
  const now = Date.now();

  await serial(async () => {
    const items = await getItems();
    const expired = items.filter((i) => !i.pinned && (
      (i.sensitive?.expires && i.sensitive.expires <= now) ||
      (s.retentionHours > 0 && now - i.created > s.retentionHours * 3600e3)));
    if (expired.length) {
      await deleteAssets(expired);
      await saveItems(items.filter((i) => !expired.includes(i)));
    }
  });

  const pending = (await session.get('pendingClears')) || [];
  const due = pending.filter((p) => p.at <= now);
  if (due.length) {
    await session.set({ pendingClears: pending.filter((p) => p.at > now) });
    for (const p of due) await toReader({ type: 'clear-if', hash: p.hash });
  }

  const vs = await vaultState();
  if (vs.enabled && vs.key && s.autoLockMinutes > 0) {
    const last = (await session.get('lastActivity')) || 0;
    if (now - last > s.autoLockMinutes * 60e3) await lockVault();
  }

  if (s.pausedUntil > 0 && s.pausedUntil <= now) await saveSettingsPatch({ pausedUntil: 0 });
}

chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'tick') maintenance(); });

async function ensureAlarm() {
  if (!(await chrome.alarms.get('tick'))) chrome.alarms.create('tick', { periodInMinutes: 0.5 });
}

// ---------- Mensajes ----------
const CONTENT_ALLOWED = new Set(['page-copy', 'snippet-triggers', 'snippet-expand', 'overlay-token']);

function isTrusted(sender) {
  return sender.id === chrome.runtime.id && (sender.url || '').startsWith(EXT_ORIGIN);
}

async function handle(msg, sender) {
  const trusted = isTrusted(sender);
  if (!trusted && !CONTENT_ALLOWED.has(msg.type)) throw new Error('No permitido');
  // popup.html dentro de un marco (panel flotante) solo responde si lo creó nuestro content script.
  if (trusted && /\/popup\.html/.test(sender.url || '') && sender.frameId &&
      msg.type !== 'overlay-hello' && !(await frameAuthorized(sender))) {
    throw new Error('No autorizado');
  }
  if (trusted && !/offscreen\.html|background\.html/.test(sender.url || '')) {
    await session.set({ lastActivity: Date.now() });
  }

  switch (msg.type) {
    // --- Contenido de páginas ---
    case 'page-copy': return handlePageCopy(msg, sender);
    case 'snippet-triggers': {
      if (!(await snippetAllowed(sender))) return { triggers: [] };
      return { triggers: (await getSnippets()).map((x) => x.trigger) };
    }
    case 'snippet-expand': {
      if (!(await snippetAllowed(sender))) return { text: null };
      return expandSnippet(String(msg.trigger || ''));
    }

    // --- Lector del portapapeles ---
    case 'offscreen-ready': return offscreenConfig();
    case 'clip': return addClip(msg.data);

    // --- Popup / opciones ---
    case 'state': {
      const s = await loadSettings();
      const vs = await vaultState();
      return { vaultEnabled: vs.enabled, locked: vs.locked, paused: isPaused(s), pausedUntil: s.pausedUntil, settings: s };
    }
    case 'unlock': return unlock(String(msg.pin || ''));
    case 'lock': await lockVault(); return { ok: true };
    case 'list': return listItems();
    case 'item': return getItemContent(msg.id);
    case 'image': return { image: (await getItemContent(msg.id))?.image || null };
    case 'pin': return togglePin(msg.id);
    case 'folder': return setFolder(msg.id, msg.folder);
    case 'update-item': return updateItemText(msg.id, String(msg.text || ''));
    case 'delete': return deleteItem(msg.id);
    case 'delete-many': return deleteMany(msg.ids || []);
    case 'clear': return clearUnpinned();
    case 'clear-everything': return clearEverything();
    case 'pause': {
      const minutes = Number(msg.minutes);
      await saveSettingsPatch({ pausedUntil: minutes === 0 ? 0 : minutes < 0 ? -1 : Date.now() + minutes * 60e3 });
      return { ok: true };
    }
    case 'paste-item': {
      const payload = await payloadFor(msg.id, msg.plain);
      return { ok: payload ? await insertInTab(msg.tabId, payload) : false };
    }
    case 'insert-text':
      return { ok: await insertInTab(msg.tabId, { text: String(msg.text || ''), plain: true }) };

    // --- Panel flotante ---
    case 'overlay-token': return overlayToken(msg, sender);
    case 'overlay-hello': return overlayHello(msg, sender);
    case 'overlay-open': return overlayOpen(msg.tabId);
    case 'overlay-close':
      if (sender.tab) await toTabTop(sender.tab.id, { action: 'close' }).catch(() => {});
      return { ok: true };
    case 'overlay-insert': {
      if (!sender.tab) throw new Error('No permitido');
      const payload = await payloadFor(msg.id, msg.plain);
      return payload ? overlayInsert(sender.tab.id, payload, msg.keepOpen) : { ok: false };
    }
    case 'overlay-insert-text': {
      if (!sender.tab) throw new Error('No permitido');
      return overlayInsert(sender.tab.id, { text: String(msg.text || ''), plain: true }, msg.keepOpen);
    }
    case 'pip-open':
      if (!sender.tab) throw new Error('No permitido');
      return (await toTabTop(sender.tab.id, { action: 'pip' }).catch(() => null)) || { ok: false };
    case 'snippets-list': return listSnippets();
    case 'snippet-save': return saveSnippet(msg.snippet || {});
    case 'snippet-delete': return deleteSnippet(msg.id);
    case 'export-data': return exportData();
    case 'import': return importData(msg);
    case 'vault-enable': {
      const pin = String(msg.pin || '');
      if (pin.length < 4) throw new Error('El PIN debe tener al menos 4 caracteres');
      return enableVault(pin);
    }
    case 'vault-disable': return disableVault(String(msg.pin || ''));
    case 'vault-change': {
      const newPin = String(msg.newPin || '');
      if (newPin.length < 4) throw new Error('El PIN debe tener al menos 4 caracteres');
      return changePin(String(msg.oldPin || ''), newPin);
    }
    case 'vault-wipe': return wipeVault();
    default: throw new Error('Mensaje desconocido: ' + msg.type);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target !== 'background') return;
  handle(msg, sender)
    .then((r) => sendResponse(r ?? { ok: true }))
    .catch((e) => sendResponse({ ok: false, error: e instanceof LockedError ? 'LOCKED' : e.message, locked: e instanceof LockedError }));
  return true;
});

// En Firefox el lector vive en la misma página: se le da acceso directo.
if (!HAS_OFFSCREEN) {
  globalThis.__bgDispatch = (msg) => handle(msg, { id: chrome.runtime.id, url: chrome.runtime.getURL('background.html') });
}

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
  await chrome.storage.local.set({ settings: { ...DEFAULT_SETTINGS, ...(settings || {}) } });
  scheduleMenus();
  await ensureAlarm();
  await pushConfig();
});

chrome.runtime.onStartup.addListener(async () => {
  const s = await loadSettings();
  if (s.clearOnStartup) await clearUnpinned();
  scheduleMenus();
  await ensureAlarm();
  await pushConfig();
  syncAll();
});

// Cada vez que el fondo despierta: garantiza el lector, la alarma y la insignia.
pushConfig().catch((e) => console.error('[Portapapeles+] lector:', e));
ensureAlarm().catch(() => {});
