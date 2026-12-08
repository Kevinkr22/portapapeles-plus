// Lector del portapapeles del SISTEMA (cualquier aplicación de Windows o Ubuntu).
// Lee cada N ms mediante execCommand('paste') y avisa al núcleo cuando el contenido cambia.
// También escribe y vacía el portapapeles a petición.
//
// Chrome: se ejecuta en un documento offscreen y se comunica por mensajes.
// Firefox: se carga en background.html y se comunica por llamadas directas.
(() => {
  const api = globalThis.browser?.runtime ? globalThis.browser : globalThis.chrome;
  const sink = document.getElementById('sink');
  let config = { polling: false, interval: 1000, captureImages: true, maxImageBytes: 4 * 1024 * 1024 };
  let timer = null;
  let lastSig = null;
  let lastTextHash = null;
  let busy = false;

  const send = (msg) => {
    if (globalThis.__bgDispatch) return globalThis.__bgDispatch(msg).catch(() => {});
    return api.runtime.sendMessage({ target: 'background', ...msg }).catch(() => {});
  };

  // Misma función que lib/common.js (este archivo no es un módulo).
  function hashString(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36) + str.length.toString(36);
  }
  const normalize = (t) => (t || '').replace(/\s+/g, ' ').trim();

  function quickHash(str) {
    let h = 0x811c9dc5;
    const step = Math.max(1, Math.floor(str.length / 4096));
    for (let i = 0; i < str.length; i += step) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36) + str.length.toString(36);
  }

  function cleanHtml(html) {
    if (!html) return '';
    const body = html.replace(/^<meta[^>]*>/i, '').trim();
    return /<[a-z][\s\S]*>/i.test(body) ? body : '';
  }

  function readAsDataURL(blob) {
    return new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result);
      r.onerror = rej;
      r.readAsDataURL(blob);
    });
  }

  function imageSize(dataUrl) {
    return new Promise((res) => {
      const img = new Image();
      img.onload = () => res({ width: img.naturalWidth, height: img.naturalHeight });
      img.onerror = () => res({});
      img.src = dataUrl;
    });
  }

  let report = true; // false = solo actualizar el estado (lectura para "vaciar si no cambió")

  sink.addEventListener('paste', (e) => {
    e.preventDefault();
    const dt = e.clipboardData;
    if (!dt) return;
    const text = dt.getData('text/plain');
    const html = cleanHtml(dt.getData('text/html'));
    const fileItem = Array.from(dt.items).find((i) => i.kind === 'file' && i.type.startsWith('image/'));
    const file = fileItem ? fileItem.getAsFile() : null;
    lastTextHash = text ? hashString(normalize(text)) : null;
    if (!report) return; // lectura de comprobación: no altera la detección de cambios

    if (text && text.trim()) {
      const sig = 't' + quickHash(text) + (html ? 'h' + html.length : '');
      if (sig === lastSig) return;
      lastSig = sig;
      send({ type: 'clip', data: { type: html ? 'html' : 'text', text, html } });
    } else if (file && config.captureImages) {
      const sig = 'f' + file.size + file.type;
      if (sig === lastSig) return;
      lastSig = sig;
      if (file.size > config.maxImageBytes) return;
      busy = true;
      readAsDataURL(file)
        .then(async (image) => {
          const dims = await imageSize(image);
          send({ type: 'clip', data: { type: 'image', image, sig: quickHash(image), ...dims } });
        })
        .finally(() => { busy = false; });
    } else if (!text && !file) {
      lastSig = 'empty';
    }
  });

  function readNow() {
    sink.textContent = '';
    sink.focus();
    document.execCommand('paste');
  }

  let lastChange = Date.now();
  let lastSeen = null;

  function poll() {
    if (busy) return;
    readNow();
    if (lastSig !== lastSeen) { lastSeen = lastSig; lastChange = Date.now(); }
  }

  /** Intervalo adaptativo: lee menos a menudo si no hay cambios o si hay una imagen (leerla cuesta más). */
  function nextDelay() {
    let d = config.interval;
    if (Date.now() - lastChange > 60000) d = Math.max(d, Math.min(config.interval * 2, 2000));
    if (lastSig && lastSig[0] === 'f') d = Math.max(d, 2000);
    return d;
  }

  function loop() {
    timer = setTimeout(() => { poll(); loop(); }, nextDelay());
  }

  function applyConfig(c) {
    config = { ...config, ...c };
    clearTimeout(timer);
    timer = null;
    if (config.polling) {
      poll();
      loop();
    }
  }

  function writeClipboard(text, html) {
    const onCopy = (e) => {
      e.preventDefault();
      e.clipboardData.setData('text/plain', text || '');
      if (html) e.clipboardData.setData('text/html', html);
    };
    document.addEventListener('copy', onCopy, { once: true });
    sink.textContent = ' ';
    sink.focus();
    document.getSelection().selectAllChildren(sink);
    const ok = document.execCommand('copy');
    document.removeEventListener('copy', onCopy);
    sink.textContent = '';
    return ok;
  }

  /** Vacía el portapapeles solo si todavía contiene el dato indicado (no borra lo que copiaste después). */
  function clearIf(hash) {
    report = false;
    try { readNow(); } finally { report = true; }
    if (lastTextHash !== hash) return false;
    writeClipboard('', '');
    lastSig = 'empty';
    lastTextHash = null;
    return true;
  }

  function handle(msg) {
    if (msg.type === 'config') applyConfig(msg.config);
    if (msg.type === 'write') return writeClipboard(msg.text, msg.html);
    if (msg.type === 'clear-if') return clearIf(msg.hash);
    return true;
  }

  // Firefox: acceso directo desde background.js (misma página).
  globalThis.__clipReader = { handle };

  api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.target !== 'offscreen') return;
    sendResponse(handle(msg));
  });

  if (location.pathname.endsWith('offscreen.html')) {
    api.runtime.sendMessage({ target: 'background', type: 'offscreen-ready' })
      .then((c) => c && applyConfig(c))
      .catch(() => {});
  }
})();
