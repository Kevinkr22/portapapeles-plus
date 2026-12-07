// Documento offscreen: lee el portapapeles del SISTEMA (cualquier aplicación de
// Windows o Ubuntu) cada N ms mediante execCommand('paste') y avisa al service worker
// cuando el contenido cambia. También escribe en el portapapeles a petición.

const sink = document.getElementById('sink');
let config = { polling: false, interval: 1000, captureImages: true, maxImageBytes: 4 * 1024 * 1024 };
let timer = null;
let lastSig = null;
let busy = false;

const send = (msg) => chrome.runtime.sendMessage({ target: 'background', ...msg }).catch(() => {});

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
  // Chrome antepone <meta charset>; si no queda marcado real, no vale la pena guardarlo.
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

sink.addEventListener('paste', (e) => {
  e.preventDefault();
  const dt = e.clipboardData;
  if (!dt) return;
  const text = dt.getData('text/plain');
  const html = cleanHtml(dt.getData('text/html'));
  const fileItem = Array.from(dt.items).find((i) => i.kind === 'file' && i.type.startsWith('image/'));
  const file = fileItem ? fileItem.getAsFile() : null;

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

function poll() {
  if (busy) return;
  sink.textContent = '';
  sink.focus();
  document.execCommand('paste');
}

function applyConfig(c) {
  config = { ...config, ...c };
  clearInterval(timer);
  timer = null;
  if (config.polling) {
    poll();
    timer = setInterval(poll, config.interval);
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
  return ok;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return;
  if (msg.type === 'config') applyConfig(msg.config);
  if (msg.type === 'write') sendResponse(writeClipboard(msg.text, msg.html));
});

chrome.runtime.sendMessage({ target: 'background', type: 'offscreen-ready' })
  .then((c) => c && applyConfig(c))
  .catch(() => {});
