import { ext, loadSettings, IS_FIREFOX } from './lib/common.js';
import { encryptWithPassword, decryptWithPassword } from './lib/vault.js';

const chrome = ext;
const $ = (s) => document.querySelector(s);

async function bg(msg) {
  const r = await chrome.runtime.sendMessage({ target: 'background', ...msg });
  if (r && r.ok === false && r.error) throw new Error(r.error === 'LOCKED' ? 'El historial está bloqueado: desbloquéalo desde el panel.' : r.error);
  return r;
}

function flashSaved(text = '✔ Guardado') {
  const s = $('#saved');
  s.textContent = text;
  s.classList.add('show');
  clearTimeout(flashSaved.t);
  flashSaved.t = setTimeout(() => s.classList.remove('show'), 1500);
}

// ---------- Campos de configuración ----------
function readField(el) {
  if (el.type === 'checkbox') return el.checked;
  if (el.dataset.type === 'number') {
    const n = Number(el.value);
    const min = el.min !== undefined && el.min !== '' ? Number(el.min) : -Infinity;
    const max = el.max !== undefined && el.max !== '' ? Number(el.max) : Infinity;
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
  else el.value = String(value);
}

async function initFields() {
  const settings = await loadSettings();
  for (const el of document.querySelectorAll('[data-key]')) {
    writeField(el, settings[el.dataset.key]);
    el.addEventListener('change', async () => {
      const value = readField(el);
      writeField(el, value);
      await chrome.storage.local.set({ settings: { ...(await loadSettings()), [el.dataset.key]: value } });
      flashSaved();
    });
  }
}

// ---------- Diálogo ----------
/**
 * Muestra un diálogo con campos. `action(values)` puede lanzar un error, que se muestra
 * sin cerrar el diálogo. Devuelve true si se completó.
 */
function dialog({ title, text = '', fields = [], okLabel = 'Aceptar', danger = false, action }) {
  const dlg = $('#dlg');
  $('#dlgTitle').textContent = title;
  $('#dlgText').textContent = text;
  $('#dlgError').textContent = '';
  const box = $('#dlgFields');
  box.textContent = '';
  for (const f of fields) {
    const label = document.createElement('label');
    label.textContent = f.label;
    const input = document.createElement('input');
    input.type = f.type || 'password';
    input.name = f.name;
    input.autocomplete = 'off';
    if (f.placeholder) input.placeholder = f.placeholder;
    label.append(input);
    box.append(label);
  }
  const ok = $('#dlgOk');
  ok.textContent = okLabel;
  ok.className = danger ? 'danger' : 'primary';

  return new Promise((resolve) => {
    const form = $('#dlgForm');
    const onSubmit = async (e) => {
      if (e.submitter?.value !== 'ok') return; // Cancelar
      e.preventDefault();
      const values = Object.fromEntries(fields.map((f) => [f.name, form.elements[f.name].value]));
      ok.disabled = true;
      $('#dlgError').textContent = '';
      try {
        await action(values);
        cleanup();
        dlg.close();
        resolve(true);
      } catch (err) {
        $('#dlgError').textContent = err.message;
      } finally {
        ok.disabled = false;
      }
    };
    const onClose = () => { cleanup(); resolve(false); };
    const cleanup = () => {
      form.removeEventListener('submit', onSubmit);
      dlg.removeEventListener('close', onClose);
    };
    form.addEventListener('submit', onSubmit);
    dlg.addEventListener('close', onClose);
    dlg.showModal();
    box.querySelector('input')?.focus();
  });
}

function checkNewPin(pin, again) {
  if (pin.length < 4) throw new Error('El PIN debe tener al menos 4 caracteres (mejor 6 o más).');
  if (pin !== again) throw new Error('Los PIN no coinciden.');
}

// ---------- Bloqueo con PIN ----------
async function renderVault() {
  const st = await bg({ type: 'state' });
  const status = $('#vaultStatus');
  const buttons = $('#vaultButtons');
  buttons.textContent = '';
  const btn = (label, fn, cls = '') => {
    const b = document.createElement('button');
    b.textContent = label;
    if (cls) b.className = cls;
    b.addEventListener('click', fn);
    buttons.append(b);
  };

  if (!st.vaultEnabled) {
    status.innerHTML = 'Estado: <b>desactivado</b>. El historial se guarda sin cifrar en tu perfil del navegador.';
    btn('Activar bloqueo con PIN', async () => {
      const done = await dialog({
        title: 'Activar bloqueo con PIN',
        text: 'Se cifrará todo el historial y los fragmentos. Si olvidas el PIN no podrás recuperarlos.',
        fields: [{ name: 'pin', label: 'Nuevo PIN' }, { name: 'again', label: 'Repite el PIN' }],
        okLabel: 'Activar',
        action: async ({ pin, again }) => { checkNewPin(pin, again); await bg({ type: 'vault-enable', pin }); }
      });
      if (done) { flashSaved('🔐 Historial cifrado'); renderVault(); }
    }, 'primary');
    return;
  }

  status.innerHTML = `Estado: <b>activado</b> · ${st.locked ? '🔒 bloqueado ahora' : '🔓 desbloqueado ahora'}. El historial y los fragmentos se guardan cifrados.`;
  if (!st.locked) btn('Bloquear ahora', async () => { await bg({ type: 'lock' }); renderVault(); });
  btn('Cambiar PIN', async () => {
    const done = await dialog({
      title: 'Cambiar PIN',
      fields: [{ name: 'old', label: 'PIN actual' }, { name: 'pin', label: 'Nuevo PIN' }, { name: 'again', label: 'Repite el nuevo PIN' }],
      okLabel: 'Cambiar',
      action: async ({ old, pin, again }) => { checkNewPin(pin, again); await bg({ type: 'vault-change', oldPin: old, newPin: pin }); }
    });
    if (done) flashSaved('PIN cambiado');
  });
  btn('Desactivar', async () => {
    const done = await dialog({
      title: 'Desactivar el bloqueo',
      text: 'El historial se descifrará y se guardará sin cifrar.',
      fields: [{ name: 'pin', label: 'PIN actual' }],
      okLabel: 'Desactivar',
      action: async ({ pin }) => { await bg({ type: 'vault-disable', pin }); }
    });
    if (done) { flashSaved('Bloqueo desactivado'); renderVault(); }
  });
  btn('Olvidé mi PIN…', async () => {
    const done = await dialog({
      title: '¿Borrar todo y empezar de cero?',
      text: 'Sin el PIN no es posible descifrar el historial. Se borrarán el historial, los anclados y los fragmentos. Escribe BORRAR para confirmar.',
      fields: [{ name: 'confirm', label: 'Confirmación', type: 'text', placeholder: 'BORRAR' }],
      okLabel: 'Borrar todo',
      danger: true,
      action: async ({ confirm }) => {
        if (confirm.trim().toUpperCase() !== 'BORRAR') throw new Error('Escribe BORRAR para confirmar.');
        await bg({ type: 'vault-wipe' });
      }
    });
    if (done) { flashSaved('Datos borrados'); renderVault(); }
  }, 'danger');
}

// ---------- Estadísticas ----------
async function updateStats() {
  const { items = [], snippets = [] } = await chrome.storage.local.get(['items', 'snippets']);
  const bytes = chrome.storage.local.getBytesInUse ? await chrome.storage.local.getBytesInUse(null) : 0;
  const pinned = items.filter((i) => i.pinned).length;
  const sensitive = items.filter((i) => i.sensitive).length;
  $('#stats').textContent = `${items.length} elementos (${pinned} anclados, ${sensitive} sensibles) · ${snippets.length} fragmentos` +
    (bytes ? ` · ${(bytes / 1024 / 1024).toFixed(2)} MB usados` : '');
}

chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && (ch.items || ch.snippets)) updateStats();
  if ((area === 'local' && ch.vault) || (area === 'session' && ch.vaultKey)) renderVault();
});

// ---------- Atajo ----------
async function initShortcut() {
  const cmds = await chrome.commands.getAll();
  const action = cmds.find((c) => c.name === '_execute_action' || c.name === '_execute_browser_action');
  $('#shortcut').textContent = action?.shortcut || 'sin asignar';
  if (IS_FIREFOX) {
    $('#shortcutBtn').hidden = true;
    $('#shortcutHelp').textContent = 'En Firefox: about:addons → ⚙ → «Administrar atajos de extensiones».';
  }
  $('#shortcutBtn').addEventListener('click', () => {
    const url = navigator.userAgent.includes('Edg/') ? 'edge://extensions/shortcuts' : 'chrome://extensions/shortcuts';
    chrome.tabs.create({ url });
  });
  if (!('Translator' in self)) $('#aiNote').textContent = 'Tu navegador aún no incluye la IA local (requiere Chrome 138 o posterior en un equipo compatible).';
}

// ---------- Exportar / importar ----------
function download(obj, name) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

$('#exportBtn').addEventListener('click', async () => {
  let data;
  try { data = await bg({ type: 'export-data' }); } catch (e) { alert(e.message); return; }
  const date = new Date().toISOString().slice(0, 10);
  const meta = { app: 'portapapeles-plus', version: 2, exported: new Date().toISOString() };
  if ($('#encryptExport').checked) {
    await dialog({
      title: 'Contraseña de la copia de seguridad',
      text: 'La necesitarás para importarla. No se guarda en ningún sitio.',
      fields: [{ name: 'pwd', label: 'Contraseña' }, { name: 'again', label: 'Repite la contraseña' }],
      okLabel: 'Exportar cifrada',
      action: async ({ pwd, again }) => {
        if (pwd.length < 8) throw new Error('Usa al menos 8 caracteres.');
        if (pwd !== again) throw new Error('Las contraseñas no coinciden.');
        download({ ...meta, encrypted: true, box: await encryptWithPassword(data, pwd) }, `portapapeles-${date}-cifrado.json`);
      }
    });
  } else {
    download({ ...meta, encrypted: false, ...data }, `portapapeles-${date}.json`);
  }
});

$('#importBtn').addEventListener('click', () => $('#importFile').click());
$('#importFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  let parsed;
  try { parsed = JSON.parse(await file.text()); } catch { alert('El archivo no es un JSON válido.'); return; }
  const doImport = async (payload) => {
    if (!Array.isArray(payload.items)) throw new Error('El archivo no es una copia de Portapapeles+.');
    const r = await bg({ type: 'import', items: payload.items, snippets: payload.snippets || [] });
    flashSaved(`Importados ${r?.added ?? 0} elementos`);
  };
  try {
    if (parsed.encrypted) {
      await dialog({
        title: 'Copia cifrada',
        fields: [{ name: 'pwd', label: 'Contraseña de la copia' }],
        okLabel: 'Importar',
        action: async ({ pwd }) => doImport(await decryptWithPassword(parsed.box, pwd))
      });
    } else {
      await doImport(parsed);
    }
  } catch (err) {
    alert('No se pudo importar: ' + err.message);
  }
});

$('#clearBtn').addEventListener('click', async () => {
  if (!confirm('¿Borrar todo el historial, incluidos los elementos anclados?')) return;
  await bg({ type: 'clear-everything' });
  await navigator.clipboard.writeText('').catch(() => {});
  flashSaved('Historial borrado');
});

initFields();
initShortcut();
renderVault();
updateStats();
