import { loadSettings } from './lib/common.js';

const $ = (s) => document.querySelector(s);
const bg = (msg) => chrome.runtime.sendMessage({ target: 'background', ...msg });
let settings;

function flashSaved() {
  $('#saved').classList.add('show');
  clearTimeout(flashSaved.t);
  flashSaved.t = setTimeout(() => $('#saved').classList.remove('show'), 1200);
}

function readField(el) {
  if (el.type === 'checkbox') return el.checked;
  if (el.dataset.type === 'number') {
    const n = Number(el.value);
    const min = Number(el.min || -Infinity);
    const max = Number(el.max || Infinity);
    return Math.min(max, Math.max(min, Number.isFinite(n) ? n : min));
  }
  if (el.dataset.type === 'lines') {
    return el.value.split('\n').map((l) => l.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')).filter(Boolean);
  }
  return el.value;
}

function writeField(el, value) {
  if (el.type === 'checkbox') el.checked = !!value;
  else if (el.dataset.type === 'lines') el.value = (value || []).join('\n');
  else el.value = value;
}

async function init() {
  settings = await loadSettings();
  for (const el of document.querySelectorAll('[data-key]')) {
    writeField(el, settings[el.dataset.key]);
    el.addEventListener('change', async () => {
      const value = readField(el);
      writeField(el, value);
      settings = { ...(await loadSettings()), [el.dataset.key]: value };
      await chrome.storage.local.set({ settings });
      flashSaved();
    });
  }
  const cmds = await chrome.commands.getAll();
  const action = cmds.find((c) => c.name === '_execute_action');
  $('#shortcut').textContent = action?.shortcut || 'sin asignar';
  updateStats();
}

async function updateStats() {
  const all = await chrome.storage.local.get(null);
  const items = all.items || [];
  const bytes = await chrome.storage.local.getBytesInUse(null);
  const pinned = items.filter((i) => i.pinned).length;
  $('#stats').textContent = `${items.length} elementos (${pinned} anclados) · ${(bytes / 1024 / 1024).toFixed(2)} MB usados`;
}

chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && ch.items) updateStats(); });

$('#shortcutBtn').addEventListener('click', () => {
  // Chrome/Edge/Brave usan la misma ruta interna para los atajos.
  const url = navigator.userAgent.includes('Edg/') ? 'edge://extensions/shortcuts' : 'chrome://extensions/shortcuts';
  chrome.tabs.create({ url });
});

$('#exportBtn').addEventListener('click', async () => {
  const all = await chrome.storage.local.get(null);
  const items = (all.items || []).map((it) => (it.type === 'image' ? { ...it, image: all['img:' + it.id] } : it));
  const blob = new Blob([JSON.stringify({ app: 'portapapeles-plus', version: 1, exported: new Date().toISOString(), items }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `portapapeles-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

$('#importBtn').addEventListener('click', () => $('#importFile').click());
$('#importFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!Array.isArray(data.items)) throw new Error('Formato no válido');
    await bg({ type: 'import', items: data.items });
    alert(`Importación completada (${data.items.length} elementos en el archivo).`);
  } catch (err) {
    alert('No se pudo importar: ' + err.message);
  }
  e.target.value = '';
});

$('#clearBtn').addEventListener('click', async () => {
  if (!confirm('¿Borrar todo el historial, incluidos los elementos anclados?')) return;
  await bg({ type: 'clear-everything' });
  await navigator.clipboard.writeText('').catch(() => {});
});

init();
